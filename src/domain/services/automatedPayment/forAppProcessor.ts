import crypto from 'node:crypto';
import { and, asc, count, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm';
import { getDb, type DbClient, type DbTransaction } from '../../../infra/db.js';
import {
  auditLogs,
  forappDeposits,
  paymentOrders,
  type ForAppDepositRow,
  type ForAppDepositStatus,
  type PaymentOrderRow,
} from '../../../infra/schema.js';
import { logger } from '../../../infra/logger.js';
import { dbIntegerToSafeNumber } from '../DbNumber.js';
import { forappEnabled, forappOrderExpiryMinutes } from '../FeatureSettings.js';
import {
  areIranianBanksCompatible,
  detectIranianBankName,
  FORAPP_AMOUNT_COOLDOWN_MINUTES,
  normalizeCardNumber,
  type PaymentService,
} from '../PaymentService.js';
import type { TranslationService } from '../TranslationService.js';
import type { WalletService } from '../WalletService.js';
import {
  correlateUnmatchedForAppDeposit,
  isForAppCardCompatible,
  isPgUniqueViolation,
  isRoundForAppDepositToman,
  maskSecretTail,
  parseIntegerInput,
  timingSafeSecretEqual,
} from './helpers.js';
import {
  AutomatedPaymentError,
  FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS,
  MAX_FORAPP_ALLOCATION_ATTEMPTS,
  type ForAppAdminConfig,
  type ForAppWebhookProcessResult,
  type ManualMatchForAppDepositResult,
} from './types.js';
import { creditWalletInTransaction } from './walletCredit.js';

export interface ForAppProcessorDeps {
  translationService: TranslationService;
  paymentService: PaymentService;
  walletService?: Pick<WalletService, 'invalidateUserCache'>;
  decryptSetting: (key: string) => string | undefined;
  encryptSecret: (value: string) => string;
  getWebhookUrl: () => string | null;
  expireStaleOrders: (
    now?: Date,
    dbClient?: Pick<DbClient | DbTransaction, 'update'>
  ) => Promise<number>;
  cancelPendingForAppOrdersForUser: (
    telegramId: number,
    dbClient?: Pick<DbClient | DbTransaction, 'update'>,
    now?: Date
  ) => Promise<number>;
}

export class ForAppProcessor {
  constructor(private readonly deps: ForAppProcessorDeps) {}

  isEnabled(): boolean {
    return (
      forappEnabled(this.deps.translationService) &&
      Boolean(this.deps.decryptSetting('forapp_api_key_encrypted'))
    );
  }

  verifyApiKey(headerValue: string | string[] | undefined): boolean {
    const received = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    const expected = this.deps.decryptSetting('forapp_api_key_encrypted');
    return timingSafeSecretEqual(received, expected);
  }

  async getUnmatchedCount(): Promise<number> {
    try {
      const [row] = await getDb()
        .select({ value: count() })
        .from(forappDeposits)
        .where(eq(forappDeposits.status, 'unmatched'));
      return dbIntegerToSafeNumber(row?.value ?? 0, 'forapp_unmatched_count');
    } catch {
      return 0;
    }
  }

  async getAdminConfig(): Promise<ForAppAdminConfig> {
    const decryptedKey = this.deps.decryptSetting('forapp_api_key_encrypted');
    const unmatchedCount = await this.getUnmatchedCount();
    return {
      enabled: forappEnabled(this.deps.translationService),
      apiKeyConfigured: Boolean(decryptedKey),
      apiKeyMasked: maskSecretTail(decryptedKey),
      orderExpiryMinutes: forappOrderExpiryMinutes(this.deps.translationService),
      webhookUrl: this.deps.getWebhookUrl(),
      unmatchedCount,
    };
  }

  async updateConfig(updates: {
    enabled?: boolean;
    orderExpiryMinutes?: number;
  }): Promise<ForAppAdminConfig> {
    const entries: Record<string, string> = {};
    if (typeof updates.enabled === 'boolean') {
      entries.forapp_enabled = String(updates.enabled);
    }
    if (updates.orderExpiryMinutes !== undefined) {
      const minutes = parseIntegerInput(updates.orderExpiryMinutes);
      if (minutes === null || minutes < 5 || minutes > 120) {
        throw new AutomatedPaymentError(
          'INVALID_FORAPP_EXPIRY',
          'Expiry minutes must be between 5 and 120'
        );
      }
      entries.forapp_order_expiry_minutes = String(minutes);
    }
    if (Object.keys(entries).length > 0) {
      await this.deps.translationService.updateSettings(entries);
    }
    return this.getAdminConfig();
  }

  async rotateApiKey(): Promise<{
    apiKey: string;
    apiKeyMasked: string;
    webhookUrl: string | null;
  }> {
    const rawKey = `fa_${crypto.randomBytes(24).toString('base64url')}`;
    const encrypted = this.deps.encryptSecret(rawKey);
    await this.deps.translationService.updateSettings({
      forapp_api_key_encrypted: encrypted,
    });
    return {
      apiKey: rawKey,
      apiKeyMasked: maskSecretTail(rawKey) ?? '••••',
      webhookUrl: this.deps.getWebhookUrl(),
    };
  }

  async createOrder(params: {
    telegramId: number;
    requestedAmount: number;
    locale?: 'fa' | 'en';
  }): Promise<PaymentOrderRow> {
    if (!this.isEnabled()) {
      throw new AutomatedPaymentError('FORAPP_DISABLED');
    }

    const amount = parseIntegerInput(params.requestedAmount);
    const minAmount = this.deps.translationService.getSettingNum('topup_min_amount', 10_000);
    const maxAmount = this.deps.translationService.getSettingNum('topup_max_amount', 10_000_000);
    if (amount === null || amount < minAmount || amount > maxAmount) {
      throw new AutomatedPaymentError('INVALID_TOPUP_AMOUNT');
    }

    const selectedCard = await this.deps.paymentService.selectCardForTopupWithDailyCaps({
      amountToman: amount,
    });
    if (!selectedCard) {
      const activeCards = this.deps.paymentService.getActiveBankCards();
      throw new AutomatedPaymentError(
        activeCards.length > 0 ? 'ALL_CARDS_CAP_REACHED' : 'NO_BANK_CARD'
      );
    }

    const now = new Date();
    const expiryMinutes = forappOrderExpiryMinutes(this.deps.translationService);
    const expiresAt = new Date(now.getTime() + expiryMinutes * 60 * 1000);

    const locale = params.locale ?? 'fa';
    const cardNumber = normalizeCardNumber(selectedCard.cardNumber);
    const cardHolder =
      selectedCard.cardHolder || this.deps.translationService.getSetting('card_holder', '').trim();
    const bankName = selectedCard.bankName || detectIranianBankName(cardNumber, locale) || null;

    const db = getDb();
    return db.transaction(async (tx) => {
      // Expire overdue orders & cancel user's previous pending ForApp order inside
      // the same transaction so each user occupies at most one pending slot and
      // expired/cancelled rows immediately enter the 45-minute cool-down set.
      await this.deps.expireStaleOrders(now, tx);
      await this.deps.cancelPendingForAppOrdersForUser(params.telegramId, tx, now);

      const collidedAmounts = new Set<number>();
      const hasSavepoint = typeof tx.execute === 'function';

      for (let attempt = 0; attempt < MAX_FORAPP_ALLOCATION_ATTEMPTS; attempt += 1) {
        const allocation = await this.deps.paymentService.allocateUniquePayableAmount(amount, {
          mode: 'add',
          minOffset: 1,
          maxOffset: 999,
          avoidRoundMultiplesOf: 100,
          tx,
          now,
          cooldownMinutes: FORAPP_AMOUNT_COOLDOWN_MINUTES,
          extraExcludedAmounts: collidedAmounts,
        });

        if (!allocation.isUnique || allocation.payableAmount <= 0) {
          throw new AutomatedPaymentError('NO_UNIQUE_AMOUNT_AVAILABLE');
        }

        const payableAmount = dbIntegerToSafeNumber(
          allocation.payableAmount,
          'forapp_payable_toman'
        );
        const payableAmountRial = dbIntegerToSafeNumber(
          BigInt(payableAmount) * 10n,
          'forapp_payable_rial'
        );
        const orderId = `po_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const savepoint = `sp_forapp_order_insert_${attempt}`;

        if (hasSavepoint) {
          await tx.execute(sql.raw(`SAVEPOINT ${savepoint}`));
        }
        try {
          const [inserted] = await tx
            .insert(paymentOrders)
            .values({
              id: orderId,
              telegramId: params.telegramId,
              provider: 'forapp_card',
              status: 'pending',
              requestedAmount: amount,
              payableAmount,
              payableAmountRial,
              cashbackAmount: 0,
              cardId: selectedCard.id,
              cardNumber,
              cardHolder: cardHolder || null,
              bankName,
              metadata: JSON.stringify({ offset: allocation.offset }),
              expiresAt,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          if (hasSavepoint) {
            await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepoint}`));
          }
          if (!inserted) {
            throw new AutomatedPaymentError('ORDER_CREATE_FAILED');
          }
          return inserted;
        } catch (err: unknown) {
          if (hasSavepoint) {
            await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`));
          }
          if (isPgUniqueViolation(err)) {
            collidedAmounts.add(payableAmount);
            logger.warn(
              { attempt: attempt + 1, payableAmount, telegramId: params.telegramId },
              'ForApp unique payable_amount collided concurrently; retrying allocation'
            );
            continue;
          }
          throw err;
        }
      }

      throw new AutomatedPaymentError('NO_UNIQUE_AMOUNT_AVAILABLE');
    });
  }

  async processWebhook(params: {
    apiKeyHeader: string | string[] | undefined;
    idempotencyKeyHeader: string | string[] | undefined;
    body: unknown;
    now?: Date;
  }): Promise<ForAppWebhookProcessResult> {
    if (!this.verifyApiKey(params.apiKeyHeader)) {
      return { statusCode: 401, outcome: 'unauthorized' };
    }

    if (!params.body || typeof params.body !== 'object' || Array.isArray(params.body)) {
      return { statusCode: 400, outcome: 'invalid_payload' };
    }

    const payload = params.body as Record<string, unknown>;

    // Official ForApp test ping — always 200 OK without touching balances or deposit logs.
    if (payload.test === true) {
      return {
        statusCode: 200,
        outcome: 'test_ok',
        enabled: this.isEnabled(),
      };
    }

    if (!this.isEnabled()) {
      return { statusCode: 403, outcome: 'disabled' };
    }

    const rawHeaderKey = Array.isArray(params.idempotencyKeyHeader)
      ? params.idempotencyKeyHeader[0]
      : params.idempotencyKeyHeader;
    const idempotencyKey = (
      (typeof rawHeaderKey === 'string' && rawHeaderKey.trim()) ||
      (typeof payload.id === 'string' && payload.id.trim()) ||
      (typeof payload.id === 'number' ? String(payload.id) : '')
    ).slice(0, 200);

    if (!idempotencyKey) {
      return { statusCode: 400, outcome: 'missing_idempotency_key' };
    }

    const now = params.now ?? new Date();
    const rawAmount = parseIntegerInput(payload.amount);
    const amountRial = rawAmount !== null && rawAmount >= 0 ? rawAmount : 0;
    const unit =
      typeof payload.unit === 'string' && payload.unit.trim()
        ? payload.unit.trim().toLowerCase()
        : 'rial';
    const isDeposit = typeof payload.is_deposit === 'boolean' ? payload.is_deposit : null;
    const forappMessageId =
      typeof payload.id === 'string' || typeof payload.id === 'number'
        ? String(payload.id).slice(0, 200)
        : null;
    const bank =
      typeof payload.bank === 'string' ? payload.bank.trim().slice(0, 120) || null : null;
    const sender =
      typeof payload.sender === 'string' ? payload.sender.trim().slice(0, 120) || null : null;
    const code =
      typeof payload.code === 'string' || typeof payload.code === 'number'
        ? String(payload.code).trim().slice(0, 16) || null
        : null;
    const rawBody = typeof payload.body === 'string' ? payload.body.slice(0, 2000) : null;
    const device =
      typeof payload.device === 'string' ? payload.device.trim().slice(0, 160) || null : null;

    let receivedAt: Date | null = null;
    if (typeof payload.received_at_ms === 'number' && Number.isFinite(payload.received_at_ms)) {
      const d = new Date(payload.received_at_ms);
      if (!Number.isNaN(d.getTime())) receivedAt = d;
    } else if (typeof payload.received_at === 'string' && payload.received_at.trim()) {
      const d = new Date(payload.received_at);
      if (!Number.isNaN(d.getTime())) receivedAt = d;
    }

    const isExactToman = unit === 'rial' && amountRial > 0 && amountRial % 10 === 0;
    const amountToman = isExactToman
      ? dbIntegerToSafeNumber(BigInt(amountRial) / 10n, 'forapp_deposit_toman')
      : null;

    const depositId = `fad_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const db = getDb();

    const txResult = await db.transaction(async (tx): Promise<ForAppWebhookProcessResult> => {
      const [insertedDeposit] = await tx
        .insert(forappDeposits)
        .values({
          id: depositId,
          idempotencyKey,
          forappMessageId,
          amountRial,
          amountToman,
          unit,
          isDeposit,
          bank,
          sender,
          code,
          rawBody,
          device,
          receivedAt,
          status: 'unmatched',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: forappDeposits.idempotencyKey })
        .returning();

      if (!insertedDeposit) {
        return {
          statusCode: 200,
          outcome: 'duplicate',
          idempotencyKey,
        };
      }

      if (isDeposit !== true) {
        const [ignoredDeposit] = await tx
          .update(forappDeposits)
          .set({ status: 'ignored', note: 'not_deposit', updatedAt: now })
          .where(eq(forappDeposits.id, insertedDeposit.id))
          .returning();
        return {
          statusCode: 200,
          outcome: 'ignored',
          idempotencyKey,
          deposit: ignoredDeposit ?? { ...insertedDeposit, status: 'ignored', note: 'not_deposit' },
        };
      }

      if (unit !== 'rial' || amountRial <= 0) {
        const note = unit !== 'rial' ? `unsupported_unit:${unit}` : 'non_positive_amount';
        const [ignoredDeposit] = await tx
          .update(forappDeposits)
          .set({ status: 'ignored', note, updatedAt: now })
          .where(eq(forappDeposits.id, insertedDeposit.id))
          .returning();
        return {
          statusCode: 200,
          outcome: 'ignored',
          idempotencyKey,
          deposit: ignoredDeposit ?? { ...insertedDeposit, status: 'ignored', note },
        };
      }

      // 1. Atomic row lock on oldest unexpired pending ForApp order with exact Toman amount.
      const [matchedOrder] =
        amountToman !== null && amountToman > 0
          ? await tx
              .select()
              .from(paymentOrders)
              .where(
                and(
                  eq(paymentOrders.provider, 'forapp_card'),
                  eq(paymentOrders.status, 'pending'),
                  eq(paymentOrders.payableAmount, amountToman),
                  gt(paymentOrders.expiresAt, now)
                )
              )
              .orderBy(asc(paymentOrders.createdAt))
              .limit(1)
              .for('update')
          : [undefined];

      if (!matchedOrder || amountToman === null) {
        if (amountToman !== null && isRoundForAppDepositToman(amountToman)) {
          const note = 'round_amount';
          const [ignoredDeposit] = await tx
            .update(forappDeposits)
            .set({ status: 'ignored', note, updatedAt: now })
            .where(eq(forappDeposits.id, insertedDeposit.id))
            .returning();
          return {
            statusCode: 200,
            outcome: 'ignored',
            idempotencyKey,
            deposit: ignoredDeposit ?? { ...insertedDeposit, status: 'ignored', note },
          };
        }

        const lookbackCutoff = new Date(now.getTime() - FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS);
        const recentOrders = await tx
          .select()
          .from(paymentOrders)
          .where(
            and(
              eq(paymentOrders.provider, 'forapp_card'),
              inArray(paymentOrders.status, ['pending', 'expired', 'cancelled']),
              gte(paymentOrders.createdAt, lookbackCutoff)
            )
          )
          .orderBy(desc(paymentOrders.createdAt))
          .limit(50);

        const correlation = correlateUnmatchedForAppDeposit({
          amountRial,
          amountToman,
          now,
          recentOrders,
        });

        if (!correlation) {
          const note = amountToman === null ? 'unrelated_odd_rial' : 'unrelated_deposit';
          const [ignoredDeposit] = await tx
            .update(forappDeposits)
            .set({ status: 'ignored', note, updatedAt: now })
            .where(eq(forappDeposits.id, insertedDeposit.id))
            .returning();
          return {
            statusCode: 200,
            outcome: 'ignored',
            idempotencyKey,
            deposit: ignoredDeposit ?? { ...insertedDeposit, status: 'ignored', note },
          };
        }

        const note =
          correlation.reason === 'rial_not_multiple_of_10'
            ? 'rial_not_multiple_of_10'
            : `${correlation.reason}:${correlation.order.id}`;
        const [unmatchedDeposit] = await tx
          .update(forappDeposits)
          .set({ status: 'unmatched', note, updatedAt: now })
          .where(eq(forappDeposits.id, insertedDeposit.id))
          .returning();
        return {
          statusCode: 200,
          outcome: 'unmatched',
          idempotencyKey,
          relatedOrder: correlation.order,
          deposit: unmatchedDeposit ?? {
            ...insertedDeposit,
            status: 'unmatched',
            note,
          },
        };
      }

      const bankMatches = areIranianBanksCompatible(
        bank,
        matchedOrder.bankName,
        matchedOrder.cardNumber
      );
      const cardMatches = isForAppCardCompatible(payload, matchedOrder.cardNumber);
      if (!bankMatches || !cardMatches) {
        const mismatchReason = !cardMatches ? 'card_mismatch' : 'bank_mismatch';
        const note = `${mismatchReason}:${matchedOrder.id}`;
        const [unmatchedDeposit] = await tx
          .update(forappDeposits)
          .set({ status: 'unmatched', note, updatedAt: now })
          .where(eq(forappDeposits.id, insertedDeposit.id))
          .returning();
        logger.warn(
          {
            depositId: insertedDeposit.id,
            orderId: matchedOrder.id,
            smsBank: bank,
            orderBank: matchedOrder.bankName,
            mismatchReason,
          },
          'ForApp deposit matched amount but failed bank/card verification; held as unmatched'
        );
        return {
          statusCode: 200,
          outcome: 'unmatched',
          idempotencyKey,
          relatedOrder: matchedOrder,
          deposit: unmatchedDeposit ?? {
            ...insertedDeposit,
            status: 'unmatched',
            note,
          },
        };
      }

      const credit = await creditWalletInTransaction(tx, {
        telegramId: matchedOrder.telegramId,
        amountToman,
        referenceId: `forapp_order_${matchedOrder.id}`,
        description: `Automated ForApp card-to-card top-up (${matchedOrder.id})`,
        auditAction: 'forapp_topup_matched',
        auditEntityType: 'payment_order',
        auditEntityId: matchedOrder.id,
        auditMetadata: {
          orderId: matchedOrder.id,
          depositId: insertedDeposit.id,
          amountRial,
          amountToman,
          bank,
          cardId: matchedOrder.cardId,
        },
        now,
      });

      const [completedOrder] = await tx
        .update(paymentOrders)
        .set({
          status: 'completed',
          creditedAmount: amountToman,
          externalId: insertedDeposit.id,
          walletTransactionId: credit.walletTransactionId,
          completedAt: now,
          updatedAt: now,
        })
        .where(and(eq(paymentOrders.id, matchedOrder.id), eq(paymentOrders.status, 'pending')))
        .returning();

      const [matchedDeposit] = await tx
        .update(forappDeposits)
        .set({
          status: 'matched',
          matchedOrderId: matchedOrder.id,
          matchedTelegramId: matchedOrder.telegramId,
          walletTransactionId: credit.walletTransactionId,
          note: null,
          updatedAt: now,
        })
        .where(eq(forappDeposits.id, insertedDeposit.id))
        .returning();

      return {
        statusCode: 200,
        outcome: 'matched',
        idempotencyKey,
        order: completedOrder ?? {
          ...matchedOrder,
          status: 'completed',
          creditedAmount: amountToman,
        },
        deposit: matchedDeposit ?? { ...insertedDeposit, status: 'matched' },
        creditedAmount: amountToman,
        balanceAfter: credit.balanceAfter,
      };
    });

    if (txResult.outcome === 'matched' && txResult.order) {
      this.deps.walletService?.invalidateUserCache?.(txResult.order.telegramId);
      if (txResult.order.cardId && txResult.creditedAmount) {
        this.deps.paymentService.recordCardDailyUsage(
          txResult.order.cardId,
          txResult.creditedAmount,
          now
        );
      }
    }

    return txResult;
  }

  async listDeposits(
    options: {
      page?: number;
      pageSize?: number;
      status?: ForAppDepositStatus | 'all';
    } = {}
  ): Promise<{
    items: ForAppDepositRow[];
    total: number;
    unmatchedCount: number;
    page: number;
    totalPages: number;
  }> {
    const safePage = Math.max(1, Math.trunc(options.page ?? 1) || 1);
    const safePageSize = Math.max(1, Math.min(Math.trunc(options.pageSize ?? 10) || 10, 50));
    const status = options.status ?? 'unmatched';
    const db = getDb();
    const whereClause = status !== 'all' ? eq(forappDeposits.status, status) : undefined;

    const [[totalRow], [unmatchedRow], items] = await Promise.all([
      db.select({ value: count() }).from(forappDeposits).where(whereClause),
      db
        .select({ value: count() })
        .from(forappDeposits)
        .where(eq(forappDeposits.status, 'unmatched')),
      db
        .select()
        .from(forappDeposits)
        .where(whereClause)
        .orderBy(desc(forappDeposits.createdAt))
        .limit(safePageSize)
        .offset((safePage - 1) * safePageSize),
    ]);

    const total = dbIntegerToSafeNumber(totalRow?.value ?? 0, 'forapp_deposits_total');
    const unmatchedCount = dbIntegerToSafeNumber(
      unmatchedRow?.value ?? 0,
      'forapp_deposits_unmatched'
    );
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    return { items, total, unmatchedCount, page: Math.min(safePage, totalPages), totalPages };
  }

  async getDepositById(depositId: string): Promise<ForAppDepositRow | null> {
    const [row] = await getDb()
      .select()
      .from(forappDeposits)
      .where(eq(forappDeposits.id, depositId))
      .limit(1);
    return row ?? null;
  }

  async manualMatchDeposit(params: {
    depositId: string;
    targetTelegramId: number;
    adminId: number;
    overrideAmountToman?: number;
    note?: string;
  }): Promise<ManualMatchForAppDepositResult> {
    if (!Number.isSafeInteger(params.targetTelegramId) || params.targetTelegramId <= 0) {
      throw new AutomatedPaymentError('INVALID_TARGET_USER');
    }
    if (!Number.isSafeInteger(params.adminId) || params.adminId <= 0) {
      throw new AutomatedPaymentError('INVALID_ADMIN');
    }

    const now = new Date();
    const db = getDb();

    const result = await db.transaction(async (tx) => {
      const [deposit] = await tx
        .select()
        .from(forappDeposits)
        .where(eq(forappDeposits.id, params.depositId))
        .for('update')
        .limit(1);

      if (!deposit) {
        throw new AutomatedPaymentError('DEPOSIT_NOT_FOUND');
      }
      if (deposit.status !== 'unmatched' && deposit.status !== 'ignored') {
        throw new AutomatedPaymentError('DEPOSIT_NOT_UNMATCHED');
      }

      const derivedToman =
        params.overrideAmountToman !== undefined
          ? parseIntegerInput(params.overrideAmountToman)
          : deposit.amountToman !== null
            ? dbIntegerToSafeNumber(deposit.amountToman, 'deposit_amount_toman')
            : deposit.amountRial >= 10
              ? dbIntegerToSafeNumber(BigInt(deposit.amountRial) / 10n, 'deposit_rial_floor_toman')
              : null;

      if (derivedToman === null || derivedToman <= 0) {
        throw new AutomatedPaymentError('INVALID_DEPOSIT_AMOUNT');
      }

      const credit = await creditWalletInTransaction(tx, {
        telegramId: params.targetTelegramId,
        amountToman: derivedToman,
        referenceId: `forapp_deposit_${deposit.id}`,
        description: `ForApp deposit ${deposit.id} manually matched by admin ${params.adminId}`,
        actorTelegramId: params.adminId,
        auditAction: 'forapp_deposit_manual_matched',
        auditEntityType: 'forapp_deposit',
        auditEntityId: deposit.id,
        auditMetadata: {
          depositId: deposit.id,
          amountRial: deposit.amountRial,
          creditedAmount: derivedToman,
          note: params.note?.trim() || null,
        },
        now,
      });

      const [updated] = await tx
        .update(forappDeposits)
        .set({
          status: 'manual_matched',
          matchedTelegramId: params.targetTelegramId,
          matchedByAdminId: params.adminId,
          walletTransactionId: credit.walletTransactionId,
          note: params.note?.trim() || deposit.note,
          updatedAt: now,
        })
        .where(
          and(
            eq(forappDeposits.id, deposit.id),
            inArray(forappDeposits.status, ['unmatched', 'ignored'])
          )
        )
        .returning();

      return {
        deposit: updated ?? { ...deposit, status: 'manual_matched' },
        telegramId: params.targetTelegramId,
        creditedAmount: derivedToman,
        balanceAfter: credit.balanceAfter,
        walletTransactionId: credit.walletTransactionId,
      };
    });

    this.deps.walletService?.invalidateUserCache?.(result.telegramId);
    return result;
  }

  async dismissDeposit(params: {
    depositId: string;
    adminId: number;
    note?: string;
  }): Promise<ForAppDepositRow | null> {
    const now = new Date();
    const db = getDb();
    return db.transaction(async (tx) => {
      const [updated] = await tx
        .update(forappDeposits)
        .set({
          status: 'dismissed',
          matchedByAdminId: params.adminId,
          note: params.note?.trim() || 'dismissed_by_admin',
          updatedAt: now,
        })
        .where(and(eq(forappDeposits.id, params.depositId), eq(forappDeposits.status, 'unmatched')))
        .returning();

      if (!updated) return null;

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.adminId,
        action: 'forapp_deposit_dismissed',
        entityType: 'forapp_deposit',
        entityId: updated.id,
        metadata: JSON.stringify({ note: params.note?.trim() || null }),
      });

      return updated;
    });
  }
}
