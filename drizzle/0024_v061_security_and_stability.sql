-- v0.6.1 ("Security Hardening & Backend Stabilization"):
-- 1. `user_configs.limited_since` so expired/limited cleanup is not reset by status syncs.
-- 2. Deduplicate stale `users.username` values & enforce case-insensitive partial uniqueness.
-- 3. `pending_username_grants.expires_at`, partial unique unclaimed index, & config-pair check.
-- 4. One active pending `forapp_card` payment order per user + `forapp_message_id` uniqueness.
-- 5. Expand `purchase_intents_one_pending_per_user` to cover `reconciliation_required`.
-- 6. Add `'publishing'` claim state to `channel_posts.status`.
-- 7. Remove destructive `ON DELETE CASCADE` on `inventory_reservations.panel_id` & `lucky_wheel_spins.telegram_id`.

ALTER TABLE "user_configs" ADD COLUMN IF NOT EXISTS "limited_since" timestamp;
--> statement-breakpoint
UPDATE "user_configs"
SET "limited_since" = COALESCE("updated_at", now())
WHERE "panel_status" = 'limited'
  AND "limited_since" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_configs_limited_cleanup_idx"
  ON "user_configs" USING btree ("panel_status", "limited_since", "cleanup_hold_until")
  WHERE "user_configs"."panel_status" = 'limited';
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname = 'users_lower_username_unique'
  ) THEN
    WITH ranked AS (
      SELECT "telegram_id",
        ROW_NUMBER() OVER (
          PARTITION BY lower("username")
          ORDER BY COALESCE("last_seen_at", "updated_at", "created_at") DESC, "telegram_id" DESC
        ) AS rn
      FROM "users"
      WHERE "username" IS NOT NULL
        AND length(btrim("username")) > 0
    )
    UPDATE "users" u
    SET "username" = NULL, "updated_at" = now()
    FROM ranked
    WHERE u."telegram_id" = ranked."telegram_id"
      AND ranked.rn > 1;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_lower_username_unique"
  ON "users" USING btree (lower("username"))
  WHERE "users"."username" IS NOT NULL AND length(btrim("users"."username")) > 0;
--> statement-breakpoint
ALTER TABLE "pending_username_grants" ADD COLUMN IF NOT EXISTS "expires_at" timestamp;
--> statement-breakpoint
UPDATE "pending_username_grants"
SET "assigned_config_panel_id" = NULL,
    "assigned_config_username" = NULL,
    "updated_at" = now()
WHERE ("assigned_config_panel_id" IS NULL) <> ("assigned_config_username" IS NULL)
   OR ("assigned_config_username" IS NOT NULL AND length(btrim("assigned_config_username")) = 0);
--> statement-breakpoint
ALTER TABLE "pending_username_grants" DROP CONSTRAINT IF EXISTS "pending_username_grants_username_lower_key";
--> statement-breakpoint
DROP INDEX IF EXISTS "pending_username_grants_unclaimed_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pending_username_grants_unclaimed_unique"
  ON "pending_username_grants" USING btree ("username_lower")
  WHERE "pending_username_grants"."claimed_at" IS NULL;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "pending_username_grants"
    ADD CONSTRAINT "pending_username_grants_config_pair_consistent"
    CHECK (
      ("assigned_config_panel_id" IS NULL AND "assigned_config_username" IS NULL)
      OR (
        "assigned_config_panel_id" IS NOT NULL
        AND "assigned_config_username" IS NOT NULL
        AND length(btrim("assigned_config_username")) > 0
      )
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname = 'payment_orders_forapp_one_pending_per_user'
  ) THEN
    UPDATE "payment_orders"
    SET "status" = 'expired', "updated_at" = now()
    WHERE "provider" = 'forapp_card'
      AND "status" = 'pending'
      AND "expires_at" <= now();

    WITH ranked AS (
      SELECT "id",
        ROW_NUMBER() OVER (
          PARTITION BY "telegram_id"
          ORDER BY "created_at" DESC, "id" DESC
        ) AS rn
      FROM "payment_orders"
      WHERE "provider" = 'forapp_card'
        AND "status" = 'pending'
    )
    UPDATE "payment_orders" po
    SET "status" = 'cancelled', "updated_at" = now()
    FROM ranked
    WHERE po."id" = ranked."id"
      AND ranked.rn > 1;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payment_orders_forapp_one_pending_per_user"
  ON "payment_orders" USING btree ("telegram_id")
  WHERE "payment_orders"."provider" = 'forapp_card' AND "payment_orders"."status" = 'pending';
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname = 'forapp_deposits_message_id_unique'
  ) THEN
    WITH ranked AS (
      SELECT "id",
        ROW_NUMBER() OVER (
          PARTITION BY "forapp_message_id"
          ORDER BY CASE WHEN "status" IN ('matched', 'manual_matched') THEN 0 ELSE 1 END, "created_at" ASC, "id" ASC
        ) AS rn
      FROM "forapp_deposits"
      WHERE "forapp_message_id" IS NOT NULL
        AND length(btrim("forapp_message_id")) > 0
    )
    UPDATE "forapp_deposits" fd
    SET "forapp_message_id" = NULL, "updated_at" = now()
    FROM ranked
    WHERE fd."id" = ranked."id"
      AND ranked.rn > 1;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "forapp_deposits_message_id_unique"
  ON "forapp_deposits" USING btree ("forapp_message_id")
  WHERE "forapp_deposits"."forapp_message_id" IS NOT NULL AND length(btrim("forapp_deposits"."forapp_message_id")) > 0;
--> statement-breakpoint
DO $$
DECLARE
  idx_def text;
  has_multi boolean;
BEGIN
  SELECT indexdef INTO idx_def
  FROM pg_indexes
  WHERE schemaname = current_schema()
    AND indexname = 'purchase_intents_one_pending_per_user';

  IF idx_def IS NULL OR idx_def NOT LIKE '%reconciliation_required%' THEN
    SELECT EXISTS (
      SELECT 1
      FROM "purchase_intents"
      WHERE "status" IN ('pending', 'reconciliation_required')
      GROUP BY "telegram_id"
      HAVING count(*) > 1
    ) INTO has_multi;

    IF NOT has_multi THEN
      DROP INDEX IF EXISTS "purchase_intents_one_pending_per_user";
      CREATE UNIQUE INDEX "purchase_intents_one_pending_per_user"
        ON "purchase_intents" USING btree ("telegram_id")
        WHERE "purchase_intents"."status" IN ('pending', 'reconciliation_required');
    END IF;
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  current_def text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO current_def
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = current_schema()
    AND t.relname = 'channel_posts'
    AND c.conname = 'channel_posts_status_supported';

  IF current_def IS NULL OR current_def NOT LIKE '%publishing%' THEN
    ALTER TABLE "channel_posts" DROP CONSTRAINT IF EXISTS "channel_posts_status_supported";
    ALTER TABLE "channel_posts"
      ADD CONSTRAINT "channel_posts_status_supported"
      CHECK ("channel_posts"."status" IN ('draft', 'scheduled', 'publishing', 'published', 'failed', 'deleted'));
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "inventory_reservations" DROP CONSTRAINT IF EXISTS "inventory_reservations_panel_id_rebecca_panels_id_fk";
  ALTER TABLE "inventory_reservations"
    ADD CONSTRAINT "inventory_reservations_panel_id_rebecca_panels_id_fk"
    FOREIGN KEY ("panel_id") REFERENCES "rebecca_panels"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "lucky_wheel_spins" DROP CONSTRAINT IF EXISTS "lucky_wheel_spins_telegram_id_users_telegram_id_fk";
  ALTER TABLE "lucky_wheel_spins"
    ADD CONSTRAINT "lucky_wheel_spins_telegram_id_users_telegram_id_fk"
    FOREIGN KEY ("telegram_id") REFERENCES "users"("telegram_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "pending_username_grants" DROP CONSTRAINT IF EXISTS "pending_username_grants_assigned_config_panel_id_rebecca_panels_id_fk";
  ALTER TABLE "pending_username_grants"
    ADD CONSTRAINT "pending_username_grants_assigned_config_panel_id_rebecca_panels_id_fk"
    FOREIGN KEY ("assigned_config_panel_id") REFERENCES "rebecca_panels"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
