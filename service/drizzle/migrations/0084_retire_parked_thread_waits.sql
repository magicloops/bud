-- Phase 3b: thread_wait no longer parks a turn. End any turn still parked on
-- a wait so no invocation keeps its thread reserved, then drop the old table.
UPDATE "agent_invocation" SET "status" = 'canceled', "reserves_thread" = false, "outcome_code" = 'thread_wait_retired',
	"worker_id" = NULL, "lease_expires_at" = NULL, "work_started_at" = NULL, "fence" = "fence" + 1, "updated_at" = clock_timestamp()
WHERE "status" = 'waiting_for_user' AND EXISTS (SELECT 1 FROM "agent_invocation_action" a
	WHERE a."invocation_id" = "agent_invocation"."id" AND a."kind" = 'thread_wait' AND a."status" = 'waiting_for_user');--> statement-breakpoint
UPDATE "agent_invocation_action" SET "status" = 'completed', "completed_at" = clock_timestamp(),
	"evidence" = coalesce("evidence", '{}'::jsonb) || '{"retired": "thread_wait_parking"}'::jsonb
WHERE "kind" = 'thread_wait' AND "status" = 'waiting_for_user';--> statement-breakpoint
DROP TABLE "thread_wait" CASCADE;
