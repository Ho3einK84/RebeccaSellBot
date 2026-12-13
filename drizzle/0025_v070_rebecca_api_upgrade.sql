-- v0.7.0 ("Rebecca API v0.3.0 ID-First Upgrade"):
-- 1. Add nullable `remote_user_id` (BIGINT) to `user_configs` with safe-integer CHECK
--    and partial unique index `(panel_id, remote_user_id) WHERE remote_user_id IS NOT NULL`
--    so all Rebecca user operations can use `/api/users/by-id/{id}` and resist 409 conflicts.
-- 2. Add nullable `remote_user_id` to `purchase_intents` for 409-safe renewal tracking and reconciliation.
-- 3. Add nullable `remote_user_id` to `config_reconciliation_issues` for unambiguous remote orphan handling.

ALTER TABLE "user_configs" ADD COLUMN IF NOT EXISTS "remote_user_id" bigint;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "user_configs"
    ADD CONSTRAINT "user_configs_remote_user_id_safe"
    CHECK ("user_configs"."remote_user_id" IS NULL OR ("user_configs"."remote_user_id" > 0 AND "user_configs"."remote_user_id" <= 9007199254740991));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_configs_panel_remote_user_id_unique"
  ON "user_configs" USING btree ("panel_id", "remote_user_id")
  WHERE "user_configs"."remote_user_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "remote_user_id" bigint;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "purchase_intents"
    ADD CONSTRAINT "purchase_intents_remote_user_id_safe"
    CHECK ("purchase_intents"."remote_user_id" IS NULL OR ("purchase_intents"."remote_user_id" > 0 AND "purchase_intents"."remote_user_id" <= 9007199254740991));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
ALTER TABLE "config_reconciliation_issues" ADD COLUMN IF NOT EXISTS "remote_user_id" bigint;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "config_reconciliation_issues"
    ADD CONSTRAINT "config_reconciliation_issues_remote_user_id_safe"
    CHECK ("config_reconciliation_issues"."remote_user_id" IS NULL OR ("config_reconciliation_issues"."remote_user_id" > 0 AND "config_reconciliation_issues"."remote_user_id" <= 9007199254740991));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
