-- v0.5.0 ("Rock-Solid Core & Scale"):
-- 1. Retry / backoff / dead-letter (`needs_manual_review`) columns on `purchase_intents`
--    for pending intent recovery and deferred referral/cashback bonus settlement.
-- 2. `grammy_sessions.updated_at` column + index for TTL pruning.
-- 3. Hot-path indexes on `wallet_transactions`, `users`, `payment_orders`, `user_configs`,
--    and `purchase_intents`.
-- 4. Unique partial index on `payment_orders.external_payment_id` to prevent cross-order
--    NOWPayments payment_id reuse.

ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "retry_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "next_retry_at" timestamp;
--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "bonus_retry_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "bonus_next_retry_at" timestamp;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_retry_count_nonnegative" CHECK ("purchase_intents"."retry_count" >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_bonus_retry_count_nonnegative" CHECK ("purchase_intents"."bonus_retry_count" >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  current_def text;
BEGIN
  SELECT pg_get_constraintdef(c.oid)
  INTO current_def
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = current_schema()
    AND t.relname = 'purchase_intents'
    AND c.conname = 'purchase_intents_status_supported';

  IF current_def IS NULL OR current_def NOT LIKE '%needs_manual_review%' THEN
    ALTER TABLE "purchase_intents" DROP CONSTRAINT IF EXISTS "purchase_intents_status_supported";
    ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_status_supported" CHECK ("purchase_intents"."status" IN ('pending', 'reconciliation_required', 'needs_manual_review', 'completed', 'failed', 'refunded'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_intents_panel_username_status_idx" ON "purchase_intents" USING btree ("panel_id", "config_username", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_intents_next_retry_idx" ON "purchase_intents" USING btree ("next_retry_at") WHERE "purchase_intents"."status" IN ('pending', 'reconciliation_required');
--> statement-breakpoint
ALTER TABLE "grammy_sessions" ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now() NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "grammy_sessions_updated_at_idx" ON "grammy_sessions" USING btree ("updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "wallet_transactions_type_created_at_idx" ON "wallet_transactions" USING btree ("type", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "users_referrer_id_idx" ON "users" USING btree ("referrer_id") WHERE "users"."referrer_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "users_group_expires_at_idx" ON "users" USING btree ("group_expires_at") WHERE "users"."group_expires_at" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_orders_provider_status_created_at_idx" ON "payment_orders" USING btree ("provider", "status", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_configs_config_username_idx" ON "user_configs" USING btree ("config_username");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_configs_auto_renew_enabled_idx" ON "user_configs" USING btree ("panel_expire") WHERE "user_configs"."auto_renew_enabled" = true;
--> statement-breakpoint
WITH dupes AS (
  SELECT "id",
    ROW_NUMBER() OVER (
      PARTITION BY "external_payment_id"
      ORDER BY CASE WHEN "status" = 'completed' THEN 0 ELSE 1 END, "updated_at" DESC, "id" DESC
    ) AS rn
  FROM "payment_orders"
  WHERE "external_payment_id" IS NOT NULL
)
UPDATE "payment_orders" po
SET "external_payment_id" = NULL, "updated_at" = now()
FROM dupes
WHERE po."id" = dupes."id"
  AND dupes.rn > 1;
--> statement-breakpoint
DROP INDEX IF EXISTS "payment_orders_external_payment_id_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payment_orders_external_payment_id_unique_idx" ON "payment_orders" USING btree ("external_payment_id") WHERE "payment_orders"."external_payment_id" IS NOT NULL;
