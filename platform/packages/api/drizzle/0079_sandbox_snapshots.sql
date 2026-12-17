CREATE TABLE "sandbox_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"snapshot_id" text,
	"project_id" text NOT NULL,
	"deployment_id" text NOT NULL,
	"user_id" text NOT NULL,
	"image" text NOT NULL,
	"name" text,
	"size" bigint,
	"state" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp,
	CONSTRAINT "sandbox_snapshots_snapshot_id_unique" UNIQUE("snapshot_id")
);
--> statement-breakpoint
CREATE INDEX "sandbox_snapshots_project" ON "sandbox_snapshots" USING btree ("project_id","state");