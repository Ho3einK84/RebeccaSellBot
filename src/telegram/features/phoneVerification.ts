/**
 * Stateless one-step Telegram phone verification flow.
 *
 * Security & privacy guarantee:
 * Never uses `@grammyjs/conversations` (`conversation.wait()`), so raw phone
 * numbers in `message.contact` are NEVER serialized into `grammy_sessions`
 * replay logs. Only a keyed HMAC-SHA256 hash is persisted by
 * `ContactVerificationService`, the contact message is immediately deleted,
 * `walletService.invalidateUserCache` is invoked on success, and the custom
 * `ReplyKeyboard` is explicitly removed on every exit path.
 */
import { InlineKeyboard, Keyboard } from 'grammy';
import { ContactVerificationService } from '../../domain/services/ContactVerificationService.js';
import type { BotServices, MenuContext, SessionData } from '../types.js';
import { t, tForLocale } from '../locale.js';
import {
  buildUserEmptyState,
  buildUserScreen,
  deleteConsumedInputMessage,
  forgetUiMessage,
  rememberUiMessage,
  renderScreen,
  safelyDeleteMessage,
  stripLeadingEmoji,
  withUiMessageRole,
} from '../ui.js';

export type PhoneVerifyReturnAction = 'trial' | 'shop' | 'custom_amount' | 'main';

export const PHONE_VERIFICATION_TTL_MS = 15 * 60 * 1000;

export function clearPendingPhoneVerification(session: SessionData | undefined): void {
  if (!session) return;
  delete session.pendingPhoneVerification;
  delete session.phoneVerifyReturnAction;
}

export function isPendingPhoneVerificationActive(
  session: SessionData | undefined,
  now = Date.now()
): boolean {
  const pending = session?.pendingPhoneVerification;
  if (!pending) return false;
  if (now - pending.createdAt > PHONE_VERIFICATION_TTL_MS) {
    clearPendingPhoneVerification(session);
    return false;
  }
  return true;
}

export function resolvePendingPhoneReturnAction(
  session: SessionData | undefined,
  now = Date.now()
): PhoneVerifyReturnAction | undefined {
  if (isPendingPhoneVerificationActive(session, now)) {
    return session?.pendingPhoneVerification?.returnAction;
  }
  return session?.phoneVerifyReturnAction;
}

function buildPhoneReplyKeyboard(ctx: MenuContext): Keyboard {
  return new Keyboard()
    .requestContact(t(ctx, 'button_share_phone'))
    .row()
    .text(t(ctx, 'button_cancel_phone'))
    .resized()
    .oneTime();
}

function buildPostVerifyKeyboard(
  ctx: MenuContext,
  returnAction: PhoneVerifyReturnAction | undefined,
  includeRetry = false
): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (includeRetry) {
    kb.text(t(ctx, 'button_share_phone'), 'phone:verify:start').row();
  } else if (returnAction === 'trial') {
    kb.text(t(ctx, 'trial_start_button'), 'trial:claim').row();
  } else if (returnAction === 'shop' || returnAction === 'custom_amount') {
    kb.text(t(ctx, 'menu_back_shop'), 'nav:shop').row();
  }
  kb.text(t(ctx, 'menu_back_main'), 'nav:main');
  return kb;
}

/**
 * Telegram only removes a custom ReplyKeyboard when a message carries
 * `{ remove_keyboard: true }`. Send a minimal temporary carrier and delete it
 * immediately so only the single inline-keyboard result screen remains in chat.
 */
async function removeReplyKeyboardSilently(
  ctx: MenuContext,
  placeholderText: string
): Promise<void> {
  try {
    const tmpMsg = await withUiMessageRole('prompt', () =>
      ctx.reply(placeholderText, {
        reply_markup: { remove_keyboard: true },
      })
    );
    const messageId =
      tmpMsg && typeof tmpMsg.message_id === 'number' ? tmpMsg.message_id : undefined;
    if (messageId === undefined) return;
    const deleted =
      ctx.api && typeof ctx.api.deleteMessage === 'function'
        ? await safelyDeleteMessage(ctx, messageId)
        : false;
    if (deleted) {
      if (ctx.session) forgetUiMessage(ctx.session, messageId);
    } else if (ctx.session) {
      rememberUiMessage(ctx.session, messageId, 'prompt');
    }
  } catch {
    // Best-effort keyboard dismissal
  }
}

/**
 * Send the stateless phone-share ReplyKeyboard prompt and store ONLY the
 * non-sensitive `returnAction` + timestamp in `ctx.session`.
 */
export async function startPhoneVerificationPrompt(
  ctx: MenuContext,
  returnAction?: PhoneVerifyReturnAction
): Promise<void> {
  const resolvedReturnAction =
    returnAction ??
    resolvePendingPhoneReturnAction(ctx.session) ??
    ctx.session?.phoneVerifyReturnAction;

  if (ctx.session) {
    ctx.session.pendingPhoneVerification = {
      ...(resolvedReturnAction ? { returnAction: resolvedReturnAction } : {}),
      createdAt: Date.now(),
    };
    delete ctx.session.phoneVerifyReturnAction;
  }

  const reasonText =
    resolvedReturnAction === 'trial'
      ? t(ctx, 'trial_phone_required')
      : resolvedReturnAction === 'shop' || resolvedReturnAction === 'custom_amount'
        ? t(ctx, 'purchase_phone_required')
        : undefined;

  const promptScreen = buildUserScreen({
    emoji: '📱',
    title: t(ctx, 'onboarding_phone_verify_title'),
    ...(reasonText ? { subtitle: reasonText } : {}),
    footer: t(ctx, 'onboarding_phone_verify_prompt'),
  });

  const promptMsg = await withUiMessageRole('prompt', () =>
    ctx.reply(promptScreen, {
      parse_mode: 'Markdown',
      reply_markup: buildPhoneReplyKeyboard(ctx),
    })
  );
  if (ctx.session && promptMsg && typeof promptMsg.message_id === 'number') {
    rememberUiMessage(ctx.session, promptMsg.message_id, 'prompt');
  }
}

/**
 * Handle a shared Telegram contact statelessly (both native bot ReplyKeyboard
 * and Mini App `WebApp.requestContact()`). Always deletes the incoming contact
 * message, validates strict `contact.user_id === from.id` ownership, calls
 * `walletService.invalidateUserCache` on success, and removes `ReplyKeyboard`
 * on every exit path.
 */
export async function handleStatelessPhoneContact(
  ctx: MenuContext,
  services: BotServices
): Promise<void> {
  const telegramId = ctx.from?.id;
  const contact = ctx.message?.contact;
  if (!telegramId || !contact?.phone_number) return;

  const returnAction = resolvePendingPhoneReturnAction(ctx.session);

  if (ctx.api && typeof ctx.api.deleteMessage === 'function') {
    await deleteConsumedInputMessage(ctx);
  }

  if (contact.user_id !== telegramId) {
    clearPendingPhoneVerification(ctx.session);
    await removeReplyKeyboardSilently(ctx, '⏳');
    await renderScreen(
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'onboarding_phone_verify_title'),
        t(ctx, 'onboarding_phone_not_owner')
      ),
      {
        parse_mode: 'Markdown',
        preferEdit: false,
        reply_markup: buildPostVerifyKeyboard(ctx, returnAction, true),
      }
    );
    return;
  }

  clearPendingPhoneVerification(ctx.session);

  try {
    await services.walletService.getOrCreateUser(
      telegramId,
      ctx.from?.username ?? null,
      ctx.from?.first_name ?? null,
      ctx.from?.last_name ?? null,
      undefined,
      ctx.userLocale
    );
    const phoneService =
      services.contactVerificationService ??
      new ContactVerificationService({
        translationService: services.translationService,
      });
    const result = await phoneService.verifyAndBindPhone({
      telegramId,
      rawPhoneNumber: contact.phone_number,
      settings: services.translationService,
    });

    if (result.ok) {
      services.walletService.invalidateUserCache?.(telegramId);
      await removeReplyKeyboardSilently(ctx, '⏳');
      await renderScreen(
        ctx,
        buildUserScreen({
          emoji: '✅',
          title: t(ctx, 'onboarding_phone_verify_title'),
          footer: stripLeadingEmoji(t(ctx, 'onboarding_phone_verified_success')),
        }),
        {
          parse_mode: 'Markdown',
          preferEdit: false,
          reply_markup: buildPostVerifyKeyboard(ctx, returnAction, false),
        }
      );
      return;
    }

    const reasonKey =
      result.reason === 'iran_only'
        ? 'onboarding_phone_iran_only'
        : result.reason === 'already_bound'
          ? 'onboarding_phone_already_bound'
          : 'onboarding_phone_invalid';
    await removeReplyKeyboardSilently(ctx, '⏳');
    await renderScreen(
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'onboarding_phone_verify_title'), t(ctx, reasonKey)),
      {
        parse_mode: 'Markdown',
        preferEdit: false,
        reply_markup: buildPostVerifyKeyboard(ctx, returnAction, true),
      }
    );
  } catch {
    await removeReplyKeyboardSilently(ctx, '⏳');
    await renderScreen(
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'onboarding_phone_verify_title'),
        t(ctx, 'operation_failed')
      ),
      {
        parse_mode: 'Markdown',
        preferEdit: false,
        reply_markup: buildPostVerifyKeyboard(ctx, returnAction, true),
      }
    );
  }
}

/** Check whether incoming plain text is a cancel action for phone verification. */
export function isPhoneCancelText(text: string, services: BotServices): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === '/cancel') return true;
  const faCancel = tForLocale(services.translationService, 'fa', 'button_cancel_phone').trim();
  const enCancel = tForLocale(services.translationService, 'en', 'button_cancel_phone').trim();
  return trimmed === faCancel || trimmed === enCancel;
}

/**
 * Cleanly exit phone verification: remove the ReplyKeyboard, clear session
 * state, and render a single screen with inline navigation buttons back to shop/main.
 */
export async function handlePhoneVerificationCancel(ctx: MenuContext): Promise<void> {
  const returnAction = resolvePendingPhoneReturnAction(ctx.session);
  clearPendingPhoneVerification(ctx.session);

  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_cancelled') }).catch(() => {});
  } else if (ctx.api && typeof ctx.api.deleteMessage === 'function') {
    await deleteConsumedInputMessage(ctx);
  }

  await removeReplyKeyboardSilently(ctx, t(ctx, 'operation_cancelled'));

  const navKb = new InlineKeyboard();
  if (returnAction === 'shop' || returnAction === 'custom_amount') {
    navKb.text(t(ctx, 'menu_back_shop'), 'nav:shop').row();
  }
  navKb.text(t(ctx, 'menu_back_main'), 'nav:main');

  await renderScreen(
    ctx,
    buildUserEmptyState(
      '↩️',
      t(ctx, 'onboarding_phone_verify_title'),
      stripLeadingEmoji(t(ctx, 'operation_cancelled'))
    ),
    {
      parse_mode: 'Markdown',
      preferEdit: false,
      reply_markup: navKb,
    }
  );
}

/**
 * Remove any lingering ReplyKeyboard silently when a user escapes an open
 * phone verification prompt via another slash command or navigation callback.
 */
export async function dismissPendingPhoneKeyboardIfActive(ctx: MenuContext): Promise<void> {
  if (!isPendingPhoneVerificationActive(ctx.session)) return;
  clearPendingPhoneVerification(ctx.session);
  await removeReplyKeyboardSilently(ctx, t(ctx, 'operation_cancelled'));
}
