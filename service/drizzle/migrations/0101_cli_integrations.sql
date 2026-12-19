CREATE TABLE "google_agent_account" (
	"id" text PRIMARY KEY NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"subject" text,
	"email" text,
	"client_id" text NOT NULL,
	"epoch" uuid DEFAULT gen_random_uuid() NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"credentials" text,
	"refresh_lease" timestamp with time zone,
	"flow" text,
	"state_hash" text,
	"expires_at" timestamp with time zone,
	CONSTRAINT "google_agent_account_state_hash_unique" UNIQUE("state_hash"),
	CONSTRAINT "google_agent_identity" UNIQUE("created_by_user_id","subject"),
	CONSTRAINT "google_agent_owned" UNIQUE("id","created_by_user_id")
);
--> statement-breakpoint
CREATE TABLE "google_agent_grant" (
	"account_id" text NOT NULL,
	"bud_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"service" text NOT NULL,
	"can_write" boolean NOT NULL,
	"machine_grants" uuid[] NOT NULL,
	"epoch" uuid NOT NULL,
	"version" uuid DEFAULT gen_random_uuid() NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "google_agent_grant_account_id_bud_id_service_pk" PRIMARY KEY("account_id","bud_id","service"),
	CONSTRAINT "google_agent_grant_valid" CHECK (cardinality("google_agent_grant"."machine_grants") > 0 and "google_agent_grant"."service" in ('calendar','gmail','drive') and (not "google_agent_grant"."can_write" or "google_agent_grant"."service" = 'gmail'))
);
--> statement-breakpoint
CREATE TABLE "google_agent_task" (
	"id" text PRIMARY KEY NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"account_id" text NOT NULL,
	"bud_id" text NOT NULL,
	"grant_id" uuid NOT NULL,
	"version" uuid NOT NULL,
	"invocation_id" text NOT NULL,
	"session_id" text NOT NULL,
	"generation" uuid NOT NULL,
	"binding_id" text NOT NULL,
	"request_id" text NOT NULL,
	"operation" text NOT NULL,
	"status" text NOT NULL,
	"proposal" text,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"decided_by" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "google_agent_task_valid" CHECK ("google_agent_task"."status" in ('review','approved','dispatching','denied','completed','unknown')
    and ("google_agent_task"."status" in ('review','approved')) = ("google_agent_task"."proposal" is not null)
    and ("google_agent_task"."status" <> 'approved' or "google_agent_task"."decided_by" is not null)),
	CONSTRAINT "google_agent_actor" CHECK ("google_agent_task"."decided_by" is null or "google_agent_task"."decided_by" = "google_agent_task"."created_by_user_id")
);
--> statement-breakpoint
ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_state";--> statement-breakpoint
ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_operation";--> statement-breakpoint
ALTER TABLE "google_agent_account" ADD CONSTRAINT "google_agent_account_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_agent_grant" ADD CONSTRAINT "google_grant_account_fk" FOREIGN KEY ("account_id","created_by_user_id") REFERENCES "public"."google_agent_account"("id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_agent_grant" ADD CONSTRAINT "google_grant_bud_fk" FOREIGN KEY ("bud_id","created_by_user_id") REFERENCES "public"."bud"("bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_agent_task" ADD CONSTRAINT "google_task_account_fk" FOREIGN KEY ("account_id","created_by_user_id") REFERENCES "public"."google_agent_account"("id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "google_agent_review_idx" ON "google_agent_task" USING btree ("created_by_user_id","status","expires_at");--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_state" CHECK ("terminal_cli_action"."state" in ('queued','ready','completed','denied','canceled','expired','pending','unknown')
    and ("terminal_cli_action"."state" in ('queued','ready')) = ("terminal_cli_action"."settled_at" is null)
    and ("terminal_cli_action"."state" <> 'ready' or "terminal_cli_action"."operation" in ('browser.exec','web.search','web.read','google.accounts','google.calendars','google.events','google.event','google.threads','google.thread','google.message','google.drafts','google.draft','google.labels','google.file','google.create-draft','google.star','google.resume','contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save','health.workouts','health.sleep'))
    and ("terminal_cli_action"."browser_images" is null or ("terminal_cli_action"."operation" = 'browser.exec' and "terminal_cli_action"."state" in ('completed','unknown')
      and jsonb_array_length("terminal_cli_action"."browser_images") between 1 and 2)));--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_operation" CHECK (case when "terminal_cli_action"."operation" in ('source.request','app.request') then
    "terminal_cli_action"."invocation_id" is not null and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null and "terminal_cli_action"."handoff_input" is null
    and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."permission_input" is not null)
    else "terminal_cli_action"."permission_input" is null and (("terminal_cli_action"."operation" = 'browser.handoff' and "terminal_cli_action"."invocation_id" is not null
      and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."handoff_input" is not null))
    or ("terminal_cli_action"."handoff_input" is null and (("terminal_cli_action"."operation" = 'context' and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" = 'receipt' and "terminal_cli_action"."target_request_id" is not null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" in ('browser.exec','web.search','web.read','google.accounts','google.calendars','google.events','google.event','google.threads','google.thread','google.message','google.drafts','google.draft','google.labels','google.file','google.create-draft','google.star','google.resume','contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save','health.workouts','health.sleep') and "terminal_cli_action"."invocation_id" is not null and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" in ('web_view.list','web_view.open','web_view.close','web_view.disable')
      and "terminal_cli_action"."target_request_id" is null and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."web_view_input" is not null))))) end);