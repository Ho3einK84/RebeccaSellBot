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
  const { t, locale } = useLanguage();
  const { formatMoney, formatNumber, formatId, sanitizeDisplayName } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';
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
        isFa
          ? `سرویس ${res.configUsername} با مبلغ ${formatMoney(res.amount)} ${currency} از کیف پول کاربر تمدید شد.`
          : `Renewed ${res.configUsername} for ${formatMoney(res.amount)} ${currency} from user's wallet.`,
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
        const pendingMsg = isFa
          ? 'درخواست تمدید در حال بررسی نهایی با پنل است و مبلغ موقتاً رزرو مانده است. لطفاً چند لحظه بعد وضعیت سرویس را بررسی کنید.'
          : 'Renewal outcome is pending panel verification; funds stay reserved. Please check service status shortly.';
        onNotify(pendingMsg, 'error');
        void queryClient.invalidateQueries({ queryKey: queryKeys.userDossier(user.telegramId) });
        onRenewed();
        onClose();
        return;
      }
      const code = err instanceof ApiClientError ? err.code : undefined;
      let msg: string;
      if (code === 'USER_BANNED') {
        msg = isFa
          ? 'کاربر مسدود است و امکان تمدید از کیف پول وجود ندارد.'
          : 'User is banned and cannot be billed for renewal.';
      } else if (code === 'PURCHASE_IN_PROGRESS') {
        msg = isFa
          ? 'یک خرید یا تمدید دیگر برای این کاربر در حال انجام است. لطفاً چند لحظه بعد دوباره تلاش کنید.'
          : 'Another purchase or renewal is already in progress for this user. Please retry shortly.';
      } else if (code === 'PANEL_DOWN') {
        msg = isFa
          ? 'پنل VPN در دسترس نیست. لطفاً چند لحظه بعد دوباره تلاش کنید.'
          : 'VPN panel is currently unavailable. Please retry shortly.';
      } else if (code === 'INVENTORY_UNAVAILABLE') {
        msg = isFa
          ? 'ظرفیت یا موجودی این بسته تکمیل شده است.'
          : 'Selected package is currently out of stock or reached its limit.';
      } else if (code === 'INSUFFICIENT_BALANCE') {
        msg = isFa
          ? 'موجودی کیف پول کاربر برای تمدید کافی نیست.'
          : 'User has insufficient wallet balance for renewal.';
      } else {
        msg =
          err instanceof Error
            ? err.message
            : isFa
              ? 'تمدید سرویس ناموفق بود.'
              : 'Service renewal failed.';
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
      title={isFa ? 'تمدید سرویس (از کیف پول کاربر)' : 'Renew Service (User Wallet)'}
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
            >
              <Check className="w-3.5 h-3.5" />
              <span>{isFa ? 'تأیید و کسر از کاربر' : 'Confirm & Charge User'}</span>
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
              <span>{isFa ? 'ادامه و تأیید' : 'Review & Confirm'}</span>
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
                {isFa ? `کیف پول کاربر: ${displayName}` : `User Wallet: ${displayName}`}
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
                {isFa ? 'موجودی قابل استفاده کاربر' : 'Available User Balance'}
              </span>
              <span className="font-bold tnum text-sm text-ink">
                <bdi dir="ltr">{formatMoney(data?.wallet.availableBalance ?? user.balance)}</bdi>{' '}
                <span className="font-normal text-[11px] text-ink-muted">{currency}</span>
              </span>
              {(data?.wallet.creditLimit ?? 0) > 0 && (
                <span className="block text-[10.5px] text-ink-soft tnum">
                  {isFa ? 'قدرت خرید با اعتبار:' : 'Purchasing power:'}{' '}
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
                <span>{isFa ? 'شارژ کاربر' : 'Top Up User'}</span>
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
            {isFa ? 'خطا در دریافت گزینه‌های تمدید سرویس.' : 'Failed to load renewal options.'}
          </AlertBanner>
        )}

        {isUserBanned && (
          <AlertBanner tone="danger" icon={<AlertTriangle />}>
            {isFa
              ? 'این کاربر مسدود است؛ برای تمدید سرویس از کیف پول ابتدا رفع مسدودی کنید.'
              : 'This user is banned; unban the user before renewing from their wallet.'}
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
                  { id: 'package', label: isFa ? 'بسته آماده' : 'Package', icon: Package },
                  { id: 'custom', label: isFa ? 'حجم دلخواه' : 'Custom Volume', icon: Sliders },
                ]}
              />
            )}

            {mode === 'package' && (
              <div className="space-y-2 max-h-[260px] overflow-y-auto pe-0.5">
                {data.packages.length === 0 ? (
                  <p className="text-xs text-center py-6 text-ink-muted m-0">
                    {isFa
                      ? 'بستهٔ سازگاری برای این سرویس یافت نشد.'
                      : 'No compatible packages found for this service.'}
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
                                  {isFa ? 'ناموجود' : 'Out of stock'}
                                </Badge>
                              )}
                              {pkg.shortfall > 0 && pkg.available && (
                                <Badge variant="warning" size="xs">
                                  {isFa
                                    ? `کمبود ${formatMoney(pkg.shortfall)}`
                                    : `Short ${formatMoney(pkg.shortfall)}`}
                                </Badge>
                              )}
                            </div>
                            <div className="text-[11px] text-ink-muted tnum flex items-center gap-1.5 flex-wrap">
                              <span>
                                {formatNumber(pkg.gbAmount)} {isFa ? 'گیگ' : 'GB'}
                              </span>
                              <span>·</span>
                              <span>
                                {formatNumber(pkg.durationDays)} {isFa ? 'روز' : 'd'}
                              </span>
                              {pkg.rolloverEnabled && pkg.projectedTotalGb !== null && (
                                <>
                                  <span>·</span>
                                  <span className="text-brand-fg">
                                    {isFa
                                      ? `مجموع: ${formatNumber(pkg.projectedTotalGb)} گیگ`
                                      : `Total: ${pkg.projectedTotalGb} GB`}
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
                    {isFa
                      ? `حجم (گیگابایت — بین ${formatNumber(data.customVolume.minGb)} تا ${formatNumber(data.customVolume.maxGb)})`
                      : `Volume (GB — ${data.customVolume.minGb} to ${data.customVolume.maxGb})`}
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
                      {isFa
                        ? `لطفاً عدد صحیح بین ${formatNumber(data.customVolume.minGb)} تا ${formatNumber(data.customVolume.maxGb)} گیگابایت وارد کنید.`
                        : `Enter a whole number between ${data.customVolume.minGb} and ${data.customVolume.maxGb} GB.`}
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
                          {formatNumber(preset)} {isFa ? 'گیگ' : 'GB'}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <Card subCard padding="sm" className="space-y-1.5 text-xs tnum">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">
                      {isFa
                        ? `مدت: ${formatNumber(data.customVolume.defaultDays)} روز · هر گیگ ${formatMoney(activeCustomQuote?.pricePerGb ?? data.customVolume.pricePerGb)} ${currency}`
                        : `Duration: ${data.customVolume.defaultDays}d · ${formatMoney(activeCustomQuote?.pricePerGb ?? data.customVolume.pricePerGb)}/GB`}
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
                          <span>{isFa ? 'محاسبه...' : 'Calculating...'}</span>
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
                      <span>
                        {isFa ? 'خطا در دریافت قیمت دقیق از سرور.' : 'Failed to fetch exact quote.'}
                      </span>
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
                            {isFa
                              ? `مجموع پس از تمدید: ${formatNumber(activeCustomQuote.projectedTotalGb)} گیگ`
                              : `Projected total: ${activeCustomQuote.projectedTotalGb} GB`}
                            {activeCustomQuote.projectedTotalDays !== null
                              ? isFa
                                ? ` · ${formatNumber(activeCustomQuote.projectedTotalDays)} روز`
                                : ` · ${activeCustomQuote.projectedTotalDays}d`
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
                      {isFa ? 'شارژ کاربر' : 'Top Up User'}
                    </Button>
                  ) : undefined
                }
              >
                {isFa
                  ? `موجودی کاربر ${formatMoney(shortfall)} ${currency} کم است. ابتدا کیف پول کاربر را شارژ کنید.`
                  : `User is short by ${formatMoney(shortfall)} ${currency}. Top up the user's balance first.`}
              </AlertBanner>
            )}

            {hasAnyRenewalOption && (
              <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                <span className="inline-flex items-center gap-1.5 text-xs text-ink">
                  <Bell className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                  <span>
                    {isFa ? 'ارسال اطلاع‌رسانی تمدید به کاربر' : 'Notify user via Telegram'}
                  </span>
                </span>
                <Switch
                  checked={notifyUser}
                  onChange={setNotifyUser}
                  ariaLabel={isFa ? 'ارسال اطلاع‌رسانی تمدید به کاربر' : 'Notify user via Telegram'}
                />
              </div>
            )}

            {confirmStep && (
              <AlertBanner tone="info">
                {isFa
                  ? `مبلغ ${formatMoney(activeAmount)} ${currency} از کیف پول کاربر ${displayName} کسر شده و سرویس ${config.configUsername} تمدید می‌شود. آیا مطمئن هستید؟`
                  : `${formatMoney(activeAmount)} ${currency} will be deducted from ${displayName}'s wallet to renew ${config.configUsername}. Proceed?`}
              </AlertBanner>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
