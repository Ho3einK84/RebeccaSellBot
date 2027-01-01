import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Plus, RotateCcw, Trash2, Loader2, CheckCircle2, Star } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type {
  DeviceTutorialAppDto,
  DeviceTutorialOs,
  DeviceTutorialSmartConnectId,
  UpdateAdminTutorialsPayload,
} from '@/shared/types/admin.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';

interface TutorialsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

const OS_LIST: readonly DeviceTutorialOs[] = ['android', 'ios', 'windows', 'macos'];

const SMART_CONNECT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: '' },
  { value: 'happ', label: 'Happ' },
  { value: 'hiddify', label: 'Hiddify' },
  { value: 'v2rayng', label: 'v2rayNG' },
  { value: 'karing', label: 'Karing' },
  { value: 'streisand', label: 'Streisand' },
  { value: 'v2box', label: 'V2Box' },
];

export const TutorialsModal: React.FC<TutorialsModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t } = useLanguage();
  const queryClient = useQueryClient();

  const [selectedOs, setSelectedOs] = useState<DeviceTutorialOs>('android');
  const [globalEnabled, setGlobalEnabled] = useState(true);
  const [disabledOs, setDisabledOs] = useState<DeviceTutorialOs[]>([]);
  const [drafts, setDrafts] = useState<DeviceTutorialAppDto[]>([]);
  const [confirmReset, setConfirmReset] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const isDirtyRef = useRef(false);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.adminTutorials,
    queryFn: () => api.getAdminTutorials(),
    enabled: isOpen,
  });

  useEffect(() => {
    if (!isOpen) {
      isDirtyRef.current = false;
      setConfirmReset(false);
      setFormError(null);
      return;
    }
    if (!data || isDirtyRef.current) return;
    setGlobalEnabled(data.enabled !== false);
    setDisabledOs(Array.isArray(data.disabledOs) ? [...data.disabledOs] : []);
    setDrafts(
      (data.tutorials ?? []).map((item) => ({
        ...item,
        stepsFa: [...item.stepsFa],
        stepsEn: [...item.stepsEn],
      }))
    );
  }, [isOpen, data]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.adminTutorials });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
    void queryClient.invalidateQueries({ queryKey: queryKeys.user.tutorials });
    void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
  };

  const saveMutation = useMutation({
    mutationFn: (payload: UpdateAdminTutorialsPayload) => api.updateAdminTutorials(payload),
    onSuccess: (res) => {
      isDirtyRef.current = false;
      setFormError(null);
      setGlobalEnabled(res.enabled !== false);
      setDisabledOs(Array.isArray(res.disabledOs) ? [...res.disabledOs] : []);
      setDrafts(res.tutorials);
      invalidate();
      onNotify(t('admin.tutorials.savedNotify'), 'success');
    },
    onError: (err: unknown) => onNotify(mapApiErrorToMessage(err, t), 'error'),
  });

  const resetMutation = useMutation({
    mutationFn: () => api.resetAdminTutorials(),
    onSuccess: (res) => {
      isDirtyRef.current = false;
      setFormError(null);
      setConfirmReset(false);
      setGlobalEnabled(res.enabled !== false);
      setDisabledOs(Array.isArray(res.disabledOs) ? [...res.disabledOs] : []);
      setDrafts(res.tutorials);
      invalidate();
      onNotify(t('admin.tutorials.resetSuccess'), 'success');
    },
    onError: (err: unknown) => onNotify(mapApiErrorToMessage(err, t), 'error'),
  });

  if (!isOpen) return null;

  const osLabels: Record<DeviceTutorialOs, string> = {
    android: t('admin.tutorials.osAndroid'),
    ios: t('admin.tutorials.osIos'),
    windows: t('admin.tutorials.osWindows'),
    macos: t('admin.tutorials.osMacos'),
  };

  const updateItem = (id: string, patch: Partial<DeviceTutorialAppDto>) => {
    isDirtyRef.current = true;
    setDrafts((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const handleToggleGlobal = (next: boolean) => {
    isDirtyRef.current = true;
    setGlobalEnabled(next);
  };

  const handleToggleOs = (os: DeviceTutorialOs, enabledForOs: boolean) => {
    isDirtyRef.current = true;
    setDisabledOs((prev) =>
      enabledForOs ? prev.filter((item) => item !== os) : prev.includes(os) ? prev : [...prev, os]
    );
  };

  const handleAdd = () => {
    isDirtyRef.current = true;
    const newId = `${selectedOs}_app_${Date.now().toString(36).slice(-5)}`;
    setDrafts((prev) => [
      ...prev,
      {
        id: newId,
        os: selectedOs,
        appName: 'New App',
        smartConnectAppId: null,
        installUrl: '',
        stepsFa: ['اپلیکیشن را نصب کرده و لینک اشتراک را وارد کنید.'],
        stepsEn: ['Install the app and import your subscription link.'],
        recommended: false,
        enabled: true,
      },
    ]);
  };

  const handleDelete = (id: string) => {
    isDirtyRef.current = true;
    setDrafts((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const cleaned = drafts.map((item) => ({
      ...item,
      appName: item.appName.trim(),
      installUrl: item.installUrl.trim(),
      stepsFa: item.stepsFa.map((s) => s.trim()).filter(Boolean),
      stepsEn: item.stepsEn.map((s) => s.trim()).filter(Boolean),
    }));
    const invalid = cleaned.some(
      (item) => !item.appName || (item.stepsFa.length === 0 && item.stepsEn.length === 0)
    );
    if (invalid) {
      setFormError(t('admin.tutorials.validationEmpty'));
      return;
    }
    saveMutation.mutate({
      enabled: globalEnabled,
      disabledOs,
      tutorials: cleaned,
    });
  };

  const visibleItems = drafts.filter((item) => item.os === selectedOs);
  const selectedOsEnabled = !disabledOs.includes(selectedOs);
  const isBusy = saveMutation.isPending || resetMutation.isPending;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      busy={isBusy}
      title={t('admin.tutorials.title')}
      subtitle={t('admin.tutorials.subtitle')}
      icon={
        <IconTile tone="info" size="sm">
          <BookOpen />
        </IconTile>
      }
      maxWidth="xl"
      footer={
        !isLoading && !isError ? (
          confirmReset ? (
            <div className="flex items-center gap-2.5">
              <Button
                type="button"
                variant="secondary"
                className="flex-1"
                disabled={isBusy}
                onClick={() => setConfirmReset(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="danger"
                className="flex-1"
                loading={resetMutation.isPending}
                onClick={() => resetMutation.mutate()}
                icon={<RotateCcw className="w-3.5 h-3.5" />}
              >
                <span>{t('common.confirm')}</span>
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2.5">
              <Button
                type="button"
                variant="secondary"
                className="flex-1"
                disabled={isBusy}
                onClick={() => setConfirmReset(true)}
                icon={<RotateCcw className="w-3.5 h-3.5" />}
              >
                <span>{t('admin.tutorials.resetBtn')}</span>
              </Button>
              <Button
                type="submit"
                form="admin-tutorials-form"
                variant="primary"
                className="flex-1"
                loading={saveMutation.isPending}
                disabled={isBusy}
                icon={<CheckCircle2 className="w-3.5 h-3.5" />}
              >
                <span>{t('admin.tutorials.saveAllBtn')}</span>
              </Button>
            </div>
          )
        ) : undefined
      }
    >
      {isLoading ? (
        <div className="py-12 flex items-center justify-center text-ink-muted">
          <Loader2 className="w-5 h-5 animate-spin" />
        </div>
      ) : isError ? (
        <AlertBanner
          tone="danger"
          action={
            <Button type="button" size="xs" variant="secondary" onClick={() => void refetch()}>
              {t('common.retry')}
            </Button>
          }
        >
          {t('common.networkError')}
        </AlertBanner>
      ) : (
        <form id="admin-tutorials-form" onSubmit={handleSave} className="space-y-4">
          {formError && <AlertBanner tone="danger">{formError}</AlertBanner>}
          {confirmReset && (
            <AlertBanner tone="warn">{t('admin.tutorials.resetConfirm')}</AlertBanner>
          )}

          {/* Master Device Tutorials Toggle */}
          <Card subCard padding="md" className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <span className="text-xs font-semibold text-ink block">
                {t('admin.tutorials.globalEnabledLabel')}
              </span>
              <span className="text-[11px] text-ink-muted block leading-snug">
                {t('admin.tutorials.globalEnabledDesc')}
              </span>
            </div>
            <Switch
              checked={globalEnabled}
              disabled={isBusy}
              onChange={handleToggleGlobal}
              ariaLabel={t('admin.tutorials.globalEnabledLabel')}
            />
          </Card>

          {!globalEnabled && (
            <AlertBanner tone="warn">{t('admin.tutorials.globalDisabledNotice')}</AlertBanner>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <SegmentedControl
              ariaLabel={t('admin.tutorials.osLabel')}
              value={selectedOs}
              onChange={(val) => setSelectedOs(val as DeviceTutorialOs)}
              className="sm:flex-1"
              options={OS_LIST.map((os) => ({
                id: os,
                label: osLabels[os],
                count: disabledOs.includes(os)
                  ? 0
                  : drafts.filter((item) => item.os === os && item.enabled).length,
              }))}
            />
            <Button
              type="button"
              size="sm"
              variant="tonal"
              onClick={handleAdd}
              className="w-full sm:w-auto shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('admin.tutorials.addBtn')}</span>
            </Button>
          </div>

          {/* Per-OS Enable/Disable Switch */}
          <div className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-tile border border-line bg-surface-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-semibold text-ink">
                  {t('admin.tutorials.osEnabledLabel', { os: osLabels[selectedOs] })}
                </span>
                {!selectedOsEnabled && (
                  <Badge variant="warning" size="xs">
                    {t('admin.forcedJoin.disabled')}
                  </Badge>
                )}
              </div>
              <p className="text-[11px] text-ink-muted m-0 mt-0.5">
                {t('admin.tutorials.osEnabledHint')}
              </p>
            </div>
            <Switch
              checked={selectedOsEnabled}
              disabled={isBusy}
              onChange={(checked) => handleToggleOs(selectedOs, checked)}
              ariaLabel={t('admin.tutorials.osEnabledLabel', { os: osLabels[selectedOs] })}
            />
          </div>

          {visibleItems.length === 0 ? (
            <Card padding="lg" className="text-center text-xs text-ink-muted">
              {t('admin.tutorials.emptyOs')}
            </Card>
          ) : (
            <div className="space-y-3">
              {visibleItems.map((item) => (
                <Card key={item.id} padding="md" className="space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-sm font-bold text-ink truncate">{item.appName}</span>
                      {item.recommended && (
                        <Badge variant="primary" size="xs">
                          <Star className="w-3 h-3 inline me-0.5" />
                          {t('admin.tutorials.recommendedLabel')}
                        </Badge>
                      )}
                      {!item.enabled && (
                        <Badge variant="neutral" size="xs">
                          {t('admin.forcedJoin.disabled')}
                        </Badge>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="danger"
                      onClick={() => handleDelete(item.id)}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t('admin.tutorials.deleteBtn')}</span>
                    </Button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div className="space-y-1">
                      <label
                        htmlFor={`tut-name-${item.id}`}
                        className="block text-[11px] font-medium text-ink-soft"
                      >
                        {t('admin.tutorials.appNameLabel')}
                      </label>
                      <input
                        id={`tut-name-${item.id}`}
                        type="text"
                        value={item.appName}
                        onChange={(e) => updateItem(item.id, { appName: e.target.value })}
                        className="w-full h-10 px-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs text-ink rs-focus"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor={`tut-sc-${item.id}`}
                        className="block text-[11px] font-medium text-ink-soft"
                      >
                        {t('admin.tutorials.smartConnectLabel')}
                      </label>
                      <select
                        id={`tut-sc-${item.id}`}
                        value={item.smartConnectAppId ?? ''}
                        onChange={(e) =>
                          updateItem(item.id, {
                            smartConnectAppId: (e.target.value ||
                              null) as DeviceTutorialSmartConnectId,
                          })
                        }
                        className="w-full h-10 px-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs text-ink rs-focus"
                      >
                        {SMART_CONNECT_OPTIONS.map((opt) => (
                          <option key={opt.value || 'none'} value={opt.value}>
                            {opt.label || t('admin.tutorials.smartConnectNone')}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor={`tut-url-${item.id}`}
                        className="block text-[11px] font-medium text-ink-soft"
                      >
                        {t('admin.tutorials.installUrlLabel')}
                      </label>
                      <input
                        id={`tut-url-${item.id}`}
                        type="url"
                        dir="ltr"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        value={item.installUrl}
                        onChange={(e) => updateItem(item.id, { installUrl: e.target.value })}
                        placeholder="https://..."
                        className="w-full h-10 px-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label
                        htmlFor={`tut-fa-${item.id}`}
                        className="block text-[11px] font-medium text-ink-soft"
                      >
                        {t('admin.tutorials.stepsFaLabel')}
                      </label>
                      <textarea
                        id={`tut-fa-${item.id}`}
                        rows={3}
                        dir="rtl"
                        value={item.stepsFa.join('\n')}
                        onChange={(e) =>
                          updateItem(item.id, { stepsFa: e.target.value.split('\n') })
                        }
                        className="w-full p-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs text-ink rs-focus resize-y"
                      />
                    </div>
                    <div className="space-y-1">
                      <label
                        htmlFor={`tut-en-${item.id}`}
                        className="block text-[11px] font-medium text-ink-soft"
                      >
                        {t('admin.tutorials.stepsEnLabel')}
                      </label>
                      <textarea
                        id={`tut-en-${item.id}`}
                        rows={3}
                        dir="ltr"
                        value={item.stepsEn.join('\n')}
                        onChange={(e) =>
                          updateItem(item.id, { stepsEn: e.target.value.split('\n') })
                        }
                        className="w-full p-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs text-ink rs-focus resize-y"
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-5 flex-wrap pt-2 border-t border-line/60">
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={item.recommended}
                        onChange={(v) => updateItem(item.id, { recommended: v })}
                        ariaLabel={t('admin.tutorials.recommendedLabel')}
                      />
                      <span className="text-xs text-ink-soft">
                        {t('admin.tutorials.recommendedLabel')}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={item.enabled}
                        onChange={(v) => updateItem(item.id, { enabled: v })}
                        ariaLabel={t('admin.tutorials.enabledLabel')}
                      />
                      <span className="text-xs text-ink-soft">
                        {t('admin.tutorials.enabledLabel')}
                      </span>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </form>
      )}
    </Modal>
  );
};
