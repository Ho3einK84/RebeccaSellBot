import React, { useState, useEffect, useMemo } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  ChevronDown,
  Layers,
  PackageCheck,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sliders,
  Star,
  Target,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Input } from '@/shared/components/ui/Input.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconButton } from '@/shared/components/ui/IconButton.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { ProgressBar } from '@/shared/components/ui/ProgressBar.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type {
  PanelServiceSummary,
  PanelSummary,
  RemotePanelServiceDto,
} from '@/shared/types/admin.js';
import type { AddPanelServicePayload, UpdatePanelServicePayload } from '@/shared/types/api.js';

interface ManageServicesModalProps {
  panel: PanelSummary | null;
  isOpen: boolean;
  onClose: () => void;
  onAddService: (panelId: string, payload: AddPanelServicePayload) => Promise<void>;
  onUpdateService?: (
    panelId: string,
    serviceId: number,
    payload: UpdatePanelServicePayload
  ) => Promise<void>;
  onSetDefaultService: (panelId: string, serviceId: number) => Promise<void>;
  onSetCustomTarget: (panelId: string, serviceId: number) => Promise<void>;
  onDeleteService: (panelId: string, serviceId: number) => Promise<void>;
  onSyncServices?: (panelId: string) => Promise<void>;
  isSyncingServices?: boolean;
  loading: boolean;
}

export const ManageServicesModal: React.FC<ManageServicesModalProps> = ({
  panel,
  isOpen,
  onClose,
  onAddService,
  onUpdateService,
  onSetDefaultService,
  onSetCustomTarget,
  onDeleteService,
  onSyncServices,
  isSyncingServices = false,
  loading,
}) => {
  const { t } = useLanguage();
  const { formatNumber } = useFormatters();
  const panelId = panel?.id ?? '';

  const { data: remoteServicesData } = useQuery({
    queryKey: queryKeys.panelRemoteServices(panelId),
    queryFn: () => api.getAdminPanelRemoteServices(panelId, false),
    enabled: isOpen && Boolean(panelId) && panel?.enabled === true,
    staleTime: 30_000,
    retry: false,
  });

  const remoteServiceMap = useMemo(() => {
    const map = new Map<number, RemotePanelServiceDto>();
    for (const svc of remoteServicesData?.services ?? []) {
      map.set(svc.id, svc);
    }
    return map;
  }, [remoteServicesData?.services]);

  const [newServiceId, setNewServiceId] = useState('');
  const [newServiceName, setNewServiceName] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [editingServiceId, setEditingServiceId] = useState<number | null>(null);
  const [editMaxConfigs, setEditMaxConfigs] = useState('');
  const [editStock, setEditStock] = useState('');
  const [editDaily, setEditDaily] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setNewServiceId('');
    setNewServiceName('');
    setConfirmDeleteId(null);
    setEditingServiceId(null);
    setEditMaxConfigs('');
    setEditStock('');
    setEditDaily('');
    setError(null);
  }, [isOpen, panel?.id]);

  if (!panel) return null;

  const parseOptionalLimit = (raw: string): { ok: true; value: number | null } | { ok: false } => {
    const normalized = normalizeInputDigits(raw).trim();
    if (!normalized) return { ok: true, value: null };
    if (!/^\d+$/u.test(normalized)) return { ok: false };
    const n = Number(normalized);
    if (!Number.isSafeInteger(n) || n < 0 || n > 2_147_483_647) return { ok: false };
    return { ok: true, value: n };
  };

  const startEditLimits = (service: PanelServiceSummary) => {
    if (editingServiceId === service.serviceId) {
      setEditingServiceId(null);
      return;
    }
    setEditingServiceId(service.serviceId);
    setEditMaxConfigs(service.maxConfigs != null ? String(service.maxConfigs) : '');
    setEditStock(service.stockRemaining != null ? String(service.stockRemaining) : '');
    setEditDaily(service.dailyCreateLimit != null ? String(service.dailyCreateLimit) : '');
    setError(null);
  };

  const handleToggleServiceEnabled = async (service: PanelServiceSummary) => {
    if (!onUpdateService) return;
    setError(null);
    try {
      await onUpdateService(panel.id, service.serviceId, { enabled: service.enabled === false });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('admin.notifications.saveFailed'));
    }
  };

  const handleSaveServiceLimits = async (serviceId: number) => {
    if (!onUpdateService) return;
    setError(null);
    const parsedMax = parseOptionalLimit(editMaxConfigs);
    const parsedStock = parseOptionalLimit(editStock);
    const parsedDaily = parseOptionalLimit(editDaily);
    if (!parsedMax.ok || !parsedStock.ok || !parsedDaily.ok) {
      setError(t('admin.panels.validationLimitInvalid'));
      return;
    }
    try {
      await onUpdateService(panel.id, serviceId, {
        maxConfigs: parsedMax.value,
        stockRemaining: parsedStock.value,
        dailyCreateLimit: parsedDaily.value,
      });
      setEditingServiceId(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('admin.notifications.saveFailed'));
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const parsedId = Number(normalizeInputDigits(newServiceId));
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      setError(t('admin.panels.validationServiceId'));
      return;
    }

    const trimmedName = newServiceName.trim();
    if (!trimmedName) {
      setError(t('admin.panels.validationServiceName'));
      return;
    }

    try {
      await onAddService(panel.id, { serviceId: parsedId, name: trimmedName });
      setNewServiceId('');
      setNewServiceName('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('admin.notifications.saveFailed'));
    }
  };

  const handleDelete = async (serviceId: number) => {
    setError(null);
    try {
      await onDeleteService(panel.id, serviceId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('admin.notifications.saveFailed'));
    }
  };

  const handleSetDefault = async (serviceId: number) => {
    setError(null);
    try {
      await onSetDefaultService(panel.id, serviceId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('admin.notifications.saveFailed'));
    }
  };

  const handleSetCustomTarget = async (serviceId: number) => {
    setError(null);
    try {
      await onSetCustomTarget(panel.id, serviceId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('admin.notifications.saveFailed'));
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('admin.panels.manageServicesTitle')}
      subtitle={panel.name}
      icon={
        <IconTile tone="brand" size="sm">
          <Layers />
        </IconTile>
      }
      maxWidth="lg"
      footer={
        <div className="flex items-center justify-end">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            {t('common.close')}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {error && <AlertBanner tone="danger">{error}</AlertBanner>}

        {/* Connected Services Section */}
        <div className="space-y-2.5 text-start">
          <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-ink-soft">
                {t('admin.panels.connectedServices')}
              </span>
              <span className="tnum inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-surface-2 border border-line px-2 text-[11px] font-semibold text-ink-muted">
                <bdi dir="ltr">{formatNumber(panel.services.length)}</bdi>
              </span>
            </div>
            {onSyncServices && panel.enabled && (
              <Button
                type="button"
                size="xs"
                variant="tonal"
                loading={isSyncingServices}
                disabled={loading || isSyncingServices}
                onClick={async () => {
                  setError(null);
                  try {
                    await onSyncServices(panel.id);
                  } catch (err: unknown) {
                    setError(
                      err instanceof Error ? err.message : t('admin.notifications.saveFailed')
                    );
                  }
                }}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{t('admin.panels.syncServicesBtn')}</span>
              </Button>
            )}
          </div>

          <div className="space-y-3">
            {panel.services.map((service) => {
              const svcEnabled = service.enabled !== false;
              const remoteMeta = remoteServiceMap.get(service.serviceId);
              const isEditingThis = editingServiceId === service.serviceId;
              const usedCount = (service.activeConfigsCount ?? 0) + (service.reservedCount ?? 0);
              const capacityPct =
                service.maxConfigs != null && service.maxConfigs > 0
                  ? Math.min(100, Math.round((usedCount / service.maxConfigs) * 100))
                  : service.maxConfigs === 0
                    ? 100
                    : null;
              const activeLimitsCount = [
                service.maxConfigs,
                service.stockRemaining,
                service.dailyCreateLimit,
              ].filter((v) => v != null).length;
              const hasAnyDraftLimit = Boolean(
                editMaxConfigs.trim() || editStock.trim() || editDaily.trim()
              );
              const isFull = svcEnabled && service.isAvailableForCreate === false;

              return (
                <div
                  key={service.serviceId}
                  className={`rounded-2xl border bg-surface shadow-[var(--shadow-xs)] overflow-hidden transition-colors ${
                    isFull ? 'border-danger/30' : isEditingThis ? 'border-brand/35' : 'border-line'
                  } ${!svcEnabled ? 'opacity-80' : ''}`}
                >
                  {/* Card Body */}
                  <div className="p-3.5 space-y-3">
                    {/* Row 1: Identity + Enable Switch */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0 flex-1">
                        <span className="w-8 h-8 rounded-xl border border-brand/20 bg-brand-soft/80 flex items-center justify-center tnum text-xs font-bold text-brand-fg shrink-0 mt-0.5">
                          <bdi dir="ltr">{formatNumber(service.serviceId)}</bdi>
                        </span>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="text-sm font-semibold text-ink leading-snug break-words">
                            {service.name}
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {!svcEnabled && (
                              <Badge variant="neutral" size="xs">
                                {t('admin.panels.servicePausedBadge')}
                              </Badge>
                            )}
                            {isFull && (
                              <Badge variant="error" size="xs">
                                {service.unavailableReason?.endsWith('out_of_stock')
                                  ? t('admin.panels.outOfStockBadge')
                                  : service.unavailableReason?.endsWith('daily_limit_reached')
                                    ? t('admin.panels.dailyLimitBadge')
                                    : t('admin.panels.capacityFullBadge')}
                              </Badge>
                            )}
                            {service.isDefault && (
                              <Badge variant="warning" size="xs">
                                <Star className="w-3 h-3 fill-current" />
                                <span>{t('admin.panels.defaultService')}</span>
                              </Badge>
                            )}
                            {service.isCustomTarget && (
                              <Badge variant="info" size="xs">
                                <Target className="w-3 h-3" />
                                <span>{t('admin.panels.customTargetBadge')}</span>
                              </Badge>
                            )}
                            {remoteMeta?.broken && (
                              <Badge variant="error" size="xs">
                                <AlertTriangle className="w-3 h-3" />
                                <span>{t('admin.panels.serviceBrokenBadge')}</span>
                              </Badge>
                            )}
                            {remoteMeta && !remoteMeta.broken && !remoteMeta.has_hosts && (
                              <Badge variant="warning" size="xs">
                                <AlertTriangle className="w-3 h-3" />
                                <span>{t('admin.panels.serviceNoHostsBadge')}</span>
                              </Badge>
                            )}
                            {remoteMeta && (
                              <span className="text-[10.5px] text-ink-muted tnum">
                                {t('admin.panels.remoteHostsUsersHint', {
                                  hosts: formatNumber(remoteMeta.host_count),
                                  users: formatNumber(remoteMeta.user_count),
                                })}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {onUpdateService && (
                        <Switch
                          checked={svcEnabled}
                          disabled={loading}
                          onChange={() => void handleToggleServiceEnabled(service)}
                          ariaLabel={t('admin.panels.serviceEnabledLabel')}
                          className="mt-0.5"
                        />
                      )}
                    </div>

                    {/* Row 2: Minimalist 3-Column Live Quota Telemetry */}
                    <div className="grid grid-cols-3 gap-2">
                      {/* Capacity */}
                      <div className="rounded-xl bg-surface-2/85 border border-line/70 px-2.5 py-2 space-y-1 min-w-0">
                        <div className="flex items-center gap-1 text-[10.5px] font-medium text-ink-muted">
                          <Users className="w-3 h-3 text-brand-fg shrink-0" />
                          <span className="truncate">{t('admin.panels.metricCapacityShort')}</span>
                        </div>
                        <div className="text-xs font-semibold text-ink tnum truncate">
                          {service.maxConfigs != null ? (
                            t('admin.panels.capacityUsageLabel', {
                              used: formatNumber(usedCount),
                              max: formatNumber(service.maxConfigs),
                            })
                          ) : (
                            <>
                              <span>{formatNumber(service.activeConfigsCount ?? 0)}</span>
                              <span className="text-[10px] font-normal text-ink-muted ms-1">
                                / ∞
                              </span>
                            </>
                          )}
                        </div>
                        {capacityPct !== null && (
                          <ProgressBar
                            value={capacityPct}
                            tone={
                              capacityPct >= 95 ? 'danger' : capacityPct >= 75 ? 'warn' : 'brand'
                            }
                            size="sm"
                          />
                        )}
                      </div>

                      {/* New Creation Quota / Stock */}
                      <div className="rounded-xl bg-surface-2/85 border border-line/70 px-2.5 py-2 space-y-1 min-w-0">
                        <div className="flex items-center gap-1 text-[10.5px] font-medium text-ink-muted">
                          <PackageCheck className="w-3 h-3 text-ok-fg shrink-0" />
                          <span className="truncate">{t('admin.panels.metricQuotaShort')}</span>
                        </div>
                        <div
                          className={`text-xs font-semibold tnum truncate ${
                            service.stockRemaining == null
                              ? 'text-ink-muted font-medium'
                              : service.stockRemaining <= 0
                                ? 'text-danger-fg'
                                : service.stockRemaining <= 5
                                  ? 'text-warn-fg'
                                  : 'text-ok-fg'
                          }`}
                        >
                          {service.stockRemaining != null
                            ? formatNumber(service.stockRemaining)
                            : t('admin.panels.unlimitedLabel')}
                        </div>
                      </div>

                      {/* Daily Creation Limit */}
                      <div className="rounded-xl bg-surface-2/85 border border-line/70 px-2.5 py-2 space-y-1 min-w-0">
                        <div className="flex items-center gap-1 text-[10.5px] font-medium text-ink-muted">
                          <CalendarClock className="w-3 h-3 text-info-fg shrink-0" />
                          <span className="truncate">{t('admin.panels.metricDailyShort')}</span>
                        </div>
                        <div
                          className={`text-xs font-semibold tnum truncate ${
                            service.dailyCreateLimit == null
                              ? 'text-ink-muted font-medium'
                              : (service.todayCreatedCount ?? 0) >= service.dailyCreateLimit
                                ? 'text-danger-fg'
                                : 'text-info-fg'
                          }`}
                        >
                          {service.dailyCreateLimit != null
                            ? t('admin.panels.capacityUsageLabel', {
                                used: formatNumber(service.todayCreatedCount ?? 0),
                                max: formatNumber(service.dailyCreateLimit),
                              })
                            : formatNumber(service.todayCreatedCount ?? 0)}
                        </div>
                      </div>
                    </div>

                    {/* Row 3: Calm Minimalist Action Row */}
                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-line/65 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {onUpdateService && (
                          <Button
                            type="button"
                            size="xs"
                            variant={isEditingThis ? 'tonal' : 'secondary'}
                            onClick={() => startEditLimits(service)}
                            disabled={loading}
                            title={t('admin.panels.serviceEditLimitsBtn')}
                          >
                            <Sliders className="w-3.5 h-3.5" />
                            <span>{t('admin.panels.serviceEditLimitsBtn')}</span>
                            {activeLimitsCount > 0 && (
                              <span className="tnum inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-brand text-brand-ink px-1 text-[10px] font-bold leading-none">
                                {formatNumber(activeLimitsCount)}
                              </span>
                            )}
                            <ChevronDown
                              className={`w-3.5 h-3.5 opacity-70 transition-transform duration-200 ${
                                isEditingThis ? 'rotate-180' : ''
                              }`}
                            />
                          </Button>
                        )}

                        {!service.isDefault && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => void handleSetDefault(service.serviceId)}
                            disabled={loading}
                            title={t('admin.panels.makeDefaultServiceBtn')}
                          >
                            <Star className="w-3 h-3 text-warn-fg" />
                            <span>{t('admin.panels.makeDefaultServiceBtn')}</span>
                          </Button>
                        )}

                        {!service.isCustomTarget && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => void handleSetCustomTarget(service.serviceId)}
                            disabled={loading}
                            title={t('admin.panels.setCustomTargetBtn')}
                          >
                            <Target className="w-3 h-3 text-info-fg" />
                            <span>{t('admin.panels.setCustomTargetBtn')}</span>
                          </Button>
                        )}
                      </div>

                      {!service.isDefault &&
                        panel.services.length > 1 &&
                        (confirmDeleteId === service.serviceId ? (
                          <div className="flex items-center gap-1.5 ms-auto">
                            <Button
                              type="button"
                              size="xs"
                              variant="danger"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                void handleDelete(service.serviceId);
                              }}
                              disabled={loading}
                            >
                              <span>{t('common.confirm')}</span>
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              onClick={() => setConfirmDeleteId(null)}
                              disabled={loading}
                            >
                              <span>{t('common.cancel')}</span>
                            </Button>
                          </div>
                        ) : (
                          <IconButton
                            size="xs"
                            tone="danger"
                            label={t('common.delete')}
                            onClick={() => setConfirmDeleteId(service.serviceId)}
                            disabled={loading}
                            className="ms-auto"
                          >
                            <Trash2 />
                          </IconButton>
                        ))}
                    </div>
                  </div>

                  {/* Upgraded Inline Limits Editor Drawer */}
                  {isEditingThis && onUpdateService && (
                    <div className="border-t border-line/80 bg-surface-2/65 p-3.5 space-y-3 text-start anim-rise">
                      <div className="flex items-start justify-between gap-2">
                        <div className="space-y-0.5 min-w-0">
                          <div className="text-xs font-semibold text-ink">
                            {t('admin.panels.capacitySectionTitle')}
                          </div>
                          <p className="text-[11px] text-ink-muted m-0 leading-relaxed">
                            {t('admin.panels.capacitySectionHint')}
                          </p>
                        </div>

                        {hasAnyDraftLimit && (
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() => {
                              setEditMaxConfigs('');
                              setEditStock('');
                              setEditDaily('');
                            }}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-muted hover:text-brand-fg px-2 py-1 rounded-full hover:bg-surface cursor-pointer transition-colors shrink-0 rs-focus"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>{t('admin.panels.resetAllLimitsBtn')}</span>
                          </button>
                        )}
                      </div>

                      {/* 3 Clean Inset Limit Controls */}
                      <div className="space-y-2.5">
                        {/* 1. Max Total Configs */}
                        <div className="rounded-xl bg-surface border border-line/80 p-3 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={`svc-max-${service.serviceId}`}
                              className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink"
                            >
                              <Users className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                              <span>{t('admin.panels.maxConfigsField')}</span>
                            </label>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {editMaxConfigs.trim() !== '' &&
                                Number(editMaxConfigs) <= (service.activeConfigsCount ?? 0) && (
                                  <Badge variant="warning" size="xs">
                                    {t('admin.panels.capacityFullBadge')}
                                  </Badge>
                                )}
                              {service.activeConfigsCount !== undefined && (
                                <span className="text-[11px] font-medium text-ink-muted tnum bg-surface-2 px-2 py-0.5 rounded-full">
                                  {t('admin.panels.currentCountInline', {
                                    count: formatNumber(service.activeConfigsCount),
                                  })}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="relative">
                            <Input
                              id={`svc-max-${service.serviceId}`}
                              type="text"
                              inputMode="numeric"
                              dir="ltr"
                              className="tnum h-10 pe-9"
                              value={editMaxConfigs}
                              onChange={(e) =>
                                setEditMaxConfigs(
                                  normalizeInputDigits(e.target.value).replace(/[^0-9]/g, '')
                                )
                              }
                              placeholder={t('admin.panels.unlimitedPlaceholder')}
                              disabled={loading}
                            />
                            {editMaxConfigs && (
                              <button
                                type="button"
                                aria-label={t('admin.panels.clearFieldAria')}
                                onClick={() => setEditMaxConfigs('')}
                                disabled={loading}
                                className="absolute end-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-2 cursor-pointer rs-focus"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                          <p className="text-[11px] text-ink-muted m-0 leading-snug">
                            {t('admin.panels.maxConfigsHint')}
                          </p>
                        </div>

                        {/* 2. New Creation Quota / Stock Remaining */}
                        <div className="rounded-xl bg-surface border border-line/80 p-3 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={`svc-stock-${service.serviceId}`}
                              className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink"
                            >
                              <PackageCheck className="w-3.5 h-3.5 text-ok-fg shrink-0" />
                              <span>{t('admin.panels.stockRemainingField')}</span>
                            </label>
                            {editStock.trim() === '0' ? (
                              <Badge variant="error" size="xs">
                                {t('admin.panels.stopOnZeroBadge')}
                              </Badge>
                            ) : !editStock.trim() ? (
                              <span className="text-[11px] font-medium text-ink-muted bg-surface-2 px-2 py-0.5 rounded-full">
                                {t('admin.panels.unlimitedLabel')}
                              </span>
                            ) : null}
                          </div>
                          <div className="relative">
                            <Input
                              id={`svc-stock-${service.serviceId}`}
                              type="text"
                              inputMode="numeric"
                              dir="ltr"
                              className="tnum h-10 pe-9"
                              value={editStock}
                              onChange={(e) =>
                                setEditStock(
                                  normalizeInputDigits(e.target.value).replace(/[^0-9]/g, '')
                                )
                              }
                              placeholder={t('admin.panels.zeroStopsPlaceholder')}
                              disabled={loading}
                            />
                            {editStock && (
                              <button
                                type="button"
                                aria-label={t('admin.panels.clearFieldAria')}
                                onClick={() => setEditStock('')}
                                disabled={loading}
                                className="absolute end-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-2 cursor-pointer rs-focus"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                          <p className="text-[11px] text-ink-muted m-0 leading-snug">
                            {t('admin.panels.stockRemainingHint')}
                          </p>
                        </div>

                        {/* 3. Daily Creation Limit */}
                        <div className="rounded-xl bg-surface border border-line/80 p-3 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={`svc-daily-${service.serviceId}`}
                              className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink"
                            >
                              <CalendarClock className="w-3.5 h-3.5 text-info-fg shrink-0" />
                              <span>{t('admin.panels.dailyCreateLimitField')}</span>
                            </label>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {editDaily.trim() === '0' && (
                                <Badge variant="error" size="xs">
                                  {t('admin.panels.stopOnZeroBadge')}
                                </Badge>
                              )}
                              {service.todayCreatedCount !== undefined && (
                                <span className="text-[11px] font-medium text-ink-muted tnum bg-surface-2 px-2 py-0.5 rounded-full">
                                  {t('admin.panels.todayCountInline', {
                                    count: formatNumber(service.todayCreatedCount),
                                  })}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="relative">
                            <Input
                              id={`svc-daily-${service.serviceId}`}
                              type="text"
                              inputMode="numeric"
                              dir="ltr"
                              className="tnum h-10 pe-9"
                              value={editDaily}
                              onChange={(e) =>
                                setEditDaily(
                                  normalizeInputDigits(e.target.value).replace(/[^0-9]/g, '')
                                )
                              }
                              placeholder={t('admin.panels.zeroStopsPlaceholder')}
                              disabled={loading}
                            />
                            {editDaily && (
                              <button
                                type="button"
                                aria-label={t('admin.panels.clearFieldAria')}
                                onClick={() => setEditDaily('')}
                                disabled={loading}
                                className="absolute end-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-2 cursor-pointer rs-focus"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                          <p className="text-[11px] text-ink-muted m-0 leading-snug">
                            {t('admin.panels.dailyCreateLimitHint')}
                          </p>
                        </div>
                      </div>

                      {/* Editor Footer */}
                      <div className="flex items-center justify-end gap-2 pt-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => setEditingServiceId(null)}
                          disabled={loading}
                        >
                          {t('common.cancel')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          loading={loading}
                          onClick={() => void handleSaveServiceLimits(service.serviceId)}
                        >
                          <Save className="w-3.5 h-3.5" />
                          <span>{t('admin.panels.serviceSaveLimitsBtn')}</span>
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Add New Service Form — Spacious Minimalist Card */}
        <form
          onSubmit={(e) => void handleAdd(e)}
          className="rounded-2xl border border-line bg-surface p-3.5 shadow-[var(--shadow-xs)] space-y-3"
        >
          <div className="flex items-center gap-2">
            <span className="w-6 h-6 rounded-lg bg-brand-soft text-brand-fg inline-flex items-center justify-center shrink-0">
              <Plus className="w-3.5 h-3.5" />
            </span>
            <span className="text-xs font-semibold text-ink">
              {t('admin.panels.addServiceTitle')}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2.5">
            <div className="space-y-1 text-start col-span-1">
              <label className="block text-[11px] font-medium text-ink-muted">
                {t('admin.panels.serviceIdLabel')} <span className="text-danger-fg">*</span>
              </label>
              <Input
                type="text"
                inputMode="numeric"
                value={newServiceId}
                onChange={(e) =>
                  setNewServiceId(normalizeInputDigits(e.target.value).replace(/[^0-9]/g, ''))
                }
                placeholder="2"
                dir="ltr"
                className="tnum h-10"
                disabled={loading}
              />
            </div>

            <div className="space-y-1 text-start col-span-2">
              <label className="block text-[11px] font-medium text-ink-muted">
                {t('admin.panels.serviceNameShortLabel')} <span className="text-danger-fg">*</span>
              </label>
              <Input
                value={newServiceName}
                onChange={(e) => setNewServiceName(e.target.value)}
                placeholder={t('admin.panels.newServiceNamePlaceholder')}
                className="h-10"
                disabled={loading}
                maxLength={80}
              />
            </div>
          </div>

          <div className="flex justify-end">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={loading}
              className="w-full sm:w-auto"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('admin.panels.addServiceBtn')}</span>
            </Button>
          </div>
        </form>
      </div>
    </Modal>
  );
};
