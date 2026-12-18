import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Bot } from 'grammy';
import {
  createWebAppServer,
  resolveHttpMetricsScope,
  WEBAPP_CSRF_HEADER,
  WEBAPP_CSRF_HEADER_VALUE,
} from '../../src/webapp/server/server.js';
import { sealSmartConnectToken } from '../../src/webapp/server/routes/connectRedirectRoutes.js';
import { createFastifyTelegramWebhookHandler } from '../../src/telegram/bot.js';
import type { MenuContext } from '../../src/telegram/types.js';
import { DomainRegistryService } from '../../src/domain/services/DomainRegistryService.js';
import { AutomatedPaymentService } from '../../src/domain/services/AutomatedPaymentService.js';
import { PaymentService } from '../../src/domain/services/PaymentService.js';
import { normalizeDomainInput } from '../../src/domain/services/domainVerification.js';
import { validateAdminSetting } from '../../src/telegram/admin/settings/validation.js';
import type { HealthSnapshot } from '../../src/infra/healthcheck.js';
import {
  createMockUserServices,
  createSignedInitData,
  createTestConfig,
  TEST_ADMIN_SESSION_SECRET,
  TEST_BOT_TOKEN,
} from './helpers/webappTestHarness.js';

const SUBPATH = '/bot1a2b3c4d5e6f';
const WEBHOOK_SECRET = 'tg_subpath_secret_token_987654';
const REBECCA_WEBHOOK_SECRET = 'reb_subpath_secret_123';

describe('Subpath Mounting (/bot1a2b3c4d5e6f) & Single-Port Unified Mode', () => {
  let staticDir: string;
  let app: FastifyInstance;
  let handledUpdates: unknown[];
  let healthState: HealthSnapshot;
  let rebeccaHandleMock: ReturnType<typeof vi.fn>;
  let forAppProcessMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsbot-subpath-spa-'));
    fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><head><title>Mini App</title></head><body><div id="root"></div><script type="module" src="./assets/app.js"></script></body></html>',
      'utf8'
    );
    fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log("rsbot");', 'utf8');

    handledUpdates = [];
    const bot = new Bot<MenuContext>(TEST_BOT_TOKEN, {
      botInfo: {
        id: 123456,
        is_bot: true,
        first_name: 'RebeccaSellBot',
        username: 'rebeccasell_test_bot',
        can_join_groups: false,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: true,
        has_topics_enabled: false,
        allows_users_to_create_topics: false,
      },
    });
    bot.use(async (ctx) => {
      handledUpdates.push(ctx.update);
    });

    const config = createTestConfig({
      NODE_ENV: 'production',
      EXTERNAL_APP_MODE: 'rebecca',
      UNIFIED_HTTP_SERVER: true,
      BOT_DELIVERY_MODE: 'webhook',
      APP_BASE_PATH: SUBPATH,
      WEBAPP_URL: `https://panel.example.com${SUBPATH}`,
      WEBHOOK_URL: `https://panel.example.com${SUBPATH}/webhook`,
      WEBHOOK_PATH: '/webhook',
      WEBHOOK_SECRET_TOKEN: WEBHOOK_SECRET,
      REBECCA_WEBHOOK_SECRET,
      REBECCA_WEBHOOK_PATH: '/api/rebecca-webhook',
      ADMIN_SESSION_SECRET: TEST_ADMIN_SESSION_SECRET,
      REGISTRY_DIR: path.join(staticDir, 'should-not-be-created'),
    });

    const telegramWebhookHandler = createFastifyTelegramWebhookHandler(bot, config);
    rebeccaHandleMock = vi.fn().mockResolvedValue({ statusCode: 200, processed: 1 });
    forAppProcessMock = vi.fn().mockResolvedValue({
      statusCode: 200,
      outcome: 'test_ok',
      enabled: true,
    });

    healthState = {
      state: 'ready',
      phase: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const userHarness = createMockUserServices();
    userHarness.mockServices.automatedPaymentService = {
      processForAppWebhook: forAppProcessMock,
      processNowPaymentsIpn: vi.fn().mockResolvedValue({ statusCode: 200, outcome: 'ignored' }),
    } as never;

    app = await createWebAppServer(config, userHarness.mockServices, {
      serveStatic: true,
      staticRoot: staticDir,
      telegramWebhookHandler,
      healthSnapshotProvider: () => healthState,
      rebeccaWebhookService: { handleWebhook: rebeccaHandleMock },
      probeDatabase: async () => undefined,
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(staticDir, { recursive: true, force: true });
  });

  it('redirects bare subpath to trailing slash (301) while preserving query string', async () => {
    const bare = await app.inject({ method: 'GET', url: SUBPATH });
    expect(bare.statusCode).toBe(301);
    expect(bare.headers.location).toBe(`${SUBPATH}/`);

    const withQuery = await app.inject({
      method: 'GET',
      url: `${SUBPATH}?tab=shop&config=uc_42`,
    });
    expect(withQuery.statusCode).toBe(301);
    expect(withQuery.headers.location).toBe(`${SUBPATH}/?tab=shop&config=uc_42`);
  });

  it('injects <meta name="rsbot-base-path"> on SPA index, deep routes, and serves static assets cleanly', async () => {
    const rootHtml = await app.inject({ method: 'GET', url: `${SUBPATH}/` });
    expect(rootHtml.statusCode).toBe(200);
    expect(rootHtml.headers['content-type']).toContain('text/html');
    expect(rootHtml.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    expect(rootHtml.body).toContain(`<meta name="rsbot-base-path" content="${SUBPATH}" />`);
    expect(rootHtml.body).toContain(`src="${SUBPATH}/assets/app.js"`);

    const deepSpa = await app.inject({ method: 'GET', url: `${SUBPATH}/services/uc_1` });
    expect(deepSpa.statusCode).toBe(200);
    expect(deepSpa.body).toContain(`<meta name="rsbot-base-path" content="${SUBPATH}" />`);
    expect(deepSpa.body).toContain(`src="${SUBPATH}/assets/app.js"`);

    const asset = await app.inject({ method: 'GET', url: `${SUBPATH}/assets/app.js` });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toContain('console.log("rsbot")');
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');

    const missingAsset = await app.inject({ method: 'GET', url: `${SUBPATH}/assets/missing.js` });
    expect(missingAsset.statusCode).toBe(404);

    const outsideSubpath = await app.inject({ method: 'GET', url: '/other-bot/' });
    expect(outsideSubpath.statusCode).toBe(404);
  });

  it('handles Telegram webhook on subpath with secret-token verification, method check, and CSRF exemption', async () => {
    const updatePayload = {
      update_id: 1001,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 999, type: 'private', first_name: 'Ali' },
        from: { id: 999, is_bot: false, first_name: 'Ali' },
        text: '/start',
      },
    };

    // Missing secret token -> 401
    const noSecret = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/webhook`,
      payload: updatePayload,
    });
    expect(noSecret.statusCode).toBe(401);

    // Wrong secret token -> 401
    const wrongSecret = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/webhook`,
      headers: { 'x-telegram-bot-api-secret-token': 'wrong-token' },
      payload: updatePayload,
    });
    expect(wrongSecret.statusCode).toBe(401);

    // Valid secret token (even with a session cookie present -> CSRF exempt!) -> 200
    const ok = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/webhook`,
      headers: {
        'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
        cookie: 'session=stale.jwt.cookie',
      },
      payload: updatePayload,
    });
    expect(ok.statusCode).toBe(200);
    expect(handledUpdates).toHaveLength(1);

    // Non-POST -> 405
    const getMethod = await app.inject({ method: 'GET', url: `${SUBPATH}/webhook` });
    expect(getMethod.statusCode).toBe(405);
  });

  it('routes ForApp and Rebecca webhooks under subpath with CSRF exemption', async () => {
    const forAppRes = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/api/webhooks/forapp`,
      headers: {
        'x-api-key': 'forapp_secret_key',
        cookie: 'session=unrelated.cookie',
      },
      payload: { test: true },
    });
    expect(forAppRes.statusCode).toBe(200);
    expect(forAppProcessMock).toHaveBeenCalledTimes(1);

    const rebRes = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/api/rebecca-webhook`,
      headers: {
        'x-webhook-secret': REBECCA_WEBHOOK_SECRET,
        cookie: 'session=unrelated.cookie',
      },
      payload: { event: 'user_limited', username: 'alice' },
    });
    expect(rebRes.statusCode).toBe(200);
    expect(rebeccaHandleMock).toHaveBeenCalledTimes(1);
  });

  it('serves SmartConnect GET /bot.../open handoff cleanly', async () => {
    const sealed = sealSmartConnectToken(
      { subUrl: 'https://sub.example.com/sub/abc123', label: 'MyVPN' },
      TEST_ADMIN_SESSION_SECRET
    );
    expect(sealed).toBeTruthy();

    const res = await app.inject({
      method: 'GET',
      url: `${SUBPATH}/open?app=happ&t=${encodeURIComponent(sealed!)}&lang=fa`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('happ://add/https://sub.example.com/sub/abc123');
  });

  it('scopes session cookie Path to /bot1a2b3c4d5e6f/ on login & logout and still enforces CSRF on subpath APIs', async () => {
    const initData = createSignedInitData({ userId: 55501, botToken: TEST_BOT_TOKEN });

    const authRes = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/api/auth/telegram-validate`,
      payload: { initData },
    });
    expect(authRes.statusCode).toBe(200);
    const setCookieHeader = String(authRes.headers['set-cookie'] ?? '');
    expect(setCookieHeader).toContain(`Path=${SUBPATH}/`);
    expect(setCookieHeader).toContain('HttpOnly');

    const cookieMatch = /session=([^;]+)/u.exec(setCookieHeader);
    expect(cookieMatch?.[1]).toBeTruthy();
    const cookieVal = cookieMatch![1]!;

    // Cookie-authenticated POST without CSRF header MUST be blocked (403)
    const csrfBlocked = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/api/user/locale`,
      headers: { cookie: `session=${cookieVal}` },
      payload: { locale: 'en' },
    });
    expect(csrfBlocked.statusCode).toBe(403);
    expect(csrfBlocked.json()).toMatchObject({ code: 'CSRF_FORBIDDEN' });

    // With valid CSRF header + allowed Origin -> succeeds
    const csrfAllowed = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/api/user/locale`,
      headers: {
        cookie: `session=${cookieVal}`,
        [WEBAPP_CSRF_HEADER]: WEBAPP_CSRF_HEADER_VALUE,
        origin: 'https://panel.example.com',
      },
      payload: { locale: 'en' },
    });
    expect(csrfAllowed.statusCode).toBe(200);

    // Logout clears cookie with the exact isolated subpath
    const logoutRes = await app.inject({
      method: 'POST',
      url: `${SUBPATH}/api/auth/logout`,
      headers: {
        cookie: `session=${cookieVal}`,
        [WEBAPP_CSRF_HEADER]: WEBAPP_CSRF_HEADER_VALUE,
        origin: 'https://panel.example.com',
      },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(String(logoutRes.headers['set-cookie'] ?? '')).toContain(`Path=${SUBPATH}/`);
  });

  it('serves root /healthz, /readyz, and loopback-only /metrics on the same unified server and never creates mesh registry dir', async () => {
    expect(fs.existsSync(path.join(staticDir, 'should-not-be-created'))).toBe(false);

    const healthz = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthz.statusCode).toBe(200);
    expect(healthz.json()).toMatchObject({ state: 'ready' });

    const readyOk = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyOk.statusCode).toBe(200);

    healthState = { ...healthState, state: 'starting', phase: 'database_migrations' };
    const readyStarting = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyStarting.statusCode).toBe(503);

    healthState = { ...healthState, state: 'ready', phase: 'running' };
    const degradedHarness = createMockUserServices();
    const degradedApp = await createWebAppServer(
      createTestConfig({
        EXTERNAL_APP_MODE: 'rebecca',
        UNIFIED_HTTP_SERVER: true,
        APP_BASE_PATH: SUBPATH,
        WEBAPP_URL: `https://panel.example.com${SUBPATH}`,
      }),
      degradedHarness.mockServices,
      {
        serveStatic: false,
        healthSnapshotProvider: () => ({
          state: 'ready',
          phase: 'running',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
        probeDatabase: async () => {
          throw new Error('DB_DOWN');
        },
      }
    );
    try {
      const readyDbDown = await degradedApp.inject({ method: 'GET', url: '/readyz' });
      expect(readyDbDown.statusCode).toBe(503);
    } finally {
      await degradedApp.close();
    }

    const metricsOk = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsOk.statusCode).toBe(200);
    expect(metricsOk.headers['content-type']).toContain('text/plain');

    const metricsProxied = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { 'x-forwarded-for': '203.0.113.5' },
    });
    expect(metricsProxied.statusCode).toBe(403);

    // Metrics scope handles both root and subpath endpoints cleanly
    expect(resolveHttpMetricsScope('/healthz', SUBPATH)).toBe('probe');
    expect(resolveHttpMetricsScope('/readyz', SUBPATH)).toBe('probe');
    expect(resolveHttpMetricsScope(`${SUBPATH}/api/health`, SUBPATH)).toBe('probe');
    expect(resolveHttpMetricsScope(`${SUBPATH}/api/user/profile`, SUBPATH)).toBe('api');
    expect(resolveHttpMetricsScope(`${SUBPATH}/assets/app.js`, SUBPATH)).toBe('static');
  });

  it('keeps DomainRegistryService disabled cleanly, preserves subpaths in AutomatedPaymentService & webapp_url validation', () => {
    const unwritable = path.join(staticDir, 'never-created-dir');
    const disabledRegistry = new DomainRegistryService(unwritable, 3_000, { enabled: false });
    expect(disabledRegistry.isEnabled()).toBe(false);
    expect(
      disabledRegistry.register({
        instance: 'x',
        domain: 'x.com',
        url: 'https://x.com',
        target: 'http://x:3002',
      })
    ).toBe(false);
    expect(disabledRegistry.getAll()).toEqual([]);
    expect(fs.existsSync(unwritable)).toBe(false);

    // AutomatedPaymentService preserves subpath in ForApp & NOWPayments webhook URLs
    const fakeTs = {
      getSetting: (k: string, fb = '') =>
        k === 'webapp_url' ? `https://panel.example.com${SUBPATH}/` : fb,
      getSettingBool: () => false,
    } as never;
    const paySvc = new AutomatedPaymentService({
      translationService: fakeTs,
      paymentService: new PaymentService(fakeTs),
      credentialSecret: 'a'.repeat(32),
    });
    expect(paySvc.resolveBaseUrl()).toBe(`https://panel.example.com${SUBPATH}`);
    expect(paySvc.getForAppWebhookUrl()).toBe(
      `https://panel.example.com${SUBPATH}/api/webhooks/forapp`
    );
    expect(paySvc.getNowPaymentsWebhookUrl()).toBe(
      `https://panel.example.com${SUBPATH}/api/webhooks/nowpayments`
    );

    // normalizeDomainInput with preserveBasePath & validateAdminSetting('webapp_url', ...)
    expect(
      normalizeDomainInput(`https://panel.example.com${SUBPATH}/`, { preserveBasePath: true })
    ).toEqual({
      valid: true,
      hostname: 'panel.example.com',
      url: `https://panel.example.com${SUBPATH}`,
    });
    expect(
      normalizeDomainInput('https://panel.example.com/bot/../etc', { preserveBasePath: true }).valid
    ).toBe(false);

    expect(validateAdminSetting('webapp_url', `https://panel.example.com${SUBPATH}/`)).toBe(
      `https://panel.example.com${SUBPATH}`
    );
    expect(validateAdminSetting('webapp_url', 'https://127.0.0.1/bot123')).toBeUndefined();
    expect(
      validateAdminSetting('webapp_url', 'https://panel.example.com/bot/../etc')
    ).toBeUndefined();
  });

  it('mounts explicit non-subpath WEBHOOK_URL accurately and never crashes if WEBHOOK_PATH collides with SPA root', async () => {
    const harness = createMockUserServices();
    const customHookApp = await createWebAppServer(
      createTestConfig({
        EXTERNAL_APP_MODE: 'rebecca',
        UNIFIED_HTTP_SERVER: true,
        BOT_DELIVERY_MODE: 'webhook',
        APP_BASE_PATH: SUBPATH,
        WEBAPP_URL: `https://panel.example.com${SUBPATH}`,
        WEBHOOK_URL: 'https://panel.example.com/custom-tg-hook',
        WEBHOOK_PATH: '/custom-tg-hook',
        WEBHOOK_SECRET_TOKEN: WEBHOOK_SECRET,
      }),
      harness.mockServices,
      {
        serveStatic: false,
        telegramWebhookHandler: async (_req, reply) => reply.code(200).send({ handled: true }),
      }
    );
    try {
      const ok = await customHookApp.inject({
        method: 'POST',
        url: '/custom-tg-hook',
        payload: { update_id: 42 },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ handled: true });

      const wrongPrefix = await customHookApp.inject({
        method: 'POST',
        url: `${SUBPATH}/custom-tg-hook`,
        payload: { update_id: 42 },
      });
      expect(wrongPrefix.statusCode).toBe(404);
    } finally {
      await customHookApp.close();
    }

    // Defensive check: even if WEBHOOK_PATH='/' is passed programmatically, createWebAppServer must not throw FST_ERR_DUPLICATED_ROUTE
    const rootHookApp = await createWebAppServer(
      createTestConfig({
        EXTERNAL_APP_MODE: 'rebecca',
        UNIFIED_HTTP_SERVER: true,
        BOT_DELIVERY_MODE: 'webhook',
        APP_BASE_PATH: SUBPATH,
        WEBAPP_URL: `https://panel.example.com${SUBPATH}`,
        WEBHOOK_URL: `https://panel.example.com${SUBPATH}/`,
        WEBHOOK_PATH: '/',
        WEBHOOK_SECRET_TOKEN: WEBHOOK_SECRET,
      }),
      harness.mockServices,
      {
        serveStatic: false,
        telegramWebhookHandler: async (_req, reply) => reply.code(200).send({ ok: true }),
      }
    );
    try {
      const spaGet = await rootHookApp.inject({ method: 'GET', url: `${SUBPATH}/` });
      expect(spaGet.statusCode).toBe(200);
    } finally {
      await rootHookApp.close();
    }
  });

  it('allows POST /<basePath>/api/user/forced-join/check to bypass userGuard when forced_join_scope=all', async () => {
    const harness = createMockUserServices();
    let isMember = false;
    const checkMembership = vi.fn(
      async (_telegramId: number, _action: string, opts?: { bypassCache?: boolean }) => {
        if (opts?.bypassCache && isMember) {
          return { allowed: true, scope: 'all' as const, missingChannels: [] };
        }
        return {
          allowed: isMember && Boolean(opts?.bypassCache),
          scope: 'all' as const,
          missingChannels:
            isMember && opts?.bypassCache
              ? []
              : [
                  {
                    id: 'ch1',
                    channelId: '@test_chan',
                    title: 'Test Channel',
                    inviteLink: 'https://t.me/test_chan',
                  },
                ],
        };
      }
    );
    harness.mockServices.forcedJoinService = {
      getScope: vi.fn(() => 'all' as const),
      checkMembership,
    } as never;

    const fjApp = await createWebAppServer(
      createTestConfig({
        EXTERNAL_APP_MODE: 'rebecca',
        UNIFIED_HTTP_SERVER: true,
        APP_BASE_PATH: SUBPATH,
        WEBAPP_URL: `https://panel.example.com${SUBPATH}`,
      }),
      harness.mockServices,
      { serveStatic: false }
    );

    try {
      const userToken = fjApp.jwt.sign({
        telegramId: 55555,
        role: 'user',
        firstName: 'SubpathUser',
      });

      // Normal user endpoint is blocked while not a member
      const blockedProfile = await fjApp.inject({
        method: 'GET',
        url: `${SUBPATH}/api/user/profile`,
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(blockedProfile.statusCode).toBe(403);
      expect(blockedProfile.json()).toMatchObject({ code: 'CHANNEL_JOIN_REQUIRED' });

      // User joins the channel and triggers explicit re-check under APP_BASE_PATH
      isMember = true;
      const recheck = await fjApp.inject({
        method: 'POST',
        url: `${SUBPATH}/api/user/forced-join/check`,
        headers: { authorization: `Bearer ${userToken}` },
        payload: { action: 'any' },
      });
      expect(recheck.statusCode).toBe(200);
      expect(recheck.json()).toMatchObject({ joined: true, scope: 'all', channels: [] });
      expect(checkMembership).toHaveBeenLastCalledWith(55555, 'any', { bypassCache: true });
    } finally {
      await fjApp.close();
    }
  });
});
