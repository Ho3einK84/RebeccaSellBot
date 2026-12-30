import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb, type MockDbHarness } from './_helpers/mockDb.js';

let mockHarness: MockDbHarness;
vi.mock('../../src/infra/db.js', () => ({
  getDb: () => mockHarness.db,
  getPool: () => ({}),
  isDatabaseInitialized: () => true,
}));

vi.mock('../../src/domain/services/ConfigLock.js', () => ({
  ConfigLeaseLostError: class ConfigLeaseLostError extends Error {},
  ConfigMutationBusyError: class ConfigMutationBusyError extends Error {},
  withConfigLock: vi.fn(
    async (
      _panelId: string,
      _username: string,
      fn: (lease: { assertLeaseHeld: () => void }) => unknown
    ) => fn({ assertLeaseHeld: () => undefined })
  ),
}));

import { determineRenewalOutcome } from '../../src/jobs/reconciler.js';
import {
  PricingService,
  resolveDynamicCurrencyTomanPrice,
} from '../../src/domain/services/PricingService.js';
import { PromoService } from '../../src/domain/services/PromoService.js';
import { BackupService } from '../../src/domain/services/BackupService.js';
import {
  ReportGroupService,
  type ReportGroupTransport,
} from '../../src/domain/services/ReportGroupService.js';
import { TutorialService } from '../../src/domain/services/TutorialService.js';
import { ReferralFraudService } from '../../src/domain/services/ReferralFraudService.js';
import { RefundService } from '../../src/domain/services/RefundService.js';
import { purchaseOwnershipMarker } from '../../src/domain/services/RebeccaOwnership.js';
import { isReportGroupSafeCallbackData } from '../../src/telegram/botRuntime.js';
import { previewUsdtPriceToman } from '../../webapp/src/features/admin/packages/packageValidation.js';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import {
  TEST_BOT_TOKEN,
  createMockUserServices,
  createResettableRateLimitStore,
  createSignedInitData,
  createTestConfig,
  withWebAppClientHeaders,
} from '../webapp/helpers/webappTestHarness.js';

function makeTranslationMock(settings: Record<string, string> = {}): TranslationService {
  const store: Record<string, string> = { ...settings };
  return {
    getSetting: vi.fn((k: string, def = '') => (k in store ? store[k]! : def)),
    getSettingNum: vi.fn((k: string, def = 0) => {
      const raw = store[k];
      if (raw === undefined) return def;
      const n = Number(raw);
      return Number.isFinite(n) ? n : def;
    }),
    getSettingBool: vi.fn((k: string, def = false) => {
      const raw = store[k];
      if (raw === undefined) return def;
      return raw === 'true' || raw === '1';
    }),
    getDefaultLocale: vi.fn(() => 'fa'),
    setSetting: vi.fn(async (k: string, v: string) => {
      store[k] = v;
    }),
    updateSetting: vi.fn(async (k: string, v: string) => {
      store[k] = v;
    }),
    updateSettings: vi.fn(async (entries: Record<string, string>) => {
      Object.assign(store, entries);
    }),
    reloadCache: vi.fn(async () => undefined),
    get: vi.fn((k: string) => k),
    t: vi.fn((k: string) => k),
  } as unknown as TranslationService;
}

describe('v0.9.5 Pre-Release Audit Regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHarness = createMockDb();
  });

  describe('1. Reconciliation edge cases (on_hold extra_days & useNextPlan)', () => {
    it('reconciles extra_days on on_hold configs via expectedOnHoldExpireDuration', () => {
      const baseIntent = {
        type: 'extra_days',
        useNextPlan: false,
        previousStatus: 'on_hold',
        previousDataLimit: 50 * 1024 ** 3,
        previousUsedTraffic: 0,
        previousExpire: null,
        previousOnHoldExpireDuration: 30 * 86_400,
        expectedDataLimit: 50 * 1024 ** 3,
        expectedExpire: null,
        expectedOnHoldExpireDuration: 45 * 86_400,
      };

      expect(
        determineRenewalOutcome(baseIntent, {
          status: 'on_hold',
          data_limit: 50 * 1024 ** 3,
          used_traffic: 0,
          expire: null,
          on_hold_expire_duration: 45 * 86_400,
        })
      ).toBe('applied');

      expect(
        determineRenewalOutcome(baseIntent, {
          status: 'on_hold',
          data_limit: 50 * 1024 ** 3,
          used_traffic: 0,
          expire: null,
          on_hold_expire_duration: 30 * 86_400,
        })
      ).toBe('not_applied');

      expect(
        determineRenewalOutcome(baseIntent, {
          status: 'on_hold',
          data_limit: 50 * 1024 ** 3,
          used_traffic: 0,
          expire: null,
          on_hold_expire_duration: 40 * 86_400,
        })
      ).toBe('ambiguous');
    });

    it('marks useNextPlan ambiguous when current cycle already rolled over (used_traffic dropped)', () => {
      const intent = {
        type: 'renew_config',
        useNextPlan: true,
        previousStatus: 'active',
        previousDataLimit: 20 * 1024 ** 3,
        previousUsedTraffic: 18 * 1024 ** 3,
        previousExpire: 1_800_000_000,
        previousNextPlanCount: 0,
        expectedDataLimit: 30 * 1024 ** 3,
        expectedExpire: 1_802_592_000,
      };

      expect(
        determineRenewalOutcome(intent, {
          status: 'active',
          data_limit: 20 * 1024 ** 3,
          used_traffic: 500_000,
          expire: 1_800_000_000,
          next_plans: [],
        })
      ).toBe('ambiguous');
    });
  });

  describe('2. BigInt USDT precision, preview parity, and fail-closed stale rate', () => {
    it('matches backend resolveDynamicCurrencyTomanPrice with frontend previewUsdtPriceToman', () => {
      const now = new Date('2026-12-29T12:00:00Z');
      const liveRate = { rateToman: 91_234, provider: 'nobitex', fetchedAt: now };

      for (const step of [100, 1_000, 10_000] as const) {
        for (const usdt of [0.15, 1.25, 2.55, 19.99]) {
          const backend = resolveDynamicCurrencyTomanPrice(
            { price: 50_000, priceCurrency: 'USDT', currencyPrice: usdt },
            liveRate,
            { roundingStep: step, maxAgeMs: 60 * 60_000, nowMs: now.getTime() }
          );
          expect(backend.available).toBe(true);
          expect(previewUsdtPriceToman(usdt, liveRate.rateToman, step)).toBe(backend.priceToman);
        }
      }

      // Fail-closed when rate is older than maxAgeMs
      const stale = resolveDynamicCurrencyTomanPrice(
        { price: 50_000, priceCurrency: 'USDT', currencyPrice: 2.5 },
        {
          rateToman: 91_234,
          provider: 'nobitex',
          fetchedAt: new Date(now.getTime() - 90 * 60_000),
        },
        { roundingStep: 1_000, maxAgeMs: 60 * 60_000, nowMs: now.getTime() }
      );
      expect(stale.available).toBe(false);
      expect(stale.reason).toBe('currency_rate_stale');
    });

    it('applies group discount to addon total (avoiding per-unit rounding drift)', () => {
      const ts = makeTranslationMock({
        addon_extra_gb_enabled: 'true',
        addon_extra_gb_price_per_gb: '3333',
        addon_extra_gb_min: '1',
        addon_extra_gb_max: '100',
      });
      const pricing = new PricingService(ts);
      const quote = pricing.getAddonQuote('extra_gb', 3, { discountPercent: 10 });
      // rawTotal = 3 * 3333 = 9999; 10% floor discount = 999; finalPrice = 9000
      expect(quote.originalPrice).toBe(9_999);
      expect(quote.groupDiscountAmount).toBe(999);
      expect(quote.finalPrice).toBe(9_000);
    });
  });

  describe('3. PromoService add-on compatibility', () => {
    it('allows discount_percent and discount_fixed promos on extra_days (baseGbAmount = 0) and rejects gift_gb', async () => {
      const promoSvc = new PromoService();

      // discount_percent on extra_days (baseGbAmount = 0)
      mockHarness = createMockDb({
        selectResults: [
          [
            {
              id: 'p1',
              code: 'SAVE20',
              type: 'discount_percent',
              value: 20,
              active: true,
              maxUses: 100,
              currentUses: 0,
              maxUsesPerUser: 5,
              minPurchaseAmount: 0,
              maxDiscountAmount: null,
              firstPurchaseOnly: false,
              expiresAt: null,
            },
          ],
          [{ count: 0 }],
        ],
      });
      const pctQuote = await promoSvc.quoteForPurchase(1001, 'SAVE20', 40_000, 0);
      expect(pctQuote.discountAmount).toBe(8_000);
      expect(pctQuote.finalAmount).toBe(32_000);
      expect(pctQuote.finalGbAmount).toBe(0);

      // discount_fixed on extra_days (baseGbAmount = 0)
      mockHarness = createMockDb({
        selectResults: [
          [
            {
              id: 'p2',
              code: 'OFF5K',
              type: 'discount_fixed',
              value: 5_000,
              active: true,
              maxUses: 100,
              currentUses: 0,
              maxUsesPerUser: 5,
              minPurchaseAmount: 0,
              maxDiscountAmount: null,
              firstPurchaseOnly: false,
              expiresAt: null,
            },
          ],
          [{ count: 0 }],
        ],
      });
      const fixedQuote = await promoSvc.quoteForPurchase(1001, 'OFF5K', 40_000, 0);
      expect(fixedQuote.discountAmount).toBe(5_000);
      expect(fixedQuote.finalAmount).toBe(35_000);

      // gift_gb rejected when baseGbAmount = 0
      mockHarness = createMockDb({
        selectResults: [
          [
            {
              id: 'p3',
              code: 'BONUSGB',
              type: 'gift_gb',
              value: 5,
              active: true,
              maxUses: 100,
              currentUses: 0,
              maxUsesPerUser: 5,
              minPurchaseAmount: 0,
              maxDiscountAmount: null,
              firstPurchaseOnly: false,
              expiresAt: null,
            },
          ],
          [{ count: 0 }],
        ],
      });
      await expect(promoSvc.quoteForPurchase(1001, 'BONUSGB', 40_000, 0)).rejects.toThrow();
    });
  });

  describe('4. BackupService Report Group fallback due check', () => {
    it('treats backup as due when backup_target_chat_id is blank but Report Group fallback exists', () => {
      const ts = makeTranslationMock({
        backup_enabled: 'true',
        backup_interval_hours: '24',
        backup_target_chat_id: '',
        backup_last_run_at: '',
      });
      const backupService = new BackupService(ts, {
        databaseUrl: 'postgres://localhost/test',
        credentialSecret: 'test-key',
      });

      expect(backupService.isBackupDue(new Date())).toBe(false);
      expect(backupService.isBackupDue(new Date(), { hasFallbackTarget: true })).toBe(true);
    });
  });

  describe('5. Report Group security allowlist, pause toggle, and General-topic fallback', () => {
    it('restricts Report Group callbacks strictly to stateless receipt and referral-fraud review actions', () => {
      expect(isReportGroupSafeCallbackData('rcpt:qa:rcpt_123')).toBe(true);
      expect(isReportGroupSafeCallbackData('adm:rcpt:ok:rcpt_123')).toBe(true);
      expect(isReportGroupSafeCallbackData('rcpt:rp:rcpt_123:0')).toBe(true);
      expect(isReportGroupSafeCallbackData('rcpt:rej:rcpt_123:0:fake_receipt')).toBe(true);
      expect(isReportGroupSafeCallbackData('adm:rff:ok:rff_12345678')).toBe(true);
      expect(isReportGroupSafeCallbackData('adm:rff:rej:rff_12345678')).toBe(true);

      // Must reject PII-exposing / admin navigation callbacks in group chats
      expect(isReportGroupSafeCallbackData('adm:usr:v:123456')).toBe(false);
      expect(isReportGroupSafeCallbackData('adm:rcpt:q:1')).toBe(false);
      expect(isReportGroupSafeCallbackData('adm:cln:mr')).toBe(false);
      expect(isReportGroupSafeCallbackData('adm:home')).toBe(false);
      expect(isReportGroupSafeCallbackData('adm:cfg:gen')).toBe(false);
    });

    it('supports pausing via enabled=false without wiping config, Persian digits, General fallback, and idempotent daily-report short-circuit', async () => {
      const ts = makeTranslationMock();
      const sendMessage = vi.fn();
      const transport: ReportGroupTransport = {
        sendMessage,
        sendPhoto: vi.fn(),
        sendDocument: vi.fn(),
      };
      const svc = new ReportGroupService(ts);
      svc.attachTransport(transport);

      // Persian digits normalize cleanly
      const updated = await svc.updateConfig({
        enabled: true,
        chatId: '-۱۰۰۱۲۳۴۵۶۷۸۹۰',
        topics: { purchases: 42 },
        dailyReportEnabled: true,
        dailyReportTime: '۰۸:۳۰',
      });
      expect(updated.chatId).toBe('-1001234567890');
      expect(updated.dailyReportTime).toBe('08:30');
      expect(svc.isConfigured()).toBe(true);
      expect(svc.getBackupTarget()).toEqual({ chatId: '-1001234567890' });

      // Thread-not-found falls back to General topic
      sendMessage
        .mockRejectedValueOnce(new Error('400: Bad Request: message thread not found'))
        .mockResolvedValueOnce({ message_id: 99 });
      const sent = await svc.sendToTopic('purchases', 'hello');
      expect(sent).toBe(true);
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage.mock.calls[0]?.[2]).toMatchObject({ message_thread_id: 42 });
      expect(sendMessage.mock.calls[1]?.[2]?.message_thread_id).toBeUndefined();

      // Pausing live event reports keeps chatId/topics & Backup-Only target active, while stopping live events
      await svc.updateConfig({ enabled: false, backup: { enabled: true } });
      expect(svc.getConfig().chatId).toBe('-1001234567890');
      expect(svc.getConfig().enabled).toBe(false);
      expect(svc.getConfig().mode).toBe('backup_only');
      expect(svc.isConfigured()).toBe(false);
      expect(svc.getBackupTarget()).toEqual({ chatId: '-1001234567890' });

      // Disconnecting the shared destination disables both reporting and backup target
      await svc.updateConfig({ chatId: '' });
      expect(svc.getBackupTarget()).toBeNull();

      // Reconnect and verify daily report short-circuits before DB queries when already sent today
      await svc.updateConfig({
        chatId: '-1001234567890',
        enabled: true,
        dailyReportEnabled: true,
        dailyReportTime: '00:00',
      });
      await ts.updateSettings({ daily_report_last_sent_date: '2026-12-29' });
      const skipRes = await svc.sendDailyReport({
        now: new Date('2026-12-29T10:00:00Z'),
        timezone: 'UTC',
        force: false,
      });
      expect(skipRes).toEqual({ sent: false, metrics: null });
      expect(mockHarness.db.select).not.toHaveBeenCalled();
    });
  });

  describe('6. Refund & Referral Anti-Fraud concurrency/clawback guards', () => {
    it('blocks refund with renewed_service after extra_gb/extra_days and gift_reward_used when gifted promo redeemed', async () => {
      const ts = makeTranslationMock({ refund_window_hours: '0' });
      const fakeRebecca = {
        getUser: vi.fn().mockResolvedValue({
          id: 42,
          username: 'u_test',
          status: 'active',
          used_traffic: 0,
          lifetime_used_traffic: 0,
          data_limit: 20 * 1024 ** 3,
          expire: Math.floor(Date.now() / 1000) + 86_400,
          created_at: '2026-12-29T08:00:00Z',
          note: purchaseOwnershipMarker('pi_init_1'),
        }),
      };
      const refundSvc = new RefundService(fakeRebecca as never, ts);
      const createdAt = new Date('2026-12-29T08:00:00Z');

      // Case A: completed extra_gb after purchase -> renewed_service
      mockHarness = createMockDb({
        selectResults: [
          [
            {
              id: 'cfg_1',
              telegramId: 1001,
              panelId: 'p1',
              configUsername: 'u_test',
              remoteUserId: null,
              remoteCreatedAt: 'created:2026-12-29T08:00:00Z',
              disabledReason: null,
              createdAt,
            },
          ],
          [{ isBanned: false }],
          [
            {
              id: 'pi_addon_1',
              type: 'extra_gb',
              amount: 10_000,
              status: 'completed',
              createdAt: new Date(createdAt.getTime() + 60_000),
              completedAt: new Date(createdAt.getTime() + 60_000),
            },
            {
              id: 'pi_init_1',
              type: 'new_config',
              amount: 50_000,
              status: 'completed',
              createdAt,
              completedAt: createdAt,
            },
          ],
        ],
      });
      const quoteAddon = await refundSvc.quote(1001, 'cfg_1');
      expect(quoteAddon).toEqual({ eligible: false, reason: 'renewed_service' });

      // Case B: attached gift promo already redeemed -> gift_reward_used
      mockHarness = createMockDb({
        selectResults: [
          [
            {
              id: 'cfg_2',
              telegramId: 1001,
              panelId: 'p1',
              configUsername: 'u_test',
              remoteUserId: null,
              remoteCreatedAt: 'created:2026-12-29T08:00:00Z',
              disabledReason: null,
              createdAt,
            },
          ],
          [{ isBanned: false }],
          [
            {
              id: 'pi_init_1',
              type: 'new_config',
              amount: 50_000,
              status: 'completed',
              createdAt,
              completedAt: createdAt,
            },
          ],
          [], // existingRefund
          [], // referralReward
          [], // cashback
          [{ rewardType: 'promo_code', promoCurrentUses: 1 }], // attachedGifts
        ],
      });
      const quoteGiftUsed = await refundSvc.quote(1001, 'cfg_2');
      expect(quoteGiftUsed).toEqual({ eligible: false, reason: 'gift_reward_used' });
    });

    it('forfeits held referral fraud payout when underlying purchase intent was refunded', async () => {
      const ts = makeTranslationMock({ referral_antifraud_enabled: 'true' });
      const fraudSvc = new ReferralFraudService(ts);

      mockHarness = createMockDb({
        selectResults: [
          [{ heldIntentId: 'pi_refunded_1' }], // peek
          [{ id: 'pi_refunded_1', status: 'completed', refundedAt: new Date() }], // locked intent
          [
            {
              id: 'rff_1',
              referrerTelegramId: 500,
              reason: 'burst_signups',
              status: 'open',
              heldIntentId: 'pi_refunded_1',
              heldBuyerTelegramId: 600,
              heldAmount: 15_000,
            },
          ],
        ],
        returningResults: [
          [
            {
              id: 'rff_1',
              referrerTelegramId: 500,
              status: 'rejected',
              heldAmount: 15_000,
            },
          ],
        ],
      });

      const res = await fraudSvc.approveFlag('rff_1', 1001);
      expect(res).not.toBeNull();
      expect(res?.approved).toBe(false);
      expect(res?.creditedAmount).toBe(0);
      expect(res?.flag.status).toBe('rejected');
    });
  });

  describe('7. Feature Toggles & Fail-Closed WebApp API Guards', () => {
    it('enforces tutorials global & per-OS toggles, nextPlansEnabled, and addon bounds end-to-end', async () => {
      const ts = makeTranslationMock({
        device_tutorials_enabled: 'true',
        device_tutorials_disabled_os: '',
        next_plans_enabled: 'true',
        addon_extra_gb_enabled: 'false',
        addon_extra_days_enabled: 'false',
        packages_json: JSON.stringify([
          {
            id: 'pkg_30g',
            name: '30 GB Plan',
            gbAmount: 30,
            durationDays: 30,
            price: 150_000,
            enabled: true,
            forPurchase: true,
            forRenewal: true,
          },
        ]),
      });
      const tutorialService = new TutorialService(ts);

      // Per-OS disable hides iOS only
      await tutorialService.updateSettings({ disabledOs: ['ios'] });
      expect(tutorialService.hasActiveTutorials()).toBe(true);
      expect(tutorialService.listActiveOs()).not.toContain('ios');
      expect(
        tutorialService.listTutorials({ includeDisabled: false }).every((t) => t.os !== 'ios')
      ).toBe(true);

      // Global disable hides everything
      await tutorialService.updateSettings({ enabled: false });
      expect(tutorialService.hasActiveTutorials()).toBe(false);
      expect(tutorialService.listTutorials({ includeDisabled: false })).toEqual([]);

      // Wire WebApp server to verify fail-closed API endpoints
      const pricingService = new PricingService(ts);
      const base = createMockUserServices();
      Object.assign(base.mockServices, {
        translationService: ts,
        pricingService,
        tutorialService,
        panelRegistry: {
          listPanels: vi.fn(() => [{ id: 'p1', name: 'Main', enabled: true, isDefault: true }]),
          getPanel: vi.fn(() => ({ id: 'p1', name: 'Main', enabled: true, isDefault: true })),
          getDefaultPanel: vi.fn(() => ({
            id: 'p1',
            name: 'Main',
            enabled: true,
            isDefault: true,
          })),
          getService: vi.fn(() => ({
            getAdminCapabilities: vi.fn().mockResolvedValue({ allow_next_plan: true }),
          })),
        },
        categoryService: { listCategories: vi.fn().mockResolvedValue([]) },
      });
      Object.assign(base.mockUserService, {
        recordAdminAction: vi.fn(async () => undefined),
        findProfile: vi.fn(async () => ({
          id: 'u_12345',
          telegramId: 12345,
          username: 'admin_user',
          firstName: 'Admin',
          lastName: null,
          balance: 500_000,
          reservedBalance: 0,
          creditLimit: 0,
          isBanned: false,
        })),
      });
      Object.assign(base.mockConfigService, {
        getOwnedConfigById: vi.fn().mockResolvedValue({
          id: 'cfg_1',
          telegramId: 12345,
          panelId: 'p1',
          serviceId: 1,
          configUsername: 'u_cfg',
          panelStatus: 'active',
          panelDataLimit: 50 * 1024 ** 3,
          panelUsedTraffic: 10 * 1024 ** 3,
          panelExpire: Math.floor(Date.now() / 1000) + 15 * 86_400,
        }),
      });

      const { Store } = createResettableRateLimitStore();
      const app = withWebAppClientHeaders(
        await createWebAppServer(createTestConfig({ ADMIN_IDS: [12345] }), base.mockServices, {
          serveStatic: false,
          rateLimitStore: Store,
          probeDatabase: async () => undefined,
        })
      );

      const authRes = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: {
          initData: createSignedInitData({ userId: 12345, botToken: TEST_BOT_TOKEN }),
        },
      });
      expect(authRes.statusCode).toBe(200);
      const token = (authRes.json() as { token: string }).token;
      const authHeaders = { authorization: `Bearer ${token}` };

      // 1. PUT /api/admin/packages/policies rejects min > max
      const badBounds = await app.inject({
        method: 'PUT',
        url: '/api/admin/packages/policies',
        headers: authHeaders,
        payload: { addonExtraGbMin: 50, addonExtraGbMax: 10 },
      });
      expect(badBounds.statusCode).toBe(400);
      expect((badBounds.json() as { code?: string }).code).toBe('INVALID_ADDON_BOUNDS');

      // 2. PUT /api/admin/packages/policies persists nextPlansEnabled = false
      const disableNextPlans = await app.inject({
        method: 'PUT',
        url: '/api/admin/packages/policies',
        headers: authHeaders,
        payload: { nextPlansEnabled: false },
      });
      expect(disableNextPlans.statusCode).toBe(200);
      expect(
        (disableNextPlans.json() as { policies: { nextPlansEnabled: boolean } }).policies
          .nextPlansEnabled
      ).toBe(false);

      // 3. GET /api/user/tutorials reflects disabled tutorials fail-closed
      const userTutorialsRes = await app.inject({
        method: 'GET',
        url: '/api/user/tutorials',
        headers: authHeaders,
      });
      expect(userTutorialsRes.statusCode).toBe(200);
      expect(userTutorialsRes.json()).toEqual({ enabled: false, tutorials: [] });

      // 4. POST /api/user/checkout fails closed for disabled extra_gb and extra_days
      const disabledGb = await app.inject({
        method: 'POST',
        url: '/api/user/checkout',
        headers: authHeaders,
        payload: { kind: 'extra_gb', configId: 'cfg_1', addon: { quantity: 10 } },
      });
      expect(disabledGb.statusCode).toBe(400);
      expect((disabledGb.json() as { code?: string }).code).toBe('ADDON_EXTRA_GB_DISABLED');

      const disabledDays = await app.inject({
        method: 'POST',
        url: '/api/user/checkout',
        headers: authHeaders,
        payload: { kind: 'extra_days', configId: 'cfg_1', addon: { quantity: 10 } },
      });
      expect(disabledDays.statusCode).toBe(400);
      expect((disabledDays.json() as { code?: string }).code).toBe('ADDON_EXTRA_DAYS_DISABLED');

      // 5. POST /api/user/checkout with useNextPlan=true fails closed when next_plans_enabled=false
      const disabledNextPlan = await app.inject({
        method: 'POST',
        url: '/api/user/checkout',
        headers: authHeaders,
        payload: {
          kind: 'renew_config',
          configId: 'cfg_1',
          packageId: 'pkg_30g',
          useNextPlan: true,
        },
      });
      expect(disabledNextPlan.statusCode).toBe(400);
      expect((disabledNextPlan.json() as { code?: string }).code).toBe('NEXT_PLAN_NOT_SUPPORTED');

      await app.close();
    });
  });
});
