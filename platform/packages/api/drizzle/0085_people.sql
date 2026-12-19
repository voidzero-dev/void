CREATE TABLE "people_days" (
	"project_id" text NOT NULL,
	"generation" integer NOT NULL,
	"actor" text NOT NULL,
	"day" date NOT NULL,
	"areas" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "people_days_project_id_generation_actor_day_pk" PRIMARY KEY("project_id","generation","actor","day"),
	CONSTRAINT "people_days_actor_length" CHECK (char_length("people_days"."actor") = 22),
	CONSTRAINT "people_days_areas_max" CHECK (cardinality("people_days"."areas") <= 20)
);
--> statement-breakpoint
CREATE TABLE "people_erased" (
	"project_id" text NOT NULL,
	"generation" integer NOT NULL,
	"actor" text NOT NULL,
	"erased_at" timestamp with time zone NOT NULL,
	CONSTRAINT "people_erased_project_id_generation_actor_pk" PRIMARY KEY("project_id","generation","actor"),
	CONSTRAINT "people_erased_actor_length" CHECK (char_length("people_erased"."actor") = 22)
);
--> statement-breakpoint
CREATE TABLE "people_first_seen" (
	"project_id" text NOT NULL,
	"generation" integer NOT NULL,
	"actor" text NOT NULL,
	"first_day" date NOT NULL,
	"last_day" date NOT NULL,
	CONSTRAINT "people_first_seen_project_id_generation_actor_pk" PRIMARY KEY("project_id","generation","actor"),
	CONSTRAINT "people_first_seen_actor_length" CHECK (char_length("people_first_seen"."actor") = 22)
);
--> statement-breakpoint
CREATE TABLE "people_stats" (
	"project_id" text PRIMARY KEY NOT NULL,
	"generation" integer NOT NULL,
	"body" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"body_hash" text,
	"generated_at" timestamp with time zone,
	"daily_through" date,
	"first_seen_through" date,
	"incomplete_days" date[] DEFAULT '{}'::date[] NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "people_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "people_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "people_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "people_days" ADD CONSTRAINT "people_days_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "people_erased" ADD CONSTRAINT "people_erased_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "people_first_seen" ADD CONSTRAINT "people_first_seen_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "people_stats" ADD CONSTRAINT "people_stats_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_people_days_project_day" ON "people_days" USING btree ("project_id","day");--> statement-breakpoint
CREATE INDEX "idx_people_erased_erased_at" ON "people_erased" USING btree ("erased_at");--> statement-breakpoint
CREATE INDEX "idx_people_first_seen_last_day" ON "people_first_seen" USING btree ("last_day");--> statement-breakpoint
CREATE INDEX "idx_people_first_seen_project_first_day" ON "people_first_seen" USING btree ("project_id","generation","first_day");