-- Hotfix v0.4.1: referral one-time payout guard, ForApp pending unique index & cool-down,
-- renewal traffic-reset recovery markers, non-blocking config mutation leases, and ASCII category IDs.

-- 1. C1: Track one-time referral bonus payout per invited user
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "referral_bonus_paid_at" timestamp;
--> statement-breakpoint
UPDATE "users" u
SET "referral_bonus_paid_at" = sub.paid_at
FROM (
	SELECT pi."telegram_id" AS invited_id, MIN(wt."created_at") AS paid_at
	FROM "wallet_transactions" wt
	JOIN "purchase_intents" pi
		ON wt."reference_id" = 'ref_bonus_' || pi."id"
		OR wt."reference_id" = 'ref_' || pi."id"
	WHERE wt."type" = 'referral_bonus'
	GROUP BY pi."telegram_id"
) sub
WHERE u."telegram_id" = sub.invited_id
	AND u."referral_bonus_paid_at" IS NULL;
--> statement-breakpoint

-- 2. C2: Enforce unique pending payable_amount for ForApp card orders and index recent cool-down rows
UPDATE "payment_orders"
SET "status" = 'expired', "updated_at" = now()
WHERE "provider" = 'forapp_card'
	AND "status" = 'pending'
	AND "expires_at" <= now();
--> statement-breakpoint
WITH ranked AS (
	SELECT "id",
		ROW_NUMBER() OVER (
			PARTITION BY "payable_amount"
			ORDER BY "created_at" DESC, "id" DESC
		) AS rn
	FROM "payment_orders"
	WHERE "provider" = 'forapp_card'
		AND "status" = 'pending'
)
UPDATE "payment_orders" po
SET "status" = 'expired', "updated_at" = now()
FROM ranked
WHERE po."id" = ranked."id"
	AND ranked.rn > 1;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "payment_orders_forapp_pending_payable_unique"
	ON "payment_orders" USING btree ("payable_amount")
	WHERE "payment_orders"."provider" = 'forapp_card' AND "payment_orders"."status" = 'pending';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payment_orders_forapp_cooldown_idx"
	ON "payment_orders" USING btree ("updated_at", "payable_amount")
	WHERE "payment_orders"."provider" = 'forapp_card' AND "payment_orders"."status" IN ('expired', 'cancelled');
--> statement-breakpoint

-- 3. C3: Persist pre-reset used traffic and dispatch timestamp on purchase_intents
ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "previous_used_traffic" bigint;
--> statement-breakpoint
ALTER TABLE "purchase_intents" ADD COLUMN IF NOT EXISTS "reset_dispatched_at" timestamp;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "purchase_intents" ADD CONSTRAINT "purchase_intents_previous_used_traffic_safe"
		CHECK ("purchase_intents"."previous_used_traffic" IS NULL OR "purchase_intents"."previous_used_traffic" BETWEEN 0 AND 9007199254740991);
EXCEPTION
	WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint

-- 4. C4: Row-based lease table for per-config Rebecca mutations (zero pool connection held during HTTP)
CREATE TABLE IF NOT EXISTS "config_mutation_leases" (
	"lock_key" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"acquired_at" timestamp DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "config_mutation_leases_expires_idx"
	ON "config_mutation_leases" USING btree ("lease_expires_at");
--> statement-breakpoint

-- 5. C5: Migrate any legacy non-ASCII or oversized package_categories IDs to short ASCII cat_<12hex>
DO $$
DECLARE
	rec RECORD;
	new_id text;
	pkg_json jsonb;
	updated_pkg_json jsonb;
BEGIN
	FOR rec IN
		SELECT "id"
		FROM "package_categories"
		WHERE "id" !~ '^[a-zA-Z0-9_-]{1,32}$'
	LOOP
		new_id := 'cat_' || substr(md5(rec."id"), 1, 12);
		WHILE EXISTS (SELECT 1 FROM "package_categories" WHERE "id" = new_id) LOOP
			new_id := 'cat_' || substr(md5(rec."id" || ':' || new_id), 1, 12);
		END LOOP;

		UPDATE "package_categories"
		SET "id" = new_id, "updated_at" = now()
		WHERE "id" = rec."id";

		UPDATE "catalog_discounts"
		SET "target_id" = new_id
		WHERE "scope" = 'category' AND "target_id" = rec."id";

		pkg_json := NULL;
		BEGIN
			SELECT CASE
				WHEN "value" IS NOT NULL AND btrim("value") LIKE '[%' THEN "value"::jsonb
				ELSE NULL
			END
			INTO pkg_json
			FROM "settings"
			WHERE "key" = 'packages_json';
		EXCEPTION
			WHEN others THEN
				pkg_json := NULL;
		END;

		IF pkg_json IS NOT NULL AND jsonb_typeof(pkg_json) = 'array' THEN
			SELECT COALESCE(
				jsonb_agg(
					CASE
						WHEN elem->>'categoryId' = rec."id" THEN jsonb_set(elem, '{categoryId}', to_jsonb(new_id), true)
						ELSE elem
					END
				),
				'[]'::jsonb
			)
			INTO updated_pkg_json
			FROM jsonb_array_elements(pkg_json) AS elem;

			UPDATE "settings"
			SET "value" = updated_pkg_json::text, "updated_at" = now()
			WHERE "key" = 'packages_json';
		END IF;
	END LOOP;
END $$;
