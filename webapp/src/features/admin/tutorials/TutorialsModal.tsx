import React, { useEffect, useState } from 'react';
import { BookOpen, Plus, RotateCcw, Trash2, Loader2, CheckCircle2, Star } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type {
  DeviceTutorialAppDto,
  DeviceTutorialOs,
  DeviceTutorialSmartConnectId,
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
  { value: 'v2rayng', label: 'v2rayNG' },
  { value: 'hiddify', label: 'Hiddify' },
  { value: 'streisand', label: 'Streisand' },
  { value: 'v2box', label: 'V2Box' },
];

export const TutorialsModal: React.FC<TutorialsModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t } = useLanguage();
  const queryClient = useQueryClient();

  const [selectedOs, setSelectedOs] = useState<DeviceTutorialOs>('android');
  const [drafts, setDrafts] = useState<DeviceTutorialAppDto[]>([]);
  const [confirmReset, setConfirmReset] = useState(false);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.adminTutorials,
    queryFn: () => api.getAdminTutorials(),
    enabled: isOpen,
  });

  useEffect(() => {
    if (data?.tutorials) {
      setDrafts(
        data.tutorials.map((item) => ({
          ...item,
          stepsFa: [...item.stepsFa],
          stepsEn: [...item.stepsEn],
        }))
      );
    }
  }, [data?.tutorials]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.adminTutorials });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
    void queryClient.invalidateQueries({ queryKey: queryKeys.user.tutorials });
  };

  const saveMutation = useMutation({
    mutationFn: (tutorials: DeviceTutorialAppDto[]) => api.updateAdminTutorials(tutorials),
    onSuccess: (res) => {
      setDrafts(res.tutorials);
      invalidate();
      onNotify(t('admin.tutorials.savedNotify'), 'success');
    },
    onError: (err: Error) => onNotify(err.message || t('common.error'), 'error'),
  });

  const resetMutation = useMutation({
    mutationFn: () => api.resetAdminTutorials(),
    onSuccess: (res) => {
      setConfirmReset(false);
      setDrafts(res.tutorials);
      invalidate();
      onNotify(t('admin.tutorials.resetSuccess'), 'success');
    },
    onError: (err: Error) => onNotify(err.message || t('common.error'), 'error'),
  });

  if (!isOpen) return null;

  const osLabels: Record<DeviceTutorialOs, string> = {
    android: t('admin.tutorials.osAndroid'),
    ios: t('admin.tutorials.osIos'),
    windows: t('admin.tutorials.osWindows'),
    macos: t('admin.tutorials.osMacos'),
  };

  const updateItem = (id: string, patch: Partial<DeviceTutorialAppDto>) => {
    setDrafts((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const handleAdd = () => {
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
    setDrafts((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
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
      onNotify(t('admin.tutorials.validationEmpty'), 'error');
      return;
    }
    saveMutation.mutate(cleaned);
  };

  const visibleItems = drafts.filter((item) => item.os === selectedOs);
  const isBusy = saveMutation.isPending || resetMutation.isPending;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('admin.tutorials.title')}
      subtitle={t('admin.tutorials.subtitle')}
      icon={
        <IconTile tone="info" size="sm">
          <BookOpen />
        </IconTile>
      }
      maxWidth="xl"
      footer={
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            {confirmReset ? (
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="danger"
                  loading={resetMutation.isPending}
                  onClick={() => resetMutation.mutate()}
                >
                  {t('common.confirm')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => setConfirmReset(false)}
                >
                  {t('common.cancel')}
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isBusy}
                onClick={() => setConfirmReset(true)}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{t('admin.tutorials.resetBtn')}</span>
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>
              {t('common.close')}
            </Button>
            <Button
              type="submit"
              form="admin-tutorials-form"
              variant="primary"
              size="sm"
              loading={saveMutation.isPending}
              disabled={isBusy}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>{t('admin.tutorials.saveAllBtn')}</span>
            </Button>
          </div>
        </div>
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
          {confirmReset && (
            <AlertBanner tone="warn">{t('admin.tutorials.resetConfirm')}</AlertBanner>
          )}

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <SegmentedControl
              ariaLabel={t('admin.tutorials.osLabel')}
              value={selectedOs}
              onChange={(val) => setSelectedOs(val as DeviceTutorialOs)}
              options={OS_LIST.map((os) => ({
                id: os,
                label: osLabels[os],
                count: drafts.filter((item) => item.os === os).length,
              }))}
            />
            <Button type="button" size="sm" variant="tonal" onClick={handleAdd}>
              <Plus className="w-3.5 h-3.5" />
              <span>{t('admin.tutorials.addBtn')}</span>
            </Button>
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
                        aria-label={t('admin.tutorials.recommendedLabel')}
                      />
                      <span className="text-xs text-ink-soft">
                        {t('admin.tutorials.recommendedLabel')}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={item.enabled}
                        onChange={(v) => updateItem(item.id, { enabled: v })}
                        aria-label={t('admin.tutorials.enabledLabel')}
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
