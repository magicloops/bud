-- Compaction boundaries were written through a JavaScript Date, which keeps
-- milliseconds; the rows they name carry microseconds. The boundary therefore
-- fell before its own row, and that message and provider call were replayed
-- after the summary. Restore each boundary to the exact timestamp of the row
-- it names. Only boundaries that equal that timestamp cut to milliseconds are
-- touched; a boundary whose row is gone is left as it is.
UPDATE "agent_context_checkpoint" AS c
SET "compacted_through_message_created_at" = m.context_at
FROM (
  SELECT message.message_id, message.thread_id,
    CASE WHEN EXISTS (
      SELECT 1 FROM agent_invocation context_inv
      WHERE context_inv.input_message_id = message.message_id
        AND context_inv.thread_id = message.thread_id
        AND context_inv.created_by_user_id = message.created_by_user_id)
    THEN (message.metadata->>'model_context_at')::timestamptz
    ELSE message.created_at END AS context_at
  FROM "message"
) AS m
WHERE m.message_id = c."compacted_through_message_id"
  AND m.thread_id = c."thread_id"
  AND c."compacted_through_message_created_at" <> m.context_at
  AND c."compacted_through_message_created_at" = date_trunc('milliseconds', m.context_at);--> statement-breakpoint
UPDATE "agent_context_checkpoint" AS c
SET "compacted_through_llm_call_created_at" = l."created_at"
FROM "llm_call" AS l
WHERE l."llm_call_id" = c."compacted_through_llm_call_id"
  AND l."thread_id" = c."thread_id"
  AND c."compacted_through_llm_call_created_at" <> l."created_at"
  AND c."compacted_through_llm_call_created_at" = date_trunc('milliseconds', l."created_at");
