/**
 * Helper for detaching long-running Telegram UI operations (animations, panel
 * orphan scans, manual backups, SSL/DNS probes) from the grammY update loop so
 * they never stall per-chat `sequentialize` queues or polling/webhook workers.
 */
import type { Api, InlineKeyboard } from 'grammy';
import { logger } from '../infra/logger.js';

const activeTaskKeys = new Set<string>();

/**
 * Launch an asynchronous background task deduplicated by `taskKey`.
 * Returns `false` if a task with the same key is already in flight.
 */
export function launchDetachedTelegramTask(taskKey: string, task: () => Promise<void>): boolean {
  if (activeTaskKeys.has(taskKey)) {
    return false;
  }
  activeTaskKeys.add(taskKey);
  void Promise.resolve()
    .then(task)
    .catch((err) => {
      logger.error({ err, taskKey }, 'Detached Telegram background task failed');
    })
    .finally(() => {
      activeTaskKeys.delete(taskKey);
    });
  return true;
}

/** Check whether a named detached task is currently running. */
export function isDetachedTelegramTaskRunning(taskKey: string): boolean {
  return activeTaskKeys.has(taskKey);
}

/**
 * Update a Telegram screen from a detached task without touching `ctx.session`
 * (which may already have been persisted when the update handler returned).
 */
export async function deliverDetachedScreen(
  api: Pick<Api, 'editMessageText' | 'sendMessage'>,
  chatId: number | undefined,
  messageId: number | undefined,
  text: string,
  replyMarkup?: InlineKeyboard
): Promise<void> {
  if (!chatId) return;
  const opts = {
    parse_mode: 'Markdown' as const,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  if (messageId) {
    try {
      await api.editMessageText(chatId, messageId, text, opts);
      return;
    } catch {
      // Fall back to sending a fresh message if the original was deleted/uneditable.
    }
  }
  try {
    await api.sendMessage(chatId, text, opts);
  } catch (err) {
    logger.debug({ err, chatId }, 'Failed to deliver detached Telegram screen');
  }
}
