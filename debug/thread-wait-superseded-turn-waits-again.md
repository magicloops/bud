# Debug: a `thread_wait` ended by a user message resumes and waits again

## Environment
- macOS, local service from `feature/bud-agent-architecture`
  (`pnpm dev:https`), daemon built from the same branch, `gpt-5.6-luna`
- Manual test session 2, step 2.6
  ([manual-test-session.md](../plan/bud-agent-architecture/manual-test-session.md))
- Parent thread `08b6c34f-b984-489f-a387-bdf283e54ea4`; started thread
  `1ba70e29-77f0-495d-a5ca-8c83b9c00324`

## Repro Steps
1. In a thread, send: "Start a thread that runs `sleep 60 && echo done`, and
   wait for it."
2. While it waits, send: "How's it going?"

## Observed

| Time | What happened |
|------|---------------|
| 21:13:31 | Turn 1 (invocation `01M9A14FEK2SMKFSVHCFZ8SJ2Y`) starts |
| 21:13:33 | `thread_start` starts the child (invocation `01M9A14H3RWKX7Y3P6B7FE2X4J`) |
| 21:13:35 | `thread_wait` parks turn 1 (wait `01M9A14JVQPWPC4H8VQAWV3GAK`) |
| 21:13:38 | "How's it going?" admitted as invocation `01M9A14P7PDE88X91GM2FH0CJR` (`pending`); `supersedeThreadWaits` marks the wait `superseded` |
| 21:13:38 | Turn 1 resumes; the restored `thread_wait` result is `status: "superseded"`, `reason: "user_message"` ("The user sent a new message, so this wait ended…") |
| 21:13:40 | Turn 1 makes **another provider call**. The model, which has not seen the new message, calls `thread_wait` again |
| 21:13:41 | The second wait (`01M9A14RKXNJGW321GTW4AAY7R`) parks turn 1 again: `waiting_for_user`, `reserves_thread = true`. The follow-up stays `pending` behind it |
| 21:14:43 | The child finishes ("done", exit 0); the second wait resolves |
| 21:14:45 | Turn 1 reports the child's result and finishes |
| 21:14:47 | The follow-up finally runs: "Going well. The sleep command finished…" |

The started thread was unaffected: it kept running and finished. The user
waited about 70 seconds for an answer that should have come at once, and the
wait they interrupted started again.

## Expected
The comment at the follow-up admission (`InvocationRepository.admit`, where it
calls `supersedeThreadWaits`) states the contract: "the parked turn resumes
with `superseded`, finishes, and then this message runs. The other thread
keeps going." So turn 1 should finish straight after recording the superseded
result, without another provider call, and the follow-up should run next.
This is what `terminal_wait` already does.

## Hypotheses
- **Confirmed: nothing finishes a resumed turn whose parked result was
  superseded.** A parked `thread_wait` resumes through the worker:
  `InvocationRepository.prepareQuestionContinuation` restores the tool result
  (via `settleThreadWait`) into the transcript and ledger, then
  `InvocationExecutor.execute` runs the ordinary agent loop, which calls the
  provider. Nothing on that path looks at the restored result.
- **The live `terminal_wait` path has the rule.** In `agent-service.ts`, a
  terminal tool result with `superseded: true` emits
  `final(status: "succeeded", reason: "superseded_by_user_message")`, finishes
  the runtime turn and returns without another provider call. A durable
  parked wait never goes through that branch, because its result is written by
  the repository before the loop starts.
- **The model cannot recover on its own.** The resumed turn's context ends
  with the superseded tool result; the new user message belongs to the next
  turn, so the model sees "a wait ended" with no reason not to wait again.
- **The test does not catch it.** `thread-handoff.test.ts` ("A follow-up from
  the user ends the wait") checks the restored result, then finishes the turn
  by hand (`finish(superseded.lease, "Stopped waiting.")`) instead of running
  the loop.
- **Likely the same for data-source requests (not checked).** A follow-up also
  supersedes a pending data-source request (`SourceRequests.supersedeInTransaction`)
  and the comment promises the same "resumes with `superseded`, finishes"; it
  resumes through the same continuation path. Browser hand-offs are handled
  differently (the admission requests a cancel of the waiting invocation).

## Decision (2026-12-07)

**Built (2026-12-07), retest step 2.6 by hand.** The regression is covered by
`service/src/agent/thread-handoff.test.ts` (a user message during a wait runs
at once, the delivery queues behind it) and
`service/src/agent/agent-service.test.ts` (the turn ends after the step that
registered the wait, with no further provider call).

Not fixed on the resume path. Waiting for another thread is delegation, so
the design changes instead: `thread_wait` registers a delivery and ends the
turn, the results arrive in the waiting thread as one message when the work is
done, and the user's messages in between are ordinary turns. See
[phase 3b](../plan/bud-agent-architecture/phase-3b-delegated-waits.md). The
first proposal is kept below for the record.

## Proposed Fix (first proposal, not taken)
- When a resumed turn's restored result says a user message ended the parked
  call (`thread_wait` with `status: "superseded"`, `reason: "user_message"`;
  a data-source request with `outcome: "superseded"` if it is confirmed to
  behave the same), finish the turn at once: no provider call, `final` with
  `reason: "superseded_by_user_message"`, the invocation `succeeded`, the
  thread released so the follow-up runs next.
- Where: at the start of a resumed turn, so the transcript, runtime events and
  invocation outcome come from one place. Two candidates:
  1. `prepareQuestionContinuation` reports that the restored result was
     superseded, and the worker passes that to the executor, which finishes the
     turn through the agent service without a provider call. Keeps the check
     next to the data that knows it.
  2. The agent loop checks, before its first provider call on a resumed turn,
     whether the last restored tool result is a superseded wait. Simpler
     plumbing, but the loop would read back the result it did not write.
  Option 1 is preferred.
- Tests: make the handoff test resume the superseded turn through the
  executor and assert that no provider call is made, the turn finishes with
  `superseded_by_user_message`, and the follow-up invocation runs next; the
  same for a data-source request if it is affected.
- Specs: `service/src/agent/agent.spec.md` (parked waits and supersede),
  `docs/proto.md` if `final.reason` is documented for this case.
- Step 2.6 can then be repeated: the wait ends and the follow-up is answered
  within seconds, while the started thread keeps running.
