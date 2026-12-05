import React, { useEffect, useState } from 'react';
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
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { Input, Select, Textarea } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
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

function jobStatusVariant(status: string): BadgeVariant {
  if (status === 'completed') return 'success';
  if (status === 'running' || status === 'queued') return 'info';
  if (status === 'cancel_requested') return 'warning';
  if (status === 'cancelled' || status === 'failed') return 'error';
  return 'neutral';
}

export const BroadcastModal: React.FC<BroadcastModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { locale } = useLanguage();
  const { formatNumber } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';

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
    if (!isOpen) return;
    let cancelled = false;
    setPreviewLoading(true);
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
    return () => {
      cancelled = true;
    };
  }, [isOpen, audience, groupId, panelId, localeFilter]);

  const testMutation = useMutation({
    mutationFn: () =>
      api.testAdminBroadcast({
        message: message.trim(),
        parseMode,
        mediaType,
        mediaFileId: mediaType !== 'none' ? mediaFileId.trim() || null : null,
        buttons,
      }),
    onSuccess: () => {
      onNotify(isFa ? 'پیش‌نمایش برای شما ارسال شد.' : 'Test message sent to your DM.', 'success');
    },
    onError: (err) => {
      onNotify(err instanceof Error ? err.message : 'Test failed', 'error');
    },
  });

  const createMutation = useMutation({
    mutationFn: () => {
      const scheduledAt = scheduledLocal ? new Date(scheduledLocal).toISOString() : null;
      return api.createAdminBroadcast({
        audience,
        groupId: groupId || null,
        panelId: panelId || null,
        localeFilter: localeFilter || null,
        message: message.trim(),
        parseMode,
        mediaType,
        mediaFileId: mediaType !== 'none' ? mediaFileId.trim() || null : null,
        buttons,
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
      setButtons([]);
      setScheduledLocal('');
      setTab('jobs');
      void queryClient.invalidateQueries({ queryKey: queryKeys.broadcasts });
    },
    onError: (err) => {
      onNotify(err instanceof Error ? err.message : 'Create failed', 'error');
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (id: string) => api.cancelAdminBroadcast(id),
    onSuccess: () => {
      onNotify(isFa ? 'درخواست لغو ثبت شد.' : 'Cancel requested.', 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.broadcasts });
    },
    onError: (err) => {
      onNotify(err instanceof Error ? err.message : 'Cancel failed', 'error');
    },
  });

  const insertSnippet = (snippet: string) => {
    setMessage((prev) => `${prev}${prev && !prev.endsWith('\n') ? ' ' : ''}${snippet}`);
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
    >
      <div className="space-y-4">
        {/* Tabs */}
        <div className="flex items-center gap-2 border-b border-line pb-2">
          <Button
            variant={tab === 'compose' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setTab('compose')}
          >
            {isFa ? 'نگارش پیام جدید' : 'Compose'}
          </Button>
          <Button
            variant={tab === 'jobs' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setTab('jobs')}
          >
            {isFa ? `صف و تاریخچه (${formatNumber(jobs.length)})` : `Jobs (${jobs.length})`}
          </Button>
        </div>

        {tab === 'compose' ? (
          <div className="space-y-3.5">
            {/* Audience & Combined Filters */}
            <Card padding="md" className="space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                  <Users className="w-3.5 h-3.5 text-brand-fg" />
                  <span>{isFa ? 'مخاطبین هدف' : 'Target Audience'}</span>
                </div>
                <Badge variant="info" size="sm">
                  {previewLoading
                    ? '...'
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
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="text-xs font-semibold text-ink">
                  {isFa ? 'متن پیام' : 'Message Body'}
                </label>
                <div className="flex items-center gap-1.5">
                  <Select
                    compact
                    className="w-28"
                    value={parseMode}
                    onChange={(e) => setParseMode(e.target.value as 'HTML' | 'Markdown' | 'plain')}
                  >
                    <option value="HTML">HTML</option>
                    <option value="Markdown">Markdown</option>
                    <option value="plain">Plain</option>
                  </Select>
                </div>
              </div>

              {parseMode === 'HTML' && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {[
                    { label: '<b>B</b>', snippet: '<b>متن ضخیم</b>' },
                    { label: '<i>I</i>', snippet: '<i>متن کج</i>' },
                    { label: 'Code', snippet: '<code>code</code>' },
                    { label: 'Quote', snippet: '<blockquote>نقل‌قول</blockquote>' },
                    {
                      label: 'Expandable',
                      snippet: '<blockquote expandable>جزئیات بیشتر...</blockquote>',
                    },
                    { label: 'Link', snippet: '<a href="https://example.com">لینک</a>' },
                  ].map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => insertSnippet(item.snippet)}
                      className="px-2 py-1 rounded-ctl border border-line bg-surface-2 hover:bg-surface-3 text-[11px] text-ink cursor-pointer"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              )}

              <Textarea
                rows={5}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={
                  isFa ? 'متن پیام همگانی را بنویسید...' : 'Write your broadcast message...'
                }
              />
            </div>

            {/* Optional Media */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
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

            {/* Inline Buttons Builder */}
            <Card padding="md" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'دکمه‌های شیشه‌ای (اختیاری)' : 'Inline Buttons (optional)'}
                </span>
                <Button variant="secondary" size="xs" onClick={addButtonRow}>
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
                          <span className="text-[11px] text-ink-muted px-2">
                            {isFa ? 'اکشن داخلی ربات' : 'Native bot action'}
                          </span>
                        )}
                      </div>
                      <div className="sm:col-span-1 flex justify-end">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => removeButton(rIdx, cIdx)}
                          aria-label="Remove button"
                        >
                          <Trash2 className="w-3.5 h-3.5 text-danger-fg" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </Card>

            {/* Delivery Options & Scheduling */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div className="flex items-center gap-4 flex-wrap">
                <label className="inline-flex items-center gap-2 text-xs text-ink cursor-pointer">
                  <input
                    type="checkbox"
                    checked={disableNotification}
                    onChange={(e) => setDisableNotification(e.target.checked)}
                  />
                  <span>{isFa ? 'ارسال بی‌صدا (Silent)' : 'Silent notification'}</span>
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-ink cursor-pointer">
                  <input
                    type="checkbox"
                    checked={pinMessage}
                    onChange={(e) => setPinMessage(e.target.checked)}
                  />
                  <span>{isFa ? 'پین خودکار پیام' : 'Pin message'}</span>
                </label>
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
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-line flex-wrap">
              <Button
                variant="secondary"
                size="sm"
                disabled={!message.trim() || testMutation.isPending}
                onClick={() => testMutation.mutate()}
              >
                <TestTube2 className="w-4 h-4" />
                <span>{isFa ? 'ارسال تست به خودم' : 'Send Test to Myself'}</span>
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!message.trim() || createMutation.isPending}
                onClick={() => createMutation.mutate()}
              >
                <Send className="w-4 h-4" />
                <span>
                  {scheduledLocal
                    ? isFa
                      ? 'ثبت زمان‌بندی'
                      : 'Schedule Broadcast'
                    : isFa
                      ? 'شروع ارسال همگانی'
                      : 'Queue Broadcast'}
                </span>
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="flex justify-end">
              <Button variant="secondary" size="xs" onClick={() => void refetchJobs()}>
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isFa ? 'بروزرسانی' : 'Refresh'}</span>
              </Button>
            </div>
            {jobsLoading ? (
              <p className="text-xs text-ink-muted text-center py-6">...</p>
            ) : jobs.length === 0 ? (
              <p className="text-xs text-ink-muted text-center py-6">
                {isFa ? 'هنوز ارسال همگانی ثبت نشده است.' : 'No broadcast jobs yet.'}
              </p>
            ) : (
              jobs.map((job) => {
                const done = job.sentCount + job.failedCount;
                const pct =
                  job.recipientCount > 0
                    ? Math.min(100, Math.round((done / job.recipientCount) * 100))
                    : 100;
                const canCancel = ['queued', 'running'].includes(job.status);
                return (
                  <Card key={job.id} padding="md" className="space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <Badge variant={jobStatusVariant(job.status)} size="xs">
                          {job.status}
                        </Badge>
                        <span className="text-xs font-medium text-ink">{job.audience}</span>
                        {job.scheduledAt && (
                          <Badge variant="neutral" size="xs">
                            <Clock className="w-3 h-3" />{' '}
                            {new Date(job.scheduledAt).toLocaleString(isFa ? 'fa-IR' : 'en-US')}
                          </Badge>
                        )}
                      </div>
                      {canCancel && (
                        <Button
                          variant="danger"
                          size="xs"
                          disabled={cancelMutation.isPending}
                          onClick={() => cancelMutation.mutate(job.id)}
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>{isFa ? 'لغو' : 'Cancel'}</span>
                        </Button>
                      )}
                    </div>
                    <p className="text-xs text-ink-soft m-0 line-clamp-2 whitespace-pre-wrap">
                      {job.message}
                    </p>
                    <div className="space-y-1">
                      <div className="h-1.5 w-full rounded-full bg-surface-3 overflow-hidden">
                        <div
                          className="h-full bg-brand transition-all duration-300"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-ink-muted tnum">
                        <span>
                          {isFa
                            ? `موفق: ${formatNumber(job.sentCount)} | خطا: ${formatNumber(job.failedCount)}`
                            : `Sent: ${formatNumber(job.sentCount)} | Failed: ${formatNumber(job.failedCount)}`}
                        </span>
                        <span>
                          {formatNumber(done)} / {formatNumber(job.recipientCount)} ({pct}%)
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
