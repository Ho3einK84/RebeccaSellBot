import React, { useEffect, useRef, useState } from 'react';
import { BellRing, CalendarClock, Loader2, Send, CheckCircle2, Sparkles } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import type {
  AdminReportGroupAutoCreateResult,
  AdminReportGroupConfigDto,
  AdminReportTopicKey,
} from '@/shared/types/admin.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';

interface ReportGroupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

const TOPIC_KEYS: readonly AdminReportTopicKey[] = [
  'purchases',
  'renewals',
  'receipts',
  'errors',
  'backups',
  'daily_report',
];

export const ReportGroupModal: React.FC<ReportGroupModalProps> = ({
  isOpen,
  onClose,
  onNotify,
}) => {
  const { t, locale } = useLanguage();
  const queryClient = useQueryClient();

  const [enabled, setEnabled] = useState(true);
  const [chatId, setChatId] = useState('');
  const [topics, setTopics] = useState<Record<AdminReportTopicKey, string>>({
    purchases: '',
    renewals: '',
    receipts: '',
    errors: '',
    backups: '',
    daily_report: '',
  });
  const [dailyEnabled, setDailyEnabled] = useState(false);
  const [dailyTime, setDailyTime] = useState('00:00');
  const [testingTopic, setTestingTopic] = useState<AdminReportTopicKey | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const isDirtyRef = useRef(false);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.reportGroup,
    queryFn: () => api.getAdminReportGroup(),
    enabled: isOpen,
  });

  useEffect(() => {
    if (!isOpen) {
      isDirtyRef.current = false;
      setFormError(null);
      return;
    }
    const cfg = data?.config;
    if (!cfg || isDirtyRef.current) return;
    setEnabled(cfg.enabled !== false);
    setChatId(cfg.chatId || '');
    setTopics({
      purchases: cfg.topics.purchases ? String(cfg.topics.purchases) : '',
      renewals: cfg.topics.renewals ? String(cfg.topics.renewals) : '',
      receipts: cfg.topics.receipts ? String(cfg.topics.receipts) : '',
      errors: cfg.topics.errors ? String(cfg.topics.errors) : '',
      backups: cfg.topics.backups ? String(cfg.topics.backups) : '',
      daily_report: cfg.topics.daily_report ? String(cfg.topics.daily_report) : '',
    });
    setDailyEnabled(cfg.dailyReportEnabled);
    setDailyTime(cfg.dailyReportTime || '00:00');
  }, [isOpen, data?.config]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.reportGroup });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
  };

  const applyConfigToForm = (cfg: AdminReportGroupConfigDto) => {
    setEnabled(cfg.enabled !== false);
    setChatId(cfg.chatId || '');
    setTopics({
      purchases: cfg.topics.purchases ? String(cfg.topics.purchases) : '',
      renewals: cfg.topics.renewals ? String(cfg.topics.renewals) : '',
      receipts: cfg.topics.receipts ? String(cfg.topics.receipts) : '',
      errors: cfg.topics.errors ? String(cfg.topics.errors) : '',
      backups: cfg.topics.backups ? String(cfg.topics.backups) : '',
      daily_report: cfg.topics.daily_report ? String(cfg.topics.daily_report) : '',
    });
    setDailyEnabled(cfg.dailyReportEnabled);
    setDailyTime(cfg.dailyReportTime || '00:00');
  };

  const mapAutoCreateError = (code?: string): string => {
    switch (code) {
      case 'REPORT_GROUP_NOT_CONFIGURED':
        return t('admin.reportGroup.errorNotConfigured');
      case 'REPORT_GROUP_NOT_FORUM':
        return t('admin.reportGroup.errorNotForum');
      case 'MISSING_MANAGE_TOPICS_PERMISSION':
        return t('admin.reportGroup.errorMissingPermission');
      case 'REPORT_GROUP_UNREACHABLE':
        return t('admin.reportGroup.errorUnreachable');
      default:
        return t('admin.reportGroup.testFailed');
    }
  };

  const saveMutation = useMutation({
    mutationFn: api.updateAdminReportGroup,
    onSuccess: (res) => {
      isDirtyRef.current = false;
      setFormError(null);
      applyConfigToForm(res.config);
      invalidate();
      if (res.autoCreate) {
        const createdCount = Object.keys(res.autoCreate.created).length;
        if (res.autoCreate.ok && createdCount > 0) {
          onNotify(
            t('admin.reportGroup.autoCreateSuccess', { created: String(createdCount) }),
            'success'
          );
          return;
        }
        if (!res.autoCreate.ok) {
          onNotify(
            `${t('admin.reportGroup.savedNotify')} — ${mapAutoCreateError(res.autoCreate.error)}`,
            'error'
          );
          return;
        }
      }
      onNotify(t('admin.reportGroup.savedNotify'), 'success');
    },
    onError: (err: unknown) => onNotify(mapApiErrorToMessage(err, t), 'error'),
  });

  const autoCreateMutation = useMutation({
    mutationFn: async (): Promise<AdminReportGroupAutoCreateResult> => {
      const cleanedChat = normalizeInputDigits(chatId).trim();
      const savedChat = (data?.config?.chatId || '').trim();
      if (cleanedChat && cleanedChat !== savedChat) {
        const cleanedTime = normalizeInputDigits(dailyTime).trim();
        const safeTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(cleanedTime) ? cleanedTime : '00:00';
        const saved = await api.updateAdminReportGroup({
          enabled,
          chatId: cleanedChat,
          dailyReportEnabled: dailyEnabled,
          dailyReportTime: safeTime,
          autoCreateTopics: true,
          locale,
        });
        return {
          ok: saved.autoCreate?.ok ?? true,
          error: saved.autoCreate?.error,
          config: saved.config,
          created: saved.autoCreate?.created ?? {},
          skipped: saved.autoCreate?.skipped ?? [],
          failed: saved.autoCreate?.failed ?? [],
        };
      }
      return api.autoCreateAdminReportGroupTopics({ locale });
    },
    onSuccess: (res) => {
      isDirtyRef.current = false;
      setFormError(null);
      applyConfigToForm(res.config);
      invalidate();
      const createdCount = Object.keys(res.created).length;
      const failedCount = res.failed.length;
      if (res.ok && createdCount > 0) {
        onNotify(
          t('admin.reportGroup.autoCreateSuccess', { created: String(createdCount) }),
          'success'
        );
      } else if (res.ok && createdCount === 0) {
        onNotify(t('admin.reportGroup.autoCreateAlreadyExist'), 'success');
      } else if (createdCount > 0 && failedCount > 0) {
        onNotify(
          t('admin.reportGroup.autoCreatePartial', {
            created: String(createdCount),
            failed: String(failedCount),
          }),
          'error'
        );
      } else {
        onNotify(mapAutoCreateError(res.error), 'error');
      }
    },
    onError: (err: unknown) => onNotify(mapApiErrorToMessage(err, t), 'error'),
  });

  const testTopicMutation = useMutation({
    mutationFn: (topic: AdminReportTopicKey) => api.testAdminReportGroupTopic(topic),
    onMutate: (topic) => setTestingTopic(topic),
    onSettled: () => setTestingTopic(null),
    onSuccess: (res) => {
      if (res.ok) {
        onNotify(t('admin.reportGroup.testSuccess'), 'success');
      } else {
        onNotify(res.error || t('admin.reportGroup.testFailed'), 'error');
      }
    },
    onError: (err: unknown) =>
      onNotify(mapApiErrorToMessage(err, t, 'admin.reportGroup.testFailed'), 'error'),
  });

  const sendNowMutation = useMutation({
    mutationFn: () => api.sendAdminDailyReportNow(),
    onSuccess: (res) => {
      if (res.sent) {
        onNotify(t('admin.reportGroup.sendNowSuccess'), 'success');
      } else {
        onNotify(t('admin.reportGroup.sendNowNotDelivered'), 'error');
      }
    },
    onError: (err: unknown) => onNotify(mapApiErrorToMessage(err, t), 'error'),
  });

  if (!isOpen) return null;

  const topicLabels: Record<AdminReportTopicKey, string> = {
    purchases: t('admin.reportGroup.topicPurchases'),
    renewals: t('admin.reportGroup.topicRenewals'),
    receipts: t('admin.reportGroup.topicReceipts'),
    errors: t('admin.reportGroup.topicErrors'),
    backups: t('admin.reportGroup.topicBackups'),
    daily_report: t('admin.reportGroup.topicDailyReport'),
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const cleanedChat = normalizeInputDigits(chatId).trim();
    if (cleanedChat && !/^-?\d{5,20}$/u.test(cleanedChat)) {
      setFormError(t('common.invalidReportGroupChatId'));
      return;
    }
    const parsedTopics: Partial<Record<AdminReportTopicKey, number | null>> = {};
    for (const key of TOPIC_KEYS) {
      const raw = normalizeInputDigits(topics[key]).trim();
      if (!raw) {
        parsedTopics[key] = null;
      } else {
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          setFormError(t('admin.reportGroup.validationTopicId'));
          return;
        }
        parsedTopics[key] = parsed;
      }
    }
    const cleanedTime = normalizeInputDigits(dailyTime).trim();
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(cleanedTime)) {
      setFormError(t('common.invalidDailyReportTime'));
      return;
    }
    saveMutation.mutate({
      enabled,
      chatId: cleanedChat,
      topics: parsedTopics,
      dailyReportEnabled: dailyEnabled,
      dailyReportTime: cleanedTime,
      locale,
    });
  };

  const handleAutoCreateTopics = () => {
    setFormError(null);
    const cleanedChat = normalizeInputDigits(chatId).trim();
    if (!cleanedChat) {
      setFormError(t('admin.reportGroup.errorNotConfigured'));
      return;
    }
    if (!/^-?\d{5,20}$/u.test(cleanedChat)) {
      setFormError(t('common.invalidReportGroupChatId'));
      return;
    }
    autoCreateMutation.mutate();
  };

  const isBusy =
    saveMutation.isPending || sendNowMutation.isPending || autoCreateMutation.isPending;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      busy={isBusy}
      title={t('admin.reportGroup.title')}
      subtitle={t('admin.reportGroup.subtitle')}
      icon={
        <IconTile tone="brand" size="sm">
          <BellRing />
        </IconTile>
      }
      maxWidth="lg"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button
            type="submit"
            form="report-group-config-form"
            variant="primary"
            size="sm"
            loading={saveMutation.isPending}
            disabled={isBusy}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>{t('admin.reportGroup.saveBtn')}</span>
          </Button>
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
        <form id="report-group-config-form" onSubmit={handleSave} className="space-y-4">
          {formError && <AlertBanner tone="danger">{formError}</AlertBanner>}
          <AlertBanner tone="info">{t('admin.reportGroup.fallbackHint')}</AlertBanner>

          {/* Master Report Group Toggle */}
          <Card subCard padding="md" className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <span className="text-xs font-semibold text-ink block">
                {t('admin.reportGroup.enabledLabel')}
              </span>
              <span className="text-[11px] text-ink-muted block leading-snug">
                {t('admin.reportGroup.enabledDesc')}
              </span>
            </div>
            <Switch
              checked={enabled}
              disabled={isBusy}
              onChange={(next) => {
                isDirtyRef.current = true;
                setEnabled(next);
              }}
              ariaLabel={t('admin.reportGroup.enabledLabel')}
            />
          </Card>

          {/* Supergroup Chat ID */}
          <Card padding="md" className="space-y-2.5">
            <label htmlFor="rg-chat-id" className="block text-xs font-semibold text-ink">
              {t('admin.reportGroup.chatIdLabel')}
            </label>
            <input
              id="rg-chat-id"
              name="chatId"
              type="text"
              dir="ltr"
              inputMode="numeric"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={chatId}
              onChange={(e) => {
                isDirtyRef.current = true;
                setChatId(e.target.value);
              }}
              placeholder={t('admin.reportGroup.chatIdPlaceholder')}
              className="w-full h-11 sm:h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-sm font-mono text-ink placeholder:text-ink-muted rs-focus"
            />
            <p className="text-[11px] text-ink-muted m-0 leading-relaxed">
              {t('admin.reportGroup.chatIdHint')}
            </p>
          </Card>

          {/* 6 Forum Topics */}
          <Card padding="md" className="space-y-3">
            <div className="flex items-start justify-between gap-2 flex-wrap">
              <div className="space-y-0.5 min-w-0 flex-1">
                <h3 className="text-xs font-bold text-ink m-0">
                  {t('admin.reportGroup.topicsTitle')}
                </h3>
                <p className="text-[11px] text-ink-muted m-0 leading-relaxed">
                  {t('admin.reportGroup.topicsHint')}
                </p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="tonal"
                loading={autoCreateMutation.isPending}
                disabled={isBusy || !normalizeInputDigits(chatId).trim()}
                onClick={handleAutoCreateTopics}
                className="shrink-0 min-h-9"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{t('admin.reportGroup.autoCreateBtn')}</span>
              </Button>
            </div>
            <p className="text-[10.5px] text-ink-muted m-0 leading-relaxed">
              {t('admin.reportGroup.autoCreateHint')}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {TOPIC_KEYS.map((key) => {
                const inputId = `rg-topic-${key}`;
                return (
                  <div key={key} className="space-y-1">
                    <label
                      htmlFor={inputId}
                      className="block text-[11.5px] font-medium text-ink-soft"
                    >
                      {topicLabels[key]}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        id={inputId}
                        name={`topic_${key}`}
                        type="text"
                        dir="ltr"
                        inputMode="numeric"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        value={topics[key]}
                        onChange={(e) => {
                          isDirtyRef.current = true;
                          setTopics((prev) => ({ ...prev, [key]: e.target.value }));
                        }}
                        placeholder={t('admin.reportGroup.topicThreadPlaceholder')}
                        className="flex-1 min-w-0 h-10 px-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink placeholder:text-ink-muted rs-focus"
                      />
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={
                          !data?.config?.chatId ||
                          data?.config?.enabled === false ||
                          testingTopic !== null
                        }
                        loading={testingTopic === key}
                        onClick={() => testTopicMutation.mutate(key)}
                        className="h-10 shrink-0 px-2.5"
                      >
                        {t('admin.reportGroup.testBtn')}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>

          {/* Automated Daily Report */}
          <Card padding="md" className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <IconTile tone="ok" size="sm">
                  <CalendarClock />
                </IconTile>
                <div className="min-w-0">
                  <h3 className="text-xs font-bold text-ink m-0">
                    {t('admin.reportGroup.dailyTitle')}
                  </h3>
                  <p className="text-[11px] text-ink-muted m-0 leading-snug">
                    {t('admin.reportGroup.dailyEnabledDesc')}
                  </p>
                </div>
              </div>
              <Switch
                checked={dailyEnabled}
                onChange={(next) => {
                  isDirtyRef.current = true;
                  setDailyEnabled(next);
                }}
                ariaLabel={t('admin.reportGroup.dailyEnabledLabel')}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-line/70">
              <div className="space-y-1">
                <label
                  htmlFor="rg-daily-time"
                  className="block text-[11.5px] font-medium text-ink-soft"
                >
                  {t('admin.reportGroup.dailyTimeLabel')}
                </label>
                <input
                  id="rg-daily-time"
                  name="dailyReportTime"
                  type="text"
                  dir="ltr"
                  inputMode="numeric"
                  autoCorrect="off"
                  spellCheck={false}
                  value={dailyTime}
                  onChange={(e) => {
                    isDirtyRef.current = true;
                    setDailyTime(e.target.value);
                  }}
                  placeholder="00:00"
                  className="w-full h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
                />
                <p className="text-[10.5px] text-ink-muted m-0">
                  {t('admin.reportGroup.dailyTimeHint')}
                </p>
              </div>

              <div className="flex flex-col justify-between gap-2">
                {data?.config?.dailyReportLastSentDate && (
                  <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
                    <span>{t('admin.reportGroup.lastSentLabel')}</span>
                    <Badge variant="neutral" size="xs">
                      <bdi dir="ltr">{data.config.dailyReportLastSentDate}</bdi>
                    </Badge>
                  </div>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="tonal"
                  loading={sendNowMutation.isPending}
                  disabled={isBusy}
                  onClick={() => sendNowMutation.mutate()}
                  block
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{t('admin.reportGroup.sendNowBtn')}</span>
                </Button>
              </div>
            </div>
          </Card>
        </form>
      )}
    </Modal>
  );
};
