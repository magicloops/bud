CREATE TABLE "thread_wait" (
	"id" text PRIMARY KEY NOT NULL,
	"waiting_thread_id" uuid NOT NULL,
	"waiting_invocation_id" text NOT NULL,
	"call_id" text NOT NULL,
	"tool_client_id" uuid NOT NULL,
	"until" text DEFAULT 'all' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"delivered_invocation_id" text,
	"delivered_message_id" uuid,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "thread_wait_call_key" UNIQUE("waiting_invocation_id","call_id"),
	CONSTRAINT "thread_wait_owner_key" UNIQUE("id","created_by_user_id"),
	CONSTRAINT "thread_wait_status_check" CHECK ("thread_wait"."status" in ('pending','delivered','canceled')),
	CONSTRAINT "thread_wait_until_check" CHECK ("thread_wait"."until" in ('all','first'))
);
--> statement-breakpoint
CREATE TABLE "thread_wait_target" (
	"wait_id" text NOT NULL,
	"position" integer NOT NULL,
	"target_invocation_id" text NOT NULL,
	"target_thread_id" uuid NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	CONSTRAINT "thread_wait_target_wait_id_position_pk" PRIMARY KEY("wait_id","position"),
	CONSTRAINT "thread_wait_target_key" UNIQUE("wait_id","target_invocation_id")
);
--> statement-breakpoint
ALTER TABLE "thread_wait" ADD CONSTRAINT "thread_wait_waiting_invocation_id_agent_invocation_id_fk" FOREIGN KEY ("waiting_invocation_id") REFERENCES "public"."agent_invocation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_wait" ADD CONSTRAINT "thread_wait_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "auth"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_wait_target" ADD CONSTRAINT "thread_wait_target_wait_owner_fk" FOREIGN KEY ("wait_id","created_by_user_id") REFERENCES "public"."thread_wait"("id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thread_wait_waiting_idx" ON "thread_wait" USING btree ("created_by_user_id","waiting_thread_id","status");--> statement-breakpoint
CREATE INDEX "thread_wait_target_invocation_idx" ON "thread_wait_target" USING btree ("target_invocation_id");--> statement-breakpoint
CREATE INDEX "thread_wait_target_thread_idx" ON "thread_wait_target" USING btree ("target_thread_id");