CREATE TABLE "bud_data_decision" (
	"id" text PRIMARY KEY NOT NULL,
	"bud_id" text NOT NULL,
	"source" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"decided_by_user_id" text NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer NOT NULL,
	"allowed" boolean NOT NULL,
	"grant_ids" jsonb NOT NULL,
	CONSTRAINT "bud_data_decision_actor" CHECK ("bud_data_decision"."decided_by_user_id" = "bud_data_decision"."created_by_user_id")
);
--> statement-breakpoint
CREATE TABLE "bud_data_grant" (
	"bud_id" text NOT NULL,
	"source" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	"version" integer NOT NULL,
	"allowed" boolean NOT NULL,
	CONSTRAINT "bud_data_grant_pk" PRIMARY KEY("bud_id","source","created_by_user_id"),
	CONSTRAINT "bud_data_grant_valid" CHECK ("bud_data_grant"."version" >= 0 and "bud_data_grant"."source" in ('contacts','location','health'))
);
--> statement-breakpoint
CREATE TABLE "bud_data_machine" (
	"bud_id" text NOT NULL,
	"source" text NOT NULL,
	"machine_id" text NOT NULL,
	"grant_id" uuid NOT NULL,
	"created_by_user_id" text NOT NULL,
	"tenant_id" text,
	CONSTRAINT "bud_data_machine_pk" PRIMARY KEY("bud_id","machine_id","source")
);
--> statement-breakpoint
ALTER TABLE "bud_machine" ADD COLUMN "grant_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "request_id" text;--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "channel" text;--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "bud_id" text;--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "machine_id" text;--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "invocation_id" text;--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "terminal_session_id" text;--> statement-breakpoint
ALTER TABLE "data_access_log" ADD COLUMN "automation_ids" jsonb;--> statement-breakpoint
ALTER TABLE "bud_data_grant" ADD CONSTRAINT "bud_data_grant_bud_fk" FOREIGN KEY ("bud_id","created_by_user_id") REFERENCES "public"."bud"("bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bud_data_machine" ADD CONSTRAINT "bud_data_machine_policy_fk" FOREIGN KEY ("bud_id","source","created_by_user_id") REFERENCES "public"."bud_data_grant"("bud_id","source","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bud_data_machine" ADD CONSTRAINT "bud_data_machine_grant_fk" FOREIGN KEY ("bud_id","machine_id") REFERENCES "public"."bud_machine"("bud_id","machine_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bud_data_decision_history" ON "bud_data_decision" USING btree ("created_by_user_id","source","decided_at");--> statement-breakpoint
-- Existing Buds retain service access during the per-family cutover.
-- No machine is selected until the owner reviews the decision.
INSERT INTO bud_data_grant (bud_id, source, created_by_user_id, tenant_id, version, allowed)
SELECT b.bud_id, s.source, b.created_by_user_id, b.tenant_id, 0, true
FROM bud b JOIN agent_data_grant a USING (created_by_user_id)
CROSS JOIN (VALUES ('contacts'), ('health'), ('location')) s(source)
WHERE b.deleted_at IS NULL AND a.scopes ? (s.source || '.read')
ON CONFLICT DO NOTHING;
