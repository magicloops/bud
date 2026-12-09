-- Phase 2b of plan/bud-agent-architecture. Generated, with the primary key
-- change on thread_web_view completed by hand (drizzle-kit cannot name the old
-- key). Additive otherwise: a table for terminal closes owed to a machine, a
-- Bud's default model, and a soft delete for Buds.
CREATE TABLE "terminal_pending_close" (
	"machine_id" text NOT NULL,
	"session_id" text NOT NULL,
	"reason" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_sent_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "terminal_pending_close_pk" PRIMARY KEY("machine_id","session_id")
);
--> statement-breakpoint
-- A thread's web views are keyed by thread and site (was: one per thread), so a
-- thread whose Bud uses several machines can attach a site on each. Existing
-- rows already satisfy the wider key.
ALTER TABLE "thread_web_view" DROP CONSTRAINT "thread_web_view_pkey";--> statement-breakpoint
ALTER TABLE "thread_web_view" ADD CONSTRAINT "thread_web_view_pk" PRIMARY KEY("thread_id","proxied_site_id");--> statement-breakpoint
ALTER TABLE "bud" ADD COLUMN "default_model_id" text;--> statement-breakpoint
ALTER TABLE "bud" ADD COLUMN "default_reasoning_effort" text;--> statement-breakpoint
ALTER TABLE "bud" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "terminal_pending_close" ADD CONSTRAINT "terminal_pending_close_machine_id_machine_machine_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machine"("machine_id") ON DELETE cascade ON UPDATE no action;