import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getPool } from '../../src/infra/db.js';
import {
  NowPaymentsClient,
  NowPaymentsPayloadTooDeepError,
  computeNowPaymentsSignature,
  sortJsonKeysRecursively,
  verifyNowPaymentsSignature,
} from '../../src/infra/NowPaymentsClient.js';
import type { ExchangeRateClient } from '../../src/infra/ExchangeRateClient.js';
import {
  paymentOrders,
  purchaseCheckouts,
  purchaseIntents,
  refundIntents,
  topupReceipts,
  users,
  walletTransactions,
} from '../../src/infra/schema.js';
import { RefundService } from '../../src/domain/services/RefundService.js';
import {
  RebeccaApiError,
  type RebeccaService,
  type RebeccaUserDetail,
} from '../../src/domain/services/RebeccaService.js';
import type { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import { WalletService } from '../../src/domain/services/WalletService.js';
import {
  AutomatedPaymentService,
  isForAppCardCompatible,
} from '../../src/domain/services/AutomatedPaymentService.js';
import { verifyNowPaymentsSettlementIntegrity } from '../../src/domain/services/automatedPayment/helpers.js';
import { creditWalletInTransaction } from '../../src/domain/services/automatedPayment/walletCredit.js';
import { PaymentService } from '../../src/domain/services/PaymentService.js';
import {
  PurchaseCheckoutService,
  PurchaseCheckoutUnavailableError,
} from '../../src/domain/services/PurchaseCheckoutService.js';
import { PromoService } from '../../src/domain/services/PromoService.js';
import { PricingService } from '../../src/domain/services/PricingService.js';
import {
  CatalogDiscountService,
  MAX_CATALOG_DISCOUNT_VALUE,
  resolveBestCatalogDiscount,
} from '../../src/domain/services/CatalogDiscountService.js';
import { InventoryService } from '../../src/domain/services/InventoryService.js';
import { TrialService } from '../../src/domain/services/TrialService.js';
import { UserGroupService } from '../../src/domain/services/UserGroupService.js';
import {
  calculateEffectiveLuck,
  calculateLuckyWheelPrize,
} from '../../src/domain/services/LuckyWheelService.js';
import { ReferralService } from '../../src/domain/services/ReferralService.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import { createMockDb, extractSqlText, pgUniqueViolationError } from './_helpers/mockDb.js';

vi.mock('../../src/infra/db.js', () => ({
  getDb: vi.fn(),
  getPool: vi.fn(),
}));

vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const getDbMock = vi.mocked(getDb);
const getPoolMock = vi.mocked(getPool);

function makeSettings(overrides: Record<string, string> = {}): TranslationService {
  const map: Record<string, string> = {
    card_number: '6037997900000001',
    card_holder: 'Test Holder',
    topup_min_amount: '10000',
    topup_max_amount: '10000000',
    unique_topup_amount_enabled: 'true',
    webapp_url: 'https://bot.example.com',
    forapp_enabled: 'true',
    forapp_order_expiry_minutes: '20',
    nowpayments_enabled: 'true',
    nowpayments_sandbox: 'false',
    nowpayments_rate_mode: 'manual',
    nowpayments_usd_rate_toman: '80000',
    nowpayments_min_amount_toman: '100000',
    nowpayments_max_amount_toman: '50000000',
    nowpayments_cashback_percent: '0',
    nowpayments_order_expiry_minutes: '60',
    refund_enabled: 'true',
    refund_window_hours: '24',
    refund_max_used_mb: '50',
    ...overrides,
  };
  return {
    getSetting: vi.fn((key: string, def = '') => map[key] ?? def),
    getSettingBool: vi.fn((key: string, def = false) => {
      const v = map[key];
      if (v === undefined) return def;
      return v === 'true' || v === '1';
    }),
    getSettingNum: vi.fn((key: string, def = 0) => {
      const v = map[key];
      if (v === undefined) return def;
      const n = Number(v);
      return Number.isFinite(n) ? n : def;
    }),
    get: vi.fn((key: string) => key),
    updateSettings: vi.fn(async (pairs: Record<string, string>) => {
      Object.assign(map, pairs);
    }),
    updateSetting: vi.fn(async (key: string, val: string) => {
      map[key] = val;
    }),
  } as unknown as TranslationService;
}

function makeRemoteUser(
  username: string,
  overrides: Partial<RebeccaUserDetail> = {}
): RebeccaUserDetail {
  return {
    username,
    status: 'active',
    used_traffic: 0,
    lifetime_used_traffic: 0,
    data_limit: 10 * 1024 ** 3,
    expire: null,
    created_at: '2026-01-01T00:00:00Z',
    subscription_url: `https://sub.example.test/${username}`,
    links: [],
    proxies: {},
    inbounds: {},
    ...overrides,
  };
}

describe('v0.6.1 Wave 1 — Financial, Wallet, Refund & Payment Integrity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPoolMock.mockReturnValue({
      query: vi.fn(async (sqlText: string, params?: unknown[]) => {
        if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
          return { rows: [{ owner_id: params?.[1] }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
    } as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. RefundService
  // =========================================================================
  describe('1. RefundService hardening', () => {
    function buildRefundService(
      rebeccaOverrides: Partial<RebeccaService> = {},
      ts = makeSettings()
    ) {
      const rebecca = {
        getUser: vi.fn().mockResolvedValue(makeRemoteUser('cfg_refund')),
        deleteUser: vi.fn().mockResolvedValue({ status: 'deleted' }),
        ...rebeccaOverrides,
      };
      const panels = {
        getService: vi.fn(() => rebecca as unknown as RebeccaService),
        resolveTarget: vi.fn().mockResolvedValue({ panelId: 'legacy', serviceId: 1 }),
        getEnabledPanelIds: vi.fn(() => ['legacy']),
        getDefaultPanelId: vi.fn(() => 'legacy'),
      } as unknown as RebeccaPanelRegistry;
      return {
        service: new RefundService(panels, ts),
        rebecca,
      };
    }

    it('rejects suspended configs (void_receipt/admin), banned users, and disabled/expired remote configs in quote()', async () => {
      const { service, rebecca } = buildRefundService();

      // void_receipt disabledReason -> service_suspended
      const dbVoid = createMockDb({
        selectResults: [
          [
            {
              id: 'uc_1',
              telegramId: 1001,
              panelId: 'legacy',
              configUsername: 'cfg_refund',
              disabledReason: 'void_receipt',
              remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbVoid.db as never);
      await expect(service.quote(1001, 'cfg_refund', 'legacy')).resolves.toMatchObject({
        eligible: false,
        reason: 'service_suspended',
      });

      // admin disabledReason -> service_suspended
      const dbAdmin = createMockDb({
        selectResults: [
          [
            {
              id: 'uc_1',
              telegramId: 1001,
              panelId: 'legacy',
              configUsername: 'cfg_refund',
              disabledReason: 'admin',
              remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbAdmin.db as never);
      await expect(service.quote(1001, 'cfg_refund', 'legacy')).resolves.toMatchObject({
        eligible: false,
        reason: 'service_suspended',
      });

      // banned user -> user_banned
      const dbBanned = createMockDb({
        selectResults: [
          [
            {
              id: 'uc_1',
              telegramId: 1001,
              panelId: 'legacy',
              configUsername: 'cfg_refund',
              disabledReason: null,
              remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            },
          ],
          [{ isBanned: true }],
        ],
      });
      getDbMock.mockReturnValue(dbBanned.db as never);
      await expect(service.quote(1001, 'cfg_refund', 'legacy')).resolves.toMatchObject({
        eligible: false,
        reason: 'user_banned',
      });

      // remote disabled -> service_suspended
      const freshPurchase = {
        id: 'pi_1',
        telegramId: 1001,
        amount: 50_000,
        status: 'completed',
        type: 'new_config',
        panelId: 'legacy',
        configUsername: 'cfg_refund',
        createdAt: new Date(Date.now() - 10 * 60_000),
      };
      const dbRemoteDisabled = createMockDb({
        selectResults: [
          [
            {
              id: 'uc_1',
              telegramId: 1001,
              panelId: 'legacy',
              configUsername: 'cfg_refund',
              disabledReason: null,
              remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            },
          ],
          [{ isBanned: false }],
          [freshPurchase],
          [], // no renewal
          [], // no existing refund
        ],
      });
      getDbMock.mockReturnValue(dbRemoteDisabled.db as never);
      rebecca.getUser.mockResolvedValueOnce(makeRemoteUser('cfg_refund', { status: 'disabled' }));
      await expect(service.quote(1001, 'cfg_refund', 'legacy')).resolves.toMatchObject({
        eligible: false,
        reason: 'service_suspended',
      });

      // remote expired -> service_expired
      const dbRemoteExpired = createMockDb({
        selectResults: [
          [
            {
              id: 'uc_1',
              telegramId: 1001,
              panelId: 'legacy',
              configUsername: 'cfg_refund',
              disabledReason: null,
              remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
            },
          ],
          [{ isBanned: false }],
          [freshPurchase],
          [],
          [],
        ],
      });
      getDbMock.mockReturnValue(dbRemoteExpired.db as never);
      rebecca.getUser.mockResolvedValueOnce(makeRemoteUser('cfg_refund', { status: 'expired' }));
      await expect(service.quote(1001, 'cfg_refund', 'legacy')).resolves.toMatchObject({
        eligible: false,
        reason: 'service_expired',
      });
    });

    it('still enforces ownership and disabledReason in executeDeleteWithRefund even if panel would return 404', async () => {
      const { service, rebecca } = buildRefundService();
      const freshPurchase = {
        id: 'pi_1',
        telegramId: 1001,
        amount: 50_000,
        status: 'completed',
        type: 'new_config',
        panelId: 'legacy',
        configUsername: 'cfg_refund',
        createdAt: new Date(Date.now() - 5 * 60_000),
        completedAt: new Date(Date.now() - 5 * 60_000),
      };
      const localCfg = {
        id: 'uc_1',
        telegramId: 1001,
        panelId: 'legacy',
        configUsername: 'cfg_refund',
        disabledReason: null,
        remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      };

      // Case A: quote + acquire succeed, then ownership changes to 2002 while panel returns 404.
      // Must reject with config_not_found BEFORE calling panel getUser/deleteUser!
      rebecca.getUser
        .mockResolvedValueOnce(makeRemoteUser('cfg_refund'))
        .mockRejectedValueOnce(new RebeccaApiError(404, '/api/user/cfg_refund', 'Not found'));

      const dbNotOwned = createMockDb({
        selectResults: [
          // quote(): config, user, intents, existingRefund, referralReward, cashback, attachedGifts
          [localCfg],
          [{ isBanned: false }],
          [freshPurchase],
          [],
          [],
          [],
          [],
          // acquireRefundIntent tx: lockedPurchase, user, localConfig, renewal, referral, cashback, attachedGifts
          [freshPurchase],
          [{ isBanned: false }],
          [localCfg],
          [],
          [],
          [],
          [],
          // executeDeleteWithRefund pre-delete localConfig check -> transferred to 2002!
          [{ ...localCfg, telegramId: 2002 }],
        ],
        returningResults: [
          [{ id: 'rf_1' }], // acquireRefundIntent insert
          [{ id: 'rf_1' }], // refreshLease before pre-delete check
        ],
      });
      getDbMock.mockReturnValue(dbNotOwned.db as never);

      await expect(service.executeDeleteWithRefund(1001, 'uc_1')).resolves.toMatchObject({
        eligible: false,
        reason: 'config_not_found',
      });
      expect(rebecca.deleteUser).not.toHaveBeenCalled();

      // Case B: localConfig becomes suspended (void_receipt) before pre-delete check while panel would 404 -> service_suspended!
      rebecca.getUser
        .mockReset()
        .mockResolvedValueOnce(makeRemoteUser('cfg_refund'))
        .mockRejectedValueOnce(new RebeccaApiError(404, '/api/user/cfg_refund', 'Not found'));

      const dbSuspended = createMockDb({
        selectResults: [
          [localCfg],
          [{ isBanned: false }],
          [freshPurchase],
          [],
          [],
          [],
          [],
          [freshPurchase],
          [{ isBanned: false }],
          [localCfg],
          [],
          [],
          [],
          [],
          [{ ...localCfg, disabledReason: 'void_receipt' }],
        ],
        returningResults: [
          [{ id: 'rf_2' }], // acquireRefundIntent insert
          [{ id: 'rf_2' }], // refreshLease before pre-delete check
        ],
      });
      getDbMock.mockReturnValue(dbSuspended.db as never);

      await expect(service.executeDeleteWithRefund(1001, 'uc_1')).resolves.toMatchObject({
        eligible: false,
        reason: 'service_suspended',
      });
      expect(rebecca.deleteUser).not.toHaveBeenCalled();
    });

    it('guards markForReconciliation UPDATE to non-terminal refund statuses only', async () => {
      const { service, rebecca } = buildRefundService();
      const freshPurchase = {
        id: 'pi_1',
        telegramId: 1001,
        amount: 50_000,
        status: 'completed',
        type: 'new_config',
        panelId: 'legacy',
        configUsername: 'cfg_refund',
        createdAt: new Date(Date.now() - 5 * 60_000),
        completedAt: new Date(Date.now() - 5 * 60_000),
      };
      const localCfg = {
        id: 'uc_1',
        telegramId: 1001,
        panelId: 'legacy',
        configUsername: 'cfg_refund',
        disabledReason: null,
        remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      };

      // Uncertain 504 error during deleteUser triggers markForReconciliation
      rebecca.getUser.mockResolvedValue(makeRemoteUser('cfg_refund'));
      rebecca.deleteUser.mockRejectedValueOnce(
        new RebeccaApiError(504, '/api/user/cfg_refund', 'Gateway timeout')
      );

      const db = createMockDb({
        selectResults: [
          // quote(): config, user, intents, existingRefund, referral, cashback, attachedGifts
          [localCfg],
          [{ isBanned: false }],
          [freshPurchase],
          [],
          [],
          [],
          [],
          // acquireRefundIntent tx: lockedPurchase, user, localConfig, renewal, referral, cashback, attachedGifts
          [freshPurchase],
          [{ isBanned: false }],
          [localCfg],
          [],
          [],
          [],
          [],
          // pre-delete localConfig check
          [localCfg],
        ],
        returningResults: [
          [{ id: 'rf_reconcile' }], // acquireRefundIntent insert
          [{ id: 'rf_reconcile' }], // refreshLease before pre-delete check
          [{ id: 'rf_reconcile' }], // refreshLease before deleteUser
        ],
      });
      getDbMock.mockReturnValue(db.db as never);

      await expect(service.executeDeleteWithRefund(1001, 'uc_1')).rejects.toThrow();

      const reconcileUpdate = db.state.updateCalls.find(
        (u) => u.table === refundIntents && u.set.status === 'reconciliation_required'
      );
      expect(reconcileUpdate).toBeDefined();
      const whereSql = extractSqlText(reconcileUpdate?.where);
      const collectParams = (node: unknown, seen = new Set<unknown>()): string[] => {
        if (typeof node === 'string') return [node];
        if (!node || typeof node !== 'object' || seen.has(node)) return [];
        seen.add(node);
        if (Array.isArray(node)) return node.flatMap((item) => collectParams(item, seen));
        const rec = node as { value?: unknown; queryChunks?: unknown[] };
        const out: string[] = [];
        if (rec.value !== undefined) out.push(...collectParams(rec.value, seen));
        if (Array.isArray(rec.queryChunks)) {
          for (const chunk of rec.queryChunks) out.push(...collectParams(chunk, seen));
        }
        return out;
      };
      const flatParams = collectParams(reconcileUpdate?.where);
      expect(whereSql).toContain('status in');
      expect(flatParams).toContain('pending');
      expect(flatParams).toContain('reconciliation_required');
      expect(flatParams).not.toContain('completed');
    });
  });

  // =========================================================================
  // 2. WalletService & WalletPurchaseSaga
  // =========================================================================
  describe('2. WalletService & WalletPurchaseSaga hardening', () => {
    function buildWalletService() {
      const rebecca = {
        createUser: vi.fn(),
        getUser: vi.fn(),
        updateUser: vi.fn(),
        resetUserTraffic: vi.fn(),
      } as unknown as RebeccaService;
      return new WalletService(rebecca, makeSettings());
    }

    it('rejects non-ForApp payment orders and non-fallback statuses in submitTopupReceiptDetailed()', async () => {
      const wallet = buildWalletService();

      // NOWPayments order -> PAYMENT_ORDER_NOT_FORAPP
      const dbNp = createMockDb({
        selectResults: [
          [
            {
              id: 'po_np_1',
              telegramId: 1001,
              provider: 'nowpayments',
              status: 'pending',
              amountToman: 100_000,
              payableAmountToman: 100_000,
              cardId: null,
              cardNumber: null,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbNp.db as never);
      await expect(
        wallet.submitTopupReceiptDetailed({
          telegramId: 1001,
          amount: 100_000,
          photoFileId: 'photo_1',
          paymentOrderId: 'po_np_1',
        })
      ).rejects.toThrow('PAYMENT_ORDER_NOT_FORAPP');

      // ForApp order in 'confirming' status -> PAYMENT_ORDER_NOT_ELIGIBLE
      const dbConfirming = createMockDb({
        selectResults: [
          [
            {
              id: 'po_fa_1',
              telegramId: 1001,
              provider: 'forapp_card',
              status: 'confirming',
              amountToman: 100_000,
              payableAmountToman: 100_123,
              cardId: 'card_1',
              cardNumber: '6037997900000001',
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbConfirming.db as never);
      await expect(
        wallet.submitTopupReceiptDetailed({
          telegramId: 1001,
          amount: 100_000,
          photoFileId: 'photo_1',
          paymentOrderId: 'po_fa_1',
        })
      ).rejects.toThrow('PAYMENT_ORDER_NOT_ELIGIBLE');
    });

    it('acquires deterministic sorted pg_advisory_xact_lock keys before checking prior duplicate receipts', async () => {
      const wallet = buildWalletService();
      const db = createMockDb({
        selectResults: [
          [{ telegramId: 1001 }], // users FOR UPDATE
          [], // existing pending receipts
          [], // priorMatches
        ],
      });
      getDbMock.mockReturnValue(db.db as never);

      await wallet.submitTopupReceiptDetailed({
        telegramId: 1001,
        amount: 50_000,
        photoFileId: 'photo_1',
        fileUniqueId: 'uniq_abc',
        fileSha256: 'a'.repeat(64),
      });

      const lockSqls = db.state.executeCalls.filter((s) =>
        s.includes('pg_advisory_xact_lock(hashtextextended(')
      );
      expect(lockSqls).toHaveLength(2);
      // Sorted lexicographically: 'sha:...' before 'uid:...'
      expect(lockSqls[0]).toContain(`sha:${'a'.repeat(64)}`);
      expect(lockSqls[1]).toContain('uid:uniq_abc');
    });

    it('enforces snapshotted creditLimit floor in adjustBalanceAdmin and blocks voidApprovedTopup while purchase in progress', async () => {
      const wallet = buildWalletService();

      // User has balance 100_000, reserved 80_000, active intent { amount: 80_000, creditLimit: 20_000 }
      // Minimum balance floor = 80_000 - 20_000 = 60_000. Deducting 50_000 (to 50_000) must fail!
      const dbAdjust = createMockDb({
        selectResults: [
          [{ telegramId: 1001, balance: 100_000, reservedBalance: 80_000 }],
          [{ amount: 80_000, creditLimit: 20_000 }],
        ],
      });
      getDbMock.mockReturnValue(dbAdjust.db as never);
      await expect(
        wallet.adjustBalanceAdmin({
          telegramId: 1001,
          operation: 'deduct',
          amount: 50_000,
          adminId: 999,
          description: 'penalty',
        })
      ).rejects.toThrow('ADMIN_BALANCE_BELOW_RESERVED');

      // voidApprovedTopup when reserved > 0 and balance - reserved < receipt.amount -> TOPUP_VOID_PURCHASE_IN_PROGRESS
      const dbVoid = createMockDb({
        selectResults: [
          [
            {
              id: 'rec_1',
              telegramId: 1001,
              amount: 100_000,
              status: 'approved',
              paymentOrderId: null,
              cardId: null,
            },
          ],
          [{ telegramId: 1001, balance: 100_000, reservedBalance: 40_000 }],
          [{ amount: 40_000, creditLimit: 0 }],
        ],
      });
      getDbMock.mockReturnValue(dbVoid.db as never);
      await expect(
        wallet.voidApprovedTopup({ receiptId: 'rec_1', adminId: 999, reason: 'fake' })
      ).rejects.toThrow('TOPUP_VOID_PURCHASE_IN_PROGRESS');
      // Receipt must NOT have been mutated before rejecting!
      expect(dbVoid.state.updateCalls.filter((u) => u.table === topupReceipts)).toHaveLength(0);
    });

    it('clears conflicting LOWER(username) on other users in getOrCreateUser()', async () => {
      const wallet = buildWalletService();
      const db = createMockDb({
        selectResults: [
          // Existing user row with old username
          [
            {
              telegramId: 1001,
              username: 'old_name',
              firstName: 'Ali',
              balance: 0,
              reservedBalance: 0,
              isBanned: false,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(db.db as never);

      await wallet.getOrCreateUser(1001, 'New_Name', 'Ali');

      const clearConflictUpdate = db.state.updateCalls.find(
        (u) => u.table === users && u.set.username === null
      );
      expect(clearConflictUpdate).toBeDefined();
      const whereSql = extractSqlText(clearConflictUpdate?.where);
      expect(whereSql.toLowerCase()).toContain('lower(');
    });

    it('blocks banned users in WalletPurchaseSaga.execute() before reserving funds', async () => {
      const wallet = buildWalletService();
      const db = createMockDb({
        selectResults: [
          [], // no pending intent
          [
            {
              telegramId: 1001,
              balance: 500_000,
              reservedBalance: 0,
              isBanned: true,
              groupId: null,
              groupExpiresAt: null,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(db.db as never);

      await expect(
        wallet.executePurchaseSaga({
          telegramId: 1001,
          amount: 50_000,
          type: 'new_config',
          configUsername: 'banned_user_cfg',
          gbAmount: 10,
          durationDays: 30,
        })
      ).rejects.toThrow('USER_BANNED');
      expect(db.state.insertCalls.filter((i) => i.table === purchaseIntents)).toHaveLength(0);
    });
  });

  // =========================================================================
  // 3. NowPaymentsClient, NowPaymentsProcessor, helpers & walletCredit
  // =========================================================================
  describe('3. NOWPayments client, settlement integrity, processor & walletCredit hardening', () => {
    it('enforces positive price_amount, HTTPS invoice_url, depth cap, __proto__ safety, redirect:error, and 2 MiB limit in NowPaymentsClient', async () => {
      // Depth cap & verifyNowPaymentsSignature catching NowPaymentsPayloadTooDeepError
      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 20; i++) deep = { nested: deep };
      expect(() => sortJsonKeysRecursively(deep)).toThrow(NowPaymentsPayloadTooDeepError);
      expect(verifyNowPaymentsSignature(deep, 'deadbeef', 'ipn_secret')).toBe(false);

      // __proto__ preservation without prototype pollution
      const protoPayload = JSON.parse('{"b":1,"__proto__":{"polluted":true},"a":2}');
      const sorted = sortJsonKeysRecursively(protoPayload) as Record<string, unknown>;
      expect(Object.getPrototypeOf(sorted)).toBeNull();
      expect(Object.keys(sorted)).toEqual(['__proto__', 'a', 'b']);
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

      // Non-HTTPS invoice_url rejected + redirect: 'error' sent to fetch
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'inv_1',
            invoice_url: 'http://evil.example/pay',
            price_amount: 10,
            price_currency: 'usd',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
      vi.stubGlobal('fetch', fetchMock);
      const client = new NowPaymentsClient();
      await expect(
        client.createInvoice({
          apiKey: 'test_key',
          sandbox: false,
          orderId: 'po_1',
          priceAmountUsd: 10,
        })
      ).rejects.toThrow();
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });

      // Non-positive price_amount rejected in getPaymentStatus
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            payment_id: 123,
            payment_status: 'finished',
            price_amount: 0,
            price_currency: 'usd',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
      await expect(client.getPaymentStatus('123', 'test_key', false)).rejects.toThrow();

      // Oversized response (> 2 MiB) rejected
      const huge = 'x'.repeat(2 * 1024 * 1024 + 64);
      fetchMock.mockResolvedValueOnce(
        new Response(huge, { status: 200, headers: { 'content-type': 'application/json' } })
      );
      await expect(client.getPaymentStatus('124', 'test_key', false)).rejects.toThrow(
        'NOWPAYMENTS_RESPONSE_TOO_LARGE'
      );
    });

    it('fails closed in verifyNowPaymentsSettlementIntegrity on missing fiatAmountUsd, non-USD currency, or missing/underpaid crypto amounts', () => {
      // Missing fiatAmountUsd
      expect(
        verifyNowPaymentsSettlementIntegrity(
          { fiatAmountUsd: null },
          { priceCurrency: 'usd', priceAmount: 10, payAmount: 10, actuallyPaid: 10 }
        ).valid
      ).toBe(false);

      // Non-USD currency
      expect(
        verifyNowPaymentsSettlementIntegrity(
          { fiatAmountUsd: '10.00' },
          { priceCurrency: 'eur', priceAmount: 10, payAmount: 10, actuallyPaid: 10 }
        ).valid
      ).toBe(false);

      // Null payAmount / actuallyPaid
      expect(
        verifyNowPaymentsSettlementIntegrity(
          { fiatAmountUsd: '10.00' },
          { priceCurrency: 'usd', priceAmount: 10, payAmount: null, actuallyPaid: 10 }
        ).valid
      ).toBe(false);
      expect(
        verifyNowPaymentsSettlementIntegrity(
          { fiatAmountUsd: '10.00' },
          { priceCurrency: 'usd', priceAmount: 10, payAmount: 10, actuallyPaid: null }
        ).valid
      ).toBe(false);

      // Valid settlement passes
      expect(
        verifyNowPaymentsSettlementIntegrity(
          { fiatAmountUsd: '10.00' },
          { priceCurrency: 'usd', priceAmount: 10, payAmount: 10, actuallyPaid: 9.96 }
        ).valid
      ).toBe(true);
    });

    it('rounds NOWPayments USD invoice amount UP to cents and blocks IPN order mismatch & double-credit against approved receipt', async () => {
      const ts = makeSettings({ nowpayments_usd_rate_toman: '80000' });
      const paymentService = new PaymentService(ts);
      const npClient = {
        createInvoice: vi.fn().mockResolvedValue({
          invoiceId: 'inv_ceil',
          invoiceUrl: 'https://nowpayments.io/payment/?iid=inv_ceil',
          raw: {},
        }),
        getPaymentStatus: vi.fn(),
        getApiStatus: vi.fn(),
      };
      const exClient = {
        fetchUsdTomanRate: vi.fn(),
      } as unknown as ExchangeRateClient;
      const walletSvc = { invalidateUserCache: vi.fn() };

      const autoSvc = new AutomatedPaymentService({
        translationService: ts,
        paymentService,
        walletService: walletSvc,
        credentialSecret: 'unit_test_master_secret_key_32bytes!!',
        nowPaymentsClient: npClient as unknown as NowPaymentsClient,
        exchangeRateClient: exClient,
      });

      // Configure credentials so createNowPaymentsOrder & IPN can decrypt them
      const dbCred = createMockDb({});
      getDbMock.mockReturnValue(dbCred.db as never);
      await autoSvc.updateNowPaymentsConfig({
        enabled: true,
        apiKey: 'np_api_key_test_1234',
        ipnSecret: 'np_ipn_secret_test_1234',
      });

      // 100_001 / 80_000 = 1.2500125 -> ceiling to cents MUST be 1.26 (not 1.25)
      const dbCreate = createMockDb({
        selectResults: [
          [{ value: 0 }], // rate-limit count
        ],
        returningResults: [
          [
            {
              id: 'po_ceil',
              telegramId: 1001,
              provider: 'nowpayments',
              status: 'pending',
              amountToman: 100_001,
              payableAmountToman: 100_001,
              fiatAmountUsd: '1.26',
              externalId: 'inv_ceil',
              paymentUrl: 'https://nowpayments.io/payment/?iid=inv_ceil',
              expiresAt: new Date(Date.now() + 60_000),
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbCreate.db as never);
      await autoSvc.createNowPaymentsOrder({ telegramId: 1001, amountToman: 100_001 });
      expect(npClient.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({ priceAmount: 1.26 })
      );

      // IPN order mismatch: verified.orderId differs from matched order.id -> 409 payment_id_conflict
      const baseOrder = {
        id: 'po_real_1',
        telegramId: 1001,
        provider: 'nowpayments',
        status: 'pending',
        amountToman: 160_000,
        payableAmountToman: 160_000,
        fiatAmountUsd: '2.00',
        externalId: 'inv_real_1',
        externalPaymentId: null,
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const ipnBody = {
        payment_id: 999111,
        order_id: 'po_real_1',
        invoice_id: 'inv_real_1',
        payment_status: 'finished',
      };
      const sig = computeNowPaymentsSignature(ipnBody, 'np_ipn_secret_test_1234');
      npClient.getPaymentStatus.mockResolvedValueOnce({
        paymentId: '999111',
        invoiceId: 'inv_other_999',
        orderId: 'po_other_999',
        paymentStatus: 'finished',
        priceAmount: 2,
        priceCurrency: 'usd',
        payAmount: 2,
        actuallyPaid: 2,
        raw: {},
      });
      const dbMismatch = createMockDb({
        selectResults: [
          [], // findOrder by externalPaymentId
          [baseOrder], // findOrder by orderId
        ],
      });
      getDbMock.mockReturnValue(dbMismatch.db as never);
      const mismatchRes = await autoSvc.processNowPaymentsIpn({
        payload: ipnBody,
        signatureHeader: sig,
      });
      expect(mismatchRes.statusCode).toBe(409);
      expect(mismatchRes.outcome).toBe('payment_id_conflict');

      // Approved manual receipt linked to order -> refuse to credit (409, zero walletTransactions inserts)
      npClient.getPaymentStatus.mockResolvedValueOnce({
        paymentId: '999112',
        invoiceId: 'inv_real_1',
        orderId: 'po_real_1',
        paymentStatus: 'finished',
        priceAmount: 2,
        priceCurrency: 'usd',
        payAmount: 2,
        actuallyPaid: 2,
        raw: {},
      });
      const ipnBody2 = { ...ipnBody, payment_id: 999112 };
      const sig2 = computeNowPaymentsSignature(ipnBody2, 'np_ipn_secret_test_1234');
      const dbApprovedReceipt = createMockDb({
        selectResults: [
          [], // findOrder by externalPaymentId
          [baseOrder], // findOrder by orderId
          [{ id: 'rec_approved_1', status: 'approved' }], // linked topup_receipts locked FIRST
          [baseOrder], // payment_orders FOR UPDATE
        ],
      });
      getDbMock.mockReturnValue(dbApprovedReceipt.db as never);
      const approvedRes = await autoSvc.processNowPaymentsIpn({
        payload: ipnBody2,
        signatureHeader: sig2,
      });
      expect(approvedRes.statusCode).toBe(409);
      expect(approvedRes.newlyCompleted).toBe(false);
      // Verify canonical lock order: topup_receipts locked before payment_orders
      const txLocks = dbApprovedReceipt.state.selectCalls.filter((c) => c.lock === 'update');
      expect(txLocks[0]?.table).toBe(topupReceipts);
      expect(txLocks[1]?.table).toBe(paymentOrders);
      expect(
        dbApprovedReceipt.state.insertCalls.filter((i) => i.table === walletTransactions)
      ).toHaveLength(0);
    });

    it('creditWalletInTransaction never adds cashback to users.balance when cashbackReferenceId is missing or conflicts', async () => {
      // Missing cashbackReferenceId
      const dbNoRef = createMockDb({
        selectResults: [
          [{ telegramId: 1001, balance: 10_000 }],
          [], // no existing tx
        ],
        returningResults: [[{ balance: 60_000 }]],
      });
      const resNoRef = await creditWalletInTransaction(dbNoRef.db as never, {
        telegramId: 1001,
        amountToman: 50_000,
        referenceId: 'np_1',
        description: 'topup',
        cashbackAmount: 5_000,
        cashbackReferenceId: '   ',
        auditAction: 'test',
        auditEntityType: 'payment_order',
        auditEntityId: 'po_1',
        auditMetadata: {},
        now: new Date(),
      });
      expect(resNoRef.balanceAfter).toBe(60_000);
      expect(resNoRef.cashbackApplied).toBe(0);
      expect(dbNoRef.state.updateCalls.find((u) => u.table === users)?.set.balance).toBe(60_000);

      // onConflictDoNothing returns empty (cashback already credited earlier)
      const dbConflict = createMockDb({
        selectResults: [[{ telegramId: 1001, balance: 10_000 }], []],
        returningResults: [
          [], // cashback insert onConflictDoNothing returns empty
          [{ balance: 60_000 }], // users balance update returns 60_000
        ],
      });
      const resConflict = await creditWalletInTransaction(dbConflict.db as never, {
        telegramId: 1001,
        amountToman: 50_000,
        referenceId: 'np_2',
        description: 'topup',
        cashbackAmount: 5_000,
        cashbackReferenceId: 'np_cb_2',
        auditAction: 'test',
        auditEntityType: 'payment_order',
        auditEntityId: 'po_2',
        auditMetadata: {},
        now: new Date(),
      });
      expect(resConflict.balanceAfter).toBe(60_000);
      expect(resConflict.cashbackApplied).toBe(0);
      expect(dbConflict.state.updateCalls.find((u) => u.table === users)?.set.balance).toBe(60_000);
    });
  });

  // =========================================================================
  // 4. ForAppProcessor, AutomatedPaymentService, PaymentService
  // =========================================================================
  describe('4. ForApp, AutomatedPaymentService & PaymentService hardening', () => {
    it('fails closed in isForAppCardCompatible for explicit non-empty unrecognized card strings', () => {
      expect(isForAppCardCompatible({ card: 'NOT_A_CARD_FORMAT' }, '6037997900000001')).toBe(false);
      expect(isForAppCardCompatible({ card: '   ' }, '6037997900000001')).toBe(true);
      expect(isForAppCardCompatible({ card: '6037****0001' }, '6037997900000001')).toBe(true);
    });

    it('rethrows SQL errors when an active tx is passed to cancelPendingForAppOrdersForUser, expireStaleOrders, and loadRecentPendingReceiptAmounts', async () => {
      const ts = makeSettings();
      const paymentService = new PaymentService(ts);
      const autoSvc = new AutomatedPaymentService({
        translationService: ts,
        paymentService,
        walletService: { invalidateUserCache: vi.fn() },
        credentialSecret: 'unit_test_master_secret_key_32bytes!!',
      });

      const brokenTx = createMockDb({
        updateError: new Error('db_boom'),
        selectHandler: () => {
          throw new Error('db_boom');
        },
      });

      await expect(
        autoSvc.cancelPendingForAppOrdersForUser(1001, brokenTx.db as never)
      ).rejects.toThrow('db_boom');
      await expect(autoSvc.expireStaleOrders(new Date(), brokenTx.db as never)).rejects.toThrow(
        'db_boom'
      );
      await expect(
        paymentService.loadRecentPendingReceiptAmounts(undefined, { tx: brokenTx.db as never })
      ).rejects.toThrow('db_boom');
    });

    it('locks users FOR UPDATE in ForApp createOrder and retries gracefully on payment_orders_forapp_one_pending_per_user', async () => {
      const ts = makeSettings();
      const paymentService = new PaymentService(ts);
      const autoSvc = new AutomatedPaymentService({
        translationService: ts,
        paymentService,
        walletService: { invalidateUserCache: vi.fn() },
        credentialSecret: 'unit_test_master_secret_key_32bytes!!',
      });

      // Configure ForApp API key so ForApp is enabled
      getDbMock.mockReturnValue(createMockDb({ selectResults: [[{ value: 0 }]] }).db as never);
      await autoSvc.rotateForAppApiKey();

      let orderInsertAttempts = 0;
      const db = createMockDb({
        selectResults: [
          [], // getTodayCardUsageMap receipts
          [], // getTodayCardUsageMap orders
          [], // getTodayCardUsageMap manual_matched deposits
          // users FOR UPDATE lock at start of tx
          [{ telegramId: 1001 }],
          // allocateUniquePayableAmount -> pending receipts + pending orders
          [],
          [],
          // retry loop after 23505 -> pending receipts + pending orders
          [],
          [],
        ],
        returningResults: [
          [], // outer expireStaleOrders
          [], // tx expireStaleOrders
          [], // tx cancelPendingForAppOrdersForUser
          [], // retry cancelPendingForAppOrdersForUser after 23505
          [
            {
              id: 'po_fa_retry',
              telegramId: 1001,
              provider: 'forapp_card',
              status: 'pending',
              requestedAmount: 90_000,
              payableAmount: 90_001,
              amountToman: 90_000,
            },
          ],
        ],
        insertError: (call) => {
          if (call.table === paymentOrders && orderInsertAttempts === 0) {
            orderInsertAttempts += 1;
            const err = pgUniqueViolationError(
              'duplicate key violates payment_orders_forapp_one_pending_per_user'
            ) as Error & { code: string; constraint?: string };
            err.constraint = 'payment_orders_forapp_one_pending_per_user';
            return err;
          }
          return undefined;
        },
      });
      getDbMock.mockReturnValue(db.db as never);

      const created = await autoSvc.createForAppOrder({
        telegramId: 1001,
        requestedAmount: 90_000,
      });
      expect(created.id).toBe('po_fa_retry');
      expect(db.state.selectCalls.some((s) => s.table === users && s.lock === 'update')).toBe(true);
      expect(orderInsertAttempts).toBe(1);
    });
  });

  // =========================================================================
  // 5. Checkout, Promo, Pricing, CatalogDiscount, Inventory, Trial, UserGroup, LuckyWheel, Referral
  // =========================================================================
  describe('5. Checkout, Promo, Pricing, CatalogDiscount, Inventory, Trial, UserGroup, LuckyWheel & Referral', () => {
    it('PurchaseCheckoutService enforces expectedKind on claim() and filters active intents with NOT EXISTS + claimed_at order in reconcileStaleProcessing()', async () => {
      const checkoutSvc = new PurchaseCheckoutService();
      const dbClaim = createMockDb({
        returningResults: [[]], // claimPending returns empty (kind mismatch prevented lock)
        selectResults: [
          [
            {
              id: 'chk_1',
              telegramId: 1001,
              kind: 'new_config',
              status: 'pending',
              expiresAt: new Date(Date.now() + 60_000),
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbClaim.db as never);

      await expect(
        checkoutSvc.claim('chk_1', 1001, { expectedKind: 'renew_config' })
      ).rejects.toThrow(PurchaseCheckoutUnavailableError);

      try {
        getDbMock.mockReturnValue(
          createMockDb({
            returningResults: [[]],
            selectResults: [
              [
                {
                  id: 'chk_1',
                  telegramId: 1001,
                  kind: 'new_config',
                  status: 'pending',
                  expiresAt: new Date(Date.now() + 60_000),
                },
              ],
            ],
          }).db as never
        );
        await checkoutSvc.claim('chk_1', 1001, { expectedKind: 'renew_config' });
      } catch (err) {
        expect(err).toBeInstanceOf(PurchaseCheckoutUnavailableError);
        expect((err as PurchaseCheckoutUnavailableError).reason).toBe('kind_mismatch');
      }

      const dbReconcile = createMockDb({ selectResults: [[]] });
      getDbMock.mockReturnValue(dbReconcile.db as never);
      await checkoutSvc.reconcileStaleProcessing();
      const reconcileSelect = dbReconcile.state.selectCalls.find(
        (c) => c.table === purchaseCheckouts
      );
      expect(extractSqlText(reconcileSelect?.where)).toContain('NOT EXISTS');
    });

    it('PromoService re-checks isBanned & firstPurchaseOnly in tx, returns actual consumed value, and wraps createPromoCode in a tx', async () => {
      const promoSvc = new PromoService();

      // Banned user blocked inside redeemCode (gift_credit) tx
      const dbBanned = createMockDb({
        selectResults: [
          // outer getSelectablePromo -> promo lookup + user redemption count
          [
            {
              code: 'GIFT50',
              type: 'gift_credit',
              value: 50_000,
              maxDiscountAmount: null,
              maxUses: 10,
              currentUses: 0,
              maxUsesPerUser: 1,
              minPurchaseAmount: 0,
              firstPurchaseOnly: false,
              expiresAt: null,
              active: true,
            },
          ],
          [{ value: 0 }],
          // inside redeemGiftCredit tx: promo lookup, assertUserUsageAvailable, users FOR UPDATE -> banned!
          [{ type: 'gift_credit', value: 50_000 }],
          [{ value: 0 }],
          [{ isBanned: true }],
        ],
        returningResults: [
          [
            {
              value: 50_000,
              maxUsesPerUser: 1,
              firstPurchaseOnly: false,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbBanned.db as never);
      await expect(promoSvc.redeemCode(1001, 'GIFT50')).resolves.toMatchObject({
        success: false,
        messageKey: 'user_banned',
      });

      // Actual consumed value returned even if promo row was concurrently changed from 50_000 to 25_000
      const dbRedeem = createMockDb({
        selectResults: [
          [
            {
              code: 'GIFT50',
              type: 'gift_credit',
              value: 50_000,
              maxDiscountAmount: null,
              maxUses: 10,
              currentUses: 0,
              maxUsesPerUser: 1,
              minPurchaseAmount: 0,
              firstPurchaseOnly: false,
              expiresAt: null,
              active: true,
            },
          ],
          [{ value: 0 }],
          [{ type: 'gift_credit', value: 50_000 }],
          [{ value: 0 }],
          [{ isBanned: false }],
        ],
        returningResults: [
          // guarded UPDATE promo_codes RETURNING -> actual consumed value is 25_000
          [
            {
              value: 25_000,
              maxUsesPerUser: 1,
              firstPurchaseOnly: false,
            },
          ],
          // updated user balance
          [{ balance: 35_000 }],
        ],
      });
      getDbMock.mockReturnValue(dbRedeem.db as never);
      const res = await promoSvc.redeemCode(1001, 'GIFT50');
      expect(res.success).toBe(true);
      expect(res.codeType).toBe('gift_credit');
      expect(res.value).toBe(25_000);

      // createPromoCode runs inside db.transaction with FOR UPDATE
      const dbCreate = createMockDb({
        selectResults: [[]],
        returningResults: [
          [
            {
              id: 'promo_new',
              code: 'SAVE10',
              type: 'percent',
              value: 10,
              active: true,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(dbCreate.db as never);
      await promoSvc.createPromoCode({
        code: 'SAVE10',
        type: 'percent',
        value: 10,
      });
      expect(dbCreate.state.transactionCount).toBe(1);
      expect(dbCreate.state.selectCalls.some((c) => c.lock === 'update')).toBe(true);
    });

    it('PricingService falls back to positive default on invalid floats/negatives, preserves exact 0, and CatalogDiscountService enforces BigInt math & INT4 cap', async () => {
      // Invalid float/negative falls back to 5000 (price_per_gb) and 0 (price_per_day)
      const pricingInvalid = new PricingService(
        makeSettings({ price_per_gb: '-100', price_per_day: '12.5' })
      );
      const invalidQuote = pricingInvalid.getCustomPriceQuote(10, 30);
      expect(invalidQuote.pricePerGb).toBe(5000);
      expect(invalidQuote.pricePerDay).toBe(0);

      const pricingZero = new PricingService(
        makeSettings({ price_per_gb: '0', price_per_day: '0' })
      );
      const zeroQuote = pricingZero.getCustomPriceQuote(10, 30);
      expect(zeroQuote.pricePerGb).toBe(0);
      expect(zeroQuote.pricePerDay).toBe(0);

      // CatalogDiscountService BigInt precision & INT4 max cap
      const now = new Date();
      const resolved = resolveBestCatalogDiscount(
        [
          {
            id: 'disc_1',
            title: 'Mega',
            scope: 'all',
            targetId: null,
            discountType: 'percent',
            value: 15,
            maxDiscountAmount: null,
            startsAt: new Date(now.getTime() - 1000),
            expiresAt: null,
            active: true,
          },
        ],
        { originalPrice: 900_000_000_000_000, packageId: 'pkg_1' },
        now
      );
      expect(resolved.discountAmount).toBe(135_000_000_000_000);
      expect(resolved.effectivePrice).toBe(765_000_000_000_000);

      const catSvc = new CatalogDiscountService();
      await expect(
        catSvc.createDiscount({
          title: 'Overflow',
          scope: 'all',
          discountType: 'fixed',
          value: MAX_CATALOG_DISCOUNT_VALUE + 1,
        })
      ).rejects.toThrow();
    });

    it('InventoryService uses LEAST(...::bigint + 1, 2147483647)::integer on release, refund restore, and commit', async () => {
      const invSvc = new InventoryService();
      const db = createMockDb({
        selectResults: [
          [
            {
              id: 'res_1',
              status: 'reserved',
              panelId: 'legacy',
              serviceId: 1,
              packageId: 'pkg_1',
              creationReserved: true,
              panelStockConsumed: true,
              serviceStockConsumed: true,
              packageReserved: true,
              packageStockConsumed: true,
            },
          ],
          [
            {
              id: 'res_2',
              status: 'committed',
              panelId: 'legacy',
              serviceId: 1,
              packageId: 'pkg_1',
              creationReserved: true,
              panelStockConsumed: true,
              serviceStockConsumed: true,
              packageReserved: true,
              packageStockConsumed: true,
            },
          ],
          [
            {
              id: 'res_3',
              status: 'reserved',
              panelId: 'legacy',
              serviceId: 1,
              packageId: 'pkg_1',
              creationReserved: false,
              panelStockConsumed: false,
              serviceStockConsumed: false,
              packageReserved: true,
              packageStockConsumed: true,
            },
          ],
        ],
      });

      await invSvc.releaseInTransaction(db.db as never, 'pi_1');
      await invSvc.restoreOnRefundInTransaction(db.db as never, 'pi_2');
      await invSvc.commitInTransaction(db.db as never, 'pi_3');

      const guardedUpdates = db.state.updateCalls.filter(
        (u) => u.set.stockRemaining !== undefined || u.set.soldCount !== undefined
      );
      expect(guardedUpdates.length).toBeGreaterThanOrEqual(7);
      for (const upd of guardedUpdates) {
        const expr = extractSqlText(upd.set.stockRemaining ?? upd.set.soldCount);
        expect(expr).toContain('LEAST(');
        expect(expr).toContain('2147483647');
      }
    });

    it('TrialService blocks banned users, trims configName, distinguishes username collision, and suffixes inventory referenceId', async () => {
      const rebecca = {
        getUser: vi
          .fn()
          .mockRejectedValue(new RebeccaApiError(404, '/api/user/trial_custom', 'Not found')),
        createUser: vi
          .fn()
          .mockResolvedValue(
            makeRemoteUser('trial_custom', { note: 'rsbot:trial:1001:trial_custom' })
          ),
      };
      const panels = {
        getService: vi.fn(() => rebecca as unknown as RebeccaService),
        resolveTarget: vi.fn().mockResolvedValue({ panelId: 'legacy', serviceId: 1 }),
        getEnabledPanelIds: vi.fn(() => ['legacy']),
        getDefaultPanelId: vi.fn(() => 'legacy'),
      } as unknown as RebeccaPanelRegistry;
      const inventory = {
        reserveInTransaction: vi.fn().mockResolvedValue({ ok: true }),
        commitInTransaction: vi.fn().mockResolvedValue(true),
        releaseInTransaction: vi.fn().mockResolvedValue(true),
      } as unknown as InventoryService;

      const trialSvc = new TrialService(
        panels,
        makeSettings({
          trial_enabled: 'true',
          trial_gb: '1',
          trial_days: '1',
          trial_package_id: 'pkg_trial',
        }),
        inventory
      );

      // Banned user rejected cleanly
      const dbBanned = createMockDb({
        selectResults: [
          [{ isBanned: true }], // users check
        ],
      });
      getDbMock.mockReturnValue(dbBanned.db as never);
      await expect(trialSvc.claimTrial(1001, '  my_trial  ')).resolves.toMatchObject({
        success: false,
        messageKey: 'user_banned',
      });

      // Username collision (conflict on configUsername, not telegramId) -> trial_creation_failed, NOT already_used
      const dbCollision = createMockDb({
        selectResults: [
          [{ isBanned: false }],
          [], // no existing claim by telegramId
        ],
        returningResults: [[]], // ON CONFLICT DO NOTHING returned empty
      });
      getDbMock.mockReturnValue(dbCollision.db as never);
      await expect(trialSvc.claimTrial(1001, '  taken_name  ')).resolves.toMatchObject({
        success: false,
        messageKey: 'trial_creation_failed',
      });

      // Successful claim trims configName and passes unique attempt suffix to inventory
      const dbSuccess = createMockDb({
        selectResults: [
          [{ balance: 0, hasUsedTrial: false, isBanned: false }], // reserveClaim -> users lookup
          [{ configUsername: 'trial_custom', status: 'pending', subUrl: null }], // finalize -> currentClaim
        ],
        returningResults: [
          [
            {
              telegramId: 1001,
              panelId: 'legacy',
              serviceId: 1,
              configUsername: 'trial_custom',
              gbAmount: 1,
              durationDays: 1,
              status: 'pending',
              subUrl: null,
            },
          ],
          [{ balance: 0 }],
          [{ telegramId: 1001 }],
          [{ id: 'tx_trial_1' }],
          [{ telegramId: 1001 }],
        ],
      });
      getDbMock.mockReturnValue(dbSuccess.db as never);
      const okRes = await trialSvc.claimTrial(1001, '  trial_custom  ');
      expect(okRes.success).toBe(true);
      expect(inventory.reserveInTransaction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          referenceId: expect.stringMatching(/^trial:1001:trial_custom:[0-9a-f]+$/u),
        })
      );
    });

    it('UserGroupService.deleteGroup transfers only unexpired members and resets expired members cleanly', async () => {
      const groupSvc = new UserGroupService();
      const db = createMockDb({
        selectResults: [
          // lockedGroups: both grp_old and grp_target locked in sorted order
          [
            { id: 'grp_old', name: 'Old', isDefault: false },
            { id: 'grp_target', name: 'VIP', isDefault: false },
          ],
          // default group lookup
          [{ id: 'grp_default' }],
        ],
        returningResults: [
          [{ telegramId: 1001 }], // unexpired transferred
          [{ telegramId: 1002 }], // expired reset
        ],
      });
      getDbMock.mockReturnValue(db.db as never);

      await groupSvc.deleteGroup('grp_old', {
        transferToGroupId: 'grp_target',
        actorAdminId: 999,
      });

      const userUpdates = db.state.updateCalls.filter((u) => u.table === users);
      expect(userUpdates).toHaveLength(2);
      // 1st update: unexpired members moved to grp_target (without wiping groupExpiresAt)
      expect(userUpdates[0]?.set.groupId).toBe('grp_target');
      expect(userUpdates[0]?.set.groupExpiresAt).toBeUndefined();
      // 2nd update: expired members reset to default group with groupExpiresAt = null
      expect(userUpdates[1]?.set.groupId).toBe('grp_default');
      expect(userUpdates[1]?.set.groupExpiresAt).toBeNull();
    });

    it('LuckyWheelService clamps inputs, truncates integer outputs, and uses crypto.randomInt instead of Math.random', () => {
      expect(calculateEffectiveLuck(999, -50, 0)).toBe(100);
      expect(calculateEffectiveLuck(50.9, 10.7, 1)).toBe(40);
      expect(calculateEffectiveLuck(Number.NaN, Number.NaN, 0)).toBe(50);

      const mathRandomSpy = vi.spyOn(Math, 'random');
      const cryptoIntSpy = vi.spyOn(crypto, 'randomInt');
      const prize = calculateLuckyWheelPrize(1_000.9, 10_000.7, 65.4);
      expect(Number.isInteger(prize)).toBe(true);
      expect(prize).toBeGreaterThanOrEqual(1_000);
      expect(prize).toBeLessThanOrEqual(10_000);
      expect(mathRandomSpy).not.toHaveBeenCalled();
      expect(cryptoIntSpy).toHaveBeenCalled();
    });

    it('ReferralService blocks self-referral and uses authoritative intent.telegramId', async () => {
      const refSvc = new ReferralService(
        makeSettings({ referral_bonus_toman: '10000', cashback_percent: '0' })
      );

      // intent.telegramId === 5555 and referrerId === 5555 (self-referral!)
      const db = createMockDb({
        selectResults: [
          [
            {
              id: 'pi_self',
              telegramId: 5555,
              status: 'completed',
              amount: 100_000,
              bonusesProcessedAt: null,
              referrerTelegramId: 5555,
              referralBonusAmount: 10_000,
              cashbackPercent: 0,
              cashbackAmount: 0,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(db.db as never);

      // Even if caller passes mismatched telegramId=9999, intent.telegramId (5555) is authoritative & self-referral is blocked!
      await refSvc.processCompletedPurchase(9999, 'pi_self', 100_000);

      expect(db.state.insertCalls.filter((i) => i.table === walletTransactions)).toHaveLength(0);
      expect(
        db.state.updateCalls.some(
          (u) => u.table === purchaseIntents && u.set.bonusesProcessedAt instanceof Date
        )
      ).toBe(true);
    });
  });
});
