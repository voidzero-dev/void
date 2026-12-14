CREATE TABLE "project_audit_events" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"project_slug" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" text,
	"actor_role" text,
	"action" text NOT NULL,
	"subject_user_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "project_audit_events_actor_kind_check" CHECK ("project_audit_events"."actor_kind" IN ('user', 'installation_admin', 'system'))
);
--> statement-breakpoint
CREATE INDEX "idx_project_audit_events_project_created" ON "project_audit_events" USING btree ("project_id","created_at","id");--> statement-breakpoint
-- Team history moves here. project_access_events stays while the previous runtime
-- may still write it during an upgrade, and a later release drops it.
INSERT INTO "project_audit_events" ("id", "project_id", "project_slug", "actor_kind", "actor_user_id", "action", "subject_user_id", "details", "created_at")
SELECT e."id", e."project_id", p."slug", 'user', e."actor_user_id", e."action", e."subject_user_id",
	jsonb_strip_nulls(jsonb_build_object('invitationEmail', e."invitation_email_snapshot", 'previousRole', e."previous_role", 'newRole', e."new_role")),
	e."created_at"
FROM "project_access_events" e
JOIN "projects" p ON p."id" = e."project_id";
