import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Radio,
  Send,
  TestTube2,
  Plus,
  Trash2,
  XCircle,
  Clock,
  Users,
  RefreshCw,
  Bold,
  Italic,
  Code,
  Quote,
  EyeOff,
  Link2,
  ChevronsUpDown,
  ListChecks,
  Image as ImageIcon,
  Film,
  Check,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { Input, Select, Textarea } from '@/shared/components/ui/Input.js';
import { IconTile, type TileTone } from '@/shared/components/ui/IconTile.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { ProgressBar } from '@/shared/components/ui/ProgressBar.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { countTelegramVisibleChars, createIdempotencyKey } from '@/shared/lib/idempotency.js';
import type { RichInlineButtonDto } from '@/shared/types/admin.js';

interface BroadcastModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const AUDIENCE_OPTIONS = [
  { value: 'all', labelKey: 'admin.broadcast.audienceAll' },
  { value: 'active_subscription', labelKey: 'admin.broadcast.audienceActiveSub' },
  { value: 'expiring_soon', labelKey: 'admin.broadcast.audienceExpiringSoon' },
  { value: 'no_active_subscription', labelKey: 'admin.broadcast.audienceNoActiveSub' },
  { value: 'no_subscription', labelKey: 'admin.broadcast.audienceNeverPurchased' },
  { value: 'trial_unconverted', labelKey: 'admin.broadcast.audienceTrialUnconverted' },
  { value: 'has_balance', labelKey: 'admin.broadcast.audienceHasBalance' },
  { value: 'no_purchase_30d', labelKey: 'admin.broadcast.audienceNoPurchase30d' },
] as const;

const BUTTON_KIND_OPTIONS = [
  { value: 'url' as RichInlineButtonDto['kind'], labelKey: 'admin.broadcast.btnKindUrl' as const },
  {
    value: 'shop' as RichInlineButtonDto['kind'],
    labelKey: 'admin.broadcast.btnKindShop' as const,
  },
  {
    value: 'trial' as RichInlineButtonDto['kind'],
    labelKey: 'admin.broadcast.btnKindTrial' as const,
  },
  {
    value: 'wallet' as RichInlineButtonDto['kind'],
    labelKey: 'admin.broadcast.btnKindWallet' as const,
  },
  {
    value: 'webapp' as RichInlineButtonDto['kind'],
    labelKey: 'admin.broadcast.btnKindWebapp' as const,
  },
];

const SAFE_BUTTON_URL_RE = /^(https?:\/\/|tg:\/\/)\S+$/i;

function jobStatusVariant(status: string): BadgeVariant {
  if (status === 'completed') return 'success';
  if (status === 'running' || status === 'queued') return 'info';
  if (status === 'cancel_requested') return 'warning';
  if (status === 'cancelled' || status === 'failed') return 'error';
  return 'neutral';
}

function jobProgressTone(status: string): TileTone {
  if (status === 'completed') return 'ok';
  if (status === 'cancel_requested') return 'warn';
  if (status === 'cancelled' || status === 'failed') return 'danger';
  return 'brand';
}

function localizeJobStatus(status: string, t: ReturnType<typeof useLanguage>['t']): string {
  switch (status) {
    case 'queued':
      return t('admin.broadcast.jobStatusQueued');
    case 'running':
      return t('admin.broadcast.jobStatusRunning');
    case 'completed':
      return t('admin.broadcast.jobStatusCompleted');
    case 'cancel_requested':
      return t('admin.broadcast.jobStatusCancelling');
    case 'cancelled':
      return t('admin.broadcast.jobStatusCancelled');
    case 'failed':
      return t('admin.broadcast.jobStatusFailed');
    default:
      return status;
  }
}

function localizeAudience(audience: string, t: ReturnType<typeof useLanguage>['t']): string {
  const found = AUDIENCE_OPTIONS.find((opt) => opt.value === audience);
  return found ? t(found.labelKey) : audience;
}

export const BroadcastModal: React.FC<BroadcastModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t } = useLanguage();
  const { formatNumber, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [tab, setTab] = useState<'compose' | 'jobs'>('compose');
  const [audience, setAudience] = useState<string>('all');
  const [groupId, setGroupId] = useState<string>('');
  const [panelId, setPanelId] = useState<string>('');
  const [localeFilter, setLocaleFilter] = useState<string>('');
  const [parseMode, setParseMode] = useState<'HTML' | 'Markdown' | 'plain'>('HTML');
  const [message, setMessage] = useState<string>('');
  const [mediaType, setMediaType] = useState<'none' | 'photo' | 'video'>('none');
  const [mediaFileId, setMediaFileId] = useState<string>('');
  const [buttons, setButtons] = useState<RichInlineButtonDto[][]>([]);
  const [disableNotification, setDisableNotification] = useState<boolean>(false);
  const [pinMessage, setPinMessage] = useState<boolean>(false);
  const [scheduledLocal, setScheduledLocal] = useState<string>('');
  const [audienceCount, setAudienceCount] = useState<number | null>(null);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<boolean>(false);
  const [previewAttempt, setPreviewAttempt] = useState<number>(0);
  const [confirmLaunch, setConfirmLaunch] = useState<boolean>(false);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey('bc'));

  useEffect(() => {
    if (!isOpen) {
      setConfirmLaunch(false);
      setConfirmCancelId(null);
      idempotencyKeyRef.current = createIdempotencyKey('bc');
    }
  }, [isOpen]);

  useEffect(() => {
    setConfirmLaunch(false);
    idempotencyKeyRef.current = createIdempotencyKey('bc');
  }, [audience, groupId, panelId, localeFilter, message, mediaType, mediaFileId, scheduledLocal]);

  const { data: groupsData } = useQuery({
    queryKey: queryKeys.userGroups,
    queryFn: () => api.getAdminUserGroups(),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const { data: panelsData } = useQuery({
    queryKey: queryKeys.panelsLite,
    queryFn: () => api.getAdminPanels({ includeHealth: false }),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const {
    data: jobsData,
    isLoading: jobsLoading,
    isFetching: jobsFetching,
    isError: jobsError,
    refetch: refetchJobs,
  } = useQuery({
    queryKey: queryKeys.broadcasts,
    queryFn: () => api.getAdminBroadcastJobs(),
    enabled: isOpen,
    refetchInterval: (query) => {
      const jobs = query.state.data?.jobs ?? [];
      const hasActive = jobs.some((j) =>
        ['queued', 'running', 'cancel_requested'].includes(j.status)
      );
      return hasActive ? 5_000 : false;
    },
  });

  useEffect(() => {
    if (!isOpen || tab !== 'compose') return;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(false);
    const timer = window.setTimeout(() => {
      api
        .previewAdminBroadcastAudience({
          audience,
          groupId: groupId || null,
          panelId: panelId || null,
          localeFilter: localeFilter || null,
        })
        .then((res) => {
          if (!cancelled) {
            setAudienceCount(res.count);
            setPreviewError(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setAudienceCount(null);
            setPreviewError(true);
          }
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOpen, tab, audience, groupId, panelId, localeFilter, previewAttempt]);

  const maxChars = mediaType === 'none' ? 4000 : 1024;
  const trimmedMessage = message.trim();
  const charCount = countTelegramVisibleChars(trimmedMessage, parseMode);
  const isOverCharLimit = charCount > maxChars;
  const missingMediaId = mediaType !== 'none' && !mediaFileId.trim();

  const buttonValidationError = useMemo(() => {
    for (const row of buttons) {
      for (const btn of row) {
        if (!btn.text.trim()) {
          return t('admin.broadcast.allButtonLabelsMustBe');
        }
        if (btn.kind === 'url' && !SAFE_BUTTON_URL_RE.test((btn.url ?? '').trim())) {
          return t('admin.broadcast.buttonUrlMustStartWith');
        }
      }
    }
    return null;
  }, [buttons, t]);

  const scheduleValidation = useMemo(() => {
    if (!scheduledLocal.trim()) return { valid: true as const, iso: null as string | null };
    const parsed = new Date(scheduledLocal);
    if (Number.isNaN(parsed.getTime())) {
      return {
        valid: false as const,
        error: t('admin.broadcast.invalidScheduleDate'),
      };
    }
    if (parsed.getTime() <= Date.now()) {
      return {
        valid: false as const,
        error: t('admin.broadcast.scheduledTimeMustBeIn'),
      };
    }
    return { valid: true as const, iso: parsed.toISOString() };
  }, [scheduledLocal, t]);

  const canSendTest =
    Boolean(trimmedMessage) && !isOverCharLimit && !missingMediaId && !buttonValidationError;

  const canLaunch =
    canSendTest &&
    scheduleValidation.valid &&
    !previewLoading &&
    !previewError &&
    audienceCount !== null &&
    audienceCount > 0;

  const sanitizedButtons = useMemo(
    () =>
      buttons.map((row) =>
        row.map((btn) => ({
          ...btn,
          text: btn.text.trim(),
          url: btn.kind === 'url' ? (btn.url ?? '').trim() : undefined,
        }))
      ),
    [buttons]
  );

  const testMutation = useMutation({
    mutationFn: () =>
      api.testAdminBroadcast({
        message: trimmedMessage,
        parseMode,
        mediaType,
        mediaFileId: mediaType !== 'none' ? mediaFileId.trim() : null,
        buttons: sanitizedButtons,
      }),
    onSuccess: () => {
      onNotify(t('admin.broadcast.testMessageSentToYour'), 'success');
    },
    onError: (err) => {
      onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error');
    },
  });

  const createMutation = useMutation({
    mutationFn: () => {
      const scheduledAt = scheduleValidation.valid ? scheduleValidation.iso : null;
      return api.createAdminBroadcast({
        audience,
        groupId: groupId || null,
        panelId: panelId || null,
        localeFilter: localeFilter || null,
        message: trimmedMessage,
        parseMode,
        mediaType,
        mediaFileId: mediaType !== 'none' ? mediaFileId.trim() : null,
        buttons: sanitizedButtons,
        disableNotification,
        pinMessage,
        scheduledAt,
        idempotencyKey: idempotencyKeyRef.current,
      });
    },
    onSuccess: () => {
      onNotify(t('admin.broadcast.broadcastJobQueuedSuccessfully'), 'success');
      idempotencyKeyRef.current = createIdempotencyKey('bc');
      setMessage('');
      setMediaType('none');
      setMediaFileId('');
      setButtons([]);
      setDisableNotification(false);
      setPinMessage(false);
      setScheduledLocal('');
      setConfirmLaunch(false);
      setTab('jobs');
      void queryClient.invalidateQueries({ queryKey: queryKeys.broadcasts });
    },
    onError: (err) => {
      onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error');
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.cancelAdminBroadcast(id),
    onSuccess: () => {
      setConfirmCancelId(null);
      onNotify(t('admin.broadcast.cancelRequested'), 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.broadcasts });
    },
    onError: (err) => {
      onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error');
    },
  });

  const applyHtmlTag = (openTag: string, closeTag: string, placeholder: string) => {
    const el = textareaRef.current;
    if (!el) {
      setMessage(
        (prev) =>
          `${prev}${prev && !prev.endsWith('\n') ? ' ' : ''}${openTag}${placeholder}${closeTag}`
      );
      return;
    }
    const start = el.selectionStart ?? message.length;
    const end = el.selectionEnd ?? message.length;
    const selected = message.slice(start, end) || placeholder;
    const next = `${message.slice(0, start)}${openTag}${selected}${closeTag}${message.slice(end)}`;
    setMessage(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const cursorStart = start + openTag.length;
      el.setSelectionRange(cursorStart, cursorStart + selected.length);
    });
  };

  const addButtonRow = () => {
    setButtons((prev) => [...prev, [{ text: t('admin.broadcast.openShop'), kind: 'shop' }]]);
  };

  const updateButton = (rowIdx: number, colIdx: number, patch: Partial<RichInlineButtonDto>) => {
    setButtons((prev) =>
      prev.map((row, r) =>
        r !== rowIdx ? row : row.map((b, c) => (c !== colIdx ? b : { ...b, ...patch }))
      )
    );
  };

  const removeButton = (rowIdx: number, colIdx: number) => {
    setButtons((prev) =>
      prev
        .map((row, r) => (r !== rowIdx ? row : row.filter((_, c) => c !== colIdx)))
        .filter((row) => row.length > 0)
    );
  };

  const jobs = jobsData?.jobs ?? [];

  const htmlTools = useMemo(
    () => [
      {
        id: 'b',
        icon: Bold,
        label: t('admin.broadcast.bold'),
        open: '<b>',
        close: '</b>',
        placeholder: t('admin.broadcast.boldText'),
      },
      {
        id: 'i',
        icon: Italic,
        label: t('admin.broadcast.italic'),
        open: '<i>',
        close: '</i>',
        placeholder: t('admin.broadcast.italicText'),
      },
      {
        id: 'code',
        icon: Code,
        label: t('admin.broadcast.code'),
        open: '<code>',
        close: '</code>',
        placeholder: 'code',
      },
      {
        id: 'quote',
        icon: Quote,
        label: t('admin.broadcast.quote'),
        open: '<blockquote>',
        close: '</blockquote>',
        placeholder: t('admin.broadcast.quotedText'),
      },
      {
        id: 'expand',
        icon: ChevronsUpDown,
        label: t('admin.broadcast.expandable'),
        open: '<blockquote expandable>',
        close: '</blockquote>',
        placeholder: t('admin.broadcast.moreDetails'),
      },
      {
        id: 'spoiler',
        icon: EyeOff,
        label: t('admin.broadcast.spoiler'),
        open: '<tg-spoiler>',
        close: '</tg-spoiler>',
        placeholder: t('admin.broadcast.spoiler2'),
      },
      {
        id: 'link',
        icon: Link2,
        label: t('admin.broadcast.link'),
        open: '<a href="https://example.com">',
        close: '</a>',
        placeholder: t('admin.broadcast.linkLabel'),
      },
    ],
    [t]
  );

  const modalFooter =
    tab === 'compose' ? (
      <div className="flex flex-col gap-2.5">
        {confirmLaunch && (
          <AlertBanner
            tone="warn"
            action={
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={createMutation.isPending}
                  onClick={() => setConfirmLaunch(false)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  size="xs"
                  variant="primary"
                  loading={createMutation.isPending}
                  onClick={() => createMutation.mutate()}
                  icon={<Check className="w-3.5 h-3.5" />}
                >
                  <span>{t('admin.broadcast.confirm')}</span>
                </Button>
              </div>
            }
          >
            {scheduledLocal
              ? t('admin.broadcast.scheduleThisBroadcastForUsers', {
                  v0: formatNumber(audienceCount ?? 0),
                })
              : t('admin.broadcast.startSendingImmediatelyToUsers', {
                  v0: formatNumber(audienceCount ?? 0),
                })}
          </AlertBanner>
        )}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!canSendTest || testMutation.isPending}
            loading={testMutation.isPending}
            onClick={() => testMutation.mutate()}
            icon={<TestTube2 className="w-4 h-4" />}
          >
            <span>{t('admin.broadcast.sendTest')}</span>
          </Button>
          <div className="flex items-center gap-2 ms-auto">
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>
              {t('common.close')}
            </Button>
            {!confirmLaunch && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!canLaunch || createMutation.isPending}
                onClick={() => setConfirmLaunch(true)}
              >
                <Send className="w-4 h-4" />
                <span>
                  {scheduledLocal
                    ? t('admin.broadcast.schedule')
                    : t('admin.broadcast.queueBroadcast')}
                </span>
              </Button>
            )}
          </div>
        </div>
      </div>
    ) : (
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="tonal"
          size="sm"
          loading={jobsFetching}
          onClick={() => void refetchJobs()}
          icon={<RefreshCw className="w-3.5 h-3.5" />}
        >
          <span>{t('admin.broadcast.refreshQueue')}</span>
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
          {t('common.close')}
        </Button>
      </div>
    );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="2xl"
      icon={
        <IconTile tone="info" size="md">
          <Radio />
        </IconTile>
      }
      title={t('admin.broadcast.advancedBroadcast')}
      subtitle={t('admin.broadcast.richHtmlMediaInlineButtons')}
      footer={modalFooter}
    >
      <div className="space-y-4">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          ariaLabel={t('admin.broadcast.broadcastSections')}
          options={[
            {
              id: 'compose',
              label: t('admin.broadcast.compose'),
              icon: Send,
              tone: 'brand',
            },
            {
              id: 'jobs',
              label: t('admin.broadcast.queueHistory'),
              icon: ListChecks,
              count: formatNumber(jobs.length),
              tone: 'default',
            },
          ]}
        />

        {tab === 'compose' ? (
          <div className="space-y-3.5">
            {/* Audience & Combined Filters */}
            <Card padding="md" className="space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                  <Users className="w-3.5 h-3.5 text-brand-fg" />
                  <span>{t('admin.broadcast.targetAudience')}</span>
                </div>
                {previewError ? (
                  <div className="flex items-center gap-1.5">
                    <Badge variant="error" size="sm">
                      {t('common.networkError')}
                    </Badge>
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      onClick={() => setPreviewAttempt((n) => n + 1)}
                    >
                      {t('common.retry')}
                    </Button>
                  </div>
                ) : (
                  <Badge
                    variant={audienceCount === 0 ? 'warning' : 'info'}
                    size="sm"
                    dot={!previewLoading}
                  >
                    {previewLoading
                      ? t('admin.broadcast.counting')
                      : t('admin.broadcast.estimatedUsers', {
                          v0: formatNumber(audienceCount ?? 0),
                        })}
                  </Badge>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.broadcast.audienceSegment')}
                  </label>
                  <Select compact value={audience} onChange={(e) => setAudience(e.target.value)}>
                    {AUDIENCE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {t(opt.labelKey)}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.broadcast.userGroupOptional')}
                  </label>
                  <Select compact value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                    <option value="">{t('admin.broadcast.allGroups')}</option>
                    {(groupsData?.groups ?? []).map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.broadcast.panelFilterOptional')}
                  </label>
                  <Select compact value={panelId} onChange={(e) => setPanelId(e.target.value)}>
                    <option value="">{t('admin.broadcast.allPanels')}</option>
                    {(panelsData?.panels ?? []).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.broadcast.language')}
                  </label>
                  <Select
                    compact
                    value={localeFilter}
                    onChange={(e) => setLocaleFilter(e.target.value)}
                  >
                    <option value="">{t('admin.broadcast.allLanguages')}</option>
                    <option value="fa">فارسی (FA)</option>
                    <option value="en">English (EN)</option>
                  </Select>
                </div>
              </div>
            </Card>

            {/* Message Editor */}
            <Card padding="md" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="text-xs font-semibold text-ink">
                  {t('admin.broadcast.messageBody')}
                </label>
                <div className="flex items-center gap-2">
                  <span
                    className={`text-[11px] font-mono tnum ${
                      isOverCharLimit ? 'text-danger-fg font-semibold' : 'text-ink-muted'
                    }`}
                  >
                    <bdi dir="ltr">
                      {formatNumber(charCount)} / {formatNumber(maxChars)}
                    </bdi>
                  </span>
                  <Select
                    compact
                    className="w-28"
                    value={parseMode}
                    onChange={(e) => setParseMode(e.target.value as 'HTML' | 'Markdown' | 'plain')}
                  >
                    <option value="HTML">HTML</option>
                    <option value="Markdown">Markdown</option>
                    <option value="plain">{t('admin.broadcast.plain')}</option>
                  </Select>
                </div>
              </div>

              {parseMode === 'HTML' && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {htmlTools.map((tool) => {
                    const ToolIcon = tool.icon;
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        onClick={() => applyHtmlTag(tool.open, tool.close, tool.placeholder)}
                        className="inline-flex items-center gap-1 px-2 h-7 rounded-ctl border border-line bg-surface-2 hover:bg-surface-3 text-[11px] font-medium text-ink cursor-pointer transition-colors press rs-focus"
                      >
                        <ToolIcon className="w-3 h-3 text-ink-soft shrink-0" />
                        <span>{tool.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <Textarea
                ref={textareaRef}
                rows={5}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={t('admin.broadcast.writeYourBroadcastMessage')}
              />

              {isOverCharLimit && (
                <AlertBanner tone="danger">
                  {mediaType !== 'none'
                    ? t('admin.broadcast.mediaCaptionsCannotExceedCharacters', {
                        v0: formatNumber(maxChars),
                      })
                    : t('admin.broadcast.messageCannotExceedCharacters', {
                        v0: formatNumber(maxChars),
                      })}
                </AlertBanner>
              )}

              {/* Optional Media */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.broadcast.mediaOptional')}
                  </label>
                  <Select
                    compact
                    value={mediaType}
                    onChange={(e) => setMediaType(e.target.value as 'none' | 'photo' | 'video')}
                  >
                    <option value="none">{t('admin.broadcast.textOnly')}</option>
                    <option value="photo">{t('admin.broadcast.photo')}</option>
                    <option value="video">{t('admin.broadcast.video')}</option>
                  </Select>
                </div>
                {mediaType !== 'none' && (
                  <div className="sm:col-span-2 space-y-1">
                    <label className="text-[11px] text-ink-muted block">
                      {t('admin.broadcast.telegramFileIdOrHttps')}
                    </label>
                    <Input
                      dir="ltr"
                      value={mediaFileId}
                      onChange={(e) => setMediaFileId(e.target.value)}
                      placeholder="AgACAgQAAxk... or https://..."
                    />
                  </div>
                )}
              </div>
              {missingMediaId && (
                <p className="text-[11px] text-warn-fg m-0">
                  {t('admin.broadcast.enterATelegramFileId')}
                </p>
              )}
            </Card>

            {/* Inline Buttons Builder */}
            <Card padding="md" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink">
                  {t('admin.broadcast.inlineButtonsOptional')}
                </span>
                <Button type="button" variant="secondary" size="xs" onClick={addButtonRow}>
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('admin.broadcast.addButtonRow')}</span>
                </Button>
              </div>
              {buttons.map((row, rIdx) => (
                <div
                  key={rIdx}
                  className="space-y-2 rounded-ctl border border-line bg-surface-2 p-2.5"
                >
                  {row.map((btn, cIdx) => (
                    <div key={cIdx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                      <div className="sm:col-span-4">
                        <Input
                          value={btn.text}
                          onChange={(e) => updateButton(rIdx, cIdx, { text: e.target.value })}
                          placeholder={t('admin.broadcast.buttonLabel')}
                        />
                      </div>
                      <div className="sm:col-span-3">
                        <Select
                          compact
                          value={btn.kind}
                          onChange={(e) =>
                            updateButton(rIdx, cIdx, {
                              kind: e.target.value as RichInlineButtonDto['kind'],
                            })
                          }
                        >
                          {BUTTON_KIND_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {t(opt.labelKey)}
                            </option>
                          ))}
                        </Select>
                      </div>
                      <div className="sm:col-span-4">
                        {btn.kind === 'url' ? (
                          <Input
                            dir="ltr"
                            value={btn.url ?? ''}
                            onChange={(e) => updateButton(rIdx, cIdx, { url: e.target.value })}
                            placeholder="https://t.me/..."
                          />
                        ) : (
                          <span className="text-[11px] text-ink-muted px-2 block">
                            {t('admin.broadcast.nativeBotAction')}
                          </span>
                        )}
                      </div>
                      <div className="sm:col-span-1 flex justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => removeButton(rIdx, cIdx)}
                          aria-label={t('admin.broadcast.removeButton')}
                        >
                          <Trash2 className="w-3.5 h-3.5 text-danger-fg" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ))}
              {buttonValidationError && (
                <p className="text-[11px] text-danger-fg m-0">{buttonValidationError}</p>
              )}
            </Card>

            {/* Delivery Options & Scheduling */}
            <Card padding="md" className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                  <span className="text-xs font-medium text-ink">
                    {t('admin.broadcast.silentNotification')}
                  </span>
                  <Switch
                    checked={disableNotification}
                    onChange={setDisableNotification}
                    ariaLabel={t('admin.broadcast.silentNotification2')}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                  <span className="text-xs font-medium text-ink">
                    {t('admin.broadcast.pinMessage')}
                  </span>
                  <Switch
                    checked={pinMessage}
                    onChange={setPinMessage}
                    ariaLabel={t('admin.broadcast.pinMessage')}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] text-ink-muted flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  <span>{t('admin.broadcast.scheduleOptional')}</span>
                </label>
                <Input
                  type="datetime-local"
                  dir="ltr"
                  value={scheduledLocal}
                  onChange={(e) => setScheduledLocal(e.target.value)}
                />
                {!scheduleValidation.valid && (
                  <p className="text-[11px] text-danger-fg m-0">{scheduleValidation.error}</p>
                )}
              </div>
            </Card>
          </div>
        ) : (
          <div className="space-y-2.5">
            {jobsLoading ? (
              <SkeletonList count={3} />
            ) : jobsError && !jobsData ? (
              <AlertBanner
                tone="danger"
                action={
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    icon={<RefreshCw className="w-3.5 h-3.5" />}
                    onClick={() => void refetchJobs()}
                  >
                    {t('common.retry')}
                  </Button>
                }
              >
                {t('common.networkError')}
              </AlertBanner>
            ) : jobs.length === 0 ? (
              <EmptyState
                icon={<Radio />}
                tone="neutral"
                title={t('admin.broadcast.noBroadcastJobsYet')}
                description={t('admin.broadcast.switchToComposeToLaunch')}
              />
            ) : (
              jobs.map((job) => {
                const done = job.sentCount + job.failedCount;
                const pct =
                  job.recipientCount > 0
                    ? Math.min(100, Math.round((done / job.recipientCount) * 100))
                    : job.status === 'completed'
                      ? 100
                      : 0;
                const canCancel = ['queued', 'running'].includes(job.status);
                const confirmingCancel = confirmCancelId === job.id;
                return (
                  <Card key={job.id} padding="md" className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                        <Badge variant={jobStatusVariant(job.status)} size="xs" dot>
                          {localizeJobStatus(job.status, t)}
                        </Badge>
                        <span className="text-xs font-semibold text-ink">
                          {localizeAudience(job.audience, t)}
                        </span>
                        {job.mediaType === 'photo' && (
                          <Badge variant="neutral" size="xs">
                            <ImageIcon className="w-3 h-3" />
                            <span>{t('admin.broadcast.photo2')}</span>
                          </Badge>
                        )}
                        {job.mediaType === 'video' && (
                          <Badge variant="neutral" size="xs">
                            <Film className="w-3 h-3" />
                            <span>{t('admin.broadcast.video2')}</span>
                          </Badge>
                        )}
                      </div>

                      {canCancel &&
                        (confirmingCancel ? (
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={cancelMutation.isPending}
                              onClick={() => setConfirmCancelId(null)}
                            >
                              {t('common.cancel')}
                            </Button>
                            <Button
                              type="button"
                              variant="danger"
                              size="xs"
                              loading={cancelMutation.isPending}
                              onClick={() => cancelMutation.mutate(job.id)}
                              icon={<XCircle className="w-3.5 h-3.5" />}
                            >
                              <span>{t('admin.broadcast.confirmCancel')}</span>
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="danger"
                            size="xs"
                            disabled={cancelMutation.isPending}
                            onClick={() => setConfirmCancelId(job.id)}
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>{t('admin.broadcast.cancel')}</span>
                          </Button>
                        ))}
                    </div>

                    <p className="text-xs text-ink-soft m-0 line-clamp-2 whitespace-pre-wrap leading-relaxed">
                      {job.message}
                    </p>

                    <div className="space-y-1.5">
                      <ProgressBar
                        value={pct}
                        tone={jobProgressTone(job.status)}
                        size="md"
                        label={localizeJobStatus(job.status, t)}
                      />
                      <div className="grid grid-cols-3 gap-1.5 text-[11px] tnum">
                        <div className="rounded-ctl bg-surface-2 border border-line px-2 py-1 flex items-center justify-between">
                          <span className="text-ink-muted">{t('admin.broadcast.total')}</span>
                          <span className="font-semibold text-ink">
                            {formatNumber(job.recipientCount)}
                          </span>
                        </div>
                        <div className="rounded-ctl bg-ok-soft border border-ok/20 px-2 py-1 flex items-center justify-between">
                          <span className="text-ok-fg">{t('admin.broadcast.sent')}</span>
                          <span className="font-semibold text-ok-fg">
                            {formatNumber(job.sentCount)}
                          </span>
                        </div>
                        <div className="rounded-ctl bg-danger-soft border border-danger/20 px-2 py-1 flex items-center justify-between">
                          <span className="text-danger-fg">{t('admin.broadcast.failed')}</span>
                          <span className="font-semibold text-danger-fg">
                            {formatNumber(job.failedCount)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted tnum pt-0.5 flex-wrap">
                        <span>
                          {t('admin.broadcast.of', {
                            v0: formatNumber(done),
                            v1: formatNumber(job.recipientCount),
                            v2: formatNumber(pct),
                          })}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3 shrink-0" />
                          <span>{formatIsoDate(job.scheduledAt ?? job.createdAt)}</span>
                        </span>
                      </div>
                    </div>
                  </Card>
                );
              })
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
