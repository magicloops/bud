# Phase 3b: Delegated waits

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Designed 2026-12-07, not built. Replaces the parking contract for
`thread_wait` in [phase 3](./phase-3-threads-forks-clones-and-handoff.md)
(slice 3b, task 7, and the slice 3b implementation notes). Needs only the
service and web; no daemon change.

## Objective

Waiting for another thread is delegation, not a tool the model is operating.
The model asks for a result; the result comes back to the thread that asked,
whatever the user says in the meantime. Only an explicit request stops the
other thread.

- `thread_wait` registers a delivery and ends the turn. It never parks.
- When the work it names is done, the results arrive in the waiting thread as
  one attributed message, which starts the next turn.
- One wait can name several threads and finish when all of them are done
  (the default) or when the first is.
- The user can talk to the thread while it waits; their messages are ordinary
  turns.

## Context

- Found in manual test step 2.6 (thread
  `08b6c34f-b984-489f-a387-bdf283e54ea4`):
  [debug/thread-wait-superseded-turn-waits-again.md](../../debug/thread-wait-superseded-turn-waits-again.md).
  The user's follow-up ended a parked wait; the resumed turn could not see the
  follow-up, so the model waited again, and the follow-up was answered only
  when the other thread finished, about 70 seconds later.
- The underlying problem is the parking design, not one missing check:
  - A parked turn has to resume, run and step aside before the user's message
    can start. The resumed turn is told the wait ended but cannot see why.
  - Once a wait is superseded, nothing delivers the other thread's result.
    Today the parent learns it only if the model calls `thread_wait` again or
    looks with `bud_list`.
  - Parking a turn on another model's work needs cycle detection, an owner
    advisory lock and a reserved thread, because a parked turn blocks its
    thread.
- Other parked kinds (questions, permission and data-source requests, browser
  hand-offs) and a live `terminal_wait` are different: there the model is
  operating a tool, and the user's message rightly takes over. They are not
  changed here.

## Decisions

- **The wait is the unit of delivery, not the thread.** One `thread_wait` call
  is one delivery. A parallel job is read whole, so the model never acts on
  half of it; separate calls are separate deliveries when the model wants
  results one at a time.
- **`until: "all"` is the default.** `"first"` is for racing or time-bound
  threads: it delivers when one target finishes and lists the others, which
  keep running.
- **Only waited-on threads report back.** A thread started and never waited on
  (fire and forget) does not wake its creator; the model can still fetch its
  result later with `thread_wait` (which returns at once for finished work)
  or see its state with `bud_list`.
- **A finished target includes failure.** Failed, canceled, expired,
  `needs_review` and deleted all count as done, with their reason, so a wait
  never hangs on a broken thread.
- **Delivery is exactly once and durable.** It is written in the transaction
  that finishes the last needed target, so it survives restarts and cannot be
  lost or doubled.
- **The delivered message is quiet.** A collapsed row in the waiting thread
  ("2 threads finished"), expandable to each result. No push notification for
  the delivery itself; the answer the thread then writes follows the normal
  push rules (and the existing `TODO.md` item on started threads that need
  their owner).
- **Stopping is explicit.** The user's messages never cancel a wait or its
  targets. A new `thread_stop` tool lets the model stop a started thread when
  asked. Stop on the waiting thread cancels its pending waits (no delivery
  after the user pressed Stop) and, as today, the threads it started with
  `stop_with_me`.

## Design

### Tool contract

`thread_wait { threads: [{ thread, invocation? }], until?: "all" | "first" }`

- Each target is resolved as today: `invocation` omitted means the latest
  invocation this thread admitted on that thread, fixed at registration.
  Waiting on the calling thread is a tool error. At most 8 targets (the live
  started-thread cap).
- **Already done:** if the condition is met at registration (all targets
  finished, or any for `"first"`), the call returns the results at once and
  the turn continues, as today.
- **Otherwise:** the call records the wait and returns "Waiting for N threads;
  their results will arrive in this thread as a message when they finish."
  The turn then ends after the current model step's tool calls have run,
  without another provider call (`final.reason: "waiting_for_threads"`).
  Sibling calls in the same step run normally; there is no
  `not_executed_due_to_thread_wait` any more.
- The tool description says this plainly: calling `thread_wait` ends the turn,
  so say anything the user should read first in the same step.

`thread_stop { thread }`

- Cancels the thread's running or queued invocations (same owner, resolved in
  SQL), and the threads it started with `stop_with_me`, through the existing
  cancel path. A wait on a stopped thread then delivers it as `canceled`.

### Delivery

- A target's transition to a terminal status locks the target row and reads
  the pending waits that name it (`for update`). For each wait whose
  condition is now met, in the same transaction:
  - mark the wait `delivered` and record the delivered message id;
  - admit one message into the waiting thread through
    `InvocationRepository.admit` with `origin: "agent"`, attributed to the
    target thread or threads (as `thread_send` attributes its sender), which
    queues a new invocation behind any running turn.
- The message carries, per target: thread title and id, Bud, status, reason,
  and the final assistant message (capped, with a pointer to the thread for
  the rest). For `"first"`, the targets still running are listed.
- Registration and completion cannot miss each other: registration locks every
  target row and checks status in the same transaction that inserts the wait
  (lock rows in id order); completion locks the target row before reading
  waits. Either registration sees the finished target or completion sees the
  wait.
- A waiting thread that is deleted cancels its waits; nothing is delivered.
- A fork of a waiting thread does not inherit its pending waits: deliveries go
  to the thread that asked.

### While waiting

- The waiting thread is idle: no reserved thread, no parked invocation. The
  user's messages are ordinary turns. The `thread_wait` call and its "waiting"
  result are in the transcript, so the model knows results are on the way and
  should not wait again for the same work.
- Progress: `bud_list` shows each thread's state. Whether a read-only status
  view of one wait is needed ("how's it going?") is left to testing.
- A wait whose target never finishes holds until it does. The escape is
  explicit: `thread_stop`, or a new `"first"` wait on the rest. A deadline on
  the wait itself is deferred until long-running targets prove a problem.

### What this removes

- Parking for `thread_wait`: the `waiting_for_user` action, the claim rule
  `threadWaitReadySql`, `settleThreadWait` on resume, and the thread
  reservation a parked wait holds.
- The supersede rule for thread waits (`supersedeThreadWaits` at admission)
  and the `superseded` wait status.
- Cycle detection and the owner advisory lock for waits. No turn blocks on a
  wait, so A waiting on B while B waits on A's reply is not a deadlock: each
  turn ends, and each thread reads the other's message. The depth and
  live-thread caps still bound agent-started work.

### Data model

- `thread_wait` becomes a wait with targets: `thread_wait` (id, owner,
  waiting thread, registering invocation and tool call, `until`, status
  `pending | delivered | canceled`, delivered message id, timestamps) and
  `thread_wait_target` (wait id, target thread, target invocation). Owner
  columns and composite foreign keys as for the other hand-off tables.
- Migration: existing `waiting` rows are development data only; cancel them
  and end any parked `thread_wait` actions so no invocation stays reserved.

## Slices

### 3b.1: delegated waits in the service

- Migration and repository: register, check-at-registration, delivery on
  completion, cancel on Stop and on thread delete.
- `thread_wait` contract above; the agent loop ends the turn after a step that
  registered a wait.
- Remove parking, supersede and cycle code for thread waits.
- Tool description and base prompt text.

### 3b.2: the delivered message in clients

- Web: a collapsed row for a delivery (metadata kind `thread_wait_delivery`),
  expandable per target, linking to each thread.
- Mobile: renders the message as an ordinary attributed row until it gets the
  same treatment.

### 3b.3: `thread_stop`

- The tool, the cancel path, and its prompt guidance ("stop that thread").

## Spec files to update

- [ ] `service/src/agent/agent.spec.md` (thread tools, ending a turn on a wait,
      delivery)
- [ ] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [ ] `web/src/components/message-renderers/message-renderers.spec.md`
- [ ] `docs/proto.md` (`final.reason: "waiting_for_threads"`, the delivery
      message metadata)
- [ ] `AGENTS.md` §4.3 (`thread_wait`, `thread_stop`) and §4.6 (delivery is an
      attributed input stamped by the service)
- [ ] [phase-3-threads-forks-clones-and-handoff.md](./phase-3-threads-forks-clones-and-handoff.md)
      (mark task 7 and the parking notes replaced)

## Impacted contracts

- [ ] WSS protocol (none)
- [x] SSE events (`final.reason`; the delivered message)
- [x] DB schema (wait and targets; migration)
- [x] Agent tools (`thread_wait` arguments and behaviour; `thread_stop`)
- [x] Web UI (delivery row)

## Test plan

- Registration: already-finished targets return at once and the turn
  continues; otherwise the turn ends with `waiting_for_threads` and no further
  provider call; sibling calls in the step run.
- Delivery: `all` delivers once, after the last target, with every result;
  `first` delivers after one and lists the rest; a failed, canceled or deleted
  target counts as done; exactly one message for concurrent completions of the
  last two targets; a registration racing a completion delivers exactly once.
- The step 2.6 regression: a user message while waiting runs at once and is
  answered; the target keeps running; its result is delivered afterwards and
  starts a turn.
- Stop on the waiting thread cancels its waits and nothing is delivered;
  `thread_stop` cancels the target and the wait delivers `canceled`.
- A delivery into a thread with a running turn queues behind it.
- No cycle refusal: A waits on B while B waits on A's reply, and both finish.
- Restart: a target's completion and its delivery commit together, so a
  crash leaves both or neither, and a restarted service delivers nothing
  twice.
- Manual: repeat steps 2.5 and 2.6, and a three-thread "research in parallel"
  wait with `all`.

## Rollout

- Service and web together, with the migration. No daemon change.
- Mobile shows the delivery as an ordinary attributed message until it gets
  the collapsed row.

## Acceptance

- [ ] A user message while a thread waits is answered within seconds.
- [ ] The waited-for result still arrives in that thread, once, and the thread
      carries on with it.
- [ ] A wait on several threads delivers one message with every result.
- [ ] "Stop that thread" stops it, and the wait reports it as canceled.
