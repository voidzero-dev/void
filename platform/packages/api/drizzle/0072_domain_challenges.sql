CREATE TABLE "domain_challenges" (
	"project_id" text NOT NULL,
	"hostname" text NOT NULL,
	"token" text NOT NULL,
	"approved_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "domain_challenges_project_id_hostname_pk" PRIMARY KEY("project_id","hostname")
);
--> statement-breakpoint
ALTER TABLE "domain_challenges" ADD CONSTRAINT "domain_challenges_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;