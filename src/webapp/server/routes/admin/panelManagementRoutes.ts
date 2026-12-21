import type { FastifyInstance } from 'fastify';
import { RebeccaPanelInUseError } from '../../../../domain/services/RebeccaPanelRegistry.js';
import { MAX_INVENTORY_VALUE } from '../../../../domain/services/InventoryService.js';
import { invalidatePanelHealthCache } from '../../../../domain/services/PanelHealthCache.js';
import {
  RebeccaApiError,
  RebeccaOriginDownError,
} from '../../../../domain/services/RebeccaService.js';
import { validateRebeccaBaseUrl } from '../../../../infra/rebeccaBaseUrl.js';
import { withTimeout, type AdminRoutesServices } from './shared.js';

export function registerAdminPanelManagementRoutes(
  adminScope: FastifyInstance,
  services: AdminRoutesServices
): void {
  const parseOptionalNullableInventoryLimit = (
    raw: unknown,
    fieldName: string
  ): { ok: true; value: number | null | undefined } | { ok: false; error: string } => {
    if (raw === undefined) return { ok: true, value: undefined };
    if (raw === null || raw === '') return { ok: true, value: null };
    const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_INVENTORY_VALUE) {
      return {
        ok: false,
        error: `${fieldName} must be null or an integer between 0 and ${MAX_INVENTORY_VALUE}`,
      };
    }
    return { ok: true, value: parsed };
  };

  // GET /api/admin/panels (?includeHealth=0 skips live 3.5s per-panel health probes for dropdown pickers)
  adminScope.get<{ Querystring: { includeHealth?: string } }>(
    '/api/admin/panels',
    async (request, reply) => {
      const includeHealth =
        request.query?.includeHealth !== '0' && request.query?.includeHealth !== 'false';
      const panels = services.panelRegistry.listPanels();
      const customTarget = services.pricingService?.getCustomVolumeTarget();
      const fleetSnapshot = services.inventoryService
        ? await services.inventoryService.getFleetCapacitySnapshot().catch(() => null)
        : null;
      const panelSnapById = new Map(
        (fleetSnapshot?.panels ?? []).map((snap) => [snap.panelId, snap])
      );

      const enrichedPanels = await Promise.all(
        panels.map(async (panel) => {
          const panelSnap = panelSnapById.get(panel.id);
          let activeConfigsCount = panelSnap?.activeConfigsCount ?? 0;
          let healthy = panel.enabled;
          let latencyMs: number | undefined;

          if (!panelSnap) {
            try {
              if (typeof services.panelRegistry.getPanelUsage === 'function') {
                const countRes = await services.panelRegistry.getPanelUsage(panel.id);
                activeConfigsCount = countRes.activeConfigsCount;
              }
            } catch {
              // default to 0
            }
          }

          if (includeHealth) {
            try {
              if (panel.enabled && typeof services.panelRegistry.testConnection === 'function') {
                const testRes = await withTimeout(
                  services.panelRegistry.testConnection(panel.id),
                  3_500
                );
                healthy = testRes.ok;
                latencyMs = testRes.latencyMs;
              } else if (panel.enabled && typeof services.panelRegistry.getService === 'function') {
                const service = services.panelRegistry.getService(panel.id);
                const start = Date.now();
                healthy = await withTimeout(service.checkHealth(), 3_500);
                latencyMs = Date.now() - start;
              } else if (!panel.enabled) {
                healthy = false;
              }
            } catch {
              healthy = false;
            }
          } else if (!panel.enabled) {
            healthy = false;
          }

          const packagesCount = services.pricingService
            ? services.pricingService.getPackages(panel.id, undefined, true).length
            : 0;

          const svcSnapById = new Map(
            (panelSnap?.services ?? []).map((svc) => [svc.serviceId, svc])
          );
          const servicesWithCustom = panel.services.map((s) => {
            const svcSnap = svcSnapById.get(s.serviceId);
            return {
              ...s,
              enabled: svcSnap?.enabled ?? s.enabled ?? true,
              maxConfigs: svcSnap?.maxConfigs ?? s.maxConfigs ?? null,
              stockRemaining: svcSnap?.stockRemaining ?? s.stockRemaining ?? null,
              dailyCreateLimit: svcSnap?.dailyCreateLimit ?? s.dailyCreateLimit ?? null,
              activeConfigsCount: svcSnap?.activeConfigsCount ?? 0,
              reservedCount: svcSnap?.reservedCount ?? 0,
              todayCreatedCount: svcSnap?.todayCreatedCount ?? 0,
              remainingCapacity: svcSnap?.remainingCapacity ?? null,
              utilizationPercent: svcSnap?.utilizationPercent ?? null,
              isAvailableForCreate:
                svcSnap?.isAvailableForCreate ??
                ((panelSnap?.isAvailableForCreate ?? panel.enabled) && (s.enabled ?? true)),
              unavailableReason: svcSnap?.unavailableReason ?? null,
              isCustomTarget:
                customTarget?.panelId === panel.id && customTarget?.serviceId === s.serviceId,
            };
          });

          return {
            ...panel,
            maxConfigs: panelSnap?.maxConfigs ?? panel.maxConfigs ?? null,
            stockRemaining: panelSnap?.stockRemaining ?? panel.stockRemaining ?? null,
            dailyCreateLimit: panelSnap?.dailyCreateLimit ?? panel.dailyCreateLimit ?? null,
            reservedCount: panelSnap?.reservedCount ?? 0,
            todayCreatedCount: panelSnap?.todayCreatedCount ?? 0,
            remainingCapacity: panelSnap?.remainingCapacity ?? null,
            utilizationPercent: panelSnap?.utilizationPercent ?? null,
            isAvailableForCreate: panelSnap?.isAvailableForCreate ?? panel.enabled,
            unavailableReason: panelSnap?.unavailableReason ?? null,
            services: servicesWithCustom,
            packagesCount,
            activeConfigsCount,
            healthy,
            latencyMs,
          };
        })
      );

      const totalPanels = enrichedPanels.length;
      const enabledPanels = enrichedPanels.filter((p) => p.enabled);
      const healthyPanels = enrichedPanels.filter((p) => p.enabled && p.healthy).length;
      const disabledPanels = enrichedPanels.filter((p) => !p.enabled).length;
      const unhealthyPanels = enrichedPanels.filter((p) => p.enabled && !p.healthy).length;
      const totalActiveConfigs = enrichedPanels.reduce(
        (acc, p) => acc + (p.activeConfigsCount ?? 0),
        0
      );
      const totalServices = enrichedPanels.reduce((acc, p) => acc + p.services.length, 0);
      const allHealthy = totalPanels > 0 && enabledPanels.length > 0 && unhealthyPanels === 0;
      const fullPanelsCount =
        fleetSnapshot?.summary.fullPanelsCount ??
        enrichedPanels.filter((p) => p.enabled && !p.isAvailableForCreate).length;
      const lowCapacityPanelsCount = fleetSnapshot?.summary.lowCapacityPanelsCount ?? 0;
      const pausedServicesCount =
        fleetSnapshot?.summary.pausedServicesCount ??
        enrichedPanels.reduce(
          (acc, p) => acc + p.services.filter((s) => s.enabled === false).length,
          0
        );
      const fullServicesCount =
        fleetSnapshot?.summary.fullServicesCount ??
        enrichedPanels.reduce(
          (acc, p) =>
            acc + p.services.filter((s) => s.enabled !== false && !s.isAvailableForCreate).length,
          0
        );

      return reply.code(200).send({
        panels: enrichedPanels,
        fleetSummary: {
          totalPanels,
          healthyPanels,
          disabledPanels,
          unhealthyPanels,
          totalActiveConfigs,
          totalServices,
          allHealthy,
          fullPanelsCount,
          lowCapacityPanelsCount,
          pausedServicesCount,
          fullServicesCount,
        },
      });
    }
  );

  // POST /api/admin/panels
  adminScope.post<{
    Body: {
      name: string;
      baseUrl: string;
      apiKey?: string;
      serviceId?: number;
      serviceName?: string;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    };
  }>('/api/admin/panels', async (request, reply) => {
    const {
      name,
      baseUrl,
      apiKey,
      serviceId,
      serviceName,
      maxConfigs,
      stockRemaining,
      dailyCreateLimit,
    } = request.body || {};
    if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return reply.code(400).send({ error: 'Panel name must be between 1 and 80 characters' });
    }
    if (!baseUrl || typeof baseUrl !== 'string') {
      return reply.code(400).send({ error: 'Panel URL is required' });
    }
    let validatedUrl: string;
    try {
      validatedUrl = validateRebeccaBaseUrl(baseUrl);
    } catch (err: unknown) {
      return reply
        .code(400)
        .send({ error: err instanceof Error ? err.message : 'Invalid panel URL' });
    }
    if (apiKey !== undefined && typeof apiKey !== 'string') {
      return reply.code(400).send({ error: 'Invalid API key' });
    }
    if (serviceName !== undefined && typeof serviceName !== 'string') {
      return reply.code(400).send({ error: 'Invalid service name' });
    }
    const rawServiceId: unknown = serviceId;
    const parsedServiceId =
      rawServiceId === undefined
        ? 1
        : typeof rawServiceId === 'number' ||
            (typeof rawServiceId === 'string' && rawServiceId.trim().length > 0)
          ? Number(rawServiceId)
          : NaN;
    if (
      !Number.isSafeInteger(parsedServiceId) ||
      parsedServiceId <= 0 ||
      parsedServiceId > 2_147_483_647
    ) {
      return reply.code(400).send({ error: 'Invalid service ID' });
    }

    const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
    if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
    const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
    if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
    const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
    if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });

    const adminId = request.userSession!.telegramId;
    try {
      const newPanel = await services.panelRegistry.createPanel({
        name: name.trim(),
        baseUrl: validatedUrl,
        apiKey: apiKey?.trim() || undefined,
        serviceId: parsedServiceId,
        serviceName: serviceName?.trim() || 'سرویس اصلی',
        ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
        ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
        ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
      });
      invalidatePanelHealthCache(services.panelRegistry);

      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_create_panel',
        entityType: 'rebecca_panel',
        entityId: newPanel.id,
        metadata: {
          name: newPanel.name,
          baseUrl: newPanel.baseUrl,
          ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
          ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
          ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
        },
      });

      return reply.code(201).send({ success: true, panel: newPanel });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to create panel';
      return reply.code(400).send({ error: message });
    }
  });

  // PATCH /api/admin/panels/:id
  adminScope.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      baseUrl?: string;
      apiKey?: string | null;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    };
  }>('/api/admin/panels/:id', async (request, reply) => {
    const { id } = request.params;
    const { name, baseUrl, apiKey, maxConfigs, stockRemaining, dailyCreateLimit } =
      request.body || {};
    const changes: {
      name?: string;
      baseUrl?: string;
      apiKey?: string | null;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    } = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
        return reply.code(400).send({ error: 'Panel name must be between 1 and 80 characters' });
      }
      changes.name = name.trim();
    }

    if (baseUrl !== undefined) {
      if (typeof baseUrl !== 'string') {
        return reply.code(400).send({ error: 'Invalid panel URL' });
      }
      const existingPanel =
        typeof services.panelRegistry.getPanel === 'function'
          ? services.panelRegistry.getPanel(id)
          : undefined;
      const trimmedBaseUrl = baseUrl.trim();
      const isUnchangedExistingUrl =
        Boolean(existingPanel?.baseUrl) &&
        trimmedBaseUrl.replace(/\/+$/u, '') === existingPanel!.baseUrl!.replace(/\/+$/u, '');
      if (!isUnchangedExistingUrl) {
        try {
          changes.baseUrl = validateRebeccaBaseUrl(trimmedBaseUrl);
        } catch (err: unknown) {
          return reply
            .code(400)
            .send({ error: err instanceof Error ? err.message : 'Invalid panel URL' });
        }
      }
    }

    if (apiKey !== undefined) {
      if (apiKey !== null && typeof apiKey !== 'string') {
        return reply.code(400).send({ error: 'Invalid API key' });
      }
      changes.apiKey = typeof apiKey === 'string' ? apiKey.trim() || null : null;
    }

    const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
    if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
    if (parsedMaxConfigs.value !== undefined) changes.maxConfigs = parsedMaxConfigs.value;

    const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
    if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
    if (parsedStock.value !== undefined) changes.stockRemaining = parsedStock.value;

    const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
    if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });
    if (parsedDaily.value !== undefined) changes.dailyCreateLimit = parsedDaily.value;

    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.updatePanel(id, changes);
      invalidatePanelHealthCache(services.panelRegistry);
      const auditMetadata: Record<string, unknown> = { ...changes };
      if ('apiKey' in auditMetadata) {
        auditMetadata.apiKey = changes.apiKey === null ? '[CLEARED]' : '[REDACTED]';
      }
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_update_panel',
        entityType: 'rebecca_panel',
        entityId: id,
        metadata: auditMetadata,
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update panel';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/panels/:id/toggle
  adminScope.post<{
    Params: { id: string };
    Body: { enabled: boolean };
  }>('/api/admin/panels/:id/toggle', async (request, reply) => {
    const { id } = request.params;
    const { enabled } = request.body || {};
    if (typeof enabled !== 'boolean') {
      return reply.code(400).send({ error: 'Field "enabled" must be a boolean' });
    }
    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.setPanelEnabled(id, enabled);
      invalidatePanelHealthCache(services.panelRegistry);
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_toggle_panel',
        entityType: 'rebecca_panel',
        entityId: id,
        metadata: { enabled },
      });
      return reply.code(200).send({ success: true, enabled });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to toggle panel status';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/panels/:id/default
  adminScope.post<{
    Params: { id: string };
  }>('/api/admin/panels/:id/default', async (request, reply) => {
    const { id } = request.params;
    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.setDefaultPanel(id);
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_set_default_panel',
        entityType: 'rebecca_panel',
        entityId: id,
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to set default panel';
      return reply.code(400).send({ error: message });
    }
  });

  // DELETE /api/admin/panels/:id
  adminScope.delete<{
    Params: { id: string };
  }>('/api/admin/panels/:id', async (request, reply) => {
    const { id } = request.params;
    if (services.panelRegistry.listPanels().length <= 1) {
      return reply.code(400).send({ error: 'Cannot delete the only configured panel' });
    }
    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.deletePanel(id);
      invalidatePanelHealthCache(services.panelRegistry);
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_delete_panel',
        entityType: 'rebecca_panel',
        entityId: id,
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      if (err instanceof RebeccaPanelInUseError) {
        return reply.code(400).send({ error: 'Panel is currently in use or is default panel' });
      }
      const message = err instanceof Error ? err.message : 'Failed to delete panel';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/panels/:id/test
  adminScope.post<{
    Params: { id: string };
  }>('/api/admin/panels/:id/test', async (request, reply) => {
    const { id } = request.params;
    invalidatePanelHealthCache(services.panelRegistry);
    try {
      if (typeof services.panelRegistry.testConnection === 'function') {
        const testRes = await services.panelRegistry.testConnection(id);
        return reply.code(200).send({
          success: true,
          healthy: testRes.ok,
          latencyMs: testRes.latencyMs,
          ...(testRes.adminUsername ? { adminUsername: testRes.adminUsername } : {}),
          ...(testRes.role ? { role: testRes.role } : {}),
          ...(testRes.adminStatus ? { adminStatus: testRes.adminStatus } : {}),
          ...(testRes.legacyPasswordAuth !== undefined
            ? { legacyPasswordAuth: testRes.legacyPasswordAuth }
            : {}),
        });
      }
      if (typeof services.panelRegistry.getService === 'function') {
        const service = services.panelRegistry.getService(id);
        const start = Date.now();
        const healthy = await service.checkHealth();
        const latencyMs = Date.now() - start;
        return reply.code(200).send({
          success: true,
          healthy,
          latencyMs,
        });
      }
      return reply
        .code(400)
        .send({ success: false, healthy: false, error: 'Registry service unavailable' });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Connection test failed';
      return reply.code(200).send({
        success: false,
        healthy: false,
        error: message,
      });
    }
  });

  // POST /api/admin/panels/test-all
  adminScope.post('/api/admin/panels/test-all', async (_request, reply) => {
    invalidatePanelHealthCache(services.panelRegistry);
    const panels = services.panelRegistry.listPanels();
    const results: Record<
      string,
      { healthy: boolean; latencyMs?: number; legacyPasswordAuth?: boolean; error?: string }
    > = {};

    await Promise.all(
      panels.map(async (panel) => {
        if (!panel.enabled) {
          results[panel.id] = { healthy: false, error: 'Panel is disabled' };
          return;
        }
        try {
          if (typeof services.panelRegistry.testConnection === 'function') {
            const testRes = await services.panelRegistry.testConnection(panel.id);
            results[panel.id] = {
              healthy: testRes.ok,
              latencyMs: testRes.latencyMs,
              ...(testRes.legacyPasswordAuth !== undefined
                ? { legacyPasswordAuth: testRes.legacyPasswordAuth }
                : {}),
            };
          } else if (typeof services.panelRegistry.getService === 'function') {
            const service = services.panelRegistry.getService(panel.id);
            const start = Date.now();
            const healthy = await service.checkHealth();
            results[panel.id] = { healthy, latencyMs: Date.now() - start };
          } else {
            results[panel.id] = { healthy: false, error: 'Test service unavailable' };
          }
        } catch (err: unknown) {
          results[panel.id] = {
            healthy: false,
            error: err instanceof Error ? err.message : 'Connection test failed',
          };
        }
      })
    );

    return reply.code(200).send({ success: true, results });
  });

  // POST /api/admin/panels/:id/services
  adminScope.post<{
    Params: { id: string };
    Body: {
      serviceId: number;
      name: string;
      enabled?: boolean;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    };
  }>('/api/admin/panels/:id/services', async (request, reply) => {
    const { id } = request.params;
    const { serviceId, name, enabled, maxConfigs, stockRemaining, dailyCreateLimit } =
      request.body || {};
    const parsedServiceId = Number(serviceId);
    if (
      !Number.isSafeInteger(parsedServiceId) ||
      parsedServiceId <= 0 ||
      parsedServiceId > 2_147_483_647
    ) {
      return reply.code(400).send({ error: 'Service ID must be a positive integer' });
    }
    if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return reply.code(400).send({ error: 'Service name must be between 1 and 80 characters' });
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return reply.code(400).send({ error: 'Field "enabled" must be a boolean' });
    }
    const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
    if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
    const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
    if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
    const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
    if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });

    const adminId = request.userSession!.telegramId;
    try {
      const hasInventoryOptions =
        enabled !== undefined ||
        parsedMaxConfigs.value !== undefined ||
        parsedStock.value !== undefined ||
        parsedDaily.value !== undefined;
      if (hasInventoryOptions) {
        await services.panelRegistry.addService(id, parsedServiceId, name.trim(), {
          ...(enabled !== undefined ? { enabled } : {}),
          ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
          ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
          ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
        });
      } else {
        await services.panelRegistry.addService(id, parsedServiceId, name.trim());
      }
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_add_panel_service',
        entityType: 'rebecca_panel_service',
        entityId: `${id}:${parsedServiceId}`,
        metadata: {
          serviceId: parsedServiceId,
          name: name.trim(),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(parsedMaxConfigs.value !== undefined ? { maxConfigs: parsedMaxConfigs.value } : {}),
          ...(parsedStock.value !== undefined ? { stockRemaining: parsedStock.value } : {}),
          ...(parsedDaily.value !== undefined ? { dailyCreateLimit: parsedDaily.value } : {}),
        },
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to add service';
      return reply.code(400).send({ error: message });
    }
  });

  // PATCH /api/admin/panels/:id/services/:serviceId
  adminScope.patch<{
    Params: { id: string; serviceId: string };
    Body: {
      name?: string;
      enabled?: boolean;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    };
  }>('/api/admin/panels/:id/services/:serviceId', async (request, reply) => {
    const { id, serviceId } = request.params;
    const parsedServiceId = Number(serviceId);
    if (
      !Number.isSafeInteger(parsedServiceId) ||
      parsedServiceId <= 0 ||
      parsedServiceId > 2_147_483_647
    ) {
      return reply.code(400).send({ error: 'Invalid service ID' });
    }

    const { name, enabled, maxConfigs, stockRemaining, dailyCreateLimit } = request.body || {};
    const changes: {
      name?: string;
      enabled?: boolean;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    } = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
        return reply.code(400).send({ error: 'Service name must be between 1 and 80 characters' });
      }
      changes.name = name.trim();
    }
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') {
        return reply.code(400).send({ error: 'Field "enabled" must be a boolean' });
      }
      changes.enabled = enabled;
    }

    const parsedMaxConfigs = parseOptionalNullableInventoryLimit(maxConfigs, 'maxConfigs');
    if (!parsedMaxConfigs.ok) return reply.code(400).send({ error: parsedMaxConfigs.error });
    if (parsedMaxConfigs.value !== undefined) changes.maxConfigs = parsedMaxConfigs.value;

    const parsedStock = parseOptionalNullableInventoryLimit(stockRemaining, 'stockRemaining');
    if (!parsedStock.ok) return reply.code(400).send({ error: parsedStock.error });
    if (parsedStock.value !== undefined) changes.stockRemaining = parsedStock.value;

    const parsedDaily = parseOptionalNullableInventoryLimit(dailyCreateLimit, 'dailyCreateLimit');
    if (!parsedDaily.ok) return reply.code(400).send({ error: parsedDaily.error });
    if (parsedDaily.value !== undefined) changes.dailyCreateLimit = parsedDaily.value;

    if (Object.keys(changes).length === 0) {
      return reply.code(400).send({ error: 'Provide at least one service field to update' });
    }

    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.updateService(id, parsedServiceId, changes);
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_update_panel_service',
        entityType: 'rebecca_panel_service',
        entityId: `${id}:${parsedServiceId}`,
        metadata: changes,
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to update service';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/panels/:id/services/:serviceId/default
  adminScope.post<{
    Params: { id: string; serviceId: string };
  }>('/api/admin/panels/:id/services/:serviceId/default', async (request, reply) => {
    const { id, serviceId } = request.params;
    const parsedServiceId = Number(serviceId);
    if (!Number.isSafeInteger(parsedServiceId) || parsedServiceId <= 0) {
      return reply.code(400).send({ error: 'Invalid service ID' });
    }
    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.setDefaultService(id, parsedServiceId);
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_set_default_panel_service',
        entityType: 'rebecca_panel_service',
        entityId: `${id}:${parsedServiceId}`,
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to set default service';
      return reply.code(400).send({ error: message });
    }
  });

  // POST /api/admin/panels/:id/services/:serviceId/custom-target
  adminScope.post<{
    Params: { id: string; serviceId: string };
  }>('/api/admin/panels/:id/services/:serviceId/custom-target', async (request, reply) => {
    const { id, serviceId } = request.params;
    const parsedServiceId = Number(serviceId);
    if (!Number.isSafeInteger(parsedServiceId) || parsedServiceId <= 0) {
      return reply.code(400).send({ error: 'Invalid service ID' });
    }
    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.resolveTarget(id, parsedServiceId);
      if (services.translationService) {
        await services.translationService.updateSettings({
          custom_volume_target_json: JSON.stringify({
            panelId: id,
            serviceId: parsedServiceId,
          }),
          custom_volume_panel_id: '',
          custom_volume_service_id: '',
        });
      }
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_set_custom_volume_target_service',
        entityType: 'rebecca_panel_service',
        entityId: `${id}:${parsedServiceId}`,
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to set custom volume target';
      return reply.code(400).send({ error: message });
    }
  });

  // DELETE /api/admin/panels/:id/services/:serviceId
  adminScope.delete<{
    Params: { id: string; serviceId: string };
  }>('/api/admin/panels/:id/services/:serviceId', async (request, reply) => {
    const { id, serviceId } = request.params;
    const parsedServiceId = Number(serviceId);
    if (!Number.isSafeInteger(parsedServiceId) || parsedServiceId <= 0) {
      return reply.code(400).send({ error: 'Invalid service ID' });
    }
    const adminId = request.userSession!.telegramId;
    try {
      await services.panelRegistry.deleteService(id, parsedServiceId);
      await services.userService.recordAdminAction({
        actorTelegramId: adminId,
        action: 'admin_delete_panel_service',
        entityType: 'rebecca_panel_service',
        entityId: `${id}:${parsedServiceId}`,
      });
      return reply.code(200).send({ success: true });
    } catch (err: unknown) {
      if (err instanceof RebeccaPanelInUseError) {
        return reply.code(400).send({ error: 'Service is in use or is default service' });
      }
      const message = err instanceof Error ? err.message : 'Failed to delete service';
      return reply.code(400).send({ error: message });
    }
  });

  // GET /api/admin/panels/:id/limits — Rebecca /api/admin + /api/myaccount limits + package warnings
  adminScope.get<{
    Params: { id: string };
    Querystring: { refresh?: string };
  }>(
    '/api/admin/panels/:id/limits',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const panel = services.panelRegistry.getPanel(request.params.id);
      if (!panel) {
        return reply.code(404).send({ error: 'Panel not found' });
      }
      const forceRefresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
      try {
        const rebeccaService = services.panelRegistry.getService(panel.id);
        const limits = await rebeccaService.getAdminLimitsSnapshot({ forceRefresh });

        // Compute smart compatibility warnings against active packages bound to this panel
        const warnings: Array<{
          packageId: string;
          packageName: string;
          reason: string;
        }> = [];
        const panelPackages = services.pricingService
          ? services.pricingService
              .getPackages(panel.id, undefined, false)
              .filter((p) => p.enabled !== false)
          : [];
        const perms = limits.userPermissions;
        const allowedServiceSet = new Set(limits.allowedServices);
        const nowSec = Math.floor(Date.now() / 1000);
        const adminExpired = limits.expire !== null && limits.expire <= nowSec;

        if (panel.credentialMode === 'password') {
          warnings.push({
            packageId: '__panel__',
            packageName: panel.name,
            reason: 'legacy_password_auth',
          });
        }

        if (limits.status !== 'active' || adminExpired) {
          warnings.push({
            packageId: '__panel__',
            packageName: panel.name,
            reason: adminExpired ? 'admin_expired' : `admin_status:${limits.status}`,
          });
        }
        if (perms?.create === false) {
          warnings.push({
            packageId: '__panel__',
            packageName: panel.name,
            reason: 'create_not_allowed',
          });
        }

        // Inspect live remote service health (broken / no_hosts) best-effort so admins
        // are alerted before users hit provisioning failures on broken services.
        if (typeof services.panelRegistry.listRemotePanelServices === 'function') {
          const remoteServices = await services.panelRegistry
            .listRemotePanelServices(panel.id, { forceRefresh })
            .catch(() => []);
          const configuredServiceIds = new Set(panel.services.map((s) => s.serviceId));
          for (const remoteSvc of remoteServices) {
            if (!configuredServiceIds.has(remoteSvc.id)) continue;
            if (remoteSvc.broken) {
              warnings.push({
                packageId: '__panel__',
                packageName: remoteSvc.name || `#${remoteSvc.id}`,
                reason: `service_broken:${remoteSvc.id}`,
              });
            } else if (!remoteSvc.has_hosts) {
              warnings.push({
                packageId: '__panel__',
                packageName: remoteSvc.name || `#${remoteSvc.id}`,
                reason: `service_no_hosts:${remoteSvc.id}`,
              });
            }
          }
        }

        const defaultPanelServiceId =
          panel.services.find((s) => s.isDefault)?.serviceId ?? panel.services[0]?.serviceId;
        for (const pkg of panelPackages) {
          const pkgBytes = pkg.gbAmount * 1024 * 1024 * 1024;
          const effectiveServiceId = pkg.serviceId ?? defaultPanelServiceId;
          if (
            effectiveServiceId &&
            allowedServiceSet.size > 0 &&
            !allowedServiceSet.has(effectiveServiceId)
          ) {
            warnings.push({
              packageId: pkg.id,
              packageName: pkg.name,
              reason: `service_not_allowed:${effectiveServiceId}`,
            });
          }
          if (
            perms?.max_data_limit_per_user &&
            perms.max_data_limit_per_user > 0 &&
            pkgBytes > perms.max_data_limit_per_user
          ) {
            const maxGb = Number((perms.max_data_limit_per_user / 1024 ** 3).toFixed(1));
            warnings.push({
              packageId: pkg.id,
              packageName: pkg.name,
              reason: `exceeds_max_per_user_gb:${maxGb}`,
            });
          }
          if (
            perms?.min_data_limit_per_user &&
            perms.min_data_limit_per_user > 0 &&
            pkgBytes > 0 &&
            pkgBytes < perms.min_data_limit_per_user
          ) {
            const minGb = Number((perms.min_data_limit_per_user / 1024 ** 3).toFixed(1));
            warnings.push({
              packageId: pkg.id,
              packageName: pkg.name,
              reason: `below_min_per_user_gb:${minGb}`,
            });
          }
          if (perms?.allow_unlimited_data === false && pkg.gbAmount <= 0) {
            warnings.push({
              packageId: pkg.id,
              packageName: pkg.name,
              reason: 'unlimited_data_not_allowed',
            });
          }
          if (perms?.create_on_hold === false && pkg.startOnFirstUse === true) {
            warnings.push({
              packageId: pkg.id,
              packageName: pkg.name,
              reason: 'on_hold_not_allowed',
            });
          }
        }

        return reply.code(200).send({
          panelId: panel.id,
          panelName: panel.name,
          limits,
          warnings,
        });
      } catch (err: unknown) {
        if (err instanceof RebeccaOriginDownError) {
          return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
        }
        request.log.warn({ err, panelId: panel.id }, 'Failed to load panel role limits');
        return reply
          .code(502)
          .send({ error: 'Failed to load panel limits', code: 'PANEL_LIMITS_FAILED' });
      }
    }
  );

  // GET /api/admin/panels/:id/remote-services — discover Rebecca v2 services & health
  adminScope.get<{
    Params: { id: string };
    Querystring: { refresh?: string };
  }>(
    '/api/admin/panels/:id/remote-services',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const panel = services.panelRegistry.getPanel(request.params.id);
      if (!panel) {
        return reply.code(404).send({ error: 'Panel not found' });
      }
      if (typeof services.panelRegistry.listRemotePanelServices !== 'function') {
        return reply.code(501).send({ error: 'Remote service discovery unavailable' });
      }
      const forceRefresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
      try {
        const remoteServices = await services.panelRegistry.listRemotePanelServices(panel.id, {
          forceRefresh,
        });
        return reply.code(200).send({
          panelId: panel.id,
          panelName: panel.name,
          services: remoteServices,
        });
      } catch (err: unknown) {
        if (err instanceof RebeccaOriginDownError) {
          return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
        }
        if (err instanceof RebeccaApiError) {
          return reply.code(err.status === 403 ? 403 : 502).send({
            error: err.detail ?? 'Failed to load remote services',
            code: err.code,
          });
        }
        request.log.warn({ err, panelId: panel.id }, 'Failed to load remote Rebecca services');
        return reply.code(502).send({
          error: 'Failed to load remote services',
          code: 'REMOTE_SERVICES_FAILED',
        });
      }
    }
  );

  // POST /api/admin/panels/:id/services/sync — import/sync services from Rebecca GET /api/v2/services
  adminScope.post<{
    Params: { id: string };
    Body?: { updateExistingNames?: boolean };
  }>(
    '/api/admin/panels/:id/services/sync',
    { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const panel = services.panelRegistry.getPanel(request.params.id);
      if (!panel) {
        return reply.code(404).send({ error: 'Panel not found' });
      }
      if (typeof services.panelRegistry.syncPanelServicesFromRemote !== 'function') {
        return reply.code(501).send({ error: 'Remote service sync unavailable' });
      }
      try {
        const result = await services.panelRegistry.syncPanelServicesFromRemote(panel.id, {
          updateExistingNames: Boolean(request.body?.updateExistingNames),
          actorTelegramId: request.userSession?.telegramId,
        });
        invalidatePanelHealthCache(services.panelRegistry);
        return reply.code(200).send({
          success: true,
          panelId: panel.id,
          ...result,
        });
      } catch (err: unknown) {
        if (err instanceof RebeccaOriginDownError) {
          return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
        }
        if (err instanceof RebeccaApiError) {
          return reply.code(err.status === 403 ? 403 : 502).send({
            error: err.detail ?? 'Failed to sync remote services',
            code: err.code,
          });
        }
        const message = err instanceof Error ? err.message : 'Failed to sync remote services';
        return reply.code(502).send({ error: message, code: 'REMOTE_SERVICES_SYNC_FAILED' });
      }
    }
  );

  // GET /api/admin/panels/:id/telemetry — live /api/system + /api/nodes (or /api/myaccount/nodes)
  adminScope.get<{
    Params: { id: string };
    Querystring: { refresh?: string };
  }>(
    '/api/admin/panels/:id/telemetry',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const panel = services.panelRegistry.getPanel(request.params.id);
      if (!panel) {
        return reply.code(404).send({ error: 'Panel not found' });
      }
      if (typeof services.panelRegistry.getPanelTelemetry !== 'function') {
        return reply.code(501).send({ error: 'Panel telemetry unavailable' });
      }
      const forceRefresh = request.query?.refresh === '1' || request.query?.refresh === 'true';
      try {
        const telemetry = await services.panelRegistry.getPanelTelemetry(panel.id, {
          forceRefresh,
        });
        return reply.code(200).send(telemetry);
      } catch (err: unknown) {
        if (err instanceof RebeccaOriginDownError) {
          return reply.code(503).send({ error: 'Panel unavailable', code: 'PANEL_DOWN' });
        }
        if (err instanceof RebeccaApiError) {
          return reply.code(err.status === 403 ? 403 : 502).send({
            error: err.detail ?? 'Failed to load panel telemetry',
            code: err.code,
          });
        }
        request.log.warn({ err, panelId: panel.id }, 'Failed to load Rebecca panel telemetry');
        return reply.code(502).send({
          error: 'Failed to load panel telemetry',
          code: 'PANEL_TELEMETRY_FAILED',
        });
      }
    }
  );
}
