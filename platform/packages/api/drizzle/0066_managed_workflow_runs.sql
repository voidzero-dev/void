CREATE TABLE "workflow_runs" (
	"project_id" text NOT NULL,
	"workflow" text NOT NULL,
	"instance_id" text NOT NULL,
	"deployment_id" text NOT NULL,
	"checked_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_runs_project_id_workflow_instance_id_pk" PRIMARY KEY("project_id","workflow","instance_id")
);
--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_deployment_id_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_runs_deployment_idx" ON "workflow_runs" USING btree ("deployment_id");--> statement-breakpoint
CREATE INDEX "workflow_runs_checked_idx" ON "workflow_runs" USING btree ("checked_at");