import type { FastifyInstance } from 'fastify';
import { MAX_INVENTORY_VALUE } from '../../../../domain/services/InventoryService.js';
import {
  generatePackageId,
  hasDuplicatePackageName,
  isValidPackageCurrency,
  isValidPackageResetStrategy,
  MAX_CHECKOUT_NOTE_LENGTH,
  MAX_CURRENCY_PRICE_USDT,
  MAX_DURATION_DAYS,
  MAX_DURATION_HOURS,
  MAX_GB_AMOUNT,
  MAX_PACKAGE_COUNT,
  MAX_PACKAGE_IP_LIMIT,
  MAX_PACKAGE_NAME_LENGTH,
  MAX_PACKAGE_SPEED_LIMIT_KBPS,
  MAX_PRICE,
  type PackagePriceCurrency,
} from '../../../../domain/services/PricingService.js';
import type { RebeccaDataLimitResetStrategy } from '../../../../domain/services/RebeccaService.js';
import {
  MAX_EXPIRY_WARNING_DAYS,
  MAX_LOW_STOCK_THRESHOLD,
  MAX_LOW_TRAFFIC_THRESHOLD_GB,
  MAX_REFUND_WINDOW_HOURS,
  RouteValidationError,
  type AdminPackageDto,
  type AdminPackageRoutesDeps,
} from './types.js';
import {
  assertBodyRecord,
  buildCategoryDtos,
  buildTargetSummaries,
  buildUniqueCloneName,
  enrichPackagesWithInventory,
  handleRouteError,
  loadPackagePolicies,
  loadPackagesSnapshot,
  parseBooleanField,
  parseFiniteNumber,
  parseOptionalNullableSafeInt,
  parsePackageParamId,
  parseReorderIds,
  parseSafeInt,
  parseStrictIdentifier,
  parseTrimmedString,
  recordAudit,
  requireCategoryService,
  requireTranslationService,
  resolveCategoryIdInput,
  resolveCreatePackageTarget,
  resolvePatchPackageTarget,
  saveSettingSingle,
  saveSettingsBatch,
} from './shared.js';

export function registerAdminPackageCrudRoutes(
  adminScope: FastifyInstance,
  deps: AdminPackageRoutesDeps
): void {
  adminScope.get<{
    Querystring: { includeDisabled?: string; categoryId?: string; panelId?: string };
  }>('/api/admin/packages', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const categoryService = requireCategoryService(deps);
      const snapshot = loadPackagesSnapshot(ts);
      const rawCategories = await categoryService.listCategories(true);
      const categories = buildCategoryDtos(rawCategories, snapshot.packages);

      const includeDisabled = request.query.includeDisabled !== 'false';
      const filterCategoryId = request.query.categoryId?.trim();
      const filterPanelId = request.query.panelId?.trim();

      const filteredPackages = snapshot.packages
        .filter((pkg) => includeDisabled || pkg.enabled)
        .filter((pkg) => {
          if (!filterCategoryId) return true;
          return filterCategoryId === 'uncategorized'
            ? !pkg.categoryId
            : pkg.categoryId === filterCategoryId;
        })
        .filter((pkg) => (!filterPanelId ? true : pkg.panelId === filterPanelId));

      const fleetSnapshot = deps.inventoryService
        ? await deps.inventoryService.getFleetCapacitySnapshot().catch(() => null)
        : null;
      const enrichedPackages = await enrichPackagesWithInventory(
        filteredPackages,
        deps,
        fleetSnapshot ?? undefined
      );

      const policies = loadPackagePolicies(ts);
      let currencyRate: {
        rateToman: number;
        provider: string;
        fetchedAt: string;
        fresh: boolean;
        roundingStep: 100 | 1_000 | 10_000;
        maxAgeMinutes: number;
      } | null = null;
      if (deps.pricingService && typeof deps.pricingService.getLiveUsdRate === 'function') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const liveRate = await Promise.race([
          deps.pricingService.getLiveUsdRate().catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 2_500);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
        if (liveRate) {
          const ageMs = Date.now() - liveRate.fetchedAt.getTime();
          currencyRate = {
            rateToman: liveRate.rateToman,
            provider: liveRate.provider,
            fetchedAt: liveRate.fetchedAt.toISOString(),
            fresh: ageMs <= policies.currencyRateMaxAgeMinutes * 60_000,
            roundingStep: policies.currencyPriceRoundingStep,
            maxAgeMinutes: policies.currencyRateMaxAgeMinutes,
          };
        }
      }

      return reply.code(200).send({
        packages: enrichedPackages,
        totalPackages: snapshot.packages.length,
        isFallbackActive: snapshot.isFallbackActive,
        categories,
        policies,
        currencyRate,
        targets: buildTargetSummaries(deps.panelRegistry, fleetSnapshot ?? undefined),
        bounds: {
          maxPackages: MAX_PACKAGE_COUNT,
          maxNameLength: MAX_PACKAGE_NAME_LENGTH,
          maxGbAmount: MAX_GB_AMOUNT,
          maxDurationDays: MAX_DURATION_DAYS,
          maxPrice: MAX_PRICE,
          maxLowTrafficThresholdGb: MAX_LOW_TRAFFIC_THRESHOLD_GB,
          maxExpiryWarningDays: MAX_EXPIRY_WARNING_DAYS,
          maxRefundWindowHours: MAX_REFUND_WINDOW_HOURS,
          maxLowStockThreshold: MAX_LOW_STOCK_THRESHOLD,
          maxStockRemaining: MAX_INVENTORY_VALUE,
        },
      });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.post('/api/admin/packages', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const body = assertBodyRecord(request.body);
      const snapshot = loadPackagesSnapshot(ts);
      if (snapshot.packages.length >= MAX_PACKAGE_COUNT) {
        throw new RouteValidationError(
          400,
          'PACKAGE_LIMIT_REACHED',
          `Cannot exceed ${MAX_PACKAGE_COUNT} packages`
        );
      }

      const name = parseTrimmedString(
        body.name,
        MAX_PACKAGE_NAME_LENGTH,
        'INVALID_PACKAGE_NAME',
        'Package name must be a non-empty string up to 120 characters'
      );
      if (hasDuplicatePackageName(snapshot.packages, name)) {
        throw new RouteValidationError(
          409,
          'DUPLICATE_PACKAGE_NAME',
          'A package with this name already exists'
        );
      }

      const explicitId =
        body.id !== undefined
          ? parseStrictIdentifier(body.id, 'INVALID_PACKAGE_ID', 'Package ID')
          : undefined;
      const id = explicitId ?? generatePackageId(name, snapshot.packages);
      if (snapshot.packages.some((pkg) => pkg.id === id)) {
        throw new RouteValidationError(
          409,
          'DUPLICATE_PACKAGE_ID',
          `Package ID "${id}" already exists`
        );
      }

      const gbAmount = parseSafeInt(
        body.gbAmount,
        1,
        MAX_GB_AMOUNT,
        'INVALID_PACKAGE_GB',
        `gbAmount must be an integer between 1 and ${MAX_GB_AMOUNT}`
      );
      const durationHours =
        body.durationHours !== undefined && body.durationHours !== null && body.durationHours !== ''
          ? parseSafeInt(
              body.durationHours,
              1,
              MAX_DURATION_HOURS,
              'INVALID_PACKAGE_HOURS',
              `durationHours must be an integer between 1 and ${MAX_DURATION_HOURS}`
            )
          : undefined;
      const durationDays =
        body.durationDays !== undefined && body.durationDays !== null && body.durationDays !== ''
          ? parseSafeInt(
              body.durationDays,
              1,
              MAX_DURATION_DAYS,
              'INVALID_PACKAGE_DAYS',
              `durationDays must be an integer between 1 and ${MAX_DURATION_DAYS}`
            )
          : durationHours !== undefined
            ? Math.max(1, Math.ceil(durationHours / 24))
            : parseSafeInt(
                body.durationDays,
                1,
                MAX_DURATION_DAYS,
                'INVALID_PACKAGE_DAYS',
                `durationDays must be an integer between 1 and ${MAX_DURATION_DAYS}`
              );

      let priceCurrency: PackagePriceCurrency | undefined;
      if (
        body.priceCurrency !== undefined &&
        body.priceCurrency !== null &&
        body.priceCurrency !== ''
      ) {
        if (!isValidPackageCurrency(body.priceCurrency)) {
          throw new RouteValidationError(
            400,
            'INVALID_PACKAGE_CURRENCY',
            'priceCurrency must be "IRT" or "USDT"'
          );
        }
        priceCurrency = body.priceCurrency;
      }
      const isUsdt = priceCurrency === 'USDT';
      const currencyPrice = isUsdt
        ? Math.round(
            parseFiniteNumber(
              body.currencyPrice,
              0.0001,
              MAX_CURRENCY_PRICE_USDT,
              'INVALID_PACKAGE_CURRENCY_PRICE',
              `currencyPrice must be a positive number up to ${MAX_CURRENCY_PRICE_USDT}`
            ) * 10_000
          ) / 10_000
        : undefined;
      const price = isUsdt
        ? body.price !== undefined && body.price !== null && body.price !== ''
          ? parseSafeInt(
              body.price,
              0,
              MAX_PRICE,
              'INVALID_PACKAGE_PRICE',
              'price must be a non-negative safe integer'
            )
          : 0
        : parseSafeInt(
            body.price,
            1,
            MAX_PRICE,
            'INVALID_PACKAGE_PRICE',
            'price must be a positive safe integer'
          );
      const firstPurchasePrice =
        body.firstPurchasePrice !== undefined &&
        body.firstPurchasePrice !== null &&
        body.firstPurchasePrice !== ''
          ? parseSafeInt(
              body.firstPurchasePrice,
              1,
              MAX_PRICE,
              'INVALID_FIRST_PURCHASE_PRICE',
              'firstPurchasePrice must be a positive safe integer'
            )
          : undefined;
      const enabled =
        body.enabled !== undefined
          ? parseBooleanField(body.enabled, 'INVALID_ENABLED_FLAG', 'enabled')
          : true;
      const forPurchase =
        body.forPurchase !== undefined
          ? parseBooleanField(body.forPurchase, 'INVALID_FOR_PURCHASE_FLAG', 'forPurchase')
          : undefined;
      const forRenewal =
        body.forRenewal !== undefined
          ? parseBooleanField(body.forRenewal, 'INVALID_FOR_RENEWAL_FLAG', 'forRenewal')
          : undefined;
      const checkoutNote =
        body.checkoutNote !== undefined &&
        body.checkoutNote !== null &&
        String(body.checkoutNote).trim().length > 0
          ? parseTrimmedString(
              body.checkoutNote,
              MAX_CHECKOUT_NOTE_LENGTH,
              'INVALID_CHECKOUT_NOTE',
              `checkoutNote must be at most ${MAX_CHECKOUT_NOTE_LENGTH} characters`
            )
          : undefined;
      const startOnFirstUse =
        body.startOnFirstUse !== undefined
          ? parseBooleanField(
              body.startOnFirstUse,
              'INVALID_START_ON_FIRST_USE_FLAG',
              'startOnFirstUse'
            )
          : undefined;
      const rolloverQuota =
        body.rolloverQuota !== undefined
          ? parseBooleanField(body.rolloverQuota, 'INVALID_ROLLOVER_QUOTA_FLAG', 'rolloverQuota')
          : undefined;
      const ipLimit =
        body.ipLimit !== undefined && body.ipLimit !== null && body.ipLimit !== ''
          ? parseSafeInt(
              body.ipLimit,
              0,
              MAX_PACKAGE_IP_LIMIT,
              'INVALID_PACKAGE_IP_LIMIT',
              `ipLimit must be an integer between 0 and ${MAX_PACKAGE_IP_LIMIT}`
            )
          : undefined;
      const speedLimitKbps =
        body.speedLimitKbps !== undefined &&
        body.speedLimitKbps !== null &&
        body.speedLimitKbps !== ''
          ? parseSafeInt(
              body.speedLimitKbps,
              0,
              MAX_PACKAGE_SPEED_LIMIT_KBPS,
              'INVALID_PACKAGE_SPEED_LIMIT',
              `speedLimitKbps must be an integer between 0 and ${MAX_PACKAGE_SPEED_LIMIT_KBPS}`
            )
          : undefined;
      let dataLimitResetStrategy: RebeccaDataLimitResetStrategy | undefined;
      if (
        body.dataLimitResetStrategy !== undefined &&
        body.dataLimitResetStrategy !== null &&
        body.dataLimitResetStrategy !== ''
      ) {
        if (!isValidPackageResetStrategy(body.dataLimitResetStrategy)) {
          throw new RouteValidationError(
            400,
            'INVALID_PACKAGE_RESET_STRATEGY',
            'dataLimitResetStrategy must be one of no_reset, day, week, month, year'
          );
        }
        dataLimitResetStrategy = body.dataLimitResetStrategy;
      }
      const stockRemaining = parseOptionalNullableSafeInt(
        body.stockRemaining,
        0,
        MAX_INVENTORY_VALUE,
        'INVALID_PACKAGE_STOCK',
        `stockRemaining must be null or an integer between 0 and ${MAX_INVENTORY_VALUE}`
      );
      const maxPurchasesPerUser = parseOptionalNullableSafeInt(
        body.maxPurchasesPerUser,
        1,
        MAX_INVENTORY_VALUE,
        'INVALID_PACKAGE_USER_LIMIT',
        `maxPurchasesPerUser must be null or an integer between 1 and ${MAX_INVENTORY_VALUE}`
      );

      const target = resolveCreatePackageTarget(deps.panelRegistry, body.panelId, body.serviceId);
      const categoryId = await resolveCategoryIdInput(deps.packageCategoryService, body.categoryId);

      const createdPkg: AdminPackageDto = {
        id,
        name,
        gbAmount,
        durationDays,
        ...(durationHours !== undefined ? { durationHours } : {}),
        price,
        ...(firstPurchasePrice !== undefined ? { firstPurchasePrice } : {}),
        enabled,
        ...(forPurchase !== undefined ? { forPurchase } : {}),
        ...(forRenewal !== undefined ? { forRenewal } : {}),
        ...(checkoutNote !== undefined ? { checkoutNote } : {}),
        ...(priceCurrency !== undefined ? { priceCurrency } : {}),
        ...(currencyPrice !== undefined ? { currencyPrice } : {}),
        ...(target ? { panelId: target.panelId, serviceId: target.serviceId } : {}),
        ...(categoryId ? { categoryId } : {}),
        ...(startOnFirstUse !== undefined ? { startOnFirstUse } : {}),
        ...(rolloverQuota !== undefined ? { rolloverQuota } : {}),
        ...(ipLimit !== undefined ? { ipLimit } : {}),
        ...(speedLimitKbps !== undefined ? { speedLimitKbps } : {}),
        ...(dataLimitResetStrategy !== undefined ? { dataLimitResetStrategy } : {}),
      };

      const nextPackages = [...snapshot.packages, createdPkg];
      await saveSettingSingle(ts, 'packages_json', JSON.stringify(nextPackages));
      if (
        deps.inventoryService &&
        (stockRemaining !== undefined || maxPurchasesPerUser !== undefined)
      ) {
        await deps.inventoryService.setPackageInventory(id, {
          ...(stockRemaining !== undefined ? { stockRemaining } : {}),
          ...(maxPurchasesPerUser !== undefined ? { maxPurchasesPerUser } : {}),
        });
      }
      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_create_package',
        'package',
        id,
        {
          name,
          gbAmount,
          durationDays,
          price,
          ...(target ?? {}),
          ...(categoryId ? { categoryId } : {}),
          ...(stockRemaining !== undefined ? { stockRemaining } : {}),
          ...(maxPurchasesPerUser !== undefined ? { maxPurchasesPerUser } : {}),
        }
      );

      const enrichedAll = await enrichPackagesWithInventory(nextPackages, deps);
      const enrichedCreated = enrichedAll.find((pkg) => pkg.id === id) ?? createdPkg;
      return reply.code(201).send({ package: enrichedCreated, packages: enrichedAll });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.put('/api/admin/packages/policies', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const body = assertBodyRecord(request.body);
      const updates: Record<string, string> = {};

      if ('packageDisplayMode' in body && body.packageDisplayMode !== undefined) {
        if (body.packageDisplayMode !== 'specs' && body.packageDisplayMode !== 'name') {
          throw new RouteValidationError(
            400,
            'INVALID_DISPLAY_MODE',
            'packageDisplayMode must be "specs" or "name"'
          );
        }
        updates.package_display_mode = body.packageDisplayMode;
      }

      if ('lowTrafficThresholdGb' in body && body.lowTrafficThresholdGb !== undefined) {
        const threshold = parseFiniteNumber(
          body.lowTrafficThresholdGb,
          0,
          MAX_LOW_TRAFFIC_THRESHOLD_GB,
          'INVALID_LOW_TRAFFIC_THRESHOLD',
          `lowTrafficThresholdGb must be a finite number between 0 and ${MAX_LOW_TRAFFIC_THRESHOLD_GB}`
        );
        updates.low_traffic_threshold_gb = String(threshold);
      }

      if ('expiryWarningDays' in body && body.expiryWarningDays !== undefined) {
        const warningDays = parseSafeInt(
          body.expiryWarningDays,
          0,
          MAX_EXPIRY_WARNING_DAYS,
          'INVALID_EXPIRY_WARNING_DAYS',
          `expiryWarningDays must be an integer between 0 and ${MAX_EXPIRY_WARNING_DAYS}`
        );
        updates.expiry_warning_days = String(warningDays);
      }

      if ('refundWindowHours' in body && body.refundWindowHours !== undefined) {
        const refundHours = parseSafeInt(
          body.refundWindowHours,
          0,
          MAX_REFUND_WINDOW_HOURS,
          'INVALID_REFUND_WINDOW_HOURS',
          `refundWindowHours must be an integer between 0 and ${MAX_REFUND_WINDOW_HOURS}`
        );
        updates.refund_window_hours = String(refundHours);
      }

      if ('showOutOfStockPackages' in body && body.showOutOfStockPackages !== undefined) {
        const showOutOfStock = parseBooleanField(
          body.showOutOfStockPackages,
          'INVALID_SHOW_OUT_OF_STOCK',
          'showOutOfStockPackages'
        );
        updates.shop_show_out_of_stock = showOutOfStock ? 'true' : 'false';
      }

      if ('lowStockThreshold' in body && body.lowStockThreshold !== undefined) {
        const threshold = parseSafeInt(
          body.lowStockThreshold,
          1,
          MAX_LOW_STOCK_THRESHOLD,
          'INVALID_LOW_STOCK_THRESHOLD',
          `lowStockThreshold must be an integer between 1 and ${MAX_LOW_STOCK_THRESHOLD}`
        );
        updates.shop_low_stock_threshold = String(threshold);
      }

      if ('currencyPriceRoundingStep' in body && body.currencyPriceRoundingStep !== undefined) {
        const step = parseSafeInt(
          body.currencyPriceRoundingStep,
          100,
          10_000,
          'INVALID_CURRENCY_ROUNDING_STEP',
          'currencyPriceRoundingStep must be 100, 1000, or 10000'
        );
        if (step !== 100 && step !== 1_000 && step !== 10_000) {
          throw new RouteValidationError(
            400,
            'INVALID_CURRENCY_ROUNDING_STEP',
            'currencyPriceRoundingStep must be 100, 1000, or 10000'
          );
        }
        updates.currency_price_rounding_step = String(step);
      }

      if ('currencyRateMaxAgeMinutes' in body && body.currencyRateMaxAgeMinutes !== undefined) {
        const mins = parseSafeInt(
          body.currencyRateMaxAgeMinutes,
          5,
          1_440,
          'INVALID_CURRENCY_MAX_AGE',
          'currencyRateMaxAgeMinutes must be an integer between 5 and 1440'
        );
        updates.currency_rate_max_age_minutes = String(mins);
      }

      if ('nextPlansEnabled' in body && body.nextPlansEnabled !== undefined) {
        const flag = parseBooleanField(
          body.nextPlansEnabled,
          'INVALID_NEXT_PLANS_FLAG',
          'nextPlansEnabled'
        );
        updates.next_plans_enabled = flag ? 'true' : 'false';
      }

      if ('addonExtraGbEnabled' in body && body.addonExtraGbEnabled !== undefined) {
        const flag = parseBooleanField(
          body.addonExtraGbEnabled,
          'INVALID_ADDON_FLAG',
          'addonExtraGbEnabled'
        );
        updates.addon_extra_gb_enabled = flag ? 'true' : 'false';
      }
      if ('addonExtraGbPricePerGb' in body && body.addonExtraGbPricePerGb !== undefined) {
        const rate = parseSafeInt(
          body.addonExtraGbPricePerGb,
          1,
          MAX_PRICE,
          'INVALID_ADDON_PRICE',
          'addonExtraGbPricePerGb must be a positive safe integer'
        );
        updates.addon_extra_gb_price_per_gb = String(rate);
      }
      if ('addonExtraGbMin' in body && body.addonExtraGbMin !== undefined) {
        const min = parseSafeInt(
          body.addonExtraGbMin,
          1,
          1_000,
          'INVALID_ADDON_BOUNDS',
          'addonExtraGbMin must be between 1 and 1000'
        );
        updates.addon_extra_gb_min = String(min);
      }
      if ('addonExtraGbMax' in body && body.addonExtraGbMax !== undefined) {
        const max = parseSafeInt(
          body.addonExtraGbMax,
          1,
          MAX_GB_AMOUNT,
          'INVALID_ADDON_BOUNDS',
          `addonExtraGbMax must be between 1 and ${MAX_GB_AMOUNT}`
        );
        updates.addon_extra_gb_max = String(max);
      }
      if ('addonExtraDaysEnabled' in body && body.addonExtraDaysEnabled !== undefined) {
        const flag = parseBooleanField(
          body.addonExtraDaysEnabled,
          'INVALID_ADDON_FLAG',
          'addonExtraDaysEnabled'
        );
        updates.addon_extra_days_enabled = flag ? 'true' : 'false';
      }
      if ('addonExtraDaysPricePerDay' in body && body.addonExtraDaysPricePerDay !== undefined) {
        const rate = parseSafeInt(
          body.addonExtraDaysPricePerDay,
          1,
          MAX_PRICE,
          'INVALID_ADDON_PRICE',
          'addonExtraDaysPricePerDay must be a positive safe integer'
        );
        updates.addon_extra_days_price_per_day = String(rate);
      }
      if ('addonExtraDaysMin' in body && body.addonExtraDaysMin !== undefined) {
        const min = parseSafeInt(
          body.addonExtraDaysMin,
          1,
          365,
          'INVALID_ADDON_BOUNDS',
          'addonExtraDaysMin must be between 1 and 365'
        );
        updates.addon_extra_days_min = String(min);
      }
      if ('addonExtraDaysMax' in body && body.addonExtraDaysMax !== undefined) {
        const max = parseSafeInt(
          body.addonExtraDaysMax,
          1,
          MAX_DURATION_DAYS,
          'INVALID_ADDON_BOUNDS',
          `addonExtraDaysMax must be between 1 and ${MAX_DURATION_DAYS}`
        );
        updates.addon_extra_days_max = String(max);
      }

      const currentPolicies = loadPackagePolicies(ts);
      const effectiveGbMin =
        updates.addon_extra_gb_min !== undefined
          ? Number(updates.addon_extra_gb_min)
          : currentPolicies.addonExtraGbMin;
      const effectiveGbMax =
        updates.addon_extra_gb_max !== undefined
          ? Number(updates.addon_extra_gb_max)
          : currentPolicies.addonExtraGbMax;
      if (effectiveGbMin > effectiveGbMax) {
        throw new RouteValidationError(
          400,
          'INVALID_ADDON_BOUNDS',
          'addonExtraGbMin cannot exceed addonExtraGbMax'
        );
      }
      const effectiveDaysMin =
        updates.addon_extra_days_min !== undefined
          ? Number(updates.addon_extra_days_min)
          : currentPolicies.addonExtraDaysMin;
      const effectiveDaysMax =
        updates.addon_extra_days_max !== undefined
          ? Number(updates.addon_extra_days_max)
          : currentPolicies.addonExtraDaysMax;
      if (effectiveDaysMin > effectiveDaysMax) {
        throw new RouteValidationError(
          400,
          'INVALID_ADDON_BOUNDS',
          'addonExtraDaysMin cannot exceed addonExtraDaysMax'
        );
      }

      if (Object.keys(updates).length === 0) {
        throw new RouteValidationError(
          400,
          'EMPTY_UPDATE',
          'Provide at least one policy setting to update'
        );
      }

      await saveSettingsBatch(ts, updates);
      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_update_package_policies',
        'setting',
        'package_policies',
        updates
      );

      return reply.code(200).send({ policies: loadPackagePolicies(ts) });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.post('/api/admin/packages/reorder', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const body = assertBodyRecord(request.body);
      const snapshot = loadPackagesSnapshot(ts);
      const orderedIds = parseReorderIds(
        body.orderedIds,
        snapshot.packages.map((pkg) => pkg.id)
      );
      const byId = new Map(snapshot.packages.map((pkg) => [pkg.id, pkg]));
      const nextPackages = orderedIds.map((id) => byId.get(id)!);

      await saveSettingSingle(ts, 'packages_json', JSON.stringify(nextPackages));
      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_reorder_packages',
        'package',
        'order',
        { orderedIds }
      );

      return reply.code(200).send({ packages: nextPackages });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.patch<{ Params: { id: string } }>(
    '/api/admin/packages/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const pkgId = parsePackageParamId(request.params.id);
        const body = assertBodyRecord(request.body);
        const snapshot = loadPackagesSnapshot(ts);
        const index = snapshot.packages.findIndex((pkg) => pkg.id === pkgId);
        if (index === -1) {
          throw new RouteValidationError(404, 'PACKAGE_NOT_FOUND', 'Package not found');
        }
        const existing = snapshot.packages[index]!;

        const hasPackageJsonField =
          'name' in body ||
          'gbAmount' in body ||
          'durationDays' in body ||
          'durationHours' in body ||
          'price' in body ||
          'firstPurchasePrice' in body ||
          'enabled' in body ||
          'forPurchase' in body ||
          'forRenewal' in body ||
          'checkoutNote' in body ||
          'priceCurrency' in body ||
          'currencyPrice' in body ||
          'panelId' in body ||
          'serviceId' in body ||
          'categoryId' in body ||
          'startOnFirstUse' in body ||
          'rolloverQuota' in body ||
          'ipLimit' in body ||
          'speedLimitKbps' in body ||
          'dataLimitResetStrategy' in body;
        const hasInventoryField = 'stockRemaining' in body || 'maxPurchasesPerUser' in body;
        const hasKnownField = hasPackageJsonField || hasInventoryField;
        if (!hasKnownField) {
          throw new RouteValidationError(
            400,
            'EMPTY_UPDATE',
            'Provide at least one package field to update'
          );
        }

        const stockRemaining = parseOptionalNullableSafeInt(
          body.stockRemaining,
          0,
          MAX_INVENTORY_VALUE,
          'INVALID_PACKAGE_STOCK',
          `stockRemaining must be null or an integer between 0 and ${MAX_INVENTORY_VALUE}`
        );
        const maxPurchasesPerUser = parseOptionalNullableSafeInt(
          body.maxPurchasesPerUser,
          1,
          MAX_INVENTORY_VALUE,
          'INVALID_PACKAGE_USER_LIMIT',
          `maxPurchasesPerUser must be null or an integer between 1 and ${MAX_INVENTORY_VALUE}`
        );

        const nextName =
          'name' in body && body.name !== undefined
            ? parseTrimmedString(
                body.name,
                MAX_PACKAGE_NAME_LENGTH,
                'INVALID_PACKAGE_NAME',
                'Package name must be a non-empty string up to 120 characters'
              )
            : existing.name;
        if (hasDuplicatePackageName(snapshot.packages, nextName, index)) {
          throw new RouteValidationError(
            409,
            'DUPLICATE_PACKAGE_NAME',
            'A package with this name already exists'
          );
        }

        const nextGbAmount =
          'gbAmount' in body && body.gbAmount !== undefined
            ? parseSafeInt(
                body.gbAmount,
                1,
                MAX_GB_AMOUNT,
                'INVALID_PACKAGE_GB',
                `gbAmount must be an integer between 1 and ${MAX_GB_AMOUNT}`
              )
            : existing.gbAmount;

        const nextDurationHours =
          'durationHours' in body
            ? body.durationHours === null ||
              body.durationHours === undefined ||
              body.durationHours === ''
              ? undefined
              : parseSafeInt(
                  body.durationHours,
                  1,
                  MAX_DURATION_HOURS,
                  'INVALID_PACKAGE_HOURS',
                  `durationHours must be an integer between 1 and ${MAX_DURATION_HOURS}`
                )
            : existing.durationHours;

        const nextDurationDays =
          'durationDays' in body && body.durationDays !== undefined
            ? parseSafeInt(
                body.durationDays,
                1,
                MAX_DURATION_DAYS,
                'INVALID_PACKAGE_DAYS',
                `durationDays must be an integer between 1 and ${MAX_DURATION_DAYS}`
              )
            : nextDurationHours !== undefined && existing.durationHours === undefined
              ? Math.max(1, Math.ceil(nextDurationHours / 24))
              : existing.durationDays;

        let nextPriceCurrency = existing.priceCurrency;
        if ('priceCurrency' in body) {
          if (
            body.priceCurrency === null ||
            body.priceCurrency === undefined ||
            body.priceCurrency === ''
          ) {
            nextPriceCurrency = undefined;
          } else if (isValidPackageCurrency(body.priceCurrency)) {
            nextPriceCurrency = body.priceCurrency;
          } else {
            throw new RouteValidationError(
              400,
              'INVALID_PACKAGE_CURRENCY',
              'priceCurrency must be "IRT" or "USDT"'
            );
          }
        }
        const nextIsUsdt = nextPriceCurrency === 'USDT';
        const nextCurrencyPrice = nextIsUsdt
          ? 'currencyPrice' in body
            ? Math.round(
                parseFiniteNumber(
                  body.currencyPrice,
                  0.0001,
                  MAX_CURRENCY_PRICE_USDT,
                  'INVALID_PACKAGE_CURRENCY_PRICE',
                  `currencyPrice must be a positive number up to ${MAX_CURRENCY_PRICE_USDT}`
                ) * 10_000
              ) / 10_000
            : existing.currencyPrice !== undefined && existing.currencyPrice > 0
              ? existing.currencyPrice
              : (() => {
                  throw new RouteValidationError(
                    400,
                    'INVALID_PACKAGE_CURRENCY_PRICE',
                    'currencyPrice is required when priceCurrency is USDT'
                  );
                })()
          : undefined;

        const nextPrice =
          'price' in body && body.price !== undefined
            ? parseSafeInt(
                body.price,
                nextIsUsdt ? 0 : 1,
                MAX_PRICE,
                'INVALID_PACKAGE_PRICE',
                nextIsUsdt
                  ? 'price must be a non-negative safe integer'
                  : 'price must be a positive safe integer'
              )
            : !nextIsUsdt && existing.price <= 0
              ? (() => {
                  throw new RouteValidationError(
                    400,
                    'INVALID_PACKAGE_PRICE',
                    'price must be a positive safe integer for IRT packages'
                  );
                })()
              : existing.price;

        const nextFirstPurchasePrice =
          'firstPurchasePrice' in body
            ? body.firstPurchasePrice === null ||
              body.firstPurchasePrice === undefined ||
              body.firstPurchasePrice === ''
              ? undefined
              : parseSafeInt(
                  body.firstPurchasePrice,
                  1,
                  MAX_PRICE,
                  'INVALID_FIRST_PURCHASE_PRICE',
                  'firstPurchasePrice must be a positive safe integer'
                )
            : existing.firstPurchasePrice;

        const nextEnabled =
          'enabled' in body && body.enabled !== undefined
            ? parseBooleanField(body.enabled, 'INVALID_ENABLED_FLAG', 'enabled')
            : existing.enabled;

        const nextForPurchase =
          'forPurchase' in body
            ? body.forPurchase === null || body.forPurchase === undefined
              ? undefined
              : parseBooleanField(body.forPurchase, 'INVALID_FOR_PURCHASE_FLAG', 'forPurchase')
            : existing.forPurchase;

        const nextForRenewal =
          'forRenewal' in body
            ? body.forRenewal === null || body.forRenewal === undefined
              ? undefined
              : parseBooleanField(body.forRenewal, 'INVALID_FOR_RENEWAL_FLAG', 'forRenewal')
            : existing.forRenewal;

        const nextCheckoutNote =
          'checkoutNote' in body
            ? body.checkoutNote === null ||
              body.checkoutNote === undefined ||
              String(body.checkoutNote).trim() === ''
              ? undefined
              : parseTrimmedString(
                  body.checkoutNote,
                  MAX_CHECKOUT_NOTE_LENGTH,
                  'INVALID_CHECKOUT_NOTE',
                  `checkoutNote must be at most ${MAX_CHECKOUT_NOTE_LENGTH} characters`
                )
            : existing.checkoutNote;

        const nextTarget = resolvePatchPackageTarget(
          deps.panelRegistry,
          existing,
          body,
          'panelId' in body,
          'serviceId' in body
        );

        const nextCategoryId =
          'categoryId' in body
            ? await resolveCategoryIdInput(deps.packageCategoryService, body.categoryId)
            : existing.categoryId;

        const nextStartOnFirstUse =
          'startOnFirstUse' in body
            ? body.startOnFirstUse === null || body.startOnFirstUse === undefined
              ? undefined
              : parseBooleanField(
                  body.startOnFirstUse,
                  'INVALID_START_ON_FIRST_USE_FLAG',
                  'startOnFirstUse'
                )
            : existing.startOnFirstUse;

        const nextRolloverQuota =
          'rolloverQuota' in body
            ? body.rolloverQuota === null || body.rolloverQuota === undefined
              ? undefined
              : parseBooleanField(
                  body.rolloverQuota,
                  'INVALID_ROLLOVER_QUOTA_FLAG',
                  'rolloverQuota'
                )
            : existing.rolloverQuota;

        const nextIpLimit =
          'ipLimit' in body
            ? body.ipLimit === null || body.ipLimit === undefined || body.ipLimit === ''
              ? undefined
              : parseSafeInt(
                  body.ipLimit,
                  0,
                  MAX_PACKAGE_IP_LIMIT,
                  'INVALID_PACKAGE_IP_LIMIT',
                  `ipLimit must be an integer between 0 and ${MAX_PACKAGE_IP_LIMIT}`
                )
            : existing.ipLimit;

        const nextSpeedLimitKbps =
          'speedLimitKbps' in body
            ? body.speedLimitKbps === null ||
              body.speedLimitKbps === undefined ||
              body.speedLimitKbps === ''
              ? undefined
              : parseSafeInt(
                  body.speedLimitKbps,
                  0,
                  MAX_PACKAGE_SPEED_LIMIT_KBPS,
                  'INVALID_PACKAGE_SPEED_LIMIT',
                  `speedLimitKbps must be an integer between 0 and ${MAX_PACKAGE_SPEED_LIMIT_KBPS}`
                )
            : existing.speedLimitKbps;

        let nextDataLimitResetStrategy = existing.dataLimitResetStrategy;
        if ('dataLimitResetStrategy' in body) {
          if (
            body.dataLimitResetStrategy === null ||
            body.dataLimitResetStrategy === undefined ||
            body.dataLimitResetStrategy === ''
          ) {
            nextDataLimitResetStrategy = undefined;
          } else if (isValidPackageResetStrategy(body.dataLimitResetStrategy)) {
            nextDataLimitResetStrategy = body.dataLimitResetStrategy;
          } else {
            throw new RouteValidationError(
              400,
              'INVALID_PACKAGE_RESET_STRATEGY',
              'dataLimitResetStrategy must be one of no_reset, day, week, month, year'
            );
          }
        }

        const updatedPkg: AdminPackageDto = {
          id: existing.id,
          name: nextName,
          gbAmount: nextGbAmount,
          durationDays: nextDurationDays,
          ...(nextDurationHours !== undefined ? { durationHours: nextDurationHours } : {}),
          price: nextPrice,
          ...(nextFirstPurchasePrice !== undefined
            ? { firstPurchasePrice: nextFirstPurchasePrice }
            : {}),
          enabled: nextEnabled,
          ...(nextForPurchase !== undefined ? { forPurchase: nextForPurchase } : {}),
          ...(nextForRenewal !== undefined ? { forRenewal: nextForRenewal } : {}),
          ...(nextCheckoutNote !== undefined ? { checkoutNote: nextCheckoutNote } : {}),
          ...(nextPriceCurrency !== undefined ? { priceCurrency: nextPriceCurrency } : {}),
          ...(nextCurrencyPrice !== undefined ? { currencyPrice: nextCurrencyPrice } : {}),
          ...(nextTarget ? { panelId: nextTarget.panelId, serviceId: nextTarget.serviceId } : {}),
          ...(nextCategoryId ? { categoryId: nextCategoryId } : {}),
          ...(nextStartOnFirstUse !== undefined ? { startOnFirstUse: nextStartOnFirstUse } : {}),
          ...(nextRolloverQuota !== undefined ? { rolloverQuota: nextRolloverQuota } : {}),
          ...(nextIpLimit !== undefined ? { ipLimit: nextIpLimit } : {}),
          ...(nextSpeedLimitKbps !== undefined ? { speedLimitKbps: nextSpeedLimitKbps } : {}),
          ...(nextDataLimitResetStrategy !== undefined
            ? { dataLimitResetStrategy: nextDataLimitResetStrategy }
            : {}),
        };

        const needsInventoryWrite =
          hasInventoryField && (stockRemaining !== undefined || maxPurchasesPerUser !== undefined);
        if (needsInventoryWrite && !deps.inventoryService) {
          throw new RouteValidationError(
            503,
            'SERVICE_UNAVAILABLE',
            'Inventory service is unavailable'
          );
        }

        const nextPackages = snapshot.packages.map((pkg, i) => (i === index ? updatedPkg : pkg));
        if (hasPackageJsonField) {
          await saveSettingSingle(ts, 'packages_json', JSON.stringify(nextPackages));
        }
        if (needsInventoryWrite && deps.inventoryService) {
          await deps.inventoryService.setPackageInventory(existing.id, {
            ...(stockRemaining !== undefined ? { stockRemaining } : {}),
            ...(maxPurchasesPerUser !== undefined ? { maxPurchasesPerUser } : {}),
          });
        }
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_update_package',
          'package',
          existing.id,
          { updatedFields: Object.keys(body) }
        );

        const enrichedAll = await enrichPackagesWithInventory(nextPackages, deps);
        const enrichedUpdated = enrichedAll.find((pkg) => pkg.id === existing.id) ?? updatedPkg;
        return reply.code(200).send({ package: enrichedUpdated, packages: enrichedAll });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.post<{ Params: { id: string } }>(
    '/api/admin/packages/:id/toggle',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const pkgId = parsePackageParamId(request.params.id);
        const snapshot = loadPackagesSnapshot(ts);
        const index = snapshot.packages.findIndex((pkg) => pkg.id === pkgId);
        if (index === -1) {
          throw new RouteValidationError(404, 'PACKAGE_NOT_FOUND', 'Package not found');
        }

        let nextEnabled = !snapshot.packages[index]!.enabled;
        if (request.body !== undefined) {
          const body = assertBodyRecord(request.body);
          if ('enabled' in body && body.enabled !== undefined) {
            nextEnabled = parseBooleanField(body.enabled, 'INVALID_ENABLED_FLAG', 'enabled');
          }
        }

        const updatedPkg: AdminPackageDto = {
          ...snapshot.packages[index]!,
          enabled: nextEnabled,
        };
        const nextPackages = snapshot.packages.map((pkg, i) => (i === index ? updatedPkg : pkg));

        await saveSettingSingle(ts, 'packages_json', JSON.stringify(nextPackages));
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_toggle_package',
          'package',
          pkgId,
          { enabled: nextEnabled }
        );

        return reply.code(200).send({ package: updatedPkg, packages: nextPackages });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.post<{ Params: { id: string } }>(
    '/api/admin/packages/:id/clone',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const pkgId = parsePackageParamId(request.params.id);
        const snapshot = loadPackagesSnapshot(ts);
        const index = snapshot.packages.findIndex((pkg) => pkg.id === pkgId);
        if (index === -1) {
          throw new RouteValidationError(404, 'PACKAGE_NOT_FOUND', 'Package not found');
        }
        if (snapshot.packages.length >= MAX_PACKAGE_COUNT) {
          throw new RouteValidationError(
            400,
            'PACKAGE_LIMIT_REACHED',
            `Cannot exceed ${MAX_PACKAGE_COUNT} packages`
          );
        }

        const existing = snapshot.packages[index]!;
        let explicitName: string | undefined;
        if (request.body !== undefined) {
          const body = assertBodyRecord(request.body);
          if ('name' in body && body.name !== undefined) {
            explicitName = parseTrimmedString(
              body.name,
              MAX_PACKAGE_NAME_LENGTH,
              'INVALID_PACKAGE_NAME',
              'Package name must be a non-empty string up to 120 characters'
            );
            if (hasDuplicatePackageName(snapshot.packages, explicitName)) {
              throw new RouteValidationError(
                409,
                'DUPLICATE_PACKAGE_NAME',
                'A package with this name already exists'
              );
            }
          }
        }

        const cloneName =
          explicitName ?? buildUniqueCloneName(ts, existing.name, snapshot.packages);
        const cloneId = generatePackageId(cloneName, snapshot.packages);
        const clonedPkg: AdminPackageDto = {
          ...existing,
          id: cloneId,
          name: cloneName,
          enabled: existing.enabled,
        };

        const nextPackages = [
          ...snapshot.packages.slice(0, index + 1),
          clonedPkg,
          ...snapshot.packages.slice(index + 1),
        ];

        await saveSettingSingle(ts, 'packages_json', JSON.stringify(nextPackages));
        if (deps.inventoryService) {
          const sourceInv = await deps.inventoryService
            .getPackageInventoryRecord(pkgId)
            .catch(() => null);
          if (
            sourceInv &&
            (sourceInv.stockRemaining !== null || sourceInv.maxPurchasesPerUser !== null)
          ) {
            await deps.inventoryService.setPackageInventory(cloneId, {
              stockRemaining: sourceInv.stockRemaining,
              maxPurchasesPerUser: sourceInv.maxPurchasesPerUser,
            });
          }
        }
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_clone_package',
          'package',
          cloneId,
          { sourcePackageId: pkgId, name: cloneName }
        );

        const enrichedAll = await enrichPackagesWithInventory(nextPackages, deps);
        const enrichedClone = enrichedAll.find((pkg) => pkg.id === cloneId) ?? clonedPkg;
        return reply.code(201).send({ package: enrichedClone, packages: enrichedAll });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.delete<{ Params: { id: string } }>(
    '/api/admin/packages/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const pkgId = parsePackageParamId(request.params.id);
        const snapshot = loadPackagesSnapshot(ts);
        const existing = snapshot.packages.find((pkg) => pkg.id === pkgId);
        if (!existing) {
          throw new RouteValidationError(404, 'PACKAGE_NOT_FOUND', 'Package not found');
        }
        if (snapshot.packages.length <= 1) {
          throw new RouteValidationError(
            400,
            'LAST_PACKAGE_CANNOT_BE_DELETED',
            'Cannot delete the last remaining package'
          );
        }

        const nextPackages = snapshot.packages.filter((pkg) => pkg.id !== pkgId);
        await saveSettingSingle(ts, 'packages_json', JSON.stringify(nextPackages));
        await deps.inventoryService?.deletePackageInventory(pkgId).catch(() => {});
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_delete_package',
          'package',
          pkgId,
          { name: existing.name }
        );

        const enrichedAll = await enrichPackagesWithInventory(nextPackages, deps);
        return reply.code(200).send({ deletedId: pkgId, packages: enrichedAll });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  // =========================================================================
  // Categories
  // =========================================================================
}
