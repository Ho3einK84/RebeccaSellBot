import React, { useState, useEffect, useRef } from 'react';
import {
  Copy,
  Check,
  QrCode,
  Power,
  RefreshCw,
  Send,
  Trash2,
  AlertTriangle,
  ShieldAlert,
  RotateCcw,
  Activity,
  Server,
  Tag,
  Save,
  Download,
  Wifi,
  ChevronDown,
  ChevronUp,
  Link2,
  Zap,
  Plus,
  CalendarPlus,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { Skeleton } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api, ApiClientError } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { useUserConfigUsage } from '../hooks/useUserPortalData.js';
import type {
  CustomVolumeSettings,
  UserAddonOptionsResponse,
  UserConfigRecord,
} from '@/shared/types/userPortal.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import {
  ServiceStatusDot,
  ServiceStatusBadge,
  ServiceAutoRenewBadge,
  ServiceTrafficBar,
  ServiceExpiryView,
  formatServiceCreatedDate,
  getServiceStatusInfo,
} from './ServiceStatusTraffic.js';
import { AutoRenewModal } from './AutoRenewModal.js';
import { SmartConnectButtons } from './SmartConnectButtons.js';
import { ConfigTransferModal } from './ConfigTransferModal.js';
import { ConfigDeleteRefundModal } from './ConfigDeleteRefundModal.js';

interface ServiceManagementModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: UserConfigRecord | null;
  botUsername?: string;
  currency?: string;
  customVolumeSettings?: CustomVolumeSettings;
  onOpenQr: (subUrl: string, configUsername: string) => void;
  onRenewConfig?: (config: UserConfigRecord) => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

function localizeResetStrategy(strategy: string, t: ReturnType<typeof useLanguage>['t']): string {
  switch (strategy.toLowerCase()) {
    case 'day':
      return t('user.services.resetDaily');
    case 'week':
      return t('user.services.resetWeekly');
    case 'month':
      return t('user.services.resetMonthly');
    case 'year':
      return t('user.services.resetYearly');
    default:
      return strategy;
  }
}

export const ServiceManagementModal: React.FC<ServiceManagementModalProps> = ({
  isOpen,
  onClose,
  config,
  currency: propCurrency,
  customVolumeSettings,
  onOpenQr,
  onRenewConfig,
  onNotify,
}) => {
  const { t, locale } = useLanguage();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const { formatToman, formatIsoDate, formatBytes, formatNumber } = useFormatters();
  const queryClient = useQueryClient();

  const currency = propCurrency || t('common.currency');

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isTogglingAutoRenew, setIsTogglingAutoRenew] = useState(false);
  const [autoRenewOptimistic, setAutoRenewOptimistic] = useState(false);
  const [isAutoRenewModalOpen, setIsAutoRenewModalOpen] = useState(false);
  const [isTransferModalOpen, setIsTransferModalOpen] = useState(false);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isTogglingStatus, setIsTogglingStatus] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [isActivatingNextPlan, setIsActivatingNextPlan] = useState(false);
  const [addonOptions, setAddonOptions] = useState<UserAddonOptionsResponse | null>(null);
  const [activeAddonKind, setActiveAddonKind] = useState<'extra_gb' | 'extra_days' | null>(null);
  const [addonQtyInput, setAddonQtyInput] = useState('10');
  const [isPurchasingAddon, setIsPurchasingAddon] = useState(false);
  const [labelInput, setLabelInput] = useState('');
  const [isSavingLabel, setIsSavingLabel] = useState(false);
  const [showDirectLinks, setShowDirectLinks] = useState(false);
  const mutatingRef = useRef(false);

  // Sub-confirmation modal state: 'disable' | 'enable' | 'revoke' | 'activate-next-plan' | null
  const [confirmAction, setConfirmAction] = useState<
    'disable' | 'enable' | 'revoke' | 'activate-next-plan' | null
  >(null);

  const { data: usageData, isLoading: isUsageLoading } = useUserConfigUsage(
    config?.id ?? null,
    isOpen
  );

  const configId = config?.id ?? null;
  const configAutoRenew = Boolean(config?.autoRenewEnabled);
  const configUserLabel = config?.userLabel ?? '';

  useEffect(() => {
    if (configId) {
      setAutoRenewOptimistic(configAutoRenew);
    }
  }, [configId, configAutoRenew]);

  useEffect(() => {
    if (isOpen && configId) {
      setLabelInput(configUserLabel);
    }
  }, [isOpen, configId, configUserLabel]);

  useEffect(() => {
    mutatingRef.current = false;
    if (!isOpen || !configId) {
      setConfirmAction(null);
      setIsAutoRenewModalOpen(false);
      setIsTransferModalOpen(false);
      setIsDeleteModalOpen(false);
      setShowDirectLinks(false);
      setAddonOptions(null);
      setActiveAddonKind(null);
      return;
    }
    let cancelled = false;
    api
      .getUserAddonOptions(configId)
      .then((res) => {
        if (!cancelled) setAddonOptions(res);
      })
      .catch(() => {
        if (!cancelled) setAddonOptions(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, configId]);

  if (!isOpen || !config) return null;

  const isSubCopied = isCopied(`modal-sub-${config.id}`);
  const isDisabled = config.panelStatus === 'disabled';

  const invalidateConfigQueries = async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.user.configs });
    await queryClient.invalidateQueries({ queryKey: queryKeys.user.configUsage(config.id) });
  };

  const handleCopySub = async () => {
    if (!config.subUrl) return;
    triggerHaptic('light');
    const ok = await copy(config.subUrl, `modal-sub-${config.id}`);
    if (ok) {
      onNotify(t('user.services.linkCopied'), 'success');
    }
  };

  const handleOpenQr = () => {
    if (!config.subUrl) return;
    triggerHaptic('selection');
    onOpenQr(config.subUrl, config.configUsername);
  };

  const handleRefreshStats = async () => {
    if (isRefreshing) return;
    triggerHaptic('light');
    setIsRefreshing(true);
    try {
      await api.refreshConfigStats(config.id);
      await invalidateConfigQueries();
      triggerHaptic('success');
      onNotify(t('user.services.refreshSuccess'), 'success');
    } catch (err) {
      triggerHaptic('error');
      const msg =
        err instanceof ApiClientError && err.code === 'PANEL_DOWN'
          ? t('user.services.panelDownError')
          : t('user.services.refreshFailed');
      onNotify(msg, 'error');
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleToggleAutoRenew = async (nextValue: boolean) => {
    if (isTogglingAutoRenew || mutatingRef.current) return;
    if (nextValue) {
      triggerHaptic('selection');
      setIsAutoRenewModalOpen(true);
      return;
    }

    mutatingRef.current = true;
    setAutoRenewOptimistic(false);
    setIsTogglingAutoRenew(true);
    try {
      await api.toggleAutoRenew(config.id, false);
      await invalidateConfigQueries();
      triggerHaptic('success');
      onNotify(t('user.services.autoRenewOff'), 'success');
    } catch {
      setAutoRenewOptimistic(true);
      triggerHaptic('error');
      onNotify(t('common.error'), 'error');
    } finally {
      mutatingRef.current = false;
      setIsTogglingAutoRenew(false);
    }
  };

  const handleExecuteStatusToggle = async () => {
    if (isTogglingStatus || mutatingRef.current) return;
    mutatingRef.current = true;
    setIsTogglingStatus(true);
    triggerHaptic('selection');
    try {
      const targetStatus = isDisabled ? 'active' : 'disabled';
      await api.toggleConfigStatus(config.id, targetStatus);
      await invalidateConfigQueries();
      triggerHaptic('success');
      onNotify(
        isDisabled ? t('user.services.enableSuccess') : t('user.services.disableSuccess'),
        'success'
      );
      setConfirmAction(null);
    } catch (err) {
      triggerHaptic('error');
      let msg = t('common.error');
      if (err instanceof ApiClientError) {
        if (err.code === 'PANEL_DOWN') {
          msg = t('user.services.panelDownError');
        } else if (err.code === 'CONFIG_SUSPENDED_BY_ADMIN') {
          const reason = (err.data as { reason?: string } | undefined)?.reason;
          if (reason === 'negative_balance') {
            msg = t('user.services.suspendedNegativeBalanceError');
          } else if (reason === 'void_receipt') {
            msg = t('user.services.suspendedVoidReceiptError');
          } else {
            msg = t('user.services.suspendedByAdminError');
          }
        }
      }
      onNotify(msg, 'error');
    } finally {
      mutatingRef.current = false;
      setIsTogglingStatus(false);
    }
  };

  const handleExecuteRevoke = async () => {
    if (isRevoking || mutatingRef.current) return;
    mutatingRef.current = true;
    setIsRevoking(true);
    triggerHaptic('selection');
    try {
      await api.revokeConfigLink(config.id);
      await invalidateConfigQueries();
      triggerHaptic('success');
      onNotify(t('user.services.revokeSuccess'), 'success');
      setConfirmAction(null);
    } catch (err) {
      triggerHaptic('error');
      const msg =
        err instanceof ApiClientError && err.code === 'PANEL_DOWN'
          ? t('user.services.panelDownError')
          : t('common.error');
      onNotify(msg, 'error');
    } finally {
      mutatingRef.current = false;
      setIsRevoking(false);
    }
  };

  const handleExecuteActivateNextPlan = async () => {
    if (isActivatingNextPlan || mutatingRef.current) return;
    mutatingRef.current = true;
    setIsActivatingNextPlan(true);
    triggerHaptic('medium');
    try {
      await api.activateUserConfigNextPlan(config.id);
      await invalidateConfigQueries();
      triggerHaptic('success');
      onNotify(t('user.services.nextPlanActivateSuccess'), 'success');
      setConfirmAction(null);
    } catch (err) {
      triggerHaptic('error');
      onNotify(mapApiErrorToMessage(err, t), 'error');
    } finally {
      mutatingRef.current = false;
      setIsActivatingNextPlan(false);
    }
  };

  const handleRenewAction = () => {
    triggerHaptic('medium');
    onClose();
    onRenewConfig?.(config);
  };

  const openAddonPanel = (kind: 'extra_gb' | 'extra_days') => {
    triggerHaptic('selection');
    if (activeAddonKind === kind) {
      setActiveAddonKind(null);
      return;
    }
    const minVal =
      kind === 'extra_gb'
        ? (addonOptions?.extraGb.minGb ?? 1)
        : (addonOptions?.extraDays.minDays ?? 1);
    const defaultVal = kind === 'extra_gb' ? Math.max(minVal, 10) : Math.max(minVal, 15);
    const maxVal =
      kind === 'extra_gb'
        ? (addonOptions?.extraGb.maxGb ?? 500)
        : (addonOptions?.extraDays.maxDays ?? 365);
    setAddonQtyInput(String(Math.min(defaultVal, maxVal)));
    setActiveAddonKind(kind);
  };

  const handleConfirmAddonPurchase = async () => {
    if (!activeAddonKind || isPurchasingAddon || mutatingRef.current) return;
    const qty = parseInt(normalizeInputDigits(addonQtyInput).trim(), 10);
    const bounds =
      activeAddonKind === 'extra_gb'
        ? {
            min: addonOptions?.extraGb.minGb ?? 1,
            max: addonOptions?.extraGb.maxGb ?? 500,
          }
        : {
            min: addonOptions?.extraDays.minDays ?? 1,
            max: addonOptions?.extraDays.maxDays ?? 365,
          };
    if (!Number.isSafeInteger(qty) || qty < bounds.min || qty > bounds.max) {
      triggerHaptic('error');
      onNotify(t('common.invalidAddonBounds'), 'error');
      return;
    }
    mutatingRef.current = true;
    setIsPurchasingAddon(true);
    triggerHaptic('medium');
    try {
      const checkout = await api.createCheckout({
        kind: activeAddonKind,
        configId: config.id,
        addon: { quantity: qty },
      });
      await api.confirmCheckout(checkout.checkoutId);
      await invalidateConfigQueries();
      await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
      await queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
      triggerHaptic('success');
      onNotify(
        (activeAddonKind === 'extra_gb'
          ? t('user.services.addonSuccessGb')
          : t('user.services.addonSuccessDays')
        ).replace('{qty}', formatNumber(qty)),
        'success'
      );
      setActiveAddonKind(null);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 202) {
        await invalidateConfigQueries();
        await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
        triggerHaptic('success');
        onNotify(t('user.services.addonPendingVerify'), 'success');
        setActiveAddonKind(null);
        return;
      }
      triggerHaptic('error');
      onNotify(mapApiErrorToMessage(err, t), 'error');
    } finally {
      mutatingRef.current = false;
      setIsPurchasingAddon(false);
    }
  };

  const handleSaveLabel = async (nextLabel: string | null) => {
    if (isSavingLabel || mutatingRef.current) return;
    const trimmed = nextLabel === null ? null : nextLabel.trim() || null;
    if (trimmed && [...trimmed].length > 40) {
      triggerHaptic('error');
      onNotify(t('user.services.personalLabelTooLong'), 'error');
      return;
    }
    mutatingRef.current = true;
    setIsSavingLabel(true);
    triggerHaptic('selection');
    try {
      const res = await api.updateConfigLabel(config.id, trimmed);
      setLabelInput(res.userLabel ?? '');
      await invalidateConfigQueries();
      triggerHaptic('success');
      onNotify(
        res.userLabel
          ? t('user.services.personalLabelSaved')
          : t('user.services.personalLabelCleared'),
        'success'
      );
    } catch (err) {
      triggerHaptic('error');
      const msg =
        err instanceof ApiClientError && err.code === 'USER_LABEL_TOO_LONG'
          ? t('user.services.personalLabelTooLong')
          : t('user.services.personalLabelSaveError');
      onNotify(msg, 'error');
    } finally {
      mutatingRef.current = false;
      setIsSavingLabel(false);
    }
  };

  const trimmedLabelInput = labelInput.trim();
  const labelCharCount = [...trimmedLabelInput].length;
  const currentServerLabel = (config.userLabel ?? '').trim();
  const labelUnchanged = trimmedLabelInput === currentServerLabel;

  const autoRenewPlanDisplay = config.autoRenewPackageName || config.autoRenewPackageId || '';
  const totalNodeBytes =
    usageData?.nodes.reduce((sum, item) => sum + Math.max(0, item.usedTraffic), 0) ?? 0;

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        maxWidth="lg"
        title={
          <div className="flex items-center gap-2 min-w-0">
            <ServiceStatusDot status={config.panelStatus} />
            {config.userLabel ? (
              <div className="flex items-baseline gap-2 min-w-0 flex-wrap">
                <span className="text-sm sm:text-base font-semibold truncate text-ink">
                  {config.userLabel}
                </span>
                <bdi dir="ltr" className="font-mono text-xs text-ink-muted truncate">
                  {config.configUsername}
                </bdi>
              </div>
            ) : (
              <bdi dir="ltr" className="font-mono text-sm sm:text-base font-semibold truncate">
                {config.configUsername}
              </bdi>
            )}
          </div>
        }
        subtitle={
          config.panelName
            ? `${t('user.services.manageTitle')} · ${config.panelName}`
            : t('user.services.manageTitle')
        }
      >
        <div className="flex flex-col gap-4 text-start">
          {/* Status & Timing Overview */}
          <div className="p-3.5 rounded-tile border flex flex-col gap-2.5 bg-surface-2 border-line">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-ink-soft">
                {t('user.services.trafficUsed')}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <ServiceAutoRenewBadge enabled={autoRenewOptimistic} />
                <ServiceStatusBadge status={config.panelStatus} />
              </div>
            </div>

            <ServiceTrafficBar
              dataLimit={config.panelDataLimit}
              usedTraffic={config.panelUsedTraffic}
              hideLabel
            />

            <div className="flex items-center justify-between text-[11px] text-ink-muted pt-2 border-t border-line gap-2 flex-wrap">
              <ServiceExpiryView
                expireTimestampSec={config.panelExpire}
                panelStatus={config.panelStatus}
                onHoldExpireDurationSec={config.panelOnHoldExpireDuration}
              />
              <span className="text-[11px] text-ink-muted tnum">
                {formatServiceCreatedDate(config.createdAt, locale, t)}
              </span>
            </div>

            {config.lastSyncedAt && (
              <div className="text-[10px] text-ink-muted tnum">
                {t('user.services.lastSyncedLabel').replace(
                  '{time}',
                  formatIsoDate(config.lastSyncedAt)
                )}
              </div>
            )}
          </div>

          {/* Live Online Status & Per-Node Breakdown */}
          {isUsageLoading && !usageData && (
            <div className="p-3 rounded-tile border border-line bg-surface-2 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <Skeleton className="h-3.5 w-36" />
                <Skeleton className="h-3 w-24" />
              </div>
              <Skeleton className="h-2 w-full" />
              <Skeleton className="h-2 w-3/4" />
            </div>
          )}

          {usageData && (
            <div className="p-3 rounded-tile border border-line bg-surface-2 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 text-xs flex-wrap">
                <span className="font-semibold text-ink-soft inline-flex items-center gap-1.5">
                  <Activity className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                  <span>{t('user.services.usageBreakdownTitle')}</span>
                  {usageData.isOnline && (
                    <Badge variant="success" size="xs" dot>
                      {t('user.services.onlineNowBadge')}
                    </Badge>
                  )}
                </span>
                <span className="text-[11px] text-ink-muted tnum">
                  {t('user.services.lastOnlineLabel')}{' '}
                  <strong className="text-ink font-medium">
                    {usageData.onlineAt
                      ? formatIsoDate(usageData.onlineAt)
                      : t('user.services.neverConnected')}
                  </strong>
                </span>
              </div>

              {((usageData.speedLimitKbps && usageData.speedLimitKbps > 0) ||
                (usageData.dataLimitResetStrategy &&
                  usageData.dataLimitResetStrategy !== 'no_reset') ||
                (usageData.nextPlans && usageData.nextPlans.length > 0)) && (
                <div className="flex flex-wrap gap-1.5 text-[10.5px]">
                  {usageData.speedLimitKbps && usageData.speedLimitKbps > 0 ? (
                    <Badge variant="info" size="xs" className="tnum">
                      {t('user.services.speedLimitLabel')}{' '}
                      <bdi dir="ltr">{formatNumber(usageData.speedLimitKbps)} Kbps</bdi>
                    </Badge>
                  ) : null}
                  {usageData.dataLimitResetStrategy &&
                  usageData.dataLimitResetStrategy !== 'no_reset' ? (
                    <Badge variant="neutral" size="xs">
                      {t('user.services.resetCycleLabel')}{' '}
                      {localizeResetStrategy(usageData.dataLimitResetStrategy, t)}
                    </Badge>
                  ) : null}
                  {usageData.nextPlans && usageData.nextPlans.length > 0 ? (
                    <Badge variant="warning" size="xs" className="tnum">
                      {t('user.services.nextPlanQueuedLabel', {
                        count: formatNumber(usageData.nextPlans.length),
                      })}
                    </Badge>
                  ) : null}
                </div>
              )}

              {usageData.nodes.length > 0 ? (
                <div className="flex flex-col gap-1.5 pt-1 border-t border-line">
                  {usageData.nodes.slice(0, 6).map((node, idx) => {
                    const pct =
                      totalNodeBytes > 0
                        ? Math.max(4, Math.round((node.usedTraffic / totalNodeBytes) * 100))
                        : 0;
                    return (
                      <div key={`${node.nodeId ?? idx}`} className="flex flex-col gap-1">
                        <div className="flex items-center justify-between text-[11px] gap-2">
                          <span className="inline-flex items-center gap-1.5 text-ink-soft truncate">
                            <Server className="w-3 h-3 opacity-60 shrink-0" />
                            <span className="truncate">{node.nodeName}</span>
                          </span>
                          <span className="font-medium text-ink tnum shrink-0">
                            {formatBytes(node.usedTraffic)}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-surface-3 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-brand"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <span className="text-[11px] text-ink-muted">{t('user.services.noNodeUsage')}</span>
              )}

              {usageData.nextPlans && usageData.nextPlans.length > 0 && (
                <div className="flex flex-col gap-2 pt-2 border-t border-line">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-warn-fg">
                      <Zap className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {t('user.services.nextPlansTitle', {
                          count: formatNumber(usageData.nextPlans.length),
                        })}
                      </span>
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="primary"
                      onClick={() => {
                        triggerHaptic('selection');
                        setConfirmAction('activate-next-plan');
                      }}
                    >
                      <Zap className="w-3 h-3 shrink-0" />
                      <span>{t('user.services.nextPlanActivateBtn')}</span>
                    </Button>
                  </div>
                  <div className="flex flex-col gap-1">
                    {usageData.nextPlans.slice(0, 3).map((plan, idx) => {
                      const rawSec =
                        typeof plan.duration === 'number' && plan.duration > 0
                          ? plan.duration
                          : typeof plan.onHoldExpireDuration === 'number' &&
                              plan.onHoldExpireDuration > 0
                            ? plan.onHoldExpireDuration
                            : null;
                      const durationBadge =
                        rawSec === null
                          ? null
                          : rawSec < 86_400
                            ? t('user.shop.hoursUnit').replace(
                                '{hours}',
                                formatNumber(Math.max(1, Math.round(rawSec / 3_600)))
                              )
                            : t('user.shop.daysUnit').replace(
                                '{days}',
                                formatNumber(Math.max(1, Math.round(rawSec / 86_400)))
                              );
                      return (
                        <div
                          key={plan.id ?? idx}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-ctl bg-surface border border-line text-[11px] tnum"
                        >
                          <span className="font-medium text-ink">
                            #{formatNumber(idx + 1)} ·{' '}
                            {plan.dataLimit && plan.dataLimit > 0
                              ? formatBytes(plan.dataLimit)
                              : t('user.services.unlimited')}
                          </span>
                          {durationBadge !== null && (
                            <span className="text-ink-muted">{durationBadge}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Live Online Connected IPs & Direct Protocol Links (Rebecca Native) */}
          {usageData &&
            ((usageData.onlineIps && usageData.onlineIps.length > 0) ||
              (usageData.links && usageData.links.length > 0)) && (
              <div className="p-3.5 rounded-tile border flex flex-col gap-3 bg-surface-2 border-line">
                {usageData.onlineIps && usageData.onlineIps.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                        <Wifi className="w-3.5 h-3.5 text-ok-fg shrink-0" />
                        <span>{t('user.services.liveOnlineIps')}</span>
                      </span>
                      <bdi dir="ltr" className="text-[11px] font-mono text-ok-fg tnum">
                        {formatNumber(usageData.onlineIps.length)}
                        {usageData.ipLimit && usageData.ipLimit > 0
                          ? ` / ${formatNumber(usageData.ipLimit)}`
                          : ''}
                      </bdi>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {usageData.onlineIps.map((ip) => (
                        <bdi
                          key={ip}
                          dir="ltr"
                          className="px-2 py-0.5 rounded-md bg-surface border border-line text-[11px] font-mono text-ink-soft tnum"
                        >
                          {ip}
                        </bdi>
                      ))}
                    </div>
                  </div>
                )}

                {usageData.links && usageData.links.length > 0 && (
                  <div
                    className={`flex flex-col gap-2 ${
                      usageData.onlineIps && usageData.onlineIps.length > 0
                        ? 'pt-2.5 border-t border-line'
                        : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <button
                        type="button"
                        aria-expanded={showDirectLinks}
                        onClick={() => {
                          triggerHaptic('selection');
                          setShowDirectLinks((v) => !v);
                        }}
                        className="min-h-9 px-2 -mx-2 rounded-ctl hover:bg-surface-3/60 transition-colors inline-flex items-center gap-1.5 text-xs font-semibold text-ink cursor-pointer rs-focus"
                      >
                        <Link2 className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                        <span>
                          {t('user.services.directProtocolLinks', {
                            count: formatNumber(usageData.links.length),
                          })}
                        </span>
                        {showDirectLinks ? (
                          <ChevronUp className="w-3.5 h-3.5 text-ink-muted" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5 text-ink-muted" />
                        )}
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          size="xs"
                          variant={isCopied(`all-links-${config.id}`) ? 'success' : 'secondary'}
                          onClick={async () => {
                            triggerHaptic('light');
                            const payload = (usageData.links ?? []).join('\n');
                            const ok = await copy(payload, `all-links-${config.id}`);
                            if (ok) onNotify(t('user.services.allLinksCopied'), 'success');
                          }}
                        >
                          {isCopied(`all-links-${config.id}`) ? (
                            <Check className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <Copy className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{t('user.services.copyAllLinks')}</span>
                        </Button>

                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          onClick={() => {
                            triggerHaptic('light');
                            try {
                              const content = [
                                ...(config.subUrl ? [`# Subscription: ${config.subUrl}`, ''] : []),
                                ...(usageData.links ?? []),
                              ].join('\n');
                              const blob = new Blob([content], {
                                type: 'text/plain;charset=utf-8',
                              });
                              const url = URL.createObjectURL(blob);
                              const a = document.createElement('a');
                              a.href = url;
                              a.download = `${config.configUsername}_configs.txt`;
                              document.body.appendChild(a);
                              a.click();
                              document.body.removeChild(a);
                              window.setTimeout(() => URL.revokeObjectURL(url), 1500);
                              onNotify(t('user.services.configFileDownloaded'), 'success');
                            } catch {
                              triggerHaptic('error');
                              onNotify(t('user.services.configFileDownloadFailed'), 'error');
                            }
                          }}
                        >
                          <Download className="w-3.5 h-3.5 shrink-0" />
                          <bdi dir="ltr">.txt</bdi>
                        </Button>
                      </div>
                    </div>

                    {showDirectLinks && (
                      <div className="flex flex-col gap-1.5 max-h-48 overflow-y-auto">
                        {usageData.links.map((link, idx) => {
                          const proto = link.split('://')[0]?.toUpperCase() || 'LINK';
                          const hashIdx = link.indexOf('#');
                          const rawTag = hashIdx !== -1 ? link.slice(hashIdx + 1) : '';
                          let label = rawTag;
                          try {
                            label = decodeURIComponent(rawTag);
                          } catch {
                            // keep raw
                          }
                          const copyKey = `direct-link-${config.id}-${idx}`;
                          const copied = isCopied(copyKey);
                          return (
                            <div
                              key={`${idx}-${proto}`}
                              className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-ctl bg-surface border border-line text-[11px]"
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="px-1.5 py-0.5 rounded bg-brand-soft text-brand-fg font-mono text-[10px] font-semibold shrink-0">
                                  {proto}
                                </span>
                                <span className="truncate text-ink-soft">
                                  {label || `${proto} #${idx + 1}`}
                                </span>
                              </div>
                              <button
                                type="button"
                                aria-label={t('user.services.copyProtocolLink')}
                                onClick={async () => {
                                  triggerHaptic('light');
                                  const ok = await copy(link, copyKey);
                                  if (ok) onNotify(t('user.services.linkCopied'), 'success');
                                }}
                                className="h-7 px-2 rounded-md border border-line bg-surface-2 text-ink-soft hover:text-ink inline-flex items-center gap-1 shrink-0 cursor-pointer rs-focus"
                              >
                                {copied ? (
                                  <Check className="w-3 h-3 text-ok-fg" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

          {/* Quick Actions: Native Renew, Copy Link, QR, Refresh Status, Smart Connect */}
          <div className="flex flex-col gap-2">
            <h4 className="text-xs font-semibold px-0.5 m-0 text-ink-soft">
              {t('user.services.quickActionsTitle')}
            </h4>

            {onRenewConfig && (
              <Button type="button" size="md" variant="primary" onClick={handleRenewAction} block>
                <RefreshCw className="w-4 h-4 shrink-0" />
                <span>{t('user.services.renewService')}</span>
              </Button>
            )}

            {/* Extra GB & Extra Days Add-ons (No Traffic Reset) */}
            {addonOptions && (addonOptions.extraGb.enabled || addonOptions.extraDays.enabled) && (
              <div className="p-3 rounded-tile border border-line bg-surface-2 flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-ink">
                    {t('user.services.addonsTitle')}
                  </span>
                  <Badge variant="success" size="xs">
                    {t('user.services.addonNoResetBadge')}
                  </Badge>
                </div>
                <p className="text-[11px] text-ink-muted m-0">
                  {t('user.services.addonsSubtitle')}
                </p>

                <div
                  className={`grid gap-2 ${
                    addonOptions.extraGb.enabled && addonOptions.extraDays.enabled
                      ? 'grid-cols-2'
                      : 'grid-cols-1'
                  }`}
                >
                  {addonOptions.extraGb.enabled && (
                    <Button
                      type="button"
                      size="sm"
                      variant={activeAddonKind === 'extra_gb' ? 'primary' : 'tonal'}
                      disabled={!addonOptions.extraGb.eligible}
                      onClick={() => openAddonPanel('extra_gb')}
                      block
                    >
                      <Plus className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{t('user.services.addonExtraGbBtn')}</span>
                    </Button>
                  )}
                  {addonOptions.extraDays.enabled && (
                    <Button
                      type="button"
                      size="sm"
                      variant={activeAddonKind === 'extra_days' ? 'primary' : 'tonal'}
                      disabled={!addonOptions.extraDays.eligible}
                      onClick={() => openAddonPanel('extra_days')}
                      block
                    >
                      <CalendarPlus className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{t('user.services.addonExtraDaysBtn')}</span>
                    </Button>
                  )}
                </div>

                {(() => {
                  const mapAddonReason = (reason: string | null): string | null => {
                    switch (reason) {
                      case 'expired':
                      case 'config_expired':
                        return t('user.services.addonUnavailableExpired');
                      case 'unlimited':
                      case 'config_unlimited':
                        return t('user.services.addonUnavailableUnlimited');
                      case 'never_expires':
                      case 'config_never_expires':
                        return t('user.services.addonUnavailableNeverExpires');
                      case 'disabled':
                      case 'config_disabled':
                        return t('user.services.addonUnavailableDisabled');
                      default:
                        return null;
                    }
                  };
                  const hints = Array.from(
                    new Set(
                      [
                        addonOptions.extraGb.enabled && !addonOptions.extraGb.eligible
                          ? mapAddonReason(addonOptions.extraGb.reason)
                          : null,
                        addonOptions.extraDays.enabled && !addonOptions.extraDays.eligible
                          ? mapAddonReason(addonOptions.extraDays.reason)
                          : null,
                      ].filter((h): h is string => Boolean(h))
                    )
                  );
                  if (hints.length === 0) return null;
                  return (
                    <div className="space-y-1">
                      {hints.map((hint) => (
                        <p key={hint} className="text-[11px] text-warn-fg m-0 leading-relaxed">
                          {hint}
                        </p>
                      ))}
                    </div>
                  );
                })()}

                {activeAddonKind &&
                  (() => {
                    const isGb = activeAddonKind === 'extra_gb';
                    const minVal = isGb
                      ? addonOptions.extraGb.minGb
                      : addonOptions.extraDays.minDays;
                    const maxVal = isGb
                      ? addonOptions.extraGb.maxGb
                      : addonOptions.extraDays.maxDays;
                    const baseUnitPrice = isGb
                      ? addonOptions.extraGb.pricePerGb
                      : addonOptions.extraDays.pricePerDay;
                    const unitPrice = isGb
                      ? addonOptions.extraGb.effectivePricePerGb
                      : addonOptions.extraDays.effectivePricePerDay;
                    const presets = (isGb ? [5, 10, 25, 50] : [7, 15, 30, 60]).filter(
                      (v) => v >= minVal && v <= maxVal
                    );
                    const parsedQty = parseInt(normalizeInputDigits(addonQtyInput).trim(), 10);
                    const qtyValid =
                      Number.isSafeInteger(parsedQty) && parsedQty >= minVal && parsedQty <= maxVal;
                    const rawTotal = qtyValid ? parsedQty * baseUnitPrice : 0;
                    const groupDiscPct = Math.max(
                      0,
                      Math.min(90, Math.floor(addonOptions.groupDiscountPercent ?? 0))
                    );
                    const totalPrice = qtyValid
                      ? Math.max(0, rawTotal - Math.floor((rawTotal * groupDiscPct) / 100))
                      : 0;
                    return (
                      <div className="p-2.5 rounded-ctl bg-surface border border-line flex flex-col gap-2.5">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-medium text-ink-soft">
                            {isGb
                              ? t('user.services.addonGbQuantityLabel')
                              : t('user.services.addonDaysQuantityLabel')}
                          </span>
                          <span className="text-ink-muted tnum">
                            {t('user.services.addonUnitPriceLabel')}{' '}
                            <strong className="text-ink">
                              {formatToman(unitPrice)} {currency}
                            </strong>
                          </span>
                        </div>
                        {presets.length > 0 && (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {presets.map((val) => (
                              <button
                                key={val}
                                type="button"
                                onClick={() => setAddonQtyInput(String(val))}
                                className={`px-2 py-1 rounded-ctl border text-[11px] font-medium tnum cursor-pointer ${
                                  addonQtyInput === String(val)
                                    ? 'bg-brand-soft border-brand/40 text-brand-fg'
                                    : 'bg-surface-2 border-line text-ink-muted hover:text-ink'
                                }`}
                              >
                                +{formatNumber(val)}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            dir="ltr"
                            inputMode="numeric"
                            value={addonQtyInput}
                            onChange={(e) => setAddonQtyInput(e.target.value)}
                            className="w-24 h-10 sm:h-9 px-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-sm font-semibold tnum text-center text-ink"
                          />
                          <div className="flex-1 text-end text-xs tnum">
                            <span className="text-ink-muted">
                              {t('user.services.addonTotalPriceLabel')}{' '}
                            </span>
                            <strong className="text-brand-fg">
                              {formatToman(totalPrice)} {currency}
                            </strong>
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          disabled={!qtyValid || isPurchasingAddon}
                          loading={isPurchasingAddon}
                          onClick={() => void handleConfirmAddonPurchase()}
                          block
                        >
                          <span>{t('user.services.addonBuyConfirmBtn')}</span>
                        </Button>
                      </div>
                    );
                  })()}
              </div>
            )}

            {config.subUrl && (
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  size="md"
                  variant={isSubCopied ? 'success' : 'secondary'}
                  onClick={() => void handleCopySub()}
                  block
                >
                  {isSubCopied ? (
                    <>
                      <Check className="w-4 h-4 shrink-0" />
                      <span className="truncate">{t('user.services.linkCopied')}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4 shrink-0" />
                      <span className="truncate">{t('user.services.copyLink')}</span>
                    </>
                  )}
                </Button>

                <Button type="button" size="md" variant="tonal" onClick={handleOpenQr} block>
                  <QrCode className="w-4 h-4 shrink-0" />
                  <span className="truncate">{t('user.services.showQr')}</span>
                </Button>
              </div>
            )}

            <Button
              type="button"
              size="md"
              variant="secondary"
              onClick={() => void handleRefreshStats()}
              disabled={isRefreshing}
              block
            >
              <RefreshCw
                className={`w-4 h-4 text-brand-fg shrink-0 ${isRefreshing ? 'animate-spin' : ''}`}
              />
              <span>
                {isRefreshing ? t('user.services.refreshing') : t('user.services.refresh')}
              </span>
            </Button>

            {config.subUrl && (
              <div className="pt-2">
                <SmartConnectButtons
                  subUrl={config.subUrl}
                  configUsername={config.configUsername}
                  handoffToken={config.handoffToken}
                />
              </div>
            )}
          </div>

          {/* Service Controls: Personal Label, Auto-Renew Toggle, Status Toggle, Revoke Link */}
          <div className="flex flex-col gap-2">
            <h4 className="text-xs font-semibold px-0.5 m-0 text-ink-soft">
              {t('user.services.controlsTitle')}
            </h4>

            {/* Personal Label Editor Card */}
            <div className="p-3.5 rounded-tile border flex flex-col gap-2 bg-surface-2 border-line">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                  <Tag className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                  <span>{t('user.services.personalLabelTitle')}</span>
                </span>
                <bdi dir="ltr" className="text-[11px] font-mono text-ink-muted tnum">
                  {formatNumber(labelCharCount)}/{formatNumber(40)}
                </bdi>
              </div>

              <input
                type="text"
                maxLength={40}
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !labelUnchanged && !isSavingLabel) {
                    e.preventDefault();
                    void handleSaveLabel(labelInput);
                  }
                }}
                placeholder={t('user.services.personalLabelPlaceholder')}
                className="w-full h-10 px-3 rounded-ctl border border-line bg-surface text-[16px] sm:text-xs text-ink placeholder:text-ink-muted rs-focus"
              />

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[11px] text-ink-muted">
                  {t('user.services.personalLabelHint')}
                </span>
                <div className="flex items-center gap-1.5 shrink-0 ms-auto">
                  {config.userLabel && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => void handleSaveLabel(null)}
                      disabled={isSavingLabel}
                    >
                      <Trash2 className="w-3.5 h-3.5 shrink-0" />
                      <span>{t('user.services.personalLabelClear')}</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    onClick={() => void handleSaveLabel(labelInput)}
                    disabled={isSavingLabel || labelUnchanged}
                    loading={isSavingLabel}
                    icon={<Save className="w-3.5 h-3.5 shrink-0" />}
                  >
                    <span>{t('user.services.personalLabelSave')}</span>
                  </Button>
                </div>
              </div>
            </div>

            {/* Auto-Renew Switch Card */}
            <div className="p-3.5 rounded-tile border flex flex-col gap-2 bg-surface-2 border-line">
              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-col gap-0.5 min-w-0">
                  <span className="text-xs font-semibold text-ink">
                    {t('user.services.autoRenewToggle')}
                  </span>
                  <span className="text-[11px] leading-relaxed text-ink-muted">
                    {t('user.services.autoRenewHint')}
                  </span>
                </div>

                <Switch
                  checked={autoRenewOptimistic}
                  onChange={(checked) => void handleToggleAutoRenew(checked)}
                  disabled={isTogglingAutoRenew}
                  ariaLabel={t('user.services.autoRenewToggle')}
                />
              </div>

              {autoRenewOptimistic && autoRenewPlanDisplay && (
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-line text-[11px]">
                  <span className="text-ink-soft truncate tnum">
                    {t('user.services.autoRenewPackageInfo')
                      .replace('{name}', autoRenewPlanDisplay)
                      .replace('{price}', formatToman(config.autoRenewPrice ?? 0))
                      .replace('{currency}', currency)}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setIsAutoRenewModalOpen(true);
                    }}
                    className="text-brand-fg font-semibold hover:underline shrink-0 cursor-pointer"
                  >
                    {t('user.services.autoRenewChangePlan')}
                  </button>
                </div>
              )}
            </div>

            {/* Disable / Enable Button */}
            <button
              type="button"
              onClick={() => {
                triggerHaptic('warning');
                setConfirmAction(isDisabled ? 'enable' : 'disable');
              }}
              className={`w-full min-h-11 py-2.5 px-3.5 rounded-tile font-medium text-xs flex items-center justify-between press rs-focus cursor-pointer border transition-colors ${
                isDisabled
                  ? 'bg-ok-soft hover:bg-ok/15 text-ok-fg border-ok/25'
                  : 'bg-warn-soft hover:bg-warn/15 text-warn-fg border-warn/30'
              }`}
            >
              <div className="flex items-center gap-2">
                <Power className="w-4 h-4 shrink-0" />
                <span>
                  {isDisabled
                    ? t('user.services.enableService')
                    : t('user.services.disableService')}
                </span>
              </div>
              <span className="text-[11px] opacity-80">
                {getServiceStatusInfo(config.panelStatus, t).label}
              </span>
            </button>

            {/* Revoke / Reset Link Button */}
            <button
              type="button"
              onClick={() => {
                triggerHaptic('warning');
                setConfirmAction('revoke');
              }}
              className="w-full min-h-11 py-2.5 px-3.5 rounded-tile font-medium text-xs flex items-center justify-between press rs-focus cursor-pointer border transition-colors bg-danger-soft hover:bg-danger/15 text-danger-fg border-danger/25"
            >
              <div className="flex items-center gap-2">
                <RotateCcw className="w-4 h-4 shrink-0" />
                <span>{t('user.services.revokeLink')}</span>
              </div>
              <AlertTriangle className="w-3.5 h-3.5 opacity-75 shrink-0" />
            </button>
          </div>

          {/* Native Ownership & Deletion Actions */}
          <div className="flex flex-col gap-2 pt-3 border-t border-line">
            <h4 className="text-xs font-semibold px-0.5 m-0 text-ink-soft">
              {t('user.services.botActionsTitle')}
            </h4>

            {/* Native Transfer */}
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                setIsTransferModalOpen(true);
              }}
              className="group w-full min-h-11 p-3 rounded-tile border flex items-center justify-between gap-2.5 press rs-focus cursor-pointer bg-surface-2 hover:bg-surface-3 text-ink border-line transition-all duration-200"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <IconTile tone="info" size="sm">
                  <Send />
                </IconTile>
                <div className="flex flex-col text-start min-w-0">
                  <span className="text-xs font-semibold">
                    {t('user.services.transferService')}
                  </span>
                  <span className="text-[11px] truncate text-ink-muted">
                    {t('user.services.transferHint')}
                  </span>
                </div>
              </div>
            </button>

            {/* Native Delete / Refund */}
            <button
              type="button"
              onClick={() => {
                triggerHaptic('warning');
                setIsDeleteModalOpen(true);
              }}
              className="group w-full min-h-11 p-3 rounded-tile border flex items-center justify-between gap-2.5 press rs-focus cursor-pointer bg-danger-soft hover:bg-danger/15 text-danger-fg border-danger/25 transition-all duration-200"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <IconTile tone="danger" size="sm">
                  <Trash2 />
                </IconTile>
                <div className="flex flex-col text-start min-w-0">
                  <span className="text-xs font-semibold">{t('user.services.deleteService')}</span>
                  <span className="text-[11px] truncate text-ink-muted">
                    {t('user.services.deleteHint')}
                  </span>
                </div>
              </div>
            </button>
          </div>
        </div>
      </Modal>

      {/* Auto-Renew Package Selection Modal */}
      <AutoRenewModal
        isOpen={isAutoRenewModalOpen}
        onClose={() => setIsAutoRenewModalOpen(false)}
        config={config}
        currency={currency}
        customVolumeSettings={customVolumeSettings}
        onEnabled={() => setAutoRenewOptimistic(true)}
        onNotify={onNotify}
      />

      {/* Native Service Ownership Transfer Modal */}
      <ConfigTransferModal
        isOpen={isTransferModalOpen}
        config={config}
        onClose={() => setIsTransferModalOpen(false)}
        onTransferred={() => {
          setIsTransferModalOpen(false);
          onClose();
        }}
        onNotify={onNotify}
      />

      {/* Native Delete & Refund Modal */}
      <ConfigDeleteRefundModal
        isOpen={isDeleteModalOpen}
        config={config}
        currency={currency}
        onClose={() => setIsDeleteModalOpen(false)}
        onDeleted={() => {
          setIsDeleteModalOpen(false);
          onClose();
        }}
        onNotify={onNotify}
      />

      {/* Sub-modal: Confirm Enable/Disable */}
      <Modal
        isOpen={confirmAction === 'disable' || confirmAction === 'enable'}
        onClose={() => setConfirmAction(null)}
        busy={isTogglingStatus}
        maxWidth="sm"
        title={
          confirmAction === 'enable'
            ? t('user.services.enableServiceTitle')
            : t('user.services.disableServiceTitle')
        }
        icon={
          <IconTile tone={confirmAction === 'enable' ? 'ok' : 'warn'} size="sm">
            <Power />
          </IconTile>
        }
        footer={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              className="flex-1"
              onClick={() => setConfirmAction(null)}
              disabled={isTogglingStatus}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant={confirmAction === 'enable' ? 'primary' : 'danger'}
              className="flex-1"
              onClick={() => void handleExecuteStatusToggle()}
              loading={isTogglingStatus}
              disabled={isTogglingStatus}
            >
              {t('common.confirm')}
            </Button>
          </div>
        }
      >
        <p className="text-xs leading-relaxed text-ink-soft m-0 text-start">
          {confirmAction === 'enable'
            ? t('user.services.enableServiceDesc')
            : t('user.services.disableServiceDesc')}
        </p>
      </Modal>

      {/* Sub-modal: Confirm Revoke Link */}
      <Modal
        isOpen={confirmAction === 'revoke'}
        onClose={() => setConfirmAction(null)}
        busy={isRevoking}
        maxWidth="sm"
        title={t('user.services.revokeTitle')}
        icon={
          <IconTile tone="danger" size="sm">
            <ShieldAlert />
          </IconTile>
        }
        footer={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              className="flex-1"
              onClick={() => setConfirmAction(null)}
              disabled={isRevoking}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              className="flex-1"
              onClick={() => void handleExecuteRevoke()}
              loading={isRevoking}
              disabled={isRevoking}
            >
              {t('user.services.revokeConfirm')}
            </Button>
          </div>
        }
      >
        <p className="text-xs leading-relaxed text-ink-soft m-0 text-start">
          {t('user.services.revokeWarning')}
        </p>
      </Modal>
      {/* Sub-modal: Confirm Activate Next Plan */}
      <Modal
        isOpen={confirmAction === 'activate-next-plan'}
        onClose={() => setConfirmAction(null)}
        busy={isActivatingNextPlan}
        maxWidth="sm"
        title={t('user.services.nextPlanActivateTitle')}
        icon={
          <IconTile tone="warn" size="sm">
            <Zap />
          </IconTile>
        }
        footer={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              className="flex-1"
              onClick={() => setConfirmAction(null)}
              disabled={isActivatingNextPlan}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="primary"
              className="flex-1"
              onClick={() => void handleExecuteActivateNextPlan()}
              loading={isActivatingNextPlan}
              disabled={isActivatingNextPlan}
            >
              {t('user.services.nextPlanActivateBtn')}
            </Button>
          </div>
        }
      >
        <p className="text-xs leading-relaxed text-ink-soft m-0 text-start">
          {t('user.services.nextPlanActivateDesc')}
        </p>
      </Modal>
    </>
  );
};
