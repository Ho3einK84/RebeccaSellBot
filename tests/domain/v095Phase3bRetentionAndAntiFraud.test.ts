import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb, type MockDbHarness } from './_helpers/mockDb.js';

let mockHarness: MockDbHarness;
vi.mock('../../src/infra/db.js', () => ({
  getDb: () => mockHarness.db,
  getPool: () => ({
    query: vi.fn(async (sqlText: string, params?: unknown[]) => {
      if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
        return { rows: [{ owner_id: params?.[1] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }),
  }),
}));

import {
  PurchaseGiftService,
  clawbackPurchaseGiftsInTx,
  computeRemainingDaysBeforeExpiry,
  formatPurchaseGiftRewardLabel,
  validatePurchaseGiftInput,
} from '../../src/domain/services/PurchaseGiftService.js';
import { ReferralFraudService } from '../../src/domain/services/ReferralFraudService.js';
import { ReferralService } from '../../src/domain/services/ReferralService.js';
import {
  PaymentService,
  parseBankCardsJson,
  serializeBankCardsJson,
} from '../../src/domain/services/PaymentService.js';
import { ForAppProcessor } from '../../src/domain/services/automatedPayment/forAppProcessor.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import {
  TEST_BOT_TOKEN,
  createMockUserServices,
  createResettableRateLimitStore,
  createSignedInitData,
  createTestConfig,
  withWebAppClientHeaders,
} from '../webapp/helpers/webappTestHarness.js';
import { createWebAppServer } from '../../src/webapp/server/server.js';

function makeTranslationMock(settings: Record<string, string> = {}): TranslationService {
  const store = { ...settings };
  return {
    getSetting: (k: string, def = '') => (k in store ? store[k]! : def),
    getSettingNum: (k: string, def = 0) => {
      const raw = store[k];
      if (raw === undefined) return def;
      const n = Number(raw);
      return Number.isFinite(n) ? n : def;
    },
    getSettingBool: (k: string, def = false) => {
      const raw = store[k];
      if (raw === undefined) return def;
      return raw === 'true' || raw === '1';
    },
    getDefaultLocale: () => 'fa',
    updateSettings: vi.fn(async (entries: Record<string, string>) => {
      Object.assign(store, entries);
    }),
    updateSetting: vi.fn(async (k: string, v: string) => {
      store[k] = v;
    }),
    t: (k: string) => k,
  } as unknown as TranslationService;
}

describe('v0.9.5 Phase 3B — Purchase Gifts, Referral Anti-Fraud & Card Payment Controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHarness = createMockDb();
  });

  describe('PurchaseGiftService', () => {
    it('validates trigger & reward constraints and formats FA/EN reward labels', () => {
      expect(() =>
        validatePurchaseGiftInput({
          title: '',
          triggerType: 'first_purchase',
          rewardType: 'extra_gb',
          rewardValue: 5,
        })
      ).toThrow('INVALID_GIFT_TITLE');

      expect(() =>
        validatePurchaseGiftInput({
          title: 'Early',
          triggerType: 'early_renewal',
          minEarlyDays: 0,
          rewardType: 'extra_days',
          rewardValue: 5,
        })
      ).toThrow('INVALID_MIN_EARLY_DAYS');

      expect(() =>
        validatePurchaseGiftInput({
          title: 'Pkg gift',
          triggerType: 'package',
          rewardType: 'wallet_credit',
          rewardValue: 10_000,
        })
      ).toThrow('GIFT_TARGET_REQUIRED');

      expect(
        formatPurchaseGiftRewardLabel(
          { rewardType: 'extra_gb', rewardValue: 5, promoDiscountType: null },
          'en'
        )
      ).toBe('+5 GB Bonus Traffic');
      expect(
        formatPurchaseGiftRewardLabel(
          { rewardType: 'promo_code', rewardValue: 20, promoDiscountType: 'discount_percent' },
          'fa'
        )
      ).toContain('۲۰٪');

      const now = new Date('2026-06-01T00:00:00Z');
      const fiveDaysLater = Math.floor(now.getTime() / 1000) + 5 * 86_400 + 3600;
      expect(computeRemainingDaysBeforeExpiry(fiveDaysLater, 'active', now)).toBe(5);
      expect(computeRemainingDaysBeforeExpiry(fiveDaysLater, 'expired', now)).toBeNull();
    });

    it('grants wallet_credit & single-use promo_code on first_purchase and extra_gb on early_renewal without resetting traffic', async () => {
      const updateUserMock = vi.fn(async () => ({
        username: 'cfg_early',
        status: 'active',
        data_limit: 55 * 1024 ** 3,
        used_traffic: 10 * 1024 ** 3,
        expire: Math.floor(Date.now() / 1000) + 35 * 86_400,
      }));
      const resetUserTrafficMock = vi.fn();
      const mockPanel = {
        getUser: vi.fn(async () => ({
          id: 99,
          username: 'cfg_early',
          status: 'active',
          data_limit: 50 * 1024 ** 3,
          used_traffic: 10 * 1024 ** 3,
          expire: Math.floor(Date.now() / 1000) + 35 * 86_400,
        })),
        updateUser: updateUserMock,
        resetUserTraffic: resetUserTrafficMock,
      } as unknown as RebeccaService;

      const svc = new PurchaseGiftService(mockPanel);

      const now = new Date('2026-06-01T12:00:00Z');
      const firstPurchaseWalletGift = {
        id: 'pg_1',
        title: 'First Buy Bonus',
        triggerType: 'first_purchase',
        targetId: null,
        minEarlyDays: null,
        rewardType: 'wallet_credit',
        rewardValue: 25_000,
        promoDiscountType: null,
        promoValidDays: null,
        maxUsesPerUser: 1,
        startsAt: null,
        expiresAt: null,
        active: true,
        createdAt: now,
        updatedAt: now,
      };
      const firstPurchasePromoGift = {
        ...firstPurchaseWalletGift,
        id: 'pg_2',
        title: 'Next Order Coupon',
        rewardType: 'promo_code',
        rewardValue: 15,
        promoDiscountType: 'discount_percent',
        promoValidDays: 14,
      };

      mockHarness = createMockDb({
        selectResults: [
          [firstPurchaseWalletGift, firstPurchasePromoGift],
          [], // loadUserGiftUsageCounts
          // Gift 1 (wallet_credit): lock intent -> check active refund -> lock user -> check prior paid -> recheck maxUsesPerUser
          [{ id: 'pi_first_1', amount: 100_000, status: 'completed', refundedAt: null }],
          [], // no active refund
          [{ telegramId: 5001 }],
          [], // no prior paid purchase intent
          [{ used: 0 }],
          // Gift 2 (promo_code): lock intent -> check active refund -> lock user -> check prior paid -> recheck maxUsesPerUser
          [{ id: 'pi_first_1', amount: 100_000, status: 'completed', refundedAt: null }],
          [], // no active refund
          [{ telegramId: 5001 }],
          [], // no prior paid purchase intent
          [{ used: 0 }],
        ],
        returningResults: [[{ id: 'pgg_1' }], [{ balance: 125_000 }], [{ id: 'pgg_2' }]],
      });

      const granted = await svc.grantForCompletedPurchase({
        purchaseIntentId: 'pi_first_1',
        telegramId: 5001,
        kind: 'new_config',
        packageId: 'pkg_1',
        isFirstPurchase: true,
        now,
      });

      expect(granted).toHaveLength(2);
      expect(granted[0]).toMatchObject({ rewardType: 'wallet_credit', rewardValue: 25_000 });
      expect(granted[1]).toMatchObject({ rewardType: 'promo_code', rewardValue: 15 });
      expect(granted[1]!.generatedPromoCode).toMatch(/^GIFT[0-9A-F]{8}$/);
      const insertedPromo = mockHarness.state.insertCalls
        .map((c) => c.values as Record<string, unknown>)
        .find((v) => v.code === granted[1]!.generatedPromoCode);
      expect(insertedPromo?.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );

      // Early renewal extra_gb gift — must NEVER reset user traffic!
      const earlyGift = {
        ...firstPurchaseWalletGift,
        id: 'pg_early',
        title: 'Early Bird +5GB',
        triggerType: 'early_renewal',
        minEarlyDays: 3,
        rewardType: 'extra_gb',
        rewardValue: 5,
      };
      mockHarness = createMockDb({
        selectResults: [
          [earlyGift],
          [], // loadUserGiftUsageCounts
          // Claim tx: lock intent -> check active refund -> lock user -> recheck maxUsesPerUser
          [{ id: 'pi_renew_1', status: 'completed', refundedAt: null }],
          [], // no active refund
          [{ telegramId: 5001 }],
          [{ used: 0 }],
        ],
        returningResults: [[{ id: 'pgg_early' }]],
      });

      const earlyGranted = await svc.grantForCompletedPurchase({
        purchaseIntentId: 'pi_renew_1',
        telegramId: 5001,
        kind: 'renew_config',
        configUsername: 'cfg_early',
        panelId: 'default',
        remainingDaysBeforeRenewal: 5,
        now,
      });

      expect(earlyGranted).toHaveLength(1);
      expect(earlyGranted[0]).toMatchObject({ rewardType: 'extra_gb', rewardValue: 5 });
      expect(updateUserMock).toHaveBeenCalledTimes(1);
      expect(resetUserTrafficMock).not.toHaveBeenCalled();
    });

    it('claws back granted wallet credit and deactivates generated promo code on refund', async () => {
      const now = new Date('2026-06-02T00:00:00Z');
      mockHarness = createMockDb({
        selectResults: [
          [
            {
              id: 'pgg_w1',
              giftId: 'pg_1',
              purchaseIntentId: 'pi_ref_1',
              telegramId: 6001,
              rewardType: 'wallet_credit',
              rewardValue: 20_000,
              walletTransactionId: 'tx_1',
              generatedPromoCode: null,
              status: 'granted',
              clawedBackAt: null,
              createdAt: now,
            },
            {
              id: 'pgg_p1',
              giftId: 'pg_2',
              purchaseIntentId: 'pi_ref_1',
              telegramId: 6001,
              rewardType: 'promo_code',
              rewardValue: 15,
              walletTransactionId: null,
              generatedPromoCode: 'GIFTABCD1234',
              status: 'granted',
              clawedBackAt: null,
              createdAt: now,
            },
          ],
          [{ balance: 100_000, reservedBalance: 0 }], // lock user row for safe clawback
        ],
        returningResults: [[{ balance: 80_000 }]],
      });

      const res = await clawbackPurchaseGiftsInTx(mockHarness.db as never, 'pi_ref_1', 6001, now);
      expect(res.clawedBackCount).toBe(2);
      expect(res.walletCreditReversed).toBe(20_000);
      expect(res.deactivatedPromoCodes).toEqual(['GIFTABCD1234']);
      expect(mockHarness.state.insertCalls.length).toBeGreaterThanOrEqual(1);
      expect(mockHarness.state.updateCalls.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('ReferralFraudService & ReferralService hold-on-suspend', () => {
    it('detects burst_signups, suspends referrer, opens flag, and fires alert hook', async () => {
      const ts = makeTranslationMock({
        referral_antifraud_enabled: 'true',
        referral_burst_max_signups: '5',
        referral_burst_window_minutes: '10',
        referral_idle_min_invited: '10',
      });
      const fraudSvc = new ReferralFraudService(ts);
      const alertSpy = vi.fn();
      fraudSvc.registerAlertHook(alertSpy);

      const now = new Date('2026-06-01T12:00:00Z');
      mockHarness = createMockDb({
        selectResults: [
          [{ value: 5 }], // recentCount
          [{ telegramId: 777 }], // lock referrer row FOR UPDATE
          [], // existingOpen
        ],
        returningResults: [
          [
            {
              id: 'rff_burst_1',
              referrerTelegramId: 777,
              reason: 'burst_signups',
              status: 'open',
              evidenceJson: '{}',
              heldIntentId: null,
              heldBuyerTelegramId: null,
              heldAmount: 0,
              reviewedBy: null,
              reviewedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
        ],
      });

      const flag = await fraudSvc.evaluateReferrerOnSignup(777, 9001, now);
      expect(flag?.reason).toBe('burst_signups');
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(alertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          flagId: 'rff_burst_1',
          referrerTelegramId: 777,
          reason: 'burst_signups',
        })
      );
    });

    it('holds referral bonus inside ReferralService when referrer is suspended instead of crediting wallet', async () => {
      const ts = makeTranslationMock({
        referral_bonus_toman: '15000',
        cashback_percent: '0',
        referral_antifraud_enabled: 'true',
      });
      const fraudSvc = new ReferralFraudService(ts);
      const notifySpy = vi.spyOn(fraudSvc, 'notifyHeldBonusFlag').mockResolvedValue();
      const refSvc = new ReferralService(ts);
      refSvc.setReferralFraudService(fraudSvc);

      const now = new Date('2026-06-01T12:00:00Z');
      mockHarness = createMockDb({
        selectResults: [
          [
            {
              id: 'pi_buyer_1',
              telegramId: 888,
              amount: 100_000,
              status: 'completed',
              refundedAt: null,
              referrerTelegramId: 777,
              referralBonusAmount: 15_000,
              cashbackAmount: 0,
              cashbackPercent: 0,
            },
          ], // 1. locked purchase_intents row
          [], // 2. active refund check
          [
            { telegramId: 777, referralRewardsSuspended: true },
            { telegramId: 888, referralRewardsSuspended: false },
          ], // 3. lock buyer + referrer rows in ascending order
          [{ reason: 'burst_signups' }], // 4. prior flag reason lookup inside holdBonusInTransaction
        ],
        returningResults: [
          [
            {
              id: 'rff_held_1',
              referrerTelegramId: 777,
              reason: 'burst_signups',
              status: 'open',
              evidenceJson: '{}',
              heldIntentId: 'pi_buyer_1',
              heldBuyerTelegramId: 888,
              heldAmount: 15_000,
              reviewedBy: null,
              reviewedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
        ],
      });

      await refSvc.processCompletedPurchase(888, 100_000, 'pi_buyer_1');
      expect(notifySpy).toHaveBeenCalledTimes(1);
      const walletCreditInserts = mockHarness.state.insertCalls.filter(
        (i) => (i.values as { type?: string }).type === 'referral_bonus'
      );
      expect(walletCreditInserts).toHaveLength(0);
    });

    it('approves flag idempotently (releases held bonus & unsuspends) and rejects flag cleanly', async () => {
      const ts = makeTranslationMock({ referral_antifraud_enabled: 'true' });
      const fraudSvc = new ReferralFraudService(ts);
      const now = new Date('2026-06-01T12:00:00Z');
      const openFlag = {
        id: 'rff_held_2',
        referrerTelegramId: 777,
        reason: 'burst_signups',
        status: 'open',
        evidenceJson: '{}',
        heldIntentId: 'pi_buyer_2',
        heldBuyerTelegramId: 889,
        heldAmount: 20_000,
        reviewedBy: null,
        reviewedAt: null,
        createdAt: now,
        updatedAt: now,
      };

      mockHarness = createMockDb({
        selectResults: [
          [{ heldIntentId: 'pi_buyer_2' }], // peek heldIntentId
          [{ id: 'pi_buyer_2', status: 'completed', refundedAt: null }], // lock purchase_intents FOR UPDATE
          [openFlag], // lock referral_fraud_flags FOR UPDATE
          [{ telegramId: 777 }, { telegramId: 889 }], // lock users in ascending order
          [], // already paid check
        ],
        returningResults: [
          [{ ...openFlag, status: 'approved', reviewedBy: 1 }],
          [{ telegramId: 889 }], // atomic buyer referralBonusPaidAt claim
          [{ balance: 70_000 }], // referrer credit
        ],
      });

      const approved = await fraudSvc.approveFlag('rff_held_2', 1, { unsuspendReferrer: true });
      expect(approved?.approved).toBe(true);
      expect(approved?.creditedAmount).toBe(20_000);

      mockHarness = createMockDb({
        selectResults: [[openFlag]],
        returningResults: [[{ ...openFlag, status: 'rejected', reviewedBy: 1 }]],
      });
      const rejected = await fraudSvc.rejectFlag('rff_held_2', 1);
      expect(rejected?.rejected).toBe(true);
      expect(rejected?.flag.status).toBe('rejected');
    });
  });

  describe('PaymentService — VIP Group-Scoped Cards & Card Anti-Fraud Policy', () => {
    it('routes VIP group members to group-scoped cards with fallback to public cards and hides VIP cards from non-VIP users', () => {
      const cardsJson = serializeBankCardsJson([
        {
          id: 'card_public',
          cardNumber: '6037997900001111',
          cardHolder: 'Public Holder',
          enabled: true,
          dailyCapToman: 5_000_000,
        },
        {
          id: 'card_vip',
          cardNumber: '6219861900002222',
          cardHolder: 'VIP Holder',
          enabled: true,
          dailyCapToman: 2_000_000,
          allowedGroupIds: ['grp_vip'],
        },
      ]);
      expect(parseBankCardsJson(cardsJson)[1]?.allowedGroupIds).toEqual(['grp_vip']);

      const ts = makeTranslationMock({ bank_cards_json: cardsJson });
      const ps = new PaymentService(ts);

      const nonVipPick = ps.selectCardForTopup({ userGroupId: null });
      expect(nonVipPick?.id).toBe('card_public');

      const vipPick = ps.selectCardForTopup({
        userGroupId: 'grp_vip',
        amountToman: 500_000,
        dailyUsageByCardId: new Map([['card_vip', 0]]),
      });
      expect(vipPick?.id).toBe('card_vip');

      const vipFallback = ps.selectCardForTopup({
        userGroupId: 'grp_vip',
        amountToman: 500_000,
        dailyUsageByCardId: new Map([
          ['card_vip', 1_900_000],
          ['card_public', 0],
        ]),
      });
      expect(vipFallback?.id).toBe('card_public');
    });

    it('enforces cardPaymentPolicy (block/allow) and minAccountDays', async () => {
      const ts = makeTranslationMock({ card_payment_min_account_days: '7' });
      const ps = new PaymentService(ts);
      const now = new Date('2026-06-10T00:00:00Z');

      mockHarness = createMockDb({
        selectResults: [
          [{ cardPaymentPolicy: 'block', createdAt: new Date('2025-01-01T00:00:00Z') }],
        ],
      });
      const blocked = await ps.evaluateCardPaymentEligibility(101, now);
      expect(blocked).toEqual({ allowed: false, policy: 'block', reason: 'card_payment_blocked' });

      mockHarness = createMockDb({
        selectResults: [[{ cardPaymentPolicy: 'allow', createdAt: now }]],
      });
      const whitelisted = await ps.evaluateCardPaymentEligibility(102, now);
      expect(whitelisted).toEqual({ allowed: true, policy: 'allow' });

      mockHarness = createMockDb({
        selectResults: [[{ cardPaymentPolicy: null, createdAt: new Date('2026-06-08T00:00:00Z') }]],
      });
      const tooNew = await ps.evaluateCardPaymentEligibility(103, now);
      expect(tooNew).toEqual({
        allowed: false,
        policy: null,
        reason: 'account_too_new',
        minAccountDays: 7,
        remainingDays: 5,
      });

      mockHarness = createMockDb({
        selectResults: [[{ cardPaymentPolicy: null, createdAt: new Date('2026-06-01T00:00:00Z') }]],
      });
      const allowed = await ps.evaluateCardPaymentEligibility(104, now);
      expect(allowed).toEqual({ allowed: true, policy: null });
    });

    it('ForAppProcessor blocks order creation and blocks SMS auto-credit for card-blocked users', async () => {
      const ts = makeTranslationMock({
        forapp_enabled: 'true',
        topup_min_amount: '10000',
        topup_max_amount: '10000000',
        card_number: '6037997900001111',
        card_holder: 'Owner',
      });
      const paymentService = new PaymentService(ts);
      vi.spyOn(paymentService, 'selectCardForTopupWithDailyCaps').mockResolvedValue({
        id: 'card_1',
        cardNumber: '6037997900001111',
        cardHolder: 'Owner',
        enabled: true,
        dailyCapToman: null,
      });

      const processor = new ForAppProcessor({
        translationService: ts,
        paymentService,
        walletService: {
          invalidateUserCache: vi.fn(),
        } as never,
        decryptSetting: vi.fn(() => 'forapp_secret_key'),
        expireStaleOrders: vi.fn(async () => 0),
        cancelPendingForAppOrdersForUser: vi.fn(async () => 0),
      });

      mockHarness = createMockDb({
        selectResults: [
          [
            {
              telegramId: 303,
              cardPaymentPolicy: 'block',
              createdAt: new Date('2025-01-01T00:00:00Z'),
            },
          ],
        ],
      });

      await expect(
        processor.createOrder({ telegramId: 303, requestedAmount: 100_000 })
      ).rejects.toMatchObject({ code: 'CARD_PAYMENT_BLOCKED' });

      // Webhook SMS for an existing pending order of a blocked user MUST NOT auto-credit
      const now = new Date('2026-06-10T12:00:00Z');
      mockHarness = createMockDb({
        selectResults: [
          [], // existing deposit idempotency check
          [
            {
              id: 'po_blocked_1',
              telegramId: 303,
              provider: 'forapp_card',
              status: 'pending',
              requestedAmount: 100_000,
              payableAmount: 100_234,
              payableAmountRial: 1_002_340,
              cardId: 'card_1',
              cardNumber: '6037997900001111',
              bankName: 'بانک ملت',
              expiresAt: new Date(now.getTime() + 600_000),
              createdAt: now,
            },
          ], // matching pending orders
          [{ telegramId: 303, balance: 0, cardPaymentPolicy: 'block' }], // locked user inside creditWalletInTransaction
        ],
        returningResults: [[{ id: 'fad_1', status: 'unmatched' }]],
      });

      const webhookOutcome = await processor.processWebhook({
        apiKeyHeader: 'forapp_secret_key',
        idempotencyKeyHeader: 'idem_blocked_1',
        body: {
          is_deposit: true,
          amount: 1_002_340,
          unit: 'rial',
          bank: 'بانک ملت',
          id: 'msg_blocked_1',
        },
        now,
      });
      expect(webhookOutcome.outcome).toBe('unmatched');
    });
  });

  describe('WebApp API routes (Purchase Gifts, Referral Fraud, Card Policy & VIP Cards)', () => {
    it('supports admin card-policy, purchase gifts CRUD, referral fraud settings, and blocks card topup for ineligible users', async () => {
      const ts = makeTranslationMock({
        card_payment_min_account_days: '5',
        bank_cards_json: '[]',
        card_number: '6037997911112222',
        card_holder: 'Owner',
      });
      const base = createMockUserServices();
      Object.assign(base.mockServices, {
        translationService: ts,
        adminService: {
          adminIds: [10001],
          isAdmin: vi.fn((id: number) => id === 10001),
        },
        paymentService: {
          evaluateCardPaymentEligibility: vi.fn(async () => ({
            allowed: false,
            policy: 'block',
            reason: 'card_payment_blocked',
          })),
          getConfiguredBankCards: vi.fn(() => []),
          getBankCardsWithDailyUsage: vi.fn(async () => []),
          getLegacyDefaultCard: vi.fn(() => null),
          selectCardForTopupWithDailyCaps: vi.fn(async () => null),
          updateBankCards: vi.fn(async () => undefined),
        } as never,
        purchaseGiftService: {
          listGifts: vi.fn(async () => []),
          listRecentGrants: vi.fn(async () => []),
          createGift: vi.fn(async (input: Record<string, unknown>) => ({
            id: 'pg_created_1',
            ...input,
            startsAt: null,
            expiresAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
          deleteGift: vi.fn(async () => true),
        } as never,
        referralFraudService: {
          listFlags: vi.fn(async () => ({
            items: [],
            total: 0,
            openCount: 0,
            page: 1,
            totalPages: 1,
          })),
          countOpenFlags: vi.fn(async () => 0),
          getSettings: vi.fn(() => ({
            enabled: true,
            burstMaxSignups: 5,
            burstWindowMinutes: 10,
            idleMinInvited: 10,
          })),
          updateSettings: vi.fn(async (patch: Record<string, unknown>) => ({
            enabled: true,
            burstMaxSignups: 6,
            burstWindowMinutes: 10,
            idleMinInvited: 10,
            ...patch,
          })),
        } as never,
      });
      Object.assign(base.mockUserService, {
        setCardPaymentPolicy: vi.fn(async () => true),
        recordAdminAction: vi.fn(async () => undefined),
      });
      base.mockUserService.findProfile.mockImplementation(async (id: string) => ({
        telegramId: Number(id),
        username: Number(id) === 10001 ? 'admin3b' : 'testuser',
        firstName: 'Test',
        lastName: null,
        balance: 100_000,
        reservedBalance: 0,
        totalSpend: 0,
        activeSubscriptionCount: 0,
        isBanned: false,
        hasUsedTrial: false,
        cardPaymentPolicy: 'block',
        referralRewardsSuspended: false,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      }));

      const config = createTestConfig({ adminIds: [10001] });
      const rateLimits = createResettableRateLimitStore();
      const app = withWebAppClientHeaders(
        await createWebAppServer(config, base.mockServices, {
          serveStatic: false,
          rateLimitStore: rateLimits.Store,
        })
      );

      try {
        const adminAuth = await app.inject({
          method: 'POST',
          url: '/api/auth/telegram-validate',
          payload: { initData: createSignedInitData({ userId: 10001, botToken: TEST_BOT_TOKEN }) },
        });
        const adminCookie = adminAuth.cookies.find((c) => c.name === 'session')?.value ?? '';

        const userAuth = await app.inject({
          method: 'POST',
          url: '/api/auth/telegram-validate',
          payload: { initData: createSignedInitData({ userId: 20002, botToken: TEST_BOT_TOKEN }) },
        });
        const userCookie = userAuth.cookies.find((c) => c.name === 'session')?.value ?? '';

        // Admin creates a purchase gift
        const createGiftRes = await app.inject({
          method: 'POST',
          url: '/api/admin/purchase-gifts',
          cookies: { session: adminCookie },
          payload: {
            title: 'Early Bird +5GB',
            triggerType: 'early_renewal',
            minEarlyDays: 3,
            rewardType: 'extra_gb',
            rewardValue: 5,
          },
        });
        expect(createGiftRes.statusCode).toBe(201);
        expect(createGiftRes.json().gift.id).toBe('pg_created_1');

        // Admin updates user card policy
        const policyRes = await app.inject({
          method: 'PATCH',
          url: '/api/admin/users/20002/card-policy',
          cookies: { session: adminCookie },
          payload: { policy: 'block' },
        });
        expect(policyRes.statusCode).toBe(200);
        expect(policyRes.json()).toMatchObject({ success: true, cardPaymentPolicy: 'block' });

        // Admin fetches referral anti-fraud queue
        const rffRes = await app.inject({
          method: 'GET',
          url: '/api/admin/referral-fraud?status=open',
          cookies: { session: adminCookie },
        });
        expect(rffRes.statusCode).toBe(200);
        expect(rffRes.json().settings.enabled).toBe(true);

        // Blocked user trying to prepare card topup receives 403 CARD_PAYMENT_BLOCKED
        const prepRes = await app.inject({
          method: 'POST',
          url: '/api/user/topup/prepare',
          cookies: { session: userCookie },
          payload: { amount: 100_000 },
        });
        expect(prepRes.statusCode).toBe(403);
        expect(prepRes.json().code).toBe('CARD_PAYMENT_BLOCKED');
      } finally {
        await app.close();
      }
    });
  });
});
