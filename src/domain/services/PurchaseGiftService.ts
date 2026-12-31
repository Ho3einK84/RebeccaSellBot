import crypto from 'node:crypto';
import { and, count, desc, eq, inArray, isNull, lte, ne, or, sql, gte } from 'drizzle-orm';
import { getDb, type DbTransaction } from '../../infra/db.js';
import {
  promoCodes,
  purchaseGiftGrants,
  purchaseGifts,
  purchaseIntents,
  refundIntents,
  userConfigs,
  users,
  walletTransactions,
  PURCHASE_GIFT_REWARD_TYPES,
  PURCHASE_GIFT_TRIGGER_TYPES,
  type PurchaseGiftGrantRow,
  type PurchaseGiftRewardType,
  type PurchaseGiftRow,
  type PurchaseGiftTriggerType,
} from '../../infra/schema.js';

export type {
  PurchaseGiftGrantRow,
  PurchaseGiftRewardType,
  PurchaseGiftRow,
  PurchaseGiftTriggerType,
};
import { logger } from '../../infra/logger.js';
import { dbIntegerToSafeNumber } from './DbNumber.js';
import { computeReservedBalanceFloorInTx } from './WalletService.js';

export class RefundClawbackReservedConflictError extends Error {
  readonly code = 'REFUND_CLAWBACK_RESERVED_CONFLICT';
  constructor(
    public readonly purchaseIntentId: string,
    public readonly grantId: string
  ) {
    super(
      `REFUND_CLAWBACK_RESERVED_CONFLICT: cannot claw back gift ${grantId} while funds are reserved`
    );
    this.name = 'RefundClawbackReservedConflictError';
  }
}
import { activeConfigCountSql, normalizeDataLimit } from './ConfigLifecycle.js';
import { withConfigLock } from './ConfigLock.js';
import { isRemoteOutcomeIndeterminate } from './WalletSupport.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import {
  normalizeRebeccaPanelAccess,
  type NormalizedRebeccaPanelAccess,
} from './RebeccaPanelAccess.js';
import { rebeccaGetUser, rebeccaUpdateUser, type RebeccaService } from './RebeccaService.js';

export const MAX_PURCHASE_GIFTS = 50;

export interface CreatePurchaseGiftInput {
  title: string;
  triggerType: PurchaseGiftTriggerType;
  targetId?: string | null;
  minEarlyDays?: number | null;
  rewardType: PurchaseGiftRewardType;
  rewardValue: number;
  promoDiscountType?: 'discount_percent' | 'discount_fixed' | null;
  promoValidDays?: number | null;
  maxUsesPerUser?: number | null;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  active?: boolean;
}

export interface UpdatePurchaseGiftInput {
  title?: string;
  triggerType?: PurchaseGiftTriggerType;
  targetId?: string | null;
  minEarlyDays?: number | null;
  rewardType?: PurchaseGiftRewardType;
  rewardValue?: number;
  promoDiscountType?: 'discount_percent' | 'discount_fixed' | null;
  promoValidDays?: number | null;
  maxUsesPerUser?: number | null;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  active?: boolean;
}

export interface EarlyRenewalGiftPreview {
  giftId: string;
  title: string;
  minEarlyDays: number;
  rewardType: PurchaseGiftRewardType;
  rewardValue: number;
  promoDiscountType: string | null;
  promoValidDays: number | null;
}

export interface GrantedPurchaseGiftResult {
  grantId: string;
  giftId: string;
  title: string;
  rewardType: PurchaseGiftRewardType;
  rewardValue: number;
  generatedPromoCode?: string;
  promoDiscountType?: string | null;
}

export interface GrantForPurchaseParams {
  purchaseIntentId: string;
  telegramId: number;
  kind: 'new_config' | 'renew_config';
  packageId?: string | null;
  categoryId?: string | null;
  configUsername?: string | null;
  panelId?: string | null;
  remoteUserId?: number | null;
  isFirstPurchase?: boolean;
  /** Whole remaining days on the config right BEFORE renewal (for early_renewal gifts). */
  remainingDaysBeforeRenewal?: number | null;
  now?: Date;
}

export interface ClawbackPurchaseGiftsResult {
  clawedBackCount: number;
  walletCreditReversed: number;
  deactivatedPromoCodes: string[];
}

export function validatePurchaseGiftInput(input: CreatePurchaseGiftInput): CreatePurchaseGiftInput {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 120) {
    throw new Error('INVALID_GIFT_TITLE');
  }
  if (!PURCHASE_GIFT_TRIGGER_TYPES.includes(input.triggerType)) {
    throw new Error('INVALID_GIFT_TRIGGER');
  }
  if (!PURCHASE_GIFT_REWARD_TYPES.includes(input.rewardType)) {
    throw new Error('INVALID_GIFT_REWARD');
  }
  if (!Number.isSafeInteger(input.rewardValue) || input.rewardValue <= 0) {
    throw new Error('INVALID_GIFT_REWARD_VALUE');
  }

  let targetId: string | null = input.targetId?.trim() || null;
  if (input.triggerType === 'package' || input.triggerType === 'category') {
    if (!targetId) throw new Error('GIFT_TARGET_REQUIRED');
  } else {
    targetId = null;
  }

  let minEarlyDays: number | null = null;
  if (input.triggerType === 'early_renewal') {
    if (
      typeof input.minEarlyDays !== 'number' ||
      !Number.isSafeInteger(input.minEarlyDays) ||
      input.minEarlyDays < 1 ||
      input.minEarlyDays > 365
    ) {
      throw new Error('INVALID_MIN_EARLY_DAYS');
    }
    minEarlyDays = input.minEarlyDays;
  }

  let promoDiscountType: 'discount_percent' | 'discount_fixed' | null = null;
  let promoValidDays: number | null = null;
  if (input.rewardType === 'promo_code') {
    const dt = input.promoDiscountType ?? 'discount_percent';
    if (dt !== 'discount_percent' && dt !== 'discount_fixed') {
      throw new Error('INVALID_PROMO_DISCOUNT_TYPE');
    }
    if (dt === 'discount_percent' && (input.rewardValue < 1 || input.rewardValue > 100)) {
      throw new Error('INVALID_PROMO_PERCENT_VALUE');
    }
    if (dt === 'discount_fixed' && input.rewardValue > 2_147_483_647) {
      throw new Error('INVALID_GIFT_REWARD_VALUE');
    }
    promoDiscountType = dt;
    if (input.promoValidDays !== undefined && input.promoValidDays !== null) {
      if (
        !Number.isSafeInteger(input.promoValidDays) ||
        input.promoValidDays < 1 ||
        input.promoValidDays > 365
      ) {
        throw new Error('INVALID_PROMO_VALID_DAYS');
      }
      promoValidDays = input.promoValidDays;
    } else {
      promoValidDays = 30;
    }
  }

  let maxUsesPerUser: number | null = null;
  if (input.maxUsesPerUser !== undefined && input.maxUsesPerUser !== null) {
    if (!Number.isSafeInteger(input.maxUsesPerUser) || input.maxUsesPerUser < 1) {
      throw new Error('INVALID_MAX_USES_PER_USER');
    }
    maxUsesPerUser = input.maxUsesPerUser;
  }

  if (input.startsAt && input.expiresAt && input.startsAt.getTime() >= input.expiresAt.getTime()) {
    throw new Error('INVALID_GIFT_WINDOW');
  }

  return {
    title,
    triggerType: input.triggerType,
    targetId,
    minEarlyDays,
    rewardType: input.rewardType,
    rewardValue: input.rewardValue,
    promoDiscountType,
    promoValidDays,
    maxUsesPerUser,
    startsAt: input.startsAt ?? null,
    expiresAt: input.expiresAt ?? null,
    active: input.active ?? true,
  };
}

export function computeRemainingDaysBeforeExpiry(
  expireTimestampSec: number | null | undefined,
  panelStatus: string | null | undefined,
  now: Date = new Date()
): number | null {
  if (panelStatus !== 'active' && panelStatus !== 'limited') return null;
  if (typeof expireTimestampSec !== 'number' || !Number.isFinite(expireTimestampSec)) return null;
  const nowSec = Math.floor(now.getTime() / 1000);
  const diffSec = expireTimestampSec - nowSec;
  if (diffSec <= 0) return 0;
  return Math.floor(diffSec / 86_400);
}

/**
 * Pure helper to format a human-readable reward badge string for UI/Telegram.
 */
export function formatPurchaseGiftRewardLabel(
  gift: Pick<PurchaseGiftRow, 'rewardType' | 'rewardValue' | 'promoDiscountType'>,
  locale: 'fa' | 'en'
): string {
  const nf = new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US');
  const val = nf.format(gift.rewardValue);
  switch (gift.rewardType) {
    case 'extra_gb':
      return locale === 'fa' ? `+${val} گیگابایت حجم هدیه` : `+${val} GB Bonus Traffic`;
    case 'extra_days':
      return locale === 'fa' ? `+${val} روز زمان هدیه` : `+${val} Bonus Days`;
    case 'wallet_credit':
      return locale === 'fa' ? `${val} تومان شارژ کیف پول` : `${val} Toman Wallet Credit`;
    case 'promo_code':
      if (gift.promoDiscountType === 'discount_fixed') {
        return locale === 'fa' ? `کد تخفیف ${val} تومانی` : `${val} Toman Promo Code`;
      }
      return locale === 'fa' ? `کد تخفیف ${val}٪` : `${val}% Promo Code`;
    default:
      return val;
  }
}

export class PurchaseGiftService {
  private readonly panels?: NormalizedRebeccaPanelAccess;
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(panels?: RebeccaPanelRegistry | RebeccaService) {
    if (panels) {
      this.panels = normalizeRebeccaPanelAccess(panels);
    }
  }

  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // never break caller
      }
    }
  }

  async listGifts(includeInactive = true): Promise<PurchaseGiftRow[]> {
    const db = getDb();
    const rows = includeInactive
      ? await db.select().from(purchaseGifts).orderBy(desc(purchaseGifts.createdAt))
      : await db
          .select()
          .from(purchaseGifts)
          .where(eq(purchaseGifts.active, true))
          .orderBy(desc(purchaseGifts.createdAt));
    return rows;
  }

  async getGiftById(id: string): Promise<PurchaseGiftRow | undefined> {
    const [row] = await getDb()
      .select()
      .from(purchaseGifts)
      .where(eq(purchaseGifts.id, id))
      .limit(1);
    return row;
  }

  async createGift(raw: CreatePurchaseGiftInput): Promise<PurchaseGiftRow> {
    const validated = validatePurchaseGiftInput(raw);
    const db = getDb();
    const [existingCount] = await db.select({ value: count() }).from(purchaseGifts);
    if (
      dbIntegerToSafeNumber(existingCount?.value ?? 0, 'purchase_gifts_count') >= MAX_PURCHASE_GIFTS
    ) {
      throw new Error('MAX_PURCHASE_GIFTS_REACHED');
    }
    const id = `pg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date();
    const [created] = await db
      .insert(purchaseGifts)
      .values({
        id,
        title: validated.title,
        triggerType: validated.triggerType,
        targetId: validated.targetId ?? null,
        minEarlyDays: validated.minEarlyDays ?? null,
        rewardType: validated.rewardType,
        rewardValue: validated.rewardValue,
        promoDiscountType: validated.promoDiscountType ?? null,
        promoValidDays: validated.promoValidDays ?? null,
        maxUsesPerUser: validated.maxUsesPerUser ?? null,
        startsAt: validated.startsAt ?? null,
        expiresAt: validated.expiresAt ?? null,
        active: validated.active ?? true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return created!;
  }

  async updateGift(id: string, patch: UpdatePurchaseGiftInput): Promise<PurchaseGiftRow | null> {
    const existing = await this.getGiftById(id);
    if (!existing) return null;

    const merged = validatePurchaseGiftInput({
      title: patch.title ?? existing.title,
      triggerType: (patch.triggerType ?? existing.triggerType) as PurchaseGiftTriggerType,
      targetId: patch.targetId !== undefined ? patch.targetId : existing.targetId,
      minEarlyDays: patch.minEarlyDays !== undefined ? patch.minEarlyDays : existing.minEarlyDays,
      rewardType: (patch.rewardType ?? existing.rewardType) as PurchaseGiftRewardType,
      rewardValue: patch.rewardValue ?? existing.rewardValue,
      promoDiscountType:
        patch.promoDiscountType !== undefined
          ? patch.promoDiscountType
          : (existing.promoDiscountType as 'discount_percent' | 'discount_fixed' | null),
      promoValidDays:
        patch.promoValidDays !== undefined ? patch.promoValidDays : existing.promoValidDays,
      maxUsesPerUser:
        patch.maxUsesPerUser !== undefined ? patch.maxUsesPerUser : existing.maxUsesPerUser,
      startsAt: patch.startsAt !== undefined ? patch.startsAt : existing.startsAt,
      expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
      active: patch.active !== undefined ? patch.active : existing.active,
    });

    const [updated] = await getDb()
      .update(purchaseGifts)
      .set({
        title: merged.title,
        triggerType: merged.triggerType,
        targetId: merged.targetId ?? null,
        minEarlyDays: merged.minEarlyDays ?? null,
        rewardType: merged.rewardType,
        rewardValue: merged.rewardValue,
        promoDiscountType: merged.promoDiscountType ?? null,
        promoValidDays: merged.promoValidDays ?? null,
        maxUsesPerUser: merged.maxUsesPerUser ?? null,
        startsAt: merged.startsAt ?? null,
        expiresAt: merged.expiresAt ?? null,
        active: merged.active ?? true,
        updatedAt: new Date(),
      })
      .where(eq(purchaseGifts.id, id))
      .returning();
    return updated ?? null;
  }

  async deleteGift(id: string): Promise<boolean> {
    const deleted = await getDb()
      .delete(purchaseGifts)
      .where(eq(purchaseGifts.id, id))
      .returning({ id: purchaseGifts.id });
    return deleted.length > 0;
  }

  async listRecentGrants(limit = 30): Promise<PurchaseGiftGrantRow[]> {
    return getDb()
      .select()
      .from(purchaseGiftGrants)
      .orderBy(desc(purchaseGiftGrants.createdAt))
      .limit(Math.max(1, Math.min(limit, 100)));
  }

  /**
   * Return active early-renewal gifts that a config currently qualifies for
   * (used on Telegram service card, WebApp renewal options, and expiry reminders).
   */
  async findEligibleEarlyRenewalGifts(
    config: { panelExpire?: number | null; panelStatus?: string | null },
    telegramId: number,
    now: Date = new Date()
  ): Promise<EarlyRenewalGiftPreview[]> {
    const remainingDays = computeRemainingDaysBeforeExpiry(
      config.panelExpire,
      config.panelStatus,
      now
    );
    if (remainingDays === null || remainingDays < 1) return [];

    const db = getDb();
    const candidates = await db
      .select()
      .from(purchaseGifts)
      .where(
        and(
          eq(purchaseGifts.active, true),
          eq(purchaseGifts.triggerType, 'early_renewal'),
          or(isNull(purchaseGifts.startsAt), lte(purchaseGifts.startsAt, now)),
          or(isNull(purchaseGifts.expiresAt), gte(purchaseGifts.expiresAt, now))
        )
      )
      .orderBy(desc(purchaseGifts.createdAt));

    const matched = candidates.filter(
      (g) => typeof g.minEarlyDays === 'number' && remainingDays >= g.minEarlyDays
    );
    if (matched.length === 0) return [];

    const usageMap = await this.loadUserGiftUsageCounts(
      telegramId,
      matched.map((g) => g.id)
    );

    const eligible: EarlyRenewalGiftPreview[] = [];
    for (const gift of matched) {
      const usedCount = usageMap.get(gift.id) ?? 0;
      if (gift.maxUsesPerUser != null && usedCount >= gift.maxUsesPerUser) continue;
      eligible.push({
        giftId: gift.id,
        title: gift.title,
        minEarlyDays: gift.minEarlyDays!,
        rewardType: gift.rewardType as PurchaseGiftRewardType,
        rewardValue: gift.rewardValue,
        promoDiscountType: gift.promoDiscountType ?? null,
        promoValidDays: gift.promoValidDays ?? null,
      });
    }
    return eligible;
  }

  /**
   * Evaluate and idempotently grant all qualifying gifts for a completed
   * purchase or renewal intent. Safe to retry — unique `(giftId, purchaseIntentId)`
   * guarantees at-most-once awarding per offer per purchase.
   */
  async grantForCompletedPurchase(
    params: GrantForPurchaseParams
  ): Promise<GrantedPurchaseGiftResult[]> {
    const now = params.now ?? new Date();
    const db = getDb();
    const activeGifts = await db
      .select()
      .from(purchaseGifts)
      .where(
        and(
          eq(purchaseGifts.active, true),
          or(isNull(purchaseGifts.startsAt), lte(purchaseGifts.startsAt, now)),
          or(isNull(purchaseGifts.expiresAt), gte(purchaseGifts.expiresAt, now))
        )
      );

    if (activeGifts.length === 0) return [];

    const qualifying = activeGifts.filter((gift) => {
      switch (gift.triggerType) {
        case 'first_purchase':
          return params.kind === 'new_config' && Boolean(params.isFirstPurchase);
        case 'package':
          return Boolean(params.packageId && gift.targetId === params.packageId);
        case 'category':
          return Boolean(params.categoryId && gift.targetId === params.categoryId);
        case 'early_renewal':
          return (
            params.kind === 'renew_config' &&
            typeof gift.minEarlyDays === 'number' &&
            typeof params.remainingDaysBeforeRenewal === 'number' &&
            params.remainingDaysBeforeRenewal >= gift.minEarlyDays
          );
        default:
          return false;
      }
    });

    if (qualifying.length === 0) return [];

    const usageMap = await this.loadUserGiftUsageCounts(
      params.telegramId,
      qualifying.map((g) => g.id)
    );
    const granted: GrantedPurchaseGiftResult[] = [];

    for (const gift of qualifying) {
      const usedCount = usageMap.get(gift.id) ?? 0;
      if (gift.maxUsesPerUser != null && usedCount >= gift.maxUsesPerUser) {
        continue;
      }

      try {
        const result = await this.applySingleGift(gift, params, now);
        if (result) {
          granted.push(result);
          usageMap.set(gift.id, usedCount + 1);
        }
      } catch (err) {
        logger.warn(
          { err, giftId: gift.id, purchaseIntentId: params.purchaseIntentId },
          'Purchase gift grant failed; continuing without disrupting purchase'
        );
      }
    }

    if (granted.some((g) => g.rewardType === 'wallet_credit')) {
      this.notifyInvalidation(params.telegramId);
    }

    return granted;
  }

  private async applySingleGift(
    gift: PurchaseGiftRow,
    params: GrantForPurchaseParams,
    now: Date
  ): Promise<GrantedPurchaseGiftResult | null> {
    const db = getDb();
    const grantId = `pgg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const rewardType = gift.rewardType as PurchaseGiftRewardType;

    const assertIntentEligibleAndUsageUnderLimitInTx = async (
      tx: Pick<DbTransaction, 'select'>
    ): Promise<boolean> => {
      // Lock purchase_intents FOR UPDATE (matching RefundService's lock hierarchy)
      // so a concurrent self-refund cannot complete while we grant rewards.
      const [lockedIntent] = await tx
        .select({
          id: purchaseIntents.id,
          amount: purchaseIntents.amount,
          status: purchaseIntents.status,
          refundedAt: purchaseIntents.refundedAt,
        })
        .from(purchaseIntents)
        .where(eq(purchaseIntents.id, params.purchaseIntentId))
        .for('update')
        .limit(1);
      if (
        !lockedIntent ||
        lockedIntent.status !== 'completed' ||
        lockedIntent.refundedAt !== null
      ) {
        return false;
      }

      const [activeRefund] = await tx
        .select({ id: refundIntents.id })
        .from(refundIntents)
        .where(
          and(
            eq(refundIntents.purchaseIntentId, params.purchaseIntentId),
            inArray(refundIntents.status, ['pending', 'reconciliation_required', 'completed'])
          )
        )
        .limit(1);
      if (activeRefund) {
        return false;
      }

      // Serialize per-user maxUsesPerUser and first-purchase checks under the user row lock.
      await tx
        .select({ telegramId: users.telegramId })
        .from(users)
        .where(eq(users.telegramId, params.telegramId))
        .for('update')
        .limit(1);

      if (gift.triggerType === 'first_purchase') {
        if (lockedIntent.amount <= 0) {
          return false;
        }
        const [priorPaid] = await tx
          .select({ id: purchaseIntents.id })
          .from(purchaseIntents)
          .where(
            and(
              eq(purchaseIntents.telegramId, params.telegramId),
              ne(purchaseIntents.id, params.purchaseIntentId),
              eq(purchaseIntents.status, 'completed'),
              isNull(purchaseIntents.refundedAt),
              inArray(purchaseIntents.type, ['new_config', 'renew_config']),
              sql`${purchaseIntents.amount} > 0`
            )
          )
          .limit(1);
        if (priorPaid) {
          return false;
        }
      }

      if (gift.maxUsesPerUser != null) {
        const [usageRow] = await tx
          .select({ used: count() })
          .from(purchaseGiftGrants)
          .where(
            and(
              eq(purchaseGiftGrants.telegramId, params.telegramId),
              eq(purchaseGiftGrants.giftId, gift.id),
              eq(purchaseGiftGrants.status, 'granted')
            )
          );
        const used = dbIntegerToSafeNumber(usageRow?.used ?? 0, 'purchase_gift_usage_count');
        if (used >= gift.maxUsesPerUser) {
          return false;
        }
      }
      return true;
    };

    if (rewardType === 'wallet_credit') {
      const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const inserted = await db.transaction(async (tx) => {
        if (!(await assertIntentEligibleAndUsageUnderLimitInTx(tx))) return null;

        const [grantRow] = await tx
          .insert(purchaseGiftGrants)
          .values({
            id: grantId,
            giftId: gift.id,
            purchaseIntentId: params.purchaseIntentId,
            telegramId: params.telegramId,
            rewardType,
            rewardValue: gift.rewardValue,
            walletTransactionId: txId,
            status: 'granted',
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: purchaseGiftGrants.id });
        if (!grantRow) return null;

        const [updatedUser] = await tx
          .update(users)
          .set({
            balance: sql`${users.balance} + ${gift.rewardValue}`,
            updatedAt: now,
          })
          .where(eq(users.telegramId, params.telegramId))
          .returning({ balance: users.balance });
        if (!updatedUser) throw new Error('GIFT_USER_NOT_FOUND');

        await tx.insert(walletTransactions).values({
          id: txId,
          telegramId: params.telegramId,
          amount: gift.rewardValue,
          balanceAfter: updatedUser.balance,
          type: 'purchase_gift',
          referenceId: `pgift_${grantId}`,
          description: `Purchase gift (${gift.title}) for ${params.purchaseIntentId}`,
          createdAt: now,
        });
        return grantRow;
      });
      if (!inserted) return null;
      return {
        grantId,
        giftId: gift.id,
        title: gift.title,
        rewardType,
        rewardValue: gift.rewardValue,
      };
    }

    if (rewardType === 'promo_code') {
      const code = `GIFT${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const promoId = crypto.randomUUID();
      const validDays = gift.promoValidDays ?? 30;
      const expiresAt = new Date(now.getTime() + validDays * 86_400_000);
      const promoType =
        gift.promoDiscountType === 'discount_fixed' ? 'discount_fixed' : 'discount_percent';
      const promoValue =
        promoType === 'discount_fixed'
          ? Math.min(gift.rewardValue, 2_147_483_647)
          : Math.min(gift.rewardValue, 100);

      const inserted = await db.transaction(async (tx) => {
        if (!(await assertIntentEligibleAndUsageUnderLimitInTx(tx))) return null;

        const [grantRow] = await tx
          .insert(purchaseGiftGrants)
          .values({
            id: grantId,
            giftId: gift.id,
            purchaseIntentId: params.purchaseIntentId,
            telegramId: params.telegramId,
            rewardType,
            rewardValue: gift.rewardValue,
            generatedPromoCode: code,
            status: 'granted',
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: purchaseGiftGrants.id });
        if (!grantRow) return null;

        await tx.insert(promoCodes).values({
          id: promoId,
          code,
          type: promoType,
          value: promoValue,
          maxUses: 1,
          maxUsesPerUser: 1,
          currentUses: 0,
          active: true,
          expiresAt,
          createdAt: now,
        });
        return grantRow;
      });
      if (!inserted) return null;
      return {
        grantId,
        giftId: gift.id,
        title: gift.title,
        rewardType,
        rewardValue: gift.rewardValue,
        generatedPromoCode: code,
        promoDiscountType: promoType,
      };
    }

    // extra_gb or extra_days applied directly onto the purchased/renewed config
    // under `withConfigLock` without ever resetting traffic.
    if (!this.panels || !params.configUsername || !params.panelId) {
      return null;
    }
    const panelId = params.panelId;
    const configUsername = params.configUsername;

    return withConfigLock(panelId, configUsername, async (lease) => {
      const rebeccaService = this.panels!.getService(panelId);
      const ref = {
        username: configUsername,
        ...(params.remoteUserId ? { remoteUserId: params.remoteUserId } : {}),
      };
      const remote = await rebeccaGetUser(rebeccaService, ref);
      if (remote.status === 'disabled' || remote.status === 'deleted') {
        return null;
      }

      const nowSec = Math.floor(now.getTime() / 1000);
      const gib = 1024 ** 3;
      const existingLimit = normalizeDataLimit(remote.data_limit) ?? null;
      const existingUsed =
        typeof remote.used_traffic === 'number' && Number.isFinite(remote.used_traffic)
          ? Math.max(0, remote.used_traffic)
          : 0;
      const existingExpire =
        typeof remote.expire === 'number' && Number.isFinite(remote.expire) && remote.expire > 0
          ? remote.expire
          : null;

      let updatePayload: Record<string, unknown> | null = null;
      let expectedLocalDataLimit: number | undefined;
      let expectedLocalExpire: number | undefined;
      let expectedLocalOnHold: number | undefined;
      let expectedLocalStatus: string | undefined;

      if (rewardType === 'extra_gb') {
        if (existingLimit === null || existingLimit <= 0) return null;
        if (remote.status === 'expired' || (existingExpire !== null && existingExpire <= nowSec)) {
          return null;
        }
        const rawNextLimit = existingLimit + gift.rewardValue * gib;
        const nextLimit = Number.isSafeInteger(rawNextLimit)
          ? rawNextLimit
          : Number.MAX_SAFE_INTEGER;
        const reactivate = remote.status === 'limited' && nextLimit > existingUsed;
        updatePayload = {
          data_limit: nextLimit,
          ...(reactivate ? { status: 'active' } : {}),
        };
        expectedLocalDataLimit = nextLimit;
        if (reactivate) expectedLocalStatus = 'active';
      } else if (rewardType === 'extra_days') {
        const deltaSec = gift.rewardValue * 86_400;
        if (remote.status === 'on_hold') {
          const prevHold =
            typeof remote.on_hold_expire_duration === 'number' &&
            Number.isSafeInteger(remote.on_hold_expire_duration) &&
            remote.on_hold_expire_duration > 0
              ? remote.on_hold_expire_duration
              : null;
          if (prevHold === null) return null;
          const nextHold = prevHold + deltaSec;
          if (!Number.isSafeInteger(nextHold) || nextHold > Number.MAX_SAFE_INTEGER) return null;
          updatePayload = { on_hold_expire_duration: nextHold };
          expectedLocalOnHold = nextHold;
        } else if (existingExpire !== null) {
          const baseExpire = existingExpire > nowSec ? existingExpire : nowSec;
          const nextExpire = baseExpire + deltaSec;
          if (!Number.isSafeInteger(nextExpire) || nextExpire > Number.MAX_SAFE_INTEGER)
            return null;
          const trafficExhausted =
            existingLimit !== null && existingLimit > 0 && existingUsed >= existingLimit;
          const reactivate = remote.status === 'expired' && !trafficExhausted;
          updatePayload = {
            expire: nextExpire,
            ...(reactivate ? { status: 'active' } : {}),
          };
          expectedLocalExpire = nextExpire;
          if (reactivate) expectedLocalStatus = 'active';
        } else {
          return null;
        }
      }

      if (!updatePayload) return null;

      // Claim idempotency row AFTER verifying eligibility and BEFORE mutating remote panel.
      const claimed = await db.transaction(async (tx) => {
        if (!(await assertIntentEligibleAndUsageUnderLimitInTx(tx))) return null;
        const [row] = await tx
          .insert(purchaseGiftGrants)
          .values({
            id: grantId,
            giftId: gift.id,
            purchaseIntentId: params.purchaseIntentId,
            telegramId: params.telegramId,
            rewardType,
            rewardValue: gift.rewardValue,
            status: 'granted',
            createdAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: purchaseGiftGrants.id });
        return row ?? null;
      });
      if (!claimed) return null;

      try {
        lease.assertLeaseHeld();
        const updated = await rebeccaUpdateUser(rebeccaService, ref, updatePayload);
        const syncedAt = new Date();
        await db.transaction(async (tx) => {
          await tx
            .update(userConfigs)
            .set({
              ...(expectedLocalDataLimit !== undefined
                ? {
                    panelDataLimit:
                      normalizeDataLimit(updated.data_limit) ?? expectedLocalDataLimit,
                  }
                : {}),
              ...(expectedLocalOnHold !== undefined
                ? {
                    panelOnHoldExpireDuration:
                      updated.on_hold_expire_duration ?? expectedLocalOnHold,
                  }
                : {}),
              ...(expectedLocalExpire !== undefined
                ? { panelExpire: updated.expire ?? expectedLocalExpire }
                : {}),
              ...(expectedLocalStatus !== undefined
                ? { panelStatus: updated.status ?? expectedLocalStatus }
                : {}),
              lastSyncedAt: syncedAt,
              updatedAt: syncedAt,
            })
            .where(
              and(eq(userConfigs.panelId, panelId), eq(userConfigs.configUsername, configUsername))
            );
          if (expectedLocalStatus !== undefined) {
            await tx
              .update(users)
              .set({
                activeSubscriptionCount: activeConfigCountSql(params.telegramId),
                updatedAt: syncedAt,
              })
              .where(eq(users.telegramId, params.telegramId));
          }
        });

        return {
          grantId,
          giftId: gift.id,
          title: gift.title,
          rewardType,
          rewardValue: gift.rewardValue,
        };
      } catch (err) {
        // Only remove grant row when remote mutation definitely did not succeed.
        if (!isRemoteOutcomeIndeterminate(err)) {
          await db
            .delete(purchaseGiftGrants)
            .where(eq(purchaseGiftGrants.id, grantId))
            .catch(() => undefined);
        }
        throw err;
      }
    });
  }

  private async loadUserGiftUsageCounts(
    telegramId: number,
    giftIds: string[]
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (giftIds.length === 0) return map;
    const rows = await getDb()
      .select({
        giftId: purchaseGiftGrants.giftId,
        used: count(),
      })
      .from(purchaseGiftGrants)
      .where(
        and(
          eq(purchaseGiftGrants.telegramId, telegramId),
          inArray(purchaseGiftGrants.giftId, giftIds),
          eq(purchaseGiftGrants.status, 'granted')
        )
      )
      .groupBy(purchaseGiftGrants.giftId);
    for (const row of rows) {
      if (row.giftId) {
        map.set(row.giftId, dbIntegerToSafeNumber(row.used ?? 0, 'purchase_gift_usage_count'));
      }
    }
    return map;
  }
}

/**
 * Atomically claw back all granted purchase gifts attached to a refunded
 * `purchaseIntentId` inside the refund transaction:
 * - Reverses `wallet_credit` grants with a `purchase_gift_clawback` debit transaction.
 * - Deactivates any generated single-use `promo_code` (`active = false`).
 * - Marks grants `status = 'clawed_back'` with `clawedBackAt`.
 */
export async function clawbackPurchaseGiftsInTx(
  tx: Pick<DbTransaction, 'select' | 'update' | 'insert'>,
  purchaseIntentId: string,
  telegramId: number,
  now: Date = new Date()
): Promise<ClawbackPurchaseGiftsResult> {
  const grants = await tx
    .select()
    .from(purchaseGiftGrants)
    .where(
      and(
        eq(purchaseGiftGrants.purchaseIntentId, purchaseIntentId),
        eq(purchaseGiftGrants.status, 'granted')
      )
    )
    .for('update');

  if (grants.length === 0) {
    return { clawedBackCount: 0, walletCreditReversed: 0, deactivatedPromoCodes: [] };
  }

  let walletCreditReversed = 0;
  const deactivatedPromoCodes: string[] = [];

  for (const grant of grants) {
    if (grant.rewardType === 'wallet_credit' && grant.rewardValue > 0) {
      // Lock the user row and recover the full wallet_credit reward.
      // Negative balance (enforceable debt) is explicitly permitted by schema CHECK
      // constraints when no purchase reservation is active; if a concurrent purchase
      // reservation would breach its balance floor, throw a retryable conflict so
      // refund reconciliation completes the full clawback after the reservation settles
      // instead of silently forgiving the gift.
      const [lockedUser] = await tx
        .select({
          balance: users.balance,
          reservedBalance: users.reservedBalance,
        })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .for('update')
        .limit(1);

      if (lockedUser) {
        const reserved = Math.max(0, lockedUser.reservedBalance ?? 0);
        if (reserved > 0) {
          const reservedFloor = await computeReservedBalanceFloorInTx(tx, telegramId, reserved);
          if (lockedUser.balance - grant.rewardValue < reservedFloor) {
            logger.warn(
              {
                purchaseIntentId,
                grantId: grant.id,
                telegramId,
                requestedClawback: grant.rewardValue,
                balance: lockedUser.balance,
                reservedBalance: reserved,
                reservedFloor,
              },
              'Deferring purchase gift wallet clawback: active reservation would breach balance floor'
            );
            throw new RefundClawbackReservedConflictError(purchaseIntentId, grant.id);
          }
        }

        const [updatedUser] = await tx
          .update(users)
          .set({
            balance: sql`${users.balance} - ${grant.rewardValue}`,
            updatedAt: now,
          })
          .where(eq(users.telegramId, telegramId))
          .returning({ balance: users.balance });

        if (!updatedUser) {
          throw new Error('REFUND_USER_NOT_FOUND');
        }

        await tx.insert(walletTransactions).values({
          id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          telegramId,
          amount: -grant.rewardValue,
          balanceAfter: updatedUser.balance,
          type: 'purchase_gift_clawback',
          referenceId: `pgift_clawback_${grant.id}`,
          description: `Purchase gift clawback on refund (${purchaseIntentId})`,
          createdAt: now,
        });
        walletCreditReversed += grant.rewardValue;
      }
    }

    if (grant.rewardType === 'promo_code' && grant.generatedPromoCode) {
      await tx
        .update(promoCodes)
        .set({ active: false })
        .where(eq(promoCodes.code, grant.generatedPromoCode));
      deactivatedPromoCodes.push(grant.generatedPromoCode);
    }

    await tx
      .update(purchaseGiftGrants)
      .set({ status: 'clawed_back', clawedBackAt: now })
      .where(eq(purchaseGiftGrants.id, grant.id));
  }

  return {
    clawedBackCount: grants.length,
    walletCreditReversed,
    deactivatedPromoCodes,
  };
}
