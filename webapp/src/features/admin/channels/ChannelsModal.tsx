import React, { useState } from 'react';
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
import type { ChannelPostDto, RichInlineButtonDto } from '@/shared/types/admin.js';

interface ChannelsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

function postStatusVariant(status: string): BadgeVariant {
  if (status === 'published') return 'success';
  if (status === 'scheduled') return 'info';
  if (status === 'failed' || status === 'deleted') return 'error';
  return 'neutral';
}

export const ChannelsModal: React.FC<ChannelsModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { locale } = useLanguage();
  const { formatNumber } = useFormatters();
  const queryClient = useQueryClient();
  const isFa = locale === 'fa';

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

  // Live edit state
  const [editingPost, setEditingPost] = useState<ChannelPostDto | null>(null);
  const [editText, setEditText] = useState('');

  const { data: channelsData } = useQuery({
    queryKey: queryKeys.channels,
    queryFn: () => api.getAdminChannels(),
    enabled: isOpen,
  });

  const { data: postsData } = useQuery({
    queryKey: queryKeys.channelPosts(selectedChannelId || undefined),
    queryFn: () => api.getAdminChannelPosts(selectedChannelId || undefined),
    enabled: isOpen && tab === 'posts',
  });

  const channels = channelsData?.channels ?? [];
  const posts = postsData?.posts ?? [];
  const activeChannelId = selectedChannelId || channels[0]?.id || '';

  const addChannelMutation = useMutation({
    mutationFn: () =>
      api.addAdminChannel({
        chatId: chatId.trim(),
        title: channelTitle.trim() || undefined,
        inviteLink: inviteLink.trim() || undefined,
      }),
    onSuccess: () => {
      setChatId('');
      setChannelTitle('');
      setInviteLink('');
      onNotify(isFa ? 'کانال ثبت شد.' : 'Channel added.', 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Failed', 'error'),
  });

  const importMutation = useMutation({
    mutationFn: () => api.importForcedJoinChannels(),
    onSuccess: (res) => {
      onNotify(
        isFa
          ? `${formatNumber(res.imported)} کانال از عضویت اجباری ایمپورت شد.`
          : `Imported ${res.imported} channels from Forced Join.`,
        'success'
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Import failed', 'error'),
  });

  const testChannelMutation = useMutation({
    mutationFn: (id: string) => api.testAdminChannel(id),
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
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Test failed', 'error'),
  });

  const deleteChannelMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminChannel(id),
    onSuccess: () => {
      onNotify(isFa ? 'کانال حذف شد.' : 'Channel removed.', 'success');
      void queryClient.invalidateQueries({ queryKey: queryKeys.channels });
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Delete failed', 'error'),
  });

  const createPostMutation = useMutation({
    mutationFn: (publishNow: boolean) =>
      api.createAdminChannelPost({
        channelId: activeChannelId,
        title: postTitle.trim() || undefined,
        text: postText.trim(),
        parseMode,
        mediaType,
        mediaFileId: mediaType !== 'none' ? mediaFileId.trim() || null : null,
        buttons,
        disableNotification,
        pinMessage,
        publishNow,
        scheduledAt: !publishNow && scheduledLocal ? new Date(scheduledLocal).toISOString() : null,
      }),
    onSuccess: (_res, publishNow) => {
      setPostTitle('');
      setPostText('');
      setButtons([]);
      setScheduledLocal('');
      onNotify(
        publishNow
          ? isFa
            ? 'پست در کانال منتشر شد.'
            : 'Post published to channel.'
          : isFa
            ? 'پست ذخیره/زمان‌بندی شد.'
            : 'Post saved/scheduled.',
        'success'
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Post failed', 'error'),
  });

  const publishPostMutation = useMutation({
    mutationFn: (id: string) => api.publishAdminChannelPost(id),
    onSuccess: () => {
      onNotify(isFa ? 'پست منتشر شد.' : 'Post published.', 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Publish failed', 'error'),
  });

  const editPostMutation = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      api.editAdminChannelPost(id, { text }),
    onSuccess: () => {
      setEditingPost(null);
      setEditText('');
      onNotify(isFa ? 'پست در کانال ویرایش شد.' : 'Published post updated.', 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Edit failed', 'error'),
  });

  const deletePostMutation = useMutation({
    mutationFn: (id: string) => api.deleteAdminChannelPost(id, true),
    onSuccess: () => {
      onNotify(isFa ? 'پست حذف شد.' : 'Post deleted.', 'success');
      void queryClient.invalidateQueries({ queryKey: ['admin', 'channelPosts'] });
    },
    onError: (err) => onNotify(err instanceof Error ? err.message : 'Delete failed', 'error'),
  });

  const addButtonRow = () => {
    setButtons((prev) => [
      ...prev,
      [{ text: isFa ? 'ورود به ربات' : 'Open Bot', kind: 'url', url: 'https://t.me/' }],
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
    >
      <div className="space-y-4">
        <div className="flex items-center gap-2 border-b border-line pb-2">
          <Button
            variant={tab === 'channels' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setTab('channels')}
          >
            {isFa ? `کانال‌ها (${formatNumber(channels.length)})` : `Channels (${channels.length})`}
          </Button>
          <Button
            variant={tab === 'posts' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setTab('posts')}
          >
            {isFa ? 'ارسال و تاریخچه پست‌ها' : 'Posts & Composer'}
          </Button>
        </div>

        {tab === 'channels' ? (
          <div className="space-y-3.5">
            <Card padding="md" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'افزودن کانال جدید' : 'Add Channel'}
                </span>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={importMutation.isPending}
                  onClick={() => importMutation.mutate()}
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isFa ? 'ایمپورت از عضویت اجباری' : 'Import from Forced Join'}</span>
                </Button>
              </div>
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
                  variant="primary"
                  size="sm"
                  disabled={!chatId.trim() || addChannelMutation.isPending}
                  onClick={() => addChannelMutation.mutate()}
                >
                  <Plus className="w-4 h-4" />
                  <span>{isFa ? 'ثبت کانال' : 'Add Channel'}</span>
                </Button>
              </div>
            </Card>

            <div className="space-y-2">
              {channels.length === 0 ? (
                <p className="text-xs text-ink-muted text-center py-6">
                  {isFa ? 'هنوز کانالی ثبت نشده است.' : 'No channels added yet.'}
                </p>
              ) : (
                channels.map((ch) => (
                  <Card
                    key={ch.id}
                    padding="md"
                    className="flex items-center justify-between gap-3 flex-wrap"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-ink truncate">{ch.title}</span>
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
                      <div dir="ltr" className="text-[11px] text-ink-muted font-mono truncate">
                        {ch.chatId}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={testChannelMutation.isPending}
                        onClick={() => testChannelMutation.mutate(ch.id)}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{isFa ? 'تست دسترسی' : 'Test'}</span>
                      </Button>
                      <Button
                        variant="danger"
                        size="xs"
                        disabled={deleteChannelMutation.isPending}
                        onClick={() => deleteChannelMutation.mutate(ch.id)}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </Card>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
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
                        {ch.title} ({ch.chatId})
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

              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'متن پست' : 'Post Content'}
                </span>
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
              <Textarea
                rows={4}
                value={postText}
                onChange={(e) => setPostText(e.target.value)}
                placeholder={isFa ? 'متن پست کانال...' : 'Write channel post...'}
              />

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

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-ink-muted">
                    {isFa ? 'دکمه‌های شیشه‌ای پست' : 'Inline Buttons'}
                  </span>
                  <Button variant="secondary" size="xs" onClick={addButtonRow}>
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
                            variant="ghost"
                            size="xs"
                            onClick={() => removeButton(rIdx, cIdx)}
                          >
                            <Trash2 className="w-3.5 h-3.5 text-danger-fg" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
                <div className="flex items-center gap-4 flex-wrap">
                  <label className="inline-flex items-center gap-1.5 text-xs text-ink cursor-pointer">
                    <input
                      type="checkbox"
                      checked={disableNotification}
                      onChange={(e) => setDisableNotification(e.target.checked)}
                    />
                    <span>{isFa ? 'بی‌صدا' : 'Silent'}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 text-xs text-ink cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pinMessage}
                      onChange={(e) => setPinMessage(e.target.checked)}
                    />
                    <span>{isFa ? 'پین در کانال' : 'Pin'}</span>
                  </label>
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

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-line flex-wrap">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!activeChannelId || !postText.trim() || createPostMutation.isPending}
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
                  variant="primary"
                  size="sm"
                  disabled={!activeChannelId || !postText.trim() || createPostMutation.isPending}
                  onClick={() => createPostMutation.mutate(true)}
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{isFa ? 'انتشار فوری در کانال' : 'Publish Now'}</span>
                </Button>
              </div>
            </Card>

            {/* Posts History */}
            <div className="space-y-2">
              {posts.map((post) => (
                <Card key={post.id} padding="md" className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <Badge variant={postStatusVariant(post.status)} size="xs">
                        {post.status}
                      </Badge>
                      {post.title && (
                        <span className="text-xs font-semibold text-ink">{post.title}</span>
                      )}
                      {post.telegramMessageId && (
                        <span className="text-[11px] font-mono text-ink-muted">
                          #{post.telegramMessageId}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {post.status !== 'published' && post.status !== 'deleted' && (
                        <Button
                          variant="primary"
                          size="xs"
                          disabled={publishPostMutation.isPending}
                          onClick={() => publishPostMutation.mutate(post.id)}
                        >
                          <Send className="w-3 h-3" />
                          <span>{isFa ? 'انتشار' : 'Publish'}</span>
                        </Button>
                      )}
                      {post.status === 'published' && (
                        <Button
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
                          variant="danger"
                          size="xs"
                          disabled={deletePostMutation.isPending}
                          onClick={() => deletePostMutation.mutate(post.id)}
                        >
                          <Trash2 className="w-3 h-3" />
                        </Button>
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
                      <div className="flex justify-end gap-1.5">
                        <Button variant="secondary" size="xs" onClick={() => setEditingPost(null)}>
                          {isFa ? 'انصراف' : 'Cancel'}
                        </Button>
                        <Button
                          variant="primary"
                          size="xs"
                          disabled={!editText.trim() || editPostMutation.isPending}
                          onClick={() => editPostMutation.mutate({ id: post.id, text: editText })}
                        >
                          {isFa ? 'ذخیره و ویرایش در تلگرام' : 'Save & Update Telegram'}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs text-ink-soft m-0 line-clamp-3 whitespace-pre-wrap">
                      {post.text}
                    </p>
                  )}

                  {post.lastError && (
                    <p className="text-[11px] text-danger-fg m-0">{post.lastError}</p>
                  )}
                </Card>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
