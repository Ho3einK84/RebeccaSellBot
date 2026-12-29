import { InlineKeyboard, type Api } from 'grammy';
import {
  parseRichButtons,
  type BroadcastJob,
  type BroadcastService,
  type RichBroadcastButton,
} from '../domain/services/BroadcastService.js';
import { formatWebAppLaunchUrl } from '../infra/appBasePath.js';
import { logger } from '../infra/logger.js';
import { isEntityParseError } from '../telegram/rendering.js';
import { convertLegacyMarkdownToHtml, stripTelegramHtmlTags } from '../telegram/richHtml.js';
import { forEachConcurrent, jobRunner } from './workerRuntime.js';
import { extractRetryAfterSeconds, sleepWithSignal } from './telegramErrors.js';

export function buildBroadcastInlineKeyboard(
  buttons: readonly (readonly RichBroadcastButton[])[],
  webAppUrl?: string,
  options: { channelMode?: boolean; botUsername?: string | null } = {}
): InlineKeyboard | undefined {
  if (!buttons || buttons.length === 0) return undefined;
  const kb = new InlineKeyboard();
  const cleanBotUsername = options.botUsername?.replace(/^@+/u, '').trim() || '';
  let added = 0;
  for (const row of buttons) {
    let rowCount = 0;
    for (const btn of row) {
      if (btn.kind === 'url' && btn.url) {
        kb.url(btn.text, btn.url);
        rowCount += 1;
      } else if (options.channelMode) {
        // Channels only accept URL buttons (web_app throws BUTTON_TYPE_INVALID and callback_data is blocked)
        if (cleanBotUsername) {
          const startParam =
            btn.kind === 'shop'
              ? 'shop'
              : btn.kind === 'trial'
                ? 'trial'
                : btn.kind === 'wallet'
                  ? 'wallet'
                  : '';
          const url = startParam
            ? `https://t.me/${cleanBotUsername}?start=${startParam}`
            : `https://t.me/${cleanBotUsername}`;
          kb.url(btn.text, url);
          rowCount += 1;
        }
      } else if (btn.kind === 'shop') {
        kb.text(btn.text, 'nav:shop');
        rowCount += 1;
      } else if (btn.kind === 'trial') {
        kb.text(btn.text, 'trial:claim');
        rowCount += 1;
      } else if (btn.kind === 'wallet') {
        kb.text(btn.text, 'nav:wallet');
        rowCount += 1;
      } else if (btn.kind === 'webapp' && webAppUrl) {
        kb.webApp(btn.text, formatWebAppLaunchUrl(webAppUrl));
        rowCount += 1;
      }
    }
    if (rowCount > 0) {
      kb.row();
      added += rowCount;
    }
  }
  return added > 0 ? kb : undefined;
}

export async function deliverRichTelegramMessage(
  telegramApi: Partial<Pick<Api, 'sendMessage' | 'sendPhoto' | 'sendVideo' | 'pinChatMessage'>> &
    Pick<Api, 'sendMessage'>,
  chatId: number | string,
  payload: {
    message: string;
    parseMode?: string | null;
    mediaType?: string | null;
    mediaFileId?: string | null;
    buttonsJson?: string | null;
    disableNotification?: boolean;
    pinMessage?: boolean;
  },
  options: {
    webAppUrl?: string;
    channelMode?: boolean;
    botUsername?: string | null;
    extraReplyMarkup?: InlineKeyboard;
  } = {}
): Promise<{ message_id?: number }> {
  const buttons = parseRichButtons(payload.buttonsJson);
  const replyMarkup =
    buildBroadcastInlineKeyboard(buttons, options.webAppUrl, {
      channelMode: options.channelMode,
      botUsername: options.botUsername,
    }) ?? options.extraReplyMarkup;

  // Convert explicit Markdown broadcasts/channel posts cleanly without auto-wrapping in <blockquote>
  let effectiveMessage = payload.message;
  let parseMode: 'HTML' | undefined;
  if (payload.parseMode === 'HTML') {
    parseMode = 'HTML';
  } else if (payload.parseMode === 'Markdown') {
    effectiveMessage = convertLegacyMarkdownToHtml(payload.message);
    parseMode = 'HTML';
  }

  const sendWithMode = async (
    text: string,
    mode: 'HTML' | undefined
  ): Promise<{ message_id?: number } | undefined> => {
    const extra: Record<string, unknown> = {};
    if (mode) extra.parse_mode = mode;
    if (replyMarkup) extra.reply_markup = replyMarkup;
    if (payload.disableNotification) extra.disable_notification = true;

    if (
      payload.mediaType === 'photo' &&
      payload.mediaFileId &&
      typeof telegramApi.sendPhoto === 'function'
    ) {
      return telegramApi.sendPhoto(chatId, payload.mediaFileId, {
        caption: text,
        ...extra,
      });
    }
    if (
      payload.mediaType === 'video' &&
      payload.mediaFileId &&
      typeof telegramApi.sendVideo === 'function'
    ) {
      return telegramApi.sendVideo(chatId, payload.mediaFileId, {
        caption: text,
        ...extra,
      });
    }
    if (Object.keys(extra).length > 0) {
      return telegramApi.sendMessage(chatId, text, extra);
    }
    return telegramApi.sendMessage(chatId, text);
  };

  let sent: { message_id?: number } | undefined;
  try {
    sent = await sendWithMode(effectiveMessage, parseMode);
  } catch (err) {
    if (parseMode && isEntityParseError(err)) {
      logger.warn(
        { chatId, parseMode, err },
        'Rich Telegram delivery entity parse failed; retrying safely as plain text'
      );
      sent = await sendWithMode(stripTelegramHtmlTags(effectiveMessage), undefined);
    } else {
      throw err;
    }
  }

  if (payload.pinMessage && sent?.message_id && typeof telegramApi.pinChatMessage === 'function') {
    await telegramApi
      .pinChatMessage(chatId, sent.message_id, {
        disable_notification: Boolean(payload.disableNotification),
      })
      .catch(() => undefined);
  }
  return sent ?? {};
}

const BROADCAST_MIN_IDLE_MS = 5_000;
const BROADCAST_MAX_IDLE_MS = 60_000;
const BROADCAST_BATCH_SIZE = 15;
const BROADCAST_CONCURRENCY = 3;
const BROADCAST_INTER_BATCH_DELAY_MS = 500;
const BROADCAST_MAX_RATE_LIMIT_RETRIES = 2;

let pollTimer: NodeJS.Timeout | null = null;
let stopController: AbortController | null = null;
let currentIdleDelayMs = BROADCAST_MIN_IDLE_MS;
let wakeCallback: (() => void) | null = null;

export interface ProcessBroadcastOptions {
  batchSize?: number;
  concurrency?: number;
  interBatchDelayMs?: number;
  signal?: AbortSignal;
  webAppUrl?: string;
}

/** Wake the idle broadcast worker immediately when a new job is queued. */
export function wakeBroadcastWorker(): void {
  wakeCallback?.();
}

export function startBroadcastWorker(
  broadcastService: BroadcastService,
  telegramApi: Api,
  options: { webAppUrl?: string; resolveWebAppUrl?: () => string | undefined } = {}
): void {
  stopBroadcastWorker();
  stopController = new AbortController();
  const workerSignal = stopController.signal;
  currentIdleDelayMs = BROADCAST_MIN_IDLE_MS;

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
      await jobRunner.run('broadcast-delivery', async (runnerSignal) => {
        const combinedSignal =
          typeof AbortSignal.any === 'function'
            ? AbortSignal.any([workerSignal, runnerSignal])
            : workerSignal;
        const resolvedWebAppUrl = options.resolveWebAppUrl?.() ?? options.webAppUrl;
        processedWork = await processNextBroadcast(broadcastService, telegramApi, {
          signal: combinedSignal,
          webAppUrl: resolvedWebAppUrl,
        });
      });
    } catch (err) {
      logger.error({ err }, 'Broadcast worker failed');
    }

    if (workerSignal.aborted) return;
    if (processedWork) {
      currentIdleDelayMs = BROADCAST_MIN_IDLE_MS;
      scheduleNext(500);
    } else {
      const delay = currentIdleDelayMs;
      currentIdleDelayMs = Math.min(BROADCAST_MAX_IDLE_MS, currentIdleDelayMs * 2);
      scheduleNext(delay);
    }
  };

  wakeCallback = () => {
    if (workerSignal.aborted) return;
    currentIdleDelayMs = BROADCAST_MIN_IDLE_MS;
    scheduleNext(0);
  };

  if (typeof broadcastService.registerJobQueuedHook === 'function') {
    broadcastService.registerJobQueuedHook(() => wakeBroadcastWorker());
  }

  // Slight cold-start jitter (2-5s) before first idle poll.
  scheduleNext(2_000 + Math.floor(Math.random() * 3_000));
  logger.info('Durable broadcast worker started (adaptive backoff + event wake-up)');
}

export function stopBroadcastWorker(): void {
  wakeCallback = null;
  if (stopController) {
    stopController.abort();
    stopController = null;
  }
  if (!pollTimer) return;
  clearTimeout(pollTimer);
  pollTimer = null;
}

export async function processNextBroadcast(
  broadcastService: BroadcastService,
  telegramApi: Pick<Api, 'sendMessage'> &
    Partial<Pick<Api, 'sendPhoto' | 'sendVideo' | 'pinChatMessage'>>,
  options: ProcessBroadcastOptions = {}
): Promise<boolean> {
  const batchSize = options.batchSize ?? BROADCAST_BATCH_SIZE;
  const concurrency = options.concurrency ?? BROADCAST_CONCURRENCY;
  const interBatchDelayMs = options.interBatchDelayMs ?? BROADCAST_INTER_BATCH_DELAY_MS;
  const signal = options.signal;

  if (signal?.aborted) return false;

  await broadcastService.requeueStaleClaims();
  const initial = await broadcastService.nextRunnableJob();
  if (!initial) return false;
  if (initial.status === 'cancel_requested') {
    await broadcastService.finalizeCancelled(initial.id);
    return true;
  }

  const running = await broadcastService.markRunning(initial.id);
  if (!running || running.status === 'cancel_requested') {
    if (running?.status === 'cancel_requested')
      await broadcastService.finalizeCancelled(running.id);
    return true;
  }

  let cooldownUntil = 0;

  for (;;) {
    if (signal?.aborted) return true;
    const current = await broadcastService.getJob(running.id);
    if (!current || current.status === 'completed' || current.status === 'cancelled') return true;
    if (current.status === 'cancel_requested') {
      await broadcastService.finalizeCancelled(current.id);
      return true;
    }

    const recipients = await broadcastService.claimBatch(current.id, batchSize);
    if (recipients.length === 0) {
      const finalized = await broadcastService.finalizeCompleted(current.id);
      return Boolean(finalized);
    }

    const pendingInBatch = new Set<number>(recipients);
    let longFloodWaitSeconds = 0;
    const batchAbortController = new AbortController();
    const onOuterAbort = () => batchAbortController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        batchAbortController.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }
    const batchSignal = batchAbortController.signal;

    try {
      await forEachConcurrent(
        recipients,
        concurrency,
        async (telegramId) => {
          for (let attempt = 0; ; attempt += 1) {
            if (batchSignal.aborted) return;
            const waitMs = cooldownUntil - Date.now();
            if (waitMs > 0) {
              const continued = await sleepWithSignal(waitMs, batchSignal);
              if (!continued) return;
            }

            try {
              const jobRow = current as Partial<BroadcastJob> & { message: string };
              const hasRichOptions =
                Boolean(jobRow.mediaFileId) ||
                Boolean(jobRow.buttonsJson) ||
                Boolean(jobRow.disableNotification) ||
                Boolean(jobRow.pinMessage) ||
                jobRow.parseMode === 'HTML' ||
                jobRow.parseMode === 'Markdown';
              if (hasRichOptions) {
                await deliverRichTelegramMessage(telegramApi, telegramId, jobRow, {
                  webAppUrl: options.webAppUrl,
                });
              } else {
                await telegramApi.sendMessage(telegramId, current.message);
              }
            } catch (err) {
              const retryAfter = extractRetryAfterSeconds(err);
              if (retryAfter !== undefined && attempt < BROADCAST_MAX_RATE_LIMIT_RETRIES) {
                if (retryAfter > 60) {
                  longFloodWaitSeconds = Math.max(longFloodWaitSeconds, retryAfter);
                  cooldownUntil = Math.max(cooldownUntil, Date.now() + retryAfter * 1000);
                  logger.warn(
                    { retryAfter, broadcastId: current.id, telegramId },
                    'Broadcast retry_after exceeds 60s lock budget; releasing remaining batch and pausing'
                  );
                  batchAbortController.abort();
                  return;
                }
                const backoffMs = retryAfter * 1000;
                cooldownUntil = Math.max(cooldownUntil, Date.now() + backoffMs);
                logger.warn(
                  { retryAfter, broadcastId: current.id, attempt: attempt + 1 },
                  'Broadcast rate limit reached; backing off before retry'
                );
                const continued = await sleepWithSignal(backoffMs, batchSignal);
                if (!continued) return;
                continue;
              }

              pendingInBatch.delete(telegramId);
              await broadcastService.markRecipientFailed(current.id, telegramId, err);
              logger.warn(
                { err, telegramId, broadcastId: current.id },
                'Broadcast recipient failed'
              );
              return;
            }

            // Separate DB status recording from Telegram send so a transient DB
            // failure never triggers duplicate message delivery or false failure.
            pendingInBatch.delete(telegramId);
            try {
              await broadcastService.markRecipientSent(current.id, telegramId);
            } catch (dbErr) {
              logger.error(
                { err: dbErr, telegramId, broadcastId: current.id },
                'Broadcast message delivered but failed to record sent status in DB'
              );
            }
            return;
          }
        },
        { signal: batchSignal, continueOnError: true }
      );
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
    }

    // Always release any unprocessed claimed recipients back to `pending` (both on
    // graceful shutdown AND on long FloodWait > 60s) instead of stranding them for 10 minutes.
    if (pendingInBatch.size > 0) {
      if (typeof broadcastService.releaseClaimedRecipients === 'function') {
        await broadcastService
          .releaseClaimedRecipients(current.id, [...pendingInBatch])
          .catch((err) => {
            logger.warn(
              { err, broadcastId: current.id, count: pendingInBatch.size },
              'Failed to release claimed broadcast recipients'
            );
          });
      }
    }

    if (signal?.aborted) {
      return true;
    }

    if (longFloodWaitSeconds > 0) {
      const pauseMs = Math.max(0, cooldownUntil - Date.now());
      if (pauseMs > 0) {
        const continued = await sleepWithSignal(pauseMs, signal);
        if (!continued) return true;
      }
      continue;
    }

    if (interBatchDelayMs > 0) {
      const continued = await sleepWithSignal(interBatchDelayMs, signal);
      if (!continued) return true;
    }
  }
}
