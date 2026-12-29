import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createMockDb } from './_helpers/mockDb.js';

const hoistedDb = vi.hoisted(() => ({
  getDb: vi.fn(),
  getPool: vi.fn(),
  isDatabaseInitialized: vi.fn(() => false),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: hoistedDb.getDb,
  getPool: hoistedDb.getPool,
  isDatabaseInitialized: hoistedDb.isDatabaseInitialized,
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

import {
  PricingService,
  resolvePackageDurationSeconds,
  resolvePackagePolicyPricing,
  roundTomanByStep,
  type PackageOption,
} from '../../src/domain/services/PricingService.js';
import { resolvePurchasePackage } from '../../src/domain/services/PurchasePackageResolver.js';
import { WalletPurchaseSaga } from '../../src/domain/services/WalletPurchaseSaga.js';
import { determineRenewalOutcome } from '../../src/jobs/reconciler.js';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import {
  TEST_BOT_TOKEN,
  createMockUserServices,
  createResettableRateLimitStore,
  createSignedInitData,
  createTestConfig,
  withWebAppClientHeaders,
} from '../webapp/helpers/webappTestHarness.js';

function createSettingsMock(map: Record<string, string>) {
  return {
    getSetting: vi.fn((key: string, fallback = '') => (key in map ? map[key]! : fallback)),
    getSettingNum: vi.fn((key: string, fallback: number) => {
      if (!(key in map)) return fallback;
      const n = Number(map[key]);
      return Number.isFinite(n) ? n : fallback;
    }),
    getSettingBool: vi.fn((key: string, fallback = false) =>
      key in map ? map[key] === 'true' || map[key] === '1' : fallback
    ),
    getDefaultLocale: vi.fn(() => 'fa'),
    t: vi.fn((key: string) => key),
    setSetting: vi.fn(async (key: string, value: string) => {
      map[key] = value;
    }),
    updateSettings: vi.fn(async (batch: Record<string, string>) => {
      Object.assign(map, batch);
    }),
    reloadCache: vi.fn(async () => undefined),
  } as never;
}

describe('v0.9.5 Phase 3A — Add-ons (No Reset) & Pricing Engine Upgrades', () => {
  beforeEach(() => {
    hoistedDb.getDb.mockReset();
    hoistedDb.getPool.mockReset();
    hoistedDb.isDatabaseInitialized.mockReturnValue(false);
  });

  it('1) PricingService parses durationHours, firstPurchasePrice, forPurchase/forRenewal, checkoutNote, and USDT fields', () => {
    const raw = JSON.stringify([
      {
        id: 'hourly_vip',
        name: '24h Boost',
        gbAmount: 10,
        durationDays: 1,
        durationHours: 12,
        price: 50_000,
        firstPurchasePrice: 35_000,
        forPurchase: true,
        forRenewal: false,
        checkoutNote: 'Valid for 12 hours from activation',
        priceCurrency: 'USDT',
        currencyPrice: 2.5,
        enabled: true,
      },
      {
        id: 'legacy_renew_only',
        name: 'Legacy Renewal',
        gbAmount: 30,
        durationDays: 30,
        price: 90_000,
        forPurchase: false,
        forRenewal: true,
        enabled: true,
      },
    ]);

    const pricing = new PricingService(createSettingsMock({ packages_json: raw }));
    const all = pricing.getPackages(undefined, undefined, true);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({
      id: 'hourly_vip',
      durationHours: 12,
      firstPurchasePrice: 35_000,
      forPurchase: true,
      forRenewal: false,
      checkoutNote: 'Valid for 12 hours from activation',
      priceCurrency: 'USDT',
      currencyPrice: 2.5,
    });
    expect(resolvePackageDurationSeconds(all[0]!)).toBe(12 * 3600);
    expect(pricing.getPackagesForShop().map((p) => p.id)).toEqual(['hourly_vip']);
    expect(pricing.getPackagesForRenewal().map((p) => p.id)).toEqual(['legacy_renew_only']);
  });

  it('2) roundTomanByStep and fail-closed USDT pricing work accurately with rounding steps 100/1000/10000', () => {
    expect(roundTomanByStep(123_456, 100)).toBe(123_500);
    expect(roundTomanByStep(123_456, 1_000)).toBe(123_000);
    expect(roundTomanByStep(123_456, 10_000)).toBe(120_000);

    const usdtPkg: PackageOption = {
      id: 'usdt_plan',
      name: 'USD Plan',
      gbAmount: 50,
      durationDays: 30,
      price: 200_000,
      priceCurrency: 'USDT',
      currencyPrice: 2.5,
      enabled: true,
    };

    const freshRate = {
      rateToman: 81_234,
      provider: 'nobitex',
      fetchedAt: new Date(Date.now() - 5 * 60_000),
      source: 'live' as const,
    };
    const priced = resolvePackagePolicyPricing(usdtPkg, [], null, new Date(), {
      liveUsdRate: freshRate,
      currencyRoundingStep: 1_000,
      currencyRateMaxAgeMinutes: 60,
    });
    expect(priced.currencyUnavailable).toBe(false);
    // 2.5 * 81,234 = 203,085 -> rounded to 1,000 = 203,000
    expect(priced.effectivePrice).toBe(203_000);
    expect(priced.appliedUsdtRate).toBe(81_234);

    // Fail-closed when rate is stale
    const staleRate = {
      ...freshRate,
      fetchedAt: new Date(Date.now() - 120 * 60_000),
    };
    const blockedStale = resolvePackagePolicyPricing(usdtPkg, [], null, new Date(), {
      liveUsdRate: staleRate,
      currencyRoundingStep: 1_000,
      currencyRateMaxAgeMinutes: 60,
    });
    expect(blockedStale.currencyUnavailable).toBe(true);

    // Fail-closed when rate is missing
    const blockedMissing = resolvePackagePolicyPricing(usdtPkg, [], null, new Date(), {
      liveUsdRate: null,
      currencyRoundingStep: 1_000,
      currencyRateMaxAgeMinutes: 60,
    });
    expect(blockedMissing.currencyUnavailable).toBe(true);
  });

  it('3) firstPurchasePrice applies only on new purchase for first-time buyers and never on renewals', () => {
    const pkg: PackageOption = {
      id: 'starter_30',
      name: 'Starter 30GB',
      gbAmount: 30,
      durationDays: 30,
      price: 100_000,
      firstPurchasePrice: 70_000,
      enabled: true,
    };

    const firstBuy = resolvePackagePolicyPricing(pkg, [], null, new Date(), {
      isFirstPurchase: true,
      isRenewal: false,
    });
    expect(firstBuy.firstPurchaseApplied).toBe(true);
    expect(firstBuy.effectivePrice).toBe(70_000);
    expect(firstBuy.originalPrice).toBe(100_000);

    const returningBuy = resolvePackagePolicyPricing(pkg, [], null, new Date(), {
      isFirstPurchase: false,
      isRenewal: false,
    });
    expect(returningBuy.firstPurchaseApplied).toBe(false);
    expect(returningBuy.effectivePrice).toBe(100_000);

    const renewal = resolvePackagePolicyPricing(pkg, [], null, new Date(), {
      isFirstPurchase: true,
      isRenewal: true,
    });
    expect(renewal.firstPurchaseApplied).toBe(false);
    expect(renewal.effectivePrice).toBe(100_000);
  });

  it('4) PurchasePackageResolver enforces forPurchase/forRenewal and fails closed (503) on missing USDT rate', () => {
    const raw = JSON.stringify([
      {
        id: 'renew_only',
        name: 'Legacy Plan',
        gbAmount: 30,
        durationDays: 30,
        price: 90_000,
        forPurchase: false,
        forRenewal: true,
        enabled: true,
      },
      {
        id: 'usdt_only',
        name: 'USDT Plan',
        gbAmount: 40,
        durationDays: 30,
        price: 150_000,
        priceCurrency: 'USDT',
        currencyPrice: 2,
        enabled: true,
      },
    ]);
    const ts = createSettingsMock({ packages_json: raw });
    const pricing = new PricingService(ts);

    const buyLegacy = resolvePurchasePackage({
      packageId: 'renew_only',
      pricingService: pricing,
      translationService: ts,
      isRenewal: false,
    });
    expect(buyLegacy.success).toBe(false);
    if (!buyLegacy.success) expect(buyLegacy.code).toBe('PACKAGE_NOT_FOR_PURCHASE');

    const renewLegacy = resolvePurchasePackage({
      packageId: 'renew_only',
      pricingService: pricing,
      translationService: ts,
      isRenewal: true,
    });
    expect(renewLegacy.success).toBe(true);

    const usdtNoRate = resolvePurchasePackage({
      packageId: 'usdt_only',
      pricingService: pricing,
      translationService: ts,
      isRenewal: false,
      liveUsdRate: null,
    });
    expect(usdtNoRate.success).toBe(false);
    if (!usdtNoRate.success) {
      expect(usdtNoRate.status).toBe(503);
      expect(usdtNoRate.code).toBe('CURRENCY_RATE_UNAVAILABLE');
    }
  });

  it('5) PricingService.getAddonQuote computes Extra GB & Extra Days with group discounts and enforces bounds', () => {
    const ts = createSettingsMock({
      addon_extra_gb_enabled: 'true',
      addon_extra_gb_price_per_gb: '6000',
      addon_extra_gb_min: '5',
      addon_extra_gb_max: '100',
      addon_extra_days_enabled: 'true',
      addon_extra_days_price_per_day: '2500',
      addon_extra_days_min: '3',
      addon_extra_days_max: '90',
    });
    const pricing = new PricingService(ts);

    const gbQuote = pricing.getAddonQuote('extra_gb', 10, { discountPercent: 10 });
    expect(gbQuote.originalPrice).toBe(60_000);
    expect(gbQuote.groupDiscountAmount).toBe(6_000);
    expect(gbQuote.finalPrice).toBe(54_000);

    const daysQuote = pricing.getAddonQuote('extra_days', 10, null);
    expect(daysQuote.finalPrice).toBe(25_000);

    expect(() => pricing.getAddonQuote('extra_gb', 2)).toThrow('INVALID_ADDON_GB_AMOUNT');
  });

  it('6) WalletPurchaseSaga extra_gb & extra_days never call resetUserTraffic and reactivate limited/expired configs', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const gib = 1024 ** 3;

    const makeSaga = (serviceMock: Record<string, unknown>) =>
      new WalletPurchaseSaga(
        {
          resolveTarget: vi.fn(async () => ({
            panelId: 'main',
            serviceId: 1,
            service: serviceMock as never,
          })),
        },
        { processCompletedPurchase: vi.fn(async () => undefined) } as never,
        {
          redeemInTransaction: vi.fn(async () => undefined),
          commitReservedPurchasePromoInTransaction: vi.fn(async () => undefined),
          finalizeReservedPurchasePromo: vi.fn(async () => undefined),
          releaseReservedPurchasePromoInTransaction: vi.fn(async () => undefined),
        } as never,
        false
      );

    // 6a. extra_gb on a limited config -> increases data_limit, status active, NO resetUserTraffic!
    const dbGb = createMockDb({
      selectResults: [
        // 1) existing pending intent check
        [],
        // 2) locked user row inside phase 1 tx
        [
          {
            balance: 200_000,
            reservedBalance: 0,
            isBanned: false,
            groupId: null,
            groupExpiresAt: null,
          },
        ],
        // 3) owned config lookup inside phase 2
        [
          {
            id: 'cfg-gb-1',
            telegramId: 1001,
            panelId: 'main',
            serviceId: 1,
            configUsername: 'u_gb_1',
            remoteUserId: 77,
            remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            panelStatus: 'limited',
            panelDataLimit: 10 * gib,
            panelUsedTraffic: 10 * gib,
            panelExpire: nowSec + 10 * 86_400,
          },
        ],
        // 4) phase 3 cashback / final user row lookup
        [{ balance: 150_000, reservedBalance: 0 }],
        [],
      ],
      returningResults: [
        [{ telegramId: 1001 }],
        [{ id: 'intent-gb-1' }],
        [{ id: 'intent-gb-1' }],
        [{ balance: 150_000 }],
        [{ id: 'cfg-gb-1' }],
      ],
    });
    hoistedDb.getDb.mockReturnValue(dbGb.db);

    const updateUser = vi.fn(async () => ({
      id: 77,
      username: 'u_gb_1',
      status: 'active',
      data_limit: 20 * gib,
      used_traffic: 10 * gib,
      expire: nowSec + 10 * 86_400,
      created_at: '2026-01-01T00:00:00Z',
    }));
    const resetTraffic = vi.fn(async () => undefined);
    const getUser = vi.fn().mockResolvedValue({
      id: 77,
      username: 'u_gb_1',
      status: 'limited',
      data_limit: 10 * gib,
      used_traffic: 10 * gib,
      expire: nowSec + 10 * 86_400,
      created_at: '2026-01-01T00:00:00Z',
    });

    const sagaGb = makeSaga({
      getUser,
      getUserById: getUser,
      updateUser,
      updateUserById: updateUser,
      resetUserTraffic: resetTraffic,
      resetUserTrafficById: resetTraffic,
    });

    const resultGb = await sagaGb.execute({
      telegramId: 1001,
      amount: 50_000,
      type: 'extra_gb',
      gbAmount: 10,
      durationDays: 0,
      configUsername: 'u_gb_1',
      panelId: 'main',
      serviceId: 1,
    });

    expect(resultGb.configUsername).toBe('u_gb_1');
    expect(resetTraffic).not.toHaveBeenCalled();
    expect(updateUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        data_limit: 20 * gib,
        status: 'active',
      })
    );

    // 6b. extra_days on an expired config -> extends expire from now, reactivates, NO resetUserTraffic!
    const dbDays = createMockDb({
      selectResults: [
        [],
        [
          {
            balance: 150_000,
            reservedBalance: 0,
            isBanned: false,
            groupId: null,
            groupExpiresAt: null,
          },
        ],
        [
          {
            id: 'cfg-days-1',
            telegramId: 1001,
            panelId: 'main',
            serviceId: 1,
            configUsername: 'u_days_1',
            remoteUserId: 88,
            remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            panelStatus: 'expired',
            panelDataLimit: 30 * gib,
            panelUsedTraffic: 5 * gib,
            panelExpire: nowSec - 86_400,
          },
        ],
        [{ balance: 130_000, reservedBalance: 0 }],
        [],
      ],
      returningResults: [
        [{ telegramId: 1001 }],
        [{ id: 'intent-days-1' }],
        [{ id: 'intent-days-1' }],
        [{ balance: 130_000 }],
        [{ id: 'cfg-days-1' }],
      ],
    });
    hoistedDb.getDb.mockReturnValue(dbDays.db);

    const updateUserDays = vi.fn(async () => ({
      id: 88,
      username: 'u_days_1',
      status: 'active',
      data_limit: 30 * gib,
      used_traffic: 5 * gib,
      expire: nowSec + 10 * 86_400,
      created_at: '2026-01-01T00:00:00Z',
    }));
    const resetTrafficDays = vi.fn(async () => undefined);
    const getUserDays = vi.fn().mockResolvedValue({
      id: 88,
      username: 'u_days_1',
      status: 'expired',
      data_limit: 30 * gib,
      used_traffic: 5 * gib,
      expire: nowSec - 86_400,
      created_at: '2026-01-01T00:00:00Z',
    });

    const sagaDays = makeSaga({
      getUser: getUserDays,
      getUserById: getUserDays,
      updateUser: updateUserDays,
      updateUserById: updateUserDays,
      resetUserTraffic: resetTrafficDays,
      resetUserTrafficById: resetTrafficDays,
    });

    const resultDays = await sagaDays.execute({
      telegramId: 1001,
      amount: 20_000,
      type: 'extra_days',
      gbAmount: 0,
      durationDays: 10,
      configUsername: 'u_days_1',
      panelId: 'main',
      serviceId: 1,
    });

    expect(resultDays.configUsername).toBe('u_days_1');
    expect(resetTrafficDays).not.toHaveBeenCalled();
    expect(updateUserDays).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: 'active',
      })
    );
  });

  it('7) reconciler.determineRenewalOutcome recognizes extra_gb and extra_days without flagging partial_renewal', () => {
    const gib = 1024 ** 3;
    const nowSec = Math.floor(Date.now() / 1000);

    const gbOutcome = determineRenewalOutcome(
      {
        type: 'extra_gb',
        useNextPlan: false,
        gbAmount: 10,
        durationDays: 0,
        previousStatus: 'limited',
        expectedStatus: 'active',
        previousUsedTraffic: 8 * gib,
        previousDataLimit: 10 * gib,
        expectedDataLimit: 20 * gib,
        previousExpire: nowSec + 5 * 86_400,
        expectedExpire: nowSec + 5 * 86_400,
      } as never,
      {
        status: 'active',
        used_traffic: 8 * gib,
        data_limit: 20 * gib,
        expire: nowSec + 5 * 86_400,
      } as never
    );
    expect(gbOutcome).toBe('applied');

    const daysOutcome = determineRenewalOutcome(
      {
        type: 'extra_days',
        useNextPlan: false,
        gbAmount: 0,
        durationDays: 15,
        previousStatus: 'active',
        expectedStatus: 'active',
        previousUsedTraffic: 8 * gib,
        previousDataLimit: 20 * gib,
        expectedDataLimit: 20 * gib,
        previousExpire: nowSec + 5 * 86_400,
        expectedExpire: nowSec + 20 * 86_400,
      } as never,
      {
        status: 'active',
        used_traffic: 8 * gib,
        data_limit: 20 * gib,
        expire: nowSec + 20 * 86_400,
      } as never
    );
    expect(daysOutcome).toBe('applied');
  });

  describe('8) WebApp User Add-on Options & Admin Policies Routes', () => {
    let app: FastifyInstance;
    let userCookie = '';
    let adminCookie = '';
    const rateLimits = createResettableRateLimitStore();
    const settingsStore: Record<string, string> = {
      packages_json: JSON.stringify([
        {
          id: 'std_30',
          name: 'Standard 30GB',
          gbAmount: 30,
          durationDays: 30,
          price: 100_000,
          enabled: true,
        },
      ]),
      addon_extra_gb_enabled: 'true',
      addon_extra_gb_price_per_gb: '5000',
      addon_extra_gb_min: '5',
      addon_extra_gb_max: '200',
      addon_extra_days_enabled: 'true',
      addon_extra_days_price_per_day: '2000',
      addon_extra_days_min: '5',
      addon_extra_days_max: '180',
      currency_price_rounding_step: '1000',
      currency_rate_max_age_minutes: '60',
    };

    beforeAll(async () => {
      const ts = createSettingsMock(settingsStore);
      const pricingService = new PricingService(ts);
      const cfg = {
        id: 'cfg-addon-1',
        telegramId: 424242,
        panelId: 'default',
        serviceId: 1,
        configUsername: 'u_addon_1',
        panelStatus: 'limited',
        panelDataLimit: 30 * 1024 ** 3,
        panelUsedTraffic: 30 * 1024 ** 3,
        panelExpire: Math.floor(Date.now() / 1000) + 15 * 86_400,
        autoRenewEnabled: false,
        createdAt: new Date(),
      };
      const base = createMockUserServices();
      Object.assign(base.mockServices, {
        translationService: ts,
        pricingService,
        adminService: {
          adminIds: [999001],
          isAdmin: vi.fn((id: number) => id === 999001),
        },
      });
      Object.assign(base.mockConfigService, {
        getOwnedConfigById: vi.fn(async (tid: number, id: string) =>
          tid === 424242 && id === 'cfg-addon-1' ? cfg : undefined
        ),
        getConfigById: vi.fn(async (id: string) => (id === 'cfg-addon-1' ? cfg : undefined)),
      });
      base.mockUserService.findProfile.mockImplementation(async (id: string) => ({
        telegramId: Number(id),
        username: Number(id) === 999001 ? 'admin3a' : 'buyer3a',
        firstName: 'Test',
        balance: 500_000,
        reservedBalance: 0,
        locale: 'fa',
      }));

      app = withWebAppClientHeaders(
        await createWebAppServer(createTestConfig({ adminIds: [999001] }), base.mockServices, {
          serveStatic: false,
          rateLimitStore: rateLimits.Store,
        })
      );

      const userAuth = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData: createSignedInitData({ userId: 424242, botToken: TEST_BOT_TOKEN }) },
      });
      userCookie = userAuth.cookies.find((c) => c.name === 'session')?.value ?? '';

      const adminAuth = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData: createSignedInitData({ userId: 999001, botToken: TEST_BOT_TOKEN }) },
      });
      adminCookie = adminAuth.cookies.find((c) => c.name === 'session')?.value ?? '';
    });

    afterAll(async () => {
      await app?.close();
    });

    it('returns eligible Extra GB & Extra Days options for a limited config', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/user/configs/cfg-addon-1/addon-options',
        cookies: { session: userCookie },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.extraGb).toMatchObject({
        enabled: true,
        eligible: true,
        pricePerGb: 5000,
        minGb: 5,
        maxGb: 200,
      });
      expect(body.extraDays).toMatchObject({
        enabled: true,
        eligible: true,
        pricePerDay: 2000,
        minDays: 5,
        maxDays: 180,
      });
    });

    it('updates add-on tariffs and USDT currency rounding via PUT /api/admin/packages/policies', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/admin/packages/policies',
        cookies: { session: adminCookie },
        payload: {
          currencyPriceRoundingStep: 10000,
          currencyRateMaxAgeMinutes: 45,
          addonExtraGbEnabled: true,
          addonExtraGbPricePerGb: 7500,
          addonExtraDaysEnabled: false,
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.policies).toMatchObject({
        currencyPriceRoundingStep: 10000,
        currencyRateMaxAgeMinutes: 45,
        addonExtraGbEnabled: true,
        addonExtraGbPricePerGb: 7500,
        addonExtraDaysEnabled: false,
      });
    });
  });
});
