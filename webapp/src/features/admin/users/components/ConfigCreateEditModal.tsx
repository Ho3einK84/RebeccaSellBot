import React, { useEffect, useMemo, useState } from 'react';
import { Server, Check } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Skeleton } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { RebeccaDataLimitResetStrategy, UserConfigItem } from '@/shared/types/admin.js';

interface ConfigCreateEditModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  telegramId: number;
  existingConfig?: UserConfigItem | null;
  onClose: () => void;
  onSaved: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

const GB_PRESETS = [0, 20, 50, 100];
const CREATE_DAYS_PRESETS = [0, 15, 30, 90];
const EDIT_DAYS_PRESETS = [7, 15, 30, 90];

export const ConfigCreateEditModal: React.FC<ConfigCreateEditModalProps> = ({
  isOpen,
  mode,
  telegramId,
  existingConfig,
  onClose,
  onSaved,
  onNotify,
}) => {
  const { locale } = useLanguage();
  const { formatNumber } = useFormatters();
  const isFa = locale === 'fa';

  const { data: panelsData, isLoading: loadingPanels } = useQuery({
    queryKey: queryKeys.panels,
    queryFn: () => api.getAdminPanels(),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const panels = useMemo(
    () => (panelsData?.panels ?? []).filter((p) => p.enabled),
    [panelsData?.panels]
  );

  const [panelId, setPanelId] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [serviceDirty, setServiceDirty] = useState(false);
  const [configUsername, setConfigUsername] = useState('');
  const [gbStr, setGbStr] = useState('30');
  const [gbDirty, setGbDirty] = useState(false);
  const [daysStr, setDaysStr] = useState('30');
  const [ipLimitStr, setIpLimitStr] = useState('0');
  const [speedLimitStr, setSpeedLimitStr] = useState('');
  const [resetStrategy, setResetStrategy] = useState<RebeccaDataLimitResetStrategy>('no_reset');
  const [resetStrategyDirty, setResetStrategyDirty] = useState(false);
  const [status, setStatus] = useState<'active' | 'disabled' | 'on_hold'>('active');
  const [statusDirty, setStatusDirty] = useState(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Initialize form state when modal opens
  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setGbDirty(false);
    setStatusDirty(false);
    setServiceDirty(false);
    setResetStrategyDirty(false);
    if (mode === 'create') {
      setConfigUsername('');
      setGbStr('30');
      setDaysStr('30');
      setIpLimitStr('0');
      setSpeedLimitStr('');
      setResetStrategy('no_reset');
      setStatus('active');
      setNote('');
    } else if (existingConfig) {
      setPanelId(existingConfig.panelId);
      setServiceId(String(existingConfig.serviceId));
      setConfigUsername(existingConfig.configUsername);
      setGbStr(
        existingConfig.panelDataLimit && existingConfig.panelDataLimit > 0
          ? String(Math.round((existingConfig.panelDataLimit / 1024 ** 3) * 10) / 10)
          : '0'
      );
      setDaysStr('0');
      setIpLimitStr('');
      setSpeedLimitStr('');
      setResetStrategy('no_reset');
      setStatus(
        existingConfig.panelStatus === 'disabled'
          ? 'disabled'
          : existingConfig.panelStatus === 'on_hold'
            ? 'on_hold'
            : 'active'
      );
      setNote('');
    }
  }, [isOpen, mode, existingConfig]);

  // Select default panel/service as soon as panels load in create mode
  useEffect(() => {
    if (!isOpen || mode !== 'create' || panels.length === 0) return;
    if (panelId && panels.some((p) => p.id === panelId)) return;
    const def = panels.find((p) => p.isDefault) ?? panels[0];
    if (def) {
      setPanelId(def.id);
      const defSvc = def.services?.find((s) => s.isDefault) ?? def.services?.[0];
      setServiceId(defSvc ? String(defSvc.serviceId) : '');
    }
  }, [isOpen, mode, panels, panelId]);

  const selectedPanel =
    (panelsData?.panels ?? []).find((p) => p.id === panelId) ??
    panels.find((p) => p.id === panelId);

  const parseNumericField = (raw: string): number | null | typeof Number.NaN => {
    const clean = normalizeInputDigits(raw)
      .trim()
      .replace(/٫/gu, '.')
      .replace(/[,٬،_\s]/gu, '');
    if (clean === '') return null;
    const n = Number(clean);
    return Number.isFinite(n) ? n : Number.NaN;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const parsedGb = parseNumericField(gbStr);
    const parsedDays = parseNumericField(daysStr);
    const parsedIp = parseNumericField(ipLimitStr);
    const parsedSpeed = parseNumericField(speedLimitStr);
    const trimmedUsername = configUsername.trim();

    if (Number.isNaN(parsedGb) || (parsedGb !== null && parsedGb < 0)) {
      setError(
        isFa
          ? 'مقدار حجم ترافیک نامعتبر است (عدد نامنفی وارد کنید).'
          : 'Invalid traffic limit (must be >= 0).'
      );
      return;
    }
    if (Number.isNaN(parsedDays)) {
      setError(isFa ? 'تعداد روز نامعتبر است.' : 'Invalid duration days.');
      return;
    }
    if (mode === 'create' && parsedDays !== null && parsedDays < 0) {
      setError(isFa ? 'مدت سرویس نمی‌تواند منفی باشد.' : 'Duration cannot be negative.');
      return;
    }
    if (mode === 'create' && status === 'on_hold' && (!parsedDays || parsedDays <= 0)) {
      setError(
        isFa
          ? 'سرویس «شروع با اولین اتصال» نیاز به مدت روز بیشتر از صفر دارد.'
          : 'On-Hold services require duration days > 0.'
      );
      return;
    }
    if (
      Number.isNaN(parsedIp) ||
      (parsedIp !== null && (!Number.isSafeInteger(parsedIp) || parsedIp < 0 || parsedIp > 1000))
    ) {
      setError(
        isFa
          ? 'محدودیت IP باید عدد صحیح بین ۰ تا ۱۰۰۰ باشد.'
          : 'IP limit must be an integer between 0 and 1000.'
      );
      return;
    }
    if (
      Number.isNaN(parsedSpeed) ||
      (parsedSpeed !== null &&
        (!Number.isSafeInteger(parsedSpeed) || parsedSpeed < 0 || parsedSpeed > 10_000_000))
    ) {
      setError(
        isFa
          ? 'محدودیت سرعت باید عدد صحیح بر حسب Kbps باشد (۰ = نامحدود).'
          : 'Speed limit must be an integer in Kbps (0 = unlimited).'
      );
      return;
    }
    if (
      mode === 'edit' &&
      existingConfig &&
      trimmedUsername &&
      trimmedUsername !== existingConfig.configUsername &&
      !/^[A-Za-z0-9._@-]{3,32}$/u.test(trimmedUsername)
    ) {
      setError(
        isFa
          ? 'نام کاربری جدید باید بین ۳ تا ۳۲ کاراکتر لاتین مجاز باشد.'
          : 'New username must be 3–32 characters (letters, digits, . _ @ -).'
      );
      return;
    }

    setSaving(true);
    setError(null);
    try {
      if (mode === 'create') {
        if (!panelId) {
          setError(isFa ? 'هیچ پنل فعالی انتخاب نشده است.' : 'No enabled panel selected.');
          setSaving(false);
          return;
        }
        await api.adminCreateUserConfig(telegramId, {
          panelId,
          serviceId: serviceId ? Number(serviceId) : undefined,
          configUsername: trimmedUsername || undefined,
          gbAmount: parsedGb && parsedGb > 0 ? parsedGb : null,
          durationDays: parsedDays && parsedDays > 0 ? parsedDays : null,
          ipLimit: parsedIp !== null && parsedIp > 0 ? parsedIp : undefined,
          speedLimitKbps: parsedSpeed !== null && parsedSpeed > 0 ? parsedSpeed : undefined,
          dataLimitResetStrategy: resetStrategy !== 'no_reset' ? resetStrategy : undefined,
          status: status === 'on_hold' ? 'on_hold' : 'active',
          note: note.trim() || undefined,
        });
        onNotify(
          isFa ? 'سرویس جدید روی پنل Rebecca ساخته شد' : 'Service created on Rebecca panel',
          'success'
        );
      } else if (existingConfig) {
        const parsedServiceId = serviceId ? Number(serviceId) : undefined;
        const updatePayload: Parameters<typeof api.adminUpdateUserConfig>[2] = {
          panelId: existingConfig.panelId,
          ...(serviceDirty &&
          parsedServiceId &&
          Number.isSafeInteger(parsedServiceId) &&
          parsedServiceId !== existingConfig.serviceId
            ? { serviceId: parsedServiceId }
            : {}),
          ...(trimmedUsername && trimmedUsername !== existingConfig.configUsername
            ? { newUsername: trimmedUsername }
            : {}),
          ...(gbDirty && parsedGb !== null ? { dataLimitGb: parsedGb } : {}),
          ...(resetStrategyDirty ? { dataLimitResetStrategy: resetStrategy } : {}),
          ...(parsedDays !== null && parsedDays !== 0
            ? { extendDays: Math.trunc(parsedDays) }
            : {}),
          ...(parsedIp !== null ? { ipLimit: parsedIp } : {}),
          ...(parsedSpeed !== null ? { speedLimitKbps: parsedSpeed } : {}),
          ...(statusDirty ? { status } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        };
        await api.adminUpdateUserConfig(telegramId, existingConfig.configUsername, updatePayload);
        onNotify(
          isFa ? 'تغییرات سرویس روی پنل اعمال شد' : 'Service updated on Rebecca panel',
          'success'
        );
      }
      onSaved();
      onClose();
    } catch (err: unknown) {
      setError(
        err instanceof Error ? err.message : isFa ? 'عملیات ناموفق بود' : 'Operation failed'
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="md"
      title={
        mode === 'create'
          ? isFa
            ? 'ساخت سرویس جدید روی پنل'
            : 'Create Panel Service'
          : isFa
            ? `ویرایش سرویس — ${existingConfig?.configUsername ?? ''}`
            : `Edit Service — ${existingConfig?.configUsername ?? ''}`
      }
      icon={
        <IconTile tone="brand" size="sm">
          <Server />
        </IconTile>
      }
      footer={
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            {isFa ? 'انصراف' : 'Cancel'}
          </Button>
          <Button
            type="submit"
            form="admin-config-form"
            variant="primary"
            className="flex-1"
            loading={saving}
            disabled={saving || (mode === 'create' && (loadingPanels || panels.length === 0))}
          >
            <Check className="w-3.5 h-3.5" />
            <span>
              {mode === 'create'
                ? isFa
                  ? 'ساخت سرویس'
                  : 'Create'
                : isFa
                  ? 'ذخیره تغییرات'
                  : 'Save'}
            </span>
          </Button>
        </div>
      }
    >
      <form
        id="admin-config-form"
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3.5 text-start"
      >
        {mode === 'create' && (
          <>
            {loadingPanels ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Skeleton className="h-11 w-full rounded-ctl" />
                <Skeleton className="h-11 w-full rounded-ctl" />
              </div>
            ) : panels.length === 0 ? (
              <AlertBanner tone="warn">
                {isFa ? 'هیچ پنل فعالی برای ساخت سرویس یافت نشد.' : 'No enabled panels available.'}
              </AlertBanner>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-ink block">
                    {isFa ? 'پنل Rebecca' : 'Rebecca Panel'}
                  </label>
                  <Select
                    value={panelId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setPanelId(nextId);
                      const p = panels.find((item) => item.id === nextId);
                      const firstSvc = p?.services?.find((s) => s.isDefault) ?? p?.services?.[0];
                      setServiceId(firstSvc ? String(firstSvc.serviceId) : '');
                    }}
                  >
                    {panels.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-semibold text-ink block">
                    {isFa ? 'سرویس پنل' : 'Panel Service'}
                  </label>
                  <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
                    {(selectedPanel?.services ?? []).map((s) => (
                      <option key={s.serviceId} value={String(s.serviceId)}>
                        {s.name} (#{s.serviceId})
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
            )}

            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {isFa ? 'نام کاربری دلخواه (خالی = خودکار)' : 'Custom Username (empty = auto)'}
              </label>
              <Input
                dir="ltr"
                placeholder={isFa ? 'خودکار' : 'auto'}
                value={configUsername}
                onChange={(e) => setConfigUsername(e.target.value)}
              />
            </div>
          </>
        )}

        {mode === 'edit' && existingConfig && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {isFa ? 'نام کاربری (تغییر نام ایمن)' : 'Username (safe rename)'}
              </label>
              <Input
                dir="ltr"
                value={configUsername}
                onChange={(e) => setConfigUsername(e.target.value)}
                maxLength={32}
              />
            </div>

            {selectedPanel && selectedPanel.services.length > 0 && (
              <div className="space-y-1">
                <label className="text-xs font-semibold text-ink block">
                  {isFa ? 'سرویس پنل' : 'Panel Service'}
                </label>
                <Select
                  value={serviceId}
                  onChange={(e) => {
                    setServiceId(e.target.value);
                    setServiceDirty(true);
                  }}
                >
                  {selectedPanel.services.map((s) => (
                    <option key={s.serviceId} value={String(s.serviceId)}>
                      {s.name} (#{s.serviceId})
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'حجم (گیگابایت · ۰ = نامحدود)' : 'Traffic Limit (GB · 0 = unlimited)'}
            </label>
            <Input
              dir="ltr"
              inputMode="decimal"
              value={gbStr}
              onChange={(e) => {
                setGbStr(e.target.value);
                setGbDirty(true);
              }}
            />
            <div className="flex flex-wrap gap-1">
              {GB_PRESETS.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => {
                    setGbStr(String(v));
                    setGbDirty(true);
                  }}
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium border border-line bg-surface-2 text-ink-soft hover:border-brand/40 hover:text-brand-fg cursor-pointer transition-colors tnum"
                >
                  {v === 0
                    ? isFa
                      ? 'نامحدود'
                      : 'Unlimited'
                    : isFa
                      ? `${formatNumber(v)} گیگ`
                      : `${v} GB`}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-ink block">
              {mode === 'create'
                ? isFa
                  ? 'مدت (روز · ۰ = نامحدود)'
                  : 'Duration (days · 0 = unlimited)'
                : isFa
                  ? 'افزودن یا کاهش روز (+/-)'
                  : 'Extend / Adjust Days (+/-)'}
            </label>
            <Input
              dir="ltr"
              inputMode="text"
              value={daysStr}
              onChange={(e) => setDaysStr(e.target.value)}
            />
            <div className="flex flex-wrap gap-1">
              {(mode === 'create' ? CREATE_DAYS_PRESETS : EDIT_DAYS_PRESETS).map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setDaysStr(String(v))}
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium border border-line bg-surface-2 text-ink-soft hover:border-brand/40 hover:text-brand-fg cursor-pointer transition-colors tnum"
                >
                  {v === 0
                    ? isFa
                      ? 'نامحدود'
                      : 'Unlimited'
                    : mode === 'edit'
                      ? isFa
                        ? `+${formatNumber(v)} روز`
                        : `+${v}d`
                      : isFa
                        ? `${formatNumber(v)} روز`
                        : `${v}d`}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'محدودیت IP (۰ = نامحدود)' : 'IP Limit (0 = unlimited)'}
            </label>
            <Input
              dir="ltr"
              inputMode="numeric"
              placeholder={mode === 'edit' ? (isFa ? 'بدون تغییر' : 'unchanged') : '0'}
              value={ipLimitStr}
              onChange={(e) => setIpLimitStr(e.target.value)}
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'وضعیت سرویس' : 'Status'}
            </label>
            <Select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as 'active' | 'disabled' | 'on_hold');
                setStatusDirty(true);
              }}
            >
              <option value="active">{isFa ? 'فعال' : 'Active'}</option>
              <option value="on_hold">{isFa ? 'شروع با اولین اتصال' : 'On-Hold'}</option>
              {mode === 'edit' && <option value="disabled">{isFa ? 'غیرفعال' : 'Disabled'}</option>}
            </Select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'محدودیت سرعت (Kbps · ۰ = نامحدود)' : 'Speed Limit (Kbps · 0 = unlimited)'}
            </label>
            <Input
              dir="ltr"
              inputMode="numeric"
              placeholder={mode === 'edit' ? (isFa ? 'بدون تغییر' : 'unchanged') : '0'}
              value={speedLimitStr}
              onChange={(e) => setSpeedLimitStr(e.target.value)}
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'ریست دوره‌ای حجم' : 'Data Reset Strategy'}
            </label>
            <Select
              value={resetStrategy}
              onChange={(e) => {
                setResetStrategy(e.target.value as RebeccaDataLimitResetStrategy);
                setResetStrategyDirty(true);
              }}
            >
              <option value="no_reset">{isFa ? 'بدون ریست' : 'No reset'}</option>
              <option value="day">{isFa ? 'روزانه' : 'Daily'}</option>
              <option value="week">{isFa ? 'هفتگی' : 'Weekly'}</option>
              <option value="month">{isFa ? 'ماهانه' : 'Monthly'}</option>
              <option value="year">{isFa ? 'سالانه' : 'Yearly'}</option>
            </Select>
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-semibold text-ink block">
            {isFa ? 'یادداشت پنل (اختیاری)' : 'Panel Note (optional)'}
          </label>
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </div>

        {error && <AlertBanner tone="danger">{error}</AlertBanner>}
      </form>
    </Modal>
  );
};
