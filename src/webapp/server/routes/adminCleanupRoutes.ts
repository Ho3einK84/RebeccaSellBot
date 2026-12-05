import type { FastifyInstance } from 'fastify';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import type { CleanupService } from '../../../domain/services/CleanupService.js';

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
      const minDaysExpired =
        request.query.minDaysExpired !== undefined && request.query.minDaysExpired !== ''
          ? Number(request.query.minDaysExpired)
          : undefined;
      const excludeVipGroups =
        request.query.excludeVipGroups === '1' || request.query.excludeVipGroups === 'true';

      const result = await options.cleanupService.previewExpiredConfigs({
        statuses,
        minDaysExpired:
          typeof minDaysExpired === 'number' && Number.isFinite(minDaysExpired)
            ? minDaysExpired
            : undefined,
        panelId: request.query.panelId?.trim() || undefined,
        excludeVipGroups,
      });
      return reply.code(200).send(result);
    });

    // POST /api/admin/cleanup/expired-execute
    adminScope.post<{
      Body: { configIds?: string[]; verifyLivePanel?: boolean };
    }>('/api/admin/cleanup/expired-execute', async (request, reply) => {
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
      const result = await options.cleanupService.executeExpiredCleanup({
        configIds,
        verifyLivePanel: request.body?.verifyLivePanel !== false,
        actorTelegramId: actorId,
      });
      return reply.code(200).send(result);
    });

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

        await options.cleanupService.updateCleanupSettings(request.body ?? {}, actorId);
        return reply.code(200).send({ success: true });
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
        const issues = await options.cleanupService.listOrphans(status);
        return reply.code(200).send({ issues });
      }
    );

    // POST /api/admin/cleanup/orphans/scan
    adminScope.post('/api/admin/cleanup/orphans/scan', async (_request, reply) => {
      if (!options.cleanupService) {
        return reply
          .code(503)
          .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      try {
        const result = await options.cleanupService.scanOrphans();
        return reply.code(200).send(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Orphan scan failed';
        return reply.code(500).send({ error: msg, code: 'ORPHAN_SCAN_FAILED' });
      }
    });

    // POST /api/admin/cleanup/orphans/:id/resolve
    adminScope.post<{
      Params: { id: string };
      Body: { action?: 'bind' | 'ignore' | 'delete'; targetTelegramId?: number };
    }>('/api/admin/cleanup/orphans/:id/resolve', async (request, reply) => {
      if (!options.cleanupService) {
        return reply
          .code(503)
          .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

      const action = request.body?.action;
      if (action !== 'bind' && action !== 'ignore' && action !== 'delete') {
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
        const msg = err instanceof Error ? err.message : 'Failed to resolve orphan';
        const status = msg === 'ORPHAN_ISSUE_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: msg, code: msg });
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
        const msg = err instanceof Error ? err.message : 'Failed to resolve manual review intent';
        const status = msg === 'MANUAL_REVIEW_INTENT_NOT_FOUND' ? 404 : 400;
        return reply.code(status).send({ error: msg, code: msg });
      }
    });

    // POST /api/admin/cleanup/prune
    adminScope.post('/api/admin/cleanup/prune', async (request, reply) => {
      if (!options.cleanupService) {
        return reply
          .code(503)
          .send({ error: 'Cleanup service unavailable', code: 'SERVICE_UNAVAILABLE' });
      }
      const actorId = request.userSession?.telegramId;
      if (!actorId) return reply.code(401).send({ error: 'Unauthorized' });

      const result = await options.cleanupService.runManualDataPrune(actorId);
      return reply.code(200).send(result);
    });
  });
}
