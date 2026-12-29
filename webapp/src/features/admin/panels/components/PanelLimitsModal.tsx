import React from 'react';
import {
  Activity,
  Cpu,
  Shield,
  RefreshCw,
  HardDrive,
  Users,
  Layers,
  CheckCircle2,
  XCircle,
  Clock,
  Infinity as InfinityIcon,
  Server,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Card } from '@/shared/components/ui/Card.js';
import { ProgressBar } from '@/shared/components/ui/ProgressBar.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Skeleton } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { PanelSummary } from '@/shared/types/admin.js';

interface PanelLimitsModalProps {
  panel: PanelSummary | null;
  isOpen: boolean;
  onClose: () => void;
}

function localizeRole(
  role: string,
  t: ReturnType<typeof useLanguage>['t']
): { label: string; variant: 'success' | 'info' | 'neutral' } {
  const r = role.toLowerCase();
  if (r === 'full_access' || r === 'sudo' || r === 'owner' || r === 'superadmin') {
    return { label: t('admin.panelLimits.roleFullAccess'), variant: 'success' };
  }
  if (r === 'reseller' || r === 'standard' || r === 'limited') {
    return { label: t('admin.panelLimits.roleReseller'), variant: 'info' };
  }
  if (r === 'readonly' || r === 'viewer') {
    return { label: t('admin.panelLimits.roleReadOnly'), variant: 'neutral' };
  }
  return { label: role, variant: 'info' };
}

function localizeAdminStatus(
  status: string,
  t: ReturnType<typeof useLanguage>['t']
): { label: string; variant: 'success' | 'warning' | 'error' | 'neutral' } {
  const s = status.toLowerCase();
  if (s === 'active') return { label: t('admin.panelLimits.statusActive'), variant: 'success' };
  if (s === 'disabled') return { label: t('admin.panelLimits.statusDisabled'), variant: 'error' };
  if (s === 'expired') return { label: t('admin.panelLimits.statusExpired'), variant: 'error' };
  if (s === 'limited') return { label: t('admin.panelLimits.statusLimited'), variant: 'warning' };
  return { label: status, variant: 'neutral' };
}

function localizeTrafficBasis(
  basis: string | null | undefined,
  t: ReturnType<typeof useLanguage>['t']
): string | null {
  if (!basis) return null;
  const b = basis.toLowerCase();
  if (b === 'used_traffic') return t('admin.panelLimits.basisUsedTraffic');
  if (b === 'created_traffic') return t('admin.panelLimits.basisAllocatedTraffic');
  return t('admin.panelLimits.basisCustom', { basis });
}

function localizeWarningReason(
  reason: string,
  t: ReturnType<typeof useLanguage>['t'],
  formatNumber: (n: number) => string,
  formatDecimal: (n: number, d?: number) => string
): string {
  if (reason === 'legacy_password_auth') {
    return t('admin.panelLimits.warnLegacyPasswordAuth');
  }
  if (reason.startsWith('service_broken:')) {
    const rawId = reason.split(':')[1] ?? '';
    const sid = Number(rawId);
    return t('admin.panelLimits.warnServiceBroken', {
      id: Number.isFinite(sid) ? formatNumber(sid) : rawId,
    });
  }
  if (reason.startsWith('service_no_hosts:')) {
    const rawId = reason.split(':')[1] ?? '';
    const sid = Number(rawId);
    return t('admin.panelLimits.warnServiceNoHosts', {
      id: Number.isFinite(sid) ? formatNumber(sid) : rawId,
    });
  }
  if (reason.startsWith('service_not_allowed:')) {
    const rawId = reason.split(':')[1] ?? '';
    const sid = Number(rawId);
    return t('admin.panelLimits.warnServiceNotAllowed', {
      id: Number.isFinite(sid) ? formatNumber(sid) : rawId,
    });
  }
  if (reason.startsWith('exceeds_max_per_user_gb:')) {
    const rawGb = reason.split(':')[1] ?? '';
    const gb = Number(rawGb);
    const gbText = Number.isFinite(gb) ? formatDecimal(gb, 1) : rawGb;
    return t('admin.panelLimits.warnExceedsMaxPerUserGb', { gb: gbText });
  }
  if (reason.startsWith('below_min_per_user_gb:')) {
    const rawGb = reason.split(':')[1] ?? '';
    const gb = Number(rawGb);
    const gbText = Number.isFinite(gb) ? formatDecimal(gb, 1) : rawGb;
    return t('admin.panelLimits.warnBelowMinPerUserGb', { gb: gbText });
  }
  if (reason === 'unlimited_data_not_allowed') {
    return t('admin.panelLimits.warnUnlimitedDataNotAllowed');
  }
  if (reason === 'on_hold_not_allowed') {
    return t('admin.panelLimits.warnOnHoldNotAllowed');
  }
  if (reason === 'create_not_allowed') {
    return t('admin.panelLimits.warnCreateNotAllowed');
  }
  if (reason === 'admin_expired') {
    return t('admin.panelLimits.warnAdminExpired');
  }
  if (reason.startsWith('admin_status:')) {
    const st = localizeAdminStatus(reason.split(':')[1] ?? '', t).label;
    return t('admin.panelLimits.warnAdminStatus', { status: st });
  }
  return reason;
}

export const PanelLimitsModal: React.FC<PanelLimitsModalProps> = ({ panel, isOpen, onClose }) => {
  const { t } = useLanguage();
  const { formatBytes, formatNumber, formatDecimal, formatId, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const panelId = panel?.id ?? '';

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: queryKeys.panelLimits(panelId),
    queryFn: () => api.getAdminPanelLimits(panelId, false),
    enabled: isOpen && Boolean(panelId),
    staleTime: 30_000,
  });

  const { data: telemetry, isFetching: isTelemetryFetching } = useQuery({
    queryKey: queryKeys.panelTelemetry(panelId),
    queryFn: () => api.getAdminPanelTelemetry(panelId, false),
    enabled: isOpen && Boolean(panelId),
    staleTime: 15_000,
    retry: false,
  });

  const handleForceRefresh = async () => {
    if (!panelId) return;
    await Promise.all([
      queryClient
        .fetchQuery({
          queryKey: queryKeys.panelLimits(panelId),
          queryFn: () => api.getAdminPanelLimits(panelId, true),
        })
        .catch(() => undefined),
      queryClient
        .fetchQuery({
          queryKey: queryKeys.panelTelemetry(panelId),
          queryFn: () => api.getAdminPanelTelemetry(panelId, true),
        })
        .catch(() => undefined),
    ]);
  };

  if (!panel) return null;

  const limits = data?.limits;
  const trafficPct =
    limits && limits.dataLimit && limits.dataLimit > 0
      ? Math.min(100, Math.round((limits.usedTraffic / limits.dataLimit) * 100))
      : null;
  const usersPct =
    limits && limits.usersLimit !== null && limits.usersLimit > 0
      ? Math.min(100, Math.round((limits.currentUsersCount / limits.usersLimit) * 100))
      : null;

  const roleMeta = limits ? localizeRole(limits.role, t) : null;
  const statusMeta = limits ? localizeAdminStatus(limits.status, t) : null;
  const basisLabel = limits ? localizeTrafficBasis(limits.trafficBasis, t) : null;

  const permItems = limits?.userPermissions
    ? [
        {
          key: 'create',
          label: t('admin.panelLimits.createUser'),
          allowed: limits.userPermissions.create,
        },
        {
          key: 'delete',
          label: t('admin.panelLimits.deleteUser'),
          allowed: limits.userPermissions.delete,
        },
        {
          key: 'on_hold',
          label: t('admin.panelLimits.onHoldActivation'),
          allowed: limits.userPermissions.create_on_hold,
        },
        {
          key: 'ip',
          label:
            limits.userPermissions.manage_ip_limit && limits.userPermissions.max_ip_limit_per_user
              ? t('admin.panelLimits.ipLimitMax', {
                  v0: formatNumber(limits.userPermissions.max_ip_limit_per_user),
                })
              : t('admin.panelLimits.ipLimit'),
          allowed: limits.userPermissions.manage_ip_limit,
        },
        {
          key: 'reset',
          label: t('admin.panelLimits.resetUsage'),
          allowed: limits.userPermissions.reset_usage,
        },
        {
          key: 'revoke',
          label: t('admin.panelLimits.revokeLink'),
          allowed: limits.userPermissions.revoke,
        },
        {
          key: 'unlim_data',
          label: t('admin.panelLimits.unlimitedData'),
          allowed: limits.userPermissions.allow_unlimited_data,
        },
        {
          key: 'unlim_exp',
          label: t('admin.panelLimits.unlimitedExpiry'),
          allowed: limits.userPermissions.allow_unlimited_expire,
        },
        ...(limits.userPermissions.manage_speed_limit !== undefined
          ? [
              {
                key: 'speed_limit',
                label:
                  limits.userPermissions.manage_speed_limit &&
                  limits.userPermissions.max_speed_limit_per_user
                    ? t('admin.panelLimits.speedLimitMaxKbps', {
                        v0: formatNumber(limits.userPermissions.max_speed_limit_per_user),
                      })
                    : t('admin.panelLimits.speedLimit'),
                allowed: limits.userPermissions.manage_speed_limit,
              },
            ]
          : []),
        ...(limits.userPermissions.periodic_usage_reset !== undefined
          ? [
              {
                key: 'periodic_reset',
                label: t('admin.panelLimits.periodicTrafficReset'),
                allowed: limits.userPermissions.periodic_usage_reset,
              },
            ]
          : []),
        ...(limits.userPermissions.allow_next_plan !== undefined
          ? [
              {
                key: 'next_plan',
                label: t('admin.panelLimits.nextPlanQueue'),
                allowed: limits.userPermissions.allow_next_plan,
              },
            ]
          : []),
        ...(limits.userPermissions.allow_custom_key !== undefined
          ? [
              {
                key: 'custom_key',
                label: t('admin.panelLimits.customCredentialKey'),
                allowed: limits.userPermissions.allow_custom_key,
              },
            ]
          : []),
      ]
    : [];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="lg"
      title={t('admin.panelLimits.roleQuotasTelemetry', { v0: panel.name })}
      subtitle={
        limits?.fetchedAt
          ? `${t('admin.panelLimits.synced')} ${formatIsoDate(limits.fetchedAt)}`
          : undefined
      }
      icon={
        <IconTile tone="brand" size="sm">
          <Shield />
        </IconTile>
      }
      footer={
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            size="sm"
            variant="tonal"
            loading={isFetching || isTelemetryFetching}
            onClick={() => void handleForceRefresh()}
            icon={<RefreshCw className="w-3.5 h-3.5" />}
          >
            <span>{t('admin.panelLimits.refreshLive')}</span>
          </Button>
          <Button type="button" size="sm" variant="secondary" onClick={onClose}>
            <span>{t('admin.panelLimits.close')}</span>
          </Button>
        </div>
      }
    >
      <div className="space-y-4 text-start">
        {isLoading && !data ? (
          <div className="space-y-3">
            <Skeleton className="h-32 w-full rounded-tile" />
            <Skeleton className="h-24 w-full rounded-tile" />
            <Skeleton className="h-24 w-full rounded-tile" />
          </div>
        ) : error ? (
          <AlertBanner
            tone="danger"
            action={
              <Button size="xs" variant="secondary" onClick={() => void refetch()}>
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{t('admin.panelLimits.retry')}</span>
              </Button>
            }
          >
            {error instanceof Error ? error.message : t('admin.panelLimits.failedToLoadPanelRole')}
          </AlertBanner>
        ) : limits ? (
          <>
            {/* Admin Identity + Global Quotas Card */}
            <Card subCard padding="md" className="space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 flex-wrap">
                  <bdi dir="ltr" className="font-mono text-sm font-bold text-ink">
                    {limits.username}
                  </bdi>
                  {roleMeta && (
                    <Badge variant={roleMeta.variant} size="xs">
                      {roleMeta.label}
                    </Badge>
                  )}
                  {statusMeta && (
                    <Badge variant={statusMeta.variant} size="xs" dot>
                      {statusMeta.label}
                    </Badge>
                  )}
                </div>

                {limits.expire && limits.expire > 0 ? (
                  <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted tnum">
                    <Clock className="w-3 h-3" />
                    <span>
                      {t('admin.panelLimits.expires')}{' '}
                      {formatIsoDate(new Date(limits.expire * 1000).toISOString())}
                    </span>
                  </span>
                ) : null}
              </div>

              {basisLabel && <div className="text-[11px] text-ink-muted">{basisLabel}</div>}

              {/* Global Traffic & Users Quotas (BiDi-clean RTL flow) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {/* Traffic Quota */}
                <div className="p-3 rounded-tile bg-surface border border-line space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 text-ink-muted">
                      <HardDrive className="w-3.5 h-3.5 text-brand-fg" />
                      <span>{t('admin.panelLimits.trafficQuota')}</span>
                    </span>
                    {trafficPct === null ? (
                      <Badge variant="success" size="xs">
                        <InfinityIcon className="w-3 h-3" />
                        <span>{t('admin.panelLimits.unlimited')}</span>
                      </Badge>
                    ) : (
                      <span className="text-[11px] font-semibold tnum text-ink-muted">
                        {formatNumber(trafficPct)}
                        {t('admin.panelLimits.label')}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold text-ink tnum">
                    <span>{formatBytes(limits.usedTraffic)}</span>
                    <span className="text-xs font-normal text-ink-muted mx-1">
                      {t('admin.panelLimits.label2')}
                    </span>
                    <span className="text-xs font-semibold text-ink-soft">
                      {limits.dataLimit && limits.dataLimit > 0
                        ? formatBytes(limits.dataLimit)
                        : t('admin.panelLimits.unlimited')}
                    </span>
                  </div>
                  {trafficPct !== null && (
                    <ProgressBar
                      value={trafficPct}
                      tone={trafficPct > 85 ? 'danger' : trafficPct > 65 ? 'warn' : 'ok'}
                      size="md"
                    />
                  )}
                  {limits.remainingData !== null && limits.dataLimit && limits.dataLimit > 0 ? (
                    <div className="text-[11px] text-ink-muted tnum">
                      {t('admin.panelLimits.remaining')}{' '}
                      <b className="text-ink-soft">{formatBytes(limits.remainingData)}</b>
                    </div>
                  ) : null}
                </div>

                {/* Users Quota */}
                <div className="p-3 rounded-tile bg-surface border border-line space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 text-ink-muted">
                      <Users className="w-3.5 h-3.5 text-info-fg" />
                      <span>{t('admin.panelLimits.usersQuota')}</span>
                    </span>
                    {usersPct === null ? (
                      <Badge variant="success" size="xs">
                        <InfinityIcon className="w-3 h-3" />
                        <span>{t('admin.panelLimits.unlimited')}</span>
                      </Badge>
                    ) : (
                      <span className="text-[11px] font-semibold tnum text-ink-muted">
                        {formatNumber(usersPct)}
                        {t('admin.panelLimits.label')}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold text-ink tnum">
                    <span>{formatNumber(limits.currentUsersCount)}</span>
                    <span className="text-xs font-normal text-ink-muted mx-1">
                      {t('admin.panelLimits.label2')}
                    </span>
                    <span className="text-xs font-semibold text-ink-soft">
                      {limits.usersLimit !== null
                        ? `${formatNumber(limits.usersLimit)} ${t('admin.panelLimits.users')}`
                        : t('admin.panelLimits.unlimited')}
                    </span>
                  </div>
                  {usersPct !== null && (
                    <ProgressBar
                      value={usersPct}
                      tone={usersPct > 85 ? 'danger' : usersPct > 65 ? 'warn' : 'info'}
                      size="md"
                    />
                  )}
                  {limits.remainingUsers !== null ? (
                    <div className="text-[11px] text-ink-muted tnum">
                      {t('admin.panelLimits.remainingSlots')}{' '}
                      <b className="text-ink-soft">{formatNumber(limits.remainingUsers)}</b>
                    </div>
                  ) : null}
                </div>
              </div>
            </Card>

            {/* Compatibility Warnings (Localized human-readable messages) */}
            {data && data.warnings.length > 0 && (
              <AlertBanner tone="warn">
                <div className="space-y-1.5 w-full">
                  <div className="font-semibold">
                    {t('admin.panelLimits.panelCompatibilityWarnings', {
                      v0: formatNumber(data.warnings.length),
                    })}
                  </div>
                  <ul className="m-0 ps-4 space-y-1 text-[11px] list-disc">
                    {data.warnings.map((w) => (
                      <li key={`${w.packageId}-${w.reason}`}>
                        <b>{w.packageName}:</b>{' '}
                        {localizeWarningReason(w.reason, t, formatNumber, formatDecimal)}
                      </li>
                    ))}
                  </ul>
                </div>
              </AlertBanner>
            )}

            {/* User Permissions Matrix */}
            {limits.userPermissions && (
              <Card subCard padding="md" className="space-y-2.5">
                <div className="text-xs font-semibold text-ink flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-brand-fg" />
                  <span>{t('admin.panelLimits.userPermissions')}</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {permItems.map((item) => (
                    <div
                      key={item.key}
                      className={`px-2.5 py-1.5 rounded-ctl border text-[11px] flex items-center gap-1.5 ${
                        item.allowed
                          ? 'bg-ok-soft/45 border-ok/25 text-ok-fg font-medium'
                          : 'bg-surface border-line/80 text-ink-muted'
                      }`}
                    >
                      {item.allowed ? (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 shrink-0 opacity-60" />
                      )}
                      <span className="truncate">{item.label}</span>
                    </div>
                  ))}
                </div>
                {limits.userPermissions.min_data_limit_per_user ||
                limits.userPermissions.max_data_limit_per_user ? (
                  <div className="flex flex-wrap gap-1.5 pt-1 border-t border-line/60">
                    {limits.userPermissions.min_data_limit_per_user ? (
                      <Badge variant="info" size="xs">
                        {t('admin.panelLimits.minUser')}{' '}
                        {formatBytes(limits.userPermissions.min_data_limit_per_user)}
                      </Badge>
                    ) : null}
                    {limits.userPermissions.max_data_limit_per_user ? (
                      <Badge variant="warning" size="xs">
                        {t('admin.panelLimits.maxUser')}{' '}
                        {formatBytes(limits.userPermissions.max_data_limit_per_user)}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
              </Card>
            )}

            {/* Live System & Node Telemetry (Rebecca v0.3.0 /api/system + /api/nodes) */}
            {telemetry &&
              (telemetry.system ||
                telemetry.nodes.length > 0 ||
                telemetry.accountNodes.length > 0) && (
                <Card subCard padding="md" className="space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="text-xs font-semibold text-ink flex items-center gap-1.5">
                      <Activity className="w-3.5 h-3.5 text-brand-fg" />
                      <span>{t('admin.panelLimits.liveSystemNodeTelemetry')}</span>
                    </div>
                    {telemetry.system && (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {telemetry.system.version && (
                          <Badge variant="neutral" size="xs">
                            <bdi dir="ltr">{telemetry.system.version}</bdi>
                          </Badge>
                        )}
                        <Badge
                          variant={telemetry.system.xray_running ? 'success' : 'error'}
                          size="xs"
                          dot
                        >
                          <bdi dir="ltr">
                            Xray{' '}
                            {telemetry.system.xray_version ||
                              (telemetry.system.xray_running ? 'OK' : 'DOWN')}
                          </bdi>
                        </Badge>
                      </div>
                    )}
                  </div>

                  {telemetry.system && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                      <div className="p-2.5 rounded-tile bg-surface border border-line space-y-1">
                        <div className="text-[10.5px] text-ink-muted flex items-center gap-1">
                          <Users className="w-3 h-3 text-ok-fg" />
                          <span>{t('admin.panelLimits.onlineUsers')}</span>
                        </div>
                        <div className="text-sm font-bold text-ok-fg tnum">
                          {formatNumber(telemetry.system.online_users)}
                          <span className="text-[10.5px] font-normal text-ink-muted ms-1">
                            / {formatNumber(telemetry.system.total_user)}
                          </span>
                        </div>
                      </div>

                      <div className="p-2.5 rounded-tile bg-surface border border-line space-y-1">
                        <div className="text-[10.5px] text-ink-muted flex items-center gap-1">
                          <Cpu className="w-3 h-3 text-brand-fg" />
                          <span>CPU</span>
                        </div>
                        <div className="text-sm font-bold text-ink tnum">
                          {formatDecimal(telemetry.system.cpu_usage, 1)}
                          {t('admin.panelLimits.label')}
                        </div>
                      </div>

                      <div className="p-2.5 rounded-tile bg-surface border border-line space-y-1">
                        <div className="text-[10.5px] text-ink-muted">RAM</div>
                        <div className="text-sm font-bold text-ink tnum">
                          {telemetry.system.memory
                            ? `${formatDecimal(telemetry.system.memory.percent, 1)}${t('admin.panelLimits.label')}`
                            : '—'}
                        </div>
                      </div>

                      <div className="p-2.5 rounded-tile bg-surface border border-line space-y-1">
                        <div className="text-[10.5px] text-ink-muted">
                          {t('admin.panelLimits.liveSpeed')}
                        </div>
                        <div className="text-[11px] font-semibold text-ink tnum">
                          <bdi>
                            ↓{' '}
                            {t('admin.panelLimits.s', {
                              v0: formatBytes(telemetry.system.total_outgoing_bandwidth_speed),
                            })}
                          </bdi>
                        </div>
                      </div>
                    </div>
                  )}

                  {telemetry.nodes.length > 0 && (
                    <div className="space-y-1.5 pt-1 border-t border-line/60">
                      <div className="text-[11px] font-semibold text-ink-soft flex items-center gap-1.5">
                        <Server className="w-3 h-3 text-brand-fg" />
                        <span>
                          {t('admin.panelLimits.nodes', {
                            v0: formatNumber(telemetry.nodes.length),
                          })}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {telemetry.nodes.map((node) => {
                          const ok =
                            node.status.toLowerCase() === 'connected' ||
                            node.status.toLowerCase() === 'online';
                          const hasHostMetrics =
                            node.cpu_usage_percent > 0 || node.memory_usage_percent > 0;
                          const totalTraffic = node.uplink + node.downlink;
                          return (
                            <div
                              key={node.id}
                              className="p-2.5 rounded-tile bg-surface border border-line flex items-center justify-between gap-2 text-[11px]"
                            >
                              <div className="min-w-0">
                                <div className="font-semibold text-ink truncate">
                                  <bdi>{node.name}</bdi>
                                </div>
                                <div className="text-[10px] text-ink-muted tnum">
                                  {hasHostMetrics ? (
                                    <>
                                      <bdi dir="ltr">
                                        CPU {formatDecimal(node.cpu_usage_percent, 0)}
                                        {t('admin.panelLimits.label')}
                                      </bdi>{' '}
                                      ·{' '}
                                      <bdi dir="ltr">
                                        RAM {formatDecimal(node.memory_usage_percent, 0)}
                                        {t('admin.panelLimits.label')}
                                      </bdi>
                                    </>
                                  ) : (
                                    <>
                                      {node.xray_version ? (
                                        <bdi dir="ltr">Xray {node.xray_version}</bdi>
                                      ) : (
                                        <span>{node.xray_status ?? node.status}</span>
                                      )}
                                      {totalTraffic > 0 ? (
                                        <>
                                          {' '}
                                          · <bdi>{formatBytes(totalTraffic)}</bdi>
                                        </>
                                      ) : null}
                                    </>
                                  )}
                                </div>
                              </div>
                              <Badge variant={ok ? 'success' : 'error'} size="xs" dot>
                                {node.status}
                              </Badge>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {telemetry.nodes.length === 0 && telemetry.accountNodes.length > 0 && (
                    <div className="space-y-1.5 pt-1 border-t border-line/60">
                      <div className="text-[11px] font-semibold text-ink-soft flex items-center gap-1.5">
                        <Server className="w-3 h-3 text-brand-fg" />
                        <span>{t('admin.panelLimits.accountNodeTraffic')}</span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                        {telemetry.accountNodes.map((n, idx) => (
                          <div
                            key={`${n.node_id ?? idx}`}
                            className="px-2.5 py-1.5 rounded-ctl bg-surface border border-line flex items-center justify-between gap-2 text-[11px] tnum"
                          >
                            <span className="truncate text-ink-soft">
                              <bdi>{n.node_name}</bdi>
                            </span>
                            <span className="font-semibold text-ink shrink-0">
                              <bdi>{formatBytes(n.used_traffic)}</bdi>
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </Card>
              )}

            {/* Per-Service Quota Cards */}
            {limits.serviceLimits.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-ink flex items-center gap-1.5 px-0.5">
                  <Layers className="w-3.5 h-3.5 text-brand-fg" />
                  <span>{t('admin.panelLimits.perServiceQuotas')}</span>
                  <Badge variant="neutral" size="xs">
                    {formatNumber(limits.serviceLimits.length)}
                  </Badge>
                </div>
                <div className="space-y-2">
                  {limits.serviceLimits.map((sl) => {
                    const svcTrafficPct =
                      sl.dataLimit && sl.dataLimit > 0
                        ? Math.min(100, Math.round((sl.usedTraffic / sl.dataLimit) * 100))
                        : null;
                    return (
                      <div
                        key={sl.serviceId}
                        className="p-3 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex items-center gap-1.5">
                            <span className="font-semibold text-ink truncate">
                              {sl.serviceName ||
                                t('admin.panelLimits.service', { v0: formatNumber(sl.serviceId) })}
                            </span>
                            <bdi
                              dir="ltr"
                              className="text-[10.5px] px-1.5 py-0.5 rounded bg-surface border border-line text-ink-muted font-mono shrink-0"
                            >
                              #{formatId(sl.serviceId)}
                            </bdi>
                          </div>

                          <div className="shrink-0 tnum">
                            {sl.usersLimit !== null ? (
                              <Badge variant="info" size="xs">
                                {t('admin.panelLimits.users2', {
                                  v0: formatNumber(sl.currentUsersCount),
                                  v1: formatNumber(sl.usersLimit),
                                })}
                              </Badge>
                            ) : (
                              <Badge variant="neutral" size="xs">
                                {t('admin.panelLimits.unlimitedUsers')}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted tnum">
                          <span>
                            {t('admin.panelLimits.used')}{' '}
                            <b className="text-ink-soft">{formatBytes(sl.usedTraffic)}</b>
                            {sl.dataLimit && sl.dataLimit > 0 ? (
                              <>
                                <span className="mx-1">{t('admin.panelLimits.label2')}</span>
                                <span>{formatBytes(sl.dataLimit)}</span>
                              </>
                            ) : (
                              <span className="mx-1 opacity-75">
                                {t('admin.panelLimits.unlimited2')}
                              </span>
                            )}
                          </span>
                          {svcTrafficPct !== null ? (
                            <span className="font-semibold text-ink-soft">
                              {formatNumber(svcTrafficPct)}
                              {t('admin.panelLimits.label')}
                            </span>
                          ) : null}
                        </div>

                        {svcTrafficPct !== null && (
                          <ProgressBar
                            value={svcTrafficPct}
                            tone={
                              svcTrafficPct > 85 ? 'danger' : svcTrafficPct > 65 ? 'warn' : 'brand'
                            }
                            size="sm"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
};
