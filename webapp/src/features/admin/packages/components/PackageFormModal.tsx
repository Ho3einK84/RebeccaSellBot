import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Package, Wand2 } from 'lucide-react';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import type {
  AdminCategoryDto,
  AdminCurrencyRateDto,
  AdminPackageDto,
  AdminTargetPanelDto,
  CreateAdminPackagePayload,
  UpdateAdminPackagePayload,
} from '@/shared/types/admin.js';
import {
  computePackageUnitPrice,
  formatBilingualPackageName,
  parseNonNegativeDecimalInput,
  parsePositiveIntInput,
  previewUsdtPriceToman,
  suggestPackageId,
  validatePackageForm,
  type OverrideTriState,
  type PackageFormValues,
  type ValidationIssue,
} from '../packageValidation.js';

interface PackageFormModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  initialPackage: AdminPackageDto | null;
  existingPackages: readonly AdminPackageDto[];
  categories: readonly AdminCategoryDto[];
  targets: readonly AdminTargetPanelDto[];
  currencyRate?: AdminCurrencyRateDto | null;
  currencyRoundingStep?: 100 | 1000 | 10000;
  isSubmitting: boolean;
  onClose: () => void;
  onCreate: (payload: CreateAdminPackagePayload) => Promise<void>;
  onUpdate: (id: string, payload: UpdateAdminPackagePayload) => Promise<void>;
}

const toTriState = (val?: boolean): OverrideTriState =>
  val === true ? 'true' : val === false ? 'false' : 'default';

const DEFAULT_VALUES: PackageFormValues = {
  id: '',
  name: '',
  gbAmount: '50',
  durationDays: '30',
  durationHours: '',
  price: '',
  firstPurchasePrice: '',
  forPurchase: true,
  forRenewal: true,
  checkoutNote: '',
  priceCurrency: 'IRT',
  currencyPrice: '',
  categoryId: '',
  panelId: '',
  serviceId: '',
  enabled: true,
  startOnFirstUse: 'default',
  rolloverQuota: 'default',
  ipLimit: '',
  speedLimitKbps: '',
  dataLimitResetStrategy: '',
  stockRemaining: '',
  maxPurchasesPerUser: '',
};

export const PackageFormModal: React.FC<PackageFormModalProps> = ({
  isOpen,
  mode,
  initialPackage,
  existingPackages,
  categories,
  targets,
  currencyRate,
  currencyRoundingStep = 1000,
  isSubmitting,
  onClose,
  onCreate,
  onUpdate,
}) => {
  const { t, locale } = useLanguage();
  const { formatMoney, formatNumber } = useFormatters();

  const [values, setValues] = useState<PackageFormValues>(DEFAULT_VALUES);
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const hydratedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      hydratedKeyRef.current = null;
      return;
    }
    const key = `${mode}:${initialPackage?.id ?? '__new__'}`;
    if (hydratedKeyRef.current === key) return;
    hydratedKeyRef.current = key;
    setIssues([]);
    if (mode === 'edit' && initialPackage) {
      setValues({
        id: initialPackage.id,
        name: initialPackage.name,
        gbAmount: String(initialPackage.gbAmount),
        durationDays: String(initialPackage.durationDays),
        durationHours:
          initialPackage.durationHours != null ? String(initialPackage.durationHours) : '',
        price: String(initialPackage.price),
        firstPurchasePrice:
          initialPackage.firstPurchasePrice != null
            ? String(initialPackage.firstPurchasePrice)
            : '',
        forPurchase: initialPackage.forPurchase !== false,
        forRenewal: initialPackage.forRenewal !== false,
        checkoutNote: initialPackage.checkoutNote ?? '',
        priceCurrency: initialPackage.priceCurrency === 'USDT' ? 'USDT' : 'IRT',
        currencyPrice:
          initialPackage.currencyPrice != null ? String(initialPackage.currencyPrice) : '',
        categoryId: initialPackage.categoryId ?? '',
        panelId: initialPackage.panelId ?? '',
        serviceId: initialPackage.serviceId !== undefined ? String(initialPackage.serviceId) : '',
        enabled: initialPackage.enabled,
        startOnFirstUse: toTriState(initialPackage.startOnFirstUse),
        rolloverQuota: toTriState(initialPackage.rolloverQuota),
        ipLimit: initialPackage.ipLimit != null ? String(initialPackage.ipLimit) : '',
        speedLimitKbps:
          initialPackage.speedLimitKbps != null ? String(initialPackage.speedLimitKbps) : '',
        dataLimitResetStrategy: initialPackage.dataLimitResetStrategy ?? '',
        stockRemaining:
          initialPackage.stockRemaining != null ? String(initialPackage.stockRemaining) : '',
        maxPurchasesPerUser:
          initialPackage.maxPurchasesPerUser != null
            ? String(initialPackage.maxPurchasesPerUser)
            : '',
      });
    } else {
      const existingIds = new Set(existingPackages.map((p) => p.id));
      setValues({
        ...DEFAULT_VALUES,
        id: suggestPackageId(DEFAULT_VALUES.gbAmount, DEFAULT_VALUES.durationDays, existingIds),
      });
    }
  }, [isOpen, mode, initialPackage, existingPackages]);

  const targetsById = useMemo(
    () => new Map(targets.map((panel) => [panel.panelId, panel])),
    [targets]
  );

  const selectedPanel = values.panelId ? targetsById.get(values.panelId) : undefined;
  const availableServices = useMemo(() => selectedPanel?.services ?? [], [selectedPanel]);

  const showDisabledTargetNotice = useMemo(() => {
    if (!values.panelId) return false;
    const panel = targetsById.get(values.panelId);
    if (!panel || !panel.enabled) return true;
    const svcId = Number(values.serviceId);
    if (!values.serviceId || !panel.services.some((s) => s.serviceId === svcId)) {
      return true;
    }
    return false;
  }, [values.panelId, values.serviceId, targetsById]);

  const usdtPreviewToman = useMemo(() => {
    if (values.priceCurrency !== 'USDT' || !currencyRate?.fresh) return null;
    const dec = parseNonNegativeDecimalInput(values.currencyPrice ?? '');
    if (dec === null || dec <= 0) return null;
    const step = currencyRate.roundingStep ?? currencyRoundingStep;
    return previewUsdtPriceToman(dec, currencyRate.rateToman, step);
  }, [values.priceCurrency, values.currencyPrice, currencyRate, currencyRoundingStep]);

  const liveUnitPrice = useMemo(() => {
    const gb = parsePositiveIntInput(values.gbAmount);
    const effectivePrice =
      values.priceCurrency === 'USDT' && usdtPreviewToman !== null
        ? usdtPreviewToman
        : parsePositiveIntInput(values.price);
    if (!gb || !effectivePrice) return null;
    return computePackageUnitPrice(effectivePrice, gb);
  }, [values.gbAmount, values.price, values.priceCurrency, usdtPreviewToman]);

  const fieldError = (field: string): string | null => {
    const issue = issues.find((item) => item.field === field);
    return issue ? t(issue.messageKey, issue.params) : null;
  };

  const handleAutoGenerateId = () => {
    const existingIds = new Set(existingPackages.map((p) => p.id));
    setValues((prev) => ({
      ...prev,
      id: suggestPackageId(prev.gbAmount, prev.durationDays, existingIds),
    }));
    setIssues((prev) => prev.filter((item) => item.field !== 'id'));
  };

  const handlePanelChange = (nextPanelId: string) => {
    if (!nextPanelId) {
      setValues((prev) => ({ ...prev, panelId: '', serviceId: '' }));
      return;
    }
    const panel = targetsById.get(nextPanelId);
    const fallbackSvc =
      panel?.defaultServiceId ??
      panel?.services.find((s) => s.isDefault)?.serviceId ??
      panel?.services[0]?.serviceId;
    setValues((prev) => ({
      ...prev,
      panelId: nextPanelId,
      serviceId: fallbackSvc !== undefined ? String(fallbackSvc) : '',
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const validation = validatePackageForm(values, {
      mode,
      currentPackageId: initialPackage?.id,
      existingPackages,
    });
    if (!validation.valid || !validation.parsed) {
      setIssues(validation.errors);
      return;
    }
    setIssues([]);
    const parsed = validation.parsed;

    try {
      if (mode === 'create') {
        await onCreate({
          id: parsed.id,
          name: parsed.name,
          gbAmount: parsed.gbAmount,
          durationDays: parsed.durationDays,
          ...(parsed.durationHours != null ? { durationHours: parsed.durationHours } : {}),
          price: parsed.price,
          ...(parsed.firstPurchasePrice != null
            ? { firstPurchasePrice: parsed.firstPurchasePrice }
            : {}),
          ...(parsed.forPurchase !== undefined ? { forPurchase: parsed.forPurchase } : {}),
          ...(parsed.forRenewal !== undefined ? { forRenewal: parsed.forRenewal } : {}),
          ...(parsed.checkoutNote != null ? { checkoutNote: parsed.checkoutNote } : {}),
          ...(parsed.priceCurrency ? { priceCurrency: parsed.priceCurrency } : {}),
          ...(parsed.currencyPrice != null ? { currencyPrice: parsed.currencyPrice } : {}),
          enabled: parsed.enabled,
          categoryId: parsed.categoryId ?? null,
          panelId: parsed.panelId ?? null,
          serviceId: parsed.serviceId ?? null,
          ...(parsed.startOnFirstUse !== undefined
            ? { startOnFirstUse: parsed.startOnFirstUse }
            : {}),
          ...(parsed.rolloverQuota !== undefined ? { rolloverQuota: parsed.rolloverQuota } : {}),
          ...(parsed.ipLimit !== undefined ? { ipLimit: parsed.ipLimit } : {}),
          ...(parsed.speedLimitKbps !== undefined ? { speedLimitKbps: parsed.speedLimitKbps } : {}),
          ...(parsed.dataLimitResetStrategy !== undefined
            ? { dataLimitResetStrategy: parsed.dataLimitResetStrategy }
            : {}),
          ...(parsed.stockRemaining !== undefined ? { stockRemaining: parsed.stockRemaining } : {}),
          ...(parsed.maxPurchasesPerUser !== undefined
            ? { maxPurchasesPerUser: parsed.maxPurchasesPerUser }
            : {}),
        });
        onClose();
        return;
      }

      if (!initialPackage) {
        onClose();
        return;
      }

      const patch: UpdateAdminPackagePayload = {};
      if (parsed.name !== initialPackage.name) patch.name = parsed.name;
      if (parsed.gbAmount !== initialPackage.gbAmount) patch.gbAmount = parsed.gbAmount;
      if (parsed.durationDays !== initialPackage.durationDays) {
        patch.durationDays = parsed.durationDays;
      }
      const prevHours = initialPackage.durationHours ?? null;
      if (parsed.durationHours !== undefined && parsed.durationHours !== prevHours) {
        patch.durationHours = parsed.durationHours;
      }
      if (parsed.price !== initialPackage.price) patch.price = parsed.price;
      const prevFirstPurchase = initialPackage.firstPurchasePrice ?? null;
      if (
        parsed.firstPurchasePrice !== undefined &&
        parsed.firstPurchasePrice !== prevFirstPurchase
      ) {
        patch.firstPurchasePrice = parsed.firstPurchasePrice;
      }
      if (
        parsed.forPurchase !== undefined &&
        parsed.forPurchase !== (initialPackage.forPurchase !== false)
      ) {
        patch.forPurchase = parsed.forPurchase;
      }
      if (
        parsed.forRenewal !== undefined &&
        parsed.forRenewal !== (initialPackage.forRenewal !== false)
      ) {
        patch.forRenewal = parsed.forRenewal;
      }
      const prevNote = initialPackage.checkoutNote ?? null;
      if (parsed.checkoutNote !== undefined && parsed.checkoutNote !== prevNote) {
        patch.checkoutNote = parsed.checkoutNote;
      }
      const prevCurrency = initialPackage.priceCurrency === 'USDT' ? 'USDT' : 'IRT';
      if (parsed.priceCurrency && parsed.priceCurrency !== prevCurrency) {
        patch.priceCurrency = parsed.priceCurrency;
      }
      const prevCurrencyPrice = initialPackage.currencyPrice ?? null;
      if (parsed.currencyPrice !== undefined && parsed.currencyPrice !== prevCurrencyPrice) {
        patch.currencyPrice = parsed.currencyPrice;
      }
      if (parsed.enabled !== initialPackage.enabled) patch.enabled = parsed.enabled;

      const prevCat = initialPackage.categoryId ?? undefined;
      if (parsed.categoryId !== prevCat) {
        patch.categoryId = parsed.categoryId ?? null;
      }

      const prevPanel = initialPackage.panelId;
      const prevService = initialPackage.serviceId;
      if (parsed.panelId !== prevPanel || parsed.serviceId !== prevService) {
        patch.panelId = parsed.panelId ?? null;
        patch.serviceId = parsed.serviceId ?? null;
      }

      if (parsed.startOnFirstUse !== initialPackage.startOnFirstUse) {
        patch.startOnFirstUse = parsed.startOnFirstUse ?? null;
      }
      if (parsed.rolloverQuota !== initialPackage.rolloverQuota) {
        patch.rolloverQuota = parsed.rolloverQuota ?? null;
      }
      const prevIpLimit = initialPackage.ipLimit ?? null;
      if (parsed.ipLimit !== undefined && parsed.ipLimit !== prevIpLimit) {
        patch.ipLimit = parsed.ipLimit;
      }
      const prevSpeedLimit = initialPackage.speedLimitKbps ?? null;
      if (parsed.speedLimitKbps !== undefined && parsed.speedLimitKbps !== prevSpeedLimit) {
        patch.speedLimitKbps = parsed.speedLimitKbps;
      }
      const prevResetStrategy = initialPackage.dataLimitResetStrategy ?? null;
      if (
        parsed.dataLimitResetStrategy !== undefined &&
        parsed.dataLimitResetStrategy !== prevResetStrategy
      ) {
        patch.dataLimitResetStrategy = parsed.dataLimitResetStrategy;
      }
      const prevStock = initialPackage.stockRemaining ?? null;
      if (parsed.stockRemaining !== undefined && parsed.stockRemaining !== prevStock) {
        patch.stockRemaining = parsed.stockRemaining;
      }
      const prevMaxPerUser = initialPackage.maxPurchasesPerUser ?? null;
      if (
        parsed.maxPurchasesPerUser !== undefined &&
        parsed.maxPurchasesPerUser !== prevMaxPerUser
      ) {
        patch.maxPurchasesPerUser = parsed.maxPurchasesPerUser;
      }

      if (Object.keys(patch).length === 0) {
        onClose();
        return;
      }

      await onUpdate(initialPackage.id, patch);
      onClose();
    } catch {
      // error toast handled by useAdminPackages onError; keep modal open
    }
  };

  const formBannerError = fieldError('form');

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      closeOnBackdrop={!isSubmitting}
      busy={isSubmitting}
      maxWidth="lg"
      icon={
        <IconTile tone="brand" size="sm">
          <Package />
        </IconTile>
      }
      title={
        mode === 'edit' ? t('admin.packages.form.editTitle') : t('admin.packages.form.createTitle')
      }
      subtitle={
        mode === 'edit'
          ? t('admin.packages.form.editSubtitle')
          : t('admin.packages.form.createSubtitle')
      }
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onClose} disabled={isSubmitting}>
            {t('admin.packages.actions.cancel')}
          </Button>
          <Button
            type="submit"
            form="admin-package-form"
            variant="primary"
            size="sm"
            loading={isSubmitting}
          >
            {isSubmitting
              ? t('admin.packages.actions.saving')
              : mode === 'edit'
                ? t('admin.packages.actions.save')
                : t('admin.packages.actions.create')}
          </Button>
        </div>
      }
    >
      <form id="admin-package-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {formBannerError && <AlertBanner tone="danger">{formBannerError}</AlertBanner>}

        {/* Package ID */}
        <div>
          <div className="flex items-center justify-between gap-2 mb-1">
            <label htmlFor="pkg-id-input" className="text-xs font-semibold text-ink-soft">
              {t('admin.packages.form.idLabel')}
            </label>
            {mode === 'create' && (
              <button
                type="button"
                onClick={handleAutoGenerateId}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-brand-fg hover:underline cursor-pointer"
              >
                <Wand2 className="w-3 h-3" />
                {t('admin.packages.form.autoIdLabel')}
              </button>
            )}
          </div>
          <Input
            id="pkg-id-input"
            dir="ltr"
            value={values.id}
            disabled={mode === 'edit'}
            placeholder={t('admin.packages.form.idPlaceholder')}
            className="font-mono text-xs"
            onChange={(e) => setValues((prev) => ({ ...prev, id: e.target.value }))}
          />
          <p className="text-[11px] text-ink-muted mt-1 m-0">{t('admin.packages.form.idHint')}</p>
          {fieldError('id') && (
            <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('id')}</p>
          )}
        </div>

        {/* Name */}
        <div>
          <label
            htmlFor="pkg-name-input"
            className="block text-xs font-semibold text-ink-soft mb-1"
          >
            {t('admin.packages.form.nameLabel')}
          </label>
          <Input
            id="pkg-name-input"
            value={values.name}
            placeholder={t('admin.packages.form.namePlaceholder')}
            onChange={(e) => setValues((prev) => ({ ...prev, name: e.target.value }))}
          />
          <p className="text-[11px] text-ink-muted mt-1 m-0">{t('admin.packages.form.nameHint')}</p>
          {fieldError('name') && (
            <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('name')}</p>
          )}
        </div>

        {/* GB / Days / Price */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label
              htmlFor="pkg-gb-input"
              className="block text-xs font-semibold text-ink-soft mb-1"
            >
              {t('admin.packages.form.gbLabel')}
            </label>
            <Input
              id="pkg-gb-input"
              dir="ltr"
              inputMode="numeric"
              className="tnum"
              value={values.gbAmount}
              placeholder={t('admin.packages.form.gbPlaceholder')}
              onChange={(e) => setValues((prev) => ({ ...prev, gbAmount: e.target.value }))}
            />
            {fieldError('gbAmount') && (
              <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('gbAmount')}</p>
            )}
          </div>

          <div>
            <label
              htmlFor="pkg-days-input"
              className="block text-xs font-semibold text-ink-soft mb-1"
            >
              {t('admin.packages.form.daysLabel')}
            </label>
            <Input
              id="pkg-days-input"
              dir="ltr"
              inputMode="numeric"
              className="tnum"
              value={values.durationDays}
              placeholder={t('admin.packages.form.daysPlaceholder')}
              onChange={(e) => setValues((prev) => ({ ...prev, durationDays: e.target.value }))}
            />
            <div className="flex items-center gap-1 flex-wrap mt-1.5">
              {(['30', '60', '90', '365'] as const).map((days) => (
                <button
                  key={days}
                  type="button"
                  onClick={() => setValues((prev) => ({ ...prev, durationDays: days }))}
                  className={`px-1.5 py-0.5 rounded border text-[11px] font-medium tnum transition-colors cursor-pointer ${
                    values.durationDays === days
                      ? 'bg-brand-soft border-brand/40 text-brand-fg'
                      : 'bg-surface-2 border-line text-ink-muted hover:text-ink'
                  }`}
                >
                  {t('admin.packages.form.presetDays', { days })}
                </button>
              ))}
            </div>
            {fieldError('durationDays') && (
              <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('durationDays')}</p>
            )}
          </div>

          <div>
            <label
              htmlFor="pkg-price-input"
              className="block text-xs font-semibold text-ink-soft mb-1"
            >
              {t('admin.packages.form.priceLabel')}
            </label>
            <Input
              id="pkg-price-input"
              dir="ltr"
              inputMode="numeric"
              className="tnum"
              value={values.price}
              placeholder={t('admin.packages.form.pricePlaceholder')}
              onChange={(e) => setValues((prev) => ({ ...prev, price: e.target.value }))}
            />
            {fieldError('price') && (
              <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('price')}</p>
            )}
          </div>
        </div>

        {liveUnitPrice !== null && (
          <div className="px-3 py-2 rounded-ctl bg-surface-2 border border-line text-xs text-ink-soft tnum">
            {t('admin.packages.form.liveUnitPrice', {
              price: formatMoney(liveUnitPrice),
            })}
          </div>
        )}

        {/* Category */}
        <div>
          <label
            htmlFor="pkg-category-select"
            className="block text-xs font-semibold text-ink-soft mb-1"
          >
            {t('admin.packages.form.categoryLabel')}
          </label>
          <Select
            id="pkg-category-select"
            value={values.categoryId}
            onChange={(e) => setValues((prev) => ({ ...prev, categoryId: e.target.value }))}
          >
            <option value="">{t('admin.packages.form.categoryNone')}</option>
            {categories.map((cat) => {
              const label = formatBilingualPackageName(cat.name, locale).primary;
              return (
                <option key={cat.id} value={cat.id}>
                  {cat.icon ? `${cat.icon} ` : ''}
                  {label}
                  {!cat.enabled ? ` (${t('admin.packages.card.inactiveBadge')})` : ''}
                </option>
              );
            })}
          </Select>
        </div>

        {/* Panel & Service Target */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor="pkg-panel-select"
              className="block text-xs font-semibold text-ink-soft mb-1"
            >
              {t('admin.packages.form.panelLabel')}
            </label>
            <Select
              id="pkg-panel-select"
              value={values.panelId}
              onChange={(e) => handlePanelChange(e.target.value)}
            >
              <option value="">{t('admin.packages.form.panelDefaultOption')}</option>
              {targets.map((panel) => (
                <option
                  key={panel.panelId}
                  value={panel.panelId}
                  disabled={!panel.enabled && panel.panelId !== values.panelId}
                >
                  {panel.panelName}
                  {!panel.enabled ? ` (${t('admin.packages.card.panelDisabledWarning')})` : ''}
                </option>
              ))}
              {values.panelId && !targetsById.has(values.panelId) && (
                <option value={values.panelId}>
                  {t('admin.packages.card.panelMissing', { id: values.panelId })}
                </option>
              )}
            </Select>
          </div>

          <div>
            <label
              htmlFor="pkg-service-select"
              className="block text-xs font-semibold text-ink-soft mb-1"
            >
              {t('admin.packages.form.serviceLabel')}
            </label>
            <Select
              id="pkg-service-select"
              value={values.serviceId}
              disabled={!values.panelId}
              onChange={(e) => setValues((prev) => ({ ...prev, serviceId: e.target.value }))}
            >
              {!values.panelId ? (
                <option value="">{t('admin.packages.form.serviceDefaultOption')}</option>
              ) : availableServices.length === 0 ? (
                <option value={values.serviceId}>
                  {values.serviceId
                    ? t('admin.packages.card.serviceMissing', { id: values.serviceId })
                    : t('admin.packages.form.noServicesInPanel')}
                </option>
              ) : (
                <>
                  <option value="">{t('admin.packages.form.serviceDefaultOption')}</option>
                  {availableServices.map((svc) => (
                    <option key={svc.serviceId} value={String(svc.serviceId)}>
                      {svc.name} (#{svc.serviceId})
                    </option>
                  ))}
                  {values.serviceId &&
                    !availableServices.some((s) => String(s.serviceId) === values.serviceId) && (
                      <option value={values.serviceId}>
                        {t('admin.packages.card.serviceMissing', { id: values.serviceId })}
                      </option>
                    )}
                </>
              )}
            </Select>
            {values.panelId && (
              <p className="text-[11px] text-ink-muted mt-1 m-0">
                {t('admin.packages.form.serviceRequiredHint')}
              </p>
            )}
          </div>
        </div>

        {showDisabledTargetNotice && (
          <AlertBanner tone="warn">{t('admin.packages.form.targetDisabledNotice')}</AlertBanner>
        )}
        {fieldError('target') && (
          <p className="text-xs text-danger-fg m-0">{fieldError('target')}</p>
        )}

        {/* Subscription Lifecycle Overrides (synced with Telegram adm:pkg:oh / adm:pkg:ro) */}
        <div className="p-3 rounded-tile bg-surface-2 border border-line space-y-3">
          <div className="text-xs font-semibold text-ink">
            {t('admin.packages.form.lifecycleTitle')}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <span className="block text-[11px] font-medium text-ink-soft">
                {t('admin.packages.form.startOnFirstUseLabel')}
              </span>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { val: 'default', label: t('admin.packages.form.overrideSystemDefault') },
                    { val: 'true', label: t('admin.packages.form.overrideEnable') },
                    { val: 'false', label: t('admin.packages.form.overrideDisable') },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.val}
                    type="button"
                    onClick={() => setValues((prev) => ({ ...prev, startOnFirstUse: opt.val }))}
                    className={`h-8 px-1.5 rounded-ctl border text-[11px] font-medium cursor-pointer transition-colors truncate ${
                      (values.startOnFirstUse ?? 'default') === opt.val
                        ? 'bg-brand-soft border-brand/40 text-brand-fg font-semibold'
                        : 'bg-surface border-line text-ink-muted hover:text-ink'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="block text-[11px] font-medium text-ink-soft">
                {t('admin.packages.form.rolloverQuotaLabel')}
              </span>
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    { val: 'default', label: t('admin.packages.form.overrideSystemDefault') },
                    { val: 'true', label: t('admin.packages.form.overrideEnable') },
                    { val: 'false', label: t('admin.packages.form.overrideDisable') },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.val}
                    type="button"
                    onClick={() => setValues((prev) => ({ ...prev, rolloverQuota: opt.val }))}
                    className={`h-8 px-1.5 rounded-ctl border text-[11px] font-medium cursor-pointer transition-colors truncate ${
                      (values.rolloverQuota ?? 'default') === opt.val
                        ? 'bg-brand-soft border-brand/40 text-brand-fg font-semibold'
                        : 'bg-surface border-line text-ink-muted hover:text-ink'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Rebecca Panel Limits (IP, Speed, Traffic Reset Strategy) */}
        <div className="p-3 rounded-tile bg-surface-2 border border-line space-y-3">
          <div className="text-xs font-semibold text-ink">
            {t('admin.packages.form.rebeccaLimitsTitle')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label
                htmlFor="pkg-ip-limit-input"
                className="block text-[11px] font-medium text-ink-soft mb-1"
              >
                {t('admin.packages.form.ipLimitLabel')}
              </label>
              <Input
                id="pkg-ip-limit-input"
                dir="ltr"
                inputMode="numeric"
                className="tnum"
                value={values.ipLimit ?? ''}
                placeholder={t('admin.packages.form.ipLimitPlaceholder')}
                onChange={(e) => setValues((prev) => ({ ...prev, ipLimit: e.target.value }))}
              />
              {fieldError('ipLimit') && (
                <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('ipLimit')}</p>
              )}
            </div>

            <div>
              <label
                htmlFor="pkg-speed-limit-input"
                className="block text-[11px] font-medium text-ink-soft mb-1"
              >
                {t('admin.packages.form.speedLimitLabel')}
              </label>
              <Input
                id="pkg-speed-limit-input"
                dir="ltr"
                inputMode="numeric"
                className="tnum"
                value={values.speedLimitKbps ?? ''}
                placeholder={t('admin.packages.form.speedLimitPlaceholder')}
                onChange={(e) => setValues((prev) => ({ ...prev, speedLimitKbps: e.target.value }))}
              />
              {fieldError('speedLimitKbps') && (
                <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('speedLimitKbps')}</p>
              )}
            </div>

            <div>
              <label
                htmlFor="pkg-reset-strategy-select"
                className="block text-[11px] font-medium text-ink-soft mb-1"
              >
                {t('admin.packages.form.resetStrategyLabel')}
              </label>
              <Select
                id="pkg-reset-strategy-select"
                value={values.dataLimitResetStrategy ?? ''}
                onChange={(e) =>
                  setValues((prev) => ({
                    ...prev,
                    dataLimitResetStrategy: e.target
                      .value as PackageFormValues['dataLimitResetStrategy'],
                  }))
                }
              >
                <option value="">{t('admin.packages.form.resetStrategyDefault')}</option>
                <option value="no_reset">{t('admin.packages.form.resetStrategyNoReset')}</option>
                <option value="day">{t('admin.packages.form.resetStrategyDay')}</option>
                <option value="week">{t('admin.packages.form.resetStrategyWeek')}</option>
                <option value="month">{t('admin.packages.form.resetStrategyMonth')}</option>
                <option value="year">{t('admin.packages.form.resetStrategyYear')}</option>
              </Select>
            </div>
          </div>
        </div>

        {/* Inventory & Purchase Limits */}
        <div className="p-3 rounded-tile bg-surface-2 border border-line space-y-3">
          <div className="text-xs font-semibold text-ink">
            {t('admin.packages.form.inventoryTitle')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="pkg-stock-input"
                className="block text-[11px] font-medium text-ink-soft mb-1"
              >
                {t('admin.packages.form.stockRemainingLabel')}
              </label>
              <Input
                id="pkg-stock-input"
                dir="ltr"
                inputMode="numeric"
                className="tnum"
                value={values.stockRemaining ?? ''}
                placeholder={t('admin.packages.form.stockRemainingPlaceholder')}
                onChange={(e) => setValues((prev) => ({ ...prev, stockRemaining: e.target.value }))}
              />
              <p className="text-[11px] text-ink-muted mt-1 m-0">
                {t('admin.packages.form.stockRemainingHint')}
              </p>
              {fieldError('stockRemaining') && (
                <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('stockRemaining')}</p>
              )}
            </div>

            <div>
              <label
                htmlFor="pkg-max-user-input"
                className="block text-[11px] font-medium text-ink-soft mb-1"
              >
                {t('admin.packages.form.maxPerUserLabel')}
              </label>
              <Input
                id="pkg-max-user-input"
                dir="ltr"
                inputMode="numeric"
                className="tnum"
                value={values.maxPurchasesPerUser ?? ''}
                placeholder={t('admin.packages.form.maxPerUserPlaceholder')}
                onChange={(e) =>
                  setValues((prev) => ({ ...prev, maxPurchasesPerUser: e.target.value }))
                }
              />
              <p className="text-[11px] text-ink-muted mt-1 m-0">
                {t('admin.packages.form.maxPerUserHint')}
              </p>
              {fieldError('maxPurchasesPerUser') && (
                <p className="text-xs text-danger-fg mt-1 m-0">
                  {fieldError('maxPurchasesPerUser')}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Pricing, Visibility, Hourly Mode & Checkout Note */}
        <div className="p-3 rounded-tile bg-surface-2 border border-line space-y-3">
          <div className="text-xs font-semibold text-ink">
            {t('admin.packages.form.advancedPricingTitle')}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="pkg-price-currency-select"
                className="block text-[11px] font-medium text-ink-soft mb-1"
              >
                {t('admin.packages.form.priceCurrencyLabel')}
              </label>
              <Select
                id="pkg-price-currency-select"
                value={values.priceCurrency ?? 'IRT'}
                onChange={(e) =>
                  setValues((prev) => ({
                    ...prev,
                    priceCurrency: e.target.value === 'USDT' ? 'USDT' : 'IRT',
                  }))
                }
              >
                <option value="IRT">{t('admin.packages.form.priceCurrencyIrt')}</option>
                <option value="USDT">{t('admin.packages.form.priceCurrencyUsdt')}</option>
              </Select>
            </div>

            {values.priceCurrency === 'USDT' ? (
              <div>
                <label
                  htmlFor="pkg-currency-price-input"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.packages.form.currencyPriceLabel')}
                </label>
                <Input
                  id="pkg-currency-price-input"
                  dir="ltr"
                  inputMode="decimal"
                  className="tnum"
                  value={values.currencyPrice ?? ''}
                  placeholder={t('admin.packages.form.currencyPricePlaceholder')}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, currencyPrice: e.target.value }))
                  }
                />
                <p className="text-[11px] text-ink-muted mt-1 m-0">
                  {t('admin.packages.form.currencyPriceHint')}
                </p>
                {fieldError('currencyPrice') && (
                  <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('currencyPrice')}</p>
                )}
              </div>
            ) : (
              <div>
                <label
                  htmlFor="pkg-first-purchase-input"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.packages.form.firstPurchasePriceLabel')}
                </label>
                <Input
                  id="pkg-first-purchase-input"
                  dir="ltr"
                  inputMode="numeric"
                  className="tnum"
                  value={values.firstPurchasePrice ?? ''}
                  placeholder={t('admin.packages.form.firstPurchasePricePlaceholder')}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, firstPurchasePrice: e.target.value }))
                  }
                />
                <p className="text-[11px] text-ink-muted mt-1 m-0">
                  {t('admin.packages.form.firstPurchasePriceHint')}
                </p>
                {fieldError('firstPurchasePrice') && (
                  <p className="text-xs text-danger-fg mt-1 m-0">
                    {fieldError('firstPurchasePrice')}
                  </p>
                )}
              </div>
            )}
          </div>

          {values.priceCurrency === 'USDT' &&
            (currencyRate && currencyRate.fresh ? (
              usdtPreviewToman !== null && (
                <div className="p-2.5 rounded-ctl bg-ok-soft/60 border border-ok/25 text-xs text-ink space-y-1">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-semibold text-ok-fg">
                      {t('admin.packages.form.usdtLivePreviewTitle')}
                    </span>
                    <strong className="font-bold text-ink tnum">
                      <bdi dir="ltr">{formatMoney(usdtPreviewToman)}</bdi> {t('common.currency')}
                    </strong>
                  </div>
                  <div className="text-[11px] text-ink-soft tnum">
                    {t('admin.packages.form.usdtLivePreviewMeta', {
                      rate: formatMoney(currencyRate.rateToman),
                      step: formatNumber(currencyRate.roundingStep ?? currencyRoundingStep),
                    })}
                  </div>
                </div>
              )
            ) : (
              <AlertBanner tone="warn">
                {t('admin.packages.form.usdtRateUnavailableWarn')}
              </AlertBanner>
            ))}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="pkg-duration-hours-input"
                className="block text-[11px] font-medium text-ink-soft mb-1"
              >
                {t('admin.packages.form.durationHoursLabel')}
              </label>
              <Input
                id="pkg-duration-hours-input"
                dir="ltr"
                inputMode="numeric"
                className="tnum"
                value={values.durationHours ?? ''}
                placeholder={t('admin.packages.form.durationHoursPlaceholder')}
                onChange={(e) => setValues((prev) => ({ ...prev, durationHours: e.target.value }))}
              />
              <p className="text-[11px] text-ink-muted mt-1 m-0">
                {t('admin.packages.form.durationHoursHint')}
              </p>
              {fieldError('durationHours') && (
                <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('durationHours')}</p>
              )}
            </div>

            {values.priceCurrency === 'USDT' && (
              <div>
                <label
                  htmlFor="pkg-first-purchase-usdt-input"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.packages.form.firstPurchasePriceLabel')}
                </label>
                <Input
                  id="pkg-first-purchase-usdt-input"
                  dir="ltr"
                  inputMode="numeric"
                  className="tnum"
                  value={values.firstPurchasePrice ?? ''}
                  placeholder={t('admin.packages.form.firstPurchasePricePlaceholder')}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, firstPurchasePrice: e.target.value }))
                  }
                />
                {fieldError('firstPurchasePrice') && (
                  <p className="text-xs text-danger-fg mt-1 m-0">
                    {fieldError('firstPurchasePrice')}
                  </p>
                )}
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="pkg-checkout-note-input"
              className="block text-[11px] font-medium text-ink-soft mb-1"
            >
              {t('admin.packages.form.checkoutNoteLabel')}
            </label>
            <Input
              id="pkg-checkout-note-input"
              value={values.checkoutNote ?? ''}
              maxLength={300}
              placeholder={t('admin.packages.form.checkoutNotePlaceholder')}
              onChange={(e) => setValues((prev) => ({ ...prev, checkoutNote: e.target.value }))}
            />
            {fieldError('checkoutNote') && (
              <p className="text-xs text-danger-fg mt-1 m-0">{fieldError('checkoutNote')}</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
            <div className="flex items-center justify-between gap-2 p-2.5 rounded-ctl bg-surface border border-line">
              <span className="text-xs font-medium text-ink">
                {t('admin.packages.form.forPurchaseLabel')}
              </span>
              <Switch
                checked={values.forPurchase !== false}
                onChange={(checked) => setValues((prev) => ({ ...prev, forPurchase: checked }))}
                ariaLabel={t('admin.packages.form.forPurchaseLabel')}
              />
            </div>
            <div className="flex items-center justify-between gap-2 p-2.5 rounded-ctl bg-surface border border-line">
              <span className="text-xs font-medium text-ink">
                {t('admin.packages.form.forRenewalLabel')}
              </span>
              <Switch
                checked={values.forRenewal !== false}
                onChange={(checked) => setValues((prev) => ({ ...prev, forRenewal: checked }))}
                ariaLabel={t('admin.packages.form.forRenewalLabel')}
              />
            </div>
          </div>
        </div>

        {/* Enabled Toggle */}
        <div className="flex items-center justify-between gap-3 p-3 rounded-tile bg-surface-2 border border-line">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-ink">
              {t('admin.packages.form.enabledLabel')}
            </div>
            <div className="text-[11px] text-ink-muted mt-0.5">
              {t('admin.packages.form.enabledHint')}
            </div>
          </div>
          <Switch
            checked={values.enabled}
            onChange={(checked) => setValues((prev) => ({ ...prev, enabled: checked }))}
            ariaLabel={t('admin.packages.form.enabledLabel')}
          />
        </div>
      </form>
    </Modal>
  );
};
