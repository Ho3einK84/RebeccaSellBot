import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import {
  computeCatalogDiscountLifecycleStatus,
  computePromoLifecycleStatus,
} from '../../src/webapp/server/routes/adminPromoAndDiscountRoutes.js';
import { createMockAdminServices, createTestConfig } from './helpers/webappTestHarness.js';

const TEST_ADMIN_ID = 12345;
const TEST_USER_ID = 55555;

interface StoredPromo {
  id: string;
  code: string;
  type: 'discount_percent' | 'discount_fixed' | 'gift_credit' | 'gift_gb';
  value: number;
  maxUses: number;
  maxUsesPerUser: number;
  currentUses: number;
  minPurchaseAmount: number;
  maxDiscountAmount: number | null;
  firstPurchaseOnly: boolean;
  expiresAt: Date | null;
  active: boolean;
  createdAt: Date;
}

interface StoredDiscount {
  id: string;
  title: string;
  scope: 'all' | 'category' | 'package';
  targetId: string | null;
  discountType: 'percent' | 'fixed';
  value: number;
  maxDiscountAmount: number | null;
  startsAt: Date;
  expiresAt: Date | null;
  active: boolean;
  createdAt: Date;
}

describe('v0.8.0 Native Admin Promos & Catalog Discounts API', () => {
  let app: FastifyInstance;
  let adminToken: string;
  let userToken: string;
  let promoStore: StoredPromo[];
  let discountStore: StoredDiscount[];
  let recordAdminAction: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    promoStore = [];
    discountStore = [];

    const harness = createMockAdminServices();
    recordAdminAction = harness.mockUserService.recordAdminAction;

    harness.mockServices.packageCategoryService = {
      listCategories: vi.fn(async () => [
        { id: 'cat_vip', name: 'VIP Plans', enabled: true },
        { id: 'cat_eco', name: 'Economy Plans', enabled: false },
      ]),
    } as never;

    harness.mockServices.pricingService = {
      ...harness.mockPricingService,
      getPackages: vi.fn(() => [
        {
          id: 'pkg_50gb',
          name: '50GB Monthly',
          gbAmount: 50,
          durationDays: 30,
          price: 150_000,
          enabled: true,
        },
        {
          id: 'pkg_100gb',
          name: '100GB Pro',
          gbAmount: 100,
          durationDays: 30,
          price: 250_000,
          enabled: true,
        },
      ]),
    } as never;

    let promoSeq = 1;
    harness.mockServices.promoService = {
      listCodes: vi.fn(
        async (
          page = 1,
          pageSize = 15,
          query?: string,
          filter: 'all' | 'active' | 'inactive' | 'expired' | 'exhausted' = 'all',
          options?: { typeFilter?: string }
        ) => {
          const now = Date.now();
          let filtered = [...promoStore];
          if (query) {
            const q = query.toUpperCase();
            filtered = filtered.filter((p) => p.code.includes(q));
          }
          if (filter === 'active') {
            filtered = filtered.filter(
              (p) =>
                p.active &&
                (!p.expiresAt || p.expiresAt.getTime() > now) &&
                p.currentUses < p.maxUses
            );
          } else if (filter === 'inactive') {
            filtered = filtered.filter((p) => !p.active);
          } else if (filter === 'expired') {
            filtered = filtered.filter((p) => Boolean(p.expiresAt && p.expiresAt.getTime() <= now));
          } else if (filter === 'exhausted') {
            filtered = filtered.filter((p) => p.currentUses >= p.maxUses);
          }
          if (options?.typeFilter === 'discount') {
            filtered = filtered.filter((p) => p.type.startsWith('discount_'));
          } else if (options?.typeFilter === 'gift') {
            filtered = filtered.filter((p) => p.type.startsWith('gift_'));
          } else if (options?.typeFilter && options.typeFilter !== 'all') {
            filtered = filtered.filter((p) => p.type === options.typeFilter);
          }
          const total = filtered.length;
          const totalPages = Math.max(1, Math.ceil(total / pageSize));
          const safePage = Math.min(page, totalPages);
          const items = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);
          return { items, total, page: safePage, totalPages };
        }
      ),
      getPromoSummaryStats: vi.fn(async (now = new Date()) => ({
        totalCount: promoStore.length,
        activeCount: promoStore.filter((p) => computePromoLifecycleStatus(p, now) === 'active')
          .length,
        giftCount: promoStore.filter((p) => p.type.startsWith('gift_')).length,
        discountCount: promoStore.filter((p) => p.type.startsWith('discount_')).length,
        totalRedemptions: promoStore.reduce((acc, p) => acc + p.currentUses, 0),
      })),
      createPromoCode: vi.fn(async (params: any) => {
        const cleanCode = String(params.code).trim().toUpperCase();
        if (cleanCode.length < 2) throw new Error('PROMO_CODE_INVALID');
        if (params.type === 'discount_percent' && (params.value <= 0 || params.value > 100)) {
          throw new Error('PROMO_VALUE_INVALID');
        }
        const existing = promoStore.find((p) => p.code === cleanCode);
        if (existing) {
          if (existing.currentUses > 0 && existing.type !== params.type) {
            throw new Error('PROMO_CODE_TYPE_IMMUTABLE_AFTER_REDEMPTION');
          }
          Object.assign(existing, {
            type: params.type,
            value: params.value,
            maxUses: params.maxUses ?? 1,
            maxUsesPerUser: params.maxUsesPerUser ?? 1,
            minPurchaseAmount: params.minPurchaseAmount ?? 0,
            maxDiscountAmount: params.maxDiscountAmount ?? null,
            firstPurchaseOnly: Boolean(params.firstPurchaseOnly),
            expiresAt: params.expiresAt ?? null,
            active: true,
          });
          return;
        }
        promoStore.unshift({
          id: `00000000-0000-4000-8000-${String(promoSeq++).padStart(12, '0')}`,
          code: cleanCode,
          type: params.type,
          value: params.value,
          maxUses: params.maxUses ?? 1,
          maxUsesPerUser: params.maxUsesPerUser ?? 1,
          currentUses: 0,
          minPurchaseAmount: params.minPurchaseAmount ?? 0,
          maxDiscountAmount: params.maxDiscountAmount ?? null,
          firstPurchaseOnly: Boolean(params.firstPurchaseOnly),
          expiresAt: params.expiresAt ?? null,
          active: true,
          createdAt: new Date(),
        });
      }),
      createBulkPromoCodes: vi.fn(async (params: any) => {
        const prefix = params.prefix ? `${String(params.prefix).trim().toUpperCase()}-` : '';
        const codes: string[] = [];
        for (let i = 0; i < params.count; i++) {
          const code = `${prefix}BULK${promoSeq}${i}`;
          codes.push(code);
          promoStore.unshift({
            id: `00000000-0000-4000-8000-${String(promoSeq++).padStart(12, '0')}`,
            code,
            type: params.type,
            value: params.value,
            maxUses: params.maxUses ?? 1,
            maxUsesPerUser: params.maxUsesPerUser ?? 1,
            currentUses: 0,
            minPurchaseAmount: params.minPurchaseAmount ?? 0,
            maxDiscountAmount: params.maxDiscountAmount ?? null,
            firstPurchaseOnly: Boolean(params.firstPurchaseOnly),
            expiresAt: params.expiresAt ?? null,
            active: true,
            createdAt: new Date(),
          });
        }
        return codes;
      }),
      getPromoCode: vi.fn(async (rawCode: string) =>
        promoStore.find((p) => p.code === rawCode.trim().toUpperCase())
      ),
      getPromoCodeById: vi.fn(async (id: string) => promoStore.find((p) => p.id === id)),
      updatePromoCodeById: vi.fn(async (id: string, patch: any) => {
        const promo = promoStore.find((p) => p.id === id);
        if (!promo) return null;
        if (patch.maxUses !== undefined && patch.maxUses < promo.currentUses) {
          throw new Error('PROMO_MAX_USES_BELOW_CURRENT_USAGE');
        }
        Object.assign(promo, patch);
        return promo;
      }),
      deletePromoCodeById: vi.fn(async (id: string) => {
        const idx = promoStore.findIndex((p) => p.id === id && p.currentUses === 0);
        if (idx === -1) return false;
        promoStore.splice(idx, 1);
        return true;
      }),
      listRedemptions: vi.fn(async (id: string, page = 1, pageSize = 15) => {
        const promo = promoStore.find((p) => p.id === id);
        if (!promo) {
          return { code: id, items: [], total: 0, page: 1, totalPages: 1 };
        }
        return {
          code: promo.code,
          total: 1,
          page,
          totalPages: Math.max(1, Math.ceil(1 / pageSize)),
          items: [
            {
              id: 'red_1',
              code: promo.code,
              telegramId: 55555,
              username: 'buyer_one',
              firstName: 'Ali',
              status: 'applied',
              redeemedAt: new Date('2026-12-10T10:00:00Z'),
              purchaseIntentId: 'pi_1',
              purchaseAmount: 120_000,
              purchaseType: 'purchase',
            },
          ],
        };
      }),
    } as never;

    let discSeq = 1;
    harness.mockServices.catalogDiscountService = {
      listDiscounts: vi.fn(async () => [...discountStore]),
      getDiscountById: vi.fn(async (id: string) => discountStore.find((d) => d.id === id) ?? null),
      createDiscount: vi.fn(async (input: any) => {
        if (!input.title || !String(input.title).trim()) {
          throw new Error('INVALID_DISCOUNT_TITLE');
        }
        if (input.scope !== 'all' && !input.targetId) {
          throw new Error('INVALID_DISCOUNT_TARGET');
        }
        if (input.discountType === 'percent' && (input.value <= 0 || input.value > 100)) {
          throw new Error('INVALID_DISCOUNT_VALUE');
        }
        if (input.expiresAt && input.expiresAt.getTime() <= input.startsAt.getTime()) {
          throw new Error('INVALID_DISCOUNT_WINDOW');
        }
        const created: StoredDiscount = {
          id: `disc_${discSeq++}`,
          title: String(input.title).trim(),
          scope: input.scope,
          targetId: input.scope === 'all' ? null : input.targetId,
          discountType: input.discountType,
          value: input.value,
          maxDiscountAmount: input.maxDiscountAmount ?? null,
          startsAt: input.startsAt,
          expiresAt: input.expiresAt ?? null,
          active: input.active ?? true,
          createdAt: new Date(),
        };
        discountStore.unshift(created);
        return created;
      }),
      toggleDiscount: vi.fn(async (id: string, active?: boolean) => {
        const found = discountStore.find((d) => d.id === id);
        if (!found) return null;
        found.active = active ?? !found.active;
        return found;
      }),
      updateDiscount: vi.fn(async (id: string, patch: any) => {
        const found = discountStore.find((d) => d.id === id);
        if (!found) return null;
        if (patch.scope === 'all') {
          found.targetId = null;
        }
        Object.assign(found, patch);
        return found;
      }),
      deleteDiscount: vi.fn(async (id: string) => {
        const idx = discountStore.findIndex((d) => d.id === id);
        if (idx === -1) return false;
        discountStore.splice(idx, 1);
        return true;
      }),
    } as never;

    app = await createWebAppServer(createTestConfig(), harness.mockServices, {
      serveStatic: false,
    });
    adminToken = app.jwt.sign({ telegramId: TEST_ADMIN_ID, role: 'admin', firstName: 'Admin' });
    userToken = app.jwt.sign({ telegramId: TEST_USER_ID, role: 'user', firstName: 'Customer' });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    promoStore.length = 0;
    discountStore.length = 0;
    recordAdminAction.mockClear();
  });

  it('computes promo and catalog discount lifecycle statuses accurately', () => {
    const now = new Date('2026-12-18T12:00:00Z');
    expect(
      computePromoLifecycleStatus(
        { active: false, expiresAt: null, currentUses: 0, maxUses: 10 },
        now
      )
    ).toBe('inactive');
    expect(
      computePromoLifecycleStatus(
        { active: true, expiresAt: new Date('2026-12-18T11:59:59Z'), currentUses: 0, maxUses: 10 },
        now
      )
    ).toBe('expired');
    expect(
      computePromoLifecycleStatus(
        { active: true, expiresAt: null, currentUses: 10, maxUses: 10 },
        now
      )
    ).toBe('exhausted');
    expect(
      computePromoLifecycleStatus(
        { active: true, expiresAt: new Date('2026-12-19T12:00:00Z'), currentUses: 3, maxUses: 10 },
        now
      )
    ).toBe('active');

    expect(
      computeCatalogDiscountLifecycleStatus(
        { active: false, startsAt: new Date('2026-12-01T00:00:00Z'), expiresAt: null },
        now
      )
    ).toBe('inactive');
    expect(
      computeCatalogDiscountLifecycleStatus(
        { active: true, startsAt: new Date('2026-12-19T00:00:00Z'), expiresAt: null },
        now
      )
    ).toBe('scheduled');
    expect(
      computeCatalogDiscountLifecycleStatus(
        {
          active: true,
          startsAt: new Date('2026-12-01T00:00:00Z'),
          expiresAt: new Date('2026-12-18T11:00:00Z'),
        },
        now
      )
    ).toBe('expired');
    expect(
      computeCatalogDiscountLifecycleStatus(
        {
          active: true,
          startsAt: new Date('2026-12-01T00:00:00Z'),
          expiresAt: new Date('2026-12-25T00:00:00Z'),
        },
        now
      )
    ).toBe('active');
  });

  it('rejects non-admin callers with 403 across all promo and discount endpoints', async () => {
    const routes = [
      { method: 'GET' as const, url: '/api/admin/promos' },
      { method: 'POST' as const, url: '/api/admin/promos', payload: {} },
      { method: 'PATCH' as const, url: '/api/admin/promos/p1', payload: { active: false } },
      { method: 'DELETE' as const, url: '/api/admin/promos/p1' },
      { method: 'GET' as const, url: '/api/admin/promos/p1/redemptions' },
      { method: 'GET' as const, url: '/api/admin/discounts' },
      { method: 'POST' as const, url: '/api/admin/discounts', payload: {} },
      { method: 'PATCH' as const, url: '/api/admin/discounts/d1', payload: { active: false } },
      { method: 'DELETE' as const, url: '/api/admin/discounts/d1' },
    ];

    for (const route of routes) {
      const res = await app.inject({
        method: route.method,
        url: route.url,
        headers: { authorization: `Bearer ${userToken}` },
        payload: route.payload,
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it('supports single & bulk promo creation, filtering, editing, redemptions, deletion guards, and audit logs', async () => {
    // 1. Single create
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/admin/promos',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        mode: 'single',
        code: 'yalda25',
        type: 'discount_percent',
        value: 25,
        maxUses: 100,
        maxUsesPerUser: 1,
        minPurchaseAmount: 50_000,
        maxDiscountAmount: 40_000,
        firstPurchaseOnly: true,
        expiresAt: new Date(Date.now() + 86_400_000 * 7).toISOString(),
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json();
    expect(createdBody.mode).toBe('single');
    expect(createdBody.promo.code).toBe('YALDA25');
    expect(createdBody.promo.status).toBe('active');
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actorTelegramId: TEST_ADMIN_ID,
        action: 'admin_create_promo',
        entityType: 'promo_code',
        entityId: 'YALDA25',
      })
    );

    // 2. Bulk create
    const bulkRes = await app.inject({
      method: 'POST',
      url: '/api/admin/promos',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        mode: 'bulk',
        prefix: 'GIFT',
        count: 3,
        type: 'gift_credit',
        value: 20_000,
        maxUses: 1,
      },
    });
    expect(bulkRes.statusCode).toBe(201);
    const bulkBody = bulkRes.json();
    expect(bulkBody.mode).toBe('bulk');
    expect(bulkBody.codes).toHaveLength(3);
    expect(bulkBody.codes[0]).toMatch(/^GIFT-/);
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_create_bulk_promos',
        entityType: 'promo_code',
      })
    );

    // 3. Invalid bulk count, invalid type, duplicate single code & non-positive usage limits
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/admin/promos',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        mode: 'single',
        code: 'YALDA25',
        type: 'discount_percent',
        value: 50,
        maxUses: 10,
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().code).toBe('PROMO_CODE_ALREADY_EXISTS');

    const badMaxUses = await app.inject({
      method: 'POST',
      url: '/api/admin/promos',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        mode: 'single',
        code: 'ZEROUSES',
        type: 'discount_percent',
        value: 10,
        maxUses: 0,
      },
    });
    expect(badMaxUses.statusCode).toBe(400);
    expect(badMaxUses.json().code).toBe('PROMO_LIMIT_INVALID');

    const badBulk = await app.inject({
      method: 'POST',
      url: '/api/admin/promos',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { mode: 'bulk', count: 51, type: 'gift_credit', value: 10_000 },
    });
    expect(badBulk.statusCode).toBe(400);
    expect(badBulk.json().code).toBe('PROMO_BULK_COUNT_INVALID');

    const badType = await app.inject({
      method: 'POST',
      url: '/api/admin/promos',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { code: 'BAD', type: 'invalid_type', value: 10 },
    });
    expect(badType.statusCode).toBe(400);
    expect(badType.json().code).toBe('PROMO_TYPE_INVALID');

    // 4. List & filter by type + search + summary KPI
    const listAll = await app.inject({
      method: 'GET',
      url: '/api/admin/promos',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listAll.statusCode).toBe(200);
    expect(listAll.json().total).toBe(4);
    expect(listAll.json().summary).toMatchObject({
      totalCount: 4,
      activeCount: 4,
      giftCount: 3,
      discountCount: 1,
    });

    const listGift = await app.inject({
      method: 'GET',
      url: '/api/admin/promos?type=gift&search=GIFT',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listGift.statusCode).toBe(200);
    expect(listGift.json().total).toBe(3);

    // 5. Simulate redemptions on YALDA25 -> test PATCH conflict, PATCH success, redemptions list, DELETE conflict
    const promoId = createdBody.promo.id as string;
    const storedYalda = promoStore.find((p) => p.id === promoId)!;
    storedYalda.currentUses = 5;

    const patchInvalidLimit = await app.inject({
      method: 'PATCH',
      url: `/api/admin/promos/${promoId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { maxUses: 0 },
    });
    expect(patchInvalidLimit.statusCode).toBe(400);
    expect(patchInvalidLimit.json().code).toBe('PROMO_LIMIT_INVALID');

    const patchTooLow = await app.inject({
      method: 'PATCH',
      url: `/api/admin/promos/${promoId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { maxUses: 3 },
    });
    expect(patchTooLow.statusCode).toBe(409);
    expect(patchTooLow.json().code).toBe('PROMO_MAX_USES_BELOW_CURRENT_USAGE');

    const patchOk = await app.inject({
      method: 'PATCH',
      url: `/api/admin/promos/${promoId}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { maxUses: 200, active: false },
    });
    expect(patchOk.statusCode).toBe(200);
    expect(patchOk.json().promo.maxUses).toBe(200);
    expect(patchOk.json().promo.active).toBe(false);
    expect(patchOk.json().promo.status).toBe('inactive');

    const redemptionsRes = await app.inject({
      method: 'GET',
      url: `/api/admin/promos/${promoId}/redemptions`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(redemptionsRes.statusCode).toBe(200);
    expect(redemptionsRes.json().code).toBe('YALDA25');
    expect(redemptionsRes.json().items[0]).toMatchObject({
      telegramId: 55555,
      username: 'buyer_one',
      purchaseAmount: 120_000,
    });

    const deleteRedeemed = await app.inject({
      method: 'DELETE',
      url: `/api/admin/promos/${promoId}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(deleteRedeemed.statusCode).toBe(409);
    expect(deleteRedeemed.json().code).toBe('PROMO_ALREADY_REDEEMED');

    // 6. Delete an unused bulk promo -> 200 + audit log
    const unusedPromo = promoStore.find((p) => p.currentUses === 0)!;
    const deleteUnused = await app.inject({
      method: 'DELETE',
      url: `/api/admin/promos/${unusedPromo.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(deleteUnused.statusCode).toBe(200);
    expect(deleteUnused.json()).toMatchObject({
      success: true,
      deletedId: unusedPromo.id,
      code: unusedPromo.code,
    });
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_delete_promo',
        entityType: 'promo_code',
        entityId: unusedPromo.code,
      })
    );
  });

  it('supports catalog discount CRUD, visual target resolution, scheduling, toggles, validation, and audit logs', async () => {
    const now = Date.now();
    // 1. Create active category-scoped discount
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/admin/discounts',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        title: 'Winter VIP Flash Sale',
        scope: 'category',
        targetId: 'cat_vip',
        discountType: 'percent',
        value: 20,
        maxDiscountAmount: 50_000,
        startsAt: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 86_400_000 * 3).toISOString(),
        active: true,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().discount;
    expect(created.title).toBe('Winter VIP Flash Sale');
    expect(created.status).toBe('active');
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_create_catalog_discount',
        entityType: 'catalog_discount',
        entityId: created.id,
      })
    );

    // 2. Create scheduled package-scoped fixed discount
    const schedRes = await app.inject({
      method: 'POST',
      url: '/api/admin/discounts',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        title: 'Upcoming 50GB Deal',
        scope: 'package',
        targetId: 'pkg_50gb',
        discountType: 'fixed',
        value: 25_000,
        startsAt: new Date(now + 86_400_000).toISOString(),
        expiresAt: new Date(now + 86_400_000 * 5).toISOString(),
      },
    });
    expect(schedRes.statusCode).toBe(201);
    expect(schedRes.json().discount.status).toBe('scheduled');

    // 3. Invalid payload checks
    const badScope = await app.inject({
      method: 'POST',
      url: '/api/admin/discounts',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { title: 'Bad', scope: 'category', discountType: 'percent', value: 10 },
    });
    expect(badScope.statusCode).toBe(400);
    expect(badScope.json().code).toBe('INVALID_DISCOUNT_TARGET');

    const badWindow = await app.inject({
      method: 'POST',
      url: '/api/admin/discounts',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        title: 'Bad Window',
        scope: 'all',
        discountType: 'percent',
        value: 10,
        startsAt: new Date(now + 10_000).toISOString(),
        expiresAt: new Date(now + 5_000).toISOString(),
      },
    });
    expect(badWindow.statusCode).toBe(400);
    expect(badWindow.json().code).toBe('INVALID_DISCOUNT_WINDOW');

    // 4. GET /api/admin/discounts returns resolved target names, summary, and visual selector targets
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/admin/discounts',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.summary).toMatchObject({
      totalCount: 2,
      activeCount: 1,
      scheduledCount: 1,
      expiredCount: 0,
      inactiveCount: 0,
    });
    const catDisc = listBody.discounts.find((d: any) => d.id === created.id);
    expect(catDisc.targetName).toBe('VIP Plans');
    expect(listBody.targets.categories).toHaveLength(2);
    expect(listBody.targets.packages).toHaveLength(2);

    // 5. Fast toggle via PATCH { active: false } and full edit via PATCH
    const toggleRes = await app.inject({
      method: 'PATCH',
      url: `/api/admin/discounts/${created.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { active: false },
    });
    expect(toggleRes.statusCode).toBe(200);
    expect(toggleRes.json().discount.active).toBe(false);
    expect(toggleRes.json().discount.status).toBe('inactive');

    const editRes = await app.inject({
      method: 'PATCH',
      url: `/api/admin/discounts/${created.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { title: 'Storewide 15%', scope: 'all', value: 15, active: true },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().discount).toMatchObject({
      title: 'Storewide 15%',
      scope: 'all',
      targetId: null,
      value: 15,
      active: true,
    });

    const patchNullStart = await app.inject({
      method: 'PATCH',
      url: `/api/admin/discounts/${created.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { startsAt: null },
    });
    expect(patchNullStart.statusCode).toBe(400);
    expect(patchNullStart.json().code).toBe('INVALID_DISCOUNT_WINDOW');

    // 6. Verify /api/admin/modules/summary reflects live counts
    const summaryRes = await app.inject({
      method: 'GET',
      url: '/api/admin/modules/summary',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json().discounts).toMatchObject({
      totalCount: 2,
      activeCount: 1,
      scheduledCount: 1,
    });

    // 7. Delete discount + audit log + 404 on repeat
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/admin/discounts/${created.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ success: true, deletedId: created.id });
    expect(recordAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin_delete_catalog_discount',
        entityType: 'catalog_discount',
        entityId: created.id,
      })
    );

    const delAgain = await app.inject({
      method: 'DELETE',
      url: `/api/admin/discounts/${created.id}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(delAgain.statusCode).toBe(404);
  });
});
