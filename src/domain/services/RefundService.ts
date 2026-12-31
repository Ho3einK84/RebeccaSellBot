import crypto from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { NodePgTransaction } from 'drizzle-orm/node-postgres';
import { getDb } from '../../infra/db.js';
import type * as schema from '../../infra/schema.js';
import {
  auditLogs,
  codeRedemptions,
  notificationDeliveries,
  promoCodes,
  purchaseGiftGrants,
  purchaseIntents,
  referralFraudFlags,
  refundIntents,
  userConfigs,
  users,
  walletTransactions,
} from '../../infra/schema.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  RebeccaContractError,
  RebeccaOriginDownError,
  rebeccaDeleteUser,
  rebeccaGetUser,
  type RebeccaService,
} from './RebeccaService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import type { TranslationService } from './TranslationService.js';
import type { InventoryService } from './InventoryService.js';
import {
  purchaseOwnershipMarker,
  remoteFingerprint,
  remoteMatchesOwnershipMarker,
} from './RebeccaOwnership.js';
import {
  clawbackPurchaseGiftsInTx,
  RefundClawbackReservedConflictError,
} from './PurchaseGiftService.js';
import {
  ConfigIncarnationMismatchError,
  ConfigIncarnationUnverifiedError,
  verifyOrEstablishConfigIncarnation,
} from './ConfigIncarnation.js';
import { logger } from '../../infra/logger.js';
import {
  normalizeRebeccaPanelAccess,
  type NormalizedRebeccaPanelAccess,
} from './RebeccaPanelAccess.js';
import { ConfigMutationBusyError, withConfigLock } from './ConfigLock.js';

type DbTransaction = NodePgTransaction<typeof schema, ExtractTablesWithRelations<typeof schema>>;

function notificationDeliveryUsernameMatch(configUsername: string) {
  const escaped = configUsername.replace(/[\\%_]/gu, '\\$&');
  return or(
    eq(notificationDeliveries.configUsername, configUsername),
    sql`${notificationDeliveries.configUsername} LIKE ${`${escaped}#%`} ESCAPE '\\'`
  );
}

/**
 * Release a completed (or pending) purchase promo redemption atomically inside
 * the refund commit transaction, decrementing `promo_codes.current_uses` so
 * refunded unused configs never permanently burn a customer's promo code cap.
 */
export async function releasePromoRedemption(
  tx: DbTransaction,
  purchaseIntentId: string
): Promise<boolean> {
  const [released] = await tx
    .delete(codeRedemptions)
    .where(eq(codeRedemptions.purchaseIntentId, purchaseIntentId))
    .returning({ code: codeRedemptions.code });
  if (!released) return false;

  await tx
    .update(promoCodes)
    .set({
      currentUses: sql`GREATEST(${promoCodes.currentUses} - 1, 0)`,
    })
    .where(eq(promoCodes.code, released.code));
  return true;
}

const NON_TERMINAL_REFUND_STATUSES = ['pending', 'reconciliation_required'] as const;
const REFUND_RECONCILIATION_MIN_AGE_MS = 60_000;
const REFUND_OPERATION_LEASE_MS = 12 * 60 * 1000;

export type RefundIneligibilityReason =
  | 'config_not_found'
  | 'remote_unavailable'
  | 'already_used'
  | 'not_purchased_here'
  | 'ownership_mismatch'
  | 'renewed_service'
  | 'refund_window_expired'
  | 'referral_reward_attached'
  | 'gift_reward_used'
  | 'already_refunded'
  | 'refund_in_progress'
  | 'service_suspended'
  | 'user_banned'
  | 'service_expired';

export type RefundQuote =
  | {
      eligible: true;
      configId: string;
      configUsername: string;
      panelId: string;
      grossAmount: number;
      cashbackWithheld: number;
      refundAmount: number;
      purchaseIntentId: string;
      purchasedAt: Date;
    }
  | { eligible: false; reason: RefundIneligibilityReason };

export class RefundOutcomePendingError extends Error {
  constructor(
    readonly refundIntentId: string,
    options?: ErrorOptions
  ) {
    super('REFUND_OUTCOME_PENDING', options);
    this.name = 'RefundOutcomePendingError';
  }
}

/** Delete-on-panel + wallet refund saga for never-used paid subscriptions. */
export class RefundService {
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(
    panels: RebeccaPanelRegistry | RebeccaService,
    private readonly translationService: TranslationService,
    private readonly inventoryService?: Pick<InventoryService, 'restoreOnRefundInTransaction'>
  ) {
    this.panels = normalizeRebeccaPanelAccess(panels);
  }

  private readonly panels: NormalizedRebeccaPanelAccess;

  /** Register a callback invoked post-commit whenever a refund credits a user's wallet. */
  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      hook(telegramId);
    }
  }

  async quote(telegramId: number, configId: string): Promise<RefundQuote> {
    const db = getDb();
    const [config] = await db
      .select()
      .from(userConfigs)
      .where(and(eq(userConfigs.id, configId), eq(userConfigs.telegramId, telegramId)))
      .limit(1);
    if (!config) return { eligible: false, reason: 'config_not_found' };
    if (config.disabledReason === 'void_receipt' || config.disabledReason === 'admin') {
      return { eligible: false, reason: 'service_suspended' };
    }

    const [user] = await db
      .select({ isBanned: users.isBanned })
      .from(users)
      .where(eq(users.telegramId, telegramId))
      .limit(1);
    if (user?.isBanned === true) {
      return { eligible: false, reason: 'user_banned' };
    }

    let remote;
    try {
      remote = await rebeccaGetUser(this.panels.getService(config.panelId), {
        username: config.configUsername,
        remoteUserId: config.remoteUserId,
      });
    } catch (err) {
      if (
        err instanceof RebeccaApiError ||
        err instanceof RebeccaContractError ||
        err instanceof RebeccaOriginDownError
      ) {
        return { eligible: false, reason: 'remote_unavailable' };
      }
      throw err;
    }
    if (remote.status === 'disabled') {
      return { eligible: false, reason: 'service_suspended' };
    }
    if (remote.status === 'expired') {
      return { eligible: false, reason: 'service_expired' };
    }
    if (remote.used_traffic > 0 || remote.lifetime_used_traffic > 0) {
      return { eligible: false, reason: 'already_used' };
    }

    const intents = await db
      .select()
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.telegramId, telegramId),
          eq(purchaseIntents.panelId, config.panelId),
          eq(purchaseIntents.configUsername, config.configUsername),
          eq(purchaseIntents.status, 'completed')
        )
      )
      .orderBy(desc(purchaseIntents.createdAt));
    const newConfigIntents = intents.filter((intent) => intent.type === 'new_config');
    // When a username has been deleted and later re-created, match the remote
    // ownership marker first or fall back to the most recent new_config intent.
    const initial =
      (remote.note?.startsWith('rsbot:')
        ? newConfigIntents.find((intent) =>
            remoteMatchesOwnershipMarker(remote, purchaseOwnershipMarker(intent.id))
          )
        : undefined) ?? newConfigIntents[0];
    if (!initial) return { eligible: false, reason: 'not_purchased_here' };
    try {
      await verifyOrEstablishConfigIncarnation(config, remote);
    } catch (err) {
      if (
        err instanceof ConfigIncarnationMismatchError ||
        err instanceof ConfigIncarnationUnverifiedError
      ) {
        return { eligible: false, reason: 'ownership_mismatch' };
      }
      throw err;
    }
    if (
      remote.note?.startsWith('rsbot:') &&
      !remoteMatchesOwnershipMarker(remote, purchaseOwnershipMarker(initial.id))
    ) {
      return { eligible: false, reason: 'ownership_mismatch' };
    }
    if (
      intents.some(
        (intent) =>
          (intent.type === 'renew_config' ||
            intent.type === 'extra_gb' ||
            intent.type === 'extra_days') &&
          intent.createdAt.getTime() >= initial.createdAt.getTime()
      )
    ) {
      // Refunding a renewed service or one with paid add-ons requires reversing
      // multiple historical purchases and reward settlements; keep that case manual and safe.
      return { eligible: false, reason: 'renewed_service' };
    }

    const [existingRefund] = await db
      .select({ status: refundIntents.status })
      .from(refundIntents)
      .where(eq(refundIntents.purchaseIntentId, initial.id))
      .limit(1);
    if (existingRefund?.status === 'completed') {
      return { eligible: false, reason: 'already_refunded' };
    }
    if (
      existingRefund?.status === 'pending' ||
      existingRefund?.status === 'reconciliation_required'
    ) {
      return { eligible: false, reason: 'refund_in_progress' };
    }

    const windowHours = this.translationService.getSettingNum('refund_window_hours', 0);
    const completedAt = initial.completedAt ?? initial.createdAt;
    if (
      Number.isFinite(windowHours) &&
      windowHours > 0 &&
      Date.now() - completedAt.getTime() > windowHours * 60 * 60 * 1000
    ) {
      return { eligible: false, reason: 'refund_window_expired' };
    }

    const [referralReward] = await db
      .select({ id: walletTransactions.id })
      .from(walletTransactions)
      .where(eq(walletTransactions.referenceId, `ref_bonus_${initial.id}`))
      .limit(1);
    if (referralReward) {
      // Do not create a referral-farming primitive. An administrator can still
      // perform a manual adjustment after reviewing the linked accounts.
      return { eligible: false, reason: 'referral_reward_attached' };
    }

    const [cashback] = await db
      .select({ amount: walletTransactions.amount })
      .from(walletTransactions)
      .where(eq(walletTransactions.referenceId, `cashback_${initial.id}`))
      .limit(1);

    const attachedGifts = await db
      .select({
        rewardType: purchaseGiftGrants.rewardType,
        promoCurrentUses: promoCodes.currentUses,
      })
      .from(purchaseGiftGrants)
      .leftJoin(promoCodes, eq(purchaseGiftGrants.generatedPromoCode, promoCodes.code))
      .where(
        and(
          eq(purchaseGiftGrants.purchaseIntentId, initial.id),
          eq(purchaseGiftGrants.status, 'granted')
        )
      );
    if (
      attachedGifts.some(
        (g) =>
          g.rewardType === 'promo_code' &&
          typeof g.promoCurrentUses === 'number' &&
          g.promoCurrentUses > 0
      )
    ) {
      return { eligible: false, reason: 'gift_reward_used' };
    }

    const cashbackWithheld = Math.max(0, cashback?.amount ?? 0);
    const refundAmount = Math.max(0, initial.amount - cashbackWithheld);
    return {
      eligible: true,
      configId: config.id,
      configUsername: config.configUsername,
      panelId: config.panelId,
      grossAmount: initial.amount,
      cashbackWithheld,
      refundAmount,
      purchaseIntentId: initial.id,
      purchasedAt: completedAt,
    };
  }

  async executeDeleteWithRefund(telegramId: number, configId: string): Promise<RefundQuote> {
    const db = getDb();
    const quote = await this.quote(telegramId, configId);
    if (!quote.eligible) return quote;

    return withConfigLock(quote.panelId, quote.configUsername, async (lease) => {
      const acquired = await this.acquireRefundIntent(telegramId, quote);
      if (acquired.status !== 'acquired') {
        return { eligible: false, reason: acquired.reason };
      }
      const { refundId, authoritativeQuote, suspendedPromoCodes } = acquired;

      // Usage can change between rendering the confirmation button and the user
      // pressing it. Re-check immediately before the destructive call so a
      // service that started carrying traffic is never auto-refunded from a
      // stale quote. A 404 is already the desired deleted state.
      let deleteRequired: boolean;
      let verifiedConfigId: string | undefined;
      let resolvedRemoteUserId: number | null = null;
      const rebeccaService = this.panels.getService(authoritativeQuote.panelId);
      try {
        lease.assertLeaseHeld();
        await this.refreshLease(refundId);
        // Always verify local ownership & suspension status BEFORE remote inspection
        // so a remote 404 cannot bypass ownership or void-receipt suspension checks.
        const [localConfig] = await db
          .select()
          .from(userConfigs)
          .where(eq(userConfigs.id, authoritativeQuote.configId))
          .limit(1);
        if (!localConfig || localConfig.telegramId !== telegramId) {
          await this.failIntent(
            refundId,
            'Refund rejected: local config binding disappeared',
            suspendedPromoCodes
          );
          return { eligible: false, reason: 'config_not_found' };
        }
        if (
          localConfig.disabledReason === 'void_receipt' ||
          localConfig.disabledReason === 'admin'
        ) {
          await this.failIntent(
            refundId,
            'Refund rejected: service is suspended',
            suspendedPromoCodes
          );
          return { eligible: false, reason: 'service_suspended' };
        }
        verifiedConfigId = localConfig.id;
        resolvedRemoteUserId = localConfig.remoteUserId ?? null;

        const latest = await rebeccaGetUser(rebeccaService, {
          username: authoritativeQuote.configUsername,
          remoteUserId: localConfig.remoteUserId,
        });
        if (hasValidRemoteUserId(latest.id)) {
          resolvedRemoteUserId = latest.id;
        }
        if (latest.status === 'disabled') {
          await this.failIntent(
            refundId,
            'Refund rejected: remote service is disabled',
            suspendedPromoCodes
          );
          return { eligible: false, reason: 'service_suspended' };
        }
        if (latest.status === 'expired') {
          await this.failIntent(
            refundId,
            'Refund rejected: remote service is expired',
            suspendedPromoCodes
          );
          return { eligible: false, reason: 'service_expired' };
        }
        if (latest.used_traffic > 0 || latest.lifetime_used_traffic > 0) {
          await this.failIntent(
            refundId,
            'Refund rejected: traffic appeared before deletion',
            suspendedPromoCodes
          );
          return { eligible: false, reason: 'already_used' };
        }
        if (
          latest.note?.startsWith('rsbot:') &&
          !remoteMatchesOwnershipMarker(
            latest,
            purchaseOwnershipMarker(authoritativeQuote.purchaseIntentId)
          )
        ) {
          await this.failIntent(
            refundId,
            'Refund rejected: remote ownership marker mismatch',
            suspendedPromoCodes
          );
          return { eligible: false, reason: 'ownership_mismatch' };
        }
        try {
          await verifyOrEstablishConfigIncarnation(localConfig, latest);
        } catch (err) {
          if (
            err instanceof ConfigIncarnationMismatchError ||
            err instanceof ConfigIncarnationUnverifiedError
          ) {
            await this.failIntent(
              refundId,
              'Refund rejected: remote config identity mismatch',
              suspendedPromoCodes
            );
            return { eligible: false, reason: 'ownership_mismatch' };
          }
          throw err;
        }
        deleteRequired = latest.status !== 'deleted';
      } catch (err) {
        if (err instanceof RebeccaApiError && err.status === 404) {
          deleteRequired = false;
        } else {
          await this.failIntent(
            refundId,
            `Pre-delete verification failed: ${errorMessage(err)}`,
            suspendedPromoCodes
          );
          throw err;
        }
      }

      try {
        if (deleteRequired) {
          lease.assertLeaseHeld();
          await this.refreshLease(refundId);
          lease.assertLeaseHeld();
          await rebeccaDeleteUser(rebeccaService, {
            username: authoritativeQuote.configUsername,
            remoteUserId: resolvedRemoteUserId,
          });
        }
      } catch (err) {
        if (err instanceof RebeccaApiError && err.status === 404) {
          // The quote verified the remote user immediately before intent creation;
          // a 404 here means the desired deleted state has already converged.
        } else if (
          err instanceof RebeccaContractError ||
          (err instanceof RebeccaApiError && err.status >= 500) ||
          (err instanceof RebeccaOriginDownError && err.requestDispatched)
        ) {
          await this.markForReconciliation(refundId, 'Remote delete outcome is unknown');
          throw new RefundOutcomePendingError(refundId, { cause: err });
        } else {
          await this.failIntent(refundId, errorMessage(err), suspendedPromoCodes);
          throw err;
        }
      }

      try {
        const completed = await completeRefundIntent(refundId, telegramId, this.inventoryService, {
          configId: verifiedConfigId,
        });
        if (!completed) throw new Error('REFUND_INTENT_NO_LONGER_ACTIVE');
      } catch (err) {
        logger.error({ err, refundId }, 'Remote config delete succeeded but refund commit failed');
        await this.markForReconciliation(
          refundId,
          'Remote delete confirmed; local wallet settlement requires reconciliation'
        ).catch(() => undefined);
        throw new RefundOutcomePendingError(refundId, { cause: err });
      }
      this.notifyInvalidation(telegramId);
      return authoritativeQuote;
    });
  }

  private async acquireRefundIntent(
    telegramId: number,
    quote: Extract<RefundQuote, { eligible: true }>
  ): Promise<
    | {
        status: 'acquired';
        refundId: string;
        authoritativeQuote: Extract<RefundQuote, { eligible: true }>;
        suspendedPromoCodes: string[];
      }
    | { status: 'rejected'; reason: RefundIneligibilityReason }
  > {
    const db = getDb();
    const freshId = `ri_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    return db.transaction(async (tx) => {
      // Serialize against ReferralService.processCompletedPurchase via FOR UPDATE
      // on the purchase intent row so rewards cannot slip in after quote().
      const [lockedPurchase] = await tx
        .select()
        .from(purchaseIntents)
        .where(eq(purchaseIntents.id, quote.purchaseIntentId))
        .for('update')
        .limit(1);
      if (!lockedPurchase || lockedPurchase.refundedAt || lockedPurchase.status === 'refunded') {
        return { status: 'rejected' as const, reason: 'already_refunded' as const };
      }
      if (lockedPurchase.telegramId !== telegramId) {
        return { status: 'rejected' as const, reason: 'ownership_mismatch' as const };
      }
      if (lockedPurchase.status !== 'completed') {
        return { status: 'rejected' as const, reason: 'not_purchased_here' as const };
      }

      const [user] = await tx
        .select({
          isBanned: users.isBanned,
          balance: users.balance,
          reservedBalance: users.reservedBalance,
        })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .for('update')
        .limit(1);
      if (!user || user.isBanned !== false) {
        return { status: 'rejected' as const, reason: 'user_banned' as const };
      }

      const [localConfig] = await tx
        .select({
          id: userConfigs.id,
          telegramId: userConfigs.telegramId,
          disabledReason: userConfigs.disabledReason,
        })
        .from(userConfigs)
        .where(eq(userConfigs.id, quote.configId))
        .limit(1);
      if (!localConfig || localConfig.telegramId !== telegramId) {
        return { status: 'rejected' as const, reason: 'config_not_found' as const };
      }
      if (localConfig.disabledReason === 'void_receipt' || localConfig.disabledReason === 'admin') {
        return { status: 'rejected' as const, reason: 'service_suspended' as const };
      }

      const [renewal] = await tx
        .select({ id: purchaseIntents.id })
        .from(purchaseIntents)
        .where(
          and(
            eq(purchaseIntents.telegramId, telegramId),
            eq(purchaseIntents.panelId, lockedPurchase.panelId),
            eq(
              purchaseIntents.configUsername,
              lockedPurchase.configUsername ?? quote.configUsername
            ),
            inArray(purchaseIntents.type, ['renew_config', 'extra_gb', 'extra_days']),
            inArray(purchaseIntents.status, [
              'pending',
              'reconciliation_required',
              'needs_manual_review',
              'completed',
            ]),
            gte(purchaseIntents.createdAt, lockedPurchase.createdAt)
          )
        )
        .limit(1);
      if (renewal) {
        return { status: 'rejected' as const, reason: 'renewed_service' as const };
      }

      const windowHours = this.translationService.getSettingNum('refund_window_hours', 0);
      const completedAt = lockedPurchase.completedAt ?? lockedPurchase.createdAt;
      if (
        Number.isFinite(windowHours) &&
        windowHours > 0 &&
        Date.now() - completedAt.getTime() > windowHours * 60 * 60 * 1000
      ) {
        return { status: 'rejected' as const, reason: 'refund_window_expired' as const };
      }

      const [referralReward] = await tx
        .select({ id: walletTransactions.id })
        .from(walletTransactions)
        .where(eq(walletTransactions.referenceId, `ref_bonus_${quote.purchaseIntentId}`))
        .limit(1);
      if (referralReward) {
        return { status: 'rejected' as const, reason: 'referral_reward_attached' as const };
      }

      const [cashback] = await tx
        .select({ amount: walletTransactions.amount })
        .from(walletTransactions)
        .where(eq(walletTransactions.referenceId, `cashback_${quote.purchaseIntentId}`))
        .limit(1);

      // Lock attached purchase gift grants FOR UPDATE so a concurrent gift grant
      // or promo redemption cannot race between refund acquisition and commit.
      const attachedGifts = await tx
        .select({
          id: purchaseGiftGrants.id,
          rewardType: purchaseGiftGrants.rewardType,
          rewardValue: purchaseGiftGrants.rewardValue,
          generatedPromoCode: purchaseGiftGrants.generatedPromoCode,
        })
        .from(purchaseGiftGrants)
        .where(
          and(
            eq(purchaseGiftGrants.purchaseIntentId, quote.purchaseIntentId),
            eq(purchaseGiftGrants.status, 'granted')
          )
        )
        .for('update');

      const attachedPromoCodes = attachedGifts
        .filter((g) => g.rewardType === 'promo_code' && typeof g.generatedPromoCode === 'string')
        .map((g) => g.generatedPromoCode as string);
      if (attachedPromoCodes.length > 0) {
        const lockedPromos = await tx
          .select({ code: promoCodes.code, currentUses: promoCodes.currentUses })
          .from(promoCodes)
          .where(inArray(promoCodes.code, attachedPromoCodes))
          .for('update');
        if (lockedPromos.some((p) => typeof p.currentUses === 'number' && p.currentUses > 0)) {
          return { status: 'rejected' as const, reason: 'gift_reward_used' as const };
        }
        const [activeRedemption] = await tx
          .select({ id: codeRedemptions.id })
          .from(codeRedemptions)
          .where(inArray(codeRedemptions.code, attachedPromoCodes))
          .limit(1);
        if (activeRedemption) {
          return { status: 'rejected' as const, reason: 'gift_reward_used' as const };
        }
      }

      const cashbackWithheld = Math.max(0, cashback?.amount ?? 0);
      const refundAmount = Math.max(0, lockedPurchase.amount - cashbackWithheld);

      const walletCreditGiftTotal = attachedGifts
        .filter((g) => g.rewardType === 'wallet_credit' && typeof g.rewardValue === 'number')
        .reduce((sum, g) => sum + Math.max(0, g.rewardValue), 0);
      if (walletCreditGiftTotal > 0) {
        const userBalance = typeof user.balance === 'number' ? user.balance : 0;
        const userReserved = typeof user.reservedBalance === 'number' ? user.reservedBalance : 0;
        if (userReserved > 0 && userBalance + refundAmount - walletCreditGiftTotal < userReserved) {
          return { status: 'rejected' as const, reason: 'refund_in_progress' as const };
        }
        if (userBalance + refundAmount < walletCreditGiftTotal) {
          return { status: 'rejected' as const, reason: 'gift_reward_used' as const };
        }
      }

      const authoritativeQuote: Extract<RefundQuote, { eligible: true }> = {
        ...quote,
        grossAmount: lockedPurchase.amount,
        cashbackWithheld,
        refundAmount,
      };

      const suspendGiftPromos = async (): Promise<string[]> => {
        if (attachedPromoCodes.length === 0) return [];
        const deactivated = await tx
          .update(promoCodes)
          .set({ active: false })
          .where(
            and(
              inArray(promoCodes.code, attachedPromoCodes),
              eq(promoCodes.currentUses, 0),
              eq(promoCodes.active, true)
            )
          )
          .returning({ code: promoCodes.code });
        return deactivated.map((row) => row.code);
      };

      const [inserted] = await tx
        .insert(refundIntents)
        .values({
          id: freshId,
          purchaseIntentId: authoritativeQuote.purchaseIntentId,
          telegramId,
          panelId: authoritativeQuote.panelId,
          configUsername: authoritativeQuote.configUsername,
          grossAmount: authoritativeQuote.grossAmount,
          cashbackWithheld: authoritativeQuote.cashbackWithheld,
          refundAmount: authoritativeQuote.refundAmount,
          status: 'pending',
          operationStartedAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + REFUND_OPERATION_LEASE_MS),
        })
        .onConflictDoNothing()
        .returning({ id: refundIntents.id });
      if (inserted?.id) {
        const suspendedPromoCodes = await suspendGiftPromos();
        return {
          status: 'acquired' as const,
          refundId: inserted.id,
          authoritativeQuote,
          suspendedPromoCodes,
        };
      }

      // A known remote failure is retryable. Re-arm the same durable intent
      // atomically; only one concurrent retry can transition failed -> pending.
      const [retried] = await tx
        .update(refundIntents)
        .set({
          status: 'pending',
          errorMessage: null,
          grossAmount: authoritativeQuote.grossAmount,
          cashbackWithheld: authoritativeQuote.cashbackWithheld,
          refundAmount: authoritativeQuote.refundAmount,
          operationStartedAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + REFUND_OPERATION_LEASE_MS),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(refundIntents.purchaseIntentId, authoritativeQuote.purchaseIntentId),
            eq(refundIntents.status, 'failed')
          )
        )
        .returning({ id: refundIntents.id });
      if (retried?.id) {
        const suspendedPromoCodes = await suspendGiftPromos();
        return {
          status: 'acquired' as const,
          refundId: retried.id,
          authoritativeQuote,
          suspendedPromoCodes,
        };
      }
      return { status: 'rejected' as const, reason: 'refund_in_progress' as const };
    });
  }

  async reconcilePendingRefunds(): Promise<number> {
    const cutoff = new Date(Date.now() - REFUND_RECONCILIATION_MIN_AGE_MS);
    const now = new Date();
    const pending = await getDb()
      .select()
      .from(refundIntents)
      .where(
        and(
          inArray(refundIntents.status, NON_TERMINAL_REFUND_STATUSES),
          lt(refundIntents.updatedAt, cutoff),
          or(isNull(refundIntents.leaseExpiresAt), lte(refundIntents.leaseExpiresAt, now))
        )
      )
      .orderBy(asc(refundIntents.createdAt))
      .limit(100);
    let resolved = 0;
    for (const intent of pending) {
      try {
        const [claimed] = await getDb()
          .update(refundIntents)
          .set({
            leaseExpiresAt: new Date(Date.now() + REFUND_OPERATION_LEASE_MS),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(refundIntents.id, intent.id),
              inArray(refundIntents.status, NON_TERMINAL_REFUND_STATUSES),
              or(isNull(refundIntents.leaseExpiresAt), lte(refundIntents.leaseExpiresAt, now))
            )
          )
          .returning({ id: refundIntents.id });
        if (!claimed) continue;

        const outcome = await withConfigLock(
          intent.panelId,
          intent.configUsername,
          async (lease) => {
            lease.assertLeaseHeld();
            const remoteState = await this.inspectRemoteForRefund(intent);
            if (remoteState === 'unknown') {
              // Transient panel error: release lease immediately instead of blocking retries for 12m.
              await this.releaseRefundLease(intent.id);
              return false;
            }
            if (remoteState === 'original_present') {
              await this.failIntent(intent.id, 'Reconciled: remote delete was not applied');
              return true;
            }
            lease.assertLeaseHeld();
            const completed = await completeRefundIntent(
              intent.id,
              intent.telegramId,
              this.inventoryService,
              { preserveRecreatedBinding: remoteState === 'recreated' }
            );
            if (!completed) return false;
            this.notifyInvalidation(intent.telegramId);
            return true;
          }
        );
        if (outcome) {
          resolved += 1;
        }
      } catch (err) {
        if (err instanceof ConfigMutationBusyError) {
          await this.releaseRefundLease(intent.id).catch(() => undefined);
          logger.debug({ refundId: intent.id }, 'Refund reconciliation deferred: config lock busy');
          continue;
        }
        if (err instanceof RefundClawbackReservedConflictError) {
          await this.releaseRefundLease(intent.id).catch(() => undefined);
          logger.info(
            { refundId: intent.id, grantId: err.grantId },
            'Refund reconciliation deferred until concurrent wallet reservation settles'
          );
          continue;
        }
        logger.error({ err, refundId: intent.id }, 'Refund reconciliation deferred');
      }
    }
    return resolved;
  }

  private async releaseRefundLease(refundId: string): Promise<void> {
    await getDb()
      .update(refundIntents)
      .set({ leaseExpiresAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(refundIntents.id, refundId),
          inArray(refundIntents.status, NON_TERMINAL_REFUND_STATUSES)
        )
      );
  }

  private async inspectRemoteForRefund(
    intent: Pick<
      typeof refundIntents.$inferSelect,
      'panelId' | 'configUsername' | 'purchaseIntentId'
    >
  ): Promise<'absent' | 'recreated' | 'original_present' | 'unknown'> {
    const loadLocalConfig = async () => {
      const [row] = await getDb()
        .select({
          remoteCreatedAt: userConfigs.remoteCreatedAt,
          remoteUserId: userConfigs.remoteUserId,
        })
        .from(userConfigs)
        .where(
          and(
            eq(userConfigs.panelId, intent.panelId),
            eq(userConfigs.configUsername, intent.configUsername)
          )
        )
        .limit(1);
      return row;
    };

    try {
      const service = this.panels.getService(intent.panelId);
      let localConfig: { remoteCreatedAt: string | null; remoteUserId: number | null } | undefined;
      let remote;
      try {
        remote = await service.getUser(intent.configUsername);
      } catch (lookupErr) {
        if (lookupErr instanceof RebeccaApiError && lookupErr.status === 409) {
          localConfig = await loadLocalConfig();
          if (hasValidRemoteUserId(localConfig?.remoteUserId)) {
            remote = await rebeccaGetUser(service, {
              username: intent.configUsername,
              remoteUserId: localConfig.remoteUserId,
            });
          } else {
            throw lookupErr;
          }
        } else {
          throw lookupErr;
        }
      }
      if (remote.status === 'deleted') return 'absent';

      // If another purchase recreated the same username after the original
      // deletion, its ownership marker proves the original incarnation is gone.
      if (
        remote.note?.startsWith('rsbot:') &&
        !remoteMatchesOwnershipMarker(remote, purchaseOwnershipMarker(intent.purchaseIntentId))
      ) {
        return 'recreated';
      }

      if (localConfig === undefined) {
        localConfig = await loadLocalConfig();
      }
      if (
        hasValidRemoteUserId(localConfig?.remoteUserId) &&
        hasValidRemoteUserId(remote.id) &&
        localConfig.remoteUserId !== remote.id
      ) {
        return 'recreated';
      }

      const storedFingerprint = localConfig?.remoteCreatedAt?.trim();
      if (storedFingerprint?.startsWith('created:')) {
        try {
          if (remoteFingerprint(remote) !== storedFingerprint) {
            return 'recreated';
          }
        } catch {
          // If remote created_at is missing, conservatively treat as present.
        }
      }

      return 'original_present';
    } catch (err) {
      if (err instanceof RebeccaApiError && err.status === 404) return 'absent';
      if (err instanceof RebeccaOriginDownError) return 'unknown';
      logger.warn(
        { err, configUsername: intent.configUsername },
        'Could not establish remote refund state'
      );
      return 'unknown';
    }
  }

  private async failIntent(
    refundId: string,
    message: string,
    suspendedPromoCodes?: string[]
  ): Promise<void> {
    await getDb().transaction(async (tx) => {
      const [failed] = await tx
        .update(refundIntents)
        .set({
          status: 'failed',
          errorMessage: message.slice(0, 1_000),
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(refundIntents.id, refundId),
            inArray(refundIntents.status, NON_TERMINAL_REFUND_STATUSES)
          )
        )
        .returning({ purchaseIntentId: refundIntents.purchaseIntentId });
      if (!failed?.purchaseIntentId) return;

      // Restore only unused gift promo codes that this refund attempt actually
      // suspended (never resurrecting codes an admin previously deactivated).
      let codesToRestore: string[];
      if (suspendedPromoCodes !== undefined) {
        codesToRestore = suspendedPromoCodes;
      } else {
        const promoGrants = await tx
          .select({ generatedPromoCode: purchaseGiftGrants.generatedPromoCode })
          .from(purchaseGiftGrants)
          .where(
            and(
              eq(purchaseGiftGrants.purchaseIntentId, failed.purchaseIntentId),
              eq(purchaseGiftGrants.status, 'granted'),
              eq(purchaseGiftGrants.rewardType, 'promo_code')
            )
          );
        codesToRestore = promoGrants
          .map((g) => g.generatedPromoCode)
          .filter((c): c is string => typeof c === 'string' && c.length > 0);
      }
      if (codesToRestore.length > 0) {
        await tx
          .update(promoCodes)
          .set({ active: true })
          .where(and(inArray(promoCodes.code, codesToRestore), eq(promoCodes.currentUses, 0)));
      }
    });
  }

  private async markForReconciliation(refundId: string, message: string): Promise<void> {
    await getDb()
      .update(refundIntents)
      .set({
        status: 'reconciliation_required',
        errorMessage: message.slice(0, 1_000),
        leaseExpiresAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(refundIntents.id, refundId),
          inArray(refundIntents.status, NON_TERMINAL_REFUND_STATUSES)
        )
      );
  }

  private async refreshLease(refundId: string): Promise<void> {
    const [updated] = await getDb()
      .update(refundIntents)
      .set({
        leaseExpiresAt: new Date(Date.now() + REFUND_OPERATION_LEASE_MS),
        updatedAt: new Date(),
      })
      .where(and(eq(refundIntents.id, refundId), eq(refundIntents.status, 'pending')))
      .returning({ id: refundIntents.id });
    if (!updated) throw new Error('REFUND_INTENT_NO_LONGER_ACTIVE');
  }
}

async function completeRefundIntent(
  refundId: string,
  telegramId: number,
  inventoryService?: Pick<InventoryService, 'restoreOnRefundInTransaction'>,
  options: { configId?: string; preserveRecreatedBinding?: boolean } = {}
): Promise<boolean> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [intent] = await tx
      .select()
      .from(refundIntents)
      .where(eq(refundIntents.id, refundId))
      .limit(1);
    if (!intent) return false;
    if (intent.status === 'completed') return true;
    if (intent.status === 'failed') return false;

    // Lock purchase_intents BEFORE mutating refund_intents to match acquireRefundIntent's
    // lock hierarchy (purchase_intents -> refund_intents) and eliminate AB-BA deadlocks.
    const [lockedPurchaseIntent] = await tx
      .select()
      .from(purchaseIntents)
      .where(eq(purchaseIntents.id, intent.purchaseIntentId))
      .for('update')
      .limit(1);

    const now = new Date();
    const [transitioned] = await tx
      .update(refundIntents)
      .set({
        status: 'completed',
        errorMessage: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(refundIntents.id, refundId),
          inArray(refundIntents.status, NON_TERMINAL_REFUND_STATUSES)
        )
      )
      .returning({ id: refundIntents.id });
    if (!transitioned) return false;

    if (lockedPurchaseIntent) {
      await tx
        .update(purchaseIntents)
        .set({
          status: 'refunded',
          refundedAt: now,
          bonusesProcessedAt: sql`COALESCE(${purchaseIntents.bonusesProcessedAt}, NOW())`,
          updatedAt: now,
        })
        .where(eq(purchaseIntents.id, intent.purchaseIntentId));

      // Void any open held referral anti-fraud payout tied to this refunded order
      // so an admin cannot approve and credit a bonus for a refunded purchase.
      await tx
        .update(referralFraudFlags)
        .set({
          status: 'rejected',
          reviewedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(referralFraudFlags.heldIntentId, intent.purchaseIntentId),
            eq(referralFraudFlags.status, 'open')
          )
        );
    }

    const [updated] = await tx
      .update(users)
      .set({
        balance: sql`${users.balance} + ${intent.refundAmount}`,
        totalSpend: sql`GREATEST(0, ${users.totalSpend} - ${intent.grossAmount})`,
        updatedAt: now,
      })
      .where(eq(users.telegramId, telegramId))
      .returning({ balance: users.balance });
    if (!updated) throw new Error('REFUND_USER_NOT_FOUND');

    await tx.insert(walletTransactions).values({
      id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      telegramId,
      amount: intent.refundAmount,
      balanceAfter: updated.balance,
      type: 'refund',
      referenceId: `refund_${intent.purchaseIntentId}`,
      description: `Unused subscription refund ${intent.configUsername}; gross=${intent.grossAmount}; cashback_withheld=${intent.cashbackWithheld}`,
    });

    if (!options.preserveRecreatedBinding) {
      await tx
        .update(notificationDeliveries)
        .set({ conditionActive: false, updatedAt: now })
        .where(
          and(
            eq(notificationDeliveries.panelId, intent.panelId),
            notificationDeliveryUsernameMatch(intent.configUsername)
          )
        );
      await tx
        .delete(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.panelId, intent.panelId),
            eq(notificationDeliveries.configUsername, intent.configUsername)
          )
        );
      await tx
        .delete(userConfigs)
        .where(
          options.configId
            ? and(eq(userConfigs.id, options.configId), eq(userConfigs.telegramId, telegramId))
            : and(
                eq(userConfigs.panelId, intent.panelId),
                eq(userConfigs.configUsername, intent.configUsername),
                eq(userConfigs.telegramId, telegramId)
              )
        );
    }

    await tx
      .update(users)
      .set({
        activeSubscriptionCount: sql`(
          SELECT COUNT(*)::integer FROM ${userConfigs}
          WHERE ${userConfigs.telegramId} = ${telegramId}
            AND ${userConfigs.panelStatus} = 'active'
        )`,
        updatedAt: now,
      })
      .where(eq(users.telegramId, telegramId));

    await releasePromoRedemption(tx, intent.purchaseIntentId);
    await clawbackPurchaseGiftsInTx(tx, intent.purchaseIntentId, telegramId, now);

    if (inventoryService) {
      await inventoryService.restoreOnRefundInTransaction(tx, intent.purchaseIntentId);
    }

    await tx.insert(auditLogs).values({
      id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      actorTelegramId: telegramId,
      action: 'subscription_refunded_deleted',
      entityType: 'user_config',
      entityId: intent.configUsername,
      targetTelegramId: telegramId,
      metadata: JSON.stringify({
        refundIntentId: intent.id,
        purchaseIntentId: intent.purchaseIntentId,
        grossAmount: intent.grossAmount,
        cashbackWithheld: intent.cashbackWithheld,
        refundAmount: intent.refundAmount,
        panelId: intent.panelId,
      }),
    });
    return true;
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
