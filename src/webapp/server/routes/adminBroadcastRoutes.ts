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
import { logger } from '../../../infra/logger.js';
import { stripTelegramHtmlTags, validateTelegramHtml } from '../../../telegram/richHtml.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function visibleLength(text: string, parseMode: BroadcastParseMode): number {
  return parseMode === 'HTML' ? [...stripTelegramHtmlTags(text)].length : [...text].length;
}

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
    adminScope.get<{ Querystring: { page?: string; limit?: string } }>(
      '/api/admin/broadcasts',
      async (request, reply) => {
        if (!options.broadcastService) {
          return reply
            .code(503)
            .send({ error: 'Broadcast service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const rawPage = Number(request.query?.page);
        const rawLimit = Number(request.query?.limit);
        const pageNum = Number.isSafeInteger(rawPage) && rawPage >= 1 ? Math.min(rawPage, 1000) : 1;
        const limitNum =
          Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 50) : 20;
        const page = await options.broadcastService.listRecentJobs(pageNum, limitNum);
        return reply.code(200).send({
          jobs: page.items,
          total: page.total,
          page: page.page,
          totalPages: page.totalPages,
        });
      }
    );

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
    }>(
      '/api/admin/broadcasts/test',
      { config: { rateLimit: { max: 15, timeWindow: '1 minute' } } },
      async (request, reply) => {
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
        if (mediaType !== 'none' && !mediaFileId) {
          return reply
            .code(400)
            .send({ error: 'Media file_id or URL is required', code: 'MISSING_MEDIA_FILE_ID' });
        }
        if (mediaType !== 'none' && visibleLength(message, parseMode) > 1_024) {
          return reply.code(400).send({
            error: 'Media caption cannot exceed 1,024 characters',
            code: 'INVALID_BROADCAST_CAPTION',
          });
        }
        const buttonsJson = serializeRichButtons(Array.isArray(body.buttons) ? body.buttons : null);

        try {
          await deliverRichTelegramMessage(
            options.botApi,
            actorId,
            {
              message,
              parseMode,
              mediaType,
              mediaFileId,
              buttonsJson,
            },
            { webAppUrl: options.resolveWebAppUrl?.() }
          );
          return reply.code(200).send({ success: true });
        } catch (err: unknown) {
          logger.warn({ err, actorId }, 'Failed to deliver test broadcast');
          const msg = err instanceof Error ? err.message : 'Failed to deliver test broadcast';
          return reply.code(400).send({ error: msg, code: 'TEST_DELIVERY_FAILED' });
        }
      }
    );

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
        idempotencyKey?: string | null;
      };
    }>(
      '/api/admin/broadcasts',
      { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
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
        const mediaType = normalizeMediaType(body.mediaType);
        const mediaFileId =
          mediaType !== 'none' && typeof body.mediaFileId === 'string' && body.mediaFileId.trim()
            ? body.mediaFileId.trim()
            : null;
        if (mediaType !== 'none' && !mediaFileId) {
          return reply
            .code(400)
            .send({ error: 'Media file_id or URL is required', code: 'MISSING_MEDIA_FILE_ID' });
        }
        if (mediaType !== 'none' && visibleLength(message, parseMode) > 1_024) {
          return reply.code(400).send({
            error: 'Media caption cannot exceed 1,024 characters',
            code: 'INVALID_BROADCAST_CAPTION',
          });
        }

        let scheduledAt: Date | null = null;
        if (typeof body.scheduledAt === 'string' && body.scheduledAt.trim()) {
          const parsed = new Date(body.scheduledAt.trim());
          if (Number.isNaN(parsed.getTime())) {
            return reply
              .code(400)
              .send({ error: 'Invalid scheduledAt timestamp', code: 'INVALID_SCHEDULED_AT' });
          }
          if (parsed.getTime() <= Date.now()) {
            return reply.code(400).send({
              error: 'Scheduled time must be in the future',
              code: 'SCHEDULED_AT_IN_PAST',
            });
          }
          scheduledAt = parsed;
        }

        const headerIdempotency =
          typeof request.headers['idempotency-key'] === 'string'
            ? request.headers['idempotency-key'].trim()
            : '';
        const idempotencyKey =
          typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
            ? body.idempotencyKey.trim().slice(0, 128)
            : headerIdempotency
              ? headerIdempotency.slice(0, 128)
              : undefined;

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
            mediaType,
            mediaFileId,
            buttons: Array.isArray(body.buttons) ? body.buttons : null,
            disableNotification: Boolean(body.disableNotification),
            pinMessage: Boolean(body.pinMessage),
            scheduledAt,
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });
          return reply.code(201).send({ job });
        } catch (err: unknown) {
          const rawCode = err instanceof Error ? err.message : '';
          const knownCodes = new Set([
            'INVALID_BROADCAST_MESSAGE',
            'INVALID_BROADCAST_CAPTION',
            'MISSING_MEDIA_FILE_ID',
            'BROADCAST_AUDIENCE_EMPTY',
          ]);
          if (knownCodes.has(rawCode)) {
            return reply.code(400).send({ error: rawCode, code: rawCode });
          }
          logger.warn({ err, actorId }, 'Failed to create broadcast job');
          return reply
            .code(400)
            .send({ error: 'Failed to create broadcast job', code: 'BROADCAST_CREATE_FAILED' });
        }
      }
    );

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
        if (!UUID_RE.test(request.params.id)) {
          return reply.code(400).send({ error: 'Invalid broadcast ID', code: 'INVALID_ID' });
        }
        const ok = await options.broadcastService.requestCancel(request.params.id, actorId);
        if (!ok) {
          return reply.code(409).send({
            error: 'Broadcast cannot be cancelled (not found or already finished)',
            code: 'BROADCAST_NOT_CANCELLABLE',
          });
        }
        return reply.code(200).send({ success: true });
      }
    );
  });
}
