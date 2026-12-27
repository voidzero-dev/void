ALTER TABLE "domains" ADD COLUMN "zone_id" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "zone_setup" jsonb;