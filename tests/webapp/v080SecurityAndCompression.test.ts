import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createWebAppServer, SPA_CONTENT_SECURITY_POLICY } from '../../src/webapp/server/server.js';
import { createMockUserServices, createTestConfig } from './helpers/webappTestHarness.js';

const TEST_ADMIN_ID = 12345;

describe('v0.8.0 Security Headers, Brotli/Gzip Compression, /api/user/bootstrap & /api/admin/modules/summary', () => {
  let app: FastifyInstance;
  let adminToken: string;
  let userToken: string;

  beforeAll(async () => {
    const harness = createMockUserServices();
    harness.mockServices.promoService = {
      getPromoSummaryStats: vi.fn().mockResolvedValue({
        totalCount: 12,
        activeCount: 5,
        giftCount: 4,
        discountCount: 8,
        totalRedemptions: 37,
      }),
    } as never;
    harness.mockServices.catalogDiscountService = {
      listDiscounts: vi.fn().mockResolvedValue([
        {
          id: 'disc_live',
          title: 'Flash 20%',
          scope: 'all',
          targetId: null,
          discountType: 'percent',
          value: 20,
          maxDiscountAmount: null,
          startsAt: new Date(Date.now() - 3600_000),
          expiresAt: new Date(Date.now() + 3600_000),
          active: true,
          createdAt: new Date(),
        },
        {
          id: 'disc_sched',
          title: 'Upcoming',
          scope: 'all',
          targetId: null,
          discountType: 'percent',
          value: 15,
          maxDiscountAmount: null,
          startsAt: new Date(Date.now() + 3600_000),
          expiresAt: new Date(Date.now() + 7200_000),
          active: true,
          createdAt: new Date(),
        },
      ]),
    } as never;
    harness.mockServices.automatedPaymentService = {
      isForAppEnabled: vi.fn(() => true),
      isNowPaymentsEnabled: vi.fn(() => false),
      getForAppAdminConfig: vi.fn().mockResolvedValue({ enabled: true, unmatchedCount: 2 }),
      getNowPaymentsAdminConfig: vi.fn().mockResolvedValue({ enabled: false }),
      getActivePendingOrderForUser: vi.fn().mockResolvedValue(null),
    } as never;
    harness.mockServices.forcedJoinService = {
      getScope: vi.fn(() => 'purchase_and_trial' as const),
      listChannels: vi.fn(() => [
        {
          id: 'fj1',
          channelId: '@news',
          title: 'News',
          inviteLink: 'https://t.me/news',
          enabled: true,
        },
      ]),
      checkMembership: vi
        .fn()
        .mockResolvedValue({ allowed: true, scope: 'purchase_and_trial', missingChannels: [] }),
    } as never;
    harness.mockServices.bulkGiftService = {
      listRecentJobs: vi.fn().mockResolvedValue({
        items: [{ id: 'bg1', status: 'running' }],
        total: 1,
        page: 1,
        totalPages: 1,
        activeCount: 1,
      }),
    } as never;
    harness.mockServices.userGroupService = {
      listGroups: vi
        .fn()
        .mockResolvedValue([{ id: 'g1', name: 'VIP', isDefault: true, creditLimit: 500_000 }]),
      getEffectiveUserPolicy: vi.fn().mockResolvedValue({
        groupId: null,
        groupName: null,
        badge: null,
        isDefaultGroup: false,
        isAssigned: false,
        expiresAt: null,
        discountPercent: 0,
        applyDiscountToCustomVolume: false,
        customPricePerGb: null,
        customPricePerDay: null,
        allowCatalogDiscounts: true,
        allowPromoCodes: true,
        allowCashback: true,
        allowLuckyWheel: true,
        allowCustomServiceName: false,
        creditLimit: 0,
      }),
    } as never;
    harness.mockServices.broadcastService = {
      listRecentJobs: vi.fn().mockResolvedValue({
        items: [
          { id: 'b1', status: 'queued', scheduledAt: new Date(Date.now() + 60_000).toISOString() },
        ],
        total: 1,
        page: 1,
        totalPages: 1,
        activeCount: 1,
      }),
    } as never;
    harness.mockServices.channelPostService = {
      listChannels: vi.fn().mockResolvedValue([
        { id: 'ch1', chatId: '@c1', title: 'C1', canPost: true },
        { id: 'ch2', chatId: '@c2', title: 'C2', canPost: false },
      ]),
    } as never;
    harness.mockServices.cleanupService = {
      listManualReview: vi.fn().mockResolvedValue([{ id: 'pi_mr_1' }]),
    } as never;

    app = await createWebAppServer(createTestConfig(), harness.mockServices, {
      serveStatic: false,
    });
    adminToken = app.jwt.sign({
      telegramId: TEST_ADMIN_ID,
      role: 'admin',
      firstName: 'Admin',
    });
    userToken = app.jwt.sign({
      telegramId: 55555,
      role: 'user',
      firstName: 'Customer',
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('sets CSP, Referrer-Policy, Permissions-Policy, X-Content-Type-Options, conditional HSTS, and Cache-Control: no-store on /api/*', async () => {
    // 1. SPA shell over HTTP (no HSTS, full CSP)
    const spaHttp = await app.inject({ method: 'GET', url: '/' });
    expect(spaHttp.statusCode).toBe(200);
    expect(spaHttp.headers['x-content-type-options']).toBe('nosniff');
    expect(spaHttp.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(spaHttp.headers['permissions-policy']).toBe(
      'camera=(), microphone=(), geolocation=(), payment=()'
    );
    expect(spaHttp.headers['content-security-policy']).toBe(SPA_CONTENT_SECURITY_POLICY);
    expect(spaHttp.headers['content-security-policy']).toContain('https://telegram.org');
    expect(spaHttp.headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(spaHttp.headers['strict-transport-security']).toBeUndefined();

    // 2. SPA fallback over HTTPS (via x-forwarded-proto) sets HSTS + CSP
    const spaHttps = await app.inject({
      method: 'GET',
      url: '/services/123',
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(spaHttps.statusCode).toBe(200);
    expect(spaHttps.headers['strict-transport-security']).toBe(
      'max-age=31536000; includeSubDomains'
    );
    expect(spaHttps.headers['content-security-policy']).toBe(SPA_CONTENT_SECURITY_POLICY);

    // 3. /api/* responses receive Cache-Control: no-store and security headers
    const apiRes = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(apiRes.statusCode).toBe(200);
    expect(apiRes.headers['cache-control']).toBe('no-store');
    expect(apiRes.headers['x-content-type-options']).toBe('nosniff');
    expect(apiRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(apiRes.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
  });

  it('compresses large JSON API responses with Brotli (br) and Gzip (gzip) via @fastify/compress', async () => {
    const brRes = await app.inject({
      method: 'GET',
      url: '/api/user/bootstrap',
      headers: {
        authorization: `Bearer ${userToken}`,
        'accept-encoding': 'br, gzip',
      },
    });
    expect(brRes.statusCode).toBe(200);
    expect(brRes.headers['content-encoding']).toBe('br');
    const decodedBr = JSON.parse(zlib.brotliDecompressSync(brRes.rawPayload).toString('utf8'));
    expect(decodedBr.profile?.user?.telegramId).toBe(55555);
    expect(Array.isArray(decodedBr.configs?.configs)).toBe(true);
    expect(Array.isArray(decodedBr.transactions?.transactions)).toBe(true);

    const gzipRes = await app.inject({
      method: 'GET',
      url: '/api/user/bootstrap',
      headers: {
        authorization: `Bearer ${userToken}`,
        'accept-encoding': 'gzip',
      },
    });
    expect(gzipRes.statusCode).toBe(200);
    expect(gzipRes.headers['content-encoding']).toBe('gzip');
    const decodedGzip = JSON.parse(zlib.gunzipSync(gzipRes.rawPayload).toString('utf8'));
    expect(decodedGzip.profile?.user?.telegramId).toBe(55555);
  });

  it('serves consolidated module badges via GET /api/admin/modules/summary in 1 request', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/modules/summary',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body).toMatchObject({
      gateways: {
        forappEnabled: true,
        forappUnmatchedCount: 2,
        nowpaymentsEnabled: false,
      },
      forcedJoin: {
        scope: 'purchase_and_trial',
        activeCount: 1,
      },
      bulkGift: { activeCount: 1 },
      userGroups: {
        totalCount: 1,
        defaultGroupName: 'VIP',
        creditVipCount: 1,
      },
      broadcasts: { runningCount: 1, scheduledCount: 1 },
      channels: { totalCount: 2, readyCount: 1 },
      cleanup: { manualReviewPendingCount: 1 },
      promos: { totalCount: 12, activeCount: 5, totalRedemptions: 37 },
      discounts: { totalCount: 2, activeCount: 1, scheduledCount: 1 },
    });

    // Non-admin rejected
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/admin/modules/summary',
      headers: { authorization: `Bearer ${userToken}` },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('compresses real static JS/CSS assets with Brotli when serveStatic is enabled', async () => {
    const staticRoot = path.resolve(process.cwd(), 'dist/webapp');
    const assetsDir = path.join(staticRoot, 'assets');
    if (!fs.existsSync(assetsDir)) return;
    const files = fs.readdirSync(assetsDir);
    const jsAsset = files.find((f) => /^index-.*\.js$/u.test(f));
    const cssAsset = files.find((f) => /^index-.*\.css$/u.test(f));
    if (!jsAsset || !cssAsset) return;

    const harness = createMockUserServices();
    const staticApp = await createWebAppServer(createTestConfig(), harness.mockServices, {
      serveStatic: true,
      staticRoot,
    });
    try {
      const jsRes = await staticApp.inject({
        method: 'GET',
        url: `/assets/${jsAsset}`,
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(jsRes.statusCode).toBe(200);
      expect(jsRes.headers['content-encoding']).toBe('br');
      expect(jsRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');

      const cssRes = await staticApp.inject({
        method: 'GET',
        url: `/assets/${cssAsset}`,
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(cssRes.statusCode).toBe(200);
      expect(cssRes.headers['content-encoding']).toBe('br');
    } finally {
      await staticApp.close();
    }
  });
});
