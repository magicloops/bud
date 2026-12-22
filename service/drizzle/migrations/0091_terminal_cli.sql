CREATE TABLE "terminal_cli_action" (
	"machine_id" text NOT NULL,
	"request_id" text NOT NULL,
	"session_id" text NOT NULL,
	"binding_id" text NOT NULL,
	"shell_generation" text NOT NULL,
	"transport_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"bud_id" text NOT NULL,
	"generation" uuid NOT NULL,
	"invocation_id" text,
	"worker_id" text,
	"fence" integer,
	"operation" text NOT NULL,
	"target_request_id" text,
	"fingerprint" text NOT NULL,
	"state" text NOT NULL,
	"outcome_ref" text,
	"deadline" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	CONSTRAINT "cli_action_pk" PRIMARY KEY("machine_id","request_id"),
	CONSTRAINT "cli_action_lease" CHECK (num_nonnulls("terminal_cli_action"."invocation_id","terminal_cli_action"."fence","terminal_cli_action"."worker_id") in (0,3)),
	CONSTRAINT "cli_action_state" CHECK ("terminal_cli_action"."state" in ('queued','completed','denied','canceled','expired','pending','unknown')
    and ("terminal_cli_action"."state" = 'queued') = ("terminal_cli_action"."settled_at" is null)),
	CONSTRAINT "cli_action_operation" CHECK (("terminal_cli_action"."operation" = 'context' and "terminal_cli_action"."target_request_id" is null)
    or ("terminal_cli_action"."operation" = 'receipt' and "terminal_cli_action"."target_request_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "terminal_cli_binding" (
	"session_id" text PRIMARY KEY NOT NULL,
	"binding_id" text NOT NULL,
	"shell_generation" text NOT NULL,
	"transport_id" text NOT NULL,
	"thread_id" uuid NOT NULL,
	"bud_id" text NOT NULL,
	"machine_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text
);
--> statement-breakpoint
CREATE TABLE "terminal_cli_epoch" (
	"thread_id" uuid PRIMARY KEY NOT NULL,
	"generation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text
);
--> statement-breakpoint
ALTER TABLE "terminal_cli_binding" ADD CONSTRAINT "cli_binding_terminal_fk" FOREIGN KEY ("session_id") REFERENCES "public"."terminal_session"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal_cli_binding" ADD CONSTRAINT "cli_binding_transport_fk" FOREIGN KEY ("transport_id") REFERENCES "public"."transport_session"("transport_session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal_cli_binding" ADD CONSTRAINT "cli_binding_grant_fk" FOREIGN KEY ("bud_id","machine_id") REFERENCES "public"."bud_machine"("bud_id","machine_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal_cli_binding" ADD CONSTRAINT "cli_binding_thread_fk" FOREIGN KEY ("thread_id","bud_id","created_by_user_id") REFERENCES "public"."thread"("thread_id","bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "terminal_cli_epoch" ADD CONSTRAINT "cli_epoch_thread_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."thread"("thread_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cli_worker_queue_idx" ON "terminal_cli_action" USING btree ("worker_id","created_at") WHERE "terminal_cli_action"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "cli_expiry_idx" ON "terminal_cli_action" USING btree ("deadline") WHERE "terminal_cli_action"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "cli_invocation_idx" ON "terminal_cli_action" USING btree ("invocation_id","created_at");--> statement-breakpoint
CREATE INDEX "cli_terminal_idx" ON "terminal_cli_action" USING btree ("session_id","created_at");--> statement-breakpoint
CREATE INDEX "cli_machine_idx" ON "terminal_cli_action" USING btree ("machine_id","created_at");--> statement-breakpoint
CREATE INDEX "cli_binding_transport_idx" ON "terminal_cli_binding" USING btree ("transport_id");--> statement-breakpoint
CREATE INDEX "cli_binding_thread_idx" ON "terminal_cli_binding" USING btree ("thread_id");
--> statement-breakpoint
-- Terminal CLI triggers. Also installed by the local push script.
CREATE OR REPLACE FUNCTION bud_rotate_terminal_cli() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  target uuid;
  owner_id text;
  tenant text;
BEGIN
  IF TG_TABLE_NAME = 'agent_invocation' THEN
    IF TG_OP = 'UPDATE' AND
      (OLD.status, OLD.reserves_thread, OLD.worker_id, OLD.fence, OLD.cancel_requested_at, OLD.origin)
      IS NOT DISTINCT FROM
      (NEW.status, NEW.reserves_thread, NEW.worker_id, NEW.fence, NEW.cancel_requested_at, NEW.origin)
    THEN RETURN NULL; END IF;
    target := coalesce(NEW.thread_id, OLD.thread_id);
  ELSE
    IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
    target := coalesce(NEW.waiting_thread_id, OLD.waiting_thread_id);
  END IF;
  IF TG_OP = 'DELETE' THEN
    UPDATE terminal_cli_epoch SET generation = gen_random_uuid() WHERE thread_id = target;
  ELSE
    owner_id := NEW.created_by_user_id;
    tenant := NEW.tenant_id;
    INSERT INTO terminal_cli_epoch(thread_id,created_by_user_id,tenant_id)
      VALUES(target,owner_id,tenant)
      ON CONFLICT(thread_id) DO UPDATE SET generation = gen_random_uuid();
  END IF;
  PERFORM pg_notify('bud_terminal_cli', 'epoch:' || target::text);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER cli_invocation_epoch
AFTER INSERT OR DELETE OR UPDATE OF status, reserves_thread, worker_id, fence, cancel_requested_at, origin
ON agent_invocation FOR EACH ROW EXECUTE FUNCTION bud_rotate_terminal_cli();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER cli_wait_epoch AFTER INSERT OR DELETE OR UPDATE OF status
ON thread_wait FOR EACH ROW EXECUTE FUNCTION bud_rotate_terminal_cli();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bud_retire_terminal_cli() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_TABLE_NAME = 'terminal_session' THEN
    DELETE FROM terminal_cli_binding WHERE session_id = NEW.session_id;
  ELSE
    DELETE FROM terminal_cli_binding WHERE transport_id = NEW.transport_session_id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER cli_terminal_retired AFTER UPDATE OF state, closed_at, lost_at ON terminal_session
FOR EACH ROW WHEN (NEW.state IN ('lost','closed','pending','creating') OR NEW.closed_at IS NOT NULL OR NEW.lost_at IS NOT NULL)
EXECUTE FUNCTION bud_retire_terminal_cli();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER cli_transport_retired AFTER UPDATE OF status, closed_at ON transport_session
FOR EACH ROW WHEN (NEW.status <> 'active' OR NEW.closed_at IS NOT NULL)
EXECUTE FUNCTION bud_retire_terminal_cli();
