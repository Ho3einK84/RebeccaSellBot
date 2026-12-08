/**
 * Periodic Data Pruning Worker — bounds unbounded append-only / operational tables
 * using batched deletions with configurable retention windows so PostgreSQL stays
 * lean and vacuum-friendly under high traffic.
 *
 * Financial ledger tables (`wallet_transactions`, `purchase_intents`, `topup_receipts`,
 * completed `payment_orders`) are NEVER pruned.
 */
import cron, { type ScheduledTask } from 'node-cron';
import { sql } from 'drizzle-orm';
import { getDb } from '../infra/db.js';
import { logger } from '../infra/logger.js';
import { jobRunner } from './workerRuntime.js';

export interface DataPruningRetentionConfig {
  auditLogsDays: number;
  sessionsDays: number;
  checkoutsDays: number;
  forAppDepositsDays: number;
  broadcastsDays: number;
  bulkGiftsDays: number;
  scheduledDeletionsDays: number;
  terminalPaymentOrdersDays: number;
  notificationDeliveriesDays: number;
  batchSize: number;
  maxBatchesPerTable: number;
}

export interface DataPruningSummary {
  deletedByTable: Record<string, number>;
  totalDeleted: number;
  aborted: boolean;
}

function readRetentionDays(
  envKey: string,
  defaultDays: number,
  minDays = 1,
  maxDays = 3650
): number {
  const raw = process.env[envKey];
  if (!raw) return defaultDays;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < minDays || parsed > maxDays) {
    return defaultDays;
  }
  return parsed;
}

export function resolveDataPruningConfig(
  overrides: Partial<DataPruningRetentionConfig> = {}
): DataPruningRetentionConfig {
  return {
    auditLogsDays: overrides.auditLogsDays ?? readRetentionDays('PRUNE_AUDIT_LOGS_DAYS', 180, 7),
    sessionsDays: overrides.sessionsDays ?? readRetentionDays('PRUNE_SESSIONS_DAYS', 30, 1),
    checkoutsDays: overrides.checkoutsDays ?? readRetentionDays('PRUNE_CHECKOUTS_DAYS', 7, 1),
    forAppDepositsDays:
      overrides.forAppDepositsDays ?? readRetentionDays('PRUNE_FORAPP_DEPOSITS_DAYS', 90, 7),
    broadcastsDays: overrides.broadcastsDays ?? readRetentionDays('PRUNE_BROADCASTS_DAYS', 60, 7),
    bulkGiftsDays: overrides.bulkGiftsDays ?? readRetentionDays('PRUNE_BULK_GIFTS_DAYS', 60, 7),
    scheduledDeletionsDays:
      overrides.scheduledDeletionsDays ?? readRetentionDays('PRUNE_SCHEDULED_DELETIONS_DAYS', 7, 1),
    terminalPaymentOrdersDays:
      overrides.terminalPaymentOrdersDays ??
      readRetentionDays('PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS', 90, 7),
    notificationDeliveriesDays:
      overrides.notificationDeliveriesDays ??
      readRetentionDays('PRUNE_NOTIFICATION_DELIVERIES_DAYS', 90, 7),
    batchSize: Math.max(100, Math.min(overrides.batchSize ?? 1_000, 10_000)),
    maxBatchesPerTable: Math.max(1, Math.min(overrides.maxBatchesPerTable ?? 25, 200)),
  };
}

function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

interface PruneRule {
  table: string;
  deleteBatch: (batchSize: number) => Promise<number>;
}

function extractDeletedRowCount(result: unknown): number {
  if (!result || typeof result !== 'object') return 0;
  const rec = result as { rowCount?: unknown; rows?: unknown };
  if (typeof rec.rowCount === 'number' && Number.isFinite(rec.rowCount)) {
    return Math.max(0, rec.rowCount);
  }
  if (Array.isArray(rec.rows)) {
    return rec.rows.length;
  }
  return 0;
}

export async function runDataPruningSweep(
  now: Date = new Date(),
  overrides: Partial<DataPruningRetentionConfig> = {},
  signal?: AbortSignal
): Promise<DataPruningSummary> {
  const cfg = resolveDataPruningConfig(overrides);
  const db = getDb();
  const expiredLeaseCutoff = new Date(now.getTime() - 60 * 60 * 1000);

  const rules: PruneRule[] = [
    {
      table: 'config_mutation_leases',
      deleteBatch: async (limit) =>
        extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "config_mutation_leases"
            WHERE ctid IN (
              SELECT ctid FROM "config_mutation_leases"
              WHERE "lease_expires_at" < ${expiredLeaseCutoff}
              LIMIT ${limit}
            )
          `)
        ),
    },
    {
      table: 'grammy_sessions',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.sessionsDays);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "grammy_sessions"
            WHERE ctid IN (
              SELECT ctid FROM "grammy_sessions"
              WHERE "updated_at" < ${cutoff}
              LIMIT ${limit}
            )
          `)
        );
      },
    },
    {
      table: 'purchase_checkouts',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.checkoutsDays);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "purchase_checkouts"
            WHERE ctid IN (
              SELECT ctid FROM "purchase_checkouts"
              WHERE ("status" <> 'pending' AND "updated_at" < ${cutoff})
                 OR "expires_at" < ${cutoff}
              LIMIT ${limit}
            )
          `)
        );
      },
    },
    {
      table: 'scheduled_message_deletions',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.scheduledDeletionsDays);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "scheduled_message_deletions"
            WHERE ctid IN (
              SELECT ctid FROM "scheduled_message_deletions"
              WHERE "status" IN ('deleted', 'failed', 'cancelled')
                AND "updated_at" < ${cutoff}
              LIMIT ${limit}
            )
          `)
        );
      },
    },
    {
      // NEVER prune matched/manual_matched forapp_deposits: they preserve
      // idempotency_key replay protection and financial deposit audit history.
      table: 'forapp_deposits',
      deleteBatch: async (limit) => {
        const resolvedCutoff = daysAgo(now, cfg.forAppDepositsDays);
        const unmatchedCutoff = daysAgo(now, Math.max(cfg.forAppDepositsDays, 90));
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "forapp_deposits"
            WHERE ctid IN (
              SELECT ctid FROM "forapp_deposits"
              WHERE (
                ("status" IN ('ignored', 'dismissed') AND "created_at" < ${resolvedCutoff})
                OR ("status" = 'unmatched' AND "created_at" < ${unmatchedCutoff})
              )
              LIMIT ${limit}
            )
          `)
        );
      },
    },
    {
      // Deleting terminal broadcast_jobs cascades cleanly to broadcast_recipients;
      // cap parent batch size tightly so ON DELETE CASCADE stays well within statement_timeout.
      table: 'broadcast_jobs',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.broadcastsDays);
        const cascadeLimit = Math.min(limit, 25);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "broadcast_jobs"
            WHERE ctid IN (
              SELECT ctid FROM "broadcast_jobs"
              WHERE "status" IN ('completed', 'failed', 'cancelled')
                AND "updated_at" < ${cutoff}
              LIMIT ${cascadeLimit}
            )
          `)
        );
      },
    },
    {
      // Deleting terminal bulk_gift_jobs cascades cleanly to bulk_gift_items;
      // cap parent batch size tightly so ON DELETE CASCADE stays well within statement_timeout.
      table: 'bulk_gift_jobs',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.bulkGiftsDays);
        const cascadeLimit = Math.min(limit, 25);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "bulk_gift_jobs"
            WHERE ctid IN (
              SELECT ctid FROM "bulk_gift_jobs"
              WHERE "status" IN ('completed', 'failed', 'cancelled')
                AND "updated_at" < ${cutoff}
              LIMIT ${cascadeLimit}
            )
          `)
        );
      },
    },
    {
      // Never prune completed payment_orders or orders still referenced by forapp_deposits.
      table: 'payment_orders',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.terminalPaymentOrdersDays);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "payment_orders"
            WHERE ctid IN (
              SELECT ctid FROM "payment_orders"
              WHERE "status" IN ('expired', 'cancelled', 'failed')
                AND "updated_at" < ${cutoff}
                AND NOT EXISTS (
                  SELECT 1 FROM "forapp_deposits" fd
                  WHERE fd."matched_order_id" = "payment_orders"."id"
                )
              LIMIT ${limit}
            )
          `)
        );
      },
    },
    {
      table: 'notification_deliveries',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.notificationDeliveriesDays);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "notification_deliveries"
            WHERE ctid IN (
              SELECT ctid FROM "notification_deliveries"
              WHERE "condition_active" = false
                AND COALESCE("last_sent_at", "updated_at") < ${cutoff}
              LIMIT ${limit}
            )
          `)
        );
      },
    },
    {
      table: 'audit_logs',
      deleteBatch: async (limit) => {
        const cutoff = daysAgo(now, cfg.auditLogsDays);
        return extractDeletedRowCount(
          await db.execute(sql`
            DELETE FROM "audit_logs"
            WHERE ctid IN (
              SELECT ctid FROM "audit_logs"
              WHERE "created_at" < ${cutoff}
              LIMIT ${limit}
            )
          `)
        );
      },
    },
  ];

  const deletedByTable: Record<string, number> = {};
  let totalDeleted = 0;
  let aborted = false;
  let attemptedTables = 0;
  let failedTables = 0;
  let firstTableError: unknown;

  for (const rule of rules) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }

    attemptedTables += 1;
    let tableDeleted = 0;
    try {
      for (let batch = 0; batch < cfg.maxBatchesPerTable; batch += 1) {
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        const deleted = await rule.deleteBatch(cfg.batchSize);
        tableDeleted += deleted;
        totalDeleted += deleted;
        if (deleted < cfg.batchSize) {
          break;
        }
      }
    } catch (err) {
      failedTables += 1;
      if (firstTableError === undefined) firstTableError = err;
      logger.warn({ err, table: rule.table }, 'Data pruning batch failed for table; continuing');
    }

    deletedByTable[rule.table] = tableDeleted;
  }

  if (attemptedTables > 0 && failedTables === attemptedTables) {
    logger.error(
      { err: firstTableError, failedTables },
      'Data pruning sweep failed across all tables'
    );
    throw firstTableError;
  }

  if (totalDeleted > 0) {
    logger.info({ deletedByTable, totalDeleted, aborted }, 'Data pruning sweep completed');
  } else {
    logger.debug({ aborted }, 'Data pruning sweep completed with 0 rows pruned');
  }

  return { deletedByTable, totalDeleted, aborted };
}

let pruningTask: ScheduledTask | null = null;

export function startDataPruningWorker(): void {
  if (pruningTask) return;
  // Daily at 03:30 UTC (low-traffic Tehran morning window ~07:00 IRST)
  pruningTask = cron.schedule(
    '30 3 * * *',
    () => {
      void jobRunner
        .run('data-pruning', async (signal) => {
          await runDataPruningSweep(new Date(), {}, signal);
        })
        .catch((err) => {
          logger.error({ err }, 'Data pruning cron worker failed');
        });
    },
    { timezone: 'UTC' }
  );
  logger.info('Data pruning worker started (daily 03:30 UTC)');
}

export function stopDataPruningWorker(): void {
  if (pruningTask) {
    pruningTask.stop();
    pruningTask = null;
  }
}
