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
ALTER TABLE "insight_core" ADD CONSTRAINT "insight_core_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_dims" ADD CONSTRAINT "insight_dims_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_lists" ADD CONSTRAINT "insight_lists_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_insight_core_grain_bucket" ON "insight_core" USING btree ("grain","bucket_start");--> statement-breakpoint
CREATE INDEX "idx_insight_dims_grain_bucket" ON "insight_dims" USING btree ("grain","bucket_start");