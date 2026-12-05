-- Edited after generation: schema-qualified names removed so the migration runs in any DB_SCHEMA (ADR-002).
CREATE TYPE "role" AS ENUM('CANDIDATE', 'BOARD_ADMIN', 'CONTROLLER', 'FINANCE', 'SUBJECT_EXPERT', 'EVALUATOR', 'HELPDESK', 'INVIGILATOR', 'DEPARTMENT', 'HUB');--> statement-breakpoint
CREATE TABLE "app_user" (
	"id" uuid PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" "role" NOT NULL,
	"candidate_id" uuid,
	"department_id" text,
	"hub_id" text,
	"centre_shift_id" text,
	"disabled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "app_user_username_unique" UNIQUE("username"),
	CONSTRAINT "candidate_has_id" CHECK (("app_user"."role" = 'CANDIDATE') = ("app_user"."candidate_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "session_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "app_user"("id") ON DELETE no action ON UPDATE no action;