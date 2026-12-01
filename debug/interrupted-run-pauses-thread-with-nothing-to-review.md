# Debug: an interrupted run paused its thread with nothing to review

## Environment
- Local service (macOS), local PostgreSQL, durable invocation mode
- Thread `30bf8410-ef33-4ad1-9688-8133fec6a59f` (automation deliveries)

## Repro Steps
1. An automation delivery is admitted and a worker starts it (`running`).
2. Stop the service before the run makes its first model call.
3. Start the service again more than 60 seconds later.

## Observed
- The lease sweeper (`InvocationRepository.recoverExpired`) set the run to
  `needs_review` / `execution_lease_expired` and kept its thread reservation.
  The run had no `agent_invocation_action` row, no `llm_call` row and no
  transcript row beyond its own input.
- The thread stayed reserved from 2026-11-15 to 2026-11-30. Five later
  deliveries queued behind it and expired (`latest_start_elapsed`).
- The web showed "Needs review — an action may have run. This thread is
  paused." and a fixed form: "Terminal commands may still be running…" with an
  "Open terminal" button. No tool had run and no terminal was involved.
- After "Stop run", the banner changed to "Expired before it could start": the
  status strip fell back to the newest run on the thread (an expired delivery
  from 2026-11-23) and showed its final state with no way to clear it.

## Expected
- A run that recorded nothing is replayed, not held for review.
- The review form says what the run is known to have done, and mentions the
  terminal only when the run used one.
- A finished run's final state is a note the viewer can dismiss.

## Root cause
- The sweeper sent every `running` run with an expired lease to review,
  whatever it had recorded.
- The review form's text and terminal button were hardcoded.
- The status strip listed `failed` and `expired` beside the live states, so a
  finished run stayed in it until a newer run existed.

## Fix
- `recoverExpired`: a `running` run with no tool intent, no provider call and
  no transcript row for its turn goes to `retry_wait` with outcome
  `untouched_lease_expired`. It keeps its thread reservation (so later inputs
  cannot overtake it) and becomes claimable after 15 seconds, which lets a
  stalled executor in the same process see its lost fence first. A second such
  loss in a row goes to `needs_review`, so a run that kills its worker cannot
  loop. Anything with recorded work is unchanged.
- `needs_review` rows in `/agent/state.invocations[]` and in
  `agent.invocation_changed` carry `review: { action_count, used_terminal }`.
- Web: the review form builds its text from `review`; "Open terminal" appears
  only when `used_terminal`. `failed` and `expired` show a "Dismiss" button,
  remembered per run in local storage.

## Not changed
- Mobile shows its own review text and does not read `review` yet.
- The five expired deliveries on the thread are not re-run.

## Spec files affected
- `service/src/agent/agent.spec.md`, `docs/proto.md`
- `web/src/features/threads/threads.spec.md`, `web/src/routes/$budId/budId.spec.md`,
  `web/src/lib/lib.spec.md`
