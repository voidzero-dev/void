ALTER TABLE "project_credentials" DROP CONSTRAINT "project_credentials_kind";--> statement-breakpoint
ALTER TABLE "project_credentials" DROP CONSTRAINT "project_credentials_scopes";--> statement-breakpoint
ALTER TABLE "project_credentials" DROP CONSTRAINT "project_credentials_name";--> statement-breakpoint
ALTER TABLE "project_credentials" DROP CONSTRAINT "project_credentials_binding";--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_kind" CHECK ("project_credentials"."kind" IN ('ci', 'secrets', 'build', 'prerender', 'approval'));--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_scopes" CHECK (cardinality("project_credentials"."scopes") > 0 AND "project_credentials"."scopes" <@ ARRAY['deploy', 'secrets', 'bindings', 'publish']::text[]);--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_name" CHECK (("project_credentials"."kind" IN ('ci', 'secrets')) = ("project_credentials"."name" IS NOT NULL) AND ("project_credentials"."name" IS NULL OR length("project_credentials"."name") BETWEEN 1 AND 80));--> statement-breakpoint
ALTER TABLE "project_credentials" ADD CONSTRAINT "project_credentials_binding" CHECK (CASE "project_credentials"."kind"
        WHEN 'ci' THEN num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."build_id", "project_credentials"."session_id", "project_credentials"."approval_id") = 0
        WHEN 'secrets' THEN num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."build_id", "project_credentials"."session_id", "project_credentials"."approval_id") = 0
        WHEN 'build' THEN "project_credentials"."build_id" IS NOT NULL AND num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."session_id", "project_credentials"."approval_id") = 0
        WHEN 'prerender' THEN num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."session_id") = 1 AND num_nonnulls("project_credentials"."build_id", "project_credentials"."approval_id") = 0
        ELSE "project_credentials"."approval_id" IS NOT NULL AND num_nonnulls("project_credentials"."parent_credential_id", "project_credentials"."build_id", "project_credentials"."session_id") = 0
      END);