import { AsyncLocalStorage } from 'node:async_hooks';
import { InlineKeyboard, type Bot, type Middleware, type Transformer } from 'grammy';
import type {
  ConversationContext,
  MenuContext,
  MyConversation,
  SessionData,
  UiMessageRole,
} from './types.js';
import { t } from './locale.js';
import { buildConfirmationKeyboard, buildScreen, type ScreenDefinition } from './designSystem.js';

export * from './designSystem.js';
export {
  normalizeInputDigits,
  formatRtlLabeledValue,
  ensurePersianLineDirection,
  ensureEnglishLineDirection,
  formatPersianScreen,
} from './locale.js';

export type BackDestination =
  | 'home'
  | 'main'
  | 'admin'
  | 'admin:sales'
  | 'admin:settings'
  | 'admin:messaging'
  | 'wallet'
  | 'shop';

type EditMessageTextOptions = NonNullable<Parameters<MenuContext['editMessageText']>[1]>;

export type RenderUiScreenOptions = EditMessageTextOptions & {
  /** Set to false when a route intentionally opens a separate popover screen. */
  preferEdit?: boolean;
  /** Semantic role to track for the finally rendered message. */
  role?: UiMessageRole;
};

export type RenderUiScreenResult = 'edited' | 'unchanged' | 'replied';

const TRACKED_SEND_METHODS = new Set([
  'sendMessage',
  'sendPhoto',
  'sendDocument',
  'sendVideo',
  'sendAnimation',
  'sendAudio',
  'sendVoice',
]);

type UiTurnState = {
  /** Message ID rendered or edited during this update (supports multi-phase renders in one handler). */
  activeMessageId?: number;
  /** True when the handler edited or sent a screen/prompt during this update. */
  didRenderScreen: boolean;
  /** True when the handler sent a replacement artifact (not a `ui:dismiss` popover). */
  sentReplacementArtifact: boolean;
  /** True when the handler explicitly deleted a message during this update. */
  didExplicitDelete: boolean;
  /** True when the chat already had a tracked prompt before this update ran. */
  hadTrackedPromptBefore: boolean;
};

type UiTrackingStore = {
  chatId?: number | string;
  session?: SessionData;
  role?: UiMessageRole;
  turn?: UiTurnState;
};

const uiTracking = new AsyncLocalStorage<UiTrackingStore>();

const MAX_EPHEMERAL_UI_REGISTRY_SIZE = 5_000;
const ephemeralUiMessageKeys = new Set<string>();

/**
 * Record an ephemeral UI message (`chatId:messageId`) sent outside session
 * persistence (such as `bot.catch`) so clicking its inline Back button later
 * edits it cleanly in place instead of leaving an orphaned error screen behind.
 */
export function registerEphemeralUiMessage(
  chatId: number | string | undefined,
  messageId: number | undefined
): void {
  if (chatId === undefined || typeof messageId !== 'number' || messageId <= 0) return;
  const key = `${chatId}:${messageId}`;
  ephemeralUiMessageKeys.delete(key);
  ephemeralUiMessageKeys.add(key);
  while (ephemeralUiMessageKeys.size > MAX_EPHEMERAL_UI_REGISTRY_SIZE) {
    const oldest = ephemeralUiMessageKeys.values().next().value;
    if (oldest === undefined) break;
    ephemeralUiMessageKeys.delete(oldest);
  }
}

export function isRegisteredEphemeralUiMessage(
  chatId: number | string | undefined,
  messageId: number | undefined
): boolean {
  if (chatId === undefined || typeof messageId !== 'number') return false;
  return ephemeralUiMessageKeys.has(`${chatId}:${messageId}`);
}

function forgetEphemeralUiMessage(
  chatId: number | string | undefined,
  messageId: number | undefined
): void {
  if (chatId === undefined || typeof messageId !== 'number') return;
  ephemeralUiMessageKeys.delete(`${chatId}:${messageId}`);
}

function markupHasDismissButton(replyMarkup: unknown): boolean {
  if (!replyMarkup || typeof replyMarkup !== 'object') return false;
  const rows = (replyMarkup as { inline_keyboard?: unknown }).inline_keyboard;
  if (!Array.isArray(rows)) return false;
  return rows.some(
    (row) =>
      Array.isArray(row) &&
      row.some(
        (btn) => (btn as { callback_data?: string } | undefined)?.callback_data === 'ui:dismiss'
      )
  );
}

/**
 * Callbacks that ONLY ever appear on ephemeral interactive UI screens — NEVER on
 * durable push notifications or artifacts. Used to safely adopt an untracked
 * normal menu/wizard screen (e.g. after bot restart or session prune) into
 * Clean-Chat in-place editing without risking any push notification.
 */
const EPHEMERAL_UI_ONLY_CALLBACK_PATTERNS: readonly RegExp[] = [
  /^(?:main|shop|wallet)-menu\//u,
  /^locale:(?:fa|en)$/u,
  /^trial:claim$/u,
  /^wheel:(?:open|spin)$/u,
  /^wallet:history:page:\d+$/u,
  /^shop:(?:open|clear_promo|apply_promo)$/u,
  /^checkout:(?:promo:|clear_promo:|resume$)/u,
  /^buy:confirm:/u,
  /^r:p:/u,
  /^renew:(?:confirm|custom|clear_promo|package):/u,
  /^ar:p:/u,
  /^autorenew:/u,
  /^config:(?:refresh|set|toggle|revoke_prompt|revoke_confirm|delete_prompt|refund_confirm|delete_confirm|transfer|label|links|links_txt|next_plan|next_plan_ok):/u,
  /^config_(?:toggle|revoke|delete)/u,
  /^addon:(?:gb|days|pick|confirm):/u,
  /^subs:page:\d+$/u,
  /^tut:(?:menu|os:|app:)/u,
  /^conversation:cancel$/u,
  /^fj:check$/u,
  /^phone:verify:start$/u,
  /^(?:amount|cv_preset|custom_name|topup|label|broadcast|target|balance-op):/u,
  /^(?:buy_confirm|renew_confirm|transfer_confirm|wallet_transfer_confirm|direct-confirm|direct-edit|balance-confirm)$/u,
  /^adm:(?:home|stats|sales|cfg|msg|pkg|cat|add|cv|trl|grw|grp|prm|dsc|pnl|orp|txt|bc|pg|ch|cln|rg|tut|aud|pgft|rff|usr:add|back|in:cancel)(?::|$)/u,
  /^a:p:/u,
];

function isEphemeralUiCallbackMessage(
  ctx: MenuContext,
  callbackMessageId: number | undefined
): boolean {
  if (callbackMessageId === undefined || !ctx.chat) return false;
  if (isArtifactMessage(ctx.session, callbackMessageId)) return false;
  if (isRegisteredDurablePushMessage(ctx.chat.id, callbackMessageId)) return false;

  const msg = ctx.callbackQuery?.message as
    | {
        photo?: unknown;
        document?: unknown;
        reply_markup?: {
          inline_keyboard?: Array<Array<{ callback_data?: string; web_app?: { url?: string } }>>;
        };
      }
    | undefined;
  if (msg && ('photo' in msg || 'document' in msg)) return false;

  const buttons = msg?.reply_markup?.inline_keyboard?.flat() ?? [];
  if (
    buttons.some(
      (btn) =>
        btn?.callback_data === 'ui:dismiss' ||
        (typeof btn?.web_app?.url === 'string' && btn.web_app.url.includes('tab='))
    )
  ) {
    return false;
  }

  if (isRegisteredEphemeralUiMessage(ctx.chat.id, callbackMessageId)) return true;

  const data = ctx.callbackQuery?.data;
  if (!data) return false;
  // Never treat admin unmatched-deposit push alerts (`adm:pg:fad:v:*`) as ephemeral UI.
  if (data.startsWith('adm:pg:fad:v:')) return false;
  return EPHEMERAL_UI_ONLY_CALLBACK_PATTERNS.some((pattern) => pattern.test(data));
}

const MAX_SCREEN_REVISION_CHATS = 10_000;
const chatScreenRevisions = new Map<string, number>();

/** Read the monotonic screen navigation revision for a chat. */
export function getChatScreenRevision(chatId: number | string | undefined): number {
  if (chatId === undefined) return 0;
  return chatScreenRevisions.get(String(chatId)) ?? 0;
}

/** Advance the screen navigation revision for a chat when a user navigates or renders a screen. */
export function bumpChatScreenRevision(chatId: number | string | undefined): number {
  if (chatId === undefined) return 0;
  const key = String(chatId);
  const next = (chatScreenRevisions.get(key) ?? 0) + 1;
  chatScreenRevisions.delete(key);
  chatScreenRevisions.set(key, next);
  while (chatScreenRevisions.size > MAX_SCREEN_REVISION_CHATS) {
    const oldest = chatScreenRevisions.keys().next().value;
    if (oldest === undefined) break;
    chatScreenRevisions.delete(oldest);
  }
  return next;
}

/** Check whether a chat is still on the expected screen revision captured earlier. */
export function isChatScreenRevisionCurrent(
  chatId: number | string | undefined,
  expectedRevision: number | undefined
): boolean {
  if (expectedRevision === undefined || chatId === undefined) return true;
  return getChatScreenRevision(chatId) === expectedRevision;
}

/** Execute a callback outside any inherited `uiTracking` AsyncLocalStorage context. */
export function runOutsideUiTracking<R>(fn: () => R): R {
  return uiTracking.exit(fn);
}

const MAX_DURABLE_PUSH_REGISTRY_SIZE = 5_000;
const durablePushMessageKeys = new Set<string>();

/**
 * Record a push notification or durable media message (`chatId:messageId`) so
 * clicking any inline button on it later can NEVER adopt it as an editable
 * screen or delete it from the user's or admin's chat history.
 */
export function registerDurablePushMessage(
  chatId: number | string | undefined,
  messageId: number | undefined
): void {
  if (chatId === undefined || typeof messageId !== 'number' || messageId <= 0) return;
  const key = `${chatId}:${messageId}`;
  durablePushMessageKeys.delete(key);
  durablePushMessageKeys.add(key);
  while (durablePushMessageKeys.size > MAX_DURABLE_PUSH_REGISTRY_SIZE) {
    const oldest = durablePushMessageKeys.values().next().value;
    if (oldest === undefined) break;
    durablePushMessageKeys.delete(oldest);
  }
}

export function isRegisteredDurablePushMessage(
  chatId: number | string | undefined,
  messageId: number | undefined
): boolean {
  if (chatId === undefined || typeof messageId !== 'number') return false;
  return durablePushMessageKeys.has(`${chatId}:${messageId}`);
}

/** Test-only/reset helper; not used by application code. */
export function resetUiRegistriesForTests(): void {
  ephemeralUiMessageKeys.clear();
  chatScreenRevisions.clear();
  durablePushMessageKeys.clear();
}

/**
 * Run an async block whose Telegram send calls are tracked under an explicit
 * role (such as `'artifact'` or `'notification'`) instead of `'screen'`.
 * Push notifications MUST use this so same-chat sends never enter `uiMessageIds`
 * and are automatically registered in the durable push registry.
 */
export function withUiMessageRole<T>(role: UiMessageRole, fn: () => Promise<T>): Promise<T> {
  const current = uiTracking.getStore();
  if (!current) return uiTracking.run({ role }, fn);
  return uiTracking.run({ ...current, role }, fn);
}

/** Install exactly once on the bot API. The active update is isolated by ALS. */
export function uiMessageTrackingTransformer(): Transformer {
  return async (prev, method, payload, signal) => {
    const response = await prev(method, payload, signal);
    const store = uiTracking.getStore();
    if (!store || !TRACKED_SEND_METHODS.has(method)) return response;

    const targetChatId = (payload as { chat_id?: number | string }).chat_id;
    const result = (response as { result?: unknown }).result;
    if (!isMessageResult(result)) return response;

    if (store.role === 'artifact' || store.role === 'notification') {
      registerDurablePushMessage(targetChatId, result.message_id);
    }

    const sameChat = store.chatId !== undefined && String(targetChatId) === String(store.chatId);

    if (store.session && sameChat) {
      const effectiveRole = store.role ?? 'screen';
      rememberUiMessage(store.session, result.message_id, effectiveRole);
      if (store.turn) {
        if (effectiveRole === 'artifact') {
          const replyMarkup = (payload as { reply_markup?: unknown }).reply_markup;
          if (!markupHasDismissButton(replyMarkup)) {
            store.turn.sentReplacementArtifact = true;
          }
          store.turn.activeMessageId = undefined;
        } else if (effectiveRole === 'screen' || effectiveRole === 'prompt') {
          store.turn.didRenderScreen = true;
          store.turn.activeMessageId = result.message_id;
        }
      }
    }
    return response;
  };
}

/** Remember a message ID assigned to a specific UI role. */
export function rememberUiMessage(
  session: SessionData,
  messageId: number,
  role: UiMessageRole = 'screen'
): void {
  if (role === 'artifact' || role === 'notification') {
    const ids = session.artifactMessageIds ?? [];
    session.artifactMessageIds = [...new Set([...ids, messageId])].slice(-50);
    session.uiMessageIds = (session.uiMessageIds ?? []).filter((id) => id !== messageId);
    session.promptMessageIds = (session.promptMessageIds ?? []).filter((id) => id !== messageId);
  } else if (role === 'prompt') {
    // A durable message is never implicitly demoted by a later transformer.
    if ((session.artifactMessageIds ?? []).includes(messageId)) return;
    const ids = session.promptMessageIds ?? [];
    session.promptMessageIds = [...new Set([...ids, messageId])].slice(-20);
    session.uiMessageIds = (session.uiMessageIds ?? []).filter((id) => id !== messageId);
  } else {
    // Durable artifacts and notifications must never become replaceable screens.
    if ((session.artifactMessageIds ?? []).includes(messageId)) return;
    const ids = session.uiMessageIds ?? [];
    session.uiMessageIds = [...new Set([...ids, messageId])].slice(-20);
    session.promptMessageIds = (session.promptMessageIds ?? []).filter((id) => id !== messageId);
  }
}

/** Mark a message ID as a durable artifact that must NOT be deleted by UI navigation. */
export function rememberArtifactMessage(session: SessionData, messageId: number): void {
  rememberUiMessage(session, messageId, 'artifact');
}

/** Remove a message from every tracked UI role after it is explicitly deleted. */
export function forgetUiMessage(session: SessionData, messageId: number): void {
  session.uiMessageIds = (session.uiMessageIds ?? []).filter((id) => id !== messageId);
  session.promptMessageIds = (session.promptMessageIds ?? []).filter((id) => id !== messageId);
  session.artifactMessageIds = (session.artifactMessageIds ?? []).filter((id) => id !== messageId);
}

/** Durable artifacts must never be edited into another screen. */
export function isArtifactMessage(
  session: SessionData | undefined,
  messageId: number | undefined
): boolean {
  return messageId !== undefined && (session?.artifactMessageIds ?? []).includes(messageId);
}

function isUntrackedDurablePushCallbackMessage(
  ctx: MenuContext,
  callbackMessageId: number | undefined,
  previousUiIds: readonly number[],
  promptIds: readonly number[]
): boolean {
  if (callbackMessageId === undefined || !ctx.chat) return false;
  if (isRegisteredDurablePushMessage(ctx.chat.id, callbackMessageId)) return true;

  const msg = ctx.callbackQuery?.message as
    | {
        photo?: unknown;
        document?: unknown;
        reply_markup?: {
          inline_keyboard?: Array<Array<{ callback_data?: string; web_app?: { url?: string } }>>;
        };
      }
    | undefined;
  const trackedBefore =
    previousUiIds.includes(callbackMessageId) || promptIds.includes(callbackMessageId);
  if (trackedBefore) return false;

  // Media messages (e.g. receipt photos pushed to admins) must never be adopted into uiMessageIds.
  if (msg && ('photo' in msg || 'document' in msg)) {
    return true;
  }

  // Out-of-band push alerts carry `ui:dismiss` or deep-linked WebApp tabs (`?tab=`); protect even after restart.
  const buttons = msg?.reply_markup?.inline_keyboard?.flat() ?? [];
  if (
    buttons.some(
      (btn) =>
        btn?.callback_data === 'ui:dismiss' ||
        (typeof btn?.web_app?.url === 'string' && btn.web_app.url.includes('tab='))
    )
  ) {
    return true;
  }

  return false;
}

function hasActiveConversation(ctx: MenuContext): boolean {
  if (ctx.session?.adminInput || ctx.session?.pendingPhoneVerification) {
    return true;
  }
  const conv = (ctx as { conversation?: { active?: () => Record<string, number> } }).conversation;
  if (typeof conv?.active === 'function') {
    try {
      const active = conv.active();
      if (active && typeof active === 'object') {
        return Object.values(active).some((count) => typeof count === 'number' && count > 0);
      }
    } catch {
      // Ignore if conversation controls are unavailable
    }
  }
  return false;
}

/**
 * Treat a private bot chat like a small app: remove the previous screen and
 * temporary prompts while keeping durable artifact messages, push alerts, and
 * active conversation prompts intact.
 */
export function cleanChatUiMiddleware(): Middleware<MenuContext> {
  return async (ctx, next) => {
    if (ctx.chat?.type !== 'private') return next();

    // A dismissible popover (for example a QR image) sits on top of the current
    // screen. Closing it must only run the explicit dismiss handler; the normal
    // pre-route sweep would otherwise delete the screen underneath as well.
    if (ctx.callbackQuery?.data === 'ui:dismiss') {
      await uiTracking.run({ chatId: ctx.chat.id, session: ctx.session }, async () => await next());
      return;
    }

    if (ctx.callbackQuery?.data !== 'ui:noop') {
      bumpChatScreenRevision(ctx.chat.id);
    }

    const callbackMessageId = ctx.callbackQuery?.message?.message_id;
    const previousUiIds = [...new Set(ctx.session.uiMessageIds ?? [])];
    const promptIds = [...new Set(ctx.session.promptMessageIds ?? [])];
    const callbackIsTrackedUi =
      callbackMessageId !== undefined && previousUiIds.includes(callbackMessageId);
    const callbackIsPrompt =
      callbackMessageId !== undefined && promptIds.includes(callbackMessageId);

    // Protect registered durable push notifications, media receipt cards, and
    // explicit push alerts in `artifactMessageIds`. Any other untracked callback
    // message that could be a post-restart push notification (e.g. `nav:shop`)
    // is never adopted, never edited in place, and never deleted. Confirmed
    // ephemeral UI screens (e.g. grammY menu / checkout / wizard callbacks) are
    // adopted so they edit cleanly in place instead of duplicating menus.
    if (
      callbackMessageId !== undefined &&
      isUntrackedDurablePushCallbackMessage(ctx, callbackMessageId, previousUiIds, promptIds)
    ) {
      rememberArtifactMessage(ctx.session, callbackMessageId);
    }

    const artifactIdsBefore = new Set(ctx.session.artifactMessageIds ?? []);

    // Filter out artifact messages from cleanup candidates. Artifacts may also
    // exist in a legacy screen/prompt list from an older deployment.
    const cleanupCandidates = [...new Set([...previousUiIds, ...promptIds])].filter(
      (messageId) => !artifactIdsBefore.has(messageId)
    );

    const callbackIsArtifact =
      callbackMessageId !== undefined && artifactIdsBefore.has(callbackMessageId);
    const callbackIsAdoptedScreen =
      callbackMessageId !== undefined &&
      !callbackIsArtifact &&
      !callbackIsTrackedUi &&
      !callbackIsPrompt &&
      isEphemeralUiCallbackMessage(ctx, callbackMessageId);
    const callbackIsScreen =
      callbackMessageId !== undefined &&
      !callbackIsArtifact &&
      (callbackIsTrackedUi || callbackIsAdoptedScreen);
    const preservedIds =
      callbackMessageId !== undefined &&
      !callbackIsArtifact &&
      (callbackIsTrackedUi || callbackIsPrompt || callbackIsAdoptedScreen)
        ? [callbackMessageId]
        : [];

    // Prepare clean working lists for the route handler, while deferring actual
    // deletions until AFTER `next()` so clicking a disallowed button during an
    // active conversation NEVER destroys the active prompt and its [Cancel] button.
    ctx.session.uiMessageIds = callbackIsScreen ? [...preservedIds] : [];
    ctx.session.promptMessageIds = callbackIsPrompt ? [...preservedIds] : [];

    const initialIds = new Set([
      ...(ctx.session.uiMessageIds ?? []),
      ...(ctx.session.promptMessageIds ?? []),
    ]);

    const turnState: UiTurnState = {
      didRenderScreen: false,
      sentReplacementArtifact: false,
      didExplicitDelete: false,
      hadTrackedPromptBefore: promptIds.length > 0,
    };

    await uiTracking.run(
      { chatId: ctx.chat.id, session: ctx.session, turn: turnState },
      async () => await next()
    );

    const artifactIdsAfter = new Set(ctx.session.artifactMessageIds ?? []);
    const sentNewScreen = [
      ...(ctx.session.uiMessageIds ?? []),
      ...(ctx.session.promptMessageIds ?? []),
    ].some((messageId) => messageId !== callbackMessageId && !initialIds.has(messageId));
    const sentReplacementArtifact = turnState.sentReplacementArtifact;
    const didRenderOrEdit = turnState.didRenderScreen || sentNewScreen || sentReplacementArtifact;

    // If a conversation / input flow is still active and this update did NOT render
    // or edit any screen/prompt (e.g. user tapped a disallowed button or typed stray
    // text on a button-only prompt), preserve the existing prompt(s) and screen(s)
    // so the user keeps their active buttons and [Cancel].
    if (!didRenderOrEdit && hasActiveConversation(ctx)) {
      const currentPromptIds = new Set(ctx.session.promptMessageIds ?? []);
      ctx.session.uiMessageIds = [
        ...new Set([
          ...previousUiIds.filter((id) => !artifactIdsAfter.has(id) && !currentPromptIds.has(id)),
          ...(ctx.session.uiMessageIds ?? []),
        ]),
      ].slice(-20);
      ctx.session.promptMessageIds = [
        ...new Set([
          ...promptIds.filter((id) => !artifactIdsAfter.has(id)),
          ...(ctx.session.promptMessageIds ?? []),
        ]),
      ].slice(-20);
      return;
    }

    // If a user tapped an alert-only button on a durable push/artifact (e.g. pending
    // invoice status check) and the handler neither rendered a screen nor deleted
    // anything, keep the user's current active UI screen intact instead of blanking it.
    if (
      !didRenderOrEdit &&
      !turnState.didExplicitDelete &&
      callbackMessageId !== undefined &&
      !callbackIsTrackedUi &&
      !callbackIsPrompt &&
      !callbackIsAdoptedScreen
    ) {
      ctx.session.uiMessageIds = previousUiIds.filter((id) => !artifactIdsAfter.has(id)).slice(-20);
      ctx.session.promptMessageIds = promptIds.filter((id) => !artifactIdsAfter.has(id)).slice(-20);
      return;
    }

    const activeTrackedAfter = new Set([
      ...(ctx.session.uiMessageIds ?? []),
      ...(ctx.session.promptMessageIds ?? []),
    ]);
    const failedScreenDeletes: number[] = [];
    const failedPromptDeletes: number[] = [];

    await Promise.allSettled(
      cleanupCandidates
        .filter((messageId) => {
          if (artifactIdsAfter.has(messageId)) return false;
          if (messageId === callbackMessageId && preservedIds.includes(callbackMessageId)) {
            return false;
          }
          if (activeTrackedAfter.has(messageId) && !initialIds.has(messageId)) {
            return false;
          }
          return true;
        })
        .map(async (messageId) => {
          const removed = await safelyDeleteMessage(ctx, messageId);
          if (removed) return;
          if (previousUiIds.includes(messageId)) failedScreenDeletes.push(messageId);
          if (promptIds.includes(messageId)) failedPromptDeletes.push(messageId);
        })
    );

    if (failedScreenDeletes.length > 0 || failedPromptDeletes.length > 0) {
      ctx.session.uiMessageIds = [
        ...new Set([...(ctx.session.uiMessageIds ?? []), ...failedScreenDeletes]),
      ].slice(-20);
      ctx.session.promptMessageIds = [
        ...new Set([...(ctx.session.promptMessageIds ?? []), ...failedPromptDeletes]),
      ].slice(-20);
    }

    // Re-read artifacts after the handler: a purchase/revoke handler may have
    // promoted the callback message to an artifact during this update.
    // Delete the callback screen when replaced by a new screen OR a replacement
    // artifact (such as ForApp/NOWPayments invoice or admin receipt photo view).
    // Never delete an untracked push/receipt message (only tracked/adopted screens/prompts).
    if (
      callbackMessageId &&
      (sentNewScreen || sentReplacementArtifact) &&
      (callbackIsTrackedUi || callbackIsPrompt || callbackIsAdoptedScreen) &&
      !artifactIdsAfter.has(callbackMessageId)
    ) {
      if (await safelyDeleteMessage(ctx, callbackMessageId)) {
        forgetUiMessage(ctx.session, callbackMessageId);
        forgetEphemeralUiMessage(ctx.chat.id, callbackMessageId);
      }
    }
  };
}

/**
 * Render the current app screen. Callback-driven screens are edited in place;
 * durable artifacts and messages Telegram can no longer edit are replaced by
 * a fresh tracked screen instead. If an earlier `renderUiScreen` in the same
 * update already sent a message (e.g. a "processing..." state), subsequent
 * calls edit that message in place instead of stacking duplicate screens.
 */
export async function renderUiScreen(
  ctx: MenuContext,
  text: string,
  options: RenderUiScreenOptions = {}
): Promise<RenderUiScreenResult> {
  const { preferEdit = true, role = 'screen', ...apiOptions } = options;
  const store = uiTracking.getStore();
  const callbackMessageId = ctx.callbackQuery?.message?.message_id;
  const turnActiveMessageId = store?.turn?.activeMessageId;
  const canEditTurnActive =
    turnActiveMessageId !== undefined &&
    !isArtifactMessage(ctx.session, turnActiveMessageId) &&
    !isRegisteredDurablePushMessage(ctx.chat?.id, turnActiveMessageId);
  const editTargetId = canEditTurnActive
    ? turnActiveMessageId
    : store?.turn?.sentReplacementArtifact
      ? undefined
      : callbackMessageId;
  const isEditingTurnActive = canEditTurnActive && editTargetId !== callbackMessageId;
  const isTrackedInUiSession =
    isEditingTurnActive ||
    ctx.session === undefined ||
    (editTargetId !== undefined &&
      ((ctx.session.uiMessageIds ?? []).includes(editTargetId) ||
        (ctx.session.promptMessageIds ?? []).includes(editTargetId)));

  if (
    preferEdit &&
    editTargetId !== undefined &&
    isTrackedInUiSession &&
    !isArtifactMessage(ctx.session, editTargetId) &&
    !isRegisteredDurablePushMessage(ctx.chat?.id, editTargetId)
  ) {
    try {
      if (
        isEditingTurnActive &&
        ctx.chat?.id !== undefined &&
        typeof ctx.api?.editMessageText === 'function'
      ) {
        await ctx.api.editMessageText(ctx.chat.id, editTargetId, text, apiOptions);
      } else {
        await ctx.editMessageText(text, apiOptions);
      }
      if (ctx.session) rememberUiMessage(ctx.session, editTargetId, role);
      if (role === 'artifact') {
        registerDurablePushMessage(ctx.chat?.id, editTargetId);
        if (store?.turn) {
          store.turn.activeMessageId = undefined;
          store.turn.didRenderScreen = true;
        }
      } else {
        if (store?.turn) {
          store.turn.activeMessageId = editTargetId;
          store.turn.didRenderScreen = true;
        }
        if (role === 'screen') bumpChatScreenRevision(ctx.chat?.id);
      }
      return 'edited';
    } catch (error) {
      if (isMessageNotModifiedError(error)) {
        if (ctx.session) rememberUiMessage(ctx.session, editTargetId, role);
        if (store?.turn) {
          store.turn.activeMessageId = role === 'artifact' ? undefined : editTargetId;
          store.turn.didRenderScreen = true;
        }
        return 'unchanged';
      }
      if (!isMessageEditUnavailableError(error)) throw error;
      if (isEditingTurnActive) {
        await safelyDeleteMessage(ctx, editTargetId);
        if (store?.turn) store.turn.activeMessageId = undefined;
      }
      if (ctx.session) forgetUiMessage(ctx.session, editTargetId);
    }
  }

  const message = await ctx.reply(
    text,
    apiOptions as NonNullable<Parameters<MenuContext['reply']>[1]>
  );
  if (ctx.session) rememberUiMessage(ctx.session, message.message_id, role);
  if (role === 'artifact') {
    registerDurablePushMessage(ctx.chat?.id, message.message_id);
    if (store?.turn) {
      if (!markupHasDismissButton(apiOptions.reply_markup)) {
        store.turn.sentReplacementArtifact = true;
      }
      store.turn.activeMessageId = undefined;
    }
  } else {
    if (store?.turn) {
      store.turn.activeMessageId = message.message_id;
      store.turn.didRenderScreen = true;
    }
    if (role === 'screen') bumpChatScreenRevision(ctx.chat?.id);
  }
  return 'replied';
}

export type UiScreenContent = string | ScreenDefinition;

function resolveScreenContent(content: UiScreenContent): string {
  return typeof content === 'string' ? content : buildScreen(content);
}

/** Canonical renderer for app screens. Prefer this over direct edit/reply calls in routes. */
export function renderScreen(
  ctx: MenuContext,
  content: UiScreenContent,
  options: RenderUiScreenOptions = {}
): Promise<RenderUiScreenResult> {
  return renderUiScreen(ctx, resolveScreenContent(content), {
    parse_mode: 'Markdown',
    ...options,
  });
}

/** Semantic renderer for read-only detail views. */
export function renderDetailScreen(
  ctx: MenuContext,
  content: UiScreenContent,
  options: RenderUiScreenOptions = {}
): Promise<RenderUiScreenResult> {
  return renderScreen(ctx, content, options);
}

/** Semantic renderer for menu-driven form entry points with a consistent cancel action. */
export function renderFormScreen(
  ctx: MenuContext,
  content: UiScreenContent,
  options: RenderUiScreenOptions = {}
): Promise<RenderUiScreenResult> {
  return renderScreen(ctx, content, {
    ...options,
    reply_markup: options.reply_markup ?? cancelKeyboard(ctx),
  });
}

/** Render a confirmation screen and standardize confirm/cancel hierarchy. */
export function renderConfirmScreen(
  ctx: MenuContext,
  content: UiScreenContent,
  confirmCallback: string,
  options: RenderUiScreenOptions & {
    confirmLabelKey?: string;
    cancelCallback?: string;
    cancelLabelKey?: string;
  } = {}
): Promise<RenderUiScreenResult> {
  const { confirmLabelKey, cancelCallback, cancelLabelKey, ...renderOptions } = options;
  return renderScreen(ctx, content, {
    ...renderOptions,
    reply_markup:
      renderOptions.reply_markup ??
      buildConfirmationKeyboard(
        ctx,
        confirmCallback,
        confirmLabelKey,
        cancelCallback,
        cancelLabelKey
      ),
  });
}

/** Render a terminal success/error state with one predictable navigation action. */
export function renderResultScreen(
  ctx: MenuContext,
  content: UiScreenContent,
  destination: BackDestination = 'main',
  options: RenderUiScreenOptions = {}
): Promise<RenderUiScreenResult> {
  return renderScreen(ctx, content, {
    ...options,
    reply_markup: options.reply_markup ?? backKeyboard(ctx, destination),
  });
}

export function isMessageNotModifiedError(error: unknown): boolean {
  return errorMessage(error).includes('message is not modified');
}

export function isMessageEditUnavailableError(error: unknown): boolean {
  const message = errorMessage(error);
  return (
    message.includes('message to edit not found') ||
    message.includes("message can't be edited") ||
    message.includes('there is no text in the message to edit') ||
    message.includes('message_id_invalid')
  );
}

function backLabelKey(destination: BackDestination): string {
  switch (destination) {
    case 'admin':
      return 'admin_menu_back_to_admin';
    case 'admin:sales':
      return 'admin_menu_back_to_sales';
    case 'admin:settings':
      return 'admin_cfg_back_settings';
    case 'admin:messaging':
      return 'admin_msg_back_hub';
    case 'wallet':
      return 'menu_back_wallet';
    case 'shop':
      return 'menu_back_shop';
    case 'home':
    case 'main':
    default:
      return 'menu_back_main';
  }
}

export function backKeyboard(
  ctx: ConversationContext,
  destination: BackDestination = 'home'
): InlineKeyboard {
  const cb =
    destination === 'admin:settings'
      ? 'adm:cfg'
      : destination === 'admin:messaging'
        ? 'adm:msg'
        : `nav:${destination}`;
  return new InlineKeyboard().text(t(ctx, backLabelKey(destination)), cb);
}

/** Back button for a concrete nested screen that is not a global nav destination. */
export function backToKeyboard(
  ctx: ConversationContext,
  callbackData: string,
  labelKey = 'menu_back'
): InlineKeyboard {
  return new InlineKeyboard().text(t(ctx, labelKey), callbackData);
}

export function dismissKeyboard(ctx: ConversationContext): InlineKeyboard {
  return new InlineKeyboard().text(t(ctx, 'menu_close'), 'ui:dismiss');
}

export function cancelKeyboard(ctx: ConversationContext): InlineKeyboard {
  return new InlineKeyboard().text(t(ctx, 'menu_cancel'), 'conversation:cancel');
}

type ReplyOptions = Parameters<ConversationContext['reply']>[1] & {
  preferEdit?: boolean;
};

/** Send a conversation response and include it in message tracking under a given role. */
export async function replyInConversationWithRole(
  conversation: MyConversation,
  ctx: ConversationContext,
  text: string,
  role: UiMessageRole = 'prompt',
  options: ReplyOptions = {}
) {
  const { preferEdit = true, ...apiOptions } = options;
  const entryCallbackMessageId = ctx.callbackQuery?.message?.message_id;

  const editTarget =
    preferEdit && role !== 'artifact'
      ? await conversation.external((outsideCtx) => {
          const store = uiTracking.getStore();
          const hasOutsideUpdate = Boolean(outsideCtx?.callbackQuery || outsideCtx?.message);
          const turnActiveMessageId = store?.turn?.activeMessageId;
          const targetChatId = outsideCtx?.chat?.id ?? ctx.chat?.id;
          const canEditTurnActive =
            turnActiveMessageId !== undefined &&
            !isArtifactMessage(outsideCtx?.session, turnActiveMessageId) &&
            !isRegisteredDurablePushMessage(targetChatId, turnActiveMessageId);

          const currentCbMsgId = canEditTurnActive
            ? turnActiveMessageId
            : store?.turn?.sentReplacementArtifact
              ? undefined
              : hasOutsideUpdate
                ? outsideCtx?.callbackQuery?.message?.message_id
                : entryCallbackMessageId;

          if (currentCbMsgId === undefined) return { canEdit: false as const };
          if (isArtifactMessage(outsideCtx?.session, currentCbMsgId)) {
            return { canEdit: false as const };
          }
          if (isRegisteredDurablePushMessage(targetChatId, currentCbMsgId)) {
            return { canEdit: false as const };
          }
          if (!canEditTurnActive) {
            if (outsideCtx?.session) {
              const tracked =
                (outsideCtx.session.uiMessageIds ?? []).includes(currentCbMsgId) ||
                (outsideCtx.session.promptMessageIds ?? []).includes(currentCbMsgId);
              if (!tracked) return { canEdit: false as const };
            }
            const msg = hasOutsideUpdate
              ? outsideCtx?.callbackQuery?.message
              : ctx.callbackQuery?.message;
            if (msg && ('photo' in msg || 'document' in msg)) {
              return { canEdit: false as const };
            }
          }
          return {
            canEdit: true as const,
            messageId: currentCbMsgId,
            chatId: targetChatId,
            isTurnActive: canEditTurnActive,
          };
        })
      : { canEdit: false as const };

  if (editTarget.canEdit) {
    const canUseDirectEdit =
      editTarget.messageId === entryCallbackMessageId && typeof ctx.editMessageText === 'function';
    const canUseApiEdit =
      editTarget.chatId !== undefined && typeof ctx.api?.editMessageText === 'function';

    if (canUseDirectEdit || canUseApiEdit) {
      try {
        const replyMarkup = apiOptions.reply_markup ?? backKeyboard(ctx);
        const editOptions = {
          ...apiOptions,
          reply_markup: replyMarkup as InlineKeyboard,
        };
        const edited = canUseDirectEdit
          ? await ctx.editMessageText(text, editOptions)
          : await ctx.api.editMessageText(
              editTarget.chatId!,
              editTarget.messageId,
              text,
              editOptions
            );
        const messageId =
          typeof edited === 'object' && edited && 'message_id' in edited
            ? edited.message_id
            : editTarget.messageId;
        await conversation.external((outsideCtx) => {
          rememberUiMessage(outsideCtx.session, messageId, role);
          const store = uiTracking.getStore();
          if (store?.turn) {
            store.turn.activeMessageId = messageId;
            store.turn.didRenderScreen = true;
          }
        });
        type ReplyResult = Awaited<ReturnType<ConversationContext['reply']>>;
        return (
          typeof edited === 'object' && edited && 'message_id' in edited
            ? edited
            : { message_id: messageId }
        ) as ReplyResult;
      } catch (error) {
        if (isMessageNotModifiedError(error)) {
          await conversation.external((outsideCtx) => {
            rememberUiMessage(outsideCtx.session, editTarget.messageId, role);
            const store = uiTracking.getStore();
            if (store?.turn) {
              store.turn.activeMessageId = editTarget.messageId;
              store.turn.didRenderScreen = true;
            }
          });
          type ReplyResult = Awaited<ReturnType<ConversationContext['reply']>>;
          return (ctx.callbackQuery?.message ?? {
            message_id: editTarget.messageId,
          }) as ReplyResult;
        }
        if (!isMessageEditUnavailableError(error)) throw error;
        await conversation.external(async (outsideCtx) => {
          if (editTarget.isTurnActive && outsideCtx?.api && outsideCtx?.chat?.id !== undefined) {
            await safelyDeleteMessage(outsideCtx, editTarget.messageId);
          }
          forgetUiMessage(outsideCtx.session, editTarget.messageId);
          const store = uiTracking.getStore();
          if (store?.turn && store.turn.activeMessageId === editTarget.messageId) {
            store.turn.activeMessageId = undefined;
          }
        });
      }
    }
  }

  const message = await ctx.reply(text, {
    ...apiOptions,
    reply_markup: apiOptions.reply_markup ?? (role === 'artifact' ? undefined : backKeyboard(ctx)),
  });
  await conversation.external((outsideCtx) => {
    rememberUiMessage(outsideCtx.session, message.message_id, role);
    const store = uiTracking.getStore();
    if (role === 'artifact') {
      registerDurablePushMessage(outsideCtx?.chat?.id ?? ctx.chat?.id, message.message_id);
      if (store?.turn) {
        if (!markupHasDismissButton(apiOptions.reply_markup)) {
          store.turn.sentReplacementArtifact = true;
        }
        store.turn.activeMessageId = undefined;
      }
    } else if (store?.turn) {
      store.turn.activeMessageId = message.message_id;
      store.turn.didRenderScreen = true;
    }
  });
  return message;
}

/** Send a conversation response and include it in the next-screen cleanup. */
export async function replyInConversation(
  conversation: MyConversation,
  ctx: ConversationContext,
  text: string,
  options: ReplyOptions = {}
) {
  return replyInConversationWithRole(conversation, ctx, text, 'prompt', options);
}

/** Admin conversation response whose default Back action stays inside the admin UI. */
export async function replyInAdminConversation(
  conversation: MyConversation,
  ctx: ConversationContext,
  text: string,
  options: ReplyOptions = {}
) {
  return replyInConversationWithRole(conversation, ctx, text, 'prompt', {
    ...options,
    reply_markup: options.reply_markup ?? backKeyboard(ctx, 'admin'),
  });
}

/** Send a durable artifact message in conversation that will NOT be deleted by UI transitions. */
export async function sendArtifactInConversation(
  conversation: MyConversation,
  ctx: ConversationContext,
  text: string,
  options: ReplyOptions = {}
) {
  return replyInConversationWithRole(conversation, ctx, text, 'artifact', options);
}

/**
 * Send a prompt that always exposes an explicit cancellation action.
 */
export function promptInConversation(
  conversation: MyConversation,
  ctx: ConversationContext,
  text: string,
  options: ReplyOptions = {}
) {
  return replyInConversationWithRole(conversation, ctx, text, 'prompt', {
    ...options,
    reply_markup: options.reply_markup ?? cancelKeyboard(ctx),
  });
}

/**
 * Best-effort `answerCallbackQuery` wrapper that never aborts post-mutation
 * handlers or conversation wait loops when Telegram rejects an expired query.
 */
export async function safeAnswerCallbackQuery(
  ctx: Pick<MenuContext, 'answerCallbackQuery'> | Pick<ConversationContext, 'answerCallbackQuery'>,
  other?: Parameters<MenuContext['answerCallbackQuery']>[0]
): Promise<void> {
  try {
    await ctx.answerCallbackQuery(other);
  } catch {
    // Ignore expired / already-answered Telegram callback query errors
  }
}

export async function waitForTextInput(
  conversation: MyConversation,
  cancelDestination: BackDestination = 'home'
): Promise<string | undefined> {
  const ownerId = await conversationOwnerId(conversation);
  for (;;) {
    const input = await conversation.wait();
    if (!(await acceptConversationOwner(input, ownerId))) continue;
    if (await handleConversationCancel(conversation, input, cancelDestination)) return undefined;
    await forwardConversationNavigation(conversation, input);
    if (input.callbackQuery) {
      await safeAnswerCallbackQuery(input, { text: t(input, 'button_action_failed') });
      continue;
    }
    if (input.message && 'text' in input.message) {
      await deleteConsumedInputMessage(input);
      return input.message.text;
    }
    await deleteConsumedInputMessage(input);
    await promptInConversation(conversation, input, t(input, 'text_input_required'));
  }
}

/** Admin variant whose cancellation result returns to the admin dashboard. */
export function waitForAdminTextInput(conversation: MyConversation): Promise<string | undefined> {
  return waitForTextInput(conversation, 'admin');
}

export interface ReceiptMediaInput {
  fileId: string;
  type: 'photo' | 'document';
  mimeType?: string;
}

export async function waitForReceiptMediaInput(
  conversation: MyConversation,
  cancelDestination: BackDestination = 'home'
): Promise<ReceiptMediaInput | undefined> {
  const ownerId = await conversationOwnerId(conversation);
  for (;;) {
    const input = await conversation.wait();
    if (!(await acceptConversationOwner(input, ownerId))) continue;
    if (await handleConversationCancel(conversation, input, cancelDestination)) return undefined;
    await forwardConversationNavigation(conversation, input);
    if (input.callbackQuery) {
      await safeAnswerCallbackQuery(input, { text: t(input, 'button_action_failed') });
      continue;
    }
    const photos = input.message && 'photo' in input.message ? input.message.photo : undefined;
    if (photos && photos.length > 0) {
      await deleteConsumedInputMessage(input);
      return { fileId: photos[photos.length - 1]!.file_id, type: 'photo' };
    }
    const document =
      input.message && 'document' in input.message ? input.message.document : undefined;
    if (document) {
      await deleteConsumedInputMessage(input);
      return { fileId: document.file_id, type: 'document', mimeType: document.mime_type };
    }
    await deleteConsumedInputMessage(input);
    await promptInConversation(conversation, input, t(input, 'photo_input_required'));
  }
}

export async function waitForPhotoInput(
  conversation: MyConversation,
  cancelDestination: BackDestination = 'home'
): Promise<string | undefined> {
  const res = await waitForReceiptMediaInput(conversation, cancelDestination);
  return res?.fileId;
}

/**
 * Wait for an inline-button selection whose callback data starts with one of
 * the accepted prefixes.
 */
export async function waitForCallbackInput(
  conversation: MyConversation,
  validPrefixes: readonly string[],
  cancelDestination: BackDestination = 'home'
): Promise<string | undefined> {
  const ownerId = await conversationOwnerId(conversation);
  for (;;) {
    const input = await conversation.wait();
    if (!(await acceptConversationOwner(input, ownerId))) continue;
    if (await handleConversationCancel(conversation, input, cancelDestination)) return undefined;
    await forwardConversationNavigation(conversation, input);
    const data = input.callbackQuery?.data;
    if (data && validPrefixes.some((prefix) => data.startsWith(prefix))) {
      await safeAnswerCallbackQuery(input);
      return data;
    }
    if (input.callbackQuery) {
      await safeAnswerCallbackQuery(input, { text: t(input, 'button_action_failed') });
      continue;
    }
    await deleteConsumedInputMessage(input);
    // Keep the active button prompt intact when the user sends accidental text
    // instead of wiping the action buttons with a cancel-only error message.
    const hadTrackedPrompt = await conversation.external(() =>
      Boolean(uiTracking.getStore()?.turn?.hadTrackedPromptBefore)
    );
    if (!hadTrackedPrompt) {
      await promptInConversation(conversation, input, t(input, 'button_input_required'));
    }
  }
}

/** Admin variant whose cancellation result returns to the admin dashboard. */
export function waitForAdminCallbackInput(
  conversation: MyConversation,
  validPrefixes: readonly string[]
): Promise<string | undefined> {
  return waitForCallbackInput(conversation, validPrefixes, 'admin');
}

export type TextOrCallbackInput =
  { type: 'text'; text: string } | { type: 'callback'; data: string };

/**
 * Wait for either a text message or an inline-button selection matching one of
 * the accepted callback prefixes.
 */
export async function waitForTextOrCallbackInput(
  conversation: MyConversation,
  validPrefixes: readonly string[],
  cancelDestination: BackDestination = 'home'
): Promise<TextOrCallbackInput | undefined> {
  const ownerId = await conversationOwnerId(conversation);
  for (;;) {
    const input = await conversation.wait();
    if (!(await acceptConversationOwner(input, ownerId))) continue;
    if (await handleConversationCancel(conversation, input, cancelDestination)) return undefined;
    await forwardConversationNavigation(conversation, input);
    const data = input.callbackQuery?.data;
    if (data && validPrefixes.some((prefix) => data.startsWith(prefix))) {
      await safeAnswerCallbackQuery(input);
      return { type: 'callback', data };
    }
    if (input.callbackQuery) {
      await safeAnswerCallbackQuery(input, { text: t(input, 'button_action_failed') });
      continue;
    }
    if (input.message && 'text' in input.message && typeof input.message.text === 'string') {
      await deleteConsumedInputMessage(input);
      return { type: 'text', text: input.message.text };
    }
    await deleteConsumedInputMessage(input);
    await promptInConversation(conversation, input, t(input, 'text_input_required'));
  }
}

export async function conversationOwnerId(
  conversation: MyConversation
): Promise<number | undefined> {
  return conversation.external((outsideCtx) => outsideCtx.from?.id);
}

export async function acceptConversationOwner(
  ctx: ConversationContext,
  ownerId: number | undefined
): Promise<boolean> {
  if (ownerId === undefined) return true;
  if (ownerId !== undefined && ctx.from?.id === ownerId) return true;
  if (ctx.callbackQuery) {
    await safeAnswerCallbackQuery(ctx, { text: t(ctx, 'access_denied'), show_alert: true });
  }
  return false;
}

export async function handleConversationCancel(
  conversation: MyConversation,
  ctx: ConversationContext,
  destination: BackDestination = 'home'
): Promise<boolean> {
  const isCancelCallback = ctx.callbackQuery?.data === 'conversation:cancel';
  const isCancelCommand = ctx.message?.text?.trim() === '/cancel';
  if (!isCancelCallback && !isCancelCommand) return false;

  if (isCancelCallback) {
    await safeAnswerCallbackQuery(ctx, { text: t(ctx, 'operation_cancelled') });
  } else {
    await deleteConsumedInputMessage(ctx);
  }
  if (typeof conversation.external === 'function') {
    await conversation.external((outsideCtx) => {
      clearTransientConversationSession(outsideCtx?.session ?? (ctx as MenuContext).session);
    });
  } else {
    clearTransientConversationSession((ctx as MenuContext).session);
  }
  await replyInConversationWithRole(conversation, ctx, t(ctx, 'operation_cancelled'), 'prompt', {
    reply_markup: backKeyboard(ctx, destination),
  });
  return true;
}

/** Defense-in-depth admin authorization check for direct admin callback handlers. */
export async function requireAdminCallback(ctx: MenuContext): Promise<boolean> {
  const telegramId = ctx.from?.id;
  if (telegramId && ctx.services?.isAdmin?.(telegramId)) return true;
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: t(ctx, 'access_denied'), show_alert: true });
  }
  return false;
}

/** Wrap `bot.callbackQuery` registrations so every admin route enforces `requireAdminCallback`. */
export function guardAdminCallbacks(
  bot: Pick<Bot<MenuContext>, 'callbackQuery'>
): Bot<MenuContext>['callbackQuery'] {
  return ((
    trigger: Parameters<Bot<MenuContext>['callbackQuery']>[0],
    ...handlers: Parameters<Bot<MenuContext>['callbackQuery']>[1][]
  ) =>
    bot.callbackQuery(
      trigger,
      ...handlers.map((handler) => async (ctx: MenuContext, next: () => Promise<void>) => {
        if (!(await requireAdminCallback(ctx))) return;
        return await (
          handler as unknown as (ctx: MenuContext, next: () => Promise<void>) => unknown
        )(ctx, next);
      })
    )) as Bot<MenuContext>['callbackQuery'];
}

/** Reset transient conversation handoff keys without clearing durable UI tracking or promo selection. */
export function clearTransientConversationSession(session: SessionData | undefined): void {
  if (!session) return;
  delete session.adminPromoEditId;
  delete session.adminDirectMessageTargetTelegramId;
  delete session.transferConfigId;
  delete session.transferConfigOwnerTelegramId;
  delete session.renewConfigId;
  delete session.renewConfigUsername;
  delete session.labelConfigId;
  delete session.pendingConfigId;
  delete session.pendingAutoRenew;
  delete session.adminPanelId;
  delete session.adminPanelAction;
  delete session.adminPanelActionAt;
  delete session.adminPanelDraft;
  delete session.adminReceiptBatch;
  delete session.adminQuickTopup;
  delete session.adminInput;
  delete session.adminDraft;
  delete session.bankCardsReturnTo;
  delete session.pendingCustomNamePurchase;
  delete session.phoneVerifyReturnAction;
  delete session.manualFallbackOrder;
}

/** Admin variant of explicit conversation cancellation. */
export function handleAdminConversationCancel(
  conversation: MyConversation,
  ctx: ConversationContext
): Promise<boolean> {
  return handleConversationCancel(conversation, ctx, 'admin');
}

/**
 * Navigation buttons, urgent admin alert actions, and bot commands remain global
 * escape hatches while a conversation is waiting. Halting with `next` lets the
 * normal route own the acknowledgement and destination rendering instead of trapping the user.
 */
export async function forwardConversationNavigation(
  conversation: MyConversation,
  ctx: ConversationContext
): Promise<void> {
  const callbackData = ctx.callbackQuery?.data ?? '';
  const messageText = ctx.message?.text?.trim();
  const isNavigationCallback =
    /^nav:(?:home|main|admin|admin:sales|wallet|shop)$/u.test(callbackData) ||
    /^(?:main|shop|wallet)-menu\//u.test(callbackData) ||
    /^adm:/u.test(callbackData) ||
    /^a:p:/u.test(callbackData) ||
    /^(?:receipt|rcpt):/u.test(callbackData) ||
    /^subs:page:\d+$/u.test(callbackData) ||
    /^(?:config:(?:view|refresh|qr|set|toggle|revoke_prompt|revoke_confirm|delete_prompt|refund_confirm|delete_confirm|transfer|label|links|links_txt)|sub:detail):/u.test(
      callbackData
    ) ||
    /^renew:(?:open|confirm|custom|clear_promo|package):/u.test(callbackData) ||
    /^(?:r|ar):p:/u.test(callbackData) ||
    /^autorenew:(?:on|off|custom|confirm|off_confirm|pkg):/u.test(callbackData) ||
    /^porder:(?:check|cancel|manual):/u.test(callbackData) ||
    /^shop:(?:open|clear_promo|apply_promo)$/u.test(callbackData) ||
    /^checkout:(?:resume$|promo:|clear_promo:)/u.test(callbackData) ||
    /^buy:confirm:/u.test(callbackData) ||
    /^wallet:history:page:\d+$/u.test(callbackData) ||
    /^locale:(?:fa|en)$/u.test(callbackData) ||
    /^wheel:(?:open|spin)$/u.test(callbackData) ||
    callbackData === 'trial:claim' ||
    callbackData === 'fj:check' ||
    callbackData === 'phone:verify:start' ||
    callbackData === 'topup:direct' ||
    callbackData === 'admin:panels:open' ||
    callbackData === 'ui:dismiss';
  const isBotCommand = /^\/[a-z][a-z0-9_]*(?:@[a-z0-9_]+)?(?:\s|$)/iu.test(messageText ?? '');
  if (isNavigationCallback || (isBotCommand && messageText !== '/cancel')) {
    if (typeof conversation.external === 'function') {
      await conversation.external((outsideCtx) => {
        clearTransientConversationSession(outsideCtx?.session ?? (ctx as MenuContext).session);
      });
    } else {
      clearTransientConversationSession((ctx as MenuContext).session);
    }
    await conversation.halt({ next: true });
  }
}

/** Delete a user message only after a flow has explicitly consumed it as input. */
export async function deleteConsumedInputMessage(
  ctx: Pick<ConversationContext, 'api' | 'chat' | 'message'>
): Promise<boolean> {
  const messageId = ctx.message?.message_id;
  if (!messageId) return false;
  return safelyDeleteMessage(ctx, messageId);
}

export async function safelyDeleteMessage(
  ctx: Pick<ConversationContext, 'api' | 'chat'>,
  messageId: number
): Promise<boolean> {
  const chatId = ctx.chat?.id;
  if (!chatId) return false;
  const store = uiTracking.getStore();
  if (store?.turn) {
    store.turn.didExplicitDelete = true;
    if (store.turn.activeMessageId === messageId) {
      store.turn.activeMessageId = undefined;
    }
  }
  try {
    await ctx.api.deleteMessage(chatId, messageId);
    return true;
  } catch (error) {
    const message = errorMessage(error);
    // These failures are permanent and should not keep stale IDs in session.
    return (
      message.includes('message to delete not found') ||
      message.includes("message can't be deleted") ||
      message.includes('message_id_invalid')
    );
  }
}

function isMessageResult(value: unknown): value is { message_id: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'message_id' in value &&
    typeof value.message_id === 'number'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
}
