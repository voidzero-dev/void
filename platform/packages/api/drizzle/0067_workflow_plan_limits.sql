ALTER TABLE "workflow_runs" ADD COLUMN "holds_slot" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "instance_started_at" timestamp;--> statement-breakpoint
CREATE INDEX "workflow_runs_project_slot_idx" ON "workflow_runs" USING btree ("project_id","holds_slot");