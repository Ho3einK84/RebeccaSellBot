import { InlineKeyboard, InputFile, type Bot } from 'grammy';
import QRCode from 'qrcode';
import type { MenuContext, UiMessageRole } from '../../types.js';
import { callbackData } from '../../callbackData.js';
import {
  APPLICATION_TIMEZONE,
  bidiAuto,
  bidiLtr,
  bidiRtl,
  formatPackageButtonLabel,
  formatSubscriptionLink,
  joinRtlSegments,
  localizedDate,
  localizedDateTime,
  localizedNumber,
  localizedPackageName,
  resolveContextLocale,
  t,
  tm,
} from '../../locale.js';
import { formatPanelBytes } from '../admin/panelLimitsView.js';
import {
  backKeyboard,
  backToKeyboard,
  buildRichHtmlScreen,
  buildStatusBadge,
  buildUserEmptyState,
  buildUserScreen,
  dismissKeyboard,
  forgetUiMessage,
  rememberArtifactMessage,
  renderScreen,
  renderSleekProgressBar,
  safelyDeleteMessage,
  withUiMessageRole,
  type StatusType,
} from '../../ui.js';
import { escapeTelegramHtml } from '../../richHtml.js';
import { trackFunnelEvent } from '../../../domain/services/FunnelTelemetry.js';
import { logger } from '../../../infra/logger.js';
import { acquireUserActionCooldown } from '../../middleware/actionCooldown.js';
import { clearPendingPromo, getPendingPromoPricing } from '../../promoSelection.js';
import { purchaseFailureMessage } from '../../purchaseFeedback.js';
import {
  ConfigSuspendedByAdminError,
  type ConfigService,
  type ConfigStatusActor,
} from '../../../domain/services/ConfigService.js';
import {
  addonExtraDaysEnabled,
  addonExtraGbEnabled,
  customVolumeEnabled,
  nextPlansEnabled,
  renewalRolloverEnabled,
} from '../../../domain/services/FeatureSettings.js';
import { calculateTraffic } from '../../../domain/services/ConfigLifecycle.js';
import { RefundOutcomePendingError } from '../../../domain/services/RefundService.js';
import { PurchaseCheckoutUnavailableError } from '../../../domain/services/PurchaseCheckoutService.js';
import {
  computeRemainingDaysBeforeExpiry,
  formatPurchaseGiftRewardLabel,
} from '../../../domain/services/PurchaseGiftService.js';
import {
  InventoryUnavailableError,
  type PackageAvailabilitySnapshot,
} from '../../../domain/services/InventoryService.js';
import {
  type RebeccaUserDetail,
  RebeccaOriginDownError,
} from '../../../domain/services/RebeccaService.js';
import {
  safeListActiveDiscounts,
  type CatalogDiscountRow,
  type ResolvedCatalogDiscount,
} from '../../../domain/services/CatalogDiscountService.js';
import type { LiveUsdRateResult } from '../../../infra/ExchangeRateClient.js';
import {
  applyGroupDiscount,
  applyPendingPromoPrice,
  formatRemainingDiscountDuration,
  resolveEffectiveCustomPerGbRate,
  resolvePackagePolicyPricing,
  type PackageOption,
} from '../../../domain/services/PricingService.js';
import {
  formatUserGroupDisplayLabel,
  safeGetEffectiveUserPolicy,
  type EffectiveUserGroupPolicy,
} from '../../../domain/services/UserGroupService.js';
import { computePurchaseShortfall } from '../../../domain/services/WalletSupport.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  formatConfigButtonTitle,
  formatTelegramConfigRef,
} from '../../../domain/services/TelegramFormatting.js';
import { packageCatalogToken } from '../../packageCatalog.js';
import { recordCheckoutCompleted, recordCheckoutFailed } from '../../checkoutLifecycle.js';
import {
  buildInsufficientBalanceKeyboard,
  buildUnifiedCheckoutScreen,
  buildUnifiedInsufficientBalanceScreen,
  computeRolloverPreview,
  formatCompactDiscountedPackageLabel,
  type RolloverPreview,
} from '../../checkoutRenderer.js';
import { sendAdminConfigRenewNotification } from '../admin/adminNotifications.js';

const SUBSCRIPTION_PAGE_SIZE = 4;
const CONFIG_ID_CAPTURE = '([a-zA-Z0-9_]{3,40})';
export type UserConfigRecord = NonNullable<Awaited<ReturnType<ConfigService['getConfigById']>>>;
type SubscriptionSnapshot = {
  remote?: RebeccaUserDetail;
  status: string;
  statusLabel: string;
  isOnline: boolean;
  remaining: string;
  usageSummary?: string;
  usageProgressBar?: string;
  unlimitedUsed?: string;
  expiryInfo: string;
  timeProgressBar?: string;
  onlineInfo: string;
  createdInfo: string;
  subUrl?: string;
  autoRenewPackageName?: string;
  nextPlansCount: number;
  resetStrategy?: string;
  ipLimit?: number;
  speedLimitKbps?: number;
};
export type DeleteQuote =
  | {
      eligible: true;
      grossAmount: number;
      cashbackWithheld: number;
      refundAmount: number;
    }
  | { eligible: false; reason: string };

function applyPendingPromoToPrice(
  basePrice: number,
  pendingPromo?: MenuContext['session']['pendingPromo']
): number {
  return applyPendingPromoPrice(basePrice, pendingPromo);
}

export function buildRenewalSelectionKeyboard(
  ctx: MenuContext,
  configId: string,
  panelId?: string,
  serviceId?: number,
  activeDiscounts: readonly CatalogDiscountRow[] = [],
  userPolicy?: EffectiveUserGroupPolicy | null,
  availabilityMap?: Map<string, PackageAvailabilitySnapshot>,
  isAdminActingForOther = false,
  liveUsdRate?: LiveUsdRateResult | null
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const packages = ctx
    .services!.pricingService.getPackages(panelId, serviceId)
    .filter((pkg) => pkg.forRenewal !== false);
  const catalogToken = packageCatalogToken(packages);
  const allowPromo = (userPolicy?.allowPromoCodes ?? true) && !isAdminActingForOther;
  const pendingPromo = allowPromo ? ctx.session?.pendingPromo : undefined;
  for (const [index, pkg] of packages.entries()) {
    const avail = availabilityMap?.get(pkg.id);
    const priced = resolvePackagePolicyPricing(pkg, activeDiscounts, userPolicy, new Date(), {
      isRenewal: true,
      liveUsdRate,
      ...(typeof ctx.services!.pricingService.getCurrencyRoundingStep === 'function'
        ? { roundingStep: ctx.services!.pricingService.getCurrencyRoundingStep() }
        : {}),
      ...(typeof ctx.services!.pricingService.getCurrencyRateMaxAgeMs === 'function'
        ? { maxRateAgeMs: ctx.services!.pricingService.getCurrencyRateMaxAgeMs() }
        : {}),
    });
    if (priced.currencyUnavailable) {
      keyboard
        .text(
          `⚠️ ${localizedPackageName(ctx, pkg.id, pkg.name)}`,
          callbackData('r', 'p', configId, index, catalogToken)
        )
        .row();
      continue;
    }
    const { catalogDiscount } = priced;
    const effectivePrice = applyPendingPromoToPrice(catalogDiscount.effectivePrice, pendingPromo);
    let label = formatCompactDiscountedPackageLabel(ctx, pkg, {
      effectivePrice,
      catalogDiscount,
    });
    if (avail && !avail.renewalAvailable) {
      label = `${t(ctx, 'shop_badge_out_of_stock')} · ${label}`;
    } else if (
      avail &&
      avail.renewalRemaining !== null &&
      avail.renewalRemaining > 0 &&
      avail.renewalRemaining <= 5
    ) {
      label = `${label} · ${t(ctx, 'shop_badge_low_stock', { count: localizedNumber(avail.renewalRemaining, ctx) })}`;
    }
    keyboard.text(label, callbackData('r', 'p', configId, index, catalogToken)).row();
  }
  if (customVolumeEnabled(ctx.services!.translationService)) {
    const pricePerGb = resolveEffectiveCustomPerGbRate(
      ctx.services!.translationService.getSettingNum('price_per_gb', 5_000),
      userPolicy
    );
    keyboard
      .text(
        t(ctx, 'renew_custom_button', { price: localizedNumber(pricePerGb, ctx) }),
        callbackData('renew', 'custom', configId)
      )
      .row();
  }
  if (allowPromo) {
    if (pendingPromo) {
      keyboard
        .text(
          `${t(ctx, 'shop_clear_promo_button')} · ${pendingPromo.code}`,
          callbackData('renew', 'clear_promo', configId)
        )
        .row();
    } else {
      keyboard.text(t(ctx, 'shop_apply_promo_button'), 'shop:apply_promo').row();
    }
  }
  return keyboard.text(t(ctx, 'menu_back'), callbackData('config', 'view', configId));
}

export async function showUserSubscriptions(
  ctx: MenuContext,
  requestedPage?: number
): Promise<void> {
  if (!ctx.services || !ctx.from?.id) return;
  const targetPage = requestedPage ?? ctx.session?.subscriptionListPage ?? 1;
  const configs = await ctx.services.configService.listConfigsForOwner(ctx.from.id);
  if (configs.length === 0) {
    await renderSubscriptionScreen(
      ctx,
      buildUserEmptyState(
        '📭',
        t(ctx, 'subscription_list_empty_title'),
        t(ctx, 'subscription_list_empty_body'),
        t(ctx, 'subscription_list_empty_action')
      ),
      new InlineKeyboard()
        .text(t(ctx, 'menu_buy_subscription'), 'nav:shop')
        .row()
        .text(t(ctx, 'menu_back_main'), 'nav:main')
    );
    return;
  }
  const totalPages = Math.max(1, Math.ceil(configs.length / SUBSCRIPTION_PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.trunc(targetPage)), totalPages);
  if (ctx.session) {
    ctx.session.subscriptionListPage = page;
  }
  const pageConfigs = configs.slice(
    (page - 1) * SUBSCRIPTION_PAGE_SIZE,
    page * SUBSCRIPTION_PAGE_SIZE
  );
  const cards = await Promise.all(
    pageConfigs.map((config) =>
      buildSubscriptionSnapshot(ctx, config, { includeProgressBars: false })
    )
  );
  const navigation = new InlineKeyboard();
  for (const [index, config] of pageConfigs.entries()) {
    const card = cards[index]!;
    navigation
      .text(
        `${statusEmoji(card.status)} ${formatConfigButtonTitle(config.configUsername, config.userLabel)}`,
        callbackData('config', 'view', config.id)
      )
      .row();
  }
  if (totalPages > 1) {
    if (page > 1) navigation.text(t(ctx, 'pagination_previous'), `subs:page:${page - 1}`);
    navigation.text(
      `${localizedNumber(page, ctx)} / ${localizedNumber(totalPages, ctx)}`,
      'ui:noop'
    );
    if (page < totalPages) navigation.text(t(ctx, 'pagination_next'), `subs:page:${page + 1}`);
    navigation.row();
  }
  navigation.text(t(ctx, 'menu_back_main'), 'nav:main');
  await renderSubscriptionScreen(
    ctx,
    buildUserScreen({
      emoji: '📡',
      title: t(ctx, 'subscription_list_title'),
      subtitle: t(ctx, 'subscription_list_subtitle'),
      primary: {
        label: t(ctx, 'subscription_list_total_label'),
        value: `${localizedNumber(configs.length, ctx)} ${t(ctx, 'service_unit')}`,
        inline: true,
        emphasizeValue: true,
      },
      sections: pageConfigs.map((config, index) => {
        const card = cards[index]!;
        return {
          emoji: statusEmoji(card.status),
          title: formatTelegramConfigRef(config.configUsername, config.userLabel),
          fields: [
            {
              label: t(ctx, 'subscription_status_label'),
              value: card.statusLabel,
            },
            { label: t(ctx, 'remaining'), value: card.remaining },
            { label: t(ctx, 'expiry'), value: card.expiryInfo },
          ],
        };
      }),
      footer: t(ctx, 'subscription_list_page', {
        page: localizedNumber(page, ctx),
        total_pages: localizedNumber(totalPages, ctx),
      }),
    }),
    navigation
  );
}

/** Render the current owned detail card; useful for refreshing legacy callbacks safely. */
export async function showSubscriptionDetail(
  ctx: MenuContext,
  configId: string,
  answerIfMissing = true
): Promise<boolean> {
  const config = await ownedConfig(ctx, configId, answerIfMissing);
  if (!config) return false;
  const card = await buildSubscriptionCard(ctx, config, true);
  await renderSubscriptionScreen(ctx, card.text, card.keyboard);
  return true;
}

export async function renderRenewalSelection(
  ctx: MenuContext,
  config: UserConfigRecord
): Promise<void> {
  const targetTelegramId = config.telegramId;
  const isAdminActingForOther = Boolean(ctx.from?.id && targetTelegramId !== ctx.from.id);
  const userPolicy = await safeGetEffectiveUserPolicy(
    ctx.services!.userGroupService,
    targetTelegramId
  );
  const packages = ctx
    .services!.pricingService.getPackages(config.panelId, config.serviceId)
    .filter((pkg) => pkg.forRenewal !== false);
  const needsUsdRate = packages.some((pkg) => pkg.priceCurrency === 'USDT');
  const [availabilityMap, activeDiscounts, liveUsdRate] = await Promise.all([
    typeof ctx.services?.inventoryService?.getPackagesAvailabilityMap === 'function'
      ? ctx.services.inventoryService
          .getPackagesAvailabilityMap(packages, { telegramId: targetTelegramId })
          .catch(() => new Map<string, PackageAvailabilitySnapshot>())
      : Promise.resolve(undefined),
    userPolicy.allowCatalogDiscounts
      ? safeListActiveDiscounts(ctx.services!.catalogDiscountService)
      : Promise.resolve([]),
    needsUsdRate && typeof ctx.services!.pricingService.getLiveUsdRate === 'function'
      ? ctx.services!.pricingService.getLiveUsdRate().catch(() => null)
      : Promise.resolve(null),
  ]);
  const isCustom = customVolumeEnabled(ctx.services!.translationService);
  const keyboard = buildRenewalSelectionKeyboard(
    ctx,
    config.id,
    config.panelId,
    config.serviceId,
    activeDiscounts,
    userPolicy,
    availabilityMap,
    isAdminActingForOther,
    liveUsdRate
  );
  const hasChoices = packages.length > 0 || isCustom;

  let availableBalance: number | undefined;
  try {
    const ws = ctx.services!.walletService;
    if (typeof ws?.getAvailableBalance === 'function') {
      availableBalance = await ws.getAvailableBalance(targetTelegramId);
    } else if (typeof ws?.getBalance === 'function') {
      availableBalance = await ws.getBalance(targetTelegramId);
    }
  } catch {
    availableBalance = undefined;
  }

  let featuredDiscount: ResolvedCatalogDiscount | undefined;
  if (userPolicy.allowCatalogDiscounts) {
    for (const pkg of packages) {
      const priced = resolvePackagePolicyPricing(pkg, activeDiscounts, userPolicy, new Date(), {
        isRenewal: true,
        liveUsdRate,
        ...(typeof ctx.services!.pricingService.getCurrencyRoundingStep === 'function'
          ? { roundingStep: ctx.services!.pricingService.getCurrencyRoundingStep() }
          : {}),
        ...(typeof ctx.services!.pricingService.getCurrencyRateMaxAgeMs === 'function'
          ? { maxRateAgeMs: ctx.services!.pricingService.getCurrencyRateMaxAgeMs() }
          : {}),
      });
      if (priced.currencyUnavailable) continue;
      const resolved = priced.catalogDiscount;
      if (
        resolved.discountAmount > 0 &&
        (!featuredDiscount || resolved.discountAmount > featuredDiscount.discountAmount)
      ) {
        featuredDiscount = resolved;
      }
    }
  }

  const traffic = calculateTraffic(undefined, config);
  const currentFields: Array<{ emoji?: string; label?: string; value: string }> = [];
  const groupLabel = formatUserGroupDisplayLabel(userPolicy);
  if (groupLabel) {
    currentFields.push({
      emoji: '🏷️',
      label: t(ctx, 'user_group_badge_label'),
      value:
        userPolicy.discountPercent > 0
          ? `${escapeTelegramMarkdown(groupLabel)} (-${localizedNumber(userPolicy.discountPercent, ctx)}${resolveContextLocale(ctx) === 'fa' ? '٪' : '%'})`
          : escapeTelegramMarkdown(groupLabel),
    });
  }
  if (availableBalance !== undefined) {
    currentFields.push({
      emoji: '💳',
      label: t(ctx, 'shop_wallet_balance_label'),
      value: `${localizedNumber(availableBalance, ctx)} ${t(ctx, 'currency_toman')}`,
    });
    if (userPolicy.creditLimit > 0) {
      currentFields.push({
        emoji: '🛒',
        label: t(ctx, 'wallet_purchasing_power_label'),
        value: `${localizedNumber(Math.max(0, availableBalance + userPolicy.creditLimit), ctx)} ${t(ctx, 'currency_toman')}`,
      });
    }
  }
  if (!traffic.isUnavailable) {
    const remValue = traffic.isUnlimited
      ? t(ctx, 'unlimited')
      : traffic.remainingBytes != null
        ? `${localizedNumber(Number((traffic.remainingBytes / 1024 ** 3).toFixed(1)), ctx)} ${t(ctx, 'traffic_unit_gb')}`
        : undefined;
    if (remValue) {
      currentFields.push({ label: t(ctx, 'remaining'), value: remValue });
    }
  }
  if (config.panelStatus === 'on_hold' || config.panelExpire != null) {
    currentFields.push({
      label: t(ctx, 'expiry'),
      value:
        config.panelStatus === 'on_hold'
          ? formatOnHoldExpiry(ctx, config.panelOnHoldExpireDuration)
          : formatExpiry(ctx, config.panelExpire),
    });
  }
  if (featuredDiscount?.activeDiscountTitle) {
    currentFields.push({
      value: t(ctx, 'shop_discount_banner', {
        name: escapeTelegramMarkdown(featuredDiscount.activeDiscountTitle),
        remaining: formatRemainingDiscountDuration(
          featuredDiscount.discountExpiresAt,
          resolveContextLocale(ctx)
        ),
      }),
    });
  }
  const pendingPromo = isAdminActingForOther ? undefined : ctx.session?.pendingPromo;
  if (pendingPromo) {
    currentFields.push({
      emoji: '🎟️',
      label: t(ctx, 'shop_promo_section'),
      value: `\`${sanitizeTelegramInlineCode(pendingPromo.code)}\``,
    });
  }

  await renderSubscriptionScreen(
    ctx,
    buildUserScreen({
      emoji: '🔄',
      title: t(ctx, 'renewal_selection_title'),
      subtitle: t(ctx, 'renewal_selection_subtitle'),
      primary: {
        label: t(ctx, 'renewal_selection_service_label'),
        value: formatTelegramConfigRef(config.configUsername, config.userLabel),
        inline: true,
      },
      ...(currentFields.length > 0
        ? {
            sections: [
              {
                title: t(ctx, 'renewal_current_status_section'),
                fields: currentFields,
              },
            ],
          }
        : {}),
      footer: hasChoices
        ? isAdminActingForOther
          ? `${t(ctx, 'admin_renew_acting_for_user_notice', { telegram_id: String(targetTelegramId) })}\n${t(ctx, 'renewal_selection_hint')}`
          : t(ctx, 'renewal_selection_hint')
        : `⚠️ ${t(ctx, 'renewal_selection_empty')}`,
    }),
    keyboard
  );
}

/**
 * Shared renewal checkout preview renderer used both on direct package pick
 * and when resuming a renewal after applying/clearing a promo code.
 */
export async function renderRenewalCheckoutForPackage(
  ctx: MenuContext,
  configId: string,
  packageId: string
): Promise<boolean> {
  const config = await ownedConfig(ctx, configId, false);
  if (!config || !ctx.services) return false;
  const packages = ctx.services.pricingService
    .getPackages(config.panelId, config.serviceId)
    .filter((item) => item.forRenewal !== false);
  const pkg = packages.find((item) => item.id === packageId);
  if (!pkg) return false;

  await renderRenewalCheckoutForResolvedPackage(ctx, config, pkg);
  return true;
}

async function renderRenewalCheckoutForResolvedPackage(
  ctx: MenuContext,
  config: UserConfigRecord,
  pkg: PackageOption,
  options?: { useNextPlan?: boolean }
): Promise<void> {
  const targetTelegramId = config.telegramId;
  const isAdminActingForOther = Boolean(ctx.from?.id && targetTelegramId !== ctx.from.id);
  const [userPolicy, liveUsdRate] = await Promise.all([
    safeGetEffectiveUserPolicy(ctx.services!.userGroupService, targetTelegramId),
    pkg.priceCurrency === 'USDT' &&
    typeof ctx.services!.pricingService.getLiveUsdRate === 'function'
      ? ctx.services!.pricingService.getLiveUsdRate().catch(() => null)
      : Promise.resolve(null),
  ]);
  const activeDiscounts = userPolicy.allowCatalogDiscounts
    ? await safeListActiveDiscounts(ctx.services!.catalogDiscountService)
    : [];
  const priced = resolvePackagePolicyPricing(pkg, activeDiscounts, userPolicy, new Date(), {
    isRenewal: true,
    liveUsdRate,
    ...(typeof ctx.services!.pricingService.getCurrencyRoundingStep === 'function'
      ? { roundingStep: ctx.services!.pricingService.getCurrencyRoundingStep() }
      : {}),
    ...(typeof ctx.services!.pricingService.getCurrencyRateMaxAgeMs === 'function'
      ? { maxRateAgeMs: ctx.services!.pricingService.getCurrencyRateMaxAgeMs() }
      : {}),
  });
  if (priced.currencyUnavailable) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'currency_rate_unavailable'),
        show_alert: true,
      });
    }
    return;
  }
  const { catalogDiscount, groupDiscountPercent, groupDiscountAmount } = priced;
  const effectivePkg: PackageOption =
    catalogDiscount.effectivePrice !== pkg.price
      ? { ...pkg, price: catalogDiscount.effectivePrice }
      : pkg;

  if (!isAdminActingForOther && !userPolicy.allowPromoCodes && ctx.session?.pendingPromo) {
    delete ctx.session.pendingPromo;
  }
  const pendingPromo =
    !isAdminActingForOther && userPolicy.allowPromoCodes
      ? await getPendingPromoPricing(ctx, targetTelegramId, effectivePkg.price, pkg.gbAmount)
      : {};
  if (pendingPromo.messageKey) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'promo_no_longer_usable'), show_alert: true });
    }
    await renderSubscriptionScreen(
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'renewal_selection_title'), t(ctx, pendingPromo.messageKey)),
      new InlineKeyboard().text(t(ctx, 'menu_back'), callbackData('renew', 'open', config.id))
    );
    return;
  }

  const price = pendingPromo.quote?.finalAmount ?? effectivePkg.price;
  const bonusGb = pendingPromo.quote
    ? Math.max(0, pendingPromo.quote.finalGbAmount - pkg.gbAmount)
    : 0;
  const balance = await ctx.services!.walletService.getAvailableBalance(targetTelegramId);
  const deficitAmount = computePurchaseShortfall(price, balance, userPolicy.creditLimit);

  if (ctx.session && !isAdminActingForOther) {
    ctx.session.promoCheckoutContext = {
      kind: 'renew_config',
      configId: config.id,
      packageId: pkg.id,
    };
  }

  if (deficitAmount > 0) {
    if (ctx.session && !isAdminActingForOther) {
      ctx.session.pendingTopupIntent = {
        kind: 'renew_config',
        packageId: pkg.id,
        configId: config.id,
        configUsername: config.configUsername,
        deficitAmount,
        createdAt: Date.now(),
      };
    }
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'insufficient_balance'), show_alert: true });
    }
    await renderSubscriptionScreen(
      ctx,
      buildUnifiedInsufficientBalanceScreen(ctx, {
        packagePrice: price,
        balance,
        creditLimit: userPolicy.creditLimit,
        includePromoHint: !isAdminActingForOther && userPolicy.allowPromoCodes,
        ...(isAdminActingForOther ? { actingForTelegramId: targetTelegramId } : {}),
      }),
      buildInsufficientBalanceKeyboard(ctx, {
        backLabelKey: 'menu_back',
        backCallback: isAdminActingForOther
          ? `admin:user:subscriptions:${targetTelegramId}:1`
          : callbackData('renew', 'open', config.id),
        ...(isAdminActingForOther
          ? {
              topupCallback: `adm:usr:bal:${targetTelegramId}`,
              topupLabelKey: 'admin_renew_manage_user_balance_button',
            }
          : {}),
        ...(!isAdminActingForOther && userPolicy.allowPromoCodes
          ? { promoCallback: 'shop:apply_promo' }
          : {}),
      })
    );
    return;
  }

  const isNextPlanFeatureEnabled =
    typeof ctx.services!.translationService?.getSetting === 'function'
      ? nextPlansEnabled(ctx.services!.translationService)
      : true;
  const canUseNextPlan =
    isNextPlanFeatureEnabled &&
    (config.panelStatus === 'active' || config.panelStatus === 'on_hold') &&
    typeof ctx.services!.configService?.panelSupportsNextPlan === 'function'
      ? await ctx.services!.configService.panelSupportsNextPlan(config.panelId).catch(() => false)
      : false;
  const useNextPlan = Boolean(options?.useNextPlan && canUseNextPlan);

  let checkout;
  try {
    checkout = await ctx.services!.purchaseCheckoutService.create({
      telegramId: targetTelegramId,
      kind: 'renew_config',
      configId: config.id,
      pkg: effectivePkg,
      panelId: config.panelId,
      serviceId: pkg.serviceId ?? config.serviceId,
      promoCode: pendingPromo.promoCode,
      ...(useNextPlan ? { useNextPlan: true } : {}),
      quotedAmount: price,
    });
  } catch (err) {
    const errMsg =
      err instanceof InventoryUnavailableError
        ? purchaseFailureMessage(ctx.services!.translationService, err, resolveContextLocale(ctx))
        : t(ctx, 'purchase_target_unavailable');
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: errMsg, show_alert: true }).catch(() => undefined);
    }
    await renderSubscriptionScreen(
      ctx,
      buildUserEmptyState('⚠️', t(ctx, 'renewal_selection_title'), errMsg),
      new InlineKeyboard().text(t(ctx, 'menu_back'), callbackData('renew', 'open', config.id))
    );
    return;
  }
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery().catch(() => undefined);
  }

  const rolloverEnabled =
    pkg.rolloverQuota ??
    (typeof ctx.services!.translationService?.getSetting === 'function'
      ? renewalRolloverEnabled(ctx.services!.translationService)
      : true);

  let remote: RebeccaUserDetail | undefined;
  if (rolloverEnabled && typeof ctx.services!.configService?.getRemoteConfigDetail === 'function') {
    try {
      remote = await ctx.services!.configService.getRemoteConfigDetail(config);
    } catch {
      remote = undefined;
    }
  }
  const rollover = computeRolloverPreview({
    enabled: rolloverEnabled,
    addedGb: pkg.gbAmount,
    addedDays: pkg.durationDays,
    ...(pkg.durationHours ? { addedHours: pkg.durationHours } : {}),
    dataLimitBytes: remote?.data_limit ?? config.panelDataLimit,
    usedTrafficBytes: remote?.used_traffic ?? config.panelUsedTraffic,
    expireTimestampSec: remote?.expire ?? config.panelExpire,
    status: remote?.status ?? config.panelStatus,
    onHoldExpireDurationSec:
      remote?.on_hold_expire_duration ?? config.panelOnHoldExpireDuration ?? null,
  });

  if (!isAdminActingForOther) {
    trackFunnelEvent('checkout_start');
  }
  const confirmKeyboard = new InlineKeyboard()
    .text(t(ctx, 'renew_confirm_button'), callbackData('renew', 'confirm', checkout.id))
    .row();
  if (canUseNextPlan) {
    const packages = ctx
      .services!.pricingService.getPackages(config.panelId, config.serviceId)
      .filter((item) => item.forRenewal !== false);
    const pkgIdx = packages.findIndex((item) => item.id === pkg.id);
    if (pkgIdx >= 0) {
      const catalogToken = packageCatalogToken(packages);
      confirmKeyboard
        .text(
          t(
            ctx,
            useNextPlan
              ? 'renewal_switch_to_immediate_button'
              : 'renewal_switch_to_next_plan_button'
          ),
          callbackData('r', useNextPlan ? 'p' : 'n', config.id, pkgIdx, catalogToken)
        )
        .row();
    }
  }
  if (!isAdminActingForOther && userPolicy.allowPromoCodes) {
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
  confirmKeyboard.text(t(ctx, 'menu_back'), callbackData('renew', 'open', config.id));

  await renderSubscriptionScreen(
    ctx,
    buildRenewalCheckoutScreen(ctx, {
      username: config.configUsername,
      serviceLabel: config.userLabel ?? null,
      packageName: localizedPackageName(ctx, pkg.id, pkg.name),
      gbAmount: pkg.gbAmount,
      bonusGb,
      durationDays: pkg.durationDays,
      durationHours: pkg.durationHours,
      checkoutNote: pkg.checkoutNote,
      amount: price,
      originalPrice: priced.originalPrice,
      effectivePrice: effectivePkg.price,
      pricePerGb: pkg.gbAmount + bonusGb > 0 ? Math.round(price / (pkg.gbAmount + bonusGb)) : price,
      walletBalance: balance,
      creditLimit: userPolicy.creditLimit,
      groupLabel: formatUserGroupDisplayLabel(userPolicy),
      groupDiscountPercent,
      groupDiscountAmount,
      catalogDiscount,
      promoCode: pendingPromo.quote?.code,
      rolloverEnabled,
      rollover,
      useNextPlan,
      ...(isAdminActingForOther ? { actingForTelegramId: targetTelegramId } : {}),
    }),
    confirmKeyboard
  );
}

async function renderAutoRenewSelection(ctx: MenuContext, config: UserConfigRecord): Promise<void> {
  if (!ctx.services) return;
  const userPolicy = await safeGetEffectiveUserPolicy(
    ctx.services.userGroupService,
    config.telegramId
  );
  const packages = ctx.services.pricingService
    .getPackages(config.panelId, config.serviceId)
    .filter((pkg) => pkg.forRenewal !== false);
  const needsUsdRate = packages.some((pkg) => pkg.priceCurrency === 'USDT');
  const liveUsdRate =
    needsUsdRate && typeof ctx.services.pricingService.getLiveUsdRate === 'function'
      ? await ctx.services.pricingService.getLiveUsdRate().catch(() => null)
      : null;
  const catalogToken = packageCatalogToken(packages);
  const keyboard = new InlineKeyboard();
  for (const [index, pkg] of packages.entries()) {
    const priced = resolvePackagePolicyPricing(pkg, [], userPolicy, new Date(), {
      isRenewal: true,
      liveUsdRate,
      ...(typeof ctx.services.pricingService.getCurrencyRoundingStep === 'function'
        ? { roundingStep: ctx.services.pricingService.getCurrencyRoundingStep() }
        : {}),
      ...(typeof ctx.services.pricingService.getCurrencyRateMaxAgeMs === 'function'
        ? { maxRateAgeMs: ctx.services.pricingService.getCurrencyRateMaxAgeMs() }
        : {}),
    });
    if (priced.currencyUnavailable) continue;
    keyboard
      .text(
        formatPackageButtonLabel(ctx, pkg, { effectivePrice: priced.effectivePrice }),
        callbackData('ar', 'p', config.id, index, catalogToken)
      )
      .row();
  }
  const isCustom = customVolumeEnabled(ctx.services.translationService);
  if (isCustom) {
    const pricePerGb = resolveEffectiveCustomPerGbRate(
      ctx.services.translationService.getSettingNum('price_per_gb', 5_000),
      userPolicy
    );
    keyboard
      .text(
        t(ctx, 'renew_custom_button', { price: localizedNumber(pricePerGb, ctx) }),
        callbackData('autorenew', 'custom', config.id)
      )
      .row();
  }
  const hasChoices = packages.length > 0 || isCustom;
  keyboard.text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id));
  await renderSubscriptionScreen(
    ctx,
    buildUserScreen({
      emoji: '♻️',
      title: t(ctx, 'auto_renew_selection_title'),
      subtitle: t(ctx, 'auto_renew_selection_subtitle'),
      primary: {
        label: t(ctx, 'renewal_selection_service_label'),
        value: formatTelegramConfigRef(config.configUsername, config.userLabel),
        inline: true,
      },
      footer: hasChoices
        ? t(ctx, 'auto_renew_selection_hint')
        : `⚠️ ${t(ctx, 'renewal_selection_empty')}`,
    }),
    keyboard
  );
}

export function registerSubscriptionRoutes(bot: Bot<MenuContext>): void {
  bot.callbackQuery(/^subs:page:(\d+)$/u, async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'subscriptions_loading') });
    await showUserSubscriptions(ctx, Number(ctx.match[1]) || 1);
  });

  bot.callbackQuery(new RegExp(`^renew:open:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    if (!acquireUserActionCooldown(ctx.from.id, 'renewal', 2_000)) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'renewal_in_progress') });
      return;
    }
    await ctx.answerCallbackQuery();
    await renderRenewalSelection(ctx, config);
  });

  bot.callbackQuery(new RegExp(`^renew:clear_promo:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    clearPendingPromo(ctx);
    await ctx.answerCallbackQuery({ text: t(ctx, 'button_refreshed') });
    await renderRenewalSelection(ctx, config);
  });

  bot.callbackQuery(
    new RegExp(`^r:(p|n):${CONFIG_ID_CAPTURE}:(\\d+):([0-9a-f]{10})$`, 'u'),
    async (ctx) => {
      const mode = ctx.match[1];
      const config = await ownedConfig(ctx, ctx.match[2]!);
      if (!config) return;
      const packageIndex = Number(ctx.match[3]);
      const packages = ctx
        .services!.pricingService.getPackages(config.panelId, config.serviceId)
        .filter((item) => item.forRenewal !== false);
      const pkg =
        ctx.match[4] === packageCatalogToken(packages) && Number.isSafeInteger(packageIndex)
          ? packages[packageIndex]
          : undefined;
      if (!pkg) {
        await ctx.answerCallbackQuery({
          text: t(ctx, 'renewal_package_missing'),
          show_alert: true,
        });
        return;
      }
      await renderRenewalCheckoutForResolvedPackage(ctx, config, pkg, {
        useNextPlan: mode === 'n',
      });
    }
  );

  // Package-index callbacks from old screens cannot prove which catalog the
  // user reviewed. Refresh the current list instead of creating a checkout.
  bot.callbackQuery(new RegExp(`^renew:package:${CONFIG_ID_CAPTURE}:(\\d+)$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery({
      text: t(ctx, 'purchase_confirmation_expired'),
      show_alert: true,
    });
    await renderRenewalSelection(ctx, config);
  });

  bot.callbackQuery(/^renew:confirm:(co_[A-Za-z0-9_-]{8,32})$/u, async (ctx) => {
    if (!ctx.services) return;
    const isAdmin = Boolean(
      ctx.from && typeof ctx.services?.isAdmin === 'function' && ctx.services.isAdmin(ctx.from.id)
    );
    let checkout;
    try {
      checkout = await ctx.services.purchaseCheckoutService.claim(ctx.match[1]!, ctx.from.id, {
        allowAdminOverride: isAdmin,
        expectedKind: 'renew_config',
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
    const config = checkout.configId
      ? isAdmin
        ? await ctx.services.configService.getConfigById(checkout.configId)
        : await ctx.services.configService.getOwnedConfigById(ctx.from.id, checkout.configId)
      : undefined;
    if (
      !config ||
      config.panelId !== checkout.panelId ||
      config.telegramId !== checkout.telegramId
    ) {
      await recordCheckoutFailed(ctx.services.purchaseCheckoutService, checkout.id);
      await ctx.answerCallbackQuery({ text: t(ctx, 'config_not_owned'), show_alert: true });
      return;
    }
    if (
      checkout.useNextPlan &&
      typeof ctx.services.translationService?.getSetting === 'function' &&
      !nextPlansEnabled(ctx.services.translationService)
    ) {
      await recordCheckoutFailed(ctx.services.purchaseCheckoutService, checkout.id);
      await ctx.answerCallbackQuery({
        text: t(ctx, 'button_action_failed'),
        show_alert: true,
      });
      return;
    }
    await ctx.answerCallbackQuery({ text: t(ctx, 'renewing') }).catch(() => undefined);
    await renderSubscriptionScreen(
      ctx,
      buildUserScreen({
        emoji: '⏳',
        title: t(ctx, 'renewal_processing_title'),
        subtitle: t(ctx, 'renewal_processing_subtitle'),
        primary: {
          label: t(ctx, 'renewal_selection_service_label'),
          value: formatTelegramConfigRef(config.configUsername, config.userLabel),
          inline: true,
        },
      }),
      new InlineKeyboard().text(t(ctx, 'operation_in_progress'), 'purchase:pending')
    );
    const remainingDaysBeforeRenewal = computeRemainingDaysBeforeExpiry(
      config.panelExpire,
      config.panelStatus
    );
    const resolvedPkg =
      typeof ctx.services.pricingService?.getPackageById === 'function'
        ? ctx.services.pricingService.getPackageById(checkout.packageId)
        : undefined;
    let result: {
      intentId?: string;
      configUsername: string;
      subUrl?: string;
      queuedAsNextPlan?: boolean;
      nextPlansCount?: number;
    };
    try {
      result = await ctx.services!.walletService.executePurchaseSaga({
        telegramId: checkout.telegramId,
        amount: checkout.amount,
        maxAmount: checkout.quotedAmount,
        type: 'renew_config',
        configUsername: config.configUsername,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
        panelId: checkout.panelId,
        serviceId: checkout.serviceId,
        packageId: checkout.packageId,
        packageName: checkout.packageName,
        checkoutId: checkout.id,
        ...(checkout.promoCode ? { promoCode: checkout.promoCode } : {}),
        ...(resolvedPkg?.rolloverQuota !== undefined
          ? { rolloverQuota: resolvedPkg.rolloverQuota }
          : {}),
        ...(resolvedPkg?.ipLimit !== undefined ? { ipLimit: resolvedPkg.ipLimit } : {}),
        ...(resolvedPkg?.speedLimitKbps !== undefined
          ? { speedLimitKbps: resolvedPkg.speedLimitKbps }
          : {}),
        ...(resolvedPkg?.dataLimitResetStrategy !== undefined
          ? { dataLimitResetStrategy: resolvedPkg.dataLimitResetStrategy }
          : {}),
        ...(checkout.useNextPlan ? { useNextPlan: true } : {}),
        allowAdminOverride: isAdmin,
      });
    } catch (err) {
      const isOutcomePending =
        err instanceof Error &&
        (err.name === 'PurchaseOutcomePendingError' ||
          (err as { code?: unknown }).code === 'PURCHASE_OUTCOME_PENDING');
      const isAdminActingForOther = isAdmin && config.telegramId !== ctx.from.id;
      if (!isOutcomePending) {
        if (!isAdminActingForOther) trackFunnelEvent('purchase_failed');
        await recordCheckoutFailed(ctx.services.purchaseCheckoutService, checkout.id);
        if (checkout.promoCode && !isAdminActingForOther) clearPendingPromo(ctx);
      }
      const failureMarkup = isAdminActingForOther
        ? backToKeyboard(ctx, `admin:user:subscriptions:${config.telegramId}:1`)
        : new InlineKeyboard()
            .text(t(ctx, 'menu_back'), callbackData('renew', 'open', config.id))
            .row()
            .text(t(ctx, 'menu_back_main'), 'nav:main');
      await renderScreen(
        ctx,
        buildUserEmptyState(
          isOutcomePending ? '⏳' : '⚠️',
          t(ctx, 'renewal_failed_title'),
          purchaseFailureMessage(ctx.services!.translationService, err, resolveContextLocale(ctx))
        ),
        { parse_mode: 'Markdown', reply_markup: failureMarkup }
      );
      return;
    }

    await recordCheckoutCompleted(ctx.services.purchaseCheckoutService, checkout.id);
    void ctx.services.reportGroupService
      ?.notifyRenewalOrAddon({
        telegramId: checkout.telegramId,
        configUsername: result.configUsername,
        kind: 'renew_config',
        packageName: checkout.packageName,
        amount: checkout.quotedAmount,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
        queuedAsNextPlan: Boolean(result.queuedAsNextPlan),
        source: 'telegram',
      })
      .catch(() => {});
    const isAdminActingForOtherSuccess = isAdmin && config.telegramId !== ctx.from.id;
    if (!isAdminActingForOtherSuccess) {
      trackFunnelEvent('purchase_confirm');
      if (checkout.promoCode) clearPendingPromo(ctx);
      if (ctx.session) {
        delete ctx.session.promoCheckoutContext;
        delete ctx.session.pendingTopupIntent;
      }
    }

    let updatedRemote: RebeccaUserDetail | undefined;
    if (typeof ctx.services.configService?.getRemoteConfigDetail === 'function') {
      try {
        updatedRemote = await ctx.services.configService.getRemoteConfigDetail(config);
      } catch {
        updatedRemote = undefined;
      }
    }
    let remainingBalance: number | undefined;
    try {
      const ws = ctx.services.walletService;
      if (typeof ws?.getAvailableBalance === 'function') {
        remainingBalance = await ws.getAvailableBalance(checkout.telegramId);
      }
    } catch {
      remainingBalance = undefined;
    }

    const successFields: Array<{ label: string; value: string }> = [
      {
        label: t(ctx, 'renewal_success_service_label'),
        value: formatTelegramConfigRef(result.configUsername, config.userLabel),
      },
      {
        label: t(ctx, 'renewal_success_package_label'),
        value: escapeTelegramMarkdown(
          localizedPackageName(ctx, checkout.packageId, checkout.packageName)
        ),
      },
    ];
    if (updatedRemote) {
      const updatedTraffic = calculateTraffic(updatedRemote, config);
      if (
        !updatedTraffic.isUnavailable &&
        !updatedTraffic.isUnlimited &&
        updatedTraffic.remainingBytes != null
      ) {
        successFields.push({
          label: t(ctx, 'renewal_success_new_quota_label'),
          value: `${localizedNumber(Number((updatedTraffic.remainingBytes / 1024 ** 3).toFixed(1)), ctx)} ${t(ctx, 'traffic_unit_gb')}`,
        });
      }
      if (updatedRemote.expire != null) {
        successFields.push({
          label: t(ctx, 'renewal_success_new_expiry_label'),
          value: formatExpiry(ctx, updatedRemote.expire),
        });
      }
    }
    if (remainingBalance !== undefined) {
      successFields.push({
        label: t(ctx, 'renewal_success_balance_label'),
        value: `${localizedNumber(remainingBalance, ctx)} ${t(ctx, 'currency_toman')}`,
      });
    }

    const grantedGifts =
      result.intentId &&
      typeof ctx.services.purchaseGiftService?.grantForCompletedPurchase === 'function'
        ? await ctx.services.purchaseGiftService
            .grantForCompletedPurchase({
              purchaseIntentId: result.intentId,
              telegramId: checkout.telegramId,
              kind: 'renew_config',
              packageId: checkout.packageId,
              categoryId: resolvedPkg?.categoryId ?? null,
              configUsername: result.configUsername,
              panelId: checkout.panelId,
              remainingDaysBeforeRenewal,
            })
            .catch(() => [])
        : [];
    const renewLocale = resolveContextLocale(ctx);
    for (const gift of grantedGifts) {
      const baseLabel = formatPurchaseGiftRewardLabel(
        {
          rewardType: gift.rewardType,
          rewardValue: gift.rewardValue,
          promoDiscountType: gift.promoDiscountType ?? null,
        },
        renewLocale
      );
      const codePart = gift.generatedPromoCode
        ? ` ${t(ctx, 'purchase_gift_promo_code_suffix', {
            code: sanitizeTelegramInlineCode(gift.generatedPromoCode),
          })}`
        : '';
      successFields.push({
        label: t(ctx, 'purchase_gift_awarded_label'),
        value: `${escapeTelegramMarkdown(baseLabel)}${codePart}`,
      });
    }

    if (isAdminActingForOtherSuccess && ctx.from) {
      if (typeof ctx.services.userService?.recordAdminAction === 'function') {
        await ctx.services.userService
          .recordAdminAction({
            actorTelegramId: ctx.from.id,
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
              source: 'telegram',
              billedFromUserWallet: true,
            },
          })
          .catch((auditErr) => {
            logger.warn(
              { err: auditErr, configId: config.id, adminId: ctx.from?.id },
              'Failed to record admin renewal audit log'
            );
          });
      }
      await sendAdminConfigRenewNotification(
        ctx.api,
        {
          userService: ctx.services.userService,
          translationService: ctx.services.translationService,
        },
        {
          telegramId: config.telegramId,
          configId: config.id,
          configUsername: config.configUsername,
          userLabel: config.userLabel ?? null,
          packageName: localizedPackageName(ctx, checkout.packageId, checkout.packageName),
          gbAmount: checkout.gbAmount,
          durationDays: checkout.durationDays,
          isCustom: checkout.packageId?.startsWith('custom_'),
          amount: checkout.quotedAmount,
          balanceAfter: remainingBalance,
        }
      );
    }

    const successMarkup =
      isAdmin && config.telegramId !== ctx.from.id
        ? backToKeyboard(ctx, `admin:user:subscriptions:${config.telegramId}:1`)
        : new InlineKeyboard()
            .text(t(ctx, 'subscription_view_detail'), callbackData('config', 'view', config.id))
            .row()
            .text(t(ctx, 'menu_back_main'), 'nav:main');
    await renderSubscriptionScreen(
      ctx,
      buildUserScreen({
        emoji: '✅',
        title: t(ctx, 'renewal_success_title'),
        subtitle: t(
          ctx,
          result.queuedAsNextPlan
            ? 'renewal_next_plan_success_subtitle'
            : 'renewal_success_subtitle'
        ),
        sections: [
          {
            bullet: '',
            fields: successFields,
          },
        ],
      }),
      successMarkup
    );
  });

  bot.callbackQuery(new RegExp(`^renew:custom:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    if (!customVolumeEnabled(ctx.services!.translationService)) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'custom_volume_unavailable'),
        show_alert: true,
      });
      return;
    }
    ctx.session.renewConfigId = config.id;
    await ctx.answerCallbackQuery();
    await ctx.conversation.enter('renewConfigConversation');
  });

  bot.callbackQuery(new RegExp(`^config:view:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'subscriptions_loading') });
    trackFunnelEvent('service_first_view');
    await showSubscriptionDetail(ctx, ctx.match[1]!, false);
  });

  // Backward-compatible alias for legacy `sub:detail:<id>` Rebecca webhook push buttons.
  bot.callbackQuery(new RegExp(`^sub:detail:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'subscriptions_loading') });
    await showSubscriptionDetail(ctx, ctx.match[1]!, false);
  });

  bot.callbackQuery(new RegExp(`^config:refresh:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery({ text: t(ctx, 'subscription_refreshing') });
    const card = await buildSubscriptionCard(ctx, config, true);
    await renderSubscriptionScreen(ctx, card.text, card.keyboard);
  });

  bot.callbackQuery(new RegExp(`^autorenew:(on|off):${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const enabled = ctx.match[1] === 'on';
    const config = await ownedConfig(ctx, ctx.match[2]!);
    if (!config) return;
    await ctx.answerCallbackQuery();

    if (!enabled) {
      delete ctx.session.pendingAutoRenew;
      await renderSubscriptionScreen(
        ctx,
        buildUserScreen({
          emoji: '♻️',
          title: t(ctx, 'auto_renew_disable_title'),
          subtitle: t(ctx, 'auto_renew_disable_subtitle'),
          primary: {
            label: t(ctx, 'renewal_selection_service_label'),
            value: formatTelegramConfigRef(config.configUsername, config.userLabel),
            inline: true,
          },
          footer: `⚠️ ${t(ctx, 'auto_renew_disable_consequence')}`,
        }),
        new InlineKeyboard()
          .text(t(ctx, 'user_confirm_button'), callbackData('autorenew', 'off_confirm', config.id))
          .row()
          .text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
      );
      return;
    }

    await renderAutoRenewSelection(ctx, config);
  });

  bot.callbackQuery(new RegExp(`^autorenew:custom:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    if (!customVolumeEnabled(ctx.services!.translationService)) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'custom_volume_unavailable'),
        show_alert: true,
      });
      return;
    }
    await ctx.answerCallbackQuery();
    ctx.session.pendingConfigId = config.id;
    await ctx.conversation.enter('autoRenewCustomConversation');
  });

  bot.callbackQuery(
    new RegExp(`^ar:p:${CONFIG_ID_CAPTURE}:(\\d+):([0-9a-f]{10})$`, 'u'),
    async (ctx) => {
      const config = await ownedConfig(ctx, ctx.match[1]!);
      if (!config) return;
      const packageIndex = Number(ctx.match[2]);
      const packages = ctx
        .services!.pricingService.getPackages(config.panelId, config.serviceId)
        .filter((item) => item.forRenewal !== false);
      const pkg =
        ctx.match[3] === packageCatalogToken(packages) && Number.isSafeInteger(packageIndex)
          ? packages[packageIndex]
          : undefined;
      if (!pkg) {
        await ctx.answerCallbackQuery({
          text: t(ctx, 'auto_renew_package_unavailable'),
          show_alert: true,
        });
        return;
      }
      const [userPolicy, liveUsdRate] = await Promise.all([
        safeGetEffectiveUserPolicy(ctx.services!.userGroupService, config.telegramId),
        pkg.priceCurrency === 'USDT' &&
        typeof ctx.services!.pricingService.getLiveUsdRate === 'function'
          ? ctx.services!.pricingService.getLiveUsdRate().catch(() => null)
          : Promise.resolve(null),
      ]);
      const priced = resolvePackagePolicyPricing(pkg, [], userPolicy, new Date(), {
        isRenewal: true,
        liveUsdRate,
        ...(typeof ctx.services!.pricingService.getCurrencyRoundingStep === 'function'
          ? { roundingStep: ctx.services!.pricingService.getCurrencyRoundingStep() }
          : {}),
        ...(typeof ctx.services!.pricingService.getCurrencyRateMaxAgeMs === 'function'
          ? { maxRateAgeMs: ctx.services!.pricingService.getCurrencyRateMaxAgeMs() }
          : {}),
      });
      if (priced.currencyUnavailable) {
        await ctx.answerCallbackQuery({
          text: t(ctx, 'currency_rate_unavailable'),
          show_alert: true,
        });
        return;
      }
      const effectiveAutoRenewPrice = priced.effectivePrice;
      ctx.session.pendingAutoRenew = {
        configId: config.id,
        packageId: pkg.id,
        price: effectiveAutoRenewPrice,
      };
      await ctx.answerCallbackQuery();
      await renderSubscriptionScreen(
        ctx,
        buildUserScreen({
          emoji: '♻️',
          title: t(ctx, 'auto_renew_review_title'),
          subtitle: t(ctx, 'auto_renew_review_subtitle'),
          primary: {
            label: t(ctx, 'auto_renew_charge_label'),
            value: `${localizedNumber(effectiveAutoRenewPrice, ctx)} ${t(ctx, 'currency_toman')}`,
            emphasizeValue: true,
          },
          sections: [
            {
              title: t(ctx, 'renewal_selection_service_label'),
              fields: [
                {
                  label: t(ctx, 'checkout_service_label'),
                  value: formatTelegramConfigRef(config.configUsername, config.userLabel),
                },
                {
                  label: t(ctx, 'renewal_success_package_label'),
                  value: escapeTelegramMarkdown(localizedPackageName(ctx, pkg.id, pkg.name)),
                },
              ],
            },
          ],
          footer: t(ctx, 'auto_renew_review_hint'),
        }),
        new InlineKeyboard()
          .text(t(ctx, 'user_confirm_button'), callbackData('autorenew', 'confirm', config.id))
          .row()
          .text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
      );
    }
  );

  bot.callbackQuery(new RegExp(`^autorenew:pkg:${CONFIG_ID_CAPTURE}:(\\d+)$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery({
      text: t(ctx, 'purchase_confirmation_expired'),
      show_alert: true,
    });
    await renderAutoRenewSelection(ctx, config);
  });

  bot.callbackQuery(new RegExp(`^autorenew:confirm:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    const pending = ctx.session.pendingAutoRenew;
    delete ctx.session.pendingAutoRenew;
    if (!pending || pending.configId !== config.id) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'button_action_failed'), show_alert: true });
      return;
    }
    const userPolicy = await safeGetEffectiveUserPolicy(
      ctx.services!.userGroupService,
      config.telegramId
    );
    const candidatePkg = ctx
      .services!.pricingService.getPackages(config.panelId, config.serviceId)
      .filter((item) => item.forRenewal !== false)
      .find((item) => item.id === pending.packageId);
    const liveUsdRate =
      candidatePkg?.priceCurrency === 'USDT' &&
      typeof ctx.services!.pricingService.getLiveUsdRate === 'function'
        ? await ctx.services!.pricingService.getLiveUsdRate().catch(() => null)
        : null;
    const candidatePriced = candidatePkg
      ? resolvePackagePolicyPricing(candidatePkg, [], userPolicy, new Date(), {
          isRenewal: true,
          liveUsdRate,
          ...(typeof ctx.services!.pricingService.getCurrencyRoundingStep === 'function'
            ? { roundingStep: ctx.services!.pricingService.getCurrencyRoundingStep() }
            : {}),
          ...(typeof ctx.services!.pricingService.getCurrencyRateMaxAgeMs === 'function'
            ? { maxRateAgeMs: ctx.services!.pricingService.getCurrencyRateMaxAgeMs() }
            : {}),
        })
      : null;
    const pkg =
      candidatePkg &&
      candidatePriced &&
      !candidatePriced.currencyUnavailable &&
      candidatePriced.effectivePrice === pending.price
        ? candidatePkg
        : undefined;
    if (!pkg) {
      await ctx.answerCallbackQuery({
        text: t(ctx, 'auto_renew_package_unavailable'),
        show_alert: true,
      });
      return;
    }
    if (!acquireUserActionCooldown(ctx.from.id, `autorenew:${config.id}`, 1_000)) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
      return;
    }
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
    await ctx.services!.configService.setAutoRenew(
      config.telegramId,
      config.id,
      true,
      pkg.id,
      pending.price
    );
    await renderSubscriptionScreen(
      ctx,
      buildUserScreen({
        emoji: '✅',
        title: t(ctx, 'auto_renew_enabled_title'),
        subtitle: t(ctx, 'auto_renew_enabled_subtitle'),
        primary: {
          label: t(ctx, 'renewal_selection_service_label'),
          value: formatTelegramConfigRef(config.configUsername, config.userLabel),
          inline: true,
        },
      }),
      new InlineKeyboard().text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
    );
  });

  bot.callbackQuery(
    new RegExp(`^autorenew:off_confirm:${CONFIG_ID_CAPTURE}$`, 'u'),
    async (ctx) => {
      const config = await ownedConfig(ctx, ctx.match[1]!);
      if (!config) return;
      if (!acquireUserActionCooldown(ctx.from.id, `autorenew:${config.id}`, 1_000)) {
        await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
        return;
      }
      await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
      await ctx.services!.configService.setAutoRenew(config.telegramId, config.id, false);
      await renderSubscriptionScreen(
        ctx,
        buildUserScreen({
          emoji: '✅',
          title: t(ctx, 'auto_renew_disabled_title'),
          subtitle: t(ctx, 'auto_renew_disabled_subtitle'),
          primary: {
            label: t(ctx, 'renewal_selection_service_label'),
            value: formatTelegramConfigRef(config.configUsername, config.userLabel),
            inline: true,
          },
        }),
        new InlineKeyboard().text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
      );
    }
  );

  bot.callbackQuery(new RegExp(`^config:set:(on|off):${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const enabled = ctx.match[1] === 'on';
    const config = await ownedConfig(ctx, ctx.match[2]!);
    if (!config) return;
    if (!acquireUserActionCooldown(ctx.from.id, `config-status:${config.id}`, 3_000)) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress'), show_alert: true });
      return;
    }
    const isAdminActor = Boolean(
      ctx.from &&
      typeof ctx.services?.isAdmin === 'function' &&
      ctx.services.isAdmin(ctx.from.id) &&
      (config.telegramId !== ctx.from.id || ctx.session?.adminLastContext === 'admin')
    );
    const actor: ConfigStatusActor = isAdminActor ? 'admin' : 'user';
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
    try {
      if (enabled) {
        await ctx.services!.configService.enableConfig(config.configUsername, config.panelId, {
          actor,
        });
      } else {
        await ctx.services!.configService.disableConfig(config.configUsername, config.panelId, {
          actor,
        });
      }
      const card = await buildSubscriptionCard(ctx, config, true);
      await renderSubscriptionScreen(ctx, card.text, card.keyboard);
    } catch (err) {
      let message: string;
      if (err instanceof ConfigSuspendedByAdminError) {
        message =
          err.reason === 'void_receipt'
            ? t(ctx, 'config_enable_suspended_void_receipt')
            : err.reason === 'negative_balance'
              ? t(ctx, 'config_enable_suspended_negative_balance')
              : t(ctx, 'config_enable_suspended_by_admin');
      } else if (err instanceof RebeccaOriginDownError) {
        message = t(ctx, 'config_action_panel_down');
      } else {
        message = t(ctx, 'config_action_failed');
      }
      await renderSubscriptionScreen(
        ctx,
        buildUserEmptyState('⚠️', t(ctx, 'subscription_status_label'), message),
        new InlineKeyboard().text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
      );
    }
  });

  // Old toggle callbacks did not encode intent. A stale click could therefore
  // undo a newer state, so refresh the current detail card without mutating it.
  bot.callbackQuery(new RegExp(`^config:toggle:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    await ctx.answerCallbackQuery({ text: t(ctx, 'button_refreshed') });
    await showSubscriptionDetail(ctx, ctx.match[1]!, false);
  });

  bot.callbackQuery(new RegExp(`^config:revoke_prompt:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery();
    await renderSubscriptionScreen(
      ctx,
      buildUserScreen({
        emoji: '🔄',
        title: t(ctx, 'subscription_revoke_title'),
        subtitle: t(ctx, 'subscription_revoke_subtitle'),
        primary: {
          label: t(ctx, 'renewal_selection_service_label'),
          value: formatTelegramConfigRef(config.configUsername, config.userLabel),
          inline: true,
        },
        footer: `⚠️ ${t(ctx, 'subscription_revoke_consequence')}`,
      }),
      new InlineKeyboard()
        .text(t(ctx, 'user_confirm_button'), callbackData('config', 'revoke_confirm', config.id))
        .row()
        .text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
    );
  });

  bot.callbackQuery(
    new RegExp(`^config:revoke_confirm:${CONFIG_ID_CAPTURE}$`, 'u'),
    async (ctx) => {
      const config = await ownedConfig(ctx, ctx.match[1]!);
      if (!config) return;
      if (!acquireUserActionCooldown(ctx.from.id, `revoke:${config.id}`, 5_000)) {
        await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress'), show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
      try {
        const url = await ctx.services!.configService.revokeSubscription(
          config.configUsername,
          config.panelId
        );
        await renderSubscriptionScreen(
          ctx,
          buildUserScreen({
            emoji: '✅',
            title: t(ctx, 'subscription_revoke_success_title'),
            subtitle: t(ctx, 'subscription_revoke_success_subtitle'),
            primary: {
              emoji: '🔗',
              label: t(ctx, 'subscription_link_label'),
              value: formatSubscriptionLink(url, t(ctx, 'subscription_link_unavailable')),
            },
            sections: [
              {
                title: t(ctx, 'renewal_selection_service_label'),
                fields: [
                  {
                    label: t(ctx, 'checkout_service_label'),
                    value: formatTelegramConfigRef(config.configUsername, config.userLabel),
                  },
                ],
              },
            ],
          }),
          new InlineKeyboard(),
          'artifact'
        );
        const isAdminActingForOther = config.telegramId !== ctx.from.id;
        await ctx.reply(t(ctx, 'navigation_continue_hint'), {
          reply_markup: isAdminActingForOther
            ? backToKeyboard(ctx, `admin:user:subscriptions:${config.telegramId}:1`)
            : new InlineKeyboard()
                .text(
                  t(ctx, 'menu_my_configs'),
                  `subs:page:${ctx.session.subscriptionListPage ?? 1}`
                )
                .row()
                .text(t(ctx, 'menu_back_main'), 'nav:main'),
        });
      } catch (err) {
        const message =
          err instanceof RebeccaOriginDownError
            ? t(ctx, 'config_action_panel_down')
            : t(ctx, 'config_action_failed');
        const isAdminActingForOther = config.telegramId !== ctx.from.id;
        await renderSubscriptionScreen(
          ctx,
          buildUserEmptyState('⚠️', t(ctx, 'subscription_revoke_title'), message),
          isAdminActingForOther
            ? backToKeyboard(ctx, `admin:user:subscriptions:${config.telegramId}:1`)
            : backKeyboard(ctx)
        );
      }
    }
  );

  bot.callbackQuery(new RegExp(`^config:delete_prompt:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
    const quote = await ctx.services!.refundService.quote(config.telegramId, config.id);
    const keyboard = new InlineKeyboard();
    if (quote.eligible) {
      keyboard
        .text(
          t(ctx, 'config_delete_refund_confirm_button', {
            amount: localizedNumber(quote.refundAmount, ctx),
          }),
          callbackData('config', 'refund_confirm', config.id)
        )
        .row();
    }
    keyboard
      .text(
        t(ctx, 'config_delete_without_refund_button'),
        callbackData('config', 'delete_confirm', config.id)
      )
      .row()
      .text(t(ctx, 'menu_back'), callbackData('config', 'refresh', config.id));

    await renderSubscriptionScreen(ctx, buildDeleteReviewScreen(ctx, config, quote), keyboard);
  });

  bot.callbackQuery(
    new RegExp(`^config:refund_confirm:${CONFIG_ID_CAPTURE}$`, 'u'),
    async (ctx) => {
      const config = await ownedConfig(ctx, ctx.match[1]!);
      if (!config) return;
      if (!acquireUserActionCooldown(ctx.from.id, `config-refund:${config.id}`, 3_000)) {
        await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
        return;
      }
      await ctx
        .answerCallbackQuery({ text: t(ctx, 'operation_in_progress') })
        .catch(() => undefined);
      const refundBackMarkup =
        config.telegramId !== ctx.from.id
          ? backToKeyboard(ctx, `admin:user:subscriptions:${config.telegramId}:1`)
          : backKeyboard(ctx, 'main');
      try {
        const result = await ctx.services!.refundService.executeDeleteWithRefund(
          config.telegramId,
          config.id
        );
        if (!result.eligible) {
          await renderSubscriptionScreen(
            ctx,
            buildUserScreen({
              emoji: '⚠️',
              title: t(ctx, 'config_delete_review_title'),
              subtitle: t(ctx, 'config_delete_no_refund_subtitle'),
              primary: {
                emoji: '⚠️',
                label: t(ctx, 'config_delete_eligibility_label'),
                value: t(ctx, `refund_reason_${result.reason}`),
              },
            }),
            refundBackMarkup
          );
          return;
        }
        await renderSubscriptionScreen(
          ctx,
          buildDeleteResultScreen(
            ctx,
            result.configUsername,
            result.refundAmount,
            true,
            config.userLabel
          ),
          refundBackMarkup
        );
      } catch (err) {
        await renderSubscriptionScreen(
          ctx,
          buildUserEmptyState(
            err instanceof RefundOutcomePendingError ? '⏳' : '⚠️',
            t(ctx, 'config_delete_review_title'),
            t(
              ctx,
              err instanceof RefundOutcomePendingError
                ? 'config_refund_pending'
                : 'config_refund_failed'
            )
          ),
          refundBackMarkup
        );
      }
    }
  );

  bot.callbackQuery(
    new RegExp(`^config:delete_confirm:${CONFIG_ID_CAPTURE}$`, 'u'),
    async (ctx) => {
      const config = await ownedConfig(ctx, ctx.match[1]!);
      if (!config) return;
      if (!acquireUserActionCooldown(ctx.from.id, `config-delete:${config.id}`, 3_000)) {
        await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
        return;
      }
      await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
      const deleteBackMarkup =
        config.telegramId !== ctx.from.id
          ? backToKeyboard(ctx, `admin:user:subscriptions:${config.telegramId}:1`)
          : backKeyboard(ctx, 'main');
      try {
        const deleted = await ctx.services!.configService.deleteConfigCompletely(
          config.configUsername,
          config.panelId
        );
        await renderSubscriptionScreen(
          ctx,
          deleted
            ? buildDeleteResultScreen(
                ctx,
                config.configUsername,
                undefined,
                false,
                config.userLabel
              )
            : buildUserEmptyState(
                '⚠️',
                t(ctx, 'config_delete_review_title'),
                tm(
                  ctx,
                  'config_delete_not_found',
                  { username: sanitizeTelegramInlineCode(config.configUsername) },
                  ['username']
                )
              ),
          deleteBackMarkup
        );
      } catch {
        await renderSubscriptionScreen(
          ctx,
          buildUserEmptyState(
            '⚠️',
            t(ctx, 'config_delete_review_title'),
            t(ctx, 'config_action_failed')
          ),
          deleteBackMarkup
        );
      }
    }
  );

  bot.callbackQuery(new RegExp(`^config:next_plan:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery();
    await renderSubscriptionScreen(
      ctx,
      buildUserScreen({
        emoji: '⚡',
        title: t(ctx, 'subscription_activate_next_plan_title'),
        subtitle: t(ctx, 'subscription_activate_next_plan_subtitle'),
        primary: {
          label: t(ctx, 'renewal_selection_service_label'),
          value: formatTelegramConfigRef(config.configUsername, config.userLabel),
          inline: true,
        },
        footer: `⚠️ ${t(ctx, 'subscription_activate_next_plan_consequence')}`,
      }),
      new InlineKeyboard()
        .text(t(ctx, 'user_confirm_button'), callbackData('config', 'next_plan_ok', config.id))
        .row()
        .text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
    );
  });

  bot.callbackQuery(new RegExp(`^config:next_plan_ok:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    if (!acquireUserActionCooldown(ctx.from.id, `next-plan:${config.id}`, 3_000)) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress'), show_alert: true });
      return;
    }
    try {
      await ctx.services!.configService.activateNextPlan(config.configUsername, config.panelId, {
        actor: 'user',
      });
      await ctx.answerCallbackQuery({ text: t(ctx, 'subscription_activate_next_plan_success') });
      const card = await buildSubscriptionCard(ctx, config, true);
      await renderSubscriptionScreen(ctx, card.text, card.keyboard);
    } catch (err) {
      let msg: string;
      if (err instanceof ConfigSuspendedByAdminError) {
        msg =
          err.reason === 'void_receipt'
            ? t(ctx, 'config_enable_suspended_void_receipt')
            : err.reason === 'negative_balance'
              ? t(ctx, 'config_enable_suspended_negative_balance')
              : t(ctx, 'config_enable_suspended_by_admin');
      } else if (err instanceof Error && err.message === 'NO_NEXT_PLAN_QUEUED') {
        msg = t(ctx, 'subscription_no_next_plan_queued');
      } else if (err instanceof Error && err.message === 'CONFIG_HAS_ACTIVE_INTENTS') {
        msg = t(ctx, 'operation_in_progress');
      } else if (err instanceof RebeccaOriginDownError) {
        msg = t(ctx, 'config_action_panel_down');
      } else {
        msg = t(ctx, 'config_action_failed');
      }
      await ctx.answerCallbackQuery({ text: msg, show_alert: true }).catch(() => undefined);
    }
  });

  // Add-ons: Extra GB & Extra Days without resetting current usage
  bot.callbackQuery(new RegExp(`^addon:(gb|days):${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const addonAxis = ctx.match[1] as 'gb' | 'days';
    const config = await ownedConfig(ctx, ctx.match[2]!);
    if (!config || !ctx.services) return;
    const kind: 'extra_gb' | 'extra_days' = addonAxis === 'gb' ? 'extra_gb' : 'extra_days';
    const addonCfg = ctx.services.pricingService.getAddonConfig();
    const userPolicy = await safeGetEffectiveUserPolicy(
      ctx.services.userGroupService,
      config.telegramId
    );
    const enabled = kind === 'extra_gb' ? addonCfg.extraGb.enabled : addonCfg.extraDays.enabled;
    const minVal = kind === 'extra_gb' ? addonCfg.extraGb.minGb : addonCfg.extraDays.minDays;
    const maxVal = kind === 'extra_gb' ? addonCfg.extraGb.maxGb : addonCfg.extraDays.maxDays;
    const baseUnitRate =
      kind === 'extra_gb' ? addonCfg.extraGb.pricePerGb : addonCfg.extraDays.pricePerDay;
    const unitRate = applyGroupDiscount(baseUnitRate, userPolicy.discountPercent).finalAmount;

    const status = config.panelStatus ?? 'active';
    const nowSec = Math.floor(Date.now() / 1000);
    const isEffectivelyExpired =
      status === 'expired' ||
      (typeof config.panelExpire === 'number' &&
        config.panelExpire > 0 &&
        config.panelExpire <= nowSec);
    const hasFiniteOnHold =
      status === 'on_hold' &&
      typeof config.panelOnHoldExpireDuration === 'number' &&
      config.panelOnHoldExpireDuration > 0;
    const hasFiniteExpire =
      status !== 'on_hold' && typeof config.panelExpire === 'number' && config.panelExpire > 0;
    const eligible =
      enabled &&
      status !== 'disabled' &&
      status !== 'deleted' &&
      (kind === 'extra_gb'
        ? !isEffectivelyExpired && Boolean(config.panelDataLimit && config.panelDataLimit > 0)
        : hasFiniteOnHold || hasFiniteExpire);
    if (!eligible) {
      await ctx.answerCallbackQuery({ text: t(ctx, 'addon_not_eligible'), show_alert: true });
      return;
    }

    await ctx.answerCallbackQuery();
    const rawPresets = kind === 'extra_gb' ? [5, 10, 20, 50, 100] : [7, 15, 30, 60, 90];
    const presets = rawPresets.filter((v) => v >= minVal && v <= maxVal);
    if (presets.length === 0) presets.push(minVal);
    const unit = kind === 'extra_gb' ? t(ctx, 'traffic_unit_gb') : t(ctx, 'days_unit');
    const currency = t(ctx, 'currency_toman');
    const kb = new InlineKeyboard();
    for (const qty of presets) {
      const price = applyGroupDiscount(qty * baseUnitRate, userPolicy.discountPercent).finalAmount;
      kb.text(
        `+${localizedNumber(qty, ctx)} ${unit} · ${localizedNumber(price, ctx)} ${currency}`,
        callbackData('addon', 'pick', addonAxis, config.id, qty)
      ).row();
    }
    kb.text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id));

    await renderSubscriptionScreen(
      ctx,
      buildUserScreen({
        emoji: kind === 'extra_gb' ? '➕' : '📅',
        title: t(ctx, kind === 'extra_gb' ? 'addon_extra_gb_title' : 'addon_extra_days_title'),
        subtitle: t(
          ctx,
          kind === 'extra_gb' ? 'addon_extra_gb_subtitle' : 'addon_extra_days_subtitle'
        ),
        primary: {
          label: t(ctx, 'renewal_selection_service_label'),
          value: formatTelegramConfigRef(config.configUsername, config.userLabel),
          inline: true,
        },
        sections: [
          {
            title: t(ctx, 'addon_unit_rate_label'),
            fields: [
              {
                label: t(ctx, 'addon_unit_rate_label'),
                value: `${localizedNumber(unitRate, ctx)} ${currency} / ${unit}`,
              },
            ],
          },
        ],
      }),
      kb
    );
  });

  bot.callbackQuery(
    new RegExp(`^addon:pick:(gb|days):${CONFIG_ID_CAPTURE}:(\\d{1,5})$`, 'u'),
    async (ctx) => {
      const addonAxis = ctx.match[1] as 'gb' | 'days';
      const config = await ownedConfig(ctx, ctx.match[2]!);
      if (!config || !ctx.services) return;
      const qty = Number(ctx.match[3]);
      const kind: 'extra_gb' | 'extra_days' = addonAxis === 'gb' ? 'extra_gb' : 'extra_days';
      const userPolicy = await safeGetEffectiveUserPolicy(
        ctx.services.userGroupService,
        config.telegramId
      );
      let quote;
      try {
        quote = ctx.services.pricingService.getAddonQuote(kind, qty, userPolicy);
      } catch {
        await ctx.answerCallbackQuery({ text: t(ctx, 'addon_not_eligible'), show_alert: true });
        return;
      }
      const balance = await ctx.services.walletService.getAvailableBalance(config.telegramId);
      const shortfall = computePurchaseShortfall(quote.finalPrice, balance, userPolicy.creditLimit);
      if (shortfall > 0) {
        await ctx.answerCallbackQuery({ text: t(ctx, 'insufficient_balance'), show_alert: true });
        await renderSubscriptionScreen(
          ctx,
          buildUnifiedInsufficientBalanceScreen(ctx, {
            packagePrice: quote.finalPrice,
            balance,
            creditLimit: userPolicy.creditLimit,
            includePromoHint: false,
          }),
          buildInsufficientBalanceKeyboard(ctx, {
            backLabelKey: 'menu_back',
            backCallback: callbackData('addon', addonAxis, config.id),
          })
        );
        return;
      }
      const unit = kind === 'extra_gb' ? t(ctx, 'traffic_unit_gb') : t(ctx, 'days_unit');
      const currency = t(ctx, 'currency_toman');
      const checkout = await ctx.services.purchaseCheckoutService.create({
        telegramId: config.telegramId,
        kind,
        configId: config.id,
        panelId: config.panelId,
        serviceId: config.serviceId,
        pkg: {
          id: kind === 'extra_gb' ? `addon_gb_${qty}` : `addon_days_${qty}`,
          name: `+${qty} ${kind === 'extra_gb' ? 'GB' : 'Days'}`,
          gbAmount: kind === 'extra_gb' ? qty : 0,
          durationDays: kind === 'extra_days' ? qty : 0,
          price: quote.finalPrice,
          panelId: config.panelId,
          serviceId: config.serviceId,
        },
        quotedAmount: quote.finalPrice,
      });
      await ctx.answerCallbackQuery();
      await renderSubscriptionScreen(
        ctx,
        buildUserScreen({
          emoji: kind === 'extra_gb' ? '➕' : '📅',
          title: t(ctx, 'addon_confirm_title'),
          subtitle: t(
            ctx,
            kind === 'extra_gb' ? 'addon_extra_gb_subtitle' : 'addon_extra_days_subtitle'
          ),
          primary: {
            label: t(ctx, 'renewal_selection_service_label'),
            value: formatTelegramConfigRef(config.configUsername, config.userLabel),
            inline: true,
          },
          sections: [
            {
              title: t(ctx, 'checkout_package_section'),
              fields: [
                {
                  label: t(
                    ctx,
                    kind === 'extra_gb' ? 'checkout_traffic_label' : 'checkout_duration_label'
                  ),
                  value: `+${localizedNumber(qty, ctx)} ${unit}`,
                },
                {
                  label: t(ctx, 'checkout_effective_price_label'),
                  value: `*${localizedNumber(quote.finalPrice, ctx)}* ${currency}`,
                },
              ],
            },
          ],
        }),
        new InlineKeyboard()
          .text(t(ctx, 'addon_confirm_button'), `addon:confirm:${checkout.id}`)
          .row()
          .text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
      );
    }
  );

  bot.callbackQuery(/^addon:confirm:(co_[A-Za-z0-9_-]{8,32})$/u, async (ctx) => {
    if (!ctx.services) return;
    const isAdmin = typeof ctx.services.isAdmin === 'function' && ctx.services.isAdmin(ctx.from.id);
    let checkout;
    try {
      checkout = await ctx.services.purchaseCheckoutService.claim(ctx.match[1]!, ctx.from.id, {
        allowAdminOverride: isAdmin,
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
    if (checkout.kind !== 'extra_gb' && checkout.kind !== 'extra_days') {
      await recordCheckoutFailed(ctx.services.purchaseCheckoutService, checkout.id);
      await ctx.answerCallbackQuery({ text: t(ctx, 'button_action_failed'), show_alert: true });
      return;
    }
    const addonStillEnabled =
      checkout.kind === 'extra_gb'
        ? addonExtraGbEnabled(ctx.services.translationService)
        : addonExtraDaysEnabled(ctx.services.translationService);
    if (!addonStillEnabled) {
      await recordCheckoutFailed(ctx.services.purchaseCheckoutService, checkout.id);
      await ctx.answerCallbackQuery({ text: t(ctx, 'addon_not_eligible'), show_alert: true });
      return;
    }
    const config = checkout.configId
      ? isAdmin
        ? await ctx.services.configService.getConfigById(checkout.configId)
        : await ctx.services.configService.getOwnedConfigById(ctx.from.id, checkout.configId)
      : undefined;
    if (
      !config ||
      config.panelId !== checkout.panelId ||
      config.telegramId !== checkout.telegramId
    ) {
      await recordCheckoutFailed(ctx.services.purchaseCheckoutService, checkout.id);
      await ctx.answerCallbackQuery({ text: t(ctx, 'config_not_owned'), show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => undefined);
    try {
      await ctx.services.walletService.executePurchaseSaga({
        telegramId: checkout.telegramId,
        amount: checkout.amount,
        maxAmount: checkout.quotedAmount,
        type: checkout.kind,
        configUsername: config.configUsername,
        gbAmount: checkout.gbAmount,
        durationDays: checkout.durationDays,
        panelId: checkout.panelId,
        serviceId: checkout.serviceId,
        packageId: checkout.packageId,
        packageName: checkout.packageName,
        checkoutId: checkout.id,
        ...(checkout.promoCode ? { promoCode: checkout.promoCode } : {}),
        ...(isAdmin ? { allowAdminOverride: true } : {}),
      });
      await recordCheckoutCompleted(ctx.services.purchaseCheckoutService, checkout.id);
      void ctx.services.reportGroupService
        ?.notifyRenewalOrAddon({
          telegramId: checkout.telegramId,
          configUsername: config.configUsername,
          kind: checkout.kind,
          packageName: checkout.packageName,
          amount: checkout.quotedAmount,
          gbAmount: checkout.gbAmount,
          durationDays: checkout.durationDays,
          source: 'telegram',
        })
        .catch(() => {});
      await renderSubscriptionScreen(
        ctx,
        buildUserScreen({
          emoji: '✅',
          title: t(ctx, 'addon_success_title'),
          subtitle: t(
            ctx,
            checkout.kind === 'extra_gb'
              ? 'addon_extra_gb_success_subtitle'
              : 'addon_extra_days_success_subtitle'
          ),
          primary: {
            label: t(ctx, 'renewal_selection_service_label'),
            value: formatTelegramConfigRef(config.configUsername, config.userLabel),
            inline: true,
          },
        }),
        new InlineKeyboard()
          .text(t(ctx, 'subscription_view_detail'), callbackData('config', 'view', config.id))
          .row()
          .text(t(ctx, 'menu_back_main'), 'nav:main')
      );
    } catch (err) {
      const isOutcomePending =
        err instanceof Error &&
        (err.name === 'PurchaseOutcomePendingError' ||
          (err as { code?: unknown }).code === 'PURCHASE_OUTCOME_PENDING');
      if (!isOutcomePending) {
        await recordCheckoutFailed(ctx.services.purchaseCheckoutService, checkout.id);
      }
      await renderSubscriptionScreen(
        ctx,
        buildUserEmptyState(
          isOutcomePending ? '⏳' : '⚠️',
          t(ctx, 'addon_confirm_title'),
          purchaseFailureMessage(ctx.services.translationService, err, resolveContextLocale(ctx))
        ),
        new InlineKeyboard().text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
      );
    }
  });

  bot.callbackQuery(new RegExp(`^config:transfer:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    ctx.session.transferConfigId = config.id;
    ctx.session.transferConfigOwnerTelegramId = config.telegramId;
    await ctx.answerCallbackQuery();
    await ctx.conversation.enter('transferConfigConversation');
  });

  bot.callbackQuery(new RegExp(`^config:label:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    ctx.session.labelConfigId = config.id;
    await ctx.answerCallbackQuery();
    await ctx.conversation.enter('editConfigLabelConversation');
  });

  bot.callbackQuery(new RegExp(`^config:links:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
    const isFa = resolveContextLocale(ctx) === 'fa';
    try {
      const [remote, ipsRes, usageRes] = await Promise.all([
        ctx.services!.configService.getRemoteConfigDetail(config),
        typeof ctx.services!.configService.getRemoteConfigOnlineIps === 'function'
          ? ctx.services!.configService.getRemoteConfigOnlineIps(config).catch(() => ({ ips: [] }))
          : Promise.resolve({ ips: [] as string[] }),
        typeof ctx.services!.configService.getRemoteConfigUsage === 'function'
          ? ctx.services!.configService.getRemoteConfigUsage(config).catch(() => null)
          : Promise.resolve(null),
      ]);
      const nodeUsageRows = Array.isArray(usageRes?.usages)
        ? usageRes.usages
            .filter((u) => Number(u.used_traffic ?? 0) > 0)
            .sort((a, b) => Number(b.used_traffic ?? 0) - Number(a.used_traffic ?? 0))
            .slice(0, 12)
        : [];
      const nodeUsageBodyHtml = nodeUsageRows
        .map((u) => {
          const bytes = Number(u.used_traffic ?? 0);
          const locale = isFa ? 'fa' : 'en';
          const formattedTraffic = formatPanelBytes(bytes, locale);
          const safeNode = escapeTelegramHtml(u.node_name || 'Master');
          const safeTraffic = escapeTelegramHtml(formattedTraffic);
          if (isFa) {
            return `• ${bidiAuto(`<b>${safeNode}</b>`)}\u200f: \u200f${bidiRtl(safeTraffic)}`;
          }
          return `• <b>${safeNode}</b>: <code>${safeTraffic}</code>`;
        })
        .join('\n');
      const allOnlineIps = Array.isArray(ipsRes?.ips) ? ipsRes.ips : [];
      const MAX_INLINE_IPS = 10;
      const visibleIps = allOnlineIps.slice(0, MAX_INLINE_IPS);
      const hiddenIpCount = allOnlineIps.length - visibleIps.length;
      const onlineIpsHtml =
        visibleIps.length > 0
          ? `${visibleIps.map((ip) => `<code>${escapeTelegramHtml(ip)}</code>`).join(' · ')}${
              hiddenIpCount > 0
                ? `\n<i>${escapeTelegramHtml(
                    isFa
                      ? `+ ${localizedNumber(hiddenIpCount, ctx)} آی‌پی دیگر`
                      : `+ ${localizedNumber(hiddenIpCount, ctx)} more IPs`
                  )}</i>`
                : ''
            }`
          : isFa
            ? 'در حال حاضر هیچ اتصال فعالی ثبت نشده است.'
            : 'No active connections right now.';

      const links = Array.isArray(remote.links)
        ? remote.links.filter((l): l is string => typeof l === 'string' && l.trim().includes('://'))
        : [];

      // Dynamically budget direct links so the final HTML screen ALWAYS fits well inside
      // Telegram's 4,096-character limit (long XHTTP/Reality URLs can be 700-1000+ chars each).
      const MAX_LINKS_HTML_BUDGET = 2_400;
      const renderedLinkChunks: string[] = [];
      let usedLinkChars = 0;
      for (const [idx, link] of links.entries()) {
        const proto = link.split('://')[0]?.toUpperCase() || 'LINK';
        const header = isFa
          ? `${localizedNumber(idx + 1, ctx)}.\u200f ${bidiLtr(`<b>${escapeTelegramHtml(proto)}</b>`)}`
          : `${localizedNumber(idx + 1, ctx)}. <b>${escapeTelegramHtml(proto)}</b>`;
        const chunk = `${header}\n<code>${escapeTelegramHtml(link)}</code>`;
        const nextLen = usedLinkChars + (renderedLinkChunks.length > 0 ? 2 : 0) + chunk.length;
        if (nextLen > MAX_LINKS_HTML_BUDGET) {
          break;
        }
        renderedLinkChunks.push(chunk);
        usedLinkChars = nextLen;
      }
      const hiddenLinksCount = links.length - renderedLinkChunks.length;
      const linksBodyHtml =
        renderedLinkChunks.length > 0
          ? renderedLinkChunks.join('\n\n') +
            (hiddenLinksCount > 0
              ? `\n\n<i>${escapeTelegramHtml(
                  isFa
                    ? `+ ${localizedNumber(hiddenLinksCount, ctx)} لینک دیگر در فایل .txt`
                    : `+ ${localizedNumber(hiddenLinksCount, ctx)} more links in .txt file`
                )}</i>`
              : '')
          : links.length > 0
            ? `<i>${escapeTelegramHtml(
                isFa
                  ? `${localizedNumber(links.length, ctx)} لینک مستقیم آماده دریافت در فایل .txt است.`
                  : `${localizedNumber(links.length, ctx)} direct links available in the .txt file.`
              )}</i>`
            : '';

      const hasExportableLinks = links.length > 0 || Boolean(remote.subscription_url);
      const htmlScreen = buildRichHtmlScreen({
        emoji: '🔗',
        title: isFa ? 'لینک‌های مستقیم و اتصالات زنده' : 'Direct Links & Live Connections',
        subtitle: config.configUsername,
        direction: isFa ? 'rtl' : 'ltr',
        primary: {
          emoji: '🌐',
          label: isFa ? 'آی‌پی‌های آنلاین متصل' : 'Online Connected IPs',
          value: onlineIpsHtml,
          rawHtmlValue: true,
        },
        sections: [
          ...(nodeUsageRows.length > 0
            ? [
                {
                  emoji: '📊',
                  title: isFa
                    ? `مصرف به تفکیک هر نود (${localizedNumber(nodeUsageRows.length, ctx)})`
                    : `Per-Node Traffic (${localizedNumber(nodeUsageRows.length, ctx)})`,
                  expandable: nodeUsageRows.length > 4,
                  bodyHtml: nodeUsageBodyHtml,
                },
              ]
            : []),
          ...(links.length > 0
            ? [
                {
                  emoji: '📡',
                  title: isFa
                    ? `لینک‌های تفکیکی پروتکل (${localizedNumber(links.length, ctx)})`
                    : `Protocol Direct Links (${localizedNumber(links.length, ctx)})`,
                  expandable: true,
                  bodyHtml: linksBodyHtml,
                },
              ]
            : []),
        ],
        footer: hasExportableLinks
          ? isFa
            ? 'برای دریافت کامل لینک‌ها در یک فایل متنی، دکمه دانلود فایل را بزنید.'
            : 'Tap Download .txt to receive all direct links as a text file.'
          : undefined,
      });

      const kb = new InlineKeyboard();
      if (hasExportableLinks) {
        kb.text(
          isFa ? '📄 دانلود فایل کانفیگ (.txt)' : '📄 Download Configs (.txt)',
          callbackData('config', 'links_txt', config.id)
        ).row();
      }
      kb.text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id));
      await renderScreen(ctx, htmlScreen, { parse_mode: 'HTML', reply_markup: kb });
    } catch (err) {
      logger.warn(
        { err, configId: config.id, configUsername: config.configUsername },
        'Failed to render direct links and online IPs screen'
      );
      const errMessage =
        err instanceof RebeccaOriginDownError
          ? t(ctx, 'config_action_panel_down')
          : isFa
            ? 'دریافت لینک‌ها و اتصالات زنده با خطا مواجه شد. لطفاً دوباره تلاش کنید.'
            : 'Failed to load direct links and live connections. Please try again.';
      await renderSubscriptionScreen(
        ctx,
        buildUserEmptyState(
          '⚠️',
          isFa ? 'لینک‌های مستقیم و اتصالات زنده' : 'Direct Links & Live Connections',
          errMessage
        ),
        backToKeyboard(ctx, callbackData('config', 'view', config.id))
      );
    }
  });

  bot.callbackQuery(new RegExp(`^config:links_txt:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') });
    const isFa = resolveContextLocale(ctx) === 'fa';
    try {
      const remote = await ctx.services!.configService.getRemoteConfigDetail(config);
      const links = Array.isArray(remote.links)
        ? remote.links.filter((l): l is string => typeof l === 'string' && l.trim().includes('://'))
        : [];
      const content = [
        ...(remote.subscription_url ? [`# Subscription: ${remote.subscription_url}`, ''] : []),
        ...links,
      ].join('\n');
      const buf = Buffer.from(content || '# No links available', 'utf8');
      const doc = await withUiMessageRole('artifact', () =>
        ctx.replyWithDocument(new InputFile(buf, `${config.configUsername}_configs.txt`), {
          caption: `<code>${escapeTelegramHtml(config.configUsername)}</code>`,
          parse_mode: 'HTML',
          reply_markup: dismissKeyboard(ctx),
        })
      );
      if (ctx.session && doc?.message_id) {
        rememberArtifactMessage(ctx.session, doc.message_id);
      }
    } catch (err) {
      logger.warn(
        { err, configId: config.id, configUsername: config.configUsername },
        'Failed to export config direct links .txt file'
      );
      const errMessage =
        err instanceof RebeccaOriginDownError
          ? t(ctx, 'config_action_panel_down')
          : isFa
            ? 'ساخت فایل کانفیگ با خطا مواجه شد. لطفاً دوباره تلاش کنید.'
            : 'Failed to generate config file. Please try again.';
      await renderSubscriptionScreen(
        ctx,
        buildUserEmptyState(
          '⚠️',
          isFa ? 'لینک‌های مستقیم و اتصالات زنده' : 'Direct Links & Live Connections',
          errMessage
        ),
        backToKeyboard(ctx, callbackData('config', 'view', config.id))
      );
    }
  });

  bot.callbackQuery(new RegExp(`^config:qr:${CONFIG_ID_CAPTURE}$`, 'u'), async (ctx) => {
    const config = await ownedConfig(ctx, ctx.match[1]!);
    if (!config) return;
    await ctx.answerCallbackQuery({ text: t(ctx, 'subscription_qr_generating') });
    try {
      const remote = await ctx.services!.configService.getRemoteConfigDetail(config);
      const url = remote.subscription_url || config.subUrl;
      if (!url) throw new Error('SUBSCRIPTION_URL_UNAVAILABLE');
      const image = await QRCode.toBuffer(url, {
        width: 720,
        margin: 2,
        errorCorrectionLevel: 'M',
      });
      const previousQrId = ctx.session?.activeQrPopoverMessageId;
      if (previousQrId) {
        await safelyDeleteMessage(ctx, previousQrId);
        if (ctx.session) {
          forgetUiMessage(ctx.session, previousQrId);
          delete ctx.session.activeQrPopoverMessageId;
        }
      }
      const photo = await withUiMessageRole('artifact', () =>
        ctx.replyWithPhoto(new InputFile(image, `${config.configUsername}.png`), {
          caption: buildUserScreen({
            emoji: '📷',
            title: t(ctx, 'subscription_qr_title'),
            subtitle: t(ctx, 'subscription_qr_subtitle'),
            primary: {
              label: t(ctx, 'subscription_qr_service_label'),
              value: formatTelegramConfigRef(config.configUsername, config.userLabel),
              inline: true,
            },
          }),
          parse_mode: 'Markdown',
          reply_markup: dismissKeyboard(ctx),
        })
      );
      if (ctx.session) {
        rememberArtifactMessage(ctx.session, photo.message_id);
        ctx.session.activeQrPopoverMessageId = photo.message_id;
      }
    } catch {
      await renderSubscriptionScreen(
        ctx,
        buildUserEmptyState(
          '⚠️',
          t(ctx, 'subscription_qr_title'),
          t(ctx, 'subscription_qr_failed')
        ),
        new InlineKeyboard().text(t(ctx, 'menu_back'), callbackData('config', 'view', config.id))
      );
    }
  });
}

async function ownedConfig(ctx: MenuContext, configId: string, answerIfMissing = true) {
  if (!ctx.services || !ctx.from) return undefined;
  const isAdmin = Boolean(
    ctx.from && typeof ctx.services?.isAdmin === 'function' && ctx.services.isAdmin(ctx.from.id)
  );
  const config = isAdmin
    ? await ctx.services.configService.getConfigById(configId)
    : await ctx.services.configService.getOwnedConfigById(ctx.from.id, configId);
  if (!config && answerIfMissing) {
    await ctx.answerCallbackQuery({ text: t(ctx, 'config_not_owned'), show_alert: true });
  }
  return config;
}

async function buildSubscriptionCard(
  ctx: MenuContext,
  config: UserConfigRecord,
  isDetailView = false,
  backCallback?: string
): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const snapshot = await buildSubscriptionSnapshot(ctx, config, {
    includeProgressBars: isDetailView,
  });
  const isAdmin = Boolean(
    ctx.from && typeof ctx.services?.isAdmin === 'function' && ctx.services.isAdmin(ctx.from.id)
  );
  const inAdminContext = isAdmin && ctx.session?.adminLastContext === 'admin';
  const resolvedBack =
    backCallback ??
    (isAdmin && ctx.from && (config.telegramId !== ctx.from.id || inAdminContext)
      ? `admin:user:subscriptions:${config.telegramId}:1`
      : 'subs:page:1');
  const keyboard = buildSubscriptionActionKeyboard(
    ctx,
    config.id,
    snapshot.status,
    config.autoRenewEnabled,
    isDetailView,
    resolvedBack,
    snapshot.nextPlansCount
  );

  if (!isDetailView) {
    return {
      text: buildUserScreen({
        emoji: '📱',
        title: formatTelegramConfigRef(config.configUsername, config.userLabel),
        primary: {
          emoji: statusEmoji(snapshot.status),
          label: t(ctx, 'subscription_status_label'),
          value: buildStatusBadge(ctx, statusBadgeType(snapshot.status), snapshot.statusLabel),
          inline: true,
        },
        sections: [
          {
            title: t(ctx, 'subscription_usage_section'),
            fields: [
              { label: t(ctx, 'remaining'), value: snapshot.remaining },
              { label: t(ctx, 'expiry'), value: snapshot.expiryInfo },
            ],
          },
        ],
        footer: snapshot.remoteAvailable ? undefined : `⚠️ ${t(ctx, 'subscription_cached_notice')}`,
      }),
      keyboard,
    };
  }

  const earlyRenewalGifts =
    typeof ctx.services?.purchaseGiftService?.findEligibleEarlyRenewalGifts === 'function'
      ? await ctx.services.purchaseGiftService
          .findEligibleEarlyRenewalGifts(
            { panelExpire: config.panelExpire, panelStatus: snapshot.status },
            config.telegramId
          )
          .catch(() => [])
      : [];
  const cardLocale = resolveContextLocale(ctx);
  const isFa = cardLocale === 'fa';

  const statusBadge = buildStatusBadge(ctx, statusBadgeType(snapshot.status), snapshot.statusLabel);
  const statusDisplay = snapshot.isOnline
    ? isFa
      ? joinRtlSegments([statusBadge, bidiRtl(t(ctx, 'subscription_online_badge'))])
      : `${statusBadge} · ${t(ctx, 'subscription_online_badge')}`
    : statusBadge;

  const autoRenewValue = config.autoRenewEnabled
    ? (() => {
        const pkgLabel = snapshot.autoRenewPackageName ?? t(ctx, 'auto_renew_package_unavailable');
        return isFa
          ? joinRtlSegments([`🟢 ${t(ctx, 'ui_status_active')}`, bidiAuto(pkgLabel)])
          : `🟢 ${t(ctx, 'ui_status_active')} · ${pkgLabel}`;
      })()
    : `⚪️ ${t(ctx, 'ui_status_inactive')}`;

  const overviewFields: Array<{ emoji?: string; label?: string; value: string }> = [
    {
      label: t(ctx, 'subscription_status_label'),
      value: statusDisplay,
    },
    ...(config.userLabel
      ? [
          {
            label: t(ctx, 'subscription_label_field'),
            value: escapeTelegramMarkdown(config.userLabel),
          },
        ]
      : []),
    {
      label: t(ctx, 'subscription_auto_renew_label'),
      value: autoRenewValue,
    },
    ...(snapshot.nextPlansCount > 0
      ? [
          {
            label: t(ctx, 'subscription_next_plans_label'),
            value: t(ctx, 'subscription_next_plans_count', {
              count: localizedNumber(snapshot.nextPlansCount, ctx),
            }),
          },
        ]
      : []),
  ];

  const resetLabel = formatServiceResetStrategyLabel(snapshot.resetStrategy, cardLocale);
  if (resetLabel) {
    overviewFields.push({
      label: t(ctx, 'subscription_reset_strategy_label'),
      value: resetLabel,
    });
  }
  if (snapshot.ipLimit) {
    overviewFields.push({
      label: t(ctx, 'subscription_ip_limit_label'),
      value: t(ctx, 'subscription_ip_limit_devices', {
        count: localizedNumber(snapshot.ipLimit, ctx),
      }),
    });
  }
  if (snapshot.speedLimitKbps) {
    overviewFields.push({
      label: t(ctx, 'subscription_speed_limit_label'),
      value: formatServiceSpeedLimit(snapshot.speedLimitKbps, ctx),
    });
  }

  const usageFields: Array<{ label?: string; value: string }> = [
    { label: t(ctx, 'remaining'), value: snapshot.remaining },
    ...(snapshot.usageSummary
      ? [
          {
            label: t(ctx, 'subscription_used_traffic_label'),
            value: snapshot.usageProgressBar
              ? `${snapshot.usageSummary}\n${snapshot.usageProgressBar}`
              : snapshot.usageSummary,
          },
        ]
      : snapshot.unlimitedUsed
        ? [
            {
              label: t(ctx, 'subscription_total_used_label'),
              value: snapshot.unlimitedUsed,
            },
          ]
        : []),
    {
      label: t(ctx, 'expiry'),
      value: snapshot.timeProgressBar
        ? `${snapshot.expiryInfo}\n${snapshot.timeProgressBar}`
        : snapshot.expiryInfo,
    },
  ];

  const copyableLink = formatCopyableSubscriptionLink(
    snapshot.subUrl,
    t(ctx, 'subscription_link_unavailable'),
    cardLocale
  );
  const linkLabel = copyableLink.copyable
    ? `${t(ctx, 'subscription_link_label')} (${t(ctx, 'subscription_link_tap_hint')})`
    : t(ctx, 'subscription_link_label');

  return {
    text: buildUserScreen({
      emoji: '📱',
      title: tm(
        ctx,
        'subscription_detail_heading',
        { username: sanitizeTelegramInlineCode(config.configUsername) },
        ['username']
      ),
      subtitle: t(
        ctx,
        snapshot.remoteAvailable
          ? 'subscription_detail_live_subtitle'
          : 'subscription_detail_cached_subtitle'
      ),
      sections: [
        {
          fields: overviewFields,
        },
        {
          emoji: '📊',
          title: t(ctx, 'subscription_usage_section'),
          fields: usageFields,
        },
        {
          emoji: '🔗',
          title: t(ctx, 'subscription_connection_section'),
          fields: [
            {
              label: t(ctx, 'subscription_last_connection_label'),
              value: snapshot.onlineInfo,
            },
            {
              label: t(ctx, 'subscription_created_label'),
              value: snapshot.createdInfo,
            },
            {
              label: linkLabel,
              value: copyableLink.copyable ? `\n${copyableLink.value}` : copyableLink.value,
            },
          ],
        },
        ...(earlyRenewalGifts.length > 0
          ? [
              {
                emoji: '🎁',
                title: t(ctx, 'subscription_early_renewal_gift_section'),
                fields: earlyRenewalGifts.map((gift) => ({
                  label: t(ctx, 'subscription_early_renewal_gift_label'),
                  value: escapeTelegramMarkdown(
                    formatPurchaseGiftRewardLabel(
                      {
                        rewardType: gift.rewardType,
                        rewardValue: gift.rewardValue,
                        promoDiscountType: gift.promoDiscountType,
                      },
                      cardLocale
                    )
                  ),
                })),
              },
            ]
          : []),
      ],
      footer: snapshot.remoteAvailable ? undefined : `⚠️ ${t(ctx, 'subscription_cached_notice')}`,
    }),
    keyboard,
  };
}

async function buildSubscriptionSnapshot(
  ctx: MenuContext,
  config: UserConfigRecord,
  options: { includeProgressBars?: boolean } = {}
): Promise<SubscriptionSnapshot & { remoteAvailable: boolean }> {
  let remote: RebeccaUserDetail | undefined;
  try {
    remote = await ctx.services!.configService.getRemoteConfigDetail(config);
  } catch {
    remote = undefined;
  }

  const locale = resolveContextLocale(ctx);
  const isFa = locale === 'fa';
  const traffic = calculateTraffic(remote, config);
  const expire = remote?.expire ?? config.panelExpire;
  const onHoldExpireDuration =
    remote?.on_hold_expire_duration ?? config.panelOnHoldExpireDuration ?? null;
  const status = effectiveStatus(
    remote?.status ?? config.panelStatus ?? 'unknown',
    traffic.remainingBytes ?? undefined,
    expire
  );
  let remaining: string;
  let usageSummary: string | undefined;
  let usageProgressBar: string | undefined;
  let unlimitedUsed: string | undefined;

  if (traffic.isUnavailable) {
    remaining = t(ctx, 'traffic_unavailable');
  } else if (traffic.isUnlimited) {
    remaining = t(ctx, 'unlimited');
    if (options.includeProgressBars && traffic.usedTraffic != null && traffic.usedTraffic > 0) {
      unlimitedUsed = formatTrafficGbOrBytes(traffic.usedTraffic, ctx);
    }
  } else if (traffic.remainingBytes != null) {
    const gb = Number((traffic.remainingBytes / 1024 ** 3).toFixed(2));
    const baseRemaining = `${localizedNumber(gb, ctx)} ${t(ctx, 'traffic_unit_gb')}`;
    remaining = traffic.isCached
      ? isFa
        ? joinRtlSegments([bidiRtl(baseRemaining), bidiRtl(t(ctx, 'cached_data_label'))])
        : `${baseRemaining} · ${t(ctx, 'cached_data_label')}`
      : baseRemaining;
    if (
      options.includeProgressBars &&
      traffic.dataLimit != null &&
      traffic.dataLimit > 0 &&
      traffic.usedTraffic != null
    ) {
      const usedGb = Number((Math.max(0, traffic.usedTraffic) / 1024 ** 3).toFixed(2));
      const limitGb = Number((traffic.dataLimit / 1024 ** 3).toFixed(2));
      const gbUnit = t(ctx, 'traffic_unit_gb');
      usageSummary = isFa
        ? bidiRtl(`${localizedNumber(usedGb, ctx)} از ${localizedNumber(limitGb, ctx)} ${gbUnit}`)
        : `${localizedNumber(usedGb, ctx)} / ${localizedNumber(limitGb, ctx)} ${gbUnit}`;
      const bar = renderSleekProgressBar(traffic.usedTraffic, traffic.dataLimit, {
        barLength: 8,
        theme: 'traffic',
        locale,
      });
      if (bar) {
        usageProgressBar = bar;
      }
    }
  } else {
    remaining = t(ctx, 'traffic_unavailable');
  }
  const expiryInfo =
    status === 'on_hold'
      ? formatOnHoldExpiry(ctx, onHoldExpireDuration)
      : formatExpiry(ctx, expire);
  let timeProgressBar: string | undefined;
  if (
    options.includeProgressBars &&
    status !== 'on_hold' &&
    expire != null &&
    expire * 1000 > Date.now()
  ) {
    const createdAtMs = new Date(remote?.created_at || config.createdAt).getTime();
    const expireMs = expire * 1000;
    const totalMs = expireMs - createdAtMs;
    const elapsedMs = Date.now() - createdAtMs;
    if (totalMs > 0 && elapsedMs >= 0) {
      const timeBar = renderSleekProgressBar(elapsedMs, totalMs, {
        barLength: 8,
        theme: 'time',
        locale,
      });
      if (timeBar) {
        timeProgressBar = timeBar;
      }
    }
  }
  const onlineInfo = formatOnline(ctx, remote?.online_at ?? undefined);
  const subUrl = remote?.subscription_url || config.subUrl;
  const autoRenewPackageName = resolveAutoRenewPackageLabel(ctx, config.autoRenewPackageId);
  return {
    remote,
    remoteAvailable: remote !== undefined,
    status,
    statusLabel: localizedSubscriptionStatusLabel(ctx, status),
    isOnline: Boolean(remote?.is_online),
    remaining,
    usageSummary,
    usageProgressBar,
    unlimitedUsed,
    expiryInfo,
    timeProgressBar,
    onlineInfo,
    createdInfo: localizedDate(new Date(remote?.created_at || config.createdAt), ctx),
    subUrl: subUrl ?? undefined,
    autoRenewPackageName,
    nextPlansCount: Array.isArray(remote?.next_plans) ? remote.next_plans.length : 0,
    resetStrategy:
      remote?.data_limit_reset_strategy && remote.data_limit_reset_strategy !== 'no_reset'
        ? remote.data_limit_reset_strategy
        : undefined,
    ipLimit:
      typeof remote?.ip_limit === 'number' && remote.ip_limit > 0 ? remote.ip_limit : undefined,
    speedLimitKbps:
      typeof remote?.speed_limit_kbps === 'number' && remote.speed_limit_kbps > 0
        ? remote.speed_limit_kbps
        : undefined,
  };
}

/** Action keyboard for a single subscription detail screen. */
export function buildSubscriptionActionKeyboard(
  ctx: MenuContext,
  configId: string,
  status: string,
  autoRenewEnabled = false,
  isDetailView = false,
  backCallback?: string,
  nextPlansCount = 0
): InlineKeyboard {
  const keyboard = new InlineKeyboard();

  if (!isDetailView) {
    return keyboard
      .text(
        t(ctx, 'subscription_view_detail', undefined) || '👁 جزئیات',
        callbackData('config', 'view', configId)
      )
      .row();
  }

  // Level 2 Detail View Keyboard:
  // Primary Actions Row 1
  keyboard
    .text(t(ctx, 'renewal_button'), callbackData('renew', 'open', configId))
    .text(t(ctx, 'subscription_qr_button'), callbackData('config', 'qr', configId))
    .row();

  // Primary Actions Row 2
  keyboard
    .text(t(ctx, 'subscription_refresh_button'), callbackData('config', 'refresh', configId))
    .text(
      t(ctx, autoRenewEnabled ? 'auto_renew_disable_button' : 'auto_renew_enable_button'),
      callbackData('autorenew', autoRenewEnabled ? 'off' : 'on', configId)
    )
    .row();

  if (nextPlansCount > 0) {
    keyboard
      .text(
        t(ctx, 'subscription_activate_next_plan_button'),
        callbackData('config', 'next_plan', configId)
      )
      .row();
  }

  // Optional Add-on Buttons (Extra GB / Extra Days without traffic reset)
  const ts = ctx.services?.translationService;
  const hasSettings = typeof ts?.getSetting === 'function';
  const showExtraGb =
    Boolean(hasSettings && ts && addonExtraGbEnabled(ts)) &&
    status !== 'disabled' &&
    status !== 'expired' &&
    status !== 'deleted';
  const showExtraDays =
    Boolean(hasSettings && ts && addonExtraDaysEnabled(ts)) &&
    status !== 'disabled' &&
    status !== 'deleted';
  if (showExtraGb || showExtraDays) {
    if (showExtraGb) {
      keyboard.text(t(ctx, 'addon_extra_gb_button'), callbackData('addon', 'gb', configId));
    }
    if (showExtraDays) {
      keyboard.text(t(ctx, 'addon_extra_days_button'), callbackData('addon', 'days', configId));
    }
    keyboard.row();
  }

  // Row 3: Service control & link actions
  // Never show a bogus [⏸ Disable] button on already expired/depleted configs.
  const canToggleStatus = status !== 'expired' && status !== 'depleted' && status !== 'limited';
  if (canToggleStatus) {
    keyboard.text(
      status === 'disabled'
        ? t(ctx, 'subscription_enable_button')
        : t(ctx, 'subscription_disable_button'),
      callbackData('config', 'set', status === 'disabled' ? 'on' : 'off', configId)
    );
  }
  keyboard
    .text(t(ctx, 'subscription_revoke_button'), callbackData('config', 'revoke_prompt', configId))
    .row();

  // Row 4: Ownership, direct links/IPs, label & danger zone actions
  keyboard
    .text(t(ctx, 'subscription_links_ips_button'), callbackData('config', 'links', configId))
    .text(t(ctx, 'subscription_label_button'), callbackData('config', 'label', configId))
    .row();

  keyboard
    .text(t(ctx, 'subscription_transfer_button'), callbackData('config', 'transfer', configId))
    .text(t(ctx, 'config_delete_button'), callbackData('config', 'delete_prompt', configId))
    .row();

  // Row 5: Navigation back
  keyboard.text(t(ctx, 'menu_back'), backCallback ?? 'subs:page:1');

  return keyboard;
}

function resolveAutoRenewPackageLabel(
  ctx: MenuContext,
  packageId: string | null | undefined
): string | undefined {
  if (!packageId) return undefined;
  const trimmed = packageId.trim();
  const customMatch = /^custom_(\d+)gb_(\d+)d$/i.exec(trimmed);
  if (customMatch) {
    const gb = Number(customMatch[1]);
    const days = Number(customMatch[2]);
    if (Number.isSafeInteger(gb) && gb > 0 && Number.isSafeInteger(days) && days > 0) {
      return escapeTelegramMarkdown(
        t(ctx, 'custom_package_name', {
          gb: localizedNumber(gb, ctx),
          days: localizedNumber(days, ctx),
        })
      );
    }
  }
  const pkgOption = ctx.services?.pricingService.getPackageById(trimmed);
  return pkgOption
    ? escapeTelegramMarkdown(localizedPackageName(ctx, pkgOption.id, pkgOption.name))
    : undefined;
}

export function effectiveStatus(
  status: string,
  remainingBytes: number | undefined,
  expire: number | null | undefined
): string {
  if (expire != null && expire * 1000 <= Date.now()) return 'expired';
  if (remainingBytes !== undefined && remainingBytes <= 0) return 'depleted';
  return status;
}

function formatOnHoldExpiry(ctx: MenuContext, durationSec: number | null | undefined): string {
  if (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0) {
    const days = Math.max(1, Math.round(durationSec / 86_400));
    return t(ctx, 'subscription_expiry_on_hold_days', {
      days: localizedNumber(days, ctx),
    });
  }
  return t(ctx, 'subscription_expiry_on_hold');
}

function formatExpiry(ctx: MenuContext, expire: number | null | undefined): string {
  if (expire == null) return t(ctx, 'subscription_expiry_never');
  const date = new Date(expire * 1000);
  const days = Math.ceil((expire * 1000 - Date.now()) / 86_400_000);
  return days > 0
    ? t(ctx, 'subscription_expiry_remaining', {
        date: localizedDate(date, ctx),
        days: localizedNumber(days, ctx),
      })
    : t(ctx, 'subscription_expiry_expired', { date: localizedDate(date, ctx) });
}

function formatCopyableSubscriptionLink(
  url: string | undefined,
  unavailable: string,
  locale: 'fa' | 'en'
): { value: string; copyable: boolean } {
  if (!url) return { value: unavailable, copyable: false };
  try {
    const normalized = new URL(url);
    if (normalized.protocol !== 'https:') return { value: unavailable, copyable: false };
    const codeSpan = `\`${sanitizeTelegramInlineCode(normalized.toString())}\``;
    return {
      value: locale === 'fa' ? bidiLtr(codeSpan) : codeSpan,
      copyable: true,
    };
  } catch {
    return { value: unavailable, copyable: false };
  }
}

function formatTrafficGbOrBytes(bytes: number, ctx: MenuContext): string {
  const safe = Math.max(0, bytes);
  const locale = resolveContextLocale(ctx);
  if (safe >= 1024 ** 3 || safe === 0) {
    const gb = Number((safe / 1024 ** 3).toFixed(2));
    return `${localizedNumber(gb, ctx)} ${t(ctx, 'traffic_unit_gb')}`;
  }
  return formatPanelBytes(safe, locale);
}

function formatServiceResetStrategyLabel(
  strategy: string | undefined,
  locale: 'fa' | 'en'
): string | undefined {
  if (!strategy) return undefined;
  const s = strategy.trim().toLowerCase();
  const isFa = locale === 'fa';
  if (s === 'day') return isFa ? 'روزانه' : 'Daily';
  if (s === 'week') return isFa ? 'هفتگی' : 'Weekly';
  if (s === 'month') return isFa ? 'ماهانه' : 'Monthly';
  if (s === 'year') return isFa ? 'سالانه' : 'Yearly';
  return undefined;
}

function formatServiceSpeedLimit(kbps: number, ctx: MenuContext): string {
  const isFa = resolveContextLocale(ctx) === 'fa';
  const raw =
    kbps >= 1000 && kbps % 1000 === 0
      ? `${localizedNumber(kbps / 1000, ctx)} Mbps`
      : `${localizedNumber(kbps, ctx)} Kbps`;
  return isFa ? bidiLtr(raw) : raw;
}

function formatOnline(ctx: MenuContext, onlineAt: string | undefined): string {
  if (!onlineAt) return t(ctx, 'subscription_online_never');
  const date = new Date(onlineAt);
  if (Number.isNaN(date.getTime())) return onlineAt;
  if (resolveContextLocale(ctx) === 'fa') {
    const datePart = localizedDate(date, ctx);
    const timePart = date.toLocaleTimeString('fa-IR', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: APPLICATION_TIMEZONE,
    });
    return joinRtlSegments([bidiRtl(datePart), bidiLtr(timePart)]);
  }
  return localizedDateTime(date, ctx);
}

export function localizedSubscriptionStatusLabel(ctx: MenuContext, rawStatus: string): string {
  if (!rawStatus || rawStatus === 'unknown') {
    return t(ctx, 'subscription_status_unknown_short');
  }
  const status = rawStatus === 'limited' ? 'depleted' : rawStatus;
  const key = `subscription_state_${status}`;
  const translated = t(ctx, key);
  return translated === key
    ? t(ctx, 'subscription_state_unknown', { status: escapeTelegramMarkdown(rawStatus) })
    : translated;
}

function statusBadgeType(status: string): StatusType {
  if (status === 'active') return 'active';
  if (status === 'disabled') return 'inactive';
  if (status === 'on_hold') return 'pending';
  if (status === 'expired' || status === 'depleted') return 'expired';
  return 'warning';
}

export function statusEmoji(status: string): string {
  if (status === 'active') return '🟢';
  if (status === 'disabled') return '⚪️';
  if (status === 'on_hold') return '⏳';
  if (status === 'expired' || status === 'depleted') return '⌛';
  return '⚠️';
}

export function buildRenewalCheckoutScreen(
  ctx: MenuContext,
  input: {
    username: string;
    serviceLabel?: string | null;
    packageName?: string;
    gbAmount: number;
    bonusGb?: number;
    durationDays: number;
    durationHours?: number;
    checkoutNote?: string;
    amount: number;
    originalPrice?: number;
    effectivePrice?: number;
    pricePerGb: number;
    walletBalance?: number;
    creditLimit?: number;
    groupLabel?: string | null;
    groupDiscountPercent?: number;
    groupDiscountAmount?: number;
    catalogDiscount?: ResolvedCatalogDiscount;
    promoCode?: string;
    rolloverEnabled?: boolean;
    rollover?: RolloverPreview;
    useNextPlan?: boolean;
    actingForTelegramId?: number;
  }
): string {
  const effectivePrice =
    input.effectivePrice ?? input.catalogDiscount?.effectivePrice ?? input.amount;
  const rollover: RolloverPreview | undefined =
    input.rollover ?? (input.rolloverEnabled ? { enabled: true } : { enabled: false });
  return buildUnifiedCheckoutScreen(ctx, {
    mode: 'renewal',
    serviceUsername: input.username,
    serviceLabel: input.serviceLabel ?? null,
    packageName:
      input.packageName ??
      t(ctx, 'custom_package_name', {
        gb: localizedNumber(input.gbAmount, ctx),
        days: localizedNumber(input.durationDays, ctx),
      }),
    gbAmount: input.gbAmount,
    durationDays: input.durationDays,
    durationHours: input.durationHours,
    checkoutNote: input.checkoutNote,
    originalPrice: input.originalPrice ?? input.catalogDiscount?.originalPrice,
    effectivePrice,
    finalAmount: input.amount,
    pricePerGb: input.pricePerGb,
    walletAvailableBalance: input.walletBalance,
    creditLimit: input.creditLimit,
    groupLabel: input.groupLabel,
    groupDiscountPercent: input.groupDiscountPercent,
    groupDiscountAmount: input.groupDiscountAmount,
    catalogDiscount: input.catalogDiscount,
    rollover,
    useNextPlan: input.useNextPlan,
    actingForTelegramId: input.actingForTelegramId,
    ...(input.promoCode
      ? {
          promo: {
            code: input.promoCode,
            discountAmount: Math.max(0, effectivePrice - input.amount),
            bonusGb: input.bonusGb ?? 0,
          },
        }
      : {}),
  });
}

export function buildDeleteReviewScreen(
  ctx: MenuContext,
  config: UserConfigRecord,
  quote: DeleteQuote
): string {
  const refundValue = quote.eligible
    ? `${localizedNumber(quote.refundAmount, ctx)} ${t(ctx, 'currency_toman')}`
    : undefined;
  return buildUserScreen({
    emoji: '🗑️',
    title: t(ctx, 'config_delete_review_title'),
    subtitle: t(
      ctx,
      quote.eligible ? 'config_delete_refund_subtitle' : 'config_delete_no_refund_subtitle'
    ),
    primary: quote.eligible
      ? {
          emoji: '💸',
          label: t(ctx, 'config_delete_refund_label'),
          value: refundValue!,
          emphasizeValue: true,
        }
      : {
          emoji: '⚠️',
          label: t(ctx, 'config_delete_eligibility_label'),
          value: t(ctx, `refund_reason_${quote.reason}`),
        },
    sections: [
      {
        title: t(ctx, 'config_delete_service_label'),
        fields: [
          {
            label: t(ctx, 'checkout_service_label'),
            value: formatTelegramConfigRef(config.configUsername, config.userLabel),
          },
        ],
      },
      ...(quote.eligible
        ? [
            {
              title: t(ctx, 'config_delete_refund_label'),
              fields: [
                {
                  label: t(ctx, 'config_delete_original_charge_label'),
                  value: `${localizedNumber(quote.grossAmount, ctx)} ${t(ctx, 'currency_toman')}`,
                },
                {
                  label: t(ctx, 'config_delete_cashback_label'),
                  value: `${localizedNumber(quote.cashbackWithheld, ctx)} ${t(ctx, 'currency_toman')}`,
                },
                {
                  label: t(ctx, 'config_delete_refund_label'),
                  value: refundValue!,
                },
              ],
            },
          ]
        : []),
    ],
    footer: quote.eligible
      ? `⚠️ ${t(ctx, 'config_delete_refund_consequence')}`
      : `⚠️ ${t(ctx, 'config_delete_no_refund_consequence')}`,
  });
}

function buildDeleteResultScreen(
  ctx: MenuContext,
  username: string,
  refundAmount: number | undefined,
  refunded: boolean,
  userLabel?: string | null
): string {
  const formattedService = formatTelegramConfigRef(username, userLabel);
  return buildUserScreen({
    emoji: '✅',
    title: t(ctx, 'config_delete_success_title'),
    subtitle: t(
      ctx,
      refunded
        ? 'config_delete_success_refund_subtitle'
        : 'config_delete_success_no_refund_subtitle'
    ),
    primary: refunded
      ? {
          emoji: '💸',
          label: t(ctx, 'config_delete_refund_label'),
          value: `${localizedNumber(refundAmount ?? 0, ctx)} ${t(ctx, 'currency_toman')}`,
          emphasizeValue: true,
        }
      : {
          label: t(ctx, 'config_delete_service_label'),
          value: formattedService,
          inline: true,
        },
    ...(refunded
      ? {
          sections: [
            {
              bullet: '',
              fields: [
                {
                  label: t(ctx, 'config_delete_service_label'),
                  value: formattedService,
                },
              ],
            },
          ],
        }
      : {}),
  });
}

async function renderSubscriptionScreen(
  ctx: MenuContext,
  text: string,
  keyboard: InlineKeyboard,
  role: UiMessageRole = 'screen'
): Promise<void> {
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: keyboard, role });
}
