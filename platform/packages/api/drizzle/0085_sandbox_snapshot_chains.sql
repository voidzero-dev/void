ALTER TABLE "sandbox_snapshots" ADD COLUMN "disk_mb" integer;--> statement-breakpoint
ALTER TABLE "sandbox_snapshots" ADD COLUMN "parent_snapshot_id" text;--> statement-breakpoint
ALTER TABLE "sandbox_snapshots" ADD COLUMN "parent_known" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_snapshots" ADD COLUMN "replaced" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_snapshots" ADD COLUMN "delete_after" timestamp;--> statement-breakpoint
CREATE INDEX "sandbox_snapshots_parent" ON "sandbox_snapshots" USING btree ("parent_snapshot_id");