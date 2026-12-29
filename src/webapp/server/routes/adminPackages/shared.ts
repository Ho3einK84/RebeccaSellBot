import type { FastifyReply } from 'fastify';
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
  customVolumeDailyLimit,
  customVolumeEnabled,
  nextPlansEnabled,
  shopLowStockThreshold,
  shopShowOutOfStock,
} from '../../../../domain/services/FeatureSettings.js';
import type { FleetCapacitySnapshot } from '../../../../domain/services/InventoryService.js';
import type {
  PackageCategory,
  PackageCategoryService,
} from '../../../../domain/services/PackageCategoryService.js';
import {
  FALLBACK_PACKAGES,
  hasDuplicatePackageName,
  MAX_CATEGORY_ID_LENGTH,
  MAX_DURATION_DAYS,
  MAX_GB_AMOUNT,
  MAX_PACKAGE_NAME_LENGTH,
  MAX_PRICE,
  MAX_SERVICE_ID,
  MAX_WEB_CUSTOM_DAYS,
  PACKAGE_ID_PATTERN,
  PANEL_ID_PATTERN,
  parseCustomPriceOverridesJson,
  parsePackageOptionsJson,
  parseVolumePricingTiersJson,
  type CustomPriceOverride,
  type PricingService,
  type VolumePricingTier,
} from '../../../../domain/services/PricingService.js';
import type {
  RebeccaPanelRegistry,
  RebeccaPanelSummary,
} from '../../../../domain/services/RebeccaPanelRegistry.js';
import type { TranslationService } from '../../../../domain/services/TranslationService.js';
import {
  MAX_EXPIRY_WARNING_DAYS,
  MAX_LOW_TRAFFIC_THRESHOLD_GB,
  MAX_REFUND_WINDOW_HOURS,
  RouteValidationError,
  type AdminCategoryDto,
  type AdminPackageDto,
  type AdminPackageRoutesDeps,
  type AdminTargetPanelDto,
  type CustomPricingSettingsDto,
  type PackagePoliciesDto,
} from './types.js';

export function requireTranslationService(deps: AdminPackageRoutesDeps): TranslationService {
  if (!deps.translationService || typeof deps.translationService.getSetting !== 'function') {
    throw new RouteValidationError(503, 'SERVICE_UNAVAILABLE', 'Settings service is unavailable');
  }
  return deps.translationService;
}

export function requirePricingService(deps: AdminPackageRoutesDeps): PricingService {
  if (!deps.pricingService || typeof deps.pricingService.getCustomPriceQuote !== 'function') {
    throw new RouteValidationError(503, 'SERVICE_UNAVAILABLE', 'Pricing service is unavailable');
  }
  return deps.pricingService;
}

export function requireCategoryService(deps: AdminPackageRoutesDeps): PackageCategoryService {
  if (
    !deps.packageCategoryService ||
    typeof deps.packageCategoryService.listCategories !== 'function'
  ) {
    throw new RouteValidationError(503, 'SERVICE_UNAVAILABLE', 'Category service is unavailable');
  }
  return deps.packageCategoryService;
}

export function loadPackagesSnapshot(ts: TranslationService): {
  packages: AdminPackageDto[];
  isFallbackActive: boolean;
} {
  const parsed = parsePackageOptionsJson(ts.getSetting('packages_json'));
  const source = parsed ?? FALLBACK_PACKAGES;
  return {
    packages: source.map((pkg) => ({
      ...pkg,
      enabled: pkg.enabled !== false,
    })),
    isFallbackActive: parsed === undefined,
  };
}

export function loadPackagePolicies(ts: TranslationService): PackagePoliciesDto {
  const rawDisplayMode = ts.getSetting('package_display_mode', 'specs').trim().toLowerCase();
  const packageDisplayMode: 'specs' | 'name' = rawDisplayMode === 'name' ? 'name' : 'specs';
  const rawThreshold = ts.getSettingNum('low_traffic_threshold_gb', 2);
  const lowTrafficThresholdGb =
    Number.isFinite(rawThreshold) && rawThreshold >= 0
      ? Math.min(rawThreshold, MAX_LOW_TRAFFIC_THRESHOLD_GB)
      : 2;
  const rawWarningDays = Math.trunc(ts.getSettingNum('expiry_warning_days', 3));
  const expiryWarningDays =
    Number.isSafeInteger(rawWarningDays) && rawWarningDays >= 0
      ? Math.min(rawWarningDays, MAX_EXPIRY_WARNING_DAYS)
      : 3;
  const rawRefundHours = Math.trunc(ts.getSettingNum('refund_window_hours', 0));
  const refundWindowHours =
    Number.isSafeInteger(rawRefundHours) && rawRefundHours >= 0
      ? Math.min(rawRefundHours, MAX_REFUND_WINDOW_HOURS)
      : 0;

  return {
    packageDisplayMode,
    lowTrafficThresholdGb,
    expiryWarningDays,
    refundWindowHours,
    showOutOfStockPackages: shopShowOutOfStock(ts),
    lowStockThreshold: shopLowStockThreshold(ts),
    currencyPriceRoundingStep: currencyPriceRoundingStep(ts),
    currencyRateMaxAgeMinutes: currencyRateMaxAgeMinutes(ts),
    nextPlansEnabled: nextPlansEnabled(ts),
    addonExtraGbEnabled: addonExtraGbEnabled(ts),
    addonExtraGbPricePerGb: addonExtraGbPricePerGb(ts),
    addonExtraGbMin: addonExtraGbMin(ts),
    addonExtraGbMax: addonExtraGbMax(ts),
    addonExtraDaysEnabled: addonExtraDaysEnabled(ts),
    addonExtraDaysPricePerDay: addonExtraDaysPricePerDay(ts),
    addonExtraDaysMin: addonExtraDaysMin(ts),
    addonExtraDaysMax: addonExtraDaysMax(ts),
  };
}

export async function enrichPackagesWithInventory(
  packages: readonly AdminPackageDto[],
  deps: AdminPackageRoutesDeps,
  fleetSnapshot?: FleetCapacitySnapshot
): Promise<AdminPackageDto[]> {
  if (!deps.inventoryService || packages.length === 0) {
    return [...packages];
  }
  const availabilityMap = await deps.inventoryService
    .getPackagesAvailabilityMap(packages, { fleetSnapshot })
    .catch(() => null);
  if (!availabilityMap) {
    return [...packages];
  }
  return packages.map((pkg) => {
    const avail = availabilityMap.get(pkg.id);
    if (!avail) return pkg;
    return {
      ...pkg,
      stockRemaining: avail.stockRemaining,
      reservedCount: avail.reservedCount,
      soldCount: avail.soldCount,
      maxPurchasesPerUser: avail.maxPurchasesPerUser,
      effectiveRemaining: avail.effectiveRemaining,
      isOutOfStock: !avail.available,
      outOfStockReason: avail.unavailableReason,
    };
  });
}

export async function enrichCustomPricingSettingsWithInventory(
  settings: CustomPricingSettingsDto,
  ts: TranslationService,
  deps: AdminPackageRoutesDeps,
  fleetSnapshot?: FleetCapacitySnapshot
): Promise<CustomPricingSettingsDto> {
  const dailyCreateLimit = customVolumeDailyLimit(ts);
  if (!deps.inventoryService) {
    return {
      ...settings,
      dailyCreateLimit,
    };
  }
  const availability = await deps.inventoryService
    .getCustomVolumeAvailability(settings.target ?? undefined, { fleetSnapshot })
    .catch(() => null);
  if (!availability) {
    return {
      ...settings,
      dailyCreateLimit,
    };
  }
  return {
    ...settings,
    stockRemaining: availability.stockRemaining,
    reservedCount: availability.reservedCount,
    soldCount: availability.soldCount,
    dailyCreateLimit,
    todayCreatedCount: availability.todayCreatedCount,
    available: availability.available,
    effectiveRemaining: availability.effectiveRemaining,
    unavailableReason: availability.unavailableReason,
  };
}

export function loadCustomPricingSettings(
  ts: TranslationService,
  pricingService: PricingService
): CustomPricingSettingsDto {
  const enabled = customVolumeEnabled(ts);
  const rawPricePerGb = Math.trunc(ts.getSettingNum('price_per_gb', 5000));
  const pricePerGb =
    Number.isSafeInteger(rawPricePerGb) && rawPricePerGb >= 0 ? rawPricePerGb : 5000;
  const rawPricePerDay = Math.trunc(ts.getSettingNum('price_per_day', 0));
  const pricePerDay =
    Number.isSafeInteger(rawPricePerDay) && rawPricePerDay >= 0 ? rawPricePerDay : 0;

  const rawMinGb = Math.trunc(ts.getSettingNum('custom_min_gb', 5));
  const minGb = Math.min(MAX_GB_AMOUNT, Math.max(1, Number.isSafeInteger(rawMinGb) ? rawMinGb : 5));
  const rawMaxGb = Math.trunc(ts.getSettingNum('custom_max_gb', 500));
  const maxGb = Math.min(
    MAX_GB_AMOUNT,
    Math.max(minGb, Number.isSafeInteger(rawMaxGb) ? rawMaxGb : 500)
  );
  const rawDefaultDays = Math.trunc(ts.getSettingNum('custom_default_days', 30));
  const defaultDays = Math.min(
    MAX_DURATION_DAYS,
    Math.max(1, Number.isSafeInteger(rawDefaultDays) ? rawDefaultDays : 30)
  );

  const rawTarget = pricingService.getCustomVolumeTarget();
  const target =
    rawTarget.panelId !== undefined && rawTarget.serviceId !== undefined
      ? { panelId: rawTarget.panelId, serviceId: rawTarget.serviceId }
      : null;

  const warnings: string[] = [];
  if (defaultDays > MAX_WEB_CUSTOM_DAYS) warnings.push('DEFAULT_DAYS_EXCEEDS_WEB_LIMIT');
  if (pricePerGb === 0 && pricePerDay === 0) warnings.push('ZERO_BASE_RATES');

  return {
    enabled,
    pricePerGb,
    pricePerDay,
    minGb,
    maxGb,
    defaultDays,
    target,
    warnings,
  };
}

export function loadVolumeTiers(ts: TranslationService): VolumePricingTier[] {
  return parseVolumePricingTiersJson(ts.getSetting('volume_pricing_tiers_json')) ?? [];
}

export function loadCustomOverrides(ts: TranslationService): CustomPriceOverride[] {
  return parseCustomPriceOverridesJson(ts.getSetting('custom_price_overrides_json')) ?? [];
}

export async function saveSettingSingle(
  ts: TranslationService,
  key: string,
  value: string
): Promise<void> {
  await ts.updateSetting(key, value);
}

export async function saveSettingsBatch(
  ts: TranslationService,
  pairs: Record<string, string>
): Promise<void> {
  const entries = Object.entries(pairs);
  if (entries.length === 1) {
    const [key, value] = entries[0]!;
    await ts.updateSetting(key, value);
    return;
  }
  await ts.updateSettings(pairs);
}

export async function recordAudit(
  deps: AdminPackageRoutesDeps,
  actorTelegramId: number,
  action: string,
  entityType: string,
  entityId: string,
  metadata?: Record<string, unknown>
): Promise<void> {
  if (typeof deps.userService?.recordAdminAction !== 'function') return;
  await deps.userService.recordAdminAction({
    actorTelegramId,
    action,
    entityType,
    entityId,
    ...(metadata ? { metadata } : {}),
  });
}

// =============================================================================
// DTO Serializers & Target / Category Resolution
// =============================================================================

export function buildCategoryDtos(
  categories: readonly PackageCategory[],
  packages: readonly AdminPackageDto[]
): AdminCategoryDto[] {
  const counts = new Map<string, number>();
  for (const pkg of packages) {
    if (pkg.categoryId) {
      counts.set(pkg.categoryId, (counts.get(pkg.categoryId) ?? 0) + 1);
    }
  }
  return categories.map((cat) => serializeCategoryWithCount(cat, counts.get(cat.id) ?? 0));
}

export function serializeCategory(
  cat: PackageCategory,
  packages: readonly AdminPackageDto[]
): AdminCategoryDto {
  const linkedPackagesCount = packages.filter((pkg) => pkg.categoryId === cat.id).length;
  return serializeCategoryWithCount(cat, linkedPackagesCount);
}

export function serializeCategoryWithCount(
  cat: PackageCategory,
  linkedPackagesCount: number
): AdminCategoryDto {
  return {
    id: cat.id,
    name: cat.name,
    description: cat.description ?? null,
    icon: cat.icon ?? null,
    displayOrder: cat.displayOrder,
    enabled: cat.enabled,
    linkedPackagesCount,
    createdAt: cat.createdAt instanceof Date ? cat.createdAt.toISOString() : String(cat.createdAt),
    updatedAt: cat.updatedAt instanceof Date ? cat.updatedAt.toISOString() : String(cat.updatedAt),
  };
}

export function buildTargetSummaries(
  panelRegistry?: RebeccaPanelRegistry,
  fleetSnapshot?: FleetCapacitySnapshot
): AdminTargetPanelDto[] {
  if (!panelRegistry || typeof panelRegistry.listPanels !== 'function') return [];
  const panelSnapById = new Map(
    (fleetSnapshot?.panels ?? []).map((panelSnap) => [panelSnap.panelId, panelSnap])
  );
  return panelRegistry.listPanels().map((panel: RebeccaPanelSummary) => {
    const panelSnap = panelSnapById.get(panel.id);
    const svcSnapById = new Map(
      (panelSnap?.services ?? []).map((svcSnap) => [svcSnap.serviceId, svcSnap])
    );
    const defaultService = panel.services.find((service) => service.isDefault) ?? panel.services[0];
    return {
      panelId: panel.id,
      panelName: panel.name,
      enabled: panel.enabled,
      isDefault: panel.isDefault,
      defaultServiceId: defaultService?.serviceId ?? null,
      ...(panelSnap
        ? {
            isAvailableForCreate: panelSnap.isAvailableForCreate,
            remainingCapacity: panelSnap.remainingCapacity,
            unavailableReason: panelSnap.unavailableReason,
          }
        : {}),
      services: panel.services.map((service) => {
        const svcSnap = svcSnapById.get(service.serviceId);
        return {
          serviceId: service.serviceId,
          name: service.name,
          isDefault: service.isDefault,
          ...(svcSnap
            ? {
                enabled: svcSnap.enabled,
                isAvailableForCreate: svcSnap.isAvailableForCreate,
                remainingCapacity: svcSnap.remainingCapacity,
                unavailableReason: svcSnap.unavailableReason,
              }
            : service.enabled !== undefined
              ? { enabled: service.enabled }
              : {}),
        };
      }),
    };
  });
}

export function resolveCreatePackageTarget(
  panelRegistry: RebeccaPanelRegistry | undefined,
  rawPanelId: unknown,
  rawServiceId: unknown
): { panelId: string; serviceId: number } | undefined {
  const hasPanel = rawPanelId !== undefined && rawPanelId !== null;
  const hasService = rawServiceId !== undefined && rawServiceId !== null;
  if (!hasPanel && !hasService) return undefined;
  if (hasPanel !== hasService) {
    throw new RouteValidationError(
      400,
      'INCOMPLETE_TARGET',
      'Both panelId and serviceId must be provided together'
    );
  }
  return validateTargetPair(panelRegistry, rawPanelId, rawServiceId, true);
}

export function resolvePatchPackageTarget(
  panelRegistry: RebeccaPanelRegistry | undefined,
  existing: AdminPackageDto,
  body: Record<string, unknown>,
  hasPanelKey: boolean,
  hasServiceKey: boolean
): { panelId: string; serviceId: number } | undefined {
  if (!hasPanelKey && !hasServiceKey) {
    return existing.panelId !== undefined && existing.serviceId !== undefined
      ? { panelId: existing.panelId, serviceId: existing.serviceId }
      : undefined;
  }

  const rawPanelId = body.panelId;
  const rawServiceId = body.serviceId;
  if (rawPanelId === null && rawServiceId === null) {
    return undefined;
  }

  if (
    rawPanelId === null ||
    rawPanelId === undefined ||
    rawServiceId === null ||
    rawServiceId === undefined
  ) {
    throw new RouteValidationError(
      400,
      'INCOMPLETE_TARGET',
      'Provide both panelId and serviceId together, or set both to null to reset to system default'
    );
  }

  const normalizedPanelId = typeof rawPanelId === 'string' ? rawPanelId.trim() : rawPanelId;
  const isTargetChanged =
    existing.panelId !== normalizedPanelId || existing.serviceId !== rawServiceId;
  return validateTargetPair(panelRegistry, rawPanelId, rawServiceId, isTargetChanged);
}

export function validateTargetPair(
  panelRegistry: RebeccaPanelRegistry | undefined,
  rawPanelId: unknown,
  rawServiceId: unknown,
  requireEnabledPanel: boolean
): { panelId: string; serviceId: number } {
  if (typeof rawPanelId !== 'string') {
    throw new RouteValidationError(
      400,
      'INVALID_PACKAGE_TARGET',
      'panelId must be a valid identifier string'
    );
  }
  const panelId = rawPanelId.trim();
  if (!PANEL_ID_PATTERN.test(panelId)) {
    throw new RouteValidationError(400, 'INVALID_PACKAGE_TARGET', 'panelId format is invalid');
  }

  const serviceId = parseSafeInt(
    rawServiceId,
    1,
    MAX_SERVICE_ID,
    'INVALID_PACKAGE_TARGET',
    `serviceId must be an integer between 1 and ${MAX_SERVICE_ID}`
  );

  if (!panelRegistry) {
    throw new RouteValidationError(503, 'SERVICE_UNAVAILABLE', 'Panel registry is unavailable');
  }

  const panel =
    typeof panelRegistry.getPanel === 'function'
      ? panelRegistry.getPanel(panelId)
      : panelRegistry.listPanels?.().find((candidate) => candidate.id === panelId);
  if (!panel) {
    throw new RouteValidationError(400, 'PANEL_NOT_FOUND', `Panel "${panelId}" does not exist`);
  }
  if (requireEnabledPanel && !panel.enabled) {
    throw new RouteValidationError(
      400,
      'PANEL_DISABLED',
      `Panel "${panelId}" is currently disabled`
    );
  }
  if (!panel.services.some((service) => service.serviceId === serviceId)) {
    throw new RouteValidationError(
      400,
      'SERVICE_NOT_FOUND',
      `Service ${serviceId} does not exist on panel "${panelId}"`
    );
  }

  return { panelId, serviceId };
}

export async function resolveCategoryIdInput(
  categoryService: PackageCategoryService | undefined,
  rawCategoryId: unknown
): Promise<string | undefined> {
  if (rawCategoryId === undefined || rawCategoryId === null) return undefined;
  if (typeof rawCategoryId !== 'string') {
    throw new RouteValidationError(
      400,
      'INVALID_CATEGORY_ID',
      'categoryId must be a string or null'
    );
  }
  const trimmed = rawCategoryId.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_CATEGORY_ID_LENGTH) {
    throw new RouteValidationError(
      400,
      'INVALID_CATEGORY_ID',
      `categoryId cannot exceed ${MAX_CATEGORY_ID_LENGTH} characters`
    );
  }
  if (!categoryService || typeof categoryService.getCategoryById !== 'function') {
    throw new RouteValidationError(503, 'SERVICE_UNAVAILABLE', 'Category service is unavailable');
  }
  const existing = await categoryService.getCategoryById(trimmed);
  if (!existing) {
    throw new RouteValidationError(
      400,
      'CATEGORY_NOT_FOUND',
      `Category "${trimmed}" does not exist`
    );
  }
  return existing.id;
}

// =============================================================================
// Rule Validation & ID Generation Helpers
// =============================================================================

export function validateOverrideFields(
  body: Record<string, unknown>,
  existing: Partial<Omit<CustomPriceOverride, 'id'>>
): Omit<CustomPriceOverride, 'id'> {
  const resolveOptInt = (
    key: 'minGb' | 'maxGb' | 'minDays' | 'maxDays' | 'price' | 'pricePerGb' | 'pricePerDay',
    min: number,
    max: number
  ): number | undefined => {
    if (!(key in body) || body[key] === undefined) return existing[key];
    if (body[key] === null) return undefined;
    return parseSafeInt(
      body[key],
      min,
      max,
      'INVALID_PRICE_OVERRIDE',
      `${key} must be an integer between ${min} and ${max}`
    );
  };

  const minGb = resolveOptInt('minGb', 1, MAX_GB_AMOUNT);
  const maxGb = resolveOptInt('maxGb', 1, MAX_GB_AMOUNT);
  const minDays = resolveOptInt('minDays', 1, MAX_DURATION_DAYS);
  const maxDays = resolveOptInt('maxDays', 1, MAX_DURATION_DAYS);
  const price = resolveOptInt('price', 0, MAX_PRICE);
  const pricePerGb = resolveOptInt('pricePerGb', 0, MAX_PRICE);
  const pricePerDay = resolveOptInt('pricePerDay', 0, MAX_PRICE);

  if (minGb !== undefined && maxGb !== undefined && minGb > maxGb) {
    throw new RouteValidationError(
      400,
      'INVALID_PRICE_OVERRIDE',
      'minGb cannot be greater than maxGb'
    );
  }
  if (minDays !== undefined && maxDays !== undefined && minDays > maxDays) {
    throw new RouteValidationError(
      400,
      'INVALID_PRICE_OVERRIDE',
      'minDays cannot be greater than maxDays'
    );
  }
  if (price === undefined && pricePerGb === undefined && pricePerDay === undefined) {
    throw new RouteValidationError(
      400,
      'INVALID_PRICE_OVERRIDE',
      'Override must specify at least one of price, pricePerGb, or pricePerDay'
    );
  }

  return {
    ...(minGb !== undefined ? { minGb } : {}),
    ...(maxGb !== undefined ? { maxGb } : {}),
    ...(minDays !== undefined ? { minDays } : {}),
    ...(maxDays !== undefined ? { maxDays } : {}),
    ...(price !== undefined ? { price } : {}),
    ...(pricePerGb !== undefined ? { pricePerGb } : {}),
    ...(pricePerDay !== undefined ? { pricePerDay } : {}),
  };
}

export function buildUniqueCloneName(
  ts: TranslationService,
  sourceName: string,
  existing: readonly AdminPackageDto[]
): string {
  const defaultLocale = typeof ts.getDefaultLocale === 'function' ? ts.getDefaultLocale() : 'en';
  const copyWord = defaultLocale === 'fa' ? 'کپی' : 'Copy';

  for (let attempt = 1; attempt <= 999; attempt++) {
    const suffix = attempt === 1 ? copyWord : `${copyWord} ${attempt}`;
    const maxBaseChars = Math.max(1, MAX_PACKAGE_NAME_LENGTH - [...suffix].length - 1);
    const candidate = `${[...sourceName].slice(0, maxBaseChars).join('')} ${suffix}`.trim();
    if (!hasDuplicatePackageName(existing, candidate)) {
      return candidate;
    }
  }
  throw new RouteValidationError(
    409,
    'DUPLICATE_PACKAGE_NAME',
    'Could not generate a unique clone package name'
  );
}

export function generateTierId(
  minGb: number,
  maxGb: number | undefined,
  existing: readonly VolumePricingTier[]
): string {
  const base = maxGb !== undefined ? `tier_${minGb}to${maxGb}gb` : `tier_${minGb}gb`;
  return makeUniqueId(
    base,
    existing.map((tier) => tier.id)
  );
}

export function generateOverrideId(
  override: Omit<CustomPriceOverride, 'id'>,
  existing: readonly CustomPriceOverride[]
): string {
  const parts: string[] = ['ovr'];
  if (override.minGb !== undefined || override.maxGb !== undefined) {
    parts.push(`${override.minGb ?? 1}to${override.maxGb ?? 'max'}gb`);
  }
  if (override.minDays !== undefined || override.maxDays !== undefined) {
    parts.push(`${override.minDays ?? 1}to${override.maxDays ?? 'max'}d`);
  }
  if (parts.length === 1) parts.push('rule');
  const base = parts.join('_').slice(0, 48);
  return makeUniqueId(
    base,
    existing.map((ovr) => ovr.id)
  );
}

export function makeUniqueId(base: string, existingIds: readonly string[]): string {
  const ids = new Set(existingIds);
  if (!ids.has(base)) return base;
  for (let suffix = 2; suffix <= 999; suffix++) {
    const candidate = `${base.slice(0, 56)}_${suffix}`;
    if (!ids.has(candidate)) return candidate;
  }
  throw new RouteValidationError(409, 'ID_SPACE_EXHAUSTED', 'Could not allocate unique rule ID');
}

// =============================================================================
// Primitive Validators & Error Handling
// =============================================================================

export function assertBodyRecord(
  body: unknown,
  code = 'INVALID_REQUEST_BODY',
  message = 'Request body must be a JSON object'
): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RouteValidationError(400, code, message);
  }
  return body as Record<string, unknown>;
}

export function parsePackageParamId(raw: string): string {
  return parseStrictIdentifier(raw, 'INVALID_PACKAGE_ID', 'Package ID');
}

export function parseCategoryParamId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new RouteValidationError(400, 'INVALID_CATEGORY_ID', 'Category ID is required');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CATEGORY_ID_LENGTH) {
    throw new RouteValidationError(
      400,
      'INVALID_CATEGORY_ID',
      `Category ID must be 1..${MAX_CATEGORY_ID_LENGTH} characters`
    );
  }
  return trimmed;
}

export function parseStrictIdentifier(value: unknown, code: string, label: string): string {
  if (typeof value !== 'string') {
    throw new RouteValidationError(400, code, `${label} must be a valid identifier string`);
  }
  const trimmed = value.trim();
  if (!PACKAGE_ID_PATTERN.test(trimmed)) {
    throw new RouteValidationError(400, code, `${label} must match /^[a-z0-9][a-z0-9_-]{0,63}$/`);
  }
  return trimmed;
}

export function parseTrimmedString(
  value: unknown,
  maxLength: number,
  code: string,
  message: string
): string {
  if (typeof value !== 'string') {
    throw new RouteValidationError(400, code, message);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new RouteValidationError(400, code, message);
  }
  return trimmed;
}

export function parseOptionalNullableText(
  value: unknown,
  maxLength: number,
  code: string,
  message: string
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new RouteValidationError(400, code, message);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) {
    throw new RouteValidationError(400, code, message);
  }
  return trimmed;
}

export function parseOptionalNullableSafeInt(
  value: unknown,
  min: number,
  max: number,
  code: string,
  message: string
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return parseSafeInt(value, min, max, code, message);
}

export function parseSafeInt(
  value: unknown,
  min: number,
  max: number,
  code: string,
  message: string
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RouteValidationError(400, code, message);
  }
  return value;
}

export function parseFiniteNumber(
  value: unknown,
  min: number,
  max: number,
  code: string,
  message: string
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RouteValidationError(400, code, message);
  }
  return value;
}

export function parseBooleanField(value: unknown, code: string, fieldName: string): boolean {
  if (typeof value !== 'boolean') {
    throw new RouteValidationError(400, code, `${fieldName} must be a boolean`);
  }
  return value;
}

export function parseReorderIds(rawOrderedIds: unknown, existingIds: readonly string[]): string[] {
  if (!Array.isArray(rawOrderedIds)) {
    throw new RouteValidationError(
      400,
      'INVALID_REORDER_IDS',
      'orderedIds must be an array of IDs'
    );
  }
  if (rawOrderedIds.length !== existingIds.length) {
    throw new RouteValidationError(
      400,
      'INVALID_REORDER_IDS',
      'orderedIds must include every existing item exactly once'
    );
  }

  const existingSet = new Set(existingIds);
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const item of rawOrderedIds) {
    if (typeof item !== 'string') {
      throw new RouteValidationError(
        400,
        'INVALID_REORDER_IDS',
        'Every entry in orderedIds must be a string'
      );
    }
    const id = item.trim();
    if (!id || seen.has(id) || !existingSet.has(id)) {
      throw new RouteValidationError(
        400,
        'INVALID_REORDER_IDS',
        'orderedIds must be a duplicate-free permutation of existing IDs'
      );
    }
    seen.add(id);
    normalized.push(id);
  }

  return normalized;
}

export function handleRouteError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof RouteValidationError) {
    return reply.code(err.statusCode).send({
      error: err.message,
      code: err.code,
    });
  }
  if (err instanceof Error) {
    if (err.message === 'INVALID_CATEGORY_NAME') {
      return reply.code(400).send({
        error: 'Category name must be a non-empty string up to 100 characters',
        code: 'INVALID_CATEGORY_NAME',
      });
    }
  }
  throw err;
}
