/**
 * Staged Automatic Expired-Config Cleanup worker.
 *
 * Safely cleans up long-expired services with a mandatory safety floor:
 *   effectiveAnchor = max(panelExpireMs, enabledAtMs, cleanupHoldUntilMs)
 *   deleteAt        = effectiveAnchor + graceDays * 86_400_000
 *
 * Guarantees:
 * - Turning the feature ON never abruptly deletes previously expired configs
 *   because `expired_cleanup_enabled_at` anchors their full grace period.
 * - Every warning and every deletion performs a live Rebecca API lookup first.
 *   If the service has been renewed (`remote.expire > nowSec` or active/on_hold
 *   without expiry), cleanup aborts immediately and refreshes local cache.
 * - First and final warnings are deduplicated in `notification_deliveries`.
 * - Final deletion delegates to `configService.deleteConfigCompletely(...)` and
 *   writes a system entry to `audit_logs`.
 */
import crypto from 'node:crypto';
import cron from 'node-cron';
import { InlineKeyboard, type Api } from 'grammy';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { observedConfigLifecycle } from '../domain/services/ConfigLifecycle.js';
import type { ConfigService } from '../domain/services/ConfigService.js';
import {
  expiredCleanupEnabled,
  expiredCleanupEnabledAt,
  expiredCleanupExcludeVip,
  expiredCleanupGraceDays,
  expiredCleanupIncludeLimited,
  expiredCleanupWarnDays,
  type SettingReader,
} from '../domain/services/FeatureSettings.js';
import type { RebeccaPanelRegistry } from '../domain/services/RebeccaPanelRegistry.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  RebeccaOriginDownError,
  type RebeccaService,
  type RebeccaUserDetail,
} from '../domain/services/RebeccaService.js';
import type { SupportedLocale, TranslationService } from '../domain/services/TranslationService.js';
import { getDb } from '../infra/db.js';
import { logger } from '../infra/logger.js';
import {
  auditLogs,
  notificationDeliveries,
  purchaseIntents,
  refundIntents,
  trialClaims,
  userConfigs,
  userGroups,
  users,
} from '../infra/schema.js';
import { callbackData } from '../telegram/callbackData.js';
import { buildUserScreen } from '../telegram/designSystem.js';
import { localizedNumberForLocale, tForLocale, tmForLocale } from '../telegram/locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../telegram/rendering.js';
import { registerDurablePushMessage, withUiMessageRole } from '../telegram/ui.js';
import { jobRunner } from './workerRuntime.js';
import { PanelBulkSnapshotLoader } from './panelBulkSnapshot.js';
import { isPermanentTelegramDeliveryError } from './telegramErrors.js';

const MS_PER_DAY = 86_400_000;
const EXPIRED_CLEANUP_PAGE_SIZE = 200;

export const CLEANUP_WARNING_TYPES = [
  'expired_cleanup_warn_first',
  'expired_cleanup_warn_last',
] as const;
export type CleanupWarningType = (typeof CLEANUP_WARNING_TYPES)[number];

export interface ExpiredConfigCandidate {
  id: string;
  telegramId: number;
  panelId: string;
  serviceId?: number | null;
  configUsername: string;
  remoteUserId?: number | null;
  remoteCreatedAt?: string | null;
  userLabel?: string | null;
  panelStatus: string | null;
  panelExpire: number | null;
  cleanupHoldUntil: Date | null;
  limitedSince?: Date | null;
  updatedAt?: Date | null;
  isVipGroup?: boolean;
  locale?: SupportedLocale;
  isBanned?: boolean;
}

/**
 * Scope cleanup notification dedupe keys to the exact config incarnation so a
 * recreated custom username never inherits stale warning suppressions.
 */
export function buildCleanupNotificationKey(
  candidate: Pick<ExpiredConfigCandidate, 'id' | 'configUsername' | 'remoteCreatedAt'>
): string {
  const incarnation = candidate.remoteCreatedAt?.trim() || candidate.id;
  return `${candidate.configUsername}#${incarnation}`;
}

export interface ExpiredCleanupPreview {
  totalCandidates: number;
  approachingDeletion: number;
  dueForDeletion: number;
}

export interface ExpiredCleanupAuditEntry {
  configId: string;
  telegramId: number;
  panelId: string;
  configUsername: string;
  panelExpire: number | null;
  graceDays: number;
  reason: 'expired_grace_elapsed' | 'remote_missing';
  now: Date;
}

export interface ExpiredConfigCleanupStore {
  listExpiredCandidates(
    now: Date,
    options?: { includeLimited?: boolean }
  ): Promise<ExpiredConfigCandidate[]>;
  listExpiredCandidatesPage?(
    now: Date,
    afterId: string | null,
    limit: number,
    options?: { includeLimited?: boolean }
  ): Promise<ExpiredConfigCandidate[]>;
  syncLocalConfigCache(
    configId: string,
    remote: RebeccaUserDetail,
    observedAt: Date
  ): Promise<void>;
  reserveWarning(
    candidate: ExpiredConfigCandidate,
    notificationType: CleanupWarningType,
    now: Date
  ): Promise<boolean>;
  releaseWarning(
    candidate: ExpiredConfigCandidate,
    notificationType: CleanupWarningType,
    now: Date
  ): Promise<void>;
  clearWarnings(candidate: ExpiredConfigCandidate, now: Date): Promise<void>;
  /**
   * Mark all `notification_deliveries` rows for a deleted config as
   * `condition_active = false` so recreated custom usernames never miss alerts
   * and `dataPruning` reclaims aged rows.
   */
  deactivateNotifications?(candidate: ExpiredConfigCandidate, now: Date): Promise<void>;
  hasActiveIntents?(candidate: ExpiredConfigCandidate): Promise<boolean>;
  recordCleanupAudit(entry: ExpiredCleanupAuditEntry): Promise<void>;
}

export interface ExpiredConfigCleanupDeps {
  panels: Pick<RebeccaPanelRegistry, 'getService'> | RebeccaService;
  configService: Pick<ConfigService, 'deleteConfigCompletely'>;
  translationService: TranslationService;
  telegramApi: Pick<Api, 'sendMessage'>;
  store?: ExpiredConfigCleanupStore;
}

export interface ExpiredConfigCleanupSummary {
  enabled: boolean;
  checked: number;
  renewedResynced: number;
  firstWarningsSent: number;
  lastWarningsSent: number;
  deleted: number;
  skippedErrors: number;
}

/** Pure helper computing the safety-anchored deletion schedule for one expired config. */
export function computeCleanupSchedule(params: {
  panelExpireSec: number;
  enabledAt: Date | null;
  cleanupHoldUntil: Date | null;
  graceDays: number;
  nowMs: number;
}): { effectiveAnchorMs: number; deleteAtMs: number; daysRemaining: number } {
  const panelExpireMs = params.panelExpireSec * 1000;
  const enabledAtMs = params.enabledAt ? params.enabledAt.getTime() : 0;
  const holdUntilMs = params.cleanupHoldUntil ? params.cleanupHoldUntil.getTime() : 0;
  const effectiveAnchorMs = Math.max(panelExpireMs, enabledAtMs, holdUntilMs);
  const deleteAtMs = effectiveAnchorMs + params.graceDays * MS_PER_DAY;
  const daysRemaining =
    deleteAtMs <= params.nowMs ? 0 : Math.ceil((deleteAtMs - params.nowMs) / MS_PER_DAY);
  return { effectiveAnchorMs, deleteAtMs, daysRemaining };
}

/** PostgreSQL-backed store for expired config cleanup candidates, warnings, and audit logs. */
export class PostgresExpiredConfigCleanupStore implements ExpiredConfigCleanupStore {
  async listExpiredCandidates(
    now: Date,
    options?: { includeLimited?: boolean }
  ): Promise<ExpiredConfigCandidate[]> {
    const all: ExpiredConfigCandidate[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await this.listExpiredCandidatesPage(
        now,
        cursor,
        EXPIRED_CLEANUP_PAGE_SIZE,
        options
      );
      if (page.length === 0) break;
      all.push(...page);
      if (page.length < EXPIRED_CLEANUP_PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }
    return all;
  }

  async listExpiredCandidatesPage(
    now: Date,
    afterId: string | null,
    limit: number,
    options?: { includeLimited?: boolean }
  ): Promise<ExpiredConfigCandidate[]> {
    const nowSec = Math.floor(now.getTime() / 1000);
    const includeLimited = options?.includeLimited === true;
    const rows = await getDb()
      .select({
        id: userConfigs.id,
        telegramId: userConfigs.telegramId,
        panelId: userConfigs.panelId,
        serviceId: userConfigs.serviceId,
        configUsername: userConfigs.configUsername,
        remoteUserId: userConfigs.remoteUserId,
        remoteCreatedAt: userConfigs.remoteCreatedAt,
        userLabel: userConfigs.userLabel,
        panelStatus: userConfigs.panelStatus,
        panelExpire: userConfigs.panelExpire,
        cleanupHoldUntil: userConfigs.cleanupHoldUntil,
        limitedSince: userConfigs.limitedSince,
        updatedAt: userConfigs.updatedAt,
        groupId: users.groupId,
        groupExpiresAt: users.groupExpiresAt,
        groupIsDefault: userGroups.isDefault,
        locale: users.locale,
        isBanned: users.isBanned,
      })
      .from(userConfigs)
      .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .leftJoin(userGroups, eq(users.groupId, userGroups.id))
      .where(
        and(
          or(
            eq(userConfigs.panelStatus, 'expired'),
            ...(includeLimited ? [eq(userConfigs.panelStatus, 'limited')] : []),
            and(
              isNotNull(userConfigs.panelExpire),
              gt(userConfigs.panelExpire, 0),
              lte(userConfigs.panelExpire, nowSec),
              or(isNull(userConfigs.panelStatus), ne(userConfigs.panelStatus, 'deleted'))
            )
          ),
          ...(afterId ? [gt(userConfigs.id, afterId)] : [])
        )
      )
      .orderBy(asc(userConfigs.id))
      .limit(limit);

    return rows.map(({ locale, groupId, groupExpiresAt, groupIsDefault, ...row }) => {
      const hasActiveVipGroup =
        Boolean(groupId) &&
        groupIsDefault === false &&
        (!groupExpiresAt || groupExpiresAt.getTime() > now.getTime());
      return {
        ...row,
        isVipGroup: hasActiveVipGroup,
        locale: locale === 'en' || locale === 'fa' ? locale : undefined,
      };
    });
  }

  async syncLocalConfigCache(
    configId: string,
    remote: RebeccaUserDetail,
    observedAt: Date
  ): Promise<void> {
    await getDb()
      .update(userConfigs)
      .set(observedConfigLifecycle(remote, observedAt))
      .where(eq(userConfigs.id, configId));
  }

  async reserveWarning(
    candidate: ExpiredConfigCandidate,
    notificationType: CleanupWarningType,
    now: Date
  ): Promise<boolean> {
    const scopedKey = buildCleanupNotificationKey(candidate);
    const [reserved] = await getDb()
      .insert(notificationDeliveries)
      .values({
        telegramId: candidate.telegramId,
        panelId: candidate.panelId,
        configUsername: scopedKey,
        notificationType,
        conditionActive: true,
        lastSentAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          notificationDeliveries.telegramId,
          notificationDeliveries.panelId,
          notificationDeliveries.configUsername,
          notificationDeliveries.notificationType,
        ],
        set: {
          conditionActive: true,
          lastSentAt: now,
          updatedAt: now,
        },
        // Each warning stage fires at most once per expiry cycle until cleared on renewal.
        setWhere: sql`${notificationDeliveries.conditionActive} = false`,
      })
      .returning({ notificationType: notificationDeliveries.notificationType });
    return reserved !== undefined;
  }

  async releaseWarning(
    candidate: ExpiredConfigCandidate,
    notificationType: CleanupWarningType,
    now: Date
  ): Promise<void> {
    const scopedKey = buildCleanupNotificationKey(candidate);
    await getDb()
      .update(notificationDeliveries)
      .set({ conditionActive: false, updatedAt: now })
      .where(
        and(
          eq(notificationDeliveries.telegramId, candidate.telegramId),
          eq(notificationDeliveries.panelId, candidate.panelId),
          eq(notificationDeliveries.configUsername, scopedKey),
          eq(notificationDeliveries.notificationType, notificationType)
        )
      );
  }

  async clearWarnings(candidate: ExpiredConfigCandidate, now: Date): Promise<void> {
    const scopedKey = buildCleanupNotificationKey(candidate);
    await getDb()
      .update(notificationDeliveries)
      .set({ conditionActive: false, updatedAt: now })
      .where(
        and(
          eq(notificationDeliveries.telegramId, candidate.telegramId),
          eq(notificationDeliveries.panelId, candidate.panelId),
          inArray(notificationDeliveries.configUsername, [candidate.configUsername, scopedKey]),
          inArray(notificationDeliveries.notificationType, [...CLEANUP_WARNING_TYPES])
        )
      );
  }

  async deactivateNotifications(candidate: ExpiredConfigCandidate, now: Date): Promise<void> {
    const scopedKey = buildCleanupNotificationKey(candidate);
    await getDb()
      .update(notificationDeliveries)
      .set({ conditionActive: false, updatedAt: now })
      .where(
        and(
          eq(notificationDeliveries.telegramId, candidate.telegramId),
          eq(notificationDeliveries.panelId, candidate.panelId),
          inArray(notificationDeliveries.configUsername, [candidate.configUsername, scopedKey])
        )
      );
  }

  async hasActiveIntents(candidate: ExpiredConfigCandidate): Promise<boolean> {
    const db = getDb();
    const [activePurchase] = await db
      .select({ id: purchaseIntents.id })
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.panelId, candidate.panelId),
          eq(purchaseIntents.configUsername, candidate.configUsername),
          inArray(purchaseIntents.status, [
            'pending',
            'reconciliation_required',
            'needs_manual_review',
          ])
        )
      )
      .limit(1);
    if (activePurchase) return true;

    const [activeRefund] = await db
      .select({ id: refundIntents.id })
      .from(refundIntents)
      .where(
        and(
          eq(refundIntents.panelId, candidate.panelId),
          eq(refundIntents.configUsername, candidate.configUsername),
          inArray(refundIntents.status, ['pending', 'reconciliation_required'])
        )
      )
      .limit(1);
    if (activeRefund) return true;

    const [activeTrial] = await db
      .select({ telegramId: trialClaims.telegramId })
      .from(trialClaims)
      .where(
        and(
          eq(trialClaims.panelId, candidate.panelId),
          eq(trialClaims.configUsername, candidate.configUsername),
          inArray(trialClaims.status, ['pending', 'compensating'])
        )
      )
      .limit(1);
    return Boolean(activeTrial);
  }

  async recordCleanupAudit(entry: ExpiredCleanupAuditEntry): Promise<void> {
    await getDb()
      .insert(auditLogs)
      .values({
        id: `audit_${crypto.randomUUID()}`,
        actorTelegramId: 0,
        action: 'expired_config_cleanup',
        entityType: 'user_config',
        entityId: entry.configId,
        targetTelegramId: entry.telegramId,
        metadata: JSON.stringify({
          username: entry.configUsername,
          panelId: entry.panelId,
          telegramId: entry.telegramId,
          panelExpire: entry.panelExpire,
          graceDays: entry.graceDays,
          reason: entry.reason,
        }),
      });
  }
}

/**
 * Read-only preview helper for Admin Retention Settings.
 * Counts expired candidates that are already due or inside the warning window.
 */
export async function countConfigsApproachingCleanup(
  translationService: SettingReader,
  now = new Date(),
  store: Pick<
    ExpiredConfigCleanupStore,
    'listExpiredCandidates'
  > = new PostgresExpiredConfigCleanupStore()
): Promise<ExpiredCleanupPreview> {
  const graceDays = expiredCleanupGraceDays(translationService);
  const warnDays = expiredCleanupWarnDays(translationService);
  const enabledAt = expiredCleanupEnabledAt(translationService);
  const includeLimited = expiredCleanupIncludeLimited(translationService);
  const excludeVip = expiredCleanupExcludeVip(translationService);
  const nowMs = now.getTime();

  const candidates = await store.listExpiredCandidates(now, { includeLimited });
  let approachingDeletion = 0;
  let dueForDeletion = 0;

  for (const candidate of candidates) {
    if (excludeVip && candidate.isVipGroup) continue;
    const isLimited = includeLimited && candidate.panelStatus === 'limited';
    const effectiveExpireSec = isLimited
      ? Math.floor(((candidate.limitedSince ?? candidate.updatedAt)?.getTime() ?? nowMs) / 1000)
      : candidate.panelExpire;
    if (effectiveExpireSec === null || effectiveExpireSec <= 0) continue;
    const { deleteAtMs, daysRemaining } = computeCleanupSchedule({
      panelExpireSec: effectiveExpireSec,
      enabledAt,
      cleanupHoldUntil: candidate.cleanupHoldUntil,
      graceDays,
      nowMs,
    });
    if (nowMs >= deleteAtMs) {
      dueForDeletion += 1;
      approachingDeletion += 1;
    } else if (daysRemaining <= warnDays.firstWarnDays) {
      approachingDeletion += 1;
    }
  }

  return {
    totalCandidates: candidates.length,
    approachingDeletion,
    dueForDeletion,
  };
}

export async function runExpiredConfigCleanupCycle(
  deps: ExpiredConfigCleanupDeps,
  now = new Date(),
  signal?: AbortSignal
): Promise<ExpiredConfigCleanupSummary> {
  const summary: ExpiredConfigCleanupSummary = {
    enabled: expiredCleanupEnabled(deps.translationService),
    checked: 0,
    renewedResynced: 0,
    firstWarningsSent: 0,
    lastWarningsSent: 0,
    deleted: 0,
    skippedErrors: 0,
  };

  if (!summary.enabled) {
    return summary;
  }

  const store = deps.store ?? new PostgresExpiredConfigCleanupStore();
  const graceDays = expiredCleanupGraceDays(deps.translationService);
  const warnDays = expiredCleanupWarnDays(deps.translationService);
  const enabledAt = expiredCleanupEnabledAt(deps.translationService);
  const includeLimited = expiredCleanupIncludeLimited(deps.translationService);
  const excludeVip = expiredCleanupExcludeVip(deps.translationService);
  const nowMs = now.getTime();
  const nowSec = Math.floor(nowMs / 1000);

  const downPanels = new Set<string>();
  const snapshotLoader = new PanelBulkSnapshotLoader(deps.panels, downPanels);
  const usePagination = typeof store.listExpiredCandidatesPage === 'function';
  let cursor: string | null = null;
  let fetchedAllLegacy = false;

  for (;;) {
    if (signal?.aborted) break;

    let rawPage: ExpiredConfigCandidate[];
    try {
      if (usePagination) {
        rawPage = await store.listExpiredCandidatesPage!(now, cursor, EXPIRED_CLEANUP_PAGE_SIZE, {
          includeLimited,
        });
      } else {
        if (fetchedAllLegacy) break;
        rawPage = await store.listExpiredCandidates(now, { includeLimited });
        fetchedAllLegacy = true;
      }
    } catch (err) {
      logger.error({ err }, 'Expired cleanup: failed to query candidate configs from DB');
      throw err;
    }

    if (rawPage.length === 0) break;

    const candidates = excludeVip ? rawPage.filter((c) => !c.isVipGroup) : rawPage;

    const candidatesByPanel = new Map<string, ExpiredConfigCandidate[]>();
    for (const candidate of candidates) {
      const bucket = candidatesByPanel.get(candidate.panelId) ?? [];
      bucket.push(candidate);
      candidatesByPanel.set(candidate.panelId, bucket);
    }

    const pageSnapshots = new Map<
      string,
      Awaited<ReturnType<PanelBulkSnapshotLoader['loadForPanelPage']>>
    >();
    for (const [panelId, panelCandidates] of candidatesByPanel) {
      if (signal?.aborted) break;
      if (downPanels.has(panelId)) continue;
      pageSnapshots.set(
        panelId,
        await snapshotLoader.loadForPanelPage(panelId, panelCandidates, signal)
      );
    }

    type DueStage3Entry = {
      candidate: ExpiredConfigCandidate;
      remote: RebeccaUserDetail;
      effectiveExpireSec: number;
      locale: SupportedLocale;
      labelPrimary: {
        primary?: {
          emoji: string;
          label: string;
          value: string;
          inline: boolean;
        };
      };
    };
    const dueStage3ByPanel = new Map<string, DueStage3Entry[]>();

    for (const candidate of candidates) {
      if (signal?.aborted) break;
      if (downPanels.has(candidate.panelId)) {
        summary.skippedErrors += 1;
        continue;
      }

      summary.checked += 1;

      // Live / bulk-snapshot verification against Rebecca BEFORE every warning or deletion.
      // Any candidate absent from a bulk snapshot still receives a direct live `rebeccaGetUser`
      // call so 404/remote-missing is never inferred from a partial listing.
      let remote: RebeccaUserDetail | null = null;
      let remoteMissing = false;
      try {
        remote = await snapshotLoader.resolveCandidate(
          candidate,
          pageSnapshots.get(candidate.panelId) ?? null
        );
        if (remote.status === 'deleted') {
          remoteMissing = true;
        }
      } catch (err) {
        if (err instanceof RebeccaApiError && err.status === 404) {
          remoteMissing = true;
        } else if (err instanceof RebeccaOriginDownError) {
          downPanels.add(candidate.panelId);
          summary.skippedErrors += 1;
          logger.warn(
            { panelId: candidate.panelId, configUsername: candidate.configUsername },
            'Expired cleanup: Rebecca panel origin down, skipping remaining configs for panel'
          );
          continue;
        } else {
          summary.skippedErrors += 1;
          logger.warn(
            { err, panelId: candidate.panelId, configUsername: candidate.configUsername },
            'Expired cleanup: live remote verification failed, skipping safely'
          );
          continue;
        }
      }

      if (remoteMissing) {
        try {
          const deleted = await deps.configService.deleteConfigCompletely(
            candidate.configUsername,
            candidate.panelId
          );
          if (deleted) {
            if (store.deactivateNotifications) {
              await store.deactivateNotifications(candidate, now).catch((deactivateErr) => {
                logger.warn(
                  {
                    err: deactivateErr,
                    configId: candidate.id,
                    configUsername: candidate.configUsername,
                  },
                  'Expired cleanup: failed to deactivate notification deliveries after remote-missing purge'
                );
              });
            }
            await store.recordCleanupAudit({
              configId: candidate.id,
              telegramId: candidate.telegramId,
              panelId: candidate.panelId,
              configUsername: candidate.configUsername,
              panelExpire: candidate.panelExpire,
              graceDays,
              reason: 'remote_missing',
              now,
            });
            summary.deleted += 1;
            logger.info(
              { configId: candidate.id, configUsername: candidate.configUsername },
              'Expired cleanup: purged stale local config already missing on panel'
            );
          }
        } catch (err) {
          summary.skippedErrors += 1;
          logger.warn(
            { err, configId: candidate.id, configUsername: candidate.configUsername },
            'Expired cleanup: failed to purge remote-missing config'
          );
        }
        continue;
      }

      if (!remote) {
        continue;
      }

      const isLimitedEligible = includeLimited && remote.status === 'limited';
      const remoteExpireSec =
        typeof remote.expire === 'number' && remote.expire > 0 ? remote.expire : null;
      const isUnexpiredLive =
        !isLimitedEligible &&
        ((remoteExpireSec !== null && remoteExpireSec > nowSec) ||
          (remoteExpireSec === null &&
            (remote.status === 'active' || remote.status === 'on_hold')));

      if (isUnexpiredLive) {
        // Config was renewed or is still active/on-hold: NEVER delete or warn.
        try {
          await store.syncLocalConfigCache(candidate.id, remote, now);
          await store.clearWarnings(candidate, now);
          summary.renewedResynced += 1;
        } catch (err) {
          summary.skippedErrors += 1;
          logger.warn(
            { err, configId: candidate.id, configUsername: candidate.configUsername },
            'Expired cleanup: failed to refresh local cache for unexpired config'
          );
        }
        continue;
      }

      // Never fall back to stale local `candidate.panelExpire` when `remote` was retrieved:
      // `remoteExpireSec === null` (0 or null) means unlimited expiry even when disabled.
      const limitedAnchor = candidate.limitedSince ?? candidate.updatedAt;
      const effectiveExpireSec = isLimitedEligible
        ? Math.floor((limitedAnchor?.getTime() ?? nowMs) / 1000)
        : remoteExpireSec;
      if (
        effectiveExpireSec === null ||
        effectiveExpireSec <= 0 ||
        (!isLimitedEligible && effectiveExpireSec > nowSec)
      ) {
        continue;
      }

      const { deleteAtMs, daysRemaining } = computeCleanupSchedule({
        panelExpireSec: effectiveExpireSec,
        enabledAt,
        cleanupHoldUntil: candidate.cleanupHoldUntil,
        graceDays,
        nowMs,
      });

      const locale = candidate.locale ?? deps.translationService.resolveLocale();
      const trimmedLabel = candidate.userLabel?.trim();
      const labelPrimary = trimmedLabel
        ? {
            primary: {
              emoji: '🏷️',
              label: tForLocale(deps.translationService, locale, 'subscription_label_field'),
              value: escapeTelegramMarkdown(trimmedLabel),
              inline: true,
            },
          }
        : {};

      // Stage 3: Grace period elapsed -> queue for batched/individual permanent deletion.
      if (nowMs >= deleteAtMs) {
        const bucket = dueStage3ByPanel.get(candidate.panelId) ?? [];
        bucket.push({
          candidate,
          remote,
          effectiveExpireSec,
          locale,
          labelPrimary,
        });
        dueStage3ByPanel.set(candidate.panelId, bucket);
        continue;
      }

      if (candidate.isBanned) {
        continue;
      }

      // Stage 2: Final warning window (daysRemaining <= lastWarnDays).
      if (daysRemaining <= warnDays.lastWarnDays) {
        let reserved: boolean;
        try {
          reserved = await store.reserveWarning(candidate, 'expired_cleanup_warn_last', now);
        } catch (err) {
          summary.skippedErrors += 1;
          logger.warn(
            { err, configId: candidate.id, configUsername: candidate.configUsername },
            'Expired cleanup: failed to reserve last warning'
          );
          continue;
        }
        if (!reserved) continue;

        try {
          const text = buildUserScreen({
            emoji: '🚨',
            title: tForLocale(
              deps.translationService,
              locale,
              'subscription_cleanup_warn_last_title'
            ),
            ...labelPrimary,
            footer: tmForLocale(
              deps.translationService,
              locale,
              'subscription_cleanup_warn_last_body',
              {
                username: sanitizeTelegramInlineCode(candidate.configUsername),
                days: localizedNumberForLocale(daysRemaining, locale),
              }
            ),
            direction: locale === 'fa' ? 'rtl' : 'ltr',
          });
          const keyboard = new InlineKeyboard().text(
            tForLocale(deps.translationService, locale, 'subscription_cleanup_renew_button'),
            callbackData('renew', 'open', candidate.id)
          );
          const sent = await withUiMessageRole('notification', () =>
            deps.telegramApi.sendMessage(candidate.telegramId, text, {
              parse_mode: 'Markdown',
              reply_markup: keyboard,
            })
          );
          registerDurablePushMessage(candidate.telegramId, sent?.message_id);
          summary.lastWarningsSent += 1;
        } catch (err) {
          const permanent = isPermanentTelegramDeliveryError(err);
          if (!permanent) {
            await store
              .releaseWarning(candidate, 'expired_cleanup_warn_last', now)
              .catch((relErr) => {
                logger.warn(
                  { err: relErr, configId: candidate.id, configUsername: candidate.configUsername },
                  'Expired cleanup: failed to release last warning reservation'
                );
              });
          }
          summary.skippedErrors += 1;
          logger.warn(
            {
              errorName: err instanceof Error ? err.name : typeof err,
              telegramId: candidate.telegramId,
              configUsername: candidate.configUsername,
              permanent,
            },
            permanent
              ? 'Expired cleanup: permanent Telegram delivery error on last warning; keeping reservation'
              : 'Expired cleanup: last warning delivery failed; reservation released'
          );
        }
        continue;
      }

      // Stage 1: First warning window (lastWarnDays < daysRemaining <= firstWarnDays).
      if (daysRemaining <= warnDays.firstWarnDays) {
        let reserved: boolean;
        try {
          reserved = await store.reserveWarning(candidate, 'expired_cleanup_warn_first', now);
        } catch (err) {
          summary.skippedErrors += 1;
          logger.warn(
            { err, configId: candidate.id, configUsername: candidate.configUsername },
            'Expired cleanup: failed to reserve first warning'
          );
          continue;
        }
        if (!reserved) continue;

        try {
          const text = buildUserScreen({
            emoji: '⏳',
            title: tForLocale(
              deps.translationService,
              locale,
              'subscription_cleanup_warn_first_title'
            ),
            ...labelPrimary,
            footer: tmForLocale(
              deps.translationService,
              locale,
              'subscription_cleanup_warn_first_body',
              {
                username: sanitizeTelegramInlineCode(candidate.configUsername),
                days: localizedNumberForLocale(daysRemaining, locale),
              }
            ),
            direction: locale === 'fa' ? 'rtl' : 'ltr',
          });
          const keyboard = new InlineKeyboard().text(
            tForLocale(deps.translationService, locale, 'subscription_cleanup_renew_button'),
            callbackData('renew', 'open', candidate.id)
          );
          const sent = await withUiMessageRole('notification', () =>
            deps.telegramApi.sendMessage(candidate.telegramId, text, {
              parse_mode: 'Markdown',
              reply_markup: keyboard,
            })
          );
          registerDurablePushMessage(candidate.telegramId, sent?.message_id);
          summary.firstWarningsSent += 1;
        } catch (err) {
          const permanent = isPermanentTelegramDeliveryError(err);
          if (!permanent) {
            await store
              .releaseWarning(candidate, 'expired_cleanup_warn_first', now)
              .catch((relErr) => {
                logger.warn(
                  { err: relErr, configId: candidate.id, configUsername: candidate.configUsername },
                  'Expired cleanup: failed to release first warning reservation'
                );
              });
          }
          summary.skippedErrors += 1;
          logger.warn(
            {
              errorName: err instanceof Error ? err.name : typeof err,
              telegramId: candidate.telegramId,
              configUsername: candidate.configUsername,
              permanent,
            },
            permanent
              ? 'Expired cleanup: permanent Telegram delivery error on first warning; keeping reservation'
              : 'Expired cleanup: first warning delivery failed; reservation released'
          );
        }
      }
    }

    // Flush Stage-3 permanent deletions per panel. When 2+ verified due configs on a
    // panel have valid remoteUserIds and no active intents/holds, batch-delete them on
    // Rebecca via `POST /api/users/actions` (`action: 'delete'`) first, then finalize
    // local DB cleanup inside `deleteConfigCompletely` (skipping redundant HTTP calls).
    for (const [panelId, dueEntries] of dueStage3ByPanel) {
      if (signal?.aborted) break;
      const preDeletedIds = new Set<number>();

      if (dueEntries.length >= 2) {
        const panelService =
          'getService' in deps.panels && typeof deps.panels.getService === 'function'
            ? (() => {
                try {
                  return deps.panels.getService(panelId);
                } catch {
                  return null;
                }
              })()
            : (deps.panels as RebeccaService);

        if (panelService && typeof panelService.runBulkUserAction === 'function') {
          const bulkEligible: Array<{ entry: DueStage3Entry; remoteId: number }> = [];
          for (const entry of dueEntries) {
            const remoteId = entry.remote.id;
            if (
              !hasValidRemoteUserId(remoteId) ||
              !hasValidRemoteUserId(entry.candidate.remoteUserId) ||
              entry.candidate.remoteUserId !== remoteId
            ) {
              continue;
            }
            if (
              entry.candidate.cleanupHoldUntil &&
              entry.candidate.cleanupHoldUntil.getTime() > nowMs
            ) {
              continue;
            }
            if (store.hasActiveIntents) {
              const hasActive = await store.hasActiveIntents(entry.candidate).catch(() => true);
              if (hasActive) continue;
            }
            bulkEligible.push({ entry, remoteId });
          }

          if (bulkEligible.length >= 2) {
            const BULK_DELETE_CHUNK = 100;
            for (let i = 0; i < bulkEligible.length; i += BULK_DELETE_CHUNK) {
              if (signal?.aborted) break;
              const chunk = bulkEligible.slice(i, i + BULK_DELETE_CHUNK);
              const userIds = chunk.map((item) => item.remoteId);
              try {
                await panelService.runBulkUserAction({
                  action: 'delete',
                  user_ids: userIds,
                });
                for (const id of userIds) {
                  preDeletedIds.add(id);
                }
              } catch (bulkErr) {
                logger.warn(
                  { err: bulkErr, panelId, count: userIds.length },
                  'Expired cleanup: bulk remote delete unavailable, falling back to per-config deletion'
                );
                break;
              }
            }
          }
        }
      }

      for (const entry of dueEntries) {
        if (signal?.aborted) break;
        const { candidate, remote, effectiveExpireSec, locale, labelPrimary } = entry;
        const preDeletedRemoteUserId =
          hasValidRemoteUserId(remote.id) && preDeletedIds.has(remote.id) ? remote.id : undefined;

        try {
          const deleted = await deps.configService.deleteConfigCompletely(
            candidate.configUsername,
            candidate.panelId,
            {
              checkActiveIntents: true,
              ...(preDeletedRemoteUserId ? { preDeletedRemoteUserId } : {}),
              abortIfLocal: (local) =>
                Boolean(local.cleanupHoldUntil && local.cleanupHoldUntil.getTime() > nowMs),
              abortIfRemote: (live) => {
                if (live.status === 'deleted') return false;
                if (includeLimited && live.status === 'limited') return false;
                const liveExp =
                  typeof live.expire === 'number' && live.expire > 0 ? live.expire : null;
                if (live.status === 'active' || live.status === 'on_hold') return true;
                if (liveExp === null) return true;
                const recomputed = computeCleanupSchedule({
                  panelExpireSec: liveExp,
                  enabledAt,
                  cleanupHoldUntil: candidate.cleanupHoldUntil,
                  graceDays,
                  nowMs,
                });
                return nowMs < recomputed.deleteAtMs;
              },
            }
          );
          if (!deleted) {
            continue;
          }
          if (store.deactivateNotifications) {
            await store.deactivateNotifications(candidate, now).catch((deactivateErr) => {
              logger.warn(
                {
                  err: deactivateErr,
                  configId: candidate.id,
                  configUsername: candidate.configUsername,
                },
                'Expired cleanup: failed to deactivate notification deliveries after deletion'
              );
            });
          }
          await store.recordCleanupAudit({
            configId: candidate.id,
            telegramId: candidate.telegramId,
            panelId: candidate.panelId,
            configUsername: candidate.configUsername,
            panelExpire: effectiveExpireSec,
            graceDays,
            reason: 'expired_grace_elapsed',
            now,
          });
          summary.deleted += 1;
          logger.info(
            {
              configId: candidate.id,
              telegramId: candidate.telegramId,
              panelId: candidate.panelId,
              configUsername: candidate.configUsername,
              graceDays,
              viaBulkAction: Boolean(preDeletedRemoteUserId),
            },
            'Expired cleanup: permanently deleted expired config after grace period'
          );
        } catch (err) {
          summary.skippedErrors += 1;
          logger.error(
            { err, configId: candidate.id, configUsername: candidate.configUsername },
            'Expired cleanup: failed to delete expired config'
          );
          continue;
        }

        if (candidate.isBanned) {
          continue;
        }

        try {
          const deletedText = buildUserScreen({
            emoji: '🗑️',
            title: tForLocale(
              deps.translationService,
              locale,
              'subscription_cleanup_deleted_title'
            ),
            ...labelPrimary,
            footer: tmForLocale(
              deps.translationService,
              locale,
              'subscription_cleanup_deleted_body',
              {
                username: sanitizeTelegramInlineCode(candidate.configUsername),
              }
            ),
            direction: locale === 'fa' ? 'rtl' : 'ltr',
          });
          const sent = await withUiMessageRole('notification', () =>
            deps.telegramApi.sendMessage(candidate.telegramId, deletedText, {
              parse_mode: 'Markdown',
            })
          );
          registerDurablePushMessage(candidate.telegramId, sent?.message_id);
        } catch (err) {
          logger.warn(
            {
              errorName: err instanceof Error ? err.name : typeof err,
              telegramId: candidate.telegramId,
              configUsername: candidate.configUsername,
            },
            'Expired cleanup: failed to send deletion notice to user'
          );
        }
      }
    }

    if (!usePagination || rawPage.length < EXPIRED_CLEANUP_PAGE_SIZE) break;
    cursor = rawPage[rawPage.length - 1]!.id;
  }

  logger.info(summary, 'Expired config cleanup cycle complete');
  return summary;
}

let task: ReturnType<typeof cron.schedule> | null = null;

export function startExpiredConfigCleanupJob(
  deps: ExpiredConfigCleanupDeps,
  schedule = '15 */6 * * *'
): void {
  stopExpiredConfigCleanupJob();
  const run = async (): Promise<void> => {
    try {
      await jobRunner.run('expired-config-cleanup', async (signal) => {
        await runExpiredConfigCleanupCycle(deps, new Date(), signal);
      });
    } catch (err) {
      logger.error({ err }, 'Expired config cleanup cron worker failed');
    }
  };

  task = cron.schedule(
    schedule,
    () => {
      void run();
    },
    { timezone: 'UTC' }
  );
  logger.info({ schedule }, 'Expired config cleanup cron worker started (UTC)');
}

export function stopExpiredConfigCleanupJob(): void {
  if (task) {
    task.stop();
    task = null;
  }
}
