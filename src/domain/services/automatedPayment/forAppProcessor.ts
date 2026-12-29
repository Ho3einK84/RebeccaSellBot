import crypto from 'node:crypto';
import { and, asc, count, desc, eq, gt, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { getDb, type DbClient, type DbTransaction } from '../../../infra/db.js';
import {
  auditLogs,
  forappDeposits,
  paymentOrders,
  topupReceipts,
  users,
  type ForAppDepositRow,
  type ForAppDepositStatus,
  type PaymentOrderRow,
} from '../../../infra/schema.js';
import { logger } from '../../../infra/logger.js';
import { dbIntegerToSafeNumber } from '../DbNumber.js';
import {
  cardPaymentMinAccountDays,
  forappAutoMatchRoundAmount,
  forappEnabled,
  forappOrderExpiryMinutes,
} from '../FeatureSettings.js';
import {
  areIranianBanksCompatible,
  canonicalizeIranianBankId,
  detectIranianBankName,
  FORAPP_AMOUNT_COOLDOWN_MINUTES,
  normalizeCardNumber,
  type PaymentService,
} from '../PaymentService.js';
import type { TranslationService } from '../TranslationService.js';
import type { WalletService } from '../WalletService.js';
import {
  correlateForAppDepositCandidates,
  extractOrderTelegramMessageIds,
  extractRelatedOrderIdFromDepositNote,
  formatPaymentOrderShortId,
  isForAppCardCompatible,
  isPgUniqueViolation,
  isRoundForAppDepositToman,
  maskSecretTail,
  normalizeDigits,
  parseForAppDepositNote,
  parseIntegerInput,
  parseOrderMetadataObject,
  timingSafeSecretEqual,
} from './helpers.js';
import {
  AutomatedPaymentError,
  FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS,
  MAX_FORAPP_ALLOCATION_ATTEMPTS,
  MAX_FORAPP_CANDIDATES,
  type EnrichedForAppDeposit,
  type ForAppAdminConfig,
  type ForAppAdminStats,
  type ForAppDepositCandidate,
  type ForAppDepositCounts,
  type ForAppUnmatchedCorrelationReason,
  type ForAppUserSummary,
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

  async getAdminStats(now: Date = new Date()): Promise<ForAppAdminStats> {
    const activeCardsCount =
      typeof this.deps.paymentService.getActiveBankCards === 'function'
        ? this.deps.paymentService.getActiveBankCards().length
        : 0;
    const cutoff24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const cutoff7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    try {
      const [agg] = await getDb()
        .select({
          matched24h: sql<number>`COALESCE(SUM(CASE WHEN ${forappDeposits.status} IN ('matched', 'manual_matched') AND ${forappDeposits.createdAt} >= ${cutoff24h} THEN 1 ELSE 0 END), 0)`,
          matched7d: sql<number>`COALESCE(SUM(CASE WHEN ${forappDeposits.status} = 'matched' AND ${forappDeposits.createdAt} >= ${cutoff7d} THEN 1 ELSE 0 END), 0)`,
          manualMatched7d: sql<number>`COALESCE(SUM(CASE WHEN ${forappDeposits.status} = 'manual_matched' AND ${forappDeposits.createdAt} >= ${cutoff7d} THEN 1 ELSE 0 END), 0)`,
          totalVolume7dToman: sql<number>`COALESCE(SUM(CASE WHEN ${forappDeposits.status} IN ('matched', 'manual_matched') AND ${forappDeposits.createdAt} >= ${cutoff7d} THEN COALESCE(${forappDeposits.amountToman}, 0) ELSE 0 END), 0)`,
          lastWebhookAt: sql<Date | string | null>`MAX(${forappDeposits.createdAt})`,
        })
        .from(forappDeposits);

      const rawLast = agg?.lastWebhookAt;
      const lastWebhookAt =
        rawLast instanceof Date
          ? rawLast.toISOString()
          : typeof rawLast === 'string' && rawLast.trim()
            ? new Date(rawLast).toISOString()
            : null;
      return {
        matched24h: Number(agg?.matched24h ?? 0) || 0,
        matched7d: Number(agg?.matched7d ?? 0) || 0,
        manualMatched7d: Number(agg?.manualMatched7d ?? 0) || 0,
        totalVolume7dToman: Number(agg?.totalVolume7dToman ?? 0) || 0,
        lastWebhookAt,
        activeCardsCount,
      };
    } catch {
      return {
        matched24h: 0,
        matched7d: 0,
        manualMatched7d: 0,
        totalVolume7dToman: 0,
        lastWebhookAt: null,
        activeCardsCount,
      };
    }
  }

  async getAdminConfig(): Promise<ForAppAdminConfig> {
    const decryptedKey = this.deps.decryptSetting('forapp_api_key_encrypted');
    const [unmatchedCount, stats] = await Promise.all([
      this.getUnmatchedCount(),
      this.getAdminStats(),
    ]);
    return {
      enabled: forappEnabled(this.deps.translationService),
      apiKeyConfigured: Boolean(decryptedKey),
      apiKeyMasked: maskSecretTail(decryptedKey),
      orderExpiryMinutes: forappOrderExpiryMinutes(this.deps.translationService),
      autoMatchRoundAmount: forappAutoMatchRoundAmount(this.deps.translationService),
      webhookUrl: this.deps.getWebhookUrl(),
      unmatchedCount,
      stats,
    };
  }

  async updateConfig(updates: {
    enabled?: boolean;
    orderExpiryMinutes?: number;
    autoMatchRoundAmount?: boolean;
  }): Promise<ForAppAdminConfig> {
    const entries: Record<string, string> = {};
    if (typeof updates.enabled === 'boolean') {
      entries.forapp_enabled = String(updates.enabled);
    }
    if (typeof updates.autoMatchRoundAmount === 'boolean') {
      entries.forapp_auto_match_round_amount = String(updates.autoMatchRoundAmount);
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

    const now = new Date();
    // Expire stale pending orders BEFORE evaluating daily card caps so overdue
    // orders never falsely block eligible cards with ALL_CARDS_CAP_REACHED.
    await this.deps.expireStaleOrders(now);

    // Account for the maximum upward unique amount offset (primary +1..+899, overflow +900..+2899 Toman)
    // matching `computeUniquePayableAmount` when checking daily card caps.
    const selectedCard = await this.deps.paymentService.selectCardForTopupWithDailyCaps({
      amountToman: amount + 2_899,
      telegramId: params.telegramId,
      now,
    });
    if (!selectedCard) {
      const activeCards = this.deps.paymentService.getActiveBankCards();
      throw new AutomatedPaymentError(
        activeCards.length > 0 ? 'ALL_CARDS_CAP_REACHED' : 'NO_BANK_CARD'
      );
    }

    const expiryMinutes = forappOrderExpiryMinutes(this.deps.translationService);
    const expiresAt = new Date(now.getTime() + expiryMinutes * 60 * 1000);

    const locale = params.locale ?? 'fa';
    const cardNumber = normalizeCardNumber(selectedCard.cardNumber);
    const cardHolder =
      selectedCard.cardHolder || this.deps.translationService.getSetting('card_holder', '').trim();
    const bankName = selectedCard.bankName || detectIranianBankName(cardNumber, locale) || null;

    const db = getDb();
    return db.transaction(async (tx) => {
      // Lock the user row FOR UPDATE to serialize concurrent ForApp order creation
      // for the same user (preventing races against `payment_orders_forapp_one_pending_per_user`)
      // and atomically enforce card-payment blocklist / min account age under the row lock.
      const [user] = await tx
        .select({
          telegramId: users.telegramId,
          cardPaymentPolicy: users.cardPaymentPolicy,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.telegramId, params.telegramId))
        .for('update')
        .limit(1);
      if (!user) {
        throw new AutomatedPaymentError('USER_NOT_FOUND');
      }
      if (user.cardPaymentPolicy === 'block') {
        throw new AutomatedPaymentError('CARD_PAYMENT_BLOCKED');
      }
      if (user.cardPaymentPolicy !== 'allow') {
        const minAccountDays = cardPaymentMinAccountDays(this.deps.translationService);
        if (minAccountDays > 0 && user.createdAt) {
          const ageDays = (now.getTime() - new Date(user.createdAt).getTime()) / 86_400_000;
          if (ageDays < minAccountDays) {
            throw new AutomatedPaymentError('CARD_PAYMENT_ACCOUNT_TOO_NEW');
          }
        }
      }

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
          maxOffset: 899,
          avoidRoundMultiplesOf: 10,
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
            if (isPgConstraintViolation(err, 'payment_orders_forapp_one_pending_per_user')) {
              await this.deps.cancelPendingForAppOrdersForUser(params.telegramId, tx, now);
              logger.warn(
                { attempt: attempt + 1, telegramId: params.telegramId },
                'ForApp one-pending-per-user constraint raced; re-cancelling prior pending order and retrying'
              );
              continue;
            }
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

    // Pre-DB privacy gate #1: reject non-deposits, non-rial units, or non-positive amounts
    // BEFORE inserting anything into `forapp_deposits` so personal SMS PII (`rawBody`) is never stored.
    if (isDeposit !== true) {
      return {
        statusCode: 200,
        outcome: 'ignored',
        idempotencyKey,
        reason: 'not_deposit',
      };
    }

    if (unit !== 'rial' || amountRial <= 0) {
      return {
        statusCode: 200,
        outcome: 'ignored',
        idempotencyKey,
        reason: unit !== 'rial' ? `unsupported_unit:${unit}` : 'non_positive_amount',
      };
    }

    const depositId = `fad_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const db = getDb();

    const txResult = await db.transaction(async (tx): Promise<ForAppWebhookProcessResult> => {
      const [existingDeposit] = await tx
        .select({ id: forappDeposits.id })
        .from(forappDeposits)
        .where(eq(forappDeposits.idempotencyKey, idempotencyKey))
        .limit(1);

      if (existingDeposit) {
        return {
          statusCode: 200,
          outcome: 'duplicate',
          idempotencyKey,
        };
      }

      const insertDepositRow = async (
        status: ForAppDepositStatus,
        note: string | null
      ): Promise<ForAppDepositRow | null> => {
        const [inserted] = await tx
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
            status,
            note,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({ target: forappDeposits.idempotencyKey })
          .returning();
        return inserted ?? null;
      };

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
        // Re-check idempotency after waiting on any concurrent FOR UPDATE order lock:
        // if a parallel delivery of this exact webhook just settled the order and committed,
        // report `duplicate` cleanly instead of `ignored`.
        const [concurrentDuplicate] = await tx
          .select({ id: forappDeposits.id })
          .from(forappDeposits)
          .where(eq(forappDeposits.idempotencyKey, idempotencyKey))
          .limit(1);
        if (concurrentDuplicate) {
          return {
            statusCode: 200,
            outcome: 'duplicate',
            idempotencyKey,
          };
        }

        // 1b. Optional smart round-amount auto-match (strictly opt-in via `forapp_auto_match_round_amount`).
        // Fires ONLY when:
        //  - Exactly ONE active unexpired pending `forapp_card` order matches `requestedAmount === amountToman`
        //  - Strict bank + card compatibility passes (requiring a recognized SMS bank if multiple distinct-bank cards exist)
        //  - Zero pending/approved manual receipts are linked to that order and order is not superseded
        //  - Credits the exact deposited `amountToman` (`requestedAmount`), NEVER `payableAmount`.
        const autoRoundEnabled = forappAutoMatchRoundAmount(this.deps.translationService);
        if (autoRoundEnabled && amountToman !== null && amountToman > 0) {
          const activeRoundMatches = await tx
            .select()
            .from(paymentOrders)
            .where(
              and(
                eq(paymentOrders.provider, 'forapp_card'),
                eq(paymentOrders.status, 'pending'),
                eq(paymentOrders.requestedAmount, amountToman),
                gt(paymentOrders.expiresAt, now)
              )
            )
            .orderBy(asc(paymentOrders.createdAt))
            .limit(2);

          if (activeRoundMatches.length === 1) {
            const candidate = activeRoundMatches[0]!;
            const activeCards =
              typeof this.deps.paymentService.getActiveBankCards === 'function'
                ? this.deps.paymentService.getActiveBankCards()
                : [];
            const distinctCardBanks = new Set(
              activeCards
                .map(
                  (c) =>
                    canonicalizeIranianBankId(c.bankName) ??
                    canonicalizeIranianBankId(detectIranianBankName(c.cardNumber, 'fa'))
                )
                .filter((b): b is string => Boolean(b))
            );
            const smsBankKnown = Boolean(canonicalizeIranianBankId(bank));
            const bankCertain = distinctCardBanks.size <= 1 || smsBankKnown;
            const bankOk = areIranianBanksCompatible(
              bank,
              candidate.bankName,
              candidate.cardNumber
            );
            const cardOk = isForAppCardCompatible(payload, candidate.cardNumber);
            const meta = parseOrderMetadataObject(candidate.metadata);
            const isSuperseded =
              typeof meta.supersededByReceiptId === 'string' &&
              meta.supersededByReceiptId.trim().length > 0;

            if (bankCertain && bankOk && cardOk && !isSuperseded) {
              // Canonical lock order: `topup_receipts` -> `payment_orders` -> `users`.
              const linkedReceipts = await tx
                .select({ id: topupReceipts.id, status: topupReceipts.status })
                .from(topupReceipts)
                .where(eq(topupReceipts.paymentOrderId, candidate.id))
                .for('update');

              const [lockedRoundOrder] = await tx
                .select()
                .from(paymentOrders)
                .where(
                  and(
                    eq(paymentOrders.id, candidate.id),
                    eq(paymentOrders.provider, 'forapp_card'),
                    eq(paymentOrders.status, 'pending'),
                    gt(paymentOrders.expiresAt, now)
                  )
                )
                .for('update')
                .limit(1);

              const hasActiveReceipt = linkedReceipts.some(
                (r) => r.status === 'pending' || r.status === 'approved'
              );
              if (lockedRoundOrder && !hasActiveReceipt) {
                const insertedRoundDeposit = await insertDepositRow(
                  'unmatched',
                  `auto_round_matched:${lockedRoundOrder.id}`
                );
                if (!insertedRoundDeposit) {
                  return {
                    statusCode: 200,
                    outcome: 'duplicate',
                    idempotencyKey,
                  };
                }

                const credit = await creditWalletInTransaction(tx, {
                  telegramId: lockedRoundOrder.telegramId,
                  amountToman,
                  referenceId: `forapp_order_${lockedRoundOrder.id}`,
                  description: `Smart ForApp round-amount card-to-card top-up (${lockedRoundOrder.id})`,
                  auditAction: 'forapp_topup_round_matched',
                  auditEntityType: 'payment_order',
                  auditEntityId: lockedRoundOrder.id,
                  auditMetadata: {
                    orderId: lockedRoundOrder.id,
                    depositId: insertedRoundDeposit.id,
                    requestedAmount: lockedRoundOrder.requestedAmount,
                    payableAmount: lockedRoundOrder.payableAmount,
                    amountRial,
                    amountToman,
                    bank,
                    cardId: lockedRoundOrder.cardId,
                    matchMode: 'auto_round_amount',
                  },
                  now,
                  rejectCardPaymentBlocked: true,
                });

                if (credit.blockedCardPayment) {
                  await tx
                    .update(forappDeposits)
                    .set({
                      note: `card_payment_blocked:${lockedRoundOrder.id}`,
                      updatedAt: now,
                    })
                    .where(eq(forappDeposits.id, insertedRoundDeposit.id));
                  return {
                    statusCode: 200,
                    outcome: 'unmatched',
                    idempotencyKey,
                    relatedOrder: lockedRoundOrder,
                    deposit: insertedRoundDeposit,
                  };
                }

                const [completedOrder] = await tx
                  .update(paymentOrders)
                  .set({
                    status: 'completed',
                    creditedAmount: amountToman,
                    externalId: insertedRoundDeposit.id,
                    walletTransactionId: credit.walletTransactionId,
                    completedAt: now,
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(paymentOrders.id, lockedRoundOrder.id),
                      eq(paymentOrders.status, 'pending')
                    )
                  )
                  .returning();

                const [matchedDeposit] = await tx
                  .update(forappDeposits)
                  .set({
                    status: 'matched',
                    matchedOrderId: lockedRoundOrder.id,
                    matchedTelegramId: lockedRoundOrder.telegramId,
                    walletTransactionId: credit.walletTransactionId,
                    note: `auto_round_matched:${lockedRoundOrder.id}`,
                    updatedAt: now,
                  })
                  .where(eq(forappDeposits.id, insertedRoundDeposit.id))
                  .returning();

                return {
                  statusCode: 200,
                  outcome: 'matched',
                  matchMode: 'auto_round_amount',
                  idempotencyKey,
                  order: completedOrder ?? {
                    ...lockedRoundOrder,
                    status: 'completed',
                    creditedAmount: amountToman,
                  },
                  deposit: matchedDeposit ?? { ...insertedRoundDeposit, status: 'matched' },
                  creditedAmount: amountToman,
                  balanceAfter: credit.balanceAfter,
                };
              }
            }
          }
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

        const correlatedMatches = correlateForAppDepositCandidates({
          amountRial,
          amountToman,
          now,
          recentOrders,
          bank,
          payload,
          maxCandidates: MAX_FORAPP_CANDIDATES,
        });
        const correlation = correlatedMatches[0] ?? null;

        // Pre-DB privacy gate #2: ignore unrelated personal transfers (including round `% 10 === 0`
        // and odd-Rial deposits that do not strictly correlate to a bot order with compatible bank/card)
        // WITHOUT inserting into `forapp_deposits` (zero rawBody PII stored, zero admin spam).
        if (!correlation) {
          const reason =
            amountToman === null
              ? 'unrelated_odd_rial'
              : isRoundForAppDepositToman(amountToman)
                ? 'round_amount'
                : 'unrelated_deposit';
          return {
            statusCode: 200,
            outcome: 'ignored',
            idempotencyKey,
            reason,
          };
        }

        const note = `${correlation.reason}:${correlation.order.id}`;
        const unmatchedDeposit = await insertDepositRow('unmatched', note);
        if (!unmatchedDeposit) {
          return {
            statusCode: 200,
            outcome: 'duplicate',
            idempotencyKey,
          };
        }
        return {
          statusCode: 200,
          outcome: 'unmatched',
          idempotencyKey,
          relatedOrder: correlation.order,
          correlationReason: correlation.reason,
          deposit: unmatchedDeposit,
        };
      }

      const bankMatches = areIranianBanksCompatible(
        bank,
        matchedOrder.bankName,
        matchedOrder.cardNumber
      );
      const cardMatches = isForAppCardCompatible(payload, matchedOrder.cardNumber);
      if (!bankMatches || !cardMatches) {
        const mismatchReason: ForAppUnmatchedCorrelationReason = !cardMatches
          ? 'card_mismatch'
          : 'bank_mismatch';
        const note = `${mismatchReason}:${matchedOrder.id}`;
        const unmatchedDeposit = await insertDepositRow('unmatched', note);
        if (!unmatchedDeposit) {
          return {
            statusCode: 200,
            outcome: 'duplicate',
            idempotencyKey,
          };
        }
        logger.warn(
          {
            depositId: unmatchedDeposit.id,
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
          correlationReason: mismatchReason,
          deposit: unmatchedDeposit,
        };
      }

      const insertedDeposit = await insertDepositRow('unmatched', null);
      if (!insertedDeposit) {
        return {
          statusCode: 200,
          outcome: 'duplicate',
          idempotencyKey,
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
        rejectCardPaymentBlocked: true,
      });

      if (credit.blockedCardPayment) {
        const [flaggedDeposit] = await tx
          .update(forappDeposits)
          .set({
            note: `card_payment_blocked:${matchedOrder.id}`,
            updatedAt: now,
          })
          .where(eq(forappDeposits.id, insertedDeposit.id))
          .returning();
        logger.warn(
          {
            depositId: insertedDeposit.id,
            orderId: matchedOrder.id,
            telegramId: matchedOrder.telegramId,
          },
          'ForApp deposit matched blocked card-payment user; held as unmatched for manual review'
        );
        return {
          statusCode: 200,
          outcome: 'unmatched',
          idempotencyKey,
          relatedOrder: matchedOrder,
          deposit: flaggedDeposit ?? {
            ...insertedDeposit,
            note: `card_payment_blocked:${matchedOrder.id}`,
            updatedAt: now,
          },
        };
      }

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
        matchMode: 'exact_payable',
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
    } else if (txResult.outcome === 'unmatched' && txResult.deposit) {
      try {
        const enriched = await this.enrichDepositsWithCandidates([txResult.deposit]);
        if (enriched[0]?.candidates && enriched[0].candidates.length > 0) {
          txResult.candidates = enriched[0].candidates;
        }
      } catch {
        // Non-fatal enrichment failure; webhook response & primary relatedOrder remain intact.
      }
    }

    return txResult;
  }

  async enrichDepositsWithCandidates(
    deposits: readonly ForAppDepositRow[]
  ): Promise<EnrichedForAppDeposit[]> {
    if (deposits.length === 0) return [];
    const db = getDb();

    const parsedById = new Map<
      string,
      {
        reason: ForAppUnmatchedCorrelationReason | 'auto_round_matched' | null;
        orderId: string | null;
      }
    >();
    const pinnedOrderIds = new Set<string>();
    const userIdsToLoad = new Set<number>();
    const unmatchedDeposits: ForAppDepositRow[] = [];

    for (const dep of deposits) {
      const parsed = parseForAppDepositNote(dep.note);
      const relatedOrderId = dep.matchedOrderId ?? parsed.orderId;
      parsedById.set(dep.id, { reason: parsed.reason, orderId: relatedOrderId });
      if (relatedOrderId) pinnedOrderIds.add(relatedOrderId);
      if (dep.matchedTelegramId) userIdsToLoad.add(dep.matchedTelegramId);
      if (dep.status === 'unmatched') unmatchedDeposits.push(dep);
    }

    const ordersById = new Map<string, PaymentOrderRow>();
    let recentOrdersPool: PaymentOrderRow[] = [];

    try {
      if (unmatchedDeposits.length > 0) {
        let minMs = Number.POSITIVE_INFINITY;
        let maxMs = 0;
        for (const dep of unmatchedDeposits) {
          const ts = new Date(dep.receivedAt ?? dep.createdAt).getTime();
          if (Number.isFinite(ts)) {
            if (ts < minMs) minMs = ts;
            if (ts > maxMs) maxMs = ts;
          }
        }
        if (Number.isFinite(minMs) && maxMs > 0) {
          const windowStart = new Date(minMs - FORAPP_EXACT_LATE_ORDER_LOOKBACK_MS);
          const windowEnd = new Date(maxMs + 2 * 60 * 60 * 1000);
          recentOrdersPool = await db
            .select()
            .from(paymentOrders)
            .where(
              and(
                eq(paymentOrders.provider, 'forapp_card'),
                gte(paymentOrders.createdAt, windowStart),
                lte(paymentOrders.createdAt, windowEnd)
              )
            )
            .orderBy(desc(paymentOrders.createdAt))
            .limit(120);
          for (const ord of recentOrdersPool) {
            ordersById.set(ord.id, ord);
          }
        }
      }

      const missingPinnedIds = Array.from(pinnedOrderIds).filter((id) => !ordersById.has(id));
      if (missingPinnedIds.length > 0) {
        const extraOrders = await db
          .select()
          .from(paymentOrders)
          .where(inArray(paymentOrders.id, missingPinnedIds));
        for (const ord of extraOrders) {
          ordersById.set(ord.id, ord);
        }
      }
    } catch {
      // Gracefully degrade when secondary order enrichment fails (e.g. minimal unit-test mocks).
    }

    const rawCandidatesByDeposit = new Map<
      string,
      Array<{
        order: PaymentOrderRow;
        reason: ForAppUnmatchedCorrelationReason;
        confidence: 'high' | 'medium';
      }>
    >();
    const candidateOrderIds = new Set<string>();

    for (const dep of unmatchedDeposits) {
      const depTime = new Date(dep.receivedAt ?? dep.createdAt);
      const parsed = parsedById.get(dep.id);
      const list: Array<{
        order: PaymentOrderRow;
        reason: ForAppUnmatchedCorrelationReason;
        confidence: 'high' | 'medium';
      }> = [];
      const seen = new Set<string>();

      // Always surface the originally correlated order first (covers bank_mismatch/card_mismatch too).
      if (parsed?.orderId) {
        const pinned = ordersById.get(parsed.orderId);
        if (pinned && pinned.status !== 'completed') {
          seen.add(pinned.id);
          const reason: ForAppUnmatchedCorrelationReason =
            parsed.reason && parsed.reason !== 'auto_round_matched'
              ? parsed.reason
              : 'exact_requested_amount';
          list.push({
            order: pinned,
            reason,
            confidence:
              reason === 'late_or_cancelled_order' ||
              reason === 'rial_instead_of_toman' ||
              reason === 'extra_zero_rial' ||
              (reason === 'exact_requested_amount' && pinned.status === 'pending')
                ? 'high'
                : 'medium',
          });
        }
      }

      const uncompletedPool = recentOrdersPool.filter((ord) => ord.status !== 'completed');
      const liveMatches = correlateForAppDepositCandidates({
        amountRial: dep.amountRial,
        amountToman: dep.amountToman,
        now: depTime,
        recentOrders: uncompletedPool,
        bank: dep.bank,
        maxCandidates: MAX_FORAPP_CANDIDATES,
      });

      for (const m of liveMatches) {
        if (list.length >= MAX_FORAPP_CANDIDATES) break;
        if (seen.has(m.order.id)) continue;
        seen.add(m.order.id);
        list.push(m);
      }

      // If multiple candidates exist for the same round amount, downgrade confidence to medium.
      if (list.length > 1) {
        for (const item of list) {
          if (item.reason === 'exact_requested_amount') {
            item.confidence = 'medium';
          }
        }
      }

      for (const item of list) {
        candidateOrderIds.add(item.order.id);
        userIdsToLoad.add(item.order.telegramId);
      }
      rawCandidatesByDeposit.set(dep.id, list);
    }

    const usersById = new Map<number, ForAppUserSummary>();
    const receiptsByOrderId = new Map<string, { pending: boolean; approved: boolean }>();

    try {
      const idsToFetch = Array.from(userIdsToLoad);
      if (idsToFetch.length > 0) {
        const userRows = await db
          .select({
            telegramId: users.telegramId,
            firstName: users.firstName,
            lastName: users.lastName,
            username: users.username,
          })
          .from(users)
          .where(inArray(users.telegramId, idsToFetch));
        for (const u of userRows) {
          usersById.set(u.telegramId, {
            telegramId: u.telegramId,
            firstName: u.firstName ?? null,
            lastName: u.lastName ?? null,
            username: u.username ?? null,
          });
        }
      }

      const orderIdsForReceipts = Array.from(candidateOrderIds);
      if (orderIdsForReceipts.length > 0) {
        const receiptRows = await db
          .select({
            paymentOrderId: topupReceipts.paymentOrderId,
            status: topupReceipts.status,
          })
          .from(topupReceipts)
          .where(inArray(topupReceipts.paymentOrderId, orderIdsForReceipts));
        for (const r of receiptRows) {
          if (!r.paymentOrderId) continue;
          const entry = receiptsByOrderId.get(r.paymentOrderId) ?? {
            pending: false,
            approved: false,
          };
          if (r.status === 'pending') entry.pending = true;
          if (r.status === 'approved') entry.approved = true;
          receiptsByOrderId.set(r.paymentOrderId, entry);
        }
      }
    } catch {
      // Non-fatal secondary enrichment failure.
    }

    return deposits.map((dep): EnrichedForAppDeposit => {
      const parsed = parsedById.get(dep.id) ?? { reason: null, orderId: null };
      const depMs = new Date(dep.receivedAt ?? dep.createdAt).getTime();
      const rawCandidates = rawCandidatesByDeposit.get(dep.id) ?? [];

      const candidates: ForAppDepositCandidate[] = rawCandidates.map(
        ({ order, reason, confidence }) => {
          const user = usersById.get(order.telegramId);
          const receiptFlags = receiptsByOrderId.get(order.id);
          const orderCreatedMs = new Date(order.createdAt).getTime();
          const deltaSeconds =
            Number.isFinite(depMs) && Number.isFinite(orderCreatedMs)
              ? Math.max(0, Math.round((depMs - orderCreatedMs) / 1000))
              : 0;
          return {
            orderId: order.id,
            orderShortId: formatPaymentOrderShortId(order.id),
            telegramId: order.telegramId,
            firstName: user?.firstName ?? null,
            lastName: user?.lastName ?? null,
            username: user?.username ?? null,
            orderStatus: order.status,
            requestedAmount: order.requestedAmount,
            payableAmount: order.payableAmount,
            bankName: order.bankName ?? null,
            orderCreatedAt:
              order.createdAt instanceof Date
                ? order.createdAt.toISOString()
                : String(order.createdAt),
            orderExpiresAt:
              order.expiresAt instanceof Date
                ? order.expiresAt.toISOString()
                : String(order.expiresAt),
            deltaSeconds,
            reason,
            confidence,
            hasPendingReceipt: Boolean(receiptFlags?.pending),
            hasApprovedReceipt: Boolean(receiptFlags?.approved),
          };
        }
      );

      const matchedUser = dep.matchedTelegramId
        ? (usersById.get(dep.matchedTelegramId) ?? {
            telegramId: dep.matchedTelegramId,
            firstName: null,
            lastName: null,
            username: null,
          })
        : null;

      return {
        ...dep,
        correlationReason: parsed.reason,
        relatedOrderId: parsed.orderId,
        candidates,
        matchedUser,
      };
    });
  }

  async listDeposits(
    options: {
      page?: number;
      pageSize?: number;
      status?: ForAppDepositStatus | 'all';
      search?: string;
    } = {}
  ): Promise<{
    items: EnrichedForAppDeposit[];
    total: number;
    unmatchedCount: number;
    counts: ForAppDepositCounts;
    page: number;
    totalPages: number;
  }> {
    const safePage = Math.max(1, Math.trunc(options.page ?? 1) || 1);
    const safePageSize = Math.max(1, Math.min(Math.trunc(options.pageSize ?? 10) || 10, 50));
    const status = options.status ?? 'unmatched';
    const rawSearch = options.search ? normalizeDigits(options.search).trim() : '';
    const db = getDb();

    const filters = [];
    if (status === 'matched') {
      // Surface both automatic and manual matched deposits in the "Matched" view.
      filters.push(inArray(forappDeposits.status, ['matched', 'manual_matched']));
    } else if (status !== 'all') {
      filters.push(eq(forappDeposits.status, status));
    }

    if (rawSearch) {
      const escaped = rawSearch.replace(/[%_\\]/gu, (ch) => `\\${ch}`);
      const pattern = `%${escaped}%`;
      const numericSearch = rawSearch.replace(/[,_،٬\s]/gu, '');
      const numericPattern = /^\d+$/u.test(numericSearch) ? `%${numericSearch}%` : null;
      const searchConds = [
        sql`${forappDeposits.id} ILIKE ${pattern} ESCAPE '\\'`,
        sql`COALESCE(${forappDeposits.bank}, '') ILIKE ${pattern} ESCAPE '\\'`,
        sql`COALESCE(${forappDeposits.sender}, '') ILIKE ${pattern} ESCAPE '\\'`,
        sql`COALESCE(${forappDeposits.rawBody}, '') ILIKE ${pattern} ESCAPE '\\'`,
        sql`COALESCE(${forappDeposits.note}, '') ILIKE ${pattern} ESCAPE '\\'`,
        sql`COALESCE(${forappDeposits.matchedOrderId}, '') ILIKE ${pattern} ESCAPE '\\'`,
      ];
      if (numericPattern) {
        searchConds.push(
          sql`CAST(COALESCE(${forappDeposits.amountToman}, 0) AS TEXT) LIKE ${numericPattern}`,
          sql`CAST(${forappDeposits.amountRial} AS TEXT) LIKE ${numericPattern}`,
          sql`CAST(COALESCE(${forappDeposits.matchedTelegramId}, 0) AS TEXT) LIKE ${numericPattern}`
        );
      }
      filters.push(or(...searchConds));
    }

    const whereClause = filters.length > 0 ? and(...filters) : undefined;

    const [[totalRow], statusRows, rawItems] = await Promise.all([
      db.select({ value: count() }).from(forappDeposits).where(whereClause),
      db
        .select({
          status: forappDeposits.status,
          value: count(),
        })
        .from(forappDeposits)
        .groupBy(forappDeposits.status)
        .catch(() => []),
      db
        .select()
        .from(forappDeposits)
        .where(whereClause)
        .orderBy(desc(forappDeposits.createdAt))
        .limit(safePageSize)
        .offset((safePage - 1) * safePageSize),
    ]);

    const counts: ForAppDepositCounts = {
      unmatched: 0,
      matched: 0,
      dismissed: 0,
      ignored: 0,
      all: 0,
    };
    for (const row of statusRows) {
      const val = dbIntegerToSafeNumber(row?.value ?? 0, 'forapp_deposits_status_count');
      counts.all += val;
      if (row.status === 'unmatched') counts.unmatched += val;
      else if (row.status === 'matched' || row.status === 'manual_matched') counts.matched += val;
      else if (row.status === 'dismissed') counts.dismissed += val;
      else if (row.status === 'ignored') counts.ignored += val;
    }

    const total = dbIntegerToSafeNumber(totalRow?.value ?? 0, 'forapp_deposits_total');
    const unmatchedCount = counts.unmatched;
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const effectivePage = Math.min(safePage, totalPages);
    const effectiveRawItems =
      effectivePage !== safePage && total > 0
        ? await db
            .select()
            .from(forappDeposits)
            .where(whereClause)
            .orderBy(desc(forappDeposits.createdAt))
            .limit(safePageSize)
            .offset((effectivePage - 1) * safePageSize)
        : rawItems;
    const items = await this.enrichDepositsWithCandidates(effectiveRawItems);
    return {
      items,
      total,
      unmatchedCount,
      counts,
      page: effectivePage,
      totalPages,
    };
  }

  async getDepositById(depositId: string): Promise<ForAppDepositRow | null> {
    const [row] = await getDb()
      .select()
      .from(forappDeposits)
      .where(eq(forappDeposits.id, depositId))
      .limit(1);
    return row ?? null;
  }

  async getDepositDetail(depositId: string): Promise<EnrichedForAppDeposit | null> {
    const row = await this.getDepositById(depositId);
    if (!row) return null;
    const enriched = await this.enrichDepositsWithCandidates([row]);
    return enriched[0] ?? null;
  }

  async manualMatchDeposit(params: {
    depositId: string;
    targetTelegramId: number;
    adminId: number;
    overrideAmountToman?: number;
    note?: string;
    relatedOrderId?: string | null;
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
      // Only genuinely `unmatched` deposits may be manually matched; `ignored`, `matched`,
      // `manual_matched`, and `dismissed` deposits are strictly rejected.
      // Preserve the specific `RECEIPT_ALREADY_APPROVED` error code when a deposit was
      // auto-dismissed after its linked manual receipt was approved.
      if (deposit.status === 'dismissed' && deposit.note?.startsWith('superseded_by_receipt:')) {
        throw new AutomatedPaymentError('RECEIPT_ALREADY_APPROVED');
      }
      if (deposit.status !== 'unmatched') {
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

      const candidateOrderId =
        params.relatedOrderId?.trim() ||
        deposit.matchedOrderId?.trim() ||
        extractRelatedOrderIdFromDepositNote(deposit.note);

      let matchedOrder: PaymentOrderRow | null = null;
      let pendingLinkedReceipts: Array<{ id: string; telegramId: number; status: string }> = [];

      if (candidateOrderId) {
        // Strict lock order: `topup_receipts` -> `payment_orders` -> `users`, matching
        // `WalletService.approveTopup` so concurrent receipt approval & manual deposit
        // matching serialize cleanly without AB-BA deadlocks or 2x wallet credits (Race B).
        const linkedReceipts = await tx
          .select({
            id: topupReceipts.id,
            telegramId: topupReceipts.telegramId,
            status: topupReceipts.status,
          })
          .from(topupReceipts)
          .where(eq(topupReceipts.paymentOrderId, candidateOrderId))
          .for('update');

        const [orderRow] = await tx
          .select()
          .from(paymentOrders)
          .where(eq(paymentOrders.id, candidateOrderId))
          .for('update')
          .limit(1);

        if (orderRow && orderRow.telegramId === params.targetTelegramId) {
          if (linkedReceipts.some((r) => r.status === 'approved')) {
            throw new AutomatedPaymentError(
              'RECEIPT_ALREADY_APPROVED',
              'A manual top-up receipt for this payment order was already approved'
            );
          }
          if (orderRow.status === 'completed') {
            throw new AutomatedPaymentError(
              'ORDER_ALREADY_COMPLETED',
              'The related payment order has already been completed'
            );
          }
          matchedOrder = orderRow;
          pendingLinkedReceipts = linkedReceipts.filter((r) => r.status === 'pending');
        }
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
          relatedOrderId: matchedOrder?.id ?? null,
          amountRial: deposit.amountRial,
          creditedAmount: derivedToman,
          note: params.note?.trim() || null,
        },
        now,
      });

      let completedOrder: PaymentOrderRow | null = matchedOrder;
      const supersededReceiptIds: string[] = [];

      if (matchedOrder) {
        const [updatedOrder] = await tx
          .update(paymentOrders)
          .set({
            status: 'completed',
            creditedAmount: derivedToman,
            externalId: deposit.id,
            walletTransactionId: credit.walletTransactionId,
            completedAt: now,
            updatedAt: now,
          })
          .where(eq(paymentOrders.id, matchedOrder.id))
          .returning();
        completedOrder = updatedOrder ?? {
          ...matchedOrder,
          status: 'completed',
          creditedAmount: derivedToman,
          externalId: deposit.id,
          walletTransactionId: credit.walletTransactionId,
          completedAt: now,
          updatedAt: now,
        };

        for (const pendingReceipt of pendingLinkedReceipts) {
          const [superseded] = await tx
            .update(topupReceipts)
            .set({ status: 'rejected', reviewedBy: params.adminId, updatedAt: now })
            .where(
              and(eq(topupReceipts.id, pendingReceipt.id), eq(topupReceipts.status, 'pending'))
            )
            .returning({ id: topupReceipts.id });
          if (superseded) {
            supersededReceiptIds.push(superseded.id);
            await tx.insert(auditLogs).values({
              id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
              actorTelegramId: params.adminId,
              action: 'topup_receipt_superseded_by_forapp_match',
              entityType: 'topup_receipt',
              entityId: superseded.id,
              targetTelegramId: params.targetTelegramId,
              metadata: JSON.stringify({
                depositId: deposit.id,
                paymentOrderId: matchedOrder.id,
              }),
            });
          }
        }
      }

      const [updated] = await tx
        .update(forappDeposits)
        .set({
          status: 'manual_matched',
          matchedOrderId: completedOrder?.id ?? deposit.matchedOrderId,
          matchedTelegramId: params.targetTelegramId,
          matchedByAdminId: params.adminId,
          walletTransactionId: credit.walletTransactionId,
          note: params.note?.trim() || deposit.note,
          updatedAt: now,
        })
        .where(and(eq(forappDeposits.id, deposit.id), eq(forappDeposits.status, 'unmatched')))
        .returning();

      const invoiceMessageIds = completedOrder
        ? extractOrderTelegramMessageIds(completedOrder.metadata)
        : [];

      return {
        deposit: updated ?? {
          ...deposit,
          status: 'manual_matched',
          matchedOrderId: completedOrder?.id ?? deposit.matchedOrderId,
          matchedTelegramId: params.targetTelegramId,
        },
        telegramId: params.targetTelegramId,
        userId: params.targetTelegramId,
        creditedAmount: derivedToman,
        balanceAfter: credit.balanceAfter,
        walletTransactionId: credit.walletTransactionId,
        relatedOrderId: completedOrder?.id ?? null,
        relatedOrder: completedOrder,
        invoiceMessageIds,
        invoiceMessageId:
          invoiceMessageIds.length > 0 ? invoiceMessageIds[invoiceMessageIds.length - 1]! : null,
        supersededReceiptIds,
      };
    });

    this.deps.walletService?.invalidateUserCache?.(result.telegramId);

    // Record daily card usage against the linked order's card (or unambiguous active card matching bank).
    let cardIdForUsage = result.relatedOrder?.cardId?.trim() || null;
    if (!cardIdForUsage) {
      const activeCards = this.deps.paymentService.getActiveBankCards();
      const matchedCards = result.deposit.bank
        ? activeCards.filter((card) =>
            areIranianBanksCompatible(result.deposit.bank, card.bankName, card.cardNumber)
          )
        : activeCards;
      if (matchedCards.length === 1) {
        cardIdForUsage = matchedCards[0]!.id;
      }
    }
    if (cardIdForUsage && result.creditedAmount > 0) {
      this.deps.paymentService.recordCardDailyUsage(cardIdForUsage, result.creditedAmount, now);
    }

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

function isPgConstraintViolation(err: unknown, constraintName: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { constraint?: unknown; message?: unknown; cause?: unknown };
  if (rec.constraint === constraintName) return true;
  if (typeof rec.message === 'string' && rec.message.includes(constraintName)) return true;
  if (rec.cause && typeof rec.cause === 'object') {
    const cause = rec.cause as { constraint?: unknown; message?: unknown };
    if (cause.constraint === constraintName) return true;
    if (typeof cause.message === 'string' && cause.message.includes(constraintName)) return true;
  }
  return false;
}
