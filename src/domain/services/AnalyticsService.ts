import { and, count, eq, gte, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  analyticsDailyEvents,
  paymentOrders,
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
  }>;
  serviceStatuses: Record<string, number>;
}

const TIMEZONE = process.env.TIMEZONE || 'Asia/Tehran';

function toDateKey(date: Date): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export class AnalyticsService {
  async getReport(rawRange: string = '30d'): Promise<AnalyticsReport> {
    const range: AnalyticsRange = rawRange === '7d' || rawRange === '90d' ? rawRange : '30d';
    const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;

    // Best-effort flush latest in-memory counters before querying
    await flushFunnelEvents().catch(() => undefined);

    const db = getDb();
    const now = new Date();
    const startDate = new Date(now.getTime() - (days - 1) * 86_400_000);
    const startDateKey = toDateKey(startDate);

    // Build date axis
    const seriesMap = new Map<string, DailyAnalyticsPoint>();
    for (let i = days - 1; i >= 0; i -= 1) {
      const d = toDateKey(new Date(now.getTime() - i * 86_400_000));
      seriesMap.set(d, { date: d, revenue: 0, topups: 0, newUsers: 0, purchases: 0, trials: 0 });
    }

    const [
      eventRows,
      purchaseRows,
      topupTxRows,
      newUserRows,
      trialRows,
      autoOrderRows,
      manualReceiptRows,
      statusRows,
    ] = await Promise.all([
      db
        .select({
          eventType: analyticsDailyEvents.eventType,
          total: sql<number>`COALESCE(SUM(${analyticsDailyEvents.count}), 0)::int`,
        })
        .from(analyticsDailyEvents)
        .where(gte(analyticsDailyEvents.eventDate, startDateKey))
        .groupBy(analyticsDailyEvents.eventType)
        .catch(() => [] as Array<{ eventType: string; total: number }>),

      db
        .select({
          createdAt: purchaseIntents.createdAt,
          amount: purchaseIntents.amount,
          packageName: purchaseIntents.packageName,
          gbAmount: purchaseIntents.gbAmount,
          durationDays: purchaseIntents.durationDays,
          type: purchaseIntents.type,
        })
        .from(purchaseIntents)
        .where(
          and(eq(purchaseIntents.status, 'completed'), gte(purchaseIntents.createdAt, startDate))
        )
        .catch(() => []),

      db
        .select({
          createdAt: walletTransactions.createdAt,
          amount: walletTransactions.amount,
        })
        .from(walletTransactions)
        .where(
          and(eq(walletTransactions.type, 'topup'), gte(walletTransactions.createdAt, startDate))
        )
        .catch(() => []),

      db
        .select({
          createdAt: users.createdAt,
        })
        .from(users)
        .where(gte(users.createdAt, startDate))
        .catch(() => []),

      db
        .select({
          createdAt: trialClaims.createdAt,
          status: trialClaims.status,
        })
        .from(trialClaims)
        .where(gte(trialClaims.createdAt, startDate))
        .catch(() => []),

      db
        .select({
          provider: paymentOrders.provider,
          cnt: count(),
          total: sql<number>`COALESCE(SUM(COALESCE(${paymentOrders.creditedAmount}, ${paymentOrders.payableAmount})), 0)::bigint`,
        })
        .from(paymentOrders)
        .where(and(eq(paymentOrders.status, 'completed'), gte(paymentOrders.createdAt, startDate)))
        .groupBy(paymentOrders.provider)
        .catch(() => []),

      db
        .select({
          cnt: count(),
          total: sql<number>`COALESCE(SUM(${topupReceipts.amount}), 0)::bigint`,
        })
        .from(topupReceipts)
        .where(and(eq(topupReceipts.status, 'approved'), gte(topupReceipts.createdAt, startDate)))
        .catch(() => []),

      db
        .select({
          status: userConfigs.panelStatus,
          cnt: count(),
        })
        .from(userConfigs)
        .groupBy(userConfigs.panelStatus)
        .catch(() => []),
    ]);

    const pkgAgg = new Map<string, { count: number; revenue: number }>();
    let totalWalletPurchaseRevenue = 0;
    let totalWalletPurchaseCount = 0;

    for (const p of purchaseRows) {
      const key = toDateKey(new Date(p.createdAt));
      const point = seriesMap.get(key);
      const amt = Number(p.amount ?? 0);
      if (point) {
        point.revenue += amt;
        point.purchases += 1;
      }
      totalWalletPurchaseRevenue += amt;
      totalWalletPurchaseCount += 1;

      const label =
        p.packageName?.trim() ||
        (p.gbAmount && p.durationDays
          ? `${p.gbAmount} GB · ${p.durationDays}d`
          : p.type === 'renew_config'
            ? 'Renewal'
            : 'New Config');
      const existingPkg = pkgAgg.get(label);
      if (existingPkg) {
        existingPkg.count += 1;
        existingPkg.revenue += amt;
      } else {
        pkgAgg.set(label, { count: 1, revenue: amt });
      }
    }

    for (const tRow of topupTxRows) {
      const key = toDateKey(new Date(tRow.createdAt));
      const point = seriesMap.get(key);
      if (point) point.topups += Number(tRow.amount ?? 0);
    }

    for (const u of newUserRows) {
      const key = toDateKey(new Date(u.createdAt));
      const point = seriesMap.get(key);
      if (point) point.newUsers += 1;
    }

    let trialClaimCount = 0;
    let trialConvertedCount = 0;
    for (const tr of trialRows) {
      if (tr.status === 'completed' || tr.status === 'converted') {
        trialClaimCount += 1;
        const key = toDateKey(new Date(tr.createdAt));
        const point = seriesMap.get(key);
        if (point) point.trials += 1;
      }
      if (tr.status === 'converted') {
        trialConvertedCount += 1;
      }
    }

    const eventMap = new Map<string, number>();
    for (const row of eventRows) {
      eventMap.set(row.eventType, Number(row.total ?? 0));
    }

    const paymentBreakdown: Array<{ method: string; count: number; amount: number }> = [];
    for (const row of autoOrderRows) {
      paymentBreakdown.push({
        method: row.provider,
        count: Number(row.cnt ?? 0),
        amount: Number(row.total ?? 0),
      });
    }
    const manualRow = manualReceiptRows[0];
    if (manualRow && Number(manualRow.cnt ?? 0) > 0) {
      paymentBreakdown.push({
        method: 'manual_receipt',
        count: Number(manualRow.cnt ?? 0),
        amount: Number(manualRow.total ?? 0),
      });
    }
    if (totalWalletPurchaseCount > 0) {
      paymentBreakdown.push({
        method: 'wallet_purchase',
        count: totalWalletPurchaseCount,
        amount: totalWalletPurchaseRevenue,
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

    return {
      range,
      days,
      dailySeries: Array.from(seriesMap.values()),
      funnel: {
        botStarts: eventMap.get('bot_start') ?? 0,
        webappOpens: eventMap.get('webapp_open') ?? 0,
        shopEnters: eventMap.get('shop_enter') ?? 0,
        checkoutStarts: eventMap.get('checkout_start') ?? 0,
        purchaseConfirms: Math.max(eventMap.get('purchase_confirm') ?? 0, totalWalletPurchaseCount),
        purchaseFailed: eventMap.get('purchase_failed') ?? 0,
        trialClaims: Math.max(eventMap.get('trial_claim') ?? 0, trialClaimCount),
        trialConverted: trialConvertedCount,
        wheelSpins: eventMap.get('wheel_spin') ?? 0,
        referralSignups: eventMap.get('referral_signup') ?? 0,
      },
      topPackages,
      paymentBreakdown,
      serviceStatuses,
    };
  }
}
