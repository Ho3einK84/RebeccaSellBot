import { InlineKeyboard } from 'grammy';
import type { ConversationContext, MyConversation } from '../../types.js';
import { clearPendingPromo, getPendingPromoPricing } from '../../promoSelection.js';
import { purchaseFailureMessage } from '../../purchaseFeedback.js';
import { localizedNumber, resolveContextLocale, t, tForLocale } from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  computeRemainingDaysBeforeExpiry,
  formatPurchaseGiftRewardLabel,
} from '../../../domain/services/PurchaseGiftService.js';
import {
  buildUserEmptyState,
  buildUserScreen,
  forgetUiMessage,
  promptInConversation,
  replyInConversation,
  safelyDeleteMessage,
  waitForCallbackInput,
} from '../../ui.js';
import { logger } from '../../../infra/logger.js';
import { recordCheckoutCompleted, recordCheckoutFailed } from '../../checkoutLifecycle.js';
import { InventoryUnavailableError } from '../../../domain/services/InventoryService.js';
import {
  resolveBestCatalogDiscount,
  safeListActiveDiscounts,
} from '../../../domain/services/CatalogDiscountService.js';
import {
  formatUserGroupDisplayLabel,
  safeGetEffectiveUserPolicy,
} from '../../../domain/services/UserGroupService.js';
import { computePurchaseShortfall } from '../../../domain/services/WalletSupport.js';
import { renewalRolloverEnabled } from '../../../domain/services/FeatureSettings.js';
import {
  PurchaseCheckoutUnavailableError,
  type PurchaseCheckout,
} from '../../../domain/services/PurchaseCheckoutService.js';
import {
  buildInsufficientBalanceKeyboard,
  buildUnifiedInsufficientBalanceScreen,
  computeRolloverPreview,
} from '../../checkoutRenderer.js';
import { sendAdminConfigRenewNotification } from '../../features/admin/adminNotifications.js';
import {
  buildCustomCheckoutScreen,
  customDurationDays,
  customPackageName,
  promptCustomVolumeGb,
  requireCustomVolume,
} from './shared.js';

export async function renewConfigConversation(
  conversation: MyConversation,
  ctx: ConversationContext
) {
  const actorTelegramId = ctx.from?.id;
  if (!actorTelegramId || !ctx.services) return;
  if (!(await requireCustomVolume(conversation, ctx, true))) return;

  const isAdmin = await conversation.external((outsideCtx) =>
    Boolean(
      typeof (outsideCtx?.services ?? ctx.services)?.isAdmin === 'function' &&
      (outsideCtx?.services ?? ctx.services)!.isAdmin(actorTelegramId)
    )
  );

  const configId = await conversation.external((outsideCtx) => {
    const selected = outsideCtx.session.renewConfigId as string | undefined;
    outsideCtx.session.renewConfigId = undefined;
    outsideCtx.session.renewConfigUsername = undefined;
    return selected;
  });
  const config = configId
    ? await conversation.external((outsideCtx) =>
        isAdmin
          ? outsideCtx.services!.configService.getConfigById(configId)
          : outsideCtx.services!.configService.getOwnedConfigById(actorTelegramId, configId)
      )
    : undefined;
  if (!config) {
    await replyInConversation(conversation, ctx, t(ctx, 'user_not_found'));
    return;
  }

  const targetTelegramId = config.telegramId;
  const isAdminActingForOther = isAdmin && targetTelegramId !== actorTelegramId;

  // Step 1: prompt for a custom traffic quota with quick presets and configured bounds.
  const gbAmount = await promptCustomVolumeGb(conversation, ctx, { targetTelegramId });
  if (gbAmount === undefined) return;

  // Use the admin-configured default duration instead of prompting for custom days
  const durationDays = await conversation.external((outsideCtx) => customDurationDays(outsideCtx));
  const customPkgId = `custom_${gbAmount}gb_${durationDays}d`;

  const { userPolicy, customQuote, catalogDiscount } = await conversation.external(
    async (outsideCtx) => {
      const services = outsideCtx?.services ?? ctx.services!;
      const policy = await safeGetEffectiveUserPolicy(services.userGroupService, targetTelegramId);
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
      return { userPolicy: policy, customQuote: quote, catalogDiscount: discount };
    }
  );
  const pricePerGb = customQuote.pricePerGb;
  const totalCost = catalogDiscount.effectivePrice;

  const pendingPromo =
    userPolicy.allowPromoCodes && !isAdminActingForOther
      ? await conversation.external((outsideCtx) =>
          getPendingPromoPricing(outsideCtx, targetTelegramId, totalCost, gbAmount)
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
    outsideCtx.services!.walletService.getAvailableBalance(targetTelegramId)
  );
  const deficitAmount = computePurchaseShortfall(displayedCost, balance, userPolicy.creditLimit);
  if (deficitAmount > 0) {
    if (!isAdminActingForOther) {
      const createdAt = await conversation.now();
      await conversation.external((outsideCtx) => {
        outsideCtx.session.pendingTopupIntent = {
          kind: 'renew_config',
          configId: config.id,
          configUsername: config.configUsername,
          deficitAmount,
          createdAt,
        };
      });
    }
    await replyInConversation(
      conversation,
      ctx,
      buildUnifiedInsufficientBalanceScreen(ctx, {
        packagePrice: displayedCost,
        balance,
        creditLimit: userPolicy.creditLimit,
        ...(isAdminActingForOther ? { actingForTelegramId: targetTelegramId } : {}),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildInsufficientBalanceKeyboard(ctx, {
          backLabelKey: 'menu_back',
          backCallback: isAdminActingForOther
            ? `admin:user:subscriptions:${targetTelegramId}:1`
            : `config:view:${config.id}`,
          ...(isAdminActingForOther
            ? {
                topupCallback: `adm:usr:bal:${targetTelegramId}`,
                topupLabelKey: 'admin_renew_manage_user_balance_button',
              }
            : {}),
        }),
      }
    );
    return;
  }

  const confirmKeyboard = new InlineKeyboard()
    .text(t(ctx, 'renew_confirm_button'), 'renew_confirm')
    .row()
    .text(t(ctx, 'menu_cancel'), 'conversation:cancel');

  let checkout: PurchaseCheckout;
  const createOutcome = await conversation.external(async (outsideCtx) => {
    try {
      const created = await outsideCtx.services!.purchaseCheckoutService.create({
        telegramId: targetTelegramId,
        kind: 'renew_config',
        configId: config.id,
        pkg: {
          id: customPkgId,
          name: customPackageName(ctx, gbAmount, durationDays),
          gbAmount,
          durationDays,
          price: totalCost,
        },
        panelId: config.panelId,
        serviceId: config.serviceId,
        promoCode: pendingPromo.promoCode,
        quotedAmount: displayedCost,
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

  const rolloverActive = await conversation.external((outsideCtx) =>
    typeof outsideCtx.services?.translationService?.getSetting === 'function'
      ? renewalRolloverEnabled(outsideCtx.services.translationService)
      : true
  );
  const rolloverNowMs =
    typeof conversation.now === 'function'
      ? await conversation.now()
      : await conversation.external(() => Date.now());
  const rolloverPreview = computeRolloverPreview({
    enabled: rolloverActive,
    addedGb: gbAmount,
    addedDays: durationDays,
    dataLimitBytes: config.panelDataLimit,
    usedTrafficBytes: config.panelUsedTraffic,
    expireTimestampSec: config.panelExpire,
    status: config.panelStatus,
    onHoldExpireDurationSec: config.panelOnHoldExpireDuration ?? null,
    nowMs: rolloverNowMs,
  });

  await promptInConversation(
    conversation,
    ctx,
    buildCustomCheckoutScreen(ctx, {
      mode: 'renewal',
      username: config.configUsername,
      gbAmount,
      durationDays,
      amount: displayedCost,
      pricePerGb,
      walletAvailableBalance: balance,
      creditLimit: userPolicy.creditLimit,
      groupLabel: formatUserGroupDisplayLabel(userPolicy),
      groupDiscountPercent: customQuote.groupDiscountPercent,
      groupDiscountAmount: customQuote.groupDiscountAmount,
      originalPrice: customQuote.originalPrice ?? catalogDiscount.originalPrice,
      catalogDiscount,
      promo: pendingPromo.quote?.code
        ? {
            code: pendingPromo.quote.code,
            type: pendingPromo.quote.type,
            discountAmount: promoDiscountAmount,
            bonusGb,
          }
        : undefined,
      rollover: rolloverPreview,
      ...(isAdminActingForOther ? { actingForTelegramId: targetTelegramId } : {}),
    }),
    { parse_mode: 'Markdown', reply_markup: confirmKeyboard }
  );

  const confirmChoice = await waitForCallbackInput(conversation, ['renew_confirm']);
  if (confirmChoice === undefined) return;
  // Close stale conversations if the switch changed while awaiting confirmation.
  if (!(await requireCustomVolume(conversation, ctx, true))) return;

  const claimOutcome = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx.services ?? ctx.services!;
    const liveIsAdmin = typeof services.isAdmin === 'function' && services.isAdmin(actorTelegramId);
    if (targetTelegramId !== actorTelegramId && !liveIsAdmin) {
      return { ok: false as const, messageKey: 'access_denied' as const };
    }
    try {
      const claimed = await services.purchaseCheckoutService.claim(
        checkout.id,
        actorTelegramId,
        liveIsAdmin
      );
      return { ok: true as const, checkout: claimed, liveIsAdmin };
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
  const liveIsAdminAtClaim = claimOutcome.liveIsAdmin;

  const progressMessage = await replyInConversation(
    conversation,
    ctx,
    buildUserScreen({
      emoji: '⏳',
      title: t(ctx, 'renewal_processing_title'),
      subtitle: t(ctx, 'renewal_processing_subtitle'),
      primary: {
        label: t(ctx, 'renewal_selection_service_label'),
        value: `\`${sanitizeTelegramInlineCode(config.configUsername)}\``,
        inline: true,
      },
    }),
    {
      parse_mode: 'Markdown',
      reply_markup: new InlineKeyboard().text(t(ctx, 'operation_in_progress'), 'ui:noop'),
    }
  );

  const resolvedBack =
    isAdmin && targetTelegramId !== actorTelegramId
      ? `admin:user:subscriptions:${targetTelegramId}:1`
      : 'subs:page:1';

  const remainingDaysBeforeRenewal = computeRemainingDaysBeforeExpiry(
    config.panelExpire,
    config.panelStatus
  );

  const sagaOutcome = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx.services ?? ctx.services!;
    const liveIsAdmin = typeof services.isAdmin === 'function' && services.isAdmin(actorTelegramId);
    if (targetTelegramId !== actorTelegramId && !liveIsAdmin) {
      await recordCheckoutFailed(services.purchaseCheckoutService, checkout.id);
      return {
        ok: false as const,
        disabled: false as const,
        isOutcomePending: false,
        failureMessage: tForLocale(
          services.translationService,
          resolveContextLocale(outsideCtx ?? ctx),
          'access_denied'
        ),
      };
    }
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
    try {
      const sagaRes = await services.walletService.executePurchaseSaga({
        telegramId: targetTelegramId,
        amount: checkout.amount,
        maxAmount: checkout.quotedAmount,
        type: 'renew_config',
        configUsername: config.configUsername,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        panelId: checkout.panelId,
        serviceId: checkout.serviceId,
        packageId: checkout.packageId,
        packageName: checkout.packageName,
        checkoutId: checkout.id,
        ...(checkout.promoCode ? { promoCode: checkout.promoCode } : {}),
        allowAdminOverride: liveIsAdminAtClaim && liveIsAdmin,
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
      t(ctx, 'renewal_failed_title'),
      sagaOutcome.failureMessage
    );
    const failureMarkup = new InlineKeyboard().text(t(ctx, 'menu_back'), resolvedBack);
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
      ?.notifyRenewalOrAddon({
        telegramId: targetTelegramId,
        configUsername: config.configUsername,
        kind: 'renew_config',
        packageName: checkout.packageName,
        amount: checkout.quotedAmount,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        source: 'telegram',
      })
      .catch(() => {});
  });

  const grantedRenewalGifts = await conversation.external(async (outsideCtx) => {
    const pgs = outsideCtx.services?.purchaseGiftService;
    if (!res.intentId || typeof pgs?.grantForCompletedPurchase !== 'function') return [];
    return pgs
      .grantForCompletedPurchase({
        purchaseIntentId: res.intentId,
        telegramId: targetTelegramId,
        kind: 'renew_config',
        packageId: checkout.packageId,
        categoryId: null,
        configUsername: config.configUsername,
        panelId: checkout.panelId,
        remainingDaysBeforeRenewal,
      })
      .catch(() => []);
  });

  const currency = t(ctx, 'currency_toman');
  const balanceAfter = await conversation.external(async (outsideCtx) => {
    const ws = (outsideCtx?.services ?? ctx.services)?.walletService;
    if (typeof ws?.getAvailableBalance === 'function') {
      try {
        return await ws.getAvailableBalance(config.telegramId);
      } catch {
        // Fallback below
      }
    }
    return balance - checkout.quotedAmount;
  });

  if (isAdminActingForOther) {
    await conversation.external(async (outsideCtx) => {
      const services = outsideCtx?.services ?? ctx.services;
      if (typeof services?.userService?.recordAdminAction === 'function') {
        await services.userService
          .recordAdminAction({
            actorTelegramId,
            action: 'admin_config_renewed',
            entityType: 'user_config',
            entityId: config.id,
            targetTelegramId: config.telegramId,
            metadata: {
              configUsername: config.configUsername,
              panelId: config.panelId,
              packageId: checkout.packageId,
              packageName: checkout.packageName,
              gbAmount: checkout.gbAmount,
              durationDays: checkout.durationDays,
              amount: checkout.quotedAmount,
              source: 'telegram_custom',
              billedFromUserWallet: true,
            },
          })
          .catch((auditErr) => {
            logger.warn(
              { err: auditErr, configId: config.id, adminId: actorTelegramId },
              'Failed to record admin custom renewal audit log'
            );
          });
      }
      await sendAdminConfigRenewNotification(
        outsideCtx?.api ?? ctx.api,
        services
          ? {
              userService: services.userService,
              translationService: services.translationService,
            }
          : undefined,
        {
          telegramId: config.telegramId,
          configId: config.id,
          configUsername: config.configUsername,
          userLabel: config.userLabel ?? null,
          packageName: customPackageName(ctx, gbAmount, durationDays),
          gbAmount,
          durationDays,
          isCustom: true,
          amount: checkout.quotedAmount,
          balanceAfter,
        }
      );
    });
  }
  const renewalGiftLocale = resolveContextLocale(ctx);
  const renewalGiftFields = grantedRenewalGifts.map((gift) => {
    const base = formatPurchaseGiftRewardLabel(
      {
        rewardType: gift.rewardType,
        rewardValue: gift.rewardValue,
        promoDiscountType: gift.promoDiscountType ?? null,
      },
      renewalGiftLocale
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

  const renewalSuccessText = buildUserScreen({
    emoji: '✅',
    title: t(ctx, 'renewal_success_title'),
    subtitle: t(ctx, 'renewal_success_subtitle'),
    sections: [
      {
        bullet: '',
        fields: [
          {
            label: t(ctx, 'renewal_success_service_label'),
            value: `\`${sanitizeTelegramInlineCode(res.configUsername)}\``,
          },
          {
            label: t(ctx, 'renewal_success_package_label'),
            value: customPackageName(ctx, gbAmount, durationDays),
          },
          ...(typeof rolloverPreview.projectedTotalGb === 'number'
            ? [
                {
                  label: t(ctx, 'renewal_success_new_quota_label'),
                  value: `${localizedNumber(rolloverPreview.projectedTotalGb + bonusGb, ctx)} ${t(ctx, 'traffic_unit_gb')}`,
                },
              ]
            : []),
          ...(typeof rolloverPreview.projectedTotalDays === 'number'
            ? [
                {
                  label: t(ctx, 'renewal_success_new_expiry_label'),
                  value: `${localizedNumber(rolloverPreview.projectedTotalDays, ctx)} ${t(ctx, 'days_unit')}`,
                },
              ]
            : []),
          {
            label: t(ctx, 'renewal_success_balance_label'),
            value: `${localizedNumber(balanceAfter, ctx)} ${currency}`,
          },
          ...renewalGiftFields,
        ],
      },
    ],
  });
  const successMarkup = new InlineKeyboard()
    .text(t(ctx, 'subscription_view_detail'), `config:view:${config.id}`)
    .row()
    .text(t(ctx, 'menu_back'), resolvedBack);
  try {
    await conversation.external((outsideCtx) =>
      (outsideCtx?.api ?? ctx.api).editMessageText(
        (outsideCtx?.chat ?? ctx.chat)!.id,
        progressMessage.message_id,
        renewalSuccessText,
        {
          parse_mode: 'Markdown',
          reply_markup: successMarkup,
        }
      )
    );
  } catch (err) {
    logger.warn(
      { errorName: err instanceof Error ? err.name : typeof err, checkoutId: checkout.id },
      'Custom renewal succeeded but its progress message could not be edited'
    );
    await conversation.external(async (outsideCtx) => {
      if (outsideCtx?.api && outsideCtx?.chat) {
        await safelyDeleteMessage(outsideCtx, progressMessage.message_id);
      }
      if (outsideCtx?.session) forgetUiMessage(outsideCtx.session, progressMessage.message_id);
    });
    await replyInConversation(conversation, ctx, renewalSuccessText, {
      parse_mode: 'Markdown',
      preferEdit: false,
      reply_markup: successMarkup,
    });
  }
}

export async function autoRenewCustomConversation(
  conversation: MyConversation,
  ctx: ConversationContext
) {
  const actorTelegramId = ctx.from?.id;
  if (!actorTelegramId || !ctx.services) return;
  if (!(await requireCustomVolume(conversation, ctx, true))) return;

  const isAdmin = await conversation.external((outsideCtx) =>
    Boolean(
      typeof (outsideCtx?.services ?? ctx.services)?.isAdmin === 'function' &&
      (outsideCtx?.services ?? ctx.services)!.isAdmin(actorTelegramId)
    )
  );

  const configId = await conversation.external((outsideCtx) => {
    const pendingConfigId = outsideCtx.session.pendingConfigId as string | undefined;
    delete outsideCtx.session.pendingConfigId;
    return pendingConfigId;
  });
  if (!configId) {
    await replyInConversation(conversation, ctx, t(ctx, 'user_not_found'));
    return;
  }

  const config = await conversation.external((outsideCtx) =>
    isAdmin
      ? outsideCtx.services!.configService.getConfigById(configId)
      : outsideCtx.services!.configService.getOwnedConfigById(actorTelegramId, configId)
  );
  if (!config) {
    await replyInConversation(conversation, ctx, t(ctx, 'user_not_found'));
    return;
  }

  // Step 1: prompt for a custom traffic quota with quick presets and configured bounds.
  const gbAmount = await promptCustomVolumeGb(conversation, ctx, {
    targetTelegramId: config.telegramId,
  });
  if (gbAmount === undefined) return;

  const durationDays = await conversation.external((outsideCtx) => customDurationDays(outsideCtx));
  const customPackageId = `custom_${gbAmount}gb_${durationDays}d`;
  const approvedPrice = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    const policy = await safeGetEffectiveUserPolicy(services.userGroupService, config.telegramId);
    return services.pricingService.getCustomPriceQuote(gbAmount, durationDays, policy).totalPrice;
  });

  await promptInConversation(
    conversation,
    ctx,
    buildUserScreen({
      emoji: '♻️',
      title: t(ctx, 'auto_renew_review_title'),
      subtitle: t(ctx, 'auto_renew_review_subtitle'),
      primary: {
        label: t(ctx, 'auto_renew_charge_label'),
        value: `${localizedNumber(approvedPrice, ctx)} ${t(ctx, 'currency_toman')}`,
        emphasizeValue: true,
      },
      sections: [
        {
          title: t(ctx, 'renewal_selection_service_label'),
          fields: [
            {
              label: t(ctx, 'checkout_service_label'),
              value: `\`${sanitizeTelegramInlineCode(config.configUsername)}\``,
            },
            {
              label: t(ctx, 'renewal_success_package_label'),
              value: customPackageName(ctx, gbAmount, durationDays),
            },
          ],
        },
      ],
      footer: t(ctx, 'auto_renew_review_hint'),
    }),
    {
      parse_mode: 'Markdown',
      reply_markup: new InlineKeyboard()
        .text(t(ctx, 'user_confirm_button'), 'autorenew:custom_confirm')
        .row()
        .text(t(ctx, 'menu_cancel'), 'conversation:cancel'),
    }
  );
  const confirmation = await waitForCallbackInput(conversation, [
    'autorenew:custom_confirm',
    'autorenew:custom_cancel',
  ]);
  if (confirmation === undefined) return;
  if (confirmation !== 'autorenew:custom_confirm') {
    await replyInConversation(conversation, ctx, t(ctx, 'operation_cancelled'));
    return;
  }

  // Re-verify live authorization (guards against mid-conversation admin demotion),
  // custom-volume availability, and current price after wait().
  const commitCheck = await conversation.external(async (outsideCtx) => {
    const services = outsideCtx?.services ?? ctx.services!;
    const liveIsAdmin = typeof services.isAdmin === 'function' && services.isAdmin(actorTelegramId);
    if (config.telegramId !== actorTelegramId && !liveIsAdmin) {
      return { ok: false as const, reason: 'access_denied' as const };
    }
    const cvEnabled =
      typeof services.translationService?.getSetting !== 'function' ||
      services.translationService
        .getSetting('custom_volume_enabled', 'true')
        .trim()
        .toLowerCase() !== 'false';
    if (!cvEnabled) {
      return { ok: false as const, reason: 'disabled' as const };
    }
    const freshPolicy = await safeGetEffectiveUserPolicy(
      services.userGroupService,
      config.telegramId
    );
    const livePrice = services.pricingService.getCustomPriceQuote(
      gbAmount,
      durationDays,
      freshPolicy
    ).totalPrice;
    if (livePrice > approvedPrice) {
      return { ok: false as const, reason: 'price_changed' as const };
    }
    await services.configService.setAutoRenew(
      config.telegramId,
      config.id,
      true,
      customPackageId,
      livePrice
    );
    return { ok: true as const };
  });

  if (!commitCheck.ok) {
    const errKey =
      commitCheck.reason === 'access_denied'
        ? 'access_denied'
        : commitCheck.reason === 'price_changed'
          ? 'purchase_price_changed_retry'
          : 'custom_volume_disabled';
    await replyInConversation(conversation, ctx, t(ctx, errKey));
    return;
  }

  const backKeyboard = new InlineKeyboard().text(t(ctx, 'menu_back'), `config:view:${config.id}`);
  await replyInConversation(
    conversation,
    ctx,
    buildUserScreen({
      emoji: '✅',
      title: t(ctx, 'auto_renew_enabled_title'),
      subtitle: t(ctx, 'auto_renew_enabled_subtitle'),
      primary: {
        label: t(ctx, 'renewal_selection_service_label'),
        value: `\`${sanitizeTelegramInlineCode(config.configUsername)}\``,
        inline: true,
      },
    }),
    { parse_mode: 'Markdown', reply_markup: backKeyboard }
  );
}
