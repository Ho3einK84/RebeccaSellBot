import type { FastifyInstance } from 'fastify';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import type { CleanupService } from '../../../domain/services/CleanupService.js';
import { logger } from '../../../infra/logger.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface AdminCleanupRoutesOptions {
  cleanupService?: CleanupService;
  adminService?: Pick<AdminService, 'isAdmin'>;
}

export function registerAdminCleanupRoutes(
  app: FastifyInstance,
  options: AdminCleanupRoutesOptions
): void {
  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        options.adminService ? (id) => options.adminService!.isAdmin(id) : undefined
      )
    );

    // GET /api/admin/cleanup/expired-preview
    adminScope.get<{
      Querystring: {
        statuses?: string;
        minDaysExpired?: string;
        panelId?: string;
        excludeVipGroups?: string;
      };
    }>('/api/admin/cleanup/expired-preview', async (request, reply) => {
      if (!options.cleanupService) {
        return reply
          .code(503)
          .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const statuses = request.query.statuses
        ? request.query.statuses
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      let minDaysExpired: number | undefined;
      if (request.query.minDaysExpired !== undefined && request.query.minDaysExpired !== '') {
        const parsed = Number(request.query.minDaysExpired);
        if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 3650) {
          return reply.code(400).send({
            error: 'minDaysExpired must be an integer between 0 and 3650',
            code: 'INVALID_MIN_DAYS_EXPIRED',
          });
        }
        minDaysExpired = parsed;
      }
      const excludeVipGroups =
        request.query.excludeVipGroups === '1' || request.query.excludeVipGroups === 'true';

      const result = await options.cleanupService.previewExpiredConfigs({
        statuses,
        minDaysExpired,
        panelId: request.query.panelId?.trim() || undefined,
        excludeVipGroups,
      });
      return reply.code(200).send(result);
    });

    // POST /api/admin/cleanup/expired-execute
    adminScope.post<{
      Body: { configIds?: string[]; verifyLivePanel?: boolean };
    }>(
      '/api/admin/cleanup/expired-execute',
      { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

        const configIds = Array.isArray(request.body?.configIds)
          ? request.body.configIds.filter((id): id is string => typeof id === 'string')
          : [];
        if (configIds.length === 0) {
          return reply
            .code(400)
            .send({ error: 'No configs selected for cleanup', code: 'EMPTY_SELECTION' });
        }
        if (configIds.length > 500) {
          return reply
            .code(400)
            .send({ error: 'Too many configs selected (max 500)', code: 'SELECTION_TOO_LARGE' });
        }
        const result = await options.cleanupService.executeExpiredCleanup({
          configIds,
          verifyLivePanel: request.body?.verifyLivePanel !== false,
          actorTelegramId: actorId,
        });
        return reply.code(200).send(result);
      }
    );

    // PATCH /api/admin/cleanup/settings
    adminScope.patch<{ Body: Record<string, string> }>(
      '/api/admin/cleanup/settings',
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

        try {
          await options.cleanupService.updateCleanupSettings(request.body ?? {}, actorId);
          return reply.code(200).send({ success: true });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : '';
          if (msg.startsWith('INVALID_CLEANUP_SETTING')) {
            return reply.code(400).send({
              error: 'Invalid cleanup setting value',
              code: 'INVALID_CLEANUP_SETTING',
            });
          }
          logger.warn({ err, actorId }, 'Failed to update cleanup settings');
          return reply
            .code(500)
            .send({ error: 'Failed to update cleanup settings', code: 'SETTINGS_UPDATE_FAILED' });
        }
      }
    );

    // GET /api/admin/cleanup/orphans
    adminScope.get<{ Querystring: { status?: string } }>(
      '/api/admin/cleanup/orphans',
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const rawStatus = request.query.status;
        const status: 'open' | 'ignored' | 'resolved' =
          rawStatus === 'ignored' || rawStatus === 'resolved' ? rawStatus : 'open';
        const [issues, summary] = await Promise.all([
          options.cleanupService.listOrphans(status),
          options.cleanupService.getOrphanSummary(),
        ]);
        return reply.code(200).send({ issues, summary });
      }
    );

    // GET /api/admin/cleanup/orphans/:id/snapshot
    adminScope.get<{ Params: { id: string } }>(
      '/api/admin/cleanup/orphans/:id/snapshot',
      { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        if (!UUID_RE.test(request.params.id)) {
          return reply.code(400).send({ error: 'Invalid orphan issue ID', code: 'INVALID_ID' });
        }
        try {
          const result = await options.cleanupService.getOrphanSnapshot(request.params.id);
          return reply.code(200).send(result);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : '';
          if (msg === 'ORPHAN_ISSUE_NOT_FOUND') {
            return reply.code(404).send({ error: 'Orphan issue not found', code: msg });
          }
          logger.warn({ err, issueId: request.params.id }, 'Failed to fetch orphan snapshot');
          return reply
            .code(500)
            .send({ error: 'Failed to inspect remote panel config', code: 'SNAPSHOT_FAILED' });
        }
      }
    );

    // POST /api/admin/cleanup/orphans/scan
    adminScope.post(
      '/api/admin/cleanup/orphans/scan',
      { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
      async (_request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        try {
          const result = await options.cleanupService.scanOrphans();
          return reply.code(200).send(result);
        } catch (err: unknown) {
          logger.error({ err }, 'Admin orphan scan failed');
          return reply.code(500).send({ error: 'Orphan scan failed', code: 'ORPHAN_SCAN_FAILED' });
        }
      }
    );

    // POST /api/admin/cleanup/orphans/baseline
    adminScope.post(
      '/api/admin/cleanup/orphans/baseline',
      { config: { rateLimit: { max: 3, timeWindow: '1 minute' } } },
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });
        try {
          const result = await options.cleanupService.establishOrphanBaseline(actorId);
          return reply.code(200).send(result);
        } catch (err: unknown) {
          logger.error({ err, actorId }, 'Admin orphan baseline establishment failed');
          return reply
            .code(500)
            .send({ error: 'Failed to establish orphan baseline', code: 'BASELINE_FAILED' });
        }
      }
    );

    // POST /api/admin/cleanup/orphans/clean-local-missing
    adminScope.post(
      '/api/admin/cleanup/orphans/clean-local-missing',
      { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });
        try {
          const result = await options.cleanupService.cleanAllLocalMissingOrphans(actorId);
          return reply.code(200).send(result);
        } catch (err: unknown) {
          logger.error({ err, actorId }, 'Admin clean local-missing orphans failed');
          return reply.code(500).send({
            error: 'Failed to clean local-missing orphans',
            code: 'CLEAN_LOCAL_MISSING_FAILED',
          });
        }
      }
    );

    // POST /api/admin/cleanup/orphans/bulk-resolve
    adminScope.post<{
      Body: { ids?: string[]; action?: 'ignore' | 'reopen' | 'delete' };
    }>(
      '/api/admin/cleanup/orphans/bulk-resolve',
      { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

        const action = request.body?.action;
        if (action !== 'ignore' && action !== 'reopen' && action !== 'delete') {
          return reply.code(400).send({ error: 'Invalid bulk action', code: 'INVALID_ACTION' });
        }
        const ids = Array.isArray(request.body?.ids)
          ? request.body.ids.filter(
              (id): id is string => typeof id === 'string' && UUID_RE.test(id)
            )
          : [];
        if (ids.length === 0) {
          return reply
            .code(400)
            .send({ error: 'No valid orphan IDs selected', code: 'EMPTY_SELECTION' });
        }
        if (ids.length > 500) {
          return reply
            .code(400)
            .send({ error: 'Too many orphan IDs selected (max 500)', code: 'SELECTION_TOO_LARGE' });
        }
        try {
          const result = await options.cleanupService.bulkResolveOrphans({
            issueIds: ids,
            action,
            actorTelegramId: actorId,
          });
          return reply.code(200).send(result);
        } catch (err: unknown) {
          logger.error({ err, actorId, action }, 'Bulk orphan resolve failed');
          return reply
            .code(500)
            .send({ error: 'Bulk orphan action failed', code: 'ORPHAN_BULK_FAILED' });
        }
      }
    );

    // POST /api/admin/cleanup/orphans/:id/resolve
    adminScope.post<{
      Params: { id: string };
      Body: { action?: 'bind' | 'ignore' | 'reopen' | 'delete'; targetTelegramId?: number };
    }>('/api/admin/cleanup/orphans/:id/resolve', async (request, reply) => {
      if (!options.cleanupService) {
        return reply
          .code(503)
          .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

      if (!UUID_RE.test(request.params.id)) {
        return reply.code(400).send({ error: 'Invalid orphan issue ID', code: 'INVALID_ID' });
      }

      const action = request.body?.action;
      if (action !== 'bind' && action !== 'ignore' && action !== 'reopen' && action !== 'delete') {
        return reply.code(400).send({ error: 'Invalid action', code: 'INVALID_ACTION' });
      }
      try {
        await options.cleanupService.resolveOrphan({
          issueId: request.params.id,
          action,
          targetTelegramId: request.body?.targetTelegramId,
          actorTelegramId: actorId,
        });
        return reply.code(200).send({ success: true });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'ORPHAN_ISSUE_NOT_FOUND' || msg === 'ORPHAN_TARGET_NOT_FOUND') {
          return reply.code(404).send({ error: msg, code: msg });
        }
        if (
          msg === 'ORPHAN_ISSUE_ALREADY_RESOLVED' ||
          msg === 'CONFIG_ALREADY_BOUND' ||
          msg === 'ORPHAN_ALREADY_BOUND' ||
          msg === 'CONFIG_INCARNATION_MISMATCH' ||
          msg === 'ORPHAN_REMOTE_CHANGED' ||
          msg === 'ORPHAN_REMOTE_DELETED' ||
          msg === 'ORPHAN_REMOTE_REAPPEARED'
        ) {
          return reply.code(409).send({ error: msg, code: msg });
        }
        if (
          msg === 'TARGET_TELEGRAM_ID_REQUIRED' ||
          msg === 'ORPHAN_ACTION_NOT_APPLICABLE' ||
          msg === 'ORPHAN_ISSUE_NOT_OPEN' ||
          msg === 'ORPHAN_ISSUE_NOT_IGNORED' ||
          msg === 'ORPHAN_TARGET_BANNED'
        ) {
          return reply.code(400).send({ error: msg, code: msg });
        }
        logger.warn({ err, issueId: request.params.id, action }, 'Failed to resolve orphan issue');
        return reply
          .code(500)
          .send({ error: 'Failed to resolve orphan issue', code: 'ORPHAN_RESOLVE_FAILED' });
      }
    });

    // GET /api/admin/cleanup/manual-review
    adminScope.get('/api/admin/cleanup/manual-review', async (_request, reply) => {
      if (!options.cleanupService) {
        return reply
          .code(503)
          .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const intents = await options.cleanupService.listManualReview();
      return reply.code(200).send({ intents });
    });

    // POST /api/admin/cleanup/manual-review/:intentId/resolve
    adminScope.post<{
      Params: { intentId: string };
      Body: { resolution?: 'complete' | 'refund_release'; note?: string };
    }>('/api/admin/cleanup/manual-review/:intentId/resolve', async (request, reply) => {
      if (!options.cleanupService) {
        return reply
          .code(503)
          .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

      const resolution = request.body?.resolution;
      if (resolution !== 'complete' && resolution !== 'refund_release') {
        return reply.code(400).send({ error: 'Invalid resolution', code: 'INVALID_RESOLUTION' });
      }
      try {
        const result = await options.cleanupService.resolveManualReview({
          intentId: request.params.intentId,
          resolution,
          note: request.body?.note,
          actorTelegramId: actorId,
        });
        return reply.code(200).send({ success: true, result });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'INTENT_NOT_FOUND' || msg === 'MANUAL_REVIEW_INTENT_NOT_FOUND') {
          return reply.code(404).send({ error: 'Intent not found', code: 'INTENT_NOT_FOUND' });
        }
        if (
          msg === 'INTENT_NOT_IN_MANUAL_REVIEW' ||
          msg === 'CONFIG_BINDING_CONFLICT' ||
          msg === 'RESERVATION_INVARIANT_VIOLATION'
        ) {
          return reply.code(409).send({ error: msg, code: msg });
        }
        if (msg === 'REMOTE_PANEL_VERIFICATION_FAILED') {
          return reply.code(502).send({
            error: 'Remote panel verification failed; cannot verify service creation',
            code: msg,
          });
        }
        logger.warn({ err, intentId: request.params.intentId }, 'Manual review resolution failed');
        return reply
          .code(400)
          .send({ error: 'Failed to resolve manual review intent', code: 'MANUAL_REVIEW_FAILED' });
      }
    });

    // POST /api/admin/cleanup/prune
    adminScope.post(
      '/api/admin/cleanup/prune',
      { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
      async (request, reply) => {
        if (!options.cleanupService) {
          return reply
            .code(503)
            .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const actorId = request.userSession?.telegramId;
        if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

        try {
          const result = await options.cleanupService.runManualDataPrune(actorId);
          return reply.code(200).send(result);
        } catch (err: unknown) {
          if (err instanceof Error && err.message === 'DATA_PRUNING_ALREADY_RUNNING') {
            return reply.code(409).send({
              error: 'Data pruning is already running',
              code: 'DATA_PRUNING_ALREADY_RUNNING',
            });
          }
          logger.error({ err, actorId }, 'Manual data prune failed');
          return reply
            .code(500)
            .send({ error: 'Data pruning failed', code: 'DATA_PRUNING_FAILED' });
        }
      }
    );
  });
}
