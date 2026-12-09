-- Phase 2a of plan/bud-agent-architecture: split `bud` into `machine` and `bud`.
--
-- Before this migration a `bud` row is a claimed daemon install. After it,
-- that row is a `machine` (same id values, because installed daemons keep
-- theirs in an identity file) and `bud` is the agent a thread talks to (new
-- ids). Every existing machine gets one Bud with a default grant to it, and
-- threads stay under the Bud made from their machine.
--
-- Hand-written. The order matters: rename first so machine-meaning foreign
-- keys follow the table, then create the new `bud` and rewrite the columns
-- that carry `bud_id` as thread identity.

-- 1. Owners. A thread with no owner takes its device's owner; a device with no
--    owner is an unclaimed dev enrollment that nobody can see, and goes.
UPDATE "thread" t SET "created_by_user_id" = b."created_by_user_id"
  FROM "bud" b WHERE b."bud_id" = t."bud_id" AND t."created_by_user_id" IS NULL AND b."created_by_user_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "bud" WHERE "created_by_user_id" IS NULL;--> statement-breakpoint
DELETE FROM "thread" WHERE "created_by_user_id" IS NULL;--> statement-breakpoint

-- 2. Triggers and functions that name the old shape. Recreated in step 11.
DROP TRIGGER "browser_claim_retirement" ON "bud";--> statement-breakpoint
DROP TRIGGER "browser_state_bud" ON "bud";--> statement-breakpoint
DROP TRIGGER "bud_thread_owner_changed" ON "bud";--> statement-breakpoint
DROP TRIGGER "browser_state_session" ON "browser_session";--> statement-breakpoint
DROP TRIGGER "browser_state_handoff" ON "browser_handoff";--> statement-breakpoint
DROP TRIGGER "browser_state_resource" ON "browser_resource";--> statement-breakpoint
DROP TRIGGER "browser_state_thread" ON "thread";--> statement-breakpoint
DROP FUNCTION "retire_bud_browser_claim"();--> statement-breakpoint

-- 3. The device table becomes `machine`. Foreign keys that reference it follow
--    the rename, which is right for every machine-meaning column.
ALTER TABLE "bud" RENAME TO "machine";--> statement-breakpoint
ALTER TABLE "machine" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "machine" RENAME CONSTRAINT "bud_pkey" TO "machine_pkey";--> statement-breakpoint
ALTER INDEX "bud_installation_id_idx" RENAME TO "machine_installation_id_idx";--> statement-breakpoint
ALTER TABLE "machine" ALTER COLUMN "created_by_user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "machine" ADD CONSTRAINT "machine_owner_key" UNIQUE("machine_id","created_by_user_id");--> statement-breakpoint
CREATE INDEX "machine_owner_idx" ON "machine" USING btree ("created_by_user_id","created_at");--> statement-breakpoint

-- 4. Machine-meaning columns: `bud_id` -> `machine_id`, with their constraint
--    and index names.
ALTER TABLE "device_auth_flow" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "device_auth_flow" RENAME CONSTRAINT "device_auth_flow_bud_id_bud_bud_id_fk" TO "device_auth_flow_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER TABLE "device_install_claim" RENAME COLUMN "redeemed_bud_id" TO "redeemed_machine_id";--> statement-breakpoint
ALTER TABLE "device_install_claim" RENAME CONSTRAINT "device_install_claim_redeemed_bud_id_bud_bud_id_fk" TO "device_install_claim_redeemed_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "device_install_claim_redeemed_bud_idx" RENAME TO "device_install_claim_redeemed_machine_idx";--> statement-breakpoint
ALTER TABLE "terminal_session" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "terminal_session" RENAME CONSTRAINT "terminal_session_bud_id_bud_bud_id_fk" TO "terminal_session_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "terminal_session_bud_state_idx" RENAME TO "terminal_session_machine_state_idx";--> statement-breakpoint
ALTER TABLE "terminal_command" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER INDEX "terminal_command_bud_idx" RENAME TO "terminal_command_machine_idx";--> statement-breakpoint
ALTER TABLE "device_session" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "device_session" RENAME CONSTRAINT "device_session_bud_id_bud_bud_id_fk" TO "device_session_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "device_session_bud_status_idx" RENAME TO "device_session_machine_status_idx";--> statement-breakpoint
ALTER TABLE "transport_session" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "transport_session" RENAME CONSTRAINT "transport_session_bud_id_bud_bud_id_fk" TO "transport_session_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "transport_session_bud_kind_status_idx" RENAME TO "transport_session_machine_kind_status_idx";--> statement-breakpoint
ALTER TABLE "bud_operation" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "bud_operation" RENAME CONSTRAINT "bud_operation_bud_id_bud_bud_id_fk" TO "bud_operation_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "bud_operation_bud_state_idx" RENAME TO "bud_operation_machine_state_idx";--> statement-breakpoint
ALTER TABLE "bud_stream" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "bud_stream" RENAME CONSTRAINT "bud_stream_bud_id_bud_bud_id_fk" TO "bud_stream_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "bud_stream_bud_state_idx" RENAME TO "bud_stream_machine_state_idx";--> statement-breakpoint
ALTER TABLE "proxy_session" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "proxy_session" RENAME CONSTRAINT "proxy_session_bud_id_bud_bud_id_fk" TO "proxy_session_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "proxy_session_bud_state_idx" RENAME TO "proxy_session_machine_state_idx";--> statement-breakpoint
ALTER TABLE "proxied_site" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "proxied_site" RENAME CONSTRAINT "proxied_site_bud_id_bud_bud_id_fk" TO "proxied_site_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "proxied_site_bud_enabled_idx" RENAME TO "proxied_site_machine_enabled_idx";--> statement-breakpoint
ALTER TABLE "thread_web_view" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "thread_web_view" RENAME CONSTRAINT "thread_web_view_bud_id_bud_bud_id_fk" TO "thread_web_view_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_grant" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_grant" RENAME CONSTRAINT "proxied_site_viewer_grant_bud_id_bud_bud_id_fk" TO "proxied_site_viewer_grant_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_session" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "proxied_site_viewer_session" RENAME CONSTRAINT "proxied_site_viewer_session_bud_id_bud_bud_id_fk" TO "proxied_site_viewer_session_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER TABLE "file_session" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "file_session" RENAME CONSTRAINT "file_session_bud_id_bud_bud_id_fk" TO "file_session_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "file_session_bud_state_idx" RENAME TO "file_session_machine_state_idx";--> statement-breakpoint
ALTER TABLE "audit_event" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "audit_event" RENAME CONSTRAINT "audit_event_bud_id_bud_bud_id_fk" TO "audit_event_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "audit_event_bud_idx" RENAME TO "audit_event_machine_idx";--> statement-breakpoint
ALTER TABLE "browser_resource" RENAME COLUMN "bud_id" TO "machine_id";--> statement-breakpoint
ALTER TABLE "browser_resource" RENAME CONSTRAINT "browser_resource_bud_id_bud_bud_id_fk" TO "browser_resource_machine_id_machine_machine_id_fk";--> statement-breakpoint
ALTER INDEX "browser_resource_active_bud_idx" RENAME TO "browser_resource_active_machine_idx";--> statement-breakpoint

-- 5. Tables that carry a Bud as thread identity and also name a machine get
--    the machine as its own column. Until step 8 `bud_id` still holds the
--    machine id, so this copy is exact.
ALTER TABLE "data_access_request" ADD COLUMN "machine_id" text;--> statement-breakpoint
UPDATE "data_access_request" SET "machine_id" = "bud_id";--> statement-breakpoint
ALTER TABLE "data_access_request" ALTER COLUMN "machine_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "browser_session" ADD COLUMN "machine_id" text;--> statement-breakpoint
UPDATE "browser_session" SET "machine_id" = "bud_id";--> statement-breakpoint
ALTER TABLE "browser_session" ALTER COLUMN "machine_id" SET NOT NULL;--> statement-breakpoint

-- 6. The new `bud`, and the map from (machine, owner) to its Bud. A machine
--    yields one Bud for its owner. A user who still has threads on a machine
--    that someone else re-claimed gets a Bud of their own with no grant, so
--    "thread owner = Bud owner" holds for every row.
CREATE FUNCTION "bud_split_new_id"(at timestamptz) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  ms bigint := floor(extract(epoch FROM at) * 1000);
  id text := '';
BEGIN
  -- A ULID: 10 characters of time, 16 of randomness, Crockford base32.
  FOR i IN REVERSE 9..0 LOOP id := id || substr(alphabet, 1 + ((ms >> (5 * i)) & 31)::int, 1); END LOOP;
  FOR i IN 1..16 LOOP id := id || substr(alphabet, 1 + floor(random() * 32)::int, 1); END LOOP;
  RETURN 'bud_' || id;
END $$;--> statement-breakpoint
CREATE TABLE "bud_split_map" ("machine_id" text NOT NULL, "owner" text NOT NULL, "bud_id" text NOT NULL, "owns_machine" boolean NOT NULL, PRIMARY KEY ("machine_id","owner"));--> statement-breakpoint
INSERT INTO "bud_split_map" ("machine_id","owner","bud_id","owns_machine")
  SELECT m."machine_id", m."created_by_user_id", "bud_split_new_id"(m."created_at"), true FROM "machine" m;--> statement-breakpoint
INSERT INTO "bud_split_map" ("machine_id","owner","bud_id","owns_machine")
  SELECT d."bud_id", d."created_by_user_id", "bud_split_new_id"(d."first_at"), false
  FROM (SELECT t."bud_id", t."created_by_user_id", min(t."created_at") AS "first_at" FROM "thread" t GROUP BY 1, 2) d
  ON CONFLICT DO NOTHING;--> statement-breakpoint
CREATE TABLE "bud" (
	"bud_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"accent_color" text,
	"origin_machine_id" text,
	"tenant_id" text,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bud_owner_key" UNIQUE("bud_id","created_by_user_id")
);--> statement-breakpoint
INSERT INTO "bud" ("bud_id","name","accent_color","origin_machine_id","tenant_id","created_by_user_id","created_at")
  SELECT p."bud_id", coalesce(nullif(btrim(m."display_name"), ''), m."name"),
    CASE WHEN p."owns_machine" THEN m."accent_color" END, m."machine_id",
    CASE WHEN p."owns_machine" THEN m."tenant_id" END, p."owner", m."created_at"
  FROM "bud_split_map" p JOIN "machine" m ON m."machine_id" = p."machine_id";--> statement-breakpoint
ALTER TABLE "bud" ADD CONSTRAINT "bud_origin_machine_id_machine_machine_id_fk" FOREIGN KEY ("origin_machine_id") REFERENCES "public"."machine"("machine_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bud_owner_idx" ON "bud" USING btree ("created_by_user_id","created_at");--> statement-breakpoint

-- 7. Grants: each machine's own Bud may use it, as its default.
CREATE TABLE "bud_machine" (
	"bud_id" text NOT NULL,
	"machine_id" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"tenant_id" text,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bud_machine_pk" PRIMARY KEY("bud_id","machine_id")
);--> statement-breakpoint
ALTER TABLE "bud_machine" ADD CONSTRAINT "bud_machine_bud_owner_fk" FOREIGN KEY ("bud_id","created_by_user_id") REFERENCES "public"."bud"("bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bud_machine" ADD CONSTRAINT "bud_machine_machine_owner_fk" FOREIGN KEY ("machine_id","created_by_user_id") REFERENCES "public"."machine"("machine_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bud_machine_default_idx" ON "bud_machine" USING btree ("bud_id") WHERE "bud_machine"."is_default";--> statement-breakpoint
CREATE INDEX "bud_machine_machine_idx" ON "bud_machine" USING btree ("machine_id");--> statement-breakpoint
INSERT INTO "bud_machine" ("bud_id","machine_id","is_default","tenant_id","created_by_user_id","created_at")
  SELECT p."bud_id", m."machine_id", true, m."tenant_id", m."created_by_user_id", m."created_at"
  FROM "bud_split_map" p JOIN "machine" m ON m."machine_id" = p."machine_id" WHERE p."owns_machine";--> statement-breakpoint

-- 8. Thread identity. Drop the composite keys around `bud_id`, rewrite it to
--    the new Bud ids, then put the keys back unchanged.
ALTER TABLE "thread" DROP CONSTRAINT "thread_bud_id_bud_bud_id_fk";--> statement-breakpoint
ALTER TABLE "agent_invocation" DROP CONSTRAINT "agent_invocation_thread_owner_fk";--> statement-breakpoint
ALTER TABLE "web_retrieval_request" DROP CONSTRAINT "web_retrieval_request_thread_fk";--> statement-breakpoint
ALTER TABLE "web_retrieval_artifact" DROP CONSTRAINT "web_retrieval_artifact_thread_fk";--> statement-breakpoint
ALTER TABLE "browser_session" DROP CONSTRAINT "browser_session_thread_owner_fk";--> statement-breakpoint
ALTER TABLE "browser_session" DROP CONSTRAINT "browser_session_resource_owner_fk";--> statement-breakpoint
ALTER TABLE "browser_handoff" DROP CONSTRAINT "browser_handoff_session_owner_fk";--> statement-breakpoint
ALTER TABLE "browser_handoff" DROP CONSTRAINT "browser_handoff_invocation_owner_fk";--> statement-breakpoint
ALTER TABLE "browser_viewer_visit" DROP CONSTRAINT "browser_viewer_visit_session_fk";--> statement-breakpoint
ALTER TABLE "data_access_request" DROP CONSTRAINT "data_access_request_invocation_fk";--> statement-breakpoint
ALTER TABLE "data_access_request" DROP CONSTRAINT "data_access_request_site_fk";--> statement-breakpoint
ALTER TABLE "data_source_request" DROP CONSTRAINT "data_source_request_invocation_fk";--> statement-breakpoint
ALTER TABLE "automation_proposal" DROP CONSTRAINT "automation_proposal_invocation_fk";--> statement-breakpoint
ALTER TABLE "automation_bootstrap_proposal" DROP CONSTRAINT "bootstrap_proposal_invocation_fk";--> statement-breakpoint
-- The rewrite touches every thread and invocation; none of it is a change a
-- client should hear about.
ALTER TABLE "thread" DISABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "agent_invocation" DISABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "data_access_request" DISABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "data_source_request" DISABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "automation_proposal" DISABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "automation_bootstrap_proposal" DISABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "browser_handoff" DISABLE TRIGGER USER;--> statement-breakpoint
UPDATE "thread" t SET "bud_id" = p."bud_id" FROM "bud_split_map" p
  WHERE p."machine_id" = t."bud_id" AND p."owner" = t."created_by_user_id";--> statement-breakpoint
UPDATE "agent_invocation" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "data_access_request" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "data_source_request" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "automation_proposal" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "automation_bootstrap_proposal" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "web_retrieval_request" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "web_retrieval_artifact" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "browser_session" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "browser_handoff" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
UPDATE "browser_viewer_visit" x SET "bud_id" = t."bud_id" FROM "thread" t WHERE t."thread_id" = x."thread_id";--> statement-breakpoint
ALTER TABLE "thread" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "agent_invocation" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "data_access_request" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "data_source_request" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "automation_proposal" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "automation_bootstrap_proposal" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "browser_handoff" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "thread" ALTER COLUMN "created_by_user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_bud_id_bud_bud_id_fk" FOREIGN KEY ("bud_id") REFERENCES "public"."bud"("bud_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_invocation" ADD CONSTRAINT "agent_invocation_thread_owner_fk" FOREIGN KEY ("thread_id","bud_id","created_by_user_id") REFERENCES "public"."thread"("thread_id","bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_retrieval_request" ADD CONSTRAINT "web_retrieval_request_thread_fk" FOREIGN KEY ("thread_id","bud_id","created_by_user_id") REFERENCES "public"."thread"("thread_id","bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_retrieval_artifact" ADD CONSTRAINT "web_retrieval_artifact_thread_fk" FOREIGN KEY ("thread_id","bud_id","created_by_user_id") REFERENCES "public"."thread"("thread_id","bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_session" ADD CONSTRAINT "browser_session_thread_owner_fk" FOREIGN KEY ("thread_id","bud_id","created_by_user_id") REFERENCES "public"."thread"("thread_id","bud_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_session" ADD CONSTRAINT "browser_session_resource_owner_fk" FOREIGN KEY ("browser_id","machine_id","created_by_user_id") REFERENCES "public"."browser_resource"("id","machine_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_handoff" ADD CONSTRAINT "browser_handoff_session_owner_fk" FOREIGN KEY ("session_id","thread_id","bud_id","created_by_user_id") REFERENCES "public"."browser_session"("id","thread_id","bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_handoff" ADD CONSTRAINT "browser_handoff_invocation_owner_fk" FOREIGN KEY ("invocation_id","thread_id","bud_id","created_by_user_id") REFERENCES "public"."agent_invocation"("id","thread_id","bud_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_viewer_visit" ADD CONSTRAINT "browser_viewer_visit_session_fk" FOREIGN KEY ("session_id","thread_id","bud_id","created_by_user_id") REFERENCES "public"."browser_session"("id","thread_id","bud_id","created_by_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_access_request" ADD CONSTRAINT "data_access_request_invocation_fk" FOREIGN KEY ("invocation_id","thread_id","bud_id","created_by_user_id") REFERENCES "public"."agent_invocation"("id","thread_id","bud_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_access_request" ADD CONSTRAINT "data_access_request_site_fk" FOREIGN KEY ("proxied_site_id","machine_id","created_by_user_id") REFERENCES "public"."proxied_site"("proxied_site_id","machine_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_source_request" ADD CONSTRAINT "data_source_request_invocation_fk" FOREIGN KEY ("invocation_id","thread_id","bud_id","created_by_user_id") REFERENCES "public"."agent_invocation"("id","thread_id","bud_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_proposal" ADD CONSTRAINT "automation_proposal_invocation_fk" FOREIGN KEY ("invocation_id","thread_id","bud_id","created_by_user_id") REFERENCES "public"."agent_invocation"("id","thread_id","bud_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_bootstrap_proposal" ADD CONSTRAINT "bootstrap_proposal_invocation_fk" FOREIGN KEY ("invocation_id","thread_id","bud_id","created_by_user_id") REFERENCES "public"."agent_invocation"("id","thread_id","bud_id","created_by_user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
DROP INDEX "browser_session_cleanup_idx";--> statement-breakpoint
CREATE INDEX "browser_session_cleanup_idx" ON "browser_session" USING btree ("machine_id","desired_state","closed_at");--> statement-breakpoint

-- 9. Stored automation targets. The resolver looks a rule's target up by
--    `bud_id` inside the JSON, so these move with the threads. A pending
--    automation proposal holds its own copy of the definition and is compared
--    with the rule's draft, so it is rewritten the same way.
UPDATE "automation" a SET "draft" = jsonb_set(a."draft", '{bud_id}', to_jsonb(p."bud_id"))
  FROM "bud_split_map" p WHERE p."machine_id" = a."draft"->>'bud_id' AND p."owner" = a."created_by_user_id";--> statement-breakpoint
UPDATE "automation_revision" a SET "definition" = jsonb_set(a."definition", '{bud_id}', to_jsonb(p."bud_id"))
  FROM "bud_split_map" p WHERE p."machine_id" = a."definition"->>'bud_id' AND p."owner" = a."created_by_user_id";--> statement-breakpoint
ALTER TABLE "automation_proposal" DISABLE TRIGGER USER;--> statement-breakpoint
UPDATE "automation_proposal" a SET "definition" = jsonb_set(a."definition", '{bud_id}', to_jsonb(p."bud_id"))
  FROM "bud_split_map" p WHERE p."machine_id" = a."definition"->>'bud_id' AND p."owner" = a."created_by_user_id";--> statement-breakpoint
ALTER TABLE "automation_proposal" ENABLE TRIGGER USER;--> statement-breakpoint
-- A bootstrap proposal stores a SHA-256 of its frozen JSON, which SQL cannot
-- recompute, so a pending one is marked stale and the agent proposes it again.
UPDATE "automation_bootstrap_proposal" SET "status" = 'stale', "version" = "version" + 1, "updated_at" = now() WHERE "status" = 'pending';--> statement-breakpoint

-- 10. Local model ids embed the machine id, whose value did not change. Only
--     the prefix does: `bud-local:` -> `machine-local:`.
UPDATE "thread" SET "model_id" = 'machine-local:' || substr("model_id", 11) WHERE "model_id" LIKE 'bud-local:%';--> statement-breakpoint
UPDATE "agent_invocation" SET "model" = 'machine-local:' || substr("model", 11) WHERE "model" LIKE 'bud-local:%';--> statement-breakpoint
UPDATE "llm_call" SET "model" = 'machine-local:' || substr("model", 11) WHERE "model" LIKE 'bud-local:%';--> statement-breakpoint
UPDATE "agent_context_checkpoint" SET "source_model" = 'machine-local:' || substr("source_model", 11) WHERE "source_model" LIKE 'bud-local:%';--> statement-breakpoint
UPDATE "automation" SET "draft" = jsonb_set("draft", '{model}', to_jsonb('machine-local:' || substr("draft"->>'model', 11))) WHERE "draft"->>'model' LIKE 'bud-local:%';--> statement-breakpoint
UPDATE "automation_revision" SET "definition" = jsonb_set("definition", '{model}', to_jsonb('machine-local:' || substr("definition"->>'model', 11))) WHERE "definition"->>'model' LIKE 'bud-local:%';--> statement-breakpoint
UPDATE "automation_proposal" SET "definition" = jsonb_set("definition", '{model}', to_jsonb('machine-local:' || substr("definition"->>'model', 11))) WHERE "definition"->>'model' LIKE 'bud-local:%';--> statement-breakpoint

-- 11. The device half no longer carries the agent's presentation.
ALTER TABLE "machine" DROP COLUMN "display_name";--> statement-breakpoint
ALTER TABLE "machine" DROP COLUMN "accent_color";--> statement-breakpoint
DROP TABLE "bud_split_map";--> statement-breakpoint
DROP FUNCTION "bud_split_new_id"(timestamptz);--> statement-breakpoint

-- 12. Triggers and functions for the new names.
-- A machine that changes hands, or gets a new device secret, retires its browser.
CREATE FUNCTION "retire_machine_browser_claim"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.created_by_user_id IS DISTINCT FROM NEW.created_by_user_id
     OR OLD.device_secret IS DISTINCT FROM NEW.device_secret THEN
    UPDATE browser_resource SET retired_at=now(),control_state='paused',
      control_epoch=control_epoch+1,revision=revision+1,updated_at=now()
      WHERE machine_id=NEW.machine_id AND retired_at IS NULL;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "browser_claim_retirement" BEFORE UPDATE OF "created_by_user_id", "device_secret" ON "machine"
  FOR EACH ROW EXECUTE FUNCTION "retire_machine_browser_claim"();--> statement-breakpoint
-- Browser state hints are scoped to a machine. Rows that do not carry one
-- resolve it: a hand-off through its session, a thread through its Bud's grants.
CREATE OR REPLACE FUNCTION "browser_state_changed"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  before_row jsonb := CASE WHEN TG_OP = 'INSERT' THEN '{}'::jsonb ELSE to_jsonb(OLD) END;
  after_row jsonb := CASE WHEN TG_OP = 'DELETE' THEN '{}'::jsonb ELSE to_jsonb(NEW) END;
  field text;
  changed boolean := TG_OP <> 'UPDATE';
  row_data jsonb;
  machine text;
BEGIN
  FOREACH field IN ARRAY TG_ARGV LOOP
    IF before_row->field IS DISTINCT FROM after_row->field THEN changed := true; END IF;
  END LOOP;
  IF changed THEN
    -- Notify old and new scopes on ownership/reparenting; viewers reauthorize.
    FOR row_data IN SELECT DISTINCT value FROM jsonb_array_elements(jsonb_build_array(before_row,after_row)) LOOP
      FOR machine IN
        SELECT row_data->>'machine_id' WHERE row_data->>'machine_id' IS NOT NULL
        UNION SELECT s.machine_id FROM browser_session s
          WHERE TG_TABLE_NAME = 'browser_handoff' AND s.id = row_data->>'session_id'
        UNION SELECT g.machine_id FROM bud_machine g
          WHERE TG_TABLE_NAME = 'thread' AND g.bud_id = row_data->>'bud_id'
      LOOP
        PERFORM pg_notify('bud_browser_state', jsonb_build_object(
          'schema',TG_TABLE_SCHEMA,'machine_id',machine,
          'thread_id',CASE WHEN TG_TABLE_NAME IN ('thread','browser_session','browser_handoff')
            THEN row_data->>'thread_id' ELSE NULL END)::text);
      END LOOP;
    END LOOP;
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "browser_state_machine" AFTER UPDATE OR DELETE ON "machine"
  FOR EACH ROW EXECUTE FUNCTION "browser_state_changed"('created_by_user_id','status','capabilities','device_secret');--> statement-breakpoint
CREATE TRIGGER "browser_state_resource" AFTER INSERT OR UPDATE OR DELETE ON "browser_resource"
  FOR EACH ROW EXECUTE FUNCTION "browser_state_changed"('created_by_user_id','retired_at','desired_state','control_state','private_content','control_epoch','revision','profile_generation','control_session_id','override_id');--> statement-breakpoint
CREATE TRIGGER "browser_state_session" AFTER INSERT OR UPDATE OR DELETE ON "browser_session"
  FOR EACH ROW EXECUTE FUNCTION "browser_state_changed"('created_by_user_id','thread_id','bud_id','machine_id','browser_id','generation','boot_id','state','desired_state','closed_at');--> statement-breakpoint
CREATE TRIGGER "browser_state_handoff" AFTER INSERT OR UPDATE OR DELETE ON "browser_handoff"
  FOR EACH ROW EXECUTE FUNCTION "browser_state_changed"('created_by_user_id','thread_id','bud_id','status');--> statement-breakpoint
CREATE TRIGGER "browser_state_thread" AFTER UPDATE OR DELETE ON "thread"
  FOR EACH ROW EXECUTE FUNCTION "browser_state_changed"('created_by_user_id','bud_id','deleted_at');--> statement-breakpoint
-- The owner's thread feed resets when a Bud or a machine changes owner or goes
-- away, and when a grant changes what a Bud's threads can reach.
CREATE TRIGGER "bud_thread_owner_changed" AFTER UPDATE OR DELETE ON "bud"
  FOR EACH ROW EXECUTE FUNCTION "bud_thread_owner_changed"();--> statement-breakpoint
CREATE TRIGGER "machine_thread_owner_changed" AFTER UPDATE OR DELETE ON "machine"
  FOR EACH ROW EXECUTE FUNCTION "bud_thread_owner_changed"();
--> statement-breakpoint

-- 13. Message path context. Many-terminals stamped the terminal's device under
--     `bud_id`; that key now means the agent, so the stamp becomes `machine_id`.
ALTER TABLE "message" DISABLE TRIGGER USER;--> statement-breakpoint
UPDATE "message" SET "metadata" = jsonb_set("metadata" #- '{path_context,bud_id}', '{path_context,machine_id}', "metadata"->'path_context'->'bud_id')
  WHERE "metadata"->'path_context' ? 'bud_id';--> statement-breakpoint
ALTER TABLE "message" ENABLE TRIGGER USER;
--> statement-breakpoint

-- 14. An invocation waits for a machine, not for a Bud.
ALTER TABLE "agent_invocation" DROP CONSTRAINT "agent_invocation_status_check";--> statement-breakpoint
ALTER TABLE "agent_invocation" DISABLE TRIGGER USER;--> statement-breakpoint
UPDATE "agent_invocation" SET "status" = 'waiting_for_machine' WHERE "status" = 'waiting_for_bud';--> statement-breakpoint
ALTER TABLE "agent_invocation" ENABLE TRIGGER USER;--> statement-breakpoint
ALTER TABLE "agent_invocation" ADD CONSTRAINT "agent_invocation_status_check" CHECK ("agent_invocation"."status" in ('pending','retry_wait','leased','waiting_for_machine','waiting_for_model','running','waiting_for_user','succeeded','failed','canceled','expired','needs_review'));
