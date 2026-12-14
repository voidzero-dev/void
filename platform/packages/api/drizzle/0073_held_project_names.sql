CREATE TABLE "held_project_names" (
	"name" text PRIMARY KEY NOT NULL,
	"former_owner_id" text NOT NULL,
	"held_until" timestamp with time zone NOT NULL
);
