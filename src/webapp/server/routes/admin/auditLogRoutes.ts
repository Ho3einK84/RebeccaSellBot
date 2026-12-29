import type { FastifyInstance } from 'fastify';
import { parseAuditCategory } from '../../../../domain/services/AuditActionCatalog.js';
import { clampPositiveInt, type AdminRoutesServices } from './shared.js';

function parseOptionalNonNegativeInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const cleaned = raw
    .trim()
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660));
  if (!/^\d+$/u.test(cleaned)) return undefined;
  const num = Number(cleaned);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

function parseOptionalDate(raw: string | undefined, endOfDay = false): Date | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/u.test(trimmed);
  const candidate = isDateOnly
    ? new Date(`${trimmed}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`)
    : new Date(trimmed);
  return Number.isNaN(candidate.getTime()) ? undefined : candidate;
}

export function registerAdminAuditLogRoutes(
  adminScope: FastifyInstance,
  services: AdminRoutesServices
): void {
  // GET /api/admin/audit-logs
  adminScope.get<{
    Querystring: {
      actorTelegramId?: string;
      targetTelegramId?: string;
      action?: string;
      category?: string;
      search?: string;
      from?: string;
      to?: string;
      page?: string;
      limit?: string;
    };
  }>('/api/admin/audit-logs', async (request, reply) => {
    if (typeof services.userService.listGlobalAuditLogs !== 'function') {
      return reply
        .code(503)
        .send({ error: 'Global audit log explorer unavailable', code: 'SERVICE_UNAVAILABLE' });
    }

    const q = request.query ?? {};
    const page = clampPositiveInt(q.page, 1, 100_000);
    const limit = clampPositiveInt(q.limit, 25, 50);
    const actorTelegramId = parseOptionalNonNegativeInt(q.actorTelegramId);
    const targetTelegramId = parseOptionalNonNegativeInt(q.targetTelegramId);
    const from = parseOptionalDate(q.from, false);
    const to = parseOptionalDate(q.to, true);
    const action = typeof q.action === 'string' && q.action.trim() ? q.action.trim() : undefined;
    const category = parseAuditCategory(q.category);
    const search =
      typeof q.search === 'string' && q.search.trim() ? q.search.trim().slice(0, 120) : undefined;

    const result = await services.userService.listGlobalAuditLogs({
      ...(actorTelegramId !== undefined ? { actorTelegramId } : {}),
      ...(targetTelegramId !== undefined && targetTelegramId > 0 ? { targetTelegramId } : {}),
      ...(action ? { action } : {}),
      ...(category ? { category } : {}),
      ...(search ? { search } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      page,
      limit,
    });

    const mapped = result.logs.map((row) => ({
      id: row.id,
      actorTelegramId: row.actorTelegramId,
      action: row.action,
      entityType: row.entityType,
      entityId: row.entityId,
      targetTelegramId: row.targetTelegramId ?? null,
      metadata: row.metadata ?? null,
      createdAt:
        row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      actorProfile: row.actorProfile ?? null,
      targetProfile: row.targetProfile ?? null,
      actorUsername: row.actorProfile?.username ?? null,
      actorFirstName: row.actorProfile?.firstName ?? null,
      targetUsername: row.targetProfile?.username ?? null,
      targetFirstName: row.targetProfile?.firstName ?? null,
    }));

    return reply.code(200).send({
      items: mapped,
      logs: mapped,
      total: result.total,
      page: result.page,
      limit,
      totalPages: result.totalPages,
      availableActions: result.availableActions,
      availableActors: result.availableActors,
    });
  });
}
