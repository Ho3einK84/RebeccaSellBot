import type { TranslationService } from './TranslationService.js';
import type { ExchangeRateClient, LiveUsdRateResult } from '../../infra/ExchangeRateClient.js';
import {
  addonExtraDaysEnabled,
  addonExtraDaysMax,
  addonExtraDaysMin,
  addonExtraDaysPricePerDay,
  addonExtraGbEnabled,
  addonExtraGbMax,
  addonExtraGbMin,
  addonExtraGbPricePerGb,
  currencyPriceRoundingStep,
  currencyRateMaxAgeMinutes,
  type CurrencyRoundingStep,
} from './FeatureSettings.js';
import {
  resolveBestCatalogDiscount,
  safeListActiveDiscounts,
  type CatalogDiscountRule,
  type CatalogDiscountService,
  type ResolvedCatalogDiscount,
} from './CatalogDiscountService.js';
import type { EffectiveUserGroupPolicy } from './UserGroupService.js';
import type { RebeccaDataLimitResetStrategy } from './RebeccaService.js';

export const VALID_PACKAGE_RESET_STRATEGIES = [
  'no_reset',
  'day',
  'week',
  'month',
  'year',
] as const satisfies readonly RebeccaDataLimitResetStrategy[];
export const VALID_PACKAGE_CURRENCIES = ['IRT', 'USDT'] as const;
export type PackagePriceCurrency = (typeof VALID_PACKAGE_CURRENCIES)[number];
export const MAX_PACKAGE_IP_LIMIT = 100;
export const MAX_PACKAGE_SPEED_LIMIT_KBPS = 10_000_000;
export const MAX_DURATION_HOURS = 720;
export const MAX_CHECKOUT_NOTE_LENGTH = 400;
export const MAX_CURRENCY_PRICE_USDT = 100_000;

export function isValidPackageResetStrategy(
  value: unknown
): value is RebeccaDataLimitResetStrategy {
  return (
    typeof value === 'string' &&
    (VALID_PACKAGE_RESET_STRATEGIES as readonly string[]).includes(value)
  );
}

export function isValidPackageCurrency(value: unknown): value is PackagePriceCurrency {
  return value === 'IRT' || value === 'USDT';
}

/** Resolve exact validity duration in seconds (`durationHours * 3600` when hourly, else `durationDays * 86400`). */
export function resolvePackageDurationSeconds(
  pkg: Pick<PackageOption, 'durationDays' | 'durationHours'>
): number {
  if (
    typeof pkg.durationHours === 'number' &&
    Number.isSafeInteger(pkg.durationHours) &&
    pkg.durationHours >= 1
  ) {
    return pkg.durationHours * 3_600;
  }
  return Math.max(1, Math.trunc(pkg.durationDays)) * 86_400;
}

/** Human-readable localized duration string supporting hourly and daily packages. */
export function formatPackageDuration(
  pkg: Pick<PackageOption, 'durationDays' | 'durationHours'>,
  locale: 'fa' | 'en' = 'fa'
): string {
  const numLocale = locale === 'fa' ? 'fa-IR' : 'en-US';
  if (
    typeof pkg.durationHours === 'number' &&
    Number.isSafeInteger(pkg.durationHours) &&
    pkg.durationHours >= 1
  ) {
    const h = pkg.durationHours.toLocaleString(numLocale);
    return locale === 'fa' ? `${h} ساعت` : `${h}h`;
  }
  const d = Math.max(1, Math.trunc(pkg.durationDays)).toLocaleString(numLocale);
  return locale === 'fa' ? `${d} روز` : `${d}d`;
}

/** Round a positive raw Toman amount cleanly to the nearest configured step (minimum 1 step). */
export function roundTomanByStep(rawToman: number, step: CurrencyRoundingStep = 1_000): number {
  const safeStep = step === 100 || step === 1_000 || step === 10_000 ? step : 1_000;
  if (!Number.isFinite(rawToman) || rawToman <= 0) return safeStep;
  const rounded = Math.round(rawToman / safeStep) * safeStep;
  if (!Number.isSafeInteger(rounded) || rounded > Number.MAX_SAFE_INTEGER) {
    return Math.floor(Number.MAX_SAFE_INTEGER / safeStep) * safeStep;
  }
  return Math.max(safeStep, rounded);
}

export type DynamicCurrencyPriceResolution =
  | {
      available: true;
      priceToman: number;
      priceCurrency: PackagePriceCurrency;
      currencyPrice?: number;
      appliedUsdtRate?: number;
    }
  | {
      available: false;
      reason: 'currency_rate_unavailable' | 'currency_rate_stale';
      priceCurrency: 'USDT';
      currencyPrice: number;
    };

/**
 * Fail-closed currency-to-Toman resolver for USDT-denominated packages.
 * If `priceCurrency === 'USDT'` and live rate is missing, out of sanity bounds,
 * or older than `maxAgeMs`, marks the package unavailable rather than guessing.
 */
export function resolveDynamicCurrencyTomanPrice(
  pkg: Pick<PackageOption, 'price' | 'priceCurrency' | 'currencyPrice'>,
  liveRate: LiveUsdRateResult | null | undefined,
  options?: {
    roundingStep?: CurrencyRoundingStep;
    maxAgeMs?: number;
    nowMs?: number;
  }
): DynamicCurrencyPriceResolution {
  if (pkg.priceCurrency !== 'USDT') {
    return {
      available: true,
      priceToman: pkg.price,
      priceCurrency: 'IRT',
    };
  }
  const usdtPrice = pkg.currencyPrice;
  if (typeof usdtPrice !== 'number' || !Number.isFinite(usdtPrice) || usdtPrice <= 0) {
    return {
      available: false,
      reason: 'currency_rate_unavailable',
      priceCurrency: 'USDT',
      currencyPrice: 0,
    };
  }
  if (
    !liveRate ||
    !Number.isSafeInteger(liveRate.rateToman) ||
    liveRate.rateToman < 10_000 ||
    liveRate.rateToman > 5_000_000 ||
    !(liveRate.fetchedAt instanceof Date) ||
    Number.isNaN(liveRate.fetchedAt.getTime())
  ) {
    return {
      available: false,
      reason: 'currency_rate_unavailable',
      priceCurrency: 'USDT',
      currencyPrice: usdtPrice,
    };
  }
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? 60 * 60 * 1000;
  if (nowMs - liveRate.fetchedAt.getTime() > maxAgeMs) {
    return {
      available: false,
      reason: 'currency_rate_stale',
      priceCurrency: 'USDT',
      currencyPrice: usdtPrice,
    };
  }
  // Compute exact integer Toman from micro-USDT via BigInt to eliminate float drift/overflow.
  const microUsdt = Math.round(usdtPrice * 1_000_000);
  if (!Number.isSafeInteger(microUsdt) || microUsdt <= 0) {
    return {
      available: false,
      reason: 'currency_rate_unavailable',
      priceCurrency: 'USDT',
      currencyPrice: usdtPrice,
    };
  }
  const scaled = BigInt(microUsdt) * BigInt(liveRate.rateToman);
  const exactTomanBig = (scaled + 500_000n) / 1_000_000n;
  const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);
  if (exactTomanBig <= 0n || exactTomanBig > maxSafeBig) {
    return {
      available: false,
      reason: 'currency_rate_unavailable',
      priceCurrency: 'USDT',
      currencyPrice: usdtPrice,
    };
  }
  const step = options?.roundingStep ?? 1_000;
  const safeStepBig = BigInt(step === 100 || step === 1_000 || step === 10_000 ? step : 1_000);
  const roundedBig = ((exactTomanBig + safeStepBig / 2n) / safeStepBig) * safeStepBig;
  const finalBig = roundedBig < safeStepBig ? safeStepBig : roundedBig;
  if (finalBig > maxSafeBig) {
    return {
      available: false,
      reason: 'currency_rate_unavailable',
      priceCurrency: 'USDT',
      currencyPrice: usdtPrice,
    };
  }
  const priceToman = Number(finalBig);
  return {
    available: true,
    priceToman,
    priceCurrency: 'USDT',
    currencyPrice: usdtPrice,
    appliedUsdtRate: liveRate.rateToman,
  };
}

export type GroupPricingPolicyInput = Pick<
  EffectiveUserGroupPolicy,
  | 'discountPercent'
  | 'applyDiscountToCustomVolume'
  | 'customPricePerGb'
  | 'customPricePerDay'
  | 'allowCatalogDiscounts'
>;

export interface PackageOption {
  id: string;
  name: string;
  gbAmount: number;
  durationDays: number;
  /** Optional exact hourly duration (`1..720` hours) for short-term/hourly plans. */
  durationHours?: number;
  price: number; // configured currency minor unit (IRT Toman)
  /** Optional promotional price in Toman for users with 0 prior completed non-refunded paid purchases (new purchase only). */
  firstPurchasePrice?: number;
  /** Whether the package is active at all. Defaults to true. */
  enabled?: boolean;
  /** Whether the package is shown and purchasable for new subscriptions in the shop. Defaults to true. */
  forPurchase?: boolean;
  /** Whether the package is shown and selectable for renewing existing subscriptions. Defaults to true. */
  forRenewal?: boolean;
  /** Optional pre-invoice note shown to buyers on the checkout review screen. */
  checkoutNote?: string;
  /** Pricing currency: `'IRT'` (default fixed Toman) or `'USDT'` (live-rate Toman conversion, fail-closed). */
  priceCurrency?: PackagePriceCurrency;
  /** Package price in USDT when `priceCurrency === 'USDT'`. */
  currencyPrice?: number;
  /** Creation target. Missing values preserve legacy packages via the runtime default target. */
  panelId?: string;
  serviceId?: number;
  /** Optional category ID reference. */
  categoryId?: string;
  /** Optional per-package override for Rebecca `on_hold` (start validity on first connection). */
  startOnFirstUse?: boolean;
  /** Optional per-package override for renewal traffic/time rollover. */
  rolloverQuota?: boolean;
  /** Optional Rebecca concurrent IP limit (0 = unlimited/default, 1..100). */
  ipLimit?: number;
  /** Optional Rebecca per-user speed cap in Kbps (0 = unlimited/default, up to 10,000,000). */
  speedLimitKbps?: number;
  /** Optional Rebecca automatic traffic reset cadence (`no_reset` | `day` | `week` | `month` | `year`). */
  dataLimitResetStrategy?: RebeccaDataLimitResetStrategy;
}

export interface AddonConfigSummary {
  extraGb: {
    enabled: boolean;
    pricePerGb: number;
    minGb: number;
    maxGb: number;
  };
  extraDays: {
    enabled: boolean;
    pricePerDay: number;
    minDays: number;
    maxDays: number;
  };
}

export interface AddonPriceQuote {
  kind: 'extra_gb' | 'extra_days';
  quantity: number;
  unitPrice: number;
  originalPrice: number;
  finalPrice: number;
  groupDiscountPercent: number;
  groupDiscountAmount: number;
}

export interface PackagePricingContext {
  /** True when evaluating for a user with zero prior completed non-refunded paid purchases. */
  isFirstPurchase?: boolean;
  /** True when evaluating for a renewal (`firstPurchasePrice` is never applied on renewals). */
  isRenewal?: boolean;
  /** Optional live USDT/Toman rate used for `priceCurrency === 'USDT'` packages. */
  liveUsdRate?: LiveUsdRateResult | null;
  /** Toman rounding step for USDT conversions (`100` | `1000` | `10000`). */
  roundingStep?: CurrencyRoundingStep;
  /** Maximum acceptable age (ms) for `liveUsdRate` before fail-closed rejection. */
  maxRateAgeMs?: number;
}

export interface CustomPriceQuote {
  totalPrice: number;
  volumePrice: number;
  durationPrice: number;
  pricePerGb: number;
  pricePerDay: number;
  tierId?: string;
  overrideId?: string;
  originalPrice?: number;
  groupDiscountPercent?: number;
  groupDiscountAmount?: number;
}

export interface DiscountedPackageOption extends PackageOption {
  originalPrice: number;
  effectivePrice: number;
  discountAmount: number;
  firstPurchaseApplied?: boolean;
  appliedUsdtRate?: number;
  currencyUnavailable?: boolean;
  currencyUnavailableReason?: 'currency_rate_unavailable' | 'currency_rate_stale';
  groupDiscountPercent?: number;
  groupDiscountAmount?: number;
  catalogDiscountAmount?: number;
  activeDiscountId: string | null;
  activeDiscountTitle: string | null;
  discountExpiresAt: Date | null;
}

export interface DiscountedCustomPriceQuote extends CustomPriceQuote {
  originalPrice: number;
  effectivePrice: number;
  discountAmount: number;
  groupDiscountPercent?: number;
  groupDiscountAmount?: number;
  catalogDiscountAmount?: number;
  activeDiscountId: string | null;
  activeDiscountTitle: string | null;
  discountExpiresAt: Date | null;
}

/**
 * Apply an integer user-group discount percentage (0..90%) safely without float overflow.
 */
export function applyGroupDiscount(
  amount: number,
  discountPercent: number | null | undefined
): { finalAmount: number; discountAmount: number; discountPercent: number } {
  const safeAmount = Number.isSafeInteger(amount) && amount > 0 ? amount : 0;
  const pct =
    typeof discountPercent === 'number' && Number.isFinite(discountPercent)
      ? Math.max(0, Math.min(90, Math.trunc(discountPercent)))
      : 0;
  if (safeAmount === 0 || pct === 0) {
    return { finalAmount: safeAmount, discountAmount: 0, discountPercent: 0 };
  }
  const discountAmount = Math.min(safeAmount, Number((BigInt(safeAmount) * BigInt(pct)) / 100n));
  return {
    finalAmount: Math.max(0, safeAmount - discountAmount),
    discountAmount,
    discountPercent: pct,
  };
}

export interface PackagePolicyPricingResult {
  originalPrice: number;
  effectivePrice: number;
  firstPurchaseApplied: boolean;
  appliedUsdtRate?: number;
  currencyUnavailable: boolean;
  currencyUnavailableReason?: 'currency_rate_unavailable' | 'currency_rate_stale';
  groupDiscountPercent: number;
  groupDiscountAmount: number;
  catalogDiscount: ResolvedCatalogDiscount;
}

/**
 * Pure single source of truth for resolving package price under live USDT conversion
 * (fail-closed), optional first-purchase pricing (new purchases only), user-group
 * discount policy, and active catalog/flash discounts.
 */
export function resolvePackagePolicyPricing(
  pkg: Pick<
    PackageOption,
    'id' | 'price' | 'categoryId' | 'firstPurchasePrice' | 'priceCurrency' | 'currencyPrice'
  >,
  activeDiscounts: readonly CatalogDiscountRule[] = [],
  userPolicy?: Partial<GroupPricingPolicyInput> | null,
  now = new Date(),
  context?: PackagePricingContext
): PackagePolicyPricingResult {
  const currencyRes = resolveDynamicCurrencyTomanPrice(pkg, context?.liveUsdRate, {
    roundingStep: context?.roundingStep,
    maxAgeMs: context?.maxRateAgeMs,
    nowMs: now.getTime(),
  });
  if (!currencyRes.available) {
    return {
      originalPrice: pkg.price,
      effectivePrice: pkg.price,
      firstPurchaseApplied: false,
      currencyUnavailable: true,
      currencyUnavailableReason: currencyRes.reason,
      groupDiscountPercent: 0,
      groupDiscountAmount: 0,
      catalogDiscount: {
        originalPrice: pkg.price,
        effectivePrice: pkg.price,
        discountAmount: 0,
        activeDiscountId: null,
        activeDiscountTitle: null,
        discountExpiresAt: null,
      },
    };
  }

  const baseMarketPrice = currencyRes.priceToman;
  const applyFirstPurchase =
    Boolean(context?.isFirstPurchase) &&
    !context?.isRenewal &&
    typeof pkg.firstPurchasePrice === 'number' &&
    Number.isSafeInteger(pkg.firstPurchasePrice) &&
    pkg.firstPurchasePrice > 0 &&
    pkg.firstPurchasePrice < baseMarketPrice;
  const startingPrice = applyFirstPurchase ? pkg.firstPurchasePrice! : baseMarketPrice;

  const groupDisc = applyGroupDiscount(startingPrice, userPolicy?.discountPercent);
  const allowCatalog = userPolicy?.allowCatalogDiscounts ?? true;
  const catalogDiscount: ResolvedCatalogDiscount = allowCatalog
    ? resolveBestCatalogDiscount(
        activeDiscounts,
        {
          packageId: pkg.id,
          categoryId: pkg.categoryId ?? null,
          originalPrice: groupDisc.finalAmount,
        },
        now
      )
    : {
        originalPrice: groupDisc.finalAmount,
        effectivePrice: groupDisc.finalAmount,
        discountAmount: 0,
        activeDiscountId: null,
        activeDiscountTitle: null,
        discountExpiresAt: null,
      };
  return {
    originalPrice: baseMarketPrice,
    effectivePrice: catalogDiscount.effectivePrice,
    firstPurchaseApplied: applyFirstPurchase,
    ...(currencyRes.appliedUsdtRate !== undefined
      ? { appliedUsdtRate: currencyRes.appliedUsdtRate }
      : {}),
    currencyUnavailable: false,
    groupDiscountPercent: groupDisc.discountPercent,
    groupDiscountAmount: groupDisc.discountAmount,
    catalogDiscount,
  };
}

/**
 * Pure single source of truth for resolving the displayed/effective per-GB rate
 * for custom volume under a user's group policy (`customPricePerGb` +
 * `applyDiscountToCustomVolume`).
 */
export function resolveEffectiveCustomPerGbRate(
  basePricePerGb: number,
  userPolicy?: Partial<GroupPricingPolicyInput> | null
): number {
  const rawRate = userPolicy?.customPricePerGb ?? basePricePerGb;
  const effectiveCustomDiscPct = userPolicy?.applyDiscountToCustomVolume
    ? userPolicy.discountPercent
    : 0;
  return applyGroupDiscount(rawRate, effectiveCustomDiscPct).finalAmount;
}

export interface PendingPromoPriceInput {
  type: string;
  value: number;
  minPurchaseAmount?: number;
  maxDiscountAmount?: number | null;
}

/**
 * Pure single source of truth for previewing a pending promo discount on top of
 * an already-resolved base price (overflow-safe integer math).
 */
export function applyPendingPromoPrice(
  basePrice: number,
  pendingPromo?: PendingPromoPriceInput | null
): number {
  if (!pendingPromo) return basePrice;
  if (pendingPromo.minPurchaseAmount && basePrice < pendingPromo.minPurchaseAmount) {
    return basePrice;
  }
  if (pendingPromo.type === 'discount_percent') {
    const safePrice = Number.isSafeInteger(basePrice) && basePrice > 0 ? basePrice : 0;
    const pct = Math.max(0, Math.min(100, Math.trunc(pendingPromo.value)));
    let discount = Number((BigInt(safePrice) * BigInt(pct)) / 100n);
    if (
      pendingPromo.maxDiscountAmount !== undefined &&
      pendingPromo.maxDiscountAmount !== null &&
      pendingPromo.maxDiscountAmount > 0
    ) {
      discount = Math.min(discount, pendingPromo.maxDiscountAmount);
    }
    return Math.max(0, safePrice - discount);
  }
  if (pendingPromo.type === 'discount_fixed') {
    return Math.max(0, basePrice - pendingPromo.value);
  }
  return basePrice;
}

/**
 * Format the remaining duration of a flash sale / catalog discount in `fa` or `en`.
 */
export function formatRemainingDiscountDuration(
  expiresAt: Date | string | null | undefined,
  locale: 'fa' | 'en' = 'fa',
  now: Date | string = new Date()
): string {
  if (!expiresAt) {
    return locale === 'fa' ? 'محدود' : 'Limited time';
  }
  const expiresDate = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  const nowDate = now instanceof Date ? now : new Date(now);
  const expiresMs = expiresDate.getTime();
  const nowMs = nowDate.getTime();
  if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs)) {
    return locale === 'fa' ? 'محدود' : 'Limited time';
  }
  const diffMs = expiresMs - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) {
    return locale === 'fa' ? 'پایان یافته' : 'Ended';
  }

  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const numLocale = locale === 'fa' ? 'fa-IR' : 'en-US';

  if (days > 0) {
    const d = days.toLocaleString(numLocale);
    const h = hours.toLocaleString(numLocale);
    if (locale === 'fa') {
      return hours > 0 ? `${d} روز و ${h} ساعت` : `${d} روز`;
    }
    return hours > 0 ? `${d}d ${h}h` : `${d}d`;
  }

  if (hours > 0) {
    const h = hours.toLocaleString(numLocale);
    const m = minutes.toLocaleString(numLocale);
    if (locale === 'fa') {
      return minutes > 0 ? `${h} ساعت و ${m} دقیقه` : `${h} ساعت`;
    }
    return minutes > 0 ? `${h}h ${m}m` : `${h}h`;
  }

  const m = minutes.toLocaleString(numLocale);
  return locale === 'fa' ? `${m} دقیقه` : `${m}m`;
}

export interface VolumePricingTier {
  id: string;
  minGb: number;
  maxGb?: number;
  pricePerGb?: number;
  discountPercent?: number;
}

export interface CustomPriceOverride {
  id: string;
  minGb?: number;
  maxGb?: number;
  minDays?: number;
  maxDays?: number;
  /** An explicit package-like total; it overrides all component pricing. */
  price?: number;
  pricePerGb?: number;
  pricePerDay?: number;
}

export const FALLBACK_PACKAGES: readonly PackageOption[] = [
  {
    id: 'pkg_10gb_30d',
    name: '10 GB - 30 Days',
    gbAmount: 10,
    durationDays: 30,
    price: 50_000,
    enabled: true,
  },
  {
    id: 'pkg_30gb_30d',
    name: '30 GB - 30 Days',
    gbAmount: 30,
    durationDays: 30,
    price: 120_000,
    enabled: true,
  },
  {
    id: 'pkg_50gb_30d',
    name: '50 GB - 30 Days',
    gbAmount: 50,
    durationDays: 30,
    price: 180_000,
    enabled: true,
  },
  {
    id: 'pkg_100gb_60d',
    name: '100 GB - 60 Days',
    gbAmount: 100,
    durationDays: 60,
    price: 320_000,
    enabled: true,
  },
];

export const PACKAGE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
export const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/iu;
export const MAX_PACKAGE_COUNT = 50;
export const MAX_PACKAGE_NAME_LENGTH = 120;
export const MAX_CATEGORY_ID_LENGTH = 64;
export const MAX_SERVICE_ID = 2_147_483_647;
export const MAX_GB_AMOUNT = 10_000;
export const MAX_DURATION_DAYS = 3_650;
export const MAX_WEB_CUSTOM_DAYS = 365;
export const MAX_PRICE_RULES = 100;
export const MAX_PRICE = Number.MAX_SAFE_INTEGER;

/**
 * Generates a unique URL/slug-safe package ID matching `PACKAGE_ID_PATTERN`.
 */
export function generatePackageId(name: string, packages: readonly PackageOption[]): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '_')
      .replace(/^_+|_+$/gu, '')
      .slice(0, 32) || 'package';
  const base = `pkg_${slug}`;
  const ids = new Set(packages.map((pkg) => pkg.id));
  if (!ids.has(base)) return base;
  for (let suffix = 2; suffix <= 999; suffix++) {
    const candidate = `${base.slice(0, 50 - String(suffix).length)}_${suffix}`;
    if (!ids.has(candidate)) return candidate;
  }
  throw new Error('PACKAGE_ID_SPACE_EXHAUSTED');
}

/**
 * Checks whether a package name duplicates another package case-insensitively.
 */
export function hasDuplicatePackageName(
  packages: readonly PackageOption[],
  name: string,
  ignoredIndex = -1
): boolean {
  const normalized = name.trim().toLocaleLowerCase('en-US');
  return packages.some(
    (pkg, index) =>
      index !== ignoredIndex && pkg.name.trim().toLocaleLowerCase('en-US') === normalized
  );
}

export class PricingService {
  private exchangeRateClient?: Pick<ExchangeRateClient, 'fetchUsdTomanRate'>;

  constructor(
    private readonly translationService: TranslationService,
    exchangeRateClient?: Pick<ExchangeRateClient, 'fetchUsdTomanRate'>
  ) {
    this.exchangeRateClient = exchangeRateClient;
  }

  setExchangeRateClient(client: Pick<ExchangeRateClient, 'fetchUsdTomanRate'> | undefined): void {
    this.exchangeRateClient = client;
  }

  getCurrencyRoundingStep(): CurrencyRoundingStep {
    return currencyPriceRoundingStep(this.translationService);
  }

  getCurrencyRateMaxAgeMs(): number {
    return currencyRateMaxAgeMinutes(this.translationService) * 60 * 1000;
  }

  /** Fetch live USDT/Toman rate when any package requires it; fails closed (`null`) if unavailable or stale. */
  async getLiveUsdRate(options?: { forceRefresh?: boolean }): Promise<LiveUsdRateResult | null> {
    if (!this.exchangeRateClient) return null;
    try {
      const maxAgeMs = this.getCurrencyRateMaxAgeMs();
      const rate = await this.exchangeRateClient.fetchUsdTomanRate({
        forceRefresh: options?.forceRefresh,
        maxStaleAgeMs: maxAgeMs,
      });
      if (!rate) return null;
      if (Date.now() - rate.fetchedAt.getTime() > maxAgeMs) {
        return null;
      }
      return rate;
    } catch {
      return null;
    }
  }

  hasCurrencyPricedPackages(): boolean {
    return this.getPackages(undefined, undefined, true).some((p) => p.priceCurrency === 'USDT');
  }

  getPackages(
    panelId?: string,
    serviceId?: number,
    includeDisabled = false,
    categoryId?: string | null
  ): PackageOption[] {
    const customJson = this.translationService.getSetting('packages_json');
    const packages = parsePackageOptionsJson(customJson);
    const basePackages = packages ?? FALLBACK_PACKAGES.map((pkg) => ({ ...pkg }));
    let filtered = filterPackagesForPanel(basePackages, panelId, serviceId);
    if (!includeDisabled) {
      filtered = filtered.filter((pkg) => pkg.enabled !== false);
    }
    if (categoryId === null) {
      filtered = filtered.filter((pkg) => !pkg.categoryId);
    } else if (typeof categoryId === 'string' && categoryId.length > 0) {
      filtered = filtered.filter((pkg) => pkg.categoryId === categoryId);
    }
    return filtered;
  }

  /** Return enabled packages visible for new purchases (`forPurchase !== false`). */
  getPackagesForShop(
    panelId?: string,
    serviceId?: number,
    categoryId?: string | null
  ): PackageOption[] {
    return this.getPackages(panelId, serviceId, false, categoryId).filter(
      (pkg) => pkg.forPurchase !== false
    );
  }

  /** Return enabled packages eligible for renewing existing configs (`forRenewal !== false`). */
  getPackagesForRenewal(panelId?: string, serviceId?: number): PackageOption[] {
    return this.getPackages(panelId, serviceId, false).filter((pkg) => pkg.forRenewal !== false);
  }

  /** Return current add-on (`extra_gb` and `extra_days`) tariff configuration. */
  getAddonConfig(): AddonConfigSummary {
    return {
      extraGb: {
        enabled: addonExtraGbEnabled(this.translationService),
        pricePerGb: addonExtraGbPricePerGb(this.translationService),
        minGb: addonExtraGbMin(this.translationService),
        maxGb: addonExtraGbMax(this.translationService),
      },
      extraDays: {
        enabled: addonExtraDaysEnabled(this.translationService),
        pricePerDay: addonExtraDaysPricePerDay(this.translationService),
        minDays: addonExtraDaysMin(this.translationService),
        maxDays: addonExtraDaysMax(this.translationService),
      },
    };
  }

  /** Compute server-authoritative Toman quote for `extra_gb` or `extra_days` add-on. */
  getAddonQuote(
    kind: 'extra_gb' | 'extra_days',
    quantity: number,
    userPolicy?: Partial<GroupPricingPolicyInput> | null
  ): AddonPriceQuote {
    const cfg = this.getAddonConfig();
    if (kind === 'extra_gb') {
      if (!cfg.extraGb.enabled) throw new Error('ADDON_EXTRA_GB_DISABLED');
      assertAmountRange(quantity, cfg.extraGb.minGb, cfg.extraGb.maxGb, 'INVALID_ADDON_GB_AMOUNT');
      const unitPrice = cfg.extraGb.pricePerGb;
      const originalPrice = checkedMultiply(quantity, unitPrice);
      const groupDisc = applyGroupDiscount(originalPrice, userPolicy?.discountPercent);
      return {
        kind,
        quantity,
        unitPrice,
        originalPrice,
        finalPrice: groupDisc.finalAmount,
        groupDiscountPercent: groupDisc.discountPercent,
        groupDiscountAmount: groupDisc.discountAmount,
      };
    }

    if (!cfg.extraDays.enabled) throw new Error('ADDON_EXTRA_DAYS_DISABLED');
    assertAmountRange(
      quantity,
      cfg.extraDays.minDays,
      cfg.extraDays.maxDays,
      'INVALID_ADDON_DAYS_AMOUNT'
    );
    const unitPrice = cfg.extraDays.pricePerDay;
    const originalPrice = checkedMultiply(quantity, unitPrice);
    const groupDisc = applyGroupDiscount(originalPrice, userPolicy?.discountPercent);
    return {
      kind,
      quantity,
      unitPrice,
      originalPrice,
      finalPrice: groupDisc.finalAmount,
      groupDiscountPercent: groupDisc.discountPercent,
      groupDiscountAmount: groupDisc.discountAmount,
    };
  }

  getPackageById(id: string | null | undefined): PackageOption | undefined {
    if (!id) return undefined;
    const staticPkg = this.getPackages(undefined, undefined, true).find((pkg) => pkg.id === id);
    if (staticPkg) return staticPkg;

    const customMatch = /^custom_(\d+)gb_(\d+)d$/i.exec(id);
    if (customMatch) {
      const gbAmount = Number(customMatch[1]);
      const durationDays = Number(customMatch[2]);
      try {
        const quote = this.getCustomPriceQuote(gbAmount, durationDays);
        return {
          id,
          name: `${gbAmount} GB`,
          gbAmount,
          durationDays,
          price: quote.totalPrice,
        };
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Produce the server-side custom pricing quote. Tiers and overrides are
   * validated JSON settings so pricing policy can change without a deploy.
   * When a user-group policy supplies custom GB/day rates, those rates apply
   * directly; the group's `discountPercent` only applies to custom volume when
   * `applyDiscountToCustomVolume` is explicitly enabled on the group.
   */
  getCustomPriceQuote(
    gbAmount: number,
    durationDays: number,
    userPolicy?: Partial<GroupPricingPolicyInput> | null
  ): CustomPriceQuote {
    assertAmountRange(gbAmount, 1, MAX_GB_AMOUNT, 'INVALID_CUSTOM_GB_AMOUNT');
    assertAmountRange(durationDays, 1, MAX_DURATION_DAYS, 'INVALID_CUSTOM_DURATION_DAYS');

    const basePerGb = nonNegativeSetting(
      this.translationService.getSettingNum('price_per_gb', 5000),
      5000
    );
    const basePerDay = nonNegativeSetting(
      this.translationService.getSettingNum('price_per_day', 0),
      0
    );

    const hasGroupCustomRate =
      (userPolicy?.customPricePerGb !== null && userPolicy?.customPricePerGb !== undefined) ||
      (userPolicy?.customPricePerDay !== null && userPolicy?.customPricePerDay !== undefined);

    let subtotal: number;
    let volumePrice: number;
    let durationPrice: number;
    let pricePerGb: number;
    let pricePerDay: number;
    let tierId: string | undefined;
    let overrideId: string | undefined;

    if (hasGroupCustomRate) {
      pricePerGb =
        userPolicy?.customPricePerGb !== null && userPolicy?.customPricePerGb !== undefined
          ? nonNegativeSetting(userPolicy.customPricePerGb, basePerGb)
          : basePerGb;
      pricePerDay =
        userPolicy?.customPricePerDay !== null && userPolicy?.customPricePerDay !== undefined
          ? nonNegativeSetting(userPolicy.customPricePerDay, basePerDay)
          : basePerDay;
      volumePrice = checkedMultiply(gbAmount, pricePerGb);
      durationPrice = checkedMultiply(durationDays, pricePerDay);
      subtotal = checkedAdd(volumePrice, durationPrice);
    } else {
      const tiers = parseVolumePricingTiersJson(
        this.translationService.getSetting('volume_pricing_tiers_json')
      );
      const overrides = parseCustomPriceOverridesJson(
        this.translationService.getSetting('custom_price_overrides_json')
      );
      const tier = tiers?.find((candidate) => matchesVolumeTier(candidate, gbAmount));
      pricePerGb = tier ? tierPricePerGb(tier, basePerGb) : basePerGb;
      pricePerDay = basePerDay;
      const override = overrides?.find((candidate) =>
        matchesOverride(candidate, gbAmount, durationDays)
      );
      tierId = tier?.id;
      overrideId = override?.id;

      if (override?.price !== undefined) {
        volumePrice = 0;
        durationPrice = 0;
        subtotal = override.price;
      } else {
        if (override?.pricePerGb !== undefined) pricePerGb = override.pricePerGb;
        if (override?.pricePerDay !== undefined) pricePerDay = override.pricePerDay;
        volumePrice = checkedMultiply(gbAmount, pricePerGb);
        durationPrice = checkedMultiply(durationDays, pricePerDay);
        subtotal = checkedAdd(volumePrice, durationPrice);
      }
    }

    const effectiveCustomDiscountPercent = userPolicy?.applyDiscountToCustomVolume
      ? userPolicy.discountPercent
      : 0;
    const groupDisc = applyGroupDiscount(subtotal, effectiveCustomDiscountPercent);
    return {
      totalPrice: groupDisc.finalAmount,
      volumePrice,
      durationPrice,
      pricePerGb,
      pricePerDay,
      ...(tierId ? { tierId } : {}),
      ...(overrideId ? { overrideId } : {}),
      ...(groupDisc.discountAmount > 0
        ? {
            originalPrice: subtotal,
            groupDiscountPercent: groupDisc.discountPercent,
            groupDiscountAmount: groupDisc.discountAmount,
          }
        : {}),
    };
  }

  /** Backward-compatible total-price API for existing bot entry points. */
  calculateCustomPrice(
    gbAmount: number,
    durationDays = 30,
    userPolicy?: Partial<GroupPricingPolicyInput> | null
  ): number {
    return this.getCustomPriceQuote(gbAmount, durationDays, userPolicy).totalPrice;
  }

  /**
   * Resolve group-policy, first-purchase, live USDT conversion, and catalog-discount-aware
   * pricing for a single package. Respects `userPolicy.allowCatalogDiscounts`.
   */
  resolvePackagePrice(
    pkg: PackageOption,
    activeDiscounts: readonly CatalogDiscountRule[] = [],
    now = new Date(),
    userPolicy?: Partial<GroupPricingPolicyInput> | null,
    context?: PackagePricingContext
  ): DiscountedPackageOption {
    const effectiveContext: PackagePricingContext = {
      ...context,
      roundingStep: context?.roundingStep ?? this.getCurrencyRoundingStep(),
      maxRateAgeMs: context?.maxRateAgeMs ?? this.getCurrencyRateMaxAgeMs(),
    };
    const priced = resolvePackagePolicyPricing(
      pkg,
      activeDiscounts,
      userPolicy,
      now,
      effectiveContext
    );
    const resolved = priced.catalogDiscount;
    const totalDiscountAmount = Math.max(0, priced.originalPrice - resolved.effectivePrice);

    return {
      ...pkg,
      price: priced.originalPrice,
      originalPrice: priced.originalPrice,
      effectivePrice: resolved.effectivePrice,
      discountAmount: totalDiscountAmount,
      ...(priced.firstPurchaseApplied ? { firstPurchaseApplied: true } : {}),
      ...(priced.appliedUsdtRate !== undefined ? { appliedUsdtRate: priced.appliedUsdtRate } : {}),
      ...(priced.currencyUnavailable
        ? {
            currencyUnavailable: true,
            currencyUnavailableReason: priced.currencyUnavailableReason,
          }
        : {}),
      ...(priced.groupDiscountAmount > 0
        ? {
            groupDiscountPercent: priced.groupDiscountPercent,
            groupDiscountAmount: priced.groupDiscountAmount,
          }
        : {}),
      ...(resolved.discountAmount > 0 ? { catalogDiscountAmount: resolved.discountAmount } : {}),
      activeDiscountId: resolved.activeDiscountId,
      activeDiscountTitle: resolved.activeDiscountTitle,
      discountExpiresAt: resolved.discountExpiresAt,
    };
  }

  /**
   * Resolve group-policy and catalog-discount-aware pricing for custom volume.
   * Respects `userPolicy.allowCatalogDiscounts` to prevent double-discounting.
   */
  resolveCustomPriceWithDiscount(
    gbAmount: number,
    durationDays: number,
    activeDiscounts: readonly CatalogDiscountRule[] = [],
    now = new Date(),
    userPolicy?: Partial<GroupPricingPolicyInput> | null
  ): DiscountedCustomPriceQuote {
    const base = this.getCustomPriceQuote(gbAmount, durationDays, userPolicy);
    const preGroupSubtotal = base.originalPrice ?? base.totalPrice;
    const allowCatalog = userPolicy?.allowCatalogDiscounts ?? true;
    const resolved = allowCatalog
      ? resolveBestCatalogDiscount(
          activeDiscounts,
          {
            packageId: `custom_${gbAmount}gb_${durationDays}d`,
            categoryId: null,
            originalPrice: base.totalPrice,
          },
          now
        )
      : {
          originalPrice: base.totalPrice,
          effectivePrice: base.totalPrice,
          discountAmount: 0,
          activeDiscountId: null,
          activeDiscountTitle: null,
          discountExpiresAt: null,
        };

    const totalDiscountAmount = Math.max(0, preGroupSubtotal - resolved.effectivePrice);

    return {
      ...base,
      totalPrice: resolved.effectivePrice,
      originalPrice: preGroupSubtotal,
      effectivePrice: resolved.effectivePrice,
      discountAmount: totalDiscountAmount,
      ...(base.groupDiscountAmount
        ? {
            groupDiscountPercent: base.groupDiscountPercent,
            groupDiscountAmount: base.groupDiscountAmount,
          }
        : {}),
      ...(resolved.discountAmount > 0 ? { catalogDiscountAmount: resolved.discountAmount } : {}),
      activeDiscountId: resolved.activeDiscountId,
      activeDiscountTitle: resolved.activeDiscountTitle,
      discountExpiresAt: resolved.discountExpiresAt,
    };
  }

  /**
   * Async helper fetching active catalog discounts and resolving effective package prices.
   */
  async getPackagesWithDiscounts(
    catalogDiscountService?: Pick<CatalogDiscountService, 'listActiveDiscounts'>,
    options?: {
      panelId?: string;
      serviceId?: number;
      includeDisabled?: boolean;
      categoryId?: string | null;
      now?: Date;
      userPolicy?: Partial<GroupPricingPolicyInput> | null;
      isFirstPurchase?: boolean;
      isRenewal?: boolean;
      liveUsdRate?: LiveUsdRateResult | null;
    }
  ): Promise<DiscountedPackageOption[]> {
    const now = options?.now ?? new Date();
    const packages = this.getPackages(
      options?.panelId,
      options?.serviceId,
      options?.includeDisabled ?? false,
      options?.categoryId
    );
    const allowCatalog = options?.userPolicy?.allowCatalogDiscounts ?? true;
    const needsUsdRate =
      options?.liveUsdRate === undefined && packages.some((pkg) => pkg.priceCurrency === 'USDT');
    const [activeDiscounts, liveUsdRate] = await Promise.all([
      allowCatalog ? safeListActiveDiscounts(catalogDiscountService, now) : Promise.resolve([]),
      needsUsdRate ? this.getLiveUsdRate() : Promise.resolve(options?.liveUsdRate ?? null),
    ]);
    const pricingContext: PackagePricingContext = {
      isFirstPurchase: options?.isFirstPurchase,
      isRenewal: options?.isRenewal,
      liveUsdRate,
    };
    return packages.map((pkg) =>
      this.resolvePackagePrice(pkg, activeDiscounts, now, options?.userPolicy, pricingContext)
    );
  }

  /**
   * Async helper fetching active catalog discounts and quoting custom volume with best discount.
   */
  async quoteWithCatalogDiscount(
    gbAmount: number,
    durationDays: number,
    catalogDiscountService?: Pick<CatalogDiscountService, 'listActiveDiscounts'>,
    now = new Date(),
    userPolicy?: Partial<GroupPricingPolicyInput> | null
  ): Promise<DiscountedCustomPriceQuote> {
    const allowCatalog = userPolicy?.allowCatalogDiscounts ?? true;
    const activeDiscounts = allowCatalog
      ? await safeListActiveDiscounts(catalogDiscountService, now)
      : [];
    return this.resolveCustomPriceWithDiscount(
      gbAmount,
      durationDays,
      activeDiscounts,
      now,
      userPolicy
    );
  }

  getCustomVolumeTarget(): { panelId?: string; serviceId?: number } {
    const configured = parseRebeccaTarget(
      this.translationService.getSetting('custom_volume_target_json')
    );
    if (configured) return configured;

    // One-time compatibility with pre-multi-panel settings. A partial pair is
    // ignored, never silently redirected to a panel's default service.
    return (
      parseRebeccaTarget(
        JSON.stringify({
          panelId: this.translationService.getSetting('custom_volume_panel_id').trim(),
          serviceId: Number(this.translationService.getSetting('custom_volume_service_id')),
        })
      ) ?? {}
    );
  }
}

function parseRebeccaTarget(raw: string): { panelId: string; serviceId: number } | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return undefined;
    const panelId = typeof value.panelId === 'string' ? value.panelId.trim() : '';
    const serviceId = value.serviceId;
    if (
      !/^[a-z0-9][a-z0-9_-]{1,39}$/iu.test(panelId) ||
      !positiveSafeInteger(serviceId, 2_147_483_647)
    ) {
      return undefined;
    }
    return { panelId, serviceId };
  } catch {
    return undefined;
  }
}

/** Validate `packages_json` before persisting or consuming it. */
export function parsePackageOptionsJson(rawJson: string): PackageOption[] | undefined {
  if (!rawJson) return undefined;
  try {
    return parsePackages(JSON.parse(rawJson));
  } catch {
    return undefined;
  }
}

/**
 * `volume_pricing_tiers_json` example:
 * `[ {"id":"bulk_50","minGb":50,"discountPercent":10} ]`.
 */
export function parseVolumePricingTiersJson(rawJson: string): VolumePricingTier[] | undefined {
  if (!rawJson) return undefined;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (!Array.isArray(value) || value.length > MAX_PRICE_RULES) return undefined;
    const seenIds = new Set<string>();
    const tiers: VolumePricingTier[] = [];
    for (const item of value) {
      const tier = parseVolumeTier(item);
      if (!tier || seenIds.has(tier.id)) return undefined;
      seenIds.add(tier.id);
      tiers.push(tier);
    }
    return tiers.sort((a, b) => b.minGb - a.minGb);
  } catch {
    return undefined;
  }
}

/**
 * `custom_price_overrides_json` accepts explicit totals or component rates,
 * with optional GB/day ranges. The first matching rule wins.
 */
export function parseCustomPriceOverridesJson(rawJson: string): CustomPriceOverride[] | undefined {
  if (!rawJson) return undefined;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (!Array.isArray(value) || value.length > MAX_PRICE_RULES) return undefined;
    const seenIds = new Set<string>();
    const overrides: CustomPriceOverride[] = [];
    for (const item of value) {
      const override = parsePriceOverride(item);
      if (!override || seenIds.has(override.id)) return undefined;
      seenIds.add(override.id);
      overrides.push(override);
    }
    return overrides;
  } catch {
    return undefined;
  }
}

function parsePackages(value: unknown): PackageOption[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PACKAGE_COUNT) {
    return undefined;
  }

  const seenIds = new Set<string>();
  const packages: PackageOption[] = [];
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const panelId =
      typeof item.panelId === 'string' && item.panelId.trim() ? item.panelId.trim() : undefined;
    const serviceId = typeof item.serviceId === 'number' ? item.serviceId : undefined;
    const categoryId =
      typeof item.categoryId === 'string' && item.categoryId.trim().length > 0
        ? item.categoryId.trim()
        : undefined;
    const ipLimit = item.ipLimit === undefined || item.ipLimit === null ? undefined : item.ipLimit;
    const speedLimitKbps =
      item.speedLimitKbps === undefined || item.speedLimitKbps === null
        ? undefined
        : item.speedLimitKbps;
    const dataLimitResetStrategy =
      item.dataLimitResetStrategy === undefined || item.dataLimitResetStrategy === null
        ? undefined
        : item.dataLimitResetStrategy;
    const durationHours =
      item.durationHours === undefined || item.durationHours === null
        ? undefined
        : item.durationHours;
    const firstPurchasePrice =
      item.firstPurchasePrice === undefined || item.firstPurchasePrice === null
        ? undefined
        : item.firstPurchasePrice;
    const checkoutNote =
      typeof item.checkoutNote === 'string' && item.checkoutNote.trim().length > 0
        ? item.checkoutNote.trim()
        : undefined;
    const priceCurrency =
      item.priceCurrency === undefined || item.priceCurrency === null
        ? undefined
        : item.priceCurrency;
    const currencyPrice =
      item.currencyPrice === undefined || item.currencyPrice === null
        ? undefined
        : item.currencyPrice;
    const isUsdt = priceCurrency === 'USDT';
    const validPrice = isUsdt
      ? nonNegativeSafeInteger(item.price)
      : positiveSafeInteger(item.price, MAX_PRICE);
    const validCurrencyPrice =
      currencyPrice === undefined
        ? !isUsdt
        : typeof currencyPrice === 'number' &&
          Number.isFinite(currencyPrice) &&
          currencyPrice > 0 &&
          currencyPrice <= MAX_CURRENCY_PRICE_USDT;
    if (
      !PACKAGE_ID_PATTERN.test(id) ||
      !name ||
      name.length > MAX_PACKAGE_NAME_LENGTH ||
      !positiveSafeInteger(item.gbAmount, MAX_GB_AMOUNT) ||
      !positiveSafeInteger(item.durationDays, MAX_DURATION_DAYS) ||
      (durationHours !== undefined && !positiveSafeInteger(durationHours, MAX_DURATION_HOURS)) ||
      !validPrice ||
      (firstPurchasePrice !== undefined && !positiveSafeInteger(firstPurchasePrice, MAX_PRICE)) ||
      (item.enabled !== undefined && typeof item.enabled !== 'boolean') ||
      (item.forPurchase !== undefined && typeof item.forPurchase !== 'boolean') ||
      (item.forRenewal !== undefined && typeof item.forRenewal !== 'boolean') ||
      (checkoutNote !== undefined && checkoutNote.length > MAX_CHECKOUT_NOTE_LENGTH) ||
      (priceCurrency !== undefined && !isValidPackageCurrency(priceCurrency)) ||
      !validCurrencyPrice ||
      (item.startOnFirstUse !== undefined && typeof item.startOnFirstUse !== 'boolean') ||
      (item.rolloverQuota !== undefined && typeof item.rolloverQuota !== 'boolean') ||
      (ipLimit !== undefined && !integerInRange(ipLimit, 0, MAX_PACKAGE_IP_LIMIT)) ||
      (speedLimitKbps !== undefined &&
        !integerInRange(speedLimitKbps, 0, MAX_PACKAGE_SPEED_LIMIT_KBPS)) ||
      (dataLimitResetStrategy !== undefined &&
        !isValidPackageResetStrategy(dataLimitResetStrategy)) ||
      seenIds.has(id) ||
      (panelId !== undefined && !PANEL_ID_PATTERN.test(panelId)) ||
      (serviceId !== undefined && !positiveSafeInteger(serviceId, MAX_SERVICE_ID)) ||
      (panelId === undefined) !== (serviceId === undefined) ||
      (categoryId !== undefined && categoryId.length > MAX_CATEGORY_ID_LENGTH)
    ) {
      return undefined;
    }
    seenIds.add(id);
    packages.push({
      id,
      name,
      gbAmount: item.gbAmount,
      durationDays: item.durationDays,
      ...(durationHours !== undefined ? { durationHours } : {}),
      price: item.price as number,
      ...(firstPurchasePrice !== undefined ? { firstPurchasePrice } : {}),
      ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
      ...(item.forPurchase !== undefined ? { forPurchase: item.forPurchase } : {}),
      ...(item.forRenewal !== undefined ? { forRenewal: item.forRenewal } : {}),
      ...(checkoutNote !== undefined ? { checkoutNote } : {}),
      ...(priceCurrency !== undefined ? { priceCurrency } : {}),
      ...(isUsdt && typeof currencyPrice === 'number'
        ? { currencyPrice: Math.round(currencyPrice * 10_000) / 10_000 }
        : {}),
      ...(panelId === undefined ? {} : { panelId }),
      ...(serviceId === undefined ? {} : { serviceId }),
      ...(categoryId === undefined ? {} : { categoryId }),
      ...(item.startOnFirstUse !== undefined ? { startOnFirstUse: item.startOnFirstUse } : {}),
      ...(item.rolloverQuota !== undefined ? { rolloverQuota: item.rolloverQuota } : {}),
      ...(ipLimit !== undefined ? { ipLimit } : {}),
      ...(speedLimitKbps !== undefined ? { speedLimitKbps } : {}),
      ...(dataLimitResetStrategy !== undefined ? { dataLimitResetStrategy } : {}),
    });
  }
  return packages;
}

function filterPackagesForPanel(
  packages: PackageOption[],
  panelId?: string,
  serviceId?: number
): PackageOption[] {
  if (!panelId) return packages;
  return packages.filter(
    (pkg) =>
      pkg.panelId === undefined ||
      (pkg.panelId === panelId && (serviceId === undefined || pkg.serviceId === serviceId))
  );
}

function parseVolumeTier(value: unknown): VolumePricingTier | undefined {
  if (!isRecord(value) || typeof value.id !== 'string') return undefined;
  const id = value.id.trim();
  const minGb = value.minGb;
  const maxGb = value.maxGb;
  const pricePerGb = value.pricePerGb;
  const discountPercent = value.discountPercent;
  if (
    !PACKAGE_ID_PATTERN.test(id) ||
    !positiveSafeInteger(minGb, MAX_GB_AMOUNT) ||
    (maxGb !== undefined && (!positiveSafeInteger(maxGb, MAX_GB_AMOUNT) || maxGb < minGb)) ||
    (pricePerGb !== undefined && !nonNegativeSafeInteger(pricePerGb)) ||
    (discountPercent !== undefined && !integerInRange(discountPercent, 0, 100)) ||
    (pricePerGb === undefined && discountPercent === undefined) ||
    (pricePerGb !== undefined && discountPercent !== undefined)
  ) {
    return undefined;
  }
  return {
    id,
    minGb,
    ...(maxGb === undefined ? {} : { maxGb }),
    ...(pricePerGb === undefined ? {} : { pricePerGb }),
    ...(discountPercent === undefined ? {} : { discountPercent }),
  };
}

function parsePriceOverride(value: unknown): CustomPriceOverride | undefined {
  if (!isRecord(value) || typeof value.id !== 'string') return undefined;
  const id = value.id.trim();
  const numericFields = [
    'minGb',
    'maxGb',
    'minDays',
    'maxDays',
    'price',
    'pricePerGb',
    'pricePerDay',
  ] as const;
  if (
    !PACKAGE_ID_PATTERN.test(id) ||
    numericFields.some(
      (field) => value[field] !== undefined && !nonNegativeSafeInteger(value[field])
    )
  ) {
    return undefined;
  }
  const minGb = value.minGb as number | undefined;
  const maxGb = value.maxGb as number | undefined;
  const minDays = value.minDays as number | undefined;
  const maxDays = value.maxDays as number | undefined;
  if (
    (minGb !== undefined && minGb < 1) ||
    (maxGb !== undefined && maxGb < 1) ||
    (minDays !== undefined && minDays < 1) ||
    (maxDays !== undefined && maxDays < 1) ||
    (minGb !== undefined && maxGb !== undefined && minGb > maxGb) ||
    (minDays !== undefined && maxDays !== undefined && minDays > maxDays) ||
    (value.price === undefined && value.pricePerGb === undefined && value.pricePerDay === undefined)
  ) {
    return undefined;
  }
  return { id, ...pickOptionalNumericFields(value, numericFields) };
}

function pickOptionalNumericFields(
  value: Record<string, unknown>,
  fields: readonly (keyof Omit<CustomPriceOverride, 'id'>)[]
): Omit<CustomPriceOverride, 'id'> {
  return Object.fromEntries(
    fields.filter((field) => value[field] !== undefined).map((field) => [field, value[field]])
  ) as Omit<CustomPriceOverride, 'id'>;
}

function matchesVolumeTier(tier: VolumePricingTier, gbAmount: number): boolean {
  return gbAmount >= tier.minGb && (tier.maxGb === undefined || gbAmount <= tier.maxGb);
}

function matchesOverride(
  override: CustomPriceOverride,
  gbAmount: number,
  durationDays: number
): boolean {
  return (
    (override.minGb === undefined || gbAmount >= override.minGb) &&
    (override.maxGb === undefined || gbAmount <= override.maxGb) &&
    (override.minDays === undefined || durationDays >= override.minDays) &&
    (override.maxDays === undefined || durationDays <= override.maxDays)
  );
}

function tierPricePerGb(tier: VolumePricingTier, basePerGb: number): number {
  if (tier.pricePerGb !== undefined) return tier.pricePerGb;
  const discountPct = Math.max(0, Math.min(100, Math.trunc(tier.discountPercent ?? 0)));
  return Number((BigInt(basePerGb) * BigInt(100 - discountPct)) / 100n);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function positiveSafeInteger(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_PRICE
  );
}

function integerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
  );
}

function nonNegativeSetting(value: number, fallback: number): number {
  return nonNegativeSafeInteger(value) ? value : fallback;
}

function assertAmountRange(value: number, minimum: number, maximum: number, code: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(code);
}

function checkedMultiply(left: number, right: number): number {
  const result = left * right;
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('CUSTOM_PRICE_OVERFLOW');
  return result;
}

function checkedAdd(left: number, right: number): number {
  const result = left + right;
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('CUSTOM_PRICE_OVERFLOW');
  return result;
}
