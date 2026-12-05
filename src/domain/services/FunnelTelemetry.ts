import { sql } from 'drizzle-orm';
import { getDb, isDatabaseInitialized } from '../../infra/db.js';
import { analyticsDailyEvents } from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';

export type FunnelEvent =
  | 'bot_start'
  | 'webapp_open'
  | 'shop_enter'
  | 'checkout_start'
  | 'purchase_confirm'
  | 'purchase_failed'
  | 'topup_enter'
  | 'receipt_submit'
  | 'service_first_view'
  | 'trial_claim'
  | 'wheel_spin'
  | 'referral_signup';

const FLUSH_INTERVAL_MS = 10_000;
const TIMEZONE = process.env.TIMEZONE || 'Asia/Tehran';
const pendingCounts = new Map<
  string,
  { eventDate: string; eventType: FunnelEvent; dimension: string; count: number }
>();
let flushTimer: NodeJS.Timeout | null = null;
let inFlightFlush: Promise<number> | null = null;

function todayDateKey(now = new Date()): string {
  try {
    // Format YYYY-MM-DD in Asia/Tehran cleanly via en-CA locale
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function ensureFlushTimer(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    void flushFunnelEvents();
  }, FLUSH_INTERVAL_MS);
  if (typeof flushTimer.unref === 'function') {
    flushTimer.unref();
  }
}

/**
 * Flush accumulated in-memory funnel counters to PostgreSQL (`analytics_daily_events`)
 * in a single lightweight batch upsert. Safe to call during graceful shutdown or tests.
 */
export async function flushFunnelEvents(): Promise<number> {
  if (inFlightFlush) {
    await inFlightFlush;
  }
  if (pendingCounts.size === 0) return 0;
  if (typeof isDatabaseInitialized === 'function' && !isDatabaseInitialized()) {
    pendingCounts.clear();
    return 0;
  }

  const batch = Array.from(pendingCounts.entries()).map(([key, value]) => ({ key, ...value }));
  pendingCounts.clear();

  const runFlush = async (): Promise<number> => {
    try {
      const db = getDb();
      const now = new Date();
      await db
        .insert(analyticsDailyEvents)
        .values(
          batch.map((item) => ({
            eventDate: item.eventDate,
            eventType: item.eventType,
            dimension: item.dimension,
            count: item.count,
            updatedAt: now,
          }))
        )
        .onConflictDoUpdate({
          target: [
            analyticsDailyEvents.eventDate,
            analyticsDailyEvents.eventType,
            analyticsDailyEvents.dimension,
          ],
          set: {
            count: sql`${analyticsDailyEvents.count} + EXCLUDED.count`,
            updatedAt: now,
          },
        });
      return batch.length;
    } catch (err) {
      // Re-merge failed batch into pendingCounts so transient DB hiccups do not drop telemetry
      for (const item of batch) {
        const existing = pendingCounts.get(item.key);
        if (existing) {
          existing.count += item.count;
        } else {
          pendingCounts.set(item.key, {
            eventDate: item.eventDate,
            eventType: item.eventType,
            dimension: item.dimension,
            count: item.count,
          });
        }
      }
      logger.warn({ err, batchSize: batch.length }, 'Failed to flush funnel telemetry batch');
      return 0;
    }
  };

  inFlightFlush = runFlush().finally(() => {
    inFlightFlush = null;
  });
  return inFlightFlush;
}

export function stopFunnelTelemetryFlusher(): void {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
}

/**
 * Record a privacy-safe, lightweight internal funnel event.
 * Persists daily aggregated counts asynchronously in PostgreSQL every 10s
 * without blocking request latency or storing any PII.
 */
export function trackFunnelEvent(event: FunnelEvent, dimension = 'all'): void {
  logger.info({ funnelEvent: event }, `Funnel Event: ${event}`);
  const eventDate = todayDateKey();
  const safeDim = dimension.trim().slice(0, 32) || 'all';
  const key = `${eventDate}|${event}|${safeDim}`;
  const existing = pendingCounts.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    pendingCounts.set(key, { eventDate, eventType: event, dimension: safeDim, count: 1 });
  }
  ensureFlushTimer();
}
