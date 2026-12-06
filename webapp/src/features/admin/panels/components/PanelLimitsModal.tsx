import React from 'react';
import {
  Shield,
  RefreshCw,
  HardDrive,
  Users,
  Layers,
  CheckCircle2,
  XCircle,
  Clock,
  Infinity as InfinityIcon,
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
  isFa: boolean
): { label: string; variant: 'success' | 'info' | 'neutral' } {
  const r = role.toLowerCase();
  if (r === 'full_access' || r === 'sudo' || r === 'owner' || r === 'superadmin') {
    return { label: isFa ? 'دسترسی کامل' : 'Full Access', variant: 'success' };
  }
  if (r === 'reseller' || r === 'standard' || r === 'limited') {
    return { label: isFa ? 'فروشنده' : 'Reseller', variant: 'info' };
  }
  if (r === 'readonly' || r === 'viewer') {
    return { label: isFa ? 'فقط مشاهده' : 'Read Only', variant: 'neutral' };
  }
  return { label: role, variant: 'info' };
}

function localizeAdminStatus(
  status: string,
  isFa: boolean
): { label: string; variant: 'success' | 'warning' | 'error' | 'neutral' } {
  const s = status.toLowerCase();
  if (s === 'active') return { label: isFa ? 'فعال' : 'Active', variant: 'success' };
  if (s === 'disabled') return { label: isFa ? 'غیرفعال' : 'Disabled', variant: 'error' };
  if (s === 'expired') return { label: isFa ? 'منقضی' : 'Expired', variant: 'error' };
  if (s === 'limited') return { label: isFa ? 'محدودشده' : 'Limited', variant: 'warning' };
  return { label: status, variant: 'neutral' };
}

function localizeTrafficBasis(basis: string | null | undefined, isFa: boolean): string | null {
  if (!basis) return null;
  const b = basis.toLowerCase();
  if (b === 'used_traffic') return isFa ? 'مبنای محاسبه: ترافیک مصرفی' : 'Basis: Used Traffic';
  if (b === 'created_traffic')
    return isFa ? 'مبنای محاسبه: حجم تخصیصی' : 'Basis: Allocated Traffic';
  return isFa ? `مبنای محاسبه: ${basis}` : `Basis: ${basis}`;
}

function localizeWarningReason(
  reason: string,
  isFa: boolean,
  formatNumber: (n: number) => string,
  formatDecimal: (n: number, d?: number) => string
): string {
  if (reason.startsWith('service_not_allowed:')) {
    const sid = Number(reason.split(':')[1]);
    return isFa
      ? `سرویس #${Number.isFinite(sid) ? formatNumber(sid) : reason.split(':')[1]} در لیست سرویس‌های مجاز این ادمین نیست.`
      : `Service #${reason.split(':')[1]} is not in this admin's allowed services.`;
  }
  if (reason.startsWith('exceeds_max_per_user_gb:')) {
    const gb = Number(reason.split(':')[1]);
    const gbText = Number.isFinite(gb) ? formatDecimal(gb, 1) : reason.split(':')[1];
    return isFa
      ? `حجم بسته از سقف مجاز هر کاربر (${gbText} گیگابایت) بیشتر است.`
      : `Package exceeds max traffic per user (${gbText} GB).`;
  }
  if (reason.startsWith('below_min_per_user_gb:')) {
    const gb = Number(reason.split(':')[1]);
    const gbText = Number.isFinite(gb) ? formatDecimal(gb, 1) : reason.split(':')[1];
    return isFa
      ? `حجم بسته از حداقل مجاز هر کاربر (${gbText} گیگابایت) کمتر است.`
      : `Package is below min traffic per user (${gbText} GB).`;
  }
  if (reason === 'unlimited_data_not_allowed') {
    return isFa
      ? 'این ادمین اجازه ساخت سرویس با حجم نامحدود را ندارد.'
      : 'This admin is not allowed to create unlimited-data configs.';
  }
  if (reason === 'on_hold_not_allowed') {
    return isFa
      ? 'این ادمین اجازه ساخت سرویس «شروع با اولین اتصال» را ندارد.'
      : 'This admin is not allowed to create On-Hold configs.';
  }
  if (reason === 'create_not_allowed') {
    return isFa
      ? 'دسترسی ساخت کاربر برای این ادمین پنل غیرفعال است.'
      : 'User creation permission is disabled for this panel admin.';
  }
  if (reason === 'admin_expired') {
    return isFa ? 'اکانت ادمین این پنل منقضی شده است.' : 'This panel admin account has expired.';
  }
  if (reason.startsWith('admin_status:')) {
    const st = localizeAdminStatus(reason.split(':')[1] ?? '', isFa).label;
    return isFa ? `وضعیت اکانت ادمین پنل «${st}» است.` : `Panel admin status is "${st}".`;
  }
  return reason;
}

export const PanelLimitsModal: React.FC<PanelLimitsModalProps> = ({ panel, isOpen, onClose }) => {
  const { locale } = useLanguage();
  const { formatBytes, formatNumber, formatDecimal, formatId, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';
  const panelId = panel?.id ?? '';

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: queryKeys.panelLimits(panelId),
    queryFn: () => api.getAdminPanelLimits(panelId, false),
    enabled: isOpen && Boolean(panelId),
    staleTime: 30_000,
  });

  const handleForceRefresh = async () => {
    if (!panelId) return;
    await queryClient
      .fetchQuery({
        queryKey: queryKeys.panelLimits(panelId),
        queryFn: () => api.getAdminPanelLimits(panelId, true),
      })
      .catch(() => undefined);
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

  const roleMeta = limits ? localizeRole(limits.role, isFa) : null;
  const statusMeta = limits ? localizeAdminStatus(limits.status, isFa) : null;
  const basisLabel = limits ? localizeTrafficBasis(limits.trafficBasis, isFa) : null;

  const permItems = limits?.userPermissions
    ? [
        {
          key: 'create',
          label: isFa ? 'ساخت کاربر' : 'Create User',
          allowed: limits.userPermissions.create,
        },
        {
          key: 'delete',
          label: isFa ? 'حذف کاربر' : 'Delete User',
          allowed: limits.userPermissions.delete,
        },
        {
          key: 'on_hold',
          label: isFa ? 'شروع با اولین اتصال' : 'On-Hold Activation',
          allowed: limits.userPermissions.create_on_hold,
        },
        {
          key: 'ip',
          label:
            limits.userPermissions.manage_ip_limit && limits.userPermissions.max_ip_limit_per_user
              ? isFa
                ? `محدودیت IP (حداکثر ${formatNumber(limits.userPermissions.max_ip_limit_per_user)})`
                : `IP Limit (max ${formatNumber(limits.userPermissions.max_ip_limit_per_user)})`
              : isFa
                ? 'محدودیت IP'
                : 'IP Limit',
          allowed: limits.userPermissions.manage_ip_limit,
        },
        {
          key: 'reset',
          label: isFa ? 'ریست ترافیک' : 'Reset Usage',
          allowed: limits.userPermissions.reset_usage,
        },
        {
          key: 'revoke',
          label: isFa ? 'تغییر لینک اشتراک' : 'Revoke Link',
          allowed: limits.userPermissions.revoke,
        },
        {
          key: 'unlim_data',
          label: isFa ? 'حجم نامحدود' : 'Unlimited Data',
          allowed: limits.userPermissions.allow_unlimited_data,
        },
        {
          key: 'unlim_exp',
          label: isFa ? 'زمان نامحدود' : 'Unlimited Expiry',
          allowed: limits.userPermissions.allow_unlimited_expire,
        },
      ]
    : [];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="lg"
      title={isFa ? `محدودیت نقش پنل — ${panel.name}` : `Panel Role & Quotas — ${panel.name}`}
      subtitle={
        limits?.fetchedAt
          ? `${isFa ? 'بروزرسانی:' : 'Synced:'} ${formatIsoDate(limits.fetchedAt)}`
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
            loading={isFetching}
            onClick={() => void handleForceRefresh()}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{isFa ? 'بروزرسانی زنده' : 'Refresh Live'}</span>
          </Button>
          <Button type="button" size="sm" variant="secondary" onClick={onClose}>
            <span>{isFa ? 'بستن' : 'Close'}</span>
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
                <span>{isFa ? 'تلاش مجدد' : 'Retry'}</span>
              </Button>
            }
          >
            {error instanceof Error
              ? error.message
              : isFa
                ? 'دریافت محدودیت‌های پنل ناموفق بود'
                : 'Failed to load panel role limits'}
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
                      {isFa ? 'انقضا:' : 'Expires:'}{' '}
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
                      <span>{isFa ? 'سقف ترافیک ادمین' : 'Traffic Quota'}</span>
                    </span>
                    {trafficPct === null ? (
                      <Badge variant="success" size="xs">
                        <InfinityIcon className="w-3 h-3" />
                        <span>{isFa ? 'نامحدود' : 'Unlimited'}</span>
                      </Badge>
                    ) : (
                      <span className="text-[11px] font-semibold tnum text-ink-muted">
                        {formatNumber(trafficPct)}
                        {isFa ? '٪' : '%'}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold text-ink tnum">
                    <span>{formatBytes(limits.usedTraffic)}</span>
                    <span className="text-xs font-normal text-ink-muted mx-1">
                      {isFa ? 'از' : '/'}
                    </span>
                    <span className="text-xs font-semibold text-ink-soft">
                      {limits.dataLimit && limits.dataLimit > 0
                        ? formatBytes(limits.dataLimit)
                        : isFa
                          ? 'نامحدود'
                          : 'Unlimited'}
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
                      {isFa ? 'باقی‌مانده:' : 'Remaining:'}{' '}
                      <b className="text-ink-soft">{formatBytes(limits.remainingData)}</b>
                    </div>
                  ) : null}
                </div>

                {/* Users Quota */}
                <div className="p-3 rounded-tile bg-surface border border-line space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 text-ink-muted">
                      <Users className="w-3.5 h-3.5 text-info-fg" />
                      <span>{isFa ? 'سقف کاربران' : 'Users Quota'}</span>
                    </span>
                    {usersPct === null ? (
                      <Badge variant="success" size="xs">
                        <InfinityIcon className="w-3 h-3" />
                        <span>{isFa ? 'نامحدود' : 'Unlimited'}</span>
                      </Badge>
                    ) : (
                      <span className="text-[11px] font-semibold tnum text-ink-muted">
                        {formatNumber(usersPct)}
                        {isFa ? '٪' : '%'}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold text-ink tnum">
                    <span>{formatNumber(limits.currentUsersCount)}</span>
                    <span className="text-xs font-normal text-ink-muted mx-1">
                      {isFa ? 'از' : '/'}
                    </span>
                    <span className="text-xs font-semibold text-ink-soft">
                      {limits.usersLimit !== null
                        ? `${formatNumber(limits.usersLimit)} ${isFa ? 'کاربر' : 'users'}`
                        : isFa
                          ? 'نامحدود'
                          : 'Unlimited'}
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
                      {isFa ? 'ظرفیت باقی‌مانده:' : 'Remaining slots:'}{' '}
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
                    {isFa
                      ? `هشدار ناسازگاری با محدودیت پنل (${formatNumber(data.warnings.length)} مورد)`
                      : `Panel Compatibility Warnings (${formatNumber(data.warnings.length)})`}
                  </div>
                  <ul className="m-0 ps-4 space-y-1 text-[11px] list-disc">
                    {data.warnings.map((w) => (
                      <li key={`${w.packageId}-${w.reason}`}>
                        <b>{w.packageName}:</b>{' '}
                        {localizeWarningReason(w.reason, isFa, formatNumber, formatDecimal)}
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
                  <span>{isFa ? 'دسترسی‌های ساخت و مدیریت کاربر' : 'User Permissions'}</span>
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
                        {isFa ? 'حداقل حجم هر کاربر:' : 'Min/user:'}{' '}
                        {formatBytes(limits.userPermissions.min_data_limit_per_user)}
                      </Badge>
                    ) : null}
                    {limits.userPermissions.max_data_limit_per_user ? (
                      <Badge variant="warning" size="xs">
                        {isFa ? 'حداکثر حجم هر کاربر:' : 'Max/user:'}{' '}
                        {formatBytes(limits.userPermissions.max_data_limit_per_user)}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}
              </Card>
            )}

            {/* Per-Service Quota Cards */}
            {limits.serviceLimits.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-ink flex items-center gap-1.5 px-0.5">
                  <Layers className="w-3.5 h-3.5 text-brand-fg" />
                  <span>{isFa ? 'سهمیه تفکیکی سرویس‌ها' : 'Per-Service Quotas'}</span>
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
                                (isFa
                                  ? `سرویس ${formatNumber(sl.serviceId)}`
                                  : `Service #${sl.serviceId}`)}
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
                                {isFa
                                  ? `${formatNumber(sl.currentUsersCount)} از ${formatNumber(sl.usersLimit)} کاربر`
                                  : `${formatNumber(sl.currentUsersCount)} / ${formatNumber(sl.usersLimit)} users`}
                              </Badge>
                            ) : (
                              <Badge variant="neutral" size="xs">
                                {isFa ? 'کاربر نامحدود' : 'Unlimited users'}
                              </Badge>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted tnum">
                          <span>
                            {isFa ? 'مصرف:' : 'Used:'}{' '}
                            <b className="text-ink-soft">{formatBytes(sl.usedTraffic)}</b>
                            {sl.dataLimit && sl.dataLimit > 0 ? (
                              <>
                                <span className="mx-1">{isFa ? 'از' : '/'}</span>
                                <span>{formatBytes(sl.dataLimit)}</span>
                              </>
                            ) : (
                              <span className="mx-1 opacity-75">
                                {isFa ? '(سقف نامحدود)' : '(unlimited)'}
                              </span>
                            )}
                          </span>
                          {svcTrafficPct !== null ? (
                            <span className="font-semibold text-ink-soft">
                              {formatNumber(svcTrafficPct)}
                              {isFa ? '٪' : '%'}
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
