import type { FastifyInstance } from 'fastify';
import { adminGuardWithCheck } from '../middleware/adminGuard.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import {
  CATALOG_DISCOUNT_SCOPES,
  CATALOG_DISCOUNT_TYPES,
  type CatalogDiscountRow,
  type CatalogDiscountScope,
  type CatalogDiscountService,
  type CatalogDiscountType,
} from '../../../domain/services/CatalogDiscountService.js';
import type { PackageCategoryService } from '../../../domain/services/PackageCategoryService.js';
import type { PricingService } from '../../../domain/services/PricingService.js';
import type {
  PromoCodeRecord,
  PromoService,
  PromoType,
} from '../../../domain/services/PromoService.js';
import type { UserService } from '../../../domain/services/UserService.js';
import { clampPositiveInt } from './admin/shared.js';

export interface AdminPromoAndDiscountRoutesOptions {
  promoService?: PromoService;
  catalogDiscountService?: CatalogDiscountService;
  pricingService?: PricingService;
  packageCategoryService?: PackageCategoryService;
  userService?: Pick<UserService, 'recordAdminAction'>;
  adminService?: Pick<AdminService, 'isAdmin'>;
}

const VALID_PROMO_TYPES = new Set<PromoType>([
  'discount_percent',
  'discount_fixed',
  'gift_credit',
  'gift_gb',
]);
const VALID_PROMO_STATUS_FILTERS = new Set(['all', 'active', 'inactive', 'expired', 'exhausted']);
const VALID_PROMO_TYPE_FILTERS = new Set([
  'all',
  'discount',
  'gift',
  'discount_percent',
  'discount_fixed',
  'gift_credit',
  'gift_gb',
]);

function normalizeOptionalIsoDate(raw: unknown): Date | null | 'invalid' | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string' && !(raw instanceof Date)) return 'invalid';
  const parsed = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(parsed.getTime())) return 'invalid';
  return parsed;
}

export function computePromoLifecycleStatus(
  promo: Pick<PromoCodeRecord, 'active' | 'expiresAt' | 'currentUses' | 'maxUses'>,
  now = new Date()
): 'active' | 'inactive' | 'expired' | 'exhausted' {
  if (!promo.active) return 'inactive';
  if (promo.expiresAt) {
    const expMs =
      promo.expiresAt instanceof Date
        ? promo.expiresAt.getTime()
        : new Date(promo.expiresAt).getTime();
    if (Number.isFinite(expMs) && expMs <= now.getTime()) return 'expired';
  }
  if (promo.currentUses >= promo.maxUses) return 'exhausted';
  return 'active';
}

export function computeCatalogDiscountLifecycleStatus(
  discount: Pick<CatalogDiscountRow, 'active' | 'startsAt' | 'expiresAt'>,
  now = new Date()
): 'active' | 'scheduled' | 'expired' | 'inactive' {
  if (!discount.active) return 'inactive';
  const nowMs = now.getTime();
  const startMs =
    discount.startsAt instanceof Date
      ? discount.startsAt.getTime()
      : new Date(discount.startsAt).getTime();
  if (Number.isFinite(startMs) && startMs > nowMs) return 'scheduled';
  if (discount.expiresAt) {
    const expMs =
      discount.expiresAt instanceof Date
        ? discount.expiresAt.getTime()
        : new Date(discount.expiresAt).getTime();
    if (Number.isFinite(expMs) && expMs <= nowMs) return 'expired';
  }
  return 'active';
}

function serializePromo(promo: PromoCodeRecord, now = new Date()) {
  return {
    id: promo.id,
    code: promo.code,
    type: promo.type as PromoType,
    value: promo.value,
    maxUses: promo.maxUses,
    maxUsesPerUser: promo.maxUsesPerUser,
    currentUses: promo.currentUses,
    minPurchaseAmount: promo.minPurchaseAmount,
    maxDiscountAmount: promo.maxDiscountAmount ?? null,
    firstPurchaseOnly: promo.firstPurchaseOnly,
    expiresAt:
      promo.expiresAt instanceof Date
        ? promo.expiresAt.toISOString()
        : promo.expiresAt
          ? String(promo.expiresAt)
          : null,
    active: promo.active,
    status: computePromoLifecycleStatus(promo, now),
    createdAt:
      promo.createdAt instanceof Date ? promo.createdAt.toISOString() : String(promo.createdAt),
  };
}

function mapPromoErrorToHttp(err: unknown): { status: number; code: string; error: string } {
  const code = err instanceof Error ? err.message : 'PROMO_OPERATION_FAILED';
  switch (code) {
    case 'PROMO_CODE_INVALID':
      return { status: 400, code, error: 'Promo code must be 2–64 valid characters' };
    case 'PROMO_VALUE_INVALID':
      return { status: 400, code, error: 'Promo value is out of valid range' };
    case 'PROMO_EXPIRY_INVALID':
      return { status: 400, code, error: 'Invalid expiration date' };
    case 'PROMO_MINIMUM_PURCHASE_AMOUNT_INVALID':
      return { status: 400, code, error: 'Invalid minimum purchase amount' };
    case 'PROMO_MAX_DISCOUNT_AMOUNT_INVALID':
      return { status: 400, code, error: 'Invalid maximum discount cap' };
    case 'PROMO_LIMIT_INVALID':
      return { status: 400, code, error: 'Promo usage limits must be positive integers' };
    case 'PROMO_CODE_ALREADY_EXISTS':
      return {
        status: 409,
        code,
        error: 'A promo code with this name already exists',
      };
    case 'PROMO_CODE_TYPE_IMMUTABLE_AFTER_REDEMPTION':
      return {
        status: 409,
        code,
        error: 'Cannot change promo type after it has been redeemed',
      };
    case 'PROMO_MAX_USES_BELOW_CURRENT_USAGE':
      return {
        status: 409,
        code,
        error: 'Max uses cannot be lower than current redemptions',
      };
    case 'PROMO_ID_INVALID':
      return { status: 400, code, error: 'Invalid promo ID' };
    case 'PROMO_BULK_GENERATION_COLLISION':
      return { status: 409, code, error: 'Failed to generate unique bulk promo codes' };
    default:
      return { status: 400, code: 'PROMO_OPERATION_FAILED', error: code };
  }
}

function mapDiscountErrorToHttp(err: unknown): { status: number; code: string; error: string } {
  const code = err instanceof Error ? err.message : 'DISCOUNT_OPERATION_FAILED';
  switch (code) {
    case 'INVALID_DISCOUNT_TITLE':
      return { status: 400, code, error: 'Discount title must be 1–120 characters' };
    case 'INVALID_DISCOUNT_SCOPE':
      return { status: 400, code, error: 'Unsupported discount scope' };
    case 'INVALID_DISCOUNT_TARGET':
      return { status: 400, code, error: 'Target category or package is required for this scope' };
    case 'INVALID_DISCOUNT_TYPE':
      return { status: 400, code, error: 'Unsupported discount type' };
    case 'INVALID_DISCOUNT_VALUE':
      return { status: 400, code, error: 'Discount value is out of valid range' };
    case 'INVALID_DISCOUNT_MAX_CAP':
      return { status: 400, code, error: 'Invalid max discount cap' };
    case 'INVALID_DISCOUNT_WINDOW':
      return { status: 400, code, error: 'Expiration must be later than start time' };
    default:
      return { status: 400, code: 'DISCOUNT_OPERATION_FAILED', error: code };
  }
}

export function registerAdminPromoAndDiscountRoutes(
  app: FastifyInstance,
  options: AdminPromoAndDiscountRoutesOptions
): void {
  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', (request, reply) =>
      adminGuardWithCheck(
        request,
        reply,
        options.adminService ? (id) => options.adminService!.isAdmin(id) : undefined
      )
    );

    // ── Promo & Gift Codes API ─────────────────────────────────────────────

    // GET /api/admin/promos
    adminScope.get<{
      Querystring: {
        page?: string;
        limit?: string;
        status?: string;
        type?: string;
        search?: string;
        q?: string;
      };
    }>('/api/admin/promos', async (request, reply) => {
      if (!options.promoService) {
        return reply.code(503).send({ error: 'Promo service unavailable' });
      }
      const page = clampPositiveInt(request.query.page, 1, 10_000);
      const limit = clampPositiveInt(request.query.limit, 15, 50);
      const rawStatus = request.query.status?.trim() || 'all';
      const statusFilter = (VALID_PROMO_STATUS_FILTERS.has(rawStatus) ? rawStatus : 'all') as
        'all' | 'active' | 'inactive' | 'expired' | 'exhausted';
      const rawType = request.query.type?.trim() || 'all';
      const typeFilter = (VALID_PROMO_TYPE_FILTERS.has(rawType) ? rawType : 'all') as
        'all' | 'discount' | 'gift' | PromoType;
      const search = (request.query.search ?? request.query.q ?? '').trim() || undefined;
      const now = new Date();

      const [listResult, summary] = await Promise.all([
        options.promoService.listCodes(page, limit, search, statusFilter, { typeFilter }),
        typeof options.promoService.getPromoSummaryStats === 'function'
          ? options.promoService.getPromoSummaryStats(now).catch(() => null)
          : Promise.resolve(null),
      ]);

      return reply.code(200).send({
        items: listResult.items.map((item) => serializePromo(item, now)),
        total: listResult.total,
        page: listResult.page,
        totalPages: listResult.totalPages,
        summary: summary ?? {
          totalCount: listResult.total,
          activeCount: listResult.items.filter(
            (i) => computePromoLifecycleStatus(i, now) === 'active'
          ).length,
          giftCount: listResult.items.filter((i) => i.type.startsWith('gift_')).length,
          discountCount: listResult.items.filter((i) => i.type.startsWith('discount_')).length,
          totalRedemptions: listResult.items.reduce((sum, i) => sum + i.currentUses, 0),
        },
      });
    });

    // POST /api/admin/promos (single create or bulk generation)
    adminScope.post<{
      Body: {
        mode?: 'single' | 'bulk';
        code?: string;
        prefix?: string;
        count?: number;
        type: PromoType;
        value: number;
        maxUses?: number;
        maxUsesPerUser?: number;
        minPurchaseAmount?: number;
        maxDiscountAmount?: number | null;
        firstPurchaseOnly?: boolean;
        expiresAt?: string | null;
      };
    }>('/api/admin/promos', async (request, reply) => {
      if (!options.promoService) {
        return reply.code(503).send({ error: 'Promo service unavailable' });
      }
      const body = request.body;
      if (!body || !VALID_PROMO_TYPES.has(body.type)) {
        return reply
          .code(400)
          .send({ error: 'Unsupported promo type', code: 'PROMO_TYPE_INVALID' });
      }

      const parsedExpiry = normalizeOptionalIsoDate(body.expiresAt);
      if (parsedExpiry === 'invalid') {
        return reply
          .code(400)
          .send({ error: 'Invalid expiration date', code: 'PROMO_EXPIRY_INVALID' });
      }
      if (
        body.maxUses !== undefined &&
        (typeof body.maxUses !== 'number' ||
          !Number.isSafeInteger(body.maxUses) ||
          body.maxUses < 1)
      ) {
        return reply.code(400).send({
          error: 'Promo usage limits must be positive integers',
          code: 'PROMO_LIMIT_INVALID',
        });
      }
      if (
        body.maxUsesPerUser !== undefined &&
        (typeof body.maxUsesPerUser !== 'number' ||
          !Number.isSafeInteger(body.maxUsesPerUser) ||
          body.maxUsesPerUser < 1)
      ) {
        return reply.code(400).send({
          error: 'Promo usage limits must be positive integers',
          code: 'PROMO_LIMIT_INVALID',
        });
      }

      const isBulk = body.mode === 'bulk' || (typeof body.count === 'number' && body.count > 1);
      const actorTelegramId = request.userSession!.telegramId;

      try {
        if (isBulk) {
          const count = Number(body.count ?? 1);
          if (!Number.isSafeInteger(count) || count < 1 || count > 50) {
            return reply.code(400).send({
              error: 'Bulk count must be an integer between 1 and 50',
              code: 'PROMO_BULK_COUNT_INVALID',
            });
          }
          const codes = await options.promoService.createBulkPromoCodes({
            count,
            prefix: body.prefix,
            type: body.type,
            value: body.value,
            maxUses: body.maxUses,
            maxUsesPerUser: body.maxUsesPerUser,
            minPurchaseAmount: body.minPurchaseAmount,
            maxDiscountAmount: body.maxDiscountAmount,
            firstPurchaseOnly: body.firstPurchaseOnly,
            expiresAt: parsedExpiry ?? null,
          });
          await options.userService?.recordAdminAction?.({
            actorTelegramId,
            action: 'admin_create_bulk_promos',
            entityType: 'promo_code',
            entityId: codes[0] ?? 'bulk',
            metadata: {
              count: codes.length,
              prefix: body.prefix ?? null,
              type: body.type,
              value: body.value,
              maxUses: body.maxUses ?? 1,
            },
          });
          return reply.code(201).send({ success: true, mode: 'bulk', codes });
        }

        const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
        if (!rawCode) {
          return reply
            .code(400)
            .send({ error: 'Promo code is required', code: 'PROMO_CODE_INVALID' });
        }
        const existingPromo = await options.promoService.getPromoCode(rawCode);
        if (existingPromo) {
          return reply.code(409).send({
            error: 'A promo code with this name already exists',
            code: 'PROMO_CODE_ALREADY_EXISTS',
          });
        }
        await options.promoService.createPromoCode({
          code: rawCode,
          type: body.type,
          value: body.value,
          maxUses: body.maxUses,
          maxUsesPerUser: body.maxUsesPerUser,
          minPurchaseAmount: body.minPurchaseAmount,
          maxDiscountAmount: body.maxDiscountAmount,
          firstPurchaseOnly: body.firstPurchaseOnly,
          expiresAt: parsedExpiry ?? null,
          rejectIfExists: true,
        });
        const created = await options.promoService.getPromoCode(rawCode);
        await options.userService?.recordAdminAction?.({
          actorTelegramId,
          action: 'admin_create_promo',
          entityType: 'promo_code',
          entityId: created?.code ?? rawCode.toUpperCase(),
          metadata: {
            type: body.type,
            value: body.value,
            maxUses: body.maxUses ?? 1,
            maxUsesPerUser: body.maxUsesPerUser ?? 1,
            firstPurchaseOnly: Boolean(body.firstPurchaseOnly),
          },
        });
        return reply.code(201).send({
          success: true,
          mode: 'single',
          promo: created ? serializePromo(created) : null,
        });
      } catch (err: unknown) {
        const mapped = mapPromoErrorToHttp(err);
        return reply.code(mapped.status).send({ error: mapped.error, code: mapped.code });
      }
    });

    // PATCH /api/admin/promos/:id
    adminScope.patch<{
      Params: { id: string };
      Body: {
        active?: boolean;
        maxUses?: number;
        maxUsesPerUser?: number;
        minPurchaseAmount?: number;
        maxDiscountAmount?: number | null;
        firstPurchaseOnly?: boolean;
        expiresAt?: string | null;
      };
    }>('/api/admin/promos/:id', async (request, reply) => {
      if (!options.promoService) {
        return reply.code(503).send({ error: 'Promo service unavailable' });
      }
      const { id } = request.params;
      const body = request.body ?? {};
      const parsedExpiry = normalizeOptionalIsoDate(body.expiresAt);
      if (parsedExpiry === 'invalid') {
        return reply
          .code(400)
          .send({ error: 'Invalid expiration date', code: 'PROMO_EXPIRY_INVALID' });
      }
      if (
        body.maxUses !== undefined &&
        (typeof body.maxUses !== 'number' ||
          !Number.isSafeInteger(body.maxUses) ||
          body.maxUses < 1)
      ) {
        return reply.code(400).send({
          error: 'Promo usage limits must be positive integers',
          code: 'PROMO_LIMIT_INVALID',
        });
      }
      if (
        body.maxUsesPerUser !== undefined &&
        (typeof body.maxUsesPerUser !== 'number' ||
          !Number.isSafeInteger(body.maxUsesPerUser) ||
          body.maxUsesPerUser < 1)
      ) {
        return reply.code(400).send({
          error: 'Promo usage limits must be positive integers',
          code: 'PROMO_LIMIT_INVALID',
        });
      }

      const actorTelegramId = request.userSession!.telegramId;
      try {
        let updated: PromoCodeRecord | null = null;
        if (typeof options.promoService.updatePromoCodeById === 'function') {
          updated = await options.promoService.updatePromoCodeById(id, {
            ...(body.active !== undefined ? { active: body.active } : {}),
            ...(body.maxUses !== undefined ? { maxUses: body.maxUses } : {}),
            ...(body.maxUsesPerUser !== undefined ? { maxUsesPerUser: body.maxUsesPerUser } : {}),
            ...(body.minPurchaseAmount !== undefined
              ? { minPurchaseAmount: body.minPurchaseAmount }
              : {}),
            ...(body.maxDiscountAmount !== undefined
              ? { maxDiscountAmount: body.maxDiscountAmount }
              : {}),
            ...(body.firstPurchaseOnly !== undefined
              ? { firstPurchaseOnly: body.firstPurchaseOnly }
              : {}),
            ...(parsedExpiry !== undefined ? { expiresAt: parsedExpiry } : {}),
          });
        } else if (body.active !== undefined) {
          const ok = await options.promoService.setPromoActiveById(id, body.active);
          if (ok) {
            updated = (await options.promoService.getPromoCodeById(id)) ?? null;
          }
        }

        if (!updated) {
          return reply.code(404).send({ error: 'Promo code not found', code: 'PROMO_NOT_FOUND' });
        }

        await options.userService?.recordAdminAction?.({
          actorTelegramId,
          action: 'admin_update_promo',
          entityType: 'promo_code',
          entityId: updated.code,
          metadata: {
            id: updated.id,
            active: updated.active,
            maxUses: updated.maxUses,
            expiresAt: updated.expiresAt ? updated.expiresAt.toISOString() : null,
          },
        });

        return reply.code(200).send({ success: true, promo: serializePromo(updated) });
      } catch (err: unknown) {
        const mapped = mapPromoErrorToHttp(err);
        return reply.code(mapped.status).send({ error: mapped.error, code: mapped.code });
      }
    });

    // DELETE /api/admin/promos/:id
    adminScope.delete<{
      Params: { id: string };
    }>('/api/admin/promos/:id', async (request, reply) => {
      if (!options.promoService) {
        return reply.code(503).send({ error: 'Promo service unavailable' });
      }
      const { id } = request.params;
      const actorTelegramId = request.userSession!.telegramId;
      try {
        const existing = await options.promoService.getPromoCodeById(id);
        if (!existing) {
          return reply.code(404).send({ error: 'Promo code not found', code: 'PROMO_NOT_FOUND' });
        }
        if (existing.currentUses > 0) {
          return reply.code(409).send({
            error: 'Redeemed promo codes cannot be deleted; disable it instead',
            code: 'PROMO_ALREADY_REDEEMED',
          });
        }
        const deleted = await options.promoService.deletePromoCodeById(id);
        if (!deleted) {
          return reply.code(409).send({
            error: 'Redeemed promo codes cannot be deleted; disable it instead',
            code: 'PROMO_ALREADY_REDEEMED',
          });
        }

        await options.userService?.recordAdminAction?.({
          actorTelegramId,
          action: 'admin_delete_promo',
          entityType: 'promo_code',
          entityId: existing.code,
          metadata: { id: existing.id, type: existing.type, value: existing.value },
        });
        return reply.code(200).send({ success: true, deletedId: id, code: existing.code });
      } catch (err: unknown) {
        const mapped = mapPromoErrorToHttp(err);
        return reply.code(mapped.status).send({ error: mapped.error, code: mapped.code });
      }
    });

    // GET /api/admin/promos/:id/redemptions
    adminScope.get<{
      Params: { id: string };
      Querystring: { page?: string; limit?: string };
    }>('/api/admin/promos/:id/redemptions', async (request, reply) => {
      if (!options.promoService) {
        return reply.code(503).send({ error: 'Promo service unavailable' });
      }
      const page = clampPositiveInt(request.query.page, 1, 10_000);
      const limit = clampPositiveInt(request.query.limit, 15, 50);
      try {
        const result = await options.promoService.listRedemptions(request.params.id, page, limit);
        return reply.code(200).send({
          code: result.code,
          total: result.total,
          page: result.page,
          totalPages: result.totalPages,
          items: result.items.map((item) => ({
            id: item.id,
            code: item.code,
            telegramId: item.telegramId,
            username: item.username,
            firstName: item.firstName,
            status: item.status,
            redeemedAt:
              item.redeemedAt instanceof Date
                ? item.redeemedAt.toISOString()
                : String(item.redeemedAt),
            purchaseIntentId: item.purchaseIntentId,
            purchaseAmount: item.purchaseAmount,
            purchaseType: item.purchaseType,
          })),
        });
      } catch (err: unknown) {
        const mapped = mapPromoErrorToHttp(err);
        return reply.code(mapped.status).send({ error: mapped.error, code: mapped.code });
      }
    });

    // ── Seasonal / Catalog Discounts API ───────────────────────────────────

    // GET /api/admin/discounts
    adminScope.get('/api/admin/discounts', async (_request, reply) => {
      if (!options.catalogDiscountService) {
        return reply.code(503).send({ error: 'Catalog discount service unavailable' });
      }

      const now = new Date();
      const [rows, categories, packages] = await Promise.all([
        options.catalogDiscountService.listDiscounts(),
        typeof options.packageCategoryService?.listCategories === 'function'
          ? Promise.resolve(options.packageCategoryService.listCategories(true)).catch(() => [])
          : Promise.resolve([]),
        typeof options.pricingService?.getPackages === 'function'
          ? Promise.resolve(options.pricingService.getPackages(undefined, undefined, true)).catch(
              () => []
            )
          : Promise.resolve([]),
      ]);

      const categoryNames = new Map(categories.map((c) => [c.id, c.name]));
      const packageNames = new Map(packages.map((p) => [p.id, p.name]));

      const summary = {
        totalCount: rows.length,
        activeCount: 0,
        scheduledCount: 0,
        expiredCount: 0,
        inactiveCount: 0,
      };

      const discounts = rows.map((row) => {
        const status = computeCatalogDiscountLifecycleStatus(row, now);
        if (status === 'active') summary.activeCount += 1;
        else if (status === 'scheduled') summary.scheduledCount += 1;
        else if (status === 'expired') summary.expiredCount += 1;
        else summary.inactiveCount += 1;

        const targetName =
          row.scope === 'category' && row.targetId
            ? (categoryNames.get(row.targetId) ?? row.targetId)
            : row.scope === 'package' && row.targetId
              ? (packageNames.get(row.targetId) ?? row.targetId)
              : null;

        return {
          id: row.id,
          title: row.title,
          scope: row.scope as CatalogDiscountScope,
          targetId: row.targetId ?? null,
          targetName,
          discountType: row.discountType as CatalogDiscountType,
          value: row.value,
          maxDiscountAmount: row.maxDiscountAmount ?? null,
          startsAt:
            row.startsAt instanceof Date ? row.startsAt.toISOString() : String(row.startsAt),
          expiresAt:
            row.expiresAt instanceof Date
              ? row.expiresAt.toISOString()
              : row.expiresAt
                ? String(row.expiresAt)
                : null,
          active: row.active,
          status,
          createdAt:
            row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
        };
      });

      return reply.code(200).send({
        discounts,
        summary,
        targets: {
          categories: categories.map((c) => ({ id: c.id, name: c.name, enabled: c.enabled })),
          packages: packages.map((p) => ({
            id: p.id,
            name: p.name,
            gbAmount: p.gbAmount,
            durationDays: p.durationDays,
            price: p.price,
            enabled: p.enabled !== false,
          })),
        },
      });
    });

    // POST /api/admin/discounts
    adminScope.post<{
      Body: {
        title: string;
        scope: CatalogDiscountScope;
        targetId?: string | null;
        discountType: CatalogDiscountType;
        value: number;
        maxDiscountAmount?: number | null;
        startsAt?: string | null;
        expiresAt?: string | null;
        active?: boolean;
      };
    }>('/api/admin/discounts', async (request, reply) => {
      if (!options.catalogDiscountService) {
        return reply.code(503).send({ error: 'Catalog discount service unavailable' });
      }
      const body = request.body;
      if (!body || !CATALOG_DISCOUNT_SCOPES.includes(body.scope)) {
        return reply
          .code(400)
          .send({ error: 'Unsupported discount scope', code: 'INVALID_DISCOUNT_SCOPE' });
      }
      if (!CATALOG_DISCOUNT_TYPES.includes(body.discountType)) {
        return reply
          .code(400)
          .send({ error: 'Unsupported discount type', code: 'INVALID_DISCOUNT_TYPE' });
      }

      const startsAt = normalizeOptionalIsoDate(body.startsAt);
      const expiresAt = normalizeOptionalIsoDate(body.expiresAt);
      if (startsAt === 'invalid' || expiresAt === 'invalid') {
        return reply
          .code(400)
          .send({ error: 'Invalid discount schedule dates', code: 'INVALID_DISCOUNT_WINDOW' });
      }

      try {
        const created = await options.catalogDiscountService.createDiscount({
          title: body.title,
          scope: body.scope,
          targetId: body.scope === 'all' ? null : (body.targetId ?? null),
          discountType: body.discountType,
          value: body.value,
          maxDiscountAmount:
            body.discountType === 'percent' ? (body.maxDiscountAmount ?? null) : null,
          startsAt: startsAt ?? new Date(),
          expiresAt: expiresAt ?? null,
          active: body.active ?? true,
        });

        await options.userService?.recordAdminAction?.({
          actorTelegramId: request.userSession!.telegramId,
          action: 'admin_create_catalog_discount',
          entityType: 'catalog_discount',
          entityId: created.id,
          metadata: {
            title: created.title,
            scope: created.scope,
            targetId: created.targetId,
            discountType: created.discountType,
            value: created.value,
          },
        });

        return reply.code(201).send({
          success: true,
          discount: {
            id: created.id,
            title: created.title,
            scope: created.scope as CatalogDiscountScope,
            targetId: created.targetId ?? null,
            discountType: created.discountType as CatalogDiscountType,
            value: created.value,
            maxDiscountAmount: created.maxDiscountAmount ?? null,
            startsAt: created.startsAt.toISOString(),
            expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
            active: created.active,
            status: computeCatalogDiscountLifecycleStatus(created),
            createdAt: created.createdAt.toISOString(),
          },
        });
      } catch (err: unknown) {
        const mapped = mapDiscountErrorToHttp(err);
        return reply.code(mapped.status).send({ error: mapped.error, code: mapped.code });
      }
    });

    // PATCH /api/admin/discounts/:id
    adminScope.patch<{
      Params: { id: string };
      Body: {
        title?: string;
        scope?: CatalogDiscountScope;
        targetId?: string | null;
        discountType?: CatalogDiscountType;
        value?: number;
        maxDiscountAmount?: number | null;
        startsAt?: string;
        expiresAt?: string | null;
        active?: boolean;
      };
    }>('/api/admin/discounts/:id', async (request, reply) => {
      if (!options.catalogDiscountService) {
        return reply.code(503).send({ error: 'Catalog discount service unavailable' });
      }
      const { id } = request.params;
      const body = request.body ?? {};
      const startsAt = normalizeOptionalIsoDate(body.startsAt);
      const expiresAt = normalizeOptionalIsoDate(body.expiresAt);
      if (startsAt === 'invalid' || startsAt === null || expiresAt === 'invalid') {
        return reply
          .code(400)
          .send({ error: 'Invalid discount schedule dates', code: 'INVALID_DISCOUNT_WINDOW' });
      }

      try {
        const isOnlyActiveToggle =
          Object.keys(body).length === 1 && typeof body.active === 'boolean';
        const updated = isOnlyActiveToggle
          ? await options.catalogDiscountService.toggleDiscount(id, body.active)
          : await options.catalogDiscountService.updateDiscount(id, {
              ...(body.title !== undefined ? { title: body.title } : {}),
              ...(body.scope !== undefined ? { scope: body.scope } : {}),
              ...(body.targetId !== undefined ? { targetId: body.targetId } : {}),
              ...(body.discountType !== undefined ? { discountType: body.discountType } : {}),
              ...(body.value !== undefined ? { value: body.value } : {}),
              ...(body.maxDiscountAmount !== undefined
                ? { maxDiscountAmount: body.maxDiscountAmount }
                : {}),
              ...(startsAt !== undefined && startsAt !== null ? { startsAt } : {}),
              ...(expiresAt !== undefined ? { expiresAt } : {}),
              ...(body.active !== undefined ? { active: body.active } : {}),
            });

        if (!updated) {
          return reply
            .code(404)
            .send({ error: 'Catalog discount not found', code: 'DISCOUNT_NOT_FOUND' });
        }

        await options.userService?.recordAdminAction?.({
          actorTelegramId: request.userSession!.telegramId,
          action: 'admin_update_catalog_discount',
          entityType: 'catalog_discount',
          entityId: updated.id,
          metadata: {
            title: updated.title,
            scope: updated.scope,
            active: updated.active,
            value: updated.value,
          },
        });

        return reply.code(200).send({
          success: true,
          discount: {
            id: updated.id,
            title: updated.title,
            scope: updated.scope as CatalogDiscountScope,
            targetId: updated.targetId ?? null,
            discountType: updated.discountType as CatalogDiscountType,
            value: updated.value,
            maxDiscountAmount: updated.maxDiscountAmount ?? null,
            startsAt: updated.startsAt.toISOString(),
            expiresAt: updated.expiresAt ? updated.expiresAt.toISOString() : null,
            active: updated.active,
            status: computeCatalogDiscountLifecycleStatus(updated),
            createdAt: updated.createdAt.toISOString(),
          },
        });
      } catch (err: unknown) {
        const mapped = mapDiscountErrorToHttp(err);
        return reply.code(mapped.status).send({ error: mapped.error, code: mapped.code });
      }
    });

    // DELETE /api/admin/discounts/:id
    adminScope.delete<{
      Params: { id: string };
    }>('/api/admin/discounts/:id', async (request, reply) => {
      if (!options.catalogDiscountService) {
        return reply.code(503).send({ error: 'Catalog discount service unavailable' });
      }
      const { id } = request.params;
      const existing = await options.catalogDiscountService.getDiscountById(id);
      if (!existing) {
        return reply
          .code(404)
          .send({ error: 'Catalog discount not found', code: 'DISCOUNT_NOT_FOUND' });
      }
      const deleted = await options.catalogDiscountService.deleteDiscount(id);
      if (!deleted) {
        return reply
          .code(404)
          .send({ error: 'Catalog discount not found', code: 'DISCOUNT_NOT_FOUND' });
      }

      await options.userService?.recordAdminAction?.({
        actorTelegramId: request.userSession!.telegramId,
        action: 'admin_delete_catalog_discount',
        entityType: 'catalog_discount',
        entityId: existing.id,
        metadata: { title: existing.title, scope: existing.scope },
      });

      return reply.code(200).send({ success: true, deletedId: id });
    });
  });
}
