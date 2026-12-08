import { and, count, eq, gte, isNotNull, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import {
  analyticsDailyEvents,
  luckyWheelSpins,
  paymentOrders,
  purchaseCheckouts,
  purchaseIntents,
  topupReceipts,
  trialClaims,
  userConfigs,
  users,
  walletTransactions,
} from '../../infra/schema.js';
import { flushFunnelEvents } from './FunnelTelemetry.js';

export type AnalyticsRange = '7d' | '30d' | '90d';

export interface DailyAnalyticsPoint {
  date: string;
  revenue: number;
  topups: number;
  newUsers: number;
  purchases: number;
  trials: number;
}

export interface AnalyticsReport {
  range: AnalyticsRange;
  days: number;
  funnelTrackingSince?: string | null;
  dailySeries: DailyAnalyticsPoint[];
  funnel: {
    botStarts: number;
    webappOpens: number;
    shopEnters: number;
    checkoutStarts: number;
    purchaseConfirms: number;
    purchaseFailed: number;
    trialClaims: number;
    trialConverted: number;
    wheelSpins: number;
    referralSignups: number;
  };
  topPackages: Array<{
    packageName: string;
    count: number;
    revenue: number;
  }>;
  paymentBreakdown: Array<{
    method: string;
    count: number;
    amount: number;
    kind?: 'topup' | 'purchase';
  }>;
  serviceStatuses: Record<string, number>;
}

const SAFE_IANA_TZ_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/u;

export function resolveSafeTimezone(raw = process.env.TIMEZONE || 'Asia/Tehran'): string {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_IANA_TZ_RE.test(trimmed)) return 'Asia/Tehran';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: trimmed });
    return trimmed;
  } catch {
    return 'Asia/Tehran';
  }
}

const TIMEZONE = resolveSafeTimezone();
const TIMEZONE_SQL_LITERAL = sql.raw(`'${TIMEZONE}'`);

function toDateKey(date: Date, timeZone = TIMEZONE): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function timezoneOffsetMsAt(utcMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const getPart = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const localAsUtcMs = Date.UTC(
    getPart('year'),
    getPart('month') - 1,
    getPart('day'),
    getPart('hour'),
    getPart('minute'),
    getPart('second')
  );
  return localAsUtcMs - utcMs;
}

export function resolveDayStartUtc(now: Date, timeZone = TIMEZONE): Date {
  const safeTz = resolveSafeTimezone(timeZone);
  const key = toDateKey(now, safeTz);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(key);
  if (!match) {
    return new Date(now.getTime() - (now.getTime() % 86_400_000));
  }
  const guessUtcMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0);
  const firstOffset = timezoneOffsetMsAt(guessUtcMs, safeTz);
  const candidateMs = guessUtcMs - firstOffset;
  const secondOffset = timezoneOffsetMsAt(candidateMs, safeTz);
  return new Date(guessUtcMs - secondOffset);
}

function shiftCalendarDayStartUtc(now: Date, dayOffset: number, timeZone = TIMEZONE): Date {
  const safeTz = resolveSafeTimezone(timeZone);
  const key = toDateKey(now, safeTz);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(key);
  if (!match) {
    const base = resolveDayStartUtc(now, safeTz);
    return new Date(base.getTime() + dayOffset * 86_400_000);
  }
  const shiftedNoonUtc = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + dayOffset, 12, 0, 0)
  );
  return resolveDayStartUtc(shiftedNoonUtc, safeTz);
}

export class AnalyticsService {
  async getReport(rawRange: string = '30d'): Promise<AnalyticsReport> {
    const range: AnalyticsRange = rawRange === '7d' || rawRange === '90d' ? rawRange : '30d';
    const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;

    // Best-effort flush latest in-memory counters before querying
    await flushFunnelEvents().catch(() => undefined);

    const db = getDb();
    const now = new Date();
    const startDate = shiftCalendarDayStartUtc(now, -(days - 1));
    const startDateIso = startDate.toISOString();
    const startDateKey = toDateKey(startDate);

    // Build complete contiguous date axis (DST-safe calendar day stepping)
    const seriesMap = new Map<string, DailyAnalyticsPoint>();
    for (let i = days - 1; i >= 0; i -= 1) {
      const d = toDateKey(shiftCalendarDayStartUtc(now, -i));
      seriesMap.set(d, { date: d, revenue: 0, topups: 0, newUsers: 0, purchases: 0, trials: 0 });
    }

    const logQueryError =
      <T>(label: string, fallback: T) =>
      (err: unknown): T => {
        logger.warn({ err, query: label, range }, 'AnalyticsService sub-query failed');
        return fallback;
      };

    // All `created_at` columns are `timestamp without time zone` storing UTC.
    // Convert UTC -> TIMEZONE using a validated SQL literal (not a bind parameter)
    // so SELECT and GROUP BY emit identical expressions accepted by PostgreSQL.
    const tzDayExpr = (col: unknown) =>
      sql<string>`TO_CHAR((${col} AT TIME ZONE 'UTC') AT TIME ZONE ${TIMEZONE_SQL_LITERAL}, 'YYYY-MM-DD')`;

    const [
      eventRows,
      earliestEventRows,
      purchaseDailyRows,
      packageAggRows,
      topupDailyRows,
      newUserDailyRows,
      trialDailyRows,
      checkoutCountRows,
      wheelSpinCountRows,
      referralSignupCountRows,
      autoOrderRows,
      manualReceiptRows,
      statusRows,
    ] = await Promise.all([
      db
        .select({
          eventType: analyticsDailyEvents.eventType,
          total: sql<number>`COALESCE(SUM(${analyticsDailyEvents.count}), 0)::bigint`,
        })
        .from(analyticsDailyEvents)
        .where(gte(analyticsDailyEvents.eventDate, startDateKey))
        .groupBy(analyticsDailyEvents.eventType)
        .catch(logQueryError('eventRows', [] as Array<{ eventType: string; total: number }>)),

      db
        .select({
          earliest: sql<string | null>`MIN(${analyticsDailyEvents.eventDate})`,
        })
        .from(analyticsDailyEvents)
        .catch(logQueryError('earliestEvent', [] as Array<{ earliest: string | null }>)),

      db
        .select({
          day: tzDayExpr(purchaseIntents.createdAt),
          cnt: count(),
          revenue: sql<number>`COALESCE(SUM(${purchaseIntents.amount}), 0)::bigint`,
        })
        .from(purchaseIntents)
        .where(
          and(eq(purchaseIntents.status, 'completed'), gte(purchaseIntents.createdAt, startDate))
        )
        .groupBy(tzDayExpr(purchaseIntents.createdAt))
        .catch(
          logQueryError('purchaseDaily', [] as Array<{ day: string; cnt: number; revenue: number }>)
        ),

      db
        .select({
          packageName: purchaseIntents.packageName,
          gbAmount: purchaseIntents.gbAmount,
          durationDays: purchaseIntents.durationDays,
          type: purchaseIntents.type,
          cnt: count(),
          revenue: sql<number>`COALESCE(SUM(${purchaseIntents.amount}), 0)::bigint`,
        })
        .from(purchaseIntents)
        .where(
          and(eq(purchaseIntents.status, 'completed'), gte(purchaseIntents.createdAt, startDate))
        )
        .groupBy(
          purchaseIntents.packageName,
          purchaseIntents.gbAmount,
          purchaseIntents.durationDays,
          purchaseIntents.type
        )
        .catch(
          logQueryError(
            'packageAgg',
            [] as Array<{
              packageName: string | null;
              gbAmount: number | null;
              durationDays: number | null;
              type: string;
              cnt: number;
              revenue: number;
            }>
          )
        ),

      // Net topups excluding voided receipts / topup_void reversals
      db
        .select({
          day: tzDayExpr(walletTransactions.createdAt),
          total: sql<number>`COALESCE(SUM(${walletTransactions.amount}), 0)::bigint`,
        })
        .from(walletTransactions)
        .where(
          sql`${walletTransactions.type} = 'topup'
            AND ${walletTransactions.amount} > 0
            AND ${walletTransactions.createdAt} >= CAST(${startDateIso} AS timestamp)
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
        )
        .groupBy(tzDayExpr(walletTransactions.createdAt))
        .catch(logQueryError('topupDaily', [] as Array<{ day: string; total: number }>)),

      db
        .select({
          day: tzDayExpr(users.createdAt),
          cnt: count(),
        })
        .from(users)
        .where(gte(users.createdAt, startDate))
        .groupBy(tzDayExpr(users.createdAt))
        .catch(logQueryError('newUserDaily', [] as Array<{ day: string; cnt: number }>)),

      db
        .select({
          day: tzDayExpr(trialClaims.createdAt),
          status: trialClaims.status,
          cnt: count(),
        })
        .from(trialClaims)
        .where(gte(trialClaims.createdAt, startDate))
        .groupBy(tzDayExpr(trialClaims.createdAt), trialClaims.status)
        .catch(
          logQueryError('trialDaily', [] as Array<{ day: string; status: string; cnt: number }>)
        ),

      db
        .select({ cnt: count() })
        .from(purchaseCheckouts)
        .where(gte(purchaseCheckouts.createdAt, startDate))
        .catch(logQueryError('checkoutCount', [] as Array<{ cnt: number }>)),

      db
        .select({ cnt: count() })
        .from(luckyWheelSpins)
        .where(gte(luckyWheelSpins.createdAt, startDate))
        .catch(logQueryError('wheelSpinCount', [] as Array<{ cnt: number }>)),

      db
        .select({ cnt: count() })
        .from(users)
        .where(and(isNotNull(users.referrerId), gte(users.createdAt, startDate)))
        .catch(logQueryError('referralSignupCount', [] as Array<{ cnt: number }>)),

      db
        .select({
          provider: paymentOrders.provider,
          cnt: count(),
          total: sql<number>`COALESCE(SUM(COALESCE(${paymentOrders.creditedAmount}, ${paymentOrders.payableAmount})), 0)::bigint`,
        })
        .from(paymentOrders)
        .where(and(eq(paymentOrders.status, 'completed'), gte(paymentOrders.createdAt, startDate)))
        .groupBy(paymentOrders.provider)
        .catch(
          logQueryError('autoOrders', [] as Array<{ provider: string; cnt: number; total: number }>)
        ),

      db
        .select({
          cnt: count(),
          total: sql<number>`COALESCE(SUM(${topupReceipts.amount}), 0)::bigint`,
        })
        .from(topupReceipts)
        .where(and(eq(topupReceipts.status, 'approved'), gte(topupReceipts.createdAt, startDate)))
        .catch(logQueryError('manualReceipts', [] as Array<{ cnt: number; total: number }>)),

      db
        .select({
          status: userConfigs.panelStatus,
          cnt: count(),
        })
        .from(userConfigs)
        .groupBy(userConfigs.panelStatus)
        .catch(logQueryError('statusRows', [] as Array<{ status: string | null; cnt: number }>)),
    ]);

    let totalWalletPurchaseRevenue = 0;
    let totalWalletPurchaseCount = 0;

    for (const p of purchaseDailyRows) {
      const point = seriesMap.get(p.day);
      const rev = Number(p.revenue ?? 0);
      const cnt = Number(p.cnt ?? 0);
      if (point) {
        point.revenue += rev;
        point.purchases += cnt;
      }
      totalWalletPurchaseRevenue += rev;
      totalWalletPurchaseCount += cnt;
    }

    const pkgAgg = new Map<string, { count: number; revenue: number }>();
    for (const p of packageAggRows) {
      const label =
        p.packageName?.trim() ||
        (p.gbAmount && p.durationDays
          ? `${p.gbAmount} GB · ${p.durationDays}d`
          : p.type === 'renew_config'
            ? 'Renewal'
            : 'New Config');
      const rev = Number(p.revenue ?? 0);
      const cnt = Number(p.cnt ?? 0);
      const existingPkg = pkgAgg.get(label);
      if (existingPkg) {
        existingPkg.count += cnt;
        existingPkg.revenue += rev;
      } else {
        pkgAgg.set(label, { count: cnt, revenue: rev });
      }
    }

    for (const tRow of topupDailyRows) {
      const point = seriesMap.get(tRow.day);
      if (point) point.topups += Number(tRow.total ?? 0);
    }

    let totalNewUsers = 0;
    for (const u of newUserDailyRows) {
      const cnt = Number(u.cnt ?? 0);
      totalNewUsers += cnt;
      const point = seriesMap.get(u.day);
      if (point) point.newUsers += cnt;
    }

    let trialClaimCount = 0;
    let trialConvertedCount = 0;
    for (const tr of trialDailyRows) {
      const cnt = Number(tr.cnt ?? 0);
      if (tr.status === 'completed' || tr.status === 'converted') {
        trialClaimCount += cnt;
        const point = seriesMap.get(tr.day);
        if (point) point.trials += cnt;
      }
      if (tr.status === 'converted') {
        trialConvertedCount += cnt;
      }
    }

    const eventMap = new Map<string, number>();
    for (const row of eventRows) {
      eventMap.set(row.eventType, Number(row.total ?? 0));
    }

    const paymentBreakdown: Array<{
      method: string;
      count: number;
      amount: number;
      kind: 'topup' | 'purchase';
    }> = [];
    for (const row of autoOrderRows) {
      paymentBreakdown.push({
        method: row.provider,
        count: Number(row.cnt ?? 0),
        amount: Number(row.total ?? 0),
        kind: 'topup',
      });
    }
    const manualRow = manualReceiptRows[0];
    if (manualRow && Number(manualRow.cnt ?? 0) > 0) {
      paymentBreakdown.push({
        method: 'manual_receipt',
        count: Number(manualRow.cnt ?? 0),
        amount: Number(manualRow.total ?? 0),
        kind: 'topup',
      });
    }
    if (totalWalletPurchaseCount > 0) {
      paymentBreakdown.push({
        method: 'wallet_purchase',
        count: totalWalletPurchaseCount,
        amount: totalWalletPurchaseRevenue,
        kind: 'purchase',
      });
    }

    const topPackages = Array.from(pkgAgg.entries())
      .map(([packageName, stats]) => ({ packageName, ...stats }))
      .sort((a, b) => b.revenue - a.revenue || b.count - a.count)
      .slice(0, 10);

    const serviceStatuses: Record<string, number> = {};
    for (const row of statusRows) {
      const key = row.status || 'unknown';
      serviceStatuses[key] = Number(row.cnt ?? 0);
    }

    const historicalCheckouts = Number(checkoutCountRows[0]?.cnt ?? 0);
    const historicalWheelSpins = Number(wheelSpinCountRows[0]?.cnt ?? 0);
    const historicalReferrals = Number(referralSignupCountRows[0]?.cnt ?? 0);
    const funnelTrackingSince = earliestEventRows[0]?.earliest ?? null;

    return {
      range,
      days,
      funnelTrackingSince,
      dailySeries: Array.from(seriesMap.values()),
      funnel: {
        botStarts: Math.max(eventMap.get('bot_start') ?? 0, totalNewUsers),
        webappOpens: eventMap.get('webapp_open') ?? 0,
        shopEnters: eventMap.get('shop_enter') ?? 0,
        checkoutStarts: Math.max(eventMap.get('checkout_start') ?? 0, historicalCheckouts),
        purchaseConfirms: Math.max(eventMap.get('purchase_confirm') ?? 0, totalWalletPurchaseCount),
        purchaseFailed: eventMap.get('purchase_failed') ?? 0,
        trialClaims: Math.max(eventMap.get('trial_claim') ?? 0, trialClaimCount),
        trialConverted: trialConvertedCount,
        wheelSpins: Math.max(eventMap.get('wheel_spin') ?? 0, historicalWheelSpins),
        referralSignups: Math.max(eventMap.get('referral_signup') ?? 0, historicalReferrals),
      },
      topPackages,
      paymentBreakdown,
      serviceStatuses,
    };
  }
}
