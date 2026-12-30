import { and, count, desc, eq, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { getDb } from '../../../infra/db.js';
import {
  auditLogs,
  forappDeposits,
  paymentOrders,
  purchaseIntents,
  topupReceipts,
  userConfigs,
  users,
  walletTransactions,
} from '../../../infra/schema.js';
import type { DashboardStats } from '../WalletContracts.js';
import { dbIntegerToSafeNumber } from '../DbNumber.js';

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface UnifiedTopupRecord {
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
}

export interface TopupsPageItem extends Omit<
  UnifiedTopupRecord,
  'bankName' | 'forappCode' | 'matchedOrderId' | 'rawBody'
> {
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
}

export interface TopupsPageResult {
  items: TopupsPageItem[];
  total: number;
  page: number;
  totalPages: number;
  pendingCount: number;
}

export async function queryUnifiedTopupById(id: string): Promise<UnifiedTopupRecord | null> {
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

  const [receipt] = await getDb()
    .select()
    .from(topupReceipts)
    .where(eq(topupReceipts.id, cleanId))
    .limit(1);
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

export async function queryTopupsPage(
  options: {
    page?: number;
    pageSize?: number;
    status?: 'pending' | 'approved' | 'rejected' | 'voided' | 'all';
    source?: 'all' | 'manual_receipt' | 'forapp';
    search?: string;
  } = {}
): Promise<TopupsPageResult> {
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

  const mapForAppRow = (
    r: Awaited<ReturnType<typeof selectForAppRows>>[number]
  ): TopupsPageItem => ({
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
    source: r.depositStatus === 'manual_matched' ? 'forapp_manual' : 'forapp_auto',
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
  ): TopupsPageItem => ({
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
    source: 'manual_receipt',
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

  if (includeManual && !includeForApp) {
    const whereClause = buildManualWhere();
    const [[totalRow], [pendingRow], rawRows] = await Promise.all([
      db
        .select({ value: count() })
        .from(topupReceipts)
        .leftJoin(users, eq(topupReceipts.telegramId, users.telegramId))
        .where(whereClause),
      db.select({ value: count() }).from(topupReceipts).where(eq(topupReceipts.status, 'pending')),
      selectManualRows(whereClause, safePageSize, (safePage - 1) * safePageSize),
    ]);

    const total = Number(totalRow?.value ?? 0);
    const pendingCount = Number(pendingRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    if (safePage > totalPages) {
      return queryTopupsPage({ ...options, page: totalPages, pageSize: safePageSize });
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

  if (!includeManual && includeForApp) {
    const forAppWhere = buildForAppWhere();
    const [[forAppTotalRow], [pendingRow], forAppRows] = await Promise.all([
      db
        .select({ value: count() })
        .from(forappDeposits)
        .leftJoin(users, eq(forappDeposits.matchedTelegramId, users.telegramId))
        .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
        .where(forAppWhere),
      db.select({ value: count() }).from(topupReceipts).where(eq(topupReceipts.status, 'pending')),
      selectForAppRows(forAppWhere, safePageSize, (safePage - 1) * safePageSize),
    ]);

    const total = Number(forAppTotalRow?.value ?? 0);
    const pendingCount = Number(pendingRow?.value ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    if (safePage > totalPages) {
      return queryTopupsPage({ ...options, page: totalPages, pageSize: safePageSize });
    }
    return {
      items: forAppRows.map(mapForAppRow),
      total,
      page: safePage,
      totalPages,
      pendingCount,
    };
  }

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

  // SQL-level UNION ALL key pagination: fetches only the exact `safePageSize` keys
  // for this page (O(pageSize) instead of O(page * pageSize) in-memory merge).
  const manualKeysQuery = db
    .select({
      id: sql<string>`${topupReceipts.id}`.as('sort_id'),
      source: sql<string>`'manual'`.as('sort_source'),
      createdAt: sql<Date>`${topupReceipts.createdAt}`.as('sort_created_at'),
    })
    .from(topupReceipts)
    .leftJoin(users, eq(topupReceipts.telegramId, users.telegramId))
    .where(manualWhere);

  const forAppKeysQuery = db
    .select({
      id: sql<string>`${forappDeposits.id}`.as('sort_id'),
      source: sql<string>`'forapp'`.as('sort_source'),
      createdAt: sql<Date>`${forappDeposits.createdAt}`.as('sort_created_at'),
    })
    .from(forappDeposits)
    .leftJoin(users, eq(forappDeposits.matchedTelegramId, users.telegramId))
    .leftJoin(paymentOrders, eq(forappDeposits.matchedOrderId, paymentOrders.id))
    .where(forAppWhere);

  if (
    typeof (manualKeysQuery as { getSelectedFields?: unknown }).getSelectedFields === 'function' &&
    typeof (forAppKeysQuery as { getSelectedFields?: unknown }).getSelectedFields === 'function'
  ) {
    const pageKeys = await unionAll(manualKeysQuery, forAppKeysQuery)
      .orderBy(desc(sql`sort_created_at`), desc(sql`sort_id`))
      .limit(safePageSize)
      .offset(pageStart);

    const manualIds = pageKeys.filter((k) => k.source === 'manual').map((k) => k.id);
    const forAppIds = pageKeys.filter((k) => k.source === 'forapp').map((k) => k.id);

    const [manualRows, forAppRows] = await Promise.all([
      manualIds.length > 0
        ? selectManualRows(inArray(topupReceipts.id, manualIds), manualIds.length, 0)
        : Promise.resolve([]),
      forAppIds.length > 0
        ? selectForAppRows(inArray(forappDeposits.id, forAppIds), forAppIds.length, 0)
        : Promise.resolve([]),
    ]);

    const rejectReasons = await loadRejectReasons(manualRows);
    const byKey = new Map<string, TopupsPageItem>();
    for (const r of manualRows) {
      byKey.set(`manual:${r.id}`, mapManualRow(r, rejectReasons));
    }
    for (const r of forAppRows) {
      byKey.set(`forapp:${r.id}`, mapForAppRow(r));
    }

    const orderedItems: TopupsPageItem[] = [];
    for (const key of pageKeys) {
      const item = byKey.get(`${key.source}:${key.id}`);
      if (item) orderedItems.push(item);
    }

    return {
      items: orderedItems,
      total,
      page: effectivePage,
      totalPages,
      pendingCount,
    };
  }

  // Fallback for mock-DB unit tests where Drizzle query objects are stubbed.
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

export async function queryWalletDashboardStats(): Promise<DashboardStats> {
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
