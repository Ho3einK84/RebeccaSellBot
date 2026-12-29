import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { closeDatabase, getDb, initDatabase } from '../../src/infra/db.js';
import { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import {
  autoMigrate,
  BASELINE_MIGRATION_WHEN,
  computeBaselineMigrationHash,
} from '../../src/infra/migrate.js';
import { describeIntegration } from './_helpers/dbHarness.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';

/**
 * Self-contained pre-v0.7.0 legacy baseline fixture (original 21 tables before
 * migrations 0001..0025), ensuring CI tests never depend on git history depth.
 */
const LEGACY_PRE_V070_FIXTURE_SQL = `
CREATE TABLE "rebecca_panels" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "base_url" text,
  "api_key_encrypted" text,
  "admin_username" text DEFAULT 'admin' NOT NULL,
  "admin_password_encrypted" text,
  "enabled" boolean DEFAULT false NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "rebecca_panel_services" (
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "service_id" integer NOT NULL,
  "name" text NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  PRIMARY KEY ("panel_id", "service_id")
);
CREATE TABLE "users" (
  "telegram_id" bigint PRIMARY KEY NOT NULL,
  "username" text,
  "first_name" text,
  "last_name" text,
  "locale" text DEFAULT 'fa' NOT NULL,
  "balance" bigint DEFAULT 0 NOT NULL,
  "reserved_balance" bigint DEFAULT 0 NOT NULL,
  "referrer_id" bigint,
  "referral_code" text,
  "is_banned" boolean DEFAULT false NOT NULL,
  "ban_reason" text,
  "trial_claimed_at" timestamp,
  "last_seen_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "users_balance_safe_integer" CHECK ("balance" >= 0 AND "balance" <= 9007199254740991),
  CONSTRAINT "users_available_balance_nonnegative" CHECK (("balance" - "reserved_balance") >= 0)
);
CREATE TABLE "audit_logs" (
  "id" text PRIMARY KEY NOT NULL,
  "actor_telegram_id" bigint NOT NULL,
  "action" text NOT NULL,
  "entity_type" text NOT NULL,
  "entity_id" text NOT NULL,
  "target_telegram_id" bigint,
  "details" text,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "bot_admins" (
  "telegram_id" bigint PRIMARY KEY NOT NULL,
  "added_by" bigint,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "broadcast_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "actor_telegram_id" bigint NOT NULL,
  "audience" text NOT NULL,
  "message_text" text NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "total_count" integer DEFAULT 0 NOT NULL,
  "sent_count" integer DEFAULT 0 NOT NULL,
  "failed_count" integer DEFAULT 0 NOT NULL,
  "skipped_count" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "started_at" timestamp,
  "completed_at" timestamp,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "broadcast_jobs_audience_supported" CHECK ("audience" IN ('all', 'active_subscription', 'no_subscription'))
);
CREATE TABLE "broadcast_recipients" (
  "job_id" uuid NOT NULL REFERENCES "broadcast_jobs"("id") ON DELETE cascade,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "status" text DEFAULT 'pending' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "claimed_at" timestamp,
  "sent_at" timestamp,
  "last_error" text,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  PRIMARY KEY ("job_id", "telegram_id")
);
CREATE TABLE "promo_codes" (
  "code" text PRIMARY KEY NOT NULL,
  "type" text NOT NULL,
  "value" integer NOT NULL,
  "max_uses" integer DEFAULT 1 NOT NULL,
  "used_count" integer DEFAULT 0 NOT NULL,
  "max_uses_per_user" integer DEFAULT 1 NOT NULL,
  "min_purchase_amount" bigint DEFAULT 0 NOT NULL,
  "expires_at" timestamp,
  "active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "purchase_checkouts" (
  "id" text PRIMARY KEY NOT NULL,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "kind" text NOT NULL,
  "config_id" text,
  "package_id" text NOT NULL,
  "package_name" text NOT NULL,
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "service_id" integer NOT NULL,
  "amount" bigint NOT NULL,
  "quoted_amount" bigint NOT NULL,
  "gb_amount" integer NOT NULL,
  "duration_days" integer NOT NULL,
  "promo_code" text,
  "status" text DEFAULT 'pending' NOT NULL,
  "expires_at" timestamp NOT NULL,
  "claimed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "purchase_checkouts_kind_supported" CHECK ("kind" IN ('new_config', 'renew_config')),
  CONSTRAINT "purchase_checkouts_gb_positive" CHECK ("gb_amount" > 0),
  CONSTRAINT "purchase_checkouts_days_positive" CHECK ("duration_days" > 0)
);
CREATE TABLE "purchase_intents" (
  "id" text PRIMARY KEY NOT NULL,
  "checkout_id" text,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "service_id" integer NOT NULL,
  "amount" bigint NOT NULL,
  "type" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "config_username" text,
  "gb_amount" integer,
  "duration_days" integer,
  "promo_code" text,
  "discount_amount" bigint DEFAULT 0 NOT NULL,
  "previous_data_limit" bigint,
  "previous_expire" bigint,
  "previous_status" text,
  "expected_data_limit" bigint,
  "expected_expire" bigint,
  "expected_status" text,
  "bonuses_processed_at" timestamp,
  "error_message" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "purchase_intents_status_supported" CHECK ("status" IN ('pending', 'reconciliation_required', 'completed', 'failed')),
  CONSTRAINT "purchase_intents_previous_status_supported" CHECK ("previous_status" IS NULL OR "previous_status" IN ('active', 'disabled', 'on_hold')),
  CONSTRAINT "purchase_intents_expected_status_supported" CHECK ("expected_status" IS NULL OR "expected_status" IN ('active', 'disabled', 'on_hold'))
);
CREATE UNIQUE INDEX "purchase_intents_one_pending_per_user" ON "purchase_intents" ("telegram_id") WHERE "status" = 'pending';
CREATE TABLE "code_redemptions" (
  "id" text PRIMARY KEY NOT NULL,
  "code" text NOT NULL REFERENCES "promo_codes"("code"),
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "purchase_intent_id" text REFERENCES "purchase_intents"("id"),
  "discount_amount" bigint NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "config_counters" (
  "panel_id" text PRIMARY KEY NOT NULL,
  "prefix" text NOT NULL,
  "last_number" integer DEFAULT 0 NOT NULL
);
CREATE TABLE "config_reconciliation_issues" (
  "id" text PRIMARY KEY NOT NULL,
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "kind" text NOT NULL,
  "config_username" text NOT NULL,
  "service_id" integer,
  "status" text DEFAULT 'open' NOT NULL,
  "details" text,
  "first_seen_at" timestamp DEFAULT now() NOT NULL,
  "last_seen_at" timestamp DEFAULT now() NOT NULL,
  "resolved_at" timestamp,
  "resolved_by" bigint
);
CREATE TABLE "grammy_sessions" (
  "key" text PRIMARY KEY NOT NULL,
  "value" text NOT NULL
);
CREATE TABLE "notification_deliveries" (
  "id" text PRIMARY KEY NOT NULL,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "config_username" text NOT NULL,
  "notification_type" text NOT NULL,
  "incarnation_key" text NOT NULL,
  "active" boolean DEFAULT true NOT NULL,
  "sent_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "notification_deliveries_type_supported" CHECK ("notification_type" IN ('low_traffic', 'near_expiry', 'auto_renew_low_balance', 'auto_renew_package_missing'))
);
CREATE TABLE "refund_intents" (
  "id" text PRIMARY KEY NOT NULL,
  "purchase_intent_id" text NOT NULL REFERENCES "purchase_intents"("id"),
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "config_username" text NOT NULL,
  "refund_amount" bigint NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "error_message" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "settings" (
  "key" text PRIMARY KEY NOT NULL,
  "value" text NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "topup_receipts" (
  "id" text PRIMARY KEY NOT NULL,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "amount" bigint NOT NULL,
  "file_id" text NOT NULL,
  "media_type" text DEFAULT 'photo' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "reviewed_by" bigint,
  "reject_reason" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "reviewed_at" timestamp,
  CONSTRAINT "topup_receipts_status_supported" CHECK ("status" IN ('pending', 'approved', 'rejected'))
);
CREATE TABLE "trial_claims" (
  "id" text PRIMARY KEY NOT NULL,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "service_id" integer NOT NULL,
  "config_username" text NOT NULL,
  "gb_amount" integer NOT NULL,
  "duration_days" integer NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "error_message" text,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "user_configs" (
  "id" text PRIMARY KEY NOT NULL,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "panel_id" text NOT NULL REFERENCES "rebecca_panels"("id"),
  "service_id" integer NOT NULL,
  "config_username" text NOT NULL,
  "sub_url" text,
  "panel_status" text,
  "panel_data_limit" bigint,
  "panel_used_traffic" bigint,
  "panel_expire" bigint,
  "panel_created_at" text,
  "auto_renew_enabled" boolean DEFAULT false NOT NULL,
  "auto_renew_package_id" text,
  "auto_renew_price" bigint,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE TABLE "wallet_transactions" (
  "id" text PRIMARY KEY NOT NULL,
  "telegram_id" bigint NOT NULL REFERENCES "users"("telegram_id"),
  "amount" bigint NOT NULL,
  "balance_after" bigint NOT NULL,
  "type" text NOT NULL,
  "reference_id" text UNIQUE,
  "description" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "wallet_transactions_balance_after_safe_integer" CHECK ("balance_after" >= 0 AND "balance_after" <= 9007199254740991),
  CONSTRAINT "wallet_transactions_type_supported" CHECK ("type" IN ('topup', 'purchase', 'refund', 'admin_adjustment', 'promo', 'referral_bonus', 'cashback', 'trial'))
);
INSERT INTO "rebecca_panels" ("id", "name", "enabled", "is_default") VALUES ('legacy', 'پنل اصلی', false, true);
INSERT INTO "rebecca_panel_services" ("panel_id", "service_id", "name", "is_default") VALUES ('legacy', 1, 'سرویس پیش‌فرض', true);
`;

function buildDbUrlForDatabase(baseUrl: string, dbName: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

async function withTempDatabase(
  suffix: string,
  fn: (dbUrl: string, pool: Pool) => Promise<void>
): Promise<void> {
  const dbName = `rsbot_mig_${suffix}_${Date.now()}`;
  const adminPool = new Pool({ connectionString: TEST_DB_URL });
  await adminPool.query(`CREATE DATABASE "${dbName}"`);
  const targetUrl = buildDbUrlForDatabase(TEST_DB_URL, dbName);
  const targetPool = new Pool({ connectionString: targetUrl });
  await closeDatabase().catch(() => undefined);
  try {
    await fn(targetUrl, targetPool);
  } finally {
    await closeDatabase().catch(() => undefined);
    await targetPool.end().catch(() => undefined);
    await adminPool
      .query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName]
      )
      .catch(() => undefined);
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
  }
}

describeIntegration('Squashed Migration Baseline & Legacy Upgrade Paths (PostgreSQL 19)', () => {
  it('1) Fresh empty DB applies baseline + v0.9.5 migrations cleanly with all 42 tables, seeds, and no-op re-run', async () => {
    await withTempDatabase('fresh', async (targetUrl, pool) => {
      initDatabase(targetUrl);
      await autoMigrate(getDb());

      const tablesRes = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
      );
      expect(tablesRes.rows).toHaveLength(42);

      const panelsRes = await pool.query<{ id: string }>(
        `SELECT id FROM rebecca_panels WHERE id = 'legacy'`
      );
      expect(panelsRes.rows).toHaveLength(1);

      const svcRes = await pool.query<{ panel_id: string; service_id: number }>(
        `SELECT panel_id, service_id FROM rebecca_panel_services WHERE panel_id = 'legacy' AND service_id = 1`
      );
      expect(svcRes.rows).toHaveLength(1);

      const migRes = await pool.query<{ hash: string; created_at: string }>(
        `SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at ASC`
      );
      expect(migRes.rows.length).toBeGreaterThanOrEqual(2);
      expect(Number(migRes.rows[0]?.created_at)).toBe(BASELINE_MIGRATION_WHEN);
      expect(migRes.rows[0]?.hash).toBe(computeBaselineMigrationHash());

      // 2) Re-running autoMigrate is a clean zero-error no-op
      const beforeCount = migRes.rows.length;
      await expect(autoMigrate(getDb())).resolves.toBeUndefined();
      const migCountRes = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations`
      );
      expect(Number(migCountRes.rows[0]?.count)).toBe(beforeCount);

      // Verify ON DELETE CASCADE on rebecca_panel_services allows deleting an unused panel cleanly
      const registry = new RebeccaPanelRegistry(
        { serviceId: 1, allowLocalLoopback: true },
        'a'.repeat(32)
      );
      await registry.reload();
      const created = await registry.createPanel({
        name: 'Disposable Panel',
        baseUrl: 'https://panel-cascade.example.com',
        apiKey: 'rk_test_cascade_123456',
        serviceId: 1,
        serviceName: 'Default',
      });
      await expect(registry.deletePanel(created.id)).resolves.toBeUndefined();
      expect(registry.getPanel(created.id)).toBeUndefined();

      // Verify env-bootstrapped loopback legacy panel can be updated (name/key/limits) when
      // ALLOW_LOCAL_REBECCA_API=true while still rejecting new loopback URLs from admin UI.
      const loopbackRegistry = new RebeccaPanelRegistry(
        {
          baseUrl: 'http://127.0.0.1:2087',
          apiKey: 'rk_local_loopback_secret_1234',
          serviceId: 1,
          allowLocalLoopback: true,
        },
        'a'.repeat(32)
      );
      await loopbackRegistry.initialize({
        getStoredSetting: () => undefined,
        deleteSetting: async () => undefined,
      } as never);
      expect(loopbackRegistry.getPanel('legacy')?.baseUrl).toBe('http://127.0.0.1:2087');
      await expect(
        loopbackRegistry.updatePanel('legacy', {
          name: 'Local Rebecca',
          baseUrl: 'http://127.0.0.1:2087',
          maxConfigs: 500,
        })
      ).resolves.toBeUndefined();
      expect(loopbackRegistry.getPanel('legacy')?.name).toBe('Local Rebecca');
      expect(loopbackRegistry.getPanel('legacy')?.maxConfigs).toBe(500);
      await expect(
        loopbackRegistry.updatePanel('legacy', {
          baseUrl: 'http://127.0.0.1:9999',
        })
      ).rejects.toThrow(/HTTPS/);
    });
  });

  it('3) Pre-v0.7.0 legacy DB upgrades cleanly to full 42-table parity and records baseline + v0.9.5 markers', async () => {
    await withTempDatabase('legacy', async (targetUrl, pool) => {
      await pool.query(LEGACY_PRE_V070_FIXTURE_SQL);
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
          id SERIAL PRIMARY KEY,
          hash text NOT NULL,
          created_at bigint
        )
      `);
      await pool.query(
        `INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES ('legacy_0000_hash', 1786801530099)`
      );

      initDatabase(targetUrl);
      await autoMigrate(getDb());

      // Verify full 42-table parity with fresh baseline + v0.9.5
      const tablesRes = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`
      );
      expect(tablesRes.rows).toHaveLength(42);

      // Verify key columns across 0001..0025 exist and trial_claims.gb_amount widened to double precision
      const colsRes = await pool.query<{ table_name: string; column_name: string }>(`
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (
            (table_name = 'user_configs' AND column_name IN ('remote_user_id', 'limited_since', 'disabled_reason', 'user_label', 'panel_on_hold_expire_duration'))
            OR (table_name = 'purchase_intents' AND column_name IN ('remote_user_id', 'package_name', 'credit_limit', 'retry_count', 'cashback_amount'))
            OR (table_name = 'users' AND column_name IN ('group_id', 'phone_hash', 'pending_checkout_json', 'referral_bonus_paid_at'))
            OR (table_name = 'topup_receipts' AND column_name IN ('payment_order_id', 'file_sha256', 'card_id'))
            OR (table_name = 'broadcast_jobs' AND column_name IN ('group_id', 'panel_id', 'parse_mode', 'scheduled_at'))
            OR (table_name = 'pending_username_grants' AND column_name IN ('expires_at', 'assigned_config_panel_id'))
          )
      `);
      expect(colsRes.rows).toHaveLength(23);

      const trialColRes = await pool.query<{ data_type: string }>(`
        SELECT data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'trial_claims' AND column_name = 'gb_amount'
      `);
      expect(trialColRes.rows[0]?.data_type).toBe('double precision');

      // Verify baseline + v0.9.5 upgrade markers recorded and subsequent runs are no-ops
      const migRes = await pool.query<{ created_at: string }>(
        `SELECT MAX(created_at)::text AS created_at FROM drizzle.__drizzle_migrations`
      );
      expect(Number(migRes.rows[0]?.created_at)).toBeGreaterThan(BASELINE_MIGRATION_WHEN);

      // Verify canonical FK rules on upgraded legacy DB (no stale CASCADE/SET NULL conflict)
      const fkRes = await pool.query<{ tbl: string; conname: string; def: string }>(`
        SELECT t.relname AS tbl, c.conname, pg_get_constraintdef(c.oid) AS def
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND c.contype = 'f'
          AND t.relname IN ('rebecca_panel_services', 'inventory_reservations', 'pending_username_grants')
          AND (c.conname LIKE '%panel_id%' OR c.conname LIKE '%assigned_config_panel_id%')
        ORDER BY 1, 2
      `);
      expect(
        fkRes.rows.filter((r) => r.tbl === 'rebecca_panel_services').map((r) => r.def)
      ).toEqual(['FOREIGN KEY (panel_id) REFERENCES rebecca_panels(id) ON DELETE CASCADE']);
      expect(
        fkRes.rows.filter((r) => r.tbl === 'inventory_reservations').map((r) => r.def)
      ).toEqual(['FOREIGN KEY (panel_id) REFERENCES rebecca_panels(id)']);
      expect(
        fkRes.rows.filter((r) => r.tbl === 'pending_username_grants').map((r) => r.def)
      ).toEqual([
        'FOREIGN KEY (assigned_config_panel_id) REFERENCES rebecca_panels(id) ON DELETE RESTRICT',
      ]);

      await expect(autoMigrate(getDb())).resolves.toBeUndefined();
    });
  });
});
