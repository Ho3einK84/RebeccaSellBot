import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Megaphone,
  Plus,
  Trash2,
  CheckCircle2,
  Send,
  Edit3,
  Download,
  Clock,
  Save,
  Bold,
  Italic,
  Code,
  Quote,
  EyeOff,
  Link2,
  ChevronsUpDown,
  FileText,
  RefreshCw,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { Input, Select, Textarea } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type { ChannelPostDto, RichInlineButtonDto } from '@/shared/types/admin.js';

interface ChannelsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const SAFE_URL_RE = /^(https?:\/\/|tg:\/\/)\S+$/i;

function postStatusVariant(status: string): BadgeVariant {
  if (status === 'published') return 'success';
  if (status === 'scheduled') return 'info';
  if (status === 'failed' || status === 'deleted') return 'error';
  return 'neutral';
}

function localizePostStatus(status: string, isFa: boolean): string {
  const map: Record<string, { fa: string; en: string }> = {
    draft: { fa: 'پیش‌نویس', en: 'Draft' },
    scheduled: { fa: 'زمان‌بندی‌شده', en: 'Scheduled' },
    published: { fa: 'منتشر شده', en: 'Published' },
    failed: { fa: 'ناموفق', en: 'Failed' },
    deleted: { fa: 'حذف شده', en: 'Deleted' },
  };
  const found = map[status];
  return found ? (isFa ? found.fa : found.en) : status;
}

export const ChannelsModal: React.FC<ChannelsModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { locale, t } = useLanguage();
  const { formatNumber, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';
  const postTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [tab, setTab] = useState<'channels' | 'posts'>('channels');

  // Add channel form
  const [chatId, setChatId] = useState('');
  const [channelTitle, setChannelTitle] = useState('');
  const [inviteLink, setInviteLink] = useState('');

  // Post composer
  const [selectedChannelId, setSelectedChannelId] = useState('');
  const [postTitle, setPostTitle] = useState('');
  const [postText, setPostText] = useState('');
  const [parseMode, setParseMode] = useState<'HTML' | 'Markdown' | 'plain'>('HTML');
  const [mediaType, setMediaType] = useState<'none' | 'photo' | 'video'>('none');
  const [mediaFileId, setMediaFileId] = useState('');
  const [buttons, setButtons] = useState<RichInlineButtonDto[][]>([]);
  const [disableNotification, setDisableNotification] = useState(false);
  const [pinMessage, setPinMessage] = useState(false);
  const [scheduledLocal, setScheduledLocal] = useState('');

  // Confirmations & live edit
  const [confirmDeleteChannelId, setConfirmDeleteChannelId] = useState<string | null>(null);
  const [confirmDeletePostId, setConfirmDeletePostId] = useState<string | null>(null);
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);
  const [publishingPostId, setPublishingPostId] = useState<string | null>(null);
  const [editingPost, setEditingPost] = useState<ChannelPostDto | null>(null);
  const [editText, setEditText] = useState('');

  useEffect(() => {
    if (!isOpen) {
      setConfirmDeleteChannelId(null);
      setConfirmDeletePostId(null);
      setEditingPost(null);
    }
  }, [isOpen]);

  const { data: channelsData, isLoading: channelsLoading } = useQuery({
    queryKey: queryKeys.channels,
    queryFn: () => api.getAdminChannels(),
    enabled: isOpen,
  });

  const channels = useMemo(() => channelsData?.channels ?? [], [channelsData?.channels]);
  const channelById = useMemo(() => new Map(channels.map((ch) => [ch.id, ch])), [channels]);

  const activeChannelId = useMemo(() => {
    if (selectedChannelId && channelById.has(selectedChannelId)) return selectedChannelId;
    return channels[0]?.id ?? '';
  }, [selectedChannelId, channelById, channels]);

  const {
    data: postsData,
    isLoading: postsLoading,
    isFetching: postsFetching,
    refetch: refetchPosts,
  } = useQuery({
    queryKey: queryKeys.channelPosts(activeChannelId || undefined),
    queryFn: () => api.getAdminChannelPosts(activeChannelId || undefined),
    enabled: isOpen && tab === 'posts',
  });

  const posts = postsData?.posts ?? [];

  const maxChars = mediaType === 'none' ? 4000 : 1024;
  const trimmedPostText = postText.trim();
  const charCount = [...trimmedPostText].length;
  const isOverCharLimit = charCount > maxChars;
  const missingMediaId = mediaType !== 'none' && !mediaFileId.trim();

  const buttonValidationError = useMemo(() => {
    for (const row of buttons) {
      for (const btn of row) {
        if (!btn.text.trim()) {
          return isFa ? 'عنوان همه دکمه‌ها باید پر شود.' : 'All button labels must be filled.';
        }
        if (!SAFE_URL_RE.test((btn.url ?? '').trim())) {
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

  const sanitizedButtons = useMemo(
    () =>
      buttons.map((row) =>
        row.map((btn) => ({
          text: btn.text.trim(),
          kind: 'url' as const,
          url: (btn.url ?? '').trim(),
        }))
      ),
    [buttons]
  );

  const canPublishNow =
    Boolean(activeChannelId) &&
    Boolean(trimmedPostText) &&
    !isOverCharLimit &&
    !missingMediaId &&
    !buttonValidationError;

  const canSaveOrSchedule = canPublishNow && scheduleValidation.valid;

  const addChannelMutation = useMutation({
    mutationFn: () =>
      api.addAdminChannel({
        chatId: normalizeInputDigits(chatId.trim()),
        title: channelTitle.trim() || undefined,
        inviteLink: inviteLink.trim() || undefined,
      }),
    onSuccess: () => {
      setChatId('');
      setChannelTitle('');
      setInviteLink('');
      onNotify(isFa ? 'کانال با موفقیت ثبت شد.' : 'Channel added.', 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error
          ? err.message
          : isFa
            ? 'ثبت کانال ناموفق بود.'
            : 'Failed to add channel',
        'error'
      ),
  });

  const importMutation = useMutation({
    mutationFn: () => api.importForcedJoinChannels(),
    onSuccess: (res) => {
      onNotify(
        isFa
          ? `${formatNumber(res.imported)} کانال جدید از عضویت اجباری ایمپورت شد.`
          : `Imported ${res.imported} new channel(s) from Forced Join.`,
        'success'
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'ایمپورت ناموفق بود.' : 'Import failed',
        'error'
      ),
  });

  const testChannelMutation = useMutation({
    mutationFn: (id: string) => {
      setTestingChannelId(id);
      return api.testAdminChannel(id);
    },
    onSuccess: (res) => {
      onNotify(
        res.ok
          ? isFa
            ? `اتصال و دسترسی ارسال تایید شد (${res.title ?? ''}).`
            : `Channel verified (${res.title ?? ''}).`
          : res.error ||
              (isFa ? 'ربات دسترسی ارسال در کانال ندارد.' : 'Bot cannot post in channel.'),
        res.ok ? 'success' : 'error'
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'تست کانال ناموفق بود.' : 'Test failed',
        'error'
      ),
    onSettled: () => setTestingChannelId(null),
  });

  const deleteChannelMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminChannel(id),
    onSuccess: (_res, deletedId) => {
      setConfirmDeleteChannelId(null);
      if (selectedChannelId === deletedId) setSelectedChannelId('');
      onNotify(isFa ? 'کانال حذف شد.' : 'Channel removed.', 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'حذف کانال ناموفق بود.' : 'Delete failed',
        'error'
      ),
  });

  const createPostMutation = useMutation({
    mutationFn: (publishNow: boolean) =>
      api.createAdminChannelPost({
        channelId: activeChannelId,
        title: postTitle.trim() || undefined,
        text: trimmedPostText,
        parseMode,
        mediaType,
        mediaFileId: mediaType !== 'none' ? mediaFileId.trim() : null,
        buttons: sanitizedButtons,
        disableNotification,
        pinMessage,
        publishNow,
        scheduledAt: !publishNow && scheduleValidation.valid ? scheduleValidation.iso : null,
      }),
    onSuccess: (res, publishNow) => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
      if (publishNow && (res.delivered === false || res.post.status === 'failed')) {
        onNotify(
          res.error ||
            res.post.lastError ||
            (isFa
              ? 'ارسال پست در کانال ناموفق بود. دسترسی ربات را بررسی کنید.'
              : 'Failed to publish post to channel.'),
          'error'
        );
        return;
      }
      setPostTitle('');
      setPostText('');
      setMediaType('none');
      setMediaFileId('');
      setButtons([]);
      setDisableNotification(false);
      setPinMessage(false);
      setScheduledLocal('');
      onNotify(
        publishNow
          ? isFa
            ? 'پست در کانال منتشر شد.'
            : 'Post published to channel.'
          : scheduledLocal
            ? isFa
              ? 'پست زمان‌بندی شد.'
              : 'Post scheduled.'
            : isFa
              ? 'پیش‌نویس ذخیره شد.'
              : 'Draft saved.',
        'success'
      );
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'ثبت پست ناموفق بود.' : 'Post failed',
        'error'
      ),
  });

  const publishPostMutation = useMutation({
    mutationFn: (id: string) => {
      setPublishingPostId(id);
      return api.publishAdminChannelPost(id);
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
      if (res.delivered === false || res.post.status === 'failed') {
        onNotify(
          res.error || res.post.lastError || (isFa ? 'انتشار پست ناموفق بود.' : 'Publish failed.'),
          'error'
        );
        return;
      }
      onNotify(isFa ? 'پست در کانال منتشر شد.' : 'Post published.', 'success');
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'انتشار پست ناموفق بود.' : 'Publish failed',
        'error'
      ),
    onSettled: () => setPublishingPostId(null),
  });

  const editPostMutation = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      api.editAdminChannelPost(id, { text: text.trim() }),
    onSuccess: () => {
      setEditingPost(null);
      setEditText('');
      onNotify(isFa ? 'پست در کانال ویرایش شد.' : 'Published post updated.', 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'ویرایش پست ناموفق بود.' : 'Edit failed',
        'error'
      ),
  });

  const deletePostMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminChannelPost(id, true),
    onSuccess: () => {
      setConfirmDeletePostId(null);
      onNotify(isFa ? 'پست حذف شد.' : 'Post deleted.', 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) =>
      onNotify(
        err instanceof Error ? err.message : isFa ? 'حذف پست ناموفق بود.' : 'Delete failed',
        'error'
      ),
  });

  const applyHtmlTag = (openTag: string, closeTag: string, placeholder: string) => {
    const el = postTextareaRef.current;
    if (!el) {
      setPostText(
        (prev) =>
          `${prev}${prev && !prev.endsWith('\n') ? ' ' : ''}${openTag}${placeholder}${closeTag}`
      );
      return;
    }
    const start = el.selectionStart ?? postText.length;
    const end = el.selectionEnd ?? postText.length;
    const selected = postText.slice(start, end) || placeholder;
    const next = `${postText.slice(0, start)}${openTag}${selected}${closeTag}${postText.slice(end)}`;
    setPostText(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const cursorStart = start + openTag.length;
      el.setSelectionRange(cursorStart, cursorStart + selected.length);
    });
  };

  const addButtonRow = () => {
    setButtons((prev) => [
      ...prev,
      [{ text: isFa ? 'ورود به ربات' : 'Open Bot', kind: 'url', url: '' }],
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

  const htmlTools = useMemo(
    () => [
      {
        id: 'b',
        icon: Bold,
        label: isFa ? 'ضخیم' : 'Bold',
        open: '<b>',
        close: '</b>',
        placeholder: isFa ? 'متن ضخیم' : 'bold',
      },
      {
        id: 'i',
        icon: Italic,
        label: isFa ? 'کج' : 'Italic',
        open: '<i>',
        close: '</i>',
        placeholder: isFa ? 'متن کج' : 'italic',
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
        placeholder: isFa ? 'نقل‌قول' : 'quote',
      },
      {
        id: 'expand',
        icon: ChevronsUpDown,
        label: isFa ? 'بازشونده' : 'Expandable',
        open: '<blockquote expandable>',
        close: '</blockquote>',
        placeholder: isFa ? 'جزئیات...' : 'details...',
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
        placeholder: isFa ? 'لینک' : 'link',
      },
    ],
    [isFa]
  );

  const handleAddChannelSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatId.trim() || addChannelMutation.isPending) return;
    addChannelMutation.mutate();
  };

  const modalFooter =
    tab === 'posts' ? (
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
          {t('common.close')}
        </Button>
        <div className="flex items-center gap-2 ms-auto flex-wrap">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!canSaveOrSchedule || createPostMutation.isPending}
            loading={createPostMutation.isPending && createPostMutation.variables === false}
            onClick={() => createPostMutation.mutate(false)}
          >
            <Save className="w-3.5 h-3.5" />
            <span>
              {scheduledLocal
                ? isFa
                  ? 'ثبت زمان‌بندی'
                  : 'Schedule'
                : isFa
                  ? 'ذخیره پیش‌نویس'
                  : 'Save Draft'}
            </span>
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={!canPublishNow || createPostMutation.isPending}
            loading={createPostMutation.isPending && createPostMutation.variables === true}
            onClick={() => createPostMutation.mutate(true)}
          >
            <Send className="w-3.5 h-3.5" />
            <span>{isFa ? 'انتشار فوری در کانال' : 'Publish Now'}</span>
          </Button>
        </div>
      </div>
    ) : (
      <div className="flex items-center justify-end">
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
        <IconTile tone="brand" size="md">
          <Megaphone />
        </IconTile>
      }
      title={isFa ? 'مدیریت کانال‌ها و ارسال پست' : 'Managed Channels & Posts'}
      subtitle={
        isFa
          ? 'ثبت کانال، تست دسترسی ادمین، ارسال پست دکمه‌دار، زمان‌بندی و ویرایش زنده'
          : 'Manage channels, verify admin post access, publish, schedule & live-edit posts'
      }
      footer={modalFooter}
    >
      <div className="space-y-4">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          ariaLabel={isFa ? 'بخش‌های کانال‌ها' : 'Channel sections'}
          options={[
            {
              id: 'channels',
              label: isFa ? 'کانال‌ها' : 'Channels',
              icon: Megaphone,
              count: formatNumber(channels.length),
              tone: 'brand',
            },
            {
              id: 'posts',
              label: isFa ? 'پست‌ها و نگارش' : 'Posts & Composer',
              icon: FileText,
              count: tab === 'posts' ? formatNumber(posts.length) : null,
              tone: 'default',
            },
          ]}
        />

        {tab === 'channels' ? (
          <div className="space-y-3.5">
            <Card padding="md" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'افزودن کانال جدید' : 'Add Channel'}
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  loading={importMutation.isPending}
                  onClick={() => importMutation.mutate()}
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isFa ? 'ایمپورت از عضویت اجباری' : 'Import from Forced Join'}</span>
                </Button>
              </div>
              <form onSubmit={handleAddChannelSubmit} className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <Input
                    dir="ltr"
                    value={chatId}
                    onChange={(e) => setChatId(e.target.value)}
                    placeholder="@channel or -100..."
                  />
                  <Input
                    value={channelTitle}
                    onChange={(e) => setChannelTitle(e.target.value)}
                    placeholder={isFa ? 'عنوان (اختیاری)' : 'Title (optional)'}
                  />
                  <Input
                    dir="ltr"
                    value={inviteLink}
                    onChange={(e) => setInviteLink(e.target.value)}
                    placeholder="https://t.me/... (optional)"
                  />
                </div>
                <div className="flex justify-end">
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={!chatId.trim() || addChannelMutation.isPending}
                    loading={addChannelMutation.isPending}
                  >
                    <Plus className="w-4 h-4" />
                    <span>{isFa ? 'ثبت کانال' : 'Add Channel'}</span>
                  </Button>
                </div>
              </form>
            </Card>

            <div className="space-y-2">
              {channelsLoading ? (
                <SkeletonList count={2} />
              ) : channels.length === 0 ? (
                <EmptyState
                  icon={<Megaphone />}
                  tone="neutral"
                  title={isFa ? 'هنوز کانالی ثبت نشده است' : 'No channels added yet'}
                  description={
                    isFa
                      ? 'شناسه کانال را بالا وارد کنید یا از بخش عضویت اجباری ایمپورت کنید.'
                      : 'Add a channel above or import existing Forced Join channels.'
                  }
                />
              ) : (
                channels.map((ch) => {
                  const confirmingDel = confirmDeleteChannelId === ch.id;
                  const isTesting = testingChannelId === ch.id && testChannelMutation.isPending;
                  return (
                    <Card
                      key={ch.id}
                      padding="md"
                      className="flex items-center justify-between gap-3 flex-wrap"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-semibold text-ink truncate">
                            {ch.title}
                          </span>
                          <Badge variant={ch.canPost ? 'success' : 'warning'} size="xs" dot>
                            {ch.canPost
                              ? isFa
                                ? 'دسترسی ارسال فعال'
                                : 'Can post'
                              : isFa
                                ? 'تست نشده / بدون دسترسی'
                                : 'Unverified'}
                          </Badge>
                        </div>
                        <div className="text-[11px] text-ink-muted font-mono truncate">
                          <bdi dir="ltr">{ch.chatId}</bdi>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {confirmingDel ? (
                          <>
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              disabled={deleteChannelMutation.isPending}
                              onClick={() => setConfirmDeleteChannelId(null)}
                            >
                              {t('common.cancel')}
                            </Button>
                            <Button
                              type="button"
                              variant="danger"
                              size="xs"
                              loading={deleteChannelMutation.isPending}
                              onClick={() => deleteChannelMutation.mutate(ch.id)}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>{isFa ? 'حذف قطعی' : 'Confirm'}</span>
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              type="button"
                              variant="secondary"
                              size="xs"
                              loading={isTesting}
                              disabled={testChannelMutation.isPending}
                              onClick={() => testChannelMutation.mutate(ch.id)}
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>{isFa ? 'تست دسترسی' : 'Test'}</span>
                            </Button>
                            <Button
                              type="button"
                              variant="danger"
                              size="xs"
                              disabled={deleteChannelMutation.isPending}
                              aria-label={isFa ? `حذف کانال ${ch.title}` : `Remove ${ch.title}`}
                              onClick={() => setConfirmDeleteChannelId(ch.id)}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          </>
                        )}
                      </div>
                    </Card>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {channels.length === 0 ? (
              <AlertBanner
                tone="warn"
                action={
                  <Button size="xs" variant="secondary" onClick={() => setTab('channels')}>
                    {isFa ? 'افزودن کانال' : 'Add Channel'}
                  </Button>
                }
              >
                {isFa
                  ? 'برای انتشار پست ابتدا حداقل یک کانال در تب کانال‌ها ثبت کنید.'
                  : 'Add at least one channel first before composing posts.'}
              </AlertBanner>
            ) : null}

            <Card padding="md" className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'انتخاب کانال مقصد' : 'Target Channel'}
                  </label>
                  <Select
                    compact
                    value={activeChannelId}
                    onChange={(e) => setSelectedChannelId(e.target.value)}
                  >
                    {channels.length === 0 && (
                      <option value="">
                        {isFa ? 'ابتدا کانال اضافه کنید' : 'Add a channel first'}
                      </option>
                    )}
                    {channels.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.title} ({`\u2066${ch.chatId}\u2069`})
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {isFa ? 'عنوان داخلی / قالب (اختیاری)' : 'Internal Title (optional)'}
                  </label>
                  <Input
                    value={postTitle}
                    onChange={(e) => setPostTitle(e.target.value)}
                    placeholder={isFa ? 'مثلاً اطلاعیه تخفیف عید' : 'e.g. Holiday Sale'}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'متن پست' : 'Post Content'}
                </span>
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
                ref={postTextareaRef}
                rows={4}
                value={postText}
                onChange={(e) => setPostText(e.target.value)}
                placeholder={isFa ? 'متن پست کانال...' : 'Write channel post...'}
              />

              {isOverCharLimit && (
                <AlertBanner tone="danger">
                  {mediaType !== 'none'
                    ? isFa
                      ? `کپشن رسانه نمی‌تواند بیشتر از ${formatNumber(maxChars)} کاراکتر باشد.`
                      : `Media captions cannot exceed ${maxChars} characters.`
                    : isFa
                      ? `طول پست نمی‌تواند بیشتر از ${formatNumber(maxChars)} کاراکتر باشد.`
                      : `Post text cannot exceed ${maxChars} characters.`}
                </AlertBanner>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <Select
                  compact
                  value={mediaType}
                  onChange={(e) => setMediaType(e.target.value as 'none' | 'photo' | 'video')}
                >
                  <option value="none">{isFa ? 'فقط متن' : 'Text only'}</option>
                  <option value="photo">{isFa ? 'عکس' : 'Photo'}</option>
                  <option value="video">{isFa ? 'ویدیو' : 'Video'}</option>
                </Select>
                {mediaType !== 'none' && (
                  <div className="sm:col-span-2">
                    <Input
                      dir="ltr"
                      value={mediaFileId}
                      onChange={(e) => setMediaFileId(e.target.value)}
                      placeholder="Telegram file_id or HTTPS URL"
                    />
                  </div>
                )}
              </div>
              {missingMediaId && (
                <p className="text-[11px] text-warn-fg m-0">
                  {isFa
                    ? 'شناسه فایل تلگرام یا لینک مستقیم رسانه را وارد کنید.'
                    : 'Provide a Telegram file_id or HTTPS URL for this media.'}
                </p>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-ink-muted">
                    {isFa ? 'دکمه‌های شیشه‌ای پست (لینک)' : 'Inline URL Buttons'}
                  </span>
                  <Button type="button" variant="secondary" size="xs" onClick={addButtonRow}>
                    <Plus className="w-3.5 h-3.5" />
                    <span>{isFa ? 'دکمه جدید' : 'Add Button'}</span>
                  </Button>
                </div>
                {buttons.map((row, rIdx) => (
                  <div key={rIdx} className="space-y-1.5">
                    {row.map((btn, cIdx) => (
                      <div
                        key={cIdx}
                        className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 items-center"
                      >
                        <div className="sm:col-span-4">
                          <Input
                            value={btn.text}
                            onChange={(e) => updateButton(rIdx, cIdx, { text: e.target.value })}
                            placeholder={isFa ? 'متن دکمه' : 'Label'}
                          />
                        </div>
                        <div className="sm:col-span-7">
                          <Input
                            dir="ltr"
                            value={btn.url ?? ''}
                            onChange={(e) =>
                              updateButton(rIdx, cIdx, { kind: 'url', url: e.target.value })
                            }
                            placeholder="https://t.me/..."
                          />
                        </div>
                        <div className="sm:col-span-1 flex justify-end">
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            aria-label={isFa ? 'حذف دکمه' : 'Remove button'}
                            onClick={() => removeButton(rIdx, cIdx)}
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
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
                <div className="grid grid-cols-2 gap-2">
                  <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-2.5 py-2">
                    <span className="text-xs text-ink">{isFa ? 'بی‌صدا' : 'Silent'}</span>
                    <Switch
                      checked={disableNotification}
                      onChange={setDisableNotification}
                      ariaLabel={isFa ? 'ارسال بی‌صدا' : 'Silent'}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-2.5 py-2">
                    <span className="text-xs text-ink">{isFa ? 'پین' : 'Pin'}</span>
                    <Switch
                      checked={pinMessage}
                      onChange={setPinMessage}
                      ariaLabel={isFa ? 'پین در کانال' : 'Pin in channel'}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    <span>{isFa ? 'زمان‌بندی (اختیاری)' : 'Schedule (optional)'}</span>
                  </label>
                  <Input
                    type="datetime-local"
                    dir="ltr"
                    value={scheduledLocal}
                    onChange={(e) => setScheduledLocal(e.target.value)}
                  />
                </div>
              </div>
              {!scheduleValidation.valid && (
                <p className="text-[11px] text-danger-fg m-0">{scheduleValidation.error}</p>
              )}
            </Card>

            {/* Posts History */}
            <div className="space-y-2">
              <div className="flex items-center justify-between px-0.5">
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'تاریخچه پست‌ها' : 'Post History'}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  loading={postsFetching}
                  onClick={() => void refetchPosts()}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{isFa ? 'بروزرسانی' : 'Refresh'}</span>
                </Button>
              </div>

              {postsLoading ? (
                <SkeletonList count={2} />
              ) : posts.length === 0 ? (
                <EmptyState
                  icon={<FileText />}
                  tone="neutral"
                  title={isFa ? 'هنوز پستی ثبت نشده است' : 'No posts yet'}
                  description={
                    isFa
                      ? 'از فرم بالا می‌توانید پیش‌نویس، زمان‌بندی یا انتشار فوری انجام دهید.'
                      : 'Compose a draft, schedule, or publish a post using the form above.'
                  }
                />
              ) : (
                posts.map((post) => {
                  const ch = channelById.get(post.channelId);
                  const confirmingDel = confirmDeletePostId === post.id;
                  const isPublishing =
                    publishingPostId === post.id && publishPostMutation.isPending;
                  const editCharCount = [...editText.trim()].length;
                  const editMaxChars = post.mediaType && post.mediaType !== 'none' ? 1024 : 4000;
                  return (
                    <Card key={post.id} padding="md" className="space-y-2">
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <Badge variant={postStatusVariant(post.status)} size="xs" dot>
                            {localizePostStatus(post.status, isFa)}
                          </Badge>
                          {ch && (
                            <Badge variant="neutral" size="xs">
                              {ch.title}
                            </Badge>
                          )}
                          {post.title && (
                            <span className="text-xs font-semibold text-ink">{post.title}</span>
                          )}
                          {post.telegramMessageId && (
                            <bdi dir="ltr" className="text-[11px] font-mono text-ink-muted tnum">
                              #{post.telegramMessageId}
                            </bdi>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {confirmingDel ? (
                            <>
                              <Button
                                type="button"
                                variant="secondary"
                                size="xs"
                                disabled={deletePostMutation.isPending}
                                onClick={() => setConfirmDeletePostId(null)}
                              >
                                {t('common.cancel')}
                              </Button>
                              <Button
                                type="button"
                                variant="danger"
                                size="xs"
                                loading={deletePostMutation.isPending}
                                onClick={() => deletePostMutation.mutate(post.id)}
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>{isFa ? 'حذف قطعی' : 'Confirm'}</span>
                              </Button>
                            </>
                          ) : (
                            <>
                              {post.status !== 'published' && post.status !== 'deleted' && (
                                <Button
                                  type="button"
                                  variant="primary"
                                  size="xs"
                                  loading={isPublishing}
                                  disabled={publishPostMutation.isPending}
                                  onClick={() => publishPostMutation.mutate(post.id)}
                                >
                                  <Send className="w-3 h-3" />
                                  <span>{isFa ? 'انتشار' : 'Publish'}</span>
                                </Button>
                              )}
                              {post.status === 'published' && (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="xs"
                                  onClick={() => {
                                    setEditingPost(post);
                                    setEditText(post.text);
                                  }}
                                >
                                  <Edit3 className="w-3 h-3" />
                                  <span>{isFa ? 'ویرایش زنده' : 'Edit Live'}</span>
                                </Button>
                              )}
                              {post.status !== 'deleted' && (
                                <Button
                                  type="button"
                                  variant="danger"
                                  size="xs"
                                  disabled={deletePostMutation.isPending}
                                  aria-label={isFa ? 'حذف پست' : 'Delete post'}
                                  onClick={() => setConfirmDeletePostId(post.id)}
                                >
                                  <Trash2 className="w-3 h-3" />
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </div>

                      {editingPost?.id === post.id ? (
                        <div className="space-y-2 pt-1">
                          <Textarea
                            rows={3}
                            value={editText}
                            onChange={(e) => setEditText(e.target.value)}
                          />
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={`text-[11px] font-mono tnum ${
                                editCharCount > editMaxChars ? 'text-danger-fg' : 'text-ink-muted'
                              }`}
                            >
                              <bdi dir="ltr">
                                {formatNumber(editCharCount)} / {formatNumber(editMaxChars)}
                              </bdi>
                            </span>
                            <div className="flex justify-end gap-1.5">
                              <Button
                                type="button"
                                variant="secondary"
                                size="xs"
                                onClick={() => setEditingPost(null)}
                              >
                                {t('common.cancel')}
                              </Button>
                              <Button
                                type="button"
                                variant="primary"
                                size="xs"
                                loading={editPostMutation.isPending}
                                disabled={
                                  !editText.trim() ||
                                  editCharCount > editMaxChars ||
                                  editPostMutation.isPending
                                }
                                onClick={() =>
                                  editPostMutation.mutate({ id: post.id, text: editText })
                                }
                              >
                                {isFa ? 'ذخیره و ویرایش در تلگرام' : 'Save & Update Telegram'}
                              </Button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <p className="text-xs text-ink-soft m-0 line-clamp-3 whitespace-pre-wrap leading-relaxed">
                          {post.text}
                        </p>
                      )}

                      <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted tnum flex-wrap">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3 shrink-0" />
                          <span>
                            {formatIsoDate(post.publishedAt ?? post.scheduledAt ?? post.createdAt)}
                          </span>
                        </span>
                      </div>

                      {post.lastError && <AlertBanner tone="danger">{post.lastError}</AlertBanner>}
                    </Card>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
