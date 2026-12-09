# Phase 3b: Delegated waits

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Designed and built 2026-12-07 (slices 3b.1–3b.4, service and web).
Manual steps 2.5 and 2.6 pass (2026-12-08, threads `aa89fad6` and `191e0ac2`). Replaces the parking contract for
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
- Cycle detection. No turn blocks on a wait, so A waiting on B while B waits
  on A's reply is not a deadlock: each turn ends, and each thread reads the
  other's message. The depth and live-thread caps still bound agent-started
  work. (The owner advisory lock stays; see the implementation notes.)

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

### 3b.4: a "waiting" strip with Stop (designed and built 2026-12-07, not committed)

Found in the step 2.6 retest: the user's message is answered at once, but
nothing shows that the thread is still waiting, and nothing stops the awaited
threads without asking the agent. The page's Stop button shows only while a
turn runs, and a waiting thread is idle.

**Decisions**

- A strip above the composer, shown while the thread has a pending wait and
  gone when the last one is delivered. It covers every target, whether this
  thread started it or not (a `thread_send` to an existing thread, another
  Bud's thread).
- **Stop** on one target and **Stop all** both stop the target threads
  outright, as the Stop button on that thread would: queued work is canceled,
  running work is interrupted, and the threads they started with
  `stop_with_me` stop too. The point is to stop spending tokens on results
  the user no longer wants. There is no "stop waiting but keep them running".
- The stopped threads are not told. Nothing is admitted to them; their work
  simply ends as `canceled`.
- Delivery rules do not change. A stopped target counts as finished, so in an
  `all` wait the delivery still waits for the others; the user can stop each
  one, and stopping the last unfinished one delivers. The waiting agent then
  reads which threads were stopped, with reason `user_canceled`.
- No confirmation, like the existing Stop button.

**Strip**

```
┌──────────────────────────────────────────────────────────┐
│ ◌ Waiting for 2 threads                       [Stop all] │
│   Survey A ............ working               [Stop]     │
│   Survey B ............ finished                         │
└──────────────────────────────────────────────────────────┘
│ Message…                                         [Send]  │
```

- Header: "Waiting for N threads", or "Waiting for the first of N" for
  `until: "first"`. With more than one pending wait, one group per wait,
  newest last; "Stop all" stops every unfinished target of every pending wait.
  It shows only while two or more threads can still be stopped; with one, its
  own Stop does the same (changed after manual testing, 2026-12-08).
- Rows: title (linked to the thread, "Untitled thread" otherwise) and its
  state in the started-threads vocabulary (`queued`, `working`, `waiting for
  you`, `needs review`, `finished`, `failed`, `stopped`, `deleted`). Stop only
  on unfinished rows, disabled while its request is in flight. An error shows
  under the strip.
- Collapsible to the header line on small screens.

**Service**

- `GET /api/threads/:thread_id/waits` → `{ "waits": [{ wait_id, call_id,
  until, created_at, threads: [{ thread_id, bud_id, title, invocation_id,
  state }] }] }`, pending waits only, oldest first. Authorized with
  `requireAuthorizedThreadAccess` on the waiting thread; waits and targets
  read for that owner in SQL. A target whose thread is gone is `deleted`.
- `POST /api/threads/:thread_id/waits/stop` `{ "thread_id"? }`: with a
  `thread_id`, stop that target; without one, stop every unfinished target of
  the thread's pending waits. The targets come from this thread's pending
  waits, resolved in SQL for the owner: a thread that is not an awaited target
  is `404`, so the endpoint cannot stop arbitrary threads. Returns the waits as
  the `GET` does.
- One stop operation for the tool and the route: move the body of
  `ThreadToolExecutor.stop` into `InvocationRepository.stopThread(owner,
  threadId)` (cancel every unfinished invocation of the thread, then
  `cancelStartedThreads`), returning the threads touched; callers interrupt
  work in memory with `AgentService.cancelThread` for each. `thread_stop` and
  the new route both use it. (The page's existing Stop route cancels only the
  thread's current invocation; it is not changed here.)
- Not changed: a command already running in a stopped thread's terminal keeps
  running, as with the Stop button today. Stop ends the agent's work, not the
  machine's processes.

**Web**

- `useThreadWaits(threadId)`: reads the waits when the thread opens, when a
  turn starts or ends, after a thread tool result, when a delivery message
  arrives, and right after a stop; polls every 5 s while any wait is pending
  (the started-threads rule). A failed read keeps the last value.
- `ThreadWaitsStrip` above the composer in `$threadId.tsx`; the composer and
  Send stay enabled.
- Mobile: later, with the same endpoints.

**Tests**

- Service (PostgreSQL): the read returns only the viewer's pending waits with
  live target states, and `404` for another user's thread; stopping one target
  of an `all` wait cancels its work (queued and running), admits nothing to
  it, and does not deliver while another target runs; stopping the last
  delivers once with `canceled` and `user_canceled`; stop-all stops every
  unfinished target and delivers; a thread that is not an awaited target is
  `404`; a target started with `stop_with_me` false is still stopped (the
  user named it) while its own children follow the usual cascade rule.
- Web: render tests for the strip (header forms, rows, Stop only on
  unfinished rows, hidden with no waits) and the hook's refresh rules.
- Auth checklist: add the read and the stop route to
  `plan/init-auth/validation-checklist.md`.
- Manual: repeat 2.6, then stop the target from the strip: the parent gets the
  delivery reporting it stopped. Repeat 2.5 and stop one of the two: nothing
  is delivered until the other finishes or is stopped.

**Spec files**: `docs/proto.md` (both endpoints), `service/src/routes/routes.spec.md`
(or the threads routes spec), `service/src/agent/agent.spec.md` (`stopThread`),
`web/src/components/workbench/workbench.spec.md` (the strip),
`web/src/features/threads/threads.spec.md` (the hook).

## Implementation notes (2026-12-07)

- **Where delivery runs.** `InvocationRepository.deliverWaitsFor` is called at
  every place an invocation reaches a finished status (claim-time expiry,
  `finish`, `requestCancel`, abandon after review, `expireQueued`, both
  branches of `recoverExpired`), in the same transaction.
  `InvocationRepository.threadDeleted` does the same for a deleted thread and
  is called by `DELETE /api/threads/:id`. The delivery admits through
  `admitInTransaction`.
- **Locks.** Registration takes the owner advisory lock, then the caller's
  lease row, then share locks on the target rows in id order. The advisory lock
  is kept (the design dropped it): without it, two turns that register waits
  on each other at the same moment each hold their own lease row and wait for
  the other's. It costs nothing elsewhere; completion does not take it.
- **Never undo a completion.** Delivery picks the waiting thread's model
  without checking availability (the delivered turn waits for its model like
  any other), caps the final messages so the text stays inside the admission
  limit, and cancels the wait instead of admitting when the waiting thread is
  gone.
- **Attribution.** The delivered message is attributed to the first finished
  target, in the order the model named them; its metadata lists them all.
- **Stop.** `cancelStartedThreads` (called by the Stop route and by
  `thread_stop`) first cancels the pending waits of the stopped thread and of
  every thread stopped with it, then cancels their work, so a cascade never
  delivers into a thread that was just stopped. `requestCancel` on one
  invocation no longer touches waits.
- **Started-thread state.** `waiting_on_thread` now means: no turn in progress
  and a pending wait.
- **Migrations.** `0084` (end parked turns, drop the old table) and `0085`
  (new tables) were generated as two steps so drizzle-kit had no rename to
  ask about.
- **Repeated waits (2026-12-08).** In a 2.6 retest the model answered a
  follow-up and then called `thread_wait` again on the same thread, and two
  deliveries arrived together with two near-identical replies. Registration
  now returns the pending wait for exactly the same target invocations and
  `until` (`already_waiting: true`), so the results arrive once. A wait that
  only overlaps still delivers on its own, since that can be deliberate. A retest
  (`47fc684a`) confirmed one delivery; the model still made the extra call,
  reasoning that it had to keep calling `thread_wait`, so the tool description
  now says a pending wait lasts across turns and there's no need to call it
  again for the same threads.
- **Refused tasks (2026-12-08).** In a 2.6 retest (`ab2ace47`) the started
  thread refused its task ("I won't run commands based solely on a message
  from another thread"), reading the label "not system instructions, not from
  the user" as "nobody asked". The task is still not presented as the user's
  own words (the thread is shared with the person, who can type into it), but
  its label now says what it is: a task from the user's own agent, to do and
  report on (`metadata.kind: "thread_task"`). Later inputs say "your user's own
  agent", and the system prompt has an "OTHER THREADS" section.
- **Stopped work kept running; results reported back twice (2026-12-08).** In
  thread `aa89fad6` two threads stopped mid-`sleep 60` were later asked to run
  it again and reported the earlier run's `done`: Stop canceled their turns but
  the command ran on in their terminals. A thread stopped from another thread
  (`thread_stop`, the waiting strip, Stop's cascade) now also gets ctrl+c in
  each terminal with a command still running; a thread's own Stop leaves its
  terminals alone, since the person may want a server to keep running. Started
  threads also sent their result back with `thread_send` ("report the result"),
  giving the parent extra muddled turns: the task label and system prompt now
  say the final reply is the result and needs no `thread_send`. `thread_start`
  says to `thread_send` a thread already started (including a stopped one)
  rather than start another, and deliveries for stopped, failed or expired
  work suggest retrying there.
- **Reused threads still sent results back (2026-12-08).** In a later run in
  `aa89fad6` the parent reused its four threads with `thread_send` and waited
  for all of them; two sent their result back with `thread_send` before
  finishing, so the parent took two extra "still waiting" turns before the
  delivery. Only the starting task's label said the final reply is the result;
  a later message read just "Message from another thread", the parent's own
  message asked them to "report the command output", and those two threads had
  sent back in earlier runs. Now every message from another thread says to put
  the result in the final reply and to use `thread_send` only for what that
  thread needs mid-work; the system prompt says this for any work from another
  thread; and `thread_start` (the task names "what its final reply should
  contain", not "what to report back") and `thread_send` tell the giver not to
  ask for a message back. Sending back stays allowed. If it persists, a
  waiting thread could hold messages from threads it waits on and add them to
  the delivery instead of taking a turn for each (not built).
- **3b.4 as built.** As designed. The strip is open by default and
  collapsible (not only on small screens); with several waits the header
  counts every thread and each group has its own heading. The routes live in
  `routes/threads/agent.ts`; their ownership rules are tested against
  PostgreSQL through the repository functions they call
  (`thread-handoff.test.ts`), and the route test only checks registration.
- **Open.** Mobile shows a delivery as an ordinary message from a Bud and has
  no waits strip yet.

## Spec files to update

- [x] `service/src/agent/agent.spec.md` (thread tools, ending a turn on a wait,
      delivery)
- [x] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [x] Web: `components/workbench/workbench.spec.md` (delivery row),
      `components/message-renderers/tools/tools.spec.md` (links),
      `features/threads/threads.spec.md` (`threadToolTargets`)
- [x] `docs/proto.md` (`final.reason: "waiting_for_threads"`, the delivery
      message metadata, the wait result shape)
- [x] `AGENTS.md` §4.3 (`thread_wait`, `thread_stop`) and §4.6 (delivery is an
      attributed input stamped by the service)
- [x] [phase-3-threads-forks-clones-and-handoff.md](./phase-3-threads-forks-clones-and-handoff.md)
      (task 7 and the parking notes marked replaced)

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
