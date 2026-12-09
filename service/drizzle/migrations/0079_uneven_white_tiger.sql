CREATE TABLE "thread_wait" (
	"id" text PRIMARY KEY NOT NULL,
	"waiting_invocation_id" text NOT NULL,
	"waiting_thread_id" uuid NOT NULL,
	"call_id" text NOT NULL,
	"target_invocation_id" text NOT NULL,
	"target_thread_id" uuid NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"tool_client_id" uuid NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "thread_wait_call_key" UNIQUE("waiting_invocation_id","call_id"),
	CONSTRAINT "thread_wait_status_check" CHECK ("thread_wait"."status" in ('waiting','resolved','superseded','canceled'))
);
--> statement-breakpoint
ALTER TABLE "agent_invocation" DROP CONSTRAINT "agent_invocation_origin_check";--> statement-breakpoint
ALTER TABLE "agent_invocation" ADD COLUMN "source_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_invocation" ADD COLUMN "source_invocation_id" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "fork_call_id" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "cancel_with_creator" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "thread_wait" ADD CONSTRAINT "thread_wait_waiting_invocation_id_agent_invocation_id_fk" FOREIGN KEY ("waiting_invocation_id") REFERENCES "public"."agent_invocation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_wait" ADD CONSTRAINT "thread_wait_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "auth"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "thread_wait_live_idx" ON "thread_wait" USING btree ("waiting_invocation_id") WHERE "thread_wait"."status" = 'waiting';--> statement-breakpoint
CREATE INDEX "thread_wait_target_idx" ON "thread_wait" USING btree ("target_invocation_id");--> statement-breakpoint
CREATE INDEX "thread_wait_owner_idx" ON "thread_wait" USING btree ("created_by_user_id","status");--> statement-breakpoint
CREATE INDEX "agent_invocation_source_thread_idx" ON "agent_invocation" USING btree ("source_thread_id","thread_id","created_at");--> statement-breakpoint
ALTER TABLE "agent_invocation" ADD CONSTRAINT "agent_invocation_origin_check" CHECK ("agent_invocation"."origin" in ('human','automation','agent'));