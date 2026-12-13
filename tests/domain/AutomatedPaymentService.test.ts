import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/infra/db.js';
import {
  computeNowPaymentsSignature,
  type NowPaymentsClient,
} from '../../src/infra/NowPaymentsClient.js';
import type { ExchangeRateClient } from '../../src/infra/ExchangeRateClient.js';
import {
  areIranianBanksCompatible,
  canonicalizeIranianBankId,
  FORAPP_AMOUNT_COOLDOWN_MINUTES,
  PaymentService,
} from '../../src/domain/services/PaymentService.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import {
  AutomatedPaymentError,
  AutomatedPaymentService,
  correlateForAppDepositCandidates,
  correlateUnmatchedForAppDeposit,
  isForAppCardCompatible,
  resolveForwardNowPaymentsStatus,
  timingSafeSecretEqual,
} from '../../src/domain/services/AutomatedPaymentService.js';
import { createMockDb, pgUniqueViolationError } from './_helpers/mockDb.js';

vi.mock('../../src/infra/db.js', () => ({ getDb: vi.fn() }));
vi.mock('../../src/infra/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

describe('AutomatedPaymentService', () => {
  const getDbMock = vi.mocked(getDb);
  let settings: Record<string, string>;
  let translationService: TranslationService;
  let paymentService: PaymentService;
  let nowPaymentsClient: {
    createInvoice: ReturnType<typeof vi.fn>;
    getPaymentStatus: ReturnType<typeof vi.fn>;
    getApiStatus: ReturnType<typeof vi.fn>;
    verifyApiKey: ReturnType<typeof vi.fn>;
  };
  let exchangeRateClient: {
    fetchUsdTomanRate: ReturnType<typeof vi.fn>;
  };
  let walletService: { invalidateUserCache: ReturnType<typeof vi.fn> };
  let service: AutomatedPaymentService;

  beforeEach(() => {
    vi.clearAllMocks();
    settings = {
      card_number: '6037997900000001',
      card_holder: 'Ali Test',
      topup_min_amount: '10000',
      topup_max_amount: '10000000',
      unique_topup_amount_enabled: 'true',
      webapp_url: 'https://bot.example.com',
      forapp_enabled: 'false',
      forapp_order_expiry_minutes: '20',
      nowpayments_enabled: 'false',
      nowpayments_sandbox: 'false',
      nowpayments_rate_mode: 'manual',
      nowpayments_usd_rate_toman: '80000',
      nowpayments_min_amount_toman: '100000',
      nowpayments_max_amount_toman: '50000000',
      nowpayments_cashback_percent: '0',
      nowpayments_order_expiry_minutes: '60',
    };

    translationService = {
      getSetting: vi.fn((key: string, def?: string) => settings[key] ?? def ?? ''),
      getSettingBool: vi.fn((key: string, def = false) => {
        const val = settings[key];
        if (val === undefined) return def;
        return val === 'true' || val === '1';
      }),
      getSettingNum: vi.fn((key: string, def?: number) => {
        const val = settings[key];
        return val !== undefined ? Number(val) : (def ?? 0);
      }),
      get: vi.fn((key: string) => key),
      updateSettings: vi.fn(async (pairs: Record<string, string>) => {
        Object.assign(settings, pairs);
      }),
      updateSetting: vi.fn(async (key: string, value: string) => {
        settings[key] = value;
      }),
    } as unknown as TranslationService;

    paymentService = new PaymentService(translationService);
    nowPaymentsClient = {
      createInvoice: vi.fn(),
      getPaymentStatus: vi.fn(),
      getApiStatus: vi.fn(),
      verifyApiKey: vi.fn(async () => ({ ok: true })),
    };
    exchangeRateClient = {
      fetchUsdTomanRate: vi.fn(),
    };
    walletService = {
      invalidateUserCache: vi.fn(),
    };

    service = new AutomatedPaymentService({
      translationService,
      paymentService,
      walletService,
      credentialSecret: 'unit_test_master_secret_key_32bytes!!',
      nowPaymentsClient: nowPaymentsClient as unknown as NowPaymentsClient,
      exchangeRateClient: exchangeRateClient as unknown as ExchangeRateClient,
    });
  });

  it('encrypts secrets at rest via AES-256-GCM and compares secrets with timingSafeSecretEqual', async () => {
    expect(timingSafeSecretEqual('abc123', 'abc123')).toBe(true);
    expect(timingSafeSecretEqual('abc123', 'abc124')).toBe(false);
    expect(timingSafeSecretEqual('abc', 'abcdef')).toBe(false);
    expect(timingSafeSecretEqual('', 'abc')).toBe(false);

    const mock = createMockDb({ selectResults: [[{ value: 0 }]] });
    getDbMock.mockReturnValue(mock.db as never);

    const rotated = await service.rotateForAppApiKey();
    expect(rotated.apiKey).toMatch(/^fa_/u);
    expect(rotated.webhookUrl).toBe('https://bot.example.com/api/webhooks/forapp');
    // Stored value must be encrypted, never plaintext!
    expect(settings.forapp_api_key_encrypted).toBeTruthy();
    expect(settings.forapp_api_key_encrypted).not.toContain(rotated.apiKey);
    expect(service.verifyForAppApiKey(rotated.apiKey)).toBe(true);
    expect(service.verifyForAppApiKey('fa_wrong_key')).toBe(false);

    await service.updateNowPaymentsConfig({
      apiKey: 'NP_LIVE_SECRET_API_KEY_999',
      ipnSecret: 'NP_IPN_HMAC_SECRET_888',
      cashbackPercent: 5,
    });
    expect(settings.nowpayments_api_key_encrypted).not.toContain('NP_LIVE_SECRET_API_KEY_999');
    expect(settings.nowpayments_ipn_secret_encrypted).not.toContain('NP_IPN_HMAC_SECRET_888');
  });

  it('creates ForApp automated orders with unique Toman (offset % 10 !== 0) & exact Rial amounts and expires stale orders before daily cap selection', async () => {
    const rotated = await service.rotateForAppApiKey();
    expect(rotated.apiKey).toBeTruthy();
    settings.forapp_enabled = 'true';

    const callOrder: string[] = [];
    const expireSpy = vi.spyOn(service, 'expireStaleOrders').mockImplementation(async () => {
      callOrder.push('expireStaleOrders');
      return 0;
    });
    const capSpy = vi.spyOn(paymentService, 'selectCardForTopupWithDailyCaps');
    capSpy.mockImplementationOnce(async (opts) => {
      callOrder.push('selectCardForTopupWithDailyCaps');
      return PaymentService.prototype.selectCardForTopupWithDailyCaps.call(paymentService, opts);
    });

    const mock = createMockDb({
      selectResults: [
        [], // getTodayCardUsageMap receipts
        [], // getTodayCardUsageMap orders
        [], // getTodayCardUsageMap manual_matched deposits
        [{ telegramId: 55555 }], // users FOR UPDATE lock
        [], // loadRecentPendingReceiptAmounts receipts
        [], // loadRecentPendingReceiptAmounts orders
      ],
      returningResults: [
        [], // cancelPendingForAppOrdersForUser
        [
          {
            id: 'po_100_abcd',
            telegramId: 55555,
            provider: 'forapp_card',
            status: 'pending',
            requestedAmount: 100_000,
            payableAmount: 100_877,
            payableAmountRial: 1_008_770,
            cashbackAmount: 0,
            cardId: 'legacy_default',
            cardNumber: '6037997900000001',
            cardHolder: 'Ali Test',
            bankName: 'ملی',
            expiresAt: new Date(Date.now() + 20 * 60_000),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(mock.db as never);

    const order = await service.createForAppOrder({
      telegramId: 55555,
      requestedAmount: 100_000,
      locale: 'fa',
    });

    expect(callOrder[0]).toBe('expireStaleOrders');
    expect(callOrder[1]).toBe('selectCardForTopupWithDailyCaps');
    expect(expireSpy).toHaveBeenCalled();

    expect(order.provider).toBe('forapp_card');
    expect(order.payableAmountRial).toBe(order.payableAmount * 10);
    const insertedOrder = mock.state.insertCalls[0]?.values as Record<string, unknown>;
    const insertedPayable = Number(insertedOrder.payableAmount);
    const insertedOffset = insertedPayable - 100_000;
    expect(insertedPayable).toBeGreaterThan(100_000);
    expect(insertedPayable).toBeLessThanOrEqual(100_899);
    expect(insertedOffset % 10).not.toBe(0);
    expect(insertedPayable % 10).not.toBe(0);
    expect(insertedPayable % 100).not.toBe(0);
    expect(insertedPayable % 1_000).not.toBe(0);
    expect(insertedOrder.payableAmountRial).toBe(insertedPayable * 10);
  });

  it('handles ForApp webhook auth, test ping, duplicate idempotency, and zero-DB-insert privacy for non-deposits / non-rial / odd-Rial', async () => {
    const { apiKey } = await service.rotateForAppApiKey();
    settings.forapp_enabled = 'true';
    const now = new Date('2026-11-24T07:06:00Z');

    // 1. Invalid X-API-Key -> 401
    const unauth = await service.processForAppWebhook({
      apiKeyHeader: 'wrong-key',
      idempotencyKeyHeader: 'msg-1',
      body: { id: 'msg-1', amount: 1_000_000, unit: 'rial', is_deposit: true },
    });
    expect(unauth).toEqual({ statusCode: 401, outcome: 'unauthorized' });

    // 2. ForApp sample test payload ("test": true) -> 200 OK without DB writes or wallet credit
    const testMock = createMockDb();
    getDbMock.mockReturnValue(testMock.db as never);
    const testRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'test-uuid-123',
      body: {
        id: 'test-uuid-123',
        test: true,
        amount: 1000123,
        unit: 'rial',
        is_deposit: true,
      },
    });
    expect(testRes).toMatchObject({ statusCode: 200, outcome: 'test_ok', enabled: true });
    expect(testMock.state.insertCalls).toHaveLength(0);

    // 3. Duplicate Idempotency-Key -> 200 duplicate without crediting or inserting
    const dupMock = createMockDb({ selectResults: [[{ id: 'fad_existing_1' }]] });
    getDbMock.mockReturnValue(dupMock.db as never);
    const dupRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-dup-1',
      body: { id: 'msg-dup-1', amount: 999_000, unit: 'rial', is_deposit: true },
    });
    expect(dupRes).toMatchObject({ statusCode: 200, outcome: 'duplicate' });
    expect(dupMock.state.insertCalls).toHaveLength(0);

    // 4a. Withdrawal SMS (is_deposit: false) -> 200 ignored with ZERO DB insert (no rawBody PII stored!)
    const ignMock = createMockDb();
    getDbMock.mockReturnValue(ignMock.db as never);
    const ignRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-withdraw-1',
      body: {
        id: 'msg-withdraw-1',
        amount: 500_000,
        unit: 'rial',
        is_deposit: false,
        body: 'برداشت ۵۰۰,۰۰۰ ریال مانده ۱۲۰,۰۰۰,۰۰۰ ریال',
      },
    });
    expect(ignRes).toMatchObject({ statusCode: 200, outcome: 'ignored', reason: 'not_deposit' });
    expect(ignRes.deposit).toBeUndefined();
    expect(ignMock.state.insertCalls).toHaveLength(0);
    expect(ignMock.state.transactionCount).toBe(0);

    // 4b. Non-rial unit / non-positive amount -> 200 ignored with ZERO DB insert
    const nonRialRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-usd-1',
      body: { id: 'msg-usd-1', amount: 50_000, unit: 'toman', is_deposit: true, body: 'PII' },
    });
    expect(nonRialRes).toMatchObject({
      statusCode: 200,
      outcome: 'ignored',
      reason: 'unsupported_unit:toman',
    });
    expect(ignMock.state.insertCalls).toHaveLength(0);

    const zeroAmtRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-zero-1',
      body: { id: 'msg-zero-1', amount: 0, unit: 'rial', is_deposit: true, body: 'PII' },
    });
    expect(zeroAmtRes).toMatchObject({
      statusCode: 200,
      outcome: 'ignored',
      reason: 'non_positive_amount',
    });
    expect(ignMock.state.insertCalls).toHaveLength(0);

    // 5a. Odd Rial with NO matching ForApp order (e.g. bank interest 184,637 Rial) -> 200 ignored with ZERO DB insert
    const unrelatedOddRialMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // concurrent idempotency re-check
        [], // recent orders
      ],
    });
    getDbMock.mockReturnValue(unrelatedOddRialMock.db as never);
    const unrelatedOddRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-odd-interest',
      body: {
        id: 'msg-odd-interest',
        amount: 184_637,
        unit: 'rial',
        is_deposit: true,
        body: 'سود سپرده ۱۸۴,۶۳۷ ریال',
      },
      now,
    });
    expect(unrelatedOddRes).toMatchObject({
      statusCode: 200,
      outcome: 'ignored',
      reason: 'unrelated_odd_rial',
    });
    expect(unrelatedOddRes.deposit).toBeUndefined();
    expect(unrelatedOddRialMock.state.insertCalls).toHaveLength(0);

    // 5b. Odd Rial (amountToman === null) near active ForApp order (NOT exact 10x Rial mistake) -> ignored with ZERO DB insert!
    const oddRialMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // concurrent idempotency re-check
        [
          {
            id: 'po_active_1',
            telegramId: 55555,
            provider: 'forapp_card',
            status: 'pending',
            requestedAmount: 100_000,
            payableAmount: 100_012,
            payableAmountRial: 1_000_120,
            cardNumber: '6037997900000001',
            bankName: 'بانک ملی',
            createdAt: new Date('2026-11-24T07:00:00Z'),
            expiresAt: new Date('2026-11-24T07:20:00Z'),
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(oddRialMock.db as never);
    const oddRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-odd-1',
      body: {
        id: 'msg-odd-1',
        amount: 1_000_123,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملی',
      },
      now,
    });
    expect(oddRes).toMatchObject({ statusCode: 200, outcome: 'ignored' });
    expect(oddRialMock.state.insertCalls).toHaveLength(0);
  });

  it('atomically matches unexpired ForApp order with FOR UPDATE and credits wallet', async () => {
    const { apiKey } = await service.rotateForAppApiKey();
    settings.forapp_enabled = 'true';
    const now = new Date('2026-11-22T20:00:00Z');
    const pendingOrder = {
      id: 'po_match_1',
      telegramId: 55555,
      provider: 'forapp_card',
      status: 'pending',
      requestedAmount: 100_000,
      payableAmount: 100_321,
      payableAmountRial: 1_003_210,
      cardId: 'card_1',
      bankName: 'ملی',
      expiresAt: new Date('2026-11-22T20:20:00Z'),
      createdAt: new Date('2026-11-22T19:55:00Z'),
    };

    const mock = createMockDb({
      selectResults: [
        [], // idempotency check
        [pendingOrder], // FOR UPDATE order match
        [{ telegramId: 55555, balance: 20_000 }], // FOR UPDATE user balance
        [], // idempotency check in wallet_transactions
      ],
      returningResults: [
        [{ id: 'fad_match_1', amountRial: 1_003_210, amountToman: 100_321, status: 'unmatched' }], // insert deposit
        [{ balance: 120_321 }], // update user balance
        [{ ...pendingOrder, status: 'completed', creditedAmount: 100_321 }], // complete order
        [{ id: 'fad_match_1', status: 'matched', matchedOrderId: 'po_match_1' }], // update deposit
      ],
    });
    getDbMock.mockReturnValue(mock.db as never);

    const res = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-unique-100321',
      body: {
        id: 'sms-unique-100321',
        amount: 1_003_210,
        unit: 'rial',
        is_deposit: true,
        bank: 'ملی',
      },
      now,
    });

    expect(res.statusCode).toBe(200);
    expect(res.outcome).toBe('matched');
    expect(res.creditedAmount).toBe(100_321);
    expect(res.balanceAfter).toBe(120_321);
    expect(mock.state.selectCalls[1]?.lock).toBe('update');
    expect(walletService.invalidateUserCache).toHaveBeenCalledWith(55555);
  });

  it('ignores personal/round deposits without DB writes while flagging strictly-correlated expired orders and completing them on manualMatch', async () => {
    const { apiKey } = await service.rotateForAppApiKey();
    settings.forapp_enabled = 'true';
    const now = new Date('2026-11-24T07:06:13Z');

    // 1. Personal round 2,000,000 Toman (20,000,000 Rial) BluBank deposit -> ignored with ZERO DB insert!
    const roundMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // active pending order
        [], // concurrent idempotency re-check
        [], // recent orders
      ],
    });
    getDbMock.mockReturnValue(roundMock.db as never);

    const roundRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-round-blu-2m',
      body: {
        id: 'sms-round-blu-2m',
        amount: 20_000_000,
        unit: 'rial',
        is_deposit: true,
        bank: 'بلوبانک',
        sender: '+989999987641',
        body: 'واریز ۲,۰۰۰,۰۰۰ تومان از حسین',
      },
      now,
    });
    expect(roundRes.outcome).toBe('ignored');
    expect(roundRes.reason).toBe('round_amount');
    expect(roundRes.deposit).toBeUndefined();
    expect(roundMock.state.insertCalls).toHaveLength(0);

    // 2. Unrelated deposit ending in 0 (850,450 Toman refund) with no correlated ForApp order -> ignored with ZERO DB insert!
    const unrelatedMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // no active pending match
        [], // concurrent idempotency re-check
        [], // no recent uncompleted ForApp orders
      ],
    });
    getDbMock.mockReturnValue(unrelatedMock.db as never);

    const unrelatedRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-unrelated-refund',
      body: { id: 'sms-unrelated-refund', amount: 8_504_500, unit: 'rial', is_deposit: true },
      now,
    });
    expect(unrelatedRes.outcome).toBe('ignored');
    expect(unrelatedRes.reason).toBe('round_amount');
    expect(unrelatedMock.state.insertCalls).toHaveLength(0);

    // 3. Late payment matching a recently expired ForApp order (50,532 Toman) with compatible bank -> unmatched + relatedOrder!
    const expiredOrder = {
      id: 'po_exp_50532',
      telegramId: 77777,
      provider: 'forapp_card',
      status: 'expired',
      requestedAmount: 50_000,
      payableAmount: 50_532,
      payableAmountRial: 505_320,
      cardId: 'card_melli',
      cardNumber: '6037997900000001',
      bankName: 'بانک ملی',
      metadata: JSON.stringify({ telegramMessageIds: [901, 902] }),
      createdAt: new Date('2026-11-24T06:20:00Z'),
      expiresAt: new Date('2026-11-24T06:40:00Z'),
    };
    const unmatchedMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // no unexpired pending order
        [], // concurrent idempotency re-check
        [expiredOrder], // recent uncompleted ForApp orders
      ],
      returningResults: [
        [
          {
            id: 'fad_u1',
            amountRial: 505_320,
            amountToman: 50_532,
            status: 'unmatched',
            note: 'late_or_cancelled_order:po_exp_50532',
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(unmatchedMock.db as never);

    const unmatchedRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-expired-order',
      body: {
        id: 'sms-expired-order',
        amount: 505_320,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملی',
      },
      now,
    });
    expect(unmatchedRes.outcome).toBe('unmatched');
    expect(unmatchedRes.relatedOrder?.id).toBe('po_exp_50532');
    expect(unmatchedRes.relatedOrder?.telegramId).toBe(77777);

    // 4. Admin manually matches the unmatched deposit -> completes order, records daily card usage, supersedes pending receipt, returns invoice metadata
    const recordUsageSpy = vi.spyOn(paymentService, 'recordCardDailyUsage');
    const manualMock = createMockDb({
      selectResults: [
        [
          {
            id: 'fad_u1',
            amountRial: 505_320,
            amountToman: 50_532,
            status: 'unmatched',
            bank: 'بانک ملی',
            matchedOrderId: null,
            note: 'late_or_cancelled_order:po_exp_50532',
          },
        ],
        [{ id: 'rec_pend_1', telegramId: 77777, status: 'pending' }], // linked topup_receipts FOR UPDATE
        [expiredOrder], // linked payment_orders FOR UPDATE
        [{ telegramId: 77777, balance: 10_000 }], // user FOR UPDATE
        [], // no prior wallet tx
      ],
      returningResults: [
        [{ balance: 60_532 }], // user balance update
        [{ ...expiredOrder, status: 'completed', creditedAmount: 50_532 }], // order completed
        [{ id: 'rec_pend_1' }], // superseded pending receipt
        [
          {
            id: 'fad_u1',
            status: 'manual_matched',
            matchedOrderId: 'po_exp_50532',
            matchedTelegramId: 77777,
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(manualMock.db as never);

    const matched = await service.manualMatchForAppDeposit({
      depositId: 'fad_u1',
      targetTelegramId: 77777,
      adminId: 12345,
    });
    expect(matched.creditedAmount).toBe(50_532);
    expect(matched.balanceAfter).toBe(60_532);
    expect(matched.userId).toBe(77777);
    expect(matched.relatedOrderId).toBe('po_exp_50532');
    expect(matched.relatedOrder?.status).toBe('completed');
    expect(matched.invoiceMessageIds).toEqual([901, 902]);
    expect(matched.invoiceMessageId).toBe(902);
    expect(matched.supersededReceiptIds).toEqual(['rec_pend_1']);
    expect(walletService.invalidateUserCache).toHaveBeenCalledWith(77777);
    expect(recordUsageSpy).toHaveBeenCalledWith('card_melli', 50_532, expect.any(Date));
  });

  it('resolves NOWPayments USD rate (manual, auto, fallback) and creates invoice', async () => {
    await service.updateNowPaymentsConfig({
      enabled: true,
      apiKey: 'np_test_key_abcdefgh',
      ipnSecret: 'np_ipn_secret_12345678',
      rateMode: 'auto',
      manualUsdRateToman: 80_000,
      cashbackPercent: 5,
    });

    // Auto live rate succeeds
    exchangeRateClient.fetchUsdTomanRate.mockResolvedValueOnce({
      rateToman: 90_000,
      provider: 'nobitex',
      fetchedAt: new Date(),
    });
    const autoRate = await service.resolveUsdToTomanRate();
    expect(autoRate).toMatchObject({ rateToman: 90_000, source: 'auto' });

    // Auto fails -> falls back safely to manualUsdRateToman (80,000)
    exchangeRateClient.fetchUsdTomanRate.mockResolvedValueOnce(null);
    nowPaymentsClient.createInvoice.mockResolvedValueOnce({
      id: 'inv_999',
      invoiceUrl: 'https://nowpayments.io/payment/?iid=inv_999',
      orderId: 'po_np_1',
      priceAmount: 10,
      priceCurrency: 'usd',
    });

    const mock = createMockDb({
      returningResults: [
        [
          {
            id: 'po_np_1',
            telegramId: 55555,
            provider: 'nowpayments',
            status: 'pending',
            requestedAmount: 800_000,
            payableAmount: 800_000,
            cashbackAmount: 0,
            externalId: 'inv_999',
            paymentUrl: 'https://nowpayments.io/payment/?iid=inv_999',
            fiatAmountUsd: '10.00',
            exchangeRateTomanPerUsd: 80_000,
            expiresAt: new Date(Date.now() + 3600_000),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(mock.db as never);

    const order = await service.createNowPaymentsOrder({
      telegramId: 55555,
      amountToman: 800_000,
    });
    expect(order.externalId).toBe('inv_999');
    expect(nowPaymentsClient.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        priceAmount: 10,
        priceCurrency: 'usd',
        ipnCallbackUrl: 'https://bot.example.com/api/webhooks/nowpayments',
      })
    );

    // Below min amount throws AutomatedPaymentError
    await expect(
      service.createNowPaymentsOrder({ telegramId: 55555, amountToman: 5_000 })
    ).rejects.toBeInstanceOf(AutomatedPaymentError);
  });

  it('enforces NOWPayments HMAC-SHA512 signature, double-check API verification, cashback, and idempotency', async () => {
    const ipnSecret = 'np_ipn_secret_super_secure_999';
    await service.updateNowPaymentsConfig({
      enabled: true,
      apiKey: 'np_api_key_super_secure_999',
      ipnSecret,
      cashbackPercent: 10,
    });

    const ipnPayload = {
      payment_id: 555666777,
      invoice_id: 'inv_999',
      order_id: 'po_np_1',
      payment_status: 'finished',
      pay_currency: 'usdttrc20',
      pay_amount: 10,
      actually_paid: 10,
    };

    // 1. Invalid signature -> 401, never calls NOWPayments GET /v1/payment
    const badSigRes = await service.processNowPaymentsIpn({
      payload: ipnPayload,
      signatureHeader: '0000000000000000',
    });
    expect(badSigRes).toEqual({ statusCode: 401, outcome: 'invalid_signature' });
    expect(nowPaymentsClient.getPaymentStatus).not.toHaveBeenCalled();

    const validSig = computeNowPaymentsSignature(ipnPayload, ipnSecret);

    // 2. Spoofed IPN says finished, but double-check API returns confirming -> NO wallet credit!
    nowPaymentsClient.getPaymentStatus.mockResolvedValueOnce({
      paymentId: '555666777',
      invoiceId: 'inv_999',
      orderId: 'po_np_1',
      paymentStatus: 'confirming',
      payCurrency: 'usdttrc20',
      payAmount: '10',
      actuallyPaid: '10',
    });
    const pendingOrder = {
      id: 'po_np_1',
      telegramId: 55555,
      provider: 'nowpayments',
      status: 'pending',
      requestedAmount: 800_000,
      payableAmount: 800_000,
      fiatAmountUsd: '10.00',
      externalId: 'inv_999',
      cashbackAmount: 0,
      metadata: JSON.stringify({ cashbackPercent: 10 }),
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const confirmingMock = createMockDb({
      selectResults: [
        [pendingOrder], // findOrder
        [], // linked topup_receipts FOR UPDATE
        [pendingOrder], // payment_orders FOR UPDATE
      ],
      returningResults: [[{ ...pendingOrder, status: 'confirming' }]],
    });
    getDbMock.mockReturnValue(confirmingMock.db as never);

    const confirmingRes = await service.processNowPaymentsIpn({
      payload: ipnPayload,
      signatureHeader: validSig,
    });
    expect(confirmingRes.outcome).toBe('in_progress');
    expect(confirmingRes.creditedAmount).toBeUndefined();

    // 3. Verified finished via double-check -> atomic wallet credit (800,000) + 10% cashback (80,000)
    nowPaymentsClient.getPaymentStatus.mockResolvedValueOnce({
      paymentId: '555666777',
      invoiceId: 'inv_999',
      orderId: 'po_np_1',
      paymentStatus: 'finished',
      priceCurrency: 'usd',
      priceAmount: 10,
      payCurrency: 'usdttrc20',
      payAmount: '10',
      actuallyPaid: '10',
    });
    const finishedMock = createMockDb({
      selectResults: [
        [pendingOrder], // findOrder
        [], // linked topup_receipts FOR UPDATE
        [pendingOrder], // payment_orders FOR UPDATE
        [{ telegramId: 55555, balance: 50_000 }], // user FOR UPDATE
        [], // wallet_transactions reference check
      ],
      returningResults: [
        [{ id: 'tx_cb_1' }], // cashback insert returning
        [{ balance: 930_000 }], // 50k + 800k + 80k cashback
        [
          {
            ...pendingOrder,
            status: 'completed',
            creditedAmount: 800_000,
            cashbackAmount: 80_000,
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(finishedMock.db as never);

    const finishedRes = await service.processNowPaymentsIpn({
      payload: ipnPayload,
      signatureHeader: validSig,
    });
    expect(finishedRes.statusCode).toBe(200);
    expect(finishedRes.outcome).toBe('completed');
    expect(finishedRes.creditedAmount).toBe(800_000);
    expect(finishedRes.cashbackAmount).toBe(80_000);
    expect(finishedRes.balanceAfter).toBe(930_000);
    expect(finishedRes.newlyCompleted).toBe(true);

    // 4. Duplicate IPN on already completed order -> idempotent already_completed (no second credit)
    nowPaymentsClient.getPaymentStatus.mockResolvedValueOnce({
      paymentId: '555666777',
      invoiceId: 'inv_999',
      orderId: 'po_np_1',
      paymentStatus: 'finished',
      priceCurrency: 'usd',
      priceAmount: 10,
      payAmount: '10',
      actuallyPaid: '10',
    });
    const completedOrder = {
      ...pendingOrder,
      status: 'completed',
      creditedAmount: 800_000,
      cashbackAmount: 80_000,
    };
    const replayMock = createMockDb({
      selectResults: [[completedOrder], [], [completedOrder]],
    });
    getDbMock.mockReturnValue(replayMock.db as never);
    const replayRes = await service.processNowPaymentsIpn({
      payload: ipnPayload,
      signatureHeader: validSig,
    });
    expect(replayRes.outcome).toBe('already_completed');
    expect(replayRes.newlyCompleted).toBe(false);
    expect(replayMock.state.insertCalls).toHaveLength(0);

    // 5. partially_paid -> updates status & audit log without crediting
    nowPaymentsClient.getPaymentStatus.mockResolvedValueOnce({
      paymentId: '555666777',
      invoiceId: 'inv_999',
      orderId: 'po_np_1',
      paymentStatus: 'partially_paid',
      priceCurrency: 'usd',
      priceAmount: 10,
      payCurrency: 'usdttrc20',
      payAmount: '10',
      actuallyPaid: '6.5',
    });
    const partialMock = createMockDb({
      selectResults: [[pendingOrder], [], [pendingOrder]],
      returningResults: [[{ ...pendingOrder, status: 'partially_paid' }]],
    });
    getDbMock.mockReturnValue(partialMock.db as never);
    const partialRes = await service.processNowPaymentsIpn({
      payload: ipnPayload,
      signatureHeader: validSig,
    });
    expect(partialRes.outcome).toBe('partially_paid');
    expect(partialRes.creditedAmount).toBeUndefined();
  });

  it('retries ForApp unique amount allocation inside transaction with savepoints on 23505 collision and enforces bank/card checks (C2 regression)', async () => {
    const { apiKey } = await service.rotateForAppApiKey();
    settings.forapp_enabled = 'true';

    // 1. Canonical bank matching & Blu Bank <-> Saman compatibility
    expect(FORAPP_AMOUNT_COOLDOWN_MINUTES).toBe(45);
    expect(canonicalizeIranianBankId('بانک ملی ایران')).toBe('melli');
    expect(canonicalizeIranianBankId('بلوبانک (سامان)')).toBe('saman');
    expect(areIranianBanksCompatible('بلوبانک', 'بانک سامان', '6219861912345678')).toBe(true);
    expect(areIranianBanksCompatible('بانک ملت', 'بانک ملی', '6037997900000001')).toBe(false);
    expect(areIranianBanksCompatible(null, 'بانک ملی', '6037997900000001')).toBe(true);
    expect(isForAppCardCompatible({ card_last4: '0001' }, '6037997900000001')).toBe(true);
    expect(isForAppCardCompatible({ card_last4: '9999' }, '6037997900000001')).toBe(false);
    expect(isForAppCardCompatible({ card_number: '6037997900009999' }, '6037997900000001')).toBe(
      false
    );

    // 2. Transactional savepoint retry on PostgreSQL 23505 unique collision
    let insertAttempt = 0;
    const retryMock = createMockDb({
      selectResults: [
        [], // getTodayCardUsageMap receipts
        [], // getTodayCardUsageMap orders
        [], // getTodayCardUsageMap manual_matched deposits
        [{ telegramId: 55555 }], // users FOR UPDATE lock
        [], // attempt 1 receipts
        [], // attempt 1 orders
        [], // attempt 2 receipts
        [], // attempt 2 orders
      ],
      returningResults: [
        [], // pre-cap expireStaleOrders
        [], // in-tx expireStaleOrders
        [], // cancelPendingForAppOrdersForUser
        [
          {
            id: 'po_retry_ok',
            telegramId: 55555,
            provider: 'forapp_card',
            status: 'pending',
            requestedAmount: 100_000,
            payableAmount: 100_321,
            payableAmountRial: 1_003_210,
            cashbackAmount: 0,
            cardId: 'legacy_default',
            cardNumber: '6037997900000001',
            cardHolder: 'Ali Test',
            bankName: 'بانک ملی',
            expiresAt: new Date(Date.now() + 20 * 60_000),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      ],
      insertError: () => {
        insertAttempt += 1;
        if (insertAttempt === 1) {
          return pgUniqueViolationError('payment_orders_forapp_pending_payable_unique');
        }
        return undefined;
      },
    });
    getDbMock.mockReturnValue(retryMock.db as never);

    const created = await service.createForAppOrder({
      telegramId: 55555,
      requestedAmount: 100_000,
      locale: 'fa',
    });
    expect(created.id).toBe('po_retry_ok');
    expect(retryMock.state.executeCalls).toContain('SAVEPOINT sp_forapp_order_insert_0');
    expect(retryMock.state.executeCalls).toContain(
      'ROLLBACK TO SAVEPOINT sp_forapp_order_insert_0'
    );
    expect(retryMock.state.executeCalls).toContain('SAVEPOINT sp_forapp_order_insert_1');
    expect(retryMock.state.executeCalls).toContain('RELEASE SAVEPOINT sp_forapp_order_insert_1');
    expect(retryMock.state.insertCalls).toHaveLength(2);
    expect(
      (retryMock.state.insertCalls[0]?.values as Record<string, unknown>).payableAmount
    ).not.toBe((retryMock.state.insertCalls[1]?.values as Record<string, unknown>).payableAmount);

    // 3. Bank mismatch in ForApp webhook holds deposit as unmatched without crediting wallet
    const melliOrder = {
      id: 'po_melli_1',
      telegramId: 55555,
      provider: 'forapp_card',
      status: 'pending',
      requestedAmount: 100_000,
      payableAmount: 100_123,
      payableAmountRial: 1_001_230,
      cardNumber: '6037997900000001',
      bankName: 'بانک ملی',
      expiresAt: new Date(Date.now() + 600_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const bankMismatchMock = createMockDb({
      selectResults: [[], [melliOrder]],
      returningResults: [
        [
          {
            id: 'fad_mismatch_1',
            status: 'unmatched',
            amountRial: 1_001_230,
            amountToman: 100_123,
            note: 'bank_mismatch:po_melli_1',
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(bankMismatchMock.db as never);

    const mismatchRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-bank-mismatch-1',
      body: {
        id: 'msg-bank-mismatch-1',
        amount: 1_001_230,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملت',
      },
    });
    expect(mismatchRes.statusCode).toBe(200);
    expect(mismatchRes.outcome).toBe('unmatched');
    expect(mismatchRes.relatedOrder?.id).toBe('po_melli_1');
    expect(mismatchRes.deposit?.note).toBe('bank_mismatch:po_melli_1');
    expect(walletService.invalidateUserCache).not.toHaveBeenCalled();

    // 4. Card last-4 mismatch also holds deposit as unmatched
    const cardMismatchMock = createMockDb({
      selectResults: [[], [melliOrder]],
      returningResults: [
        [
          {
            id: 'fad_card_1',
            status: 'unmatched',
            amountRial: 1_001_230,
            amountToman: 100_123,
            note: 'card_mismatch:po_melli_1',
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(cardMismatchMock.db as never);
    const cardMismatchRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'msg-card-mismatch-1',
      body: {
        id: 'msg-card-mismatch-1',
        amount: 1_001_230,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملی',
        card_last4: '9999',
      },
    });
    expect(cardMismatchRes.outcome).toBe('unmatched');
    expect(cardMismatchRes.deposit?.note).toBe('card_mismatch:po_melli_1');
  });

  it('enforces strict bank/card correlation, removes fuzzy ±2,000 match on cancelled/expired orders, and guards manualMatchDeposit', async () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const expiredMelliOrder = {
      id: 'po_exp_melli',
      telegramId: 88888,
      provider: 'forapp_card',
      status: 'expired',
      requestedAmount: 50_000,
      payableAmount: 50_532,
      payableAmountRial: 505_320,
      cashbackAmount: 0,
      cardId: 'card_melli',
      cardNumber: '6037997900000001',
      cardHolder: 'Ali',
      bankName: 'بانک ملی',
      externalId: null,
      externalPaymentId: null,
      paymentUrl: null,
      fiatAmountUsd: null,
      exchangeRateTomanPerUsd: null,
      payCurrency: null,
      payAmount: null,
      actuallyPaid: null,
      providerStatus: null,
      walletTransactionId: null,
      creditedAmount: null,
      metadata: null,
      createdAt: new Date('2026-12-01T11:30:00Z'),
      expiresAt: new Date('2026-12-01T11:50:00Z'),
      completedAt: null,
      updatedAt: new Date('2026-12-01T11:50:00Z'),
    };
    const activeMelliOrder = {
      ...expiredMelliOrder,
      id: 'po_active_melli',
      status: 'pending',
      expiresAt: new Date('2026-12-01T12:15:00Z'),
    };

    // 1. Fuzzy ±2,000 Toman near an EXPIRED order MUST return null (removed!)
    expect(
      correlateUnmatchedForAppDeposit({
        amountRial: 506_030,
        amountToman: 50_603,
        now,
        recentOrders: [expiredMelliOrder],
        bank: 'بانک ملی',
        payload: { card_last4: '0001' },
      })
    ).toBeNull();

    // 2. Exact payableAmount on expired order with WRONG bank or WRONG card MUST return null
    expect(
      correlateUnmatchedForAppDeposit({
        amountRial: 505_320,
        amountToman: 50_532,
        now,
        recentOrders: [expiredMelliOrder],
        bank: 'بانک ملت',
      })
    ).toBeNull();
    expect(
      correlateUnmatchedForAppDeposit({
        amountRial: 505_320,
        amountToman: 50_532,
        now,
        recentOrders: [expiredMelliOrder],
        bank: 'بانک ملی',
        payload: { card_last4: '9999' },
      })
    ).toBeNull();

    // 3. Exact payableAmount OR exact requestedAmount with compatible bank & card correlates cleanly
    expect(
      correlateUnmatchedForAppDeposit({
        amountRial: 505_320,
        amountToman: 50_532,
        now,
        recentOrders: [expiredMelliOrder],
        bank: 'بانک ملی',
        payload: { card_last4: '0001' },
      })
    ).toMatchObject({ reason: 'late_or_cancelled_order', order: { id: 'po_exp_melli' } });
    expect(
      correlateUnmatchedForAppDeposit({
        amountRial: 500_000,
        amountToman: 50_000,
        now,
        recentOrders: [expiredMelliOrder],
        bank: 'بانک ملی',
        payload: { card_last4: '0001' },
      })
    ).toMatchObject({ reason: 'exact_requested_amount', order: { id: 'po_exp_melli' } });

    // 4. Non-round typo near an ACTIVE unexpired pending order with compatible bank/card still correlates
    expect(
      correlateUnmatchedForAppDeposit({
        amountRial: 505_330,
        amountToman: 50_533,
        now,
        recentOrders: [activeMelliOrder],
        bank: 'بانک ملی',
        payload: { card_last4: '0001' },
      })
    ).toMatchObject({ reason: 'near_forapp_order', order: { id: 'po_active_melli' } });

    // 5. manualMatchDeposit rejects deposits with status === 'ignored'
    const ignoredDepositMock = createMockDb({
      selectResults: [
        [{ id: 'fad_ign_1', status: 'ignored', amountRial: 500_000, amountToman: 50_000 }],
      ],
    });
    getDbMock.mockReturnValue(ignoredDepositMock.db as never);
    await expect(
      service.manualMatchForAppDeposit({
        depositId: 'fad_ign_1',
        targetTelegramId: 88888,
        adminId: 1,
      })
    ).rejects.toMatchObject({ code: 'DEPOSIT_NOT_UNMATCHED' });

    // 6. manualMatchDeposit rejects Race B when linked manual receipt is already approved
    const approvedReceiptRaceMock = createMockDb({
      selectResults: [
        [
          {
            id: 'fad_race_b',
            status: 'unmatched',
            amountRial: 505_320,
            amountToman: 50_532,
            note: 'late_or_cancelled_order:po_exp_melli',
          },
        ],
        [{ id: 'rec_approved_1', telegramId: 88888, status: 'approved' }], // topup_receipts FOR UPDATE
        [expiredMelliOrder], // payment_orders FOR UPDATE
      ],
    });
    getDbMock.mockReturnValue(approvedReceiptRaceMock.db as never);
    await expect(
      service.manualMatchForAppDeposit({
        depositId: 'fad_race_b',
        targetTelegramId: 88888,
        adminId: 1,
      })
    ).rejects.toMatchObject({ code: 'RECEIPT_ALREADY_APPROVED' });

    // 7. manualMatchDeposit rejects when related payment_order is already completed
    const completedOrderRaceMock = createMockDb({
      selectResults: [
        [
          {
            id: 'fad_race_b2',
            status: 'unmatched',
            amountRial: 505_320,
            amountToman: 50_532,
            note: 'late_or_cancelled_order:po_exp_melli',
          },
        ],
        [], // no linked receipts
        [{ ...expiredMelliOrder, status: 'completed' }], // payment_orders FOR UPDATE
      ],
    });
    getDbMock.mockReturnValue(completedOrderRaceMock.db as never);
    await expect(
      service.manualMatchForAppDeposit({
        depositId: 'fad_race_b2',
        targetTelegramId: 88888,
        adminId: 1,
      })
    ).rejects.toMatchObject({ code: 'ORDER_ALREADY_COMPLETED' });
  });

  it('requires ipnSecret and webhookUrl in NowPaymentsProcessor.isEnabled and suppresses duplicate partially_paid IPN spam', async () => {
    // 1. Missing ipnSecret -> disabled even when apiKey & webhookUrl exist
    await service.updateNowPaymentsConfig({
      enabled: true,
      apiKey: 'np_api_key_valid_123456',
      ipnSecret: null,
    });
    expect(service.isNowPaymentsEnabled()).toBe(false);

    // 2. Adding ipnSecret with webapp_url set -> enabled
    const ipnSecret = 'np_ipn_secret_valid_123456';
    await service.updateNowPaymentsConfig({ ipnSecret });
    expect(service.isNowPaymentsEnabled()).toBe(true);

    // 3. Clearing webapp_url (so getWebhookUrl() returns null) -> disabled!
    settings.webapp_url = '';
    expect(service.isNowPaymentsEnabled()).toBe(false);
    settings.webapp_url = 'https://bot.example.com';
    expect(service.isNowPaymentsEnabled()).toBe(true);

    // 4. resolveForwardNowPaymentsStatus suppresses duplicate partially_paid when actuallyPaid did not increase
    expect(resolveForwardNowPaymentsStatus('partially_paid', 'partially_paid')).toBeNull();
    expect(
      resolveForwardNowPaymentsStatus('partially_paid', 'partially_paid', {
        previousActuallyPaid: '6.5',
        nextActuallyPaid: '6.5',
      })
    ).toBeNull();
    expect(
      resolveForwardNowPaymentsStatus('partially_paid', 'partially_paid', {
        previousActuallyPaid: '6.5',
        nextActuallyPaid: '5.0',
      })
    ).toBeNull();
    expect(
      resolveForwardNowPaymentsStatus('partially_paid', 'partially_paid', {
        previousActuallyPaid: '6.5',
        nextActuallyPaid: '8.25',
      })
    ).toBe('partially_paid');

    // 5. Duplicate partially_paid IPN on already partially_paid order produces NO audit log spam and returns outcome 'in_progress'
    const ipnPayload = {
      payment_id: 888999000,
      invoice_id: 'inv_dup_pp',
      order_id: 'po_np_pp',
      payment_status: 'partially_paid',
      pay_currency: 'usdttrc20',
      pay_amount: 10,
      actually_paid: 6.5,
    };
    const validSig = computeNowPaymentsSignature(ipnPayload, ipnSecret);
    nowPaymentsClient.getPaymentStatus.mockResolvedValueOnce({
      paymentId: '888999000',
      invoiceId: 'inv_dup_pp',
      orderId: 'po_np_pp',
      paymentStatus: 'partially_paid',
      payCurrency: 'usdttrc20',
      payAmount: '10',
      actuallyPaid: '6.5',
    });
    const existingPartialOrder = {
      id: 'po_np_pp',
      telegramId: 55555,
      provider: 'nowpayments',
      status: 'partially_paid',
      requestedAmount: 800_000,
      payableAmount: 800_000,
      cashbackAmount: 0,
      actuallyPaid: '6.5',
      metadata: JSON.stringify({ sandbox: false }),
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const dupPartialMock = createMockDb({
      selectResults: [[existingPartialOrder], [], [existingPartialOrder]],
    });
    getDbMock.mockReturnValue(dupPartialMock.db as never);

    const dupPartialRes = await service.processNowPaymentsIpn({
      payload: ipnPayload,
      signatureHeader: validSig,
    });
    expect(dupPartialRes.outcome).toBe('in_progress');
    expect(dupPartialMock.state.updateCalls).toHaveLength(0);
    expect(dupPartialMock.state.insertCalls).toHaveLength(0);
  });

  it('correlates multiple ranked ForApp candidates while keeping external round transfers on cancelled/stale/superseded orders ignored', () => {
    const now = new Date('2026-12-13T12:00:00Z');
    const baseOrder = {
      provider: 'forapp_card',
      requestedAmount: 150_000,
      payableAmount: 150_208,
      payableAmountRial: 1_502_080,
      cashbackAmount: 0,
      cardId: 'card_melli',
      cardNumber: '6037997900000001',
      cardHolder: 'Ali',
      bankName: 'بانک ملی',
      externalId: null,
      externalPaymentId: null,
      paymentUrl: null,
      fiatAmountUsd: null,
      exchangeRateTomanPerUsd: null,
      payCurrency: null,
      payAmount: null,
      actuallyPaid: null,
      providerStatus: null,
      walletTransactionId: null,
      creditedAmount: null,
      metadata: null,
      completedAt: null,
      updatedAt: now,
    };

    // 1. Cancelled order & >30m expired order & superseded order MUST return [] for round 150,000 (external personal transfer stays ignored!)
    const cancelledOrder = {
      ...baseOrder,
      id: 'po_cancelled_round',
      telegramId: 1001,
      status: 'cancelled',
      createdAt: new Date('2026-12-13T11:55:00Z'),
      expiresAt: new Date('2026-12-13T12:15:00Z'),
    };
    const staleExpiredOrder = {
      ...baseOrder,
      id: 'po_stale_exp_round',
      telegramId: 1002,
      status: 'expired',
      createdAt: new Date('2026-12-13T11:00:00Z'),
      expiresAt: new Date('2026-12-13T11:20:00Z'), // 40m past expiry (> 30m grace)
    };
    const supersededOrder = {
      ...baseOrder,
      id: 'po_superseded_round',
      telegramId: 1003,
      status: 'pending',
      metadata: JSON.stringify({ supersededByReceiptId: 'rec_1' }),
      createdAt: new Date('2026-12-13T11:55:00Z'),
      expiresAt: new Date('2026-12-13T12:15:00Z'),
    };

    expect(
      correlateForAppDepositCandidates({
        amountRial: 1_500_000,
        amountToman: 150_000,
        now,
        recentOrders: [cancelledOrder, staleExpiredOrder, supersededOrder],
        bank: 'بانک ملی',
      })
    ).toEqual([]);

    // 1b. Exact unique payableAmount on a superseded order STILL correlates as late_or_cancelled_order (Race A/B safety)
    expect(
      correlateForAppDepositCandidates({
        amountRial: 1_502_080,
        amountToman: 150_208,
        now,
        recentOrders: [supersededOrder],
        bank: 'بانک ملی',
      })
    ).toMatchObject([{ reason: 'late_or_cancelled_order', order: { id: 'po_superseded_round' } }]);

    // 2. Active pending + recently expired (<30m grace) orders are returned ranked (active pending first)
    const recentExpiredOrder = {
      ...baseOrder,
      id: 'po_recent_exp_round',
      telegramId: 2001,
      status: 'expired',
      createdAt: new Date('2026-12-13T11:30:00Z'),
      expiresAt: new Date('2026-12-13T11:50:00Z'), // 10m past expiry (<= 30m grace)
    };
    const activeOrderA = {
      ...baseOrder,
      id: 'po_active_a',
      telegramId: 2002,
      status: 'pending',
      payableAmount: 150_208,
      payableAmountRial: 1_502_080,
      createdAt: new Date('2026-12-13T11:58:00Z'),
      expiresAt: new Date('2026-12-13T12:18:00Z'),
    };
    const activeOrderB = {
      ...baseOrder,
      id: 'po_active_b',
      telegramId: 2003,
      status: 'pending',
      payableAmount: 150_412,
      payableAmountRial: 1_504_120,
      createdAt: new Date('2026-12-13T11:56:00Z'),
      expiresAt: new Date('2026-12-13T12:16:00Z'),
    };

    const ranked = correlateForAppDepositCandidates({
      amountRial: 1_500_000,
      amountToman: 150_000,
      now,
      recentOrders: [recentExpiredOrder, activeOrderB, activeOrderA],
      bank: 'بانک ملی',
    });
    expect(ranked.map((r) => r.order.id)).toEqual([
      'po_active_a',
      'po_active_b',
      'po_recent_exp_round',
    ]);
    expect(ranked.every((r) => r.reason === 'exact_requested_amount')).toBe(true);
  });

  it('supports opt-in forapp_auto_match_round_amount safely (OFF -> unmatched, ON single -> auto-credit, ON collision -> unmatched, external -> ignored)', async () => {
    const { apiKey } = await service.rotateForAppApiKey();
    settings.forapp_enabled = 'true';
    const now = new Date('2026-12-13T12:00:00Z');
    const activeOrder1 = {
      id: 'po_round_1',
      telegramId: 66001,
      provider: 'forapp_card',
      status: 'pending',
      requestedAmount: 150_000,
      payableAmount: 150_208,
      payableAmountRial: 1_502_080,
      cardId: 'card_melli',
      cardNumber: '6037997900000001',
      bankName: 'بانک ملی',
      metadata: null,
      createdAt: new Date('2026-12-13T11:58:00Z'),
      expiresAt: new Date('2026-12-13T12:18:00Z'),
    };
    const activeOrder2 = {
      ...activeOrder1,
      id: 'po_round_2',
      telegramId: 66002,
      payableAmount: 150_417,
      payableAmountRial: 1_504_170,
      createdAt: new Date('2026-12-13T11:57:00Z'),
    };

    // Case 1: Setting OFF (default) -> holds as unmatched with exact_requested_amount candidate, no credit
    settings.forapp_auto_match_round_amount = 'false';
    const offMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // active exact payable match
        [], // concurrent idempotency check
        [activeOrder1], // recent orders for correlation
        // post-commit enrichDepositsWithCandidates:
        [activeOrder1], // recentOrders for candidates
        [{ telegramId: 66001, firstName: 'Sara', lastName: null, username: 'sara_v' }], // users
        [], // linked receipts
      ],
      returningResults: [
        [
          {
            id: 'fad_round_off',
            amountRial: 1_500_000,
            amountToman: 150_000,
            status: 'unmatched',
            bank: 'بانک ملی',
            note: 'exact_requested_amount:po_round_1',
            createdAt: now,
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(offMock.db as never);
    const offRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-round-off-1',
      body: {
        id: 'sms-round-off-1',
        amount: 1_500_000,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملی',
      },
      now,
    });
    expect(offRes.outcome).toBe('unmatched');
    expect(offRes.correlationReason).toBe('exact_requested_amount');
    expect(offRes.candidates?.[0]?.telegramId).toBe(66001);
    expect(walletService.invalidateUserCache).not.toHaveBeenCalled();

    // Case 2: Setting ON + SINGLE unambiguous active pending order -> auto-credits exact deposited 150,000 Toman!
    settings.forapp_auto_match_round_amount = 'true';
    const onSingleMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // exact payable match
        [], // concurrent idempotency check
        [activeOrder1], // activeRoundMatches (exactly 1!)
        [], // linked topup_receipts FOR UPDATE
        [activeOrder1], // lockedRoundOrder FOR UPDATE
        [{ telegramId: 66001, balance: 25_000 }], // user FOR UPDATE
        [], // wallet_transactions reference check
      ],
      returningResults: [
        [{ id: 'fad_round_on', amountRial: 1_500_000, amountToman: 150_000, status: 'unmatched' }],
        [{ balance: 175_000 }], // 25k + 150k exact deposited
        [{ ...activeOrder1, status: 'completed', creditedAmount: 150_000 }],
        [
          {
            id: 'fad_round_on',
            status: 'matched',
            matchedOrderId: 'po_round_1',
            matchedTelegramId: 66001,
            note: 'auto_round_matched:po_round_1',
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(onSingleMock.db as never);
    const onSingleRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-round-on-single',
      body: {
        id: 'sms-round-on-single',
        amount: 1_500_000,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملی',
      },
      now,
    });
    expect(onSingleRes.outcome).toBe('matched');
    expect(onSingleRes.matchMode).toBe('auto_round_amount');
    expect(onSingleRes.creditedAmount).toBe(150_000);
    expect(onSingleRes.balanceAfter).toBe(175_000);
    expect(onSingleRes.deposit?.note).toBe('auto_round_matched:po_round_1');
    expect(walletService.invalidateUserCache).toHaveBeenCalledWith(66001);

    // Case 3: Setting ON + TWO active pending orders with same round 150,000 -> refuses auto-match, falls back to unmatched!
    walletService.invalidateUserCache.mockClear();
    const onCollisionMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // exact payable match
        [], // concurrent idempotency check
        [activeOrder1, activeOrder2], // activeRoundMatches.length === 2 -> ABORT auto-match!
        [activeOrder1, activeOrder2], // recentOrders for correlation
        // post-commit enrichDepositsWithCandidates:
        [activeOrder1, activeOrder2],
        [
          { telegramId: 66001, firstName: 'Sara', lastName: null, username: 'sara_v' },
          { telegramId: 66002, firstName: 'Reza', lastName: null, username: 'reza_m' },
        ],
        [],
      ],
      returningResults: [
        [
          {
            id: 'fad_round_coll',
            amountRial: 1_500_000,
            amountToman: 150_000,
            status: 'unmatched',
            bank: 'بانک ملی',
            note: 'exact_requested_amount:po_round_1',
            createdAt: now,
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(onCollisionMock.db as never);
    const onCollRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-round-collision',
      body: {
        id: 'sms-round-collision',
        amount: 1_500_000,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملی',
      },
      now,
    });
    expect(onCollRes.outcome).toBe('unmatched');
    expect(onCollRes.candidates).toHaveLength(2);
    expect(walletService.invalidateUserCache).not.toHaveBeenCalled();

    // Case 4: Setting ON + personal external round transfer (no active orders, only cancelled) -> IGNORED with ZERO DB writes!
    const externalMock = createMockDb({
      selectResults: [
        [], // idempotency check
        [], // exact payable match
        [], // concurrent idempotency check
        [], // activeRoundMatches (0 active orders)
        [{ ...activeOrder1, id: 'po_cancelled', status: 'cancelled' }], // recentOrders (cancelled only)
      ],
    });
    getDbMock.mockReturnValue(externalMock.db as never);
    const externalRes = await service.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'sms-external-personal',
      body: {
        id: 'sms-external-personal',
        amount: 1_500_000,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملی',
      },
      now,
    });
    expect(externalRes.outcome).toBe('ignored');
    expect(externalRes.reason).toBe('round_amount');
    expect(externalMock.state.insertCalls).toHaveLength(0);
  });

  it('validates NOWPayments API key in testConnection, keeps confirming/partially_paid active orders visible, and recovers missed IPNs via npPaymentId', async () => {
    await service.updateNowPaymentsConfig({
      enabled: true,
      apiKey: 'np_test_key_valid_999',
      ipnSecret: 'np_ipn_secret_valid_999',
      rateMode: 'auto',
      manualUsdRateToman: 80_000,
    });

    // 1. testConnection catches invalid API key even when public /v1/status is 200 OK
    nowPaymentsClient.getApiStatus.mockResolvedValueOnce({ ok: true, message: 'OK' });
    nowPaymentsClient.verifyApiKey.mockResolvedValueOnce({
      ok: false,
      status: 403,
      message: 'Invalid API key',
    });
    exchangeRateClient.fetchUsdTomanRate.mockResolvedValueOnce({
      rateToman: 92_000,
      provider: 'nobitex',
      fetchedAt: new Date(),
    });
    const invalidKeyTest = await service.testNowPaymentsConnection();
    expect(invalidKeyTest).toMatchObject({
      ok: false,
      apiReachable: true,
      apiKeyValid: false,
      ipnSecretConfigured: true,
      webhookConfigured: true,
      rateToman: 92_000,
      rateProvider: 'nobitex',
    });

    // 2. testConnection succeeds when both /v1/status and verifyApiKey pass
    nowPaymentsClient.getApiStatus.mockResolvedValueOnce({ ok: true, message: 'OK' });
    nowPaymentsClient.verifyApiKey.mockResolvedValueOnce({ ok: true });
    exchangeRateClient.fetchUsdTomanRate.mockResolvedValueOnce({
      rateToman: 92_500,
      provider: 'nobitex',
      fetchedAt: new Date(),
    });
    const healthyTest = await service.testNowPaymentsConnection();
    expect(healthyTest).toMatchObject({
      ok: true,
      apiReachable: true,
      apiKeyValid: true,
      rateToman: 92_500,
      rateProvider: 'nobitex',
    });

    // 3. getActivePendingOrderForUser keeps confirming order past expiresAt (within 24h grace) and partially_paid order
    const confirmingOrder = {
      id: 'po_np_confirming',
      telegramId: 55555,
      provider: 'nowpayments',
      status: 'confirming',
      requestedAmount: 800_000,
      payableAmount: 800_000,
      cashbackAmount: 0,
      expiresAt: new Date(Date.now() - 2 * 3600_000), // expired 2h ago, within 24h confirming grace
      createdAt: new Date(Date.now() - 3 * 3600_000),
      updatedAt: new Date(Date.now() - 10 * 60_000),
    };
    const activeMock = createMockDb({ selectResults: [[confirmingOrder]] });
    getDbMock.mockReturnValue(activeMock.db as never);
    const active = await service.getActivePendingOrderForUser(55555);
    expect(active?.id).toBe('po_np_confirming');

    // 4. checkOrderStatusForUser with npPaymentId recovers a missed-IPN finished payment
    const missedIpnOrder = {
      id: 'po_np_missed',
      telegramId: 55555,
      provider: 'nowpayments',
      status: 'pending',
      requestedAmount: 800_000,
      payableAmount: 800_000,
      fiatAmountUsd: '10.00',
      externalId: 'inv_missed_1',
      externalPaymentId: null,
      cashbackAmount: 0,
      metadata: JSON.stringify({ sandbox: false, cashbackPercent: 0 }),
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    nowPaymentsClient.getPaymentStatus.mockResolvedValueOnce({
      paymentId: '99887766',
      invoiceId: 'inv_missed_1',
      orderId: 'po_np_missed',
      paymentStatus: 'finished',
      priceCurrency: 'usd',
      priceAmount: 10,
      payCurrency: 'usdttrc20',
      payAmount: '10',
      actuallyPaid: '10',
    });
    const recoverMock = createMockDb({
      selectResults: [
        [missedIpnOrder], // getOrderByIdForUser
        [], // linked topup_receipts FOR UPDATE
        [missedIpnOrder], // payment_orders FOR UPDATE
        [{ telegramId: 55555, balance: 10_000 }], // user FOR UPDATE
        [], // wallet_transactions reference check
      ],
      returningResults: [
        [{ balance: 810_000 }],
        [
          {
            ...missedIpnOrder,
            status: 'completed',
            creditedAmount: 800_000,
            externalPaymentId: '99887766',
          },
        ],
      ],
    });
    getDbMock.mockReturnValue(recoverMock.db as never);
    const recovered = await service.checkOrderStatusForUser({
      orderId: 'po_np_missed',
      telegramId: 55555,
      npPaymentId: '99887766',
    });
    expect(recovered?.newlyCompleted).toBe(true);
    expect(recovered?.order.status).toBe('completed');
    expect(recovered?.balanceAfter).toBe(810_000);
    expect(nowPaymentsClient.getPaymentStatus).toHaveBeenCalledWith(
      '99887766',
      'np_test_key_valid_999',
      false
    );
  });
});
