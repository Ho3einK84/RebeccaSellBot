import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import {
  sanitizeSubscriptionHttpUrl,
  sealSmartConnectToken,
  unsealSmartConnectToken,
} from '../../src/webapp/server/routes/connectRedirectRoutes.js';
import { validateTelegramInitData } from '../../src/webapp/server/auth.js';
import { buildMaskedRecipientPreview } from '../../src/webapp/server/routes/user/shared.js';
import {
  createMockAdminServices,
  createMockUserServices,
  createResettableRateLimitStore,
  createTestConfig,
  withWebAppClientHeaders,
} from './helpers/webappTestHarness.js';

describe('v0.6.1 Wave 2 WebApp Security Hardening', () => {
  let userApp: FastifyInstance;
  let adminApp: FastifyInstance;
  const userRateLimits = createResettableRateLimitStore();
  const adminRateLimits = createResettableRateLimitStore();
  const {
    mockServices: userServices,
    mockUserService,
    mockTranslationService: userTs,
    mockConfigService,
  } = createMockUserServices();
  const { mockServices: adminServices, mockWalletService: adminWalletService } =
    createMockAdminServices();
  const mockConfig = createTestConfig();
  const defaultGetSetting = userTs.getSetting.getMockImplementation();

  beforeAll(async () => {
    userApp = withWebAppClientHeaders(
      await createWebAppServer(mockConfig, userServices, {
        serveStatic: false,
        rateLimitStore: userRateLimits.Store,
      })
    );
    adminApp = withWebAppClientHeaders(
      await createWebAppServer(mockConfig, adminServices, {
        serveStatic: false,
        rateLimitStore: adminRateLimits.Store,
      })
    );
  });

  afterAll(async () => {
    if (userApp) await userApp.close();
    if (adminApp) await adminApp.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    if (defaultGetSetting) {
      userTs.getSetting.mockImplementation(defaultGetSetting);
    }
    userRateLimits.reset();
    adminRateLimits.reset();
  });

  const signUser = (telegramId = 55555) => userApp.jwt.sign({ telegramId, role: 'user' });
  const signAdmin = (telegramId = 12345) => adminApp.jwt.sign({ telegramId, role: 'admin' });

  describe('Sealed AES-256-GCM /open Smart-Connect Handoff', () => {
    it('seals and unseals valid HTTPS subscription URLs and strips bidi overrides from labels', () => {
      const secret = mockConfig.ADMIN_SESSION_SECRET!;
      const token = sealSmartConnectToken(
        {
          subUrl: 'https://sub.example.com/u/abc123',
          label: 'My\u202EVPN\u2066Service',
          ttlSec: 300,
        },
        secret
      );
      expect(token).toBeTruthy();

      const payload = unsealSmartConnectToken(token!, secret);
      expect(payload).not.toBeNull();
      expect(payload!.subUrl).toBe('https://sub.example.com/u/abc123');
      expect(payload!.label).toBe('MyVPNService');

      // Wrong key or tampered ciphertext fails closed
      expect(unsealSmartConnectToken(token!, `${secret}_other`)).toBeNull();
      const tampered = `${token!.slice(0, -2)}${token!.endsWith('AA') ? 'BB' : 'AA'}`;
      expect(unsealSmartConnectToken(tampered, secret)).toBeNull();
    });

    it('rejects non-HTTPS, credentials, fragments, and SSRF targets in sanitizeSubscriptionHttpUrl', () => {
      expect(sanitizeSubscriptionHttpUrl('http://sub.example.com/u/1')).toBeNull();
      expect(sanitizeSubscriptionHttpUrl('https://user:pass@sub.example.com/u/1')).toBeNull();
      expect(sanitizeSubscriptionHttpUrl('https://sub.example.com/u/1#frag')).toBeNull();
      expect(sanitizeSubscriptionHttpUrl('https://127.0.0.1/sub')).toBeNull();
      expect(sanitizeSubscriptionHttpUrl('https://169.254.169.254/latest')).toBeNull();
      expect(sanitizeSubscriptionHttpUrl('https://[::ffff:127.0.0.1]/sub')).toBeNull();
      expect(sanitizeSubscriptionHttpUrl('https://sub.example.com/u/1')).toBe(
        'https://sub.example.com/u/1'
      );
    });

    it('rejects unauthenticated raw ?url= on GET /open with 400 and serves sealed ?t= with strict headers', async () => {
      const rawRes = await userApp.inject({
        method: 'GET',
        url: '/open?app=happ&url=https://evil.example.com/phish',
      });
      expect(rawRes.statusCode).toBe(400);

      const token = sealSmartConnectToken(
        {
          subUrl: 'https://sub.example.com/u/valid',
          label: 'TestSub',
          ttlSec: 120,
        },
        mockConfig.ADMIN_SESSION_SECRET!
      )!;
      const sealedRes = await userApp.inject({
        method: 'GET',
        url: `/open?app=happ&t=${encodeURIComponent(token)}&lang=en`,
      });
      expect(sealedRes.statusCode).toBe(200);
      expect(sealedRes.headers['referrer-policy']).toBe('no-referrer');
      expect(sealedRes.headers['cache-control']).toContain('no-store');
      expect(String(sealedRes.headers['content-security-policy'])).toContain('nonce-');
      expect(sealedRes.body).toContain('happ://add/https://sub.example.com/u/valid');
    });
  });

  describe('initData Validation & Auth Route Hardening', () => {
    it('rejects oversized or malformed initData before HMAC processing', () => {
      const oversized = `user=${'a'.repeat(9000)}&auth_date=1700000000&hash=${'0'.repeat(64)}`;
      expect(validateTelegramInitData(oversized, '123:test')).toBeNull();

      // Trailing non-digit characters in auth_date must be rejected
      const badDate = `auth_date=1700000000abc&hash=${'0'.repeat(64)}`;
      expect(validateTelegramInitData(badDate, '123:test')).toBeNull();
    });

    it('clears the session cookie on POST /api/auth/logout', async () => {
      const res = await userApp.inject({
        method: 'POST',
        url: '/api/auth/logout',
      });
      expect(res.statusCode).toBe(200);
      const setCookie = res.headers['set-cookie'];
      const joined = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie ?? '');
      expect(joined).toContain('session=;');
      expect(joined).toContain('Max-Age=0');
    });

    it('blocks banned users on POST /api/user/locale', async () => {
      mockUserService.isBanned.mockResolvedValueOnce(true);
      const res = await userApp.inject({
        method: 'POST',
        url: '/api/user/locale',
        headers: { authorization: `Bearer ${signUser(55555)}` },
        payload: { locale: 'en' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('USER_BANNED');
    });
  });

  describe('Privacy Masking & Uniform Transfer Responses', () => {
    it('masks recipient usernames and full names in buildMaskedRecipientPreview', () => {
      const masked = buildMaskedRecipientPreview({
        telegramId: 999888,
        username: 'secret_handle',
        firstName: 'Mohammad',
        lastName: 'Karimi',
      });
      expect(masked.username).not.toBe('secret_handle');
      expect(masked.username).toContain('*');
      expect(masked.displayName).not.toContain('Mohammad Karimi');
      expect(masked.displayName).toContain('*');
    });

    it('returns uniform 404 when transfer-preview recipient does not exist or is banned', async () => {
      mockUserService.findTransferRecipient = vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          telegramId: 77777,
          username: 'banned_target',
          firstName: 'Bad',
          lastName: null,
          isBanned: true,
        });
      const missingRes = await userApp.inject({
        method: 'POST',
        url: '/api/user/wallet/transfer-preview',
        headers: { authorization: `Bearer ${signUser(55555)}` },
        payload: { target: '@ghost_user' },
      });
      expect(missingRes.statusCode).toBe(404);

      const bannedRes = await userApp.inject({
        method: 'POST',
        url: '/api/user/wallet/transfer-preview',
        headers: { authorization: `Bearer ${signUser(55555)}` },
        payload: { target: '@banned_target' },
      });
      expect(bannedRes.statusCode).toBe(404);
      expect(bannedRes.json()).toEqual(missingRes.json());
    });
  });

  describe('Admin & Ownership Safeguards', () => {
    it('rejects non-active admin IDs when updating receipt_notify_admins', async () => {
      const res = await adminApp.inject({
        method: 'PUT',
        url: '/api/admin/receipts/settings',
        headers: { authorization: `Bearer ${signAdmin(12345)}` },
        payload: { admins: [12345, 9999999] },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('NON_ADMIN_RECIPIENT');
    });

    it('returns 409 when voiding an approved receipt during an in-progress purchase', async () => {
      adminWalletService.voidApprovedTopup = vi
        .fn()
        .mockRejectedValueOnce(new Error('TOPUP_VOID_PURCHASE_IN_PROGRESS'));
      const res = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/receipts/rcpt_1/action',
        headers: { authorization: `Bearer ${signAdmin(12345)}` },
        payload: { action: 'void', disablePurchasedConfigs: false },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('TOPUP_VOID_PURCHASE_IN_PROGRESS');
    });

    it('rejects oversized bulk orphan resolution lists (>500 IDs)', async () => {
      const tooManyIds = Array.from({ length: 501 }, (_, i) => `issue_${i}`);
      const res = await adminApp.inject({
        method: 'POST',
        url: '/api/admin/cleanup/orphans/bulk-resolve',
        headers: { authorization: `Bearer ${signAdmin(12345)}` },
        payload: { issueIds: tooManyIds, resolution: 'ignored' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('passes expectedTelegramId to deleteConfigCompletely on non-refund user delete', async () => {
      mockConfigService.getOwnedConfigById = vi.fn().mockResolvedValueOnce({
        id: 'cfg_owned',
        telegramId: 55555,
        configUsername: 'u_owned',
        panelId: 'default',
      });
      mockConfigService.deleteConfigCompletely = vi.fn().mockResolvedValueOnce(true);

      const res = await userApp.inject({
        method: 'POST',
        url: '/api/user/configs/cfg_owned/delete',
        headers: { authorization: `Bearer ${signUser(55555)}` },
        payload: { withRefund: false },
      });
      expect(res.statusCode).toBe(200);
      expect(mockConfigService.deleteConfigCompletely).toHaveBeenCalledWith(
        'u_owned',
        'default',
        expect.objectContaining({ expectedTelegramId: 55555 })
      );
    });
  });
});
