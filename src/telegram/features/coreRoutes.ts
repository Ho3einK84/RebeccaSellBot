/** Compose Telegram route modules in precedence-sensitive order. */

import type { Bot } from 'grammy';
import type { BotServices, MenuContext } from '../types.js';
import {
  backKeyboard,
  buildUserEmptyState,
  buildUserScreen,
  isArtifactMessage,
  isRegisteredDurablePushMessage,
  renderScreen,
} from '../ui.js';
import { t } from '../locale.js';
import { mainMenu } from '../keyboards/mainMenu.js';
import { registerPromoAdminRoutes } from './admin/promoRoutes.js';
import { registerAdminUserRoutes } from './admin/userRoutes.js';
import { registerAdminGroupRoutes } from './admin/groupRoutes.js';
import { registerReceiptAdminRoutes } from './admin/receiptRoutes.js';
import { registerAdminMaintenanceRoutes } from './admin/maintenanceRoutes.js';
import { registerAdminBroadcastRoutes } from './admin/broadcastRoutes.js';
import { registerAdminChannelBotRoutes } from './admin/channelRoutes.js';
import { registerAdminBulkGiftRoutes } from './admin/bulkGiftRoutes.js';
import { registerAdminPanelRoutes } from './admin/panelRoutes.js';
import { attachAdminRouter } from '../admin/adminRouter.js';
import { registerAdminHomeRoutes, renderAdminHomeScreen } from '../admin/adminHome.js';
import { registerAdminQuickCommands } from '../admin/adminCommands.js';
import { registerAdminSalesRoutes } from '../admin/adminSalesRoutes.js';
import { registerAdminSettingsRoutes } from '../admin/adminSettingsRoutes.js';
import { registerAdminForcedJoinRoutes } from '../admin/adminForcedJoinRoutes.js';
import { registerAdminPaymentGatewayRoutes } from '../admin/adminPaymentGatewayRoutes.js';
import { registerAdminTextsRoutes } from '../admin/adminTextsRoutes.js';
import { registerSubscriptionRoutes } from './subscriptions/routes.js';
import { registerBaseRoutes } from './baseRoutes.js';
import { registerPurchaseRoutes } from './purchaseRoutes.js';
import { registerPaymentOrderRoutes } from './paymentOrderRoutes.js';
import { registerConfigRoutes } from './configRoutes.js';
import { registerLuckyWheelRoutes } from './luckyWheelRoutes.js';
import { registerTutorialRoutes } from './tutorialRoutes.js';
import {
  handlePhoneVerificationCancel,
  handleStatelessPhoneContact,
  isPhoneCancelText,
} from './phoneVerification.js';

export function registerCoreRoutes(bot: Bot<MenuContext>, services: BotServices): void {
  registerAdminHomeRoutes();
  registerAdminGroupRoutes();
  registerAdminSalesRoutes();
  registerAdminSettingsRoutes();
  registerAdminForcedJoinRoutes();
  registerAdminBulkGiftRoutes();
  registerAdminPaymentGatewayRoutes();
  registerAdminTextsRoutes();
  registerBaseRoutes(bot, services);
  registerAdminQuickCommands(bot, services);
  attachAdminRouter(bot);

  registerPromoAdminRoutes(bot);
  registerAdminUserRoutes(bot);
  registerReceiptAdminRoutes(bot);
  registerAdminMaintenanceRoutes(bot);
  registerAdminBroadcastRoutes(bot);
  registerAdminChannelBotRoutes();
  registerAdminPanelRoutes(bot);
  registerSubscriptionRoutes(bot);

  registerPurchaseRoutes(bot, services);
  registerPaymentOrderRoutes(bot, services);
  registerConfigRoutes(bot, services);
  registerLuckyWheelRoutes(bot, services);
  registerTutorialRoutes(bot);

  // Stateless one-step phone contact handler (both bot ReplyKeyboard and Mini App
  // `WebApp.requestContact()`). Never routes through `@grammyjs/conversations`, so
  // raw phone numbers are never persisted in `grammy_sessions` replay logs.
  bot.on('message:contact', async (ctx) => {
    await handleStatelessPhoneContact(ctx, services);
  });

  // Plain text that was not consumed by a conversation, secret-input route, or
  // subscription-link handler remains visible and gets an explicit home state.
  bot.on('message:text', async (ctx) => {
    const trimmed = ctx.message.text.trim();
    if (isPhoneCancelText(trimmed, services)) {
      await handlePhoneVerificationCancel(ctx);
      return;
    }

    if (
      ctx.from?.id &&
      services.isAdmin(ctx.from.id) &&
      ctx.session?.adminLastContext === 'admin'
    ) {
      await renderAdminHomeScreen(ctx, {
        tone: 'info',
        text: t(ctx, 'unexpected_text_hint'),
      });
      return;
    }

    await renderScreen(
      ctx,
      buildUserScreen({
        emoji: '🏠',
        title: t(ctx, 'home_title'),
        subtitle: t(ctx, 'home_subtitle'),
        footer: t(ctx, 'unexpected_text_hint'),
      }),
      { parse_mode: 'Markdown', reply_markup: mainMenu }
    );
  });

  // Final callback safety net. Every button must stop Telegram's loading
  // spinner, including callbacks from messages created by older deployments.
  bot.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'button_expired'), show_alert: true });
    const inAdmin = Boolean(
      ctx.from?.id && services.isAdmin(ctx.from.id) && ctx.session?.adminLastContext === 'admin'
    );
    const outcome = await renderScreen(
      ctx,
      buildUserEmptyState('⌛️', t(ctx, 'button_expired'), t(ctx, 'button_expired_help')),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, inAdmin ? 'admin' : 'main') }
    );
    const cbMsgId = ctx.callbackQuery?.message?.message_id;
    if (
      outcome === 'replied' &&
      cbMsgId !== undefined &&
      !isArtifactMessage(ctx.session, cbMsgId) &&
      !isRegisteredDurablePushMessage(ctx.chat?.id, cbMsgId)
    ) {
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    }
  });
}
