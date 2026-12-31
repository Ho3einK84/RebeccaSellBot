/**
 * 24h Smart "First-Use Nudge" worker.
 *
 * Checks configs provisioned 24–72 hours ago whose `first_use_checked_at` is
 * still NULL. If a live Rebecca API lookup confirms zero current and lifetime
 * traffic on an active or on-hold service, the worker atomically stamps
 * `first_use_checked_at` BEFORE sending a single friendly connection-guide
 * message (at-most-once delivery guarantee).
 */
import cron from 'node-cron';
import { InlineKeyboard, type Api } from 'grammy';
import { and, asc, eq, gt, gte, isNull, lte } from 'drizzle-orm';
import { firstUseNudgeEnabled } from '../domain/services/FeatureSettings.js';
import {
  RebeccaPanelNotConfiguredError,
  type RebeccaPanelRegistry,
} from '../domain/services/RebeccaPanelRegistry.js';
import { RebeccaOriginDownError, type RebeccaService } from '../domain/services/RebeccaService.js';
import type { SupportedLocale, TranslationService } from '../domain/services/TranslationService.js';
import { getDb } from '../infra/db.js';
import { logger } from '../infra/logger.js';
import { notificationDeliveries, userConfigs, users } from '../infra/schema.js';
import { callbackData } from '../telegram/callbackData.js';
import { buildUserScreen } from '../telegram/designSystem.js';
import { tForLocale, tmForLocale } from '../telegram/locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../telegram/rendering.js';
import { registerDurablePushMessage, withUiMessageRole } from '../telegram/ui.js';
import { jobRunner } from './workerRuntime.js';
import { PanelBulkSnapshotLoader } from './panelBulkSnapshot.js';

export const FIRST_USE_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const FIRST_USE_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const FIRST_USE_PAGE_SIZE = 200;

export interface FirstUseNudgeCandidate {
  id: string;
  telegramId: number;
  panelId: string;
  serviceId?: number | null;
  configUsername: string;
  remoteUserId?: number | null;
  remoteCreatedAt?: string | null;
  userLabel?: string | null;
  createdAt: Date;
  locale?: SupportedLocale;
  isBanned?: boolean;
}

/**
 * Scope first-use nudge dedupe keys to the exact config incarnation so a
 * recreated custom username is not suppressed by a deleted incarnation's row.
 */
export function buildFirstUseNudgeNotificationKey(
  candidate: Pick<FirstUseNudgeCandidate, 'id' | 'configUsername' | 'remoteCreatedAt'>
): string {
  const incarnation = candidate.remoteCreatedAt?.trim() || candidate.id;
  return `${candidate.configUsername}#${incarnation}`;
}

export interface FirstUseNudgeStore {
  listCandidates(windowStart: Date, windowEnd: Date): Promise<FirstUseNudgeCandidate[]>;
  listCandidatesPage?(
    windowStart: Date,
    windowEnd: Date,
    afterId: string | null,
    limit: number
  ): Promise<FirstUseNudgeCandidate[]>;
  /**
   * Atomically claim `first_use_checked_at` while it is still NULL.
   * Returns `true` only for the single caller that wins the claim.
   */
  claimFirstUseCheck(configId: string, now: Date): Promise<boolean>;
  /**
   * Durable dedupe guard in `notification_deliveries` (`notification_type = 'first_use_nudge'`).
   */
  recordDelivery?(candidate: FirstUseNudgeCandidate, now: Date): Promise<boolean>;
}

export interface FirstUseNudgeDeps {
  panels: Pick<RebeccaPanelRegistry, 'getService'> | RebeccaService;
  translationService: TranslationService;
  telegramApi: Pick<Api, 'sendMessage'>;
  supportUrl?: string;
  store?: FirstUseNudgeStore;
}

export interface FirstUseNudgeSummary {
  enabled: boolean;
  checked: number;
  nudged: number;
  stampedWithoutNudge: number;
  skippedErrors: number;
}

/** PostgreSQL-backed store for atomic first-use nudge claims and delivery dedupe. */
export class PostgresFirstUseNudgeStore implements FirstUseNudgeStore {
  async listCandidates(windowStart: Date, windowEnd: Date): Promise<FirstUseNudgeCandidate[]> {
    const all: FirstUseNudgeCandidate[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await this.listCandidatesPage(
        windowStart,
        windowEnd,
        cursor,
        FIRST_USE_PAGE_SIZE
      );
      if (page.length === 0) break;
      all.push(...page);
      if (page.length < FIRST_USE_PAGE_SIZE) break;
      cursor = page[page.length - 1]!.id;
    }
    return all;
  }

  async listCandidatesPage(
    windowStart: Date,
    windowEnd: Date,
    afterId: string | null,
    limit: number
  ): Promise<FirstUseNudgeCandidate[]> {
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
        createdAt: userConfigs.createdAt,
        locale: users.locale,
        isBanned: users.isBanned,
      })
      .from(userConfigs)
      .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
      .where(
        and(
          eq(users.isBanned, false),
          isNull(userConfigs.firstUseCheckedAt),
          gte(userConfigs.createdAt, windowStart),
          lte(userConfigs.createdAt, windowEnd),
          ...(afterId ? [gt(userConfigs.id, afterId)] : [])
        )
      )
      .orderBy(asc(userConfigs.id))
      .limit(limit);

    return rows.map(({ locale, ...row }) => ({
      ...row,
      locale: locale === 'en' || locale === 'fa' ? locale : undefined,
    }));
  }

  async claimFirstUseCheck(configId: string, now: Date): Promise<boolean> {
    const [claimed] = await getDb()
      .update(userConfigs)
      .set({ firstUseCheckedAt: now, updatedAt: now })
      .where(and(eq(userConfigs.id, configId), isNull(userConfigs.firstUseCheckedAt)))
      .returning({ id: userConfigs.id });
    return claimed !== undefined;
  }

  async recordDelivery(candidate: FirstUseNudgeCandidate, now: Date): Promise<boolean> {
    const [inserted] = await getDb()
      .insert(notificationDeliveries)
      .values({
        telegramId: candidate.telegramId,
        panelId: candidate.panelId,
        configUsername: buildFirstUseNudgeNotificationKey(candidate),
        notificationType: 'first_use_nudge',
        conditionActive: false,
        lastSentAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [
          notificationDeliveries.telegramId,
          notificationDeliveries.panelId,
          notificationDeliveries.configUsername,
          notificationDeliveries.notificationType,
        ],
      })
      .returning({ notificationType: notificationDeliveries.notificationType });
    return inserted !== undefined;
  }
}

/** Resolve support button destination from admin settings or environment fallback. */
export function resolveNudgeSupportUrl(
  translationService: Pick<TranslationService, 'getSetting'>,
  supportUrl?: string
): string | undefined {
  const dest = translationService.getSetting('support_destination', '').trim();
  if (dest) {
    if (/^[1-9]\d{4,16}$/u.test(dest)) {
      return `tg://user?id=${dest}`;
    }
    const candidateUsername = dest.startsWith('@') ? dest.slice(1) : dest;
    if (/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/u.test(candidateUsername)) {
      return `https://t.me/${candidateUsername}`;
    }
  }
  const trimmedFallback = supportUrl?.trim();
  if (trimmedFallback && /^(?:https?:\/\/|tg:\/\/)/iu.test(trimmedFallback)) {
    return trimmedFallback;
  }
  return undefined;
}

export async function runFirstUseNudgeCycle(
  deps: FirstUseNudgeDeps,
  now = new Date(),
  signal?: AbortSignal
): Promise<FirstUseNudgeSummary> {
  const summary: FirstUseNudgeSummary = {
    enabled: firstUseNudgeEnabled(deps.translationService),
    checked: 0,
    nudged: 0,
    stampedWithoutNudge: 0,
    skippedErrors: 0,
  };

  if (!summary.enabled) {
    return summary;
  }

  const store = deps.store ?? new PostgresFirstUseNudgeStore();
  const windowStart = new Date(now.getTime() - FIRST_USE_MAX_AGE_MS);
  const windowEnd = new Date(now.getTime() - FIRST_USE_MIN_AGE_MS);

  const downPanels = new Set<string>();
  const snapshotLoader = new PanelBulkSnapshotLoader(deps.panels, downPanels);
  const resolvedSupportUrl = resolveNudgeSupportUrl(deps.translationService, deps.supportUrl);
  const usePagination = typeof store.listCandidatesPage === 'function';
  let cursor: string | null = null;
  let fetchedAllLegacy = false;

  for (;;) {
    if (signal?.aborted) break;

    let candidates: FirstUseNudgeCandidate[];
    try {
      if (usePagination) {
        candidates = await store.listCandidatesPage!(
          windowStart,
          windowEnd,
          cursor,
          FIRST_USE_PAGE_SIZE
        );
      } else {
        if (fetchedAllLegacy) break;
        candidates = await store.listCandidates(windowStart, windowEnd);
        fetchedAllLegacy = true;
      }
    } catch (err) {
      logger.error({ err }, 'First-use nudge: failed to query candidate configs from DB');
      throw err;
    }

    if (candidates.length === 0) break;

    const candidatesByPanel = new Map<string, FirstUseNudgeCandidate[]>();
    for (const candidate of candidates) {
      if (candidate.isBanned) continue;
      const createdAtMs = candidate.createdAt.getTime();
      if (createdAtMs < windowStart.getTime() || createdAtMs > windowEnd.getTime()) continue;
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

    for (const candidate of candidates) {
      if (signal?.aborted) break;
      if (candidate.isBanned) continue;
      const createdAtMs = candidate.createdAt.getTime();
      if (createdAtMs < windowStart.getTime() || createdAtMs > windowEnd.getTime()) {
        continue;
      }

      if (downPanels.has(candidate.panelId)) {
        summary.skippedErrors += 1;
        continue;
      }

      summary.checked += 1;

      let remote;
      try {
        remote = await snapshotLoader.resolveCandidate(
          candidate,
          pageSnapshots.get(candidate.panelId) ?? null
        );
      } catch (err) {
        summary.skippedErrors += 1;
        if (err instanceof RebeccaPanelNotConfiguredError) {
          downPanels.add(candidate.panelId);
          logger.debug(
            { panelId: candidate.panelId, configUsername: candidate.configUsername },
            'First-use nudge: panel disabled or unconfigured, skipping remaining configs for panel'
          );
          continue;
        }
        if (err instanceof RebeccaOriginDownError) {
          downPanels.add(candidate.panelId);
          logger.warn(
            { panelId: candidate.panelId, configUsername: candidate.configUsername },
            'First-use nudge: Rebecca panel origin down, skipping remaining configs for panel'
          );
          continue;
        }
        logger.debug(
          { err, panelId: candidate.panelId, configUsername: candidate.configUsername },
          'First-use nudge: skipping config due to remote lookup error'
        );
        continue;
      }

      const usedTraffic = remote.used_traffic ?? 0;
      const lifetimeUsedTraffic = remote.lifetime_used_traffic ?? 0;
      const eligible =
        usedTraffic === 0 &&
        lifetimeUsedTraffic === 0 &&
        (remote.status === 'active' || remote.status === 'on_hold');

      if (!eligible) {
        try {
          await store.claimFirstUseCheck(candidate.id, now);
        } catch (err) {
          logger.warn(
            { err, configId: candidate.id, configUsername: candidate.configUsername },
            'First-use nudge: failed to stamp already-used config'
          );
        }
        summary.stampedWithoutNudge += 1;
        continue;
      }

      // At-most-once atomic claim MUST succeed before sending any Telegram message.
      let claimed: boolean;
      try {
        claimed = await store.claimFirstUseCheck(candidate.id, now);
      } catch (err) {
        summary.skippedErrors += 1;
        logger.warn(
          { err, configId: candidate.id, configUsername: candidate.configUsername },
          'First-use nudge: atomic claim failed'
        );
        continue;
      }
      if (!claimed) {
        continue;
      }

      if (store.recordDelivery) {
        try {
          const recorded = await store.recordDelivery(candidate, now);
          if (!recorded) {
            continue;
          }
        } catch (err) {
          summary.skippedErrors += 1;
          logger.warn(
            { err, configId: candidate.id, configUsername: candidate.configUsername },
            'First-use nudge: failed to record delivery dedupe row'
          );
          continue;
        }
      }

      const locale = candidate.locale ?? deps.translationService.resolveLocale();
      const trimmedLabel = candidate.userLabel?.trim();
      const messageText = buildUserScreen({
        emoji: '💡',
        title: tForLocale(deps.translationService, locale, 'subscription_first_use_nudge_title'),
        ...(trimmedLabel
          ? {
              primary: {
                emoji: '🏷️',
                label: tForLocale(deps.translationService, locale, 'subscription_label_field'),
                value: escapeTelegramMarkdown(trimmedLabel),
                inline: true,
              },
            }
          : {}),
        footer: tmForLocale(deps.translationService, locale, 'subscription_first_use_nudge_body', {
          username: sanitizeTelegramInlineCode(candidate.configUsername),
        }),
        direction: locale === 'fa' ? 'rtl' : 'ltr',
      });

      const keyboard = new InlineKeyboard().text(
        tForLocale(deps.translationService, locale, 'subscription_first_use_view_button'),
        callbackData('config', 'view', candidate.id)
      );
      const supportLabel = tForLocale(
        deps.translationService,
        locale,
        'subscription_first_use_support_button'
      );
      if (resolvedSupportUrl) {
        keyboard.row().url(supportLabel, resolvedSupportUrl);
      } else {
        keyboard.row().text(supportLabel, 'nav:main');
      }

      try {
        const sent = await withUiMessageRole('notification', () =>
          deps.telegramApi.sendMessage(candidate.telegramId, messageText, {
            parse_mode: 'Markdown',
            reply_markup: keyboard,
          })
        );
        registerDurablePushMessage(candidate.telegramId, sent?.message_id);
        summary.nudged += 1;
        logger.info(
          {
            telegramId: candidate.telegramId,
            panelId: candidate.panelId,
            configUsername: candidate.configUsername,
          },
          'First-use connection guide nudge delivered'
        );
      } catch (err) {
        summary.skippedErrors += 1;
        logger.warn(
          {
            errorName: err instanceof Error ? err.name : typeof err,
            telegramId: candidate.telegramId,
            configUsername: candidate.configUsername,
          },
          'First-use nudge: Telegram delivery failed after atomic claim'
        );
      }
    }

    if (!usePagination || candidates.length < FIRST_USE_PAGE_SIZE) break;
    cursor = candidates[candidates.length - 1]!.id;
  }

  logger.info(summary, 'First-use nudge cycle complete');
  return summary;
}

let task: ReturnType<typeof cron.schedule> | null = null;

export function startFirstUseNudgeJob(deps: FirstUseNudgeDeps, schedule = '40 * * * *'): void {
  stopFirstUseNudgeJob();
  const run = async (): Promise<void> => {
    try {
      await jobRunner.run('first-use-nudge', async (signal) => {
        await runFirstUseNudgeCycle(deps, new Date(), signal);
      });
    } catch (err) {
      logger.error({ err }, 'First-use nudge cron worker failed');
    }
  };

  task = cron.schedule(
    schedule,
    () => {
      void run();
    },
    { timezone: 'UTC' }
  );
  logger.info({ schedule }, 'First-use nudge cron worker started (hourly UTC)');
}

export function stopFirstUseNudgeJob(): void {
  if (task) {
    task.stop();
    task = null;
  }
}
