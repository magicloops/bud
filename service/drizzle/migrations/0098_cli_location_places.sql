ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_state";--> statement-breakpoint
ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_read_budget";--> statement-breakpoint
ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_operation";--> statement-breakpoint
ALTER TABLE "bud_data_decision" ADD COLUMN "can_save_places" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bud_data_grant" ADD COLUMN "can_save_places" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bud_data_decision" ADD CONSTRAINT "bud_data_decision_save" CHECK (not "bud_data_decision"."can_save_places" or ("bud_data_decision"."allowed" and "bud_data_decision"."version" > 0 and "bud_data_decision"."source" = 'location'));--> statement-breakpoint
ALTER TABLE "bud_data_grant" ADD CONSTRAINT "bud_data_grant_save" CHECK (not "bud_data_grant"."can_save_places" or ("bud_data_grant"."allowed" and "bud_data_grant"."version" > 0 and "bud_data_grant"."source" = 'location'));--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_state" CHECK ("terminal_cli_action"."state" in ('queued','ready','completed','denied','canceled','expired','pending','unknown')
    and ("terminal_cli_action"."state" in ('queued','ready')) = ("terminal_cli_action"."settled_at" is null)
    and ("terminal_cli_action"."state" <> 'ready' or "terminal_cli_action"."operation" in ('browser.exec','contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save'))
    and ("terminal_cli_action"."browser_images" is null or ("terminal_cli_action"."operation" = 'browser.exec' and "terminal_cli_action"."state" in ('completed','unknown')
      and jsonb_array_length("terminal_cli_action"."browser_images") between 1 and 2)));--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_read_budget" CHECK (case when "terminal_cli_action"."operation" in ('contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save')
    and "terminal_cli_action"."state" = 'completed' then "terminal_cli_action"."read_rows" is not null and "terminal_cli_action"."read_rows" >= 0 and "terminal_cli_action"."read_bytes" is not null and "terminal_cli_action"."read_bytes" > 0
    else "terminal_cli_action"."read_rows" is null and "terminal_cli_action"."read_bytes" is null end);--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_operation" CHECK (("terminal_cli_action"."operation" = 'browser.handoff' and "terminal_cli_action"."invocation_id" is not null
      and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."handoff_input" is not null))
    or ("terminal_cli_action"."handoff_input" is null and (("terminal_cli_action"."operation" = 'context' and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" = 'receipt' and "terminal_cli_action"."target_request_id" is not null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" in ('browser.exec','contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save') and "terminal_cli_action"."invocation_id" is not null and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" in ('web_view.list','web_view.open','web_view.close','web_view.disable')
      and "terminal_cli_action"."target_request_id" is null and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."web_view_input" is not null)))));