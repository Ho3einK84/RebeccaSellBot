import type { FastifyInstance } from 'fastify';
import type { Api } from 'grammy';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import type { ChannelPostService } from '../../../domain/services/ChannelPostService.js';
import type { ForcedJoinService } from '../../../domain/services/ForcedJoinService.js';
import type {
  BroadcastMediaType,
  BroadcastParseMode,
  RichBroadcastButton,
} from '../../../domain/services/BroadcastService.js';
import { createChannelTelegramTransport } from '../../../jobs/channelPosts.js';
import { validateTelegramHtml } from '../../../telegram/richHtml.js';

export interface AdminChannelRoutesOptions {
  channelPostService?: ChannelPostService;
  forcedJoinService?: ForcedJoinService;
  adminService?: Pick<AdminService, 'isAdmin'>;
  botApi?: Api;
  resolveWebAppUrl?: () => string | undefined;
}

function normalizeParseMode(value: unknown): BroadcastParseMode {
  if (value === 'Markdown' || value === 'plain' || value === 'HTML') return value;
  return 'HTML';
}

function normalizeMediaType(value: unknown): BroadcastMediaType {
  if (value === 'photo' || value === 'video' || value === 'none') return value;
  return 'none';
}

export function registerAdminChannelRoutes(
  app: FastifyInstance,
  options: AdminChannelRoutesOptions
): void {
  const buildTransport = () =>
    options.botApi
      ? createChannelTelegramTransport(options.botApi, {
          webAppUrl: options.resolveWebAppUrl?.(),
        })
      : undefined;

  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        options.adminService ? (id) => options.adminService!.isAdmin(id) : undefined
      )
    );

    // GET /api/admin/channels
    adminScope.get('/api/admin/channels', async (_request, reply) => {
      if (!options.channelPostService) {
        return reply
          .code(503)
          .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const channels = await options.channelPostService.listChannels();
      return reply.code(200).send({ channels });
    });

    // POST /api/admin/channels
    adminScope.post<{
      Body: { chatId?: string; title?: string; inviteLink?: string };
    }>('/api/admin/channels', async (request, reply) => {
      if (!options.channelPostService) {
        return reply
          .code(503)
          .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

      const body = request.body ?? {};
      const rawChatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      if (!rawChatId) {
        return reply
          .code(400)
          .send({ error: 'chatId is required', code: 'INVALID_CHANNEL_CHAT_ID' });
      }

      let resolvedTitle = body.title?.trim() || undefined;
      let resolvedUsername: string | null | undefined;
      let resolvedInvite = body.inviteLink?.trim() || undefined;
      let canPost: boolean | undefined;

      const transport = buildTransport();
      if (transport) {
        try {
          const info = await transport.getChatInfo(rawChatId);
          resolvedTitle = resolvedTitle || info.title;
          resolvedUsername = info.username ?? null;
          resolvedInvite = resolvedInvite || info.inviteLink || undefined;
          canPost = info.canPost;
        } catch {
          // Allow saving channel even before bot is granted admin rights
        }
      }

      try {
        const channel = await options.channelPostService.upsertChannel({
          chatId: rawChatId,
          title: resolvedTitle,
          username: resolvedUsername,
          inviteLink: resolvedInvite ?? null,
          canPost,
          actorTelegramId: actorId,
        });
        return reply.code(201).send({ channel });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to save channel';
        return reply.code(400).send({ error: msg, code: 'CHANNEL_SAVE_FAILED' });
      }
    });

    // POST /api/admin/channels/import-forced-join
    adminScope.post('/api/admin/channels/import-forced-join', async (request, reply) => {
      if (!options.channelPostService || !options.forcedJoinService) {
        return reply.code(503).send({
          error: 'Channel or Forced Join service unavailable',
          code: 'SERVICE_UNAVAILABLE',
        });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

      const result = await options.channelPostService.importFromForcedJoin(
        options.forcedJoinService,
        actorId
      );
      return reply.code(200).send(result);
    });

    // POST /api/admin/channels/:id/test
    adminScope.post<{ Params: { id: string } }>(
      '/api/admin/channels/:id/test',
      async (request, reply) => {
        if (!options.channelPostService) {
          return reply
            .code(503)
            .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const transport = buildTransport();
        if (!transport) {
          return reply
            .code(503)
            .send({ error: 'Telegram Bot API unavailable', code: 'BOT_API_UNAVAILABLE' });
        }
        try {
          const result = await options.channelPostService.testChannel(request.params.id, transport);
          return reply.code(200).send(result);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Channel test failed';
          const status = msg === 'CHANNEL_NOT_FOUND' ? 404 : 400;
          return reply.code(status).send({ error: msg, code: msg });
        }
      }
    );

    // DELETE /api/admin/channels/:id
    adminScope.delete<{ Params: { id: string } }>(
      '/api/admin/channels/:id',
      async (request, reply) => {
        if (!options.channelPostService) {
          return reply
            .code(503)
            .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });
        const deleted = await options.channelPostService.deleteChannel(request.params.id, actorId);
        return reply.code(200).send({ success: deleted });
      }
    );

    // GET /api/admin/channel-posts
    adminScope.get<{ Querystring: { channelId?: string } }>(
      '/api/admin/channel-posts',
      async (request, reply) => {
        if (!options.channelPostService) {
          return reply
            .code(503)
            .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const posts = await options.channelPostService.listPosts(request.query.channelId, 80);
        return reply.code(200).send({ posts });
      }
    );

    // POST /api/admin/channel-posts
    adminScope.post<{
      Body: {
        channelId?: string;
        title?: string;
        text?: string;
        parseMode?: string;
        mediaType?: string;
        mediaFileId?: string | null;
        buttons?: RichBroadcastButton[][];
        disableNotification?: boolean;
        pinMessage?: boolean;
        publishNow?: boolean;
        scheduledAt?: string | null;
      };
    }>('/api/admin/channel-posts', async (request, reply) => {
      if (!options.channelPostService) {
        return reply
          .code(503)
          .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

      const body = request.body ?? {};
      const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!channelId || !text) {
        return reply
          .code(400)
          .send({ error: 'channelId and text are required', code: 'INVALID_POST_INPUT' });
      }

      const parseMode = normalizeParseMode(body.parseMode);
      if (parseMode === 'HTML' && !validateTelegramHtml(text).valid) {
        return reply
          .code(400)
          .send({ error: 'Malformed Telegram HTML tags', code: 'INVALID_HTML' });
      }

      let scheduledAt: Date | null = null;
      if (!body.publishNow && typeof body.scheduledAt === 'string' && body.scheduledAt.trim()) {
        const parsed = new Date(body.scheduledAt.trim());
        if (Number.isNaN(parsed.getTime())) {
          return reply
            .code(400)
            .send({ error: 'Invalid scheduledAt timestamp', code: 'INVALID_SCHEDULED_AT' });
        }
        scheduledAt = parsed;
      }

      try {
        let post = await options.channelPostService.createPost({
          channelId,
          actorTelegramId: actorId,
          title: body.title ?? null,
          text,
          parseMode,
          mediaType: normalizeMediaType(body.mediaType),
          mediaFileId: typeof body.mediaFileId === 'string' ? body.mediaFileId : null,
          buttons: Array.isArray(body.buttons) ? body.buttons : null,
          disableNotification: Boolean(body.disableNotification),
          pinMessage: Boolean(body.pinMessage),
          scheduledAt,
        });

        if (body.publishNow) {
          const transport = buildTransport();
          if (!transport) {
            return reply
              .code(503)
              .send({ error: 'Telegram Bot API unavailable', code: 'BOT_API_UNAVAILABLE' });
          }
          post = await options.channelPostService.publishPost(post.id, transport);
        }

        return reply.code(201).send({ post });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to create post';
        const status = msg === 'CHANNEL_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: msg, code: msg });
      }
    });

    // POST /api/admin/channel-posts/:id/publish
    adminScope.post<{ Params: { id: string } }>(
      '/api/admin/channel-posts/:id/publish',
      async (request, reply) => {
        if (!options.channelPostService) {
          return reply
            .code(503)
            .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const transport = buildTransport();
        if (!transport) {
          return reply
            .code(503)
            .send({ error: 'Telegram Bot API unavailable', code: 'BOT_API_UNAVAILABLE' });
        }
        try {
          const post = await options.channelPostService.publishPost(request.params.id, transport);
          return reply.code(200).send({ post });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Publish failed';
          const status =
            msg === 'CHANNEL_POST_NOT_FOUND' || msg === 'CHANNEL_NOT_FOUND' ? 404 : 400;
          return reply.code(status).send({ error: msg, code: msg });
        }
      }
    );

    // PATCH /api/admin/channel-posts/:id
    adminScope.patch<{
      Params: { id: string };
      Body: { text?: string; buttons?: RichBroadcastButton[][] };
    }>('/api/admin/channel-posts/:id', async (request, reply) => {
      if (!options.channelPostService) {
        return reply
          .code(503)
          .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const transport = buildTransport();
      if (!transport) {
        return reply
          .code(503)
          .send({ error: 'Telegram Bot API unavailable', code: 'BOT_API_UNAVAILABLE' });
      }
      const text = typeof request.body?.text === 'string' ? request.body.text.trim() : '';
      if (!text) {
        return reply.code(400).send({ error: 'text is required', code: 'INVALID_POST_TEXT' });
      }
      try {
        const post = await options.channelPostService.editPublishedPost(
          request.params.id,
          { text, buttons: request.body?.buttons },
          transport
        );
        return reply.code(200).send({ post });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Edit failed';
        const status = msg === 'CHANNEL_POST_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: msg, code: msg });
      }
    });

    // DELETE /api/admin/channel-posts/:id
    adminScope.delete<{
      Params: { id: string };
      Querystring: { deleteFromTelegram?: string };
    }>('/api/admin/channel-posts/:id', async (request, reply) => {
      if (!options.channelPostService) {
        return reply
          .code(503)
          .send({ error: 'Channel service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });
      const deleteFromTelegram = request.query.deleteFromTelegram !== '0';
      const deleted = await options.channelPostService.deletePost(
        request.params.id,
        { deleteFromTelegram, actorTelegramId: actorId },
        buildTransport()
      );
      return reply.code(200).send({ success: deleted });
    });
  });
}
