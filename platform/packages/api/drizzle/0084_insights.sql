CREATE TABLE "custom_report_owner_events" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_report_owner_events_kind_check" CHECK ("custom_report_owner_events"."kind" IN ('preview', 'submit'))
);
--> statement-breakpoint
CREATE TABLE "custom_report_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"report_id" text NOT NULL,
	"void_sql" text NOT NULL,
	"compiled_sql" text NOT NULL,
	"columns" jsonb NOT NULL,
	"sensitive_columns" text[] DEFAULT '{}'::text[] NOT NULL,
	"tier" text NOT NULL,
	"window_seconds" integer NOT NULL,
	"estimate" jsonb,
	"submitted_by" text,
	"submitted_at" timestamp with time zone,
	"decision" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"note" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_report_revisions_decision_check" CHECK ("custom_report_revisions"."decision" IS NULL OR "custom_report_revisions"."decision" IN ('approved', 'rejected', 'auto'))
);
--> statement-breakpoint
CREATE TABLE "custom_report_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"report_id" text NOT NULL,
	"revision_id" text NOT NULL,
	"kind" text NOT NULL,
	"window_from" timestamp with time zone NOT NULL,
	"window_to" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text NOT NULL,
	"error" text,
	"rows" integer DEFAULT 0 NOT NULL,
	"bytes" integer DEFAULT 0 NOT NULL,
	"elapsed_ms" integer,
	"sensitive" boolean DEFAULT false NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	"result" jsonb,
	CONSTRAINT "custom_report_runs_kind_check" CHECK ("custom_report_runs"."kind" IN ('scheduled', 'manual', 'preview', 'estimate')),
	CONSTRAINT "custom_report_runs_status_check" CHECK ("custom_report_runs"."status" IN ('ok', 'truncated', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "custom_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"state" text DEFAULT 'draft' NOT NULL,
	"tier" text,
	"window_seconds" integer,
	"row_cap" integer,
	"approved_revision_id" text,
	"current_revision_id" text,
	"paused_reason" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"next_run_at" timestamp with time zone,
	"approved_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_reports_project_name" UNIQUE("project_id","name"),
	CONSTRAINT "custom_reports_state_check" CHECK ("custom_reports"."state" IN ('draft', 'estimating', 'pending', 'active', 'paused', 'rejected')),
	CONSTRAINT "custom_reports_paused_reason_check" CHECK ("custom_reports"."paused_reason" IS NULL OR "custom_reports"."paused_reason" IN ('owner', 'admin', 'failing', 'over_cap'))
);
--> statement-breakpoint
CREATE TABLE "insight_core" (
	"project_id" text NOT NULL,
	"grain" text NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"type" text NOT NULL,
	"deploy_id" text DEFAULT '' NOT NULL,
	"requests" double precision DEFAULT 0 NOT NULL,
	"bytes" double precision DEFAULT 0 NOT NULL,
	"views" double precision DEFAULT 0 NOT NULL,
	"visits" double precision DEFAULT 0 NOT NULL,
	"bot_requests" double precision DEFAULT 0 NOT NULL,
	"bot_views" double precision DEFAULT 0 NOT NULL,
	"s4xx" double precision DEFAULT 0 NOT NULL,
	"s404" double precision DEFAULT 0 NOT NULL,
	"bot_s4xx" double precision DEFAULT 0 NOT NULL,
	"s5xx" double precision DEFAULT 0 NOT NULL,
	"platform_failures" double precision DEFAULT 0 NOT NULL,
	"cache_hit" double precision DEFAULT 0 NOT NULL,
	"cache_stale" double precision DEFAULT 0 NOT NULL,
	"cache_miss" double precision DEFAULT 0 NOT NULL,
	"cache_bypass" double precision DEFAULT 0 NOT NULL,
	"cache_storage" double precision DEFAULT 0 NOT NULL,
	"p50_ms" double precision,
	"p95_ms" double precision,
	"latency_bins" double precision[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "insight_core_project_id_grain_bucket_start_type_deploy_id_pk" PRIMARY KEY("project_id","grain","bucket_start","type","deploy_id"),
	CONSTRAINT "insight_core_grain_check" CHECK ("insight_core"."grain" IN ('5m', '1h', '1d'))
);
--> statement-breakpoint
CREATE TABLE "insight_dims" (
	"project_id" text NOT NULL,
	"grain" text NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"dim" text NOT NULL,
	"entries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"host_totals" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"other" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"floor" double precision DEFAULT 0 NOT NULL,
	"complete" boolean DEFAULT true NOT NULL,
	"provisional" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "insight_dims_project_id_grain_bucket_start_dim_pk" PRIMARY KEY("project_id","grain","bucket_start","dim"),
	CONSTRAINT "insight_dims_grain_check" CHECK ("insight_dims"."grain" IN ('1h', '1d')),
	CONSTRAINT "insight_dims_dim_check" CHECK ("insight_dims"."dim" IN ('pages', 'sources', 'audience', 'bots', 'paths')),
	CONSTRAINT "insight_dims_source_check" CHECK ("insight_dims"."source" IN ('hourly', 'daily_pass', 'merged'))
);
--> statement-breakpoint
CREATE TABLE "insight_lists" (
	"project_id" text NOT NULL,
	"list" text NOT NULL,
	"range" text NOT NULL,
	"body" jsonb NOT NULL,
	"generated_at" timestamp with time zone NOT NULL,
	"data_through" timestamp with time zone NOT NULL,
	"tier" text NOT NULL,
	"estimated" boolean DEFAULT false NOT NULL,
	"body_hash" text NOT NULL,
	CONSTRAINT "insight_lists_project_id_list_range_pk" PRIMARY KEY("project_id","list","range"),
	CONSTRAINT "insight_lists_list_check" CHECK ("insight_lists"."list" IN ('pages', 'landing', 'referrers', 'ref_pages', 'audience', 'crawlers', 'agent_files', 'failing_paths', 'slow_paths')),
	CONSTRAINT "insight_lists_range_check" CHECK ("insight_lists"."range" IN ('30d', '90d'))
);
--> statement-breakpoint
ALTER TABLE "custom_report_owner_events" ADD CONSTRAINT "custom_report_owner_events_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_revisions" ADD CONSTRAINT "custom_report_revisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_revisions" ADD CONSTRAINT "custom_report_revisions_report_id_custom_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."custom_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_revisions" ADD CONSTRAINT "custom_report_revisions_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_revisions" ADD CONSTRAINT "custom_report_revisions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_revisions" ADD CONSTRAINT "custom_report_revisions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_runs" ADD CONSTRAINT "custom_report_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_runs" ADD CONSTRAINT "custom_report_runs_report_id_custom_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."custom_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_report_runs" ADD CONSTRAINT "custom_report_runs_revision_id_custom_report_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."custom_report_revisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_reports" ADD CONSTRAINT "custom_reports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_reports" ADD CONSTRAINT "custom_reports_approved_revision_id_custom_report_revisions_id_fk" FOREIGN KEY ("approved_revision_id") REFERENCES "public"."custom_report_revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_reports" ADD CONSTRAINT "custom_reports_current_revision_id_custom_report_revisions_id_fk" FOREIGN KEY ("current_revision_id") REFERENCES "public"."custom_report_revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_reports" ADD CONSTRAINT "custom_reports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_core" ADD CONSTRAINT "insight_core_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_dims" ADD CONSTRAINT "insight_dims_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_lists" ADD CONSTRAINT "insight_lists_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_custom_report_owner_events" ON "custom_report_owner_events" USING btree ("owner_id","kind","at");--> statement-breakpoint
CREATE INDEX "idx_custom_report_revisions_report" ON "custom_report_revisions" USING btree ("report_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_custom_report_revisions_project" ON "custom_report_revisions" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_custom_report_runs_report" ON "custom_report_runs" USING btree ("report_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_custom_report_runs_window_to" ON "custom_report_runs" USING btree ("window_to");--> statement-breakpoint
CREATE INDEX "idx_custom_report_runs_revision" ON "custom_report_runs" USING btree ("revision_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_custom_report_runs_project" ON "custom_report_runs" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_custom_reports_state" ON "custom_reports" USING btree ("state");--> statement-breakpoint
CREATE INDEX "idx_custom_reports_next_run" ON "custom_reports" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "idx_insight_core_grain_bucket" ON "insight_core" USING btree ("grain","bucket_start");--> statement-breakpoint
CREATE INDEX "idx_insight_dims_grain_bucket" ON "insight_dims" USING btree ("grain","bucket_start");