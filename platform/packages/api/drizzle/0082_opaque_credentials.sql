CREATE TABLE "project_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"kind" text NOT NULL,
	"scopes" text[] NOT NULL,
	"issued_by" text NOT NULL,
	"name" text,
	"token_hash" text,
	"parent_credential_id" text,
	"build_id" text,
	"session_id" text,
	"approval_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_credentials_kind" CHECK ("project_credentials"."kind" IN ('ci', 'build', 'prerender', 'approval')),
	CONSTRAINT "project_credentials_scopes" CHECK (cardinality("project_credentials"."scopes") > 0 AND "project_credentials"."scopes" <@ ARRAY['deploy', 'secrets', 'bindings', 'publish']::text[]),
	CONSTRAINT "project_credentials_name" CHECK (("project_credentials"."kind" = 'ci') = ("project_credentials"."name" IS NOT NULL) AND ("project_credentials"."name" IS NULL OR length("project_credentials"."name") BETWEEN 1 AND 80)),
	CONSTRAINT "project_credentials_binding" CHECK (CASE "project_credentials"."kind"
        WHEN 'ci' THEN num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."build_id", "project_credentials"."session_id", "project_credentials"."approval_id") = 0
        WHEN 'build' THEN "project_credentials"."build_id" IS NOT NULL AND num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."session_id", "project_credentials"."approval_id") = 0
        WHEN 'prerender' THEN num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."session_id") = 1 AND num_nonnulls("project_credentials"."build_id", "project_credentials"."approval_id") = 0
        ELSE "project_credentials"."approval_id" IS NOT NULL AND num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."build_id", "project_credentials"."session_id") = 0
      END),
	CONSTRAINT "project_credentials_token" CHECK ("project_credentials"."token_hash" IS NOT NULL OR "project_credentials"."kind" = 'ci')
);
--> statement-breakpoint
ALTER TABLE "platform_human_sessions" DROP CONSTRAINT "platform_human_sessions_audience";--> statement-breakpoint
ALTER TABLE "auth_codes" ALTER COLUMN "jwt" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_codes" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "platform_human_sessions" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "platform_human_sessions" ADD COLUMN "parent_id" text;--> statement-breakpoint
ALTER TABLE "platform_human_sessions" ADD COLUMN "admin_session_generation" text;--> statement-breakpoint
ALTER TABLE "preview_tickets" ADD COLUMN "kind" text DEFAULT 'launch' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_parent_credential_id_project_credentials_id_fk" FOREIGN KEY ("parent_credential_id") REFERENCES "public"."project_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_build_id_builds_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."builds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_session_id_platform_human_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."platform_human_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_approval_id_oauth_requests_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."oauth_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_credentials_project" ON "project_credentials" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "project_credentials_expiry" ON "project_credentials" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "project_credentials_parent" ON "project_credentials" USING btree ("parent_credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_credentials_token" ON "project_credentials" USING btree ("token_hash");--> statement-breakpoint
ALTER TABLE "auth_codes" ADD CONSTRAINT "auth_codes_session_id_platform_human_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."platform_human_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_human_sessions" ADD CONSTRAINT "platform_human_sessions_parent_id_platform_human_sessions_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."platform_human_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_human_sessions_parent" ON "platform_human_sessions" USING btree ("parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_human_sessions_token" ON "platform_human_sessions" USING btree ("token_hash");--> statement-breakpoint
ALTER TABLE "platform_human_sessions" ADD CONSTRAINT "platform_human_sessions_parent" CHECK (("platform_human_sessions"."parent_id" IS NOT NULL) = ("platform_human_sessions"."audience" IN ('operator', 'link')));--> statement-breakpoint
ALTER TABLE "platform_human_sessions" ADD CONSTRAINT "platform_human_sessions_audience" CHECK ("platform_human_sessions"."audience" IN ('api', 'admin', 'operator', 'link'));--> statement-breakpoint
-- Existing CI tokens are signed bearers. Their rows move here and keep working until they expire.
-- A platform that already has project-token scopes keeps them; an empty list meant deploy.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'project_deploy_credentials' AND column_name = 'scopes'
  ) THEN
    EXECUTE $copy$
      INSERT INTO "project_credentials" ("id", "project_id", "kind", "scopes", "issued_by", "name", "expires_at", "revoked_at", "created_at")
      SELECT "id", "project_id", 'ci', CASE WHEN cardinality("scopes") = 0 THEN ARRAY['deploy']::text[] ELSE "scopes" END,
        "issued_by", "name", "expires_at", "revoked_at", "created_at"
      FROM "project_deploy_credentials"
    $copy$;
  ELSE
    INSERT INTO "project_credentials" ("id", "project_id", "kind", "scopes", "issued_by", "name", "expires_at", "revoked_at", "created_at")
    SELECT "id", "project_id", 'ci', ARRAY['deploy']::text[], "issued_by", "name", "expires_at", "revoked_at", "created_at"
    FROM "project_deploy_credentials";
  END IF;
END $$;--> statement-breakpoint
-- Sign-ins without a session are no longer accepted anywhere.
UPDATE "platform_auth_settings" SET "sessions_required" = true;
