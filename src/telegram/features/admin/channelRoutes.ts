import { InlineKeyboard } from 'grammy';
import type { MenuContext } from '../../types.js';
import { callbackData } from '../../callbackData.js';
import { localizedNumber, resolveContextLocale, t } from '../../locale.js';
import {
  buildAdminEmptyState,
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import { escapeTelegramMarkdown } from '../../rendering.js';
import { extractTelegramEntitiesToHtml, stripTelegramHtmlTags } from '../../richHtml.js';
import {
  appendAdminFooterNav,
  buildAdminConfirmKeyboard,
  markAdminContext,
} from '../../admin/adminNav.js';
import { registerAdminRoute } from '../../admin/adminRouter.js';
import { registerAdminInputHandler, startAdminInput } from '../../admin/adminInput.js';
import { createChannelTelegramTransport } from '../../../jobs/channelPosts.js';

function sliceUnicode(str: string, maxChars: number): string {
  const chars = [...str];
  return chars.length <= maxChars ? str : `${chars.slice(0, maxChars).join('')}…`;
}

function normalizeChannelIdDigits(raw: string): string {
  return raw
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\u200b-\u200d\ufeff]/gu, '')
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
    .trim();
}

function localizePostStatus(status: string, isFa: boolean): string {
  if (!isFa) return status;
  if (status === 'published') return 'منتشرشده';
  if (status === 'scheduled') return 'زمان‌بندی';
  if (status === 'draft') return 'پیش‌نویس';
  if (status === 'failed') return 'ناموفق';
  if (status === 'deleted') return 'حذف‌شده';
  return status;
}

function buildTransport(ctx: MenuContext) {
  const api = ctx.services?.botApi ?? ctx.api;
  return createChannelTelegramTransport(api, {
    resolveWebAppUrl: () =>
      ctx.services?.translationService?.getSetting('webapp_url', '').trim() ||
      ctx.services?.webAppUrl,
  });
}

export async function renderManagedChannelsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services?.channelPostService) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const channels = await ctx.services.channelPostService.listChannels();
  const title = isFa ? 'مدیریت کانال‌ها و پست‌ها' : 'Managed Channels & Posts';
  const breadcrumb = buildBreadcrumb(
    t(ctx, 'admin_home_title'),
    t(ctx, 'admin_nav_messaging'),
    title
  );

  const kb = new InlineKeyboard();
  for (const ch of channels.slice(0, 12)) {
    const icon = ch.canPost ? '🟢' : '⚪️';
    kb.text(`${icon} ${sliceUnicode(ch.title, 26)}`, callbackData('adm', 'ch', 'v', ch.id)).row();
  }
  kb.text(isFa ? '➕ افزودن کانال' : '➕ Add Channel', 'adm:ch:add')
    .text(isFa ? '📥 ایمپورت عضویت اجباری' : '📥 Import Forced Join', 'adm:ch:imp')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:msg',
    backLabel: t(ctx, 'admin_msg_back_hub'),
    showHome: true,
  });

  if (channels.length === 0) {
    await renderScreen(
      ctx,
      buildAdminEmptyState(
        '📢',
        title,
        isFa
          ? 'هنوز کانالی ثبت نشده است. می‌توانید کانال جدید اضافه کنید یا از عضویت اجباری ایمپورت کنید.'
          : 'No channels configured yet. Add one or import from Forced Join.',
        { breadcrumb, notice }
      ),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
    return;
  }

  const text = buildAdminScreen({
    emoji: '📢',
    title,
    breadcrumb,
    notice,
    primary: {
      label: isFa ? 'تعداد کانال‌ها' : 'Total Channels',
      value: localizedNumber(channels.length, ctx),
      inline: true,
    },
    sections: [
      {
        fields: channels.slice(0, 12).map((ch) => ({
          label: escapeTelegramMarkdown(ch.title),
          value: `${buildStatusBadge(ctx, ch.canPost ? 'active' : 'warning')} · \`${ch.chatId}\``,
        })),
      },
    ],
  });
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

async function renderChannelDetail(
  ctx: MenuContext,
  channelId: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services?.channelPostService) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const ch = await ctx.services.channelPostService.getChannel(channelId);
  if (!ch) {
    await renderManagedChannelsScreen(ctx, {
      tone: 'warning',
      text: isFa ? 'کانال یافت نشد.' : 'Channel not found.',
    });
    return;
  }

  const posts = await ctx.services.channelPostService.listPosts(ch.id, 5);
  const kb = new InlineKeyboard()
    .text(isFa ? '✍️ ارسال پست جدید' : '✍️ New Post', `adm:ch:new:${ch.id}`)
    .text(isFa ? '🩺 تست دسترسی' : '🩺 Test Access', `adm:ch:tst:${ch.id}`)
    .row()
    .text(
      isFa
        ? `📋 پست‌های اخیر (${localizedNumber(posts.length, ctx)})`
        : `📋 Recent Posts (${localizedNumber(posts.length, ctx)})`,
      callbackData('adm', 'ch', 'posts', ch.id)
    )
    .text(isFa ? '🗑 حذف کانال' : '🗑 Delete', callbackData('adm', 'ch', 'del', ch.id))
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:ch:list',
    backLabel: isFa ? 'کانال‌ها' : 'Channels',
    showHome: true,
  });

  const text = buildAdminScreen({
    emoji: '📢',
    title: escapeTelegramMarkdown(ch.title),
    breadcrumb: buildBreadcrumb(t(ctx, 'admin_nav_messaging'), isFa ? 'کانال‌ها' : 'Channels'),
    notice,
    sections: [
      {
        fields: [
          { label: 'Chat ID', value: `\`${ch.chatId}\`` },
          {
            label: isFa ? 'دسترسی ارسال' : 'Can Post',
            value: buildStatusBadge(ctx, ch.canPost ? 'active' : 'warning'),
          },
          {
            label: isFa ? 'تعداد پست‌های اخیر' : 'Recent Posts',
            value: localizedNumber(posts.length, ctx),
          },
        ],
      },
    ],
  });
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

async function renderChannelPostsList(
  ctx: MenuContext,
  channelId: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services?.channelPostService) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const posts = await ctx.services.channelPostService.listPosts(channelId, 8);
  const kb = new InlineKeyboard();
  for (const post of posts) {
    if (post.status !== 'deleted') {
      const plain = stripTelegramHtmlTags(post.text).replace(/\s+/gu, ' ').trim();
      const preview = sliceUnicode(plain, 22);
      const statusLbl = localizePostStatus(post.status, isFa);
      if (post.status === 'draft' || post.status === 'failed') {
        kb.text(`🚀 ${preview}`, callbackData('adm', 'ch', 'pub', post.id));
      }
      kb.text(`🗑 [${statusLbl}] ${preview}`, callbackData('adm', 'ch', 'pd', post.id)).row();
    }
  }
  appendAdminFooterNav(kb, ctx, {
    backCallback: `adm:ch:v:${channelId}`,
    backLabel: isFa ? 'بازگشت به کانال' : 'Back to Channel',
    showHome: true,
  });

  const text = buildAdminScreen({
    emoji: '📋',
    title: isFa ? 'پست‌های اخیر کانال' : 'Recent Channel Posts',
    notice,
    sections: [
      {
        fields:
          posts.length === 0
            ? [{ label: '—', value: isFa ? 'پستی ثبت نشده است.' : 'No posts yet.' }]
            : posts.map((p) => {
                const plain = stripTelegramHtmlTags(p.text).replace(/\s+/gu, ' ').trim();
                return {
                  label: `#${p.telegramMessageId ?? '—'} · ${localizePostStatus(p.status, isFa)}`,
                  value: escapeTelegramMarkdown(sliceUnicode(plain, 70)),
                };
              }),
      },
    ],
  });
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerAdminChannelBotRoutes(): void {
  registerAdminRoute('adm:ch:list', async (ctx, _match, notice) => {
    await renderManagedChannelsScreen(ctx, notice);
  });

  registerAdminRoute('adm:ch:imp', async (ctx) => {
    const isFa = resolveContextLocale(ctx) === 'fa';
    if (!ctx.services?.channelPostService || !ctx.services?.forcedJoinService || !ctx.from) {
      await renderManagedChannelsScreen(ctx, {
        tone: 'warning',
        text: isFa ? 'سرویس عضویت اجباری در دسترس نیست.' : 'Forced Join service unavailable.',
      });
      return;
    }
    const res = await ctx.services.channelPostService.importFromForcedJoin(
      ctx.services.forcedJoinService,
      ctx.from.id
    );
    await renderManagedChannelsScreen(ctx, {
      tone: 'success',
      text: isFa
        ? `${localizedNumber(res.imported, ctx)} کانال جدید ایمپورت شد.`
        : `Imported ${localizedNumber(res.imported, ctx)} new channel(s).`,
    });
  });

  registerAdminRoute('adm:ch:add', async (ctx) => {
    const isFa = resolveContextLocale(ctx) === 'fa';
    await startAdminInput(ctx, {
      kind: 'ch:add',
      returnRoute: 'adm:ch:list',
      promptText: buildAdminPromptScreen(
        '📢',
        isFa ? 'افزودن کانال جدید' : 'Add Channel',
        isFa
          ? 'شناسه کانال را بفرستید (مثل `@MyChannel` یا `-1001234567890`).'
          : 'Send the channel username or ID (e.g. `@MyChannel` or `-1001234567890`).'
      ),
    });
  });

  registerAdminRoute(/^adm:ch:v:([a-zA-Z0-9_-]+)$/u, async (ctx, match, notice) => {
    await renderChannelDetail(ctx, match![1]!, notice);
  });

  registerAdminRoute(/^adm:ch:tst:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const id = match![1]!;
    const res = await ctx.services.channelPostService.testChannel(id, buildTransport(ctx));
    await renderChannelDetail(ctx, id, {
      tone: res.ok ? 'success' : 'error',
      text: res.ok
        ? isFa
          ? 'اتصال و دسترسی ارسال تایید شد.'
          : 'Channel access verified.'
        : escapeTelegramMarkdown(
            res.error || (isFa ? 'ربات دسترسی ارسال ندارد.' : 'Bot cannot post in this channel.')
          ),
    });
  });

  // Two-step confirmation before removing a managed channel
  registerAdminRoute(/^adm:ch:del:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const ch = await ctx.services.channelPostService.getChannel(match![1]!);
    if (!ch) {
      await renderManagedChannelsScreen(ctx, {
        tone: 'warning',
        text: isFa ? 'کانال یافت نشد.' : 'Channel not found.',
      });
      return;
    }
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: isFa ? 'تایید حذف کانال' : 'Confirm Channel Removal',
        primary: {
          label: isFa ? 'کانال' : 'Channel',
          value: `${escapeTelegramMarkdown(ch.title)} (\`${ch.chatId}\`)`,
          inline: true,
        },
        footer: isFa
          ? 'با حذف کانال، تاریخچه پست‌های ثبت‌شده آن نیز از پنل پاک می‌شود.'
          : 'Removing this channel also removes its stored post history from the panel.',
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmLabel: isFa ? '🗑 تایید حذف کانال' : '🗑 Confirm Remove',
          confirmCallback: callbackData('adm', 'ch', 'delc', ch.id),
          cancelCallback: callbackData('adm', 'ch', 'v', ch.id),
        }),
      }
    );
  });

  registerAdminRoute(/^adm:ch:delc:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService || !ctx.from) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const removed = await ctx.services.channelPostService.deleteChannel(match![1]!, ctx.from.id);
    await renderManagedChannelsScreen(ctx, {
      tone: removed ? 'success' : 'warning',
      text: removed
        ? isFa
          ? 'کانال حذف شد.'
          : 'Channel removed.'
        : isFa
          ? 'کانال یافت نشد.'
          : 'Channel not found.',
    });
  });

  registerAdminRoute(/^adm:ch:new:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    const isFa = resolveContextLocale(ctx) === 'fa';
    const channelId = match![1]!;
    await startAdminInput(ctx, {
      kind: 'ch:post',
      payload: { channelId },
      returnRoute: `adm:ch:v:${channelId}`,
      promptText: buildAdminPromptScreen(
        '✍️',
        isFa ? 'ایجاد پیش‌نویس پست کانال' : 'Draft Channel Post',
        isFa
          ? 'متن پست را بفرستید (فرمت‌های ضخیم/کج/نقل‌قول تلگرام حفظ می‌شوند). پیش از انتشار، پیش‌نمایش و دکمه تایید نمایش داده می‌شود.'
          : 'Send the post text (Telegram bold/italic/quote formatting is preserved). A preview with confirmation will be shown before publishing.'
      ),
    });
  });

  registerAdminRoute(/^adm:ch:posts:([a-zA-Z0-9_-]+)$/u, async (ctx, match, notice) => {
    await renderChannelPostsList(ctx, match![1]!, notice);
  });

  // Publish draft/failed post with explicit click
  registerAdminRoute(/^adm:ch:pub:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const post = await ctx.services.channelPostService.getPost(match![1]!);
    if (!post) {
      await renderManagedChannelsScreen(ctx, {
        tone: 'warning',
        text: isFa ? 'پست یافت نشد.' : 'Post not found.',
      });
      return;
    }
    try {
      const published = await ctx.services.channelPostService.publishPost(
        post.id,
        buildTransport(ctx)
      );
      await renderChannelDetail(ctx, post.channelId, {
        tone: published.status === 'published' ? 'success' : 'error',
        text:
          published.status === 'published'
            ? isFa
              ? 'پست در کانال منتشر شد.'
              : 'Post published to channel.'
            : escapeTelegramMarkdown(
                published.lastError || (isFa ? 'ارسال پست ناموفق بود.' : 'Publish failed.')
              ),
      });
    } catch (err: unknown) {
      await renderChannelDetail(ctx, post.channelId, {
        tone: 'error',
        text: escapeTelegramMarkdown(
          err instanceof Error ? err.message : isFa ? 'انتشار پست ناموفق بود.' : 'Publish failed.'
        ),
      });
    }
  });

  // Two-step confirmation before deleting a channel post (compact callback < 40 bytes)
  registerAdminRoute(/^adm:ch:pd:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const post = await ctx.services.channelPostService.getPost(match![1]!);
    if (!post) {
      await renderManagedChannelsScreen(ctx, {
        tone: 'warning',
        text: isFa ? 'پست یافت نشد.' : 'Post not found.',
      });
      return;
    }
    const plain = stripTelegramHtmlTags(post.text).replace(/\s+/gu, ' ').trim();
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '⚠️',
        title: isFa ? 'تایید حذف پست' : 'Confirm Post Deletion',
        primary: {
          label: isFa ? 'پیش‌نمایش' : 'Preview',
          value: escapeTelegramMarkdown(sliceUnicode(plain, 120)),
        },
        footer: isFa
          ? 'این پست از کانال تلگرام و تاریخچه پنل حذف خواهد شد.'
          : 'This post will be deleted from the Telegram channel and panel history.',
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmLabel: isFa ? '🗑 تایید حذف پست' : '🗑 Confirm Delete',
          confirmCallback: callbackData('adm', 'ch', 'pdc', post.id),
          cancelCallback: callbackData('adm', 'ch', 'posts', post.channelId),
        }),
      }
    );
  });

  registerAdminRoute(/^adm:ch:pdc:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService || !ctx.from) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const post = await ctx.services.channelPostService.getPost(match![1]!);
    if (!post) {
      await renderManagedChannelsScreen(ctx, {
        tone: 'warning',
        text: isFa ? 'پست یافت نشد.' : 'Post not found.',
      });
      return;
    }
    const ok = await ctx.services.channelPostService.deletePost(
      post.id,
      { deleteFromTelegram: true, actorTelegramId: ctx.from.id },
      buildTransport(ctx)
    );
    await renderChannelPostsList(ctx, post.channelId, {
      tone: ok ? 'success' : 'warning',
      text: ok
        ? isFa
          ? 'پست حذف شد.'
          : 'Post deleted.'
        : isFa
          ? 'پست یافت نشد.'
          : 'Post not found.',
    });
  });

  registerAdminInputHandler('ch:add', async (ctx, text) => {
    if (!ctx.services?.channelPostService || !ctx.from) {
      return { status: 'done', redirectRoute: 'adm:ch:list' };
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const raw = normalizeChannelIdDigits(text).split(/\s+/u)[0] ?? '';
    const isValidShape = /^@[a-zA-Z][a-zA-Z0-9_]{3,31}$/u.test(raw) || /^-100\d{5,15}$/u.test(raw);
    if (!raw || !isValidShape) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen(
          '⚠️',
          isFa ? 'شناسه نامعتبر' : 'Invalid Channel ID',
          isFa
            ? 'لطفاً یک یوزرنیم معتبر (مثل `@MyChannel`) یا شناسه عددی کانال (مثل `-1001234567890`) بفرستید.'
            : 'Send a valid channel `@username` or numeric ID (e.g. `-1001234567890`).'
        ),
      };
    }
    let resolvedChatId = raw;
    let title: string | undefined;
    let username: string | null | undefined;
    let inviteLink: string | null | undefined;
    let canPost: boolean | undefined;
    let infoVerified = false;
    try {
      const info = await buildTransport(ctx).getChatInfo(raw);
      resolvedChatId = info.chatId || raw;
      title = info.title;
      username = info.username ?? null;
      inviteLink = info.inviteLink ?? null;
      canPost = info.canPost;
      infoVerified = true;
    } catch {
      // Allow saving with warning notice so admin can grant rights & test
    }
    try {
      await ctx.services.channelPostService.upsertChannel({
        chatId: resolvedChatId,
        title,
        username,
        inviteLink,
        canPost,
        actorTelegramId: ctx.from.id,
      });
    } catch {
      return {
        status: 'done',
        redirectRoute: 'adm:ch:list',
        notice: {
          tone: 'error',
          text: isFa ? 'ذخیره کانال ناموفق بود.' : 'Failed to save channel.',
        },
      };
    }
    return {
      status: 'done',
      redirectRoute: 'adm:ch:list',
      notice: infoVerified
        ? { tone: 'success', text: isFa ? 'کانال ثبت و بررسی شد.' : 'Channel saved & verified.' }
        : {
            tone: 'warning',
            text: isFa
              ? 'کانال ثبت شد اما هنوز دسترسی ربات تایید نشده؛ پس از ادمین کردن ربات، تست دسترسی بزنید.'
              : 'Channel saved, but bot could not verify access yet. Grant admin rights and run Test Access.',
          },
    };
  });

  registerAdminInputHandler('ch:post', async (ctx, text, state) => {
    const channelId = typeof state.payload?.channelId === 'string' ? state.payload.channelId : '';
    if (!ctx.services?.channelPostService || !ctx.from || !channelId) {
      return { status: 'done', redirectRoute: 'adm:ch:list' };
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const entities = ctx.message && 'entities' in ctx.message ? ctx.message.entities : undefined;
    const html = extractTelegramEntitiesToHtml(text, entities);

    if ([...html].length > 4_096) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen(
          '⚠️',
          isFa ? 'متن بیش از حد طولانی است' : 'Post Too Long',
          isFa
            ? 'متن پست با احتساب فرمت‌بندی از سقف ۴۰۹۶ کاراکتر بیشتر است. لطفاً متن کوتاه‌تری بفرستید.'
            : 'Formatted post exceeds the 4,096-character Telegram limit. Please send a shorter text.'
        ),
      };
    }

    try {
      const draft = await ctx.services.channelPostService.createPost({
        channelId,
        actorTelegramId: ctx.from.id,
        text: html,
        parseMode: 'HTML',
      });
      // Show explicit preview & publish confirmation screen instead of posting immediately
      const previewPlain = stripTelegramHtmlTags(draft.text).trim();
      await renderScreen(
        ctx,
        buildAdminScreen({
          emoji: '👁️',
          title: isFa ? 'پیش‌نمایش پست پیش از انتشار' : 'Confirm Channel Post',
          primary: {
            label: isFa ? 'متن پست' : 'Post Content',
            value: escapeTelegramMarkdown(sliceUnicode(previewPlain, 900)),
          },
          footer: isFa
            ? 'با زدن دکمه انتشار، این پست فوراً در کانال ارسال می‌شود.'
            : 'Tap Publish Now to deliver this post to the channel.',
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: buildAdminConfirmKeyboard(ctx, {
            confirmLabel: isFa ? '🚀 انتشار در کانال' : '🚀 Publish Now',
            confirmCallback: callbackData('adm', 'ch', 'pub', draft.id),
            cancelCallback: callbackData('adm', 'ch', 'v', channelId),
          }),
        }
      );
      return { status: 'handled' };
    } catch (err: unknown) {
      return {
        status: 'done',
        redirectRoute: `adm:ch:v:${channelId}`,
        notice: {
          tone: 'error',
          text: escapeTelegramMarkdown(
            err instanceof Error
              ? err.message
              : isFa
                ? 'ثبت پیش‌نویس ناموفق بود.'
                : 'Failed to create post'
          ),
        },
      };
    }
  });
}
