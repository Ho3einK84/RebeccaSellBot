import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import { createMockUserServices, createTestConfig } from './helpers/webappTestHarness.js';
import {
  formatDurationClock,
  formatPercent,
  formatShortDate,
  parseSafeCurrencyInput,
  parseSafeIntegerInput,
  sanitizeDisplayName,
} from '../../webapp/src/shared/lib/formatters.js';
import {
  countTelegramVisibleChars,
  createIdempotencyKey,
} from '../../webapp/src/shared/lib/idempotency.js';
import { ApiClientError } from '../../webapp/src/shared/lib/api.js';
import { mapApiErrorToMessage } from '../../webapp/src/shared/lib/errorMessages.js';
import { shouldRetryQuery } from '../../webapp/src/app/queryClient.js';
import { Providers } from '../../webapp/src/app/providers.js';
import { ServiceTrafficBar } from '../../webapp/src/features/user-portal/components/ServiceStatusTraffic.js';
import { AuthErrorScreen } from '../../webapp/src/features/auth/components/AuthErrorScreen.js';
import { BottomNav } from '../../webapp/src/shared/components/layout/BottomNav.js';
import { Button } from '../../webapp/src/shared/components/ui/Button.js';
import { Toast } from '../../webapp/src/shared/components/ui/Toast.js';
import { PanelCard } from '../../webapp/src/features/admin/panels/components/PanelCard.js';
import { UserTable } from '../../webapp/src/features/admin/users/components/UserTable.js';
import { UserMobileCard } from '../../webapp/src/features/admin/users/components/UserMobileCard.js';
import { coreFa } from '../../webapp/src/shared/i18n/locales/core-fa.js';
import { fa } from '../../webapp/src/shared/i18n/locales/fa.js';
import { LayoutDashboard } from 'lucide-react';

function renderSsr(element: React.ReactElement, locale: 'fa' | 'en' = 'fa'): string {
  return renderToStaticMarkup(React.createElement(Providers, { initialLocale: locale }, element));
}

describe('v0.9.0 WebApp Financial Safety, Formatters, RTL/A11y & Bundle Hygiene', () => {
  it('parses currency & integer inputs safely without 100x decimal-strip corruption (F-02)', () => {
    // Regression: `.replace(/[^\d]/g, '')` previously turned "50,000.00" into 5,000,000!
    expect(parseSafeCurrencyInput('50,000.00')).toBe(50_000);
    expect(parseSafeCurrencyInput('۵۰٬۰۰۰٫۰۰')).toBe(50_000);
    expect(parseSafeCurrencyInput(' 120_000 ')).toBe(120_000);
    expect(parseSafeCurrencyInput('50000.50')).toBeNull();
    expect(parseSafeCurrencyInput('-50000')).toBeNull();
    expect(parseSafeCurrencyInput('0')).toBeNull();
    expect(parseSafeCurrencyInput('0', { allowZero: true })).toBe(0);
    expect(parseSafeCurrencyInput('')).toBeNull();
    expect(parseSafeCurrencyInput('abc')).toBeNull();
    expect(parseSafeCurrencyInput('50,000', { max: 40_000 })).toBeNull();

    expect(parseSafeIntegerInput('30.00')).toBe(30);
    expect(parseSafeIntegerInput('۱۰', { min: 1, max: 365 })).toBe(10);
    expect(parseSafeIntegerInput('30.5')).toBeNull();
    expect(parseSafeIntegerInput('-5', { min: 0 })).toBeNull();
    expect(parseSafeIntegerInput('0', { min: 0 })).toBe(0);
    expect(parseSafeIntegerInput('0', { min: 1 })).toBeNull();
  });

  it('formats surrogate-pair emojis, percentages, clocks, HTML char counts & localized errors cleanly', () => {
    const emojiName = sanitizeDisplayName('👨‍👩‍👧‍👦 علی', null, 'Guest');
    expect(emojiName.initials).not.toContain('\uFFFD');
    expect(Array.from(emojiName.initials).length).toBeGreaterThan(0);

    expect(formatPercent(87, 'fa')).toBe('۸۷٪');
    expect(formatPercent(87, 'en')).toBe('87%');
    expect(formatDurationClock(125, 'fa')).toBe('۰۲:۰۵');
    expect(formatDurationClock(125, 'en')).toBe('02:05');

    // Date-only strings stay pinned to UTC calendar day; ISO timestamps don't crash
    expect(formatShortDate('2026-03-21', 'en')).toContain('21');
    expect(formatShortDate('2026-03-21T22:30:00.000Z', 'en').length).toBeGreaterThan(0);

    // Telegram caption visible length ignores HTML tags and collapses entities
    expect(countTelegramVisibleChars('<b>Hello</b> &amp; <i>world</i>')).toBe(13);
    expect(countTelegramVisibleChars('<b>Hi</b>', 'plain')).toBe(9);

    const k1 = createIdempotencyKey('bg');
    const k2 = createIdempotencyKey('bg');
    expect(k1).not.toBe(k2);
    expect(k1.startsWith('bg_')).toBe(true);

    // Localized API error sanitization
    const fakeT = (key: string) => `localized:${key}`;
    expect(
      mapApiErrorToMessage(new ApiClientError('Request timed out', 408, 'REQUEST_TIMEOUT'), fakeT)
    ).toBe('localized:common.networkError');
    expect(
      mapApiErrorToMessage(new ApiClientError('User is banned', 403, 'USER_BANNED'), fakeT)
    ).toBe('localized:user.accountBannedDesc');
    expect(
      mapApiErrorToMessage(new ApiClientError('HTTP 500 Internal Server Error', 500), fakeT)
    ).toBe('localized:common.networkError');
    expect(mapApiErrorToMessage(new Error('Failed to fetch'), fakeT)).toBe(
      'localized:common.error'
    );
  });

  it('skips React Query retries on non-408 4xx errors and retries transient 5xx/408 errors (F-30)', () => {
    expect(shouldRetryQuery(0, new ApiClientError('Bad Request', 400))).toBe(false);
    expect(shouldRetryQuery(0, new ApiClientError('Unauthorized', 401))).toBe(false);
    expect(shouldRetryQuery(0, new ApiClientError('Forbidden', 403))).toBe(false);
    expect(shouldRetryQuery(0, new ApiClientError('Not Found', 404))).toBe(false);
    expect(shouldRetryQuery(0, new ApiClientError('Conflict', 409))).toBe(false);
    expect(shouldRetryQuery(0, new ApiClientError('Timeout', 408))).toBe(true);
    expect(shouldRetryQuery(0, new ApiClientError('Unavailable', 503))).toBe(true);
    expect(shouldRetryQuery(1, new ApiClientError('Unavailable', 503))).toBe(false);
  });

  it('renders BiDi-safe Persian traffic bar, localized banned screen, responsive mobile cards & split locales', () => {
    // F-11: Persian traffic operands isolated in <bdi>
    const trafficHtml = renderSsr(
      React.createElement(ServiceTrafficBar, {
        usedTraffic: Math.round(68.4 * 1024 ** 3),
        dataLimit: 100 * 1024 ** 3,
        isLimited: false,
      }),
      'fa'
    );
    expect(trafficHtml).toContain('<bdi');
    expect(trafficHtml).toContain('از');
    expect(trafficHtml).toContain('۶۸٪');

    // F-08: Banned user sees localized Persian title/description + Support CTA, never raw English
    const bannedHtml = renderSsr(
      React.createElement(AuthErrorScreen, {
        error: 'User is banned',
        errorCode: 'USER_BANNED',
        supportUrl: 'https://t.me/rebecca_support',
        supportLabel: 'پشتیبانی ربکا',
      }),
      'fa'
    );
    expect(bannedHtml).toContain('مسدود');
    expect(bannedHtml).toContain('https://t.me/rebecca_support');
    expect(bannedHtml).not.toContain('User is banned');

    // F-09 & F-29: BottomNav uses safe-bottom-pad and omits conflicting aria-current on role="tab"
    const navHtml = renderSsr(
      React.createElement(BottomNav, {
        items: [{ id: 'dash', label: 'خانه', icon: LayoutDashboard }],
        activeId: 'dash',
        onChange: () => undefined,
        ariaLabel: 'ناوبری',
      }),
      'fa'
    );
    expect(navHtml).toContain('safe-bottom-pad');
    expect(navHtml).not.toContain('aria-current="page"');

    // F-10: PanelCard action row wraps cleanly at 360px
    const panelHtml = renderSsr(
      React.createElement(PanelCard, {
        panel: {
          id: 'p1',
          name: 'NL-Primary',
          baseUrl: 'https://panel.example.com',
          enabled: true,
          isDefault: false,
          healthy: true,
          activeConfigsCount: 12,
          packagesCount: 3,
          services: [],
          authMode: 'api_key',
        },
        isTesting: false,
        isDeleting: false,
        onTest: () => undefined,
        onToggle: () => undefined,
        onSetDefault: () => undefined,
        onEdit: () => undefined,
        onManageServices: () => undefined,
        onViewLimits: () => undefined,
        onDelete: () => undefined,
      }),
      'fa'
    );
    expect(panelHtml).toContain('flex-wrap');

    // F-25: UserTable switches to desktop table at lg: (1024px) & UserMobileCard isolates @username in <bdi dir="ltr">
    const tableHtml = renderSsr(
      React.createElement(UserTable, {
        users: [],
        onSelectUser: () => undefined,
        onOpenBalance: () => undefined,
        onCopyId: () => undefined,
        copiedId: null,
      }),
      'fa'
    );
    expect(tableHtml).toContain('hidden lg:block');

    const mobileCardHtml = renderSsr(
      React.createElement(UserMobileCard, {
        user: {
          id: 'u1',
          telegramId: 998877,
          username: 'very_long_telegram_username_example',
          firstName: 'Ali',
          lastName: 'Rezaei',
          balance: 100_000,
          reservedBalance: 0,
          activeSubscriptionCount: 1,
          totalSpend: 200_000,
          isBanned: false,
          createdAt: new Date().toISOString(),
        },
        onSelectUser: () => undefined,
        onOpenBalance: () => undefined,
        onCopyId: () => undefined,
        copiedId: null,
      }),
      'fa'
    );
    expect(mobileCardHtml).toContain('<bdi dir="ltr" class="block truncate text-start');

    // F-34: Core customer locale excludes admin subtree while full `fa` includes it
    expect('admin' in coreFa).toBe(false);
    expect('admin' in fa).toBe(true);
  });

  it('enforces F-01 chunk-reload guard, F-13 scroll perf CSS, F-16 contrast tokens & F-18 Modal invariants', () => {
    const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'webapp/src/main.tsx'), 'utf8');
    expect(mainSrc).not.toContain("sessionStorage.removeItem('rsbot_chunk_reloaded')");
    expect(mainSrc).toContain('CHUNK_RELOAD_GUARD_KEY');

    const cssSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/styles/app.css'),
      'utf8'
    );
    const cssWithoutComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssWithoutComments).not.toContain('background-attachment: fixed');
    expect(cssSrc).toContain('--rs-ok-ink:');
    expect(cssSrc).toContain('--rs-warn-ink:');
    expect(cssSrc).toContain('.safe-bottom-pad');
    expect(cssSrc).toContain('.rs-canvas-ambient-layer');

    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/components/ui/Modal.tsx'),
      'utf8'
    );
    expect(modalSrc).toContain('inert');
    expect(modalSrc).toContain('syncStackedModalInertness');
    expect(modalSrc).toContain('topAfterClose');
    expect(modalSrc).toContain('busy?: boolean');
    expect(modalSrc).not.toContain('document.body.style.overflow');

    // Button `icon` prop replaces leading icon with spinner while loading (no double-icon)
    const loadingBtnHtml = renderSsr(
      React.createElement(
        Button,
        { loading: true, icon: React.createElement('span', { 'data-testid': 'lead-icon' }, '★') },
        'Save'
      ),
      'fa'
    );
    expect(loadingBtnHtml).toContain('animate-spin');
    expect(loadingBtnHtml).not.toContain('data-testid="lead-icon"');

    // Error Toast announces assertively with role="alert"
    const errToastHtml = renderSsr(
      React.createElement(Toast, { message: 'Boom', type: 'error' }),
      'fa'
    );
    expect(errToastHtml).toContain('role="alert"');
    expect(errToastHtml).toContain('aria-live="assertive"');

    // Cache-isolation guard: lite panel pickers never poison PanelsTab `queryKeys.panels`
    for (const rel of [
      'webapp/src/features/admin/broadcast/BroadcastModal.tsx',
      'webapp/src/features/admin/cleanup/CleanupModal.tsx',
      'webapp/src/features/admin/users/components/ConfigCreateEditModal.tsx',
    ]) {
      const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      expect(src).toContain('queryKeys.panelsLite');
    }

    // CheckoutModal reset passes explicit null overrides (no stale closure) & readOnly input >=16px mobile
    const checkoutSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/features/user-portal/components/CheckoutModal.tsx'),
      'utf8'
    );
    expect(checkoutSrc).toContain(
      'createCheckoutSession({ promoCode: null, requestedUsername: null })'
    );
    expect(checkoutSrc).not.toContain('border text-xs font-mono bg-surface-2');

    // Contact verification invalidates trial query and guards double-fire
    const contactSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/shared/hooks/useTelegramContactVerification.ts'),
      'utf8'
    );
    expect(contactSrc).toContain('queryKeys.user.trial');
    expect(contactSrc).toContain('verifyingRef.current');

    // PromoService checks rejectIfExists BEFORE currentUses immutability errors
    const promoSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/domain/services/PromoService.ts'),
      'utf8'
    );
    expect(promoSrc.indexOf('if (params.rejectIfExists)')).toBeGreaterThan(-1);
    expect(promoSrc.indexOf('if (params.rejectIfExists)')).toBeLessThan(
      promoSrc.indexOf('PROMO_CODE_TYPE_IMMUTABLE_AFTER_REDEMPTION')
    );
  });
});

describe('v0.9.0 Phase 7 Backend API Integrity, Latency & Validation Fixes', () => {
  const ADMIN_ID = 12345;
  const USER_ID = 55555;
  let app: FastifyInstance;
  let adminToken: string;
  let userToken: string;
  let mockCreateBulkGift: ReturnType<typeof vi.fn>;
  let mockCancelBulkGift: ReturnType<typeof vi.fn>;
  let mockCreateBroadcast: ReturnType<typeof vi.fn>;
  let mockTestPanel: ReturnType<typeof vi.fn>;
  let mockGetNowPaymentsAdminConfig: ReturnType<typeof vi.fn>;
  let mockGetDashboardStats: ReturnType<typeof vi.fn>;
  let mockFindBasicProfilesByIds: ReturnType<typeof vi.fn>;
  let customVolumeAllowed = true;
  let forcedJoinScope: 'off' | 'all' = 'off';

  beforeAll(async () => {
    const harness = createMockUserServices();
    mockGetDashboardStats = vi.fn().mockResolvedValue({
      totalUsers: 10,
      totalActiveConfigs: 5,
      totalRevenue: 1_000_000,
      pendingReceipts: 2,
      todayRevenue: 50_000,
    });
    harness.mockServices.walletService.getDashboardStats = mockGetDashboardStats as never;
    mockFindBasicProfilesByIds = vi.fn(async (ids: number[]) => {
      const map = new Map<
        number,
        {
          telegramId: number;
          username: string | null;
          firstName: string | null;
          lastName: string | null;
        }
      >();
      for (const id of ids) {
        map.set(id, {
          telegramId: id,
          username: 'admin_batch',
          firstName: 'Admin',
          lastName: null,
        });
      }
      return map;
    });
    (harness.mockServices.userService as Record<string, unknown>).findBasicProfilesByIds =
      mockFindBasicProfilesByIds;
    harness.mockServices.walletService.approveTopup = vi.fn(async (receiptId: string) => {
      if (receiptId === 'ok_1') return { telegramId: USER_ID, amount: 50_000 };
      if (receiptId === 'missing_2') return null;
      throw new Error('DB transient error');
    }) as never;

    mockTestPanel = vi.fn().mockResolvedValue({ ok: true, latencyMs: 12 });
    harness.mockServices.panelRegistry.listPanels = vi.fn(() => [
      {
        id: 'p1',
        name: 'Primary',
        baseUrl: 'https://panel.example.com',
        enabled: true,
        isDefault: true,
        services: [],
      },
    ]) as never;
    harness.mockServices.panelRegistry.testConnection = mockTestPanel as never;

    mockGetNowPaymentsAdminConfig = vi.fn().mockResolvedValue({ enabled: true });
    harness.mockServices.automatedPaymentService = {
      isForAppEnabled: vi.fn(() => true),
      getForAppUnmatchedCount: vi.fn().mockResolvedValue(3),
      isNowPaymentsEnabled: vi.fn(() => true),
      getNowPaymentsAdminConfig: mockGetNowPaymentsAdminConfig,
      getActivePendingOrderForUser: vi.fn().mockResolvedValue(null),
    } as never;

    harness.mockServices.forcedJoinService = {
      getScope: vi.fn(() => forcedJoinScope),
      listChannels: vi.fn(() => []),
      checkMembership: vi.fn().mockResolvedValue({
        allowed: false,
        scope: 'all',
        missingChannels: [
          { id: 'ch1', channelId: '@test', title: 'Test', inviteLink: 'https://t.me/test' },
        ],
      }),
    } as never;

    const jobId = '11111111-1111-4111-8111-111111111111';
    mockCreateBulkGift = vi.fn().mockResolvedValue({
      id: jobId,
      actorTelegramId: ADMIN_ID,
      giftGb: 5,
      giftDays: 0,
      targetStatuses: '["active"]',
      panelId: null,
      serviceId: null,
      notifyMessage: null,
      status: 'queued',
      totalConfigs: 3,
      processedConfigs: 0,
      appliedConfigs: 0,
      skippedConfigs: 0,
      failedConfigs: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      startedAt: null,
      completedAt: null,
    });
    mockCancelBulkGift = vi.fn().mockResolvedValue(false);
    harness.mockServices.bulkGiftService = {
      listRecentJobs: vi.fn().mockResolvedValue({
        items: [],
        total: 0,
        page: 1,
        totalPages: 1,
        activeCount: 0,
      }),
      previewTargets: vi.fn().mockResolvedValue({ configCount: 3, userCount: 3 }),
      createJob: mockCreateBulkGift,
      getJob: vi.fn().mockResolvedValue({
        id: jobId,
        actorTelegramId: ADMIN_ID,
        giftGb: 5,
        giftDays: 0,
        targetStatuses: '["active"]',
        panelId: null,
        serviceId: null,
        notifyMessage: null,
        status: 'completed',
        totalConfigs: 3,
        processedConfigs: 3,
        appliedConfigs: 3,
        skippedConfigs: 0,
        failedConfigs: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        startedAt: new Date(),
        completedAt: new Date(),
      }),
      requestCancel: mockCancelBulkGift,
    } as never;

    mockCreateBroadcast = vi.fn().mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222',
      status: 'queued',
      recipientCount: 5,
    });
    harness.mockServices.broadcastService = {
      listRecentJobs: vi.fn().mockResolvedValue({
        items: [
          {
            id: 'b_sched',
            status: 'queued',
            scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
        total: 1,
        page: 1,
        totalPages: 1,
        activeCount: 1,
      }),
      countAudience: vi.fn().mockResolvedValue(5),
      createJob: mockCreateBroadcast,
    } as never;

    harness.mockServices.cleanupService = {
      listManualReview: vi.fn().mockResolvedValue([]),
      getOrphanSummary: vi.fn().mockResolvedValue({
        openTotal: 4,
        remoteUnbound: 3,
        localMissingRemote: 1,
        ignored: 0,
        resolved: 0,
      }),
      previewExpiredConfigs: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    } as never;

    const origGetSetting = harness.mockServices.translationService.getSetting;
    harness.mockServices.translationService.getSetting = vi.fn((key: string, def = '') => {
      if (key === 'custom_volume_enabled') return customVolumeAllowed ? 'true' : 'false';
      return origGetSetting(key, def);
    }) as never;

    app = await createWebAppServer(createTestConfig(), harness.mockServices, {
      serveStatic: false,
    });
    adminToken = app.jwt.sign({ telegramId: ADMIN_ID, role: 'admin' });
    userToken = app.jwt.sign({ telegramId: USER_ID, role: 'user' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 503 STATS_UNAVAILABLE instead of 200 { stats: null } when getDashboardStats fails (F-05)', async () => {
    mockGetDashboardStats.mockRejectedValueOnce(new Error('DB connection lost'));
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/stats',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('STATS_UNAVAILABLE');
  });

  it('uses lightweight gateway summary, separates scheduled broadcasts, and exposes openOrphansCount (F-22, F-23)', async () => {
    mockGetNowPaymentsAdminConfig.mockClear();
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/modules/summary',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(mockGetNowPaymentsAdminConfig).not.toHaveBeenCalled();
    const body = res.json();
    expect(body.gateways).toEqual({
      forappEnabled: true,
      forappUnmatchedCount: 3,
      nowpaymentsEnabled: true,
    });
    expect(body.broadcasts.scheduledCount).toBe(1);
    expect(body.broadcasts.inProgressCount).toBe(0);
    expect(body.cleanup.openOrphansCount).toBe(4);
  });

  it('allows valid admin Bearer JWT even when a stale non-admin session cookie is present (F-23)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/modules/summary',
      headers: {
        cookie: `session=${userToken}`,
        authorization: `Bearer ${adminToken}`,
      },
    });
    expect(res.statusCode).toBe(200);
  });

  it('exempts POST /api/user/locale from global forced-join lockout (F-23)', async () => {
    forcedJoinScope = 'all';
    try {
      const blockedProfile = await app.inject({
        method: 'GET',
        url: '/api/user/profile',
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(blockedProfile.statusCode).toBe(403);
      expect(blockedProfile.json().code).toBe('CHANNEL_JOIN_REQUIRED');

      const localeSwitch = await app.inject({
        method: 'POST',
        url: '/api/user/locale',
        headers: { authorization: `Bearer ${userToken}` },
        payload: { locale: 'en' },
      });
      expect(localeSwitch.statusCode).toBe(200);
    } finally {
      forcedJoinScope = 'off';
    }
  });

  it('skips live panel probes on GET /api/admin/panels?includeHealth=0 (F-22)', async () => {
    mockTestPanel.mockClear();
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/panels?includeHealth=0',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(mockTestPanel).not.toHaveBeenCalled();
  });

  it('forwards BulkGift referenceId idempotency and returns 409 when cancel is not possible (F-21, F-23)', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/admin/bulk-gift/jobs',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { giftGb: 5, giftDays: 0, targetStatuses: ['active'], referenceId: 'bg_idem_123' },
    });
    expect(createRes.statusCode).toBe(201);
    expect(mockCreateBulkGift).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: 'bg_idem_123' })
    );

    const cancelRes = await app.inject({
      method: 'POST',
      url: '/api/admin/bulk-gift/jobs/11111111-1111-4111-8111-111111111111/cancel',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(cancelRes.statusCode).toBe(409);
    expect(cancelRes.json().code).toBe('BULK_GIFT_NOT_CANCELLABLE');
  });

  it('rejects past broadcast scheduledAt and forwards idempotencyKey (F-21, F-37)', async () => {
    const pastRes = await app.inject({
      method: 'POST',
      url: '/api/admin/broadcasts',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        audience: 'all',
        message: 'Hello users',
        scheduledAt: new Date(Date.now() - 60_000).toISOString(),
      },
    });
    expect(pastRes.statusCode).toBe(400);
    expect(pastRes.json().code).toBe('SCHEDULED_AT_IN_PAST');

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/admin/broadcasts',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        audience: 'all',
        message: 'Hello users',
        idempotencyKey: 'bc_idem_999',
      },
    });
    expect(okRes.statusCode).toBe(201);
    expect(mockCreateBroadcast).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'bc_idem_999' })
    );
  });

  it('reports approvedCount, skippedCount & failedIds on receipt batch-action (F-23)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/receipts/batch-action',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        action: 'approve',
        ids: ['ok_1', 'missing_2', 'fad_skip_3', 'err_4'],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      success: true,
      approvedCount: 1,
      skippedCount: 2,
      failedIds: ['err_4'],
    });
  });

  it('enforces customVolumeEnabled on GET /api/user/quote, zero-amount add/deduct, and negative minDaysExpired (F-37)', async () => {
    customVolumeAllowed = false;
    try {
      const quoteRes = await app.inject({
        method: 'GET',
        url: '/api/user/quote?gb=20&days=30',
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(quoteRes.statusCode).toBe(403);
      expect(quoteRes.json().code).toBe('CUSTOM_VOLUME_DISABLED');
    } finally {
      customVolumeAllowed = true;
    }

    const zeroAddRes = await app.inject({
      method: 'POST',
      url: `/api/admin/users/${USER_ID}/balance`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { operation: 'add', amount: 0, reason: 'test' },
    });
    expect(zeroAddRes.statusCode).toBe(400);
    expect(zeroAddRes.json().code).toBe('INVALID_AMOUNT');

    const negCleanupRes = await app.inject({
      method: 'GET',
      url: '/api/admin/cleanup/expired-preview?minDaysExpired=-5',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(negCleanupRes.statusCode).toBe(400);
    expect(negCleanupRes.json().code).toBe('INVALID_MIN_DAYS_EXPIRED');
  });

  it('uses batch findBasicProfilesByIds on GET /api/admin/receipts/settings to avoid N+1 queries (F-40)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/receipts/settings',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(mockFindBasicProfilesByIds).toHaveBeenCalledWith([ADMIN_ID]);
    const body = res.json();
    expect(Array.isArray(body.adminProfiles)).toBe(true);
    expect(body.adminProfiles[0]).toEqual(
      expect.objectContaining({ telegramId: ADMIN_ID, username: 'admin_batch' })
    );
  });
});
