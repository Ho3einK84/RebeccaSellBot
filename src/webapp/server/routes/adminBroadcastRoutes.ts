import type { FastifyInstance } from 'fastify';
import type { Api } from 'grammy';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import {
  BROADCAST_AUDIENCES,
  serializeRichButtons,
  type BroadcastAudience,
  type BroadcastMediaType,
  type BroadcastParseMode,
  type BroadcastService,
  type RichBroadcastButton,
} from '../../../domain/services/BroadcastService.js';
import { deliverRichTelegramMessage } from '../../../jobs/broadcast.js';
import { validateTelegramHtml } from '../../../telegram/richHtml.js';

export interface AdminBroadcastRoutesOptions {
  broadcastService?: BroadcastService;
  adminService?: Pick<AdminService, 'isAdmin'>;
  botApi?: Api;
  resolveWebAppUrl?: () => string | undefined;
}

function isValidAudience(value: unknown): value is BroadcastAudience {
  return typeof value === 'string' && (BROADCAST_AUDIENCES as readonly string[]).includes(value);
}

function normalizeParseMode(value: unknown): BroadcastParseMode {
  if (value === 'Markdown' || value === 'plain' || value === 'HTML') return value;
  return 'HTML';
}

function normalizeMediaType(value: unknown): BroadcastMediaType {
  if (value === 'photo' || value === 'video' || value === 'none') return value;
  return 'none';
}

function normalizeLocaleFilter(value: unknown): 'fa' | 'en' | null {
  if (value === 'fa' || value === 'en') return value;
  return null;
}

export function registerAdminBroadcastRoutes(
  app: FastifyInstance,
  options: AdminBroadcastRoutesOptions
): void {
  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        options.adminService ? (id) => options.adminService!.isAdmin(id) : undefined
      )
    );

    // GET /api/admin/broadcasts
    adminScope.get('/api/admin/broadcasts', async (_request, reply) => {
      if (!options.broadcastService) {
        return reply
          .code(503)
          .send({ error: 'Broadcast service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const page = await options.broadcastService.listRecentJobs(1, 20);
      return reply.code(200).send({ jobs: page.items });
    });

    // POST /api/admin/broadcasts/preview-audience
    adminScope.post<{
      Body: {
        audience?: string;
        groupId?: string | null;
        panelId?: string | null;
        localeFilter?: string | null;
      };
    }>('/api/admin/broadcasts/preview-audience', async (request, reply) => {
      if (!options.broadcastService) {
        return reply
          .code(503)
          .send({ error: 'Broadcast service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const body = request.body ?? {};
      if (!isValidAudience(body.audience)) {
        return reply
          .code(400)
          .send({ error: 'Invalid broadcast audience', code: 'INVALID_AUDIENCE' });
      }
      const count = await options.broadcastService.countAudience(body.audience, {
        groupId:
          typeof body.groupId === 'string' && body.groupId.trim() ? body.groupId.trim() : null,
        panelId:
          typeof body.panelId === 'string' && body.panelId.trim() ? body.panelId.trim() : null,
        localeFilter: normalizeLocaleFilter(body.localeFilter),
      });
      return reply.code(200).send({ count });
    });

    // POST /api/admin/broadcasts/test
    adminScope.post<{
      Body: {
        message?: string;
        parseMode?: string;
        mediaType?: string;
        mediaFileId?: string | null;
        buttons?: RichBroadcastButton[][];
      };
    }>('/api/admin/broadcasts/test', async (request, reply) => {
      if (!options.botApi) {
        return reply
          .code(503)
          .send({ error: 'Telegram Bot API unavailable', code: 'BOT_API_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      const body = request.body ?? {};
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message || [...message].length > 4_000) {
        return reply
          .code(400)
          .send({ error: 'Invalid broadcast message', code: 'INVALID_MESSAGE' });
      }
      const parseMode = normalizeParseMode(body.parseMode);
      if (parseMode === 'HTML' && !validateTelegramHtml(message).valid) {
        return reply
          .code(400)
          .send({ error: 'Malformed Telegram HTML tags in message', code: 'INVALID_HTML' });
      }
      const mediaType = normalizeMediaType(body.mediaType);
      const mediaFileId =
        mediaType !== 'none' && typeof body.mediaFileId === 'string' && body.mediaFileId.trim()
          ? body.mediaFileId.trim()
          : null;
      const buttonsJson = serializeRichButtons(body.buttons);

      try {
        await deliverRichTelegramMessage(
          options.botApi,
          actorId,
          {
            message,
            parseMode,
            mediaType: mediaFileId ? mediaType : 'none',
            mediaFileId,
            buttonsJson,
          },
          { webAppUrl: options.resolveWebAppUrl?.() }
        );
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to deliver test broadcast';
        return reply.code(400).send({ error: msg, code: 'TEST_DELIVERY_FAILED' });
      }
    });

    // POST /api/admin/broadcasts
    adminScope.post<{
      Body: {
        audience?: string;
        groupId?: string | null;
        panelId?: string | null;
        localeFilter?: string | null;
        message?: string;
        parseMode?: string;
        mediaType?: string;
        mediaFileId?: string | null;
        buttons?: RichBroadcastButton[][];
        disableNotification?: boolean;
        pinMessage?: boolean;
        scheduledAt?: string | null;
      };
    }>('/api/admin/broadcasts', async (request, reply) => {
      if (!options.broadcastService) {
        return reply
          .code(503)
          .send({ error: 'Broadcast service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      const body = request.body ?? {};
      if (!isValidAudience(body.audience)) {
        return reply
          .code(400)
          .send({ error: 'Invalid broadcast audience', code: 'INVALID_AUDIENCE' });
      }
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message || [...message].length > 4_000) {
        return reply
          .code(400)
          .send({ error: 'Invalid broadcast message', code: 'INVALID_MESSAGE' });
      }
      const parseMode = normalizeParseMode(body.parseMode);
      if (parseMode === 'HTML' && !validateTelegramHtml(message).valid) {
        return reply
          .code(400)
          .send({ error: 'Malformed Telegram HTML tags in message', code: 'INVALID_HTML' });
      }

      let scheduledAt: Date | null = null;
      if (typeof body.scheduledAt === 'string' && body.scheduledAt.trim()) {
        const parsed = new Date(body.scheduledAt.trim());
        if (Number.isNaN(parsed.getTime())) {
          return reply
            .code(400)
            .send({ error: 'Invalid scheduledAt timestamp', code: 'INVALID_SCHEDULED_AT' });
        }
        scheduledAt = parsed;
      }

      try {
        const job = await options.broadcastService.createJob({
          actorTelegramId: actorId,
          audience: body.audience,
          groupId:
            typeof body.groupId === 'string' && body.groupId.trim() ? body.groupId.trim() : null,
          panelId:
            typeof body.panelId === 'string' && body.panelId.trim() ? body.panelId.trim() : null,
          localeFilter: normalizeLocaleFilter(body.localeFilter),
          message,
          parseMode,
          mediaType: normalizeMediaType(body.mediaType),
          mediaFileId: typeof body.mediaFileId === 'string' ? body.mediaFileId : null,
          buttons: Array.isArray(body.buttons) ? body.buttons : null,
          disableNotification: Boolean(body.disableNotification),
          pinMessage: Boolean(body.pinMessage),
          scheduledAt,
        });
        return reply.code(201).send({ job });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to create broadcast';
        return reply.code(400).send({ error: msg, code: 'BROADCAST_CREATE_FAILED' });
      }
    });

    // POST /api/admin/broadcasts/:id/cancel
    adminScope.post<{ Params: { id: string } }>(
      '/api/admin/broadcasts/:id/cancel',
      async (request, reply) => {
        if (!options.broadcastService) {
          return reply
            .code(503)
            .send({ error: 'Broadcast service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
        const ok = await options.broadcastService.requestCancel(request.params.id, actorId);
        return reply.code(200).send({ success: ok });
      }
    );
  });
}
