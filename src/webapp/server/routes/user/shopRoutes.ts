import type { FastifyInstance } from 'fastify';
import { sealSmartConnectToken } from '../connectRedirectRoutes.js';
import { normalizeCustomServiceName } from '../../../../domain/services/ConfigService.js';
import { normalizeDataLimit } from '../../../../domain/services/TrafficLimit.js';
import { PromoValidationError } from '../../../../domain/services/PromoService.js';
import {
  applyGroupDiscount,
  parseVolumePricingTiersJson,
  resolvePackagePolicyPricing,
  type PackageOption,
} from '../../../../domain/services/PricingService.js';
import {
  type PurchaseCheckoutService,
  PurchaseCheckoutUnavailableError,
} from '../../../../domain/services/PurchaseCheckoutService.js';
import {
  PurchaseInProgressError,
  PurchaseOutcomePendingError,
} from '../../../../domain/services/WalletService.js';
import { computePurchaseShortfall } from '../../../../domain/services/WalletSupport.js';
import { RebeccaOriginDownError } from '../../../../domain/services/RebeccaService.js';
import { resolvePurchasePackage } from '../../../../domain/services/PurchasePackageResolver.js';
import {
  addonExtraDaysEnabled,
  addonExtraGbEnabled,
  customVolumeEnabled,
  isCustomServiceNameAllowed,
  nextPlansEnabled,
  onHoldDefaultEnabled,
  renewalRolloverEnabled,
  shopShowOutOfStock,
} from '../../../../domain/services/FeatureSettings.js';
import {
  InventoryUnavailableError,
  type InventoryErrorCode,
  type InventoryUnavailableReason,
} from '../../../../domain/services/InventoryService.js';
import {
  resolveBestCatalogDiscount,
  safeListActiveDiscounts,
} from '../../../../domain/services/CatalogDiscountService.js';
import { safeGetEffectiveUserPolicy } from '../../../../domain/services/UserGroupService.js';
import { computeRemainingDaysBeforeExpiry } from '../../../../domain/services/PurchaseGiftService.js';
import type { ContactVerificationService } from '../../../../domain/services/ContactVerificationService.js';
import { trackFunnelEvent } from '../../../../domain/services/FunnelTelemetry.js';
import {
  recordCheckoutCompleted,
  recordCheckoutFailed,
} from '../../../../telegram/checkoutLifecycle.js';
import { computeRolloverPreview } from '../../../../telegram/checkoutRenderer.js';
import { sendWebAppConfigArtifact } from '../../../../telegram/webappNotifications.js';
import {
  localizeBilingualLabel,
  localizePackageName,
  resolveUserLocale,
  type UserRateLimitConfigs,
  type UserRoutesOptions,
} from './shared.js';

interface CheckoutRequestBody {
  kind?: 'new_config' | 'renew_config' | 'extra_gb' | 'extra_days';
  configId?: string;
  packageId?: string;
  custom?: {
    gb?: number;
    days?: number;
  };
  addon?: {
    quantity?: number;
  };
  promoCode?: string;
  requestedUsername?: string;
  price?: number;
  quotedAmount?: number;
  useNextPlan?: boolean;
}

async function safeRecordCheckoutCompleted(
  service: PurchaseCheckoutService | undefined,
  checkoutId: string
): Promise<void> {
  if (!service) return;
  await recordCheckoutCompleted(service, checkoutId);
}

async function safeRecordCheckoutFailed(
  service: PurchaseCheckoutService | undefined,
  checkoutId: string
): Promise<void> {
  if (!service) return;
  await recordCheckoutFailed(service, checkoutId);
}

export function registerUserShopRoutes(
  userScope: FastifyInstance,
  options: UserRoutesOptions,
  limits: UserRateLimitConfigs,
  contactVerificationService: ContactVerificationService
): void {
  // GET /api/user/packages
  userScope.get(
    '/api/user/packages',
    {
      config: {
        rateLimit: limits.standard,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const isAdminUser =
        Boolean(options.adminService?.isAdmin?.(telegramId)) ||
        Boolean(options.adminIds?.includes(telegramId));
      if (!isAdminUser) {
        trackFunnelEvent('shop_enter');
      }

      if (!options.pricingService) {
        return reply.code(200).send({ packages: [], categories: [], volumePricingTiers: [] });
      }

      const locale = await resolveUserLocale(telegramId, options);
      const defaultOnHold = options.translationService
        ? onHoldDefaultEnabled(options.translationService)
        : false;
      const defaultRollover = options.translationService
        ? renewalRolloverEnabled(options.translationService)
        : true;

      const [activeDiscounts, rawCategories, userPolicy, hasPaidPurchase] = await Promise.all([
        safeListActiveDiscounts(options.catalogDiscountService),
        (async () => {
          try {
            return (await options.packageCategoryService?.listCategories?.(false)) ?? [];
          } catch {
            return [];
          }
        })(),
        safeGetEffectiveUserPolicy(options.userGroupService, telegramId),
        typeof options.walletService.hasCompletedPaidPurchase === 'function'
          ? options.walletService.hasCompletedPaidPurchase(telegramId).catch(() => true)
          : Promise.resolve(true),
      ]);
      const isFirstPurchase = !hasPaidPurchase;

      const now = new Date();
      const rawPackages = options.pricingService
        .getPackages(undefined, undefined, false)
        .filter((p) => p.enabled !== false && p.forPurchase !== false);
      const needsUsdRate = rawPackages.some((p) => p.priceCurrency === 'USDT');
      const liveUsdRate =
        needsUsdRate && typeof options.pricingService.getLiveUsdRate === 'function'
          ? await options.pricingService.getLiveUsdRate().catch(() => null)
          : null;
      const showOutOfStock = options.translationService
        ? shopShowOutOfStock(options.translationService)
        : true;
      const availabilityMap = options.inventoryService
        ? await options.inventoryService
            .getPackagesAvailabilityMap(rawPackages, { telegramId, now })
            .catch(() => null)
        : null;

      const mappedPackages = rawPackages.map((p) => {
        const priced =
          typeof options.pricingService!.resolvePackagePrice === 'function'
            ? options.pricingService!.resolvePackagePrice(p, activeDiscounts, now, userPolicy, {
                isFirstPurchase,
                isRenewal: false,
                liveUsdRate,
              })
            : (() => {
                const resolved = resolvePackagePolicyPricing(p, activeDiscounts, userPolicy, now, {
                  isFirstPurchase,
                  isRenewal: false,
                  liveUsdRate,
                });
                return {
                  originalPrice: resolved.originalPrice,
                  effectivePrice: resolved.effectivePrice,
                  discountAmount: Math.max(0, resolved.originalPrice - resolved.effectivePrice),
                  firstPurchaseApplied: resolved.firstPurchaseApplied,
                  appliedUsdtRate: resolved.appliedUsdtRate,
                  currencyUnavailable: resolved.currencyUnavailable,
                  currencyUnavailableReason: resolved.currencyUnavailableReason,
                  groupDiscountPercent: resolved.groupDiscountPercent,
                  groupDiscountAmount: resolved.groupDiscountAmount,
                  catalogDiscountAmount: resolved.catalogDiscount.discountAmount,
                  activeDiscountTitle: resolved.catalogDiscount.activeDiscountTitle,
                  discountExpiresAt: resolved.catalogDiscount.discountExpiresAt,
                };
              })();
        const avail = availabilityMap?.get(p.id);
        const currencyBlocked = Boolean(priced.currencyUnavailable);
        return {
          id: p.id,
          name: localizePackageName(p.id, p.name, locale, options.translationService),
          gbAmount: p.gbAmount,
          durationDays: p.durationDays,
          durationHours: p.durationHours ?? null,
          price: priced.effectivePrice,
          originalPrice: priced.originalPrice,
          effectivePrice: priced.effectivePrice,
          discountAmount: priced.discountAmount,
          firstPurchasePrice: p.firstPurchasePrice ?? null,
          firstPurchaseApplied: Boolean(priced.firstPurchaseApplied),
          priceCurrency: p.priceCurrency ?? 'IRT',
          currencyPrice: p.currencyPrice ?? null,
          appliedUsdtRate: priced.appliedUsdtRate ?? null,
          checkoutNote: p.checkoutNote ?? null,
          groupDiscountPercent: priced.groupDiscountPercent ?? 0,
          groupDiscountAmount: priced.groupDiscountAmount ?? 0,
          catalogDiscountAmount: priced.catalogDiscountAmount ?? 0,
          activeDiscountTitle: priced.activeDiscountTitle,
          discountExpiresAt: priced.discountExpiresAt
            ? priced.discountExpiresAt.toISOString()
            : null,
          categoryId: p.categoryId ?? null,
          startOnFirstUse: p.startOnFirstUse ?? defaultOnHold,
          rolloverQuota: p.rolloverQuota ?? defaultRollover,
          ipLimit: p.ipLimit ?? null,
          speedLimitKbps: p.speedLimitKbps ?? null,
          dataLimitResetStrategy: p.dataLimitResetStrategy ?? null,
          featured: p.id.includes('popular') || p.id.includes('best') || p.id.includes('pro'),
          remainingStock: avail ? avail.effectiveRemaining : null,
          lowStock: avail?.lowStock ?? false,
          available: !currencyBlocked && (avail?.available ?? true),
          unavailableReason: currencyBlocked
            ? (priced.currencyUnavailableReason ?? 'currency_rate_unavailable')
            : (avail?.unavailableReason ?? null),
          userLimitReached: avail?.userLimitReached ?? false,
          maxPurchasesPerUser: avail?.maxPurchasesPerUser ?? null,
        };
      });

      const packages = showOutOfStock
        ? mappedPackages
        : mappedPackages.filter((pkg) => pkg.available);

      const categories = rawCategories
        .filter((cat) => packages.some((pkg) => pkg.categoryId === cat.id))
        .map((cat) => ({
          id: cat.id,
          name: localizeBilingualLabel(cat.name, locale),
          description: cat.description ? localizeBilingualLabel(cat.description, locale) : null,
          icon: cat.icon ?? null,
          displayOrder: cat.displayOrder,
        }));

      const hasGroupCustomRate =
        userPolicy.customPricePerGb !== null || userPolicy.customPricePerDay !== null;
      const volumePricingTiers = hasGroupCustomRate
        ? []
        : (parseVolumePricingTiersJson(
            options.translationService?.getSetting('volume_pricing_tiers_json', '') ?? ''
          ) ?? []);

      return reply.code(200).send({ packages, categories, volumePricingTiers });
    }
  );

  // POST /api/user/promo/quote
  userScope.post<{
    Body: {
      code?: string;
      packageId?: string;
      custom?: { gb?: number; days?: number };
    };
  }>(
    '/api/user/promo/quote',
    {
      config: {
        rateLimit: limits.checkout,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      if (typeof options.promoService?.quoteForPurchase !== 'function') {
        return reply
          .code(503)
          .send({ error: 'Promo service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      if (!options.pricingService) {
        return reply.code(500).send({ error: 'Pricing service unavailable' });
      }

      const rawCode = typeof request.body?.code === 'string' ? request.body.code.trim() : '';
      if (!rawCode) {
        return reply.code(400).send({
          error: 'Promo code is required',
          code: 'PROMO_INVALID',
          messageKey: 'promo_invalid',
        });
      }

      const userPolicy = await safeGetEffectiveUserPolicy(options.userGroupService, telegramId);
      if (!userPolicy.allowPromoCodes) {
        return reply.code(400).send({
          error: 'promo_not_allowed_for_group',
          code: 'PROMO_NOT_ALLOWED',
          messageKey: 'promo_not_allowed_for_group',
        });
      }

      const isRenewalQuote = Boolean(
        (request.body as { isRenewal?: unknown } | undefined)?.isRenewal
      );
      const requestedPkg =
        typeof request.body?.packageId === 'string' && request.body.packageId.trim()
          ? options.pricingService.getPackageById(request.body.packageId.trim())
          : undefined;
      const [activeDiscounts, hasPaidPurchase, liveUsdRate] = await Promise.all([
        safeListActiveDiscounts(options.catalogDiscountService),
        !isRenewalQuote &&
        requestedPkg?.firstPurchasePrice !== undefined &&
        typeof options.walletService?.hasCompletedPaidPurchase === 'function'
          ? options.walletService.hasCompletedPaidPurchase(telegramId).catch(() => true)
          : Promise.resolve(true),
        requestedPkg?.priceCurrency === 'USDT' &&
        typeof options.pricingService.getLiveUsdRate === 'function'
          ? options.pricingService.getLiveUsdRate().catch(() => null)
          : Promise.resolve(null),
      ]);
      const resolved = resolvePurchasePackage({
        packageId: request.body?.packageId,
        custom: request.body?.custom,
        pricingService: options.pricingService,
        translationService: options.translationService,
        userPolicy,
        activeDiscounts,
        isFirstPurchase: !isRenewalQuote && !hasPaidPurchase,
        isRenewal: isRenewalQuote,
        liveUsdRate,
      });
      if (!resolved.success) {
        return reply.code(resolved.status).send({ error: resolved.error, code: resolved.code });
      }

      const prePromoPrice = resolved.quotedAmount;
      const originalPrice = resolved.originalPrice ?? prePromoPrice;

      try {
        const quote = await options.promoService.quoteForPurchase(
          telegramId,
          rawCode,
          prePromoPrice,
          resolved.pkg.gbAmount
        );
        return reply.code(200).send({
          valid: true,
          code: quote.code,
          type: quote.type,
          value: quote.value,
          originalPrice,
          effectivePrice: prePromoPrice,
          finalAmount: quote.finalAmount,
          discountAmount: Math.max(0, prePromoPrice - quote.finalAmount),
          baseGb: resolved.pkg.gbAmount,
          bonusGb: Math.max(0, quote.finalGbAmount - resolved.pkg.gbAmount),
          finalGb: quote.finalGbAmount,
        });
      } catch (err: unknown) {
        if (err instanceof PromoValidationError) {
          return reply.code(400).send({
            error: err.messageKey,
            code:
              err.messageKey === 'promo_not_purchase_code'
                ? 'PROMO_GIFT_CREDIT_ONLY'
                : err.messageKey === 'promo_not_allowed_for_group'
                  ? 'PROMO_NOT_ALLOWED'
                  : 'PROMO_INVALID',
            messageKey: err.messageKey,
          });
        }
        return reply.code(400).send({
          error: 'promo_redeem_failed',
          code: 'PROMO_INVALID',
          messageKey: 'promo_redeem_failed',
        });
      }
    }
  );

  // POST /api/user/promo/redeem
  userScope.post<{
    Body: { code?: string };
  }>(
    '/api/user/promo/redeem',
    {
      config: {
        rateLimit: limits.action10,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      if (typeof options.promoService?.redeemCode !== 'function') {
        return reply
          .code(503)
          .send({ error: 'Promo service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }

      const rawCode = typeof request.body?.code === 'string' ? request.body.code.trim() : '';
      if (!rawCode) {
        return reply
          .code(400)
          .send({ error: 'promo_invalid', code: 'PROMO_INVALID', messageKey: 'promo_invalid' });
      }

      const userPolicy = await safeGetEffectiveUserPolicy(options.userGroupService, telegramId);
      if (!userPolicy.allowPromoCodes) {
        return reply.code(400).send({
          error: 'promo_not_allowed_for_group',
          code: 'PROMO_NOT_ALLOWED',
          messageKey: 'promo_not_allowed_for_group',
        });
      }

      const res = await options.promoService.redeemCode(telegramId, rawCode);
      if (!res.success) {
        return reply.code(400).send({
          error: res.messageKey,
          code:
            res.messageKey === 'promo_not_allowed_for_group'
              ? 'PROMO_NOT_ALLOWED'
              : 'PROMO_INVALID',
          messageKey: res.messageKey,
        });
      }
      if (res.codeType !== 'gift_credit') {
        return reply.code(400).send({
          error: 'Purchase promo codes must be applied during checkout',
          code: 'PROMO_PURCHASE_ONLY',
          messageKey: 'promo_valid',
          promoType: res.codeType,
        });
      }

      const profile = await options.userService.findProfile(String(telegramId));
      const availableBalance = profile ? profile.balance - profile.reservedBalance : undefined;
      return reply.code(200).send({
        success: true,
        code: res.code,
        type: 'gift_credit',
        value: res.value ?? 0,
        messageKey: res.messageKey,
        ...(availableBalance !== undefined ? { availableBalance } : {}),
      });
    }
  );

  // GET /api/user/quote
  userScope.get<{
    Querystring: {
      gb?: string;
      days?: string;
    };
  }>(
    '/api/user/quote',
    {
      config: {
        rateLimit: limits.standard,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (
        options.translationService &&
        typeof options.translationService.getSetting === 'function' &&
        !customVolumeEnabled(options.translationService)
      ) {
        return reply.code(403).send({
          error: 'Custom volume orders are currently disabled',
          code: 'CUSTOM_VOLUME_DISABLED',
        });
      }

      const minGb =
        typeof options.translationService?.getSettingNum === 'function'
          ? options.translationService.getSettingNum('custom_min_gb', 5)
          : 5;
      const maxGb =
        typeof options.translationService?.getSettingNum === 'function'
          ? options.translationService.getSettingNum('custom_max_gb', 500)
          : 500;
      const defaultDays =
        typeof options.translationService?.getSettingNum === 'function'
          ? options.translationService.getSettingNum('custom_default_days', 30)
          : 30;

      let gb = minGb;
      if (request.query.gb !== undefined && request.query.gb !== '') {
        const parsed = Number(request.query.gb);
        if (!Number.isSafeInteger(parsed) || parsed < minGb || parsed > maxGb) {
          return reply.code(400).send({
            error: `GB amount must be between ${minGb} and ${maxGb}`,
            code: 'INVALID_CUSTOM_BOUNDS',
          });
        }
        gb = parsed;
      }

      let days = defaultDays;
      if (request.query.days !== undefined && request.query.days !== '') {
        const parsed = Number(request.query.days);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 365) {
          return reply.code(400).send({
            error: 'Duration days must be between 1 and 365',
            code: 'INVALID_CUSTOM_BOUNDS',
          });
        }
        days = parsed;
      }

      const [activeDiscounts, userPolicy] = await Promise.all([
        safeListActiveDiscounts(options.catalogDiscountService),
        safeGetEffectiveUserPolicy(options.userGroupService, telegramId),
      ]);
      const now = new Date();

      if (options.pricingService) {
        try {
          if (typeof options.pricingService.resolveCustomPriceWithDiscount === 'function') {
            const priced = options.pricingService.resolveCustomPriceWithDiscount(
              gb,
              days,
              activeDiscounts,
              now,
              userPolicy
            );
            return reply.code(200).send({
              gbAmount: gb,
              durationDays: days,
              totalPrice: priced.effectivePrice,
              originalPrice: priced.originalPrice,
              effectivePrice: priced.effectivePrice,
              groupDiscountPercent: priced.groupDiscountPercent ?? 0,
              groupDiscountAmount: priced.groupDiscountAmount ?? 0,
              catalogDiscountAmount: priced.catalogDiscountAmount ?? 0,
              activeDiscountTitle: priced.activeDiscountTitle,
              discountExpiresAt: priced.discountExpiresAt
                ? priced.discountExpiresAt.toISOString()
                : null,
              pricePerGb: priced.pricePerGb,
              pricePerDay: priced.pricePerDay,
              tierId: priced.tierId ?? null,
            });
          }

          const quote = options.pricingService.getCustomPriceQuote(gb, days, userPolicy);
          const discount = userPolicy.allowCatalogDiscounts
            ? resolveBestCatalogDiscount(
                activeDiscounts,
                {
                  packageId: `custom_${gb}gb_${days}d`,
                  categoryId: null,
                  originalPrice: quote.totalPrice,
                },
                now
              )
            : {
                originalPrice: quote.totalPrice,
                effectivePrice: quote.totalPrice,
                discountAmount: 0,
                activeDiscountTitle: null,
                discountExpiresAt: null,
              };
          return reply.code(200).send({
            gbAmount: gb,
            durationDays: days,
            totalPrice: discount.effectivePrice,
            originalPrice: quote.originalPrice ?? discount.originalPrice,
            effectivePrice: discount.effectivePrice,
            groupDiscountPercent: quote.groupDiscountPercent ?? 0,
            groupDiscountAmount: quote.groupDiscountAmount ?? 0,
            catalogDiscountAmount: discount.discountAmount,
            activeDiscountTitle: discount.activeDiscountTitle,
            discountExpiresAt: discount.discountExpiresAt
              ? discount.discountExpiresAt.toISOString()
              : null,
            pricePerGb: quote.pricePerGb,
            pricePerDay: quote.pricePerDay,
            tierId: quote.tierId ?? null,
          });
        } catch (err: unknown) {
          return reply.code(400).send({
            error: err instanceof Error ? err.message : 'Invalid custom quote parameters',
            code: 'INVALID_CUSTOM_BOUNDS',
          });
        }
      }

      const basePricePerGb =
        typeof options.translationService?.getSettingNum === 'function'
          ? options.translationService.getSettingNum('price_per_gb', 5000)
          : 5000;
      const basePricePerDay =
        typeof options.translationService?.getSettingNum === 'function'
          ? options.translationService.getSettingNum('price_per_day', 0)
          : 0;
      const pricePerGb =
        userPolicy.customPricePerGb !== null ? userPolicy.customPricePerGb : basePricePerGb;
      const pricePerDay =
        userPolicy.customPricePerDay !== null ? userPolicy.customPricePerDay : basePricePerDay;
      const baseTotalPrice = gb * pricePerGb + days * pricePerDay;
      const effectiveCustomDiscPct = userPolicy.applyDiscountToCustomVolume
        ? userPolicy.discountPercent
        : 0;
      const groupDisc = applyGroupDiscount(baseTotalPrice, effectiveCustomDiscPct);
      const discount = userPolicy.allowCatalogDiscounts
        ? resolveBestCatalogDiscount(
            activeDiscounts,
            {
              packageId: `custom_${gb}gb_${days}d`,
              categoryId: null,
              originalPrice: groupDisc.finalAmount,
            },
            now
          )
        : {
            originalPrice: groupDisc.finalAmount,
            effectivePrice: groupDisc.finalAmount,
            discountAmount: 0,
            activeDiscountTitle: null,
            discountExpiresAt: null,
          };
      return reply.code(200).send({
        gbAmount: gb,
        durationDays: days,
        totalPrice: discount.effectivePrice,
        originalPrice: baseTotalPrice,
        effectivePrice: discount.effectivePrice,
        groupDiscountPercent: groupDisc.discountPercent,
        groupDiscountAmount: groupDisc.discountAmount,
        catalogDiscountAmount: discount.discountAmount,
        activeDiscountTitle: discount.activeDiscountTitle,
        discountExpiresAt: discount.discountExpiresAt
          ? discount.discountExpiresAt.toISOString()
          : null,
        pricePerGb,
        pricePerDay,
        tierId: null,
      });
    }
  );

  // POST /api/user/checkout
  userScope.post<{
    Body: CheckoutRequestBody;
  }>(
    '/api/user/checkout',
    {
      config: {
        rateLimit: limits.checkout,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (!options.purchaseCheckoutService) {
        return reply.code(500).send({ error: 'Purchase checkout service unavailable' });
      }

      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return reply.code(400).send({ error: 'Invalid checkout request', code: 'INVALID_REQUEST' });
      }

      if (
        body.kind !== undefined &&
        body.kind !== 'new_config' &&
        body.kind !== 'renew_config' &&
        body.kind !== 'extra_gb' &&
        body.kind !== 'extra_days'
      ) {
        return reply.code(400).send({ error: 'Invalid checkout kind', code: 'INVALID_REQUEST' });
      }
      const kind: 'new_config' | 'renew_config' | 'extra_gb' | 'extra_days' =
        body.kind ?? 'new_config';
      const isAddonKind = kind === 'extra_gb' || kind === 'extra_days';

      const isAdmin =
        Boolean(options.adminService?.isAdmin?.(telegramId)) ||
        Boolean(options.adminIds?.includes(telegramId));

      // Forced join applies to new purchases under `purchase_and_trial` (or `all`),
      // and NEVER blocks existing-service renewals (`renew_config`).
      if (kind === 'new_config' && !isAdmin && options.forcedJoinService) {
        const fjCheck = await options.forcedJoinService.checkMembership(telegramId, 'purchase');
        if (!fjCheck.allowed) {
          return reply.code(403).send({
            error: 'Channel membership required',
            code: 'CHANNEL_JOIN_REQUIRED',
            scope: fjCheck.scope,
            channels: fjCheck.missingChannels,
          });
        }
      }

      if (
        kind === 'new_config' &&
        (await contactVerificationService.shouldRequirePhoneForPurchase(
          telegramId,
          options.translationService
        ))
      ) {
        return reply.code(403).send({
          error: 'Phone verification is required before purchasing',
          code: 'PHONE_VERIFICATION_REQUIRED',
        });
      }

      let renewConfig:
        | NonNullable<
            Awaited<ReturnType<NonNullable<typeof options.configService>['getOwnedConfigById']>>
          >
        | undefined;
      if (kind === 'renew_config' || isAddonKind) {
        const configId = typeof body.configId === 'string' ? body.configId.trim() : '';
        if (!configId || !options.configService) {
          return reply.code(400).send({ error: 'configId is required', code: 'INVALID_REQUEST' });
        }
        const owned = await options.configService.getOwnedConfigById(telegramId, configId);
        if (!owned) {
          const anyConfig = await options.configService.getConfigById?.(configId);
          if (anyConfig) {
            return reply.code(403).send({ error: 'Forbidden', code: 'OWNER_MISMATCH' });
          }
          return reply.code(404).send({ error: 'Config not found', code: 'CONFIG_NOT_FOUND' });
        }
        renewConfig = owned;
      }

      if (!options.pricingService) {
        return reply.code(500).send({ error: 'Pricing service unavailable' });
      }

      const [activeDiscounts, userPolicy] = await Promise.all([
        safeListActiveDiscounts(options.catalogDiscountService),
        safeGetEffectiveUserPolicy(options.userGroupService, telegramId),
      ]);

      let pkg: PackageOption;
      let target: { panelId?: string; serviceId?: number };
      let afterCatalogPrice: number;
      let originalPrice: number;
      let totalPrePromoDiscount: number;
      let groupDiscountPercent: number;
      let groupDiscountAmount: number;
      let catalogDiscountAmount: number;
      let activeDiscountTitle: string | null;
      let discountExpiresAt: Date | null;
      let firstPurchaseApplied = false;
      let appliedUsdtRate: number | undefined;
      let isCustomPackage = false;

      if (isAddonKind) {
        const rawQty = Number(body.addon?.quantity);
        if (!Number.isSafeInteger(rawQty) || rawQty <= 0) {
          return reply.code(400).send({
            error: 'Valid add-on quantity is required',
            code: 'INVALID_ADDON_QUANTITY',
          });
        }
        if (renewConfig!.panelStatus === 'disabled') {
          return reply.code(409).send({
            error: 'Disabled config cannot receive add-ons',
            code: 'CONFIG_DISABLED_CANNOT_ADDON',
          });
        }
        if (kind === 'extra_gb') {
          const nowSec = Math.floor(Date.now() / 1000);
          const isExpiredByTime =
            renewConfig!.panelStatus !== 'on_hold' &&
            typeof renewConfig!.panelExpire === 'number' &&
            renewConfig!.panelExpire > 0 &&
            renewConfig!.panelExpire <= nowSec;
          if (renewConfig!.panelStatus === 'expired' || isExpiredByTime) {
            return reply.code(409).send({
              error: 'Expired config cannot add extra traffic',
              code: 'CONFIG_EXPIRED_CANNOT_ADD_GB',
            });
          }
          const normalizedLimit = normalizeDataLimit(renewConfig!.panelDataLimit);
          if (!normalizedLimit || normalizedLimit <= 0) {
            return reply.code(409).send({
              error: 'Unlimited config cannot add extra traffic',
              code: 'CONFIG_UNLIMITED_CANNOT_ADD_GB',
            });
          }
        } else {
          const hasFiniteOnHold =
            renewConfig!.panelStatus === 'on_hold' &&
            typeof renewConfig!.panelOnHoldExpireDuration === 'number' &&
            renewConfig!.panelOnHoldExpireDuration > 0;
          const hasFiniteExpire =
            typeof renewConfig!.panelExpire === 'number' && renewConfig!.panelExpire > 0;
          if (!hasFiniteOnHold && !hasFiniteExpire) {
            return reply.code(409).send({
              error: 'Never-expiring config cannot add extra days',
              code: 'CONFIG_NEVER_EXPIRES_CANNOT_ADD_DAYS',
            });
          }
        }
        let addonQuote;
        try {
          addonQuote = options.pricingService.getAddonQuote(kind, rawQty, userPolicy);
        } catch (err) {
          const code = err instanceof Error ? err.message : 'INVALID_ADDON_QUANTITY';
          return reply.code(400).send({ error: code, code });
        }
        pkg = {
          id: kind === 'extra_gb' ? `addon_gb_${rawQty}` : `addon_days_${rawQty}`,
          name: kind === 'extra_gb' ? `+${rawQty} GB` : `+${rawQty} Days`,
          gbAmount: kind === 'extra_gb' ? rawQty : 0,
          durationDays: kind === 'extra_days' ? rawQty : 0,
          price: addonQuote.finalPrice,
          panelId: renewConfig!.panelId,
          serviceId: renewConfig!.serviceId,
        };
        target = { panelId: renewConfig!.panelId, serviceId: renewConfig!.serviceId };
        afterCatalogPrice = addonQuote.finalPrice;
        originalPrice = addonQuote.originalPrice;
        totalPrePromoDiscount = addonQuote.groupDiscountAmount;
        groupDiscountPercent = addonQuote.groupDiscountPercent;
        groupDiscountAmount = addonQuote.groupDiscountAmount;
        catalogDiscountAmount = 0;
        activeDiscountTitle = null;
        discountExpiresAt = null;
      } else {
        const hasPackageId = typeof body.packageId === 'string' && body.packageId.trim().length > 0;
        const hasCustom =
          body.custom !== undefined && typeof body.custom === 'object' && body.custom !== null;
        isCustomPackage =
          hasCustom || (hasPackageId && /^custom_(\d+)gb_(\d+)d$/i.test(body.packageId!.trim()));

        if ((!hasPackageId && !hasCustom) || (hasPackageId && hasCustom)) {
          return reply
            .code(400)
            .send({ error: 'Provide either packageId or custom volume', code: 'INVALID_REQUEST' });
        }

        const isRenewal = kind === 'renew_config';
        const candidatePkg =
          hasPackageId && body.packageId
            ? options.pricingService.getPackageById(body.packageId)
            : undefined;
        const [isFirstPurchase, liveUsdRate] = await Promise.all([
          !isRenewal &&
          candidatePkg?.firstPurchasePrice !== undefined &&
          typeof options.walletService.hasCompletedPaidPurchase === 'function'
            ? options.walletService
                .hasCompletedPaidPurchase(telegramId)
                .then((hasPaid) => !hasPaid)
                .catch(() => false)
            : Promise.resolve(false),
          candidatePkg?.priceCurrency === 'USDT' &&
          typeof options.pricingService.getLiveUsdRate === 'function'
            ? options.pricingService.getLiveUsdRate().catch(() => null)
            : Promise.resolve(null),
        ]);

        const resolved = resolvePurchasePackage({
          packageId: hasPackageId ? body.packageId : undefined,
          custom: hasCustom ? body.custom : undefined,
          pricingService: options.pricingService,
          translationService: options.translationService,
          userPolicy,
          activeDiscounts,
          isRenewal,
          isFirstPurchase,
          liveUsdRate,
        });

        if (!resolved.success) {
          return reply.code(resolved.status).send({ error: resolved.error, code: resolved.code });
        }

        pkg = resolved.pkg;
        target = resolved.target;
        afterCatalogPrice = resolved.quotedAmount;
        originalPrice = resolved.originalPrice ?? afterCatalogPrice;
        totalPrePromoDiscount =
          resolved.discountAmount ?? Math.max(0, originalPrice - afterCatalogPrice);
        groupDiscountPercent = resolved.groupDiscountPercent ?? 0;
        groupDiscountAmount = resolved.groupDiscountAmount ?? 0;
        catalogDiscountAmount = resolved.catalogDiscountAmount ?? 0;
        activeDiscountTitle = resolved.activeDiscountTitle ?? null;
        discountExpiresAt = resolved.discountExpiresAt ?? null;
        firstPurchaseApplied = Boolean(resolved.firstPurchaseApplied);
        appliedUsdtRate = resolved.appliedUsdtRate;
      }

      if (
        renewConfig &&
        !isCustomPackage &&
        ((pkg.panelId !== undefined && pkg.panelId !== renewConfig.panelId) ||
          (pkg.serviceId !== undefined && pkg.serviceId !== renewConfig.serviceId))
      ) {
        return reply.code(400).send({
          error: 'Package does not match target service panel',
          code: 'PACKAGE_TARGET_MISMATCH',
        });
      }

      const checkoutPkg =
        pkg.price !== afterCatalogPrice ? { ...pkg, price: afterCatalogPrice } : pkg;

      let appliedPromo:
        | {
            code: string;
            type: string;
            finalAmount: number;
            discountAmount: number;
            bonusGb: number;
            finalGb: number;
          }
        | undefined;
      const rawPromoCode = typeof body.promoCode === 'string' ? body.promoCode.trim() : '';
      if (rawPromoCode) {
        if (!userPolicy.allowPromoCodes) {
          return reply.code(400).send({
            error: 'promo_not_allowed_for_group',
            code: 'PROMO_NOT_ALLOWED',
            messageKey: 'promo_not_allowed_for_group',
          });
        }
        if (typeof options.promoService?.quoteForPurchase !== 'function') {
          return reply
            .code(503)
            .send({ error: 'Promo service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        try {
          const quote = await options.promoService.quoteForPurchase(
            telegramId,
            rawPromoCode,
            afterCatalogPrice,
            pkg.gbAmount
          );
          if (kind === 'extra_days' && quote.type === 'gift_gb') {
            return reply.code(400).send({
              error: 'promo_invalid',
              code: 'PROMO_INVALID',
              messageKey: 'promo_invalid',
            });
          }
          appliedPromo = {
            code: quote.code,
            type: quote.type,
            finalAmount: quote.finalAmount,
            discountAmount: Math.max(0, afterCatalogPrice - quote.finalAmount),
            bonusGb: Math.max(0, quote.finalGbAmount - pkg.gbAmount),
            finalGb: quote.finalGbAmount,
          };
        } catch (err: unknown) {
          if (err instanceof PromoValidationError) {
            return reply.code(400).send({
              error: err.messageKey,
              code:
                err.messageKey === 'promo_not_purchase_code'
                  ? 'PROMO_GIFT_CREDIT_ONLY'
                  : err.messageKey === 'promo_not_allowed_for_group'
                    ? 'PROMO_NOT_ALLOWED'
                    : 'PROMO_INVALID',
              messageKey: err.messageKey,
            });
          }
          return reply.code(400).send({
            error: 'promo_redeem_failed',
            code: 'PROMO_INVALID',
            messageKey: 'promo_redeem_failed',
          });
        }
      }

      const quotedAmount = appliedPromo ? appliedPromo.finalAmount : afterCatalogPrice;

      const clientSpecifiedPrice = body.price !== undefined ? body.price : body.quotedAmount;
      if (clientSpecifiedPrice !== undefined) {
        if (typeof clientSpecifiedPrice !== 'number' || !Number.isFinite(clientSpecifiedPrice)) {
          return reply.code(400).send({
            error: 'Invalid client price',
            code: 'INVALID_REQUEST',
          });
        }
        if (clientSpecifiedPrice !== quotedAmount) {
          return reply.code(400).send({
            error: 'Client price mismatch with server quote',
            code: 'PRICE_MISMATCH',
          });
        }
      }

      let profile = await options.userService.findProfile(String(telegramId));
      if (!profile) {
        await options.walletService.getOrCreateUser(telegramId);
        profile = await options.userService.findProfile(String(telegramId));
      }

      if (!profile) {
        return reply.code(404).send({ error: 'User profile not found' });
      }

      const availableBalance = profile.balance - profile.reservedBalance;
      const creditLimit = userPolicy.creditLimit;
      const purchasingPower = Math.max(0, availableBalance + creditLimit);
      const shortfall = computePurchaseShortfall(quotedAmount, availableBalance, creditLimit);
      if (shortfall > 0) {
        return reply.code(409).send({
          error: 'Insufficient balance',
          code: 'INSUFFICIENT_BALANCE',
          deficit: shortfall,
          availableBalance,
          creditLimit,
          purchasingPower,
          price: quotedAmount,
          originalPrice,
          effectivePrice: afterCatalogPrice,
          groupDiscountPercent,
          groupDiscountAmount,
          catalogDiscountAmount,
          promoDiscountAmount: appliedPromo?.discountAmount ?? 0,
          bonusGb: appliedPromo?.bonusGb ?? 0,
        });
      }

      let requestedUsername: string | undefined;
      const customNameAllowed = options.translationService
        ? isCustomServiceNameAllowed(options.translationService, userPolicy)
        : userPolicy.allowCustomServiceName;
      if (
        kind === 'new_config' &&
        typeof body.requestedUsername === 'string' &&
        body.requestedUsername.trim().length > 0 &&
        customNameAllowed
      ) {
        const normalizedName = normalizeCustomServiceName(body.requestedUsername);
        if (!normalizedName) {
          return reply.code(400).send({
            error: 'Invalid custom service name',
            code: 'INVALID_CUSTOM_SERVICE_NAME',
          });
        }
        requestedUsername = normalizedName;
      }

      const resolvedTarget = renewConfig
        ? {
            panelId: renewConfig.panelId,
            serviceId: isCustomPackage
              ? renewConfig.serviceId
              : (pkg.serviceId ?? renewConfig.serviceId),
          }
        : target;

      const requestedUseNextPlan = body.useNextPlan === true;
      if (requestedUseNextPlan) {
        if (options.translationService && !nextPlansEnabled(options.translationService)) {
          return reply.code(400).send({
            error: 'Next plan reservation is currently disabled',
            code: 'NEXT_PLAN_NOT_SUPPORTED',
          });
        }
        if (kind !== 'renew_config' || !renewConfig) {
          return reply.code(400).send({
            error: 'Next plan reservation is only available for renewals',
            code: 'NEXT_PLAN_NOT_SUPPORTED',
          });
        }
        if (renewConfig.panelStatus !== 'active' && renewConfig.panelStatus !== 'on_hold') {
          return reply.code(409).send({
            error: 'Service must be active or on-hold to reserve a next plan',
            code: 'NEXT_PLAN_NOT_ELIGIBLE',
          });
        }
        const supportsNextPlan =
          typeof options.configService?.panelSupportsNextPlan === 'function'
            ? await options.configService
                .panelSupportsNextPlan(renewConfig.panelId)
                .catch(() => false)
            : false;
        if (!supportsNextPlan) {
          return reply.code(400).send({
            error: 'Panel does not support native next_plans',
            code: 'NEXT_PLAN_NOT_SUPPORTED',
          });
        }
      }

      let checkout;
      try {
        checkout = await options.purchaseCheckoutService.create({
          telegramId,
          kind,
          ...(renewConfig ? { configId: renewConfig.id } : {}),
          pkg: checkoutPkg,
          ...resolvedTarget,
          ...(appliedPromo ? { promoCode: appliedPromo.code } : {}),
          ...(requestedUsername ? { requestedUsername } : {}),
          ...(requestedUseNextPlan ? { useNextPlan: true } : {}),
          ...(firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
          ...(pkg.durationHours !== undefined ? { durationHours: pkg.durationHours } : {}),
          quotedAmount,
        });
      } catch (err: unknown) {
        if (
          err instanceof InventoryUnavailableError ||
          (err instanceof Error && err.name === 'InventoryUnavailableError')
        ) {
          const invErr = err as {
            code?: InventoryErrorCode;
            reason?: InventoryUnavailableReason;
          };
          return reply.code(409).send({
            error: err.message,
            code: invErr.code ?? 'OUT_OF_STOCK',
            reason: invErr.reason ?? 'package_out_of_stock',
          });
        }
        throw err;
      }

      const locale = await resolveUserLocale(telegramId, options);
      const defaultOnHold = options.translationService
        ? onHoldDefaultEnabled(options.translationService)
        : false;
      const defaultRollover = options.translationService
        ? renewalRolloverEnabled(options.translationService)
        : true;
      const rolloverEnabled = pkg.rolloverQuota ?? defaultRollover;
      const finalGb = appliedPromo ? appliedPromo.finalGb : checkout.gbAmount;
      const rolloverPreview =
        kind === 'renew_config' && renewConfig
          ? computeRolloverPreview({
              enabled: rolloverEnabled,
              addedGb: finalGb,
              addedDays: checkout.durationDays,
              ...(checkout.durationHours ? { addedHours: checkout.durationHours } : {}),
              dataLimitBytes: renewConfig.panelDataLimit,
              usedTrafficBytes: renewConfig.panelUsedTraffic,
              expireTimestampSec: renewConfig.panelExpire,
              status: renewConfig.panelStatus,
              onHoldExpireDurationSec: renewConfig.panelOnHoldExpireDuration ?? null,
            })
          : undefined;

      trackFunnelEvent('checkout_start');

      return reply.code(201).send({
        checkoutId: checkout.id,
        kind,
        ...(renewConfig
          ? { configId: renewConfig.id, configUsername: renewConfig.configUsername }
          : {}),
        name: localizePackageName(
          checkout.packageId,
          checkout.packageName,
          locale,
          options.translationService
        ),
        gb: checkout.gbAmount,
        bonusGb: appliedPromo?.bonusGb ?? 0,
        finalGb,
        days: checkout.durationDays,
        durationHours: checkout.durationHours ?? pkg.durationHours ?? null,
        checkoutNote: pkg.checkoutNote ?? null,
        firstPurchaseApplied,
        priceCurrency: pkg.priceCurrency ?? 'IRT',
        currencyPrice: pkg.currencyPrice ?? null,
        appliedUsdtRate: appliedUsdtRate ?? null,
        price: checkout.quotedAmount,
        basePrice: checkout.amount,
        quotedAmount: checkout.quotedAmount,
        originalPrice,
        effectivePrice: afterCatalogPrice,
        discountAmount: totalPrePromoDiscount,
        groupDiscountPercent,
        groupDiscountAmount,
        catalogDiscountAmount,
        activeDiscountTitle,
        discountExpiresAt: discountExpiresAt ? discountExpiresAt.toISOString() : null,
        promoCode: appliedPromo?.code ?? null,
        promoType: appliedPromo?.type ?? null,
        promoDiscountAmount: appliedPromo?.discountAmount ?? 0,
        requestedUsername: requestedUsername ?? null,
        startOnFirstUse: kind === 'new_config' ? (pkg.startOnFirstUse ?? defaultOnHold) : false,
        rolloverEnabled: kind === 'renew_config' ? rolloverEnabled : false,
        useNextPlan: Boolean(checkout.useNextPlan),
        ...(rolloverPreview ? { rolloverPreview } : {}),
        availableBalance,
        creditLimit,
        purchasingPower,
        expiresAt:
          checkout.expiresAt instanceof Date
            ? checkout.expiresAt.toISOString()
            : String(checkout.expiresAt),
      });
    }
  );

  // POST /api/user/checkout/:id/confirm
  userScope.post<{
    Params: { id: string };
  }>(
    '/api/user/checkout/:id/confirm',
    {
      config: {
        rateLimit: limits.confirm,
      },
    },
    async (request, reply) => {
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      if (!options.purchaseCheckoutService) {
        return reply.code(500).send({ error: 'Purchase checkout service unavailable' });
      }

      const { id } = request.params;
      let checkout;
      try {
        checkout = await options.purchaseCheckoutService.claim(id, telegramId);
      } catch (err: unknown) {
        if (
          err instanceof PurchaseCheckoutUnavailableError ||
          (err instanceof Error && err.name === 'PurchaseCheckoutUnavailableError')
        ) {
          const reason = (err as PurchaseCheckoutUnavailableError).reason;
          switch (reason) {
            case 'expired':
              return reply.code(410).send({ error: 'Checkout expired', code: 'CHECKOUT_EXPIRED' });
            case 'consumed':
              return reply
                .code(409)
                .send({ error: 'Checkout already consumed', code: 'CHECKOUT_CONSUMED' });
            case 'owner_mismatch':
              return reply
                .code(403)
                .send({ error: 'Checkout belongs to another user', code: 'OWNER_MISMATCH' });
            case 'missing':
              return reply
                .code(404)
                .send({ error: 'Checkout not found', code: 'CHECKOUT_NOT_FOUND' });
            case 'kind_mismatch':
              return reply
                .code(400)
                .send({ error: 'Checkout kind mismatch', code: 'CHECKOUT_KIND_MISMATCH' });
          }
        }
        throw err;
      }

      // Forced join applies ONLY to `new_config` purchases (never renewals).
      const isAdminAtConfirm =
        Boolean(options.adminService?.isAdmin?.(telegramId)) ||
        Boolean(options.adminIds?.includes(telegramId));
      if (checkout.kind === 'new_config' && !isAdminAtConfirm && options.forcedJoinService) {
        const fjCheck = await options.forcedJoinService.checkMembership(telegramId, 'purchase');
        if (!fjCheck.allowed) {
          await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);
          return reply.code(403).send({
            error: 'Channel membership required',
            code: 'CHANNEL_JOIN_REQUIRED',
            scope: fjCheck.scope,
            channels: fjCheck.missingChannels,
          });
        }
      }

      // P0-3 fix: Phone verification gate applies ONLY to `new_config` purchases (matches Telegram bot).
      // Existing subscribers renewing a config are never blocked at confirm time.
      if (
        checkout.kind === 'new_config' &&
        (await contactVerificationService.shouldRequirePhoneForPurchase(
          telegramId,
          options.translationService
        ))
      ) {
        await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);
        return reply.code(403).send({
          error: 'Phone verification is required before purchasing',
          code: 'PHONE_VERIFICATION_REQUIRED',
        });
      }

      // Re-check purchasing power (signed available balance + credit limit) >= checkout.quotedAmount
      const [profile, confirmPolicy] = await Promise.all([
        options.userService.findProfile(String(telegramId)),
        safeGetEffectiveUserPolicy(options.userGroupService, telegramId),
      ]);
      const availableBalance = profile ? profile.balance - profile.reservedBalance : 0;
      const creditLimit = confirmPolicy.creditLimit;
      const purchasingPower = Math.max(0, availableBalance + creditLimit);
      const shortfall = computePurchaseShortfall(
        checkout.quotedAmount,
        availableBalance,
        creditLimit
      );
      if (shortfall > 0) {
        await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);
        return reply.code(409).send({
          error: 'Insufficient balance',
          code: 'INSUFFICIENT_BALANCE',
          deficit: shortfall,
          availableBalance,
          creditLimit,
          purchasingPower,
          price: checkout.quotedAmount,
        });
      }

      const resolvedPkg =
        typeof options.pricingService?.getPackageById === 'function'
          ? options.pricingService.getPackageById(checkout.packageId)
          : undefined;
      const checkoutKind = checkout.kind as
        'new_config' | 'renew_config' | 'extra_gb' | 'extra_days';
      const isRenewal = checkoutKind === 'renew_config';
      const isAddon = checkoutKind === 'extra_gb' || checkoutKind === 'extra_days';
      const isExistingConfigOp = isRenewal || isAddon;

      // Fail-closed feature toggle checks at confirm time (in case admin toggled a
      // feature off after the user opened the checkout modal).
      if (options.translationService) {
        if (checkoutKind === 'extra_gb' && !addonExtraGbEnabled(options.translationService)) {
          await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);
          return reply.code(400).send({
            error: 'Extra GB add-on is currently disabled',
            code: 'ADDON_EXTRA_GB_DISABLED',
          });
        }
        if (checkoutKind === 'extra_days' && !addonExtraDaysEnabled(options.translationService)) {
          await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);
          return reply.code(400).send({
            error: 'Extra Days add-on is currently disabled',
            code: 'ADDON_EXTRA_DAYS_DISABLED',
          });
        }
        if (isRenewal && checkout.useNextPlan && !nextPlansEnabled(options.translationService)) {
          await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);
          return reply.code(400).send({
            error: 'Next plan reservation is currently disabled',
            code: 'NEXT_PLAN_NOT_SUPPORTED',
          });
        }
      }

      const defaultOnHold = options.translationService
        ? onHoldDefaultEnabled(options.translationService)
        : false;
      const startOnFirstUse =
        !isExistingConfigOp && (resolvedPkg?.startOnFirstUse ?? defaultOnHold);

      // Resolve config username & execute saga inside one try/catch so any
      // failure cleanly marks the checkout failed (except PurchaseOutcomePendingError).
      try {
        let configName: string;
        let configUserLabel: string | null = null;
        let remainingDaysBeforeRenewal: number | null = null;
        let prePurchaseHadPaidOrder = false;
        if (
          !isExistingConfigOp &&
          typeof options.walletService.hasCompletedPaidPurchase === 'function'
        ) {
          prePurchaseHadPaidOrder = await options.walletService
            .hasCompletedPaidPurchase(telegramId)
            .catch(() => true);
        }
        if (isExistingConfigOp) {
          const targetConfig =
            checkout.configId && options.configService
              ? await options.configService.getOwnedConfigById(telegramId, checkout.configId)
              : undefined;
          if (!targetConfig || targetConfig.panelId !== checkout.panelId) {
            await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);
            return reply.code(403).send({ error: 'Config not owned', code: 'OWNER_MISMATCH' });
          }
          configName = targetConfig.configUsername;
          configUserLabel = targetConfig.userLabel ?? null;
          if (isRenewal) {
            remainingDaysBeforeRenewal = computeRemainingDaysBeforeExpiry(
              targetConfig.panelExpire,
              targetConfig.panelStatus
            );
          }
        } else if (
          checkout.requestedUsername &&
          typeof options.configService?.resolveCustomConfigName === 'function'
        ) {
          configName = await options.configService.resolveCustomConfigName(
            checkout.requestedUsername,
            checkout.panelId ?? undefined
          );
        } else if (typeof options.configService?.generateConfigName === 'function') {
          configName = await options.configService.generateConfigName(
            telegramId,
            checkout.panelId ?? undefined
          );
        } else {
          configName = `u${telegramId}_${Date.now()}`;
        }

        const result = await options.walletService.executePurchaseSaga({
          telegramId,
          amount: checkout.amount,
          maxAmount: checkout.quotedAmount,
          type: checkoutKind,
          configUsername: configName,
          gbAmount: checkout.gbAmount,
          durationDays: checkout.durationDays,
          ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
          panelId: checkout.panelId,
          serviceId: checkout.serviceId,
          packageId: checkout.packageId,
          packageName: checkout.packageName,
          checkoutId: checkout.id,
          ...(checkout.promoCode ? { promoCode: checkout.promoCode } : {}),
          ...(!isExistingConfigOp && resolvedPkg?.startOnFirstUse !== undefined
            ? { startOnFirstUse: resolvedPkg.startOnFirstUse }
            : {}),
          ...(isRenewal && resolvedPkg?.rolloverQuota !== undefined
            ? { rolloverQuota: resolvedPkg.rolloverQuota }
            : {}),
          ...(!isAddon && resolvedPkg?.ipLimit !== undefined
            ? { ipLimit: resolvedPkg.ipLimit }
            : {}),
          ...(!isAddon && resolvedPkg?.speedLimitKbps !== undefined
            ? { speedLimitKbps: resolvedPkg.speedLimitKbps }
            : {}),
          ...(!isAddon && resolvedPkg?.dataLimitResetStrategy !== undefined
            ? { dataLimitResetStrategy: resolvedPkg.dataLimitResetStrategy }
            : {}),
          ...(isRenewal && checkout.useNextPlan ? { useNextPlan: true } : {}),
          ...(!isExistingConfigOp && checkout.firstPurchaseApplied
            ? { firstPurchaseApplied: true }
            : {}),
        });

        await safeRecordCheckoutCompleted(options.purchaseCheckoutService, checkout.id);
        trackFunnelEvent('purchase_confirm');

        if (options.reportGroupService) {
          if (!isExistingConfigOp) {
            void options.reportGroupService
              .notifyPurchase({
                telegramId,
                configUsername: result.configUsername,
                packageName: checkout.packageName,
                amount: checkout.quotedAmount,
                gbAmount: checkout.gbAmount,
                durationDays: checkout.durationDays,
                ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
                source: 'webapp',
              })
              .catch(() => {});
          } else {
            void options.reportGroupService
              .notifyRenewalOrAddon({
                telegramId,
                configUsername: result.configUsername,
                kind: checkoutKind as 'renew_config' | 'extra_gb' | 'extra_days',
                packageName: checkout.packageName,
                amount: checkout.quotedAmount,
                gbAmount: checkout.gbAmount,
                durationDays: checkout.durationDays,
                ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
                queuedAsNextPlan: Boolean(result.queuedAsNextPlan),
                source: 'webapp',
              })
              .catch(() => {});
          }
        }

        // Award qualifying purchase / early-renewal gifts (non-blocking on error, idempotent by intentId)
        const grantedGifts =
          !isAddon &&
          result.intentId &&
          typeof options.purchaseGiftService?.grantForCompletedPurchase === 'function'
            ? await options.purchaseGiftService
                .grantForCompletedPurchase({
                  purchaseIntentId: result.intentId,
                  telegramId,
                  kind: isRenewal ? 'renew_config' : 'new_config',
                  packageId: checkout.packageId,
                  categoryId: resolvedPkg?.categoryId ?? null,
                  configUsername: result.configUsername,
                  panelId: checkout.panelId,
                  isFirstPurchase: !isRenewal && !prePurchaseHadPaidOrder,
                  remainingDaysBeforeRenewal,
                })
                .catch(() => [])
            : [];

        // Mirror permanent subscription artifact to user's Telegram chat (non-blocking)
        if (!isAddon && options.botApi && options.translationService) {
          let artifactGbAmount = checkout.gbAmount;
          if (
            checkout.gbAmount > 0 &&
            checkout.promoCode &&
            typeof options.promoService?.getPromoCode === 'function'
          ) {
            try {
              const appliedPromoRecord = await options.promoService.getPromoCode(
                checkout.promoCode
              );
              if (appliedPromoRecord?.type === 'gift_gb' && appliedPromoRecord.value > 0) {
                artifactGbAmount += appliedPromoRecord.value;
              }
            } catch {
              // keep base gbAmount on lookup failure
            }
          }
          void sendWebAppConfigArtifact(
            options.botApi,
            {
              userService: options.userService,
              translationService: options.translationService,
            },
            {
              telegramId,
              kind: isRenewal ? 'renew_config' : 'new_config',
              configUsername: result.configUsername,
              userLabel: configUserLabel,
              configId: checkout.configId ?? undefined,
              subUrl: result.subUrl,
              gbAmount: artifactGbAmount,
              durationDays: checkout.durationDays,
              ...(checkout.durationHours ? { durationHours: checkout.durationHours } : {}),
              startOnFirstUse,
              webAppUrl: options.webAppUrl,
            }
          );
        }

        let availableBalanceAfter = availableBalance - checkout.quotedAmount;
        if (typeof options.walletService.getAvailableBalance === 'function') {
          try {
            availableBalanceAfter = await options.walletService.getAvailableBalance(telegramId);
          } catch {
            // Fall back to computed post-charge balance
          }
        }

        return reply.code(200).send({
          success: true,
          kind: checkoutKind,
          ...(checkout.configId ? { configId: checkout.configId } : {}),
          configUsername: result.configUsername,
          subUrl: result.subUrl,
          handoffToken:
            result.subUrl && options.sessionSecret
              ? sealSmartConnectToken(
                  { subUrl: result.subUrl, label: configUserLabel || result.configUsername },
                  options.sessionSecret
                )
              : null,
          startOnFirstUse,
          queuedAsNextPlan: Boolean(result.queuedAsNextPlan),
          nextPlansCount: result.nextPlansCount ?? null,
          ...(grantedGifts.length > 0 ? { grantedGifts } : {}),
          availableBalanceAfter,
          creditLimit,
          purchasingPowerAfter: Math.max(0, availableBalanceAfter + creditLimit),
        });
      } catch (err: unknown) {
        const isOutcomePending =
          err instanceof PurchaseOutcomePendingError ||
          (err instanceof Error &&
            (err.name === 'PurchaseOutcomePendingError' ||
              (err as { code?: unknown }).code === 'PURCHASE_OUTCOME_PENDING'));

        if (isOutcomePending) {
          return reply.code(202).send({
            error: 'being verified, funds stay reserved',
            message: 'being verified, funds stay reserved',
            code: 'PURCHASE_OUTCOME_PENDING',
          });
        }

        trackFunnelEvent('purchase_failed');
        await safeRecordCheckoutFailed(options.purchaseCheckoutService, checkout.id);

        if (
          err instanceof InventoryUnavailableError ||
          (err instanceof Error && err.name === 'InventoryUnavailableError')
        ) {
          const invErr = err as {
            code?: InventoryErrorCode;
            reason?: InventoryUnavailableReason;
          };
          return reply.code(409).send({
            error: err.message,
            code: invErr.code ?? 'OUT_OF_STOCK',
            reason: invErr.reason ?? 'package_out_of_stock',
          });
        }

        if (
          err instanceof PurchaseInProgressError ||
          (err instanceof Error &&
            (err.name === 'PurchaseInProgressError' ||
              (err as { code?: unknown }).code === 'PURCHASE_IN_PROGRESS'))
        ) {
          return reply.code(409).send({
            error: 'Purchase already in progress',
            code: 'PURCHASE_IN_PROGRESS',
          });
        }

        if (
          err instanceof RebeccaOriginDownError ||
          (err instanceof Error &&
            (err.name === 'RebeccaOriginDownError' ||
              (err.cause instanceof Error && err.cause.name === 'RebeccaOriginDownError')))
        ) {
          return reply.code(503).send({
            error: 'Panel is temporarily unavailable',
            code: 'PANEL_DOWN',
          });
        }

        if (
          err instanceof Error &&
          (err.message === 'INSUFFICIENT_BALANCE' ||
            (err as { code?: unknown }).code === 'INSUFFICIENT_BALANCE')
        ) {
          return reply.code(409).send({
            error: 'Insufficient balance',
            code: 'INSUFFICIENT_BALANCE',
          });
        }

        if (
          err instanceof Error &&
          (err.message === 'PURCHASE_QUOTE_CHANGED' ||
            (err as { code?: unknown }).code === 'PURCHASE_QUOTE_CHANGED')
        ) {
          return reply.code(409).send({
            error: 'Purchase quote has changed',
            code: 'PURCHASE_QUOTE_CHANGED',
          });
        }

        if (
          err instanceof Error &&
          (err.message === 'FIRST_PURCHASE_ALREADY_USED' ||
            (err as { code?: unknown }).code === 'FIRST_PURCHASE_ALREADY_USED')
        ) {
          return reply.code(409).send({
            error: 'First-purchase discount has already been used',
            code: 'FIRST_PURCHASE_ALREADY_USED',
          });
        }

        if (err instanceof PromoValidationError) {
          return reply.code(400).send({
            error: err.messageKey,
            code:
              err.messageKey === 'promo_not_purchase_code'
                ? 'PROMO_GIFT_CREDIT_ONLY'
                : err.messageKey === 'promo_not_allowed_for_group'
                  ? 'PROMO_NOT_ALLOWED'
                  : 'PROMO_INVALID',
            messageKey: err.messageKey,
          });
        }

        if (
          err instanceof Error &&
          (err.message === 'NEXT_PLAN_NOT_ELIGIBLE' ||
            err.message === 'NEXT_PLAN_REQUIRES_ACTIVE_CONFIG' ||
            (err as { code?: unknown }).code === 'NEXT_PLAN_NOT_ELIGIBLE')
        ) {
          return reply.code(409).send({
            error: 'Service is not eligible for next-plan reservation',
            code: 'NEXT_PLAN_NOT_ELIGIBLE',
          });
        }

        if (err instanceof Error) {
          const msg = err.message;
          if (msg === 'USER_BANNED') {
            return reply.code(403).send({ error: 'User is banned', code: 'USER_BANNED' });
          }
          if (msg === 'CONFIG_NOT_FOUND') {
            return reply.code(404).send({ error: 'Service not found', code: 'CONFIG_NOT_FOUND' });
          }
          if (msg === 'CONFIG_NOT_OWNED') {
            return reply.code(403).send({ error: 'Forbidden', code: 'OWNER_MISMATCH' });
          }
          if (msg === 'CONFIG_DISABLED_CANNOT_RENEW' || msg === 'CONFIG_DISABLED_CANNOT_ADDON') {
            return reply.code(403).send({ error: msg, code: msg });
          }
          if (
            msg === 'CONFIG_EXPIRED_CANNOT_ADD_GB' ||
            msg === 'CONFIG_UNLIMITED_CANNOT_ADD_GB' ||
            msg === 'CONFIG_NEVER_EXPIRES_CANNOT_ADD_DAYS' ||
            msg === 'INVALID_DURATION_DAYS' ||
            msg === 'INVALID_CUSTOM_SERVICE_NAME'
          ) {
            return reply.code(400).send({ error: msg, code: msg });
          }
          if (
            msg === 'CUSTOM_SERVICE_NAME_UNAVAILABLE' ||
            msg === 'GENERATED_CONFIG_NAME_UNAVAILABLE' ||
            msg === 'CONFIG_COUNTER_EXHAUSTED' ||
            msg === 'CONFIG_BINDING_CONFLICT' ||
            msg === 'CONFIG_OWNERSHIP_LOST' ||
            err.name === 'PurchaseIntentAlreadySettledError'
          ) {
            return reply.code(409).send({
              error: msg,
              code:
                err.name === 'PurchaseIntentAlreadySettledError' ? 'PURCHASE_ALREADY_SETTLED' : msg,
            });
          }
          if (/^Cannot (?:add traffic|add days|renew configuration) in /u.test(msg)) {
            return reply.code(409).send({ error: msg, code: 'CONFIG_STATE_INVALID' });
          }
          if (
            err.name === 'ConfigIncarnationUnverifiedError' ||
            err.name === 'RebeccaPanelNotConfiguredError' ||
            msg === 'PANEL_PURCHASE_RESULT_MISSING' ||
            msg.startsWith('CONFIG_COUNTER_SYNC_FAILED:')
          ) {
            return reply.code(503).send({
              error: 'Panel is temporarily unavailable',
              code: 'PANEL_DOWN',
            });
          }
        }

        return reply.code(500).send({
          error: 'Purchase failed',
          code: 'PURCHASE_FAILED',
        });
      }
    }
  );
}
