import React, { useCallback, useEffect, useState } from 'react';
import {
  Shield,
  RefreshCw,
  AlertTriangle,
  HardDrive,
  Users,
  Layers,
  CheckCircle2,
} from 'lucide-react';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Card } from '@/shared/components/ui/Card.js';
import { ProgressBar } from '@/shared/components/ui/ProgressBar.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import type { PanelLimitsResponse, PanelSummary } from '@/shared/types/admin.js';

interface PanelLimitsModalProps {
  panel: PanelSummary | null;
  isOpen: boolean;
  onClose: () => void;
}

export const PanelLimitsModal: React.FC<PanelLimitsModalProps> = ({ panel, isOpen, onClose }) => {
  const { locale } = useLanguage();
  const { formatBytes, formatNumber, formatIsoDate } = useFormatters();
  const isFa = locale === 'fa';

  const [data, setData] = useState<PanelLimitsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadLimits = useCallback(
    async (panelId: string, forceRefresh = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.getAdminPanelLimits(panelId, forceRefresh);
        setData(res);
      } catch (err: unknown) {
        setError(
          err instanceof Error
            ? err.message
            : isFa
              ? 'دریافت محدودیت‌های پنل ناموفق بود'
              : 'Failed to load panel role limits'
        );
      } finally {
        setLoading(false);
      }
    },
    [isFa]
  );

  const panelId = panel?.id;
  useEffect(() => {
    if (isOpen && panelId) {
      void loadLimits(panelId, false);
    } else if (!isOpen) {
      setData(null);
      setError(null);
    }
  }, [isOpen, panelId, loadLimits]);

  if (!panel) return null;

  const limits = data?.limits;
  const trafficPct =
    limits && limits.dataLimit && limits.dataLimit > 0
      ? Math.min(100, Math.round((limits.usedTraffic / limits.dataLimit) * 100))
      : null;
  const usersPct =
    limits && limits.usersLimit && limits.usersLimit > 0
      ? Math.min(100, Math.round((limits.currentUsersCount / limits.usersLimit) * 100))
      : null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="lg"
      title={isFa ? `محدودیت نقش پنل — ${panel.name}` : `Panel Role & Quotas — ${panel.name}`}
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
            variant="secondary"
            loading={loading}
            onClick={() => void loadLimits(panel.id, true)}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>{isFa ? 'بروزرسانی زنده' : 'Refresh Live'}</span>
          </Button>
          <Button type="button" size="sm" variant="primary" onClick={onClose}>
            <span>{isFa ? 'بستن' : 'Close'}</span>
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {loading && !data ? (
          <div className="py-10 text-center text-xs text-ink-muted">
            {isFa
              ? 'در حال دریافت سهمیه و نقش از پنل Rebecca...'
              : 'Loading limits from Rebecca...'}
          </div>
        ) : error ? (
          <div className="p-3.5 rounded-tile border border-danger/30 bg-danger-soft text-xs text-danger-fg flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        ) : limits ? (
          <>
            {/* Admin Role & Status Header */}
            <Card subCard padding="md" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <bdi dir="ltr" className="font-mono text-sm font-bold text-ink">
                    {limits.username}
                  </bdi>
                  <Badge variant={limits.role === 'full_access' ? 'success' : 'info'} size="xs">
                    {limits.role === 'full_access'
                      ? isFa
                        ? 'دسترسی کامل (Full Access)'
                        : 'Full Access'
                      : limits.role}
                  </Badge>
                  <Badge variant={limits.status === 'active' ? 'success' : 'error'} size="xs">
                    {limits.status}
                  </Badge>
                </div>
                {limits.expire && limits.expire > 0 && (
                  <span className="text-[11px] text-ink-muted tnum">
                    {isFa ? 'انقضا:' : 'Expires:'}{' '}
                    {formatIsoDate(new Date(limits.expire * 1000).toISOString())}
                  </span>
                )}
              </div>

              {/* Global Traffic & Users Quotas */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div className="p-3 rounded-ctl bg-surface border border-line space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="inline-flex items-center gap-1 text-ink-muted">
                      <HardDrive className="w-3.5 h-3.5" />
                      <span>{isFa ? 'سقف ترافیک ادمین' : 'Traffic Quota'}</span>
                    </span>
                    <bdi dir="ltr" className="font-mono font-semibold text-ink tnum">
                      {formatBytes(limits.usedTraffic)} /{' '}
                      {limits.dataLimit && limits.dataLimit > 0
                        ? formatBytes(limits.dataLimit)
                        : isFa
                          ? 'نامحدود'
                          : 'Unlimited'}
                    </bdi>
                  </div>
                  {trafficPct !== null && (
                    <ProgressBar
                      value={trafficPct}
                      tone={trafficPct > 85 ? 'danger' : trafficPct > 65 ? 'warn' : 'ok'}
                      size="sm"
                    />
                  )}
                </div>

                <div className="p-3 rounded-ctl bg-surface border border-line space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="inline-flex items-center gap-1 text-ink-muted">
                      <Users className="w-3.5 h-3.5" />
                      <span>{isFa ? 'سقف کاربران' : 'Users Quota'}</span>
                    </span>
                    <bdi dir="ltr" className="font-mono font-semibold text-ink tnum">
                      {formatNumber(limits.currentUsersCount)} /{' '}
                      {limits.usersLimit !== null
                        ? formatNumber(limits.usersLimit)
                        : isFa
                          ? 'نامحدود'
                          : 'Unlimited'}
                    </bdi>
                  </div>
                  {usersPct !== null && (
                    <ProgressBar
                      value={usersPct}
                      tone={usersPct > 85 ? 'danger' : usersPct > 65 ? 'warn' : 'ok'}
                      size="sm"
                    />
                  )}
                </div>
              </div>
            </Card>

            {/* Compatibility Warnings */}
            {data && data.warnings.length > 0 && (
              <div className="p-3.5 rounded-tile border border-warn/40 bg-warn-soft/60 space-y-1.5 text-xs">
                <div className="font-semibold text-warn-fg flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>
                    {isFa
                      ? `هشدار ناسازگاری بسته‌ها با محدودیت پنل (${formatNumber(data.warnings.length)})`
                      : `Package Compatibility Warnings (${data.warnings.length})`}
                  </span>
                </div>
                <ul className="m-0 ps-4 space-y-1 text-[11px] text-ink-soft">
                  {data.warnings.map((w) => (
                    <li key={`${w.packageId}-${w.reason}`}>
                      <b>{w.packageName}</b>: <code dir="ltr">{w.reason}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* User Creation Permissions */}
            {limits.userPermissions && (
              <Card subCard padding="md" className="space-y-2">
                <div className="text-xs font-semibold text-ink flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-brand-fg" />
                  <span>{isFa ? 'دسترسی‌های ساخت و مدیریت کاربر' : 'User Permissions'}</span>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[11px]">
                  <Badge variant={limits.userPermissions.create ? 'success' : 'error'} size="xs">
                    {isFa ? 'ساخت کاربر' : 'Create'}
                  </Badge>
                  <Badge variant={limits.userPermissions.delete ? 'success' : 'error'} size="xs">
                    {isFa ? 'حذف کاربر' : 'Delete'}
                  </Badge>
                  <Badge
                    variant={limits.userPermissions.create_on_hold ? 'success' : 'neutral'}
                    size="xs"
                  >
                    {isFa ? 'شروع با اولین اتصال (On-Hold)' : 'On-Hold'}
                  </Badge>
                  <Badge
                    variant={limits.userPermissions.manage_ip_limit ? 'success' : 'neutral'}
                    size="xs"
                  >
                    {isFa ? 'محدودیت IP' : 'IP Limit'}
                    {limits.userPermissions.max_ip_limit_per_user
                      ? ` (≤${limits.userPermissions.max_ip_limit_per_user})`
                      : ''}
                  </Badge>
                  {limits.userPermissions.max_data_limit_per_user ? (
                    <Badge variant="warning" size="xs">
                      {isFa ? 'حداکثر حجم هر کاربر:' : 'Max/user:'}{' '}
                      {formatBytes(limits.userPermissions.max_data_limit_per_user)}
                    </Badge>
                  ) : null}
                </div>
              </Card>
            )}

            {/* Per-Service Limits */}
            {limits.serviceLimits.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-ink flex items-center gap-1.5 px-0.5">
                  <Layers className="w-3.5 h-3.5 text-brand-fg" />
                  <span>{isFa ? 'سهمیه تفکیکی سرویس‌ها' : 'Per-Service Limits'}</span>
                </div>
                <div className="space-y-2">
                  {limits.serviceLimits.map((sl) => (
                    <div
                      key={sl.serviceId}
                      className="p-3 rounded-tile border border-line bg-surface-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-ink truncate">
                          {sl.serviceName || `Service #${sl.serviceId}`}{' '}
                          <span className="text-[11px] text-ink-muted font-mono">
                            (#{sl.serviceId})
                          </span>
                        </div>
                        <div className="text-[11px] text-ink-muted tnum">
                          {isFa ? 'مصرف:' : 'Used:'}{' '}
                          <bdi dir="ltr">{formatBytes(sl.usedTraffic)}</bdi>
                          {sl.dataLimit && sl.dataLimit > 0
                            ? ` / ${formatBytes(sl.dataLimit)}`
                            : ''}
                        </div>
                      </div>
                      <div className="text-end text-[11px] tnum shrink-0">
                        {sl.usersLimit !== null ? (
                          <Badge variant="info" size="xs">
                            {formatNumber(sl.currentUsersCount)} / {formatNumber(sl.usersLimit)}{' '}
                            {isFa ? 'کاربر' : 'users'}
                          </Badge>
                        ) : (
                          <Badge variant="neutral" size="xs">
                            {isFa ? 'کاربر نامحدود' : 'Unlimited users'}
                          </Badge>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
};
