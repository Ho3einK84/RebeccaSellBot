/** Middleware, session and conversation composition for the Telegram bot. */

import { InlineKeyboard, session, type Bot, type StorageAdapter } from 'grammy';
import { autoRetry } from '@grammyjs/auto-retry';
import { conversations, createConversation } from '@grammyjs/conversations';
import { sequentialize } from '@grammyjs/runner';
import { apiThrottler } from '@grammyjs/transformer-throttler';
import { PostgresSessionAdapter, runWithSessionContext } from '../infra/sessionAdapter.js';
import { metrics } from '../infra/metrics.js';
import type { BotServices, ConversationContext, MenuContext, SessionData } from './types.js';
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
import { registrationMode, reportGroupEnabled } from '../domain/services/FeatureSettings.js';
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
      ? services.translationService.getSetting('report_group_chat_id', '').trim()
      : '';
    if (
      cbData &&
      configuredReportGroupId &&
      String(ctx.chat.id) === configuredReportGroupId &&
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
  // inherit properties installed by the outer middleware tree. Reinject the
  // service container and durable locale so conversation-backed menu buttons
  // can execute and reply in the selected language.
  bot.use(
    conversations<MenuContext, ConversationContext>({
      plugins: [conversationContextMiddleware(services)],
    })
  );
  bot.use(createConversation(buyPackageCustomNameConversation, 'buyPackageCustomNameConversation'));
  bot.use(createConversation(customAmountConversation, 'customAmountConversation'));
  bot.use(createConversation(renewConfigConversation, 'renewConfigConversation'));
  bot.use(createConversation(autoRenewCustomConversation, 'autoRenewCustomConversation'));
  bot.use(createConversation(promoConversation, 'promoConversation'));
  bot.use(createConversation(transferConfigConversation, 'transferConfigConversation'));
  bot.use(createConversation(editConfigLabelConversation, 'editConfigLabelConversation'));
  bot.use(createConversation(transferBalanceConversation, 'transferBalanceConversation'));
  bot.use(createConversation(topupConversation, 'topupConversation'));
  bot.use(createConversation(adminCreatePromoConversation, 'adminCreatePromoConversation'));
  bot.use(createConversation(adminBulkPromoConversation, 'adminBulkPromoConversation'));
  bot.use(createConversation(adminEditPromoConversation, 'adminEditPromoConversation'));
  bot.use(createConversation(adminSearchPromoConversation, 'adminSearchPromoConversation'));
  bot.use(createConversation(adminBroadcastConversation, 'adminBroadcastConversation'));
  bot.use(createConversation(adminDirectMessageConversation, 'adminDirectMessageConversation'));
  bot.use(createConversation(adminPanelConversation, 'adminPanelConversation'));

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
    /^(?:receipt:quick_approve|rcpt:qa|adm:rcpt:ok):[a-zA-Z0-9_-]+(?::\d+)?$/u.test(data) ||
    /^(?:receipt:(?:approve|reject)_prompt|rcpt:(?:ap|rp)|adm:rcpt:(?:ap|rp)):[a-zA-Z0-9_-]+(?::\d+)?$/u.test(
      data
    ) ||
    /^(?:receipt:reject_confirm|rcpt:rej|adm:rcpt:rej):[a-zA-Z0-9_-]+:\d+:[a-z_]+$/u.test(data) ||
    /^(?:receipt:(?:approve|reject)_confirm|rcpt:(?:ac|rc)|adm:rcpt:(?:ac|rc)):[a-zA-Z0-9_-]+(?::\d+)?$/u.test(
      data
    ) ||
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

export function conversationContextMiddleware(services: BotServices) {
  return async (ctx: ConversationContext, next: () => Promise<void>): Promise<void> => {
    ctx.services = services;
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
