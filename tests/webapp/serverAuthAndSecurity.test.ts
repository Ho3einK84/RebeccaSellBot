import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { validateTelegramInitData } from '../../src/webapp/server/auth.js';
import {
  createWebAppServer,
  extractClientIdentity,
  isStaticAssetPath,
  resolveCorsAllowlist,
  resolveCorsOptions,
  resolveHttpMetricsScope,
  resolveRateLimitKey,
  resolveTrustProxy,
  WEBAPP_CSRF_HEADER,
  WEBAPP_CSRF_HEADER_VALUE,
} from '../../src/webapp/server/server.js';
import { ConfigSuspendedByAdminError } from '../../src/domain/services/ConfigService.js';
import { AutomatedPaymentError } from '../../src/domain/services/AutomatedPaymentService.js';
import { PaymentOrderAlreadyCompletedError } from '../../src/domain/services/WalletService.js';
import { DomainRegistryService } from '../../src/domain/services/DomainRegistryService.js';
import { metrics } from '../../src/infra/metrics.js';
import type { Config } from '../../src/infra/config.js';
import type { BotServices } from '../../src/telegram/types.js';
import {
  CSRF_TEST_HEADERS,
  TEST_BOT_TOKEN,
  createMockBaseServices,
  createMockUserServices,
  createResettableRateLimitStore,
  createSignedInitData,
  createTestConfig,
} from './helpers/webappTestHarness.js';

describe('WebApp Server Auth, Security & Mesh Proxy', () => {
  describe('validateTelegramInitData', () => {
    const testBotToken = '123456789:ABCDefghIJKLmnOPqrstUVwxyz';
    const validUser = {
      id: 987654321,
      first_name: 'Test',
      last_name: 'Admin',
      username: 'testadmin',
    };

    it('validates authentic and fresh initData correctly', () => {
      const now = Math.floor(Date.now() / 1000);
      const rawInitData = createSignedInitData({
        botToken: testBotToken,
        fields: {
          auth_date: String(now - 60),
          query_id: 'AAHdF6IQAAAAAN0XohD_xxxx',
          user: JSON.stringify(validUser),
        },
      });

      const result = validateTelegramInitData(rawInitData, testBotToken);
      expect(result).not.toBeNull();
      expect(result?.user.id).toBe(987654321);
      expect(result?.user.username).toBe('testadmin');
      expect(result?.authDate).toBe(now - 60);
      expect(result?.queryId).toBe('AAHdF6IQAAAAAN0XohD_xxxx');
    });

    it('rejects tampered hash with timingSafeEqual', () => {
      const now = Math.floor(Date.now() / 1000);
      const rawInitData = createSignedInitData({
        botToken: testBotToken,
        tamperHash: true,
        fields: {
          auth_date: String(now),
          user: JSON.stringify(validUser),
        },
      });

      expect(validateTelegramInitData(rawInitData, testBotToken)).toBeNull();
    });

    it('rejects tampered payload fields', () => {
      const now = Math.floor(Date.now() / 1000);
      const rawInitData = createSignedInitData({
        botToken: testBotToken,
        fields: {
          auth_date: String(now),
          user: JSON.stringify(validUser),
        },
      });

      const tampered = rawInitData.replace('987654321', '111111111');
      expect(validateTelegramInitData(tampered, testBotToken)).toBeNull();
    });

    it('rejects expired auth_date (older than 24 hours)', () => {
      const now = Math.floor(Date.now() / 1000);
      const rawInitData = createSignedInitData({
        botToken: testBotToken,
        fields: {
          auth_date: String(now - 86_500),
          user: JSON.stringify(validUser),
        },
      });

      expect(validateTelegramInitData(rawInitData, testBotToken)).toBeNull();
    });

    it('rejects future auth_date (> 5 minutes in future)', () => {
      const now = Math.floor(Date.now() / 1000);
      const rawInitData = createSignedInitData({
        botToken: testBotToken,
        fields: {
          auth_date: String(now + 600),
          user: JSON.stringify(validUser),
        },
      });

      expect(validateTelegramInitData(rawInitData, testBotToken)).toBeNull();
    });

    it('rejects missing hash, empty string, or malformed user JSON', () => {
      expect(validateTelegramInitData('', testBotToken)).toBeNull();
      expect(validateTelegramInitData('auth_date=123456&user={}', testBotToken)).toBeNull();
      expect(
        validateTelegramInitData(
          createSignedInitData({
            botToken: testBotToken,
            fields: {
              auth_date: String(Math.floor(Date.now() / 1000)),
              user: 'not-valid-json',
            },
          }),
          testBotToken
        )
      ).toBeNull();
    });

    it('rejects empty or non-string botToken before deriving HMAC secret', () => {
      const rawInitData = createSignedInitData({ botToken: testBotToken });
      expect(validateTelegramInitData(rawInitData, '')).toBeNull();
      expect(validateTelegramInitData(rawInitData, '   ')).toBeNull();
      expect(validateTelegramInitData(rawInitData, null as unknown as string)).toBeNull();
    });

    it('rejects duplicate parameter keys (parameter pollution defense)', () => {
      const now = Math.floor(Date.now() / 1000);
      const signed = createSignedInitData({
        botToken: testBotToken,
        fields: {
          auth_date: String(now),
          user: JSON.stringify(validUser),
        },
      });
      const polluted = `${signed}&user=${encodeURIComponent(JSON.stringify({ id: 1 }))}`;
      expect(validateTelegramInitData(polluted, testBotToken)).toBeNull();
    });

    it('rejects array or invalid user ID payloads inside signed user JSON', () => {
      const now = Math.floor(Date.now() / 1000);
      const arrayUserInitData = createSignedInitData({
        botToken: testBotToken,
        fields: {
          auth_date: String(now),
          user: JSON.stringify([123, 'bad']),
        },
      });
      const zeroIdInitData = createSignedInitData({
        botToken: testBotToken,
        fields: {
          auth_date: String(now),
          user: JSON.stringify({ id: 0, first_name: 'Bad' }),
        },
      });

      expect(validateTelegramInitData(arrayUserInitData, testBotToken)).toBeNull();
      expect(validateTelegramInitData(zeroIdInitData, testBotToken)).toBeNull();
    });
  });

  describe('Auth & Locale Endpoints', () => {
    let app: FastifyInstance;
    let mockUserService: ReturnType<typeof createMockBaseServices>['mockUserService'];
    let mockTranslationService: ReturnType<typeof createMockBaseServices>['mockTranslationService'];
    const rateLimits = createResettableRateLimitStore();

    beforeAll(async () => {
      const base = createMockBaseServices();
      mockUserService = base.mockUserService;
      mockTranslationService = base.mockTranslationService;
      app = await createWebAppServer(createTestConfig(), base.mockServices, {
        serveStatic: false,
        rateLimitStore: rateLimits.Store,
      });
    });

    afterAll(async () => {
      if (app) await app.close();
    });

    beforeEach(() => {
      vi.clearAllMocks();
      rateLimits.reset();
      mockTranslationService.getSettingBool.mockImplementation(
        (key: string, defaultValue = false) => {
          if (key === 'language_selection_enabled') return true;
          if (key === 'webapp_enabled') return true;
          return defaultValue;
        }
      );
    });

    it('authenticates admin user, sets session cookie, and returns Bearer token', async () => {
      const initData = createSignedInitData({ userId: 12345, botToken: TEST_BOT_TOKEN });

      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.role).toBe('admin');
      expect(body.user.id).toBe(12345);
      expect(typeof body.token).toBe('string');
      expect(body.token.length).toBeGreaterThan(10);
      expect(response.cookies.some((c) => c.name === 'session')).toBe(true);

      const localeResponse = await app.inject({
        method: 'POST',
        url: '/api/user/locale',
        headers: {
          authorization: `Bearer ${body.token}`,
        },
        payload: { locale: 'en' },
      });
      expect(localeResponse.statusCode).toBe(200);
      expect(mockUserService.updateLocale).toHaveBeenCalledWith(12345, 'en');
    });

    it('authenticates regular user with user role, returning token, locale and settings', async () => {
      const initData = createSignedInitData({ userId: 55555, botToken: TEST_BOT_TOKEN });

      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.role).toBe('user');
      expect(body.user.id).toBe(55555);
      expect(typeof body.token).toBe('string');
      expect(body.locale).toBe('en');
      expect(body.languageSelectionEnabled).toBe(true);
      expect(response.cookies.some((c) => c.name === 'session')).toBe(true);
    });

    it('falls back to default locale if user has no stored locale', async () => {
      const initData = createSignedInitData({ userId: 99999, botToken: TEST_BOT_TOKEN });

      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.locale).toBe('fa');
      expect(body.languageSelectionEnabled).toBe(true);
    });

    it('rejects invalid or tampered initData with 401', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData: 'auth_date=123&user={}&hash=fakehash' },
      });

      expect(response.statusCode).toBe(401);
    });

    it('enforces per-route strict rate limiting on POST /api/auth/telegram-validate (429 after 10 attempts)', async () => {
      const initData = createSignedInitData({ userId: 55555, botToken: TEST_BOT_TOKEN });

      for (let i = 0; i < 10; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/telegram-validate',
          payload: { initData },
        });
        expect(res.statusCode).toBe(200);
      }

      const rateLimited = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData },
      });
      expect(rateLimited.statusCode).toBe(429);
    });

    describe('POST /api/user/locale', () => {
      it('returns 401 for unauthenticated request', async () => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/user/locale',
          payload: { locale: 'en' },
        });
        expect(response.statusCode).toBe(401);
      });

      it('returns 400 for invalid locale value', async () => {
        const token = app.jwt.sign({ telegramId: 55555, role: 'user' });
        const response = await app.inject({
          method: 'POST',
          url: '/api/user/locale',
          headers: { authorization: `Bearer ${token}` },
          payload: { locale: 'invalid' },
        });
        expect(response.statusCode).toBe(400);
      });

      it('updates user locale when language_selection_enabled is true', async () => {
        const token = app.jwt.sign({ telegramId: 55555, role: 'user' });
        const response = await app.inject({
          method: 'POST',
          url: '/api/user/locale',
          headers: { authorization: `Bearer ${token}` },
          payload: { locale: 'en' },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ success: true, locale: 'en' });
        expect(mockUserService.updateLocale).toHaveBeenCalledWith(55555, 'en');
      });

      it('returns 403 when language_selection_enabled is false', async () => {
        const token = app.jwt.sign({ telegramId: 55555, role: 'user' });
        mockTranslationService.getSettingBool.mockImplementation((key: string) => {
          if (key === 'language_selection_enabled') return false;
          return true;
        });

        const response = await app.inject({
          method: 'POST',
          url: '/api/user/locale',
          headers: { authorization: `Bearer ${token}` },
          payload: { locale: 'en' },
        });
        expect(response.statusCode).toBe(403);
        expect(response.json().error).toContain('disabled');
      });

      it('enforces live adminService.isAdmin check instead of trusting stale JWT role=admin on /api/user/locale', async () => {
        // User 55555 is NOT a live admin, even if holding a signed JWT with role: 'admin'
        const staleAdminToken = app.jwt.sign({ telegramId: 55555, role: 'admin' });
        mockTranslationService.getSetting.mockImplementation((key: string, fallback = '') => {
          if (key === 'registration_mode') return 'closed';
          return fallback;
        });
        mockUserService.exists.mockResolvedValueOnce(false);
        mockUserService.findProfile.mockResolvedValueOnce(null);

        const res = await app.inject({
          method: 'POST',
          url: '/api/user/locale',
          headers: { authorization: `Bearer ${staleAdminToken}` },
          payload: { locale: 'en' },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe('REGISTRATION_CLOSED');
      });
    });
  });

  describe('Server Security — CORS, trustProxy, JWT Identity & Rate Limiting', () => {
    const baseConfig = createTestConfig({
      WEBAPP_URL: 'https://app.example.com',
      WEBHOOK_URL: 'https://webhook.example.com/bot',
    } as Partial<Config>);

    const { mockServices } = createMockBaseServices();

    describe('CORS Fail-Closed Semantics', () => {
      it('resolves allowlist from WEBAPP_URL and WEBHOOK_URL', () => {
        const allowlist = resolveCorsAllowlist(baseConfig);
        expect(allowlist).toContain('https://app.example.com');
        expect(allowlist).toContain('https://webhook.example.com');
        expect(allowlist).toHaveLength(2);
      });

      it('returns empty array when no URLs are configured (fail-closed)', () => {
        const emptyConfig = createTestConfig({
          WEBAPP_URL: '',
          WEBHOOK_URL: '',
        } as Partial<Config>);
        expect(resolveCorsAllowlist(emptyConfig)).toEqual([]);

        const corsOpts = resolveCorsOptions(emptyConfig);
        expect(corsOpts.origin).toBe(false);
        expect(corsOpts.credentials).toBe(false);
      });

      it('allows wildcard only via explicit opt-in and NEVER with credentials', () => {
        const wildcardConfig = createTestConfig({
          WEBAPP_URL: 'https://app.example.com',
          CORS_ALLOW_ALL: 'true',
        } as Partial<Config>);
        const corsOpts = resolveCorsOptions(wildcardConfig);
        expect(corsOpts.origin).toBe('*');
        expect(corsOpts.credentials).toBe(false);
      });

      it('permits authorized origin with credentials: true', async () => {
        const app = await createWebAppServer(baseConfig, mockServices, { serveStatic: false });
        try {
          const res = await app.inject({
            method: 'OPTIONS',
            url: '/api/caddy-check',
            headers: {
              origin: 'https://app.example.com',
              'access-control-request-method': 'GET',
            },
          });
          expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
          expect(res.headers['access-control-allow-credentials']).toBe('true');
        } finally {
          await app.close();
        }
      });

      it('rejects unauthorized origin by omitting Access-Control-Allow-Origin', async () => {
        const app = await createWebAppServer(baseConfig, mockServices, { serveStatic: false });
        try {
          const res = await app.inject({
            method: 'OPTIONS',
            url: '/api/caddy-check',
            headers: {
              origin: 'https://evil-attacker.com',
              'access-control-request-method': 'GET',
            },
          });
          expect(res.headers['access-control-allow-origin']).toBeUndefined();
        } finally {
          await app.close();
        }
      });

      it('fail-closed: rejects all origins when allowlist is empty', async () => {
        const emptyConfig = createTestConfig({
          WEBAPP_URL: '',
          WEBHOOK_URL: '',
        } as Partial<Config>);
        const app = await createWebAppServer(emptyConfig, mockServices, { serveStatic: false });
        try {
          const res = await app.inject({
            method: 'OPTIONS',
            url: '/api/caddy-check',
            headers: {
              origin: 'https://app.example.com',
              'access-control-request-method': 'GET',
            },
          });
          expect(res.headers['access-control-allow-origin']).toBeUndefined();
        } finally {
          await app.close();
        }
      });
    });

    describe('trustProxy, Verified JWT Identity & Rate Limit Keys', () => {
      it('constrains default trustProxy to Caddy / loopback / private subnets instead of arbitrary true', () => {
        const trusted = resolveTrustProxy(baseConfig);
        expect(Array.isArray(trusted)).toBe(true);
        expect(trusted).toContain('127.0.0.1');
        expect(trusted).toContain('::1');
        expect(trusted).toContain('10.0.0.0/8');
        expect(trusted).toContain('172.16.0.0/12');
        expect(trusted).toContain('192.168.0.0/16');
      });

      it('extracts user:<telegramId> for verified userSession or cryptographically verified JWT', async () => {
        const app = await createWebAppServer(baseConfig, mockServices, { serveStatic: false });
        try {
          const validToken = app.jwt.sign({ telegramId: 443322, role: 'user' });

          const sessionReq = {
            userSession: { telegramId: 98765, role: 'user' },
            ip: '198.51.100.20',
            headers: {},
            raw: { socket: { remoteAddress: '198.51.100.20' } },
          } as unknown as FastifyRequest;
          expect(extractClientIdentity(sessionReq)).toBe('user:98765');

          const cookieReq = {
            cookies: { session: validToken },
            headers: {},
            ip: '198.51.100.20',
            server: app,
            raw: { socket: { remoteAddress: '198.51.100.20' } },
          } as unknown as FastifyRequest;
          expect(extractClientIdentity(cookieReq)).toBe('user:443322');

          const mixedCaseBearerReq = {
            cookies: {},
            headers: { authorization: `bEaReR ${validToken}` },
            ip: '198.51.100.20',
            server: app,
            raw: { socket: { remoteAddress: '198.51.100.20' } },
          } as unknown as FastifyRequest;
          expect(extractClientIdentity(mixedCaseBearerReq)).toBe('user:443322');
        } finally {
          await app.close();
        }
      });

      it('rejects forged, wrong-secret, or non-positive JWT identities and falls back to ip:<ip>', async () => {
        const app = await createWebAppServer(baseConfig, mockServices, { serveStatic: false });
        const wrongSecretApp = await createWebAppServer(
          createTestConfig({
            ADMIN_SESSION_SECRET: 'wrong_secret_definitely_different_from_real_32',
          }),
          mockServices,
          { serveStatic: false }
        );
        try {
          const forgedToken = wrongSecretApp.jwt.sign({ telegramId: 55555, role: 'user' });
          const zeroIdToken = app.jwt.sign({ telegramId: 0, role: 'user' });

          const forgedReq = {
            cookies: { session: forgedToken },
            headers: { authorization: `Bearer ${forgedToken}` },
            ip: '203.0.113.50',
            server: app,
            raw: { socket: { remoteAddress: '203.0.113.50' } },
          } as unknown as FastifyRequest;
          expect(extractClientIdentity(forgedReq)).toBe('ip:203.0.113.50');

          const zeroIdReq = {
            cookies: { session: zeroIdToken },
            headers: {},
            ip: '203.0.113.51',
            server: app,
            raw: { socket: { remoteAddress: '203.0.113.51' } },
          } as unknown as FastifyRequest;
          expect(extractClientIdentity(zeroIdReq)).toBe('ip:203.0.113.51');
        } finally {
          await wrongSecretApp.close();
          await app.close();
        }
      });

      it('isolates forged-JWT callers from legitimate user rate-limit buckets in live Fastify server', async () => {
        const app = await createWebAppServer(baseConfig, mockServices, { serveStatic: false });
        const wrongApp = await createWebAppServer(
          createTestConfig({
            ADMIN_SESSION_SECRET: 'attacker_forged_secret_at_least_32_characters!!',
          }),
          mockServices,
          { serveStatic: false }
        );
        try {
          let customHits = 0;
          app.get(
            '/api/test-rate-limit',
            { config: { rateLimit: { max: 2, timeWindow: '1 minute' } } },
            async () => {
              customHits += 1;
              return { hits: customHits };
            }
          );

          const forgedToken = wrongApp.jwt.sign({ telegramId: 55555, role: 'user' });
          const legitimateToken = app.jwt.sign({ telegramId: 55555, role: 'user' });

          // Attacker exhausts IP rate-limit using a forged token claiming telegramId=55555
          expect(
            (
              await app.inject({
                method: 'GET',
                url: '/api/test-rate-limit',
                headers: { authorization: `Bearer ${forgedToken}` },
              })
            ).statusCode
          ).toBe(200);
          expect(
            (
              await app.inject({
                method: 'GET',
                url: '/api/test-rate-limit',
                headers: { authorization: `Bearer ${forgedToken}` },
              })
            ).statusCode
          ).toBe(200);
          expect(
            (
              await app.inject({
                method: 'GET',
                url: '/api/test-rate-limit',
                headers: { authorization: `Bearer ${forgedToken}` },
              })
            ).statusCode
          ).toBe(429);

          // Real user 55555 still has their own untouched rate-limit bucket!
          const legitRes = await app.inject({
            method: 'GET',
            url: '/api/test-rate-limit',
            headers: { authorization: `Bearer ${legitimateToken}` },
          });
          expect(legitRes.statusCode).toBe(200);
        } finally {
          await wrongApp.close();
          await app.close();
        }
      });

      it('differentiates rate limit keys per-route and per-identity', () => {
        const reqProfileUser1 = {
          routeOptions: { url: '/api/user/profile' },
          userSession: { telegramId: 1001 },
          ip: '203.0.113.1',
        } as unknown as FastifyRequest;

        const reqConfigsUser1 = {
          routeOptions: { url: '/api/user/configs' },
          userSession: { telegramId: 1001 },
          ip: '203.0.113.1',
        } as unknown as FastifyRequest;

        const reqProfileUser2 = {
          routeOptions: { url: '/api/user/profile' },
          userSession: { telegramId: 1002 },
          ip: '203.0.113.1',
        } as unknown as FastifyRequest;

        const reqProfileAnon = {
          routeOptions: { url: '/api/user/profile' },
          ip: '203.0.113.1',
          raw: { socket: { remoteAddress: '203.0.113.1' } },
        } as unknown as FastifyRequest;

        const keyProfile1 = resolveRateLimitKey(reqProfileUser1);
        const keyConfigs1 = resolveRateLimitKey(reqConfigsUser1);
        const keyProfile2 = resolveRateLimitKey(reqProfileUser2);
        const keyProfileAnon = resolveRateLimitKey(reqProfileAnon);

        expect(keyProfile1).toBe('/api/user/profile:user:1001');
        expect(keyConfigs1).toBe('/api/user/configs:user:1001');
        expect(keyProfile2).toBe('/api/user/profile:user:1002');
        expect(keyProfileAnon).toBe('/api/user/profile:ip:203.0.113.1');

        expect(keyProfile1).not.toBe(keyConfigs1);
        expect(keyProfile1).not.toBe(keyProfile2);
        expect(keyProfile1).not.toBe(keyProfileAnon);
      });
    });
  });

  describe('Caddy TLS Check & Multi-Instance Mesh Reverse Proxy', () => {
    let tempRegistryDir: string;
    let registryService: DomainRegistryService;
    let mainApp: FastifyInstance;
    let shop2App: FastifyInstance;
    let shop2Port: number;
    let mainSettingOverride: string | undefined;

    beforeAll(async () => {
      tempRegistryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsbot-mesh-test-'));
      registryService = new DomainRegistryService(tempRegistryDir);

      const shop2Config: Config = createTestConfig({
        BOT_TOKEN: '11111:shop2_token',
        DATABASE_URL: 'postgres://rsbot_user:pass@localhost:5432/rsbot_shop2',
        PANEL_CREDENTIALS_KEY: 'a'.repeat(64),
        INSTANCE_NAME: 'shop2',
        WEBHOOK_HOST_PORT: 3000,
        WEBAPP_PORT: 0,
        WEBAPP_HOST_PORT: 3003,
        WEBAPP_HOST: '127.0.0.1',
        WEBAPP_URL: 'https://shop2.example.com',
        ADMIN_SESSION_SECRET: 'b'.repeat(32),
        REGISTRY_DIR: tempRegistryDir,
      } as Partial<Config>);

      const { mockServices: shop2Services } = createMockBaseServices({
        translationService: {
          getDefaultLocale: () => 'fa',
          getSetting: (key: string) => (key === 'webapp_url' ? 'https://shop2.example.com' : ''),
          getSettingBool: (key: string) => key === 'webapp_enabled',
        } as any,
        adminService: { adminIds: [12345], isAdmin: () => true } as any,
        webAppUrl: 'https://shop2.example.com',
        domainRegistryService: registryService,
        adminIds: [12345],
        isAdmin: () => true,
      } as Partial<BotServices>);

      shop2App = await createWebAppServer(shop2Config, shop2Services);
      shop2App.get('/api/test-shop2', async (_req, reply) => {
        return reply.send({ instance: 'shop2', message: 'Hello from shop2!' });
      });
      shop2App.get('/api/caddy-check-other', async (_req, reply) => {
        return reply.send({ instance: 'shop2', path: '/api/caddy-check-other' });
      });
      shop2App.get('/api/inspect-headers', async (req, reply) => {
        return reply.send({ headers: req.headers });
      });

      const shop2Address = await shop2App.listen({ port: 0, host: '127.0.0.1' });
      shop2Port = Number(new URL(shop2Address).port);

      registryService.register({
        instance: 'shop2',
        domain: 'shop2.example.com',
        url: 'https://shop2.example.com',
        target: `http://127.0.0.1:${shop2Port}`,
        hostPort: 3003,
      });

      const mainConfig: Config = createTestConfig({
        BOT_TOKEN: '22222:main_token',
        DATABASE_URL: 'postgres://rsbot_user:pass@localhost:5432/rsbot_main',
        PANEL_CREDENTIALS_KEY: 'a'.repeat(64),
        INSTANCE_NAME: 'main',
        WEBHOOK_HOST_PORT: 3000,
        WEBAPP_PORT: 0,
        WEBAPP_HOST_PORT: 3002,
        WEBAPP_HOST: '127.0.0.1',
        WEBAPP_URL: 'https://main.example.com',
        ADMIN_SESSION_SECRET: 'c'.repeat(32),
        REGISTRY_DIR: tempRegistryDir,
      } as Partial<Config>);

      const { mockServices: mainServices } = createMockBaseServices({
        translationService: {
          getDefaultLocale: () => 'fa',
          getSetting: (key: string) =>
            key === 'webapp_url' ? (mainSettingOverride ?? 'https://main.example.com') : '',
          getSettingBool: (key: string) => key === 'webapp_enabled',
        } as any,
        adminService: { adminIds: [12345], isAdmin: () => true } as any,
        webAppUrl: 'https://main.example.com',
        domainRegistryService: registryService,
        adminIds: [12345],
        isAdmin: () => true,
      } as Partial<BotServices>);

      mainApp = await createWebAppServer(mainConfig, mainServices);
      mainApp.get('/api/test-main', async (_req, reply) => {
        return reply.send({ instance: 'main', message: 'Hello from main!' });
      });

      await mainApp.listen({ port: 0, host: '127.0.0.1' });
    });

    afterEach(() => {
      mainSettingOverride = undefined;
    });

    afterAll(async () => {
      await mainApp?.close();
      await shop2App?.close();
      try {
        fs.rmSync(tempRegistryDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    });

    describe('Caddy TLS Verification Endpoint (/api/caddy-check)', () => {
      it('returns 400 when domain parameter is missing', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check',
        });
        expect(res.statusCode).toBe(400);
      });

      it('approves local instance domain including dynamic webapp_url setting override', async () => {
        const directRes = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check?domain=main.example.com',
        });
        expect(directRes.statusCode).toBe(200);
        expect(directRes.json()).toMatchObject({ allowed: true, domain: 'main.example.com' });

        mainSettingOverride = 'https://rs.netiva.ir';
        const overrideRes = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check?domain=rs.netiva.ir',
        });
        expect(overrideRes.statusCode).toBe(200);
        expect(overrideRes.json()).toEqual({ allowed: true, domain: 'rs.netiva.ir' });
      });

      it('approves shop2 domain via shared multi-instance registry', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check?domain=shop2.example.com',
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ allowed: true, instance: 'shop2' });
      });

      it('returns 403 for unregistered or malicious domains', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check?domain=malicious.com',
        });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ allowed: false, domain: 'malicious.com' });
      });

      it('blocks proxied or non-internal requests to /api/caddy-check and hardens deploy/caddy/Caddyfile', async () => {
        const proxiedRes = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check?domain=main.example.com',
          headers: { 'x-forwarded-for': '203.0.113.10' },
        });
        expect(proxiedRes.statusCode).toBe(403);

        const externalIpRes = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check?domain=main.example.com',
          remoteAddress: '198.51.100.42',
        });
        expect(externalIpRes.statusCode).toBe(403);

        const caddyfile = fs.readFileSync(
          path.join(process.cwd(), 'deploy/caddy/Caddyfile'),
          'utf8'
        );
        expect(caddyfile).toContain('handle /api/caddy-check*');
        expect(caddyfile).toContain('respond 403');
        expect(caddyfile).toContain('header_up -X-Rsbot-Proxy-Hops');
      });
    });

    describe('Mesh Reverse Proxy Dispatching', () => {
      it('handles local main request directly on main instance', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/test-main',
          headers: { host: 'main.example.com' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ instance: 'main', message: 'Hello from main!' });
      });

      it('transparently proxies shop2 domain request from mainApp to shop2App', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/test-shop2',
          headers: { host: 'shop2.example.com' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ instance: 'shop2', message: 'Hello from shop2!' });
      });

      it('does NOT bypass mesh proxy on path prefix collision (/api/caddy-check-other)', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/caddy-check-other',
          headers: { host: 'shop2.example.com' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ instance: 'shop2', path: '/api/caddy-check-other' });
      });

      it('proxies health check for shop2 domain during SSL probe', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/health',
          headers: { host: 'shop2.example.com' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ status: 'ok', component: 'webapp' });
      });

      it('strips standard and Connection-listed hop-by-hop headers before proxying upstream', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/inspect-headers',
          headers: {
            host: 'shop2.example.com',
            connection: 'keep-alive, x-secret-hop',
            'x-secret-hop': 'must-be-stripped',
            'proxy-authorization': 'Basic secret',
            upgrade: 'websocket',
            'x-preserved-header': 'keep-me',
          },
        });
        expect(res.statusCode).toBe(200);
        const forwardedHeaders = res.json().headers as Record<string, string>;
        expect(forwardedHeaders['x-preserved-header']).toBe('keep-me');
        expect(forwardedHeaders['x-secret-hop']).toBeUndefined();
        expect(forwardedHeaders['proxy-authorization']).toBeUndefined();
        expect(forwardedHeaders['upgrade']).toBeUndefined();
        expect(forwardedHeaders['x-rsbot-proxy-hops']).toBe('1');
      });

      it('rejects malformed or negative x-rsbot-proxy-hops with 400 Bad Request', async () => {
        for (const badValue of ['abc', '-1', '1.5']) {
          const res = await mainApp.inject({
            method: 'GET',
            url: '/api/test-shop2',
            headers: {
              host: 'shop2.example.com',
              'x-rsbot-proxy-hops': badValue,
            },
          });
          expect(res.statusCode).toBe(400);
          expect(res.json().error).toBe('Invalid proxy hop header');
        }
      });

      it('detects proxy loops and returns 508 Loop Detected', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/test-shop2',
          headers: {
            host: 'shop2.example.com',
            'x-rsbot-proxy-hops': '3',
          },
        });
        expect(res.statusCode).toBe(508);
        expect(res.json().error).toContain('Loop detected');
      });

      it('ignores spoofed x-rsbot-proxy-hops headers originating outside the internal mesh', async () => {
        const res = await mainApp.inject({
          method: 'GET',
          url: '/api/inspect-headers',
          remoteAddress: '198.51.100.77',
          headers: {
            host: 'shop2.example.com',
            'x-rsbot-proxy-hops': '99',
          },
        });
        expect(res.statusCode).toBe(200);
        const forwardedHeaders = res.json().headers as Record<string, string>;
        expect(forwardedHeaders['x-rsbot-proxy-hops']).toBe('1');
      });

      it('rejects unsupported upstream protocols and unreachable peers with sanitized 502 without leaking internal targets', async () => {
        registryService.register({
          instance: 'bad_proto',
          domain: 'badproto.example.com',
          url: 'https://badproto.example.com',
          target: 'ftp://127.0.0.1:2121',
          hostPort: 3005,
        });
        const badProtoRes = await mainApp.inject({
          method: 'GET',
          url: '/api/any',
          headers: { host: 'badproto.example.com' },
        });
        expect(badProtoRes.statusCode).toBe(502);
        expect(badProtoRes.json()).toEqual({ error: 'Bad Gateway' });
        expect(badProtoRes.body).not.toContain('ftp://');
        expect(badProtoRes.body).not.toContain('bad_proto');

        registryService.register({
          instance: 'dead_http',
          domain: 'dead.example.com',
          url: 'https://dead.example.com',
          target: 'http://127.0.0.1:59999',
          hostPort: 3004,
        });
        const deadHttpRes = await mainApp.inject({
          method: 'GET',
          url: '/api/any-endpoint',
          headers: { host: 'dead.example.com' },
        });
        expect(deadHttpRes.statusCode).toBe(502);
        expect(deadHttpRes.json()).toEqual({ error: 'Bad Gateway' });
        expect(deadHttpRes.body).not.toContain('dead_http');
        expect(deadHttpRes.body).not.toContain('59999');

        registryService.register({
          instance: 'dead_https',
          domain: 'deadhttps.example.com',
          url: 'https://deadhttps.example.com',
          target: 'https://127.0.0.1:59998',
          hostPort: 3006,
        });
        const deadHttpsRes = await mainApp.inject({
          method: 'GET',
          url: '/api/any-endpoint',
          headers: { host: 'deadhttps.example.com' },
        });
        expect(deadHttpsRes.statusCode).toBe(502);
        expect(deadHttpsRes.json()).toEqual({ error: 'Bad Gateway' });
        expect(deadHttpsRes.body).not.toContain('dead_https');
      });
    });
  });

  describe('v0.5.1 Security, Webhooks, Probes, Static 404 & Suspension Guards', () => {
    afterEach(() => {
      metrics.reset();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('enforces Cookie CSRF (X-Requested-With + Origin/Referer) on bodiless POSTs and allows valid headers', async () => {
      const userHarness = createMockUserServices();
      const deleteConfigCompletely = vi.fn(async () => {});
      const rotateForAppApiKey = vi.fn(async () => ({
        apiKey: 'new_forapp_key',
        apiKeyMasked: 'new_***key',
        webhookUrl: 'https://app.example.com/api/webhooks/forapp',
      }));
      const getForAppAdminConfig = vi.fn(async () => ({
        enabled: true,
        orderExpiryMinutes: 20,
        apiKeyMasked: 'new_***key',
        webhookUrl: 'https://app.example.com/api/webhooks/forapp',
        unmatchedCount: 0,
      }));
      const cancelBulkGift = vi.fn(async () => ({
        requested: true,
        job: { id: 'job_1', status: 'cancelling' },
      }));
      const processForAppWebhook = vi.fn(async () => ({
        statusCode: 200,
        outcome: 'ignored',
      }));

      const app = await createWebAppServer(
        createTestConfig({ WEBAPP_URL: 'https://app.example.com' }),
        {
          ...userHarness.mockServices,
          configService: {
            ...userHarness.mockConfigService,
            deleteConfigCompletely,
          } as any,
          adminService: { adminIds: [12345], isAdmin: (id: number) => id === 12345 } as any,
          automatedPaymentService: {
            rotateForAppApiKey,
            getForAppAdminConfig,
            processForAppWebhook,
          } as any,
          bulkGiftService: {
            requestCancel: cancelBulkGift,
          } as any,
        },
        { serveStatic: false }
      );

      try {
        const userCookie = app.jwt.sign({ telegramId: 55555, role: 'user' });
        const adminCookie = app.jwt.sign({ telegramId: 12345, role: 'admin' });

        // 1. Bodiless cookie POST to /delete WITHOUT CSRF header -> 403
        const delNoHeader = await app.inject({
          method: 'POST',
          url: '/api/user/configs/cfg_1/delete',
          cookies: { session: userCookie },
          headers: { origin: 'https://app.example.com' },
        });
        expect(delNoHeader.statusCode).toBe(403);
        expect(delNoHeader.json().code).toBe('CSRF_FORBIDDEN');
        expect(deleteConfigCompletely).not.toHaveBeenCalled();

        // 2. Bodiless cookie POST to /rotate-key WITHOUT CSRF header -> 403
        const rotateNoHeader = await app.inject({
          method: 'POST',
          url: '/api/admin/payment-gateways/forapp/rotate-key',
          cookies: { session: adminCookie },
        });
        expect(rotateNoHeader.statusCode).toBe(403);
        expect(rotateNoHeader.json().code).toBe('CSRF_FORBIDDEN');
        expect(rotateForAppApiKey).not.toHaveBeenCalled();

        // 3. Bodiless cookie POSTs with evil Origin, Origin: null, or missing Origin/Referer -> 403
        for (const badHeaders of [
          { [WEBAPP_CSRF_HEADER]: WEBAPP_CSRF_HEADER_VALUE, origin: 'https://evil.com' },
          {
            [WEBAPP_CSRF_HEADER]: WEBAPP_CSRF_HEADER_VALUE,
            origin: 'https://evil.com',
            referer: 'https://app.example.com/admin',
          },
          { [WEBAPP_CSRF_HEADER]: WEBAPP_CSRF_HEADER_VALUE, origin: 'null' },
          { [WEBAPP_CSRF_HEADER]: WEBAPP_CSRF_HEADER_VALUE },
        ]) {
          const resRevoke = await app.inject({
            method: 'POST',
            url: '/api/user/configs/cfg_1/revoke',
            cookies: { session: userCookie },
            headers: badHeaders,
          });
          expect(resRevoke.statusCode).toBe(403);
          expect(resRevoke.json().code).toBe('CSRF_FORBIDDEN');

          const resCancelGift = await app.inject({
            method: 'POST',
            url: '/api/admin/bulk-gift/jobs/job_1/cancel',
            cookies: { session: adminCookie },
            headers: badHeaders,
          });
          expect(resCancelGift.statusCode).toBe(403);
          expect(resCancelGift.json().code).toBe('CSRF_FORBIDDEN');
        }
        expect(cancelBulkGift).not.toHaveBeenCalled();

        // 4. Valid X-Requested-With + allowed Origin -> 200 on bodiless POSTs
        const delOk = await app.inject({
          method: 'POST',
          url: '/api/user/configs/cfg_1/delete',
          cookies: { session: userCookie },
          headers: CSRF_TEST_HEADERS,
        });
        expect(delOk.statusCode).toBe(200);
        expect(deleteConfigCompletely).toHaveBeenCalledTimes(1);

        const rotateOk = await app.inject({
          method: 'POST',
          url: '/api/admin/payment-gateways/forapp/rotate-key',
          cookies: { session: adminCookie },
          headers: CSRF_TEST_HEADERS,
        });
        expect(rotateOk.statusCode).toBe(200);
        expect(rotateForAppApiKey).toHaveBeenCalledTimes(1);

        // 5. Referer fallback when Origin is absent -> 200
        const refererOk = await app.inject({
          method: 'POST',
          url: '/api/user/configs/cfg_1/revoke',
          cookies: { session: userCookie },
          headers: {
            [WEBAPP_CSRF_HEADER]: WEBAPP_CSRF_HEADER_VALUE,
            referer: 'https://app.example.com/?tab=services',
          },
        });
        expect(refererOk.statusCode).toBe(200);

        // 6. Bearer-only requests (no session cookie) work without CSRF headers
        const bearerOk = await app.inject({
          method: 'POST',
          url: '/api/user/configs/cfg_1/revoke',
          headers: { authorization: `Bearer ${userCookie}` },
        });
        expect(bearerOk.statusCode).toBe(200);

        // 7. External payment webhooks are exempt from Cookie CSRF even if a cookie is present
        const webhookRes = await app.inject({
          method: 'POST',
          url: '/api/webhooks/forapp',
          cookies: { session: userCookie },
          payload: { test: true },
        });
        expect(webhookRes.statusCode).toBe(200);
        expect(processForAppWebhook).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });

    it('sets Partitioned attribute on session cookie in production (CHIPS) and omits it in dev', async () => {
      const { mockServices } = createMockBaseServices();
      const prodApp = await createWebAppServer(
        createTestConfig({ NODE_ENV: 'production' }),
        mockServices,
        { serveStatic: false }
      );
      const devApp = await createWebAppServer(
        createTestConfig({ NODE_ENV: 'development' }),
        mockServices,
        { serveStatic: false }
      );
      try {
        const initData = createSignedInitData({ userId: 12345 });
        const prodRes = await prodApp.inject({
          method: 'POST',
          url: '/api/auth/telegram-validate',
          payload: { initData },
        });
        const prodCookie = String(prodRes.headers['set-cookie'] ?? '');
        expect(prodCookie).toMatch(/SameSite=None/i);
        expect(prodCookie).toMatch(/Secure/i);
        expect(prodCookie).toMatch(/Partitioned/i);

        const devRes = await devApp.inject({
          method: 'POST',
          url: '/api/auth/telegram-validate',
          payload: { initData },
        });
        const devCookie = String(devRes.headers['set-cookie'] ?? '');
        expect(devCookie).toMatch(/SameSite=Lax/i);
        expect(devCookie).not.toMatch(/Partitioned/i);
      } finally {
        await prodApp.close();
        await devApp.close();
      }
    });

    it('mounts /api/rebecca-webhook on Fastify (POST ok/401, non-POST 405) and loopback-only /metrics', async () => {
      const { mockServices } = createMockBaseServices();
      const handleWebhook = vi.fn(async (_body: unknown, secret?: string | string[]) => {
        if (secret === 'reb_secret_123') {
          return { handled: true, statusCode: 200, message: 'processed', matchedConfigs: 1 };
        }
        return { handled: false, statusCode: 401, message: 'Unauthorized' };
      });

      const app = await createWebAppServer(
        createTestConfig({ REBECCA_WEBHOOK_SECRET: 'reb_secret_123' } as Partial<Config>),
        mockServices,
        {
          serveStatic: false,
          rebeccaWebhookService: { handleWebhook },
        }
      );

      try {
        // Authorized POST succeeds (and is exempt from CSRF)
        const okWebhook = await app.inject({
          method: 'POST',
          url: '/api/rebecca-webhook',
          headers: { 'x-webhook-secret': 'reb_secret_123' },
          payload: { username: 'u1', action: 'user_expired' },
        });
        expect(okWebhook.statusCode).toBe(200);
        expect(okWebhook.json()).toMatchObject({ handled: true, matchedConfigs: 1 });
        expect(handleWebhook).toHaveBeenCalledWith(
          { username: 'u1', action: 'user_expired' },
          'reb_secret_123'
        );

        // Wrong secret fails closed with 401
        const badSecret = await app.inject({
          method: 'POST',
          url: '/api/rebecca-webhook',
          headers: { 'x-webhook-secret': 'wrong' },
          payload: { username: 'u1', action: 'user_expired' },
        });
        expect(badSecret.statusCode).toBe(401);

        // Non-POST returns 405
        const getWebhook = await app.inject({
          method: 'GET',
          url: '/api/rebecca-webhook',
        });
        expect(getWebhook.statusCode).toBe(405);

        // /metrics allowed from loopback
        const metricsLoopback = await app.inject({
          method: 'GET',
          url: '/metrics',
          remoteAddress: '127.0.0.1',
        });
        expect(metricsLoopback.statusCode).toBe(200);
        expect(String(metricsLoopback.headers['content-type'])).toContain('text/plain');
        expect(metricsLoopback.headers['cache-control']).toBe('no-store');
        expect(metricsLoopback.body).toContain('rsbot_process_uptime_seconds');

        // /metrics blocked from external IP or proxied header
        const metricsExternal = await app.inject({
          method: 'GET',
          url: '/metrics',
          remoteAddress: '198.51.100.42',
        });
        expect(metricsExternal.statusCode).toBe(403);

        const metricsProxied = await app.inject({
          method: 'GET',
          url: '/metrics',
          remoteAddress: '127.0.0.1',
          headers: { 'x-forwarded-for': '203.0.113.5' },
        });
        expect(metricsProxied.statusCode).toBe(403);
      } finally {
        await app.close();
      }
    });

    it('separates probe/api/static HTTP metrics scopes and caches /api/health DB ping for 5 seconds', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));

      expect(resolveHttpMetricsScope('/api/health')).toBe('probe');
      expect(resolveHttpMetricsScope('/api/caddy-check?domain=evil.com')).toBe('probe');
      expect(resolveHttpMetricsScope('/metrics')).toBe('probe');
      expect(resolveHttpMetricsScope('/api/user/profile')).toBe('api');
      expect(resolveHttpMetricsScope('/assets/app.js')).toBe('static');

      const { mockServices } = createMockBaseServices();
      const probeDatabase = vi.fn(async () => undefined);
      const app = await createWebAppServer(createTestConfig(), mockServices, {
        serveStatic: false,
        probeDatabase,
      });

      try {
        metrics.reset();

        // 3 rapid /api/health calls within 5s invoke DB probe only ONCE
        const h1 = await app.inject({ method: 'GET', url: '/api/health' });
        const h2 = await app.inject({ method: 'GET', url: '/api/health' });
        const h3 = await app.inject({ method: 'GET', url: '/api/health' });
        expect(h1.statusCode).toBe(200);
        expect(h2.statusCode).toBe(200);
        expect(h3.statusCode).toBe(200);
        expect(probeDatabase).toHaveBeenCalledTimes(1);

        // After >5s TTL, /api/health re-probes DB
        vi.advanceTimersByTime(5_100);
        const h4 = await app.inject({ method: 'GET', url: '/api/health' });
        expect(h4.statusCode).toBe(200);
        expect(probeDatabase).toHaveBeenCalledTimes(2);

        // Scanner 403 on /api/caddy-check is tagged scope="probe", NOT scope="api"
        const caddyReject = await app.inject({
          method: 'GET',
          url: '/api/caddy-check?domain=scanner-probe.invalid',
        });
        expect(caddyReject.statusCode).toBe(403);

        // Real API call is tagged scope="api"
        const botInfo = await app.inject({ method: 'GET', url: '/api/auth/bot-info' });
        expect(botInfo.statusCode).toBe(200);

        // Missing static asset 404 is tagged scope="static"
        const missingAsset = await app.inject({ method: 'GET', url: '/assets/missing.js' });
        expect(missingAsset.statusCode).toBe(404);

        const prom = metrics.renderPrometheus();
        expect(prom).toContain('rsbot_http_requests_total{scope="probe",status_class="2xx"} 4');
        expect(prom).toContain('rsbot_http_requests_total{scope="probe",status_class="4xx"} 1');
        expect(prom).toContain('rsbot_http_requests_total{scope="api",status_class="2xx"} 1');
        expect(prom).not.toContain('rsbot_http_requests_total{scope="api",status_class="4xx"}');
        expect(prom).toContain('rsbot_http_requests_total{scope="static",status_class="4xx"} 1');
      } finally {
        await app.close();
      }
    });

    it('keys /api/auth/telegram-validate rate limit per verified telegramId so shared VPN IPs do not throttle distinct users', async () => {
      const { mockServices } = createMockBaseServices();
      const rateLimits = createResettableRateLimitStore();
      const app = await createWebAppServer(createTestConfig(), mockServices, {
        serveStatic: false,
        rateLimitStore: rateLimits.Store,
      });

      try {
        const sharedVpnIp = '198.51.100.88';

        // 15 distinct legitimate Telegram users behind the SAME shared VPN exit IP all succeed
        for (let i = 1; i <= 15; i++) {
          const initData = createSignedInitData({ userId: 70_000 + i, botToken: TEST_BOT_TOKEN });
          const res = await app.inject({
            method: 'POST',
            url: '/api/auth/telegram-validate',
            remoteAddress: sharedVpnIp,
            payload: { initData },
          });
          expect(res.statusCode).toBe(200);
        }

        // Attacker floods 10 invalid attempts from the SAME VPN IP -> 11th is throttled (429)
        for (let i = 0; i < 10; i++) {
          const bad = await app.inject({
            method: 'POST',
            url: '/api/auth/telegram-validate',
            remoteAddress: sharedVpnIp,
            payload: { initData: 'auth_date=1&user={}&hash=forged' },
          });
          expect(bad.statusCode).toBe(401);
        }
        const blockedInvalid = await app.inject({
          method: 'POST',
          url: '/api/auth/telegram-validate',
          remoteAddress: sharedVpnIp,
          payload: { initData: 'auth_date=1&user={}&hash=forged' },
        });
        expect(blockedInvalid.statusCode).toBe(429);

        // Another legitimate user behind the exact same VPN IP is STILL unaffected!
        const legitRes = await app.inject({
          method: 'POST',
          url: '/api/auth/telegram-validate',
          remoteAddress: sharedVpnIp,
          payload: {
            initData: createSignedInitData({ userId: 88_888, botToken: TEST_BOT_TOKEN }),
          },
        });
        expect(legitRes.statusCode).toBe(200);
      } finally {
        await app.close();
      }
    });

    it('returns real 404 for missing /assets/* & static files and sends no-cache headers on index.html', async () => {
      expect(isStaticAssetPath('/assets/missing.js')).toBe(true);
      expect(isStaticAssetPath('/favicon.ico')).toBe(true);
      expect(isStaticAssetPath('/manifest.json')).toBe(true);
      expect(isStaticAssetPath('/wallet')).toBe(false);

      const tempStaticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsbot-static-test-'));
      fs.mkdirSync(path.join(tempStaticDir, 'assets'), { recursive: true });
      fs.writeFileSync(
        path.join(tempStaticDir, 'index.html'),
        '<!doctype html><html><body>SPA</body></html>',
        'utf8'
      );
      fs.writeFileSync(
        path.join(tempStaticDir, 'assets', 'chunk-abc.js'),
        'export const ok = true;\n',
        'utf8'
      );

      const { mockServices } = createMockBaseServices();
      const app = await createWebAppServer(createTestConfig(), mockServices, {
        serveStatic: true,
        staticRoot: tempStaticDir,
      });

      try {
        // Missing hashed chunk returns real 404 JSON (NEVER 200 HTML shell)
        const missingChunk = await app.inject({ method: 'GET', url: '/assets/missing.js' });
        expect(missingChunk.statusCode).toBe(404);
        expect(String(missingChunk.headers['content-type'])).not.toContain('text/html');

        const missingCss = await app.inject({ method: 'GET', url: '/styles/missing.css' });
        expect(missingCss.statusCode).toBe(404);

        // Existing hashed asset returns 200 with immutable cache
        const realChunk = await app.inject({ method: 'GET', url: '/assets/chunk-abc.js' });
        expect(realChunk.statusCode).toBe(200);
        expect(realChunk.headers['cache-control']).toBe('public, max-age=31536000, immutable');

        // Direct index.html & SPA route return 200 HTML with strict no-cache headers
        const rootRes = await app.inject({ method: 'GET', url: '/' });
        expect(rootRes.statusCode).toBe(200);
        expect(rootRes.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');

        const spaRouteRes = await app.inject({ method: 'GET', url: '/wallet' });
        expect(spaRouteRes.statusCode).toBe(200);
        expect(spaRouteRes.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
        expect(spaRouteRes.body).toContain('SPA');
      } finally {
        await app.close();
        fs.rmSync(tempStaticDir, { recursive: true, force: true });
      }
    });

    it('returns localized 403 CONFIG_SUSPENDED_BY_ADMIN on toggle-status and exact negative-balance shortfall on checkout', async () => {
      const userHarness = createMockUserServices();
      const app = await createWebAppServer(createTestConfig(), userHarness.mockServices, {
        serveStatic: false,
      });

      try {
        const userCookie = app.jwt.sign({ telegramId: 55555, role: 'user' });

        // 1. Admin-suspended config returns 403 CONFIG_SUSPENDED_BY_ADMIN (Persian default + English locale)
        userHarness.mockConfigService.enableConfig.mockRejectedValueOnce(
          new ConfigSuspendedByAdminError('admin')
        );
        const suspendedFa = await app.inject({
          method: 'POST',
          url: '/api/user/configs/cfg_1/toggle-status',
          cookies: { session: userCookie },
          headers: CSRF_TEST_HEADERS,
          payload: { status: 'active' },
        });
        expect(suspendedFa.statusCode).toBe(403);
        expect(suspendedFa.json()).toMatchObject({
          code: 'CONFIG_SUSPENDED_BY_ADMIN',
          reason: 'admin',
        });
        expect(suspendedFa.json().error).toContain('تعلیق');
        expect(userHarness.mockConfigService.enableConfig).toHaveBeenCalledWith(
          'u55555_srv1',
          'panel_1',
          { actor: 'user' }
        );

        userHarness.mockUserService.getLocale.mockResolvedValueOnce('en');
        userHarness.mockConfigService.enableConfig.mockRejectedValueOnce(
          new ConfigSuspendedByAdminError('negative_balance')
        );
        const suspendedEn = await app.inject({
          method: 'POST',
          url: '/api/user/configs/cfg_1/toggle-status',
          cookies: { session: userCookie },
          headers: CSRF_TEST_HEADERS,
          payload: { status: 'active' },
        });
        expect(suspendedEn.statusCode).toBe(403);
        expect(suspendedEn.json()).toMatchObject({
          code: 'CONFIG_SUSPENDED_BY_ADMIN',
          reason: 'negative_balance',
        });
        expect(suspendedEn.json().error).toContain('negative');

        // 2. Negative-balance shortfall uses computePurchaseShortfall (never clamped to 0)
        userHarness.mockUserService.findProfile.mockResolvedValueOnce({
          id: 'u-neg',
          telegramId: 55555,
          username: 'neg_user',
          firstName: 'Neg',
          lastName: null,
          balance: -50_000,
          reservedBalance: 0,
          referralCode: 'ref_55555',
          totalSpend: 0,
          activeSubscriptionCount: 0,
          transactionCount: 0,
          referredUserCount: 0,
          referralBonusEarned: 0,
          cashbackEarned: 0,
          hasUsedTrial: false,
          createdAt: new Date(),
        } as any);
        // Package pkg_30gb_30d costs 120_000; balance = -50_000, creditLimit = 0 -> shortfall = 170_000!
        const checkoutRes = await app.inject({
          method: 'POST',
          url: '/api/user/checkout',
          cookies: { session: userCookie },
          headers: CSRF_TEST_HEADERS,
          payload: { packageId: 'pkg_30gb_30d' },
        });
        expect(checkoutRes.statusCode).toBe(409);
        expect(checkoutRes.json()).toMatchObject({
          code: 'INSUFFICIENT_BALANCE',
          deficit: 170_000,
          availableBalance: -50_000,
          purchasingPower: 0,
        });
      } finally {
        await app.close();
      }
    });

    it('wires paymentOrderId race protection in /api/user/topup/receipt and 409/invoice cleanup in ForApp manual match', async () => {
      const userHarness = createMockUserServices();
      const deleteMessage = vi.fn(async () => true);
      const sendMessage = vi.fn(async () => ({ message_id: 999 }));
      const sendPhoto = vi.fn(async () => ({
        photo: [{ file_id: 'tg_file_1', file_unique_id: 'tg_uniq_1' }],
      }));
      const submitTopupReceiptDetailed = vi.fn(async () => {
        throw new PaymentOrderAlreadyCompletedError('ord_123', 100_000);
      });
      const manualMatchForAppDeposit = vi.fn(async (params: { depositId: string }) => {
        if (params.depositId === 'dep_race') {
          throw new AutomatedPaymentError(
            'RECEIPT_ALREADY_APPROVED',
            'Linked receipt already approved'
          );
        }
        return {
          deposit: { id: 'dep_ok', status: 'manual_matched' },
          telegramId: 55555,
          userId: 'u_55555',
          creditedAmount: 100_051,
          balanceAfter: 175_051,
          walletTransactionId: 'tx_1',
          relatedOrderId: 'ord_related_1',
          relatedOrder: {
            id: 'ord_related_1',
            metadata: JSON.stringify({ telegramMessageIds: [401, 402] }),
          },
          invoiceMessageIds: [401, 402],
          invoiceMessageId: 401,
          supersededReceiptIds: [],
        };
      });

      const app = await createWebAppServer(
        createTestConfig(),
        {
          ...userHarness.mockServices,
          adminService: { adminIds: [12345], isAdmin: (id: number) => id === 12345 } as any,
          botApi: { sendMessage, sendPhoto, deleteMessage } as any,
          walletService: {
            ...userHarness.mockWalletService,
            submitTopupReceiptDetailed,
            getPendingReceiptForUser: vi.fn(async () => null),
          } as any,
          automatedPaymentService: {
            manualMatchForAppDeposit,
          } as any,
        },
        { serveStatic: false }
      );

      try {
        const userCookie = app.jwt.sign({ telegramId: 55555, role: 'user' });
        const adminCookie = app.jwt.sign({ telegramId: 12345, role: 'admin' });

        // 1. Minimal valid PNG (>=16 bytes) submitted against an already-completed ForApp order -> 409 ORDER_ALREADY_COMPLETED
        const pngHeader = Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
          0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        ]).toString('base64');
        const receiptRes = await app.inject({
          method: 'POST',
          url: '/api/user/topup/receipt',
          cookies: { session: userCookie },
          headers: CSRF_TEST_HEADERS,
          payload: {
            amount: 100_000,
            paymentOrderId: 'ord_123',
            fileBase64: `data:image/png;base64,${pngHeader}`,
          },
        });
        expect(receiptRes.statusCode).toBe(409);
        expect(receiptRes.json()).toMatchObject({
          code: 'ORDER_ALREADY_COMPLETED',
          paymentOrderId: 'ord_123',
          creditedAmount: 100_000,
        });
        expect(submitTopupReceiptDetailed).toHaveBeenCalledWith(
          expect.objectContaining({ paymentOrderId: 'ord_123' })
        );

        // 2. ForApp manual match Race B conflict -> 409 RECEIPT_ALREADY_APPROVED
        const raceRes = await app.inject({
          method: 'POST',
          url: '/api/admin/payment-gateways/forapp/deposits/dep_race/match',
          cookies: { session: adminCookie },
          headers: CSRF_TEST_HEADERS,
          payload: { targetTelegramId: 55555 },
        });
        expect(raceRes.statusCode).toBe(409);
        expect(raceRes.json().code).toBe('RECEIPT_ALREADY_APPROVED');

        // 3. ForApp manual match success triggers invoice message cleanup & notification
        const okRes = await app.inject({
          method: 'POST',
          url: '/api/admin/payment-gateways/forapp/deposits/dep_ok/match',
          cookies: { session: adminCookie },
          headers: CSRF_TEST_HEADERS,
          payload: { targetTelegramId: 55555 },
        });
        expect(okRes.statusCode).toBe(200);
        await new Promise((r) => setTimeout(r, 20));
        expect(deleteMessage).toHaveBeenCalledWith(55555, 401);
        expect(deleteMessage).toHaveBeenCalledWith(55555, 402);
        expect(sendMessage).toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  });
});
