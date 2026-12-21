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
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { countTelegramVisibleChars } from '@/shared/lib/idempotency.js';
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

function localizePostStatus(status: string, t: ReturnType<typeof useLanguage>['t']): string {
  switch (status) {
    case 'draft':
      return t('admin.channels.postStatusDraft');
    case 'scheduled':
      return t('admin.channels.postStatusScheduled');
    case 'published':
      return t('admin.channels.postStatusPublished');
    case 'failed':
      return t('admin.channels.postStatusFailed');
    case 'deleted':
      return t('admin.channels.postStatusDeleted');
    default:
      return status;
  }
}

export const ChannelsModal: React.FC<ChannelsModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t } = useLanguage();
  const { formatNumber, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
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
  const [confirmPublishNow, setConfirmPublishNow] = useState(false);
  const [confirmPublishPostId, setConfirmPublishPostId] = useState<string | null>(null);
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);
  const [publishingPostId, setPublishingPostId] = useState<string | null>(null);
  const [editingPost, setEditingPost] = useState<ChannelPostDto | null>(null);
  const [editText, setEditText] = useState('');

  useEffect(() => {
    if (!isOpen) {
      setConfirmDeleteChannelId(null);
      setConfirmDeletePostId(null);
      setConfirmPublishNow(false);
      setConfirmPublishPostId(null);
      setEditingPost(null);
    }
  }, [isOpen]);

  useEffect(() => {
    setConfirmPublishNow(false);
  }, [selectedChannelId, postText, mediaType, mediaFileId, parseMode]);

  const {
    data: channelsData,
    isLoading: channelsLoading,
    isError: channelsError,
    refetch: refetchChannels,
  } = useQuery({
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
    isError: postsError,
    refetch: refetchPosts,
  } = useQuery({
    queryKey: queryKeys.channelPosts(activeChannelId || undefined),
    queryFn: () => api.getAdminChannelPosts(activeChannelId || undefined),
    enabled: isOpen && tab === 'posts',
  });

  const posts = postsData?.posts ?? [];

  const maxChars = mediaType === 'none' ? 4000 : 1024;
  const trimmedPostText = postText.trim();
  const charCount = countTelegramVisibleChars(trimmedPostText, parseMode);
  const isOverCharLimit = charCount > maxChars;
  const missingMediaId = mediaType !== 'none' && !mediaFileId.trim();

  const buttonValidationError = useMemo(() => {
    for (const row of buttons) {
      for (const btn of row) {
        if (!btn.text.trim()) {
          return t('admin.channels.allButtonLabelsMustBe');
        }
        if (!SAFE_URL_RE.test((btn.url ?? '').trim())) {
          return t('admin.channels.buttonUrlMustStartWith');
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
        error: t('admin.channels.invalidScheduleDate'),
      };
    }
    if (parsed.getTime() <= Date.now()) {
      return {
        valid: false as const,
        error: t('admin.channels.scheduledTimeMustBeIn'),
      };
    }
    return { valid: true as const, iso: parsed.toISOString() };
  }, [scheduledLocal, t]);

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
      onNotify(t('admin.channels.channelAdded'), 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error'),
  });

  const importMutation = useMutation({
    mutationFn: () => api.importForcedJoinChannels(),
    onSuccess: (res) => {
      onNotify(
        t('admin.channels.importedNewChannelSFrom', { v0: formatNumber(res.imported) }),
        'success'
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error'),
  });

  const testChannelMutation = useMutation({
    mutationFn: (id: string) => {
      setTestingChannelId(id);
      return api.testAdminChannel(id);
    },
    onSuccess: (res) => {
      onNotify(
        res.ok
          ? t('admin.channels.channelVerified', { v0: res.title ?? '' })
          : res.error || t('admin.channels.botCannotPostInChannel'),
        res.ok ? 'success' : 'error'
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'admin.channels.testFailed'), 'error'),
    onSettled: () => setTestingChannelId(null),
  });

  const deleteChannelMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminChannel(id),
    onSuccess: (_res, deletedId) => {
      setConfirmDeleteChannelId(null);
      if (selectedChannelId === deletedId) setSelectedChannelId('');
      onNotify(t('admin.channels.channelRemoved'), 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) =>
      onNotify(mapApiErrorToMessage(err, t, 'admin.channels.deleteFailed'), 'error'),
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
          res.error || res.post.lastError || t('admin.channels.failedToPublishPostTo'),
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
          ? t('admin.channels.postPublishedToChannel')
          : scheduledLocal
            ? t('admin.channels.postScheduled')
            : t('admin.channels.draftSaved'),
        'success'
      );
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'admin.channels.postFailed'), 'error'),
  });

  const publishPostMutation = useMutation({
    mutationFn: (id: string) => {
      setPublishingPostId(id);
      return api.publishAdminChannelPost(id);
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
      if (res.delivered === false || res.post.status === 'failed') {
        onNotify(res.error || res.post.lastError || t('admin.channels.publishFailed'), 'error');
        return;
      }
      onNotify(t('admin.channels.postPublished'), 'success');
    },
    onError: (err) =>
      onNotify(mapApiErrorToMessage(err, t, 'admin.channels.publishFailed2'), 'error'),
    onSettled: () => setPublishingPostId(null),
  });

  const editPostMutation = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      api.editAdminChannelPost(id, { text: text.trim() }),
    onSuccess: () => {
      setEditingPost(null);
      setEditText('');
      onNotify(t('admin.channels.publishedPostUpdated'), 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) => onNotify(mapApiErrorToMessage(err, t, 'admin.channels.editFailed'), 'error'),
  });

  const deletePostMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminChannelPost(id, true),
    onSuccess: () => {
      setConfirmDeletePostId(null);
      onNotify(t('admin.channels.postDeleted'), 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) =>
      onNotify(mapApiErrorToMessage(err, t, 'admin.channels.deleteFailed2'), 'error'),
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
    setButtons((prev) => [...prev, [{ text: t('admin.channels.openBot'), kind: 'url', url: '' }]]);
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
        label: t('admin.channels.bold'),
        open: '<b>',
        close: '</b>',
        placeholder: t('admin.channels.bold2'),
      },
      {
        id: 'i',
        icon: Italic,
        label: t('admin.channels.italic'),
        open: '<i>',
        close: '</i>',
        placeholder: t('admin.channels.italic2'),
      },
      {
        id: 'code',
        icon: Code,
        label: t('admin.channels.code'),
        open: '<code>',
        close: '</code>',
        placeholder: 'code',
      },
      {
        id: 'quote',
        icon: Quote,
        label: t('admin.channels.quote'),
        open: '<blockquote>',
        close: '</blockquote>',
        placeholder: t('admin.channels.quote2'),
      },
      {
        id: 'expand',
        icon: ChevronsUpDown,
        label: t('admin.channels.expandable'),
        open: '<blockquote expandable>',
        close: '</blockquote>',
        placeholder: t('admin.channels.details'),
      },
      {
        id: 'spoiler',
        icon: EyeOff,
        label: t('admin.channels.spoiler'),
        open: '<tg-spoiler>',
        close: '</tg-spoiler>',
        placeholder: t('admin.channels.spoiler2'),
      },
      {
        id: 'link',
        icon: Link2,
        label: t('admin.channels.link'),
        open: '<a href="https://example.com">',
        close: '</a>',
        placeholder: t('admin.channels.link2'),
      },
    ],
    [t]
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
            icon={<Save className="w-3.5 h-3.5" />}
          >
            <span>
              {scheduledLocal ? t('admin.channels.schedule') : t('admin.channels.saveDraft')}
            </span>
          </Button>
          {confirmPublishNow ? (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={createPostMutation.isPending}
                onClick={() => setConfirmPublishNow(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!canPublishNow || createPostMutation.isPending}
                loading={createPostMutation.isPending && createPostMutation.variables === true}
                onClick={() => {
                  setConfirmPublishNow(false);
                  createPostMutation.mutate(true);
                }}
                icon={<Send className="w-3.5 h-3.5" />}
              >
                <span>{t('common.confirm')}</span>
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={!canPublishNow || createPostMutation.isPending}
              onClick={() => setConfirmPublishNow(true)}
            >
              <Send className="w-3.5 h-3.5" />
              <span>{t('admin.channels.publishNow')}</span>
            </Button>
          )}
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
      title={t('admin.channels.managedChannelsPosts')}
      subtitle={t('admin.channels.manageChannelsVerifyAdminPost')}
      footer={modalFooter}
    >
      <div className="space-y-4">
        <SegmentedControl
          value={tab}
          onChange={setTab}
          ariaLabel={t('admin.channels.channelSections')}
          options={[
            {
              id: 'channels',
              label: t('admin.channels.channels'),
              icon: Megaphone,
              count: formatNumber(channels.length),
              tone: 'brand',
            },
            {
              id: 'posts',
              label: t('admin.channels.postsComposer'),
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
                  {t('admin.channels.addChannel')}
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  loading={importMutation.isPending}
                  onClick={() => importMutation.mutate()}
                  icon={<Download className="w-3.5 h-3.5" />}
                >
                  <span>{t('admin.channels.importFromForcedJoin')}</span>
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
                    placeholder={t('admin.channels.titleOptional')}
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
                    icon={<Plus className="w-4 h-4" />}
                  >
                    <span>{t('admin.channels.addChannel2')}</span>
                  </Button>
                </div>
              </form>
            </Card>

            <div className="space-y-2">
              {channelsLoading ? (
                <SkeletonList count={2} />
              ) : channelsError && !channelsData ? (
                <AlertBanner
                  tone="danger"
                  action={
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      icon={<RefreshCw className="w-3.5 h-3.5" />}
                      onClick={() => void refetchChannels()}
                    >
                      {t('common.retry')}
                    </Button>
                  }
                >
                  {t('common.networkError')}
                </AlertBanner>
              ) : channels.length === 0 ? (
                <EmptyState
                  icon={<Megaphone />}
                  tone="neutral"
                  title={t('admin.channels.noChannelsAddedYet')}
                  description={t('admin.channels.addAChannelAboveOr')}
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
                              ? t('admin.channels.canPost')
                              : t('admin.channels.unverified')}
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
                              icon={<Trash2 className="w-3.5 h-3.5" />}
                            >
                              <span>{t('admin.channels.confirm')}</span>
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
                              icon={<CheckCircle2 className="w-3.5 h-3.5" />}
                            >
                              <span>{t('admin.channels.test')}</span>
                            </Button>
                            <Button
                              type="button"
                              variant="danger"
                              size="xs"
                              disabled={deleteChannelMutation.isPending}
                              aria-label={t('admin.channels.remove', { v0: ch.title })}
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
                    {t('admin.channels.addChannel3')}
                  </Button>
                }
              >
                {t('admin.channels.addAtLeastOneChannel')}
              </AlertBanner>
            ) : null}

            <Card padding="md" className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted block">
                    {t('admin.channels.targetChannel')}
                  </label>
                  <Select
                    compact
                    value={activeChannelId}
                    onChange={(e) => setSelectedChannelId(e.target.value)}
                  >
                    {channels.length === 0 && (
                      <option value="">{t('admin.channels.addAChannelFirst')}</option>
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
                    {t('admin.channels.internalTitleOptional')}
                  </label>
                  <Input
                    value={postTitle}
                    onChange={(e) => setPostTitle(e.target.value)}
                    placeholder={t('admin.channels.eGHolidaySale')}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold text-ink">
                  {t('admin.channels.postContent')}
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
                    <option value="plain">{t('admin.channels.plain')}</option>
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
                placeholder={t('admin.channels.writeChannelPost')}
              />

              {isOverCharLimit && (
                <AlertBanner tone="danger">
                  {mediaType !== 'none'
                    ? t('admin.channels.mediaCaptionsCannotExceedCharacters', {
                        v0: formatNumber(maxChars),
                      })
                    : t('admin.channels.postTextCannotExceedCharacters', {
                        v0: formatNumber(maxChars),
                      })}
                </AlertBanner>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <Select
                  compact
                  value={mediaType}
                  onChange={(e) => setMediaType(e.target.value as 'none' | 'photo' | 'video')}
                >
                  <option value="none">{t('admin.channels.textOnly')}</option>
                  <option value="photo">{t('admin.channels.photo')}</option>
                  <option value="video">{t('admin.channels.video')}</option>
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
                  {t('admin.channels.provideATelegramFileId')}
                </p>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-ink-muted">
                    {t('admin.channels.inlineUrlButtons')}
                  </span>
                  <Button type="button" variant="secondary" size="xs" onClick={addButtonRow}>
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('admin.channels.addButton')}</span>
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
                            placeholder={t('admin.channels.label')}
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
                            aria-label={t('admin.channels.removeButton')}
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
                    <span className="text-xs text-ink">{t('admin.channels.silent')}</span>
                    <Switch
                      checked={disableNotification}
                      onChange={setDisableNotification}
                      ariaLabel={t('admin.channels.silent2')}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-ctl border border-line bg-surface-2 px-2.5 py-2">
                    <span className="text-xs text-ink">{t('admin.channels.pin')}</span>
                    <Switch
                      checked={pinMessage}
                      onChange={setPinMessage}
                      ariaLabel={t('admin.channels.pinInChannel')}
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-muted flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    <span>{t('admin.channels.scheduleOptional')}</span>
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
                  {t('admin.channels.postHistory')}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  loading={postsFetching}
                  onClick={() => void refetchPosts()}
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                >
                  <span>{t('admin.channels.refresh')}</span>
                </Button>
              </div>

              {postsLoading ? (
                <SkeletonList count={2} />
              ) : postsError && !postsData ? (
                <AlertBanner
                  tone="danger"
                  action={
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      icon={<RefreshCw className="w-3.5 h-3.5" />}
                      onClick={() => void refetchPosts()}
                    >
                      {t('common.retry')}
                    </Button>
                  }
                >
                  {t('common.networkError')}
                </AlertBanner>
              ) : posts.length === 0 ? (
                <EmptyState
                  icon={<FileText />}
                  tone="neutral"
                  title={t('admin.channels.noPostsYet')}
                  description={t('admin.channels.composeADraftScheduleOr')}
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
                            {localizePostStatus(post.status, t)}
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
                                icon={<Trash2 className="w-3 h-3" />}
                              >
                                <span>{t('admin.channels.confirm')}</span>
                              </Button>
                            </>
                          ) : (
                            <>
                              {post.status !== 'published' &&
                                post.status !== 'deleted' &&
                                (confirmPublishPostId === post.id ? (
                                  <>
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="xs"
                                      disabled={publishPostMutation.isPending}
                                      onClick={() => setConfirmPublishPostId(null)}
                                    >
                                      {t('common.cancel')}
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="primary"
                                      size="xs"
                                      loading={isPublishing}
                                      disabled={publishPostMutation.isPending}
                                      onClick={() => {
                                        setConfirmPublishPostId(null);
                                        publishPostMutation.mutate(post.id);
                                      }}
                                      icon={<Send className="w-3 h-3" />}
                                    >
                                      <span>{t('common.confirm')}</span>
                                    </Button>
                                  </>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="primary"
                                    size="xs"
                                    disabled={publishPostMutation.isPending}
                                    onClick={() => setConfirmPublishPostId(post.id)}
                                  >
                                    <Send className="w-3 h-3" />
                                    <span>{t('admin.channels.publish')}</span>
                                  </Button>
                                ))}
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
                                  <span>{t('admin.channels.editLive')}</span>
                                </Button>
                              )}
                              {post.status !== 'deleted' && (
                                <Button
                                  type="button"
                                  variant="danger"
                                  size="xs"
                                  disabled={deletePostMutation.isPending}
                                  aria-label={t('admin.channels.deletePost')}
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
                                {t('admin.channels.saveUpdateTelegram')}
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
