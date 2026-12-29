ALTER TABLE "project_zero_trust" ADD COLUMN "managed_oauth" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_zero_trust" ADD COLUMN "protected_application_platform_hostnames" jsonb;--> statement-breakpoint
ALTER TABLE "project_zero_trust" ADD COLUMN "protected_application_platform_pending" boolean DEFAULT false NOT NULL;