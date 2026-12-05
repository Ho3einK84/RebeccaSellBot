-- v0.5.5 ("Stability, Rich HTML, Channels, Analytics & Cleanup Center"):
-- 1. `managed_channels` & `channel_posts` for rich channel publishing, scheduling, editing & deletion.
-- 2. `analytics_daily_events` for low-overhead batched daily funnel/behavioral rollups.
-- 3. `pending_username_grants` for pre-registering users by @username (auto-claimed on /start).
-- 4. Upgrade `broadcast_jobs` for HTML, photo/video media, inline buttons, scheduling & new audience filters.
-- 5. Add `purchase_intents.package_name` for accurate order history display.

CREATE TABLE IF NOT EXISTS "managed_channels" (
  "id" text PRIMARY KEY NOT NULL,
  "chat_id" text NOT NULL UNIQUE,
  "title" text NOT NULL,
  "username" text,
  "invite_link" text,
  "can_post" boolean DEFAULT false NOT NULL,
  "last_checked_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "managed_channels_chat_id_nonempty" CHECK (length(btrim("chat_id")) BETWEEN 1 AND 128),
  CONSTRAINT "managed_channels_title_nonempty" CHECK (length(btrim("title")) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "channel_posts" (
  "id" text PRIMARY KEY NOT NULL,
  "channel_id" text NOT NULL REFERENCES "managed_channels"("id") ON DELETE CASCADE,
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
  CONSTRAINT "channel_posts_actor_safe" CHECK ("actor_telegram_id" > 0 AND "actor_telegram_id" <= 9007199254740991),
  CONSTRAINT "channel_posts_parse_mode_supported" CHECK ("parse_mode" IN ('HTML', 'Markdown', 'plain')),
  CONSTRAINT "channel_posts_media_type_supported" CHECK ("media_type" IN ('none', 'photo', 'video')),
  CONSTRAINT "channel_posts_status_supported" CHECK ("status" IN ('draft', 'scheduled', 'published', 'failed', 'deleted'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_posts_channel_created_idx" ON "channel_posts" USING btree ("channel_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "channel_posts_scheduled_due_idx" ON "channel_posts" USING btree ("scheduled_at") WHERE "channel_posts"."status" = 'scheduled' AND "channel_posts"."scheduled_at" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "analytics_daily_events" (
  "event_date" text NOT NULL,
  "event_type" text NOT NULL,
  "dimension" text DEFAULT 'all' NOT NULL,
  "count" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "analytics_daily_events_pkey" PRIMARY KEY("event_date", "event_type", "dimension"),
  CONSTRAINT "analytics_daily_events_count_nonnegative" CHECK ("count" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "analytics_daily_events_date_idx" ON "analytics_daily_events" USING btree ("event_date");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pending_username_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "username_lower" text NOT NULL UNIQUE,
  "initial_balance" bigint DEFAULT 0 NOT NULL,
  "group_id" text REFERENCES "user_groups"("id") ON DELETE SET NULL,
  "group_duration_days" integer,
  "assigned_config_panel_id" text REFERENCES "rebecca_panels"("id") ON DELETE SET NULL,
  "assigned_config_username" text,
  "note" text,
  "created_by" bigint NOT NULL,
  "claimed_by_telegram_id" bigint REFERENCES "users"("telegram_id") ON DELETE SET NULL,
  "claimed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "pending_username_grants_username_safe" CHECK (length(btrim("username_lower")) BETWEEN 3 AND 64),
  CONSTRAINT "pending_username_grants_balance_safe" CHECK ("initial_balance" >= 0 AND "initial_balance" <= 9007199254740991),
  CONSTRAINT "pending_username_grants_group_days_safe" CHECK ("group_duration_days" IS NULL OR ("group_duration_days" >= 1 AND "group_duration_days" <= 3650)),
  CONSTRAINT "pending_username_grants_creator_safe" CHECK ("created_by" > 0 AND "created_by" <= 9007199254740991)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_username_grants_unclaimed_idx" ON "pending_username_grants" USING btree ("username_lower") WHERE "pending_username_grants"."claimed_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "panel_id" text REFERENCES "rebecca_panels"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "locale_filter" text;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "parse_mode" text DEFAULT 'HTML' NOT NULL;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "media_type" text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "media_file_id" text;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "buttons_json" text;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "disable_notification" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "pin_message" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" ADD COLUMN IF NOT EXISTS "scheduled_at" timestamp;
--> statement-breakpoint
ALTER TABLE "broadcast_jobs" DROP CONSTRAINT IF EXISTS "broadcast_jobs_audience_supported";
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "broadcast_jobs" ADD CONSTRAINT "broadcast_jobs_audience_supported" CHECK ("broadcast_jobs"."audience" IN ('all', 'active_subscription', 'no_subscription', 'no_purchase_30d', 'no_active_subscription', 'expiring_soon', 'trial_unconverted', 'has_balance'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "broadcast_jobs" ADD CONSTRAINT "broadcast_jobs_parse_mode_supported" CHECK ("broadcast_jobs"."parse_mode" IN ('HTML', 'Markdown', 'plain'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "broadcast_jobs" ADD CONSTRAINT "broadcast_jobs_media_type_supported" CHECK ("broadcast_jobs"."media_type" IN ('none', 'photo', 'video'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "broadcast_jobs" ADD CONSTRAINT "broadcast_jobs_locale_filter_supported" CHECK ("broadcast_jobs"."locale_filter" IS NULL OR "broadcast_jobs"."locale_filter" IN ('fa', 'en'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "broadcast_jobs_scheduled_idx" ON "broadcast_jobs" USING btree ("scheduled_at") WHERE "broadcast_jobs"."status" = 'queued' AND "broadcast_jobs"."scheduled_at" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "package_name" text;
