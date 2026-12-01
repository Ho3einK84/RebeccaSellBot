import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '../../src/infra/db.js';
import { autoMigrate } from '../../src/infra/migrate.js';
import {
  auditLogs,
  forappDeposits,
  paymentOrders,
  topupReceipts,
  userConfigs,
  users,
  walletTransactions,
} from '../../src/infra/schema.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { PaymentService } from '../../src/domain/services/PaymentService.js';
import {
  AutomatedPaymentError,
  AutomatedPaymentService,
} from '../../src/domain/services/AutomatedPaymentService.js';
import {
  PaymentOrderAlreadyCompletedError,
  WalletService,
} from '../../src/domain/services/WalletService.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import type { ReferralService } from '../../src/domain/services/ReferralService.js';
import type { PromoService } from '../../src/domain/services/PromoService.js';
import {
  computeNowPaymentsSignature,
  type NowPaymentsClient,
} from '../../src/infra/NowPaymentsClient.js';
import {
  describeIntegration,
  registerIntegrationLifecycleHooks,
  seedIntegrationUser,
} from './_helpers/dbHarness.js';

function createIntegrationWalletService(ts: TranslationService): WalletService {
  return new WalletService(
    {} as unknown as RebeccaService,
    ts,
    {} as unknown as ReferralService,
    {} as unknown as PromoService
  );
}

describeIntegration('AutomatedPaymentService PostgreSQL Integration', () => {
  registerIntegrationLifecycleHooks();

  it('enforces ForApp idempotency, FOR UPDATE matching, expiry, and manual unmatched crediting against real Postgres', async () => {
    await seedIntegrationUser(50001, { balance: 10_000 });
    await seedIntegrationUser(50002, { balance: 0 });

    const ts = new TranslationService();
    await ts.ensureDefaultSettings();
    await ts.updateSettings({
      card_number: '6037997900000001',
      card_holder: 'Integration Holder',
      forapp_enabled: 'true',
      forapp_order_expiry_minutes: '20',
      webapp_url: 'https://bot.example.com',
    });

    const ps = new PaymentService(ts);
    const svc = new AutomatedPaymentService({
      translationService: ts,
      paymentService: ps,
      credentialSecret: 'integration_test_master_secret_key_32b!',
    });

    const { apiKey } = await svc.rotateForAppApiKey();
    const order = await svc.createForAppOrder({
      telegramId: 50001,
      requestedAmount: 100_000,
      locale: 'fa',
    });
    expect(order.payableAmountRial).toBe(order.payableAmount * 10);

    // Deliver exact matching SMS twice with same Idempotency-Key -> single credit
    const [first, second] = await Promise.all([
      svc.processForAppWebhook({
        apiKeyHeader: apiKey,
        idempotencyKeyHeader: 'forapp-idem-int-1',
        body: {
          id: 'forapp-idem-int-1',
          amount: order.payableAmountRial,
          unit: 'rial',
          is_deposit: true,
          bank: 'ملی',
        },
      }),
      svc.processForAppWebhook({
        apiKeyHeader: apiKey,
        idempotencyKeyHeader: 'forapp-idem-int-1',
        body: {
          id: 'forapp-idem-int-1',
          amount: order.payableAmountRial,
          unit: 'rial',
          is_deposit: true,
          bank: 'ملی',
        },
      }),
    ]);

    const outcomes = [first.outcome, second.outcome].sort();
    expect(outcomes).toEqual(['duplicate', 'matched']);

    const [userRow] = await getDb().select().from(users).where(eq(users.telegramId, 50001));
    expect(userRow?.balance).toBe(10_000 + order.payableAmount);

    // Personal round deposit (2,000,000 Toman = 20,000,000 Rial) -> ignored with ZERO DB insert (no rawBody PII stored!)
    const roundPersonal = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-round-personal-int',
      body: {
        id: 'forapp-round-personal-int',
        amount: 20_000_000,
        unit: 'rial',
        is_deposit: true,
        bank: 'بلوبانک',
        body: 'واریز شخصی ۲,۰۰۰,۰۰۰ تومان مانده محرمانه',
      },
    });
    expect(roundPersonal.outcome).toBe('ignored');
    expect(roundPersonal.reason).toBe('round_amount');
    expect(roundPersonal.deposit).toBeUndefined();
    expect(await svc.getForAppUnmatchedCount()).toBe(0);

    // Withdrawal SMS (is_deposit: false) -> ignored with ZERO DB insert!
    const withdrawalSms = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-withdraw-int',
      body: {
        id: 'forapp-withdraw-int',
        amount: 5_000_000,
        unit: 'rial',
        is_deposit: false,
        bank: 'ملی',
        body: 'برداشت ۵۰۰,۰۰۰ تومان مانده محرمانه',
      },
    });
    expect(withdrawalSms.outcome).toBe('ignored');
    expect(withdrawalSms.reason).toBe('not_deposit');
    expect(withdrawalSms.deposit).toBeUndefined();

    // Late deposit for a cancelled/expired ForApp order -> wrong bank ignored (zero DB insert),
    // compatible bank recorded as unmatched -> admin manually matches to user 50002 & completes order!
    const order2 = await svc.createForAppOrder({
      telegramId: 50002,
      requestedAmount: 25_000,
      locale: 'fa',
    });
    expect(order2.payableAmount % 10).not.toBe(0);
    await svc.attachTelegramMessageId(order2.id, 7771);
    await svc.cancelOrderForUser(order2.id, 50002);

    // Incompatible bank (Mellat vs Melli) -> ignored with ZERO DB insert!
    const wrongBankLate = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-unmatched-wrong-bank',
      body: {
        id: 'forapp-unmatched-wrong-bank',
        amount: order2.payableAmountRial,
        unit: 'rial',
        is_deposit: true,
        bank: 'ملت',
        body: 'Personal Mellat SMS PII',
      },
    });
    expect(wrongBankLate.outcome).toBe('ignored');
    expect(wrongBankLate.deposit).toBeUndefined();

    // Fuzzy ±2,000 Toman near cancelled order -> ignored with ZERO DB insert!
    const fuzzyCancelled = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-fuzzy-cancelled',
      body: {
        id: 'forapp-fuzzy-cancelled',
        amount: (order2.payableAmount + 12) * 10,
        unit: 'rial',
        is_deposit: true,
        bank: 'ملی',
      },
    });
    expect(fuzzyCancelled.outcome).toBe('ignored');
    expect(fuzzyCancelled.deposit).toBeUndefined();

    // Exact late deposit on compatible bank (Melli) -> unmatched -> manual match completes order & records daily usage
    const unmatched = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-unmatched-int-2',
      body: {
        id: 'forapp-unmatched-int-2',
        amount: order2.payableAmountRial,
        unit: 'rial',
        is_deposit: true,
        bank: 'ملی',
      },
    });
    expect(unmatched.outcome).toBe('unmatched');
    expect(unmatched.relatedOrder?.id).toBe(order2.id);

    const manual = await svc.manualMatchForAppDeposit({
      depositId: unmatched.deposit!.id,
      targetTelegramId: 50002,
      adminId: 99999,
    });
    expect(manual.creditedAmount).toBe(order2.payableAmount);
    expect(manual.userId).toBe(50002);
    expect(manual.relatedOrderId).toBe(order2.id);
    expect(manual.relatedOrder?.status).toBe('completed');
    expect(manual.invoiceMessageIds).toEqual([7771]);
    expect(manual.invoiceMessageId).toBe(7771);

    const [user2] = await getDb().select().from(users).where(eq(users.telegramId, 50002));
    expect(user2?.balance).toBe(order2.payableAmount);

    const [order2Row] = await getDb()
      .select()
      .from(paymentOrders)
      .where(eq(paymentOrders.id, order2.id));
    expect(order2Row?.status).toBe('completed');

    // Only the 2 genuine bot-related deposits were persisted (ZERO personal/ignored PII rows!)
    const allDeposits = await getDb().select().from(forappDeposits);
    expect(allDeposits).toHaveLength(2);
    expect(allDeposits.map((d) => d.status).sort()).toEqual(['manual_matched', 'matched']);

    // Daily card usage counts both matched order + manually matched order cleanly without double counting
    const usageMap = await ps.getTodayCardUsageMap();
    expect(usageMap.get('legacy_default')).toBe(order.payableAmount + order2.payableAmount);
  });

  it('applies migration 0022 idempotently and enforces Race A and Race B anti-2x-credit locks on real Postgres', async () => {
    await expect(autoMigrate(getDb())).resolves.toBeUndefined();

    // Verify migration 0022 indexes & CHECK constraints exist in PG16
    const idxRes = await getPool().query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`
    );
    const indexNames = new Set(idxRes.rows.map((r) => r.indexname));
    expect(indexNames.has('topup_receipts_active_payment_order_unique')).toBe(true);
    expect(indexNames.has('forapp_deposits_created_at_idx')).toBe(true);
    expect(indexNames.has('forapp_deposits_amount_status_idx')).toBe(true);

    await seedIntegrationUser(51001, { balance: 0 });
    await seedIntegrationUser(51002, { balance: 0 });
    await seedIntegrationUser(51003, { balance: 0 });

    // Verify user_configs.disabled_reason CHECK constraint rejects invalid values
    await expect(
      getDb().insert(userConfigs).values({
        id: 'cfg_bad_reason',
        telegramId: 51001,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'cfg_bad_reason_u',
        disabledReason: 'invalid_actor',
      })
    ).rejects.toThrow();

    const ts = new TranslationService();
    await ts.ensureDefaultSettings();
    await ts.updateSettings({
      card_number: '6037997900000001',
      card_holder: 'Race Test Holder',
      forapp_enabled: 'true',
      forapp_order_expiry_minutes: '20',
      webapp_url: 'https://bot.example.com',
    });

    const ps = new PaymentService(ts);
    const ws = createIntegrationWalletService(ts);
    const svc = new AutomatedPaymentService({
      translationService: ts,
      paymentService: ps,
      walletService: ws,
      credentialSecret: 'integration_test_master_secret_key_32b!',
    });
    const { apiKey } = await svc.rotateForAppApiKey();

    // ── Race A: concurrent submitTopupReceiptDetailed({ paymentOrderId }) vs ForApp webhook ──
    const orderA = await svc.createForAppOrder({
      telegramId: 51001,
      requestedAmount: 100_000,
      locale: 'fa',
    });

    const [receiptSettlement, webhookSettlement] = await Promise.allSettled([
      ws.submitTopupReceiptDetailed({
        telegramId: 51001,
        amount: orderA.payableAmount,
        photoFileId: 'photo_race_a',
        paymentOrderId: orderA.id,
      }),
      svc.processForAppWebhook({
        apiKeyHeader: apiKey,
        idempotencyKeyHeader: 'forapp-race-a-1',
        body: {
          id: 'forapp-race-a-1',
          amount: orderA.payableAmountRial,
          unit: 'rial',
          is_deposit: true,
          bank: 'ملی',
        },
      }),
    ]);

    expect(webhookSettlement.status).toBe('fulfilled');
    const webhookRes =
      webhookSettlement.status === 'fulfilled' ? webhookSettlement.value : undefined;
    if (webhookRes?.outcome === 'matched') {
      // Webhook won lock first -> receipt creation MUST abort with PaymentOrderAlreadyCompletedError
      expect(receiptSettlement.status).toBe('rejected');
      if (receiptSettlement.status === 'rejected') {
        expect(receiptSettlement.reason).toBeInstanceOf(PaymentOrderAlreadyCompletedError);
      }
      const [uA] = await getDb().select().from(users).where(eq(users.telegramId, 51001));
      expect(uA?.balance).toBe(orderA.payableAmount);
    } else {
      // Receipt won lock first -> order cancelled with supersededByReceiptId, webhook became unmatched
      expect(receiptSettlement.status).toBe('fulfilled');
      expect(webhookRes?.outcome).toBe('unmatched');
      const [uABefore] = await getDb().select().from(users).where(eq(users.telegramId, 51001));
      expect(uABefore?.balance).toBe(0);
      // Approving receipt credits once, and subsequent manual match MUST be rejected
      if (receiptSettlement.status === 'fulfilled') {
        const approved = await ws.approveTopup(receiptSettlement.value.receiptId, 1);
        expect(approved?.amount).toBe(orderA.payableAmount);
        await expect(
          svc.manualMatchForAppDeposit({
            depositId: webhookRes!.deposit!.id,
            targetTelegramId: 51001,
            adminId: 2,
          })
        ).rejects.toSatisfy(
          (e: unknown) =>
            e instanceof AutomatedPaymentError && e.code === 'RECEIPT_ALREADY_APPROVED'
        );
      }
      const [uAAfter] = await getDb().select().from(users).where(eq(users.telegramId, 51001));
      expect(uAAfter?.balance).toBe(orderA.payableAmount);
    }

    // ── Race B (Concurrent): approveTopup vs manualMatchForAppDeposit on same order ──
    const orderB = await svc.createForAppOrder({
      telegramId: 51002,
      requestedAmount: 80_000,
      locale: 'fa',
    });
    const receiptB = await ws.submitTopupReceiptDetailed({
      telegramId: 51002,
      amount: orderB.payableAmount,
      photoFileId: 'photo_race_b',
      paymentOrderId: orderB.id,
    });
    const lateDepositB = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-race-b-1',
      body: {
        id: 'forapp-race-b-1',
        amount: orderB.payableAmountRial,
        unit: 'rial',
        is_deposit: true,
        bank: 'ملی',
      },
    });
    expect(lateDepositB.outcome).toBe('unmatched');
    expect(lateDepositB.relatedOrder?.id).toBe(orderB.id);

    const [approveBResult, manualBResult] = await Promise.allSettled([
      ws.approveTopup(receiptB.receiptId, 10),
      svc.manualMatchForAppDeposit({
        depositId: lateDepositB.deposit!.id,
        targetTelegramId: 51002,
        adminId: 20,
      }),
    ]);

    const approveWon = approveBResult.status === 'fulfilled' && approveBResult.value !== null;
    const manualWon = manualBResult.status === 'fulfilled';
    // Strictly one wins, zero deadlocks, strictly 1x credit!
    expect(approveWon !== manualWon).toBe(true);
    const [uB] = await getDb().select().from(users).where(eq(users.telegramId, 51002));
    expect(uB?.balance).toBe(orderB.payableAmount);

    // ── Race B (Sequential: manualMatch first -> approveTopup returns null) + ignored deposit rejection ──
    const orderC = await svc.createForAppOrder({
      telegramId: 51003,
      requestedAmount: 60_000,
      locale: 'fa',
    });
    const receiptC = await ws.submitTopupReceiptDetailed({
      telegramId: 51003,
      amount: orderC.payableAmount,
      photoFileId: 'photo_race_c',
      paymentOrderId: orderC.id,
    });
    const lateDepositC = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-race-c-1',
      body: {
        id: 'forapp-race-c-1',
        amount: orderC.payableAmountRial,
        unit: 'rial',
        is_deposit: true,
        bank: 'ملی',
      },
    });
    expect(lateDepositC.outcome).toBe('unmatched');

    const manualC = await svc.manualMatchForAppDeposit({
      depositId: lateDepositC.deposit!.id,
      targetTelegramId: 51003,
      adminId: 30,
    });
    expect(manualC.supersededReceiptIds).toEqual([receiptC.receiptId]);
    // Subsequent approveTopup MUST return null and never double-credit
    expect(await ws.approveTopup(receiptC.receiptId, 31)).toBeNull();
    const [uC] = await getDb().select().from(users).where(eq(users.telegramId, 51003));
    expect(uC?.balance).toBe(orderC.payableAmount);
    const [recCRow] = await getDb()
      .select()
      .from(topupReceipts)
      .where(eq(topupReceipts.id, receiptC.receiptId));
    expect(recCRow?.status).toBe('rejected');

    // Verify manualMatchForAppDeposit rejects legacy `ignored` deposits
    await getDb().insert(forappDeposits).values({
      id: 'fad_legacy_ignored',
      idempotencyKey: 'legacy-ignored-key',
      amountRial: 1_000_000,
      amountToman: 100_000,
      unit: 'rial',
      isDeposit: true,
      status: 'ignored',
    });
    await expect(
      svc.manualMatchForAppDeposit({
        depositId: 'fad_legacy_ignored',
        targetTelegramId: 51003,
        adminId: 30,
      })
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof AutomatedPaymentError && e.code === 'DEPOSIT_NOT_UNMATCHED'
    );
  });

  it('settles NOWPayments finished IPN atomically with cashback, requires ipnSecret+webhookUrl, and deduplicates partially_paid on real Postgres', async () => {
    await seedIntegrationUser(60001, { balance: 0 });
    const ts = new TranslationService();
    await ts.ensureDefaultSettings();
    await ts.updateSettings({ webapp_url: 'https://bot.example.com' });

    const mockNpClient = {
      createInvoice: vi.fn(async () => ({
        id: 'inv_int_1',
        invoiceUrl: 'https://nowpayments.io/payment/?iid=inv_int_1',
        orderId: 'ignored',
        priceAmount: 10,
        priceCurrency: 'usd',
      })),
      getPaymentStatus: vi.fn(),
      getApiStatus: vi.fn(async () => ({ ok: true, message: 'OK' })),
    };

    const svc = new AutomatedPaymentService({
      translationService: ts,
      paymentService: new PaymentService(ts),
      credentialSecret: 'integration_test_master_secret_key_32b!',
      nowPaymentsClient: mockNpClient as unknown as NowPaymentsClient,
    });

    const ipnSecret = 'integration_ipn_secret_12345678';
    await svc.updateNowPaymentsConfig({
      enabled: true,
      apiKey: 'integration_api_key_12345678',
      ipnSecret: null,
      rateMode: 'manual',
      manualUsdRateToman: 80_000,
      cashbackPercent: 10,
    });
    expect(svc.isNowPaymentsEnabled()).toBe(false);

    await svc.updateNowPaymentsConfig({ ipnSecret });
    expect(svc.isNowPaymentsEnabled()).toBe(true);

    const order = await svc.createNowPaymentsOrder({
      telegramId: 60001,
      amountToman: 800_000,
    });

    // Duplicate partially_paid IPN -> only 1 audit log, second delivery returns 'in_progress'
    const partialPayload = {
      payment_id: 901234,
      invoice_id: 'inv_int_1',
      order_id: order.id,
      payment_status: 'partially_paid',
      pay_currency: 'usdttrc20',
      pay_amount: 10,
      actually_paid: 6.5,
    };
    const partialSig = computeNowPaymentsSignature(partialPayload, ipnSecret);
    mockNpClient.getPaymentStatus.mockResolvedValue({
      paymentId: '901234',
      invoiceId: 'inv_int_1',
      orderId: order.id,
      paymentStatus: 'partially_paid',
      priceAmount: '10',
      priceCurrency: 'usd',
      payCurrency: 'usdttrc20',
      payAmount: '10',
      actuallyPaid: '6.5',
    });
    const pp1 = await svc.processNowPaymentsIpn({
      payload: partialPayload,
      signatureHeader: partialSig,
    });
    const pp2 = await svc.processNowPaymentsIpn({
      payload: partialPayload,
      signatureHeader: partialSig,
    });
    expect(pp1.outcome).toBe('partially_paid');
    expect(pp2.outcome).toBe('in_progress');
    const partialAudits = await getDb()
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'nowpayments_partially_paid'));
    expect(partialAudits).toHaveLength(1);

    const ipnPayload = {
      payment_id: 901234,
      invoice_id: 'inv_int_1',
      order_id: order.id,
      payment_status: 'finished',
      pay_currency: 'usdttrc20',
      pay_amount: 10,
      actually_paid: 10,
    };
    const sig = computeNowPaymentsSignature(ipnPayload, ipnSecret);

    mockNpClient.getPaymentStatus.mockResolvedValue({
      paymentId: '901234',
      invoiceId: 'inv_int_1',
      orderId: order.id,
      paymentStatus: 'finished',
      priceAmount: '10',
      priceCurrency: 'usd',
      payCurrency: 'usdttrc20',
      payAmount: '10',
      actuallyPaid: '10',
    });

    const res1 = await svc.processNowPaymentsIpn({ payload: ipnPayload, signatureHeader: sig });
    const res2 = await svc.processNowPaymentsIpn({ payload: ipnPayload, signatureHeader: sig });

    expect(res1.outcome).toBe('completed');
    expect(res1.creditedAmount).toBe(800_000);
    expect(res1.cashbackAmount).toBe(80_000);
    expect(res2.outcome).toBe('already_completed');

    const [userRow] = await getDb().select().from(users).where(eq(users.telegramId, 60001));
    expect(userRow?.balance).toBe(880_000);

    const [orderRow] = await getDb()
      .select()
      .from(paymentOrders)
      .where(eq(paymentOrders.id, order.id));
    expect(orderRow?.status).toBe('completed');

    const txs = await getDb()
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.telegramId, 60001));
    expect(txs).toHaveLength(2); // topup + cashback
  });
});
