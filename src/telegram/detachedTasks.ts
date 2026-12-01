/**
 * Helper for detaching long-running Telegram UI operations (animations, panel
 * orphan scans, manual backups, SSL/DNS probes) from the grammY update loop so
 * they never stall per-chat `sequentialize` queues or polling/webhook workers.
 *
 * Breaks inherited `AsyncLocalStorage` contexts (`uiTracking` &
 * `sessionSnapshotStorage`) and guards screen delivery with a per-chat
 * `screenRevision` so background tasks never overwrite a screen the user has
 * since navigated away to.
 */
import type { Api, InlineKeyboard } from 'grammy';
import type { SupportedLocale } from '../domain/services/TranslationService.js';
import { logger } from '../infra/logger.js';
import { runOutsideSessionContext } from '../infra/sessionAdapter.js';
import { resolveContextLocale } from './locale.js';
import type { ConversationContext, MenuContext } from './types.js';
import {
  getChatScreenRevision,
  isChatScreenRevisionCurrent,
  registerDurablePushMessage,
  runOutsideUiTracking,
  withUiMessageRole,
} from './ui.js';

const activeTaskKeys = new Set<string>();

export interface DetachedTaskSnapshot {
  readonly chatId: number | undefined;
  readonly messageId: number | undefined;
  readonly locale: SupportedLocale;
  readonly expectedRevision: number;
  /** Frozen minimal render context with services & locale only — never holds a live `ctx` or `session`. */
  readonly renderCtx: ConversationContext;
}

export interface DeliverDetachedScreenOptions {
  /** Monotonic chat screen revision captured when the detached task launched. */
  expectedRevision?: number;
}

/**
 * Execute a callback completely outside Telegram's per-update AsyncLocalStorage
 * scopes (`uiTracking` and `sessionSnapshotStorage`).
 */
export function runOutsideTelegramContexts<R>(fn: () => R): R {
  return runOutsideSessionContext(() => runOutsideUiTracking(fn));
}

/**
 * Capture an immutable snapshot of chat/message/locale/revision state before
 * launching a detached background task so the closure never retains a live `ctx`.
 */
export function createDetachedTaskSnapshot(ctx: MenuContext): DetachedTaskSnapshot {
  const chatId = ctx.chat?.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  const locale = resolveContextLocale(ctx);
  const expectedRevision = getChatScreenRevision(chatId);
  const renderCtx = Object.freeze({
    services: ctx.services,
    userLocale: locale,
  }) as ConversationContext;
  return Object.freeze({
    chatId,
    messageId,
    locale,
    expectedRevision,
    renderCtx,
  });
}

/**
 * Launch an asynchronous background task deduplicated by `taskKey`.
 * Breaks ALS inheritance before scheduling the microtask so background API
 * calls never attach to a dead update's UI tracking or session snapshot.
 * Returns `false` if a task with the same key is already in flight.
 */
export function launchDetachedTelegramTask(taskKey: string, task: () => Promise<void>): boolean {
  if (activeTaskKeys.has(taskKey)) {
    return false;
  }
  activeTaskKeys.add(taskKey);
  runOutsideTelegramContexts(() => {
    void Promise.resolve()
      .then(task)
      .catch((err) => {
        logger.error({ err, taskKey }, 'Detached Telegram background task failed');
      })
      .finally(() => {
        activeTaskKeys.delete(taskKey);
      });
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
 *
 * When `options.expectedRevision` no longer matches the chat's current screen
 * revision (the user navigated to another menu while the task ran), this NEVER
 * overwrites the user's active screen — instead it sends the completion result
 * as an independent durable notification card via `withUiMessageRole('notification', ...)`.
 */
export async function deliverDetachedScreen(
  api: Pick<Api, 'editMessageText' | 'sendMessage'>,
  chatId: number | undefined,
  messageId: number | undefined,
  text: string,
  replyMarkup?: InlineKeyboard,
  options?: DeliverDetachedScreenOptions
): Promise<'edited' | 'notified' | 'failed'> {
  if (!chatId) return 'failed';
  const opts = {
    parse_mode: 'Markdown' as const,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  const navigatedAway =
    options?.expectedRevision !== undefined &&
    !isChatScreenRevisionCurrent(chatId, options.expectedRevision);

  if (messageId && !navigatedAway) {
    try {
      await api.editMessageText(chatId, messageId, text, opts);
      return 'edited';
    } catch {
      // Fall back to sending an independent notification card if original was deleted/uneditable.
    }
  }
  try {
    const sent = await withUiMessageRole('notification', () => api.sendMessage(chatId, text, opts));
    registerDurablePushMessage(
      chatId,
      typeof sent === 'object' && sent && 'message_id' in sent
        ? (sent as { message_id?: number }).message_id
        : undefined
    );
    return 'notified';
  } catch (err) {
    logger.debug({ err, chatId }, 'Failed to deliver detached Telegram screen');
    return 'failed';
  }
}
