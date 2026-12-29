ALTER TABLE "deployments" ADD COLUMN "platform_subdomains" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "zone_setup" jsonb;