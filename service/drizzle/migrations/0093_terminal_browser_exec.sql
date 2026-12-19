ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_state";--> statement-breakpoint
ALTER TABLE "terminal_cli_action" DROP CONSTRAINT "cli_action_operation";--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD COLUMN "browser_images" jsonb;--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_state" CHECK ("terminal_cli_action"."state" in ('queued','ready','completed','denied','canceled','expired','pending','unknown')
    and ("terminal_cli_action"."state" in ('queued','ready')) = ("terminal_cli_action"."settled_at" is null)
    and ("terminal_cli_action"."state" <> 'ready' or "terminal_cli_action"."operation" = 'browser.exec')
    and ("terminal_cli_action"."browser_images" is null or ("terminal_cli_action"."operation" = 'browser.exec' and "terminal_cli_action"."state" in ('completed','unknown')
      and jsonb_array_length("terminal_cli_action"."browser_images") between 1 and 2)));--> statement-breakpoint
ALTER TABLE "terminal_cli_action" ADD CONSTRAINT "cli_action_operation" CHECK (("terminal_cli_action"."operation" = 'context' and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" = 'receipt' and "terminal_cli_action"."target_request_id" is not null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" = 'browser.exec' and "terminal_cli_action"."invocation_id" is not null and "terminal_cli_action"."target_request_id" is null and "terminal_cli_action"."web_view_input" is null)
    or ("terminal_cli_action"."operation" in ('web_view.list','web_view.open','web_view.close','web_view.disable')
      and "terminal_cli_action"."target_request_id" is null and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."web_view_input" is not null)));