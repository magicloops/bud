# Plan: keep what a stopped turn produced

**Status**: Planned, not started (2026-12-07).

## Context

- Found in manual test step 1.15
  ([manual-test-session.md](./bud-agent-architecture/manual-test-session.md)),
  thread `733e72a9-5efc-47c6-9422-85671b5aabfe`, invocation
  `01M99FJPMYESQXVXNZQ3SCSTB0`. Asked to print a file whose last 131 lines are
  the same comment, the model copied it out, then kept repeating the line. It
  streamed for about 2.5 minutes until the user pressed Stop. The reply was
  visible while it streamed and was gone after a page refresh.
- Related specs: [agent.spec.md](../service/src/agent/agent.spec.md) (draft
  streaming, cancel, ledger), [runtime.spec.md](../service/src/runtime/runtime.spec.md)
  (`draft_assistant`, `draft_reasoning`),
  [message-renderers.spec.md](../web/src/components/message-renderers/message-renderers.spec.md),
  [docs/proto.md](../docs/proto.md) (SSE `final`, `agent.message`).

### What happens today

- While the model streams, the reply exists only as a draft: SSE
  `agent.message_start` / `agent.message_delta`, mirrored into
  `/agent/state.draft_assistant` (and `draft_reasoning`). `ModelRunner` holds
  the text so far (`draftText`, the reasoning drafts).
- Text is saved only when the provider call completes: `recordLlmCall`
  (`llm/provider-ledger.ts`) writes the `llm_call` row, always
  `status: "completed"`, and the transcript writer saves the assistant message.
- Stop aborts the turn's `AbortController`. The `catch` in
  `agent/agent-service.ts` emits `final(status: "canceled")` and calls
  `runtime.finishTurn`, which clears the drafts. Nothing is written: no
  assistant message, no reasoning row, no `llm_call` row.

Nobody decided this; no design doc, debug note or spec gives a reason, and the
behaviour dates from the first interactive-sessions commit. The likely cause is
that saved output is also the model's input on the next turn (ledger rows
replay as provider items, assistant messages as text), and saving only on
completion was the simplest way to keep that input clean.

### Why it matters

- The user loses what they watched, with no trace that the turn said anything.
- The model's next turn does not know what the user saw, so "you were
  repeating yourself" or "go on from where you stopped" has nothing to refer to.
- The call's cost is invisible: provider usage for 2.5 minutes of output has
  no row.
- Nothing stops a runaway reply short of the user: `AGENT_MAX_OUTPUT_TOKENS`
  is 128,000.

## Objective

- A stopped turn keeps the assistant text and visible reasoning it streamed,
  shown after refresh on web and mobile with a "Stopped" label.
- Every provider call that started has an `llm_call` row, including stopped
  ones, with whatever usage is known.
- The next turn's model input shows the stopped reply, capped, ending in a
  note that the user stopped it.
- A reply that repeats itself without end is stopped by the service, recorded
  the same way, with a reason the user can see.

## Design / Approach

### A. Save the partial reply on stop

1. **Where the text is.** On abort, `ModelRunner` returns (or throws with) the
   drafts it holds: assistant text so far, its `client_id` and timing, and the
   visible reasoning segments. The cancel branch in `agent-service.ts` saves
   them before `finishTurn`, in one transaction with the ledger row (B).
2. **Assistant message.** Saved through the transcript writer with the same
   `client_id` the draft used, so clients replace the draft in place, and
   `metadata.stopped = { by: "user" | "service", reason?, at }`. Empty text
   (stopped before any text) saves no message.
3. **Reasoning.** Visible reasoning streamed so far is saved as reasoning rows
   with the same stopped marker. It is display-only, as now.
4. **Half-written tool calls** are dropped: they never ran. The "Writing a
   tool call…" indicator ends as stopped. A tool call that had started
   running is already handled by the existing cancel path and is unchanged.
5. **Events.** The saved message is emitted as `agent.message` (as for a
   completed reply) before `final(status: "canceled")`, so a connected client
   and a refreshed one end in the same state.

### B. Record the stopped call

- `recordLlmCall` takes a status. A stopped call is written with
  `status: "canceled"` for either kind of stop (the reason goes in the row's
  `error` and the message metadata), `completed_at` set to the stop time, and
  `usage` when the provider sent it. An aborted stream usually sends none; then
  `usage` holds an estimate from the streamed text, marked
  `{ estimated: true }`, so cost reports can tell them apart.
- No output items are written for a canceled call. The ledger read already
  filters `status = 'completed'` (`provider-ledger.ts`), so a canceled row is
  never replayed as provider items; add a test that pins this.
- `llm_call.status` is plain text with no constraint: no migration.

### C. What the next turn's model sees

- The conversation loader replays a stopped assistant message as plain
  assistant text (it has no ledger items), followed by
  `[Stopped by the user]` (or `[Stopped: the reply was repeating itself]`).
- Replayed text is capped (start 4,000 characters, tune by test) with the
  middle cut and marked, so a long runaway reply cannot fill the context or
  start the same loop again. The full text stays in the transcript for the
  user.
- Compaction treats the stopped message like any other assistant text.

### D. Show it

- Web: an assistant message with `metadata.stopped` renders as usual with a
  quiet "Stopped" label (and "Stopped: repeating itself" for the service
  reason). Its reasoning rows render as today.
- Mobile (bud-mobile): the same label from the same metadata; coordinate the
  release. Older mobile builds show the text with no label, which is
  acceptable.

### E. Stop a runaway reply

- `ModelRunner` watches the streamed assistant text: when the same line
  (ignoring surrounding whitespace, at least 8 characters) has repeated 50
  times in a row, or the last 2,000 characters are one short pattern repeated,
  it aborts the provider stream with reason `repetition`.
- That ends the turn through the same path as A and B with
  `stopped.by = "service"`, `reason = "repetition"`, and the turn's `final`
  status `failed` with code `RUNAWAY_OUTPUT` and a plain message, so the user
  sees why. Legitimate output with many identical lines (a file like the one in
  this test) is not lost: the user has the text up to the stop and the model
  sees the note.
- Thresholds are constants with tests; adjust with real cases.

### Risks and mitigations

- **Saving during cancel races a late provider response.** The cancel branch
  already turns late responses into `canceled`; the save keys on the draft's
  `client_id` and is idempotent, so a late completion cannot write a second
  message.
- **Replaying a cut-off reply misleads the model.** The marker says it was
  stopped and by whom; the cap keeps it short.
- **A false repetition stop.** High threshold, line length minimum, and the
  partial text is kept, so a false stop costs a retry, not data.

## Spec Files to Update

- [ ] `service/src/agent/agent.spec.md` (cancel path, stopped messages,
      repetition guard, loader replay)
- [ ] `service/src/runtime/runtime.spec.md` (drafts on cancel)
- [ ] `service/src/llm/llm.spec.md` (`recordLlmCall` status, estimated usage)
- [ ] `service/src/db/db.spec.md` (`llm_call.status` values,
      `message.metadata.stopped`)
- [ ] `web/src/components/message-renderers/message-renderers.spec.md`
- [ ] `docs/proto.md` (`agent.message` before a canceled `final`; the
      `RUNAWAY_OUTPUT` code)
- [ ] `AGENTS.md` §7 error codes if `RUNAWAY_OUTPUT` is canonical

## Impacted Contracts

- [ ] WSS protocol (none)
- [x] SSE events (`agent.message` on a canceled turn; `final` code)
- [ ] DB schema (no migration; new status value and metadata key)
- [ ] Agent tools (none)
- [x] Web UI (Stopped label); mobile in bud-mobile

## Test Plan

- Runner: abort mid-text returns the drafts; abort before any text returns
  none; a half-written tool call is dropped.
- Service: a stopped turn saves one assistant message with the draft's
  `client_id` and `stopped`, its reasoning, and one `llm_call` row with status
  `canceled`; a late provider completion after stop writes nothing more.
- Ledger: canceled rows are never replayed as provider items.
- Loader: a stopped message replays as capped text with the marker.
- Guard: 50 repeated lines trip it; varied long output and a short legitimate
  repetition do not.
- Web: the Stopped label renders from metadata, and a refresh shows the same
  thread as before it.
- Manual: repeat the step 1.15 case (print the padded file), stop it, refresh;
  then let the guard stop it.

## Rollout

- Service and web together; no migration. Mobile label in the next bud-mobile
  release.
