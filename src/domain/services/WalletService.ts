/**
 * WalletService — handles balances, top-ups, atomic purchase sagas, and post-purchase bonuses.
 *
 * Financial integrity principles:
 *  - Integer minor-units for all amounts (Toman/Rial)
 *  - Strict saga pattern for purchase/renewal:
 *      1. In one DB transaction, insert a `pending` intent and reserve funds
 *         (`balance - reserved_balance >= amount`).
 *      3. Call Rebecca API (with Cloudflare 521 resilience built into RebeccaService/RebeccaApiClient)
 *      4. On API success: DB transaction -> debit wallet (`WHERE balance >= amount`),
 *         mark intent `completed`, write `wallet_transactions` audit log, bind `user_configs`.
 *      5. On API failure: mark intent `failed`, rethrow error (so UI can report "not charged, origin down").
 *      6. On DB commit failure after API success: compensate (delete user from API if new_config),
 *         mark intent `failed`.
 *  - Centralized & Idempotent bonus processing:
 *      - Referral bonus: paid to referrer on first completed purchase only.
 *      - Cashback: auto-credited to buyer's wallet.
 *      - Both use deterministic `referenceId` (`ref_bonus_<intentId>`, `cashback_<intentId>`)
 *        backed by `wallet_transactions.reference_id` UNIQUE constraint to guarantee idempotency.
 */

import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { logger } from '../../infra/logger.js';
import { trackFunnelEvent } from './FunnelTelemetry.js';
import { getDb, type DbTransaction } from '../../infra/db.js';
import {
  users,
  walletTransactions,
  topupReceipts,
  userConfigs,
  auditLogs,
  purchaseIntents,
  paymentOrders,
  forappDeposits,
  type ConfigDisabledReason,
} from '../../infra/schema.js';
import { mergeOrderMetadata } from './automatedPayment/helpers.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import type { SupportedLocale, TranslationService } from './TranslationService.js';
import type { ReferralService } from './ReferralService.js';
import type { PromoService } from './PromoService.js';
import type { UserGroupService } from './UserGroupService.js';
import type { InventoryService } from './InventoryService.js';
import { receiptDuplicatePolicy } from './FeatureSettings.js';
import { dbIntegerToSafeNumber } from './DbNumber.js';
import crypto from 'crypto';
import { WalletPurchaseSaga } from './WalletPurchaseSaga.js';
import type { RebeccaService } from './RebeccaService.js';
import { isRebeccaPanelRegistryAccess, normalizeRebeccaPanelAccess } from './RebeccaPanelAccess.js';

import {
  DuplicateReceiptError,
  PendingTopupReceiptError,
  PurchaseInProgressError,
  TopupVoidError,
  type AdminBalanceAdjustment,
  type DashboardStats,
  type PurchaseSagaParams,
  type PurchaseSagaResult,
  type SubmitTopupReceiptParams as BaseSubmitTopupReceiptParams,
  type SubmitTopupReceiptResult as BaseSubmitTopupReceiptResult,
  type TopupReceiptFingerprint,
  type VoidApprovedTopupParams as BaseVoidApprovedTopupParams,
  type VoidApprovedTopupResult,
  type WalletTransferParams,
  type WalletTransferResult,
} from './WalletContracts.js';
import {
  assertAdminBalanceAdjustment,
  assertPositiveSafeInteger,
  isUniqueViolation,
  sanitizeRegistrationSource,
} from './WalletSupport.js';

const NON_TERMINAL_RESERVATION_INTENT_STATUSES = [
  'pending',
  'reconciliation_required',
  'needs_manual_review',
] as const;

/**
 * Compute the strict minimum wallet balance floor required while `reservedBalance > 0`
 * so every active non-terminal purchase intent retains `balance + intent.creditLimit >= intent.amount`
 * both individually and across the total reserved amount.
 */
async function computeReservedBalanceFloorInTx(
  tx: Pick<DbTransaction, 'select'>,
  telegramId: number,
  reservedBalance: number
): Promise<number> {
  const safeReserved = Math.max(0, reservedBalance);
  if (safeReserved <= 0) return Number.NEGATIVE_INFINITY;

  const activeIntents = await tx
    .select({
      amount: purchaseIntents.amount,
      creditLimit: purchaseIntents.creditLimit,
    })
    .from(purchaseIntents)
    .where(
      and(
        eq(purchaseIntents.telegramId, telegramId),
        inArray(purchaseIntents.status, NON_TERMINAL_RESERVATION_INTENT_STATUSES)
      )
    );

  if (activeIntents.length === 0) {
    // Conservative floor when reservedBalance > 0 without readable intent rows.
    return safeReserved;
  }

  let totalIntentAmount = 0;
  let minSnapshottedCreditLimit = Number.POSITIVE_INFINITY;
  let maxSingleIntentFloor = Number.NEGATIVE_INFINITY;
  for (const intent of activeIntents) {
    const amt = Math.max(0, Number(intent.amount ?? 0));
    const cl = Math.max(0, Number(intent.creditLimit ?? 0));
    totalIntentAmount += amt;
    if (cl < minSnapshottedCreditLimit) minSnapshottedCreditLimit = cl;
    const singleFloor = amt - cl;
    if (singleFloor > maxSingleIntentFloor) maxSingleIntentFloor = singleFloor;
  }

  const totalReserved = Math.max(safeReserved, totalIntentAmount);
  const aggregateFloor = totalReserved - minSnapshottedCreditLimit;
  return Math.max(aggregateFloor, maxSingleIntentFloor);
}

export class PaymentOrderAlreadyCompletedError extends Error {
  readonly code = 'ORDER_ALREADY_COMPLETED';

  constructor(
    public readonly paymentOrderId: string,
    public readonly creditedAmount?: number | null
  ) {
    super(`ORDER_ALREADY_COMPLETED:${paymentOrderId}`);
    this.name = 'PaymentOrderAlreadyCompletedError';
  }
}

export interface SubmitTopupReceiptParams extends BaseSubmitTopupReceiptParams {
  /** Optional automated payment order superseded by this manual fallback receipt. */
  paymentOrderId?: string | null;
}

export interface SubmitTopupReceiptResult extends BaseSubmitTopupReceiptResult {
  paymentOrderId?: string | null;
}

export interface VoidApprovedTopupParams extends Omit<
  BaseVoidApprovedTopupParams,
  'disableConfig'
> {
  disableConfig?: (
    username: string,
    panelId?: string,
    actor?: ConfigDisabledReason
  ) => Promise<void>;
}

export {
  ADMIN_BALANCE_OPERATIONS,
  DuplicateReceiptError,
  PendingTopupReceiptError,
  PurchaseInProgressError,
  PurchaseOutcomePendingError,
  TopupVoidError,
} from './WalletContracts.js';
export type {
  AdminBalanceAdjustment,
  AdminBalanceOperation,
  DashboardStats,
  PurchaseSagaParams,
  PurchaseSagaResult,
  TopupReceiptFingerprint,
  TopupVoidErrorReason,
  VoidApprovedTopupResult,
  WalletTransferParams,
  WalletTransferResult,
} from './WalletContracts.js';

export interface WalletBalanceSummary {
  balance: number;
  reservedBalance: number;
  /** Signed available balance (`balance - reservedBalance`); may be negative when indebted. */
  availableBalance: number;
  /** Strictly non-negative real balance eligible for P2P transfers. */
  transferableBalance: number;
  /** Effective VIP negative credit limit (`>= 0`). */
  creditLimit: number;
  /** Usable spending power for purchases/renewals (`Math.max(0, availableBalance + creditLimit)`). */
  purchasingPower: number;
  /** Current debt amount (`Math.max(0, -balance)`). */
  debtAmount: number;
}

export class WalletService {
  private readonly purchaseSaga: WalletPurchaseSaga;
  private pendingUsernameGrantService?: {
    claimGrantForUser: (
      telegramId: number,
      username?: string | null,
      options?: { isNewUser?: boolean }
    ) => Promise<unknown>;
  };
  private readonly userCache = new Map<
    number,
    { user: typeof users.$inferSelect; expiresAt: number }
  >();
  private readonly accessCacheInvalidationHooks: Array<(telegramId?: number) => void> = [];
  private readonly USER_CACHE_TTL_MS = 60_000; // 60 seconds

  constructor(
    panels: RebeccaPanelRegistry | RebeccaService,
    private translationService: TranslationService,
    private referralService: ReferralService,
    promoService: PromoService,
    private readonly userGroupService?: Pick<
      UserGroupService,
      'getEffectiveUserPolicy' | 'getEffectiveUserPolicyInTx'
    >,
    inventoryService?: Pick<
      InventoryService,
      'reserveInTransaction' | 'commitInTransaction' | 'releaseInTransaction'
    >
  ) {
    this.purchaseSaga = new WalletPurchaseSaga(
      normalizeRebeccaPanelAccess(panels),
      referralService,
      promoService,
      isRebeccaPanelRegistryAccess(panels),
      translationService,
      userGroupService,
      inventoryService
    );
  }

  public setPendingUsernameGrantService(service: {
    claimGrantForUser: (
      telegramId: number,
      username?: string | null,
      options?: { isNewUser?: boolean }
    ) => Promise<unknown>;
  }): void {
    this.pendingUsernameGrantService = service;
  }

  public registerAccessCacheInvalidationHook(hook: (telegramId?: number) => void): void {
    this.accessCacheInvalidationHooks.push(hook);
  }

  private notifyAccessCacheInvalidation(telegramId?: number): void {
    for (const hook of this.accessCacheInvalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // Non-fatal cache invalidation hook error
      }
    }
  }

  public invalidateUserCache(telegramId?: number): void {
    if (telegramId !== undefined) {
      this.userCache.delete(telegramId);
    } else {
      this.userCache.clear();
    }
    this.notifyAccessCacheInvalidation(telegramId);
  }

  private setUserCache(telegramId: number, user: typeof users.$inferSelect): void {
    this.userCache.set(telegramId, {
      user,
      expiresAt: Date.now() + this.USER_CACHE_TTL_MS,
    });
    if (this.userCache.size > 5_000) {
      const oldest = this.userCache.keys().next().value as number | undefined;
      if (oldest !== undefined) this.userCache.delete(oldest);
    }
  }

  async getOrCreateUser(
    telegramId: number,
    username?: string | null,
    firstName?: string | null,
    lastName?: string | null,
    referralCode?: string,
    locale?: SupportedLocale,
    registrationSource = 'telegram'
  ) {
    const now = Date.now();
    const cached = this.userCache.get(telegramId);
    if (cached && now < cached.expiresAt) {
      const current = cached.user;
      const nextUsername = username === undefined ? current.username : username;
      const nextFirstName = firstName === undefined ? current.firstName : firstName;
      const nextLastName = lastName === undefined ? current.lastName : lastName;
      const profileChanged =
        current.username !== nextUsername ||
        current.firstName !== nextFirstName ||
        current.lastName !== nextLastName ||
        Boolean(locale && !current.localeManual && current.locale !== locale);

      if (!profileChanged) {
        return current;
      }
    }

    const db = getDb();
    const existing = await db.select().from(users).where(eq(users.telegramId, telegramId)).limit(1);

    if (existing.length > 0) {
      const current = existing[0]!;
      const nextUsername = username === undefined ? current.username : username;
      const nextFirstName = firstName === undefined ? current.firstName : firstName;
      const nextLastName = lastName === undefined ? current.lastName : lastName;
      const profileChanged =
        current.username !== nextUsername ||
        current.firstName !== nextFirstName ||
        current.lastName !== nextLastName ||
        Boolean(locale && !current.localeManual && current.locale !== locale);

      const lastSeenMs = current.lastSeenAt ? new Date(current.lastSeenAt).getTime() : 0;
      const LAST_SEEN_THROTTLE_MS = 10 * 60 * 1000; // 10 minutes
      const shouldUpdateLastSeen = now - lastSeenMs >= LAST_SEEN_THROTTLE_MS;

      if (!profileChanged && !shouldUpdateLastSeen) {
        this.setUserCache(telegramId, current);
        return current;
      }

      const changes: {
        username?: string | null;
        firstName?: string | null;
        lastName?: string | null;
        locale?: SupportedLocale;
        lastSeenAt?: Date;
        updatedAt: Date;
      } = {
        updatedAt: new Date(now),
      };
      if (current.username !== nextUsername) changes.username = nextUsername;
      if (current.firstName !== nextFirstName) changes.firstName = nextFirstName;
      if (current.lastName !== nextLastName) changes.lastName = nextLastName;
      if (locale && !current.localeManual && current.locale !== locale) changes.locale = locale;
      if (shouldUpdateLastSeen) changes.lastSeenAt = new Date(now);

      const targetUsername =
        'username' in changes && typeof changes.username === 'string' && changes.username.trim()
          ? changes.username.trim()
          : null;

      let updated: typeof users.$inferSelect | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (targetUsername) {
          await db
            .update(users)
            .set({ username: null, updatedAt: new Date(now) })
            .where(
              and(
                ne(users.telegramId, telegramId),
                sql`lower(${users.username}) = lower(${targetUsername})`
              )
            );
        }
        try {
          const [row] = await db
            .update(users)
            .set(changes)
            .where(eq(users.telegramId, telegramId))
            .returning();
          updated = row;
          break;
        } catch (err) {
          if (targetUsername && isUniqueViolation(err)) {
            if (attempt === 0) continue;
            // Under an extreme concurrent username handoff race, persist non-username
            // profile fields cleanly instead of failing user login.
            const fallbackChanges = { ...changes };
            delete fallbackChanges.username;
            const [row] = await db
              .update(users)
              .set(fallbackChanges)
              .where(eq(users.telegramId, telegramId))
              .returning();
            updated = row;
            break;
          }
          throw err;
        }
      }
      let finalUser = updated ?? current;
      if (
        finalUser.username &&
        current.username !== finalUser.username &&
        this.pendingUsernameGrantService
      ) {
        const claimed = await this.pendingUsernameGrantService
          .claimGrantForUser(telegramId, finalUser.username, { isNewUser: false })
          .catch((err) => {
            logger.warn({ err, telegramId }, 'Failed to claim pending username grant on update');
            return null;
          });
        if (claimed) {
          const [refreshed] = await db
            .select()
            .from(users)
            .where(eq(users.telegramId, telegramId))
            .limit(1);
          if (refreshed) finalUser = refreshed;
        }
      }
      this.setUserCache(telegramId, finalUser);
      if (changes.locale !== undefined) {
        this.notifyAccessCacheInvalidation(telegramId);
      }
      return finalUser;
    }

    // The full stored code—not a Telegram ID parsed out of the payload—is
    // verified by ReferralService. An existing user's referrer never changes.
    const validReferrer = await this.referralService.resolveReferrerId(referralCode, telegramId);

    // Multiple /start updates can arrive concurrently. The primary-key
    // conflict is handled by selecting the winner; the highly unlikely random
    // referral-code collision or stale username conflict is retried cleanly.
    const trimmedNewUsername =
      typeof username === 'string' && username.trim() ? username.trim() : null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (trimmedNewUsername) {
        await db
          .update(users)
          .set({ username: null, updatedAt: new Date(now) })
          .where(
            and(
              ne(users.telegramId, telegramId),
              sql`lower(${users.username}) = lower(${trimmedNewUsername})`
            )
          );
      }
      const refCode = `ref_${telegramId}_${crypto.randomBytes(8).toString('hex')}`;
      let newUser: typeof users.$inferSelect | undefined;
      try {
        const [inserted] = await db
          .insert(users)
          .values({
            telegramId,
            username: username ?? null,
            firstName: firstName ?? null,
            lastName: lastName ?? null,
            balance: 0,
            // Telegram does not always supply a language code on a user's first
            // update. Persist the configured product default in that case so
            // background notifications use the same locale as the live UI.
            locale: locale ?? this.translationService.resolveLocale(),
            registrationSource: sanitizeRegistrationSource(registrationSource),
            referralCode: refCode,
            referrerId: validReferrer ?? null,
          })
          .onConflictDoNothing()
          .returning();
        newUser = inserted;
      } catch (err) {
        if (isUniqueViolation(err) && attempt < 2) {
          continue;
        }
        throw err;
      }
      if (newUser) {
        if (validReferrer) {
          trackFunnelEvent('referral_signup');
        }
        let finalUser = newUser;
        if (newUser.username && this.pendingUsernameGrantService) {
          const claimed = await this.pendingUsernameGrantService
            .claimGrantForUser(telegramId, newUser.username, { isNewUser: true })
            .catch((err) => {
              logger.warn({ err, telegramId }, 'Failed to claim pending username grant on signup');
              return null;
            });
          if (claimed) {
            const [refreshed] = await db
              .select()
              .from(users)
              .where(eq(users.telegramId, telegramId))
              .limit(1);
            if (refreshed) finalUser = refreshed;
          }
        }
        this.setUserCache(telegramId, finalUser);
        this.notifyAccessCacheInvalidation(telegramId);
        return finalUser;
      }

      const [winner] = await db
        .select()
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .limit(1);
      if (winner) {
        this.setUserCache(telegramId, winner);
        this.notifyAccessCacheInvalidation(telegramId);
        return winner;
      }
    }

    throw new Error('USER_CREATE_CONFLICT');
  }

  async getBalance(telegramId: number): Promise<number> {
    const db = getDb();
    const res = await db
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.telegramId, telegramId))
      .limit(1);
    return res.length > 0 ? res[0]!.balance : 0;
  }

  /**
   * Spendable balance excluding funds reserved by in-flight purchase intents.
   * Purchase gates must use this (not {@link getBalance}) so a user with
   * reserved funds fails fast instead of burning a 15-minute checkout that
   * the saga later rejects with INSUFFICIENT_BALANCE.
   */
  async getAvailableBalance(telegramId: number): Promise<number> {
    const db = getDb();
    const res = await db
      .select({ balance: users.balance, reservedBalance: users.reservedBalance })
      .from(users)
      .where(eq(users.telegramId, telegramId))
      .limit(1);
    if (res.length === 0) return 0;
    return res[0]!.balance - res[0]!.reservedBalance;
  }

  /**
   * Full balance + VIP credit summary for purchase gates and UI displays.
   * P2P transfer strictly uses `transferableBalance`, while purchases/renewals
   * use `purchasingPower = Math.max(0, balance - reservedBalance + creditLimit)`.
   */
  async getWalletBalanceSummary(telegramId: number): Promise<WalletBalanceSummary> {
    const db = getDb();
    const [row] = await db
      .select({ balance: users.balance, reservedBalance: users.reservedBalance })
      .from(users)
      .where(eq(users.telegramId, telegramId))
      .limit(1);
    const balance = row?.balance ?? 0;
    const reservedBalance = row?.reservedBalance ?? 0;
    const availableBalance = balance - reservedBalance;
    const creditLimit = this.userGroupService
      ? (await this.userGroupService.getEffectiveUserPolicy(telegramId)).creditLimit
      : 0;
    return {
      balance,
      reservedBalance,
      availableBalance,
      transferableBalance: Math.max(0, availableBalance),
      creditLimit,
      purchasingPower: Math.max(0, availableBalance + creditLimit),
      debtAmount: Math.max(0, -balance),
    };
  }

  async getPurchasingPower(telegramId: number): Promise<number> {
    return (await this.getWalletBalanceSummary(telegramId)).purchasingPower;
  }

  /** Backward-compatible set operation used by older admin entry points. */
  async setBalanceAdmin(
    telegramId: number,
    newBalance: number,
    adminId: number,
    description: string
  ): Promise<number> {
    return this.adjustBalanceAdmin({
      telegramId,
      operation: 'set',
      amount: newBalance,
      adminId,
      description,
    });
  }

  /**
   * Perform an administrator wallet operation and write its immutable audit
   * record in the same transaction. The row lock serializes concurrent admin
   * actions with purchase reservations, so no operation can set/deduct below
   * the amount currently reserved by an in-flight purchase.
   */
  async adjustBalanceAdmin(params: AdminBalanceAdjustment): Promise<number> {
    assertAdminBalanceAdjustment(params);
    const db = getDb();
    const balance = await db.transaction(async (tx) => {
      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.telegramId, params.telegramId))
        .for('update')
        .limit(1);
      if (!user) throw new Error('ADMIN_BALANCE_USER_NOT_FOUND');

      const auditDescription = `Admin ${params.adminId}: ${params.operation}; ${params.description}`;
      if (params.referenceId) {
        const [existing] = await tx
          .select({
            telegramId: walletTransactions.telegramId,
            amount: walletTransactions.amount,
            balanceAfter: walletTransactions.balanceAfter,
            type: walletTransactions.type,
            description: walletTransactions.description,
          })
          .from(walletTransactions)
          .where(eq(walletTransactions.referenceId, params.referenceId))
          .limit(1);
        if (existing) {
          const expectedAmount =
            params.operation === 'add'
              ? params.amount
              : params.operation === 'deduct'
                ? -params.amount
                : undefined;
          if (
            existing.telegramId !== params.telegramId ||
            existing.type !== 'admin_adjustment' ||
            existing.description !== auditDescription ||
            (expectedAmount !== undefined && existing.amount !== expectedAmount) ||
            (params.operation === 'set' && existing.balanceAfter !== params.amount)
          ) {
            throw new Error('ADMIN_BALANCE_REFERENCE_CONFLICT');
          }
          return existing.balanceAfter;
        }
      }

      const targetBalance =
        params.operation === 'add'
          ? user.balance + params.amount
          : params.operation === 'deduct'
            ? user.balance - params.amount
            : params.amount;
      if (
        !Number.isSafeInteger(targetBalance) ||
        targetBalance > 9007199254740991 ||
        targetBalance < -9007199254740991
      ) {
        throw new Error('ADMIN_BALANCE_BELOW_RESERVED');
      }

      // Increasing balance (e.g., settling or reducing negative VIP debt) is always safe.
      // Reducing balance must respect active reserved funds using each in-flight intent's
      // snapshotted creditLimit so commit/reconciliation invariants can never break.
      if (targetBalance < user.balance) {
        let effectiveCreditLimit = 0;
        if (this.userGroupService && (targetBalance < 0 || targetBalance < user.reservedBalance)) {
          const policy = await this.userGroupService.getEffectiveUserPolicyInTx(
            tx,
            params.telegramId,
            user
          );
          effectiveCreditLimit = Math.max(0, policy.creditLimit);
        }
        if (user.reservedBalance > 0) {
          const reservedFloor = await computeReservedBalanceFloorInTx(
            tx,
            params.telegramId,
            user.reservedBalance
          );
          if (targetBalance < reservedFloor) {
            throw new Error('ADMIN_BALANCE_BELOW_RESERVED');
          }
        }
        if (params.operation === 'deduct' && targetBalance < -effectiveCreditLimit) {
          throw new Error('ADMIN_BALANCE_BELOW_RESERVED');
        }
      }

      const diff = targetBalance - user.balance;
      if (diff === 0) return user.balance;

      const [updated] = await tx
        .update(users)
        .set({ balance: targetBalance, updatedAt: new Date() })
        .where(eq(users.telegramId, params.telegramId))
        .returning();
      if (!updated) throw new Error('ADMIN_BALANCE_UPDATE_FAILED');

      const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await tx.insert(walletTransactions).values({
        id: txId,
        telegramId: params.telegramId,
        amount: diff,
        balanceAfter: targetBalance,
        type: 'admin_adjustment',
        referenceId: params.referenceId,
        description: auditDescription,
      });
      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.adminId,
        action: `wallet_${params.operation}`,
        entityType: 'user_wallet',
        entityId: String(params.telegramId),
        targetTelegramId: params.telegramId,
        metadata: JSON.stringify({
          amount: params.amount,
          previousBalance: user.balance,
          balanceAfter: targetBalance,
        }),
      });

      return updated.balance;
    });

    this.invalidateUserCache(params.telegramId);
    return balance;
  }

  // Top-up approval by admin
  async approveTopup(
    receiptId: string,
    adminId: number
  ): Promise<{ telegramId: number; amount: number } | null> {
    const db = getDb();
    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const [rec] = await tx
        .update(topupReceipts)
        .set({ status: 'approved', reviewedBy: adminId, updatedAt: now })
        .where(
          sql`${topupReceipts.id} = ${receiptId}
            AND ${topupReceipts.status} = 'pending'
            AND ${topupReceipts.amount} > 0`
        )
        .returning();
      if (!rec) return null;

      // Anti-2x-credit guard (Race B): when this manual receipt is linked to an automated
      // payment order, lock `payment_orders` FOR UPDATE (preserving lock order
      // `topup_receipts` -> `payment_orders` -> `users`). If the order was already settled
      // (auto-matched or manually matched), reject the receipt cleanly without crediting twice.
      if (rec.paymentOrderId) {
        const [linkedOrder] = await tx
          .select({
            id: paymentOrders.id,
            status: paymentOrders.status,
            metadata: paymentOrders.metadata,
          })
          .from(paymentOrders)
          .where(eq(paymentOrders.id, rec.paymentOrderId))
          .for('update')
          .limit(1);

        if (linkedOrder?.status === 'completed') {
          await tx
            .update(topupReceipts)
            .set({ status: 'rejected', reviewedBy: adminId, updatedAt: now })
            .where(eq(topupReceipts.id, rec.id));
          await tx.insert(auditLogs).values({
            id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            actorTelegramId: adminId,
            action: 'topup_receipt_auto_rejected_order_completed',
            entityType: 'topup_receipt',
            entityId: rec.id,
            targetTelegramId: rec.telegramId,
            metadata: JSON.stringify({
              paymentOrderId: rec.paymentOrderId,
              amount: rec.amount,
            }),
          });
          return null;
        }

        if (linkedOrder && linkedOrder.status === 'pending') {
          await tx
            .update(paymentOrders)
            .set({
              status: 'cancelled',
              metadata: mergeOrderMetadata(linkedOrder.metadata, {
                supersededByReceiptId: rec.id,
              }),
              updatedAt: now,
            })
            .where(eq(paymentOrders.id, linkedOrder.id));
        }
      }

      const updatedUsers = await tx
        .update(users)
        .set({ balance: sql`${users.balance} + ${rec.amount}`, updatedAt: now })
        .where(eq(users.telegramId, rec.telegramId))
        .returning();

      const updatedUser = updatedUsers[0];
      if (!updatedUser) {
        // Owner row vanished between receipt submission and approval.
        // Throw to roll back the receipt status change so it stays pending
        // for investigation instead of crediting nobody.
        throw new Error('USER_NOT_FOUND');
      }

      const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await tx.insert(walletTransactions).values({
        id: txId,
        telegramId: rec.telegramId,
        amount: rec.amount,
        balanceAfter: updatedUser.balance,
        type: 'topup',
        referenceId: receiptId,
        description: `Top-up receipt approved by admin ${adminId}`,
      });
      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: adminId,
        action: 'topup_receipt_approved',
        entityType: 'topup_receipt',
        entityId: rec.id,
        targetTelegramId: rec.telegramId,
        metadata: JSON.stringify({
          amount: rec.amount,
          ...(rec.paymentOrderId ? { paymentOrderId: rec.paymentOrderId } : {}),
        }),
      });

      return {
        telegramId: rec.telegramId,
        amount: rec.amount,
        paymentOrderId: rec.paymentOrderId ?? null,
      };
    });
    if (result) {
      this.invalidateUserCache(result.telegramId);
      // Post-commit best-effort cleanup (deadlock-free): dismiss any lingering unmatched
      // ForApp deposit correlated with the same paymentOrderId so admins don't see stale work.
      if (result.paymentOrderId) {
        const orderSuffix = `%:${result.paymentOrderId}`;
        await getDb()
          .update(forappDeposits)
          .set({
            status: 'dismissed',
            matchedByAdminId: adminId,
            note: `superseded_by_receipt:${receiptId}`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(forappDeposits.status, 'unmatched'),
              sql`${forappDeposits.note} LIKE ${orderSuffix}`
            )
          )
          .catch(() => {});
      }
      return { telegramId: result.telegramId, amount: result.amount };
    }
    return null;
  }

  async getPendingReceiptForUser(telegramId: number) {
    const db = getDb();
    const [pending] = await db
      .select()
      .from(topupReceipts)
      .where(and(eq(topupReceipts.telegramId, telegramId), eq(topupReceipts.status, 'pending')))
      .limit(1);
    return pending ?? null;
  }

  async getPendingReceiptCount(): Promise<number> {
    const [row] = await getDb()
      .select({ value: count() })
      .from(topupReceipts)
      .where(eq(topupReceipts.status, 'pending'));
    return Number(row?.value ?? 0);
  }

  async submitTopupReceiptDetailed(
    params: SubmitTopupReceiptParams
  ): Promise<SubmitTopupReceiptResult> {
    const { telegramId, amount, photoFileId } = params;
    const mediaType = params.mediaType ?? 'photo';
    assertPositiveSafeInteger(amount, 'INVALID_TOPUP_AMOUNT');
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0 || !photoFileId.trim()) {
      throw new Error('INVALID_TOPUP_RECEIPT');
    }

    const normalizedFileUniqueId = params.fileUniqueId?.trim() || null;
    const normalizedFileSha256 = params.fileSha256?.trim().toLowerCase() || null;
    const normalizedCardId = params.cardId?.trim() || null;
    const normalizedCardNumber = params.cardNumber?.trim() || null;
    const normalizedPaymentOrderId = params.paymentOrderId?.trim() || null;
    const hasFingerprint = Boolean(normalizedFileUniqueId || normalizedFileSha256);

    const receiptId = `rec_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const now = new Date();
    const duplicateOfReceiptId = await getDb().transaction(async (tx) => {
      // Anti-2x-credit guard (Race A): lock the linked payment_orders row FOR UPDATE BEFORE
      // locking `users` (matching `ForAppProcessor.processWebhook`'s lock order to prevent
      // deadlocks). If the ForApp webhook already settled the order, abort receipt creation.
      let linkedOrder:
        | {
            id: string;
            telegramId: number;
            provider: string;
            status: string;
            creditedAmount: number | null;
            payableAmount: number;
            metadata: string | null;
          }
        | undefined;
      if (normalizedPaymentOrderId) {
        const [orderRow] = await tx
          .select({
            id: paymentOrders.id,
            telegramId: paymentOrders.telegramId,
            provider: paymentOrders.provider,
            status: paymentOrders.status,
            creditedAmount: paymentOrders.creditedAmount,
            payableAmount: paymentOrders.payableAmount,
            metadata: paymentOrders.metadata,
          })
          .from(paymentOrders)
          .where(eq(paymentOrders.id, normalizedPaymentOrderId))
          .for('update')
          .limit(1);

        if (!orderRow || orderRow.telegramId !== telegramId) {
          throw new Error('PAYMENT_ORDER_NOT_FOUND');
        }
        if (orderRow.provider !== 'forapp_card') {
          throw new Error('PAYMENT_ORDER_NOT_FORAPP');
        }
        if (orderRow.status === 'completed') {
          throw new PaymentOrderAlreadyCompletedError(
            orderRow.id,
            orderRow.creditedAmount ?? orderRow.payableAmount
          );
        }
        if (
          orderRow.status === 'confirming' ||
          orderRow.status === 'partially_paid' ||
          orderRow.status === 'failed'
        ) {
          throw new Error('PAYMENT_ORDER_NOT_ELIGIBLE');
        }

        const [alreadyApprovedReceipt] = await tx
          .select({ id: topupReceipts.id })
          .from(topupReceipts)
          .where(
            and(eq(topupReceipts.paymentOrderId, orderRow.id), eq(topupReceipts.status, 'approved'))
          )
          .limit(1);
        if (alreadyApprovedReceipt) {
          throw new PaymentOrderAlreadyCompletedError(
            orderRow.id,
            orderRow.creditedAmount ?? orderRow.payableAmount
          );
        }

        linkedOrder = orderRow;
      }

      // Serialize submissions per wallet owner. This prevents two bot workers
      // from accepting duplicate pending receipts for the same user.
      const [owner] = await tx
        .select({ telegramId: users.telegramId })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .for('update')
        .limit(1);
      if (!owner) throw new Error('USER_NOT_FOUND');
      const [pending] = await tx
        .select({ id: topupReceipts.id })
        .from(topupReceipts)
        .where(and(eq(topupReceipts.telegramId, telegramId), eq(topupReceipts.status, 'pending')))
        .limit(1);
      if (pending) throw new PendingTopupReceiptError(pending.id);

      let matchedDuplicateId: string | null = null;
      if (hasFingerprint) {
        // Acquire deterministic transaction-scoped advisory locks on each non-null
        // fingerprint key in sorted order to close cross-user concurrent replay TOCTOU.
        if (typeof (tx as { execute?: unknown }).execute === 'function') {
          const lockKeys: string[] = [];
          if (normalizedFileUniqueId) {
            lockKeys.push(`uid:${normalizedFileUniqueId}`);
          }
          if (normalizedFileSha256) {
            lockKeys.push(`sha:${normalizedFileSha256}`);
          }
          lockKeys.sort();
          for (const key of lockKeys) {
            await (tx as { execute: (query: SQL) => Promise<unknown> }).execute(
              sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
            );
          }
        }

        const matchConditions: SQL[] = [];
        if (normalizedFileUniqueId) {
          matchConditions.push(eq(topupReceipts.fileUniqueId, normalizedFileUniqueId));
        }
        if (normalizedFileSha256) {
          matchConditions.push(eq(topupReceipts.fileSha256, normalizedFileSha256));
        }
        const duplicateWhere =
          matchConditions.length === 1 ? matchConditions[0]! : or(...matchConditions)!;

        const priorMatches = await tx
          .select({
            id: topupReceipts.id,
            status: topupReceipts.status,
            createdAt: topupReceipts.createdAt,
          })
          .from(topupReceipts)
          .where(
            and(
              duplicateWhere,
              ne(topupReceipts.status, 'rejected'),
              ne(topupReceipts.id, receiptId)
            )
          )
          .orderBy(desc(topupReceipts.createdAt))
          .limit(5);

        const matchedReceipt =
          priorMatches.find((row) => row.status !== 'rejected' && row.id !== receiptId) ?? null;

        if (matchedReceipt) {
          const policy =
            typeof this.translationService?.getSetting === 'function'
              ? receiptDuplicatePolicy(this.translationService)
              : 'warn';
          if (policy === 'block') {
            throw new DuplicateReceiptError(matchedReceipt.id);
          }
          matchedDuplicateId = matchedReceipt.id;
        }
      }

      await tx.insert(topupReceipts).values({
        id: receiptId,
        telegramId,
        amount,
        photoFileId,
        mediaType,
        ...(normalizedFileUniqueId ? { fileUniqueId: normalizedFileUniqueId } : {}),
        ...(normalizedFileSha256 ? { fileSha256: normalizedFileSha256 } : {}),
        ...(matchedDuplicateId ? { duplicateOfReceiptId: matchedDuplicateId } : {}),
        ...(normalizedCardId ? { cardId: normalizedCardId } : {}),
        ...(normalizedCardNumber ? { cardNumber: normalizedCardNumber } : {}),
        ...(linkedOrder ? { paymentOrderId: linkedOrder.id } : {}),
        status: 'pending',
      });

      if (linkedOrder) {
        const nextMetadata = mergeOrderMetadata(linkedOrder.metadata, {
          supersededByReceiptId: receiptId,
        });
        await tx
          .update(paymentOrders)
          .set({
            ...(linkedOrder.status === 'pending' ? { status: 'cancelled' } : {}),
            metadata: nextMetadata,
            updatedAt: now,
          })
          .where(eq(paymentOrders.id, linkedOrder.id));
      }

      return matchedDuplicateId;
    });

    return {
      receiptId,
      duplicateOfReceiptId,
      ...(normalizedPaymentOrderId ? { paymentOrderId: normalizedPaymentOrderId } : {}),
    };
  }

  async submitTopupReceipt(
    telegramId: number,
    amount: number,
    photoFileId: string,
    mediaType: 'photo' | 'document' = 'photo',
    fingerprint?: TopupReceiptFingerprint
  ): Promise<string> {
    const result = await this.submitTopupReceiptDetailed({
      telegramId,
      amount,
      photoFileId,
      mediaType,
      fileUniqueId: fingerprint?.fileUniqueId,
      fileSha256: fingerprint?.fileSha256,
    });
    return result.receiptId;
  }

  async rejectTopup(
    receiptId: string,
    adminId: number,
    reason?: string
  ): Promise<{ telegramId: number } | null> {
    const db = getDb();
    return db.transaction(async (tx) => {
      const [rejected] = await tx
        .update(topupReceipts)
        .set({ status: 'rejected', reviewedBy: adminId, updatedAt: new Date() })
        .where(sql`${topupReceipts.id} = ${receiptId} AND ${topupReceipts.status} = 'pending'`)
        .returning({ id: topupReceipts.id, telegramId: topupReceipts.telegramId });
      if (!rejected) return null;

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: adminId,
        action: reason ? 'topup_receipt_rejected_with_reason' : 'topup_receipt_rejected',
        entityType: 'topup_receipt',
        entityId: rejected.id,
        targetTelegramId: rejected.telegramId,
        metadata: reason ? JSON.stringify({ reason }) : null,
      });
      return { telegramId: rejected.telegramId };
    });
  }

  /**
   * Atomically and idempotently void an approved top-up receipt.
   *
   * - Only `'approved'` receipts can be voided (`'voided'` returns `alreadyVoided: true`;
   *   missing or `'pending'`/`'rejected'` throws `TopupVoidError`).
   * - Deducts up to available free balance (`Math.max(0, balance - reservedBalance)`),
   *   never driving wallet balance negative or below reserved funds.
   * - Writes a deterministic `wallet_transactions` ledger entry (`type: 'topup_void'`,
   *   `referenceId: 'void_<receiptId>'`) and an immutable `audit_logs` record.
   * - When `shortfallAmount > 0` and `disablePurchasedConfigs` is enabled, disables
   *   active configs owned by the user created at or after the receipt's approval/creation time.
   */
  async voidApprovedTopup(params: VoidApprovedTopupParams): Promise<VoidApprovedTopupResult> {
    const receiptId = params.receiptId?.trim();
    if (!receiptId || !Number.isSafeInteger(params.adminId) || params.adminId <= 0) {
      throw new TopupVoidError('not_found', receiptId ?? '');
    }

    const db = getDb();
    const txResult = await db.transaction(async (tx) => {
      const [receipt] = await tx
        .select()
        .from(topupReceipts)
        .where(eq(topupReceipts.id, receiptId))
        .for('update')
        .limit(1);

      if (!receipt) {
        throw new TopupVoidError('not_found', receiptId);
      }
      if (receipt.status === 'voided') {
        return {
          alreadyVoided: true as const,
          receiptId: receipt.id,
          telegramId: receipt.telegramId,
          originalAmount: receipt.amount,
          deductedAmount: 0,
          shortfallAmount: 0,
          balanceAfter: undefined as number | undefined,
          cutoffDate: receipt.createdAt,
        };
      }
      if (receipt.status !== 'approved') {
        throw new TopupVoidError('not_approved', receiptId, receipt.status);
      }

      const [user] = await tx
        .select()
        .from(users)
        .where(eq(users.telegramId, receipt.telegramId))
        .for('update')
        .limit(1);
      if (!user) {
        throw new Error('USER_NOT_FOUND');
      }

      const reserved = Math.max(0, user.reservedBalance ?? 0);
      let reservedFloor = Number.NEGATIVE_INFINITY;
      if (reserved > 0) {
        // Refuse to permanently void a receipt with partial/zero deduction while
        // a purchase saga holds reserved funds; admin can retry once the saga settles.
        if (user.balance - reserved < receipt.amount) {
          throw new Error('TOPUP_VOID_PURCHASE_IN_PROGRESS');
        }
        reservedFloor = await computeReservedBalanceFloorInTx(tx, receipt.telegramId, reserved);
        if (user.balance - receipt.amount < reservedFloor) {
          throw new Error('TOPUP_VOID_PURCHASE_IN_PROGRESS');
        }
      }
      let allowedDebtFloor = 0;
      if (this.userGroupService && user.balance - reserved < receipt.amount) {
        const policy = await this.userGroupService.getEffectiveUserPolicyInTx(
          tx,
          receipt.telegramId,
          user
        );
        const creditLimit = Math.max(0, policy.creditLimit);
        // Inspect the original top-up ledger row to restore any VIP debt that this
        // voided top-up had paid off (even if the user's VIP group later expired).
        const [originalTx] = await tx
          .select({
            amount: walletTransactions.amount,
            balanceAfter: walletTransactions.balanceAfter,
          })
          .from(walletTransactions)
          .where(
            and(
              eq(walletTransactions.telegramId, receipt.telegramId),
              eq(walletTransactions.type, 'topup'),
              eq(walletTransactions.referenceId, receiptId)
            )
          )
          .limit(1);
        const balanceBeforeTopup = originalTx ? originalTx.balanceAfter - originalTx.amount : 0;
        const priorDebt = balanceBeforeTopup < 0 ? -balanceBeforeTopup : 0;
        allowedDebtFloor = -Math.max(creditLimit, priorDebt);
      }
      const effectiveFloor =
        reserved > 0 ? Math.max(allowedDebtFloor + reserved, reservedFloor) : allowedDebtFloor;
      const availableBalance = Math.max(0, user.balance - effectiveFloor);
      const deductedAmount = Math.min(availableBalance, receipt.amount);
      const shortfallAmount = receipt.amount - deductedAmount;
      const balanceAfter = user.balance - deductedAmount;
      const now = new Date();
      const trimmedReason = params.reason?.trim() || null;

      const receiptWithApprovedAt = receipt as typeof receipt & { approvedAt?: Date | null };
      const cutoffDate =
        receiptWithApprovedAt.approvedAt ?? receipt.updatedAt ?? receipt.createdAt ?? now;

      if (deductedAmount > 0) {
        await tx
          .update(users)
          .set({ balance: balanceAfter, updatedAt: now })
          .where(eq(users.telegramId, receipt.telegramId));
      }

      await tx
        .update(topupReceipts)
        .set({
          status: 'voided',
          voidedAt: now,
          voidedBy: params.adminId,
          voidReason: trimmedReason,
          updatedAt: now,
        })
        .where(and(eq(topupReceipts.id, receiptId), eq(topupReceipts.status, 'approved')));

      const txId = `tx_void_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await tx.insert(walletTransactions).values({
        id: txId,
        telegramId: receipt.telegramId,
        amount: deductedAmount > 0 ? -deductedAmount : 0,
        balanceAfter,
        type: 'topup_void',
        referenceId: `void_${receiptId}`,
        description: trimmedReason
          ? `Top-up receipt ${receiptId} voided by admin ${params.adminId}: ${trimmedReason}`
          : `Top-up receipt ${receiptId} voided by admin ${params.adminId}`,
      });

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.adminId,
        action: 'topup_receipt_voided',
        entityType: 'topup_receipt',
        entityId: receipt.id,
        targetTelegramId: receipt.telegramId,
        metadata: JSON.stringify({
          originalAmount: receipt.amount,
          deductedAmount,
          shortfallAmount,
          balanceAfter,
          reason: trimmedReason,
          disablePurchasedConfigs: Boolean(params.disablePurchasedConfigs),
          disabledConfigs: [],
        }),
      });

      return {
        alreadyVoided: false as const,
        receiptId: receipt.id,
        telegramId: receipt.telegramId,
        originalAmount: receipt.amount,
        deductedAmount,
        shortfallAmount,
        balanceAfter,
        cutoffDate,
      };
    });

    if (txResult.alreadyVoided) {
      return {
        receiptId: txResult.receiptId,
        telegramId: txResult.telegramId,
        originalAmount: txResult.originalAmount,
        deductedAmount: 0,
        shortfallAmount: 0,
        disabledConfigs: [],
        alreadyVoided: true,
      };
    }

    this.invalidateUserCache(txResult.telegramId);

    const disabledConfigs: string[] = [];
    if (
      txResult.shortfallAmount > 0 &&
      params.disablePurchasedConfigs &&
      typeof params.disableConfig === 'function'
    ) {
      const renewedSinceCutoffExists = sql`EXISTS (
        SELECT 1 FROM ${purchaseIntents}
        WHERE ${purchaseIntents.telegramId} = ${userConfigs.telegramId}
          AND ${purchaseIntents.panelId} = ${userConfigs.panelId}
          AND ${purchaseIntents.configUsername} = ${userConfigs.configUsername}
          AND ${purchaseIntents.type} = 'renew_config'
          AND ${purchaseIntents.status} = 'completed'
          AND COALESCE(${purchaseIntents.completedAt}, ${purchaseIntents.createdAt}) >= ${txResult.cutoffDate}
      )`;
      const candidateConfigs = await db
        .select({
          id: userConfigs.id,
          telegramId: userConfigs.telegramId,
          panelId: userConfigs.panelId,
          configUsername: userConfigs.configUsername,
          panelStatus: userConfigs.panelStatus,
          createdAt: userConfigs.createdAt,
          renewedAfterCutoff: sql<boolean>`${renewedSinceCutoffExists}`,
        })
        .from(userConfigs)
        .where(
          and(
            eq(userConfigs.telegramId, txResult.telegramId),
            or(gte(userConfigs.createdAt, txResult.cutoffDate), renewedSinceCutoffExists),
            or(
              isNull(userConfigs.panelStatus),
              inArray(userConfigs.panelStatus, ['active', 'on_hold'])
            )
          )
        );

      const cutoffMs = new Date(txResult.cutoffDate).getTime();
      const eligibleConfigs = candidateConfigs.filter((cfg) => {
        const status = cfg.panelStatus ?? 'active';
        if (status === 'disabled' || status === 'deleted' || status === 'expired') {
          return false;
        }
        if (cfg.renewedAfterCutoff) {
          return true;
        }
        if (cfg.createdAt && Number.isFinite(cutoffMs)) {
          const createdMs = new Date(cfg.createdAt).getTime();
          if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
            return false;
          }
        }
        return true;
      });

      for (const cfg of eligibleConfigs) {
        const username =
          cfg.configUsername ?? (cfg as { rebeccaUsername?: string }).rebeccaUsername;
        if (!username) continue;
        try {
          await params.disableConfig(username, cfg.panelId, 'void_receipt');
          disabledConfigs.push(username);
        } catch (err) {
          logger.warn(
            { err, receiptId: txResult.receiptId, username, panelId: cfg.panelId },
            'Failed to disable config purchased after voided top-up'
          );
        }
      }
      if (disabledConfigs.length > 0) {
        this.invalidateUserCache(txResult.telegramId);
      }

      if (disabledConfigs.length > 0) {
        await db.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: params.adminId,
          action: 'topup_receipt_void_configs_disabled',
          entityType: 'topup_receipt',
          entityId: txResult.receiptId,
          targetTelegramId: txResult.telegramId,
          metadata: JSON.stringify({
            receiptId: txResult.receiptId,
            shortfallAmount: txResult.shortfallAmount,
            disabledConfigs,
          }),
        });
      }
    }

    return {
      receiptId: txResult.receiptId,
      telegramId: txResult.telegramId,
      originalAmount: txResult.originalAmount,
      deductedAmount: txResult.deductedAmount,
      shortfallAmount: txResult.shortfallAmount,
      balanceAfter: txResult.balanceAfter,
      disabledConfigs,
      alreadyVoided: false,
    };
  }

  async listPendingTopups(limit = 5) {
    const db = getDb();
    return db
      .select()
      .from(topupReceipts)
      .where(eq(topupReceipts.status, 'pending'))
      .orderBy(desc(topupReceipts.createdAt))
      .limit(limit);
  }

  async listPendingTopupsPage(
    page = 1,
    pageSize = 4
  ): Promise<{
    items: Array<typeof topupReceipts.$inferSelect>;
    total: number;
    page: number;
    totalPages: number;
  }> {
    const safePage = Math.max(1, Math.trunc(page) || 1);
    const safePageSize = Math.max(1, Math.min(Math.trunc(pageSize) || 10, 50));
    const db = getDb();
    const [[totalRow], items] = await Promise.all([
      db.select({ value: count() }).from(topupReceipts).where(eq(topupReceipts.status, 'pending')),
      db
        .select()
        .from(topupReceipts)
        .where(eq(topupReceipts.status, 'pending'))
        .orderBy(desc(topupReceipts.createdAt))
        .limit(safePageSize)
        .offset((safePage - 1) * safePageSize),
    ]);
    const total = Number(totalRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    if (safePage > totalPages) return this.listPendingTopupsPage(totalPages, safePageSize);
    return { items, total, page: safePage, totalPages };
  }

  async getPendingTopup(receiptId: string) {
    const [receipt] = await getDb()
      .select()
      .from(topupReceipts)
      .where(and(eq(topupReceipts.id, receiptId), eq(topupReceipts.status, 'pending')))
      .limit(1);
    return receipt;
  }

  async getTopupById(receiptId: string) {
    const [receipt] = await getDb()
      .select()
      .from(topupReceipts)
      .where(eq(topupReceipts.id, receiptId))
      .limit(1);
    return receipt;
  }

  async getUnifiedTopupById(id: string): Promise<{
    id: string;
    telegramId: number;
    amount: number;
    photoFileId: string;
    mediaType: string;
    fileUniqueId: string | null;
    fileSha256: string | null;
    duplicateOfReceiptId: string | null;
    cardId: string | null;
    cardNumber: string | null;
    status: string;
    reviewedBy: number | null;
    voidedAt: Date | null;
    voidedBy: number | null;
    voidReason: string | null;
    createdAt: Date;
    updatedAt: Date;
    source: 'manual_receipt' | 'forapp_auto' | 'forapp_manual';
    bankName: string | null;
    forappCode: string | null;
    matchedOrderId: string | null;
    rawBody: string | null;
  } | null> {
    const cleanId = id.trim();
    if (!cleanId) return null;

    if (cleanId.toLowerCase().startsWith('fad_')) {
      const [row] = await getDb()
        .select({
          id: forappDeposits.id,
          matchedTelegramId: forappDeposits.matchedTelegramId,
          amountRial: forappDeposits.amountRial,
          amountToman: forappDeposits.amountToman,
          depositStatus: forappDeposits.status,
          bank: forappDeposits.bank,
          code: forappDeposits.code,
          rawBody: forappDeposits.rawBody,
          matchedOrderId: forappDeposits.matchedOrderId,
          matchedByAdminId: forappDeposits.matchedByAdminId,
          createdAt: forappDeposits.createdAt,
          updatedAt: forappDeposits.updatedAt,
          orderCreditedAmount: paymentOrders.creditedAmount,
          orderCardId: paymentOrders.cardId,
          orderCardNumber: paymentOrders.cardNumber,
          orderBankName: paymentOrders.bankName,
        })
        .from(forappDeposits)
        .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
        .where(
          and(
            sql`LOWER(${forappDeposits.id}) = LOWER(${cleanId})`,
            inArray(forappDeposits.status, ['matched', 'manual_matched']),
            isNotNull(forappDeposits.matchedTelegramId)
          )
        )
        .limit(1);
      if (!row || !row.matchedTelegramId) return null;
      const amount =
        row.orderCreditedAmount ?? row.amountToman ?? Math.floor((row.amountRial ?? 0) / 10);
      return {
        id: row.id,
        telegramId: row.matchedTelegramId,
        amount,
        photoFileId: '',
        mediaType: 'forapp',
        fileUniqueId: null,
        fileSha256: null,
        duplicateOfReceiptId: null,
        cardId: row.orderCardId ?? null,
        cardNumber: row.orderCardNumber ?? null,
        status: 'approved',
        reviewedBy: row.matchedByAdminId ?? null,
        voidedAt: null,
        voidedBy: null,
        voidReason: null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        source: row.depositStatus === 'manual_matched' ? 'forapp_manual' : 'forapp_auto',
        bankName: row.orderBankName ?? row.bank ?? null,
        forappCode: row.code ?? null,
        matchedOrderId: row.matchedOrderId ?? null,
        rawBody: row.rawBody ?? null,
      };
    }

    const receipt = await this.getTopupById(cleanId);
    if (!receipt) return null;
    return {
      id: receipt.id,
      telegramId: receipt.telegramId,
      amount: receipt.amount,
      photoFileId: receipt.photoFileId,
      mediaType: receipt.mediaType,
      fileUniqueId: receipt.fileUniqueId ?? null,
      fileSha256: receipt.fileSha256 ?? null,
      duplicateOfReceiptId: receipt.duplicateOfReceiptId ?? null,
      cardId: receipt.cardId ?? null,
      cardNumber: receipt.cardNumber ?? null,
      status: receipt.status,
      reviewedBy: receipt.reviewedBy ?? null,
      voidedAt: receipt.voidedAt ?? null,
      voidedBy: receipt.voidedBy ?? null,
      voidReason: receipt.voidReason ?? null,
      createdAt: receipt.createdAt,
      updatedAt: receipt.updatedAt,
      source: 'manual_receipt',
      bankName: null,
      forappCode: null,
      matchedOrderId: receipt.paymentOrderId ?? null,
      rawBody: null,
    };
  }

  async listTopupsPage(
    options: {
      page?: number;
      pageSize?: number;
      status?: 'pending' | 'approved' | 'rejected' | 'voided' | 'all';
      source?: 'all' | 'manual_receipt' | 'forapp';
      search?: string;
    } = {}
  ): Promise<{
    items: Array<{
      id: string;
      telegramId: number;
      amount: number;
      photoFileId: string;
      mediaType: string;
      fileUniqueId: string | null;
      fileSha256: string | null;
      duplicateOfReceiptId: string | null;
      cardId: string | null;
      cardNumber: string | null;
      status: string;
      reviewedBy: number | null;
      voidedAt: Date | null;
      voidedBy: number | null;
      voidReason: string | null;
      createdAt: Date;
      updatedAt: Date;
      source: 'manual_receipt' | 'forapp_auto' | 'forapp_manual';
      bankName?: string | null;
      forappCode?: string | null;
      matchedOrderId?: string | null;
      rawBody?: string | null;
      user: {
        username: string | null;
        firstName: string | null;
        lastName: string | null;
        balance: number;
      } | null;
      rejectReason?: string | null;
    }>;
    total: number;
    page: number;
    totalPages: number;
    pendingCount: number;
  }> {
    const safePage = Math.max(1, Math.trunc(options.page ?? 1) || 1);
    const safePageSize = Math.max(1, Math.min(Math.trunc(options.pageSize ?? 10) || 10, 50));
    const status = options.status ?? 'pending';
    const sourceFilter = options.source ?? 'all';
    const rawSearch = options.search?.trim() ?? '';
    const search = rawSearch
      .replace(/^[#＃]+/u, '')
      .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
      .trim();

    const db = getDb();
    const includeForApp =
      (status === 'approved' || status === 'all') && sourceFilter !== 'manual_receipt';
    const includeManual = sourceFilter !== 'forapp';

    const buildManualWhere = (): SQL | undefined => {
      const conds: SQL[] = [];
      if (status && status !== 'all') {
        conds.push(eq(topupReceipts.status, status));
      }
      if (search) {
        const escapedSearch = escapeLikePattern(search);
        const isNum = /^\d+$/.test(search);
        if (isNum) {
          const parsedId = Number(search);
          const searchPattern = `%${escapedSearch}%`;
          if (Number.isSafeInteger(parsedId) && parsedId > 0) {
            conds.push(
              or(
                eq(topupReceipts.telegramId, parsedId),
                sql`${topupReceipts.id} ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${topupReceipts.cardNumber}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${topupReceipts.paymentOrderId}, '') ILIKE ${searchPattern} ESCAPE '\\'`
              )!
            );
          } else {
            conds.push(
              or(
                sql`${topupReceipts.id} ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${topupReceipts.cardNumber}, '') ILIKE ${searchPattern} ESCAPE '\\'`
              )!
            );
          }
        } else {
          const cleanUser = search.replace(/^@/, '');
          const searchPattern = `%${escapedSearch}%`;
          const cleanUserPattern = `%${escapeLikePattern(cleanUser)}%`;
          conds.push(
            or(
              sql`${topupReceipts.id} ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`COALESCE(${topupReceipts.paymentOrderId}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`${users.username} ILIKE ${cleanUserPattern} ESCAPE '\\'`,
              sql`${users.firstName} ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`COALESCE(${users.lastName}, '') ILIKE ${searchPattern} ESCAPE '\\'`
            )!
          );
        }
      }
      return conds.length > 0 ? and(...conds) : undefined;
    };

    const buildForAppWhere = (): SQL => {
      const conds: SQL[] = [
        inArray(forappDeposits.status, ['matched', 'manual_matched']),
        isNotNull(forappDeposits.matchedTelegramId),
      ];
      if (search) {
        const escapedSearch = escapeLikePattern(search);
        const isNum = /^\d+$/.test(search);
        const searchPattern = `%${escapedSearch}%`;
        if (isNum) {
          const parsedId = Number(search);
          if (Number.isSafeInteger(parsedId) && parsedId > 0) {
            conds.push(
              or(
                eq(forappDeposits.matchedTelegramId, parsedId),
                sql`${forappDeposits.id} ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${forappDeposits.code}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${forappDeposits.matchedOrderId}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${paymentOrders.cardNumber}, '') ILIKE ${searchPattern} ESCAPE '\\'`
              )!
            );
          } else {
            conds.push(
              or(
                sql`${forappDeposits.id} ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${forappDeposits.code}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
                sql`COALESCE(${paymentOrders.cardNumber}, '') ILIKE ${searchPattern} ESCAPE '\\'`
              )!
            );
          }
        } else {
          const cleanUser = search.replace(/^@/, '');
          const cleanUserPattern = `%${escapeLikePattern(cleanUser)}%`;
          conds.push(
            or(
              sql`${forappDeposits.id} ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`COALESCE(${forappDeposits.bank}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`COALESCE(${paymentOrders.bankName}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`COALESCE(${forappDeposits.code}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`COALESCE(${forappDeposits.matchedOrderId}, '') ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`${users.username} ILIKE ${cleanUserPattern} ESCAPE '\\'`,
              sql`${users.firstName} ILIKE ${searchPattern} ESCAPE '\\'`,
              sql`COALESCE(${users.lastName}, '') ILIKE ${searchPattern} ESCAPE '\\'`
            )!
          );
        }
      }
      return and(...conds)!;
    };

    const selectManualRows = (
      whereClause: SQL | undefined,
      limitCount: number,
      offsetCount: number
    ) =>
      db
        .select({
          id: topupReceipts.id,
          telegramId: topupReceipts.telegramId,
          amount: topupReceipts.amount,
          photoFileId: topupReceipts.photoFileId,
          mediaType: topupReceipts.mediaType,
          fileUniqueId: topupReceipts.fileUniqueId,
          fileSha256: topupReceipts.fileSha256,
          duplicateOfReceiptId: topupReceipts.duplicateOfReceiptId,
          cardId: topupReceipts.cardId,
          cardNumber: topupReceipts.cardNumber,
          paymentOrderId: topupReceipts.paymentOrderId,
          status: topupReceipts.status,
          reviewedBy: topupReceipts.reviewedBy,
          voidedAt: topupReceipts.voidedAt,
          voidedBy: topupReceipts.voidedBy,
          voidReason: topupReceipts.voidReason,
          createdAt: topupReceipts.createdAt,
          updatedAt: topupReceipts.updatedAt,
          username: users.username,
          firstName: users.firstName,
          lastName: users.lastName,
          userBalance: users.balance,
        })
        .from(topupReceipts)
        .leftJoin(users, eq(topupReceipts.telegramId, users.telegramId))
        .where(whereClause)
        .orderBy(desc(topupReceipts.createdAt), desc(topupReceipts.id))
        .limit(limitCount)
        .offset(offsetCount);

    const selectForAppRows = (whereClause: SQL, limitCount: number, offsetCount: number) =>
      db
        .select({
          id: forappDeposits.id,
          matchedTelegramId: forappDeposits.matchedTelegramId,
          amountRial: forappDeposits.amountRial,
          amountToman: forappDeposits.amountToman,
          depositStatus: forappDeposits.status,
          bank: forappDeposits.bank,
          code: forappDeposits.code,
          rawBody: forappDeposits.rawBody,
          matchedOrderId: forappDeposits.matchedOrderId,
          matchedByAdminId: forappDeposits.matchedByAdminId,
          createdAt: forappDeposits.createdAt,
          updatedAt: forappDeposits.updatedAt,
          orderCreditedAmount: paymentOrders.creditedAmount,
          orderCardId: paymentOrders.cardId,
          orderCardNumber: paymentOrders.cardNumber,
          orderBankName: paymentOrders.bankName,
          username: users.username,
          firstName: users.firstName,
          lastName: users.lastName,
          userBalance: users.balance,
        })
        .from(forappDeposits)
        .leftJoin(users, eq(forappDeposits.matchedTelegramId, users.telegramId))
        .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
        .where(whereClause)
        .orderBy(desc(forappDeposits.createdAt), desc(forappDeposits.id))
        .limit(limitCount)
        .offset(offsetCount);

    const mapForAppRow = (r: Awaited<ReturnType<typeof selectForAppRows>>[number]) => ({
      id: r.id,
      telegramId: r.matchedTelegramId ?? 0,
      amount: r.orderCreditedAmount ?? r.amountToman ?? Math.floor((r.amountRial ?? 0) / 10),
      photoFileId: '',
      mediaType: 'forapp',
      fileUniqueId: null,
      fileSha256: null,
      duplicateOfReceiptId: null,
      cardId: r.orderCardId ?? null,
      cardNumber: r.orderCardNumber ?? null,
      status: 'approved',
      reviewedBy: r.matchedByAdminId ?? null,
      voidedAt: null,
      voidedBy: null,
      voidReason: null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      source: (r.depositStatus === 'manual_matched' ? 'forapp_manual' : 'forapp_auto') as
        'forapp_auto' | 'forapp_manual',
      bankName: r.orderBankName ?? r.bank ?? null,
      forappCode: r.code ?? null,
      matchedOrderId: r.matchedOrderId ?? null,
      rawBody: r.rawBody ?? null,
      user:
        r.firstName !== null || r.username !== null || r.userBalance !== null
          ? {
              username: r.username,
              firstName: r.firstName,
              lastName: r.lastName,
              balance: r.userBalance ?? 0,
            }
          : null,
      rejectReason: null,
    });

    const loadRejectReasons = async (
      rows: Array<{ id: string; status: string }>
    ): Promise<Map<string, string>> => {
      const rejectedIds = rows.filter((r) => r.status === 'rejected').map((r) => r.id);
      const rejectReasons = new Map<string, string>();
      if (rejectedIds.length > 0) {
        const logs = await db
          .select({ entityId: auditLogs.entityId, metadata: auditLogs.metadata })
          .from(auditLogs)
          .where(
            and(eq(auditLogs.entityType, 'topup_receipt'), inArray(auditLogs.entityId, rejectedIds))
          );
        for (const log of logs) {
          if (log.entityId && log.metadata) {
            try {
              const parsed =
                typeof log.metadata === 'string' ? JSON.parse(log.metadata) : log.metadata;
              if (parsed && typeof parsed === 'object' && parsed.reason) {
                rejectReasons.set(log.entityId, String(parsed.reason));
              }
            } catch {
              // ignore malformed audit metadata
            }
          }
        }
      }
      return rejectReasons;
    };

    const mapManualRow = (
      r: Awaited<ReturnType<typeof selectManualRows>>[number],
      rejectReasons: Map<string, string>
    ) => ({
      id: r.id,
      telegramId: r.telegramId,
      amount: r.amount,
      photoFileId: r.photoFileId,
      mediaType: r.mediaType,
      fileUniqueId: r.fileUniqueId ?? null,
      fileSha256: r.fileSha256 ?? null,
      duplicateOfReceiptId: r.duplicateOfReceiptId ?? null,
      cardId: r.cardId ?? null,
      cardNumber: r.cardNumber ?? null,
      status: r.status,
      reviewedBy: r.reviewedBy,
      voidedAt: r.voidedAt ?? null,
      voidedBy: r.voidedBy ?? null,
      voidReason: r.voidReason ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      source: 'manual_receipt' as const,
      bankName: null,
      forappCode: null,
      matchedOrderId: r.paymentOrderId ?? null,
      rawBody: null,
      user:
        r.firstName !== null || r.username !== null || r.userBalance !== null
          ? {
              username: r.username,
              firstName: r.firstName,
              lastName: r.lastName,
              balance: r.userBalance ?? 0,
            }
          : null,
      rejectReason: rejectReasons.get(r.id) ?? null,
    });

    // Fast path 1: ForApp-only filter on non-approved status returns empty
    if (!includeManual && !includeForApp) {
      const [pendingRow] = await db
        .select({ value: count() })
        .from(topupReceipts)
        .where(eq(topupReceipts.status, 'pending'));
      return {
        items: [],
        total: 0,
        page: 1,
        totalPages: 1,
        pendingCount: Number(pendingRow?.value ?? 0),
      };
    }

    // Fast path 2: Manual receipts only (`pending`, `rejected`, `voided`, or `source: 'manual_receipt'`)
    if (includeManual && !includeForApp) {
      const whereClause = buildManualWhere();
      const [[totalRow], [pendingRow], rawRows] = await Promise.all([
        db
          .select({ value: count() })
          .from(topupReceipts)
          .leftJoin(users, eq(topupReceipts.telegramId, users.telegramId))
          .where(whereClause),
        db
          .select({ value: count() })
          .from(topupReceipts)
          .where(eq(topupReceipts.status, 'pending')),
        selectManualRows(whereClause, safePageSize, (safePage - 1) * safePageSize),
      ]);

      const total = Number(totalRow?.value ?? 0);
      const pendingCount = Number(pendingRow?.value ?? 0);
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      if (safePage > totalPages) {
        return this.listTopupsPage({ ...options, page: totalPages, pageSize: safePageSize });
      }

      const rejectReasons = await loadRejectReasons(rawRows);
      return {
        items: rawRows.map((r) => mapManualRow(r, rejectReasons)),
        total,
        page: safePage,
        totalPages,
        pendingCount,
      };
    }

    // Fast path 3: ForApp confirmed deposits only (`source: 'forapp'`)
    if (!includeManual && includeForApp) {
      const forAppWhere = buildForAppWhere();
      const [[forAppTotalRow], [pendingRow], forAppRows] = await Promise.all([
        db
          .select({ value: count() })
          .from(forappDeposits)
          .leftJoin(users, eq(forappDeposits.matchedTelegramId, users.telegramId))
          .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
          .where(forAppWhere),
        db
          .select({ value: count() })
          .from(topupReceipts)
          .where(eq(topupReceipts.status, 'pending')),
        selectForAppRows(forAppWhere, safePageSize, (safePage - 1) * safePageSize),
      ]);

      const total = Number(forAppTotalRow?.value ?? 0);
      const pendingCount = Number(pendingRow?.value ?? 0);
      const totalPages = Math.max(1, Math.ceil(total / safePageSize));
      if (safePage > totalPages) {
        return this.listTopupsPage({ ...options, page: totalPages, pageSize: safePageSize });
      }
      return {
        items: forAppRows.map(mapForAppRow),
        total,
        page: safePage,
        totalPages,
        pendingCount,
      };
    }

    // Unified path: Manual receipts + confirmed ForApp card-to-card deposits (`approved` or `all`)
    const manualWhere = buildManualWhere();
    const forAppWhere = buildForAppWhere();

    const [[manualTotalRow], [pendingRow], [forAppTotalRow]] = await Promise.all([
      db
        .select({ value: count() })
        .from(topupReceipts)
        .leftJoin(users, eq(topupReceipts.telegramId, users.telegramId))
        .where(manualWhere),
      db.select({ value: count() }).from(topupReceipts).where(eq(topupReceipts.status, 'pending')),
      db
        .select({ value: count() })
        .from(forappDeposits)
        .leftJoin(users, eq(forappDeposits.matchedTelegramId, users.telegramId))
        .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
        .where(forAppWhere),
    ]);

    const manualTotal = Number(manualTotalRow?.value ?? 0);
    const forAppTotal = Number(forAppTotalRow?.value ?? 0);
    const total = manualTotal + forAppTotal;
    const pendingCount = Number(pendingRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const effectivePage = Math.min(safePage, totalPages);
    const pageStart = (effectivePage - 1) * safePageSize;

    if (total === 0) {
      return { items: [], total: 0, page: 1, totalPages: 1, pendingCount };
    }

    if (forAppTotal === 0) {
      const manualRows = await selectManualRows(manualWhere, safePageSize, pageStart);
      const rejectReasons = await loadRejectReasons(manualRows);
      return {
        items: manualRows.map((r) => mapManualRow(r, rejectReasons)),
        total,
        page: effectivePage,
        totalPages,
        pendingCount,
      };
    }

    if (manualTotal === 0) {
      const forAppRows = await selectForAppRows(forAppWhere, safePageSize, pageStart);
      return {
        items: forAppRows.map(mapForAppRow),
        total,
        page: effectivePage,
        totalPages,
        pendingCount,
      };
    }

    const windowLimit = effectivePage * safePageSize;
    const [manualRows, forAppRows] = await Promise.all([
      selectManualRows(manualWhere, Math.min(windowLimit, manualTotal), 0),
      selectForAppRows(forAppWhere, Math.min(windowLimit, forAppTotal), 0),
    ]);

    const rejectReasons = await loadRejectReasons(manualRows);
    const merged = [
      ...manualRows.map((r) => mapManualRow(r, rejectReasons)),
      ...forAppRows.map(mapForAppRow),
    ].sort((a, b) => {
      const timeDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

    return {
      items: merged.slice(pageStart, pageStart + safePageSize),
      total,
      page: effectivePage,
      totalPages,
      pendingCount,
    };
  }

  async batchApproveTopups(
    receiptIds: string[],
    adminId: number
  ): Promise<{
    approvedCount: number;
    results: Array<{ id: string; telegramId: number; amount: number }>;
  }> {
    const results: Array<{ id: string; telegramId: number; amount: number }> = [];
    for (const id of receiptIds) {
      try {
        const res = await this.approveTopup(id, adminId);
        if (res) {
          results.push({ id, telegramId: res.telegramId, amount: res.amount });
        }
      } catch (err) {
        logger.error({ err, receiptId: id }, 'Failed to approve receipt in batch');
      }
    }
    return { approvedCount: results.length, results };
  }

  async getDashboardStats(): Promise<DashboardStats> {
    const db = getDb();
    const now = new Date();
    const IRAN_TZ_OFFSET_MS = 3.5 * 60 * 60 * 1000;
    const tehranNowMs = now.getTime() + IRAN_TZ_OFFSET_MS;
    const tehranDayStartMs = tehranNowMs - (tehranNowMs % (24 * 60 * 60 * 1000));
    const dayStart = new Date(tehranDayStartMs - IRAN_TZ_OFFSET_MS);
    const weekStart = new Date(dayStart.getTime() - 6 * 24 * 60 * 60 * 1000);
    const tehranNow = new Date(tehranNowMs);
    const monthStart = new Date(
      Date.UTC(tehranNow.getUTCFullYear(), tehranNow.getUTCMonth(), 1) - IRAN_TZ_OFFSET_MS
    );
    const netTopupRevenueSum = (since: Date) =>
      db
        .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
        .from(walletTransactions)
        .where(
          sql`${walletTransactions.type} = 'topup'
            AND ${walletTransactions.amount} > 0
            AND ${walletTransactions.createdAt} >= ${since}
            AND NOT EXISTS (
              SELECT 1 FROM ${topupReceipts}
              WHERE ${topupReceipts.id} = ${walletTransactions.referenceId}
                AND ${topupReceipts.status} = 'voided'
            )
            AND NOT EXISTS (
              SELECT 1 FROM wallet_transactions AS wt_void
              WHERE wt_void.type = 'topup_void'
                AND wt_void.reference_id = ('void_' || ${walletTransactions.referenceId})
            )`
        );
    const netSalesSum = () =>
      db
        .select({ value: sql<number>`COALESCE(SUM(ABS(${walletTransactions.amount})), 0)` })
        .from(walletTransactions)
        .where(
          sql`${walletTransactions.type} = 'purchase'
            AND ${walletTransactions.amount} < 0
            AND NOT EXISTS (
              SELECT 1 FROM ${purchaseIntents}
              WHERE ${purchaseIntents.id} = ${walletTransactions.referenceId}
                AND ${purchaseIntents.status} = 'refunded'
            )
            AND NOT EXISTS (
              SELECT 1 FROM wallet_transactions AS wt_ref
              WHERE wt_ref.type = 'refund'
                AND wt_ref.reference_id = ('refund_' || ${walletTransactions.referenceId})
            )`
        );
    const [
      [userCount],
      [purchaseTotal],
      [dailyRevenue],
      [weeklyRevenue],
      [monthlyRevenue],
      [referralTotal],
      [cashbackTotal],
      [activeSubscriptions],
      [inactiveSubscriptions],
      [pendingReceipts],
    ] = await Promise.all([
      db.select({ value: count() }).from(users),
      netSalesSum(),
      netTopupRevenueSum(dayStart),
      netTopupRevenueSum(weekStart),
      netTopupRevenueSum(monthStart),
      db
        .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
        .from(walletTransactions)
        .where(eq(walletTransactions.type, 'referral_bonus')),
      db
        .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
        .from(walletTransactions)
        .where(eq(walletTransactions.type, 'cashback')),
      db
        .select({ value: sql<number>`COALESCE(SUM(${users.activeSubscriptionCount}), 0)` })
        .from(users),
      db
        .select({ value: count() })
        .from(userConfigs)
        .where(
          sql`${userConfigs.panelStatus} IS NOT NULL AND ${userConfigs.panelStatus} <> 'active'`
        ),
      db.select({ value: count() }).from(topupReceipts).where(eq(topupReceipts.status, 'pending')),
    ]);
    return {
      totalUsers: dbIntegerToSafeNumber(userCount?.value ?? 0, 'dashboard_total_users'),
      totalSales: Math.max(
        0,
        dbIntegerToSafeNumber(purchaseTotal?.value ?? 0, 'dashboard_total_sales')
      ),
      dailyRevenue: Math.max(
        0,
        dbIntegerToSafeNumber(dailyRevenue?.value ?? 0, 'dashboard_daily_revenue')
      ),
      weeklyRevenue: Math.max(
        0,
        dbIntegerToSafeNumber(weeklyRevenue?.value ?? 0, 'dashboard_weekly_revenue')
      ),
      monthlyRevenue: Math.max(
        0,
        dbIntegerToSafeNumber(monthlyRevenue?.value ?? 0, 'dashboard_monthly_revenue')
      ),
      totalReferralBonus: dbIntegerToSafeNumber(
        referralTotal?.value ?? 0,
        'dashboard_referral_bonus'
      ),
      totalCashback: dbIntegerToSafeNumber(cashbackTotal?.value ?? 0, 'dashboard_cashback'),
      activeSubscriptions: dbIntegerToSafeNumber(
        activeSubscriptions?.value ?? 0,
        'dashboard_active_subscriptions'
      ),
      inactiveSubscriptions: dbIntegerToSafeNumber(
        inactiveSubscriptions?.value ?? 0,
        'dashboard_inactive_subscriptions'
      ),
      pendingReceipts: dbIntegerToSafeNumber(
        pendingReceipts?.value ?? 0,
        'dashboard_pending_receipts'
      ),
    };
  }

  // Purchase orchestration lives in WalletPurchaseSaga so balance/top-up
  // operations stay independent from remote mutation/reconciliation logic.
  async executePurchaseSaga(params: PurchaseSagaParams): Promise<PurchaseSagaResult> {
    try {
      const result = await this.purchaseSaga.execute(params);
      this.invalidateUserCache(params.telegramId);
      return result;
    } catch (err) {
      if (!(err instanceof PurchaseInProgressError)) {
        this.invalidateUserCache(params.telegramId);
      }
      throw err;
    }
  }

  /**
   * Atomically transfer wallet funds from one user to another.
   *
   * Financial integrity guarantees:
   *  - Sender and recipient rows are locked in ascending telegram_id order (FOR UPDATE)
   *    to completely prevent database deadlocks and double-spending.
   *  - Validates balance - reservedBalance >= amount so in-flight purchases are protected.
   *  - Writes immutable auditLog and two wallet_transactions entries (transfer_sent and transfer_received)
   *    in the same database transaction.
   *  - Optional referenceId ensures deterministic idempotent transfers.
   */
  async transferBalance(params: WalletTransferParams): Promise<WalletTransferResult> {
    if (params.fromTelegramId === params.toTelegramId) {
      throw new Error('TRANSFER_TO_SELF');
    }
    assertPositiveSafeInteger(params.amount, 'INVALID_TRANSFER_AMOUNT');

    const db = getDb();
    const transferResult = await db.transaction(async (tx) => {
      // Deterministic lock order by telegramId (ascending) to prevent deadlocks
      const [firstId, secondId] =
        params.fromTelegramId < params.toTelegramId
          ? [params.fromTelegramId, params.toTelegramId]
          : [params.toTelegramId, params.fromTelegramId];

      const [firstUser] = await tx
        .select()
        .from(users)
        .where(eq(users.telegramId, firstId))
        .for('update')
        .limit(1);

      const [secondUser] = await tx
        .select()
        .from(users)
        .where(eq(users.telegramId, secondId))
        .for('update')
        .limit(1);

      const fromUser = firstUser?.telegramId === params.fromTelegramId ? firstUser : secondUser;
      const toUser = firstUser?.telegramId === params.toTelegramId ? firstUser : secondUser;

      if (!fromUser) throw new Error('USER_NOT_FOUND');
      if (fromUser.isBanned) throw new Error('SENDER_BANNED');
      if (!toUser) throw new Error('TRANSFER_TARGET_NOT_FOUND');
      if (toUser.isBanned) throw new Error('TRANSFER_TARGET_BANNED');

      // Check available balance (excluding reserved funds for active purchases)
      const availableBalance = fromUser.balance - fromUser.reservedBalance;
      if (availableBalance < params.amount) {
        throw new Error('INSUFFICIENT_BALANCE');
      }

      const fromBalanceAfter = fromUser.balance - params.amount;
      const toBalanceAfter = toUser.balance + params.amount;

      if (!Number.isSafeInteger(fromBalanceAfter) || fromBalanceAfter < 0) {
        throw new Error('INSUFFICIENT_BALANCE');
      }
      if (!Number.isSafeInteger(toBalanceAfter) || toBalanceAfter > 9007199254740991) {
        throw new Error('BALANCE_OVERFLOW');
      }

      const sentRefId = params.referenceId ? `transfer_sent_${params.referenceId}` : undefined;
      const recvRefId = params.referenceId ? `transfer_recv_${params.referenceId}` : undefined;

      if (sentRefId) {
        const [existing] = await tx
          .select({ id: walletTransactions.id })
          .from(walletTransactions)
          .where(eq(walletTransactions.referenceId, sentRefId))
          .limit(1);
        if (existing) {
          throw new Error('TRANSFER_ALREADY_PROCESSED');
        }
      }

      await tx
        .update(users)
        .set({ balance: fromBalanceAfter, updatedAt: new Date() })
        .where(eq(users.telegramId, params.fromTelegramId));

      await tx
        .update(users)
        .set({ balance: toBalanceAfter, updatedAt: new Date() })
        .where(eq(users.telegramId, params.toTelegramId));

      const txIdSender = `tx_ts_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const txIdRecipient = `tx_tr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      const senderDesc = params.description?.trim()
        ? `Transfer to ${params.toTelegramId}: ${params.description.trim()}`
        : `Transfer to ${params.toTelegramId}`;
      const recipientDesc = params.description?.trim()
        ? `Transfer from ${params.fromTelegramId}: ${params.description.trim()}`
        : `Transfer from ${params.fromTelegramId}`;

      await tx.insert(walletTransactions).values({
        id: txIdSender,
        telegramId: params.fromTelegramId,
        amount: -params.amount,
        balanceAfter: fromBalanceAfter,
        type: 'transfer_sent',
        referenceId: sentRefId,
        description: senderDesc,
      });

      await tx.insert(walletTransactions).values({
        id: txIdRecipient,
        telegramId: params.toTelegramId,
        amount: params.amount,
        balanceAfter: toBalanceAfter,
        type: 'transfer_received',
        referenceId: recvRefId,
        description: recipientDesc,
      });

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.fromTelegramId,
        action: 'wallet_transfer',
        entityType: 'user_wallet',
        entityId: String(params.fromTelegramId),
        targetTelegramId: params.toTelegramId,
        metadata: JSON.stringify({
          amount: params.amount,
          fromTelegramId: params.fromTelegramId,
          toTelegramId: params.toTelegramId,
          fromBalanceAfter,
          toBalanceAfter,
          txIdSender,
          txIdRecipient,
        }),
      });

      return {
        success: true,
        fromTelegramId: params.fromTelegramId,
        toTelegramId: params.toTelegramId,
        amount: params.amount,
        fromBalanceAfter,
        toBalanceAfter,
        txIdSender,
        txIdRecipient,
      };
    });

    this.invalidateUserCache(params.fromTelegramId);
    this.invalidateUserCache(params.toTelegramId);
    return transferResult;
  }

  /**
   * List paginated wallet transactions for a specific user with optional category filtering.
   */
  async listTransactionsForUser(
    telegramId: number,
    page = 1,
    pageSize = 5,
    filter?: 'all' | 'topup' | 'purchase' | 'rewards' | 'transfer'
  ): Promise<{
    transactions: Array<typeof walletTransactions.$inferSelect>;
    total: number;
    totalPages: number;
    page: number;
  }> {
    const db = getDb();
    const safePageSize = Math.max(1, Math.min(Math.trunc(pageSize) || 5, 50));

    const typeGroups: Record<string, string[]> = {
      topup: ['topup', 'topup_void', 'admin_credit', 'admin_debit', 'admin_adjustment'],
      purchase: ['purchase', 'refund'],
      rewards: ['lucky_wheel', 'referral_bonus', 'cashback', 'promo'],
      transfer: ['transfer_sent', 'transfer_received'],
    };
    const allowedTypes = filter && filter !== 'all' ? typeGroups[filter] : undefined;
    const whereClause = allowedTypes
      ? and(
          eq(walletTransactions.telegramId, telegramId),
          inArray(walletTransactions.type, allowedTypes)
        )
      : eq(walletTransactions.telegramId, telegramId);

    const [countRes] = await db
      .select({ count: sql<number>`count(*)` })
      .from(walletTransactions)
      .where(whereClause);
    const total = Number(countRes?.count ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const requestedPage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
    const safePage = Math.min(requestedPage, totalPages);
    const rows = await db
      .select()
      .from(walletTransactions)
      .where(whereClause)
      .orderBy(desc(walletTransactions.createdAt))
      .limit(safePageSize)
      .offset((safePage - 1) * safePageSize);
    return { transactions: rows, total, totalPages, page: safePage };
  }
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}
