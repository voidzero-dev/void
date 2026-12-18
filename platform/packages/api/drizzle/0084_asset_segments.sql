CREATE TABLE "asset_locations" (
	"segment_id" text NOT NULL,
	"project_id" text NOT NULL,
	"hash" text NOT NULL,
	"offset" bigint NOT NULL,
	"size" bigint NOT NULL,
	CONSTRAINT "asset_locations_segment_id_hash_pk" PRIMARY KEY("segment_id","hash")
);
--> statement-breakpoint
CREATE TABLE "asset_segments" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"key" text NOT NULL,
	"size" bigint NOT NULL,
	"state" text NOT NULL,
	"expires_at" timestamp,
	"stored_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deployment_segments" (
	"deployment_id" text NOT NULL,
	"segment_id" text NOT NULL,
	CONSTRAINT "deployment_segments_deployment_id_segment_id_pk" PRIMARY KEY("deployment_id","segment_id")
);
--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "asset_index" text;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "asset_count" integer;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "asset_bytes" bigint;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "asset_locations_backfilled_at" timestamp;--> statement-breakpoint
ALTER TABLE "asset_locations" ADD CONSTRAINT "asset_locations_segment_id_asset_segments_id_fk" FOREIGN KEY ("segment_id") REFERENCES "public"."asset_segments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_segments" ADD CONSTRAINT "asset_segments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_segments" ADD CONSTRAINT "deployment_segments_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployment_segments" ADD CONSTRAINT "deployment_segments_segment_id_asset_segments_id_fk" FOREIGN KEY ("segment_id") REFERENCES "public"."asset_segments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_asset_locations_project_hash" ON "asset_locations" USING btree ("project_id","hash");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_asset_segments_project_key" ON "asset_segments" USING btree ("project_id","key");--> statement-breakpoint
CREATE INDEX "idx_deployment_segments_segment" ON "deployment_segments" USING btree ("segment_id");