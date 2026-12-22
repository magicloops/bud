ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_operation";--> statement-breakpoint
ALTER TABLE "data_access_request" ALTER COLUMN "proxied_site_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "data_source_request" ADD COLUMN "machine_id" text;--> statement-breakpoint
ALTER TABLE "data_source_request" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "data_source_request" ADD COLUMN "answered_by_user_id" text;--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD COLUMN "permission_input" jsonb;--> statement-breakpoint
ALTER TABLE "data_source_request" ADD CONSTRAINT "data_source_request_answered_by_user_id_user_id_fk" FOREIGN KEY ("answered_by_user_id") REFERENCES "auth"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_access_request" ADD CONSTRAINT "data_access_destination" CHECK (case when "data_access_request"."proxied_site_id" is null then
    coalesce("data_access_request"."definition"->'destination'->>'installation','') <> '' and not ("data_access_request"."definition"->'destination' ? 'proxied_site_id')
    else coalesce("data_access_request"."definition"->'destination'->>'proxied_site_id','') = "data_access_request"."proxied_site_id" end);--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_operation" CHECK (case when "terminal_cli_action"."operation" in ('source.request','app.request') then
    "terminal_cli_action"."invocation_id" is not null and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null and "terminal_cli_action"."handoff_input" is null
    and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."permission_input" is not null)
    else "terminal_cli_action"."permission_input" is null and (("terminal_cli_action"."operation" = 'browser.handoff' and "terminal_cli_action"."invocation_id" is not null
      and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."handoff_input" is not null))
    or ("terminal_cli_action"."handoff_input" is null and (("terminal_cli_action"."operation" = 'context' and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" = 'receipt' and "terminal_cli_action"."target_request_id" is not null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" in ('browser.exec','contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save','health.workouts','health.sleep') and "terminal_cli_action"."invocation_id" is not null and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" in ('web_view.list','web_view.open','web_view.close','web_view.disable')
      and "terminal_cli_action"."target_request_id" is null and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."web_view_input" is not null))))) end);