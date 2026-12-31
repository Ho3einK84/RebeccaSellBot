import crypto from 'node:crypto';
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, sql } from 'drizzle-orm';
import { getDb, type DbTransaction } from '../../infra/db.js';
import {
  auditLogs,
  purchaseIntents,
  referralFraudFlags,
  refundIntents,
  users,
  walletTransactions,
  type ReferralFraudFlagRow,
  type ReferralFraudReason,
  type ReferralFraudStatus,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import { dbIntegerToSafeNumber } from './DbNumber.js';
import {
  REFERRAL_BURST_MAX_SIGNUPS_MAX,
  REFERRAL_BURST_MAX_SIGNUPS_MIN,
  REFERRAL_BURST_WINDOW_MINUTES_MAX,
  REFERRAL_BURST_WINDOW_MINUTES_MIN,
  REFERRAL_IDLE_MIN_INVITED_MAX,
  REFERRAL_IDLE_MIN_INVITED_MIN,
  referralAntiFraudEnabled,
  referralBurstMaxSignups,
  referralBurstWindowMinutes,
  referralIdleMinInvited,
} from './FeatureSettings.js';
import type { TranslationService } from './TranslationService.js';

export interface ReferralFraudAlertPayload {
  flagId: string;
  referrerTelegramId: number;
  reason: ReferralFraudReason;
  heldAmount: number;
  heldIntentId: string | null;
  heldBuyerTelegramId: number | null;
  evidence: Record<string, unknown>;
}

export type ReferralFraudAlertHook = (payload: ReferralFraudAlertPayload) => Promise<void> | void;

export interface ReferralFraudSettingsDto {
  enabled: boolean;
  burstMaxSignups: number;
  burstWindowMinutes: number;
  idleMinInvited: number;
}

export class ReferralFraudService {
  private readonly alertHooks = new Set<ReferralFraudAlertHook>();
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(private readonly translationService: TranslationService) {}

  registerAlertHook(hook: ReferralFraudAlertHook): () => void {
    this.alertHooks.add(hook);
    return () => {
      this.alertHooks.delete(hook);
    };
  }

  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // non-fatal
      }
    }
  }

  private async emitAlert(payload: ReferralFraudAlertPayload): Promise<void> {
    for (const hook of this.alertHooks) {
      try {
        await hook(payload);
      } catch (err) {
        logger.warn({ err, flagId: payload.flagId }, 'Referral fraud alert hook failed');
      }
    }
  }

  getSettings(): ReferralFraudSettingsDto {
    return {
      enabled: referralAntiFraudEnabled(this.translationService),
      burstMaxSignups: referralBurstMaxSignups(this.translationService),
      burstWindowMinutes: referralBurstWindowMinutes(this.translationService),
      idleMinInvited: referralIdleMinInvited(this.translationService),
    };
  }

  async updateSettings(
    patch: Partial<ReferralFraudSettingsDto>
  ): Promise<ReferralFraudSettingsDto> {
    const entries: Record<string, string> = {};
    if (typeof patch.enabled === 'boolean') {
      entries.referral_antifraud_enabled = patch.enabled ? 'true' : 'false';
    }
    if (patch.burstMaxSignups !== undefined) {
      if (
        !Number.isSafeInteger(patch.burstMaxSignups) ||
        patch.burstMaxSignups < REFERRAL_BURST_MAX_SIGNUPS_MIN ||
        patch.burstMaxSignups > REFERRAL_BURST_MAX_SIGNUPS_MAX
      ) {
        throw new Error('INVALID_BURST_MAX_SIGNUPS');
      }
      entries.referral_burst_max_signups = String(patch.burstMaxSignups);
    }
    if (patch.burstWindowMinutes !== undefined) {
      if (
        !Number.isSafeInteger(patch.burstWindowMinutes) ||
        patch.burstWindowMinutes < REFERRAL_BURST_WINDOW_MINUTES_MIN ||
        patch.burstWindowMinutes > REFERRAL_BURST_WINDOW_MINUTES_MAX
      ) {
        throw new Error('INVALID_BURST_WINDOW_MINUTES');
      }
      entries.referral_burst_window_minutes = String(patch.burstWindowMinutes);
    }
    if (patch.idleMinInvited !== undefined) {
      if (
        !Number.isSafeInteger(patch.idleMinInvited) ||
        patch.idleMinInvited < REFERRAL_IDLE_MIN_INVITED_MIN ||
        patch.idleMinInvited > REFERRAL_IDLE_MIN_INVITED_MAX
      ) {
        throw new Error('INVALID_IDLE_MIN_INVITED');
      }
      entries.referral_idle_min_invited = String(patch.idleMinInvited);
    }
    if (Object.keys(entries).length > 0) {
      await this.translationService.updateSettings(entries);
    }
    return this.getSettings();
  }

  /**
   * Evaluate a referrer immediately after a new referred signup is bound.
   * Detects Burst signups (many signups in short window) and Idle referrals
   * (many invited accounts with zero completed paid purchases), automatically
   * suspends referral rewards for that referrer, opens a review flag, and alerts admins.
   */
  async evaluateReferrerOnSignup(
    referrerTelegramId: number,
    newUserTelegramId: number,
    now: Date = new Date()
  ): Promise<ReferralFraudFlagRow | null> {
    const settings = this.getSettings();
    if (!settings.enabled) return null;

    const db = getDb();
    const windowStart = new Date(now.getTime() - settings.burstWindowMinutes * 60_000);

    const [burstRow] = await db
      .select({ value: count() })
      .from(users)
      .where(and(eq(users.referrerId, referrerTelegramId), gte(users.createdAt, windowStart)));
    const recentSignups = dbIntegerToSafeNumber(burstRow?.value ?? 0, 'referral_burst_count');

    let detectedReason: ReferralFraudReason | null = null;
    let evidence: Record<string, unknown> = {};

    if (recentSignups >= settings.burstMaxSignups) {
      detectedReason = 'burst_signups';
      evidence = {
        recentSignups,
        windowMinutes: settings.burstWindowMinutes,
        threshold: settings.burstMaxSignups,
        latestSignupTelegramId: newUserTelegramId,
      };
    } else {
      const [totalRow] = await db
        .select({ value: count() })
        .from(users)
        .where(eq(users.referrerId, referrerTelegramId));
      const totalInvited = dbIntegerToSafeNumber(totalRow?.value ?? 0, 'referral_total_invited');

      if (totalInvited >= settings.idleMinInvited) {
        const [buyersRow] = await db
          .select({ value: sql<number>`count(distinct ${users.telegramId})` })
          .from(users)
          .innerJoin(purchaseIntents, eq(users.telegramId, purchaseIntents.telegramId))
          .where(
            and(
              eq(users.referrerId, referrerTelegramId),
              eq(purchaseIntents.status, 'completed'),
              isNull(purchaseIntents.refundedAt),
              gt(purchaseIntents.amount, 0)
            )
          );
        const activeBuyers = dbIntegerToSafeNumber(buyersRow?.value ?? 0, 'referral_active_buyers');
        if (activeBuyers === 0) {
          detectedReason = 'idle_referrals';
          evidence = {
            totalInvited,
            activeBuyers: 0,
            threshold: settings.idleMinInvited,
            latestSignupTelegramId: newUserTelegramId,
          };
        }
      }
    }

    if (!detectedReason) return null;

    // Serialize per-referrer under FOR UPDATE so concurrent signups cannot create
    // duplicate open non-held flags for the same reason.
    const { created, existing } = await db.transaction(async (tx) => {
      await tx
        .select({ telegramId: users.telegramId })
        .from(users)
        .where(eq(users.telegramId, referrerTelegramId))
        .for('update')
        .limit(1);

      const [existingOpen] = await tx
        .select()
        .from(referralFraudFlags)
        .where(
          and(
            eq(referralFraudFlags.referrerTelegramId, referrerTelegramId),
            eq(referralFraudFlags.reason, detectedReason),
            eq(referralFraudFlags.status, 'open'),
            isNull(referralFraudFlags.heldIntentId)
          )
        )
        .limit(1);

      await tx
        .update(users)
        .set({ referralRewardsSuspended: true, updatedAt: now })
        .where(eq(users.telegramId, referrerTelegramId));

      if (existingOpen) {
        await tx
          .update(referralFraudFlags)
          .set({ evidenceJson: JSON.stringify(evidence), updatedAt: now })
          .where(eq(referralFraudFlags.id, existingOpen.id));
        return { created: null, existing: existingOpen };
      }

      const flagId = `rff_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const [inserted] = await tx
        .insert(referralFraudFlags)
        .values({
          id: flagId,
          referrerTelegramId,
          reason: detectedReason,
          status: 'open',
          evidenceJson: JSON.stringify(evidence),
          heldAmount: 0,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return { created: inserted ?? null, existing: null };
    });

    if (existing) {
      return existing;
    }

    if (created) {
      await this.emitAlert({
        flagId: created.id,
        referrerTelegramId,
        reason: detectedReason,
        heldAmount: 0,
        heldIntentId: null,
        heldBuyerTelegramId: null,
        evidence,
      });
    }
    return created ?? null;
  }

  /**
   * Hold a suspicious referrer's bonus payout inside `ReferralService.processCompletedPurchase`
   * instead of crediting their wallet. Returns the created/existing flag row.
   */
  async holdBonusInTransaction(
    tx: Pick<DbTransaction, 'select' | 'insert'>,
    params: {
      referrerTelegramId: number;
      buyerTelegramId: number;
      intentId: string;
      amount: number;
      now?: Date;
    }
  ): Promise<ReferralFraudFlagRow | null> {
    const now = params.now ?? new Date();
    const [priorFlag] = await tx
      .select({ reason: referralFraudFlags.reason })
      .from(referralFraudFlags)
      .where(eq(referralFraudFlags.referrerTelegramId, params.referrerTelegramId))
      .orderBy(desc(referralFraudFlags.createdAt))
      .limit(1);

    const reason: ReferralFraudReason =
      priorFlag?.reason === 'idle_referrals' ? 'idle_referrals' : 'burst_signups';
    const flagId = `rff_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    const [created] = await tx
      .insert(referralFraudFlags)
      .values({
        id: flagId,
        referrerTelegramId: params.referrerTelegramId,
        reason,
        status: 'open',
        evidenceJson: JSON.stringify({
          suspendedAutoHold: true,
          buyerTelegramId: params.buyerTelegramId,
          intentId: params.intentId,
          heldAmount: params.amount,
        }),
        heldIntentId: params.intentId,
        heldBuyerTelegramId: params.buyerTelegramId,
        heldAmount: params.amount,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();

    return created ?? null;
  }

  async notifyHeldBonusFlag(flag: ReferralFraudFlagRow): Promise<void> {
    let evidence: Record<string, unknown>;
    try {
      evidence = flag.evidenceJson
        ? (JSON.parse(flag.evidenceJson) as Record<string, unknown>)
        : {};
    } catch {
      evidence = {};
    }
    await this.emitAlert({
      flagId: flag.id,
      referrerTelegramId: flag.referrerTelegramId,
      reason: flag.reason as ReferralFraudReason,
      heldAmount: flag.heldAmount,
      heldIntentId: flag.heldIntentId ?? null,
      heldBuyerTelegramId: flag.heldBuyerTelegramId ?? null,
      evidence,
    });
  }

  async countOpenFlags(): Promise<number> {
    const [row] = await getDb()
      .select({ value: count() })
      .from(referralFraudFlags)
      .where(eq(referralFraudFlags.status, 'open'));
    return dbIntegerToSafeNumber(row?.value ?? 0, 'referral_fraud_open_count');
  }

  async listFlags(
    options: {
      status?: ReferralFraudStatus | 'all';
      page?: number;
      limit?: number;
    } = {}
  ): Promise<{
    items: Array<
      ReferralFraudFlagRow & {
        referrerUsername: string | null;
        referrerFirstName: string | null;
        referrerSuspended: boolean;
      }
    >;
    total: number;
    openCount: number;
    page: number;
    totalPages: number;
  }> {
    const db = getDb();
    const page = Math.max(1, Math.trunc(options.page ?? 1));
    const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20)));
    const offset = (page - 1) * limit;
    const statusFilter = options.status && options.status !== 'all' ? options.status : undefined;

    const whereClause = statusFilter ? eq(referralFraudFlags.status, statusFilter) : undefined;
    const [totalRow] = whereClause
      ? await db.select({ value: count() }).from(referralFraudFlags).where(whereClause)
      : await db.select({ value: count() }).from(referralFraudFlags);
    const total = dbIntegerToSafeNumber(totalRow?.value ?? 0, 'referral_fraud_total');
    const openCount = await this.countOpenFlags();

    const baseQuery = db
      .select({
        flag: referralFraudFlags,
        referrerUsername: users.username,
        referrerFirstName: users.firstName,
        referrerSuspended: users.referralRewardsSuspended,
      })
      .from(referralFraudFlags)
      .leftJoin(users, eq(referralFraudFlags.referrerTelegramId, users.telegramId));

    const rows = whereClause
      ? await baseQuery
          .where(whereClause)
          .orderBy(desc(referralFraudFlags.createdAt))
          .limit(limit)
          .offset(offset)
      : await baseQuery.orderBy(desc(referralFraudFlags.createdAt)).limit(limit).offset(offset);

    return {
      items: rows.map((r) => ({
        ...r.flag,
        referrerUsername: r.referrerUsername ?? null,
        referrerFirstName: r.referrerFirstName ?? null,
        referrerSuspended: Boolean(r.referrerSuspended),
      })),
      total,
      openCount,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Approve a referral fraud flag: marks it `'approved'`, releases any held
   * referral bonus idempotently into the referrer's wallet, and optionally
   * unsuspends the referrer's future referral rewards.
   */
  async approveFlag(
    flagId: string,
    adminTelegramId: number,
    options: { unsuspendReferrer?: boolean } = {}
  ): Promise<{
    approved: boolean;
    creditedAmount: number;
    flag: ReferralFraudFlagRow;
    deferredReason?: 'refund_in_progress';
  } | null> {
    const now = new Date();
    const unsuspend = options.unsuspendReferrer !== false;
    const db = getDb();

    // Peek heldIntentId before opening the transaction so we can lock
    // purchase_intents BEFORE referral_fraud_flags, matching RefundService's
    // lock hierarchy and preventing AB-BA deadlocks with refunds.
    const [peek] = await db
      .select({ heldIntentId: referralFraudFlags.heldIntentId })
      .from(referralFraudFlags)
      .where(eq(referralFraudFlags.id, flagId))
      .limit(1);
    if (!peek) return null;

    const outcome = await db.transaction(async (tx) => {
      let heldIntentRow: { id: string; status: string; refundedAt: Date | null } | undefined;
      if (peek.heldIntentId) {
        const [lockedIntent] = await tx
          .select({
            id: purchaseIntents.id,
            status: purchaseIntents.status,
            refundedAt: purchaseIntents.refundedAt,
          })
          .from(purchaseIntents)
          .where(eq(purchaseIntents.id, peek.heldIntentId))
          .for('update')
          .limit(1);
        heldIntentRow = lockedIntent;
      }

      const [flag] = await tx
        .select()
        .from(referralFraudFlags)
        .where(eq(referralFraudFlags.id, flagId))
        .for('update')
        .limit(1);
      if (!flag) return null;
      if (flag.status !== 'open') {
        return { approved: false, creditedAmount: 0, flag };
      }

      // Check whether an active or completed refund exists for the held purchase
      // intent so an admin cannot approve a referral payout while a refund is in flight.
      let activeRefundStatus: string | null = null;
      if (flag.heldIntentId && flag.heldAmount > 0) {
        const [refundRow] = await tx
          .select({ status: refundIntents.status })
          .from(refundIntents)
          .where(
            and(
              eq(refundIntents.purchaseIntentId, flag.heldIntentId),
              inArray(refundIntents.status, ['pending', 'reconciliation_required', 'completed'])
            )
          )
          .limit(1);
        activeRefundStatus = refundRow?.status ?? null;
      }

      if (activeRefundStatus === 'pending' || activeRefundStatus === 'reconciliation_required') {
        // Leave the flag open while the refund is still resolving so if the refund
        // completes it voids the flag, and if it fails the admin may retry approval.
        return {
          approved: false,
          creditedAmount: 0,
          flag,
          deferredReason: 'refund_in_progress' as const,
        };
      }

      // If the underlying purchase intent was refunded or is not completed,
      // forfeit the held payout instead of crediting a bonus for a refunded order.
      const heldIntentInvalid =
        Boolean(flag.heldIntentId) &&
        flag.heldAmount > 0 &&
        (activeRefundStatus === 'completed' ||
          !heldIntentRow ||
          heldIntentRow.status !== 'completed' ||
          heldIntentRow.refundedAt !== null);
      if (heldIntentInvalid) {
        const [voidedFlag] = await tx
          .update(referralFraudFlags)
          .set({
            status: 'rejected',
            reviewedBy: adminTelegramId,
            reviewedAt: now,
            updatedAt: now,
          })
          .where(and(eq(referralFraudFlags.id, flagId), eq(referralFraudFlags.status, 'open')))
          .returning();
        return { approved: false, creditedAmount: 0, flag: voidedFlag ?? flag };
      }

      const [updatedFlag] = await tx
        .update(referralFraudFlags)
        .set({
          status: 'approved',
          reviewedBy: adminTelegramId,
          reviewedAt: now,
          updatedAt: now,
        })
        .where(and(eq(referralFraudFlags.id, flagId), eq(referralFraudFlags.status, 'open')))
        .returning();
      if (!updatedFlag) return null;

      // Lock involved user rows in deterministic ascending telegramId order
      // (matching ReferralService) to eliminate AB-BA deadlocks across concurrent payouts.
      const userIdsToLock = Array.from(
        new Set(
          [flag.referrerTelegramId, flag.heldBuyerTelegramId].filter(
            (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
          )
        )
      ).sort((a, b) => a - b);
      if (userIdsToLock.length > 0) {
        await tx
          .select({ telegramId: users.telegramId })
          .from(users)
          .where(inArray(users.telegramId, userIdsToLock))
          .orderBy(asc(users.telegramId))
          .for('update');
      }

      if (unsuspend) {
        await tx
          .update(users)
          .set({ referralRewardsSuspended: false, updatedAt: now })
          .where(eq(users.telegramId, flag.referrerTelegramId));
      }

      let creditedAmount = 0;
      if (flag.heldAmount > 0 && flag.heldIntentId) {
        const referenceId = `ref_bonus_${flag.heldIntentId}`;
        const [already] = await tx
          .select({ id: walletTransactions.id })
          .from(walletTransactions)
          .where(eq(walletTransactions.referenceId, referenceId))
          .limit(1);

        if (!already) {
          // Atomically claim the one-time referral payout slot on the buyer BEFORE crediting
          // the referrer so two held flags for the same buyer can never double-pay.
          let canCredit = true;
          if (flag.heldBuyerTelegramId) {
            const [claimedBuyer] = await tx
              .update(users)
              .set({ referralBonusPaidAt: now, updatedAt: now })
              .where(
                and(
                  eq(users.telegramId, flag.heldBuyerTelegramId),
                  isNull(users.referralBonusPaidAt)
                )
              )
              .returning({ telegramId: users.telegramId });
            canCredit = Boolean(claimedBuyer);
          }

          if (canCredit) {
            const [updatedReferrer] = await tx
              .update(users)
              .set({
                balance: sql`${users.balance} + ${flag.heldAmount}`,
                updatedAt: now,
              })
              .where(eq(users.telegramId, flag.referrerTelegramId))
              .returning({ balance: users.balance });

            if (updatedReferrer) {
              await tx.insert(walletTransactions).values({
                id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
                telegramId: flag.referrerTelegramId,
                amount: flag.heldAmount,
                balanceAfter: updatedReferrer.balance,
                type: 'referral_bonus',
                referenceId,
                description: `Approved held referral bonus (${flag.id})`,
                createdAt: now,
              });
              creditedAmount = flag.heldAmount;
            }
          }
        }
      }

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: adminTelegramId,
        action: 'admin_approve_referral_fraud_flag',
        entityType: 'referral_fraud_flag',
        entityId: flag.id,
        targetTelegramId: flag.referrerTelegramId,
        metadata: JSON.stringify({
          creditedAmount,
          unsuspendReferrer: unsuspend,
          heldIntentId: flag.heldIntentId,
        }),
        createdAt: now,
      });

      return { approved: true, creditedAmount, flag: updatedFlag };
    });

    if (outcome?.approved && outcome.creditedAmount > 0) {
      this.notifyInvalidation(outcome.flag.referrerTelegramId);
    }
    return outcome;
  }

  /**
   * Reject a referral fraud flag: forfeits any held referral bonus and keeps
   * the referrer suspended from automatic referral payouts.
   */
  async rejectFlag(
    flagId: string,
    adminTelegramId: number
  ): Promise<{ rejected: boolean; flag: ReferralFraudFlagRow } | null> {
    const now = new Date();
    const db = getDb();

    return db.transaction(async (tx) => {
      const [flag] = await tx
        .select()
        .from(referralFraudFlags)
        .where(eq(referralFraudFlags.id, flagId))
        .for('update')
        .limit(1);
      if (!flag) return null;
      if (flag.status !== 'open') {
        return { rejected: false, flag };
      }

      const [updatedFlag] = await tx
        .update(referralFraudFlags)
        .set({
          status: 'rejected',
          reviewedBy: adminTelegramId,
          reviewedAt: now,
          updatedAt: now,
        })
        .where(and(eq(referralFraudFlags.id, flagId), eq(referralFraudFlags.status, 'open')))
        .returning();
      if (!updatedFlag) return null;

      await tx
        .update(users)
        .set({ referralRewardsSuspended: true, updatedAt: now })
        .where(eq(users.telegramId, flag.referrerTelegramId));

      await tx.insert(auditLogs).values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: adminTelegramId,
        action: 'admin_reject_referral_fraud_flag',
        entityType: 'referral_fraud_flag',
        entityId: flag.id,
        targetTelegramId: flag.referrerTelegramId,
        metadata: JSON.stringify({
          forfeitedAmount: flag.heldAmount,
          heldIntentId: flag.heldIntentId,
        }),
        createdAt: now,
      });

      return { rejected: true, flag: updatedFlag };
    });
  }
}
