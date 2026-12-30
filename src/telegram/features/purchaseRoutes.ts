/** Durable purchase confirmation and checkout promo-resume routes. Renewal routes live with subscriptions. */

import { InlineKeyboard, type Bot } from 'grammy';
import type { BotServices, MenuContext } from '../types.js';
import { PurchaseCheckoutUnavailableError } from '../../domain/services/PurchaseCheckoutService.js';
import { formatPurchaseGiftRewardLabel } from '../../domain/services/PurchaseGiftService.js';
import { InventoryUnavailableError } from '../../domain/services/InventoryService.js';
import { safeListActiveDiscounts } from '../../domain/services/CatalogDiscountService.js';
import { onHoldDefaultEnabled } from '../../domain/services/FeatureSettings.js';
import { hasActiveDeviceTutorials } from './tutorialRoutes.js';
import {
  resolvePackagePolicyPricing,
  type PackageOption,
} from '../../domain/services/PricingService.js';
import {
  formatUserGroupDisplayLabel,
  safeGetEffectiveUserPolicy,
} from '../../domain/services/UserGroupService.js';
import { computePurchaseShortfall } from '../../domain/services/WalletSupport.js';
import { clearPendingPromo, getPendingPromoPricing } from '../promoSelection.js';
import { purchaseFailureMessage } from '../purchaseFeedback.js';
import {
  formatSubscriptionLink,
  localizedPackageName,
  resolveContextLocale,
  t,
} from '../locale.js';
import {
  backKeyboard,
  buildUserEmptyState,
  buildUserScreen,
  rememberArtifactMessage,
  renderScreen,
} from '../ui.js';
import {
  buildInsufficientBalanceKeyboard,
  buildUnifiedInsufficientBalanceScreen,
} from '../checkoutRenderer.js';
import { trackFunnelEvent } from '../../domain/services/FunnelTelemetry.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../rendering.js';
import { logger } from '../../infra/logger.js';
import { recordCheckoutCompleted, recordCheckoutFailed } from '../checkoutLifecycle.js';
import {
  buildPurchaseCheckoutScreen,
  renderShopMenuText,
  shopMenu,
} from '../keyboards/mainMenu.js';
import { renderRenewalCheckoutForPackage } from './subscriptions/routes.js';
import { enforceForcedJoin } from '../middleware/forcedJoin.js';
import { callbackData } from '../callbackData.js';

async function renderResumedCheckout(ctx: MenuContext, services: BotServices): Promise<boolean> {
  const telegramId = ctx.from?.id;
  const context = ctx.session.promoCheckoutContext;
  if (!telegramId || !context) return false;

  if (context.kind === 'renew_config') {
    return renderRenewalCheckoutForPackage(ctx, context.configId, context.packageId);
  }

  const userPolicy = await safeGetEffectiveUserPolicy(services.userGroupService, telegramId);
  const customMatch = /^custom_(\d+)gb_(\d+)d$/i.exec(context.packageId);
  let pkg: PackageOption | undefined;
  let liveDiscount: ReturnType<typeof resolvePackagePolicyPricing>['catalogDiscount'];
  let groupDiscountPercent: number;
  let groupDiscountAmount: number;
  let firstPurchaseApplied = false;
  let originalPriceOverride: number | undefined;
  if (customMatch) {
    const gb = Number(customMatch[1]);
    const days = Number(customMatch[2]);
    const quote = services.pricingService.getCustomPriceQuote(gb, days, userPolicy);
    const activeDiscounts = userPolicy.allowCatalogDiscounts
      ? await safeListActiveDiscounts(services.catalogDiscountService)
      : [];
    const customTarget = services.pricingService.getCustomVolumeTarget?.();
    pkg = {
      id: context.packageId,
      name: `${gb} GB`,
      gbAmount: gb,
      durationDays: days,
      price: quote.totalPrice,
      enabled: true,
      ...(customTarget ? { panelId: customTarget.panelId, serviceId: customTarget.serviceId } : {}),
    };
    groupDiscountPercent = quote.groupDiscountPercent ?? 0;
    groupDiscountAmount = quote.groupDiscountAmount ?? 0;
    liveDiscount = resolvePackagePolicyPricing(pkg, activeDiscounts, {
      ...userPolicy,
      discountPercent: 0,
    }).catalogDiscount;
  } else {
    pkg = services.pricingService.getPackageById(context.packageId);
    if (!pkg || pkg.enabled === false || pkg.forPurchase === false) {
      delete ctx.session.promoCheckoutContext;
      return false;
    }
    const [activeDiscounts, hasPaidPurchase, liveUsdRate] = await Promise.all([
      userPolicy.allowCatalogDiscounts
        ? safeListActiveDiscounts(services.catalogDiscountService)
        : Promise.resolve([]),
      pkg.firstPurchasePrice !== undefined &&
      typeof services.walletService.hasCompletedPaidPurchase === 'function'
        ? services.walletService.hasCompletedPaidPurchase(telegramId).catch(() => true)
        : Promise.resolve(true),
      pkg.priceCurrency === 'USDT' && typeof services.pricingService.getLiveUsdRate === 'function'
        ? services.pricingService.getLiveUsdRate().catch(() => null)
        : Promise.resolve(null),
    ]);
    const pricingCtx = {
      isFirstPurchase: !hasPaidPurchase,
      isRenewal: false,
      liveUsdRate,
      ...(typeof services.pricingService.getCurrencyRoundingStep === 'function'
        ? { roundingStep: services.pricingService.getCurrencyRoundingStep() }
        : {}),
      ...(typeof services.pricingService.getCurrencyRateMaxAgeMs === 'function'
        ? { maxRateAgeMs: services.pricingService.getCurrencyRateMaxAgeMs() }
        : {}),
    };
    const priced = resolvePackagePolicyPricing(
      pkg,
      activeDiscounts,
      userPolicy,
      new Date(),
      pricingCtx
    );
    if (priced.currencyUnavailable) {
      await renderScreen(
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'purchase_review_title'),
          t(ctx, 'currency_rate_unavailable')
        ),
        { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
      );
      return true;
    }
    liveDiscount = priced.catalogDiscount;
    groupDiscountPercent = priced.groupDiscountPercent;
    groupDiscountAmount = priced.groupDiscountAmount;
    firstPurchaseApplied = Boolean(priced.firstPurchaseApplied);
    originalPriceOverride = priced.originalPrice;
  }
  const effectivePkg: PackageOption =
    liveDiscount.effectivePrice !== pkg.price
      ? { ...pkg, price: liveDiscount.effectivePrice }
      : pkg;

  if (!userPolicy.allowPromoCodes && ctx.session.pendingPromo) {
    delete ctx.session.pendingPromo;
  }
  const pendingPromo = userPolicy.allowPromoCodes
    ? await getPendingPromoPricing(ctx, telegramId, effectivePkg.price, pkg.gbAmount)
    : {};
  if (pendingPromo.messageKey) {
    await renderScreen(
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'purchase_review_title'), t(ctx, pendingPromo.messageKey)),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
    );
    return true;
  }

  const displayedPrice = pendingPromo.quote?.finalAmount ?? effectivePkg.price;
  const bonusGb = pendingPromo.quote
    ? Math.max(0, pendingPromo.quote.finalGbAmount - pkg.gbAmount)
    : 0;
  const balance =
    typeof services.walletService.getAvailableBalance === 'function'
      ? await services.walletService.getAvailableBalance(telegramId)
      : await services.walletService.getBalance(telegramId);
  const deficitAmount = computePurchaseShortfall(displayedPrice, balance, userPolicy.creditLimit);

  if (deficitAmount > 0) {
    ctx.session.pendingTopupIntent = {
      kind: 'new_config',
      packageId: pkg.id,
      deficitAmount,
      createdAt: Date.now(),
    };
    await renderScreen(
      ctx,
      buildUnifiedInsufficientBalanceScreen(ctx, {
        packagePrice: displayedPrice,
        balance,
        creditLimit: userPolicy.creditLimit,
        includePromoHint: userPolicy.allowPromoCodes,
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildInsufficientBalanceKeyboard(ctx, {
          backLabelKey: 'menu_back_shop',
          backCallback: 'nav:shop',
          ...(userPolicy.allowPromoCodes ? { promoCallback: 'shop:apply_promo' } : {}),
        }),
      }
    );
    return true;
  }

  let checkout;
  try {
    checkout = await services.purchaseCheckoutService.create({
      telegramId,
      kind: 'new_config',
      pkg: effectivePkg,
      promoCode: pendingPromo.promoCode,
      ...(firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
      ...(context.requestedUsername ? { requestedUsername: context.requestedUsername } : {}),
      quotedAmount: displayedPrice,
    });
  } catch (err) {
    const reasonText =
      err instanceof InventoryUnavailableError
        ? purchaseFailureMessage(services.translationService, err, resolveContextLocale(ctx))
        : t(ctx, 'purchase_target_unavailable');
    await renderScreen(
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'purchase_review_title'), reasonText),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
    );
    return true;
  }

  const confirmKeyboard = new InlineKeyboard()
    .text(t(ctx, 'buy_confirm_button'), `buy:confirm:${checkout.id}`)
    .row();
  if (userPolicy.allowPromoCodes) {
    if (pendingPromo.quote?.code) {
      confirmKeyboard
        .text(t(ctx, 'shop_change_promo_button'), `checkout:promo:${checkout.id}`)
        .text(t(ctx, 'shop_clear_promo_button'), `checkout:clear_promo:${checkout.id}`)
        .row();
    } else {
      confirmKeyboard
        .text(t(ctx, 'shop_apply_promo_button'), `checkout:promo:${checkout.id}`)
        .row();
    }
  }
  confirmKeyboard.text(t(ctx, 'menu_back_shop'), 'nav:shop');

  await renderScreen(
    ctx,
    buildPurchaseCheckoutScreen(
      ctx,
      pkg,
      displayedPrice,
      pendingPromo.quote?.code,
      balance,
      liveDiscount,
      {
        bonusGb,
        requestedUsername: context.requestedUsername,
        creditLimit: userPolicy.creditLimit,
        groupLabel: formatUserGroupDisplayLabel(userPolicy),
        groupDiscountPercent,
        groupDiscountAmount,
        ...(firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
        ...(originalPriceOverride !== undefined ? { originalPriceOverride } : {}),
      }
    ),
    { parse_mode: 'Markdown', reply_markup: confirmKeyboard }
  );
  return true;
}

export function registerPurchaseRoutes(bot: Bot<MenuContext>, services: BotServices): void {
  bot.callbackQuery(/^buy:confirm:(co_[A-Za-z0-9_-]{8,32})$/u, async (ctx) => {
    const telegramId = ctx.from.id;

    if (await enforceForcedJoin(ctx, 'purchase', { kind: 'shop' })) {
      return;
    }

    let checkout;
    try {
      checkout = await services.purchaseCheckoutService.claim(ctx.match[1]!, telegramId, {
        expectedKind: 'new_config',
      });
    } catch (error) {
      await ctx.answerCallbackQuery({
        text: t(
          ctx,
          error instanceof PurchaseCheckoutUnavailableError
            ? 'purchase_confirmation_expired'
            : 'button_action_failed'
        ),
        show_alert: true,
      });
      return;
    }

    const [availableBalance, userPolicy] = await Promise.all([
      services.walletService.getAvailableBalance(telegramId),
      safeGetEffectiveUserPolicy(services.userGroupService, telegramId),
    ]);
    const deficitAmount = computePurchaseShortfall(
      checkout.quotedAmount,
      availableBalance,
      userPolicy.creditLimit
    );
    if (deficitAmount > 0) {
      await recordCheckoutFailed(services.purchaseCheckoutService, checkout.id);
      ctx.session.pendingTopupIntent = {
        kind: 'new_config',
        packageId: checkout.packageId,
        deficitAmount,
        createdAt: Date.now(),
      };
      await ctx.answerCallbackQuery({ text: t(ctx, 'insufficient_balance'), show_alert: true });
      await renderScreen(
        ctx,
        buildUnifiedInsufficientBalanceScreen(ctx, {
          packagePrice: checkout.quotedAmount,
          balance: availableBalance,
          creditLimit: userPolicy.creditLimit,
          includePromoHint: false,
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: buildInsufficientBalanceKeyboard(ctx, {
            backLabelKey: 'menu_back_shop',
            backCallback: 'shop:open',
          }),
        }
      );
      return;
    }

    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => undefined);
    await renderScreen(
      ctx,
      buildUserScreen({
        emoji: '⏳',
        title: t(ctx, 'purchase_issuing_title'),
        subtitle: t(ctx, 'purchase_issuing_subtitle'),
        primary: {
          label: t(ctx, 'purchase_issuing_package_label'),
          value: escapeTelegramMarkdown(
            localizedPackageName(ctx, checkout.packageId, checkout.packageName)
          ),
          inline: true,
        },
        ...(checkout.promoCode
          ? {
              sections: [
                {
                  emoji: '🎟️',
                  title: t(ctx, 'checkout_promo_section'),
                  fields: [
                    {
                      label: t(ctx, 'shop_promo_section'),
                      value: `\`${sanitizeTelegramInlineCode(checkout.promoCode)}\``,
                    },
                  ],
                },
              ],
            }
          : {}),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: new InlineKeyboard().text(
          t(ctx, 'operation_in_progress'),
          'purchase:pending'
        ),
      }
    );

    const resolvedPkg =
      typeof services.pricingService?.getPackageById === 'function'
        ? services.pricingService.getPackageById(checkout.packageId)
        : undefined;
    const prePurchaseHadPaidOrder =
      typeof services.walletService.hasCompletedPaidPurchase === 'function'
        ? await services.walletService.hasCompletedPaidPurchase(telegramId).catch(() => true)
        : true;

    let result: Awaited<ReturnType<BotServices['walletService']['executePurchaseSaga']>>;
    try {
      const configName = checkout.requestedUsername
        ? await services.configService.resolveCustomConfigName(
            checkout.requestedUsername,
            checkout.panelId
          )
        : await services.configService.generateConfigName(telegramId, checkout.panelId);
      result = await services.walletService.executePurchaseSaga({
        telegramId,
        amount: checkout.amount,
        maxAmount: checkout.quotedAmount,
        type: 'new_config',
        configUsername: configName,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
        panelId: checkout.panelId,
        serviceId: checkout.serviceId,
        packageId: checkout.packageId,
        packageName: checkout.packageName,
        checkoutId: checkout.id,
        ...(checkout.firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
        ...(checkout.promoCode ? { promoCode: checkout.promoCode } : {}),
        ...(resolvedPkg?.startOnFirstUse !== undefined
          ? { startOnFirstUse: resolvedPkg.startOnFirstUse }
          : {}),
        ...(resolvedPkg?.ipLimit !== undefined ? { ipLimit: resolvedPkg.ipLimit } : {}),
        ...(resolvedPkg?.speedLimitKbps !== undefined
          ? { speedLimitKbps: resolvedPkg.speedLimitKbps }
          : {}),
        ...(resolvedPkg?.dataLimitResetStrategy !== undefined
          ? { dataLimitResetStrategy: resolvedPkg.dataLimitResetStrategy }
          : {}),
      });
    } catch (error) {
      const isOutcomePending =
        error instanceof Error &&
        (error.name === 'PurchaseOutcomePendingError' ||
          (error as { code?: unknown }).code === 'PURCHASE_OUTCOME_PENDING');
      if (!isOutcomePending) {
        trackFunnelEvent('purchase_failed');
        await recordCheckoutFailed(services.purchaseCheckoutService, checkout.id);
        if (checkout.promoCode) clearPendingPromo(ctx);
      }
      await renderScreen(
        ctx,
        buildUserEmptyState(
          isOutcomePending ? '⏳' : '⚠️',
          t(ctx, 'purchase_failed_title'),
          purchaseFailureMessage(services.translationService, error, resolveContextLocale(ctx))
        ),
        { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
      );
      return;
    }

    await recordCheckoutCompleted(services.purchaseCheckoutService, checkout.id);
    if (checkout.promoCode) clearPendingPromo(ctx);
    delete ctx.session.promoCheckoutContext;
    delete ctx.session.pendingTopupIntent;
    trackFunnelEvent('purchase_confirm');

    void services.reportGroupService
      ?.notifyPurchase({
        telegramId,
        configUsername: result.configUsername,
        packageName: checkout.packageName,
        amount: checkout.quotedAmount,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
        source: 'telegram',
      })
      .catch(() => {});

    const grantedGifts =
      result.intentId &&
      typeof services.purchaseGiftService?.grantForCompletedPurchase === 'function'
        ? await services.purchaseGiftService
            .grantForCompletedPurchase({
              purchaseIntentId: result.intentId,
              telegramId,
              kind: 'new_config',
              packageId: checkout.packageId,
              categoryId: resolvedPkg?.categoryId ?? null,
              configUsername: result.configUsername,
              panelId: checkout.panelId,
              isFirstPurchase: !prePurchaseHadPaidOrder,
            })
            .catch(() => [])
        : [];
    const ctxLocale = resolveContextLocale(ctx);

    const defaultOnHold =
      typeof services.translationService?.getSetting === 'function'
        ? onHoldDefaultEnabled(services.translationService)
        : false;
    const isOnHold = resolvedPkg?.startOnFirstUse ?? defaultOnHold;

    const successText = buildUserScreen({
      emoji: '🎉',
      title: t(ctx, 'purchase_success_title'),
      subtitle: t(ctx, 'purchase_success_subtitle'),
      primary: {
        emoji: '🔗',
        label: t(ctx, 'purchase_success_link_label'),
        value: formatSubscriptionLink(result.subUrl, t(ctx, 'subscription_link_unavailable')),
      },
      sections: [
        {
          bullet: '',
          fields: [
            {
              label: t(ctx, 'purchase_success_service_label'),
              value: `\`${sanitizeTelegramInlineCode(result.configUsername)}\``,
            },
            {
              label: t(ctx, 'purchase_success_package_label'),
              value: escapeTelegramMarkdown(
                localizedPackageName(ctx, checkout.packageId, checkout.packageName)
              ),
            },
          ],
        },
        ...(grantedGifts.length > 0
          ? [
              {
                emoji: '🎁',
                title: t(ctx, 'purchase_gifts_section_title'),
                fields: grantedGifts.map((gift) => {
                  const baseLabel = formatPurchaseGiftRewardLabel(
                    {
                      rewardType: gift.rewardType,
                      rewardValue: gift.rewardValue,
                      promoDiscountType: gift.promoDiscountType ?? null,
                    },
                    ctxLocale
                  );
                  const codePart = gift.generatedPromoCode
                    ? ` ${t(ctx, 'purchase_gift_promo_code_suffix', {
                        code: sanitizeTelegramInlineCode(gift.generatedPromoCode),
                      })}`
                    : '';
                  return {
                    label: t(ctx, 'purchase_gift_awarded_label'),
                    value: `${escapeTelegramMarkdown(baseLabel)}${codePart}`,
                  };
                }),
              },
            ]
          : []),
      ],
      ...(isOnHold ? { footer: t(ctx, 'purchase_success_on_hold_note') } : {}),
    });
    try {
      await renderScreen(ctx, successText, { parse_mode: 'Markdown', role: 'artifact' });
    } catch (err) {
      logger.warn(
        { errorName: err instanceof Error ? err.name : typeof err, checkoutId: checkout.id },
        'Purchase succeeded but its confirmation message could not be edited'
      );
      const artifact = await ctx.reply(successText, { parse_mode: 'Markdown' });
      rememberArtifactMessage(ctx.session, artifact.message_id);
    }

    let createdConfigId: string | undefined;
    if (typeof services.configService?.getOwnedConfigByUsername === 'function') {
      try {
        const owned = await services.configService.getOwnedConfigByUsername(
          telegramId,
          result.configUsername,
          checkout.panelId
        );
        createdConfigId = owned?.id;
      } catch {
        createdConfigId = undefined;
      }
    }

    const navKeyboard = new InlineKeyboard();
    if (createdConfigId) {
      navKeyboard
        .text(t(ctx, 'subscription_qr_button'), callbackData('config', 'qr', createdConfigId))
        .text(t(ctx, 'subscription_view_detail'), callbackData('config', 'view', createdConfigId))
        .row();
    }
    navKeyboard.text(t(ctx, 'menu_my_configs'), 'subs:page:1');
    if (hasActiveDeviceTutorials(ctx)) {
      navKeyboard.text(t(ctx, 'menu_tutorials'), 'tut:menu');
    }
    navKeyboard.row().text(t(ctx, 'menu_back_main'), 'nav:main');

    await ctx.reply(t(ctx, 'navigation_continue_hint'), {
      reply_markup: navKeyboard,
    });
  });

  bot.callbackQuery('purchase:pending', async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => undefined);
  });

  bot.callbackQuery('shop:apply_promo', async (ctx) => {
    ctx.session.promoReturnDestination = 'shop';
    await ctx.answerCallbackQuery();
    await ctx.conversation.enter('promoConversation');
  });

  bot.callbackQuery(/^checkout:promo:(co_[A-Za-z0-9_-]{8,32})$/u, async (ctx) => {
    ctx.session.promoReturnDestination = 'shop';
    await ctx.answerCallbackQuery();
    await ctx.conversation.enter('promoConversation');
  });

  bot.callbackQuery(/^checkout:clear_promo:(co_[A-Za-z0-9_-]{8,32})$/u, async (ctx) => {
    clearPendingPromo(ctx);
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_cancelled') });
    if (await renderResumedCheckout(ctx, services)) {
      return;
    }
    await renderScreen(ctx, await renderShopMenuText(ctx), {
      parse_mode: 'Markdown',
      reply_markup: shopMenu,
    });
  });

  bot.callbackQuery('checkout:resume', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (await renderResumedCheckout(ctx, services)) {
      return;
    }
    await renderScreen(ctx, await renderShopMenuText(ctx), {
      parse_mode: 'Markdown',
      reply_markup: shopMenu,
    });
  });

  // Buttons emitted by pre-upgrade deployments carried package indexes or
  // usernames and cannot prove a frozen price/panel target. Expire them rather
  // than executing a financially ambiguous legacy callback.
  bot.callbackQuery(
    /^(?:renew_low:|renew_pkg:|renew_confirm_pkg:|renew_custom:|buy:confirm:\d)/u,
    async (ctx) => {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'purchase_confirmation_expired'),
        show_alert: true,
      });
    }
  );
}
