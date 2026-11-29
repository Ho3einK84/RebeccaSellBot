import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebAppServer, resolveWebAppSessionSecret } from '../../src/webapp/server/server.js';
import type { Config } from '../../src/infra/config.js';
import {
  TEST_BOT_TOKEN,
  createMockBaseServices,
  createSignedInitData,
  createTestConfig,
} from './helpers/webappTestHarness.js';
import { api, onSessionExpired, setAuthToken } from '../../webapp/src/shared/lib/api.js';
import { preloadLocale } from '../../webapp/src/shared/i18n/LanguageContext.js';
import { extensionForReceiptMime } from '../../webapp/src/features/admin/receipts/components/ReceiptPhotoModal.js';
import { generateQrDataUrl } from '../../webapp/src/shared/lib/qrcode.js';

describe('WebApp Server v0.5.0 — error sanitization, live CORS, persisted secret, health readiness & cookie SameSite', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setAuthToken(null);
  });

  it('masks raw 5xx internal error details via centralized error handler while returning 400 on schema validation', async () => {
    const { mockServices } = createMockBaseServices();
    const app = await createWebAppServer(createTestConfig(), mockServices, { serveStatic: false });
    try {
      app.get('/api/test-boom', async () => {
        throw new Error('SELECT * FROM secret_table WHERE password = super_secret_123');
      });

      const errRes = await app.inject({ method: 'GET', url: '/api/test-boom' });
      expect(errRes.statusCode).toBe(500);
      expect(errRes.json()).toEqual({ error: 'Internal Server Error' });
      expect(errRes.body).not.toContain('super_secret_123');

      // Validation error on /api/auth/telegram-validate missing initData
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: {},
      });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.json()).toEqual({ error: 'Invalid request payload' });
    } finally {
      await app.close();
    }
  });

  it('evaluates CORS dynamically against runtime translationService webapp_url updates', async () => {
    const { mockServices, mockTranslationService } = createMockBaseServices();
    let runtimeUrl = '';
    mockTranslationService.getSetting.mockImplementation((key: string, fallback = '') =>
      key === 'webapp_url' ? runtimeUrl : fallback
    );

    const app = await createWebAppServer(
      createTestConfig({ WEBAPP_URL: '', WEBHOOK_URL: '' } as Partial<Config>),
      mockServices,
      { serveStatic: false }
    );
    try {
      // Initially fail-closed
      const blocked = await app.inject({
        method: 'OPTIONS',
        url: '/api/health',
        headers: {
          origin: 'https://dynamic.netiva.ir',
          'access-control-request-method': 'GET',
        },
      });
      expect(blocked.headers['access-control-allow-origin']).toBeUndefined();

      // Admin updates webapp_url at runtime -> CORS permits new origin without restart
      runtimeUrl = 'https://dynamic.netiva.ir/panel';
      const allowed = await app.inject({
        method: 'OPTIONS',
        url: '/api/health',
        headers: {
          origin: 'https://dynamic.netiva.ir',
          'access-control-request-method': 'GET',
        },
      });
      expect(allowed.headers['access-control-allow-origin']).toBe('https://dynamic.netiva.ir');
      expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    } finally {
      await app.close();
    }
  });

  it('persists an encrypted random 256-bit session secret when ADMIN_SESSION_SECRET is unset (never derived from BOT_TOKEN)', async () => {
    const { mockServices, mockTranslationService } = createMockBaseServices();
    const settingsStore = new Map<string, string>();
    mockTranslationService.getSetting.mockImplementation(
      (key: string, fallback = '') => settingsStore.get(key) ?? fallback
    );
    (
      mockTranslationService as unknown as {
        updateSetting: (key: string, val: string) => Promise<void>;
      }
    ).updateSetting = vi.fn(async (key: string, val: string) => {
      settingsStore.set(key, val);
    });

    const cfg = createTestConfig({ ADMIN_SESSION_SECRET: undefined } as Partial<Config>);
    const first = await resolveWebAppSessionSecret(cfg, mockServices);
    const second = await resolveWebAppSessionSecret(cfg, mockServices);

    const legacyBotDerived = crypto
      .createHmac('sha256', TEST_BOT_TOKEN)
      .update('WebAppSessionSecret')
      .digest('hex');

    expect(first).toHaveLength(64);
    expect(first).not.toBe(legacyBotDerived);
    expect(second).toBe(first); // reused persisted secret across restart
    expect(settingsStore.get('webapp_session_secret_encrypted')).toBeTruthy();
    expect(settingsStore.get('webapp_session_secret_encrypted')).not.toContain(first);
  });

  it('probes DB readiness on /api/health and returns 503 degraded when DB is unavailable', async () => {
    const { mockServices } = createMockBaseServices();

    const healthyApp = await createWebAppServer(createTestConfig(), mockServices, {
      serveStatic: false,
      probeDatabase: async () => undefined,
    });
    const degradedApp = await createWebAppServer(createTestConfig(), mockServices, {
      serveStatic: false,
      probeDatabase: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    try {
      const okRes = await healthyApp.inject({ method: 'GET', url: '/api/health' });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toMatchObject({ status: 'ok', database: 'ok' });

      const failRes = await degradedApp.inject({ method: 'GET', url: '/api/health' });
      expect(failRes.statusCode).toBe(503);
      expect(failRes.json()).toMatchObject({
        status: 'degraded',
        component: 'webapp',
        database: 'unavailable',
      });
    } finally {
      await healthyApp.close();
      await degradedApp.close();
    }
  });

  it('sets SameSite=None; Secure in production and SameSite=Lax in non-production for Telegram WebView compatibility', async () => {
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

      const devRes = await devApp.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData },
      });
      const devCookie = String(devRes.headers['set-cookie'] ?? '');
      expect(devCookie).toMatch(/SameSite=Lax/i);
    } finally {
      await prodApp.close();
      await devApp.close();
    }
  });
});

describe('WebApp Frontend v0.5.0 — session expiration event, lazy locale, MIME extension & lazy QR', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setAuthToken(null);
  });

  it('notifies onSessionExpired subscribers when unrecoverable 401 occurs', async () => {
    const listener = vi.fn();
    const unsubscribe = onSessionExpired(listener);
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }))
      );
      await expect(api.getAdminStats()).rejects.toMatchObject({ status: 401 });
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it('lazily preloads English dictionary, maps receipt MIME extensions, and generates QR data URLs lazily', async () => {
    const enDict = await preloadLocale('en');
    expect(enDict).toBeDefined();
    expect(Object.keys(enDict).length).toBeGreaterThan(0);

    expect(extensionForReceiptMime('application/pdf')).toBe('.pdf');
    expect(extensionForReceiptMime('image/png')).toBe('.png');
    expect(extensionForReceiptMime('image/webp')).toBe('.webp');
    expect(extensionForReceiptMime('image/gif')).toBe('.gif');
    expect(extensionForReceiptMime('image/jpeg')).toBe('.jpg');
    expect(extensionForReceiptMime(undefined)).toBe('.jpg');

    const dataUrl = await generateQrDataUrl('https://sub.example.com/u1', { width: 120 });
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true);
  });
});
