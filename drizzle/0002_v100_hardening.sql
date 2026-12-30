ALTER TABLE "purchase_gift_grants" DROP CONSTRAINT "purchase_gift_grants_gift_id_purchase_gifts_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_gift_grants" ALTER COLUMN "gift_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_checkouts" ADD COLUMN "first_purchase_applied" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "purchase_gift_grants" ADD CONSTRAINT "purchase_gift_grants_gift_id_purchase_gifts_id_fk" FOREIGN KEY ("gift_id") REFERENCES "public"."purchase_gifts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inventory_reservations_prune_idx" ON "inventory_reservations" USING btree ("updated_at") WHERE "inventory_reservations"."status" IN ('released', 'refunded', 'committed');--> statement-breakpoint
CREATE INDEX "notification_deliveries_prune_idx" ON "notification_deliveries" USING btree ("updated_at","last_sent_at") WHERE "notification_deliveries"."condition_active" = false;--> statement-breakpoint
CREATE INDEX "purchase_checkouts_prune_terminal_idx" ON "purchase_checkouts" USING btree ("updated_at") WHERE "purchase_checkouts"."status" <> 'pending';--> statement-breakpoint
CREATE INDEX "purchase_checkouts_expires_at_idx" ON "purchase_checkouts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "scheduled_message_deletions_prune_idx" ON "scheduled_message_deletions" USING btree ("updated_at") WHERE "scheduled_message_deletions"."status" IN ('deleted', 'failed', 'cancelled');