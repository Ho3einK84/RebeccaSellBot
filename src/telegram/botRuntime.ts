/** Middleware, session and conversation composition for the Telegram bot. */

import { GrammyError, InlineKeyboard, session, type Bot, type StorageAdapter } from 'grammy';
import { autoRetry } from '@grammyjs/auto-retry';
import {
  conversations,
  createConversation,
  type ConversationData,
  type VersionedState,
} from '@grammyjs/conversations';
import { sequentialize } from '@grammyjs/runner';
import { apiThrottler } from '@grammyjs/transformer-throttler';
import { PostgresSessionAdapter, runWithSessionContext } from '../infra/sessionAdapter.js';
import { metrics } from '../infra/metrics.js';
import type {
  BotServices,
  ConversationContext,
  MenuContext,
  MyConversation,
  SessionData,
} from './types.js';
import {
  autoRenewCustomConversation,
  buyPackageCustomNameConversation,
  customAmountConversation,
  editConfigLabelConversation,
  promoConversation,
  transferConfigConversation,
  transferBalanceConversation,
  renewConfigConversation,
} from './conversations/userConversations.js';
import { topupConversation } from './conversations/user/topupConversation.js';
import {
  dismissPendingPhoneKeyboardIfActive,
  handlePhoneVerificationCancel,
  isPendingPhoneVerificationActive,
  isPhoneCancelText,
} from './features/phoneVerification.js';
import {
  adminCreatePromoConversation,
  adminBulkPromoConversation,
  adminEditPromoConversation,
  adminSearchPromoConversation,
  adminBroadcastConversation,
  adminDirectMessageConversation,
  adminPanelConversation,
} from './conversations/adminConversations.js';
import { rateLimitMiddleware } from './middleware/rateLimit.js';
import {
  FORCED_JOIN_CHECK_CALLBACK,
  forcedJoinGlobalMiddleware,
  isStartCommandText,
} from './middleware/forcedJoin.js';
import {
  registrationMode,
  reportGroupEnabled,
  unifiedOpsChatId,
} from '../domain/services/FeatureSettings.js';
import {
  evaluateRegistrationAccess,
  extractStartReferralCode,
} from '../domain/services/RegistrationPolicy.js';
import { renderRegistrationBlockedReply } from './registrationGuard.js';
import { registerAdminAlertDeliveryWrapper } from '../domain/services/AdminAlertService.js';
import { registerAdminAlertHook } from '../domain/services/RebeccaService.js';
import { logger } from '../infra/logger.js';
import { resolveServiceLocale, t, tForLocale } from './locale.js';
import {
  buildAdminScreen,
  buildUserScreen,
  cleanChatUiMiddleware,
  forgetUiMessage,
  registerDurablePushMessage,
  safelyDeleteMessage,
  uiMessageTrackingTransformer,
  withUiMessageRole,
} from './ui.js';
import { registerAdminInputMiddleware } from './admin/adminInput.js';
import { dispatchAdminRoute } from './admin/adminRouter.js';
import {
  escapeTelegramMarkdown,
  safeFormattingTransformer,
  sanitizeTelegramInlineCode,
} from './rendering.js';

export function configureBotRuntime(
  bot: Bot<MenuContext>,
  services: BotServices,
  options?: { sessionStorage?: StorageAdapter<SessionData> }
): void {
  // getOrCreateUser already reads the full user row on the normal private-chat
  // path. Reuse its ban flag later instead of issuing a second PostgreSQL query
  // for every Telegram update.
  const knownBanStatus = new WeakMap<object, boolean>();
  // Remember confirmed existing users in a bounded LRU Set so returning users
  // skip the redundant `userService.exists()` query on every update.
  const knownExistingUsers = new Set<number>();
  const MAX_KNOWN_EXISTING_USERS = 10_000;
  const markUserKnown = (telegramId: number): void => {
    if (knownExistingUsers.has(telegramId)) return;
    knownExistingUsers.add(telegramId);
    if (knownExistingUsers.size > MAX_KNOWN_EXISTING_USERS) {
      const oldest = knownExistingUsers.values().next().value as number | undefined;
      if (oldest !== undefined) knownExistingUsers.delete(oldest);
    }
  };

  // Bounded 429 retry + API-level rate throttler (respects Telegram flood limits)
  bot.api.config.use(
    autoRetry({
      maxRetryAttempts: 3,
      maxDelaySeconds: 10,
      rethrowInternalServerErrors: true,
      rethrowHttpErrors: true,
    })
  );
  const throttler = apiThrottler();
  bot.api.config.use(throttler);
  bot.api.config.use(safeFormattingTransformer({ upgradeMarkdownToHtml: true }));
  bot.api.config.use(uiMessageTrackingTransformer());

  // Protect operational alerts dispatched by AdminAlertService from Clean-Chat deletion
  // (uiMessageTrackingTransformer also registers durable push IDs automatically).
  registerAdminAlertDeliveryWrapper((_adminId, fn) => withUiMessageRole('notification', fn));

  // Register admin alert hook — RebeccaService fires this on origin-down and 401 auth failure
  registerAdminAlertHook(async (alert) => {
    for (const adminId of services.adminIds) {
      try {
        const locale =
          (await services.userService.getLocale(adminId)) ??
          resolveServiceLocale(services.translationService);
        const keyboard = new InlineKeyboard()
          .text(
            tForLocale(services.translationService, locale, 'admin_panel_manage_button'),
            'admin:panels:open'
          )
          .text(tForLocale(services.translationService, locale, 'menu_close'), 'ui:dismiss');
        const panelLabel = alert.panelName ?? alert.panelId ?? '—';
        const safePanelCode = sanitizeTelegramInlineCode(panelLabel);
        const safeEndpointCode = sanitizeTelegramInlineCode(alert.endpoint);
        const messageText =
          alert.kind === 'rebecca_auth_failed'
            ? locale === 'fa'
              ? `🔐 *خطای احراز هویت پنل ربکا (HTTP ${alert.status})*\n\nپنل: \`${safePanelCode}\`\nمسیر: \`${safeEndpointCode}\`\n\nکلید API یا رمز عبور ادمین پنل رد شده است. لطفاً اطلاعات اتصال پنل را بررسی و به‌روزرسانی کنید.`
              : `🔐 *Rebecca Panel Auth Failure (HTTP ${alert.status})*\n\nPanel: \`${safePanelCode}\`\nEndpoint: \`${safeEndpointCode}\`\n\nPanel API key or admin credentials were rejected. Please inspect and update panel credentials.`
            : buildAdminPanelOutageScreen(
                services,
                locale,
                panelLabel,
                alert.endpoint,
                alert.attempts
              );
        const sent = await withUiMessageRole('notification', () =>
          bot.api.sendMessage(adminId, messageText, {
            parse_mode: 'Markdown',
            reply_markup: keyboard,
          })
        );
        registerDurablePushMessage(adminId, sent?.message_id);
      } catch (err) {
        logger.warn({ err, adminId }, 'Failed to send admin alert');
      }
    }
  });

  // Isolate session read-snapshots per async update context (AsyncLocalStorage)
  // and serialize updates per chat so concurrent polling/webhook traffic never
  // races on the same user's session or conversation state.
  bot.use((ctx, next) => {
    const kind = ctx.callbackQuery ? 'callback_query' : ctx.message ? 'message' : 'other';
    metrics.incBotUpdate(kind);
    return runWithSessionContext(() => next());
  });
  bot.use(sequentialize((ctx) => ctx.chat?.id.toString() ?? ctx.from?.id.toString()));

  // Inject services into context
  bot.use(async (ctx, next) => {
    ctx.services = services;
    return next();
  });

  // Financial and administrative flows are private-chat only. Group updates
  // never create sessions or expose account details to other participants,
  // EXCEPT strictly allowlisted stateless admin moderation callbacks inside
  // the enabled & configured Report Group.
  bot.use(async (ctx, next) => {
    if (!ctx.chat || ctx.chat.type === 'private') return next();
    const cbData = ctx.callbackQuery?.data;
    const isGroupActive =
      typeof services.translationService?.getSetting === 'function' &&
      reportGroupEnabled(services.translationService);
    const configuredReportGroupId = isGroupActive
      ? unifiedOpsChatId(services.translationService)
      : '';
    const chatMatchesConfiguredReportGroup =
      Boolean(configuredReportGroupId) &&
      (String(ctx.chat.id) === configuredReportGroupId ||
        (configuredReportGroupId.startsWith('@') &&
          'username' in ctx.chat &&
          typeof ctx.chat.username === 'string' &&
          `@${ctx.chat.username}`.toLowerCase() === configuredReportGroupId.toLowerCase()));
    if (
      cbData &&
      chatMatchesConfiguredReportGroup &&
      ctx.from?.id &&
      services.isAdmin(ctx.from.id) &&
      isReportGroupSafeCallbackData(cbData)
    ) {
      return next();
    }
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'private_chat_only'), show_alert: true });
    }
  });

  // Follow the configured default locale initially, and allow users to make an explicit
  // choice in the language picker. Background jobs use this persisted preference later.
  bot.use(async (ctx, next) => {
    const defaultLocale =
      typeof services.translationService?.getDefaultLocale === 'function'
        ? services.translationService.getDefaultLocale()
        : resolveServiceLocale(services.translationService);
    const isStartCommand = isStartCommandText(ctx.message?.text);
    const isForcedJoinCheck = ctx.callbackQuery?.data === FORCED_JOIN_CHECK_CALLBACK;

    if (ctx.from?.id && ctx.chat?.type === 'private') {
      try {
        const exists =
          knownExistingUsers.has(ctx.from.id) || (await services.userService.exists(ctx.from.id));
        if (exists) markUserKnown(ctx.from.id);
        const isAdmin = services.isAdmin(ctx.from.id);

        if (!exists && !isAdmin) {
          const mode =
            typeof services.translationService?.getSetting === 'function'
              ? registrationMode(services.translationService)
              : 'open';

          if (mode !== 'open') {
            // In invite_only mode, allow `fj:check` through to session + forcedJoinRoutes
            // which resumes `handleStartCommand` where `pendingReferralCode` is validated.
            if (mode === 'invite_only' && isForcedJoinCheck) {
              ctx.userLocale = defaultLocale;
              knownBanStatus.set(ctx, false);
              return next();
            }

            const access = await evaluateRegistrationAccess({
              telegramId: ctx.from.id,
              isAdmin: false,
              userExists: false,
              settings: services.translationService,
              referralCode: isStartCommand
                ? extractStartReferralCode(ctx.message?.text)
                : undefined,
              referralService: services.referralService,
            });
            if (!access.allowed) {
              ctx.userLocale = defaultLocale;
              await renderRegistrationBlockedReply(ctx, services, access.reason);
              return;
            }
          }
        }

        if (!exists && (isStartCommand || isForcedJoinCheck)) {
          // Allow /start and forced-join re-check to handle first registration with referral and language onboarding
          ctx.userLocale = defaultLocale;
          knownBanStatus.set(ctx, false);
          return next();
        }

        const user = await services.walletService.getOrCreateUser(
          ctx.from.id,
          ctx.from.username ?? null,
          ctx.from.first_name ?? null,
          ctx.from.last_name ?? null,
          undefined,
          defaultLocale,
          'telegram_interaction'
        );
        markUserKnown(ctx.from.id);
        ctx.userLocale = user.locale === 'en' ? 'en' : 'fa';
        knownBanStatus.set(ctx, user.isBanned);
      } catch (err) {
        logger.debug(
          { telegramId: ctx.from.id, errorName: err instanceof Error ? err.name : typeof err },
          'Could not update Telegram user activity'
        );
        const isAdmin = services.isAdmin(ctx.from.id);
        const mode =
          typeof services.translationService?.getSetting === 'function'
            ? registrationMode(services.translationService)
            : 'open';
        if (!isAdmin && mode !== 'open' && !knownExistingUsers.has(ctx.from.id)) {
          ctx.userLocale = defaultLocale;
          await renderRegistrationBlockedReply(
            ctx,
            services,
            mode === 'closed' ? 'closed' : 'invite_only'
          ).catch(() => undefined);
          return;
        }
      }
    }
    if (ctx.from?.id && !ctx.userLocale) {
      try {
        ctx.userLocale = (await services.userService.getLocale(ctx.from.id)) ?? defaultLocale;
      } catch (err) {
        logger.debug(
          { telegramId: ctx.from.id, errorName: err instanceof Error ? err.name : typeof err },
          'Could not load saved Telegram locale'
        );
        ctx.userLocale = defaultLocale;
      }
    }
    return next();
  });

  // Menu callback data is user-controlled input. Enforce Telegram-side admin
  // authorization in middleware as well as at the /admin entry point.
  bot.use(async (ctx, next) => {
    const data = ctx.callbackQuery?.data;
    if (data && isAdminCallbackData(data) && !services.isAdmin(ctx.from?.id ?? 0)) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'access_denied'), show_alert: true });
      logger.warn({ telegramId: ctx.from?.id }, 'Unauthorized admin callback rejected');
      return;
    }
    return next();
  });

  // Postgres session storage
  bot.use(
    session({
      initial: () => ({}),
      storage: options?.sessionStorage ?? new PostgresSessionAdapter<SessionData>(),
      getSessionKey: (ctx) => (ctx.chat && ctx.from ? `${ctx.chat.id}:${ctx.from.id}` : undefined),
    })
  );

  // Keep private chats focused on the current screen. This runs after session
  // hydration so the list of replaceable bot messages survives restarts.
  bot.use(cleanChatUiMiddleware());

  // Ban check — silently drop updates from banned users
  bot.use(async (ctx, next) => {
    const telegramId = ctx.from?.id;
    if (!telegramId) return next();
    try {
      const isBanned = knownBanStatus.get(ctx) ?? (await services.userService.isBanned(telegramId));
      if (isBanned) {
        if (ctx.callbackQuery) await ctx.answerCallbackQuery();
        return;
      }
    } catch (err) {
      logger.warn(
        { errorName: err instanceof Error ? err.name : typeof err, telegramId },
        'Ban lookup failed; update rejected safely'
      );
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: t(ctx, 'operation_failed'), show_alert: true });
      } else {
        await ctx.reply(t(ctx, 'operation_failed'));
      }
      return;
    }
    return next();
  });

  // Maintenance mode check — if bot_enabled is false, reject non-admin interactions
  bot.use(async (ctx, next) => {
    const telegramId = ctx.from?.id;
    if (!telegramId) return next();
    if (services.isAdmin(telegramId)) return next();

    const botEnabled = services.translationService.getSettingBool('bot_enabled', true);
    if (!botEnabled) {
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({
          text: t(ctx, 'bot_maintenance_alert'),
          show_alert: true,
        });
      } else {
        const maintenanceScreen = buildUserScreen({
          emoji: '🛠️',
          title: t(ctx, 'bot_maintenance_title'),
          subtitle: t(ctx, 'bot_maintenance_subtitle'),
          footer: t(ctx, 'bot_maintenance_message'),
        });
        await ctx.reply(maintenanceScreen, { parse_mode: 'Markdown' });
      }
      return;
    }
    return next();
  });

  // Always allow single-tap popover dismissal (`ui:dismiss`) even when a
  // conversation is active, without mutating or cancelling conversation state.
  bot.use(async (ctx, next) => {
    if (ctx.callbackQuery?.data === 'ui:dismiss') {
      await ctx.answerCallbackQuery().catch(() => {});
      if (ctx.callbackQuery.message) {
        const messageId = ctx.callbackQuery.message.message_id;
        await safelyDeleteMessage(ctx, messageId);
        forgetUiMessage(ctx.session, messageId);
        if (ctx.session?.activeQrPopoverMessageId === messageId) {
          delete ctx.session.activeQrPopoverMessageId;
        }
        if (ctx.chat?.id && services.scheduledMessageDeletionService) {
          await services.scheduledMessageDeletionService
            .cancelForMessage(ctx.chat.id, messageId)
            .catch(() => {});
        }
      }
      return;
    }
    return next();
  });

  // Mandatory channel join gate (global scope = 'all'). Runs after session, ban,
  // and maintenance checks so `/start ref_...` referral payloads are preserved in
  // Postgres session while unjoined non-admin users are diverted to the join screen.
  bot.use(forcedJoinGlobalMiddleware(services));

  // Stateless phone-verification escape & ReplyKeyboard cleanup middleware.
  // Clears any open phone-share ReplyKeyboard if the user cancels or navigates away
  // without ever putting raw phone numbers into `@grammyjs/conversations` replay logs.
  bot.use(async (ctx, next) => {
    if (!isPendingPhoneVerificationActive(ctx.session)) return next();

    const cbData = ctx.callbackQuery?.data;
    if (cbData) {
      if (cbData === 'ui:noop' || cbData === 'phone:verify:start') {
        return next();
      }
      if (cbData === 'conversation:cancel') {
        await handlePhoneVerificationCancel(ctx);
        return;
      }
      await dismissPendingPhoneKeyboardIfActive(ctx);
      return next();
    }

    const rawText = ctx.message?.text;
    if (typeof rawText === 'string') {
      if (isPhoneCancelText(rawText, services)) {
        await handlePhoneVerificationCancel(ctx);
        return;
      }
      if (rawText.trim().startsWith('/')) {
        await dismissPendingPhoneKeyboardIfActive(ctx);
        return next();
      }
    }

    return next();
  });

  // Non-blocking, Postgres-session-backed admin input engine. Runs before
  // conversations so active text prompts work seamlessly without locking alerts.
  registerAdminInputMiddleware(bot, dispatchAdminRoute);

  // Conversation plugin
  // Conversation contexts are created from scratch by the plugin and do not
  // inherit properties or API transformers installed on the outer bot. Reinject
  // services, locale, and route live API calls through `bot.api` via
  // `conversation.external(...)` so safe Markdown->HTML formatting, 429 retry,
  // throttling, and message tracking apply without re-running during replays.
  const CONVERSATION_MAX_WAIT_MS = 30 * 60 * 1000; // 30 minutes
  const conversationAdapter: StorageAdapter<VersionedState<ConversationData>> =
    options?.sessionStorage
      ? createBoundedInMemoryConversationAdapter(2_000)
      : new PostgresSessionAdapter<VersionedState<ConversationData>>({
          maxCapacity: 2_000,
          ttlMs: 5 * 60 * 1000,
        });

  bot.use(
    conversations<MenuContext, ConversationContext>({
      storage: {
        type: 'key',
        version: 'v1',
        adapter: conversationAdapter,
        getStorageKey: (ctx) =>
          ctx.chat && ctx.from ? `conv:${ctx.chat.id}:${ctx.from.id}` : undefined,
      },
      plugins: (conversation) => [
        conversationContextMiddleware(services, {
          upgradeMarkdownToHtml: true,
          conversation,
          liveApi: bot.api,
        }),
      ],
    })
  );
  const convOpts = (id: string) => ({ id, maxMillisecondsToWait: CONVERSATION_MAX_WAIT_MS });
  bot.use(
    createConversation(
      buyPackageCustomNameConversation,
      convOpts('buyPackageCustomNameConversation')
    )
  );
  bot.use(createConversation(customAmountConversation, convOpts('customAmountConversation')));
  bot.use(createConversation(renewConfigConversation, convOpts('renewConfigConversation')));
  bot.use(createConversation(autoRenewCustomConversation, convOpts('autoRenewCustomConversation')));
  bot.use(createConversation(promoConversation, convOpts('promoConversation')));
  bot.use(createConversation(transferConfigConversation, convOpts('transferConfigConversation')));
  bot.use(createConversation(editConfigLabelConversation, convOpts('editConfigLabelConversation')));
  bot.use(createConversation(transferBalanceConversation, convOpts('transferBalanceConversation')));
  bot.use(createConversation(topupConversation, convOpts('topupConversation')));
  bot.use(
    createConversation(adminCreatePromoConversation, convOpts('adminCreatePromoConversation'))
  );
  bot.use(createConversation(adminBulkPromoConversation, convOpts('adminBulkPromoConversation')));
  bot.use(createConversation(adminEditPromoConversation, convOpts('adminEditPromoConversation')));
  bot.use(
    createConversation(adminSearchPromoConversation, convOpts('adminSearchPromoConversation'))
  );
  bot.use(createConversation(adminBroadcastConversation, convOpts('adminBroadcastConversation')));
  bot.use(
    createConversation(adminDirectMessageConversation, convOpts('adminDirectMessageConversation'))
  );
  bot.use(createConversation(adminPanelConversation, convOpts('adminPanelConversation')));

  // Conversations must see replies before the light plain-text limiter; a
  // global limiter before this point left admin conversations waiting forever.
  // Callbacks stay responsive and each mutating action has its own guard.
  bot.use(rateLimitMiddleware());
}

/**
 * Strict allowlist of stateless moderation callbacks permitted inside the
 * configured Telegram Report Group. Never allows user-dossier views, queues,
 * settings, or arbitrary admin menus that would expose PII in a group chat.
 */
export function isReportGroupSafeCallbackData(data: string): boolean {
  return (
    /^(?:receipt:quick_approve|rcpt:qa):[a-zA-Z0-9_-]+(?::\d+)?$/u.test(data) ||
    /^(?:receipt:(?:approve|reject)_prompt|rcpt:(?:ap|rp)):[a-zA-Z0-9_-]+(?::\d+)?$/u.test(data) ||
    /^(?:receipt:reject_confirm|rcpt:rej):[a-zA-Z0-9_-]+:\d+:[a-z_]+$/u.test(data) ||
    /^(?:receipt:(?:approve|reject)_confirm|rcpt:(?:ac|rc)):[a-zA-Z0-9_-]+(?::\d+)?$/u.test(data) ||
    /^adm:rcpt:(?:ok|rp):[a-zA-Z0-9_-]+(?::\d+)?$/u.test(data) ||
    /^adm:rcpt:rej:[a-zA-Z0-9_-]+:\d+:[a-z_]+$/u.test(data) ||
    /^adm:rff:(?:ok|rej):[A-Za-z0-9_-]{8,36}$/u.test(data)
  );
}

/** Identify both explicit admin routes and grammY's encoded admin submenu callbacks. */
export function isAdminCallbackData(data: string): boolean {
  return (
    data.startsWith('adm:') ||
    /^admin(?:-[a-z0-9]+)*-menu\//u.test(data) ||
    data.startsWith('admin:') ||
    data.startsWith('admin_') ||
    data.startsWith('a:p:') ||
    data.startsWith('receipt:') ||
    data.startsWith('receipt-') ||
    data.startsWith('rcpt:') ||
    data.startsWith('promo:') ||
    data.startsWith('promo-') ||
    data.startsWith('set-') ||
    data.startsWith('pkg-') ||
    data.startsWith('cat:') ||
    data.startsWith('cv:') ||
    data.startsWith('ref:') ||
    data.startsWith('pay:') ||
    data.startsWith('bc:') ||
    data.startsWith('pp:') ||
    data.startsWith('text-') ||
    data.startsWith('text:') ||
    data.startsWith('wheel_cfg:') ||
    data.startsWith('backup:') ||
    data.startsWith('webapp:') ||
    data.startsWith('naming:') ||
    data.startsWith('nm-set:') ||
    data.startsWith('pfx:') ||
    data.startsWith('tmpl:') ||
    (data.startsWith('trial:') && data !== 'trial:claim') ||
    data.startsWith('target:') ||
    data.startsWith('balance-op:') ||
    data.startsWith('balance-confirm') ||
    data.startsWith('broadcast:') ||
    data.startsWith('direct-confirm') ||
    data.startsWith('cdisc:')
  );
}

const ZERO_PAYLOAD_API_METHODS = new Set([
  'getMe',
  'getWebhookInfo',
  'getForumTopicIconStickers',
  'getAvailableGifts',
  'logOut',
  'close',
  'getMyStarBalance',
  'removeMyProfilePhoto',
  'getChatShareThemeBackdrops',
]);

function createBoundedInMemoryConversationAdapter<T>(maxCapacity: number): StorageAdapter<T> {
  const store = new Map<string, T>();
  return {
    read(key: string): T | undefined {
      const value = store.get(key);
      if (value !== undefined) {
        store.delete(key);
        store.set(key, value);
      }
      return value;
    },
    write(key: string, value: T): void {
      store.delete(key);
      store.set(key, value);
      while (store.size > maxCapacity) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) break;
        store.delete(oldest);
      }
    },
    delete(key: string): void {
      store.delete(key);
    },
  };
}

export interface ConversationContextMiddlewareOptions {
  upgradeMarkdownToHtml?: boolean;
  conversation?: MyConversation;
  liveApi?: Pick<Bot<MenuContext>['api'], 'raw'>;
}

export function conversationContextMiddleware(
  services: BotServices,
  options?: ConversationContextMiddlewareOptions
) {
  const upgradeMarkdownToHtml = options?.upgradeMarkdownToHtml === true;
  const conversation = options?.conversation;
  const liveApi = options?.liveApi;
  return async (ctx: ConversationContext, next: () => Promise<void>): Promise<void> => {
    ctx.services = services;
    if (typeof ctx.api?.config?.use === 'function') {
      // Always install deterministic safe formatting (HTML upgrade + plain-text fallback)
      // on the hydrated conversation Api so even direct or inside-external calls never crash
      // with `400: can't parse entities` or leak escaped `\<`/`\>` characters.
      ctx.api.config.use(safeFormattingTransformer({ upgradeMarkdownToHtml }));

      if (conversation) {
        type ApiPrev = Parameters<Parameters<typeof ctx.api.config.use>[0]>[0];
        type ApiMethod = Parameters<ApiPrev>[0];
        type ApiSignal = Parameters<ApiPrev>[2];
        const callRawApi = async (
          rawApi: Record<string, (...args: unknown[]) => Promise<unknown>> | undefined,
          prev: ApiPrev,
          method: ApiMethod,
          payload: unknown,
          signal: ApiSignal
        ) => {
          const fn = rawApi?.[method];
          if (typeof fn !== 'function') {
            return prev(method, payload as never, signal);
          }
          try {
            const result = ZERO_PAYLOAD_API_METHODS.has(method)
              ? await fn(signal)
              : await fn(payload, signal);
            return { ok: true as const, result };
          } catch (err) {
            if (err instanceof GrammyError) {
              return {
                ok: false as const,
                error_code: err.error_code,
                description: err.description,
                ...(err.parameters ? { parameters: err.parameters } : {}),
              };
            }
            throw err;
          }
        };

        // Bridge live conversation API calls through `outsideCtx.api` (`bot.api`) inside
        // `conversation.external(...)` so 429 auto-retry, global API throttling, HTML
        // upgrade, and Clean-Chat UI tracking execute strictly outside replay cycles.
        ctx.api.config.use(async (prev, method, payload, signal) => {
          if ((conversation as unknown as { insideExternal?: boolean }).insideExternal) {
            // Never delegate into `@grammyjs/conversations`'s replay transformer `prev`
            // while already inside an `external` op (which would log a nested action and
            // desync replay); invoke `liveApi.raw` directly when available.
            if (liveApi?.raw) {
              return (await callRawApi(
                liveApi.raw as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>,
                prev,
                method,
                payload,
                signal
              )) as ReturnType<typeof prev>;
            }
            return prev(method, payload, signal);
          }
          return (await conversation.external(async (outsideCtx) =>
            callRawApi(
              outsideCtx?.api?.raw as
                Record<string, (...args: unknown[]) => Promise<unknown>> | undefined,
              prev,
              method,
              payload,
              signal
            )
          )) as ReturnType<typeof prev>;
        });
      }
    }
    const defaultLocale =
      typeof services.translationService?.getDefaultLocale === 'function'
        ? services.translationService.getDefaultLocale()
        : resolveServiceLocale(services.translationService);
    if (ctx.from?.id) {
      try {
        ctx.userLocale = (await services.userService.getLocale(ctx.from.id)) ?? defaultLocale;
      } catch {
        ctx.userLocale = defaultLocale;
      }
    } else {
      ctx.userLocale = defaultLocale;
    }
    await next();
  };
}

export function buildAdminPanelOutageScreen(
  services: BotServices,
  locale: 'fa' | 'en',
  panel: string,
  endpoint: string,
  attempts: number
): string {
  const attemptsValue = `${attempts.toLocaleString(locale === 'fa' ? 'fa-IR' : 'en-US')} ${tForLocale(
    services.translationService,
    locale,
    'admin_panel_outage_attempts_unit'
  )}`;

  return buildAdminScreen({
    emoji: '🚨',
    title: tForLocale(services.translationService, locale, 'admin_panel_outage_title'),
    subtitle: tForLocale(services.translationService, locale, 'admin_panel_outage_subtitle'),
    primary: {
      emoji: '🔴',
      label: tForLocale(services.translationService, locale, 'admin_panel_status_label'),
      value: tForLocale(services.translationService, locale, 'ui_status_error'),
    },
    sections: [
      {
        emoji: '🔌',
        title: tForLocale(services.translationService, locale, 'admin_panel_connection_section'),
        fields: [
          {
            emoji: '🖥️',
            label: tForLocale(services.translationService, locale, 'admin_panel_name_label'),
            value: escapeTelegramMarkdown(panel),
          },
          {
            emoji: '🌐',
            label: tForLocale(services.translationService, locale, 'admin_panel_endpoint_label'),
            value: `\`${sanitizeTelegramInlineCode(endpoint)}\``,
          },
          {
            emoji: '🔁',
            label: tForLocale(
              services.translationService,
              locale,
              'admin_panel_outage_attempts_label'
            ),
            value: attemptsValue,
          },
        ],
      },
    ],
    footer: tForLocale(services.translationService, locale, 'admin_panel_outage_hint'),
  });
}
