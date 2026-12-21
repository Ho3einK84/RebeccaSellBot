import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  RefreshCw,
  Wallet,
  Package,
  Sliders,
  Check,
  AlertTriangle,
  Bell,
  Loader2,
} from 'lucide-react';
import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Input } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { ApiClientError, api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { UserConfigItem, UserProfile } from '@/shared/types/admin.js';

interface AdminRenewConfigModalProps {
  isOpen: boolean;
  user: UserProfile;
  config: UserConfigItem | null;
  onClose: () => void;
  onOpenBalanceModal?: (user: UserProfile) => void;
  onRenewed: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

type RenewMode = 'package' | 'custom';

export const AdminRenewConfigModal: React.FC<AdminRenewConfigModalProps> = ({
  isOpen,
  user,
  config,
  onClose,
  onOpenBalanceModal,
  onRenewed,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatId, sanitizeDisplayName } = useFormatters();
  const queryClient = useQueryClient();
  const currency = t('common.currency');

  const [mode, setMode] = useState<RenewMode>('package');
  const [selectedPackageId, setSelectedPackageId] = useState<string>('');
  const [customGbStr, setCustomGbStr] = useState<string>('30');
  const [debouncedCustomGb, setDebouncedCustomGb] = useState<number | undefined>(undefined);
  const [notifyUser, setNotifyUser] = useState<boolean>(true);
  const [confirmStep, setConfirmStep] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const initializedForKeyRef = useRef<string | null>(null);
  const customGbInputId = useId();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: config
      ? queryKeys.adminConfigRenewalOptions(user.telegramId, config.configUsername, config.panelId)
      : ['none'],
    queryFn: () =>
      config
        ? api.adminGetConfigRenewalOptions(user.telegramId, config.configUsername, config.panelId)
        : Promise.reject(new Error('No config selected')),
    enabled: isOpen && Boolean(config),
    staleTime: 0,
  });

  useEffect(() => {
    if (!isOpen) {
      initializedForKeyRef.current = null;
      setConfirmStep(false);
      setError(null);
      return;
    }
    setNotifyUser(true);
    setConfirmStep(false);
    setError(null);
  }, [isOpen, config?.id]);

  // Initialize form defaults ONCE per modal open / config change so background refetches
  // never overwrite the admin's active mode or typed custom GB input.
  useEffect(() => {
    if (!isOpen || !config || !data) return;
    const initKey = `${user.telegramId}:${config.id}`;
    if (initializedForKeyRef.current === initKey) {
      // Only repair selectedPackageId if previously chosen package disappeared
      if (data.packages.length > 0 && !data.packages.some((p) => p.id === selectedPackageId)) {
        setSelectedPackageId(data.packages.find((p) => p.available)?.id ?? data.packages[0]!.id);
      }
      return;
    }
    initializedForKeyRef.current = initKey;
    if (data.packages.length > 0) {
      setSelectedPackageId(data.packages.find((p) => p.available)?.id ?? data.packages[0]!.id);
      setMode('package');
    } else if (data.customVolume.enabled) {
      setMode('custom');
    }
    const defaultGb = Math.max(data.customVolume.minGb, Math.min(30, data.customVolume.maxGb));
    setCustomGbStr(String(defaultGb));
    setDebouncedCustomGb(defaultGb);
  }, [isOpen, config, user.telegramId, data, selectedPackageId]);

  const selectedPackage = useMemo(
    () => data?.packages.find((p) => p.id === selectedPackageId) ?? null,
    [data?.packages, selectedPackageId]
  );

  const parsedCustomGb = useMemo(() => {
    const clean = normalizeInputDigits(customGbStr).trim();
    if (!/^\d+$/u.test(clean)) return Number.NaN;
    return Number(clean);
  }, [customGbStr]);

  const customValid = Boolean(
    data?.customVolume.enabled &&
    Number.isSafeInteger(parsedCustomGb) &&
    parsedCustomGb >= data.customVolume.minGb &&
    parsedCustomGb <= data.customVolume.maxGb
  );

  useEffect(() => {
    if (!customValid) {
      setDebouncedCustomGb(undefined);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedCustomGb(parsedCustomGb);
    }, 220);
    return () => clearTimeout(timer);
  }, [customValid, parsedCustomGb]);

  const needsCustomQuoteFetch = Boolean(
    isOpen &&
    config &&
    mode === 'custom' &&
    customValid &&
    typeof debouncedCustomGb === 'number' &&
    data?.customVolume.quote?.gbAmount !== debouncedCustomGb
  );

  const customQuoteQuery = useQuery({
    queryKey: config
      ? queryKeys.adminConfigRenewalOptions(
          user.telegramId,
          config.configUsername,
          config.panelId,
          debouncedCustomGb
        )
      : ['none'],
    queryFn: () =>
      config && typeof debouncedCustomGb === 'number'
        ? api.adminGetConfigRenewalOptions(
            user.telegramId,
            config.configUsername,
            config.panelId,
            debouncedCustomGb
          )
        : Promise.reject(new Error('Invalid custom GB')),
    enabled: needsCustomQuoteFetch,
    placeholderData: keepPreviousData,
    staleTime: 0,
  });

  const activeCustomQuote = useMemo(() => {
    if (!customValid) return null;
    if (customQuoteQuery.data?.customVolume.quote?.gbAmount === parsedCustomGb) {
      return customQuoteQuery.data.customVolume.quote;
    }
    if (data?.customVolume.quote?.gbAmount === parsedCustomGb) {
      return data.customVolume.quote;
    }
    return null;
  }, [
    customValid,
    customQuoteQuery.data?.customVolume.quote,
    data?.customVolume.quote,
    parsedCustomGb,
  ]);

  const isQuoteSyncing =
    mode === 'custom' &&
    customValid &&
    (debouncedCustomGb !== parsedCustomGb ||
      (needsCustomQuoteFetch && customQuoteQuery.isFetching && !activeCustomQuote));

  const isQuoteError =
    mode === 'custom' &&
    customValid &&
    needsCustomQuoteFetch &&
    customQuoteQuery.isError &&
    !activeCustomQuote;

  const customPrice = useMemo(() => {
    if (!data || !customValid) return 0;
    if (activeCustomQuote) return activeCustomQuote.effectivePrice;
    const perDayCost = (data.customVolume.pricePerDay ?? 0) * data.customVolume.defaultDays;
    return parsedCustomGb * data.customVolume.pricePerGb + perDayCost;
  }, [data, customValid, activeCustomQuote, parsedCustomGb]);

  const activeAmount = mode === 'package' ? (selectedPackage?.effectivePrice ?? 0) : customPrice;
  const effectiveAvailableWithCredit =
    (data?.wallet.availableBalance ?? user.balance) + (data?.wallet.creditLimit ?? 0);
  const shortfall =
    mode === 'package'
      ? (selectedPackage?.shortfall ?? 0)
      : activeCustomQuote
        ? activeCustomQuote.shortfall
        : customValid
          ? Math.max(0, customPrice - effectiveAvailableWithCredit)
          : 0;
  const isUserBanned = Boolean(user.isBanned);
  const hasAnyRenewalOption = Boolean(
    data && (data.packages.length > 0 || data.customVolume.enabled)
  );
  const canProceed =
    Boolean(data) &&
    !isUserBanned &&
    shortfall === 0 &&
    !isQuoteSyncing &&
    !isQuoteError &&
    (mode === 'package' ? Boolean(selectedPackage && selectedPackage.available) : customValid);

  const renewMutation = useMutation({
    mutationFn: () => {
      if (!config) throw new Error('No config selected');
      return api.adminRenewUserConfig(user.telegramId, config.configUsername, {
        panelId: config.panelId,
        mode,
        ...(mode === 'package' ? { packageId: selectedPackageId } : { gbAmount: parsedCustomGb }),
        notifyUser,
      });
    },
    onSuccess: (res) => {
      onNotify(
        t('admin.renewConfig.renewedForFromUserS', {
          v0: res.configUsername,
          v1: formatMoney(res.amount),
          v2: currency,
        }),
        'success'
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.userDossier(user.telegramId) });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
      void queryClient.invalidateQueries({ queryKey: queryKeys.panels });
      onRenewed();
      onClose();
    },
    onError: (err: unknown) => {
      if (err instanceof ApiClientError && err.code === 'PURCHASE_OUTCOME_PENDING') {
        const pendingMsg = t('admin.renewConfig.renewalOutcomeIsPendingPanel');
        onNotify(pendingMsg, 'error');
        void queryClient.invalidateQueries({ queryKey: queryKeys.userDossier(user.telegramId) });
        onRenewed();
        onClose();
        return;
      }
      const code = err instanceof ApiClientError ? err.code : undefined;
      let msg: string;
      if (code === 'USER_BANNED') {
        msg = t('admin.renewConfig.userIsBannedAndCannot');
      } else if (code === 'PURCHASE_IN_PROGRESS') {
        msg = t('admin.renewConfig.anotherPurchaseOrRenewalIs');
      } else if (code === 'PANEL_DOWN') {
        msg = t('admin.renewConfig.vpnPanelIsCurrentlyUnavailable');
      } else if (code === 'INVENTORY_UNAVAILABLE') {
        msg = t('admin.renewConfig.selectedPackageIsCurrentlyOut');
      } else if (code === 'INSUFFICIENT_BALANCE') {
        msg = t('admin.renewConfig.userHasInsufficientWalletBalance');
      } else {
        msg = mapApiErrorToMessage(err, t, 'admin.renewConfig.serviceRenewalFailed');
      }
      setError(msg);
      setConfirmStep(false);
    },
  });

  if (!config) return null;

  const { displayName } = sanitizeDisplayName(
    user.firstName,
    user.lastName,
    user.username ? `@${user.username}` : `#${user.telegramId}`
  );

  const gbPresets = data
    ? [10, 25, 50, 100].filter((v) => v >= data.customVolume.minGb && v <= data.customVolume.maxGb)
    : [];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="md"
      title={t('admin.renewConfig.renewServiceUserWallet')}
      subtitle={
        <bdi dir="ltr" className="font-mono text-brand-fg font-medium">
          {config.configUsername}
        </bdi>
      }
      icon={
        <IconTile tone="ok" size="sm">
          <RefreshCw />
        </IconTile>
      }
      footer={
        confirmStep ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="flex-1"
              disabled={renewMutation.isPending}
              onClick={() => setConfirmStep(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="success"
              size="sm"
              className="flex-1"
              loading={renewMutation.isPending}
              onClick={() => renewMutation.mutate()}
              icon={<Check className="w-3.5 h-3.5" />}
            >
              <span>{t('admin.renewConfig.confirmChargeUser')}</span>
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="flex-1"
              onClick={onClose}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="flex-1"
              disabled={!canProceed || isLoading}
              onClick={() => {
                setError(null);
                setConfirmStep(true);
              }}
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('admin.renewConfig.reviewConfirm')}</span>
            </Button>
          </div>
        )
      }
    >
      <div className="space-y-3.5 text-start">
        {/* Transparent Billing Context Banner */}
        <Card subCard padding="sm" tone="brand" className="space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-brand-fg min-w-0">
              <Wallet className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {t('admin.renewConfig.userWallet', { v0: displayName })}
              </span>
              <bdi dir="ltr" className="text-[11px] opacity-80 font-mono shrink-0">
                #{formatId(user.telegramId)}
              </bdi>
            </div>
            {data?.userGroup.label && (
              <Badge variant="primary" size="xs">
                {data.userGroup.label}
                {data.userGroup.discountPercent > 0
                  ? ` (-${formatNumber(data.userGroup.discountPercent)}%)`
                  : ''}
              </Badge>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 text-xs pt-1 border-t border-brand/15">
            <div className="space-y-0.5">
              <span className="text-[11px] text-ink-muted block">
                {t('admin.renewConfig.availableUserBalance')}
              </span>
              <span className="font-bold tnum text-sm text-ink">
                <bdi dir="ltr">{formatMoney(data?.wallet.availableBalance ?? user.balance)}</bdi>{' '}
                <span className="font-normal text-[11px] text-ink-muted">{currency}</span>
              </span>
              {(data?.wallet.creditLimit ?? 0) > 0 && (
                <span className="block text-[10.5px] text-ink-soft tnum">
                  {t('admin.renewConfig.purchasingPower')}{' '}
                  <bdi dir="ltr">{formatMoney(data!.wallet.purchasingPower)}</bdi> {currency}
                </span>
              )}
            </div>

            {onOpenBalanceModal && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                onClick={() => {
                  onClose();
                  onOpenBalanceModal(user);
                }}
              >
                <Wallet className="w-3 h-3" />
                <span>{t('admin.renewConfig.topUpUser')}</span>
              </Button>
            )}
          </div>
        </Card>

        {isLoading && <SkeletonList count={3} />}

        {isError && (
          <AlertBanner
            tone="danger"
            action={
              <Button type="button" size="xs" variant="secondary" onClick={() => void refetch()}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('admin.renewConfig.failedToLoadRenewalOptions')}
          </AlertBanner>
        )}

        {isUserBanned && (
          <AlertBanner tone="danger" icon={<AlertTriangle />}>
            {t('admin.renewConfig.thisUserIsBannedUnban')}
          </AlertBanner>
        )}

        {error && <AlertBanner tone="danger">{error}</AlertBanner>}

        {data && (
          <>
            {data.customVolume.enabled && data.packages.length > 0 && (
              <SegmentedControl
                value={mode}
                onChange={(next) => {
                  setMode(next);
                  setConfirmStep(false);
                }}
                options={[
                  { id: 'package', label: t('admin.renewConfig.package'), icon: Package },
                  { id: 'custom', label: t('admin.renewConfig.customVolume'), icon: Sliders },
                ]}
              />
            )}

            {mode === 'package' && (
              <div className="space-y-2 max-h-[260px] overflow-y-auto pe-0.5">
                {data.packages.length === 0 ? (
                  <p className="text-xs text-center py-6 text-ink-muted m-0">
                    {t('admin.renewConfig.noCompatiblePackagesFoundFor')}
                  </p>
                ) : (
                  data.packages.map((pkg) => {
                    const selected = pkg.id === selectedPackageId;
                    return (
                      <button
                        key={pkg.id}
                        type="button"
                        disabled={!pkg.available}
                        aria-pressed={selected}
                        onClick={() => {
                          setSelectedPackageId(pkg.id);
                          setConfirmStep(false);
                        }}
                        className={`w-full text-start p-3 rounded-tile border transition-colors cursor-pointer rs-focus disabled:opacity-50 disabled:cursor-not-allowed ${
                          selected
                            ? 'border-brand bg-brand-soft/45'
                            : 'border-line bg-surface-2 hover:border-line-strong'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-semibold text-xs text-ink">{pkg.name}</span>
                              {!pkg.available && (
                                <Badge variant="error" size="xs">
                                  {t('admin.renewConfig.outOfStock')}
                                </Badge>
                              )}
                              {pkg.shortfall > 0 && pkg.available && (
                                <Badge variant="warning" size="xs">
                                  {t('admin.renewConfig.short', { v0: formatMoney(pkg.shortfall) })}
                                </Badge>
                              )}
                            </div>
                            <div className="text-[11px] text-ink-muted tnum flex items-center gap-1.5 flex-wrap">
                              <span>
                                {formatNumber(pkg.gbAmount)} {t('admin.renewConfig.gb')}
                              </span>
                              <span>·</span>
                              <span>
                                {formatNumber(pkg.durationDays)} {t('admin.renewConfig.d')}
                              </span>
                              {pkg.rolloverEnabled && pkg.projectedTotalGb !== null && (
                                <>
                                  <span>·</span>
                                  <span className="text-brand-fg">
                                    {t('admin.renewConfig.totalGb', {
                                      v0: formatNumber(pkg.projectedTotalGb),
                                    })}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="text-end shrink-0 tnum">
                            {pkg.discountAmount > 0 && (
                              <span className="block text-[10px] line-through text-ink-muted">
                                <bdi dir="ltr">{formatMoney(pkg.originalPrice)}</bdi>
                              </span>
                            )}
                            <span className="font-bold text-xs sm:text-sm text-ok-fg">
                              <bdi dir="ltr">{formatMoney(pkg.effectivePrice)}</bdi>{' '}
                              <span className="font-normal text-[10px] text-ink-muted">
                                {currency}
                              </span>
                            </span>
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            )}

            {mode === 'custom' && data.customVolume.enabled && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor={customGbInputId} className="text-xs font-medium text-ink block">
                    {t('admin.renewConfig.volumeGbTo', {
                      v0: formatNumber(data.customVolume.minGb),
                      v1: formatNumber(data.customVolume.maxGb),
                    })}
                  </label>
                  <Input
                    id={customGbInputId}
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    value={customGbStr}
                    onChange={(e) => {
                      setCustomGbStr(e.target.value);
                      setConfirmStep(false);
                    }}
                  />
                  {!customValid && (
                    <p className="text-[11px] text-danger-fg m-0 tnum">
                      {t('admin.renewConfig.enterAWholeNumberBetween', {
                        v0: formatNumber(data.customVolume.minGb),
                        v1: formatNumber(data.customVolume.maxGb),
                      })}
                    </p>
                  )}
                  {gbPresets.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {gbPresets.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => {
                            setCustomGbStr(String(preset));
                            setConfirmStep(false);
                          }}
                          className={`h-7 px-2.5 rounded-full text-[11px] font-medium border cursor-pointer press rs-focus tnum ${
                            parsedCustomGb === preset
                              ? 'bg-brand-soft border-brand/40 text-brand-fg font-semibold'
                              : 'bg-surface-2 border-line text-ink-soft hover:text-ink'
                          }`}
                        >
                          {formatNumber(preset)} {t('admin.renewConfig.gb')}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <Card subCard padding="sm" className="space-y-1.5 text-xs tnum">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">
                      {t('admin.renewConfig.customDurationAndRate', {
                        days: formatNumber(data.customVolume.defaultDays),
                        price: formatMoney(
                          activeCustomQuote?.pricePerGb ?? data.customVolume.pricePerGb
                        ),
                        currency,
                      })}
                    </span>
                    <div className="text-end shrink-0">
                      {activeCustomQuote && activeCustomQuote.discountAmount > 0 && (
                        <span className="block text-[10px] line-through text-ink-muted">
                          <bdi dir="ltr">{formatMoney(activeCustomQuote.originalPrice)}</bdi>
                        </span>
                      )}
                      {!customValid ? (
                        <span className="font-semibold text-ink-muted">—</span>
                      ) : isQuoteSyncing ? (
                        <span className="inline-flex items-center gap-1 text-ink-muted">
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-fg" />
                          <span>{t('admin.renewConfig.calculating')}</span>
                        </span>
                      ) : (
                        <span className="font-bold text-ok-fg">
                          <bdi dir="ltr">{formatMoney(customPrice)}</bdi> {currency}
                        </span>
                      )}
                    </div>
                  </div>
                  {isQuoteError && (
                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-line/70 text-[11px] text-danger-fg">
                      <span>{t('admin.renewConfig.failedToFetchExactQuote')}</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        onClick={() => void customQuoteQuery.refetch()}
                      >
                        {t('common.retry')}
                      </Button>
                    </div>
                  )}
                  {activeCustomQuote &&
                    ((activeCustomQuote.rolloverEnabled &&
                      activeCustomQuote.projectedTotalGb !== null) ||
                      activeCustomQuote.activeDiscountTitle) && (
                      <div className="text-[11px] text-brand-fg pt-1 border-t border-line/70 flex items-center justify-between gap-2 flex-wrap">
                        {activeCustomQuote.rolloverEnabled &&
                        activeCustomQuote.projectedTotalGb !== null ? (
                          <span>
                            {t('admin.renewConfig.projectedTotalGb', {
                              v0: formatNumber(activeCustomQuote.projectedTotalGb),
                            })}
                            {activeCustomQuote.projectedTotalDays !== null
                              ? t('admin.renewConfig.d2', {
                                  v0: formatNumber(activeCustomQuote.projectedTotalDays),
                                })
                              : ''}
                          </span>
                        ) : (
                          <span />
                        )}
                        {activeCustomQuote.activeDiscountTitle && (
                          <Badge variant="success" size="xs">
                            {activeCustomQuote.activeDiscountTitle}
                          </Badge>
                        )}
                      </div>
                    )}
                </Card>
              </div>
            )}

            {shortfall > 0 && (
              <AlertBanner
                tone="warn"
                icon={<AlertTriangle />}
                action={
                  onOpenBalanceModal ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="primary"
                      onClick={() => {
                        onClose();
                        onOpenBalanceModal(user);
                      }}
                    >
                      {t('admin.renewConfig.topUpUser')}
                    </Button>
                  ) : undefined
                }
              >
                {t('admin.renewConfig.userIsShortByTop', {
                  v0: formatMoney(shortfall),
                  v1: currency,
                })}
              </AlertBanner>
            )}

            {hasAnyRenewalOption && (
              <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                <span className="inline-flex items-center gap-1.5 text-xs text-ink">
                  <Bell className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                  <span>{t('admin.renewConfig.notifyUserViaTelegram')}</span>
                </span>
                <Switch
                  checked={notifyUser}
                  onChange={setNotifyUser}
                  ariaLabel={t('admin.renewConfig.notifyUserViaTelegram')}
                />
              </div>
            )}

            {confirmStep && (
              <AlertBanner tone="info">
                {t('admin.renewConfig.willBeDeductedFromS', {
                  v0: formatMoney(activeAmount),
                  v1: currency,
                  v2: displayName,
                  v3: config.configUsername,
                })}
              </AlertBanner>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
