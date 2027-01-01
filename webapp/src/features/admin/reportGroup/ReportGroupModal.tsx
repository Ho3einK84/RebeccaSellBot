import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BellRing,
  CalendarClock,
  CheckCircle2,
  HardDrive,
  Loader2,
  Radio,
  Send,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useSubmitGuard } from '@/shared/hooks/useSubmitGuard.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import type {
  AdminOpsGroupMode,
  AdminReportGroupAutoCreateResult,
  AdminReportGroupConfigDto,
  AdminReportTopicKey,
} from '@/shared/types/admin.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';

interface ReportGroupModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

type ModalSectionTab = 'backup' | 'reports';
type ModePreset = 'backup_only' | 'full' | 'reports_only';

const TOPIC_KEYS: readonly AdminReportTopicKey[] = [
  'purchases',
  'renewals',
  'receipts',
  'errors',
  'backups',
  'daily_report',
];

const BACKUP_INTERVAL_PRESETS = [6, 12, 24, 48, 168] as const;

const NUMERIC_CHAT_ID_RE = /^-?\d{4,20}$/u;
const CHANNEL_USERNAME_RE = /^@[a-zA-Z0-9_]{4,32}$/u;

function isValidUnifiedDestination(cleaned: string): boolean {
  if (!cleaned) return true;
  return NUMERIC_CHAT_ID_RE.test(cleaned) || CHANNEL_USERNAME_RE.test(cleaned);
}

function computeDraftMode(state: {
  chatId: string;
  enabled: boolean;
  backupEnabled: boolean;
  dailyEnabled: boolean;
}): AdminOpsGroupMode {
  if (!state.chatId.trim()) return 'unconfigured';
  if (state.enabled && state.backupEnabled) return 'full';
  if (!state.enabled && state.backupEnabled) return 'backup_only';
  if (state.enabled && !state.backupEnabled) return 'reports_only';
  if (state.dailyEnabled) return 'daily_only';
  return 'paused';
}

export const ReportGroupModal: React.FC<ReportGroupModalProps> = ({
  isOpen,
  onClose,
  onNotify,
}) => {
  const { t, locale } = useLanguage();
  const { formatNumber, formatIsoDate, formatBytes } = useFormatters();
  const queryClient = useQueryClient();

  const [sectionTab, setSectionTab] = useState<ModalSectionTab>('backup');
  const [enabled, setEnabled] = useState(false);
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
  const [backupEnabled, setBackupEnabled] = useState(false);
  const [backupIntervalHours, setBackupIntervalHours] = useState('24');
  const [backupIncludeEnv, setBackupIncludeEnv] = useState(true);
  const [testingTopic, setTestingTopic] = useState<AdminReportTopicKey | 'connection' | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [chatIdTouched, setChatIdTouched] = useState(false);
  const [intervalTouched, setIntervalTouched] = useState(false);
  const isDirtyRef = useRef(false);
  const topicsEditedSinceChatChangeRef = useRef(false);
  const initializedTabRef = useRef(false);
  const chatInputRef = useRef<HTMLInputElement | null>(null);
  const intervalInputRef = useRef<HTMLInputElement | null>(null);
  const { runGuarded } = useSubmitGuard();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.reportGroup,
    queryFn: () => api.getAdminReportGroup(),
    enabled: isOpen,
  });

  const applyConfigToForm = (cfg: AdminReportGroupConfigDto) => {
    setEnabled(cfg.enabled === true);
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
    setBackupEnabled(cfg.backup?.enabled === true);
    setBackupIntervalHours(String(cfg.backup?.intervalHours ?? 24));
    setBackupIncludeEnv(cfg.backup?.includeEnv !== false);
  };

  useEffect(() => {
    if (!isOpen) {
      isDirtyRef.current = false;
      topicsEditedSinceChatChangeRef.current = false;
      initializedTabRef.current = false;
      setFormError(null);
      setChatIdTouched(false);
      setIntervalTouched(false);
      return;
    }
    const cfg = data?.config;
    if (!cfg || isDirtyRef.current) return;
    applyConfigToForm(cfg);
    if (!initializedTabRef.current) {
      initializedTabRef.current = true;
      setSectionTab(
        cfg.mode === 'reports_only' || cfg.mode === 'daily_only' ? 'reports' : 'backup'
      );
    }
  }, [isOpen, data?.config]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.reportGroup });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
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
      topicsEditedSinceChatChangeRef.current = false;
      setFormError(null);
      queryClient.setQueryData(queryKeys.reportGroup, (prev: typeof data) => ({
        ...prev,
        config: res.config,
      }));
      applyConfigToForm(res.config);
      invalidate();
      if (res.autoCreate) {
        const createdCount = Object.keys(res.autoCreate.created).length;
        if (res.autoCreate.ok && createdCount > 0) {
          onNotify(
            t('admin.reportGroup.autoCreateSuccess', { created: formatNumber(createdCount) }),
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
        const parsedInterval = Number(normalizeInputDigits(backupIntervalHours).trim());
        const safeInterval =
          Number.isSafeInteger(parsedInterval) && parsedInterval >= 1 && parsedInterval <= 720
            ? parsedInterval
            : 24;
        const saved = await api.updateAdminReportGroup({
          enabled,
          chatId: cleanedChat,
          dailyReportEnabled: dailyEnabled,
          dailyReportTime: safeTime,
          backup: {
            enabled: backupEnabled,
            intervalHours: safeInterval,
            includeEnv: backupIncludeEnv,
          },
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
      setFormError(null);
      queryClient.setQueryData(queryKeys.reportGroup, (prev: typeof data) => ({
        ...prev,
        config: res.config,
      }));
      if (hasUnsavedChatChange) {
        isDirtyRef.current = false;
        topicsEditedSinceChatChangeRef.current = false;
        applyConfigToForm(res.config);
      } else {
        // Preserve any unsaved edits to switches/schedule/daily settings while syncing created topic IDs.
        setTopics({
          purchases: res.config.topics.purchases ? String(res.config.topics.purchases) : '',
          renewals: res.config.topics.renewals ? String(res.config.topics.renewals) : '',
          receipts: res.config.topics.receipts ? String(res.config.topics.receipts) : '',
          errors: res.config.topics.errors ? String(res.config.topics.errors) : '',
          backups: res.config.topics.backups ? String(res.config.topics.backups) : '',
          daily_report: res.config.topics.daily_report
            ? String(res.config.topics.daily_report)
            : '',
        });
      }
      invalidate();
      const createdCount = Object.keys(res.created).length;
      const failedCount = res.failed.length;
      if (res.ok && createdCount > 0) {
        onNotify(
          t('admin.reportGroup.autoCreateSuccess', { created: formatNumber(createdCount) }),
          'success'
        );
      } else if (res.ok && createdCount === 0) {
        onNotify(t('admin.reportGroup.autoCreateAlreadyExist'), 'success');
      } else if (createdCount > 0 && failedCount > 0) {
        onNotify(
          t('admin.reportGroup.autoCreatePartial', {
            created: formatNumber(createdCount),
            failed: formatNumber(failedCount),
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
    mutationFn: (topic: AdminReportTopicKey | 'connection') =>
      api.testAdminReportGroupTopic(topic, locale),
    onMutate: (topic) => setTestingTopic(topic),
    onSettled: () => setTestingTopic(null),
    onSuccess: (res, topic) => {
      if (res.ok) {
        onNotify(
          topic === 'connection'
            ? t('admin.reportGroup.testConnectionSuccess')
            : t('admin.reportGroup.testSuccess'),
          'success'
        );
      } else {
        onNotify(res.error || t('admin.reportGroup.testFailed'), 'error');
      }
    },
    onError: (err: unknown) =>
      onNotify(mapApiErrorToMessage(err, t, 'admin.reportGroup.testFailed'), 'error'),
  });

  const sendDailyNowMutation = useMutation({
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

  const sendBackupNowMutation = useMutation({
    mutationFn: () => api.sendAdminBackupNow(locale),
    onSuccess: (res) => {
      if (res.config) {
        queryClient.setQueryData(queryKeys.reportGroup, (prev: typeof data) => ({
          ...prev,
          config: res.config,
        }));
      }
      invalidate();
      if (res.success) {
        onNotify(
          res.sizeBytes
            ? t('admin.reportGroup.backupSendSuccess', { size: formatBytes(res.sizeBytes) })
            : t('admin.reportGroup.backupSendSuccessPlain'),
          'success'
        );
      } else {
        const errCode = res.error ?? '';
        onNotify(
          errCode.includes('BACKUP_ALREADY_IN_PROGRESS')
            ? t('admin.reportGroup.backupAlreadyRunning')
            : t('admin.reportGroup.backupSendFailed'),
          'error'
        );
      }
    },
    onError: (err: unknown) =>
      onNotify(mapApiErrorToMessage(err, t, 'admin.reportGroup.backupSendFailed'), 'error'),
  });

  const cleanedChatId = normalizeInputDigits(chatId).trim();
  const savedChatId = (data?.config?.chatId || '').trim();
  const hasUnsavedChatChange = cleanedChatId !== savedChatId;

  const cleanedInterval = normalizeInputDigits(backupIntervalHours).trim();
  const parsedIntervalNum = Number(cleanedInterval);
  const isChatIdInvalid = chatIdTouched && !isValidUnifiedDestination(cleanedChatId);
  const isIntervalInvalid =
    intervalTouched &&
    (!/^\d+$/u.test(cleanedInterval) ||
      !Number.isSafeInteger(parsedIntervalNum) ||
      parsedIntervalNum < 1 ||
      parsedIntervalNum > 720);

  const draftMode = useMemo(
    () =>
      computeDraftMode({
        chatId: cleanedChatId,
        enabled,
        backupEnabled,
        dailyEnabled,
      }),
    [cleanedChatId, enabled, backupEnabled, dailyEnabled]
  );

  const activePreset: ModePreset | null =
    !enabled && backupEnabled
      ? 'backup_only'
      : enabled && backupEnabled
        ? 'full'
        : enabled && !backupEnabled
          ? 'reports_only'
          : null;

  if (!isOpen) return null;

  const modeBadgeMeta: Record<AdminOpsGroupMode, { label: string; variant: BadgeVariant }> = {
    full: { label: t('admin.reportGroup.modeFull'), variant: 'success' },
    backup_only: { label: t('admin.reportGroup.modeBackupOnly'), variant: 'info' },
    reports_only: { label: t('admin.reportGroup.modeReportsOnly'), variant: 'success' },
    daily_only: { label: t('admin.reportGroup.modeDailyOnly'), variant: 'info' },
    paused: { label: t('admin.reportGroup.modePaused'), variant: 'warning' },
    unconfigured: { label: t('admin.reportGroup.modeUnconfigured'), variant: 'neutral' },
  };

  const topicLabels: Record<AdminReportTopicKey, string> = {
    purchases: t('admin.reportGroup.topicPurchases'),
    renewals: t('admin.reportGroup.topicRenewals'),
    receipts: t('admin.reportGroup.topicReceipts'),
    errors: t('admin.reportGroup.topicErrors'),
    backups: t('admin.reportGroup.topicBackups'),
    daily_report: t('admin.reportGroup.topicDailyReport'),
  };

  const applyPreset = (preset: ModePreset) => {
    isDirtyRef.current = true;
    setFormError(null);
    if (preset === 'backup_only') {
      setEnabled(false);
      setBackupEnabled(true);
      setDailyEnabled(false);
      setSectionTab('backup');
    } else if (preset === 'full') {
      setEnabled(true);
      setBackupEnabled(true);
    } else {
      setEnabled(true);
      setBackupEnabled(false);
      setSectionTab('reports');
    }
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setChatIdTouched(true);
    setIntervalTouched(true);

    if (!isValidUnifiedDestination(cleanedChatId)) {
      setFormError(t('common.invalidReportGroupChatId'));
      chatInputRef.current?.focus();
      return;
    }

    if (!cleanedChatId && (enabled || backupEnabled)) {
      setFormError(t('admin.reportGroup.errorNotConfigured'));
      chatInputRef.current?.focus();
      return;
    }

    if (
      !/^\d+$/u.test(cleanedInterval) ||
      !Number.isSafeInteger(parsedIntervalNum) ||
      parsedIntervalNum < 1 ||
      parsedIntervalNum > 720
    ) {
      setSectionTab('backup');
      setFormError(t('admin.reportGroup.validationBackupInterval'));
      setTimeout(() => intervalInputRef.current?.focus(), 0);
      return;
    }

    const shouldSendTopics =
      cleanedChatId === '' || !hasUnsavedChatChange || topicsEditedSinceChatChangeRef.current;
    const parsedTopics: Partial<Record<AdminReportTopicKey, number | null>> = {};
    if (cleanedChatId === '') {
      for (const key of TOPIC_KEYS) {
        parsedTopics[key] = null;
      }
    } else if (shouldSendTopics) {
      for (const key of TOPIC_KEYS) {
        const raw = normalizeInputDigits(topics[key]).trim();
        if (!raw) {
          parsedTopics[key] = null;
        } else {
          const parsed = Number(raw);
          if (!Number.isSafeInteger(parsed) || parsed <= 0) {
            setSectionTab('reports');
            setFormError(t('admin.reportGroup.validationTopicId'));
            return;
          }
          parsedTopics[key] = parsed;
        }
      }
    }

    const cleanedTime = normalizeInputDigits(dailyTime).trim();
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(cleanedTime)) {
      setSectionTab('reports');
      setFormError(t('common.invalidDailyReportTime'));
      return;
    }

    void runGuarded(() =>
      saveMutation.mutateAsync({
        enabled: cleanedChatId ? enabled : false,
        chatId: cleanedChatId,
        ...(shouldSendTopics ? { topics: parsedTopics } : {}),
        dailyReportEnabled: dailyEnabled,
        dailyReportTime: cleanedTime,
        backup: {
          enabled: cleanedChatId ? backupEnabled : false,
          intervalHours: parsedIntervalNum,
          includeEnv: backupIncludeEnv,
        },
        locale,
      })
    ).catch(() => undefined);
  };

  const handleAutoCreateTopics = () => {
    setFormError(null);
    setChatIdTouched(true);
    if (!cleanedChatId) {
      setFormError(t('admin.reportGroup.errorNotConfigured'));
      chatInputRef.current?.focus();
      return;
    }
    if (!isValidUnifiedDestination(cleanedChatId)) {
      setFormError(t('common.invalidReportGroupChatId'));
      chatInputRef.current?.focus();
      return;
    }
    void runGuarded(() => autoCreateMutation.mutateAsync()).catch(() => undefined);
  };

  const isBusy =
    saveMutation.isPending ||
    sendDailyNowMutation.isPending ||
    sendBackupNowMutation.isPending ||
    autoCreateMutation.isPending;

  const savedBackupCfg = data?.config?.backup;
  const savedBackupTopic = data?.config?.topics?.backups ?? null;
  const canSendBackupNow = data?.canSendBackupNow !== false;
  const lastBackupStatusRaw = savedBackupCfg?.lastStatus ?? '';
  const isLastBackupSuccess = lastBackupStatusRaw === 'success';
  const lastBackupErrorText = lastBackupStatusRaw.startsWith('error:')
    ? lastBackupStatusRaw.slice(6).trim()
    : lastBackupStatusRaw;

  const modeChoices: Array<{
    id: ModePreset;
    icon: React.ComponentType<{ className?: string }>;
    title: string;
    desc: string;
  }> = [
    {
      id: 'backup_only',
      icon: HardDrive,
      title: t('admin.reportGroup.modeBackupOnly'),
      desc: t('admin.reportGroup.modeBackupOnlyDesc'),
    },
    {
      id: 'full',
      icon: BellRing,
      title: t('admin.reportGroup.modeFull'),
      desc: t('admin.reportGroup.modeFullDesc'),
    },
    {
      id: 'reports_only',
      icon: Radio,
      title: t('admin.reportGroup.modeReportsOnly'),
      desc: t('admin.reportGroup.modeReportsOnlyDesc'),
    },
  ];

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
        !isLoading && !isError ? (
          <div className="flex items-center gap-2.5">
            <Button
              type="button"
              variant="secondary"
              className="flex-1"
              disabled={isBusy}
              onClick={onClose}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              form="report-group-config-form"
              variant="primary"
              className="flex-1"
              loading={saveMutation.isPending}
              disabled={isBusy}
              icon={<CheckCircle2 className="w-3.5 h-3.5" />}
            >
              <span>{t('admin.reportGroup.saveBtn')}</span>
            </Button>
          </div>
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
        <form id="report-group-config-form" onSubmit={handleSave} noValidate className="space-y-4">
          {formError && (
            <div role="alert" aria-live="assertive">
              <AlertBanner tone="danger">{formError}</AlertBanner>
            </div>
          )}

          {/* 1. Shared Destination Group (Configured Once) */}
          <Card padding="md" className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label htmlFor="rg-chat-id" className="block text-xs font-semibold text-ink">
                {t('admin.reportGroup.chatIdLabel')}
              </label>
              <Badge variant={modeBadgeMeta[draftMode].variant} size="xs" dot>
                {modeBadgeMeta[draftMode].label}
              </Badge>
            </div>

            <div className="flex items-center gap-2">
              <input
                ref={chatInputRef}
                id="rg-chat-id"
                name="chatId"
                type="text"
                dir="ltr"
                inputMode="text"
                enterKeyHint="done"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-describedby="rg-chat-id-hint"
                aria-invalid={isChatIdInvalid ? 'true' : undefined}
                disabled={isBusy}
                value={chatId}
                onChange={(e) => {
                  isDirtyRef.current = true;
                  topicsEditedSinceChatChangeRef.current = false;
                  setChatId(e.target.value);
                  if (formError) setFormError(null);
                }}
                onBlur={() => setChatIdTouched(true)}
                placeholder={t('admin.reportGroup.chatIdPlaceholder')}
                className={`flex-1 min-w-0 h-12 sm:h-10 px-3 rounded-ctl border bg-surface-2 text-base sm:text-sm font-mono text-ink placeholder:text-ink-muted rs-focus ${
                  isChatIdInvalid ? 'border-danger' : 'border-line'
                }`}
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!savedChatId || hasUnsavedChatChange || testingTopic !== null || isBusy}
                loading={testingTopic === 'connection'}
                onClick={() => testTopicMutation.mutate('connection')}
                className="h-12 sm:h-10 shrink-0 px-3"
              >
                <span>{t('admin.reportGroup.testConnectionBtn')}</span>
              </Button>
            </div>
            <p id="rg-chat-id-hint" className="text-[11px] text-ink-muted m-0 leading-relaxed">
              {t('admin.reportGroup.chatIdHint')}
            </p>

            {/* 2. Quick Mode Choice Cards (Semantic Radio Fieldset) */}
            <fieldset className="border-0 p-0 m-0 pt-2 border-t border-line/70 space-y-2">
              <legend className="text-[11.5px] font-semibold text-ink-soft pb-1">
                {t('admin.reportGroup.modeLegend')}
              </legend>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {modeChoices.map((choice) => {
                  const ChoiceIcon = choice.icon;
                  const checked = activePreset === choice.id;
                  return (
                    <label
                      key={choice.id}
                      className={`relative flex flex-col gap-1 p-3 rounded-card border-2 cursor-pointer transition-colors min-h-12 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-brand ${
                        checked
                          ? 'border-brand bg-brand/10'
                          : 'border-line/70 bg-surface-2/60 hover:border-line'
                      }`}
                    >
                      <input
                        type="radio"
                        name="ops_mode_preset"
                        value={choice.id}
                        checked={checked}
                        disabled={isBusy}
                        onChange={() => applyPreset(choice.id)}
                        className="sr-only"
                      />
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="flex items-center gap-1.5 text-xs font-bold text-ink">
                          <ChoiceIcon className="w-3.5 h-3.5 shrink-0 text-brand-fg" />
                          <span>{choice.title}</span>
                        </span>
                        {checked && (
                          <CheckCircle2
                            className="w-4 h-4 shrink-0 text-brand-fg"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                      <span className="text-[10.5px] text-ink-muted leading-snug">
                        {choice.desc}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          </Card>

          {/* 3. Section Switcher: Auto Backup vs Reports & Topics */}
          <SegmentedControl
            value={sectionTab}
            onChange={setSectionTab}
            ariaLabel={t('admin.reportGroup.title')}
            options={[
              {
                id: 'backup',
                label: t('admin.reportGroup.tabBackup'),
                icon: HardDrive,
                tone: backupEnabled ? 'ok' : undefined,
                count: backupEnabled
                  ? parsedIntervalNum === 168
                    ? t('admin.reportGroup.backupPresetWeek')
                    : t('admin.reportGroup.backupPresetHours', {
                        hours: formatNumber(
                          Number.isSafeInteger(parsedIntervalNum) && parsedIntervalNum > 0
                            ? parsedIntervalNum
                            : 24
                        ),
                      })
                  : null,
              },
              {
                id: 'reports',
                label: t('admin.reportGroup.tabReports'),
                icon: BellRing,
                tone: enabled ? 'brand' : undefined,
              },
            ]}
          />

          {/* ── TAB 1: Automated Database Backup ─────────────────────────── */}
          {sectionTab === 'backup' && (
            <div className="space-y-4">
              <Card padding="md" className="space-y-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    <IconTile tone={backupEnabled ? 'ok' : 'neutral'} size="sm">
                      <HardDrive />
                    </IconTile>
                    <div className="min-w-0">
                      <h3 className="text-xs font-bold text-ink m-0">
                        {t('admin.reportGroup.backupEnabledLabel')}
                      </h3>
                      <p className="text-[11px] text-ink-muted m-0 leading-snug">
                        {t('admin.reportGroup.backupEnabledDesc')}
                      </p>
                    </div>
                  </div>
                  <Switch
                    checked={backupEnabled}
                    disabled={isBusy}
                    onChange={(next) => {
                      isDirtyRef.current = true;
                      setBackupEnabled(next);
                    }}
                    ariaLabel={t('admin.reportGroup.backupEnabledLabel')}
                  />
                </div>

                {/* Interval Input + Quick Presets */}
                <div className="pt-3 border-t border-line/70 space-y-2">
                  <label
                    htmlFor="rg-backup-interval"
                    className="block text-[11.5px] font-medium text-ink-soft"
                  >
                    {t('admin.reportGroup.backupIntervalLabel')}
                  </label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {BACKUP_INTERVAL_PRESETS.map((hrs) => {
                      const isSelected = cleanedInterval === String(hrs);
                      const label =
                        hrs === 168
                          ? t('admin.reportGroup.backupPresetWeek')
                          : t('admin.reportGroup.backupPresetHours', {
                              hours: formatNumber(hrs),
                            });
                      return (
                        <Button
                          key={hrs}
                          type="button"
                          size="xs"
                          variant={isSelected ? 'primary' : 'secondary'}
                          disabled={isBusy}
                          onClick={() => {
                            isDirtyRef.current = true;
                            setBackupIntervalHours(String(hrs));
                            if (formError) setFormError(null);
                          }}
                          className="min-h-9 px-2.5"
                        >
                          {label}
                        </Button>
                      );
                    })}
                    <input
                      ref={intervalInputRef}
                      id="rg-backup-interval"
                      name="backupIntervalHours"
                      type="text"
                      dir="ltr"
                      inputMode="numeric"
                      enterKeyHint="done"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-describedby="rg-backup-interval-hint"
                      aria-invalid={isIntervalInvalid ? 'true' : undefined}
                      disabled={isBusy}
                      value={backupIntervalHours}
                      onChange={(e) => {
                        isDirtyRef.current = true;
                        setBackupIntervalHours(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      onBlur={() => setIntervalTouched(true)}
                      placeholder="24"
                      className={`w-24 h-10 px-2.5 rounded-ctl border bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus ${
                        isIntervalInvalid ? 'border-danger' : 'border-line'
                      }`}
                    />
                  </div>
                  <p id="rg-backup-interval-hint" className="text-[10.5px] text-ink-muted m-0">
                    {t('admin.reportGroup.backupIntervalHint')}
                  </p>
                </div>

                {/* Include .env Toggle */}
                <div className="pt-3 border-t border-line/70 flex items-center justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <span className="text-xs font-semibold text-ink block">
                      {t('admin.reportGroup.backupIncludeEnvLabel')}
                    </span>
                    <span className="text-[11px] text-ink-muted block leading-snug">
                      {t('admin.reportGroup.backupIncludeEnvDesc')}
                    </span>
                  </div>
                  <Switch
                    checked={backupIncludeEnv}
                    disabled={isBusy}
                    onChange={(next) => {
                      isDirtyRef.current = true;
                      setBackupIncludeEnv(next);
                    }}
                    ariaLabel={t('admin.reportGroup.backupIncludeEnvLabel')}
                  />
                </div>
              </Card>

              {/* Backup Telemetry & Instant Manual Backup */}
              <Card subCard padding="md" className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h3 className="text-xs font-bold text-ink m-0">
                    {t('admin.reportGroup.backupStatusTitle')}
                  </h3>
                  <Badge variant={savedBackupCfg?.encrypted ? 'success' : 'neutral'} size="xs">
                    <ShieldCheck className="w-3 h-3" />
                    <span>
                      {savedBackupCfg?.encrypted
                        ? t('admin.reportGroup.backupEncryptedBadge')
                        : t('admin.reportGroup.backupStandardBadge')}
                    </span>
                  </Badge>
                </div>

                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 m-0 text-xs">
                  <div className="space-y-0.5">
                    <dt className="text-[11px] text-ink-muted">
                      {t('admin.reportGroup.backupTargetRouteLabel')}
                    </dt>
                    <dd className="m-0 font-medium text-ink">
                      {!savedChatId
                        ? t('admin.reportGroup.modeUnconfigured')
                        : savedBackupTopic
                          ? t('admin.reportGroup.backupTargetTopic', {
                              threadId: formatNumber(savedBackupTopic),
                            })
                          : t('admin.reportGroup.backupTargetDirect')}
                    </dd>
                  </div>

                  <div className="space-y-0.5">
                    <dt className="text-[11px] text-ink-muted">
                      {t('admin.reportGroup.backupLastRunLabel')}
                    </dt>
                    <dd className="m-0 font-medium text-ink">
                      {savedBackupCfg?.lastRunAt ? formatIsoDate(savedBackupCfg.lastRunAt) : '—'}
                    </dd>
                  </div>

                  <div className="space-y-0.5 sm:col-span-2">
                    <dt className="text-[11px] text-ink-muted">
                      {t('admin.reportGroup.backupLastStatusLabel')}
                    </dt>
                    <dd className="m-0">
                      {!lastBackupStatusRaw ? (
                        <span className="text-ink-muted">—</span>
                      ) : isLastBackupSuccess ? (
                        <Badge variant="success" size="xs" dot>
                          {t('admin.reportGroup.backupStatusOk')}
                        </Badge>
                      ) : (
                        <div className="space-y-1 min-w-0">
                          <Badge variant="error" size="xs" dot>
                            {t('admin.reportGroup.backupSendFailed')}
                          </Badge>
                          {lastBackupErrorText && (
                            <p
                              dir="auto"
                              className="text-[11px] text-danger-fg break-words leading-snug m-0"
                            >
                              {lastBackupErrorText}
                            </p>
                          )}
                        </div>
                      )}
                    </dd>
                  </div>
                </dl>

                {hasUnsavedChatChange && cleanedChatId && (
                  <p className="text-[11px] text-warn-fg m-0">
                    {t('admin.reportGroup.backupSaveFirstHint')}
                  </p>
                )}

                <Button
                  type="button"
                  size="sm"
                  variant="tonal"
                  loading={sendBackupNowMutation.isPending}
                  disabled={isBusy || !savedChatId || hasUnsavedChatChange || !canSendBackupNow}
                  onClick={() =>
                    void runGuarded(() => sendBackupNowMutation.mutateAsync()).catch(
                      () => undefined
                    )
                  }
                  block
                  className="min-h-11 sm:min-h-10"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{t('admin.reportGroup.backupSendNowBtn')}</span>
                </Button>
              </Card>
            </div>
          )}

          {/* ── TAB 2: Live Event Reports, 6 Forum Topics & Daily Report ── */}
          {sectionTab === 'reports' && (
            <div className="space-y-4">
              {/* Live Event Routing Toggle */}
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

              {/* 6 Forum Topics */}
              <Card padding="md" className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-2 flex-wrap">
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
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
                    disabled={isBusy || !cleanedChatId}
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
                            disabled={isBusy}
                            value={topics[key]}
                            onChange={(e) => {
                              isDirtyRef.current = true;
                              topicsEditedSinceChatChangeRef.current = true;
                              setTopics((prev) => ({ ...prev, [key]: e.target.value }));
                            }}
                            placeholder={t('admin.reportGroup.topicThreadPlaceholder')}
                            className="flex-1 min-w-0 h-11 sm:h-10 px-2.5 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink placeholder:text-ink-muted rs-focus"
                          />
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={
                              !savedChatId ||
                              hasUnsavedChatChange ||
                              normalizeInputDigits(topics[key]).trim() !==
                                (data?.config?.topics?.[key]
                                  ? String(data.config.topics[key])
                                  : '') ||
                              testingTopic !== null ||
                              isBusy
                            }
                            loading={testingTopic === key}
                            onClick={() => testTopicMutation.mutate(key)}
                            className="h-11 sm:h-10 shrink-0 px-2.5"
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
                    disabled={isBusy}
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
                      inputMode="text"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-describedby="rg-daily-time-hint"
                      disabled={isBusy}
                      value={dailyTime}
                      onChange={(e) => {
                        isDirtyRef.current = true;
                        setDailyTime(e.target.value);
                      }}
                      placeholder="00:00"
                      className="w-full h-11 sm:h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
                    />
                    <p id="rg-daily-time-hint" className="text-[10.5px] text-ink-muted m-0">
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
                      loading={sendDailyNowMutation.isPending}
                      disabled={isBusy}
                      onClick={() =>
                        void runGuarded(() => sendDailyNowMutation.mutateAsync()).catch(
                          () => undefined
                        )
                      }
                      block
                      className="min-h-11 sm:min-h-10"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{t('admin.reportGroup.sendNowBtn')}</span>
                    </Button>
                  </div>
                </div>
              </Card>
            </div>
          )}
        </form>
      )}
    </Modal>
  );
};
