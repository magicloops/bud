# Debug: compaction boundary precision

## Environment
- Local service against local PostgreSQL (`bud` database), 2026-12-01
- Found while building fork read-through (agent architecture phase 3), which
  had the same defect in its first version

## Repro Steps
1. Let a thread compact (or compact it by hand).
2. Send another message.
3. Read the request the model receives (`GET /api/threads/:id/model-context`).

## Observed
- The request holds the summary, then the last message from before the
  compaction and the last provider call (with its tool calls), then the new
  input. Those two items are already covered by the summary.
- In the local database all 9 completed checkpoints had boundaries cut to
  milliseconds, each earlier than the row it names, for example
  `compacted_through_message_created_at = 00:50:51.752` against
  `message.created_at = 00:50:51.752583`.

## Expected
- Nothing at or before the boundary is replayed after the summary.

## Root cause
- `getCurrentContextCheckpointBoundary` read the boundary timestamps as
  JavaScript `Date`s, which keep milliseconds. PostgreSQL rows carry
  microseconds. The loader replays rows with
  `created_at > boundary or (created_at = boundary and id > boundary_id)`,
  so the boundary row itself (`.752583 > .752`) passed the first branch.
- A boundary that is an invocation input was unaffected: its model-context
  timestamp is already stamped at millisecond precision.

## Fix
- `agent_context_checkpoint.compacted_through_message_created_at` and
  `compacted_through_llm_call_created_at` are declared `mode: "string"`. The
  boundary is selected as `::text`, stored as given, and compared with a
  `::timestamptz` cast in `conversation-loader.ts` and `provider-ledger.ts`.
  No column type changes.
- Migration `0080_compaction_boundary_precision.sql` restores existing
  boundaries from the rows they name.
- Regression test in `service/src/agent/fork-context.test.ts` ("A checkpoint
  covers the very rows its boundary names"); it fails when the boundary is cut
  to milliseconds.

## Spec files affected
- `service/src/agent/agent.spec.md`, `service/src/db/db.spec.md`,
  `service/drizzle/migrations/migrations.spec.md`
