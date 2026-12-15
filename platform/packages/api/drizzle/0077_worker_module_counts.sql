ALTER TABLE "projects" ADD COLUMN "worker_module_checks" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "worker_module_collections" integer DEFAULT 0 NOT NULL;