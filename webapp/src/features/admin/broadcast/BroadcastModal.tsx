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
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { RichInlineButtonDto } from '@/shared/types/admin.js';

interface BroadcastModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const AUDIENCE_OPTIONS = [
  { value: 'all', fa: 'همه کاربران فعال', en: 'All non-banned users' },
  { value: 'active_subscription', fa: 'دارای سرویس فعال', en: 'Active subscription' },
  { value: 'expiring_soon', fa: 'در حال انقضا (۷۲ ساعت آینده)', en: 'Expiring soon (72h)' },
  { value: 'no_active_subscription', fa: 'بدون سرویس فعال', en: 'No active subscription' },
  { value: 'no_subscription', fa: 'هرگز خرید نکرده', en: 'Never purchased' },
  { value: 'trial_unconverted', fa: 'تست گرفته بدون خرید', en: 'Trial without purchase' },
  { value: 'has_balance', fa: 'دارای موجودی کیف پول', en: 'Positive wallet balance' },
  { value: 'no_purchase_30d', fa: 'بدون خرید در ۳۰ روز اخیر', en: 'No purchase in 30d' },
] as const;

const BUTTON_KIND_OPTIONS: Array<{ value: RichInlineButtonDto['kind']; fa: string; en: string }> = [
  { value: 'url', fa: 'لینک (URL)', en: 'URL Link' },
  { value: 'shop', fa: 'فروشگاه', en: 'Open Shop' },
  { value: 'trial', fa: 'دریافت تست', en: 'Claim Trial' },
  { value: 'wallet', fa: 'کیف پول', en: 'Open Wallet' },
  { value: 'webapp', fa: 'وب‌اپ مینی‌اپ', en: 'Open WebApp' },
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

function localizeJobStatus(status: string, isFa: boolean): string {
  const map: Record<string, { fa: string; en: string }> = {
    queued: { fa: 'در صف ارسال', en: 'Queued' },
    running: { fa: 'در حال ارسال', en: 'Running' },
    completed: { fa: 'تکمیل شده', en: 'Completed' },
    cancel_requested: { fa: 'در حال لغو', en: 'Cancelling' },
    cancelled: { fa: 'لغو شده', en: 'Cancelled' },
    failed: { fa: 'ناموفق', en: 'Failed' },
  };
  const found = map[status];
  return found ? (isFa ? found.fa : found.en) : status;
}

function localizeAudience(audience: string, isFa: boolean): string {
  const found = AUDIENCE_OPTIONS.find((opt) => opt.value === audience);
  return found ? (isFa ? found.fa : found.en) : audience;
}

export const BroadcastModal: React.FC<BroadcastModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { locale, t } = useLanguage();
  const { formatNumber, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';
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
  const [confirmLaunch, setConfirmLaunch] = useState<boolean>(false);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setConfirmLaunch(false);
      setConfirmCancelId(null);
    }
  }, [isOpen]);

  useEffect(() => {
    setConfirmLaunch(false);
  }, [audience, groupId, panelId, localeFilter, message, mediaType, mediaFileId, scheduledLocal]);

  const { data: groupsData } = useQuery({
    queryKey: queryKeys.userGroups,
    queryFn: () => api.getAdminUserGroups(),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const { data: panelsData } = useQuery({
    queryKey: queryKeys.panels,
    queryFn: () => api.getAdminPanels(),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const {
    data: jobsData,
    isLoading: jobsLoading,
    isFetching: jobsFetching,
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
    const timer = window.setTimeout(() => {
      api
        .previewAdminBroadcastAudience({
          audience,
          groupId: groupId || null,
          panelId: panelId || null,
          localeFilter: localeFilter || null,
        })
        .then((res) => {
          if (!cancelled) setAudienceCount(res.count);
        })
        .catch(() => {
          if (!cancelled) setAudienceCount(null);
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOpen, tab, audience, groupId, panelId, localeFilter]);

  const maxChars = mediaType === 'none' ? 4000 : 1024;
  const trimmedMessage = message.trim();
  const charCount = [...trimmedMessage].length;
  const isOverCharLimit = charCount > maxChars;
  const missingMediaId = mediaType !== 'none' && !mediaFileId.trim();

  const buttonValidationError = useMemo(() => {
    for (const row of buttons) {
      for (const btn of row) {
        if (!btn.text.trim()) {
          return isFa ? 'عنوان همه دکمه‌ها باید پر شود.' : 'All button labels must be filled.';
        }
        if (btn.kind === 'url' && !SAFE_BUTTON_URL_RE.test((btn.url ?? '').trim())) {
          return isFa
            ? 'لینک دکمه باید با https:// یا tg:// شروع شود.'
            : 'Button URL must start with https:// or tg://.';
        }
      }
    }
    return null;
  }, [buttons, isFa]);

  const scheduleValidation = useMemo(() => {
    if (!scheduledLocal.trim()) return { valid: true as const, iso: null as string | null };
    const parsed = new Date(scheduledLocal);
    if (Number.isNaN(parsed.getTime())) {
      return {
        valid: false as const,
        error: isFa ? 'تاریخ زمان‌بندی نامعتبر است.' : 'Invalid schedule date.',
      };
    }
    if (parsed.getTime() < Date.now() - 60_000) {
      return {
        valid: false as const,
        error: isFa ? 'زمان‌بندی باید در آینده باشد.' : 'Scheduled time must be in the future.',
      };
    }
    return { valid: true as const, iso: parsed.toISOString() };
  }, [scheduledLocal, isFa]);

  const canSendTest =
    Boolean(trimmedMessage) && !isOverCharLimit && !missingMediaId && !buttonValidationError;

  const canLaunch =
    canSendTest && scheduleValidation.valid && (audienceCount === null || audienceCount > 0);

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
      onNotify(isFa ? 'پیش‌نمایش برای شما ارسال شد.' : 'Test message sent to your DM.', 'success');
    },
    onError: (err) => {
      onNotify(
        err instanceof Error ? err.message : isFa ? 'ارسال تست ناموفق بود.' : 'Test failed',
        'error'
      );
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
      });
    },
    onSuccess: () => {
      onNotify(
        isFa ? 'پیام گروهی در صف ارسال ثبت شد.' : 'Broadcast job queued successfully.',
        'success'
      );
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
      onNotify(
        err instanceof Error ? err.message : isFa ? 'ثبت پیام همگانی ناموفق بود.' : 'Create failed',
        'error'
      );
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.cancelAdminBroadcast(id),
    onSuccess: () => {
      setConfirmCancelId(null);
      onNotify(isFa ? 'درخواست لغو ثبت شد.' : 'Cancel requested.', 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.broadcasts });
    },
    onError: (err) => {
      onNotify(
        err instanceof Error ? err.message : isFa ? 'لغو ارسال ناموفق بود.' : 'Cancel failed',
        'error'
      );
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
    setButtons((prev) => [
      ...prev,
      [{ text: isFa ? 'مشاهده فروشگاه' : 'Open Shop', kind: 'shop' }],
    ]);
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
        label: isFa ? 'ضخیم' : 'Bold',
        open: '<b>',
        close: '</b>',
        placeholder: isFa ? 'متن ضخیم' : 'bold text',
      },
      {
        id: 'i',
        icon: Italic,
        label: isFa ? 'کج' : 'Italic',
        open: '<i>',
        close: '</i>',
        placeholder: isFa ? 'متن کج' : 'italic text',
      },
      {
        id: 'code',
        icon: Code,
        label: isFa ? 'کد' : 'Code',
        open: '<code>',
        close: '</code>',
        placeholder: 'code',
      },
      {
        id: 'quote',
        icon: Quote,
        label: isFa ? 'نقل‌قول' : 'Quote',
        open: '<blockquote>',
        close: '</blockquote>',
        placeholder: isFa ? 'متن نقل‌قول' : 'quoted text',
      },
      {
        id: 'expand',
        icon: ChevronsUpDown,
        label: isFa ? 'بازشونده' : 'Expandable',
        open: '<blockquote expandable>',
        close: '</blockquote>',
        placeholder: isFa ? 'جزئیات بیشتر...' : 'more details...',
      },
      {
        id: 'spoiler',
        icon: EyeOff,
        label: isFa ? 'اسپویلر' : 'Spoiler',
        open: '<tg-spoiler>',
        close: '</tg-spoiler>',
        placeholder: isFa ? 'متن مخفی' : 'spoiler',
      },
      {
        id: 'link',
        icon: Link2,
        label: isFa ? 'لینک' : 'Link',
        open: '<a href="https://example.com">',
        close: '</a>',
        placeholder: isFa ? 'عنوان لینک' : 'link label',
      },
    ],
    [isFa]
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
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{isFa ? 'بله، ثبت شود' : 'Confirm'}</span>
                </Button>
              </div>
            }
          >
            {scheduledLocal
              ? isFa
                ? `پیام برای ${formatNumber(audienceCount ?? 0)} کاربر زمان‌بندی شود؟`
                : `Schedule this broadcast for ${formatNumber(audienceCount ?? 0)} users?`
              : isFa
                ? `ارسال همگانی به ${formatNumber(audienceCount ?? 0)} کاربر بلافاصله شروع شود؟`
                : `Start sending immediately to ${formatNumber(audienceCount ?? 0)} users?`}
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
          >
            <TestTube2 className="w-4 h-4" />
            <span>{isFa ? 'تست به خودم' : 'Send Test'}</span>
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
                    ? isFa
                      ? 'ثبت زمان‌بندی'
                      : 'Schedule'
                    : isFa
                      ? 'شروع ارسال همگانی'
                      : 'Queue Broadcast'}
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
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>{isFa ? 'بروزرسانی صف' : 'Refresh Queue'}</span>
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
      title={isFa ? 'ارسال همگانی پیشرفته' : 'Advanced Broadcast'}
      subtitle={
        isFa
          ? 'HTML غنی، رسانه، دکمه شیشه‌ای، زمان‌بندی و فیلتر ترکیبی'
          : 'Rich HTML, media, inline buttons, scheduling & audience filters'
      }
      footer={modalFooter}
    >
      <div className="space-y-4">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          ariaLabel={isFa ? 'بخش‌های ارسال همگانی' : 'Broadcast sections'}
          options={[
            {
              id: 'compose',
              label: isFa ? 'نگارش پیام جدید' : 'Compose',
              icon: Send,
              tone: 'brand',
            },
            {
              id: 'jobs',
              label: isFa ? 'صف و تاریخچه' : 'Queue & History',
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
                  <span>{isFa ? 'مخاطبین هدف' : 'Target Audience'}</span>
                </div>
                <Badge
                  variant={audienceCount === 0 ? 'warning' : 'info'}
                  size="sm"
                  dot={!previewLoading}
                >
                  {previewLoading
                    ? isFa
                      ? 'در حال محاسبه...'
                      : 'Counting...'
                    : isFa
                      ? `مخاطب تخمینی: ${formatNumber(audienceCount ?? 0)} نفر`
                      : `Estimated: ${formatNumber(audienceCount ?? 0)} users`}
                </Badge>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'دسته مخاطبین' : 'Audience Segment'}
                  </label>
                  <Select compact value={audience} onChange={(e) => setAudience(e.target.value)}>
                    {AUDIENCE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {isFa ? opt.fa : opt.en}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'گروه کاربری (اختیاری)' : 'User Group (optional)'}
                  </label>
                  <Select compact value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                    <option value="">{isFa ? 'همه گروه‌ها' : 'All groups'}</option>
                    {(groupsData?.groups ?? []).map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'پنل سرویس (اختیاری)' : 'Panel Filter (optional)'}
                  </label>
                  <Select compact value={panelId} onChange={(e) => setPanelId(e.target.value)}>
                    <option value="">{isFa ? 'همه پنل‌ها' : 'All panels'}</option>
                    {(panelsData?.panels ?? []).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'زبان کاربر' : 'Language'}
                  </label>
                  <Select
                    compact
                    value={localeFilter}
                    onChange={(e) => setLocaleFilter(e.target.value)}
                  >
                    <option value="">{isFa ? 'همه زبان‌ها' : 'All languages'}</option>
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
                  {isFa ? 'متن پیام' : 'Message Body'}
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
                    <option value="plain">{isFa ? 'متن ساده' : 'Plain'}</option>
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
                placeholder={
                  isFa ? 'متن پیام همگانی را بنویسید...' : 'Write your broadcast message...'
                }
              />

              {isOverCharLimit && (
                <AlertBanner tone="danger">
                  {mediaType !== 'none'
                    ? isFa
                      ? `کپشن رسانه نمی‌تواند بیشتر از ${formatNumber(maxChars)} کاراکتر باشد.`
                      : `Media captions cannot exceed ${maxChars} characters.`
                    : isFa
                      ? `طول پیام نمی‌تواند بیشتر از ${formatNumber(maxChars)} کاراکتر باشد.`
                      : `Message cannot exceed ${maxChars} characters.`}
                </AlertBanner>
              )}

              {/* Optional Media */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'رسانه (اختیاری)' : 'Media (optional)'}
                  </label>
                  <Select
                    compact
                    value={mediaType}
                    onChange={(e) => setMediaType(e.target.value as 'none' | 'photo' | 'video')}
                  >
                    <option value="none">{isFa ? 'فقط متن' : 'Text only'}</option>
                    <option value="photo">{isFa ? 'عکس (file_id / URL)' : 'Photo'}</option>
                    <option value="video">{isFa ? 'ویدیو (file_id / URL)' : 'Video'}</option>
                  </Select>
                </div>
                {mediaType !== 'none' && (
                  <div className="sm:col-span-2 space-y-1">
                    <label className="text-[11px] text-ink-muted block">
                      {isFa ? 'شناسه فایل تلگرام یا لینک مستقیم' : 'Telegram file_id or HTTPS URL'}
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
                  {isFa
                    ? 'برای ارسال عکس یا ویدیو، شناسه فایل یا لینک مستقیم رسانه را وارد کنید.'
                    : 'Enter a Telegram file_id or direct HTTPS URL for the selected media.'}
                </p>
              )}
            </Card>

            {/* Inline Buttons Builder */}
            <Card padding="md" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'دکمه‌های شیشه‌ای (اختیاری)' : 'Inline Buttons (optional)'}
                </span>
                <Button type="button" variant="secondary" size="xs" onClick={addButtonRow}>
                  <Plus className="w-3.5 h-3.5" />
                  <span>{isFa ? 'افزودن ردیف دکمه' : 'Add Button Row'}</span>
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
                          placeholder={isFa ? 'عنوان دکمه' : 'Button label'}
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
                              {isFa ? opt.fa : opt.en}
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
                            {isFa ? 'اکشن داخلی ربات' : 'Native bot action'}
                          </span>
                        )}
                      </div>
                      <div className="sm:col-span-1 flex justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => removeButton(rIdx, cIdx)}
                          aria-label={isFa ? 'حذف دکمه' : 'Remove button'}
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
                    {isFa ? 'ارسال بی‌صدا (بدون نوتیفیکیشن)' : 'Silent notification'}
                  </span>
                  <Switch
                    checked={disableNotification}
                    onChange={setDisableNotification}
                    ariaLabel={isFa ? 'ارسال بی‌صدا' : 'Silent notification'}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-3 py-2">
                  <span className="text-xs font-medium text-ink">
                    {isFa ? 'پین خودکار پیام' : 'Pin message'}
                  </span>
                  <Switch
                    checked={pinMessage}
                    onChange={setPinMessage}
                    ariaLabel={isFa ? 'پین خودکار پیام' : 'Pin message'}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] text-ink-muted flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  <span>{isFa ? 'زمان‌بندی ارسال (اختیاری)' : 'Schedule (optional)'}</span>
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
            ) : jobs.length === 0 ? (
              <EmptyState
                icon={<Radio />}
                tone="neutral"
                title={isFa ? 'هنوز ارسال همگانی ثبت نشده است' : 'No broadcast jobs yet'}
                description={
                  isFa
                    ? 'از تب نگارش پیام می‌توانید اولین ارسال همگانی را ثبت کنید.'
                    : 'Switch to Compose to launch or schedule your first broadcast.'
                }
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
                          {localizeJobStatus(job.status, isFa)}
                        </Badge>
                        <span className="text-xs font-semibold text-ink">
                          {localizeAudience(job.audience, isFa)}
                        </span>
                        {job.mediaType === 'photo' && (
                          <Badge variant="neutral" size="xs">
                            <ImageIcon className="w-3 h-3" />
                            <span>{isFa ? 'عکس' : 'Photo'}</span>
                          </Badge>
                        )}
                        {job.mediaType === 'video' && (
                          <Badge variant="neutral" size="xs">
                            <Film className="w-3 h-3" />
                            <span>{isFa ? 'ویدیو' : 'Video'}</span>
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
                            >
                              <XCircle className="w-3.5 h-3.5" />
                              <span>{isFa ? 'تأیید لغو' : 'Confirm Cancel'}</span>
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
                            <span>{isFa ? 'لغو ارسال' : 'Cancel'}</span>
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
                        label={localizeJobStatus(job.status, isFa)}
                      />
                      <div className="grid grid-cols-3 gap-1.5 text-[11px] tnum">
                        <div className="rounded-ctl bg-surface-2 border border-line px-2 py-1 flex items-center justify-between">
                          <span className="text-ink-muted">{isFa ? 'کل' : 'Total'}</span>
                          <span className="font-semibold text-ink">
                            {formatNumber(job.recipientCount)}
                          </span>
                        </div>
                        <div className="rounded-ctl bg-ok-soft border border-ok/20 px-2 py-1 flex items-center justify-between">
                          <span className="text-ok-fg">{isFa ? 'موفق' : 'Sent'}</span>
                          <span className="font-semibold text-ok-fg">
                            {formatNumber(job.sentCount)}
                          </span>
                        </div>
                        <div className="rounded-ctl bg-danger-soft border border-danger/20 px-2 py-1 flex items-center justify-between">
                          <span className="text-danger-fg">{isFa ? 'خطا' : 'Failed'}</span>
                          <span className="font-semibold text-danger-fg">
                            {formatNumber(job.failedCount)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted tnum pt-0.5 flex-wrap">
                        <span>
                          {isFa
                            ? `${formatNumber(done)} از ${formatNumber(job.recipientCount)} (${formatNumber(pct)}٪)`
                            : `${formatNumber(done)} of ${formatNumber(job.recipientCount)} (${pct}%)`}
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
