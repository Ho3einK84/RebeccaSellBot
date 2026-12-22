import type { RebeccaPanelSummary, RebeccaRemotePanelServiceItem } from './RebeccaPanelRegistry.js';
import type { RebeccaAdminLimitsSnapshot } from './RebeccaService.js';

export interface PanelCompatibilityWarning {
  packageId: string;
  packageName: string;
  reason: string;
}

export interface PanelPackageForDiagnostics {
  id: string;
  name: string;
  gbAmount: number;
  serviceId?: number | null;
  startOnFirstUse?: boolean;
  enabled?: boolean;
}

export interface EvaluatePanelCompatibilityInput {
  panel: Pick<RebeccaPanelSummary, 'name' | 'credentialMode' | 'services'>;
  limits: RebeccaAdminLimitsSnapshot;
  packages?: readonly PanelPackageForDiagnostics[];
  remoteServices?: readonly Pick<
    RebeccaRemotePanelServiceItem,
    'id' | 'name' | 'broken' | 'has_hosts'
  >[];
  nowSec?: number;
}

/**
 * Single source of truth for evaluating Rebecca panel admin-role compatibility
 * warnings against configured services and active packages.
 *
 * Shared by both the WebApp `/api/admin/panels/:id/limits` API route and the
 * Telegram admin panel role/quotas/telemetry screen so both surfaces always
 * report identical diagnostics.
 */
export function evaluatePanelCompatibilityWarnings(
  input: EvaluatePanelCompatibilityInput
): PanelCompatibilityWarning[] {
  const { panel, limits } = input;
  const packages = (input.packages ?? []).filter((p) => p.enabled !== false);
  const remoteServices = input.remoteServices ?? [];
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);

  const warnings: PanelCompatibilityWarning[] = [];
  const perms = limits.userPermissions;
  const allowedServiceSet = new Set(limits.allowedServices);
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

  const defaultPanelServiceId =
    panel.services.find((s) => s.isDefault)?.serviceId ?? panel.services[0]?.serviceId;

  for (const pkg of packages) {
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

  return warnings;
}
