import crypto from 'node:crypto';
import { and, asc, count, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  configReconciliationIssues,
  pendingUsernameGrants,
  purchaseIntents,
  refundIntents,
  trialClaims,
  userConfigs,
  userGroups,
  users,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import type { ConfigService } from './ConfigService.js';
import { withConfigLock } from './ConfigLock.js';
import { remoteFingerprint } from './RebeccaOwnership.js';
import type { ConfigReconciliationService } from './ConfigReconciliationService.js';
import type { TranslationService } from './TranslationService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  rebeccaDeleteUser,
  rebeccaGetUser,
} from './RebeccaService.js';
import type { PromoService } from './PromoService.js';
import type { InventoryService } from './InventoryService.js';
import type { ReferralService } from './ReferralService.js';
import {
  listManualReviewIntents,
  resolveManualReviewIntent,
  type ManualReviewResolutionResult,
} from '../../jobs/reconciler.js';
import { runDataPruningSweep } from '../../jobs/dataPruning.js';
import { jobRunner } from '../../jobs/workerRuntime.js';

export interface ExpiredCleanupPreviewParams {
  statuses?: string[];
  minDaysExpired?: number;
  panelId?: string;
  excludeVipGroups?: boolean;
  limit?: number;
}

export interface ExpiredCleanupCandidate {
  id: string;
  telegramId: number;
  panelId: string;
  serviceId: number;
  configUsername: string;
  panelStatus: string | null;
  panelExpire: number | null;
  panelDataLimit: number | null;
  panelUsedTraffic: number | null;
  daysExpired: number | null;
  userGroupId: string | null;
}

export interface OrphanUserSummary {
  telegramId: number;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
  isBanned: boolean;
}

export interface OrphanQueueCounts {
  openTotal: number;
  remoteUnbound: number;
  localMissingRemote: number;
  ignored: number;
  resolved: number;
}

const CLEANUP_SETTING_KEYS = [
  'expired_cleanup_enabled',
  'expired_cleanup_grace_days',
  'expired_cleanup_include_limited',
  'expired_cleanup_exclude_vip',
] as const;

export class CleanupService {
  constructor(
    private readonly deps: {
      configService?: ConfigService;
      configReconciliationService?: ConfigReconciliationService;
      translationService?: TranslationService;
      panelRegistry?: RebeccaPanelRegistry;
      promoService?: PromoService;
      inventoryService?: Pick<InventoryService, 'commitInTransaction' | 'releaseInTransaction'>;
      referralService?: ReferralService;
      invalidateUserCache?: (telegramId: number) => void;
    }
  ) {}

  async previewExpiredConfigs(params: ExpiredCleanupPreviewParams = {}): Promise<{
    candidates: ExpiredCleanupCandidate[];
    totalBytesFreed: number;
    settings: Record<string, string>;
  }> {
    const allowedStatuses = new Set(['expired', 'limited', 'disabled', 'on_hold']);
    const statuses = (params.statuses?.length ? params.statuses : ['expired', 'limited']).filter(
      (s) => allowedStatuses.has(s)
    );
    const effectiveStatuses = statuses.length > 0 ? statuses : ['expired', 'limited'];
    const minDays = Math.max(0, Math.min(3650, Math.trunc(params.minDaysExpired ?? 0)));
    const limit = Math.max(1, Math.min(params.limit ?? 200, 500));

    const db = getDb();
    const now = new Date();
    const nowSec = Math.floor(now.getTime() / 1000);
    const minCutoffSec = nowSec - minDays * 86_400;

    const whereClauses = [
      inArray(userConfigs.panelStatus, effectiveStatuses),
      // Respect active cleanup holds
      or(isNull(userConfigs.cleanupHoldUntil), lte(userConfigs.cleanupHoldUntil, now)),
      // Never offer configs that have active pending/manual-review financial intents or trials
      sql`NOT EXISTS (
        SELECT 1 FROM ${purchaseIntents}
        WHERE ${purchaseIntents.panelId} = ${userConfigs.panelId}
          AND ${purchaseIntents.configUsername} = ${userConfigs.configUsername}
          AND ${purchaseIntents.status} IN ('pending', 'reconciliation_required', 'needs_manual_review')
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${refundIntents}
        WHERE ${refundIntents.panelId} = ${userConfigs.panelId}
          AND ${refundIntents.configUsername} = ${userConfigs.configUsername}
          AND ${refundIntents.status} IN ('pending', 'reconciliation_required')
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${trialClaims}
        WHERE ${trialClaims.panelId} = ${userConfigs.panelId}
          AND ${trialClaims.configUsername} = ${userConfigs.configUsername}
          AND ${trialClaims.status} IN ('pending', 'compensating')
      )`,
      ...(params.panelId ? [eq(userConfigs.panelId, params.panelId)] : []),
    ];

    if (params.excludeVipGroups) {
      whereClauses.push(
        sql`NOT (
          ${users.groupId} IS NOT NULL
          AND ${userGroups.isDefault} = false
          AND (${users.groupExpiresAt} IS NULL OR ${users.groupExpiresAt} > ${now})
        )`
      );
    }

    if (minDays > 0) {
      // Apply minDays to expired (via panelExpire), limited (via limitedSince with updatedAt fallback),
      // and non-expired statuses (via panelExpire when in past, otherwise updatedAt)
      whereClauses.push(
        sql`(
          CASE
            WHEN ${userConfigs.panelStatus} = 'expired' THEN
              ${userConfigs.panelExpire} IS NOT NULL AND ${userConfigs.panelExpire} <= ${minCutoffSec}
            WHEN ${userConfigs.panelStatus} = 'limited' THEN
              EXTRACT(EPOCH FROM (COALESCE(${userConfigs.limitedSince}, ${userConfigs.updatedAt}) AT TIME ZONE 'UTC')) <= ${minCutoffSec}
            WHEN ${userConfigs.panelExpire} IS NOT NULL AND ${userConfigs.panelExpire} <= ${nowSec} THEN
              ${userConfigs.panelExpire} <= ${minCutoffSec}
            ELSE
              EXTRACT(EPOCH FROM (${userConfigs.updatedAt} AT TIME ZONE 'UTC')) <= ${minCutoffSec}
          END
        )`
      );
    }

    const rows = await db
      .select({
        id: userConfigs.id,
        telegramId: userConfigs.telegramId,
        panelId: userConfigs.panelId,
        serviceId: userConfigs.serviceId,
        configUsername: userConfigs.configUsername,
        panelStatus: userConfigs.panelStatus,
        panelExpire: userConfigs.panelExpire,
        panelDataLimit: userConfigs.panelDataLimit,
        panelUsedTraffic: userConfigs.panelUsedTraffic,
        limitedSince: userConfigs.limitedSince,
        updatedAt: userConfigs.updatedAt,
        userGroupId: users.groupId,
      })
      .from(userConfigs)
      .leftJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .leftJoin(userGroups, eq(users.groupId, userGroups.id))
      .where(and(...whereClauses))
      .orderBy(sql`${userConfigs.panelExpire} ASC NULLS LAST`, asc(userConfigs.updatedAt))
      .limit(limit);

    const candidates: ExpiredCleanupCandidate[] = [];
    let totalBytesFreed = 0;

    for (const r of rows) {
      const anchorSec =
        r.panelStatus === 'limited' && r.limitedSince
          ? Math.floor(new Date(r.limitedSince).getTime() / 1000)
          : r.panelExpire && r.panelExpire > 0 && r.panelExpire <= nowSec
            ? r.panelExpire
            : Math.floor(new Date(r.updatedAt).getTime() / 1000);
      const daysExpired = anchorSec <= nowSec ? Math.floor((nowSec - anchorSec) / 86_400) : null;
      candidates.push({
        id: r.id,
        telegramId: r.telegramId,
        panelId: r.panelId,
        serviceId: r.serviceId,
        configUsername: r.configUsername,
        panelStatus: r.panelStatus,
        panelExpire: r.panelExpire,
        panelDataLimit: r.panelDataLimit,
        panelUsedTraffic: r.panelUsedTraffic,
        daysExpired,
        userGroupId: r.userGroupId ?? null,
      });
      if (r.panelDataLimit && r.panelDataLimit > 0) {
        totalBytesFreed += r.panelDataLimit;
      }
    }

    const settings: Record<string, string> = {};
    if (this.deps.translationService) {
      for (const key of CLEANUP_SETTING_KEYS) {
        settings[key] = this.deps.translationService.getSetting(key, '');
      }
    }

    return { candidates, totalBytesFreed, settings };
  }

  async executeExpiredCleanup(params: {
    configIds: string[];
    verifyLivePanel?: boolean;
    actorTelegramId: number;
  }): Promise<{ deleted: number; skipped: number; failed: number }> {
    if (!this.deps.configService) throw new Error('CONFIG_SERVICE_UNAVAILABLE');
    const uniqueIds = Array.from(new Set(params.configIds.filter(Boolean))).slice(0, 100);
    const verifyLive = params.verifyLivePanel !== false;
    const db = getDb();

    let deleted = 0;
    let skipped = 0;
    let failed = 0;

    for (const id of uniqueIds) {
      const cfg = await this.deps.configService.getConfigById(id);
      if (!cfg) {
        skipped += 1;
        continue;
      }
      if (cfg.panelStatus === 'active') {
        skipped += 1;
        continue;
      }
      const now = new Date();
      const nowSec = Math.floor(now.getTime() / 1000);
      if (cfg.cleanupHoldUntil && cfg.cleanupHoldUntil.getTime() > now.getTime()) {
        skipped += 1;
        continue;
      }

      try {
        // Fast pre-check before acquiring the per-config lock (re-verified atomically inside lock)
        const [activeIntent] = await db
          .select({ id: purchaseIntents.id })
          .from(purchaseIntents)
          .where(
            and(
              eq(purchaseIntents.panelId, cfg.panelId),
              eq(purchaseIntents.configUsername, cfg.configUsername),
              inArray(purchaseIntents.status, [
                'pending',
                'reconciliation_required',
                'needs_manual_review',
              ])
            )
          )
          .limit(1);
        if (activeIntent) {
          skipped += 1;
          continue;
        }
        const [activeRefund] = await db
          .select({ id: refundIntents.id })
          .from(refundIntents)
          .where(
            and(
              eq(refundIntents.panelId, cfg.panelId),
              eq(refundIntents.configUsername, cfg.configUsername),
              inArray(refundIntents.status, ['pending', 'reconciliation_required'])
            )
          )
          .limit(1);
        if (activeRefund) {
          skipped += 1;
          continue;
        }
        const [activeTrial] = await db
          .select({ telegramId: trialClaims.telegramId })
          .from(trialClaims)
          .where(
            and(
              eq(trialClaims.panelId, cfg.panelId),
              eq(trialClaims.configUsername, cfg.configUsername),
              inArray(trialClaims.status, ['pending', 'compensating'])
            )
          )
          .limit(1);
        if (activeTrial) {
          skipped += 1;
          continue;
        }

        // Fail-closed, lock-protected local + active-intent + live guards evaluated atomically inside withConfigLock
        const wasDeleted = await this.deps.configService.deleteConfigCompletely(
          cfg.configUsername,
          cfg.panelId,
          {
            checkActiveIntents: true,
            abortIfLocal: (local) => {
              if (local.panelStatus === 'active') return true;
              if (local.cleanupHoldUntil && local.cleanupHoldUntil.getTime() > Date.now()) {
                return true;
              }
              return false;
            },
            ...(verifyLive
              ? {
                  abortIfRemote: (live) => {
                    if (live.status === 'active') return true;
                    // Guard against expired/limited/disabled configs that were renewed into on_hold,
                    // while still allowing admins who explicitly selected `on_hold` configs to delete them.
                    if (live.status === 'on_hold' && cfg.panelStatus !== 'on_hold') return true;
                    if (
                      cfg.panelStatus === 'expired' &&
                      live.expire !== null &&
                      live.expire > nowSec
                    ) {
                      return true;
                    }
                    return false;
                  },
                }
              : {}),
          }
        );
        if (wasDeleted) {
          deleted += 1;
        } else {
          skipped += 1;
        }
      } catch (err) {
        logger.warn(
          { err, configId: cfg.id, panelId: cfg.panelId, configUsername: cfg.configUsername },
          'CleanupService: failed to delete expired config candidate'
        );
        failed += 1;
      }
    }

    await db.insert(auditLogs).values({
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorTelegramId: params.actorTelegramId,
      action: 'admin_cleanup_expired_configs',
      entityType: 'cleanup',
      entityId: 'expired_configs',
      metadata: JSON.stringify({
        requested: uniqueIds.length,
        deleted,
        skipped,
        failed,
        verifyLive,
      }),
    });

    return { deleted, skipped, failed };
  }

  async updateCleanupSettings(
    updates: Record<string, string>,
    actorTelegramId: number
  ): Promise<void> {
    if (!this.deps.translationService) throw new Error('TRANSLATION_SERVICE_UNAVAILABLE');
    const allowed = new Set<string>(CLEANUP_SETTING_KEYS);
    const filtered: Record<string, string> = {};
    for (const [k, v] of Object.entries(updates)) {
      if (!allowed.has(k) || typeof v !== 'string') continue;
      const clean = v.trim();
      if (
        k === 'expired_cleanup_enabled' ||
        k === 'expired_cleanup_include_limited' ||
        k === 'expired_cleanup_exclude_vip'
      ) {
        const lower = clean.toLowerCase();
        if (lower !== 'true' && lower !== 'false') {
          throw new Error(`INVALID_CLEANUP_SETTING:${k}`);
        }
        filtered[k] = lower;
      } else if (k === 'expired_cleanup_grace_days') {
        const normalized = clean
          .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
          .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660));
        if (!/^\d+$/u.test(normalized)) {
          throw new Error('INVALID_CLEANUP_SETTING:expired_cleanup_grace_days');
        }
        const days = Number(normalized);
        if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
          throw new Error('INVALID_CLEANUP_SETTING:expired_cleanup_grace_days');
        }
        filtered[k] = String(days);
      }
    }

    if (Object.keys(filtered).length > 0) {
      // Preserve mandatory safety floor: enabling auto-cleanup stamps expired_cleanup_enabled_at
      // so pre-existing expired services always receive a full grace window before deletion.
      const wasEnabled =
        this.deps.translationService
          .getSetting('expired_cleanup_enabled', 'false')
          .trim()
          .toLowerCase() === 'true';
      if (filtered.expired_cleanup_enabled === 'true' && !wasEnabled) {
        filtered.expired_cleanup_enabled_at = new Date().toISOString();
      }

      await this.deps.translationService.updateSettings(filtered);
      await getDb()
        .insert(auditLogs)
        .values({
          id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId,
          action: 'admin_update_cleanup_settings',
          entityType: 'settings',
          entityId: 'expired_cleanup',
          metadata: JSON.stringify(filtered),
        });
    }
  }

  async getOrphanSummary(): Promise<OrphanQueueCounts> {
    const rows = await getDb()
      .select({
        kind: configReconciliationIssues.kind,
        status: configReconciliationIssues.status,
        value: count(),
      })
      .from(configReconciliationIssues)
      .groupBy(configReconciliationIssues.kind, configReconciliationIssues.status);

    let remoteUnbound = 0;
    let localMissingRemote = 0;
    let ignored = 0;
    let resolved = 0;
    for (const row of rows) {
      const num = Number(row.value) || 0;
      if (row.status === 'open') {
        if (row.kind === 'remote_unbound') remoteUnbound += num;
        else if (row.kind === 'local_missing_remote') localMissingRemote += num;
      } else if (row.status === 'ignored') {
        ignored += num;
      } else if (row.status === 'resolved') {
        resolved += num;
      }
    }
    return {
      openTotal: remoteUnbound + localMissingRemote,
      remoteUnbound,
      localMissingRemote,
      ignored,
      resolved,
    };
  }

  async listOrphans(status: 'open' | 'ignored' | 'resolved' = 'open', limit = 200) {
    const db = getDb();
    const rows = await db
      .select()
      .from(configReconciliationIssues)
      .where(eq(configReconciliationIssues.status, status))
      .orderBy(desc(configReconciliationIssues.lastSeenAt))
      .limit(Math.max(1, Math.min(limit, 200)));

    // Collect local owners + probable owner Telegram IDs embedded in configUsername (e.g. u6698253699_1)
    const userIdsToFetch = new Set<number>();
    const parsedByIssue = new Map<string, number>();
    for (const row of rows) {
      if (row.localOwnerTelegramId && row.localOwnerTelegramId > 0) {
        userIdsToFetch.add(row.localOwnerTelegramId);
      }
      const match = /(?:^|[^0-9])([1-9]\d{5,14})(?:[^0-9]|$)/u.exec(row.configUsername);
      if (match) {
        const candidateId = Number(match[1]);
        if (Number.isSafeInteger(candidateId) && candidateId > 0) {
          userIdsToFetch.add(candidateId);
          parsedByIssue.set(row.id, candidateId);
        }
      }
    }

    const userById = new Map<number, OrphanUserSummary>();
    if (userIdsToFetch.size > 0) {
      const foundUsers = await db
        .select({
          telegramId: users.telegramId,
          firstName: users.firstName,
          lastName: users.lastName,
          username: users.username,
          isBanned: users.isBanned,
        })
        .from(users)
        .where(inArray(users.telegramId, Array.from(userIdsToFetch)));
      for (const u of foundUsers) {
        userById.set(u.telegramId, {
          telegramId: u.telegramId,
          firstName: u.firstName ?? null,
          lastName: u.lastName ?? null,
          username: u.username ?? null,
          isBanned: Boolean(u.isBanned),
        });
      }
    }

    return rows.map((r) => {
      const candidate = parsedByIssue.get(r.id);
      const suggestedUser = candidate ? (userById.get(candidate) ?? null) : null;
      const validSuggestion = suggestedUser && !suggestedUser.isBanned ? suggestedUser : null;
      const localOwner = r.localOwnerTelegramId
        ? (userById.get(r.localOwnerTelegramId) ?? null)
        : null;
      return {
        ...r,
        suggestedOwnerTelegramId: validSuggestion ? validSuggestion.telegramId : null,
        suggestedOwner: validSuggestion,
        localOwner,
      };
    });
  }

  async getOrphanSnapshot(issueId: string) {
    if (!this.deps.configReconciliationService) {
      throw new Error('RECONCILIATION_SERVICE_UNAVAILABLE');
    }
    const db = getDb();
    const [issue] = await db
      .select()
      .from(configReconciliationIssues)
      .where(eq(configReconciliationIssues.id, issueId))
      .limit(1);
    if (!issue) throw new Error('ORPHAN_ISSUE_NOT_FOUND');

    const snapshot = await this.deps.configReconciliationService.getRemoteServiceSnapshot(
      issue.panelId,
      issue.configUsername,
      issue.remoteUserId
    );

    let noteSuggestedOwner: OrphanUserSummary | null = null;
    if (snapshot?.note) {
      const match = /(?:^|[^0-9])([1-9]\d{5,14})(?:[^0-9]|$)/u.exec(snapshot.note);
      if (match?.[1]) {
        const candidateId = Number(match[1]);
        if (Number.isSafeInteger(candidateId) && candidateId > 0) {
          const [found] = await db
            .select({
              telegramId: users.telegramId,
              firstName: users.firstName,
              lastName: users.lastName,
              username: users.username,
              isBanned: users.isBanned,
            })
            .from(users)
            .where(eq(users.telegramId, candidateId))
            .limit(1);
          if (found && !found.isBanned) {
            noteSuggestedOwner = {
              telegramId: found.telegramId,
              firstName: found.firstName ?? null,
              lastName: found.lastName ?? null,
              username: found.username ?? null,
              isBanned: false,
            };
          }
        }
      }
    }

    return { snapshot, noteSuggestedOwner };
  }

  async scanOrphans() {
    if (!this.deps.configReconciliationService) {
      throw new Error('RECONCILIATION_SERVICE_UNAVAILABLE');
    }
    const result = await this.deps.configReconciliationService.scan();
    const [issues, summary] = await Promise.all([
      this.listOrphans('open'),
      this.getOrphanSummary(),
    ]);
    const scanned = (result.localMissingRemote ?? 0) + (result.remoteUnbound ?? 0);
    return { scanned, issues, summary, failedPanels: result.failedPanels };
  }

  async resolveOrphan(params: {
    issueId: string;
    action: 'bind' | 'ignore' | 'reopen' | 'delete';
    targetTelegramId?: number;
    actorTelegramId: number;
  }): Promise<void> {
    if (!this.deps.configReconciliationService) {
      throw new Error('RECONCILIATION_SERVICE_UNAVAILABLE');
    }
    const db = getDb();
    const [issue] = await db
      .select()
      .from(configReconciliationIssues)
      .where(eq(configReconciliationIssues.id, params.issueId))
      .limit(1);
    if (!issue) throw new Error('ORPHAN_ISSUE_NOT_FOUND');
    if (issue.status === 'resolved') {
      throw new Error('ORPHAN_ISSUE_ALREADY_RESOLVED');
    }

    if (params.action === 'ignore') {
      const ok = await this.deps.configReconciliationService.ignoreIssue(
        issue.id,
        params.actorTelegramId
      );
      if (!ok) throw new Error('ORPHAN_ISSUE_NOT_OPEN');
      return;
    }

    if (params.action === 'reopen') {
      const ok = await this.deps.configReconciliationService.unignoreIssue(
        issue.id,
        params.actorTelegramId
      );
      if (!ok) throw new Error('ORPHAN_ISSUE_NOT_IGNORED');
      return;
    }

    if (params.action === 'bind') {
      if (issue.kind !== 'remote_unbound') {
        throw new Error('ORPHAN_ACTION_NOT_APPLICABLE');
      }
      if (
        !params.targetTelegramId ||
        !Number.isSafeInteger(params.targetTelegramId) ||
        params.targetTelegramId <= 0
      ) {
        throw new Error('TARGET_TELEGRAM_ID_REQUIRED');
      }
      const bound = await this.deps.configReconciliationService.assignRemoteUnbound(
        issue.id,
        params.targetTelegramId,
        params.actorTelegramId
      );
      if (!bound) throw new Error('ORPHAN_ACTION_NOT_APPLICABLE');
      return;
    }

    // action === 'delete'
    if (issue.kind === 'remote_unbound') {
      if (!this.deps.panelRegistry) {
        throw new Error('PANEL_REGISTRY_UNAVAILABLE');
      }
      if (!issue.remoteCreatedAt?.trim()) {
        throw new Error('CONFIG_INCARNATION_UNVERIFIED');
      }
      await withConfigLock(issue.panelId, issue.configUsername, async (lease) => {
        // Re-check inside lock that the config wasn't bound locally since the scan
        const [existingLocal] = await db
          .select({ id: userConfigs.id })
          .from(userConfigs)
          .where(
            and(
              eq(userConfigs.panelId, issue.panelId),
              eq(userConfigs.configUsername, issue.configUsername)
            )
          )
          .limit(1);
        if (existingLocal) {
          throw new Error('CONFIG_ALREADY_BOUND');
        }

        // Block deletion if any non-terminal intent, trial claim, or unclaimed grant references this config
        const [activePurchase] = await db
          .select({ id: purchaseIntents.id })
          .from(purchaseIntents)
          .where(
            and(
              eq(purchaseIntents.panelId, issue.panelId),
              eq(purchaseIntents.configUsername, issue.configUsername),
              inArray(purchaseIntents.status, [
                'pending',
                'reconciliation_required',
                'needs_manual_review',
              ])
            )
          )
          .limit(1);
        if (activePurchase) {
          throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');
        }
        const [activeRefund] = await db
          .select({ id: refundIntents.id })
          .from(refundIntents)
          .where(
            and(
              eq(refundIntents.panelId, issue.panelId),
              eq(refundIntents.configUsername, issue.configUsername),
              inArray(refundIntents.status, ['pending', 'reconciliation_required'])
            )
          )
          .limit(1);
        if (activeRefund) {
          throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');
        }
        const [activeTrial] = await db
          .select({ telegramId: trialClaims.telegramId })
          .from(trialClaims)
          .where(
            and(
              eq(trialClaims.panelId, issue.panelId),
              eq(trialClaims.configUsername, issue.configUsername),
              inArray(trialClaims.status, ['pending', 'compensating', 'review_required'])
            )
          )
          .limit(1);
        if (activeTrial) {
          throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');
        }
        const [unclaimedGrant] = await db
          .select({ id: pendingUsernameGrants.id })
          .from(pendingUsernameGrants)
          .where(
            and(
              eq(pendingUsernameGrants.assignedConfigPanelId, issue.panelId),
              eq(pendingUsernameGrants.assignedConfigUsername, issue.configUsername),
              isNull(pendingUsernameGrants.claimedAt)
            )
          )
          .limit(1);
        if (unclaimedGrant) {
          throw new Error('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');
        }

        const service = this.deps.panelRegistry!.getService(issue.panelId);
        let deleteRemote = true;
        let resolvedRemoteUserId: number | null = issue.remoteUserId ?? null;
        try {
          const remote = await rebeccaGetUser(service, {
            username: issue.configUsername,
            remoteUserId: issue.remoteUserId,
          });
          if (
            hasValidRemoteUserId(issue.remoteUserId) &&
            hasValidRemoteUserId(remote.id) &&
            issue.remoteUserId !== remote.id
          ) {
            throw new Error('CONFIG_INCARNATION_MISMATCH');
          }
          if (hasValidRemoteUserId(remote.id)) {
            resolvedRemoteUserId = remote.id;
          }
          const observedFp = remoteFingerprint(remote);
          if (!observedFp) {
            throw new Error('CONFIG_INCARNATION_UNVERIFIED');
          }
          if (observedFp !== issue.remoteCreatedAt) {
            throw new Error('CONFIG_INCARNATION_MISMATCH');
          }
        } catch (err) {
          if (err instanceof RebeccaApiError && err.status === 404) {
            deleteRemote = false;
          } else {
            throw err;
          }
        }

        if (deleteRemote) {
          lease.assertLeaseHeld();
          try {
            await rebeccaDeleteUser(service, {
              username: issue.configUsername,
              remoteUserId: resolvedRemoteUserId,
            });
          } catch (err) {
            if (!(err instanceof RebeccaApiError && err.status === 404)) {
              throw err;
            }
          }
        }

        const now = new Date();
        await db
          .update(configReconciliationIssues)
          .set({ status: 'resolved', resolvedAt: now, lastSeenAt: now })
          .where(eq(configReconciliationIssues.id, issue.id));
        await db.insert(auditLogs).values({
          id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: params.actorTelegramId,
          action: 'orphan_remote_service_deleted',
          entityType: 'config_reconciliation_issue',
          entityId: issue.id,
          metadata: JSON.stringify({
            panelId: issue.panelId,
            configUsername: issue.configUsername,
          }),
        });
      });
    } else {
      const removed = await this.deps.configReconciliationService.removeLocalMissing(
        issue.id,
        params.actorTelegramId
      );
      if (!removed) throw new Error('ORPHAN_ACTION_NOT_APPLICABLE');
    }
  }

  async bulkResolveOrphans(params: {
    issueIds: string[];
    action: 'ignore' | 'reopen' | 'delete';
    actorTelegramId: number;
  }): Promise<{ succeeded: number; skipped: number; failed: number }> {
    const uniqueIds = Array.from(new Set(params.issueIds.filter(Boolean))).slice(0, 50);
    let succeeded = 0;
    let skipped = 0;
    let failed = 0;
    for (const issueId of uniqueIds) {
      try {
        await this.resolveOrphan({
          issueId,
          action: params.action,
          actorTelegramId: params.actorTelegramId,
        });
        succeeded += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (
          msg === 'ORPHAN_ISSUE_NOT_FOUND' ||
          msg === 'ORPHAN_ISSUE_ALREADY_RESOLVED' ||
          msg === 'ORPHAN_ISSUE_NOT_OPEN' ||
          msg === 'ORPHAN_ISSUE_NOT_IGNORED' ||
          msg === 'ORPHAN_ACTION_NOT_APPLICABLE' ||
          msg === 'ORPHAN_REMOTE_REAPPEARED'
        ) {
          skipped += 1;
        } else {
          logger.warn({ err, issueId, action: params.action }, 'Bulk orphan resolve item failed');
          failed += 1;
        }
      }
    }
    return { succeeded, skipped, failed };
  }

  async establishOrphanBaseline(actorTelegramId: number) {
    if (!this.deps.configReconciliationService) {
      throw new Error('RECONCILIATION_SERVICE_UNAVAILABLE');
    }
    return this.deps.configReconciliationService.establishRemoteBaseline(actorTelegramId);
  }

  async cleanAllLocalMissingOrphans(actorTelegramId: number) {
    if (!this.deps.configReconciliationService) {
      throw new Error('RECONCILIATION_SERVICE_UNAVAILABLE');
    }
    return this.deps.configReconciliationService.removeAllLocalMissing(actorTelegramId);
  }

  async listManualReview() {
    return listManualReviewIntents(100);
  }

  async resolveManualReview(params: {
    intentId: string;
    resolution: 'complete' | 'refund_release';
    note?: string;
    actorTelegramId: number;
  }): Promise<ManualReviewResolutionResult> {
    return resolveManualReviewIntent({
      intentId: params.intentId,
      resolution: params.resolution,
      note: params.note,
      actorTelegramId: params.actorTelegramId,
      panels: this.deps.panelRegistry,
      promoService: this.deps.promoService,
      inventoryService: this.deps.inventoryService,
      referralService: this.deps.referralService,
      invalidateUserCache: this.deps.invalidateUserCache,
    });
  }

  async runManualDataPrune(actorTelegramId: number) {
    let summary: Awaited<ReturnType<typeof runDataPruningSweep>> | null = null;
    const ran = await jobRunner.run('data-pruning', async () => {
      summary = await runDataPruningSweep(new Date());
    });
    if (!ran || !summary) {
      throw new Error('DATA_PRUNING_ALREADY_RUNNING');
    }
    const finalSummary = summary as Awaited<ReturnType<typeof runDataPruningSweep>>;
    await getDb()
      .insert(auditLogs)
      .values({
        id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId,
        action: 'admin_manual_data_prune',
        entityType: 'maintenance',
        entityId: 'data_pruning',
        metadata: JSON.stringify({
          totalDeleted: finalSummary.totalDeleted,
          deletedByTable: finalSummary.deletedByTable,
        }),
      });
    return {
      success: true,
      summary: finalSummary.deletedByTable,
      totalDeleted: finalSummary.totalDeleted,
    };
  }
}

export { sql };
