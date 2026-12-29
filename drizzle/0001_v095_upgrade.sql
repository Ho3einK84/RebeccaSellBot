CREATE TABLE "job_leases" (
	"job_name" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"acquired_at" timestamp DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchase_gift_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"gift_id" text NOT NULL,
	"purchase_intent_id" text NOT NULL,
	"telegram_id" bigint NOT NULL,
	"reward_type" text NOT NULL,
	"reward_value" bigint NOT NULL,
	"generated_promo_code" text,
	"wallet_transaction_id" text,
	"status" text DEFAULT 'granted' NOT NULL,
	"clawed_back_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_gift_grants_status_supported" CHECK ("purchase_gift_grants"."status" IN ('granted', 'clawed_back')),
	CONSTRAINT "purchase_gift_grants_reward_value_safe" CHECK ("purchase_gift_grants"."reward_value" > 0 AND "purchase_gift_grants"."reward_value" <= 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "purchase_gifts" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"trigger_type" text NOT NULL,
	"target_id" text,
	"min_early_days" integer,
	"reward_type" text NOT NULL,
	"reward_value" bigint NOT NULL,
	"promo_discount_type" text,
	"promo_valid_days" integer,
	"max_uses_per_user" integer,
	"starts_at" timestamp,
	"expires_at" timestamp,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_gifts_title_nonempty" CHECK (length(btrim("purchase_gifts"."title")) BETWEEN 1 AND 120),
	CONSTRAINT "purchase_gifts_trigger_supported" CHECK ("purchase_gifts"."trigger_type" IN ('first_purchase', 'package', 'category', 'early_renewal')),
	CONSTRAINT "purchase_gifts_reward_supported" CHECK ("purchase_gifts"."reward_type" IN ('extra_gb', 'extra_days', 'wallet_credit', 'promo_code')),
	CONSTRAINT "purchase_gifts_reward_value_safe" CHECK ("purchase_gifts"."reward_value" > 0 AND "purchase_gifts"."reward_value" <= 9007199254740991),
	CONSTRAINT "purchase_gifts_min_early_days_safe" CHECK ("purchase_gifts"."min_early_days" IS NULL OR ("purchase_gifts"."min_early_days" >= 1 AND "purchase_gifts"."min_early_days" <= 365)),
	CONSTRAINT "purchase_gifts_promo_discount_type_safe" CHECK ("purchase_gifts"."promo_discount_type" IS NULL OR "purchase_gifts"."promo_discount_type" IN ('discount_percent', 'discount_fixed')),
	CONSTRAINT "purchase_gifts_promo_valid_days_safe" CHECK ("purchase_gifts"."promo_valid_days" IS NULL OR ("purchase_gifts"."promo_valid_days" >= 1 AND "purchase_gifts"."promo_valid_days" <= 365)),
	CONSTRAINT "purchase_gifts_max_uses_safe" CHECK ("purchase_gifts"."max_uses_per_user" IS NULL OR "purchase_gifts"."max_uses_per_user" >= 1)
);
--> statement-breakpoint
CREATE TABLE "rebecca_webhook_dedupe" (
	"dedupe_key" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "referral_fraud_flags" (
	"id" text PRIMARY KEY NOT NULL,
	"referrer_telegram_id" bigint NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"evidence_json" text,
	"held_intent_id" text,
	"held_buyer_telegram_id" bigint,
	"held_amount" bigint DEFAULT 0 NOT NULL,
	"reviewed_by" bigint,
	"reviewed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "referral_fraud_flags_reason_supported" CHECK ("referral_fraud_flags"."reason" IN ('burst_signups', 'idle_referrals')),
	CONSTRAINT "referral_fraud_flags_status_supported" CHECK ("referral_fraud_flags"."status" IN ('open', 'approved', 'rejected')),
	CONSTRAINT "referral_fraud_flags_held_amount_safe" CHECK ("referral_fraud_flags"."held_amount" >= 0 AND "referral_fraud_flags"."held_amount" <= 9007199254740991)
);
--> statement-breakpoint
ALTER TABLE "inventory_reservations" DROP CONSTRAINT IF EXISTS "inventory_reservations_operation_supported";--> statement-breakpoint
ALTER TABLE "purchase_checkouts" DROP CONSTRAINT IF EXISTS "purchase_checkouts_kind_supported";--> statement-breakpoint
ALTER TABLE "purchase_checkouts" DROP CONSTRAINT IF EXISTS "purchase_checkouts_gb_positive";--> statement-breakpoint
ALTER TABLE "purchase_checkouts" DROP CONSTRAINT IF EXISTS "purchase_checkouts_days_positive";--> statement-breakpoint
ALTER TABLE "purchase_intents" DROP CONSTRAINT IF EXISTS "purchase_intents_type_supported";--> statement-breakpoint
ALTER TABLE "purchase_intents" DROP CONSTRAINT IF EXISTS "purchase_intents_gb_amount_positive";--> statement-breakpoint
ALTER TABLE "purchase_intents" DROP CONSTRAINT IF EXISTS "purchase_intents_duration_days_positive";--> statement-breakpoint
ALTER TABLE "wallet_transactions" DROP CONSTRAINT IF EXISTS "wallet_transactions_type_supported";--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD COLUMN "duration_hours" integer;--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD COLUMN "use_next_plan" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN "package_id" text;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN "duration_hours" integer;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN "use_next_plan" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN "previous_next_plans_count" integer;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN "expected_next_plans_count" integer;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN "previous_on_hold_expire_duration" bigint;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN "expected_on_hold_expire_duration" bigint;--> statement-breakpoint
ALTER TABLE "trial_claims" ADD COLUMN "remote_user_id" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "card_payment_policy" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "referral_rewards_suspended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_gift_grants" ADD CONSTRAINT "purchase_gift_grants_gift_id_purchase_gifts_id_fk" FOREIGN KEY ("gift_id") REFERENCES "public"."purchase_gifts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_gift_grants" ADD CONSTRAINT "purchase_gift_grants_purchase_intent_id_purchase_intents_id_fk" FOREIGN KEY ("purchase_intent_id") REFERENCES "public"."purchase_intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_gift_grants" ADD CONSTRAINT "purchase_gift_grants_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referral_fraud_flags" ADD CONSTRAINT "referral_fraud_flags_referrer_telegram_id_users_telegram_id_fk" FOREIGN KEY ("referrer_telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_leases_expires_idx" ON "job_leases" USING btree ("lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_gift_grants_gift_intent_unique" ON "purchase_gift_grants" USING btree ("gift_id","purchase_intent_id");--> statement-breakpoint
CREATE INDEX "purchase_gift_grants_intent_idx" ON "purchase_gift_grants" USING btree ("purchase_intent_id");--> statement-breakpoint
CREATE INDEX "purchase_gift_grants_user_gift_idx" ON "purchase_gift_grants" USING btree ("telegram_id","gift_id");--> statement-breakpoint
CREATE INDEX "purchase_gifts_active_trigger_idx" ON "purchase_gifts" USING btree ("active","trigger_type");--> statement-breakpoint
CREATE INDEX "rebecca_webhook_dedupe_expires_idx" ON "rebecca_webhook_dedupe" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "referral_fraud_flags_referrer_status_idx" ON "referral_fraud_flags" USING btree ("referrer_telegram_id","status");--> statement-breakpoint
CREATE INDEX "referral_fraud_flags_status_created_idx" ON "referral_fraud_flags" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "referral_fraud_flags_held_intent_unique" ON "referral_fraud_flags" USING btree ("held_intent_id") WHERE "referral_fraud_flags"."held_intent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_logs_actor_created_idx" ON "audit_logs" USING btree ("actor_telegram_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_action_created_idx" ON "audit_logs" USING btree ("action","created_at");--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_operation_supported" CHECK ("inventory_reservations"."operation_type" IN ('new_config', 'renew_config', 'extra_gb', 'extra_days', 'trial'));--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD CONSTRAINT "purchase_checkouts_duration_hours_safe" CHECK ("purchase_checkouts"."duration_hours" IS NULL OR ("purchase_checkouts"."duration_hours" >= 1 AND "purchase_checkouts"."duration_hours" <= 87600));--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD CONSTRAINT "purchase_checkouts_kind_supported" CHECK ("purchase_checkouts"."kind" IN ('new_config', 'renew_config', 'extra_gb', 'extra_days'));--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD CONSTRAINT "purchase_checkouts_gb_positive" CHECK ("purchase_checkouts"."gb_amount" >= 0);--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD CONSTRAINT "purchase_checkouts_days_positive" CHECK ("purchase_checkouts"."duration_days" >= 0);--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_duration_hours_safe" CHECK ("purchase_intents"."duration_hours" IS NULL OR ("purchase_intents"."duration_hours" >= 1 AND "purchase_intents"."duration_hours" <= 87600));--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_previous_next_plans_safe" CHECK ("purchase_intents"."previous_next_plans_count" IS NULL OR "purchase_intents"."previous_next_plans_count" >= 0);--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_expected_next_plans_safe" CHECK ("purchase_intents"."expected_next_plans_count" IS NULL OR "purchase_intents"."expected_next_plans_count" >= 0);--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_previous_on_hold_expire_duration_safe" CHECK ("purchase_intents"."previous_on_hold_expire_duration" IS NULL OR "purchase_intents"."previous_on_hold_expire_duration" BETWEEN 0 AND 9007199254740991);--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_expected_on_hold_expire_duration_safe" CHECK ("purchase_intents"."expected_on_hold_expire_duration" IS NULL OR "purchase_intents"."expected_on_hold_expire_duration" BETWEEN 0 AND 9007199254740991);--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_type_supported" CHECK ("purchase_intents"."type" IN ('new_config', 'renew_config', 'extra_gb', 'extra_days'));--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_gb_amount_positive" CHECK ("purchase_intents"."gb_amount" IS NULL OR "purchase_intents"."gb_amount" >= 0);--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_duration_days_positive" CHECK ("purchase_intents"."duration_days" IS NULL OR "purchase_intents"."duration_days" >= 0);--> statement-breakpoint
ALTER TABLE "trial_claims" ADD CONSTRAINT "trial_claims_remote_user_id_safe" CHECK ("trial_claims"."remote_user_id" IS NULL OR ("trial_claims"."remote_user_id" > 0 AND "trial_claims"."remote_user_id" <= 9007199254740991));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_card_payment_policy_supported" CHECK ("users"."card_payment_policy" IS NULL OR "users"."card_payment_policy" IN ('allow', 'block'));--> statement-breakpoint
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_type_supported" CHECK ("wallet_transactions"."type" IN ('topup', 'topup_void', 'purchase', 'refund', 'admin_adjustment', 'promo', 'referral_bonus', 'cashback', 'trial', 'transfer_sent', 'transfer_received', 'lucky_wheel', 'purchase_gift', 'purchase_gift_clawback'));