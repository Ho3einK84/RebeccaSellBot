import { InlineKeyboard } from 'grammy';
import type { MenuContext } from '../../types.js';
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
import { extractTelegramEntitiesToHtml } from '../../richHtml.js';
import { appendAdminFooterNav, markAdminContext } from '../../admin/adminNav.js';
import { registerAdminRoute } from '../../admin/adminRouter.js';
import { registerAdminInputHandler, startAdminInput } from '../../admin/adminInput.js';
import { createChannelTelegramTransport } from '../../../jobs/channelPosts.js';

function buildTransport(ctx: MenuContext) {
  const api = ctx.services?.botApi ?? ctx.api;
  return createChannelTelegramTransport(api, { webAppUrl: ctx.services?.webAppUrl });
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
    kb.text(`${icon} ${ch.title.slice(0, 26)}`, `adm:ch:v:${ch.id}`).row();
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
        : `📋 Recent Posts (${posts.length})`,
      `adm:ch:posts:${ch.id}`
    )
    .text(isFa ? '🗑 حذف کانال' : '🗑 Delete', `adm:ch:del:${ch.id}`)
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
      const preview = post.text.replace(/<[^>]+>/gu, '').slice(0, 22);
      kb.text(`🗑 [${post.status}] ${preview}`, `adm:ch:pdel:${channelId}:${post.id}`).row();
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
            : posts.map((p) => ({
                label: `#${p.telegramMessageId ?? '—'} · ${p.status}`,
                value: escapeTelegramMarkdown(p.text.replace(/<[^>]+>/gu, '').slice(0, 70)),
              })),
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
    if (!ctx.services?.channelPostService || !ctx.services?.forcedJoinService || !ctx.from) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const res = await ctx.services.channelPostService.importFromForcedJoin(
      ctx.services.forcedJoinService,
      ctx.from.id
    );
    await renderManagedChannelsScreen(ctx, {
      tone: 'success',
      text: isFa
        ? `${localizedNumber(res.imported, ctx)} کانال ایمپورت شد.`
        : `Imported ${res.imported} channel(s).`,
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
        : res.error || (isFa ? 'ربات دسترسی ارسال ندارد.' : 'Bot cannot post in this channel.'),
    });
  });

  registerAdminRoute(/^adm:ch:del:([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService || !ctx.from) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    await ctx.services.channelPostService.deleteChannel(match![1]!, ctx.from.id);
    await renderManagedChannelsScreen(ctx, {
      tone: 'success',
      text: isFa ? 'کانال حذف شد.' : 'Channel removed.',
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
        isFa ? 'ارسال پست به کانال' : 'Publish Channel Post',
        isFa
          ? 'متن پست را بفرستید (فرمت‌های ضخیم/کج/نقل‌قول تلگرام حفظ می‌شوند).'
          : 'Send the post text (Telegram bold/italic/quote formatting is preserved).'
      ),
    });
  });

  registerAdminRoute(/^adm:ch:posts:([a-zA-Z0-9_-]+)$/u, async (ctx, match, notice) => {
    await renderChannelPostsList(ctx, match![1]!, notice);
  });

  registerAdminRoute(/^adm:ch:pdel:([a-zA-Z0-9_-]+):([a-zA-Z0-9_-]+)$/u, async (ctx, match) => {
    if (!ctx.services?.channelPostService || !ctx.from) return;
    const isFa = resolveContextLocale(ctx) === 'fa';
    const [, channelId, postId] = match!;
    await ctx.services.channelPostService.deletePost(
      postId!,
      { deleteFromTelegram: true, actorTelegramId: ctx.from.id },
      buildTransport(ctx)
    );
    await renderChannelPostsList(ctx, channelId!, {
      tone: 'success',
      text: isFa ? 'پست از کانال حذف شد.' : 'Post deleted from channel.',
    });
  });

  registerAdminInputHandler('ch:add', async (ctx, text) => {
    if (!ctx.services?.channelPostService || !ctx.from) {
      return { status: 'done', redirectRoute: 'adm:ch:list' };
    }
    const isFa = resolveContextLocale(ctx) === 'fa';
    const raw = text.trim().split(/\s+/u)[0] ?? '';
    if (!raw) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen(
          '⚠️',
          isFa ? 'شناسه نامعتبر' : 'Invalid ID',
          isFa
            ? 'یک `@username` یا شناسه عددی `-100...` بفرستید.'
            : 'Send a valid `@username` or `-100...` ID.'
        ),
      };
    }
    let title: string | undefined;
    let username: string | null | undefined;
    let inviteLink: string | null | undefined;
    let canPost: boolean | undefined;
    try {
      const info = await buildTransport(ctx).getChatInfo(raw);
      title = info.title;
      username = info.username ?? null;
      inviteLink = info.inviteLink ?? null;
      canPost = info.canPost;
    } catch {
      // Save anyway; admin can test later
    }
    await ctx.services.channelPostService.upsertChannel({
      chatId: raw,
      title,
      username,
      inviteLink,
      canPost,
      actorTelegramId: ctx.from.id,
    });
    return {
      status: 'done',
      redirectRoute: 'adm:ch:list',
      notice: { tone: 'success', text: isFa ? 'کانال ثبت شد.' : 'Channel saved.' },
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

    try {
      const post = await ctx.services.channelPostService.createPost({
        channelId,
        actorTelegramId: ctx.from.id,
        text: html,
        parseMode: 'HTML',
      });
      const published = await ctx.services.channelPostService.publishPost(
        post.id,
        buildTransport(ctx)
      );
      return {
        status: 'done',
        redirectRoute: `adm:ch:v:${channelId}`,
        notice: {
          tone: published.status === 'published' ? 'success' : 'error',
          text:
            published.status === 'published'
              ? isFa
                ? 'پست در کانال منتشر شد.'
                : 'Post published to channel.'
              : published.lastError || (isFa ? 'ارسال پست ناموفق بود.' : 'Publish failed.'),
        },
      };
    } catch (err: unknown) {
      return {
        status: 'done',
        redirectRoute: `adm:ch:v:${channelId}`,
        notice: {
          tone: 'error',
          text: err instanceof Error ? err.message : 'Failed to publish post',
        },
      };
    }
  });
}
