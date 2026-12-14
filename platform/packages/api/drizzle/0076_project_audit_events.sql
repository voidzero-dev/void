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
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_audit_events_actor_kind_check" CHECK ("project_audit_events"."actor_kind" IN ('user', 'installation_admin', 'system'))
);
--> statement-breakpoint
CREATE INDEX "idx_project_audit_events_project_created" ON "project_audit_events" USING btree ("project_id","created_at","id");--> statement-breakpoint
-- Team and security history move into the project audit log. project_access_events and
-- security_project_events stay while the previous runtime may still write them
-- during an upgrade, and a later release drops them.
INSERT INTO "project_audit_events" ("id", "project_id", "project_slug", "actor_kind", "actor_user_id", "action", "subject_user_id", "details", "created_at")
SELECT e."id", e."project_id", p."slug", 'user', e."actor_user_id", e."action", e."subject_user_id",
	-- Invitation emails stay behind: the subject names the invitee.
	jsonb_strip_nulls(jsonb_build_object('previousRole', e."previous_role", 'newRole', e."new_role")),
	-- Team timestamps were stored without a zone, in UTC.
	e."created_at" AT TIME ZONE 'UTC'
FROM "project_access_events" e
JOIN "projects" p ON p."id" = e."project_id";
--> statement-breakpoint
INSERT INTO "project_audit_events" ("id", "project_id", "project_slug", "actor_kind", "actor_user_id", "actor_role", "action", "details", "created_at")
SELECT e."id", e."project_id", p."slug", e."actor_kind", e."actor_user_id", e."actor_role", e."action",
	CASE WHEN e."action" = 'cap_changed'
		THEN jsonb_build_object('capKind', e."cap_kind", 'oldCents', e."old_cents", 'newCents', e."new_cents")
		ELSE jsonb_strip_nulls(jsonb_build_object('requestId', e."request_id", 'requestState', e."request_state"))
	END,
	e."created_at"
FROM "security_project_events" e
JOIN "projects" p ON p."id" = e."project_id";
