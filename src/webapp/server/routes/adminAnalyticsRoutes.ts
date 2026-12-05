import type { FastifyInstance } from 'fastify';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import type {
  AnalyticsRange,
  AnalyticsService,
} from '../../../domain/services/AnalyticsService.js';

export interface AdminAnalyticsRoutesOptions {
  analyticsService?: AnalyticsService;
  adminService?: Pick<AdminService, 'isAdmin'>;
}

function normalizeRange(raw: unknown): AnalyticsRange {
  if (raw === '7d' || raw === '30d' || raw === '90d') return raw;
  return '30d';
}

export function registerAdminAnalyticsRoutes(
  app: FastifyInstance,
  options: AdminAnalyticsRoutesOptions
): void {
  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        options.adminService ? (id) => options.adminService!.isAdmin(id) : undefined
      )
    );

    // GET /api/admin/analytics?range=7d|30d|90d
    adminScope.get<{ Querystring: { range?: string } }>(
      '/api/admin/analytics',
      { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
      async (request, reply) => {
        if (!options.analyticsService) {
          return reply
            .code(503)
            .send({ error: 'Analytics service unavailable', code: 'SERVICE_UNAVAILABLE' });
        }
        const range = normalizeRange(request.query.range);
        const report = await options.analyticsService.getReport(range);
        return reply.code(200).send(report);
      }
    );
  });
}
