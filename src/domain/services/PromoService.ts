import { and, count, desc, eq, gt, ilike, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { NodePgTransaction } from 'drizzle-orm/node-postgres';
import crypto from 'crypto';
import { getDb } from '../../infra/db.js';
import type * as schema from '../../infra/schema.js';
import {
  codeRedemptions,
  promoCodes,
  purchaseIntents,
  users,
  walletTransactions,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import type { UserGroupService } from './UserGroupService.js';

const PROMO_TYPES = ['discount_percent', 'discount_fixed', 'gift_credit', 'gift_gb'] as const;
const PURCHASE_PROMO_TYPES = ['discount_percent', 'discount_fixed', 'gift_gb'] as const;
const MAX_DATABASE_INTEGER = 2_147_483_647;
export const MAX_GIFT_GB = 10_000;

export type PromoType = (typeof PROMO_TYPES)[number];
export type PurchasePromoType = (typeof PURCHASE_PROMO_TYPES)[number];
export type PromoCodeRecord = typeof promoCodes.$inferSelect;
type DbTransaction = NodePgTransaction<typeof schema, ExtractTablesWithRelations<typeof schema>>;

export interface RedeemResult {
  success: boolean;
  messageKey: string;
  code?: string;
  codeType?: PromoType;
  value?: number;
  minPurchaseAmount?: number;
  maxDiscountAmount?: number | null;
}

/** A non-authoritative display quote. The saga must reserve the code again. */
export interface PromoQuote {
  code: string;
  type: PurchasePromoType;
  value: number;
  finalAmount: number;
  finalGbAmount: number;
  discountAmount?: number;
}

export interface PromoRedemptionItem {
  id: string;
  code: string;
  telegramId: number;
  username: string | null;
  firstName: string | null;
  status: string;
  redeemedAt: Date;
  purchaseIntentId: string | null;
  purchaseAmount: number | null;
  purchaseType: string | null;
}

/** Result of an atomic, transaction-bound purchase promo reservation. */
export interface ReservedPurchasePromo extends PromoQuote {
  intentId: string;
}

export class PromoValidationError extends Error {
  constructor(public readonly messageKey: string) {
    super(messageKey);
    this.name = 'PromoValidationError';
  }
}

export class PromoService {
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  constructor(
    private readonly userGroupService?: Pick<
      UserGroupService,
      'getEffectiveUserPolicy' | 'getEffectiveUserPolicyInTx'
    >
  ) {}

  /** Register a callback invoked post-commit whenever a promo redemption credits a user wallet. */
  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // Non-fatal cache invalidation hook error
      }
    }
  }

  private async assertPromoAllowedForUser(
    dbOrTx: Pick<DbTransaction, 'select'> | ReturnType<typeof getDb>,
    telegramId: number,
    explicitAllowed?: boolean
  ): Promise<void> {
    if (explicitAllowed === false) {
      throw new PromoValidationError('promo_not_allowed_for_group');
    }
    if (explicitAllowed === true || !this.userGroupService) return;
    const policy =
      typeof this.userGroupService.getEffectiveUserPolicyInTx === 'function'
        ? await this.userGroupService.getEffectiveUserPolicyInTx(dbOrTx, telegramId)
        : await this.userGroupService.getEffectiveUserPolicy(telegramId);
    if (!policy.allowPromoCodes) {
      throw new PromoValidationError('promo_not_allowed_for_group');
    }
  }

  async listCodes(
    page = 1,
    pageSize = 8,
    query?: string,
    filter: 'all' | 'active' | 'inactive' | 'expired' | 'exhausted' = 'all',
    options?: { typeFilter?: 'all' | 'discount' | 'gift' | PromoType }
  ): Promise<{
    items: PromoCodeRecord[];
    total: number;
    page: number;
    totalPages: number;
  }> {
    const safePage = clampInteger(page, 1, MAX_DATABASE_INTEGER);
    const safePageSize = clampInteger(pageSize, 1, 50);
    const normalizedQuery = query?.trim().slice(0, 128);
    const now = new Date();
    const conditions = [];
    if (normalizedQuery) {
      conditions.push(ilike(promoCodes.code, `%${escapeLikePattern(normalizedQuery)}%`));
    }
    if (filter === 'active') {
      conditions.push(
        eq(promoCodes.active, true),
        lt(promoCodes.currentUses, promoCodes.maxUses),
        or(isNull(promoCodes.expiresAt), gt(promoCodes.expiresAt, now))
      );
    } else if (filter === 'inactive') {
      conditions.push(eq(promoCodes.active, false));
    } else if (filter === 'expired') {
      conditions.push(eq(promoCodes.active, true), lte(promoCodes.expiresAt, now));
    } else if (filter === 'exhausted') {
      conditions.push(
        eq(promoCodes.active, true),
        or(isNull(promoCodes.expiresAt), gt(promoCodes.expiresAt, now)),
        sql`${promoCodes.currentUses} >= ${promoCodes.maxUses}`
      );
    }
    const typeFilter = options?.typeFilter;
    if (typeFilter === 'discount') {
      conditions.push(inArray(promoCodes.type, ['discount_percent', 'discount_fixed']));
    } else if (typeFilter === 'gift') {
      conditions.push(inArray(promoCodes.type, ['gift_credit', 'gift_gb']));
    } else if (typeFilter && typeFilter !== 'all') {
      conditions.push(eq(promoCodes.type, typeFilter));
    }
    const condition = conditions.length > 0 ? and(...conditions) : undefined;
    const db = getDb();
    const [[totalRow], items] = await Promise.all([
      db.select({ value: count() }).from(promoCodes).where(condition),
      db
        .select()
        .from(promoCodes)
        .where(condition)
        .orderBy(desc(promoCodes.createdAt))
        .limit(safePageSize)
        .offset((safePage - 1) * safePageSize),
    ]);
    const total = Number(totalRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const resolvedPage = Math.min(safePage, totalPages);
    if (resolvedPage !== safePage) {
      return this.listCodes(resolvedPage, safePageSize, query, filter, options);
    }
    return { items, total, page: resolvedPage, totalPages };
  }

  async getPromoSummaryStats(now: Date = new Date()): Promise<{
    totalCount: number;
    activeCount: number;
    giftCount: number;
    discountCount: number;
    totalRedemptions: number;
  }> {
    const db = getDb();
    const [row] = await db
      .select({
        totalCount: sql<number>`COUNT(*)::integer`,
        activeCount: sql<number>`COUNT(*) FILTER (WHERE ${promoCodes.active} = true AND (${promoCodes.expiresAt} IS NULL OR ${promoCodes.expiresAt} > ${now}) AND ${promoCodes.currentUses} < ${promoCodes.maxUses})::integer`,
        giftCount: sql<number>`COUNT(*) FILTER (WHERE ${promoCodes.type} IN ('gift_credit', 'gift_gb'))::integer`,
        discountCount: sql<number>`COUNT(*) FILTER (WHERE ${promoCodes.type} IN ('discount_percent', 'discount_fixed'))::integer`,
        totalRedemptions: sql<number>`COALESCE(SUM(${promoCodes.currentUses}), 0)::integer`,
      })
      .from(promoCodes);
    return {
      totalCount: Number(row?.totalCount ?? 0),
      activeCount: Number(row?.activeCount ?? 0),
      giftCount: Number(row?.giftCount ?? 0),
      discountCount: Number(row?.discountCount ?? 0),
      totalRedemptions: Number(row?.totalRedemptions ?? 0),
    };
  }

  async listRecentCodes(limit = 10) {
    const safeLimit = clampInteger(limit, 1, 100);
    return getDb().select().from(promoCodes).orderBy(desc(promoCodes.createdAt)).limit(safeLimit);
  }

  /** Read one code for the inline admin detail screen. */
  async getPromoCode(rawCode: string) {
    const code = normalizeCode(rawCode);
    const [promo] = await getDb()
      .select()
      .from(promoCodes)
      .where(eq(promoCodes.code, code))
      .limit(1);
    return promo;
  }

  async getPromoCodeById(id: string) {
    const [promo] = await getDb()
      .select()
      .from(promoCodes)
      .where(eq(promoCodes.id, assertUuid(id)))
      .limit(1);
    return promo;
  }

  async createPromoCode(params: {
    code: string;
    type: PromoType;
    value: number;
    maxUses?: number;
    maxUsesPerUser?: number;
    minPurchaseAmount?: number;
    maxDiscountAmount?: number | null;
    firstPurchaseOnly?: boolean;
    expiresAt?: Date | null;
    rejectIfExists?: boolean;
  }): Promise<void> {
    const db = getDb();
    const cleanCode = normalizeCode(params.code);
    const value = validatePromoValue(params.type, params.value);
    const maxUses = clampInteger(params.maxUses ?? 1, 1, MAX_DATABASE_INTEGER);
    const maxUsesPerUser = clampInteger(params.maxUsesPerUser ?? 1, 1, MAX_DATABASE_INTEGER);
    const minPurchaseAmount = validateMinimumPurchaseAmount(params.minPurchaseAmount ?? 0);
    const maxDiscountAmount =
      params.maxDiscountAmount !== undefined && params.maxDiscountAmount !== null
        ? validateMaxDiscountAmount(params.maxDiscountAmount)
        : null;
    const firstPurchaseOnly = Boolean(params.firstPurchaseOnly);

    if (params.expiresAt && Number.isNaN(params.expiresAt.getTime())) {
      throw new Error('PROMO_EXPIRY_INVALID');
    }

    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ currentUses: promoCodes.currentUses, type: promoCodes.type })
        .from(promoCodes)
        .where(eq(promoCodes.code, cleanCode))
        .for('update')
        .limit(1);

      if (params.rejectIfExists) {
        if (existing) {
          throw new Error('PROMO_CODE_ALREADY_EXISTS');
        }
        const inserted = await tx
          .insert(promoCodes)
          .values({
            code: cleanCode,
            type: params.type,
            value,
            maxUses,
            maxUsesPerUser,
            currentUses: 0,
            minPurchaseAmount,
            maxDiscountAmount,
            firstPurchaseOnly,
            expiresAt: params.expiresAt ?? null,
            active: true,
          })
          .onConflictDoNothing({ target: promoCodes.code })
          .returning({ id: promoCodes.id });
        if (inserted.length === 0) {
          throw new Error('PROMO_CODE_ALREADY_EXISTS');
        }
        return;
      }

      // Changing the meaning of a code after someone has redeemed it corrupts
      // its audit trail. Admins may still deactivate it by setting max uses or
      // expiry through a future explicit lifecycle action.
      if (existing && existing.currentUses > 0 && existing.type !== params.type) {
        throw new Error('PROMO_CODE_TYPE_IMMUTABLE_AFTER_REDEMPTION');
      }
      if (existing && maxUses < existing.currentUses) {
        throw new Error('PROMO_MAX_USES_BELOW_CURRENT_USAGE');
      }

      await tx
        .insert(promoCodes)
        .values({
          code: cleanCode,
          type: params.type,
          value,
          maxUses,
          maxUsesPerUser,
          currentUses: 0,
          minPurchaseAmount,
          maxDiscountAmount,
          firstPurchaseOnly,
          expiresAt: params.expiresAt ?? null,
          active: true,
        })
        .onConflictDoUpdate({
          target: promoCodes.code,
          set: {
            type: params.type,
            value,
            maxUses,
            maxUsesPerUser,
            minPurchaseAmount,
            maxDiscountAmount,
            firstPurchaseOnly,
            expiresAt: params.expiresAt ?? null,
            active: true,
          },
        });
    });

    logger.info(
      { code: cleanCode, type: params.type, value, maxDiscountAmount, firstPurchaseOnly },
      'Promo code created or updated'
    );
  }

  async createBulkPromoCodes(params: {
    count: number;
    prefix?: string;
    type: PromoType;
    value: number;
    maxUses?: number;
    maxUsesPerUser?: number;
    minPurchaseAmount?: number;
    maxDiscountAmount?: number | null;
    firstPurchaseOnly?: boolean;
    expiresAt?: Date | null;
  }): Promise<string[]> {
    const cleanCount = clampInteger(params.count, 1, 50);
    const rawPrefix = params.prefix?.trim() ?? '';
    const cleanPrefix = rawPrefix
      ? rawPrefix
          .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
          .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
          .toUpperCase()
          .replace(/[^A-Z0-9_-]/gu, '')
      : '';
    const boundedPrefix = cleanPrefix.slice(0, 119);
    const prefix = boundedPrefix ? `${boundedPrefix}-` : '';

    const db = getDb();
    const generatedCodes: string[] = [];
    const value = validatePromoValue(params.type, params.value);
    const maxUses = clampInteger(params.maxUses ?? 1, 1, MAX_DATABASE_INTEGER);
    const maxUsesPerUser = clampInteger(params.maxUsesPerUser ?? 1, 1, MAX_DATABASE_INTEGER);
    const minPurchaseAmount = validateMinimumPurchaseAmount(params.minPurchaseAmount ?? 0);
    const maxDiscountAmount =
      params.maxDiscountAmount !== undefined && params.maxDiscountAmount !== null
        ? validateMaxDiscountAmount(params.maxDiscountAmount)
        : null;
    const firstPurchaseOnly = Boolean(params.firstPurchaseOnly);

    if (params.expiresAt && Number.isNaN(params.expiresAt.getTime())) {
      throw new Error('PROMO_EXPIRY_INVALID');
    }

    await db.transaction(async (tx) => {
      for (let i = 0; i < cleanCount; i++) {
        let candidate: string | null = null;
        for (let attempt = 0; attempt < 10; attempt++) {
          const attemptCode = `${prefix}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
          const [exists] = await tx
            .select({ code: promoCodes.code })
            .from(promoCodes)
            .where(eq(promoCodes.code, attemptCode))
            .limit(1);
          if (!exists && !generatedCodes.includes(attemptCode)) {
            candidate = attemptCode;
            break;
          }
        }
        if (!candidate) {
          throw new Error('PROMO_BULK_GENERATION_COLLISION');
        }
        generatedCodes.push(candidate);
      }

      for (const code of generatedCodes) {
        await tx.insert(promoCodes).values({
          code,
          type: params.type,
          value,
          maxUses,
          maxUsesPerUser,
          currentUses: 0,
          minPurchaseAmount,
          maxDiscountAmount,
          firstPurchaseOnly,
          expiresAt: params.expiresAt ?? null,
          active: true,
        });
      }
    });

    logger.info(
      { count: generatedCodes.length, prefix, type: params.type },
      'Bulk promo codes generated'
    );
    return generatedCodes;
  }

  async listRedemptions(
    codeOrId: string,
    page = 1,
    pageSize = 5
  ): Promise<{
    items: PromoRedemptionItem[];
    total: number;
    page: number;
    totalPages: number;
    code: string;
  }> {
    const db = getDb();
    const safePage = clampInteger(page, 1, MAX_DATABASE_INTEGER);
    const safePageSize = clampInteger(pageSize, 1, 20);

    let targetCode: string;
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(codeOrId)
    ) {
      const [promo] = await db
        .select({ code: promoCodes.code })
        .from(promoCodes)
        .where(eq(promoCodes.id, codeOrId.toLowerCase()))
        .limit(1);
      if (!promo) {
        return { items: [], total: 0, page: 1, totalPages: 1, code: codeOrId };
      }
      targetCode = promo.code;
    } else {
      targetCode = normalizeCode(codeOrId);
    }

    const condition = eq(codeRedemptions.code, targetCode);

    const [[totalRow], rows] = await Promise.all([
      db.select({ value: count() }).from(codeRedemptions).where(condition),
      db
        .select({
          id: codeRedemptions.id,
          code: codeRedemptions.code,
          telegramId: codeRedemptions.telegramId,
          status: codeRedemptions.status,
          redeemedAt: codeRedemptions.redeemedAt,
          purchaseIntentId: codeRedemptions.purchaseIntentId,
          username: users.username,
          firstName: users.firstName,
          purchaseAmount: purchaseIntents.amount,
          purchaseType: purchaseIntents.type,
        })
        .from(codeRedemptions)
        .leftJoin(users, eq(codeRedemptions.telegramId, users.telegramId))
        .leftJoin(purchaseIntents, eq(codeRedemptions.purchaseIntentId, purchaseIntents.id))
        .where(condition)
        .orderBy(desc(codeRedemptions.redeemedAt))
        .limit(safePageSize)
        .offset((safePage - 1) * safePageSize),
    ]);

    const total = Number(totalRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const resolvedPage = Math.min(safePage, totalPages);
    if (resolvedPage !== safePage) {
      return this.listRedemptions(codeOrId, resolvedPage, safePageSize);
    }

    return {
      items: rows.map((r) => ({
        id: r.id,
        code: r.code,
        telegramId: r.telegramId,
        username: r.username,
        firstName: r.firstName,
        status: r.status,
        redeemedAt: r.redeemedAt,
        purchaseIntentId: r.purchaseIntentId,
        purchaseAmount: r.purchaseAmount,
        purchaseType: r.purchaseType,
      })),
      total,
      page: resolvedPage,
      totalPages,
      code: targetCode,
    };
  }

  /** Activate or deactivate an existing code without changing its audit trail. */
  async setPromoActive(rawCode: string, active: boolean): Promise<boolean> {
    const code = normalizeCode(rawCode);
    const [updated] = await getDb()
      .update(promoCodes)
      .set({ active })
      .where(eq(promoCodes.code, code))
      .returning({ code: promoCodes.code });
    if (updated) {
      logger.info({ code, active }, 'Promo code activation state updated');
    }
    return updated !== undefined;
  }

  async setPromoActiveById(id: string, active: boolean): Promise<boolean> {
    const [updated] = await getDb()
      .update(promoCodes)
      .set({ active })
      .where(eq(promoCodes.id, assertUuid(id)))
      .returning({ code: promoCodes.code });
    if (updated) logger.info({ code: updated.code, active }, 'Promo code activation state updated');
    return updated !== undefined;
  }

  /**
   * Update mutable lifecycle fields on an existing promo code by UUID while
   * protecting redemption integrity (`maxUses >= currentUses`).
   */
  async updatePromoCodeById(
    id: string,
    patch: {
      active?: boolean;
      maxUses?: number;
      maxUsesPerUser?: number;
      minPurchaseAmount?: number;
      maxDiscountAmount?: number | null;
      firstPurchaseOnly?: boolean;
      expiresAt?: Date | null;
    }
  ): Promise<PromoCodeRecord | null> {
    const validId = assertUuid(id);
    if (patch.expiresAt !== undefined && patch.expiresAt !== null) {
      if (!(patch.expiresAt instanceof Date) || Number.isNaN(patch.expiresAt.getTime())) {
        throw new Error('PROMO_EXPIRY_INVALID');
      }
    }

    const db = getDb();
    const updated = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(promoCodes)
        .where(eq(promoCodes.id, validId))
        .for('update')
        .limit(1);
      if (!existing) return null;

      let nextMaxUses = existing.maxUses;
      if (patch.maxUses !== undefined) {
        if (
          typeof patch.maxUses !== 'number' ||
          !Number.isSafeInteger(patch.maxUses) ||
          patch.maxUses < 1 ||
          patch.maxUses > MAX_DATABASE_INTEGER
        ) {
          throw new Error('PROMO_LIMIT_INVALID');
        }
        nextMaxUses = patch.maxUses;
      }
      if (nextMaxUses < existing.currentUses) {
        throw new Error('PROMO_MAX_USES_BELOW_CURRENT_USAGE');
      }

      let nextMaxUsesPerUser = existing.maxUsesPerUser;
      if (patch.maxUsesPerUser !== undefined) {
        if (
          typeof patch.maxUsesPerUser !== 'number' ||
          !Number.isSafeInteger(patch.maxUsesPerUser) ||
          patch.maxUsesPerUser < 1 ||
          patch.maxUsesPerUser > MAX_DATABASE_INTEGER
        ) {
          throw new Error('PROMO_LIMIT_INVALID');
        }
        nextMaxUsesPerUser = patch.maxUsesPerUser;
      }
      const nextMinPurchaseAmount =
        patch.minPurchaseAmount !== undefined
          ? validateMinimumPurchaseAmount(patch.minPurchaseAmount)
          : existing.minPurchaseAmount;
      const nextMaxDiscountAmount =
        patch.maxDiscountAmount !== undefined
          ? patch.maxDiscountAmount === null
            ? null
            : validateMaxDiscountAmount(patch.maxDiscountAmount)
          : existing.maxDiscountAmount;
      const nextFirstPurchaseOnly =
        patch.firstPurchaseOnly !== undefined
          ? Boolean(patch.firstPurchaseOnly)
          : existing.firstPurchaseOnly;
      const nextExpiresAt = patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt;
      const nextActive = patch.active !== undefined ? Boolean(patch.active) : existing.active;

      const [row] = await tx
        .update(promoCodes)
        .set({
          active: nextActive,
          maxUses: nextMaxUses,
          maxUsesPerUser: nextMaxUsesPerUser,
          minPurchaseAmount: nextMinPurchaseAmount,
          maxDiscountAmount: nextMaxDiscountAmount,
          firstPurchaseOnly: nextFirstPurchaseOnly,
          expiresAt: nextExpiresAt,
        })
        .where(eq(promoCodes.id, validId))
        .returning();
      return row ?? null;
    });

    if (updated) {
      logger.info({ code: updated.code, active: updated.active }, 'Promo code updated');
    }
    return updated;
  }

  /** Delete only unused codes; redemption history is financial evidence. */
  async deletePromoCode(rawCode: string): Promise<boolean> {
    const code = normalizeCode(rawCode);
    const [deleted] = await getDb()
      .delete(promoCodes)
      .where(and(eq(promoCodes.code, code), eq(promoCodes.currentUses, 0)))
      .returning({ code: promoCodes.code });
    return deleted !== undefined;
  }

  async deletePromoCodeById(id: string): Promise<boolean> {
    const [deleted] = await getDb()
      .delete(promoCodes)
      .where(and(eq(promoCodes.id, assertUuid(id)), eq(promoCodes.currentUses, 0)))
      .returning({ code: promoCodes.code });
    return deleted !== undefined;
  }

  /**
   * Validate a promo for selecting it in a Telegram session. This does not
   * consume capacity: capacity is consumed only by reserveForPurchase inside
   * the wallet saga transaction.
   */
  async validateForSelection(
    telegramId: number,
    rawCode: string
  ): Promise<{
    code: string;
    type: PromoType;
    value: number;
    minPurchaseAmount: number;
    maxDiscountAmount?: number | null;
    firstPurchaseOnly: boolean;
  }> {
    const db = getDb();
    await this.assertPromoAllowedForUser(db, telegramId);
    const code = normalizeCode(rawCode);
    const promo = await this.getSelectablePromo(db, telegramId, code);
    return {
      code,
      type: promo.type,
      value: promo.value,
      minPurchaseAmount: promo.minPurchaseAmount,
      maxDiscountAmount: promo.maxDiscountAmount,
      firstPurchaseOnly: promo.firstPurchaseOnly,
    };
  }

  /**
   * Produce a display quote without reserving a redemption. Callers must pass
   * the raw code and base package values to the purchase saga; this quote is
   * intentionally never authoritative for the charged amount.
   */
  async quoteForPurchase(
    telegramId: number,
    rawCode: string,
    baseAmount: number,
    baseGbAmount: number
  ): Promise<PromoQuote> {
    const db = getDb();
    await this.assertPromoAllowedForUser(db, telegramId);
    const code = normalizeCode(rawCode);
    const promo = await this.getSelectablePromo(db, telegramId, code);
    if (promo.type === 'gift_credit') {
      throw new PromoValidationError('promo_not_purchase_code');
    }
    assertMinimumPurchaseAmount(baseAmount, promo.minPurchaseAmount);
    return applyPurchasePromo(
      code,
      promo.type,
      promo.value,
      baseAmount,
      baseGbAmount,
      promo.maxDiscountAmount
    );
  }

  /**
   * Redeem an entered code. Gift credit is an immediate, auditable wallet
   * credit; all other codes are merely selected for the user's next purchase.
   */
  async redeemCode(telegramId: number, rawCode: string): Promise<RedeemResult> {
    let selection: {
      code: string;
      type: PromoType;
      value: number;
      minPurchaseAmount: number;
      maxDiscountAmount?: number | null;
      firstPurchaseOnly: boolean;
    };
    try {
      selection = await this.validateForSelection(telegramId, rawCode);
    } catch (err) {
      if (err instanceof PromoValidationError) {
        return { success: false, messageKey: err.messageKey };
      }
      logger.error({ err, telegramId }, 'Failed to validate promo code');
      return { success: false, messageKey: 'promo_redeem_failed' };
    }

    if (selection.type !== 'gift_credit') {
      return {
        success: true,
        messageKey: 'promo_valid',
        code: selection.code,
        codeType: selection.type,
        value: selection.value,
        minPurchaseAmount: selection.minPurchaseAmount,
        maxDiscountAmount: selection.maxDiscountAmount,
      };
    }

    try {
      const creditedValue = await this.redeemGiftCredit(telegramId, selection.code);
      this.notifyInvalidation(telegramId);
      return {
        success: true,
        messageKey: 'promo_gift_credit_success',
        code: selection.code,
        codeType: selection.type,
        value: creditedValue,
        minPurchaseAmount: selection.minPurchaseAmount,
        maxDiscountAmount: selection.maxDiscountAmount,
      };
    } catch (err) {
      if (err instanceof PromoValidationError) {
        return { success: false, messageKey: err.messageKey };
      }
      logger.error({ err, code: selection.code, telegramId }, 'Failed to redeem gift credit promo');
      return { success: false, messageKey: 'promo_redeem_failed' };
    }
  }

  /**
   * Atomically reserve a non-credit promo while the caller creates its pending
   * financial intent. `baseAmount` and `baseGbAmount` are server-side package
   * values. The returned values, not a Telegram/UI quote, are authoritative.
   *
   * The referenced purchase intent must already be inserted in the same DB
   * transaction (it may use provisional base values and be updated afterward).
   */
  async reserveForPurchase(
    tx: DbTransaction,
    params: {
      telegramId: number;
      intentId: string;
      rawCode: string;
      baseAmount: number;
      baseGbAmount: number;
      allowPromoCodes?: boolean;
    }
  ): Promise<ReservedPurchasePromo> {
    await this.assertPromoAllowedForUser(tx, params.telegramId, params.allowPromoCodes);
    const code = normalizeCode(params.rawCode);
    const baseAmount = validateBaseAmount(params.baseAmount);
    const baseGbAmount = validateBaseGbAmount(params.baseGbAmount);
    const promo = await this.getSelectablePromo(tx, params.telegramId, code);

    if (promo.type === 'gift_credit') {
      throw new PromoValidationError('promo_not_purchase_code');
    }
    assertMinimumPurchaseAmount(baseAmount, promo.minPurchaseAmount);

    // This guarded update locks the code row. Per-user caps, first-purchase
    // eligibility, group policy, and ban status are re-verified inside the
    // transaction against the authoritative locked promo row.
    const [consumed] = await tx
      .update(promoCodes)
      .set({ currentUses: sql`${promoCodes.currentUses} + 1` })
      .where(availablePromoWhere(code))
      .returning({
        type: promoCodes.type,
        value: promoCodes.value,
        maxUsesPerUser: promoCodes.maxUsesPerUser,
        minPurchaseAmount: promoCodes.minPurchaseAmount,
        maxDiscountAmount: promoCodes.maxDiscountAmount,
        firstPurchaseOnly: promoCodes.firstPurchaseOnly,
      });
    if (!consumed) {
      throw await this.getUnavailablePromoError(tx, code);
    }

    const type = parsePurchasePromoType(consumed.type);
    if (!type) {
      // A concurrent administrative mutation cannot turn a purchase
      // reservation into a credit redemption; rollback the whole transaction.
      throw new PromoValidationError('promo_not_purchase_code');
    }
    assertMinimumPurchaseAmount(baseAmount, consumed.minPurchaseAmount);
    if (consumed.firstPurchaseOnly) {
      await this.assertFirstPurchaseEligible(tx, params.telegramId);
    }
    await this.assertUserUsageAvailable(tx, code, params.telegramId, consumed.maxUsesPerUser);

    const [userRow] = await tx
      .select({ isBanned: users.isBanned })
      .from(users)
      .where(eq(users.telegramId, params.telegramId))
      .limit(1);
    if (userRow?.isBanned) {
      throw new PromoValidationError('user_banned');
    }

    await tx.insert(codeRedemptions).values({
      id: redemptionId(),
      code,
      telegramId: params.telegramId,
      purchaseIntentId: params.intentId,
      status: 'pending',
    });

    return {
      ...applyPurchasePromo(
        code,
        type,
        consumed.value,
        baseAmount,
        baseGbAmount,
        consumed.maxDiscountAmount
      ),
      intentId: params.intentId,
    };
  }

  /** Mark a successfully committed purchase promo as completed in its ledger. */
  async finalizeReservedPurchasePromo(tx: DbTransaction, intentId: string): Promise<boolean> {
    const [finalized] = await tx
      .update(codeRedemptions)
      .set({ status: 'completed' })
      .where(
        and(eq(codeRedemptions.purchaseIntentId, intentId), eq(codeRedemptions.status, 'pending'))
      )
      .returning({ code: codeRedemptions.code });
    return finalized !== undefined;
  }

  /**
   * Release a promo after a confirmed failed purchase. Unknown remote outcomes
   * must remain pending for reconciliation, so callers should use this only
   * after they know the Rebecca operation did not take effect.
   */
  async releaseReservedPurchasePromo(intentId: string): Promise<void> {
    const db = getDb();
    await db.transaction(async (tx) => {
      await this.releaseReservedPurchasePromoInTransaction(tx, intentId);
    });
  }

  /**
   * Transaction-bound form used by the financial saga and reconciler. Keeping
   * promo release beside the intent transition prevents a confirmed failed
   * purchase from burning a use or freeing it before its funds are released.
   */
  async releaseReservedPurchasePromoInTransaction(
    tx: DbTransaction,
    intentId: string
  ): Promise<boolean> {
    const [released] = await tx
      .delete(codeRedemptions)
      .where(
        and(eq(codeRedemptions.purchaseIntentId, intentId), eq(codeRedemptions.status, 'pending'))
      )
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

  async getReservedPromoForIntent(
    intentId: string
  ): Promise<{ code: string; status: string } | undefined> {
    const [reservation] = await getDb()
      .select({ code: codeRedemptions.code, status: codeRedemptions.status })
      .from(codeRedemptions)
      .where(eq(codeRedemptions.purchaseIntentId, intentId))
      .limit(1);
    return reservation;
  }

  private async redeemGiftCredit(telegramId: number, code: string): Promise<number> {
    const db = getDb();
    return db.transaction(async (tx) => {
      await this.assertPromoAllowedForUser(tx, telegramId);

      const [promo] = await tx
        .select({ type: promoCodes.type, value: promoCodes.value })
        .from(promoCodes)
        .where(eq(promoCodes.code, code))
        .limit(1);
      if (!promo) throw new PromoValidationError('promo_invalid');
      if (promo.type !== 'gift_credit') throw new PromoValidationError('promo_not_purchase_code');

      // The code-row update obtains the same lock as purchase reservations,
      // serializing global and per-user capacity checks.
      const [consumed] = await tx
        .update(promoCodes)
        .set({ currentUses: sql`${promoCodes.currentUses} + 1` })
        .where(and(availablePromoWhere(code), eq(promoCodes.type, 'gift_credit')))
        .returning({
          value: promoCodes.value,
          maxUsesPerUser: promoCodes.maxUsesPerUser,
          firstPurchaseOnly: promoCodes.firstPurchaseOnly,
        });
      if (!consumed) throw await this.getUnavailablePromoError(tx, code);
      if (consumed.firstPurchaseOnly) {
        await this.assertFirstPurchaseEligible(tx, telegramId);
      }
      await this.assertUserUsageAvailable(tx, code, telegramId, consumed.maxUsesPerUser);

      const [userRow] = await tx
        .select({ isBanned: users.isBanned })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .for('update')
        .limit(1);
      if (!userRow) throw new Error('USER_NOT_FOUND');
      if (userRow.isBanned) throw new PromoValidationError('user_banned');

      const creditAmount = safePromoValue('gift_credit', consumed.value);

      const id = redemptionId();
      await tx.insert(codeRedemptions).values({
        id,
        code,
        telegramId,
        status: 'completed',
      });

      const [updatedUser] = await tx
        .update(users)
        .set({
          balance: sql`${users.balance} + ${creditAmount}`,
          updatedAt: new Date(),
        })
        .where(and(eq(users.telegramId, telegramId), eq(users.isBanned, false)))
        .returning({ balance: users.balance });
      if (!updatedUser) throw new PromoValidationError('user_banned');

      await tx.insert(walletTransactions).values({
        id: `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        telegramId,
        amount: creditAmount,
        balanceAfter: updatedUser.balance,
        type: 'promo',
        referenceId: `promo_${code}_${telegramId}_${id}`,
        description: `Redeemed gift credit promo code: ${code}`,
      });

      return creditAmount;
    });
  }

  private async assertFirstPurchaseEligible(
    db: Pick<DbTransaction, 'select'> | ReturnType<typeof getDb>,
    telegramId: number
  ): Promise<void> {
    const [completedPurchases] = await db
      .select({ value: count() })
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.telegramId, telegramId),
          eq(purchaseIntents.status, 'completed'),
          isNull(purchaseIntents.refundedAt),
          inArray(purchaseIntents.type, ['new_config', 'renew_config'])
        )
      )
      .limit(1);
    if (Number(completedPurchases?.value ?? 0) > 0) {
      throw new PromoValidationError('promo_first_purchase_only');
    }
  }

  private async getSelectablePromo(
    db: Pick<DbTransaction, 'select'> | ReturnType<typeof getDb>,
    telegramId: number,
    code: string
  ): Promise<{
    type: PromoType;
    value: number;
    minPurchaseAmount: number;
    maxDiscountAmount?: number | null;
    firstPurchaseOnly: boolean;
  }> {
    const [promo] = await db
      .select({
        type: promoCodes.type,
        value: promoCodes.value,
        active: promoCodes.active,
        expiresAt: promoCodes.expiresAt,
        currentUses: promoCodes.currentUses,
        maxUses: promoCodes.maxUses,
        maxUsesPerUser: promoCodes.maxUsesPerUser,
        minPurchaseAmount: promoCodes.minPurchaseAmount,
        maxDiscountAmount: promoCodes.maxDiscountAmount,
        firstPurchaseOnly: promoCodes.firstPurchaseOnly,
      })
      .from(promoCodes)
      .where(eq(promoCodes.code, code))
      .limit(1);
    if (!promo) throw new PromoValidationError('promo_invalid');
    if (!promo.active) throw new PromoValidationError('promo_inactive');
    if (promo.expiresAt && promo.expiresAt <= new Date()) {
      throw new PromoValidationError('promo_expired');
    }
    if (promo.currentUses >= promo.maxUses) {
      throw new PromoValidationError('promo_max_uses_reached');
    }

    if (promo.firstPurchaseOnly) {
      const [completedPurchases] = await db
        .select({ value: count() })
        .from(purchaseIntents)
        .where(
          and(
            eq(purchaseIntents.telegramId, telegramId),
            eq(purchaseIntents.status, 'completed'),
            isNull(purchaseIntents.refundedAt),
            inArray(purchaseIntents.type, ['new_config', 'renew_config'])
          )
        )
        .limit(1);
      if (Number(completedPurchases?.value ?? 0) > 0) {
        throw new PromoValidationError('promo_first_purchase_only');
      }
    }

    const [redemptionCount] = await db
      .select({ value: sql<number>`COUNT(*)` })
      .from(codeRedemptions)
      .where(and(eq(codeRedemptions.code, code), eq(codeRedemptions.telegramId, telegramId)))
      .limit(1);
    if (Number(redemptionCount?.value ?? 0) >= normalizeMaxUsesPerUser(promo.maxUsesPerUser)) {
      throw new PromoValidationError('promo_user_max_uses_reached');
    }

    const type = parsePromoType(promo.type);
    if (!type) throw new PromoValidationError('promo_invalid');
    return {
      type,
      value: safePromoValue(type, promo.value),
      minPurchaseAmount: validateMinimumPurchaseAmount(promo.minPurchaseAmount ?? 0),
      maxDiscountAmount: promo.maxDiscountAmount ?? null,
      firstPurchaseOnly: Boolean(promo.firstPurchaseOnly),
    };
  }

  private async assertUserUsageAvailable(
    db: Pick<DbTransaction, 'select'> | ReturnType<typeof getDb>,
    code: string,
    telegramId: number,
    maxUsesPerUser: number | undefined
  ): Promise<void> {
    const [redemptionCount] = await db
      .select({ value: sql<number>`COUNT(*)` })
      .from(codeRedemptions)
      .where(and(eq(codeRedemptions.code, code), eq(codeRedemptions.telegramId, telegramId)))
      .limit(1);
    if (Number(redemptionCount?.value ?? 0) >= normalizeMaxUsesPerUser(maxUsesPerUser)) {
      throw new PromoValidationError('promo_user_max_uses_reached');
    }
  }

  private async getUnavailablePromoError(
    db: Pick<DbTransaction, 'select'> | ReturnType<typeof getDb>,
    code: string
  ): Promise<PromoValidationError> {
    const [promo] = await db
      .select({
        active: promoCodes.active,
        expiresAt: promoCodes.expiresAt,
        currentUses: promoCodes.currentUses,
        maxUses: promoCodes.maxUses,
      })
      .from(promoCodes)
      .where(eq(promoCodes.code, code))
      .limit(1);
    if (!promo) return new PromoValidationError('promo_invalid');
    if (!promo.active) return new PromoValidationError('promo_inactive');
    if (promo.expiresAt && promo.expiresAt <= new Date()) {
      return new PromoValidationError('promo_expired');
    }
    return new PromoValidationError('promo_max_uses_reached');
  }
}

function normalizeCode(rawCode: string): string {
  const code = rawCode
    .trim()
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
    .toUpperCase();
  if (!code || code.length > 128 || !/^[A-Z0-9_-]+$/.test(code)) {
    throw new PromoValidationError('promo_invalid');
  }
  return code;
}

function assertUuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error('PROMO_ID_INVALID');
  }
  return value.toLowerCase();
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}

function parsePromoType(type: string): PromoType | undefined {
  return PROMO_TYPES.find((candidate) => candidate === type);
}

function parsePurchasePromoType(type: string): PurchasePromoType | undefined {
  return PURCHASE_PROMO_TYPES.find((candidate) => candidate === type);
}

function validatePromoValue(type: PromoType, rawValue: number): number {
  const value = clampInteger(rawValue, 1, MAX_DATABASE_INTEGER);
  if (type === 'discount_percent' && value > 100) {
    throw new Error('PROMO_PERCENT_MUST_BE_BETWEEN_1_AND_100');
  }
  if (type === 'gift_gb' && value > MAX_GIFT_GB) {
    throw new Error('PROMO_GIFT_GB_EXCEEDS_MAX');
  }
  return value;
}

function validateBaseAmount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('PROMO_BASE_AMOUNT_INVALID');
  }
  return value;
}

function validateBaseGbAmount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATABASE_INTEGER) {
    throw new Error('PROMO_BASE_GB_INVALID');
  }
  return value;
}

function validateMinimumPurchaseAmount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error('PROMO_MINIMUM_PURCHASE_AMOUNT_INVALID');
  }
  return value;
}

function validateMaxDiscountAmount(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new Error('PROMO_MAX_DISCOUNT_AMOUNT_INVALID');
  }
  return value;
}

function normalizeMaxUsesPerUser(value: number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

function assertMinimumPurchaseAmount(baseAmount: number, minimumPurchaseAmount: number): void {
  if (baseAmount < minimumPurchaseAmount) {
    throw new PromoValidationError('promo_minimum_purchase_not_met');
  }
}

function redemptionId(): string {
  return `cr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error('PROMO_VALUE_INVALID');
  }
  return value;
}

function availablePromoWhere(code: string) {
  return and(
    eq(promoCodes.code, code),
    eq(promoCodes.active, true),
    lt(promoCodes.currentUses, promoCodes.maxUses),
    or(isNull(promoCodes.expiresAt), gt(promoCodes.expiresAt, new Date()))
  );
}

function applyPurchasePromo(
  code: string,
  type: PurchasePromoType,
  value: number,
  baseAmount: number,
  baseGbAmount: number,
  maxDiscountAmount?: number | null
): PromoQuote {
  const validBaseAmount = validateBaseAmount(baseAmount);
  const validBaseGbAmount = validateBaseGbAmount(baseGbAmount);
  const validValue = safePromoValue(type, value);

  switch (type) {
    case 'discount_percent': {
      // Use BigInt arithmetic to avoid IEEE-754 precision loss when validBaseAmount * validValue > 2^53.
      let discount = Number((BigInt(validBaseAmount) * BigInt(validValue)) / 100n);
      if (maxDiscountAmount !== undefined && maxDiscountAmount !== null && maxDiscountAmount > 0) {
        discount = Math.min(discount, maxDiscountAmount);
      }
      return {
        code,
        type,
        value: validValue,
        finalAmount: Math.max(0, validBaseAmount - discount),
        finalGbAmount: validBaseGbAmount,
        discountAmount: discount,
      };
    }
    case 'discount_fixed': {
      const discount = Math.min(validBaseAmount, validValue);
      return {
        code,
        type,
        value: validValue,
        finalAmount: Math.max(0, validBaseAmount - validValue),
        finalGbAmount: validBaseGbAmount,
        discountAmount: discount,
      };
    }
    case 'gift_gb': {
      // `gift_gb` promo codes cannot be applied to time-only add-ons (`baseGbAmount === 0`).
      if (validBaseGbAmount <= 0) {
        throw new PromoValidationError('promo_invalid');
      }
      const finalGbAmount = validBaseGbAmount + validValue;
      if (!Number.isSafeInteger(finalGbAmount) || finalGbAmount > MAX_GIFT_GB) {
        throw new PromoValidationError('promo_invalid');
      }
      return {
        code,
        type,
        value: validValue,
        finalAmount: validBaseAmount,
        finalGbAmount,
        discountAmount: 0,
      };
    }
  }
}

function safePromoValue(type: PromoType, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_DATABASE_INTEGER) {
    throw new PromoValidationError('promo_invalid');
  }
  if (type === 'discount_percent' && value > 100) {
    throw new PromoValidationError('promo_invalid');
  }
  if (type === 'gift_gb' && value > MAX_GIFT_GB) {
    throw new PromoValidationError('promo_invalid');
  }
  return value;
}
