import { InlineKeyboard } from 'grammy';
import type { ConversationContext, MyConversation } from '../../types.js';
import { clearPendingPromo, getPendingPromoPricing } from '../../promoSelection.js';
import { purchaseFailureMessage } from '../../purchaseFeedback.js';
import {
  formatSubscriptionLink,
  localizedPackageName,
  resolveContextLocale,
  t,
  tForLocale,
} from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  backKeyboard,
  buildUserEmptyState,
  buildUserScreen,
  forgetUiMessage,
  promptInConversation,
  registerDurablePushMessage,
  rememberArtifactMessage,
  replyInConversation,
  safelyDeleteMessage,
  sendArtifactInConversation,
  waitForCallbackInput,
} from '../../ui.js';
import { logger } from '../../../infra/logger.js';
import { recordCheckoutCompleted, recordCheckoutFailed } from '../../checkoutLifecycle.js';
import { InventoryUnavailableError } from '../../../domain/services/InventoryService.js';
import {
  resolveBestCatalogDiscount,
  safeListActiveDiscounts,
} from '../../../domain/services/CatalogDiscountService.js';
import { resolvePackagePolicyPricing } from '../../../domain/services/PricingService.js';
import { formatPurchaseGiftRewardLabel } from '../../../domain/services/PurchaseGiftService.js';
import {
  formatUserGroupDisplayLabel,
  safeGetEffectiveUserPolicy,
} from '../../../domain/services/UserGroupService.js';
import { computePurchaseShortfall } from '../../../domain/services/WalletSupport.js';
import { ContactVerificationService } from '../../../domain/services/ContactVerificationService.js';
import { buildForcedJoinGateScreen } from '../../middleware/forcedJoin.js';
import {
  isCustomServiceNameAllowed,
  onHoldDefaultEnabled,
} from '../../../domain/services/FeatureSettings.js';
import { trackFunnelEvent } from '../../../domain/services/FunnelTelemetry.js';
import {
  PurchaseCheckoutUnavailableError,
  type PurchaseCheckout,
} from '../../../domain/services/PurchaseCheckoutService.js';
import {
  buildInsufficientBalanceKeyboard,
  buildUnifiedCheckoutScreen,
  buildUnifiedInsufficientBalanceScreen,
} from '../../checkoutRenderer.js';
import {
  buildCustomCheckoutScreen,
  customDurationDays,
  customPackageName,
  promptCustomServiceName,
  promptCustomVolumeGb,
  requireCustomVolume,
} from './shared.js';

async function executePurchaseFlow(
  conversation: MyConversation,
  ctx: ConversationContext,
  gbAmount: number,
  durationDays: number
) {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return;

  // Pricing rules live in settings and are evaluated server-side. The
  // confirmation uses the same base amount that the wallet saga receives;
  // promo settlement remains authoritative inside the saga transaction.
  const forcedJoinBlocked = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    if (!services.forcedJoinService || services.isAdmin(telegramId)) return null;
    const check = await services.forcedJoinService.checkMembership(telegramId, 'purchase');
    if (check.allowed) return null;
    if (outsideCtx?.session) {
      outsideCtx.session.pendingForcedJoinAction = { kind: 'custom_amount' };
    }
    return check.missingChannels;
  });
  if (forcedJoinBlocked) {
    const { text, keyboard } = buildForcedJoinGateScreen(ctx, forcedJoinBlocked);
    await replyInConversation(conversation, ctx, text, {
      parse_mode: 'Markdown',
      reply_markup: keyboard,
    });
    return;
  }

  const phoneRequired = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    const phoneService =
      services.contactVerificationService ??
      new ContactVerificationService({
        translationService: services.translationService,
      });
    return phoneService.shouldRequirePhoneForPurchase(telegramId);
  });
  if (phoneRequired) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '📱',
        t(ctx, 'onboarding_phone_verify_title'),
        t(ctx, 'purchase_phone_required')
      ),
      {
        parse_mode: 'Markdown',
        reply_markup: new InlineKeyboard()
          .text(t(ctx, 'button_share_phone'), 'phone:verify:start')
          .row()
          .text(t(ctx, 'menu_back_shop'), 'nav:shop'),
      }
    );
    return;
  }

  const customPkgId = `custom_${gbAmount}gb_${durationDays}d`;
  const { userPolicy, customQuote, catalogDiscount, startOnFirstUse } = await conversation.external(
    async (outsideCtx) => {
      const services = outsideCtx?.services ?? ctx.services!;
      const policy = await safeGetEffectiveUserPolicy(services.userGroupService, telegramId);
      const quote = services.pricingService.getCustomPriceQuote(gbAmount, durationDays, policy);
      const activeDiscounts = policy.allowCatalogDiscounts
        ? await safeListActiveDiscounts(services.catalogDiscountService)
        : [];
      const discount = policy.allowCatalogDiscounts
        ? resolveBestCatalogDiscount(activeDiscounts, {
            packageId: customPkgId,
            categoryId: null,
            originalPrice: quote.totalPrice,
          })
        : {
            originalPrice: quote.totalPrice,
            effectivePrice: quote.totalPrice,
            discountAmount: 0,
            activeDiscountId: null,
            activeDiscountTitle: null,
            discountExpiresAt: null,
          };
      const onHold =
        typeof services.translationService?.getSetting === 'function' &&
        onHoldDefaultEnabled(services.translationService);
      return {
        userPolicy: policy,
        customQuote: quote,
        catalogDiscount: discount,
        startOnFirstUse: onHold,
      };
    }
  );
  const totalCost = catalogDiscount.effectivePrice;

  const pendingPromo = userPolicy.allowPromoCodes
    ? await conversation.external((outsideCtx) =>
        getPendingPromoPricing(outsideCtx, telegramId, totalCost, gbAmount)
      )
    : {};
  if (pendingPromo.messageKey) {
    await replyInConversation(conversation, ctx, t(ctx, pendingPromo.messageKey));
    return;
  }
  const displayedCost = pendingPromo.quote?.finalAmount ?? totalCost;
  const bonusGb = Math.max(0, (pendingPromo.quote?.finalGbAmount ?? gbAmount) - gbAmount);
  const promoDiscountAmount = Math.max(0, totalCost - displayedCost);

  const balance = await conversation.external((outsideCtx) =>
    outsideCtx.services!.walletService.getAvailableBalance(telegramId)
  );
  const deficitAmount = computePurchaseShortfall(displayedCost, balance, userPolicy.creditLimit);
  if (deficitAmount > 0) {
    const createdAt = await conversation.now();
    await conversation.external((outsideCtx) => {
      outsideCtx.session.pendingTopupIntent = {
        kind: 'new_config',
        packageId: customPkgId,
        deficitAmount,
        createdAt,
      };
    });
    await replyInConversation(
      conversation,
      ctx,
      buildUnifiedInsufficientBalanceScreen(ctx, {
        packagePrice: displayedCost,
        balance,
        creditLimit: userPolicy.creditLimit,
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildInsufficientBalanceKeyboard(ctx, {
          backLabelKey: 'menu_back_shop',
          backCallback: 'nav:shop',
        }),
      }
    );
    return;
  }

  const askCustomName = await conversation.external(
    (outsideCtx) =>
      typeof outsideCtx.services?.translationService?.getSetting === 'function' &&
      isCustomServiceNameAllowed(outsideCtx.services.translationService, userPolicy)
  );
  let requestedUsername: string | undefined;
  if (askCustomName) {
    const nameChoice = await promptCustomServiceName(conversation, ctx);
    if (nameChoice.kind === 'cancel') return;
    if (nameChoice.kind === 'custom') requestedUsername = nameChoice.name;
  }

  // Re-evaluate live custom volume pricing, discounts, and promo AFTER wait() so
  // users cannot freeze expired flash sales or pre-price-hike quotes across wait().
  let liveTotalCost = totalCost;
  let liveDisplayedCost = displayedCost;
  let livePromoCode = pendingPromo.promoCode;
  let livePromoQuote = pendingPromo.quote;
  let livePromoDiscountAmount = promoDiscountAmount;
  let liveBonusGb = bonusGb;
  let liveCustomQuote = customQuote;
  let liveCatalogDiscount = catalogDiscount;
  let liveUserPolicy = userPolicy;
  if (askCustomName) {
    const rechecked = await conversation.external(async (outsideCtx) => {
      const services = outsideCtx?.services ?? ctx.services!;
      const cvEnabled =
        typeof services.translationService?.getSetting !== 'function' ||
        services.translationService
          .getSetting('custom_volume_enabled', 'true')
          .trim()
          .toLowerCase() !== 'false';
      if (!cvEnabled) return { ok: false as const };
      const freshPolicy = await safeGetEffectiveUserPolicy(services.userGroupService, telegramId);
      const freshQuote = services.pricingService.getCustomPriceQuote(
        gbAmount,
        durationDays,
        freshPolicy
      );
      const freshDiscounts = freshPolicy.allowCatalogDiscounts
        ? await safeListActiveDiscounts(services.catalogDiscountService)
        : [];
      const freshCatalog = freshPolicy.allowCatalogDiscounts
        ? resolveBestCatalogDiscount(freshDiscounts, {
            packageId: customPkgId,
            categoryId: null,
            originalPrice: freshQuote.totalPrice,
          })
        : {
            originalPrice: freshQuote.totalPrice,
            effectivePrice: freshQuote.totalPrice,
            discountAmount: 0,
            activeDiscountId: null,
            activeDiscountTitle: null,
            discountExpiresAt: null,
          };
      const freshPromo = freshPolicy.allowPromoCodes
        ? await getPendingPromoPricing(
            outsideCtx,
            telegramId,
            freshCatalog.effectivePrice,
            gbAmount
          )
        : {};
      if (freshPromo.messageKey) {
        return { ok: false as const, messageKey: freshPromo.messageKey };
      }
      const freshDisplayed = freshPromo.quote?.finalAmount ?? freshCatalog.effectivePrice;
      return {
        ok: true as const,
        totalCost: freshCatalog.effectivePrice,
        displayedCost: freshDisplayed,
        promoCode: freshPromo.promoCode,
        promoQuote: freshPromo.quote,
        customQuote: freshQuote,
        catalogDiscount: freshCatalog,
        userPolicy: freshPolicy,
      };
    });
    if (!rechecked.ok || rechecked.displayedCost > displayedCost) {
      await replyInConversation(
        conversation,
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'purchase_review_title'),
          t(
            ctx,
            rechecked.ok
              ? 'purchase_price_changed_retry'
              : (rechecked.messageKey ?? 'purchase_price_changed_retry')
          )
        ),
        { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
      );
      return;
    }
    liveTotalCost = rechecked.totalCost;
    liveDisplayedCost = rechecked.displayedCost;
    livePromoCode = rechecked.promoCode;
    livePromoQuote = rechecked.promoQuote;
    livePromoDiscountAmount = livePromoQuote
      ? Math.max(0, liveTotalCost - livePromoQuote.finalAmount)
      : 0;
    liveBonusGb = livePromoQuote ? Math.max(0, livePromoQuote.finalGbAmount - gbAmount) : 0;
    liveCustomQuote = rechecked.customQuote;
    liveCatalogDiscount = rechecked.catalogDiscount;
    liveUserPolicy = rechecked.userPolicy;
  }

  const packageNameStr = customPackageName(ctx, gbAmount, durationDays);
  const target = await conversation.external((outsideCtx) =>
    outsideCtx.services!.pricingService.getCustomVolumeTarget()
  );
  let checkout: PurchaseCheckout;
  const createOutcome = await conversation.external(async (outsideCtx) => {
    try {
      const created = await outsideCtx.services!.purchaseCheckoutService.create({
        telegramId,
        kind: 'new_config',
        pkg: {
          id: customPkgId,
          name: packageNameStr,
          gbAmount,
          durationDays,
          price: liveTotalCost,
        },
        ...target,
        promoCode: livePromoCode,
        ...(requestedUsername ? { requestedUsername } : {}),
        quotedAmount: liveDisplayedCost,
      });
      return { ok: true as const, checkout: created };
    } catch (err) {
      const ts = outsideCtx.services?.translationService ?? ctx.services!.translationService;
      const locale = resolveContextLocale(outsideCtx ?? ctx);
      const message =
        err instanceof InventoryUnavailableError
          ? purchaseFailureMessage(ts, err, locale)
          : tForLocale(ts, locale, 'custom_volume_unavailable');
      return { ok: false as const, message };
    }
  });
  if (!createOutcome.ok) {
    await replyInConversation(conversation, ctx, createOutcome.message);
    return;
  }
  checkout = createOutcome.checkout;

  const confirmKeyboard = new InlineKeyboard()
    .text(t(ctx, 'buy_confirm_button'), 'buy_confirm')
    .row()
    .text(t(ctx, 'menu_cancel'), 'conversation:cancel');

  await promptInConversation(
    conversation,
    ctx,
    buildCustomCheckoutScreen(ctx, {
      mode: 'purchase',
      requestedUsername,
      gbAmount,
      durationDays,
      amount: liveDisplayedCost,
      pricePerGb: liveCustomQuote.pricePerGb,
      walletAvailableBalance: balance,
      creditLimit: liveUserPolicy.creditLimit,
      groupLabel: formatUserGroupDisplayLabel(liveUserPolicy),
      groupDiscountPercent: liveCustomQuote.groupDiscountPercent,
      groupDiscountAmount: liveCustomQuote.groupDiscountAmount,
      originalPrice: liveCustomQuote.originalPrice ?? liveCatalogDiscount.originalPrice,
      startOnFirstUse,
      promo: livePromoQuote?.code
        ? {
            code: livePromoQuote.code,
            type: livePromoQuote.type,
            discountAmount: livePromoDiscountAmount,
            bonusGb: liveBonusGb,
          }
        : undefined,
      catalogDiscount: liveCatalogDiscount,
    }),
    {
      parse_mode: 'Markdown',
      reply_markup: confirmKeyboard,
    }
  );

  const confirmChoice = await waitForCallbackInput(conversation, ['buy_confirm']);
  if (confirmChoice === undefined) return;
  // Re-check after confirmation: an admin may disable custom volume while the
  // conversation is waiting. Never reach the purchase saga in that case.
  if (!(await requireCustomVolume(conversation, ctx))) return;

  const claimOutcome = await conversation.external(async (outsideCtx) => {
    try {
      const claimed = await outsideCtx.services!.purchaseCheckoutService.claim(
        checkout.id,
        telegramId
      );
      return { ok: true as const, checkout: claimed };
    } catch (error) {
      const messageKey =
        error instanceof PurchaseCheckoutUnavailableError
          ? ('purchase_confirmation_expired' as const)
          : ('operation_failed' as const);
      return { ok: false as const, messageKey };
    }
  });
  if (!claimOutcome.ok) {
    await replyInConversation(conversation, ctx, t(ctx, claimOutcome.messageKey));
    return;
  }
  checkout = claimOutcome.checkout;
  const progressMessage = await replyInConversation(
    conversation,
    ctx,
    buildUserScreen({
      emoji: '⏳',
      title: t(ctx, 'purchase_issuing_title'),
      subtitle: t(ctx, 'purchase_issuing_subtitle'),
      primary: {
        label: t(ctx, 'purchase_issuing_package_label'),
        value: escapeTelegramMarkdown(packageNameStr),
        inline: true,
      },
    }),
    {
      parse_mode: 'Markdown',
      reply_markup: new InlineKeyboard().text(t(ctx, 'operation_in_progress'), 'ui:noop'),
    }
  );

  const prePurchaseHadPaidOrder = await conversation.external(async (outsideCtx) => {
    const ws = outsideCtx.services?.walletService;
    if (typeof ws?.hasCompletedPaidPurchase !== 'function') return true;
    return ws.hasCompletedPaidPurchase(telegramId).catch(() => true);
  });

  const sagaOutcome = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx.services ?? ctx.services!;
    try {
      const configName = checkout.requestedUsername
        ? await services.configService.resolveCustomConfigName(
            checkout.requestedUsername,
            checkout.panelId
          )
        : await services.configService.generateConfigName(telegramId, checkout.panelId);
      const cvEnabled =
        typeof services.translationService?.getSetting !== 'function' ||
        services.translationService
          .getSetting('custom_volume_enabled', 'true')
          .trim()
          .toLowerCase() !== 'false';
      if (!cvEnabled) {
        await recordCheckoutFailed(services.purchaseCheckoutService, checkout.id);
        return { ok: false as const, disabled: true as const };
      }
      const sagaRes = await services.walletService.executePurchaseSaga({
        telegramId,
        amount: checkout.amount,
        maxAmount: checkout.quotedAmount,
        type: 'new_config',
        configUsername: configName,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        panelId: checkout.panelId,
        serviceId: checkout.serviceId,
        packageId: checkout.packageId,
        packageName: checkout.packageName,
        checkoutId: checkout.id,
        ...(checkout.promoCode ? { promoCode: checkout.promoCode } : {}),
        ...(checkout.firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
      });
      return { ok: true as const, res: sagaRes };
    } catch (err: unknown) {
      const isOutcomePending =
        err instanceof Error &&
        (err.name === 'PurchaseOutcomePendingError' ||
          (err as { code?: unknown }).code === 'PURCHASE_OUTCOME_PENDING');
      if (!isOutcomePending) {
        await recordCheckoutFailed(services.purchaseCheckoutService, checkout.id);
      }
      const failureMessage = purchaseFailureMessage(
        services.translationService,
        err,
        resolveContextLocale(outsideCtx ?? ctx)
      );
      return { ok: false as const, disabled: false as const, isOutcomePending, failureMessage };
    }
  });
  if (!sagaOutcome.ok) {
    if (sagaOutcome.disabled) {
      await replyInConversation(conversation, ctx, t(ctx, 'custom_volume_unavailable'), {
        parse_mode: 'Markdown',
      });
      return;
    }
    const failureText = buildUserEmptyState(
      sagaOutcome.isOutcomePending ? '⏳' : '⚠️',
      t(ctx, 'purchase_failed_title'),
      sagaOutcome.failureMessage
    );
    const failureMarkup = new InlineKeyboard().text(t(ctx, 'menu_back_main'), 'nav:main');
    try {
      await conversation.external((outsideCtx) =>
        (outsideCtx?.api ?? ctx.api).editMessageText(
          (outsideCtx?.chat ?? ctx.chat)!.id,
          progressMessage.message_id,
          failureText,
          {
            parse_mode: 'Markdown',
            reply_markup: failureMarkup,
          }
        )
      );
    } catch {
      await conversation.external(async (outsideCtx) => {
        if (outsideCtx?.api && outsideCtx?.chat) {
          await safelyDeleteMessage(outsideCtx, progressMessage.message_id);
        }
        if (outsideCtx?.session) forgetUiMessage(outsideCtx.session, progressMessage.message_id);
      });
      await replyInConversation(conversation, ctx, failureText, {
        parse_mode: 'Markdown',
        preferEdit: false,
        reply_markup: failureMarkup,
      });
    }
    return;
  }
  const res = sagaOutcome.res;

  await conversation.external((outsideCtx) =>
    recordCheckoutCompleted(outsideCtx.services!.purchaseCheckoutService, checkout.id)
  );
  if (checkout.promoCode) {
    await conversation.external((outsideCtx) => clearPendingPromo(outsideCtx));
  }

  await conversation.external(async (outsideCtx) => {
    void outsideCtx.services?.reportGroupService
      ?.notifyPurchase({
        telegramId,
        configUsername: res.configUsername,
        packageName: checkout.packageName,
        amount: checkout.quotedAmount,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        source: 'telegram',
      })
      .catch(() => {});
  });

  const grantedCustomGifts = await conversation.external(async (outsideCtx) => {
    const pgs = outsideCtx.services?.purchaseGiftService;
    if (!res.intentId || typeof pgs?.grantForCompletedPurchase !== 'function') return [];
    return pgs
      .grantForCompletedPurchase({
        purchaseIntentId: res.intentId,
        telegramId,
        kind: 'new_config',
        packageId: checkout.packageId,
        categoryId: null,
        configUsername: res.configUsername,
        panelId: checkout.panelId,
        isFirstPurchase: !prePurchaseHadPaidOrder,
      })
      .catch(() => []);
  });

  const createdConfig = await conversation.external(async (outsideCtx) => {
    const cs = outsideCtx.services?.configService;
    if (typeof cs?.getOwnedConfigByUsername !== 'function') return undefined;
    try {
      return await cs.getOwnedConfigByUsername(telegramId, res.configUsername, checkout.panelId);
    } catch {
      return undefined;
    }
  });

  const customGiftLocale = resolveContextLocale(ctx);
  const customGiftFields = grantedCustomGifts.map((gift) => {
    const base = formatPurchaseGiftRewardLabel(
      {
        rewardType: gift.rewardType,
        rewardValue: gift.rewardValue,
        promoDiscountType: gift.promoDiscountType ?? null,
      },
      customGiftLocale
    );
    const val = gift.generatedPromoCode
      ? `${base} — \`${sanitizeTelegramInlineCode(gift.generatedPromoCode)}\``
      : base;
    return {
      emoji: '🎁',
      label: escapeTelegramMarkdown(gift.title),
      value: val,
    };
  });

  const successText = buildUserScreen({
    emoji: '🎉',
    title: t(ctx, 'purchase_success_title'),
    subtitle: t(ctx, 'purchase_success_subtitle'),
    primary: {
      emoji: '🔗',
      label: t(ctx, 'purchase_success_link_label'),
      value: formatSubscriptionLink(res.subUrl, t(ctx, 'subscription_link_unavailable')),
    },
    sections: [
      {
        bullet: '',
        fields: [
          {
            label: t(ctx, 'purchase_success_service_label'),
            value: `\`${sanitizeTelegramInlineCode(res.configUsername)}\``,
          },
          {
            label: t(ctx, 'purchase_success_package_label'),
            value: escapeTelegramMarkdown(packageNameStr),
          },
          ...customGiftFields,
        ],
      },
    ],
    ...(startOnFirstUse ? { footer: t(ctx, 'purchase_success_on_hold_note') } : {}),
  });
  try {
    const createdMsg = await conversation.external((outsideCtx) =>
      (outsideCtx?.api ?? ctx.api).editMessageText(
        (outsideCtx?.chat ?? ctx.chat)!.id,
        progressMessage.message_id,
        successText,
        {
          parse_mode: 'Markdown',
        }
      )
    );
    const artifactId =
      typeof createdMsg === 'object' && createdMsg && 'message_id' in createdMsg
        ? createdMsg.message_id
        : progressMessage.message_id;
    await conversation.external((outsideCtx) => {
      if (outsideCtx?.session) rememberArtifactMessage(outsideCtx.session, artifactId);
      registerDurablePushMessage((outsideCtx?.chat ?? ctx.chat)?.id, artifactId);
    });
  } catch (err) {
    logger.warn(
      { errorName: err instanceof Error ? err.name : typeof err, checkoutId: checkout.id },
      'Custom purchase succeeded but its progress message could not be edited'
    );
    await conversation.external(async (outsideCtx) => {
      if (outsideCtx?.api && outsideCtx?.chat) {
        await safelyDeleteMessage(outsideCtx, progressMessage.message_id);
      }
      if (outsideCtx?.session) forgetUiMessage(outsideCtx.session, progressMessage.message_id);
    });
    await sendArtifactInConversation(conversation, ctx, successText, { parse_mode: 'Markdown' });
  }

  const navKeyboard = new InlineKeyboard();
  if (createdConfig?.id) {
    navKeyboard
      .text(t(ctx, 'subscription_qr_button'), `config:qr:${createdConfig.id}`)
      .text(t(ctx, 'subscription_view_detail'), `config:view:${createdConfig.id}`)
      .row();
  }
  navKeyboard
    .text(t(ctx, 'menu_my_configs'), 'subs:page:1')
    .row()
    .text(t(ctx, 'menu_back_main'), 'nav:main');

  await replyInConversation(conversation, ctx, t(ctx, 'navigation_continue_hint'), {
    reply_markup: navKeyboard,
  });
}

// ── Conversations ─────────────────────────────────────────────────────────────

export async function buyPackageCustomNameConversation(
  conversation: MyConversation,
  ctx: ConversationContext
) {
  const telegramId = ctx.from?.id;
  if (!telegramId || !ctx.services) return;

  const forcedJoinBlocked = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    if (!services.forcedJoinService || services.isAdmin(telegramId)) return null;
    const check = await services.forcedJoinService.checkMembership(telegramId, 'purchase');
    if (check.allowed) return null;
    if (outsideCtx?.session) {
      outsideCtx.session.pendingForcedJoinAction = { kind: 'shop' };
    }
    return check.missingChannels;
  });
  if (forcedJoinBlocked) {
    const { text, keyboard } = buildForcedJoinGateScreen(ctx, forcedJoinBlocked);
    await replyInConversation(conversation, ctx, text, {
      parse_mode: 'Markdown',
      reply_markup: keyboard,
    });
    return;
  }

  const packageId = await conversation.external((outsideCtx) => {
    const selected = outsideCtx.session.pendingCustomNamePurchase?.packageId;
    delete outsideCtx.session.pendingCustomNamePurchase;
    return selected;
  });
  if (!packageId) return;

  const pkg = await conversation.external((outsideCtx) =>
    outsideCtx.services!.pricingService.getPackageById(packageId)
  );
  if (!pkg || pkg.enabled === false || pkg.forPurchase === false) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'purchase_review_title'),
        t(ctx, 'purchase_target_unavailable')
      ),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
    );
    return;
  }

  const initialPricing = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    const [policy, hasPaidPurchase, liveUsdRate] = await Promise.all([
      safeGetEffectiveUserPolicy(services.userGroupService, telegramId),
      pkg.firstPurchasePrice !== undefined &&
      typeof services.walletService.hasCompletedPaidPurchase === 'function'
        ? services.walletService.hasCompletedPaidPurchase(telegramId).catch(() => true)
        : Promise.resolve(true),
      pkg.priceCurrency === 'USDT' && typeof services.pricingService.getLiveUsdRate === 'function'
        ? services.pricingService.getLiveUsdRate().catch(() => null)
        : Promise.resolve(null),
    ]);
    const activeDiscounts = policy.allowCatalogDiscounts
      ? await safeListActiveDiscounts(services.catalogDiscountService)
      : [];
    const priced = resolvePackagePolicyPricing(pkg, activeDiscounts, policy, new Date(), {
      isFirstPurchase: !hasPaidPurchase,
      isRenewal: false,
      liveUsdRate,
      ...(typeof services.pricingService.getCurrencyRoundingStep === 'function'
        ? { roundingStep: services.pricingService.getCurrencyRoundingStep() }
        : {}),
      ...(typeof services.pricingService.getCurrencyRateMaxAgeMs === 'function'
        ? { maxRateAgeMs: services.pricingService.getCurrencyRateMaxAgeMs() }
        : {}),
    });
    if (priced.currencyUnavailable) {
      return { currencyUnavailable: true as const };
    }
    const discount = priced.catalogDiscount;
    const defaultOnHold =
      typeof services.translationService?.getSetting === 'function' &&
      onHoldDefaultEnabled(services.translationService);
    return {
      currencyUnavailable: false as const,
      userPolicy: policy,
      groupDisc: {
        discountPercent: priced.groupDiscountPercent,
        discountAmount: priced.groupDiscountAmount,
        finalAmount: discount.originalPrice,
      },
      catalogDiscount: discount,
      effectivePkg:
        discount.effectivePrice !== pkg.price ? { ...pkg, price: discount.effectivePrice } : pkg,
      startOnFirstUse: pkg.startOnFirstUse ?? defaultOnHold,
    };
  });
  if (initialPricing.currencyUnavailable) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'purchase_review_title'),
        t(ctx, 'currency_rate_unavailable')
      ),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
    );
    return;
  }
  const { userPolicy, effectivePkg, startOnFirstUse } = initialPricing;

  const pendingPromo = userPolicy.allowPromoCodes
    ? await conversation.external((outsideCtx) =>
        getPendingPromoPricing(outsideCtx, telegramId, effectivePkg.price, pkg.gbAmount)
      )
    : {};
  if (pendingPromo.messageKey) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'purchase_review_title'), t(ctx, pendingPromo.messageKey)),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'main') }
    );
    return;
  }
  const displayedPrice = pendingPromo.quote?.finalAmount ?? effectivePkg.price;

  const balance = await conversation.external((outsideCtx) =>
    outsideCtx.services!.walletService.getAvailableBalance(telegramId)
  );
  const deficitAmount = computePurchaseShortfall(displayedPrice, balance, userPolicy.creditLimit);
  if (deficitAmount > 0) {
    const createdAt = await conversation.now();
    await conversation.external((outsideCtx) => {
      outsideCtx.session.promoCheckoutContext = { kind: 'new_config', packageId: pkg.id };
      outsideCtx.session.pendingTopupIntent = {
        kind: 'new_config',
        packageId: pkg.id,
        deficitAmount,
        createdAt,
      };
    });
    const showPromoButton = userPolicy.allowPromoCodes && !pendingPromo.quote?.code;
    await replyInConversation(
      conversation,
      ctx,
      buildUnifiedInsufficientBalanceScreen(ctx, {
        packagePrice: displayedPrice,
        balance,
        creditLimit: userPolicy.creditLimit,
        includePromoHint: showPromoButton,
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildInsufficientBalanceKeyboard(ctx, {
          backLabelKey: 'menu_back_shop',
          backCallback: 'nav:shop',
          ...(showPromoButton ? { promoCallback: 'shop:apply_promo' } : {}),
        }),
      }
    );
    return;
  }

  const nameChoice = await promptCustomServiceName(conversation, ctx);
  if (nameChoice.kind === 'cancel') return;
  const requestedUsername = nameChoice.kind === 'custom' ? nameChoice.name : undefined;

  // Recompute live package enabled state, user policy, discounts, and promo AFTER wait()
  // so expired flash sales, disabled packages, or removed VIP perks cannot be locked in.
  const livePricing = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    const freshPkg = services.pricingService.getPackageById(pkg.id);
    if (!freshPkg || freshPkg.enabled === false || freshPkg.forPurchase === false) {
      return { ok: false as const };
    }
    const [freshPolicy, hasPaidPurchase, liveUsdRate] = await Promise.all([
      safeGetEffectiveUserPolicy(services.userGroupService, telegramId),
      freshPkg.firstPurchasePrice !== undefined &&
      typeof services.walletService.hasCompletedPaidPurchase === 'function'
        ? services.walletService.hasCompletedPaidPurchase(telegramId).catch(() => true)
        : Promise.resolve(true),
      freshPkg.priceCurrency === 'USDT' &&
      typeof services.pricingService.getLiveUsdRate === 'function'
        ? services.pricingService.getLiveUsdRate().catch(() => null)
        : Promise.resolve(null),
    ]);
    const freshDiscounts = freshPolicy.allowCatalogDiscounts
      ? await safeListActiveDiscounts(services.catalogDiscountService)
      : [];
    const priced = resolvePackagePolicyPricing(freshPkg, freshDiscounts, freshPolicy, new Date(), {
      isFirstPurchase: !hasPaidPurchase,
      isRenewal: false,
      liveUsdRate,
      ...(typeof services.pricingService.getCurrencyRoundingStep === 'function'
        ? { roundingStep: services.pricingService.getCurrencyRoundingStep() }
        : {}),
      ...(typeof services.pricingService.getCurrencyRateMaxAgeMs === 'function'
        ? { maxRateAgeMs: services.pricingService.getCurrencyRateMaxAgeMs() }
        : {}),
    });
    if (priced.currencyUnavailable) {
      return { ok: false as const, messageKey: 'currency_rate_unavailable' };
    }
    const freshEffectivePkg =
      priced.catalogDiscount.effectivePrice !== freshPkg.price
        ? { ...freshPkg, price: priced.catalogDiscount.effectivePrice }
        : freshPkg;
    const freshPromo = freshPolicy.allowPromoCodes
      ? await getPendingPromoPricing(
          outsideCtx,
          telegramId,
          freshEffectivePkg.price,
          freshPkg.gbAmount
        )
      : {};
    if (freshPromo.messageKey) {
      return { ok: false as const, messageKey: freshPromo.messageKey };
    }
    const freshDisplayed = freshPromo.quote?.finalAmount ?? freshEffectivePkg.price;
    return {
      ok: true as const,
      effectivePkg: freshEffectivePkg,
      displayedPrice: freshDisplayed,
      promoCode: freshPromo.promoCode,
      promoQuote: freshPromo.quote,
      originalPrice: priced.originalPrice,
      firstPurchaseApplied: priced.firstPurchaseApplied,
      groupDiscountPercent: priced.groupDiscountPercent,
      groupDiscountAmount: priced.groupDiscountAmount,
      catalogDiscount: priced.catalogDiscount,
      userPolicy: freshPolicy,
    };
  });

  if (!livePricing.ok || livePricing.displayedPrice > displayedPrice) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState(
        '⚠️',
        t(ctx, 'purchase_review_title'),
        t(
          ctx,
          livePricing.ok
            ? 'purchase_price_changed_retry'
            : (livePricing.messageKey ?? 'purchase_price_changed_retry')
        )
      ),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'shop') }
    );
    return;
  }

  const customPkgCreateOutcome = await conversation.external(async (outsideCtx) => {
    try {
      const created = await outsideCtx.services!.purchaseCheckoutService.create({
        telegramId,
        kind: 'new_config',
        pkg: livePricing.effectivePkg,
        promoCode: livePricing.promoCode,
        ...(livePricing.firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
        ...(requestedUsername ? { requestedUsername } : {}),
        quotedAmount: livePricing.displayedPrice,
      });
      outsideCtx.session.promoCheckoutContext = {
        kind: 'new_config',
        packageId: pkg.id,
        ...(requestedUsername ? { requestedUsername } : {}),
      };
      return { ok: true as const, checkout: created };
    } catch (err) {
      const ts = outsideCtx.services?.translationService ?? ctx.services!.translationService;
      const locale = resolveContextLocale(outsideCtx ?? ctx);
      const reasonText =
        err instanceof InventoryUnavailableError
          ? purchaseFailureMessage(ts, err, locale)
          : tForLocale(ts, locale, 'purchase_target_unavailable');
      return { ok: false as const, reasonText };
    }
  });
  if (!customPkgCreateOutcome.ok) {
    await replyInConversation(
      conversation,
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'purchase_review_title'), customPkgCreateOutcome.reasonText),
      { parse_mode: 'Markdown', reply_markup: backKeyboard(ctx, 'main') }
    );
    return;
  }
  const checkout = customPkgCreateOutcome.checkout;
  trackFunnelEvent('checkout_start');

  const livePromoDiscount = livePricing.promoQuote
    ? Math.max(0, livePricing.effectivePkg.price - livePricing.promoQuote.finalAmount)
    : 0;
  const livePromoBonusGb = livePricing.promoQuote
    ? Math.max(0, livePricing.promoQuote.finalGbAmount - pkg.gbAmount)
    : 0;

  const confirmKeyboard = new InlineKeyboard()
    .text(t(ctx, 'buy_confirm_button'), `buy:confirm:${checkout.id}`)
    .row();
  if (livePricing.userPolicy.allowPromoCodes) {
    if (livePricing.promoQuote?.code) {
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

  const reviewScreen = buildUnifiedCheckoutScreen(ctx, {
    mode: 'purchase',
    packageName: localizedPackageName(ctx, pkg.id, pkg.name),
    gbAmount: pkg.gbAmount,
    durationDays: pkg.durationDays,
    ...(livePricing.effectivePkg.durationHours
      ? { durationHours: livePricing.effectivePkg.durationHours }
      : {}),
    ...(livePricing.effectivePkg.checkoutNote
      ? { checkoutNote: livePricing.effectivePkg.checkoutNote }
      : {}),
    ...(livePricing.firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
    finalAmount: livePricing.displayedPrice,
    originalPrice: livePricing.originalPrice,
    effectivePrice: livePricing.effectivePkg.price,
    walletAvailableBalance: balance,
    creditLimit: livePricing.userPolicy.creditLimit,
    groupLabel: formatUserGroupDisplayLabel(livePricing.userPolicy),
    groupDiscountPercent: livePricing.groupDiscountPercent,
    groupDiscountAmount: livePricing.groupDiscountAmount,
    requestedUsername,
    startOnFirstUse,
    catalogDiscount: livePricing.catalogDiscount,
    promo: livePricing.promoQuote?.code
      ? {
          code: livePricing.promoQuote.code,
          type: livePricing.promoQuote.type,
          discountAmount: livePromoDiscount,
          bonusGb: livePromoBonusGb,
        }
      : undefined,
  });

  await replyInConversation(conversation, ctx, reviewScreen, {
    parse_mode: 'Markdown',
    reply_markup: confirmKeyboard,
  });
}

export async function customAmountConversation(
  conversation: MyConversation,
  ctx: ConversationContext
) {
  if (!ctx.from?.id || !ctx.services) return;
  if (!(await requireCustomVolume(conversation, ctx))) return;

  const gbAmount = await promptCustomVolumeGb(conversation, ctx, { cancelDestination: 'shop' });
  if (gbAmount === undefined) return;

  // Use the admin-configured default duration instead of asking the user.
  const durationDays = await conversation.external((outsideCtx) => customDurationDays(outsideCtx));
  await executePurchaseFlow(conversation, ctx, gbAmount, durationDays);
}
