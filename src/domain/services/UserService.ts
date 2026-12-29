import {
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import crypto from 'node:crypto';
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  botAdmins,
  forappDeposits,
  paymentOrders,
  purchaseIntents,
  topupReceipts,
  userConfigs,
  users,
  walletTransactions,
} from '../../infra/schema.js';
import type { SupportedLocale } from './TranslationService.js';
import { dbIntegerToSafeNumber } from './DbNumber.js';
import { getAuditActionsForCategory, type AuditActionCategory } from './AuditActionCatalog.js';

export type LocalUserProfile = typeof users.$inferSelect & {
  transactionCount: number;
  referredUserCount: number;
  referralBonusEarned: number;
  cashbackEarned: number;
};

export type UserReportSummary = {
  user: LocalUserProfile;
  totalDeposit: number;
  totalSpend: number;
  totalRefund: number;
  totalCashback: number;
  totalReferralBonus: number;
  totalLuckyWheel: number;
  totalTransactions: number;
  activeConfigsCount: number;
  totalConfigsCount: number;
  totalOrdersCount: number;
  receiptsApprovedCount: number;
  receiptsRejectedCount: number;
  receiptsPendingCount: number;
  forappApprovedCount?: number;
  totalReceiptsCount: number;
  auditEventsCount: number;
};

export type UserReceiptRecord = {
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
  paymentOrderId: string | null;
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
};

export type GlobalAuditLogsFilter = {
  actorTelegramId?: number;
  targetTelegramId?: number;
  action?: string;
  category?: AuditActionCategory;
  search?: string;
  from?: Date;
  to?: Date;
  page?: number;
  limit?: number;
};

export type GlobalAuditLogEntry = typeof auditLogs.$inferSelect & {
  actorProfile?: {
    telegramId: number;
    username: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null;
  targetProfile?: {
    telegramId: number;
    username: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null;
};

export type GlobalAuditLogsResult = {
  logs: GlobalAuditLogEntry[];
  total: number;
  page: number;
  totalPages: number;
  availableActions: string[];
  availableActors: Array<{
    telegramId: number;
    username: string | null;
    firstName: string | null;
    lastName: string | null;
  }>;
};

export type UserLocale = SupportedLocale;

export type UserInvalidationHook = (telegramId: number) => void;

type UserAccessCacheEntry = {
  exists: boolean;
  isBanned: boolean;
  locale: UserLocale | undefined;
  expiresAt: number;
};

export const USER_ACCESS_CACHE_TTL_MS = 30_000;
export const USER_ACCESS_CACHE_MAX_ENTRIES = 5_000;

/** Domain access to Telegram-account state, including administrative lookups. */
export class UserService {
  private invalidationHooks: UserInvalidationHook[] = [];
  private readonly accessCache = new Map<number, UserAccessCacheEntry>();

  registerInvalidationHook(hook: UserInvalidationHook): void {
    this.invalidationHooks.push(hook);
  }

  /**
   * Immediately evict one user (or all users when omitted) from the L1 access
   * cache (`isBanned`, `exists`, `getLocale`). Does not trigger external hooks.
   */
  invalidateAccessCache(telegramId?: number): void {
    if (telegramId !== undefined) {
      this.accessCache.delete(telegramId);
    } else {
      this.accessCache.clear();
    }
  }

  private notifyInvalidation(telegramId: number): void {
    this.accessCache.delete(telegramId);
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // hook errors must not prevent domain return
      }
    }
  }

  private async readAccessState(telegramId: number): Promise<UserAccessCacheEntry> {
    const now = Date.now();
    const cached = this.accessCache.get(telegramId);
    if (cached && now < cached.expiresAt) {
      return cached;
    }
    if (cached) {
      this.accessCache.delete(telegramId);
    }

    const db = getDb();
    const [user] = await db
      .select({ isBanned: users.isBanned, locale: users.locale })
      .from(users)
      .where(eq(users.telegramId, telegramId))
      .limit(1);

    const entry: UserAccessCacheEntry = {
      exists: user !== undefined,
      isBanned: user?.isBanned ?? false,
      locale: user?.locale === 'en' ? 'en' : user?.locale === 'fa' ? 'fa' : undefined,
      expiresAt: now + USER_ACCESS_CACHE_TTL_MS,
    };
    this.accessCache.set(telegramId, entry);
    if (this.accessCache.size > USER_ACCESS_CACHE_MAX_ENTRIES) {
      const oldest = this.accessCache.keys().next().value as number | undefined;
      if (oldest !== undefined) {
        this.accessCache.delete(oldest);
      }
    }
    return entry;
  }

  async isBanned(telegramId: number): Promise<boolean> {
    return (await this.readAccessState(telegramId)).isBanned;
  }

  /**
   * Lightweight single-query batch identity lookup (avoids N+1 full `findProfile`
   * aggregations when only display identity fields are needed, e.g. admin pickers).
   */
  async findBasicProfilesByIds(telegramIds: readonly number[]): Promise<
    Map<
      number,
      {
        telegramId: number;
        username: string | null;
        firstName: string | null;
        lastName: string | null;
      }
    >
  > {
    const uniqueIds = Array.from(
      new Set(telegramIds.filter((id) => Number.isSafeInteger(id) && id > 0))
    );
    const result = new Map<
      number,
      {
        telegramId: number;
        username: string | null;
        firstName: string | null;
        lastName: string | null;
      }
    >();
    if (uniqueIds.length === 0) return result;
    const db = getDb();
    const rows = await db
      .select({
        telegramId: users.telegramId,
        username: users.username,
        firstName: users.firstName,
        lastName: users.lastName,
      })
      .from(users)
      .where(inArray(users.telegramId, uniqueIds));
    for (const row of rows) {
      result.set(row.telegramId, {
        telegramId: row.telegramId,
        username: row.username ?? null,
        firstName: row.firstName ?? null,
        lastName: row.lastName ?? null,
      });
    }
    return result;
  }

  /**
   * Omnisearch: Find a user profile by Telegram ID, UUID, username (exact or partial),
   * display name, Rebecca config username, subscription link, topup receipt ID,
   * or transaction ID.
   */
  async findProfile(rawQuery: string): Promise<LocalUserProfile | null> {
    const db = getDb();
    const query = cleanUserSearchQuery(rawQuery);
    if (!query) return null;
    const parsedTelegramId = /^\d+$/.test(query) ? Number(query) : Number.NaN;
    const telegramId =
      Number.isSafeInteger(parsedTelegramId) && parsedTelegramId > 0 ? parsedTelegramId : null;
    const normalizedUuid = isUuid(query) ? query.toLowerCase() : undefined;

    // 1. Direct search on users table by ID, UUID, or exact username
    let [user] = await db
      .select()
      .from(users)
      .where(
        telegramId !== null
          ? eq(users.telegramId, telegramId)
          : normalizedUuid
            ? eq(users.id, normalizedUuid)
            : sql`LOWER(${users.username}) = LOWER(${query})`
      )
      .limit(1);

    // 2. Search on user_configs table by exact subUrl or configUsername
    if (!user) {
      const [owner] = await db
        .select({ telegramId: userConfigs.telegramId })
        .from(userConfigs)
        .where(
          /^https?:\/\//iu.test(rawQuery.trim())
            ? eq(userConfigs.subUrl, rawQuery.trim())
            : sql`LOWER(${userConfigs.configUsername}) = LOWER(${query})`
        )
        .limit(1);
      if (owner) {
        [user] = await db
          .select()
          .from(users)
          .where(eq(users.telegramId, owner.telegramId))
          .limit(1);
      }
    }

    // 3. Search on topup_receipts table by receipt ID (and confirmed ForApp deposit ID)
    if (!user && (query.startsWith('rec_') || query.length >= 6)) {
      const [receipt] = await db
        .select({ telegramId: topupReceipts.telegramId })
        .from(topupReceipts)
        .where(
          sql`LOWER(${topupReceipts.id}) = LOWER(${query}) OR LOWER(${topupReceipts.id}) = LOWER(${'rec_' + query})`
        )
        .limit(1);
      if (receipt) {
        [user] = await db
          .select()
          .from(users)
          .where(eq(users.telegramId, receipt.telegramId))
          .limit(1);
      }
    }

    if (!user && query.toLowerCase().startsWith('fad_')) {
      const [deposit] = await db
        .select({ matchedTelegramId: forappDeposits.matchedTelegramId })
        .from(forappDeposits)
        .where(
          and(
            sql`LOWER(${forappDeposits.id}) = LOWER(${query})`,
            isNotNull(forappDeposits.matchedTelegramId)
          )
        )
        .limit(1);
      if (deposit?.matchedTelegramId) {
        [user] = await db
          .select()
          .from(users)
          .where(eq(users.telegramId, deposit.matchedTelegramId))
          .limit(1);
      }
    }

    // 4. Search on wallet_transactions by referenceId or transaction ID
    if (!user && (query.startsWith('tx_') || query.startsWith('ref_') || query.length >= 6)) {
      const [txRow] = await db
        .select({ telegramId: walletTransactions.telegramId })
        .from(walletTransactions)
        .where(
          sql`LOWER(${walletTransactions.id}) = LOWER(${query}) OR LOWER(${walletTransactions.referenceId}) = LOWER(${query})`
        )
        .limit(1);
      if (txRow) {
        [user] = await db
          .select()
          .from(users)
          .where(eq(users.telegramId, txRow.telegramId))
          .limit(1);
      }
    }

    // 5. Fuzzy match on username, firstName, or lastName
    if (!user && query.length >= 2) {
      const pattern = `%${escapeLikePattern(query.toLowerCase())}%`;
      [user] = await db
        .select()
        .from(users)
        .where(
          sql`LOWER(${users.username}) LIKE ${pattern} ESCAPE '\\' OR LOWER(${users.firstName}) LIKE ${pattern} ESCAPE '\\' OR LOWER(${users.lastName}) LIKE ${pattern} ESCAPE '\\'`
        )
        .limit(1);
    }

    if (!user) return null;
    return this.hydrateUserProfile(user);
  }

  /**
   * Strict lookup by exact Telegram ID (digits only) or exact case-insensitive
   * Telegram `@username`. Never falls back to config usernames, receipts, or
   * fuzzy substring matching — safe for admin financial grants and pre-registration.
   */
  async findExactProfileByIdentifier(rawIdentifier: string): Promise<LocalUserProfile | null> {
    const db = getDb();
    const trimmed = rawIdentifier.trim();
    if (!trimmed) return null;

    const clean = trimmed.replace(/^@+/u, '');
    if (!clean) return null;

    const parsedTelegramId = /^\d+$/u.test(clean) ? Number(clean) : Number.NaN;
    const telegramId =
      Number.isSafeInteger(parsedTelegramId) && parsedTelegramId > 0 ? parsedTelegramId : null;

    const rows = await db
      .select()
      .from(users)
      .where(
        telegramId !== null
          ? eq(users.telegramId, telegramId)
          : sql`LOWER(${users.username}) = LOWER(${clean})`
      )
      .limit(telegramId !== null ? 1 : 2);

    if (rows.length !== 1) return null;
    return this.hydrateUserProfile(rows[0]!);
  }

  private async hydrateUserProfile(user: typeof users.$inferSelect): Promise<LocalUserProfile> {
    const db = getDb();
    const [[transactionCount], [referredUserCount], [referralBonus], [cashback]] =
      await Promise.all([
        db
          .select({ value: sql<number>`COUNT(*)` })
          .from(walletTransactions)
          .where(eq(walletTransactions.telegramId, user.telegramId)),
        db
          .select({ value: sql<number>`COUNT(*)` })
          .from(users)
          .where(eq(users.referrerId, user.telegramId)),
        db
          .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
          .from(walletTransactions)
          .where(
            and(
              eq(walletTransactions.telegramId, user.telegramId),
              eq(walletTransactions.type, 'referral_bonus')
            )
          ),
        db
          .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
          .from(walletTransactions)
          .where(
            and(
              eq(walletTransactions.telegramId, user.telegramId),
              eq(walletTransactions.type, 'cashback')
            )
          ),
      ]);
    return {
      ...user,
      transactionCount: dbIntegerToSafeNumber(
        transactionCount?.value ?? 0,
        'profile_transaction_count'
      ),
      referredUserCount: dbIntegerToSafeNumber(
        referredUserCount?.value ?? 0,
        'profile_referred_user_count'
      ),
      referralBonusEarned: dbIntegerToSafeNumber(
        referralBonus?.value ?? 0,
        'profile_referral_bonus'
      ),
      cashbackEarned: dbIntegerToSafeNumber(cashback?.value ?? 0, 'profile_cashback'),
    };
  }

  /**
   * Search multiple user profiles across all identifier types:
   * Telegram ID, @username, name, UUID, subscription URL, config username,
   * receipt ID, transaction ID, or referral code.
   */
  async searchProfiles(rawQuery: string, limit = 8): Promise<LocalUserProfile[]> {
    const db = getDb();
    const query = cleanUserSearchQuery(rawQuery);
    if (!query) return [];
    limit = Math.max(1, Math.min(Math.trunc(limit) || 8, 200));

    const parsedTelegramId = /^\d+$/.test(query) ? Number(query) : Number.NaN;
    const telegramId =
      Number.isSafeInteger(parsedTelegramId) && parsedTelegramId > 0 ? parsedTelegramId : null;
    const normalizedUuid = isUuid(query) ? query.toLowerCase() : undefined;

    const candidateIds: number[] = [];
    const addCandidate = (id: number | null | undefined) => {
      if (id && Number.isSafeInteger(id) && id > 0 && !candidateIds.includes(id)) {
        candidateIds.push(id);
      }
    };

    // 1. Exact Telegram ID
    if (telegramId !== null) {
      const [u] = await db
        .select({ telegramId: users.telegramId })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .limit(1);
      if (u) addCandidate(u.telegramId);
    }

    // 2. Exact UUID
    if (normalizedUuid) {
      const [u] = await db
        .select({ telegramId: users.telegramId })
        .from(users)
        .where(eq(users.id, normalizedUuid))
        .limit(1);
      if (u) addCandidate(u.telegramId);
    }

    // 3. Exact username or referral code
    const exactUsers = await db
      .select({ telegramId: users.telegramId })
      .from(users)
      .where(
        sql`LOWER(${users.username}) = LOWER(${query}) OR LOWER(${users.referralCode}) = LOWER(${query})`
      )
      .limit(limit);
    for (const u of exactUsers) addCandidate(u.telegramId);

    // 4. Exact SubUrl or configUsername
    const configOwners = await db
      .select({ telegramId: userConfigs.telegramId })
      .from(userConfigs)
      .where(
        /^https?:\/\//iu.test(rawQuery.trim())
          ? eq(userConfigs.subUrl, rawQuery.trim())
          : sql`LOWER(${userConfigs.configUsername}) = LOWER(${query})`
      )
      .limit(limit);
    for (const o of configOwners) addCandidate(o.telegramId);

    // 5. Receipts match (and confirmed ForApp deposit ID)
    if (query.startsWith('rec_') || query.length >= 6) {
      const receipts = await db
        .select({ telegramId: topupReceipts.telegramId })
        .from(topupReceipts)
        .where(
          sql`LOWER(${topupReceipts.id}) = LOWER(${query}) OR LOWER(${topupReceipts.id}) = LOWER(${'rec_' + query})`
        )
        .limit(limit);
      for (const r of receipts) addCandidate(r.telegramId);
    }

    if (query.toLowerCase().startsWith('fad_')) {
      const deposits = await db
        .select({ matchedTelegramId: forappDeposits.matchedTelegramId })
        .from(forappDeposits)
        .where(
          and(
            sql`LOWER(${forappDeposits.id}) = LOWER(${query})`,
            isNotNull(forappDeposits.matchedTelegramId)
          )
        )
        .limit(limit);
      for (const d of deposits) addCandidate(d.matchedTelegramId);
    }

    // 6. Wallet transactions match
    if (query.startsWith('tx_') || query.startsWith('ref_') || query.length >= 6) {
      const txRows = await db
        .select({ telegramId: walletTransactions.telegramId })
        .from(walletTransactions)
        .where(
          sql`LOWER(${walletTransactions.id}) = LOWER(${query}) OR LOWER(${walletTransactions.referenceId}) = LOWER(${query})`
        )
        .limit(limit);
      for (const tx of txRows) addCandidate(tx.telegramId);
    }

    // 7. Purchase intents match
    if (query.startsWith('pi_') || query.length >= 6) {
      const piRows = await db
        .select({ telegramId: purchaseIntents.telegramId })
        .from(purchaseIntents)
        .where(
          sql`LOWER(${purchaseIntents.id}) = LOWER(${query}) OR LOWER(${purchaseIntents.checkoutId}) = LOWER(${query})`
        )
        .limit(limit);
      for (const pi of piRows) addCandidate(pi.telegramId);
    }

    // 8. Partial match on username, firstName, lastName, or full display name
    if (candidateIds.length < limit && query.length >= 1) {
      const pattern = `%${escapeLikePattern(query.toLowerCase())}%`;
      const fuzzyUsers = await db
        .select({ telegramId: users.telegramId })
        .from(users)
        .where(
          sql`LOWER(${users.username}) LIKE ${pattern} ESCAPE '\\' OR LOWER(${users.firstName}) LIKE ${pattern} ESCAPE '\\' OR LOWER(${users.lastName}) LIKE ${pattern} ESCAPE '\\' OR LOWER(CONCAT(COALESCE(${users.firstName}, ''), ' ', COALESCE(${users.lastName}, ''))) LIKE ${pattern} ESCAPE '\\'`
        )
        .limit(limit);
      for (const fu of fuzzyUsers) addCandidate(fu.telegramId);
    }

    // 9. Partial match on config username or sub URL if space remains
    if (candidateIds.length < limit && query.length >= 3) {
      const pattern = `%${escapeLikePattern(query.toLowerCase())}%`;
      const partialConfigs = await db
        .select({ telegramId: userConfigs.telegramId })
        .from(userConfigs)
        .where(
          sql`LOWER(${userConfigs.configUsername}) LIKE ${pattern} ESCAPE '\\' OR LOWER(${userConfigs.subUrl}) LIKE ${pattern} ESCAPE '\\'`
        )
        .limit(limit);
      for (const pc of partialConfigs) addCandidate(pc.telegramId);
    }

    if (candidateIds.length === 0) return [];

    const selectedIds = candidateIds.slice(0, limit);
    return this.loadProfilesByIds(selectedIds);
  }

  private async loadProfilesByIds(telegramIds: number[]): Promise<LocalUserProfile[]> {
    if (telegramIds.length === 0) return [];
    if (telegramIds.length === 1) {
      const single = await this.findProfile(String(telegramIds[0]));
      return single ? [single] : [];
    }

    const db = getDb();
    const [userRows, txCounts, refCounts, refBonusSums, cashbackSums] = await Promise.all([
      db.select().from(users).where(inArray(users.telegramId, telegramIds)),
      db
        .select({
          telegramId: walletTransactions.telegramId,
          value: sql<number>`COUNT(*)`,
        })
        .from(walletTransactions)
        .where(inArray(walletTransactions.telegramId, telegramIds))
        .groupBy(walletTransactions.telegramId),
      db
        .select({
          referrerId: users.referrerId,
          value: sql<number>`COUNT(*)`,
        })
        .from(users)
        .where(inArray(users.referrerId, telegramIds))
        .groupBy(users.referrerId),
      db
        .select({
          telegramId: walletTransactions.telegramId,
          value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)`,
        })
        .from(walletTransactions)
        .where(
          and(
            inArray(walletTransactions.telegramId, telegramIds),
            eq(walletTransactions.type, 'referral_bonus')
          )
        )
        .groupBy(walletTransactions.telegramId),
      db
        .select({
          telegramId: walletTransactions.telegramId,
          value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)`,
        })
        .from(walletTransactions)
        .where(
          and(
            inArray(walletTransactions.telegramId, telegramIds),
            eq(walletTransactions.type, 'cashback')
          )
        )
        .groupBy(walletTransactions.telegramId),
    ]);

    const userById = new Map(userRows.map((u) => [u.telegramId, u]));
    const txMap = new Map(txCounts.map((r) => [r.telegramId, r.value]));
    const refMap = new Map(refCounts.map((r) => [r.referrerId, r.value]));
    const bonusMap = new Map(refBonusSums.map((r) => [r.telegramId, r.value]));
    const cashbackMap = new Map(cashbackSums.map((r) => [r.telegramId, r.value]));

    const profiles: LocalUserProfile[] = [];
    for (const id of telegramIds) {
      const user = userById.get(id);
      if (!user) continue;
      profiles.push({
        ...user,
        transactionCount: dbIntegerToSafeNumber(txMap.get(id) ?? 0, 'profile_transaction_count'),
        referredUserCount: dbIntegerToSafeNumber(
          refMap.get(id) ?? 0,
          'profile_referred_user_count'
        ),
        referralBonusEarned: dbIntegerToSafeNumber(bonusMap.get(id) ?? 0, 'profile_referral_bonus'),
        cashbackEarned: dbIntegerToSafeNumber(cashbackMap.get(id) ?? 0, 'profile_cashback'),
      });
    }
    return profiles;
  }

  async setBanned(
    telegramId: number,
    isBanned: boolean,
    actorTelegramId?: number
  ): Promise<boolean> {
    const db = getDb();
    const updated = await db.transaction(async (tx) => {
      if (isBanned) {
        const [adminRow] = await tx
          .select({ telegramId: botAdmins.telegramId })
          .from(botAdmins)
          .where(eq(botAdmins.telegramId, telegramId))
          .limit(1);
        if (adminRow) {
          throw new Error('CANNOT_BAN_ADMIN');
        }
      }
      const [row] = await tx
        .update(users)
        .set({ isBanned, updatedAt: new Date() })
        .where(eq(users.telegramId, telegramId))
        .returning({ telegramId: users.telegramId });
      if (!row) return false;
      if (actorTelegramId !== undefined) {
        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId,
          action: isBanned ? 'user_banned' : 'user_unbanned',
          entityType: 'telegram_user',
          entityId: String(telegramId),
          targetTelegramId: telegramId,
        });
      }
      return true;
    });
    if (updated) {
      this.notifyInvalidation(telegramId);
    }
    return updated;
  }

  async setCardPaymentPolicy(
    telegramId: number,
    policy: 'allow' | 'block' | null,
    actorTelegramId?: number
  ): Promise<boolean> {
    const db = getDb();
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({ cardPaymentPolicy: policy, updatedAt: new Date() })
        .where(eq(users.telegramId, telegramId))
        .returning({ telegramId: users.telegramId });
      if (!row) return false;
      if (actorTelegramId !== undefined) {
        await tx.insert(auditLogs).values({
          id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId,
          action: 'admin_set_card_payment_policy',
          entityType: 'telegram_user',
          entityId: String(telegramId),
          targetTelegramId: telegramId,
          metadata: JSON.stringify({ policy }),
        });
      }
      return true;
    });
    if (updated) {
      this.notifyInvalidation(telegramId);
    }
    return updated;
  }

  async recordAdminAction(params: {
    actorTelegramId: number;
    action: string;
    entityType: string;
    entityId: string;
    targetTelegramId?: number;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const safeMetadata = params.metadata ? redactSensitiveMetadata(params.metadata) : null;
    await getDb()
      .insert(auditLogs)
      .values({
        id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        actorTelegramId: params.actorTelegramId,
        action: params.action.slice(0, 100),
        entityType: params.entityType.slice(0, 100),
        entityId: params.entityId.slice(0, 200),
        targetTelegramId: params.targetTelegramId,
        metadata: safeMetadata ? JSON.stringify(safeMetadata).slice(0, 4_000) : null,
      });
  }

  async listAuditForUser(telegramId: number, limit = 10) {
    return getDb()
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.targetTelegramId, telegramId))
      .orderBy(desc(auditLogs.createdAt))
      .limit(Math.max(1, Math.min(limit, 50)));
  }

  async getUserReportSummary(telegramId: number): Promise<UserReportSummary | null> {
    const user = await this.findProfile(String(telegramId));
    if (!user) return null;

    const db = getDb();
    const [
      [depositRow],
      [refundRow],
      [luckyWheelRow],
      [configsCountRow],
      [activeConfigsCountRow],
      [ordersCountRow],
      [approvedReceiptsRow],
      [rejectedReceiptsRow],
      [pendingReceiptsRow],
      [auditCountRow],
      [forappApprovedRow],
    ] = await Promise.all([
      db
        .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
        .from(walletTransactions)
        .where(
          and(
            eq(walletTransactions.telegramId, telegramId),
            sql`${walletTransactions.amount} > 0
              AND ${walletTransactions.type} IN ('topup', 'admin_adjustment', 'transfer_received')
              AND NOT (
                ${walletTransactions.type} = 'topup'
                AND (
                  EXISTS (
                    SELECT 1 FROM ${topupReceipts}
                    WHERE ${topupReceipts.id} = ${walletTransactions.referenceId}
                      AND ${topupReceipts.status} = 'voided'
                  )
                  OR EXISTS (
                    SELECT 1 FROM wallet_transactions AS wt_void
                    WHERE wt_void.type = 'topup_void'
                      AND wt_void.reference_id = ('void_' || ${walletTransactions.referenceId})
                  )
                )
              )`
          )
        ),
      db
        .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
        .from(walletTransactions)
        .where(
          and(eq(walletTransactions.telegramId, telegramId), eq(walletTransactions.type, 'refund'))
        ),
      db
        .select({ value: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)` })
        .from(walletTransactions)
        .where(
          and(
            eq(walletTransactions.telegramId, telegramId),
            eq(walletTransactions.type, 'lucky_wheel')
          )
        ),
      db.select({ count: count() }).from(userConfigs).where(eq(userConfigs.telegramId, telegramId)),
      db
        .select({ count: count() })
        .from(userConfigs)
        .where(
          and(
            eq(userConfigs.telegramId, telegramId),
            eq(userConfigs.panelStatus, 'active'),
            or(
              isNull(userConfigs.panelExpire),
              gt(userConfigs.panelExpire, sql<number>`EXTRACT(EPOCH FROM NOW())`)
            )
          )
        ),
      db
        .select({ count: count() })
        .from(purchaseIntents)
        .where(
          and(eq(purchaseIntents.telegramId, telegramId), eq(purchaseIntents.status, 'completed'))
        ),
      db
        .select({ count: count() })
        .from(topupReceipts)
        .where(and(eq(topupReceipts.telegramId, telegramId), eq(topupReceipts.status, 'approved'))),
      db
        .select({ count: count() })
        .from(topupReceipts)
        .where(and(eq(topupReceipts.telegramId, telegramId), eq(topupReceipts.status, 'rejected'))),
      db
        .select({ count: count() })
        .from(topupReceipts)
        .where(and(eq(topupReceipts.telegramId, telegramId), eq(topupReceipts.status, 'pending'))),
      db
        .select({ count: count() })
        .from(auditLogs)
        .where(eq(auditLogs.targetTelegramId, telegramId)),
      db
        .select({ count: count() })
        .from(forappDeposits)
        .where(
          and(
            eq(forappDeposits.matchedTelegramId, telegramId),
            inArray(forappDeposits.status, ['matched', 'manual_matched'])
          )
        ),
    ]);

    const manualApprovedCount = Number(approvedReceiptsRow?.count ?? 0);
    const forappApprovedCount = Number(forappApprovedRow?.count ?? 0);
    const approvedCount = manualApprovedCount + forappApprovedCount;
    const rejectedCount = Number(rejectedReceiptsRow?.count ?? 0);
    const pendingCount = Number(pendingReceiptsRow?.count ?? 0);

    return {
      user,
      totalDeposit: Math.max(
        0,
        dbIntegerToSafeNumber(depositRow?.value ?? 0, 'report_total_deposit')
      ),
      totalSpend: Number(user.totalSpend),
      totalRefund: dbIntegerToSafeNumber(refundRow?.value ?? 0, 'report_total_refund'),
      totalCashback: Number(user.cashbackEarned),
      totalReferralBonus: Number(user.referralBonusEarned),
      totalLuckyWheel: dbIntegerToSafeNumber(luckyWheelRow?.value ?? 0, 'report_total_lucky_wheel'),
      totalTransactions: Number(user.transactionCount),
      activeConfigsCount: Number(activeConfigsCountRow?.count ?? 0),
      totalConfigsCount: Number(configsCountRow?.count ?? 0),
      totalOrdersCount: Number(ordersCountRow?.count ?? 0),
      receiptsApprovedCount: approvedCount,
      receiptsRejectedCount: rejectedCount,
      receiptsPendingCount: pendingCount,
      forappApprovedCount,
      totalReceiptsCount: approvedCount + rejectedCount + pendingCount,
      auditEventsCount: Number(auditCountRow?.count ?? 0),
    };
  }

  async listAuditLogsForUser(
    telegramId: number,
    page = 1,
    pageSize = 5
  ): Promise<{
    logs: Array<typeof auditLogs.$inferSelect>;
    total: number;
    totalPages: number;
    page: number;
  }> {
    const db = getDb();
    const safePageSize = clampPageSize(pageSize, 5);
    const [countRes] = await db
      .select({ count: count() })
      .from(auditLogs)
      .where(eq(auditLogs.targetTelegramId, telegramId));
    const total = Number(countRes?.count ?? 0);
    const { safePage, totalPages } = resolvePageBounds(page, safePageSize, total);
    const rows = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.targetTelegramId, telegramId))
      .orderBy(desc(auditLogs.createdAt))
      .limit(safePageSize)
      .offset((safePage - 1) * safePageSize);
    return { logs: rows, total, totalPages, page: safePage };
  }

  async listReceiptsForUser(
    telegramId: number,
    page = 1,
    pageSize = 5
  ): Promise<{
    receipts: UserReceiptRecord[];
    total: number;
    totalPages: number;
    page: number;
  }> {
    const db = getDb();
    const safePageSize = clampPageSize(pageSize, 5);
    const [[manualCountRes], [forappCountRes]] = await Promise.all([
      db
        .select({ count: count() })
        .from(topupReceipts)
        .where(eq(topupReceipts.telegramId, telegramId)),
      db
        .select({ count: count() })
        .from(forappDeposits)
        .where(
          and(
            eq(forappDeposits.matchedTelegramId, telegramId),
            inArray(forappDeposits.status, ['matched', 'manual_matched'])
          )
        ),
    ]);
    const manualTotal = Number(manualCountRes?.count ?? 0);
    const forappTotal = Number(forappCountRes?.count ?? 0);
    const total = manualTotal + forappTotal;
    const { safePage, totalPages } = resolvePageBounds(page, safePageSize, total);
    const offset = (safePage - 1) * safePageSize;

    const mapManual = (r: typeof topupReceipts.$inferSelect): UserReceiptRecord => ({
      ...r,
      source: 'manual_receipt',
      bankName: null,
      forappCode: null,
      matchedOrderId: r.paymentOrderId ?? null,
      rawBody: null,
    });

    if (forappTotal === 0) {
      const rows = await db
        .select()
        .from(topupReceipts)
        .where(eq(topupReceipts.telegramId, telegramId))
        .orderBy(desc(topupReceipts.createdAt), desc(topupReceipts.id))
        .limit(safePageSize)
        .offset(offset);
      return { receipts: rows.map(mapManual), total, totalPages, page: safePage };
    }

    const selectUserForApp = (limitCount: number, offsetCount: number) =>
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
        })
        .from(forappDeposits)
        .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
        .where(
          and(
            eq(forappDeposits.matchedTelegramId, telegramId),
            inArray(forappDeposits.status, ['matched', 'manual_matched'])
          )
        )
        .orderBy(desc(forappDeposits.createdAt), desc(forappDeposits.id))
        .limit(limitCount)
        .offset(offsetCount);

    const mapForApp = (
      r: Awaited<ReturnType<typeof selectUserForApp>>[number]
    ): UserReceiptRecord => ({
      id: r.id,
      telegramId: r.matchedTelegramId ?? telegramId,
      amount: r.orderCreditedAmount ?? r.amountToman ?? Math.floor((r.amountRial ?? 0) / 10),
      photoFileId: '',
      mediaType: 'forapp',
      fileUniqueId: null,
      fileSha256: null,
      duplicateOfReceiptId: null,
      cardId: r.orderCardId ?? null,
      cardNumber: r.orderCardNumber ?? null,
      paymentOrderId: r.matchedOrderId ?? null,
      status: 'approved',
      reviewedBy: r.matchedByAdminId ?? null,
      voidedAt: null,
      voidedBy: null,
      voidReason: null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      source: r.depositStatus === 'manual_matched' ? 'forapp_manual' : 'forapp_auto',
      bankName: r.orderBankName ?? r.bank ?? null,
      forappCode: r.code ?? null,
      matchedOrderId: r.matchedOrderId ?? null,
      rawBody: r.rawBody ?? null,
    });

    if (manualTotal === 0) {
      const forAppRows = await selectUserForApp(safePageSize, offset);
      return { receipts: forAppRows.map(mapForApp), total, totalPages, page: safePage };
    }

    const windowLimit = safePage * safePageSize;
    const [manualRows, forAppRows] = await Promise.all([
      db
        .select()
        .from(topupReceipts)
        .where(eq(topupReceipts.telegramId, telegramId))
        .orderBy(desc(topupReceipts.createdAt), desc(topupReceipts.id))
        .limit(Math.min(windowLimit, manualTotal)),
      selectUserForApp(Math.min(windowLimit, forappTotal), 0),
    ]);

    const merged = [...manualRows.map(mapManual), ...forAppRows.map(mapForApp)].sort((a, b) => {
      const timeDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });

    return {
      receipts: merged.slice(offset, offset + safePageSize),
      total,
      totalPages,
      page: safePage,
    };
  }

  async listOrdersForUser(
    telegramId: number,
    page = 1,
    pageSize = 5
  ): Promise<{
    orders: Array<typeof purchaseIntents.$inferSelect>;
    total: number;
    totalPages: number;
    page: number;
  }> {
    const db = getDb();
    const safePageSize = clampPageSize(pageSize, 5);
    const [countRes] = await db
      .select({ count: count() })
      .from(purchaseIntents)
      .where(eq(purchaseIntents.telegramId, telegramId));
    const total = Number(countRes?.count ?? 0);
    const { safePage, totalPages } = resolvePageBounds(page, safePageSize, total);
    const rows = await db
      .select()
      .from(purchaseIntents)
      .where(eq(purchaseIntents.telegramId, telegramId))
      .orderBy(desc(purchaseIntents.createdAt))
      .limit(safePageSize)
      .offset((safePage - 1) * safePageSize);
    return { orders: rows, total, totalPages, page: safePage };
  }

  /** Persist an explicit language choice from the bot's language menu. */
  async updateLocale(telegramId: number, locale: UserLocale): Promise<void> {
    const db = getDb();
    const result = await db
      .update(users)
      .set({ locale, localeManual: true, updatedAt: new Date() })
      .where(eq(users.telegramId, telegramId))
      .returning({ telegramId: users.telegramId });
    if (result.length > 0) {
      this.notifyInvalidation(telegramId);
    }
  }

  /**
   * Keep the initial Telegram app locale in sync only until a user chooses a
   * language from the bot menu.
   */
  async updateObservedLocale(telegramId: number, locale: UserLocale): Promise<void> {
    const db = getDb();
    const result = await db
      .update(users)
      .set({ locale, updatedAt: new Date() })
      .where(
        and(
          eq(users.telegramId, telegramId),
          eq(users.localeManual, false),
          ne(users.locale, locale)
        )
      )
      .returning({ telegramId: users.telegramId });
    if (result.length > 0) {
      this.notifyInvalidation(telegramId);
    }
  }

  /** Returns a stored locale when the Telegram account has been seen by the bot. */
  async getLocale(telegramId: number): Promise<UserLocale | undefined> {
    return (await this.readAccessState(telegramId)).locale;
  }

  async exists(telegramId: number): Promise<boolean> {
    return (await this.readAccessState(telegramId)).exists;
  }

  /**
   * Strict exact-match recipient lookup for user-to-user transfers (wallet or subscription).
   * Only matches by exact Telegram ID or exact case-insensitive username — never fuzzy matches.
   */
  async findTransferRecipient(rawQuery: string): Promise<{
    telegramId: number;
    username: string | null;
    firstName: string | null;
    lastName: string | null;
    isBanned: boolean;
  } | null> {
    const query = cleanUserSearchQuery(rawQuery);
    if (!query) return null;

    const db = getDb();
    const parsedId = /^\d+$/u.test(query) ? Number(query) : Number.NaN;
    const telegramId = Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null;

    if (telegramId !== null) {
      const [row] = await db
        .select({
          telegramId: users.telegramId,
          username: users.username,
          firstName: users.firstName,
          lastName: users.lastName,
          isBanned: users.isBanned,
        })
        .from(users)
        .where(eq(users.telegramId, telegramId))
        .limit(1);
      return row ?? null;
    }

    if (!/^[a-zA-Z][a-zA-Z0-9_]{2,31}$/u.test(query)) {
      return null;
    }

    const rows = await db
      .select({
        telegramId: users.telegramId,
        username: users.username,
        firstName: users.firstName,
        lastName: users.lastName,
        isBanned: users.isBanned,
      })
      .from(users)
      .where(sql`LOWER(${users.username}) = LOWER(${query})`)
      .limit(2);
    if (rows.length !== 1) return null;
    return rows[0]!;
  }

  async listRecipientIds(): Promise<number[]> {
    const db = getDb();
    const recipients = await db.select({ telegramId: users.telegramId }).from(users);
    return recipients.map((user) => user.telegramId);
  }

  async listTransactionsForUser(
    telegramId: number,
    page = 1,
    pageSize = 15
  ): Promise<{
    transactions: Array<typeof walletTransactions.$inferSelect>;
    total: number;
    totalPages: number;
    page: number;
  }> {
    const db = getDb();
    const safePageSize = clampPageSize(pageSize, 15);
    const [countRes] = await db
      .select({ count: count() })
      .from(walletTransactions)
      .where(eq(walletTransactions.telegramId, telegramId));
    const total = Number(countRes?.count ?? 0);
    const { safePage, totalPages } = resolvePageBounds(page, safePageSize, total);
    const rows = await db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.telegramId, telegramId))
      .orderBy(desc(walletTransactions.createdAt))
      .limit(safePageSize)
      .offset((safePage - 1) * safePageSize);
    return { transactions: rows, total, totalPages, page: safePage };
  }

  async listGlobalAuditLogs(filter: GlobalAuditLogsFilter = {}): Promise<GlobalAuditLogsResult> {
    const db = getDb();
    const safeLimit = clampPageSize(filter.limit ?? 25, 25);
    const conds: SQL[] = [];
    if (
      typeof filter.actorTelegramId === 'number' &&
      Number.isSafeInteger(filter.actorTelegramId) &&
      filter.actorTelegramId >= 0
    ) {
      conds.push(eq(auditLogs.actorTelegramId, filter.actorTelegramId));
    }
    if (
      typeof filter.targetTelegramId === 'number' &&
      Number.isSafeInteger(filter.targetTelegramId) &&
      filter.targetTelegramId > 0
    ) {
      conds.push(eq(auditLogs.targetTelegramId, filter.targetTelegramId));
    }
    const cleanAction = filter.action?.trim();
    if (cleanAction && cleanAction !== 'all') {
      conds.push(eq(auditLogs.action, cleanAction));
    } else if (filter.category) {
      const catActions = getAuditActionsForCategory(filter.category);
      if (catActions.length > 0) {
        conds.push(inArray(auditLogs.action, catActions));
      }
    }
    const cleanSearch = filter.search?.trim();
    if (cleanSearch) {
      const normalizedDigits = cleanSearch
        .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
        .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660));
      const escaped = cleanSearch.toLowerCase().replace(/[\\%_]/gu, '\\$&');
      const pattern = `%${escaped}%`;
      const searchClauses: SQL[] = [
        sql`LOWER(${auditLogs.action}) LIKE ${pattern} ESCAPE '\\'`,
        sql`LOWER(${auditLogs.entityId}) LIKE ${pattern} ESCAPE '\\'`,
        sql`LOWER(${auditLogs.entityType}) LIKE ${pattern} ESCAPE '\\'`,
        sql`LOWER(COALESCE(${auditLogs.metadata}, '')) LIKE ${pattern} ESCAPE '\\'`,
      ];
      if (/^\d+$/u.test(normalizedDigits)) {
        const numericId = Number(normalizedDigits);
        if (Number.isSafeInteger(numericId) && numericId >= 0) {
          searchClauses.push(eq(auditLogs.actorTelegramId, numericId));
          if (numericId > 0) {
            searchClauses.push(eq(auditLogs.targetTelegramId, numericId));
          }
        }
      }
      conds.push(or(...searchClauses)!);
    }
    if (filter.from instanceof Date && !Number.isNaN(filter.from.getTime())) {
      conds.push(gte(auditLogs.createdAt, filter.from));
    }
    if (filter.to instanceof Date && !Number.isNaN(filter.to.getTime())) {
      conds.push(lte(auditLogs.createdAt, filter.to));
    }
    const whereClause = conds.length > 0 ? and(...conds) : undefined;

    const [[countRes], distinctActionRows, distinctActorRows] = await Promise.all([
      whereClause
        ? db.select({ count: count() }).from(auditLogs).where(whereClause)
        : db.select({ count: count() }).from(auditLogs),
      db
        .selectDistinct({ action: auditLogs.action })
        .from(auditLogs)
        .orderBy(auditLogs.action)
        .limit(150),
      db
        .selectDistinct({ actorTelegramId: auditLogs.actorTelegramId })
        .from(auditLogs)
        .where(gt(auditLogs.actorTelegramId, 0))
        .limit(50),
    ]);

    const total = Number(countRes?.count ?? 0);
    const { safePage, totalPages } = resolvePageBounds(filter.page ?? 1, safeLimit, total);
    const offset = (safePage - 1) * safeLimit;

    const baseQuery = db
      .select()
      .from(auditLogs)
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(safeLimit)
      .offset(offset);
    const rows = whereClause ? await baseQuery.where(whereClause) : await baseQuery;

    const actorIds = distinctActorRows
      .map((r) => r.actorTelegramId)
      .filter((id): id is number => typeof id === 'number' && id > 0);
    const profileIds = new Set<number>(actorIds);
    for (const row of rows) {
      if (row.actorTelegramId !== null && row.actorTelegramId > 0) {
        profileIds.add(row.actorTelegramId);
      }
      if (row.targetTelegramId && row.targetTelegramId > 0) profileIds.add(row.targetTelegramId);
    }
    const profiles = await this.findBasicProfilesByIds([...profileIds]);

    const enrichedLogs: GlobalAuditLogEntry[] = rows.map((row) => ({
      ...row,
      actorProfile:
        row.actorTelegramId !== null && row.actorTelegramId > 0
          ? (profiles.get(row.actorTelegramId) ?? null)
          : null,
      targetProfile:
        row.targetTelegramId && row.targetTelegramId > 0
          ? (profiles.get(row.targetTelegramId) ?? null)
          : null,
    }));

    return {
      logs: enrichedLogs,
      total,
      page: safePage,
      totalPages,
      availableActions: distinctActionRows.map((r) => r.action),
      availableActors: actorIds.map((id) => ({
        telegramId: id,
        username: profiles.get(id)?.username ?? null,
        firstName: profiles.get(id)?.firstName ?? null,
        lastName: profiles.get(id)?.lastName ?? null,
      })),
    };
  }

  async listUsers(
    page = 1,
    limit = 6,
    options?: {
      filter?: 'all' | 'active_subs' | 'has_balance' | 'negative_balance' | 'banned';
      sort?: 'newest' | 'balance_desc' | 'subs_desc' | 'spend_desc';
    }
  ): Promise<{
    users: Array<typeof users.$inferSelect>;
    total: number;
    page: number;
    totalPages: number;
  }> {
    const db = getDb();
    // Clamp pagination: unvalidated limits caused Drizzle errors on
    // negative values and full-table scans on huge values.
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || 6, 50));
    const safePage = Math.max(1, Math.trunc(page) || 1);
    const offset = (safePage - 1) * safeLimit;

    let whereClause = undefined;
    if (options?.filter === 'active_subs') {
      whereClause = sql`${users.activeSubscriptionCount} > 0`;
    } else if (options?.filter === 'has_balance') {
      whereClause = sql`${users.balance} > 0`;
    } else if (options?.filter === 'negative_balance') {
      whereClause = sql`${users.balance} < 0`;
    } else if (options?.filter === 'banned') {
      whereClause = eq(users.isBanned, true);
    }

    let orderClause = desc(users.createdAt);
    if (options?.sort === 'balance_desc') {
      orderClause = desc(users.balance);
    } else if (options?.sort === 'subs_desc') {
      orderClause = desc(users.activeSubscriptionCount);
    } else if (options?.sort === 'spend_desc') {
      orderClause = desc(users.totalSpend);
    }

    const countQuery = db.select({ count: count() }).from(users);
    const itemsQuery = db.select().from(users).orderBy(orderClause).limit(safeLimit).offset(offset);

    const [[totalRow], items] = await Promise.all([
      whereClause ? countQuery.where(whereClause) : countQuery,
      whereClause ? itemsQuery.where(whereClause) : itemsQuery,
    ]);

    const total = totalRow?.count ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    if (safePage > totalPages && totalPages > 0)
      return this.listUsers(totalPages, safeLimit, options);

    return {
      users: items,
      total,
      page: safePage,
      totalPages,
    };
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}

const SENSITIVE_METADATA_KEY_RE =
  /(?:api[_-]?key|pass(?:word|phrase)?|secret|token|auth(?:orization)?|cookie|credential|sub[_-]?url)/iu;

function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    result[key] = SENSITIVE_METADATA_KEY_RE.test(key)
      ? '[REDACTED]'
      : redactSensitiveValue(nested, depth + 1);
  }
  return result;
}

function redactSensitiveMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return redactSensitiveValue(metadata) as Record<string, unknown>;
}

function clampPageSize(pageSize: number, fallback: number): number {
  const truncated = Math.trunc(pageSize);
  return Number.isFinite(pageSize) && truncated > 0 ? Math.min(truncated, 50) : fallback;
}

function resolvePageBounds(
  page: number,
  safePageSize: number,
  total: number
): { safePage: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const requestedPage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
  return { safePage: Math.min(requestedPage, totalPages), totalPages };
}

export function cleanUserSearchQuery(rawQuery: string): string {
  if (!rawQuery) return '';
  let cleaned = rawQuery.trim();
  // Strip leading # (e.g. #123456789 from UI copy buttons or hashtags)
  cleaned = cleaned.replace(/^[#＃]+/u, '');
  // Normalize Persian (۰-۹) and Arabic (٠-٩) digits to ASCII (0-9)
  cleaned = cleaned
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660));
  // Strip t.me URLs if present
  cleaned = cleaned.replace(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\//iu, '');
  cleaned = cleaned.replace(/^tg:\/\/resolve\?domain=/iu, '');
  // Strip leading @
  cleaned = cleaned.replace(/^@+/u, '');
  return cleaned.trim();
}
