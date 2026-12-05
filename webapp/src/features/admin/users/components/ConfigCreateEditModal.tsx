import React, { useEffect, useState } from 'react';
import { Server, Check, AlertCircle } from 'lucide-react';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { api } from '@/shared/lib/api.js';
import type { PanelSummary, UserConfigItem } from '@/shared/types/admin.js';

interface ConfigCreateEditModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  telegramId: number;
  existingConfig?: UserConfigItem | null;
  onClose: () => void;
  onSaved: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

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
  const isFa = locale === 'fa';

  const [panels, setPanels] = useState<PanelSummary[]>([]);
  const [panelId, setPanelId] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [configUsername, setConfigUsername] = useState('');
  const [gbStr, setGbStr] = useState('30');
  const [daysStr, setDaysStr] = useState('30');
  const [ipLimitStr, setIpLimitStr] = useState('0');
  const [status, setStatus] = useState<'active' | 'disabled' | 'on_hold'>('active');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (mode === 'create') {
      setConfigUsername('');
      setGbStr('30');
      setDaysStr('30');
      setIpLimitStr('0');
      setStatus('active');
      setNote('');
      void api
        .getAdminPanels()
        .then((res) => {
          const list = (res.panels ?? []).filter((p) => p.enabled);
          setPanels(list);
          const def = list.find((p) => p.isDefault) ?? list[0];
          if (def) {
            setPanelId(def.id);
            const defSvc = def.services?.find((s) => s.isDefault) ?? def.services?.[0];
            setServiceId(defSvc ? String(defSvc.serviceId) : '1');
          }
        })
        .catch(() => setPanels([]));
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

  const selectedPanel = panels.find((p) => p.id === panelId);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const parsedGb = gbStr.trim() === '' ? null : Number(gbStr);
      const parsedDays = daysStr.trim() === '' ? null : Number(daysStr);
      const parsedIp = ipLimitStr.trim() === '' ? undefined : Number(ipLimitStr);

      if (mode === 'create') {
        await api.adminCreateUserConfig(telegramId, {
          panelId: panelId || undefined,
          serviceId: serviceId ? Number(serviceId) : undefined,
          configUsername: configUsername.trim() || undefined,
          gbAmount: parsedGb && parsedGb > 0 ? parsedGb : null,
          durationDays: parsedDays && parsedDays > 0 ? parsedDays : null,
          ipLimit: parsedIp !== undefined && Number.isFinite(parsedIp) ? parsedIp : undefined,
          status: status === 'on_hold' ? 'on_hold' : 'active',
          note: note.trim() || undefined,
        });
        onNotify(
          isFa ? 'سرویس جدید روی پنل Rebecca ساخته شد' : 'Service created on Rebecca panel',
          'success'
        );
      } else if (existingConfig) {
        await api.adminUpdateUserConfig(telegramId, existingConfig.configUsername, {
          panelId: existingConfig.panelId,
          ...(gbStr.trim() !== '' && Number.isFinite(parsedGb) ? { dataLimitGb: parsedGb } : {}),
          ...(parsedDays && Number.isFinite(parsedDays) && parsedDays !== 0
            ? { extendDays: parsedDays }
            : {}),
          ...(parsedIp !== undefined && Number.isFinite(parsedIp) ? { ipLimit: parsedIp } : {}),
          status,
          ...(note.trim() ? { note: note.trim() } : {}),
        });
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
            ? 'ساخت سرویس جدید روی پنل Rebecca'
            : 'Create Service on Rebecca Panel'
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
      <form id="admin-config-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
        {mode === 'create' && (
          <>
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
                    setServiceId(firstSvc ? String(firstSvc.serviceId) : '1');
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
                      #{s.serviceId} · {s.name}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {isFa ? 'نام کاربری دلخواه (خالی = خودکار)' : 'Custom Username (empty = auto)'}
              </label>
              <Input
                dir="ltr"
                placeholder="auto"
                value={configUsername}
                onChange={(e) => setConfigUsername(e.target.value)}
              />
            </div>
          </>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'حجم (گیگابایت · 0 = نامحدود)' : 'Traffic Limit (GB · 0 = unlimited)'}
            </label>
            <Input
              dir="ltr"
              inputMode="decimal"
              value={gbStr}
              onChange={(e) => setGbStr(e.target.value)}
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {mode === 'create'
                ? isFa
                  ? 'مدت (روز · 0 = نامحدود)'
                  : 'Duration (days · 0 = unlimited)'
                : isFa
                  ? 'افزودن/کاهش روز (+/- روز)'
                  : 'Extend / Adjust Days (+/-)'}
            </label>
            <Input
              dir="ltr"
              inputMode="numeric"
              value={daysStr}
              onChange={(e) => setDaysStr(e.target.value)}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'محدودیت IP (0 = نامحدود)' : 'IP Limit (0 = unlimited)'}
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
              onChange={(e) => setStatus(e.target.value as 'active' | 'disabled' | 'on_hold')}
            >
              <option value="active">{isFa ? 'فعال (Active)' : 'Active'}</option>
              <option value="on_hold">{isFa ? 'شروع با اولین اتصال (On-Hold)' : 'On-Hold'}</option>
              {mode === 'edit' && (
                <option value="disabled">{isFa ? 'غیرفعال (Disabled)' : 'Disabled'}</option>
              )}
            </Select>
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-semibold text-ink block">
            {isFa ? 'یادداشت پنل (Note - اختیاری)' : 'Panel Note (optional)'}
          </label>
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </div>

        {error && (
          <div className="p-2.5 rounded-tile border border-danger/30 bg-danger-soft text-xs text-danger-fg flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
      </form>
    </Modal>
  );
};
