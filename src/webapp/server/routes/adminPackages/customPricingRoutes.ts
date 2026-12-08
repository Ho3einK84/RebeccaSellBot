import type { FastifyInstance } from 'fastify';
import {
  CUSTOM_VOLUME_INVENTORY_ID,
  MAX_INVENTORY_VALUE,
} from '../../../../domain/services/InventoryService.js';
import {
  MAX_DURATION_DAYS,
  MAX_GB_AMOUNT,
  MAX_PRICE,
  MAX_PRICE_RULES,
  MAX_WEB_CUSTOM_DAYS,
  type CustomPriceOverride,
  type CustomPriceQuote,
  type VolumePricingTier,
} from '../../../../domain/services/PricingService.js';
import { RouteValidationError, type AdminPackageRoutesDeps } from './types.js';
import {
  assertBodyRecord,
  buildTargetSummaries,
  enrichCustomPricingSettingsWithInventory,
  generateOverrideId,
  generateTierId,
  handleRouteError,
  loadCustomOverrides,
  loadCustomPricingSettings,
  loadVolumeTiers,
  parseBooleanField,
  parseOptionalNullableSafeInt,
  parseReorderIds,
  parseSafeInt,
  parseStrictIdentifier,
  recordAudit,
  requirePricingService,
  requireTranslationService,
  saveSettingSingle,
  saveSettingsBatch,
  validateOverrideFields,
  validateTargetPair,
} from './shared.js';

export function registerAdminCustomPricingRoutes(
  adminScope: FastifyInstance,
  deps: AdminPackageRoutesDeps
): void {
  adminScope.get('/api/admin/pricing/custom', async (_request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const pricingService = requirePricingService(deps);
      const fleetSnapshot = deps.inventoryService
        ? await deps.inventoryService.getFleetCapacitySnapshot().catch(() => null)
        : null;
      const baseSettings = loadCustomPricingSettings(ts, pricingService);
      const settings = await enrichCustomPricingSettingsWithInventory(
        baseSettings,
        ts,
        deps,
        fleetSnapshot ?? undefined
      );
      return reply.code(200).send({
        settings,
        tiers: loadVolumeTiers(ts),
        overrides: loadCustomOverrides(ts),
        targets: buildTargetSummaries(deps.panelRegistry, fleetSnapshot ?? undefined),
        bounds: {
          minGbLimit: 1,
          maxGbLimit: MAX_GB_AMOUNT,
          minDaysLimit: 1,
          maxDaysLimit: MAX_DURATION_DAYS,
          webMaxDaysLimit: MAX_WEB_CUSTOM_DAYS,
          maxRules: MAX_PRICE_RULES,
          maxPrice: MAX_PRICE,
          maxStockRemaining: MAX_INVENTORY_VALUE,
        },
      });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.put('/api/admin/pricing/custom/settings', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const pricingService = requirePricingService(deps);
      const body = assertBodyRecord(request.body);
      const current = loadCustomPricingSettings(ts, pricingService);
      const updates: Record<string, string> = {};
      let hasStockUpdate = false;
      let nextStockRemaining: number | null | undefined;

      if ('enabled' in body && body.enabled !== undefined) {
        const enabled = parseBooleanField(body.enabled, 'INVALID_ENABLED_FLAG', 'enabled');
        updates.custom_volume_enabled = enabled ? 'true' : 'false';
      }

      if ('pricePerGb' in body && body.pricePerGb !== undefined) {
        const pricePerGb = parseSafeInt(
          body.pricePerGb,
          0,
          MAX_PRICE,
          'INVALID_CUSTOM_RATE',
          'pricePerGb must be a non-negative safe integer'
        );
        updates.price_per_gb = String(pricePerGb);
      }

      if ('pricePerDay' in body && body.pricePerDay !== undefined) {
        const pricePerDay = parseSafeInt(
          body.pricePerDay,
          0,
          MAX_PRICE,
          'INVALID_CUSTOM_RATE',
          'pricePerDay must be a non-negative safe integer'
        );
        updates.price_per_day = String(pricePerDay);
      }

      let nextMinGb = current.minGb;
      let nextMaxGb = current.maxGb;
      if ('minGb' in body && body.minGb !== undefined) {
        nextMinGb = parseSafeInt(
          body.minGb,
          1,
          MAX_GB_AMOUNT,
          'INVALID_CUSTOM_BOUNDS',
          `minGb must be an integer between 1 and ${MAX_GB_AMOUNT}`
        );
        updates.custom_min_gb = String(nextMinGb);
      }
      if ('maxGb' in body && body.maxGb !== undefined) {
        nextMaxGb = parseSafeInt(
          body.maxGb,
          1,
          MAX_GB_AMOUNT,
          'INVALID_CUSTOM_BOUNDS',
          `maxGb must be an integer between 1 and ${MAX_GB_AMOUNT}`
        );
        updates.custom_max_gb = String(nextMaxGb);
      }
      if (nextMinGb > nextMaxGb) {
        throw new RouteValidationError(
          400,
          'INVALID_CUSTOM_BOUNDS',
          'minGb cannot be greater than maxGb'
        );
      }

      if ('defaultDays' in body && body.defaultDays !== undefined) {
        const defaultDays = parseSafeInt(
          body.defaultDays,
          1,
          MAX_DURATION_DAYS,
          'INVALID_CUSTOM_BOUNDS',
          `defaultDays must be an integer between 1 and ${MAX_DURATION_DAYS}`
        );
        updates.custom_default_days = String(defaultDays);
      }

      if ('target' in body && body.target !== undefined) {
        if (body.target === null) {
          updates.custom_volume_target_json = '';
          updates.custom_volume_panel_id = '';
          updates.custom_volume_service_id = '';
        } else {
          const targetRecord = assertBodyRecord(
            body.target,
            'INVALID_PACKAGE_TARGET',
            'target must be an object with { panelId, serviceId } or null'
          );
          const normalizedPanelId =
            typeof targetRecord.panelId === 'string'
              ? targetRecord.panelId.trim()
              : targetRecord.panelId;
          const isTargetChanged =
            current.target?.panelId !== normalizedPanelId ||
            current.target?.serviceId !== targetRecord.serviceId;
          const resolved = validateTargetPair(
            deps.panelRegistry,
            targetRecord.panelId,
            targetRecord.serviceId,
            isTargetChanged
          );
          updates.custom_volume_target_json = JSON.stringify(resolved);
          updates.custom_volume_panel_id = '';
          updates.custom_volume_service_id = '';
        }
      }

      if ('dailyCreateLimit' in body && body.dailyCreateLimit !== undefined) {
        const parsedDaily = parseOptionalNullableSafeInt(
          body.dailyCreateLimit,
          0,
          MAX_INVENTORY_VALUE,
          'INVALID_CUSTOM_DAILY_LIMIT',
          `dailyCreateLimit must be null or an integer between 0 and ${MAX_INVENTORY_VALUE}`
        );
        updates.custom_volume_daily_limit = String(parsedDaily ?? 0);
      }

      if ('stockRemaining' in body && body.stockRemaining !== undefined) {
        nextStockRemaining = parseOptionalNullableSafeInt(
          body.stockRemaining,
          0,
          MAX_INVENTORY_VALUE,
          'INVALID_CUSTOM_STOCK',
          `stockRemaining must be null or an integer between 0 and ${MAX_INVENTORY_VALUE}`
        );
        hasStockUpdate = true;
      }

      if (Object.keys(updates).length === 0 && !hasStockUpdate) {
        throw new RouteValidationError(
          400,
          'EMPTY_UPDATE',
          'Provide at least one custom pricing setting to update'
        );
      }

      if (hasStockUpdate && !deps.inventoryService) {
        throw new RouteValidationError(
          503,
          'SERVICE_UNAVAILABLE',
          'Inventory service is unavailable'
        );
      }

      if (Object.keys(updates).length > 0) {
        await saveSettingsBatch(ts, updates);
      }
      if (hasStockUpdate && deps.inventoryService) {
        await deps.inventoryService.setPackageInventory(CUSTOM_VOLUME_INVENTORY_ID, {
          stockRemaining: nextStockRemaining ?? null,
        });
      }
      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_update_custom_pricing_settings',
        'setting',
        'custom_pricing',
        {
          ...updates,
          ...(hasStockUpdate ? { stockRemaining: nextStockRemaining ?? null } : {}),
        }
      );

      const refreshedSettings = await enrichCustomPricingSettingsWithInventory(
        loadCustomPricingSettings(ts, pricingService),
        ts,
        deps
      );
      return reply.code(200).send({
        settings: refreshedSettings,
      });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.post('/api/admin/pricing/custom/tiers', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const body = assertBodyRecord(request.body);
      const tiers = loadVolumeTiers(ts);
      if (tiers.length >= MAX_PRICE_RULES) {
        throw new RouteValidationError(
          400,
          'PRICE_RULE_LIMIT_REACHED',
          `Cannot exceed ${MAX_PRICE_RULES} volume pricing tiers`
        );
      }

      const minGb = parseSafeInt(
        body.minGb,
        1,
        MAX_GB_AMOUNT,
        'INVALID_VOLUME_TIER',
        `minGb must be an integer between 1 and ${MAX_GB_AMOUNT}`
      );
      const maxGb =
        body.maxGb !== undefined && body.maxGb !== null
          ? parseSafeInt(
              body.maxGb,
              minGb,
              MAX_GB_AMOUNT,
              'INVALID_VOLUME_TIER',
              `maxGb must be an integer between ${minGb} and ${MAX_GB_AMOUNT}`
            )
          : undefined;

      const pricePerGb =
        body.pricePerGb !== undefined && body.pricePerGb !== null
          ? parseSafeInt(
              body.pricePerGb,
              0,
              MAX_PRICE,
              'INVALID_VOLUME_TIER',
              'pricePerGb must be a non-negative safe integer'
            )
          : undefined;
      const discountPercent =
        body.discountPercent !== undefined && body.discountPercent !== null
          ? parseSafeInt(
              body.discountPercent,
              0,
              100,
              'INVALID_VOLUME_TIER',
              'discountPercent must be an integer between 0 and 100'
            )
          : undefined;

      if ((pricePerGb !== undefined) === (discountPercent !== undefined)) {
        throw new RouteValidationError(
          400,
          'TIER_RATE_DISCOUNT_XOR',
          'Provide exactly one of pricePerGb or discountPercent'
        );
      }

      const explicitId =
        body.id !== undefined
          ? parseStrictIdentifier(body.id, 'INVALID_TIER_ID', 'Tier ID')
          : undefined;
      const id = explicitId ?? generateTierId(minGb, maxGb, tiers);
      if (tiers.some((tier) => tier.id === id)) {
        throw new RouteValidationError(
          409,
          'DUPLICATE_TIER_ID',
          `Volume tier ID "${id}" already exists`
        );
      }

      const newTier: VolumePricingTier = {
        id,
        minGb,
        ...(maxGb !== undefined ? { maxGb } : {}),
        ...(pricePerGb !== undefined ? { pricePerGb } : {}),
        ...(discountPercent !== undefined ? { discountPercent } : {}),
      };

      const nextTiers = [...tiers, newTier].sort((a, b) => b.minGb - a.minGb);
      await saveSettingSingle(ts, 'volume_pricing_tiers_json', JSON.stringify(nextTiers));
      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_create_volume_tier',
        'volume_tier',
        id,
        { tier: newTier }
      );

      return reply.code(201).send({ tier: newTier, tiers: nextTiers });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.patch<{ Params: { id: string } }>(
    '/api/admin/pricing/custom/tiers/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const tierId = parseStrictIdentifier(request.params.id, 'INVALID_TIER_ID', 'Tier ID');
        const tiers = loadVolumeTiers(ts);
        const index = tiers.findIndex((tier) => tier.id === tierId);
        if (index === -1) {
          throw new RouteValidationError(404, 'TIER_NOT_FOUND', 'Volume pricing tier not found');
        }
        const existing = tiers[index]!;
        const body = assertBodyRecord(request.body);

        const hasKnownField =
          'minGb' in body || 'maxGb' in body || 'pricePerGb' in body || 'discountPercent' in body;
        if (!hasKnownField) {
          throw new RouteValidationError(
            400,
            'EMPTY_UPDATE',
            'Provide at least one tier field to update'
          );
        }

        const nextMinGb =
          'minGb' in body && body.minGb !== undefined
            ? parseSafeInt(
                body.minGb,
                1,
                MAX_GB_AMOUNT,
                'INVALID_VOLUME_TIER',
                `minGb must be an integer between 1 and ${MAX_GB_AMOUNT}`
              )
            : existing.minGb;

        let nextMaxGb: number | undefined = existing.maxGb;
        if ('maxGb' in body && body.maxGb !== undefined) {
          nextMaxGb =
            body.maxGb === null
              ? undefined
              : parseSafeInt(
                  body.maxGb,
                  1,
                  MAX_GB_AMOUNT,
                  'INVALID_VOLUME_TIER',
                  `maxGb must be an integer between 1 and ${MAX_GB_AMOUNT}`
                );
        }
        if (nextMaxGb !== undefined && nextMaxGb < nextMinGb) {
          throw new RouteValidationError(
            400,
            'INVALID_VOLUME_TIER',
            'maxGb cannot be less than minGb'
          );
        }

        let nextPricePerGb: number | undefined = existing.pricePerGb;
        if ('pricePerGb' in body && body.pricePerGb !== undefined) {
          nextPricePerGb =
            body.pricePerGb === null
              ? undefined
              : parseSafeInt(
                  body.pricePerGb,
                  0,
                  MAX_PRICE,
                  'INVALID_VOLUME_TIER',
                  'pricePerGb must be a non-negative safe integer'
                );
        }

        let nextDiscountPercent: number | undefined = existing.discountPercent;
        if ('discountPercent' in body && body.discountPercent !== undefined) {
          nextDiscountPercent =
            body.discountPercent === null
              ? undefined
              : parseSafeInt(
                  body.discountPercent,
                  0,
                  100,
                  'INVALID_VOLUME_TIER',
                  'discountPercent must be an integer between 0 and 100'
                );
        }

        if ((nextPricePerGb !== undefined) === (nextDiscountPercent !== undefined)) {
          throw new RouteValidationError(
            400,
            'TIER_RATE_DISCOUNT_XOR',
            'Tier must define exactly one of pricePerGb or discountPercent (pass null to clear the other mode)'
          );
        }

        const updatedTier: VolumePricingTier = {
          id: existing.id,
          minGb: nextMinGb,
          ...(nextMaxGb !== undefined ? { maxGb: nextMaxGb } : {}),
          ...(nextPricePerGb !== undefined ? { pricePerGb: nextPricePerGb } : {}),
          ...(nextDiscountPercent !== undefined ? { discountPercent: nextDiscountPercent } : {}),
        };

        const nextTiers = tiers
          .map((tier, i) => (i === index ? updatedTier : tier))
          .sort((a, b) => b.minGb - a.minGb);

        await saveSettingSingle(ts, 'volume_pricing_tiers_json', JSON.stringify(nextTiers));
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_update_volume_tier',
          'volume_tier',
          tierId,
          { tier: updatedTier }
        );

        return reply.code(200).send({ tier: updatedTier, tiers: nextTiers });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.delete<{ Params: { id: string } }>(
    '/api/admin/pricing/custom/tiers/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const tierId = parseStrictIdentifier(request.params.id, 'INVALID_TIER_ID', 'Tier ID');
        const tiers = loadVolumeTiers(ts);
        if (!tiers.some((tier) => tier.id === tierId)) {
          throw new RouteValidationError(404, 'TIER_NOT_FOUND', 'Volume pricing tier not found');
        }

        const nextTiers = tiers.filter((tier) => tier.id !== tierId);
        await saveSettingSingle(ts, 'volume_pricing_tiers_json', JSON.stringify(nextTiers));
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_delete_volume_tier',
          'volume_tier',
          tierId
        );

        return reply.code(200).send({ deletedId: tierId, tiers: nextTiers });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.post('/api/admin/pricing/custom/overrides', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const body = assertBodyRecord(request.body);
      const overrides = loadCustomOverrides(ts);
      if (overrides.length >= MAX_PRICE_RULES) {
        throw new RouteValidationError(
          400,
          'PRICE_RULE_LIMIT_REACHED',
          `Cannot exceed ${MAX_PRICE_RULES} custom price overrides`
        );
      }

      const validated = validateOverrideFields(body, {});
      const explicitId =
        body.id !== undefined
          ? parseStrictIdentifier(body.id, 'INVALID_OVERRIDE_ID', 'Override ID')
          : undefined;
      const id = explicitId ?? generateOverrideId(validated, overrides);
      if (overrides.some((ovr) => ovr.id === id)) {
        throw new RouteValidationError(
          409,
          'DUPLICATE_OVERRIDE_ID',
          `Override ID "${id}" already exists`
        );
      }

      const newOverride: CustomPriceOverride = { id, ...validated };
      const nextOverrides = [...overrides, newOverride];

      await saveSettingSingle(ts, 'custom_price_overrides_json', JSON.stringify(nextOverrides));
      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_create_price_override',
        'custom_price_override',
        id,
        { override: newOverride }
      );

      return reply.code(201).send({ override: newOverride, overrides: nextOverrides });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.post('/api/admin/pricing/custom/overrides/reorder', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const body = assertBodyRecord(request.body);
      const overrides = loadCustomOverrides(ts);
      const orderedIds = parseReorderIds(
        body.orderedIds,
        overrides.map((ovr) => ovr.id)
      );
      const byId = new Map(overrides.map((ovr) => [ovr.id, ovr]));
      const nextOverrides = orderedIds.map((id) => byId.get(id)!);

      await saveSettingSingle(ts, 'custom_price_overrides_json', JSON.stringify(nextOverrides));
      await recordAudit(
        deps,
        request.userSession!.telegramId,
        'admin_reorder_price_overrides',
        'custom_price_override',
        'order',
        { orderedIds }
      );

      return reply.code(200).send({ overrides: nextOverrides });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });

  adminScope.patch<{ Params: { id: string } }>(
    '/api/admin/pricing/custom/overrides/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const overrideId = parseStrictIdentifier(
          request.params.id,
          'INVALID_OVERRIDE_ID',
          'Override ID'
        );
        const overrides = loadCustomOverrides(ts);
        const index = overrides.findIndex((ovr) => ovr.id === overrideId);
        if (index === -1) {
          throw new RouteValidationError(
            404,
            'OVERRIDE_NOT_FOUND',
            'Custom price override not found'
          );
        }

        const existing = overrides[index]!;
        const body = assertBodyRecord(request.body);
        const hasKnownField =
          'minGb' in body ||
          'maxGb' in body ||
          'minDays' in body ||
          'maxDays' in body ||
          'price' in body ||
          'pricePerGb' in body ||
          'pricePerDay' in body;
        if (!hasKnownField) {
          throw new RouteValidationError(
            400,
            'EMPTY_UPDATE',
            'Provide at least one override field to update'
          );
        }

        const validated = validateOverrideFields(body, existing);
        const updatedOverride: CustomPriceOverride = { id: existing.id, ...validated };
        const nextOverrides = overrides.map((ovr, i) => (i === index ? updatedOverride : ovr));

        await saveSettingSingle(ts, 'custom_price_overrides_json', JSON.stringify(nextOverrides));
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_update_price_override',
          'custom_price_override',
          overrideId,
          { override: updatedOverride }
        );

        return reply.code(200).send({ override: updatedOverride, overrides: nextOverrides });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.delete<{ Params: { id: string } }>(
    '/api/admin/pricing/custom/overrides/:id',
    async (request, reply) => {
      try {
        const ts = requireTranslationService(deps);
        const overrideId = parseStrictIdentifier(
          request.params.id,
          'INVALID_OVERRIDE_ID',
          'Override ID'
        );
        const overrides = loadCustomOverrides(ts);
        if (!overrides.some((ovr) => ovr.id === overrideId)) {
          throw new RouteValidationError(
            404,
            'OVERRIDE_NOT_FOUND',
            'Custom price override not found'
          );
        }

        const nextOverrides = overrides.filter((ovr) => ovr.id !== overrideId);
        await saveSettingSingle(ts, 'custom_price_overrides_json', JSON.stringify(nextOverrides));
        await recordAudit(
          deps,
          request.userSession!.telegramId,
          'admin_delete_price_override',
          'custom_price_override',
          overrideId
        );

        return reply.code(200).send({ deletedId: overrideId, overrides: nextOverrides });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    }
  );

  adminScope.post('/api/admin/pricing/custom/quote', async (request, reply) => {
    try {
      const ts = requireTranslationService(deps);
      const pricingService = requirePricingService(deps);
      const body = assertBodyRecord(request.body);

      const gbAmount = parseSafeInt(
        body.gbAmount,
        1,
        MAX_GB_AMOUNT,
        'INVALID_CUSTOM_BOUNDS',
        `gbAmount must be an integer between 1 and ${MAX_GB_AMOUNT}`
      );
      const durationDays = parseSafeInt(
        body.durationDays,
        1,
        MAX_DURATION_DAYS,
        'INVALID_CUSTOM_BOUNDS',
        `durationDays must be an integer between 1 and ${MAX_DURATION_DAYS}`
      );

      let quote: CustomPriceQuote;
      try {
        quote = pricingService.getCustomPriceQuote(gbAmount, durationDays);
      } catch (err: unknown) {
        if (err instanceof Error && err.message === 'CUSTOM_PRICE_OVERFLOW') {
          throw new RouteValidationError(
            400,
            'CUSTOM_PRICE_OVERFLOW',
            'Calculated custom price exceeds maximum supported integer'
          );
        }
        throw err;
      }

      const settings = loadCustomPricingSettings(ts, pricingService);
      const warnings: string[] = [];
      if (!settings.enabled) warnings.push('CUSTOM_VOLUME_DISABLED');
      if (gbAmount < settings.minGb || gbAmount > settings.maxGb) {
        warnings.push('GB_OUTSIDE_CONFIGURED_BOUNDS');
      }
      if (durationDays > MAX_WEB_CUSTOM_DAYS) {
        warnings.push('DURATION_EXCEEDS_WEB_LIMIT');
      }

      return reply.code(200).send({
        quote,
        gbAmount,
        durationDays,
        warnings,
      });
    } catch (err) {
      return handleRouteError(reply, err);
    }
  });
}
