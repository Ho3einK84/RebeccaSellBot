-- v0.5.1 ("Payment Locks, Privacy & Suspension Guard"):
-- 1. Link manual fallback receipts to automated payment orders (`topup_receipts.payment_order_id`)
--    with a partial unique index to prevent 2x wallet credits (Race A / Race B).
-- 2. Track config disable origin (`user_configs.disabled_reason`: 'user' | 'admin' | 'void_receipt')
--    so users cannot self-reenable admin- or void-suspended configs.
-- 3. Persist pending checkout/renewal resume context (`users.pending_checkout_json`) for v0.5.5.
-- 4. Operational indexes on `forapp_deposits` for pagination and amount/status correlation.

ALTER TABLE "topup_receipts" ADD COLUMN IF NOT EXISTS "payment_order_id" text REFERENCES "payment_orders"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "topup_receipts_active_payment_order_unique" ON "topup_receipts" USING btree ("payment_order_id") WHERE "topup_receipts"."payment_order_id" IS NOT NULL AND "topup_receipts"."status" IN ('pending', 'approved');
--> statement-breakpoint
ALTER TABLE "user_configs" ADD COLUMN IF NOT EXISTS "disabled_reason" text;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "user_configs" ADD CONSTRAINT "user_configs_disabled_reason_supported" CHECK ("user_configs"."disabled_reason" IS NULL OR "user_configs"."disabled_reason" IN ('user', 'admin', 'void_receipt'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pending_checkout_json" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "forapp_deposits_created_at_idx" ON "forapp_deposits" USING btree ("created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "forapp_deposits_amount_status_idx" ON "forapp_deposits" USING btree ("amount_rial", "status");
