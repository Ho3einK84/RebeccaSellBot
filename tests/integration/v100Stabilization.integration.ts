import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { getDb } from '../../src/infra/db.js';
import {
  bulkGiftItems,
  bulkGiftJobs,
  forappDeposits,
  inventoryReservations,
  promoCodes,
  purchaseGiftGrants,
  purchaseIntents,
  refundIntents,
  topupReceipts,
  userConfigs,
  users,
} from '../../src/infra/schema.js';
import { queryTopupsPage } from '../../src/domain/services/wallet/walletTopupQueries.js';
import { runDataPruningSweep } from '../../src/jobs/dataPruning.js';
import {
  PurchaseGiftService,
  RefundClawbackReservedConflictError,
  clawbackPurchaseGiftsInTx,
  validatePurchaseGiftInput,
} from '../../src/domain/services/PurchaseGiftService.js';
import { PurchaseCheckoutService } from '../../src/domain/services/PurchaseCheckoutService.js';
import { WalletPurchaseSaga } from '../../src/domain/services/WalletPurchaseSaga.js';
import { AutoRenewalAlreadySatisfiedError } from '../../src/domain/services/WalletContracts.js';
import { PromoService } from '../../src/domain/services/PromoService.js';
import { ReferralService } from '../../src/domain/services/ReferralService.js';
import { ReferralFraudService } from '../../src/domain/services/ReferralFraudService.js';
import { RebeccaWebhookService } from '../../src/domain/services/RebeccaWebhookService.js';
import { RefundService } from '../../src/domain/services/RefundService.js';
import { paymentOrders, referralFraudFlags } from '../../src/infra/schema.js';
import { NowPaymentsProcessor } from '../../src/domain/services/automatedPayment/nowPaymentsProcessor.js';
import { computeNowPaymentsSignature } from '../../src/infra/NowPaymentsClient.js';
import {
  ConfigService,
  ConfigSuspendedByAdminError,
} from '../../src/domain/services/ConfigService.js';
import { BulkGiftService } from '../../src/domain/services/BulkGiftService.js';
import { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import { RebeccaApiError, type RebeccaService } from '../../src/domain/services/RebeccaService.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import {
  describeIntegration,
  registerIntegrationLifecycleHooks,
  remoteUser,
  seedIntegrationUser,
} from './_helpers/dbHarness.js';

function makeTranslationStub(settingsMap: Record<string, string> = {}): TranslationService {
  return {
    resolveLocale: () => 'en',
    getDefaultLocale: () => 'en',
    get: (key: string) => key,
    t: (key: string) => key,
    getSetting: (key: string, fb = '') => settingsMap[key] ?? fb,
    getSettingBool: (key: string, fb = false) => {
      const v = settingsMap[key];
      if (v === undefined) return fb;
      const lower = v.trim().toLowerCase();
      return fb ? lower !== 'false' && lower !== '0' : lower === 'true' || lower === '1';
    },
    getSettingNum: (key: string, fb = 0) => {
      const v = settingsMap[key];
      if (v === undefined) return fb;
      const n = Number(v);
      return Number.isFinite(n) ? n : fb;
    },
  } as unknown as TranslationService;
}

describeIntegration('v1.0.0 Stabilization Regression Suite (Real PostgreSQL 19)', () => {
  registerIntegrationLifecycleHooks();

  it('P0-1: PurchaseGiftService grants promo_code with valid PG UUID and enforces discount_fixed int32 ceiling', async () => {
    expect(() =>
      validatePurchaseGiftInput({
        title: 'Overflow Promo',
        triggerType: 'first_purchase',
        rewardType: 'promo_code',
        promoDiscountType: 'discount_fixed',
        rewardValue: 2_147_483_648,
      })
    ).toThrow('INVALID_GIFT_REWARD_VALUE');

    const db = getDb();
    const userId = 10_001_001;
    await seedIntegrationUser(userId, { balance: 100_000 });

    await db.insert(purchaseIntents).values({
      id: 'pi_v100_promo_gift',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      amount: 50_000,
      type: 'new_config',
      status: 'completed',
      configUsername: 'u_promo_gift_1',
      gbAmount: 10,
      durationDays: 30,
      completedAt: new Date(),
    });

    const giftSvc = new PurchaseGiftService();
    const createdGift = await giftSvc.createGift({
      title: 'Welcome 20% Coupon',
      triggerType: 'first_purchase',
      rewardType: 'promo_code',
      promoDiscountType: 'discount_percent',
      rewardValue: 20,
      promoValidDays: 14,
      maxUsesPerUser: 1,
    });

    const granted = await giftSvc.grantForCompletedPurchase({
      purchaseIntentId: 'pi_v100_promo_gift',
      telegramId: userId,
      kind: 'new_config',
      isFirstPurchase: true,
    });

    expect(granted).toHaveLength(1);
    const code = granted[0]!.generatedPromoCode!;
    expect(code).toMatch(/^GIFT[0-9A-F]{8}$/);

    const [promoRow] = await db.select().from(promoCodes).where(eq(promoCodes.code, code)).limit(1);
    expect(promoRow).toBeDefined();
    expect(promoRow!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(promoRow!.active).toBe(true);
    expect(promoRow!.value).toBe(20);

    const promoSvc = new PromoService();
    const quote = await promoSvc.quoteForPurchase(userId, code, 100_000, 20);
    expect(quote.finalAmount).toBe(80_000);

    // P0-4 part: deleting the parent gift rule preserves purchase_gift_grants via ON DELETE SET NULL
    expect(await giftSvc.deleteGift(createdGift.id)).toBe(true);
    const grantsAfterDelete = await db
      .select()
      .from(purchaseGiftGrants)
      .where(eq(purchaseGiftGrants.purchaseIntentId, 'pi_v100_promo_gift'));
    expect(grantsAfterDelete).toHaveLength(1);
    expect(grantsAfterDelete[0]!.giftId).toBeNull();
    expect(grantsAfterDelete[0]!.generatedPromoCode).toBe(code);
  });

  it('P0-2: firstPurchasePrice multi-checkout exploit is rejected atomically inside WalletPurchaseSaga', async () => {
    const db = getDb();
    const userId = 10_001_002;
    await seedIntegrationUser(userId, { balance: 200_000 });

    let nextRemoteId = 500;
    const mockRebecca = {
      getUser: vi.fn(async () => {
        throw new RebeccaApiError(404, '/api/user', 'not found');
      }),
      createUser: vi.fn(async (payload: { username: string; note?: string }) =>
        remoteUser(payload.username, {
          id: ++nextRemoteId,
          note: payload.note ?? null,
        })
      ),
    } as unknown as RebeccaService;

    const mockPanels = {
      resolveTarget: vi.fn(async () => ({
        panelId: 'legacy',
        serviceId: 1,
        service: mockRebecca,
      })),
    };

    const checkoutSvc = new PurchaseCheckoutService(mockPanels as never);
    const pkg = {
      id: 'pkg_first_buy',
      name: 'Starter 10GB',
      gbAmount: 10,
      durationDays: 30,
      price: 50_000,
    };

    // User opens TWO checkouts simultaneously before purchasing either
    const co1 = await checkoutSvc.create({
      telegramId: userId,
      kind: 'new_config',
      pkg,
      quotedAmount: 50_000,
      firstPurchaseApplied: true,
    });
    const co2 = await checkoutSvc.create({
      telegramId: userId,
      kind: 'new_config',
      pkg,
      quotedAmount: 50_000,
      firstPurchaseApplied: true,
    });
    expect(co1.firstPurchaseApplied).toBe(true);
    expect(co2.firstPurchaseApplied).toBe(true);

    const promoSvc = new PromoService();
    const referralSvc = new ReferralService(makeTranslationStub());
    const saga = new WalletPurchaseSaga(mockPanels as never, referralSvc, promoSvc);

    // First checkout succeeds
    const firstResult = await saga.execute({
      telegramId: userId,
      amount: co1.amount,
      maxAmount: co1.quotedAmount,
      type: 'new_config',
      configUsername: 'first_buy_cfg_1',
      gbAmount: co1.gbAmount,
      durationDays: co1.durationDays,
      panelId: co1.panelId,
      serviceId: co1.serviceId,
      packageId: co1.packageId,
      packageName: co1.packageName,
      checkoutId: co1.id,
      firstPurchaseApplied: co1.firstPurchaseApplied,
    });
    expect(firstResult.success).toBe(true);

    // Second pre-created checkout with firstPurchaseApplied MUST fail atomically
    await expect(
      saga.execute({
        telegramId: userId,
        amount: co2.amount,
        maxAmount: co2.quotedAmount,
        type: 'new_config',
        configUsername: 'first_buy_cfg_2',
        gbAmount: co2.gbAmount,
        durationDays: co2.durationDays,
        panelId: co2.panelId,
        serviceId: co2.serviceId,
        packageId: co2.packageId,
        packageName: co2.packageName,
        checkoutId: co2.id,
        firstPurchaseApplied: co2.firstPurchaseApplied,
      })
    ).rejects.toThrow('FIRST_PURCHASE_ALREADY_USED');

    const [userRow] = await db.select().from(users).where(eq(users.telegramId, userId)).limit(1);
    expect(userRow!.balance).toBe(150_000);
    expect(userRow!.reservedBalance).toBe(0);
  });

  it('P0-3: RebeccaWebhookService deduplicates user_limited + user_expired auto-renew and guards stale status updates', async () => {
    const db = getDb();
    const userId = 10_001_003;
    await seedIntegrationUser(userId, { balance: 300_000 });

    const syncedAt = new Date('2026-12-01T12:00:00Z');
    const futureExpire = Math.floor(syncedAt.getTime() / 1000) + 30 * 86_400;
    await db.insert(userConfigs).values({
      id: 'uc_wh_auto_1',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'wh_auto_cfg',
      remoteUserId: 7001,
      panelStatus: 'active',
      panelDataLimit: 20 * 1024 ** 3,
      panelExpire: futureExpire,
      lastSyncedAt: syncedAt,
      autoRenewEnabled: true,
      autoRenewPackageId: 'pkg_renew_1',
      autoRenewPrice: 100_000,
    });

    const executePurchaseSaga = vi.fn(async () => ({
      success: true,
      configUsername: 'wh_auto_cfg',
    }));
    const liveUserMock = vi.fn(async () =>
      remoteUser('wh_auto_cfg', {
        id: 7001,
        status: 'limited',
        used_traffic: 20 * 1024 ** 3,
        data_limit: 20 * 1024 ** 3,
      })
    );

    const webhookSvc = new RebeccaWebhookService({
      panels: {
        getPanel: () => ({ id: 'legacy', enabled: true }),
        getService: () => ({ getUser: liveUserMock, getUserById: liveUserMock }),
      } as never,
      translationService: makeTranslationStub(),
      telegramApi: { sendMessage: vi.fn(async () => ({ message_id: 1 })) },
      walletService: {
        getAvailableBalance: async () => 300_000,
        executePurchaseSaga,
      } as never,
      pricingService: {
        getPackages: () => [
          {
            id: 'pkg_renew_1',
            name: 'Renew 20GB',
            gbAmount: 20,
            durationDays: 30,
            price: 80_000,
            enabled: true,
            forRenewal: true,
          },
        ],
      } as never,
      secret: 'wh_secret_v100',
    });

    // Stale webhook with enqueued_at BEFORE lastSyncedAt must NOT overwrite active status
    await webhookSvc.handleWebhook(
      {
        username: 'wh_auto_cfg',
        action: 'user_disabled',
        panelId: 'legacy',
        enqueued_at: Math.floor(syncedAt.getTime() / 1000) - 600,
        user: { id: 7001 },
      },
      'wh_secret_v100',
      syncedAt.getTime() + 10_000
    );
    const [afterStale] = await db
      .select({ panelStatus: userConfigs.panelStatus })
      .from(userConfigs)
      .where(eq(userConfigs.id, 'uc_wh_auto_1'));
    expect(afterStale!.panelStatus).toBe('active');

    // Simultaneous user_limited + user_expired MUST trigger auto-renew AT MOST ONCE
    const nowMs = syncedAt.getTime() + 60_000;
    const batchRes = await webhookSvc.handleWebhook(
      [
        { username: 'wh_auto_cfg', action: 'user_limited', panelId: 'legacy', user: { id: 7001 } },
        { username: 'wh_auto_cfg', action: 'user_expired', panelId: 'legacy', user: { id: 7001 } },
      ],
      'wh_secret_v100',
      nowMs
    );
    expect(batchRes.statusCode).toBe(200);
    expect(executePurchaseSaga).toHaveBeenCalledTimes(1);
  });

  it('P0-4: RefundService suspends gift promo codes during pending refund, blocks late gifts, and preserves reservedBalance on clawback', async () => {
    const db = getDb();
    const userId = 10_001_004;
    await seedIntegrationUser(userId, { balance: 100_000, reservedBalance: 0 });

    const createdAt = new Date();
    const remoteCreatedIso = '2026-12-01T00:00:00Z';
    await db.insert(purchaseIntents).values({
      id: 'pi_v100_refund_1',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      amount: 50_000,
      type: 'new_config',
      status: 'completed',
      configUsername: 'cfg_refund_toctou',
      gbAmount: 10,
      durationDays: 30,
      completedAt: createdAt,
      createdAt,
    });
    await db.insert(userConfigs).values({
      id: 'uc_refund_toctou',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'cfg_refund_toctou',
      remoteUserId: 8001,
      panelStatus: 'active',
      remoteCreatedAt: `created:${remoteCreatedIso}`,
    });

    const giftSvc = new PurchaseGiftService();
    const promoGift = await giftSvc.createGift({
      title: 'Refund Promo Test',
      triggerType: 'first_purchase',
      rewardType: 'promo_code',
      promoDiscountType: 'discount_percent',
      rewardValue: 15,
    });
    const granted = await giftSvc.grantForCompletedPurchase({
      purchaseIntentId: 'pi_v100_refund_1',
      telegramId: userId,
      kind: 'new_config',
      isFirstPurchase: true,
    });
    const giftCode = granted[0]!.generatedPromoCode!;

    // Observe promo code status WHILE deleteUser is in-flight!
    let promoActiveDuringDelete: boolean | undefined;
    let lateGiftGrantedDuringRefund = false;
    const secondGift = await giftSvc.createGift({
      title: 'Late Wallet Gift',
      triggerType: 'first_purchase',
      rewardType: 'wallet_credit',
      rewardValue: 20_000,
    });

    const mockRebecca = {
      getUser: vi.fn(async () =>
        remoteUser('cfg_refund_toctou', {
          id: 8001,
          used_traffic: 0,
          lifetime_used_traffic: 0,
          created_at: remoteCreatedIso,
          note: 'rsbot:pi_v100_refund_1',
        })
      ),
      getUserById: vi.fn(async () =>
        remoteUser('cfg_refund_toctou', {
          id: 8001,
          used_traffic: 0,
          lifetime_used_traffic: 0,
          created_at: remoteCreatedIso,
          note: 'rsbot:pi_v100_refund_1',
        })
      ),
      deleteUser: vi.fn(async () => {
        const [p] = await db
          .select({ active: promoCodes.active })
          .from(promoCodes)
          .where(eq(promoCodes.code, giftCode));
        promoActiveDuringDelete = p?.active;

        // A late gift attempt while refund_intents is pending MUST be blocked
        const lateRes = await giftSvc.grantForCompletedPurchase({
          purchaseIntentId: 'pi_v100_refund_1',
          telegramId: userId,
          kind: 'new_config',
          isFirstPurchase: true,
        });
        lateGiftGrantedDuringRefund = lateRes.length > 0;
        return { status: 'deleted' };
      }),
      deleteUserById: vi.fn(async () => {
        const [p] = await db
          .select({ active: promoCodes.active })
          .from(promoCodes)
          .where(eq(promoCodes.code, giftCode));
        promoActiveDuringDelete = p?.active;
        const lateRes = await giftSvc.grantForCompletedPurchase({
          purchaseIntentId: 'pi_v100_refund_1',
          telegramId: userId,
          kind: 'new_config',
          isFirstPurchase: true,
        });
        lateGiftGrantedDuringRefund = lateRes.length > 0;
        return { status: 'deleted' };
      }),
    } as unknown as RebeccaService;

    const refundSvc = new RefundService(mockRebecca, makeTranslationStub());
    const outcome = await refundSvc.executeDeleteWithRefund(userId, 'uc_refund_toctou');
    expect(outcome.eligible).toBe(true);
    expect(promoActiveDuringDelete).toBe(false);
    expect(lateGiftGrantedDuringRefund).toBe(false);

    // Verify clawbackPurchaseGiftsInTx NEVER silently forgives wallet_credit gifts:
    // 1) When reservedBalance > 0 and debiting would breach the reservation floor,
    //    it throws retryable RefundClawbackReservedConflictError and rolls back cleanly.
    const user2 = 10_001_005;
    await seedIntegrationUser(user2, { balance: 60_000, reservedBalance: 50_000 });
    await db.insert(purchaseIntents).values({
      id: 'pi_v100_clawback_safe',
      telegramId: user2,
      panelId: 'legacy',
      serviceId: 1,
      amount: 50_000,
      type: 'new_config',
      status: 'completed',
      configUsername: 'cfg_cb_safe',
      gbAmount: 10,
      durationDays: 30,
    });
    await db.insert(purchaseGiftGrants).values({
      id: 'pgg_cb_large',
      giftId: secondGift.id,
      purchaseIntentId: 'pi_v100_clawback_safe',
      telegramId: user2,
      rewardType: 'wallet_credit',
      rewardValue: 40_000,
      status: 'granted',
    });

    await expect(
      db.transaction((tx) => clawbackPurchaseGiftsInTx(tx, 'pi_v100_clawback_safe', user2))
    ).rejects.toBeInstanceOf(RefundClawbackReservedConflictError);

    // Grant remains 'granted' and balance untouched after rollback — zero forgiveness!
    const [u2DuringReserve] = await db.select().from(users).where(eq(users.telegramId, user2));
    expect(u2DuringReserve!.balance).toBe(60_000);
    const [grantStillActive] = await db
      .select()
      .from(purchaseGiftGrants)
      .where(eq(purchaseGiftGrants.id, 'pgg_cb_large'));
    expect(grantStillActive!.status).toBe('granted');

    // 2) Once the concurrent reservation settles (reservedBalance = 0), even if balance < rewardValue,
    //    clawback recovers the FULL 40_000 into enforceable negative debt (10_000 - 40_000 = -30_000).
    await db
      .update(users)
      .set({ balance: 10_000, reservedBalance: 0 })
      .where(eq(users.telegramId, user2));

    const clawbackRes = await db.transaction((tx) =>
      clawbackPurchaseGiftsInTx(tx, 'pi_v100_clawback_safe', user2)
    );
    expect(clawbackRes.walletCreditReversed).toBe(40_000);
    const [u2After] = await db.select().from(users).where(eq(users.telegramId, user2));
    expect(u2After!.balance).toBe(-30_000);
    expect(u2After!.reservedBalance).toBe(0);
    const [grantClawed] = await db
      .select()
      .from(purchaseGiftGrants)
      .where(eq(purchaseGiftGrants.id, 'pgg_cb_large'));
    expect(grantClawed!.status).toBe('clawed_back');
    void promoGift;
    void refundIntents;
  });

  it('P0-6: BulkGiftService probes live panel on indeterminate 502 error and never double-gifts', async () => {
    const db = getDb();
    const u1 = 10_001_006;
    const u2 = 10_001_007;
    await seedIntegrationUser(u1);
    await seedIntegrationUser(u2);

    const baseGb = 10 * 1024 ** 3;
    const exp = Math.floor(Date.now() / 1000) + 15 * 86_400;
    await db.insert(userConfigs).values([
      {
        id: 'uc_bg_1',
        telegramId: u1,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'bg_user_1',
        remoteUserId: 9001,
        panelStatus: 'active',
        panelDataLimit: baseGb,
        panelExpire: exp,
      },
      {
        id: 'uc_bg_2',
        telegramId: u2,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'bg_user_2',
        remoteUserId: 9002,
        panelStatus: 'active',
        panelDataLimit: baseGb,
        panelExpire: exp,
      },
    ]);

    const [job] = await db
      .insert(bulkGiftJobs)
      .values({
        actorTelegramId: 1,
        giftGb: 5,
        giftDays: 0,
        targetStatuses: '["active"]',
        status: 'running',
        totalCount: 2,
      })
      .returning();

    const items = await db
      .insert(bulkGiftItems)
      .values([
        {
          jobId: job!.id,
          configId: 'uc_bg_1',
          telegramId: u1,
          panelId: 'legacy',
          serviceId: 1,
          configUsername: 'bg_user_1',
          status: 'processing',
          attempts: 1,
        },
        {
          jobId: job!.id,
          configId: 'uc_bg_2',
          telegramId: u2,
          panelId: 'legacy',
          serviceId: 1,
          configUsername: 'bg_user_2',
          status: 'processing',
          attempts: 1,
        },
      ])
      .returning();

    // Panel applies the +5GB delta to both users, then returns HTTP 502!
    const mockRebecca = {
      runBulkUserAction: vi.fn(async () => {
        throw new RebeccaApiError(502, '/api/users/actions', 'bad gateway');
      }),
      getUserById: vi.fn(async (id: number) =>
        remoteUser(id === 9001 ? 'bg_user_1' : 'bg_user_2', {
          id,
          status: 'active',
          data_limit: 15 * 1024 ** 3,
          expire: exp,
        })
      ),
      getUser: vi.fn(),
    } as unknown as RebeccaService;

    const svc = new BulkGiftService(mockRebecca);
    const res = await svc.tryApplyBatchViaBulkAction(job!, items);
    expect(res.handled).toHaveLength(2);
    expect(res.remaining).toHaveLength(0);

    const [updatedJob] = await db.select().from(bulkGiftJobs).where(eq(bulkGiftJobs.id, job!.id));
    expect(updatedJob!.appliedCount).toBe(2);
  });

  it('P0-7: RebeccaPanelRegistry.deletePanel succeeds when released/refunded inventory_reservations exist', async () => {
    const db = getDb();
    const userId = 10_001_008;
    await seedIntegrationUser(userId);

    const registry = new RebeccaPanelRegistry(
      { serviceId: 1, allowLocalLoopback: true },
      'b'.repeat(32)
    );
    await registry.reload();
    const panel = await registry.createPanel({
      name: 'Removable Panel',
      baseUrl: 'https://panel-delete-fk.example.com',
      apiKey: 'rk_test_delete_fk_123456',
      serviceId: 1,
      serviceName: 'Default',
    });

    await db.insert(inventoryReservations).values([
      {
        id: 'ir_del_released',
        kind: 'purchase',
        referenceId: 'pi_del_released',
        telegramId: userId,
        operationType: 'new_config',
        panelId: panel.id,
        serviceId: 1,
        status: 'released',
      },
      {
        id: 'ir_del_refunded',
        kind: 'purchase',
        referenceId: 'pi_del_refunded',
        telegramId: userId,
        operationType: 'new_config',
        panelId: panel.id,
        serviceId: 1,
        status: 'refunded',
      },
    ]);

    await expect(registry.deletePanel(panel.id)).resolves.toBeUndefined();
    expect(registry.getPanel(panel.id)).toBeUndefined();
  });

  it('P0-8: ConfigService.activateNextPlan blocks suspended/indebted users and disabled setting while allowing admin override', async () => {
    const db = getDb();
    const userId = 10_001_009;
    await seedIntegrationUser(userId, { balance: -50_000 });

    const remoteCreatedIso = '2026-12-01T00:00:00Z';
    await db.insert(userConfigs).values({
      id: 'uc_next_guard',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'cfg_next_guard',
      remoteUserId: 9101,
      panelStatus: 'disabled',
      disabledReason: 'void_receipt',
      remoteCreatedAt: `created:${remoteCreatedIso}`,
    });

    const activateNextPlanRef = vi.fn(async () =>
      remoteUser('cfg_next_guard', {
        id: 9101,
        status: 'active',
        created_at: remoteCreatedIso,
        next_plans: [],
      })
    );
    const mockRebecca = {
      getUser: vi.fn(async () =>
        remoteUser('cfg_next_guard', {
          id: 9101,
          status: 'disabled',
          created_at: remoteCreatedIso,
          next_plans: [{ id: 1, duration: 30 * 86_400 }],
        })
      ),
      getUserById: vi.fn(async () =>
        remoteUser('cfg_next_guard', {
          id: 9101,
          status: 'disabled',
          created_at: remoteCreatedIso,
          next_plans: [{ id: 1, duration: 30 * 86_400 }],
        })
      ),
      activateNextPlanRef,
    } as unknown as RebeccaService;

    const cfgSvc = new ConfigService(
      mockRebecca,
      makeTranslationStub({ next_plans_enabled: 'true' })
    );

    // User cannot bypass void_receipt suspension
    await expect(
      cfgSvc.activateNextPlan('cfg_next_guard', 'legacy', { actor: 'user' })
    ).rejects.toBeInstanceOf(ConfigSuspendedByAdminError);
    expect(activateNextPlanRef).not.toHaveBeenCalled();

    // Even if user-paused, unresolved negative balance blocks user activation
    await db
      .update(userConfigs)
      .set({ disabledReason: 'user' })
      .where(eq(userConfigs.id, 'uc_next_guard'));
    await expect(
      cfgSvc.activateNextPlan('cfg_next_guard', 'legacy', { actor: 'user' })
    ).rejects.toThrow(/CONFIG_SUSPENDED_BY_ADMIN|negative_balance/i);

    // Admin override succeeds cleanly
    const adminActivated = await cfgSvc.activateNextPlan('cfg_next_guard', 'legacy', {
      actor: 'admin',
    });
    expect(adminActivated.status).toBe('active');
    expect(activateNextPlanRef).toHaveBeenCalledTimes(1);
  });

  it('P2-SQL: queryTopupsPage paginates interleaved receipts and ForApp deposits via SQL UNION ALL', async () => {
    const db = getDb();
    const userId = 10_001_009;
    await seedIntegrationUser(userId, { balance: 100_000 });

    const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    await db.insert(topupReceipts).values([
      {
        id: 'rcpt_u_1',
        telegramId: userId,
        amount: 100_000,
        photoFileId: 'photo_1',
        mediaType: 'photo',
        status: 'approved',
        createdAt: new Date(baseMs + 1_000),
        updatedAt: new Date(baseMs + 1_000),
      },
      {
        id: 'rcpt_u_3',
        telegramId: userId,
        amount: 300_000,
        photoFileId: 'photo_3',
        mediaType: 'photo',
        status: 'approved',
        createdAt: new Date(baseMs + 3_000),
        updatedAt: new Date(baseMs + 3_000),
      },
      {
        id: 'rcpt_u_5',
        telegramId: userId,
        amount: 500_000,
        photoFileId: 'photo_5',
        mediaType: 'photo',
        status: 'approved',
        createdAt: new Date(baseMs + 5_000),
        updatedAt: new Date(baseMs + 5_000),
      },
    ]);

    await db.insert(forappDeposits).values([
      {
        id: 'fad_u_2',
        idempotencyKey: 'idem_u_2',
        amountRial: 2_000_000,
        amountToman: 200_000,
        status: 'matched',
        matchedTelegramId: userId,
        createdAt: new Date(baseMs + 2_000),
        updatedAt: new Date(baseMs + 2_000),
      },
      {
        id: 'fad_u_4',
        idempotencyKey: 'idem_u_4',
        amountRial: 4_000_000,
        amountToman: 400_000,
        status: 'manual_matched',
        matchedTelegramId: userId,
        createdAt: new Date(baseMs + 4_000),
        updatedAt: new Date(baseMs + 4_000),
      },
    ]);

    const page1 = await queryTopupsPage({ status: 'all', page: 1, pageSize: 2 });
    const page2 = await queryTopupsPage({ status: 'all', page: 2, pageSize: 2 });
    const page3 = await queryTopupsPage({ status: 'all', page: 3, pageSize: 2 });

    expect(page1.total).toBe(5);
    expect(page1.items.map((i) => i.id)).toEqual(['rcpt_u_5', 'fad_u_4']);
    expect(page2.items.map((i) => i.id)).toEqual(['rcpt_u_3', 'fad_u_2']);
    expect(page3.items.map((i) => i.id)).toEqual(['rcpt_u_1']);
  });

  it('P2-Pruning: runDataPruningSweep iterates across multiple batches on cascade-capped bulk_gift_jobs (>25 rows)', async () => {
    const db = getDb();
    const adminId = 10_001_010;
    await seedIntegrationUser(adminId, { balance: 0 });
    const oldDate = new Date(Date.now() - 120 * 86_400_000);

    const rows = Array.from({ length: 30 }, () => ({
      id: crypto.randomUUID(),
      actorTelegramId: adminId,
      giftGb: 1,
      giftDays: 0,
      targetStatuses: '["active"]',
      status: 'completed' as const,
      totalCount: 0,
      appliedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      createdAt: oldDate,
      updatedAt: oldDate,
    }));
    await db.insert(bulkGiftJobs).values(rows);

    const summary = await runDataPruningSweep(new Date(), { bulkGiftsDays: 60, batchSize: 1000 });
    expect(summary.deletedByTable.bulk_gift_jobs).toBe(30);
  });

  it('GA-P0-2: WalletPurchaseSaga autoRenewGuard blocks double auto-renewal when already renewed or live-active', async () => {
    const db = getDb();
    const userId = 10_001_011;
    await seedIntegrationUser(userId, { balance: 200_000 });
    const nowSec = Math.floor(Date.now() / 1000);

    await db.insert(userConfigs).values({
      id: 'uc_ar_guard_1',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'ar_guard_user',
      remoteUserId: 777,
      remoteCreatedAt: 'created:2026-01-01T00:00:00.000Z',
      panelStatus: 'expired',
      panelDataLimit: 10 * 1024 ** 3,
      panelExpire: nowSec - 60,
    });

    // Case 1: Live panel is already active -> requireExpiredOrExhausted rejects cleanly & releases reservation
    const mockRebeccaActive = {
      getUser: vi.fn(async () =>
        remoteUser('ar_guard_user', {
          id: 777,
          created_at: '2026-01-01T00:00:00.000Z',
          status: 'active',
          used_traffic: 0,
          data_limit: 20 * 1024 ** 3,
          expire: nowSec + 30 * 86_400,
        })
      ),
      getUserById: vi.fn(async () =>
        remoteUser('ar_guard_user', {
          id: 777,
          created_at: '2026-01-01T00:00:00.000Z',
          status: 'active',
          used_traffic: 0,
          data_limit: 20 * 1024 ** 3,
          expire: nowSec + 30 * 86_400,
        })
      ),
      updateUser: vi.fn(),
      resetUserTraffic: vi.fn(),
    } as unknown as RebeccaService;

    const ts = makeTranslationStub();
    const mockPanelsActive = {
      resolveTarget: vi.fn(async () => ({
        panelId: 'legacy',
        serviceId: 1,
        service: mockRebeccaActive,
      })),
    };
    const saga = new WalletPurchaseSaga(
      mockPanelsActive as never,
      new ReferralService(ts),
      new PromoService(),
      ts
    );

    await expect(
      saga.execute({
        telegramId: userId,
        amount: 50_000,
        type: 'renew_config',
        configUsername: 'ar_guard_user',
        gbAmount: 20,
        durationDays: 30,
        panelId: 'legacy',
        serviceId: 1,
        autoRenewGuard: { minCooldownMs: 60_000, requireExpiredOrExhausted: true },
      })
    ).rejects.toBeInstanceOf(AutoRenewalAlreadySatisfiedError);

    expect(mockRebeccaActive.updateUser).not.toHaveBeenCalled();
    const [uAfterActive] = await db.select().from(users).where(eq(users.telegramId, userId));
    expect(uAfterActive!.balance).toBe(200_000);
    expect(uAfterActive!.reservedBalance).toBe(0);

    // Case 2: A completed renewal already exists inside minCooldownMs -> rejected in Step 1 before any panel call
    await db.insert(purchaseIntents).values({
      id: 'pi_recent_renew_1',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      amount: 50_000,
      type: 'renew_config',
      status: 'completed',
      configUsername: 'ar_guard_user',
      gbAmount: 20,
      durationDays: 30,
    });
    const getUserSpy = vi.fn();
    const mockPanelsSpy = {
      resolveTarget: vi.fn(async () => ({
        panelId: 'legacy',
        serviceId: 1,
        service: { getUser: getUserSpy, getUserById: getUserSpy } as unknown as RebeccaService,
      })),
    };
    const saga2 = new WalletPurchaseSaga(
      mockPanelsSpy as never,
      new ReferralService(ts),
      new PromoService(),
      ts
    );
    await expect(
      saga2.execute({
        telegramId: userId,
        amount: 50_000,
        type: 'renew_config',
        configUsername: 'ar_guard_user',
        gbAmount: 20,
        durationDays: 30,
        panelId: 'legacy',
        serviceId: 1,
        autoRenewGuard: { minCooldownMs: 10 * 60_000, requireExpiredOrExhausted: false },
      })
    ).rejects.toBeInstanceOf(AutoRenewalAlreadySatisfiedError);
    expect(getUserSpy).not.toHaveBeenCalled();
  });

  it('GA-P2-7 & P2-9: RefundService.failIntent preserves admin-disabled promos & ReferralFraudService defers during in-flight refund', async () => {
    const db = getDb();
    const userId = 10_001_012;
    const adminId = 10_001_013;
    const referrerId = 10_001_014;
    await seedIntegrationUser(userId, { balance: 100_000 });
    await seedIntegrationUser(adminId, { balance: 0 });
    await seedIntegrationUser(referrerId, { balance: 0 });

    const piId = 'pi_fail_promo_restore';
    await db.insert(purchaseIntents).values({
      id: piId,
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      amount: 50_000,
      type: 'new_config',
      status: 'completed',
      configUsername: 'cfg_promo_keep',
      gbAmount: 10,
      durationDays: 30,
    });
    await db.insert(userConfigs).values({
      id: 'uc_promo_keep',
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'cfg_promo_keep',
      remoteUserId: 888,
      panelStatus: 'active',
      panelDataLimit: 10 * 1024 ** 3,
      panelExpire: Math.floor(Date.now() / 1000) + 30 * 86_400,
    });

    const giftSvc = new PurchaseGiftService();
    const gift = await giftSvc.createGift({
      title: 'Promo Gift',
      triggerType: 'first_purchase',
      rewardType: 'promo_code',
      rewardValue: 10,
      promoDiscountType: 'discount_percent',
    });

    // Insert an admin-deactivated gift promo code (active: false BEFORE refund starts)
    await db.insert(promoCodes).values({
      id: crypto.randomUUID(),
      code: 'GIFTADMINDIS',
      type: 'discount_percent',
      value: 10,
      maxUses: 1,
      currentUses: 0,
      active: false,
    });
    await db.insert(purchaseGiftGrants).values({
      id: 'pgg_admin_dis',
      giftId: gift.id,
      purchaseIntentId: piId,
      telegramId: userId,
      rewardType: 'promo_code',
      rewardValue: 10,
      generatedPromoCode: 'GIFTADMINDIS',
      status: 'granted',
    });

    // Simulate refund acquiring and then failing because traffic appeared before delete
    let getUserCalls = 0;
    const mockRebecca = {
      getUser: vi.fn(async () => {
        getUserCalls += 1;
        return remoteUser('cfg_promo_keep', {
          id: 888,
          status: 'active',
          used_traffic: getUserCalls === 1 ? 0 : 1024,
          lifetime_used_traffic: getUserCalls === 1 ? 0 : 1024,
          note: `rsbot:${piId}`,
        });
      }),
      getUserById: vi.fn(async () => {
        getUserCalls += 1;
        return remoteUser('cfg_promo_keep', {
          id: 888,
          status: 'active',
          used_traffic: getUserCalls === 1 ? 0 : 1024,
          lifetime_used_traffic: getUserCalls === 1 ? 0 : 1024,
          note: `rsbot:${piId}`,
        });
      }),
      deleteUser: vi.fn(),
    } as unknown as RebeccaService;

    const refundSvc = new RefundService(mockRebecca, makeTranslationStub());
    const res = await refundSvc.executeDeleteWithRefund(userId, 'uc_promo_keep');
    expect(res).toEqual({ eligible: false, reason: 'already_used' });

    // Admin-deactivated promo code MUST stay active: false (not resurrected!)
    const [promoAfter] = await db
      .select()
      .from(promoCodes)
      .where(eq(promoCodes.code, 'GIFTADMINDIS'));
    expect(promoAfter!.active).toBe(false);

    // Now test ReferralFraudService.approveFlag returning deferredReason while a refund is pending
    const piPendingRef = 'pi_rff_pending_refund';
    await db.insert(purchaseIntents).values({
      id: piPendingRef,
      telegramId: userId,
      panelId: 'legacy',
      serviceId: 1,
      amount: 50_000,
      type: 'new_config',
      status: 'completed',
      configUsername: 'cfg_rff_ref',
      gbAmount: 10,
      durationDays: 30,
    });
    await db.insert(refundIntents).values({
      id: 'ri_rff_pending',
      purchaseIntentId: piPendingRef,
      telegramId: userId,
      panelId: 'legacy',
      configUsername: 'cfg_rff_ref',
      grossAmount: 50_000,
      cashbackWithheld: 0,
      refundAmount: 50_000,
      status: 'pending',
    });
    await db.insert(referralFraudFlags).values({
      id: 'rff_pending_1',
      referrerTelegramId: referrerId,
      referredTelegramId: userId,
      reason: 'burst_signups',
      heldAmount: 10_000,
      heldIntentId: piPendingRef,
      status: 'open',
    });

    const rffSvc = new ReferralFraudService(makeTranslationStub());
    const deferred = await rffSvc.approveFlag('rff_pending_1', adminId);
    expect(deferred).not.toBeNull();
    expect(deferred!.approved).toBe(false);
    expect(deferred!.deferredReason).toBe('refund_in_progress');
    expect(deferred!.flag.status).toBe('open');
  });

  it('GA-P1-6: NowPaymentsProcessor ignores stale expired IPN from abandoned coin and allows coin-switch from failed', async () => {
    const db = getDb();
    const userId = 10_001_015;
    await seedIntegrationUser(userId, { balance: 0 });
    const orderId = 'po_np_coinswitch_1';

    await db.insert(paymentOrders).values({
      id: orderId,
      telegramId: userId,
      provider: 'nowpayments',
      requestedAmount: 100_000,
      payableAmount: 100_000,
      fiatAmountUsd: '2.00',
      externalInvoiceId: 'inv_100',
      externalPaymentId: 'pay_usdt_active',
      providerStatus: 'waiting',
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const processor = new NowPaymentsProcessor({
      translationService: makeTranslationStub(),
      walletService: {
        creditAutomatedPaymentOrderInTransaction: vi.fn(async () => ({
          balanceAfter: 100_000,
          alreadyProcessed: false,
        })),
      } as never,
      nowPaymentsClient: {
        getPaymentStatus: vi.fn(async (paymentId: string) => ({
          paymentId,
          invoiceId: 'inv_100',
          orderId,
          paymentStatus:
            paymentId === 'pay_btc_abandoned'
              ? 'expired'
              : paymentId === 'pay_trx_rebound'
                ? 'finished'
                : 'waiting',
          priceAmount: 2,
          priceCurrency: 'usd',
          payAmount: 2,
          actuallyPaid: paymentId === 'pay_trx_rebound' ? 2 : 0,
          payCurrency:
            paymentId === 'pay_btc_abandoned'
              ? 'btc'
              : paymentId === 'pay_trx_rebound'
                ? 'trx'
                : 'usdttrc20',
          raw: {},
        })),
      } as never,
      exchangeRateClient: {} as never,
      decryptSetting: () => 'test-secret-key',
      encryptSecret: (v) => v,
      resolveBaseUrl: () => 'https://example.com',
      getWebhookUrl: () => 'https://example.com/api/nowpayments-ipn',
    });

    const stalePayload = {
      payment_id: 'pay_btc_abandoned',
      invoice_id: 'inv_100',
      order_id: orderId,
      payment_status: 'expired',
    };
    const staleSig = computeNowPaymentsSignature(stalePayload, 'test-secret-key');

    const res = await processor.processIpn({
      payload: stalePayload,
      signatureHeader: staleSig,
    });
    expect(res.statusCode).toBe(200);
    expect(res.outcome).toBe('in_progress');

    // Active USDT payment binding and pending status MUST remain intact!
    const [orderAfter] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, orderId));
    expect(orderAfter!.externalPaymentId).toBe('pay_usdt_active');
    expect(orderAfter!.status).toBe('pending');

    // Now simulate the prior coin failing, then user switching to TRX and finishing payment.
    await db
      .update(paymentOrders)
      .set({ status: 'failed', providerStatus: 'failed' })
      .where(eq(paymentOrders.id, orderId));

    const reboundPayload = {
      payment_id: 'pay_trx_rebound',
      invoice_id: 'inv_100',
      order_id: orderId,
      payment_status: 'finished',
    };
    const reboundSig = computeNowPaymentsSignature(reboundPayload, 'test-secret-key');
    const reboundRes = await processor.processIpn({
      payload: reboundPayload,
      signatureHeader: reboundSig,
    });
    expect(reboundRes.statusCode).toBe(200);
    expect(reboundRes.outcome).toBe('completed');

    const [orderPaid] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, orderId));
    expect(orderPaid!.externalPaymentId).toBe('pay_trx_rebound');
    expect(orderPaid!.status).toBe('completed');
  });
});

// Keep describe referenced for lint cleanliness when TEST_DATABASE_URL is unset
void describe;
