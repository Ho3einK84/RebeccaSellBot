import crypto from 'node:crypto';
import { and, asc, desc, eq, lte, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import {
  auditLogs,
  channelPosts,
  managedChannels,
  type ChannelPostRow,
  type ManagedChannelRow,
} from '../../infra/schema.js';
import {
  parseRichButtons,
  serializeRichButtons,
  type BroadcastMediaType,
  type BroadcastParseMode,
  type RichBroadcastButton,
} from './BroadcastService.js';
import type { ForcedJoinService } from './ForcedJoinService.js';

function visiblePostTextLength(text: string, parseMode: BroadcastParseMode): number {
  if (parseMode !== 'HTML') return [...text].length;
  const plain = text
    .replace(
      /<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a|blockquote|tg-spoiler)(?:\s+[^>]*)?>/giu,
      ''
    )
    .replace(/&(?:amp|lt|gt|quot);/gu, 'x');
  return [...plain].length;
}

function normalizeChannelChatId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('@')) {
    return `@${trimmed.slice(1).toLowerCase()}`;
  }
  return trimmed;
}

function validateChannelInviteLink(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('INVALID_INVITE_LINK');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('INVALID_INVITE_LINK');
  }
  return trimmed;
}

function sanitizeOptionalInviteLink(raw: string | null | undefined): string | null {
  try {
    return validateChannelInviteLink(raw);
  } catch {
    return null;
  }
}

/**
 * Domain-pure Telegram delivery adapter injected by `src/index.ts` / routes so
 * `src/domain/` never imports `grammy` directly.
 */
export interface ChannelTelegramTransport {
  getChatInfo: (chatId: string) => Promise<{
    chatId: string;
    title: string;
    username?: string | null;
    inviteLink?: string | null;
    canPost: boolean;
  }>;
  sendPost: (params: {
    chatId: string;
    text: string;
    parseMode: BroadcastParseMode;
    mediaType: BroadcastMediaType;
    mediaFileId?: string | null;
    buttons: RichBroadcastButton[][];
    disableNotification: boolean;
    pinMessage: boolean;
  }) => Promise<{ messageId: number }>;
  editPost: (params: {
    chatId: string;
    messageId: number;
    text: string;
    parseMode: BroadcastParseMode;
    mediaType: BroadcastMediaType;
    buttons: RichBroadcastButton[][];
  }) => Promise<void>;
  deletePost: (params: { chatId: string; messageId: number }) => Promise<void>;
}

export class ChannelPostService {
  private readonly publishingPostIds = new Set<string>();

  async listChannels(): Promise<ManagedChannelRow[]> {
    return getDb().select().from(managedChannels).orderBy(desc(managedChannels.createdAt));
  }

  async getChannel(id: string): Promise<ManagedChannelRow | undefined> {
    const [row] = await getDb()
      .select()
      .from(managedChannels)
      .where(eq(managedChannels.id, id))
      .limit(1);
    return row;
  }

  async upsertChannel(params: {
    chatId: string;
    title?: string;
    username?: string | null;
    inviteLink?: string | null;
    canPost?: boolean;
    actorTelegramId: number;
  }): Promise<ManagedChannelRow> {
    const cleanChatId = normalizeChannelChatId(params.chatId);
    if (!cleanChatId || cleanChatId.length > 128) {
      throw new Error('INVALID_CHANNEL_CHAT_ID');
    }
    const cleanTitle = (params.title?.trim() || cleanChatId).slice(0, 200);
    const cleanInviteLink =
      params.inviteLink !== undefined ? validateChannelInviteLink(params.inviteLink) : undefined;
    const now = new Date();
    const id = `ch_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    const db = getDb();
    const [row] = await db
      .insert(managedChannels)
      .values({
        id,
        chatId: cleanChatId,
        title: cleanTitle,
        username: params.username?.trim() || null,
        inviteLink: cleanInviteLink ?? null,
        canPost: Boolean(params.canPost),
        lastCheckedAt: params.canPost !== undefined ? now : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: managedChannels.chatId,
        set: {
          title: cleanTitle,
          ...(params.username !== undefined ? { username: params.username?.trim() || null } : {}),
          ...(cleanInviteLink !== undefined ? { inviteLink: cleanInviteLink } : {}),
          ...(params.canPost !== undefined
            ? { canPost: Boolean(params.canPost), lastCheckedAt: now }
            : {}),
          updatedAt: now,
        },
      })
      .returning();
    if (!row) throw new Error('CHANNEL_UPSERT_FAILED');

    await db.insert(auditLogs).values({
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorTelegramId: params.actorTelegramId,
      action: 'admin_upsert_managed_channel',
      entityType: 'managed_channel',
      entityId: row.id,
      metadata: JSON.stringify({ chatId: row.chatId, title: row.title }),
    });
    return row;
  }

  async importFromForcedJoin(
    forcedJoinService: Pick<ForcedJoinService, 'listChannels'>,
    actorTelegramId: number
  ): Promise<{ imported: number; channels: ManagedChannelRow[] }> {
    const existing = await this.listChannels();
    const existingChatIds = new Set(existing.map((c) => normalizeChannelChatId(c.chatId)));
    const fjChannels = forcedJoinService.listChannels();
    let imported = 0;
    for (const ch of fjChannels) {
      if (!ch.channelId) continue;
      const normId = normalizeChannelChatId(ch.channelId);
      const isNew = !existingChatIds.has(normId);
      await this.upsertChannel({
        chatId: normId,
        title: ch.title || normId,
        inviteLink: sanitizeOptionalInviteLink(ch.inviteLink),
        actorTelegramId,
      });
      if (isNew) {
        imported += 1;
        existingChatIds.add(normId);
      }
    }
    const channels = await this.listChannels();
    return { imported, channels };
  }

  async testChannel(
    id: string,
    transport: ChannelTelegramTransport
  ): Promise<{ ok: boolean; canPost: boolean; title?: string; error?: string }> {
    const channel = await this.getChannel(id);
    if (!channel) throw new Error('CHANNEL_NOT_FOUND');

    try {
      const info = await transport.getChatInfo(channel.chatId);
      const now = new Date();
      await getDb()
        .update(managedChannels)
        .set({
          title: info.title || channel.title,
          username: info.username ?? channel.username,
          inviteLink:
            info.inviteLink !== undefined
              ? sanitizeOptionalInviteLink(info.inviteLink)
              : channel.inviteLink,
          canPost: info.canPost,
          lastCheckedAt: now,
          updatedAt: now,
        })
        .where(eq(managedChannels.id, channel.id));

      return { ok: info.canPost, canPost: info.canPost, title: info.title };
    } catch (err: unknown) {
      const now = new Date();
      await getDb()
        .update(managedChannels)
        .set({ canPost: false, lastCheckedAt: now, updatedAt: now })
        .where(eq(managedChannels.id, channel.id));
      return {
        ok: false,
        canPost: false,
        error: err instanceof Error ? err.message : 'Channel check failed',
      };
    }
  }

  async deleteChannel(id: string, actorTelegramId: number): Promise<boolean> {
    const db = getDb();
    const deleted = await db
      .delete(managedChannels)
      .where(eq(managedChannels.id, id))
      .returning({ id: managedChannels.id, chatId: managedChannels.chatId });
    if (deleted.length === 0) return false;

    await db.insert(auditLogs).values({
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorTelegramId,
      action: 'admin_delete_managed_channel',
      entityType: 'managed_channel',
      entityId: id,
      metadata: JSON.stringify({ chatId: deleted[0]!.chatId }),
    });
    return true;
  }

  async getPost(id: string): Promise<ChannelPostRow | undefined> {
    const [row] = await getDb().select().from(channelPosts).where(eq(channelPosts.id, id)).limit(1);
    return row;
  }

  async listPosts(channelId?: string, limit = 50): Promise<ChannelPostRow[]> {
    const db = getDb();
    const safeLimit = Math.max(1, Math.min(limit, 200));
    if (channelId) {
      return db
        .select()
        .from(channelPosts)
        .where(eq(channelPosts.channelId, channelId))
        .orderBy(desc(channelPosts.createdAt))
        .limit(safeLimit);
    }
    return db.select().from(channelPosts).orderBy(desc(channelPosts.createdAt)).limit(safeLimit);
  }

  async createPost(params: {
    channelId: string;
    actorTelegramId: number;
    title?: string | null;
    text: string;
    parseMode?: BroadcastParseMode;
    mediaType?: BroadcastMediaType;
    mediaFileId?: string | null;
    buttons?: RichBroadcastButton[][] | null;
    disableNotification?: boolean;
    pinMessage?: boolean;
    scheduledAt?: Date | null;
  }): Promise<ChannelPostRow> {
    const channel = await this.getChannel(params.channelId);
    if (!channel) throw new Error('CHANNEL_NOT_FOUND');

    const parseMode: BroadcastParseMode =
      params.parseMode === 'Markdown' || params.parseMode === 'plain' ? params.parseMode : 'HTML';
    const mediaType: BroadcastMediaType =
      params.mediaType === 'photo' || params.mediaType === 'video' ? params.mediaType : 'none';
    const mediaFileId =
      mediaType !== 'none' && params.mediaFileId?.trim() ? params.mediaFileId.trim() : null;
    if (mediaType !== 'none' && !mediaFileId) {
      throw new Error('MISSING_MEDIA_FILE_ID');
    }

    const cleanText = params.text.trim();
    if (!cleanText || [...cleanText].length > 4_096) {
      throw new Error('INVALID_POST_TEXT');
    }
    if (mediaType !== 'none' && visiblePostTextLength(cleanText, parseMode) > 1_024) {
      throw new Error('INVALID_POST_CAPTION');
    }

    const buttonsJson = serializeRichButtons(params.buttons);
    const scheduledAt =
      params.scheduledAt instanceof Date && !Number.isNaN(params.scheduledAt.getTime())
        ? params.scheduledAt
        : null;
    const status = scheduledAt ? 'scheduled' : 'draft';
    const now = new Date();
    const id = `cp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    const [post] = await getDb()
      .insert(channelPosts)
      .values({
        id,
        channelId: channel.id,
        actorTelegramId: params.actorTelegramId,
        title: params.title?.trim().slice(0, 120) || null,
        parseMode,
        text: cleanText,
        mediaType: mediaFileId ? mediaType : 'none',
        mediaFileId,
        buttonsJson,
        disableNotification: Boolean(params.disableNotification),
        pinMessage: Boolean(params.pinMessage),
        status,
        scheduledAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!post) throw new Error('CHANNEL_POST_CREATE_FAILED');
    return post;
  }

  async publishPost(id: string, transport: ChannelTelegramTransport): Promise<ChannelPostRow> {
    if (this.publishingPostIds.has(id)) {
      throw new Error('POST_PUBLISH_IN_PROGRESS');
    }
    this.publishingPostIds.add(id);
    try {
      const db = getDb();
      const claimTime = new Date();
      const stalePublishingCutoff = new Date(claimTime.getTime() - 5 * 60 * 1000);
      // Atomically claim the post row as 'publishing' in PostgreSQL so concurrent
      // workers or double-clicks can never dispatch duplicate channel messages.
      // Also reclaim stale 'publishing' rows older than 5 minutes left behind by a crash.
      const [claimed] = await db
        .update(channelPosts)
        .set({ status: 'publishing', updatedAt: claimTime })
        .where(
          and(
            eq(channelPosts.id, id),
            sql`(${channelPosts.status} IN ('draft', 'scheduled', 'failed') OR (${channelPosts.status} = 'publishing' AND ${channelPosts.updatedAt} < ${stalePublishingCutoff}))`
          )
        )
        .returning();

      if (!claimed) {
        const [existing] = await db
          .select({ status: channelPosts.status })
          .from(channelPosts)
          .where(eq(channelPosts.id, id))
          .limit(1);
        if (!existing) throw new Error('CHANNEL_POST_NOT_FOUND');
        if (existing.status === 'published') throw new Error('POST_ALREADY_PUBLISHED');
        if (existing.status === 'deleted') throw new Error('POST_DELETED');
        if (existing.status === 'publishing') throw new Error('POST_PUBLISH_IN_PROGRESS');
        throw new Error('CHANNEL_POST_STATUS_CHANGED');
      }

      const channel = await this.getChannel(claimed.channelId);
      if (!channel) {
        await db
          .update(channelPosts)
          .set({ status: 'failed', lastError: 'CHANNEL_NOT_FOUND', updatedAt: new Date() })
          .where(and(eq(channelPosts.id, claimed.id), eq(channelPosts.status, 'publishing')));
        throw new Error('CHANNEL_NOT_FOUND');
      }

      let sent: { messageId: number };
      try {
        sent = await transport.sendPost({
          chatId: channel.chatId,
          text: claimed.text,
          parseMode: claimed.parseMode as BroadcastParseMode,
          mediaType: claimed.mediaType as BroadcastMediaType,
          mediaFileId: claimed.mediaFileId,
          buttons: parseRichButtons(claimed.buttonsJson),
          disableNotification: claimed.disableNotification,
          pinMessage: claimed.pinMessage,
        });
      } catch (err: unknown) {
        const errText = err instanceof Error ? err.message.slice(0, 500) : 'Publish failed';
        const failedAt = new Date();
        const [failed] = await db
          .update(channelPosts)
          .set({
            status: 'failed',
            lastError: errText,
            updatedAt: failedAt,
          })
          .where(and(eq(channelPosts.id, claimed.id), eq(channelPosts.status, 'publishing')))
          .returning();
        if (failed) return failed;
        throw err;
      }

      // Telegram send succeeded — persist 'published' outside the sendPost catch
      // block so a transient DB error never downgrades a live message to 'failed'.
      const publishedAt = new Date();
      const [updated] = await db
        .update(channelPosts)
        .set({
          status: 'published',
          publishedAt,
          telegramMessageId: sent.messageId,
          lastError: null,
          updatedAt: publishedAt,
        })
        .where(and(eq(channelPosts.id, claimed.id), eq(channelPosts.status, 'publishing')))
        .returning();
      return (
        updated ?? {
          ...claimed,
          status: 'published',
          publishedAt,
          telegramMessageId: sent.messageId,
          lastError: null,
          updatedAt: publishedAt,
        }
      );
    } finally {
      this.publishingPostIds.delete(id);
    }
  }

  async editPublishedPost(
    id: string,
    updates: { text: string; buttons?: RichBroadcastButton[][] | null },
    transport: ChannelTelegramTransport
  ): Promise<ChannelPostRow> {
    const db = getDb();
    const [post] = await db.select().from(channelPosts).where(eq(channelPosts.id, id)).limit(1);
    if (!post) throw new Error('CHANNEL_POST_NOT_FOUND');
    if (post.status === 'deleted') throw new Error('POST_DELETED');
    if (post.status === 'publishing') throw new Error('POST_PUBLISH_IN_PROGRESS');

    const cleanText = updates.text.trim();
    const parseMode = (post.parseMode as BroadcastParseMode) || 'HTML';
    const mediaType = (post.mediaType as BroadcastMediaType) || 'none';
    if (!cleanText || [...cleanText].length > 4_096) {
      throw new Error('INVALID_POST_TEXT');
    }
    if (mediaType !== 'none' && visiblePostTextLength(cleanText, parseMode) > 1_024) {
      throw new Error('INVALID_POST_CAPTION');
    }
    const buttonsJson =
      updates.buttons !== undefined ? serializeRichButtons(updates.buttons) : post.buttonsJson;

    if (post.status === 'published' && post.telegramMessageId) {
      const channel = await this.getChannel(post.channelId);
      if (!channel) throw new Error('CHANNEL_NOT_FOUND');
      try {
        await transport.editPost({
          chatId: channel.chatId,
          messageId: post.telegramMessageId,
          text: cleanText,
          parseMode,
          mediaType,
          buttons: parseRichButtons(buttonsJson),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message.toLowerCase() : '';
        if (!msg.includes('message is not modified')) {
          throw err;
        }
      }
    }

    const [updated] = await db
      .update(channelPosts)
      .set({
        text: cleanText,
        buttonsJson,
        updatedAt: new Date(),
      })
      .where(and(eq(channelPosts.id, post.id), eq(channelPosts.status, post.status)))
      .returning();
    if (!updated) throw new Error('CHANNEL_POST_STATUS_CHANGED');
    return updated;
  }

  async deletePost(
    id: string,
    options: { deleteFromTelegram: boolean; actorTelegramId: number },
    transport?: ChannelTelegramTransport
  ): Promise<boolean> {
    const db = getDb();
    const [post] = await db.select().from(channelPosts).where(eq(channelPosts.id, id)).limit(1);
    if (!post) return false;
    if (post.status === 'publishing') throw new Error('POST_PUBLISH_IN_PROGRESS');

    let telegramDeleted = false;
    if (
      options.deleteFromTelegram &&
      post.status === 'published' &&
      post.telegramMessageId &&
      transport
    ) {
      const channel = await this.getChannel(post.channelId);
      if (channel) {
        try {
          await transport.deletePost({ chatId: channel.chatId, messageId: post.telegramMessageId });
          telegramDeleted = true;
        } catch (err) {
          logger.warn(
            { err, postId: post.id, chatId: channel.chatId, messageId: post.telegramMessageId },
            'ChannelPostService: failed to delete message from Telegram channel'
          );
        }
      }
    }

    const [deleted] = await db
      .update(channelPosts)
      .set({ status: 'deleted', updatedAt: new Date() })
      .where(and(eq(channelPosts.id, post.id), eq(channelPosts.status, post.status)))
      .returning({ id: channelPosts.id });
    if (!deleted) throw new Error('CHANNEL_POST_STATUS_CHANGED');

    await db.insert(auditLogs).values({
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorTelegramId: options.actorTelegramId,
      action: 'admin_delete_channel_post',
      entityType: 'channel_post',
      entityId: post.id,
      metadata: JSON.stringify({
        deleteFromTelegram: options.deleteFromTelegram,
        telegramDeleted,
      }),
    });
    return true;
  }

  async processDueScheduledPosts(
    transport: ChannelTelegramTransport,
    signal?: AbortSignal
  ): Promise<number> {
    const now = new Date();
    const stalePublishingCutoff = new Date(now.getTime() - 5 * 60 * 1000);
    // Recover any posts stranded in 'publishing' after an abrupt worker crash.
    await getDb()
      .update(channelPosts)
      .set({
        status: 'failed',
        lastError: 'Publish timed out (recovered stale publishing state)',
        updatedAt: now,
      })
      .where(
        and(
          eq(channelPosts.status, 'publishing'),
          lte(channelPosts.updatedAt, stalePublishingCutoff)
        )
      )
      .catch((err) => {
        logger.warn({ err }, 'ChannelPostService: failed to recover stale publishing posts');
      });

    const due = await getDb()
      .select()
      .from(channelPosts)
      .where(and(eq(channelPosts.status, 'scheduled'), lte(channelPosts.scheduledAt, now)))
      .orderBy(asc(channelPosts.scheduledAt))
      .limit(10);

    let processed = 0;
    for (const post of due) {
      if (signal?.aborted) break;
      try {
        await this.publishPost(post.id, transport);
        processed += 1;
      } catch (err) {
        logger.warn(
          { err, postId: post.id },
          'ChannelPostService: failed to publish scheduled post'
        );
      }
    }
    return processed;
  }
}
