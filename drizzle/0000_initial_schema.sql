CREATE TABLE "analytics_daily_events" (
	"event_date" text NOT NULL,
	"event_type" text NOT NULL,
	"dimension" text DEFAULT 'all' NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_daily_events_event_date_event_type_dimension_pk" PRIMARY KEY("event_date","event_type","dimension"),
	CONSTRAINT "analytics_daily_events_count_nonnegative" CHECK ("analytics_daily_events"."count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_telegram_id" bigint,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"target_telegram_id" bigint,
	"metadata" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bot_admins" (
	"telegram_id" bigint PRIMARY KEY NOT NULL,
	"added_by" bigint,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "bot_admins_telegram_id_safe" CHECK ("bot_admins"."telegram_id" > 0 AND "bot_admins"."telegram_id" <= 9007199254740991),
	CONSTRAINT "bot_admins_added_by_safe" CHECK ("bot_admins"."added_by" IS NULL OR ("bot_admins"."added_by" > 0 AND "bot_admins"."added_by" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "broadcast_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_telegram_id" bigint NOT NULL,
	"audience" text NOT NULL,
	"group_id" text,
	"panel_id" text,
	"locale_filter" text,
	"parse_mode" text DEFAULT 'HTML' NOT NULL,
	"media_type" text DEFAULT 'none' NOT NULL,
	"media_file_id" text,
	"buttons_json" text,
	"disable_notification" boolean DEFAULT false NOT NULL,
	"pin_message" boolean DEFAULT false NOT NULL,
	"scheduled_at" timestamp,
	"message" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"recipient_count" integer DEFAULT 0 NOT NULL,
	"sent_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"completed_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "broadcast_jobs_actor_safe" CHECK ("broadcast_jobs"."actor_telegram_id" > 0 AND "broadcast_jobs"."actor_telegram_id" <= 9007199254740991),
	CONSTRAINT "broadcast_jobs_audience_supported" CHECK ("broadcast_jobs"."audience" IN ('all', 'active_subscription', 'no_subscription', 'no_purchase_30d', 'no_active_subscription', 'expiring_soon', 'trial_unconverted', 'has_balance')),
	CONSTRAINT "broadcast_jobs_parse_mode_supported" CHECK ("broadcast_jobs"."parse_mode" IN ('HTML', 'Markdown', 'plain')),
	CONSTRAINT "broadcast_jobs_media_type_supported" CHECK ("broadcast_jobs"."media_type" IN ('none', 'photo', 'video')),
	CONSTRAINT "broadcast_jobs_locale_filter_supported" CHECK ("broadcast_jobs"."locale_filter" IS NULL OR "broadcast_jobs"."locale_filter" IN ('fa', 'en')),
	CONSTRAINT "broadcast_jobs_status_supported" CHECK ("broadcast_jobs"."status" IN ('queued', 'running', 'cancel_requested', 'cancelled', 'completed')),
	CONSTRAINT "broadcast_jobs_counts_safe" CHECK ("broadcast_jobs"."recipient_count" >= 0 AND "broadcast_jobs"."sent_count" >= 0 AND "broadcast_jobs"."failed_count" >= 0 AND "broadcast_jobs"."sent_count" + "broadcast_jobs"."failed_count" <= "broadcast_jobs"."recipient_count")
);
--> statement-breakpoint
CREATE TABLE "broadcast_recipients" (
	"job_id" uuid NOT NULL,
	"telegram_id" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"claimed_at" timestamp,
	"sent_at" timestamp,
	"last_error" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "broadcast_recipients_job_id_telegram_id_pk" PRIMARY KEY("job_id","telegram_id"),
	CONSTRAINT "broadcast_recipients_status_supported" CHECK ("broadcast_recipients"."status" IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
	CONSTRAINT "broadcast_recipients_attempts_safe" CHECK ("broadcast_recipients"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "bulk_gift_items" (
	"job_id" uuid NOT NULL,
	"config_id" text NOT NULL,
	"telegram_id" bigint NOT NULL,
	"panel_id" text NOT NULL,
	"service_id" integer NOT NULL,
	"config_username" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"claimed_at" timestamp,
	"applied_at" timestamp,
	"notified_at" timestamp,
	"previous_data_limit" bigint,
	"new_data_limit" bigint,
	"previous_expire" bigint,
	"new_expire" bigint,
	"previous_on_hold_duration" bigint,
	"new_on_hold_duration" bigint,
	"last_error" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "bulk_gift_items_job_id_config_id_pk" PRIMARY KEY("job_id","config_id"),
	CONSTRAINT "bulk_gift_items_status_supported" CHECK ("bulk_gift_items"."status" IN ('pending', 'processing', 'applied', 'failed', 'skipped', 'cancelled')),
	CONSTRAINT "bulk_gift_items_attempts_safe" CHECK ("bulk_gift_items"."attempts" >= 0),
	CONSTRAINT "bulk_gift_items_service_id_positive" CHECK ("bulk_gift_items"."service_id" > 0 AND "bulk_gift_items"."service_id" <= 2147483647)
);
--> statement-breakpoint
CREATE TABLE "bulk_gift_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_telegram_id" bigint NOT NULL,
	"gift_gb" integer DEFAULT 0 NOT NULL,
	"gift_days" integer DEFAULT 0 NOT NULL,
	"target_statuses" text NOT NULL,
	"panel_id" text,
	"service_id" integer,
	"notify_message" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"total_count" integer DEFAULT 0 NOT NULL,
	"applied_count" integer DEFAULT 0 NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"completed_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "bulk_gift_jobs_actor_safe" CHECK ("bulk_gift_jobs"."actor_telegram_id" > 0 AND "bulk_gift_jobs"."actor_telegram_id" <= 9007199254740991),
	CONSTRAINT "bulk_gift_jobs_gift_positive" CHECK ("bulk_gift_jobs"."gift_gb" >= 0 AND "bulk_gift_jobs"."gift_days" >= 0 AND ("bulk_gift_jobs"."gift_gb" > 0 OR "bulk_gift_jobs"."gift_days" > 0) AND "bulk_gift_jobs"."gift_gb" <= 10000 AND "bulk_gift_jobs"."gift_days" <= 3650),
	CONSTRAINT "bulk_gift_jobs_service_id_safe" CHECK ("bulk_gift_jobs"."service_id" IS NULL OR ("bulk_gift_jobs"."service_id" > 0 AND "bulk_gift_jobs"."service_id" <= 2147483647)),
	CONSTRAINT "bulk_gift_jobs_status_supported" CHECK ("bulk_gift_jobs"."status" IN ('queued', 'running', 'cancel_requested', 'cancelled', 'completed')),
	CONSTRAINT "bulk_gift_jobs_counts_safe" CHECK ("bulk_gift_jobs"."total_count" >= 0 AND "bulk_gift_jobs"."applied_count" >= 0 AND "bulk_gift_jobs"."failed_count" >= 0 AND "bulk_gift_jobs"."skipped_count" >= 0 AND "bulk_gift_jobs"."applied_count" + "bulk_gift_jobs"."failed_count" + "bulk_gift_jobs"."skipped_count" <= "bulk_gift_jobs"."total_count")
);
--> statement-breakpoint
CREATE TABLE "catalog_discounts" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"scope" text NOT NULL,
	"target_id" text,
	"discount_type" text NOT NULL,
	"value" integer NOT NULL,
	"max_discount_amount" bigint,
	"starts_at" timestamp NOT NULL,
	"expires_at" timestamp,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_discounts_scope_supported" CHECK ("catalog_discounts"."scope" IN ('all', 'category', 'package')),
	CONSTRAINT "catalog_discounts_type_supported" CHECK ("catalog_discounts"."discount_type" IN ('percent', 'fixed')),
	CONSTRAINT "catalog_discounts_value_positive" CHECK ("catalog_discounts"."value" > 0),
	CONSTRAINT "catalog_discounts_percent_range" CHECK ("catalog_discounts"."discount_type" <> 'percent' OR "catalog_discounts"."value" <= 100),
	CONSTRAINT "catalog_discounts_max_discount_safe" CHECK ("catalog_discounts"."max_discount_amount" IS NULL OR ("catalog_discounts"."max_discount_amount" > 0 AND "catalog_discounts"."max_discount_amount" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "channel_posts" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"actor_telegram_id" bigint NOT NULL,
	"title" text,
	"parse_mode" text DEFAULT 'HTML' NOT NULL,
	"text" text NOT NULL,
	"media_type" text DEFAULT 'none' NOT NULL,
	"media_file_id" text,
	"buttons_json" text,
	"disable_notification" boolean DEFAULT false NOT NULL,
	"pin_message" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"scheduled_at" timestamp,
	"published_at" timestamp,
	"telegram_message_id" integer,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "channel_posts_actor_safe" CHECK ("channel_posts"."actor_telegram_id" > 0 AND "channel_posts"."actor_telegram_id" <= 9007199254740991),
	CONSTRAINT "channel_posts_parse_mode_supported" CHECK ("channel_posts"."parse_mode" IN ('HTML', 'Markdown', 'plain')),
	CONSTRAINT "channel_posts_media_type_supported" CHECK ("channel_posts"."media_type" IN ('none', 'photo', 'video')),
	CONSTRAINT "channel_posts_status_supported" CHECK ("channel_posts"."status" IN ('draft', 'scheduled', 'publishing', 'published', 'failed', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "code_redemptions" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"telegram_id" bigint NOT NULL,
	"purchase_intent_id" text,
	"status" text DEFAULT 'completed' NOT NULL,
	"redeemed_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "code_redemptions_status_supported" CHECK ("code_redemptions"."status" IN ('pending', 'completed'))
);
--> statement-breakpoint
CREATE TABLE "config_counters" (
	"mode" text PRIMARY KEY NOT NULL,
	"current_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "config_counters_nonnegative" CHECK ("config_counters"."current_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "config_mutation_leases" (
	"lock_key" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"acquired_at" timestamp DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_reconciliation_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"panel_id" text DEFAULT 'legacy' NOT NULL,
	"config_username" text NOT NULL,
	"local_config_id" text,
	"local_owner_telegram_id" bigint,
	"remote_created_at" text,
	"remote_user_id" bigint,
	"status" text DEFAULT 'open' NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL,
	"resolved_at" timestamp,
	CONSTRAINT "config_reconciliation_issue_kind_supported" CHECK ("config_reconciliation_issues"."kind" IN ('local_missing_remote', 'remote_unbound')),
	CONSTRAINT "config_reconciliation_issue_status_supported" CHECK ("config_reconciliation_issues"."status" IN ('open', 'ignored', 'resolved')),
	CONSTRAINT "config_reconciliation_issues_remote_user_id_safe" CHECK ("config_reconciliation_issues"."remote_user_id" IS NULL OR ("config_reconciliation_issues"."remote_user_id" > 0 AND "config_reconciliation_issues"."remote_user_id" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "forapp_deposits" (
	"id" text PRIMARY KEY NOT NULL,
	"idempotency_key" text NOT NULL,
	"forapp_message_id" text,
	"amount_rial" bigint NOT NULL,
	"amount_toman" bigint,
	"unit" text DEFAULT 'rial' NOT NULL,
	"is_deposit" boolean,
	"bank" text,
	"sender" text,
	"code" text,
	"raw_body" text,
	"device" text,
	"received_at" timestamp,
	"status" text DEFAULT 'unmatched' NOT NULL,
	"matched_order_id" text,
	"matched_telegram_id" bigint,
	"matched_by_admin_id" bigint,
	"wallet_transaction_id" text,
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "forapp_deposits_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "forapp_deposits_status_supported" CHECK ("forapp_deposits"."status" IN ('matched', 'unmatched', 'ignored', 'manual_matched', 'dismissed')),
	CONSTRAINT "forapp_deposits_amount_rial_safe" CHECK ("forapp_deposits"."amount_rial" >= 0 AND "forapp_deposits"."amount_rial" <= 9007199254740991),
	CONSTRAINT "forapp_deposits_amount_toman_safe" CHECK ("forapp_deposits"."amount_toman" IS NULL OR ("forapp_deposits"."amount_toman" >= 0 AND "forapp_deposits"."amount_toman" <= 9007199254740991)),
	CONSTRAINT "forapp_deposits_matched_admin_safe" CHECK ("forapp_deposits"."matched_by_admin_id" IS NULL OR ("forapp_deposits"."matched_by_admin_id" > 0 AND "forapp_deposits"."matched_by_admin_id" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "grammy_sessions" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory_reservations" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"reference_id" text NOT NULL,
	"telegram_id" bigint NOT NULL,
	"operation_type" text NOT NULL,
	"panel_id" text NOT NULL,
	"service_id" integer NOT NULL,
	"package_id" text,
	"creation_reserved" boolean DEFAULT false NOT NULL,
	"panel_stock_consumed" boolean DEFAULT false NOT NULL,
	"service_stock_consumed" boolean DEFAULT false NOT NULL,
	"package_reserved" boolean DEFAULT false NOT NULL,
	"package_stock_consumed" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_reservations_reference_id_unique" UNIQUE("reference_id"),
	CONSTRAINT "inventory_reservations_kind_supported" CHECK ("inventory_reservations"."kind" IN ('purchase', 'trial')),
	CONSTRAINT "inventory_reservations_operation_supported" CHECK ("inventory_reservations"."operation_type" IN ('new_config', 'renew_config', 'trial')),
	CONSTRAINT "inventory_reservations_status_supported" CHECK ("inventory_reservations"."status" IN ('reserved', 'committed', 'released', 'refunded')),
	CONSTRAINT "inventory_reservations_service_id_positive" CHECK ("inventory_reservations"."service_id" > 0 AND "inventory_reservations"."service_id" <= 2147483647)
);
--> statement-breakpoint
CREATE TABLE "lucky_wheel_spins" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_id" bigint NOT NULL,
	"amount" bigint NOT NULL,
	"effective_luck_percent" integer NOT NULL,
	"spin_number" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lucky_wheel_spins_amount_safe" CHECK ("lucky_wheel_spins"."amount" >= 0),
	CONSTRAINT "lucky_wheel_spins_spin_number_safe" CHECK ("lucky_wheel_spins"."spin_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "managed_channels" (
	"id" text PRIMARY KEY NOT NULL,
	"chat_id" text NOT NULL,
	"title" text NOT NULL,
	"username" text,
	"invite_link" text,
	"can_post" boolean DEFAULT false NOT NULL,
	"last_checked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "managed_channels_chat_id_unique" UNIQUE("chat_id"),
	CONSTRAINT "managed_channels_chat_id_nonempty" CHECK (length(btrim("managed_channels"."chat_id")) BETWEEN 1 AND 128),
	CONSTRAINT "managed_channels_title_nonempty" CHECK (length(btrim("managed_channels"."title")) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"telegram_id" bigint NOT NULL,
	"panel_id" text DEFAULT 'legacy' NOT NULL,
	"config_username" text NOT NULL,
	"notification_type" text NOT NULL,
	"condition_active" boolean DEFAULT false NOT NULL,
	"last_sent_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "notification_deliveries_telegram_id_panel_id_config_username_notification_type_pk" PRIMARY KEY("telegram_id","panel_id","config_username","notification_type"),
	CONSTRAINT "notification_deliveries_type_supported" CHECK ("notification_deliveries"."notification_type" IN ('low_traffic', 'near_expiry', 'auto_renew_low_balance', 'auto_renew_package_missing', 'first_use_nudge', 'expired_cleanup_warn_first', 'expired_cleanup_warn_last'))
);
--> statement-breakpoint
CREATE TABLE "package_categories" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"display_order" integer DEFAULT 0 NOT NULL,
	"icon" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "package_categories_id_safe" CHECK (length(btrim("package_categories"."id")) BETWEEN 1 AND 64),
	CONSTRAINT "package_categories_name_safe" CHECK (length(btrim("package_categories"."name")) BETWEEN 1 AND 100),
	CONSTRAINT "package_categories_display_order_safe" CHECK ("package_categories"."display_order" >= 0)
);
--> statement-breakpoint
CREATE TABLE "package_inventory" (
	"package_id" text PRIMARY KEY NOT NULL,
	"stock_remaining" integer,
	"reserved_count" integer DEFAULT 0 NOT NULL,
	"sold_count" integer DEFAULT 0 NOT NULL,
	"max_purchases_per_user" integer,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "package_inventory_id_safe" CHECK (length(btrim("package_inventory"."package_id")) BETWEEN 1 AND 80),
	CONSTRAINT "package_inventory_stock_remaining_safe" CHECK ("package_inventory"."stock_remaining" IS NULL OR "package_inventory"."stock_remaining" >= 0),
	CONSTRAINT "package_inventory_reserved_count_nonnegative" CHECK ("package_inventory"."reserved_count" >= 0),
	CONSTRAINT "package_inventory_sold_count_nonnegative" CHECK ("package_inventory"."sold_count" >= 0),
	CONSTRAINT "package_inventory_max_per_user_positive" CHECK ("package_inventory"."max_purchases_per_user" IS NULL OR "package_inventory"."max_purchases_per_user" >= 1)
);
--> statement-breakpoint
CREATE TABLE "payment_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_id" bigint NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_amount" bigint NOT NULL,
	"payable_amount" bigint NOT NULL,
	"payable_amount_rial" bigint,
	"credited_amount" bigint,
	"cashback_amount" bigint DEFAULT 0 NOT NULL,
	"card_id" text,
	"card_number" text,
	"card_holder" text,
	"bank_name" text,
	"external_id" text,
	"external_payment_id" text,
	"payment_url" text,
	"fiat_amount_usd" text,
	"exchange_rate_toman_per_usd" bigint,
	"pay_currency" text,
	"pay_amount" text,
	"actually_paid" text,
	"provider_status" text,
	"wallet_transaction_id" text,
	"metadata" text,
	"expires_at" timestamp NOT NULL,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "payment_orders_provider_supported" CHECK ("payment_orders"."provider" IN ('forapp_card', 'nowpayments')),
	CONSTRAINT "payment_orders_status_supported" CHECK ("payment_orders"."status" IN ('pending', 'confirming', 'partially_paid', 'completed', 'expired', 'failed', 'cancelled')),
	CONSTRAINT "payment_orders_requested_amount_safe" CHECK ("payment_orders"."requested_amount" > 0 AND "payment_orders"."requested_amount" <= 9007199254740991),
	CONSTRAINT "payment_orders_payable_amount_safe" CHECK ("payment_orders"."payable_amount" > 0 AND "payment_orders"."payable_amount" <= 9007199254740991),
	CONSTRAINT "payment_orders_payable_rial_safe" CHECK ("payment_orders"."payable_amount_rial" IS NULL OR ("payment_orders"."payable_amount_rial" > 0 AND "payment_orders"."payable_amount_rial" <= 9007199254740991)),
	CONSTRAINT "payment_orders_credited_amount_safe" CHECK ("payment_orders"."credited_amount" IS NULL OR ("payment_orders"."credited_amount" >= 0 AND "payment_orders"."credited_amount" <= 9007199254740991)),
	CONSTRAINT "payment_orders_cashback_amount_safe" CHECK ("payment_orders"."cashback_amount" >= 0 AND "payment_orders"."cashback_amount" <= 9007199254740991),
	CONSTRAINT "payment_orders_exchange_rate_safe" CHECK ("payment_orders"."exchange_rate_toman_per_usd" IS NULL OR ("payment_orders"."exchange_rate_toman_per_usd" > 0 AND "payment_orders"."exchange_rate_toman_per_usd" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "pending_username_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"username_lower" text NOT NULL,
	"initial_balance" bigint DEFAULT 0 NOT NULL,
	"group_id" text,
	"group_duration_days" integer,
	"assigned_config_panel_id" text,
	"assigned_config_username" text,
	"note" text,
	"created_by" bigint NOT NULL,
	"claimed_by_telegram_id" bigint,
	"claimed_at" timestamp,
	"expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "pending_username_grants_username_safe" CHECK (length(btrim("pending_username_grants"."username_lower")) BETWEEN 3 AND 64),
	CONSTRAINT "pending_username_grants_balance_safe" CHECK ("pending_username_grants"."initial_balance" >= 0 AND "pending_username_grants"."initial_balance" <= 9007199254740991),
	CONSTRAINT "pending_username_grants_group_days_safe" CHECK ("pending_username_grants"."group_duration_days" IS NULL OR ("pending_username_grants"."group_duration_days" >= 1 AND "pending_username_grants"."group_duration_days" <= 3650)),
	CONSTRAINT "pending_username_grants_creator_safe" CHECK ("pending_username_grants"."created_by" > 0 AND "pending_username_grants"."created_by" <= 9007199254740991),
	CONSTRAINT "pending_username_grants_config_pair_consistent" CHECK (("pending_username_grants"."assigned_config_panel_id" IS NULL AND "pending_username_grants"."assigned_config_username" IS NULL) OR ("pending_username_grants"."assigned_config_panel_id" IS NOT NULL AND "pending_username_grants"."assigned_config_username" IS NOT NULL AND length(btrim("pending_username_grants"."assigned_config_username")) > 0))
);
--> statement-breakpoint
CREATE TABLE "promo_codes" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"code" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"value" integer NOT NULL,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"max_uses_per_user" integer DEFAULT 1 NOT NULL,
	"current_uses" integer DEFAULT 0 NOT NULL,
	"min_purchase_amount" bigint DEFAULT 0 NOT NULL,
	"max_discount_amount" bigint,
	"first_purchase_only" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "promo_codes_id_unique" UNIQUE("id"),
	CONSTRAINT "promo_codes_type_supported" CHECK ("promo_codes"."type" IN ('discount_percent', 'discount_fixed', 'gift_credit', 'gift_gb')),
	CONSTRAINT "promo_codes_value_positive" CHECK ("promo_codes"."value" > 0),
	CONSTRAINT "promo_codes_percent_range" CHECK ("promo_codes"."type" <> 'discount_percent' OR "promo_codes"."value" BETWEEN 1 AND 100),
	CONSTRAINT "promo_codes_max_uses_positive" CHECK ("promo_codes"."max_uses" > 0),
	CONSTRAINT "promo_codes_max_uses_per_user_positive" CHECK ("promo_codes"."max_uses_per_user" > 0),
	CONSTRAINT "promo_codes_current_uses_valid" CHECK ("promo_codes"."current_uses" >= 0 AND "promo_codes"."current_uses" <= "promo_codes"."max_uses"),
	CONSTRAINT "promo_codes_min_purchase_safe" CHECK ("promo_codes"."min_purchase_amount" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "promo_codes_max_discount_safe" CHECK ("promo_codes"."max_discount_amount" IS NULL OR ("promo_codes"."max_discount_amount" > 0 AND "promo_codes"."max_discount_amount" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "purchase_checkouts" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"config_id" text,
	"package_id" text NOT NULL,
	"package_name" text NOT NULL,
	"panel_id" text NOT NULL,
	"service_id" integer NOT NULL,
	"amount" bigint NOT NULL,
	"quoted_amount" bigint NOT NULL,
	"gb_amount" integer NOT NULL,
	"duration_days" integer NOT NULL,
	"promo_code" text,
	"requested_username" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"claimed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_checkouts_kind_supported" CHECK ("purchase_checkouts"."kind" IN ('new_config', 'renew_config')),
	CONSTRAINT "purchase_checkouts_status_supported" CHECK ("purchase_checkouts"."status" IN ('pending', 'processing', 'completed', 'failed', 'expired')),
	CONSTRAINT "purchase_checkouts_amount_safe" CHECK ("purchase_checkouts"."amount" >= 0 AND "purchase_checkouts"."amount" <= 9007199254740991),
	CONSTRAINT "purchase_checkouts_quoted_amount_safe" CHECK ("purchase_checkouts"."quoted_amount" >= 0 AND "purchase_checkouts"."quoted_amount" <= "purchase_checkouts"."amount"),
	CONSTRAINT "purchase_checkouts_gb_positive" CHECK ("purchase_checkouts"."gb_amount" > 0),
	CONSTRAINT "purchase_checkouts_days_positive" CHECK ("purchase_checkouts"."duration_days" > 0),
	CONSTRAINT "purchase_checkouts_service_positive" CHECK ("purchase_checkouts"."service_id" > 0 AND "purchase_checkouts"."service_id" <= 2147483647)
);
--> statement-breakpoint
CREATE TABLE "purchase_intents" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_id" bigint NOT NULL,
	"panel_id" text DEFAULT 'legacy' NOT NULL,
	"service_id" integer DEFAULT 1 NOT NULL,
	"checkout_id" text,
	"amount" bigint NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"config_username" text,
	"remote_user_id" bigint,
	"package_name" text,
	"gb_amount" integer,
	"duration_days" integer,
	"previous_data_limit" bigint,
	"previous_expire" bigint,
	"previous_status" text,
	"previous_used_traffic" bigint,
	"reset_dispatched_at" timestamp,
	"expected_data_limit" bigint,
	"expected_expire" bigint,
	"expected_status" text,
	"error_message" text,
	"bonuses_processed_at" timestamp,
	"cashback_percent" integer,
	"cashback_amount" bigint,
	"referrer_telegram_id" bigint,
	"referral_bonus_amount" bigint,
	"credit_limit" bigint DEFAULT 0 NOT NULL,
	"refunded_at" timestamp,
	"operation_started_at" timestamp,
	"lease_expires_at" timestamp,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp,
	"bonus_retry_count" integer DEFAULT 0 NOT NULL,
	"bonus_next_retry_at" timestamp,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_intents_amount_positive_safe_integer" CHECK ("purchase_intents"."amount" >= 0 AND "purchase_intents"."amount" <= 9007199254740991),
	CONSTRAINT "purchase_intents_type_supported" CHECK ("purchase_intents"."type" IN ('new_config', 'renew_config')),
	CONSTRAINT "purchase_intents_status_supported" CHECK ("purchase_intents"."status" IN ('pending', 'reconciliation_required', 'needs_manual_review', 'completed', 'failed', 'refunded')),
	CONSTRAINT "purchase_intents_retry_count_nonnegative" CHECK ("purchase_intents"."retry_count" >= 0),
	CONSTRAINT "purchase_intents_bonus_retry_count_nonnegative" CHECK ("purchase_intents"."bonus_retry_count" >= 0),
	CONSTRAINT "purchase_intents_gb_amount_positive" CHECK ("purchase_intents"."gb_amount" IS NULL OR "purchase_intents"."gb_amount" > 0),
	CONSTRAINT "purchase_intents_duration_days_positive" CHECK ("purchase_intents"."duration_days" IS NULL OR "purchase_intents"."duration_days" > 0),
	CONSTRAINT "purchase_intents_service_id_positive" CHECK ("purchase_intents"."service_id" > 0 AND "purchase_intents"."service_id" <= 2147483647),
	CONSTRAINT "purchase_intents_previous_data_limit_safe" CHECK ("purchase_intents"."previous_data_limit" IS NULL OR "purchase_intents"."previous_data_limit" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "purchase_intents_previous_used_traffic_safe" CHECK ("purchase_intents"."previous_used_traffic" IS NULL OR "purchase_intents"."previous_used_traffic" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "purchase_intents_expected_data_limit_safe" CHECK ("purchase_intents"."expected_data_limit" IS NULL OR "purchase_intents"."expected_data_limit" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "purchase_intents_previous_expire_safe" CHECK ("purchase_intents"."previous_expire" IS NULL OR "purchase_intents"."previous_expire" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "purchase_intents_expected_expire_safe" CHECK ("purchase_intents"."expected_expire" IS NULL OR "purchase_intents"."expected_expire" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "purchase_intents_previous_status_supported" CHECK ("purchase_intents"."previous_status" IS NULL OR "purchase_intents"."previous_status" IN ('active', 'disabled', 'on_hold', 'limited', 'expired')),
	CONSTRAINT "purchase_intents_expected_status_supported" CHECK ("purchase_intents"."expected_status" IS NULL OR "purchase_intents"."expected_status" IN ('active', 'disabled', 'on_hold', 'limited', 'expired')),
	CONSTRAINT "purchase_intents_cashback_percent_safe" CHECK ("purchase_intents"."cashback_percent" IS NULL OR ("purchase_intents"."cashback_percent" >= 0 AND "purchase_intents"."cashback_percent" <= 100)),
	CONSTRAINT "purchase_intents_cashback_amount_safe" CHECK ("purchase_intents"."cashback_amount" IS NULL OR ("purchase_intents"."cashback_amount" >= 0 AND "purchase_intents"."cashback_amount" <= 9007199254740991)),
	CONSTRAINT "purchase_intents_referrer_id_safe" CHECK ("purchase_intents"."referrer_telegram_id" IS NULL OR ("purchase_intents"."referrer_telegram_id" > 0 AND "purchase_intents"."referrer_telegram_id" <= 9007199254740991)),
	CONSTRAINT "purchase_intents_referral_bonus_amount_safe" CHECK ("purchase_intents"."referral_bonus_amount" IS NULL OR ("purchase_intents"."referral_bonus_amount" >= 0 AND "purchase_intents"."referral_bonus_amount" <= 9007199254740991)),
	CONSTRAINT "purchase_intents_credit_limit_safe" CHECK ("purchase_intents"."credit_limit" >= 0 AND "purchase_intents"."credit_limit" <= 9007199254740991),
	CONSTRAINT "purchase_intents_remote_user_id_safe" CHECK ("purchase_intents"."remote_user_id" IS NULL OR ("purchase_intents"."remote_user_id" > 0 AND "purchase_intents"."remote_user_id" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "rebecca_panel_services" (
	"panel_id" text NOT NULL,
	"service_id" integer NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"max_configs" integer,
	"stock_remaining" integer,
	"daily_create_limit" integer,
	"reserved_creations" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "rebecca_panel_services_panel_id_service_id_pk" PRIMARY KEY("panel_id","service_id"),
	CONSTRAINT "rebecca_panel_services_id_positive" CHECK ("rebecca_panel_services"."service_id" > 0 AND "rebecca_panel_services"."service_id" <= 2147483647),
	CONSTRAINT "rebecca_panel_services_name_present" CHECK (length(btrim("rebecca_panel_services"."name")) BETWEEN 1 AND 80),
	CONSTRAINT "rebecca_panel_services_max_configs_safe" CHECK ("rebecca_panel_services"."max_configs" IS NULL OR "rebecca_panel_services"."max_configs" >= 0),
	CONSTRAINT "rebecca_panel_services_stock_remaining_safe" CHECK ("rebecca_panel_services"."stock_remaining" IS NULL OR "rebecca_panel_services"."stock_remaining" >= 0),
	CONSTRAINT "rebecca_panel_services_daily_create_limit_safe" CHECK ("rebecca_panel_services"."daily_create_limit" IS NULL OR "rebecca_panel_services"."daily_create_limit" >= 0),
	CONSTRAINT "rebecca_panel_services_reserved_creations_nonnegative" CHECK ("rebecca_panel_services"."reserved_creations" >= 0)
);
--> statement-breakpoint
CREATE TABLE "rebecca_panels" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"base_url" text,
	"api_key_encrypted" text,
	"admin_username" text,
	"admin_password_encrypted" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"max_configs" integer,
	"stock_remaining" integer,
	"daily_create_limit" integer,
	"reserved_creations" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "rebecca_panels_name_present" CHECK (length(btrim("rebecca_panels"."name")) BETWEEN 1 AND 80),
	CONSTRAINT "rebecca_panels_max_configs_safe" CHECK ("rebecca_panels"."max_configs" IS NULL OR "rebecca_panels"."max_configs" >= 0),
	CONSTRAINT "rebecca_panels_stock_remaining_safe" CHECK ("rebecca_panels"."stock_remaining" IS NULL OR "rebecca_panels"."stock_remaining" >= 0),
	CONSTRAINT "rebecca_panels_daily_create_limit_safe" CHECK ("rebecca_panels"."daily_create_limit" IS NULL OR "rebecca_panels"."daily_create_limit" >= 0),
	CONSTRAINT "rebecca_panels_reserved_creations_nonnegative" CHECK ("rebecca_panels"."reserved_creations" >= 0)
);
--> statement-breakpoint
CREATE TABLE "refund_intents" (
	"id" text PRIMARY KEY NOT NULL,
	"purchase_intent_id" text NOT NULL,
	"telegram_id" bigint NOT NULL,
	"panel_id" text DEFAULT 'legacy' NOT NULL,
	"config_username" text NOT NULL,
	"gross_amount" bigint NOT NULL,
	"cashback_withheld" bigint DEFAULT 0 NOT NULL,
	"refund_amount" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_message" text,
	"operation_started_at" timestamp,
	"lease_expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "refund_intents_gross_positive" CHECK ("refund_intents"."gross_amount" >= 0 AND "refund_intents"."gross_amount" <= 9007199254740991),
	CONSTRAINT "refund_intents_cashback_safe" CHECK ("refund_intents"."cashback_withheld" >= 0 AND "refund_intents"."cashback_withheld" <= "refund_intents"."gross_amount"),
	CONSTRAINT "refund_intents_amount_safe" CHECK ("refund_intents"."refund_amount" >= 0 AND "refund_intents"."refund_amount" <= "refund_intents"."gross_amount"),
	CONSTRAINT "refund_intents_status_supported" CHECK ("refund_intents"."status" IN ('pending', 'reconciliation_required', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "scheduled_message_deletions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" bigint NOT NULL,
	"message_id" integer NOT NULL,
	"reason" text NOT NULL,
	"delete_at" timestamp NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"processed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "scheduled_message_deletions_chat_id_chk" CHECK ("scheduled_message_deletions"."chat_id" <> 0),
	CONSTRAINT "scheduled_message_deletions_message_id_chk" CHECK ("scheduled_message_deletions"."message_id" > 0),
	CONSTRAINT "scheduled_message_deletions_status_chk" CHECK ("scheduled_message_deletions"."status" IN ('pending', 'deleted', 'failed', 'cancelled')),
	CONSTRAINT "scheduled_message_deletions_attempts_chk" CHECK ("scheduled_message_deletions"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "topup_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_id" bigint NOT NULL,
	"amount" bigint NOT NULL,
	"photo_file_id" text NOT NULL,
	"media_type" text DEFAULT 'photo' NOT NULL,
	"file_unique_id" text,
	"file_sha256" text,
	"duplicate_of_receipt_id" text,
	"card_id" text,
	"card_number" text,
	"payment_order_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"reviewed_by" bigint,
	"voided_at" timestamp,
	"voided_by" bigint,
	"void_reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "topup_receipts_amount_positive_safe_integer" CHECK ("topup_receipts"."amount" > 0 AND "topup_receipts"."amount" <= 9007199254740991),
	CONSTRAINT "topup_receipts_media_type_supported" CHECK ("topup_receipts"."media_type" IN ('photo', 'document')),
	CONSTRAINT "topup_receipts_status_supported" CHECK ("topup_receipts"."status" IN ('pending', 'approved', 'rejected', 'voided')),
	CONSTRAINT "topup_receipts_reviewed_by_safe_integer" CHECK ("topup_receipts"."reviewed_by" IS NULL OR ("topup_receipts"."reviewed_by" > 0 AND "topup_receipts"."reviewed_by" <= 9007199254740991)),
	CONSTRAINT "topup_receipts_voided_by_safe_integer" CHECK ("topup_receipts"."voided_by" IS NULL OR ("topup_receipts"."voided_by" > 0 AND "topup_receipts"."voided_by" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "trial_claims" (
	"telegram_id" bigint PRIMARY KEY NOT NULL,
	"panel_id" text DEFAULT 'legacy' NOT NULL,
	"service_id" integer DEFAULT 1 NOT NULL,
	"config_username" text NOT NULL,
	"gb_amount" double precision NOT NULL,
	"duration_days" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"sub_url" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "trial_claims_gb_amount_positive" CHECK ("trial_claims"."gb_amount" > 0),
	CONSTRAINT "trial_claims_duration_days_positive" CHECK ("trial_claims"."duration_days" > 0),
	CONSTRAINT "trial_claims_service_id_positive" CHECK ("trial_claims"."service_id" > 0 AND "trial_claims"."service_id" <= 2147483647),
	CONSTRAINT "trial_claims_status_supported" CHECK ("trial_claims"."status" IN ('pending', 'compensating', 'review_required', 'completed', 'converted', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "user_configs" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_id" bigint NOT NULL,
	"panel_id" text DEFAULT 'legacy' NOT NULL,
	"service_id" integer DEFAULT 1 NOT NULL,
	"config_username" text NOT NULL,
	"remote_user_id" bigint,
	"user_label" text,
	"sub_url" text,
	"is_claimed" boolean DEFAULT false NOT NULL,
	"claimed_at" timestamp,
	"panel_status" text,
	"disabled_reason" text,
	"panel_data_limit" bigint,
	"panel_used_traffic" bigint,
	"panel_expire" bigint,
	"panel_on_hold_expire_duration" bigint,
	"auto_renew_enabled" boolean DEFAULT false NOT NULL,
	"auto_renew_package_id" text,
	"auto_renew_price" bigint,
	"remote_created_at" text,
	"last_synced_at" timestamp,
	"limited_since" timestamp,
	"first_use_checked_at" timestamp,
	"cleanup_hold_until" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_configs_panel_status_supported" CHECK ("user_configs"."panel_status" IS NULL OR "user_configs"."panel_status" IN ('active', 'disabled', 'limited', 'expired', 'on_hold', 'deleted')),
	CONSTRAINT "user_configs_disabled_reason_supported" CHECK ("user_configs"."disabled_reason" IS NULL OR "user_configs"."disabled_reason" IN ('user', 'admin', 'void_receipt')),
	CONSTRAINT "user_configs_panel_data_limit_safe" CHECK ("user_configs"."panel_data_limit" IS NULL OR "user_configs"."panel_data_limit" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "user_configs_panel_used_traffic_safe" CHECK ("user_configs"."panel_used_traffic" IS NULL OR "user_configs"."panel_used_traffic" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "user_configs_panel_expire_safe" CHECK ("user_configs"."panel_expire" IS NULL OR "user_configs"."panel_expire" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "user_configs_panel_on_hold_expire_duration_safe" CHECK ("user_configs"."panel_on_hold_expire_duration" IS NULL OR "user_configs"."panel_on_hold_expire_duration" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "user_configs_service_id_positive" CHECK ("user_configs"."service_id" > 0 AND "user_configs"."service_id" <= 2147483647),
	CONSTRAINT "user_configs_auto_renew_price_safe" CHECK ("user_configs"."auto_renew_price" IS NULL OR "user_configs"."auto_renew_price" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "user_configs_user_label_valid_chk" CHECK ("user_configs"."user_label" IS NULL OR (char_length(btrim("user_configs"."user_label")) BETWEEN 1 AND 40)),
	CONSTRAINT "user_configs_remote_user_id_safe" CHECK ("user_configs"."remote_user_id" IS NULL OR ("user_configs"."remote_user_id" > 0 AND "user_configs"."remote_user_id" <= 9007199254740991))
);
--> statement-breakpoint
CREATE TABLE "user_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"badge" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"discount_percent" integer DEFAULT 0 NOT NULL,
	"apply_discount_to_custom_volume" boolean DEFAULT false NOT NULL,
	"custom_price_per_gb" bigint,
	"custom_price_per_day" bigint,
	"allow_catalog_discounts" boolean DEFAULT true NOT NULL,
	"allow_promo_codes" boolean DEFAULT true NOT NULL,
	"allow_cashback" boolean DEFAULT true NOT NULL,
	"allow_lucky_wheel" boolean DEFAULT true NOT NULL,
	"allow_custom_service_name" boolean DEFAULT false NOT NULL,
	"credit_limit" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_groups_name_present" CHECK (length(btrim("user_groups"."name")) BETWEEN 1 AND 80),
	CONSTRAINT "user_groups_badge_valid" CHECK ("user_groups"."badge" IS NULL OR (length(btrim("user_groups"."badge")) BETWEEN 1 AND 40)),
	CONSTRAINT "user_groups_discount_percent_range" CHECK ("user_groups"."discount_percent" BETWEEN 0 AND 90),
	CONSTRAINT "user_groups_custom_price_per_gb_safe" CHECK ("user_groups"."custom_price_per_gb" IS NULL OR ("user_groups"."custom_price_per_gb" >= 0 AND "user_groups"."custom_price_per_gb" <= 9007199254740991)),
	CONSTRAINT "user_groups_custom_price_per_day_safe" CHECK ("user_groups"."custom_price_per_day" IS NULL OR ("user_groups"."custom_price_per_day" >= 0 AND "user_groups"."custom_price_per_day" <= 9007199254740991)),
	CONSTRAINT "user_groups_credit_limit_safe" CHECK ("user_groups"."credit_limit" >= 0 AND "user_groups"."credit_limit" <= 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"telegram_id" bigint PRIMARY KEY NOT NULL,
	"username" text,
	"first_name" text,
	"last_name" text,
	"balance" bigint DEFAULT 0 NOT NULL,
	"reserved_balance" bigint DEFAULT 0 NOT NULL,
	"is_banned" boolean DEFAULT false NOT NULL,
	"has_used_trial" boolean DEFAULT false NOT NULL,
	"locale" text DEFAULT 'fa' NOT NULL,
	"locale_manual" boolean DEFAULT false NOT NULL,
	"referrer_id" bigint,
	"referral_code" text NOT NULL,
	"referral_bonus_paid_at" timestamp,
	"registration_source" text DEFAULT 'telegram' NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL,
	"total_spend" bigint DEFAULT 0 NOT NULL,
	"active_subscription_count" integer DEFAULT 0 NOT NULL,
	"phone_hash" text,
	"phone_verified_at" timestamp,
	"group_id" text,
	"group_expires_at" timestamp,
	"pending_checkout_json" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "users_id_unique" UNIQUE("id"),
	CONSTRAINT "users_referral_code_unique" UNIQUE("referral_code"),
	CONSTRAINT "users_reserved_balance_nonnegative" CHECK ("users"."reserved_balance" >= 0),
	CONSTRAINT "users_available_balance_nonnegative" CHECK (("users"."balance" - "users"."reserved_balance") BETWEEN -9007199254740991 AND 9007199254740991),
	CONSTRAINT "users_locale_supported" CHECK ("users"."locale" IN ('fa', 'en')),
	CONSTRAINT "users_total_spend_nonnegative" CHECK ("users"."total_spend" >= 0),
	CONSTRAINT "users_telegram_id_safe_integer" CHECK ("users"."telegram_id" > 0 AND "users"."telegram_id" <= 9007199254740991),
	CONSTRAINT "users_balance_safe_integer" CHECK ("users"."balance" BETWEEN -9007199254740991 AND 9007199254740991),
	CONSTRAINT "users_total_spend_safe_integer" CHECK ("users"."total_spend" <= 9007199254740991),
	CONSTRAINT "users_referrer_id_safe_integer" CHECK ("users"."referrer_id" IS NULL OR ("users"."referrer_id" > 0 AND "users"."referrer_id" <= 9007199254740991)),
	CONSTRAINT "users_active_subscription_count_nonnegative" CHECK ("users"."active_subscription_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "wallet_transactions" (
	"id" text PRIMARY KEY NOT NULL,
	"telegram_id" bigint NOT NULL,
	"amount" bigint NOT NULL,
	"balance_after" bigint NOT NULL,
	"type" text NOT NULL,
	"reference_id" text,
	"description" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_transactions_reference_id_unique" UNIQUE("reference_id"),
	CONSTRAINT "wallet_transactions_amount_safe_integer" CHECK ("wallet_transactions"."amount" BETWEEN -9007199254740991 AND 9007199254740991),
	CONSTRAINT "wallet_transactions_balance_after_safe_integer" CHECK ("wallet_transactions"."balance_after" BETWEEN -9007199254740991 AND 9007199254740991),
	CONSTRAINT "wallet_transactions_type_supported" CHECK ("wallet_transactions"."type" IN ('topup', 'topup_void', 'purchase', 'refund', 'admin_adjustment', 'promo', 'referral_bonus', 'cashback', 'trial', 'transfer_sent', 'transfer_received', 'lucky_wheel'))
);
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD CONSTRAINT "broadcast_jobs_group_id_user_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."user_groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD CONSTRAINT "broadcast_jobs_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broadcast_recipients" ADD CONSTRAINT "broadcast_recipients_job_id_broadcast_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."broadcast_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "broadcast_recipients" ADD CONSTRAINT "broadcast_recipients_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bulk_gift_items" ADD CONSTRAINT "bulk_gift_items_job_id_bulk_gift_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."bulk_gift_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bulk_gift_items" ADD CONSTRAINT "bulk_gift_items_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bulk_gift_items" ADD CONSTRAINT "bulk_gift_items_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bulk_gift_jobs" ADD CONSTRAINT "bulk_gift_jobs_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_posts" ADD CONSTRAINT "channel_posts_channel_id_managed_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."managed_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_redemptions" ADD CONSTRAINT "code_redemptions_code_promo_codes_code_fk" FOREIGN KEY ("code") REFERENCES "public"."promo_codes"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_redemptions" ADD CONSTRAINT "code_redemptions_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_redemptions" ADD CONSTRAINT "code_redemptions_purchase_intent_id_purchase_intents_id_fk" FOREIGN KEY ("purchase_intent_id") REFERENCES "public"."purchase_intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "config_reconciliation_issues" ADD CONSTRAINT "config_reconciliation_issues_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forapp_deposits" ADD CONSTRAINT "forapp_deposits_matched_order_id_payment_orders_id_fk" FOREIGN KEY ("matched_order_id") REFERENCES "public"."payment_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "forapp_deposits" ADD CONSTRAINT "forapp_deposits_matched_telegram_id_users_telegram_id_fk" FOREIGN KEY ("matched_telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lucky_wheel_spins" ADD CONSTRAINT "lucky_wheel_spins_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_username_grants" ADD CONSTRAINT "pending_username_grants_group_id_user_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."user_groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_username_grants" ADD CONSTRAINT "pending_username_grants_assigned_config_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("assigned_config_panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_username_grants" ADD CONSTRAINT "pending_username_grants_claimed_by_telegram_id_users_telegram_id_fk" FOREIGN KEY ("claimed_by_telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD CONSTRAINT "purchase_checkouts_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD CONSTRAINT "purchase_checkouts_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD CONSTRAINT "purchase_checkouts_panel_service_fk" FOREIGN KEY ("panel_id","service_id") REFERENCES "public"."rebecca_panel_services"("panel_id","service_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_panel_service_fk" FOREIGN KEY ("panel_id","service_id") REFERENCES "public"."rebecca_panel_services"("panel_id","service_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rebecca_panel_services" ADD CONSTRAINT "rebecca_panel_services_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_intents" ADD CONSTRAINT "refund_intents_purchase_intent_id_purchase_intents_id_fk" FOREIGN KEY ("purchase_intent_id") REFERENCES "public"."purchase_intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_intents" ADD CONSTRAINT "refund_intents_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_intents" ADD CONSTRAINT "refund_intents_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topup_receipts" ADD CONSTRAINT "topup_receipts_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topup_receipts" ADD CONSTRAINT "topup_receipts_payment_order_id_payment_orders_id_fk" FOREIGN KEY ("payment_order_id") REFERENCES "public"."payment_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trial_claims" ADD CONSTRAINT "trial_claims_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trial_claims" ADD CONSTRAINT "trial_claims_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trial_claims" ADD CONSTRAINT "trial_claims_panel_service_fk" FOREIGN KEY ("panel_id","service_id") REFERENCES "public"."rebecca_panel_services"("panel_id","service_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_configs" ADD CONSTRAINT "user_configs_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_configs" ADD CONSTRAINT "user_configs_panel_id_rebecca_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."rebecca_panels"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_configs" ADD CONSTRAINT "user_configs_panel_service_fk" FOREIGN KEY ("panel_id","service_id") REFERENCES "public"."rebecca_panel_services"("panel_id","service_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_group_id_user_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."user_groups"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_telegram_id_users_telegram_id_fk" FOREIGN KEY ("telegram_id") REFERENCES "public"."users"("telegram_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analytics_daily_events_date_idx" ON "analytics_daily_events" USING btree ("event_date");--> statement-breakpoint
CREATE INDEX "audit_logs_entity_idx" ON "audit_logs" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "audit_logs_target_idx" ON "audit_logs" USING btree ("target_telegram_id");--> statement-breakpoint
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "broadcast_jobs_runnable_idx" ON "broadcast_jobs" USING btree ("created_at") WHERE "broadcast_jobs"."status" IN ('queued', 'running', 'cancel_requested');--> statement-breakpoint
CREATE INDEX "broadcast_jobs_scheduled_idx" ON "broadcast_jobs" USING btree ("scheduled_at") WHERE "broadcast_jobs"."status" = 'queued' AND "broadcast_jobs"."scheduled_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "broadcast_recipients_pending_idx" ON "broadcast_recipients" USING btree ("job_id","telegram_id") WHERE "broadcast_recipients"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "broadcast_recipients_stale_idx" ON "broadcast_recipients" USING btree ("claimed_at") WHERE "broadcast_recipients"."status" = 'sending';--> statement-breakpoint
CREATE UNIQUE INDEX "bulk_gift_items_job_panel_username_unique" ON "bulk_gift_items" USING btree ("job_id","panel_id","config_username");--> statement-breakpoint
CREATE INDEX "bulk_gift_items_pending_idx" ON "bulk_gift_items" USING btree ("job_id","config_id") WHERE "bulk_gift_items"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "bulk_gift_items_stale_idx" ON "bulk_gift_items" USING btree ("claimed_at") WHERE "bulk_gift_items"."status" = 'processing';--> statement-breakpoint
CREATE INDEX "bulk_gift_jobs_runnable_idx" ON "bulk_gift_jobs" USING btree ("created_at") WHERE "bulk_gift_jobs"."status" IN ('queued', 'running', 'cancel_requested');--> statement-breakpoint
CREATE INDEX "catalog_discounts_active_window_idx" ON "catalog_discounts" USING btree ("active","starts_at","expires_at");--> statement-breakpoint
CREATE INDEX "catalog_discounts_scope_target_idx" ON "catalog_discounts" USING btree ("scope","target_id");--> statement-breakpoint
CREATE INDEX "channel_posts_channel_created_idx" ON "channel_posts" USING btree ("channel_id","created_at");--> statement-breakpoint
CREATE INDEX "channel_posts_scheduled_due_idx" ON "channel_posts" USING btree ("scheduled_at") WHERE "channel_posts"."status" = 'scheduled' AND "channel_posts"."scheduled_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "code_redemptions_purchase_intent_unique" ON "code_redemptions" USING btree ("purchase_intent_id") WHERE "code_redemptions"."purchase_intent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "code_redemptions_user_code_idx" ON "code_redemptions" USING btree ("code","telegram_id");--> statement-breakpoint
CREATE INDEX "config_mutation_leases_expires_idx" ON "config_mutation_leases" USING btree ("lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "config_reconciliation_issue_unique" ON "config_reconciliation_issues" USING btree ("panel_id","kind","config_username");--> statement-breakpoint
CREATE INDEX "config_reconciliation_open_idx" ON "config_reconciliation_issues" USING btree ("last_seen_at") WHERE "config_reconciliation_issues"."status" = 'open';--> statement-breakpoint
CREATE INDEX "config_reconciliation_active_queue_idx" ON "config_reconciliation_issues" USING btree ("status","kind","first_seen_at") WHERE "config_reconciliation_issues"."status" IN ('open', 'ignored');--> statement-breakpoint
CREATE INDEX "config_reconciliation_panel_stale_idx" ON "config_reconciliation_issues" USING btree ("panel_id","last_seen_at") WHERE "config_reconciliation_issues"."status" IN ('open', 'ignored');--> statement-breakpoint
CREATE INDEX "config_reconciliation_resolved_prune_idx" ON "config_reconciliation_issues" USING btree ("panel_id","resolved_at") WHERE "config_reconciliation_issues"."status" = 'resolved';--> statement-breakpoint
CREATE INDEX "forapp_deposits_status_created_idx" ON "forapp_deposits" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "forapp_deposits_amount_toman_idx" ON "forapp_deposits" USING btree ("amount_toman") WHERE "forapp_deposits"."status" = 'unmatched';--> statement-breakpoint
CREATE INDEX "forapp_deposits_matched_order_idx" ON "forapp_deposits" USING btree ("matched_order_id") WHERE "forapp_deposits"."matched_order_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forapp_deposits_created_at_idx" ON "forapp_deposits" USING btree ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "forapp_deposits_amount_status_idx" ON "forapp_deposits" USING btree ("amount_rial","status");--> statement-breakpoint
CREATE UNIQUE INDEX "forapp_deposits_message_id_unique" ON "forapp_deposits" USING btree ("forapp_message_id") WHERE "forapp_deposits"."forapp_message_id" IS NOT NULL AND length(btrim("forapp_deposits"."forapp_message_id")) > 0;--> statement-breakpoint
CREATE INDEX "grammy_sessions_updated_at_idx" ON "grammy_sessions" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "inventory_reservations_user_pkg_idx" ON "inventory_reservations" USING btree ("telegram_id","package_id","status");--> statement-breakpoint
CREATE INDEX "inventory_reservations_panel_service_created_idx" ON "inventory_reservations" USING btree ("panel_id","service_id","created_at") WHERE "inventory_reservations"."status" IN ('reserved', 'committed');--> statement-breakpoint
CREATE INDEX "inventory_reservations_pkg_created_idx" ON "inventory_reservations" USING btree ("package_id","created_at") WHERE "inventory_reservations"."status" IN ('reserved', 'committed');--> statement-breakpoint
CREATE INDEX "lucky_wheel_spins_telegram_id_idx" ON "lucky_wheel_spins" USING btree ("telegram_id");--> statement-breakpoint
CREATE INDEX "lucky_wheel_spins_created_at_idx" ON "lucky_wheel_spins" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "package_categories_order_idx" ON "package_categories" USING btree ("display_order","created_at");--> statement-breakpoint
CREATE INDEX "payment_orders_user_status_idx" ON "payment_orders" USING btree ("telegram_id","status","created_at");--> statement-breakpoint
CREATE INDEX "payment_orders_forapp_pending_match_idx" ON "payment_orders" USING btree ("payable_amount","expires_at") WHERE "payment_orders"."provider" = 'forapp_card' AND "payment_orders"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_forapp_pending_payable_unique" ON "payment_orders" USING btree ("payable_amount") WHERE "payment_orders"."provider" = 'forapp_card' AND "payment_orders"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_forapp_one_pending_per_user" ON "payment_orders" USING btree ("telegram_id") WHERE "payment_orders"."provider" = 'forapp_card' AND "payment_orders"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "payment_orders_forapp_cooldown_idx" ON "payment_orders" USING btree ("updated_at","payable_amount") WHERE "payment_orders"."provider" = 'forapp_card' AND "payment_orders"."status" IN ('expired', 'cancelled');--> statement-breakpoint
CREATE INDEX "payment_orders_external_id_idx" ON "payment_orders" USING btree ("provider","external_id") WHERE "payment_orders"."external_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_external_payment_id_unique_idx" ON "payment_orders" USING btree ("external_payment_id") WHERE "payment_orders"."external_payment_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "payment_orders_provider_status_created_at_idx" ON "payment_orders" USING btree ("provider","status","created_at");--> statement-breakpoint
CREATE INDEX "payment_orders_expiry_idx" ON "payment_orders" USING btree ("expires_at") WHERE "payment_orders"."status" IN ('pending', 'confirming');--> statement-breakpoint
CREATE UNIQUE INDEX "pending_username_grants_unclaimed_unique" ON "pending_username_grants" USING btree ("username_lower") WHERE "pending_username_grants"."claimed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "purchase_checkouts_expiry_idx" ON "purchase_checkouts" USING btree ("expires_at") WHERE "purchase_checkouts"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "purchase_checkouts_processing_claimed_idx" ON "purchase_checkouts" USING btree ("claimed_at") WHERE "purchase_checkouts"."status" = 'processing';--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_intents_one_pending_per_user" ON "purchase_intents" USING btree ("telegram_id") WHERE "purchase_intents"."status" IN ('pending', 'reconciliation_required');--> statement-breakpoint
CREATE INDEX "purchase_intents_nonterminal_updated_at_idx" ON "purchase_intents" USING btree ("updated_at") WHERE "purchase_intents"."status" IN ('pending', 'reconciliation_required');--> statement-breakpoint
CREATE INDEX "purchase_intents_nonterminal_user_idx" ON "purchase_intents" USING btree ("telegram_id") WHERE "purchase_intents"."status" IN ('pending', 'reconciliation_required');--> statement-breakpoint
CREATE INDEX "purchase_intents_bonus_retry_idx" ON "purchase_intents" USING btree ("created_at") WHERE "purchase_intents"."status" = 'completed' AND "purchase_intents"."bonuses_processed_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_intents_checkout_unique" ON "purchase_intents" USING btree ("checkout_id") WHERE "purchase_intents"."checkout_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "purchase_intents_user_created_idx" ON "purchase_intents" USING btree ("telegram_id","created_at");--> statement-breakpoint
CREATE INDEX "purchase_intents_panel_username_status_idx" ON "purchase_intents" USING btree ("panel_id","config_username","status");--> statement-breakpoint
CREATE INDEX "purchase_intents_next_retry_idx" ON "purchase_intents" USING btree ("next_retry_at") WHERE "purchase_intents"."status" IN ('pending', 'reconciliation_required');--> statement-breakpoint
CREATE UNIQUE INDEX "rebecca_panel_services_one_default" ON "rebecca_panel_services" USING btree ("panel_id") WHERE "rebecca_panel_services"."is_default" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "rebecca_panels_one_default" ON "rebecca_panels" USING btree ("is_default") WHERE "rebecca_panels"."is_default" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "refund_intents_purchase_unique" ON "refund_intents" USING btree ("purchase_intent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "refund_intents_one_nonterminal_per_config" ON "refund_intents" USING btree ("panel_id","config_username") WHERE "refund_intents"."status" IN ('pending', 'reconciliation_required');--> statement-breakpoint
CREATE INDEX "refund_intents_reconciliation_updated_at_idx" ON "refund_intents" USING btree ("updated_at") WHERE "refund_intents"."status" IN ('pending', 'reconciliation_required');--> statement-breakpoint
CREATE UNIQUE INDEX "scheduled_message_deletions_chat_msg_uidx" ON "scheduled_message_deletions" USING btree ("chat_id","message_id");--> statement-breakpoint
CREATE INDEX "scheduled_message_deletions_due_idx" ON "scheduled_message_deletions" USING btree ("delete_at") WHERE "scheduled_message_deletions"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "topup_receipts_status_created_idx" ON "topup_receipts" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "topup_receipts_user_status_idx" ON "topup_receipts" USING btree ("telegram_id","status");--> statement-breakpoint
CREATE INDEX "topup_receipts_file_unique_id_idx" ON "topup_receipts" USING btree ("file_unique_id");--> statement-breakpoint
CREATE INDEX "topup_receipts_file_sha256_idx" ON "topup_receipts" USING btree ("file_sha256");--> statement-breakpoint
CREATE INDEX "topup_receipts_card_created_idx" ON "topup_receipts" USING btree ("card_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "topup_receipts_active_payment_order_unique" ON "topup_receipts" USING btree ("payment_order_id") WHERE "topup_receipts"."payment_order_id" IS NOT NULL AND "topup_receipts"."status" IN ('pending', 'approved');--> statement-breakpoint
CREATE UNIQUE INDEX "trial_claims_panel_username_unique" ON "trial_claims" USING btree ("panel_id","config_username");--> statement-breakpoint
CREATE INDEX "trial_claims_recovery_idx" ON "trial_claims" USING btree ("created_at") WHERE "trial_claims"."status" IN ('pending', 'compensating');--> statement-breakpoint
CREATE INDEX "user_configs_telegram_id_idx" ON "user_configs" USING btree ("telegram_id");--> statement-breakpoint
CREATE INDEX "user_configs_sub_url_idx" ON "user_configs" USING btree ("sub_url");--> statement-breakpoint
CREATE INDEX "user_configs_config_username_idx" ON "user_configs" USING btree ("config_username");--> statement-breakpoint
CREATE INDEX "user_configs_auto_renew_enabled_idx" ON "user_configs" USING btree ("panel_expire") WHERE "user_configs"."auto_renew_enabled" = true;--> statement-breakpoint
CREATE INDEX "user_configs_panel_service_status_idx" ON "user_configs" USING btree ("panel_id","service_id","panel_status");--> statement-breakpoint
CREATE UNIQUE INDEX "user_configs_panel_username_unique" ON "user_configs" USING btree ("panel_id","config_username");--> statement-breakpoint
CREATE UNIQUE INDEX "user_configs_panel_remote_user_id_unique" ON "user_configs" USING btree ("panel_id","remote_user_id") WHERE "user_configs"."remote_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_configs_first_use_pending_idx" ON "user_configs" USING btree ("created_at") WHERE "user_configs"."first_use_checked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "user_configs_expired_cleanup_idx" ON "user_configs" USING btree ("panel_status","panel_expire","cleanup_hold_until") WHERE "user_configs"."panel_status" = 'expired';--> statement-breakpoint
CREATE INDEX "user_configs_limited_cleanup_idx" ON "user_configs" USING btree ("panel_status","limited_since","cleanup_hold_until") WHERE "user_configs"."panel_status" = 'limited';--> statement-breakpoint
CREATE UNIQUE INDEX "user_groups_one_default" ON "user_groups" USING btree ("is_default") WHERE "user_groups"."is_default" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "users_phone_hash_unique" ON "users" USING btree ("phone_hash") WHERE "users"."phone_hash" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_lower_username_unique" ON "users" USING btree (lower("username")) WHERE "users"."username" IS NOT NULL AND length(btrim("users"."username")) > 0;--> statement-breakpoint
CREATE INDEX "users_group_id_idx" ON "users" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "users_referrer_id_idx" ON "users" USING btree ("referrer_id") WHERE "users"."referrer_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "users_group_expires_at_idx" ON "users" USING btree ("group_expires_at") WHERE "users"."group_expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "wallet_transactions_user_created_idx" ON "wallet_transactions" USING btree ("telegram_id","created_at");--> statement-breakpoint
CREATE INDEX "wallet_transactions_type_created_at_idx" ON "wallet_transactions" USING btree ("type","created_at");
--> statement-breakpoint
INSERT INTO "rebecca_panels" ("id", "name", "enabled", "is_default")
VALUES ('legacy', 'پنل اصلی', false, true)
ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
INSERT INTO "rebecca_panel_services" ("panel_id", "service_id", "name", "is_default")
VALUES ('legacy', 1, 'سرویس پیش‌فرض', true)
ON CONFLICT ("panel_id", "service_id") DO NOTHING;
