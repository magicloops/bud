DROP INDEX "terminal_session_thread_active_unique_idx";--> statement-breakpoint
ALTER TABLE "terminal_session" ADD COLUMN "handle" text;--> statement-breakpoint
ALTER TABLE "terminal_session" ADD COLUMN "is_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "terminal_session" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "terminal_session" ADD COLUMN "open_request_key" text;--> statement-breakpoint
ALTER TABLE "thread" ADD COLUMN "terminal_handle_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Backfill (hand-written): the one live terminal a thread could have becomes `t1`, the default.
-- Rows closed before handles existed keep a null handle.
UPDATE "terminal_session" SET "handle" = 't1', "is_default" = true
  WHERE "thread_id" IS NOT NULL AND "closed_at" IS NULL;--> statement-breakpoint
UPDATE "thread" SET "terminal_handle_seq" = 1
  WHERE EXISTS (SELECT 1 FROM "terminal_session" s
    WHERE s."thread_id" = "thread"."thread_id" AND s."closed_at" IS NULL);--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_session_thread_handle_unique_idx" ON "terminal_session" USING btree ("thread_id","handle") WHERE "terminal_session"."thread_id" is not null and "terminal_session"."handle" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_session_thread_default_unique_idx" ON "terminal_session" USING btree ("thread_id") WHERE "terminal_session"."thread_id" is not null and "terminal_session"."is_default" and "terminal_session"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_session_thread_open_request_unique_idx" ON "terminal_session" USING btree ("thread_id","open_request_key") WHERE "terminal_session"."thread_id" is not null and "terminal_session"."open_request_key" is not null;--> statement-breakpoint
-- Hand-written: the thread-summary feed now carries each terminal's handle, label and default flag,
-- so a change to any of them is a summary change (function first defined in 0049).
CREATE OR REPLACE FUNCTION bud_thread_joined_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r jsonb; owner_id text;
BEGIN
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='terminal_session' THEN
    IF ROW(OLD.thread_id,OLD.created_by_user_id,OLD.state,OLD.closed_at,OLD.handle,OLD.label,OLD.is_default) IS NOT DISTINCT FROM
    ROW(NEW.thread_id,NEW.created_by_user_id,NEW.state,NEW.closed_at,NEW.handle,NEW.label,NEW.is_default) THEN RETURN NULL; END IF;
  END IF;
  FOR r IN SELECT DISTINCT value FROM jsonb_array_elements(jsonb_build_array(
    CASE WHEN TG_OP='INSERT' THEN '{}'::jsonb ELSE to_jsonb(OLD) END,
    CASE WHEN TG_OP='DELETE' THEN '{}'::jsonb ELSE to_jsonb(NEW) END)) LOOP
    SELECT created_by_user_id INTO owner_id FROM thread WHERE thread_id=(r->>'thread_id')::uuid;
    PERFORM bud_thread_change_hint(TG_TABLE_SCHEMA,owner_id,(r->>'thread_id')::uuid,'summary');
  END LOOP;
  RETURN NULL;
END $$;
