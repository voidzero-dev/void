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
-- security_project_events stay while the previous runtime may still write them during an
-- upgrade or after a rollback, so every row written to them from now on is copied here too.
-- The release that drops the two tables drops these triggers and functions with them.
-- The triggers come first: CREATE TRIGGER holds off concurrent inserts, so a row is either
-- committed before the copy below reads the table or goes through its trigger.
CREATE FUNCTION "project_audit_events_from_access"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "project_audit_events" ("id", "project_id", "project_slug", "actor_kind", "actor_user_id", "action", "subject_user_id", "details", "created_at")
	SELECT NEW."id", NEW."project_id", p."slug", 'user', NEW."actor_user_id", NEW."action", NEW."subject_user_id",
		jsonb_strip_nulls(jsonb_build_object('previousRole', NEW."previous_role", 'newRole', NEW."new_role")),
		NEW."created_at" AT TIME ZONE 'UTC'
	FROM "projects" p WHERE p."id" = NEW."project_id";
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "project_access_events_to_audit_log" AFTER INSERT ON "project_access_events"
	FOR EACH ROW EXECUTE FUNCTION "project_audit_events_from_access"();--> statement-breakpoint
CREATE FUNCTION "project_audit_events_from_security"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "project_audit_events" ("id", "project_id", "project_slug", "actor_kind", "actor_user_id", "actor_role", "action", "details", "created_at")
	SELECT NEW."id", NEW."project_id", p."slug", NEW."actor_kind", NEW."actor_user_id", NEW."actor_role", NEW."action",
		CASE WHEN NEW."action" = 'cap_changed'
			THEN jsonb_build_object('capKind', NEW."cap_kind", 'oldCents', NEW."old_cents", 'newCents', NEW."new_cents")
			ELSE jsonb_strip_nulls(jsonb_build_object('requestId', NEW."request_id", 'requestState', NEW."request_state"))
		END,
		NEW."created_at"
	FROM "projects" p WHERE p."id" = NEW."project_id";
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "security_project_events_to_audit_log" AFTER INSERT ON "security_project_events"
	FOR EACH ROW EXECUTE FUNCTION "project_audit_events_from_security"();--> statement-breakpoint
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
