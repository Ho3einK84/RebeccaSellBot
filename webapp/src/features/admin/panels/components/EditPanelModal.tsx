import React, { useState, useEffect } from 'react';
import { CalendarClock, PackageCheck, Save, Settings, Users, X } from 'lucide-react';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Input } from '@/shared/components/ui/Input.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import type { PanelSummary } from '@/shared/types/admin.js';
import type { UpdatePanelPayload } from '@/shared/types/api.js';

interface EditPanelModalProps {
  panel: PanelSummary | null;
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (payload: UpdatePanelPayload) => Promise<void>;
  loading: boolean;
}

export const EditPanelModal: React.FC<EditPanelModalProps> = ({
  panel,
  isOpen,
  onClose,
  onSubmit,
  loading,
}) => {
  const { t } = useLanguage();
  const { formatNumber } = useFormatters();

  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [maxConfigs, setMaxConfigs] = useState('');
  const [stockRemaining, setStockRemaining] = useState('');
  const [dailyCreateLimit, setDailyCreateLimit] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (panel) {
      setName(panel.name);
      setBaseUrl(panel.baseUrl || '');
      setApiKey('');
      setClearApiKey(false);
      setMaxConfigs(panel.maxConfigs != null ? String(panel.maxConfigs) : '');
      setStockRemaining(panel.stockRemaining != null ? String(panel.stockRemaining) : '');
      setDailyCreateLimit(panel.dailyCreateLimit != null ? String(panel.dailyCreateLimit) : '');
      setValidationError(null);
    }
  }, [panel]);

  const parseOptionalLimit = (raw: string): { ok: true; value: number | null } | { ok: false } => {
    const normalized = normalizeInputDigits(raw).trim();
    if (!normalized) return { ok: true, value: null };
    if (!/^\d+$/u.test(normalized)) return { ok: false };
    const n = Number(normalized);
    if (!Number.isSafeInteger(n) || n < 0 || n > 2_147_483_647) return { ok: false };
    return { ok: true, value: n };
  };

  if (!panel) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError(t('admin.panels.validationNameRequired'));
      return;
    }

    const trimmedUrl = baseUrl.trim();
    if (!trimmedUrl) {
      setValidationError(t('admin.panels.validationUrlRequired'));
      return;
    }
    if (!trimmedUrl.startsWith('http://') && !trimmedUrl.startsWith('https://')) {
      setValidationError(t('admin.panels.validationUrlScheme'));
      return;
    }

    const parsedMax = parseOptionalLimit(maxConfigs);
    const parsedStock = parseOptionalLimit(stockRemaining);
    const parsedDaily = parseOptionalLimit(dailyCreateLimit);
    if (!parsedMax.ok || !parsedStock.ok || !parsedDaily.ok) {
      setValidationError(t('admin.panels.validationLimitInvalid'));
      return;
    }

    try {
      const normalizedExistingUrl = (panel.baseUrl || '').trim().replace(/\/+$/u, '');
      const normalizedNextUrl = trimmedUrl.replace(/\/+$/u, '');
      await onSubmit({
        name: trimmedName,
        ...(normalizedNextUrl !== normalizedExistingUrl ? { baseUrl: trimmedUrl } : {}),
        apiKey: clearApiKey ? null : apiKey.trim() || undefined,
        maxConfigs: parsedMax.value,
        stockRemaining: parsedStock.value,
        dailyCreateLimit: parsedDaily.value,
      });
      onClose();
    } catch (err: unknown) {
      setValidationError(mapApiErrorToMessage(err, t, 'admin.notifications.saveFailed'));
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      closeOnBackdrop={!loading}
      title={t('admin.panels.editModalTitle')}
      subtitle={panel.name}
      icon={
        <IconTile tone="brand" size="sm">
          <Settings />
        </IconTile>
      }
      maxWidth="md"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            form="edit-panel-form"
            variant="primary"
            loading={loading}
            icon={<Save className="w-4 h-4" />}
          >
            <span>{t('admin.panels.saveChangesButton')}</span>
          </Button>
        </div>
      }
    >
      <form id="edit-panel-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {validationError && <AlertBanner tone="danger">{validationError}</AlertBanner>}

        <div className="space-y-1.5 text-start">
          <label className="block text-xs font-semibold text-ink">
            {t('admin.panels.nameField')} <span className="text-danger-fg">*</span>
          </label>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={loading}
            maxLength={80}
            autoFocus
          />
        </div>

        <div className="space-y-1.5 text-start">
          <label className="block text-xs font-semibold text-ink">
            {t('admin.panels.urlField')} <span className="text-danger-fg">*</span>
          </label>
          <Input
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            dir="ltr"
            disabled={loading}
          />
        </div>

        <div className="space-y-1.5 text-start">
          <label className="block text-xs font-semibold text-ink">
            {t('admin.panels.apiKeyField')}
          </label>
          <Input
            type="password"
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              if (clearApiKey) setClearApiKey(false);
            }}
            placeholder={t('admin.panels.apiKeyEditPlaceholder')}
            dir="ltr"
            disabled={loading || clearApiKey}
          />
          <span className="block text-[11px] text-ink-soft">
            {t('admin.panels.apiKeyEditHelp')}
          </span>
          <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={clearApiKey}
              onChange={(e) => {
                setClearApiKey(e.target.checked);
                if (e.target.checked) setApiKey('');
              }}
              disabled={loading}
              className="rs-checkbox cursor-pointer"
            />
            <span className="text-xs text-ink-soft">{t('admin.panels.clearApiKeyOption')}</span>
          </label>
        </div>

        {/* Capacity & Limits */}
        <div className="rounded-2xl border border-line bg-surface-2/65 p-3.5 space-y-3 text-start">
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-ink">
              {t('admin.panels.capacitySectionTitle')}
            </div>
            <p className="text-[11px] text-ink-muted m-0 leading-relaxed">
              {t('admin.panels.capacitySectionHint')}
            </p>
          </div>
          <div className="space-y-2.5">
            <div className="rounded-xl bg-surface border border-line/80 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                  <Users className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                  <span>{t('admin.panels.maxConfigsField')}</span>
                </label>
                {panel.activeConfigsCount !== undefined && (
                  <span className="text-[11px] font-medium text-ink-muted tnum bg-surface-2 px-2 py-0.5 rounded-full">
                    {t('admin.panels.currentCountInline', {
                      count: formatNumber(panel.activeConfigsCount),
                    })}
                  </span>
                )}
              </div>
              <div className="relative">
                <Input
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  className="tnum h-10 pe-9"
                  value={maxConfigs}
                  onChange={(e) =>
                    setMaxConfigs(normalizeInputDigits(e.target.value).replace(/[^0-9]/g, ''))
                  }
                  placeholder={t('admin.panels.unlimitedPlaceholder')}
                  disabled={loading}
                />
                {maxConfigs && (
                  <button
                    type="button"
                    aria-label={t('admin.panels.clearFieldAria')}
                    onClick={() => setMaxConfigs('')}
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
            <div className="rounded-xl bg-surface border border-line/80 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                  <PackageCheck className="w-3.5 h-3.5 text-ok-fg shrink-0" />
                  <span>{t('admin.panels.stockRemainingField')}</span>
                </label>
                {!stockRemaining.trim() && (
                  <span className="text-[11px] font-medium text-ink-muted bg-surface-2 px-2 py-0.5 rounded-full">
                    {t('admin.panels.unlimitedLabel')}
                  </span>
                )}
              </div>
              <div className="relative">
                <Input
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  className="tnum h-10 pe-9"
                  value={stockRemaining}
                  onChange={(e) =>
                    setStockRemaining(normalizeInputDigits(e.target.value).replace(/[^0-9]/g, ''))
                  }
                  placeholder={t('admin.panels.zeroStopsPlaceholder')}
                  disabled={loading}
                />
                {stockRemaining && (
                  <button
                    type="button"
                    aria-label={t('admin.panels.clearFieldAria')}
                    onClick={() => setStockRemaining('')}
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
            <div className="rounded-xl bg-surface border border-line/80 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                  <CalendarClock className="w-3.5 h-3.5 text-info-fg shrink-0" />
                  <span>{t('admin.panels.dailyCreateLimitField')}</span>
                </label>
                {panel.todayCreatedCount !== undefined && (
                  <span className="text-[11px] font-medium text-ink-muted tnum bg-surface-2 px-2 py-0.5 rounded-full">
                    {t('admin.panels.todayCountInline', {
                      count: formatNumber(panel.todayCreatedCount),
                    })}
                  </span>
                )}
              </div>
              <div className="relative">
                <Input
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  className="tnum h-10 pe-9"
                  value={dailyCreateLimit}
                  onChange={(e) =>
                    setDailyCreateLimit(normalizeInputDigits(e.target.value).replace(/[^0-9]/g, ''))
                  }
                  placeholder={t('admin.panels.zeroStopsPlaceholder')}
                  disabled={loading}
                />
                {dailyCreateLimit && (
                  <button
                    type="button"
                    aria-label={t('admin.panels.clearFieldAria')}
                    onClick={() => setDailyCreateLimit('')}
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
        </div>
      </form>
    </Modal>
  );
};
