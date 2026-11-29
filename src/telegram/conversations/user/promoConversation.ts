import { InlineKeyboard } from 'grammy';
import type { ConversationContext, MyConversation } from '../../types.js';
import { t } from '../../locale.js';
import { sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  backKeyboard,
  buildUserEmptyState,
  buildUserPromptScreen,
  buildUserScreen,
  promptInConversation,
  replyInConversation,
  waitForTextInput,
} from '../../ui.js';
import { safeGetEffectiveUserPolicy } from '../../../domain/services/UserGroupService.js';

export async function promoConversation(conversation: MyConversation, ctx: ConversationContext) {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return;

  const returnDestination = await conversation.external((outsideCtx) =>
    outsideCtx.session.promoReturnDestination === 'shop' ? 'shop' : 'wallet'
  );
  const finishPromoFlow = () =>
    conversation.external((outsideCtx) => {
      delete outsideCtx.session.promoReturnDestination;
    });

  const promoAllowed = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    const policy = await safeGetEffectiveUserPolicy(services.userGroupService, telegramId);
    return policy.allowPromoCodes;
  });
  if (!promoAllowed) {
    await finishPromoFlow();
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState('🎟️', t(ctx, 'promo_title'), t(ctx, 'promo_not_allowed_for_group')),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, returnDestination) }
    );
    return;
  }

  await promptInConversation(
    conversation,
    ctx,
    buildUserPromptScreen(
      '🎟️',
      t(ctx, 'promo_title'),
      t(ctx, 'promo_input_hint'),
      t(ctx, 'promo_subtitle')
    ),
    { parse_mode: 'Markdown' }
  );
  const codeInput = await waitForTextInput(conversation, returnDestination);
  if (codeInput === undefined) {
    await finishPromoFlow();
    return;
  }
  const code = codeInput.trim();

  const res = await conversation.external((outsideCtx) =>
    outsideCtx.services!.promoService.redeemCode(telegramId, code)
  );
  const text = t(ctx, res.messageKey);
  if (res.success && res.code && res.codeType && res.codeType !== 'gift_credit') {
    const selectedAt = await conversation.now();
    const pendingPromo = {
      code: res.code,
      type: res.codeType,
      value: res.value ?? 0,
      minPurchaseAmount: res.minPurchaseAmount,
      maxDiscountAmount: res.maxDiscountAmount,
      selectedAt,
    };
    const hasCheckoutContext = await conversation.external((outsideCtx) => {
      outsideCtx.session.pendingPromo = pendingPromo;
      return Boolean(outsideCtx.session.promoCheckoutContext);
    });
    const navKeyboard = hasCheckoutContext
      ? new InlineKeyboard()
          .text(t(ctx, 'checkout_continue_order_button'), 'checkout:resume')
          .row()
          .text(
            t(ctx, returnDestination === 'shop' ? 'menu_back_shop' : 'menu_back_wallet'),
            `nav:${returnDestination}`
          )
      : backKeyboard(ctx, returnDestination);

    await replyInConversation(
      conversation,
      ctx,
      buildUserScreen({
        emoji: '✅',
        title: t(ctx, 'promo_applied_title'),
        subtitle: t(ctx, 'promo_applied_subtitle'),
        primary: {
          emoji: '🎟️',
          label: t(ctx, 'checkout_promo_section'),
          value: `\`${sanitizeTelegramInlineCode(res.code)}\``,
          inline: true,
        },
        footer: text,
      }),
      { parse_mode: 'Markdown', reply_markup: navKeyboard }
    );
    await finishPromoFlow();
    return;
  }
  await replyInConversation(
    conversation,
    ctx,
    res.success
      ? buildUserScreen({
          emoji: '✅',
          title: t(ctx, 'promo_title'),
          subtitle: text,
        })
      : buildUserEmptyState('⚠️', t(ctx, 'promo_title'), text),
    { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, returnDestination) }
  );
  await finishPromoFlow();
}
