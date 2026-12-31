import type { Api } from 'grammy';
import type {
  ApplyBulkGiftItemOutcome,
  BulkGiftItem,
  BulkGiftJob,
  BulkGiftService,
} from '../domain/services/BulkGiftService.js';
import type { ConfigService } from '../domain/services/ConfigService.js';
import { formatTelegramConfigRef } from '../domain/services/TelegramFormatting.js';
import type { TranslationService } from '../domain/services/TranslationService.js';
import type { UserService } from '../domain/services/UserService.js';
import { logger } from '../infra/logger.js';
import { localizedNumberForLocale, resolveServiceLocale, tForLocale } from '../telegram/locale.js';
import { buildUserScreen } from '../telegram/designSystem.js';
import { escapeTelegramMarkdown } from '../telegram/rendering.js';
import { forEachConcurrent, jobRunner } from './workerRuntime.js';
import { extractRetryAfterSeconds, sleepWithSignal } from './telegramErrors.js';

const BULK_GIFT_MIN_IDLE_MS = 5_000;
const BULK_GIFT_MAX_IDLE_MS = 60_000;
const BULK_GIFT_BATCH_SIZE = 10;
const BULK_GIFT_CONCURRENCY = 2;
const BULK_GIFT_INTER_BATCH_DELAY_MS = 350;
const BULK_GIFT_MAX_RATE_LIMIT_RETRIES = 2;

let pollTimer: NodeJS.Timeout | null = null;
let stopController: AbortController | null = null;
let currentIdleDelayMs = BULK_GIFT_MIN_IDLE_MS;
let wakeCallback: (() => void) | null = null;

export interface BulkGiftWorkerDeps {
  bulkGiftService: BulkGiftService;
  telegramApi?: Pick<Api, 'sendMessage'>;
  userService?: Pick<UserService, 'getLocale'>;
  configService?: Pick<ConfigService, 'getConfigById'>;
  translationService?: TranslationService;
}

export interface ProcessBulkGiftOptions {
  batchSize?: number;
  concurrency?: number;
  interBatchDelayMs?: number;
  signal?: AbortSignal;
  telegramApi?: Pick<Api, 'sendMessage'>;
  userService?: Pick<UserService, 'getLocale'>;
  configService?: Pick<ConfigService, 'getConfigById'>;
  translationService?: TranslationService;
}

/** Wake the idle bulk-gift worker immediately when a new campaign is queued. */
export function wakeBulkGiftWorker(): void {
  wakeCallback?.();
}

export function startBulkGiftWorker(deps: BulkGiftWorkerDeps): void {
  stopBulkGiftWorker();
  stopController = new AbortController();
  const workerSignal = stopController.signal;
  currentIdleDelayMs = BULK_GIFT_MIN_IDLE_MS;

  const scheduleNext = (delayMs: number): void => {
    if (workerSignal.aborted) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void run();
    }, delayMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  };

  const run = async (): Promise<void> => {
    if (workerSignal.aborted) return;
    let processedWork = false;
    try {
      await jobRunner.run('bulk-gift-execution', async (runnerSignal) => {
        const combinedSignal =
          typeof AbortSignal.any === 'function'
            ? AbortSignal.any([workerSignal, runnerSignal])
            : workerSignal;
        processedWork = await processNextBulkGift(deps.bulkGiftService, {
          signal: combinedSignal,
          telegramApi: deps.telegramApi,
          userService: deps.userService,
          configService: deps.configService,
          translationService: deps.translationService,
        });
      });
    } catch (err) {
      logger.error({ err }, 'Bulk gift worker failed');
    }

    if (workerSignal.aborted) return;
    if (processedWork) {
      currentIdleDelayMs = BULK_GIFT_MIN_IDLE_MS;
      scheduleNext(500);
    } else {
      const delay = currentIdleDelayMs;
      currentIdleDelayMs = Math.min(BULK_GIFT_MAX_IDLE_MS, currentIdleDelayMs * 2);
      scheduleNext(delay);
    }
  };

  wakeCallback = () => {
    if (workerSignal.aborted) return;
    currentIdleDelayMs = BULK_GIFT_MIN_IDLE_MS;
    scheduleNext(0);
  };

  if (typeof deps.bulkGiftService.registerJobQueuedHook === 'function') {
    deps.bulkGiftService.registerJobQueuedHook(() => wakeBulkGiftWorker());
  }

  // Slight cold-start jitter (3-7s) before first idle poll.
  scheduleNext(3_000 + Math.floor(Math.random() * 4_000));
  logger.info('Durable bulk gift worker started (adaptive backoff + event wake-up)');
}

export function stopBulkGiftWorker(): void {
  wakeCallback = null;
  if (stopController) {
    stopController.abort();
    stopController = null;
  }
  if (!pollTimer) return;
  clearTimeout(pollTimer);
  pollTimer = null;
}

function formatGiftNotificationMessage(
  job: BulkGiftJob,
  item: BulkGiftItem,
  locale: 'fa' | 'en',
  translationService?: TranslationService,
  userLabel?: string | null
): { text: string; parseMode?: 'Markdown' } {
  const customMessage = job.notifyMessage?.trim() ?? '';
  const trimmedLabel = userLabel?.trim();
  if (!translationService) {
    const parts: string[] = [];
    if (job.giftGb > 0) parts.push(`+${job.giftGb} GB`);
    if (job.giftDays > 0) parts.push(`+${job.giftDays}d`);
    const summary = parts.join(' · ');
    const displayName = trimmedLabel
      ? `${item.configUsername} (${trimmedLabel})`
      : item.configUsername;
    return {
      text: `🎁 ${displayName} (${summary})\n\n${customMessage}`.trim(),
    };
  }

  const giftParts: string[] = [];
  if (job.giftGb > 0) {
    giftParts.push(
      `+${localizedNumberForLocale(job.giftGb, locale)} ${tForLocale(translationService, locale, 'traffic_unit_gb')}`
    );
  }
  if (job.giftDays > 0) {
    giftParts.push(
      `+${localizedNumberForLocale(job.giftDays, locale)} ${tForLocale(translationService, locale, 'days_unit')}`
    );
  }

  const screen = buildUserScreen({
    emoji: '🎁',
    title: tForLocale(translationService, locale, 'bulk_gift_user_notice_title'),
    subtitle: tForLocale(translationService, locale, 'bulk_gift_user_notice_subtitle'),
    primary: {
      emoji: '✨',
      label: tForLocale(translationService, locale, 'bulk_gift_user_notice_reward_label'),
      value: giftParts.join(' · '),
      inline: true,
    },
    sections: [
      {
        bullet: '',
        fields: [
          {
            label: tForLocale(translationService, locale, 'bulk_gift_user_notice_service_label'),
            value: formatTelegramConfigRef(item.configUsername, trimmedLabel),
          },
          ...(customMessage
            ? [
                {
                  value: escapeTelegramMarkdown(customMessage),
                },
              ]
            : []),
        ],
      },
    ],
  });

  return { text: screen, parseMode: 'Markdown' };
}

export async function processNextBulkGift(
  bulkGiftService: BulkGiftService,
  options: ProcessBulkGiftOptions = {}
): Promise<boolean> {
  const batchSize = options.batchSize ?? BULK_GIFT_BATCH_SIZE;
  const concurrency = options.concurrency ?? BULK_GIFT_CONCURRENCY;
  const interBatchDelayMs = options.interBatchDelayMs ?? BULK_GIFT_INTER_BATCH_DELAY_MS;
  const signal = options.signal;

  if (signal?.aborted) return false;

  await bulkGiftService.requeueStaleClaims();
  const initial = await bulkGiftService.nextRunnableJob();
  if (!initial) return false;
  if (initial.status === 'cancel_requested') {
    await bulkGiftService.finalizeCancelled(initial.id);
    return true;
  }

  const running = await bulkGiftService.markRunning(initial.id);
  if (!running || running.status === 'cancel_requested') {
    if (running?.status === 'cancel_requested') {
      await bulkGiftService.finalizeCancelled(running.id);
    }
    return true;
  }

  let notifyCooldownUntil = 0;

  for (;;) {
    if (signal?.aborted) return true;
    const current = await bulkGiftService.getJob(running.id);
    if (!current || current.status === 'completed' || current.status === 'cancelled') return true;
    if (current.status === 'cancel_requested') {
      await bulkGiftService.finalizeCancelled(current.id);
      return true;
    }

    const batch = await bulkGiftService.claimBatch(current.id, batchSize);
    if (batch.length === 0) {
      const finalized = await bulkGiftService.finalizeCompleted(current.id);
      return Boolean(finalized);
    }

    const pendingInBatch = new Set<string>(batch.map((item) => item.configId));
    const notifyAppliedItem = async (
      item: BulkGiftItem,
      outcome: { status: string; telegramId?: number }
    ): Promise<void> => {
      if (outcome.status !== 'applied') return;
      const notifyText = current.notifyMessage?.trim();
      if (!notifyText || !options.telegramApi) return;

      const notifyTelegramId =
        ('telegramId' in outcome && typeof outcome.telegramId === 'number'
          ? outcome.telegramId
          : undefined) ?? item.telegramId;
      const [locale, cfg] = await Promise.all([
        options.userService?.getLocale?.(notifyTelegramId).catch(() => undefined),
        options.configService?.getConfigById?.(item.configId).catch(() => undefined),
      ]);
      const resolvedLocale = locale ?? resolveServiceLocale(options.translationService);
      const formatted = formatGiftNotificationMessage(
        current,
        item,
        resolvedLocale,
        options.translationService,
        cfg?.userLabel ?? null
      );

      for (let attempt = 0; ; attempt += 1) {
        if (signal?.aborted) return;
        const waitMs = notifyCooldownUntil - Date.now();
        if (waitMs > 0) {
          const continued = await sleepWithSignal(Math.min(waitMs, 60_000), signal);
          if (!continued) return;
        }
        try {
          await options.telegramApi.sendMessage(
            notifyTelegramId,
            formatted.text,
            formatted.parseMode ? { parse_mode: formatted.parseMode } : undefined
          );
        } catch (err) {
          const retryAfter = extractRetryAfterSeconds(err);
          if (
            retryAfter !== undefined &&
            retryAfter <= 60 &&
            attempt < BULK_GIFT_MAX_RATE_LIMIT_RETRIES
          ) {
            const backoffMs = retryAfter * 1000;
            notifyCooldownUntil = Math.max(notifyCooldownUntil, Date.now() + backoffMs);
            logger.warn(
              {
                retryAfter,
                jobId: current.id,
                telegramId: notifyTelegramId,
                attempt: attempt + 1,
              },
              'Bulk gift notification rate limited; backing off before retry'
            );
            const continued = await sleepWithSignal(backoffMs, signal);
            if (!continued) return;
            continue;
          }
          logger.warn(
            { err, jobId: current.id, telegramId: notifyTelegramId, configId: item.configId },
            'Bulk gift notification failed after gift was applied'
          );
          return;
        }

        try {
          await bulkGiftService.markItemNotified(current.id, item.configId);
        } catch (dbErr) {
          logger.warn(
            { err: dbErr, jobId: current.id, configId: item.configId },
            'Bulk gift notification delivered but DB stamp failed'
          );
        }
        return;
      }
    };

    let itemsToApplyIndividually = batch;
    let bulkHandled: Array<{ item: BulkGiftItem; outcome: ApplyBulkGiftItemOutcome }> = [];
    if (typeof bulkGiftService.tryApplyBatchViaBulkAction === 'function') {
      try {
        const bulkResult = await bulkGiftService.tryApplyBatchViaBulkAction(current, batch);
        itemsToApplyIndividually = bulkResult.remaining;
        bulkHandled = bulkResult.handled;
      } catch (bulkErr) {
        // Never blindly re-apply the whole batch if an unexpected error escaped after
        // chunks may already have been dispatched; leave items in `processing` for
        // idempotent stale-claim recovery (`attempts >= 2`) unless none could have started.
        logger.error(
          { err: bulkErr, jobId: current.id, batchSize: batch.length },
          'Bulk gift batch action threw unexpectedly; deferring batch to stale-claim recovery to prevent double-gifting'
        );
        itemsToApplyIndividually = [];
      }
      for (const { item, outcome } of bulkHandled) {
        pendingInBatch.delete(item.configId);
        await notifyAppliedItem(item, outcome).catch((notifyErr) => {
          logger.warn(
            { err: notifyErr, jobId: current.id, configId: item.configId },
            'Bulk gift notification failed after bulk fast-path apply'
          );
        });
      }
    }

    await forEachConcurrent(
      itemsToApplyIndividually,
      concurrency,
      async (item) => {
        if (signal?.aborted) return;
        pendingInBatch.delete(item.configId);
        const outcome = await bulkGiftService.applyGiftToItem(current, item);
        await notifyAppliedItem(item, outcome);
      },
      { signal, continueOnError: true }
    );

    if (signal?.aborted && pendingInBatch.size > 0) {
      if (typeof bulkGiftService.releaseClaimedItems === 'function') {
        await bulkGiftService.releaseClaimedItems(current.id, [...pendingInBatch]).catch((err) => {
          logger.warn(
            { err, jobId: current.id, count: pendingInBatch.size },
            'Failed to release claimed bulk gift items during shutdown'
          );
        });
      }
      return true;
    }

    if (interBatchDelayMs > 0) {
      const continued = await sleepWithSignal(interBatchDelayMs, signal);
      if (!continued) return true;
    }
  }
}
