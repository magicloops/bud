# Phase 3: Threads, forks, clones and hand-off

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Planned

## Objective

Every way of starting work becomes available, to the user and to an agent:

- a new thread on an existing Bud (fresh context)
- **fork** a thread (same Bud, conversation kept, new terminal)
- **clone** a Bud (new Bud copied from an existing one, fresh thread)
- an agent handing work to its own Bud, another Bud, or a Bud it creates, and
  messaging and waiting on other threads

A thread started by an agent is a normal thread with an origin and
`listed = false`.

## Context

- Decisions: D8, D9, D10, D11 in
  [the detailed design](../../design/bud-as-agent-machines-and-terminals.md).
- Blockers: B23 to B28 there.
- Depends on phase 0 slice 0d for whether provider caching works today.

## Design summary

- One creation operation with two choices: which Bud (existing, new, clone)
  and which context (fresh, or forked from a thread at a point).
- A forked thread records its source and boundary; the conversation loader
  reads the source's history in place, so the request prefix is identical and
  the provider cache is hit. No rows are copied.
- Messages between threads are attributed, non-system input. Waiting parks the
  turn and holds no worker slot.
- A wait names one invocation, not "the thread's next turn", and resolves
  from that invocation's persisted outcome.

## Tasks

### Slice 3a: user-initiated creation

1. Schema: `thread.created_by_thread_id`, `thread.forked_from_thread_id`, fork
   boundary columns (message position, provider-call position, source
   checkpoint id), `thread.listed` (default true); `bud.cloned_from_bud_id`,
   `bud.created_by_thread_id`, `bud.listed`.
2. Creation repository: one entry point taking `{bud: existing | new | clone
   of X, context: fresh | fork of thread T at P}`. Idempotent by creation key.
3. Loader read-through for forks: load the source's context as of the
   boundary (following a chain of forks), then the fork's own rows. Ends at
   the fork's first own checkpoint. Reads the source even if it is
   soft-deleted.
4. Creating a thread never depends on provisioning a terminal. A fork must
   succeed when the Bud has no machine, when the source has no terminal, and
   when the machine is offline.
   - If the source has a default terminal, the fork records that machine and
     cwd as the starting point for its own first terminal. The terminal is
     opened on first use, as terminals are today, not during creation.
   - If there is none, the fork records nothing and behaves like any thread
     with no terminal yet.
   - The handle counter continues from the source's either way.
5. A runtime note at the fork point: any terminal here is new; earlier shell
   state does not carry over. If the source had no terminal, say nothing about
   terminals.
6. Clone copies name (suffixed), colour, default model and grants.
7. Routes: fork a thread; clone a Bud. Owner checks on source and target.
8. Web: "new thread" on a Bud, "fork" on a thread, "clone" on a Bud; a marker
   at the top of a forked transcript linking to the source.

### Slice 3b: agent hand-off

1. `agent_invocation.origin` gains `agent`; update the check constraint. Add
   the wait table (waiting invocation, target invocation, owner; one live
   wait per waiting invocation).
2. Tools:
   - `thread_start {task, bud?, context?, machines?, model?}`: `bud` omitted
     means the same Bud; a Bud id means a new thread there; `"new"` and
     `"clone"` create a Bud first. `context: fork` only on the same Bud.
   - `thread_send {thread, text}`; `thread_wait {thread, invocation?}`;
     `bud_list {}`.
   - `thread_start` and `thread_send` return the id of the invocation they
     admitted on the other thread. That id is what a wait is for.
3. A Bud an agent creates or clones gets at most the creating Bud's grants.
4. Input rows follow the automation pattern: attribution metadata, replayed
   as user-priority input with a "not system instructions" prefix, shown in
   the transcript under the sending Bud's name.
5. A message to a thread that is mid-turn queues to its next turn boundary
   using the existing ordering for queued input.
6. A message naming a Bud and no thread starts a new unlisted thread there.
7. `thread_wait` contract:
   - Target. It waits for one invocation to reach a terminal status
     (`succeeded`, `failed`, `canceled`, `expired`, `needs_review`). With
     `invocation` omitted, the target is the latest invocation this thread
     admitted on that thread, fixed when the wait is registered. A later turn
     on the other thread does not move it. If this thread has admitted
     nothing there, the call is a tool error.
   - Already finished. If the target is terminal, the tool returns its
     outcome at once, with no park. This covers a child that finishes between
     `thread_start` and `thread_wait`.
   - No lost completion. The wait is a persisted row (waiting invocation,
     target invocation). Registering it and checking the target's status
     happen in one transaction that locks the target invocation row; the
     transition to a terminal status takes the same lock and wakes waiters in
     its own transaction. Either the registration sees the outcome or the
     completion sees the waiter.
   - Restart. Parked state is the wait row plus the existing continuation,
     not in-memory listeners. On startup, and periodically, a sweep resumes
     any wait whose target is already terminal.
   - Result. The outcome status and the target's final assistant message, or
     the failure reason. A canceled or deleted target resolves the wait with
     that status; it never hangs.
   - Self and cycles. Waiting on an invocation of the calling thread is a
     tool error. Before parking, follow the chain of waits from the target; if
     it leads back to the caller, refuse with a tool error naming the cycle.
   - Serialized registration. The target-row lock above does not make the
     cycle check safe: when A waits on B while B waits on A, the two
     registrations lock different targets, and each can read the wait table
     before the other's edge is visible. So every wait registration first
     takes a transaction-scoped advisory lock keyed by the owner, then walks
     the chain and inserts the edge under it. All threads in a chain share an
     owner, so one lock per owner covers every possible cycle. The
     target-row lock stays, for the completion race only. Lock order is
     always owner lock, then target row.
   - Stop on the waiting thread removes the wait row. A follow-up from the
     user to a parked thread supersedes the wait under the existing
     supersession rules; the target keeps running (task 10).
   - Parking releases the worker; verify with more waiters than slots.
8. Agent fork: the fork point is the `thread_start` call; the source and the
   fork each get their own result for it.
9. Caps: depth, live agent-started threads per root thread. Refusal is a
   normal tool error that states the limit.
10. Cancel: Stop on a thread cancels its turn and, by default, threads it
    started (opt-out on `thread_start`). A follow-up that supersedes the
    current response cancels only that response.
11. Attention from an unlisted thread (a question, an approval) surfaces on
    its nearest listed ancestor.

### Slice 3c: visibility in clients

1. List queries and the owner feed filter `listed` in SQL; unseen counts and
   push notifications follow.
2. Web: from a thread, show the threads it started with their state, and open
   them; an agent-started row in a transcript links to its thread; attributed
   messages from other Buds render with the sender's name and colour.
3. A toggle to list an unlisted thread or Bud.

## Spec files to update

- [ ] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [ ] `service/src/agent/agent.spec.md`
- [ ] `service/src/routes/routes.spec.md`, `service/src/routes/threads/threads.spec.md`
- [ ] `service/src/runtime/runtime.spec.md`
- [ ] `service/src/notifications/notifications.spec.md`
- [ ] `web/src/features/threads/threads.spec.md`, `web/src/routes/$budId/budId.spec.md`,
      `web/src/components/message-renderers/message-renderers.spec.md`,
      `web/src/components/workbench/workbench.spec.md`
- [ ] `docs/proto.md`, `bud.spec.md`, `AGENTS.md` §4.3 and §4.6 (row stamping
      for agent-origin rows)
- [ ] Mobile contract docs; `plan/init-auth/validation-checklist.md`

## Impacted contracts

- [ ] WSS protocol
- [x] SSE events (new attributed input rows; `listed` on feed rows)
- [x] DB schema (`pnpm db:push` plus a checked-in migration)
- [x] Agent tools
- [x] Web UI

## Test plan

- Unit: creation matrix (Bud choice by context choice); loader read-through
  for a fork, a fork of a fork, and a fork after the source compacts; cap
  enforcement.
- Integration: a second thread on a Bud has the Bud's settings and a fresh
  context; a forked thread answers from earlier context and reports its new
  terminal; a user forks their first conversation before installing a daemon;
  a fork succeeds while the source's machine is offline and opens its terminal
  once the machine returns; a clone changes independently; `thread_wait` with more waiters
  than worker slots; a child that has finished before its parent calls
  `thread_wait` returns at once (the smallest regression test); a completion
  racing the registration is never lost; the service restarts while a parent
  is parked, then the child finishes, and the parent resumes; the child
  finishes during the restart; the child starts a second turn after the
  awaited one and the wait still resolves on the first; a self-wait and a
  two-thread cycle are refused; two registrations that would form a cycle,
  run on two database connections and released together from a barrier
  placed before either takes the owner lock (a barrier after the lock would
  deadlock the test, since the first holder blocks the second from reaching
  it): one edge commits, the other returns the cycle error, and exactly one
  live wait remains; Stop cascades and a follow-up does not; a message to a
  busy thread arrives at the next turn boundary.
- Live: a fork's first request reports cached input tokens on each provider.
- Auth: a thread cannot start, message or wait on another user's thread or
  Bud; unlisted rows are absent from list, feed, unseen counts and push.

## Rollout

- Service and web per slice. No daemon release.
- Additive migration.

## Acceptance

- [ ] The five product actions in the design's D8 table all work.
- [ ] A fork hits the provider cache on its first request.
- [ ] No behaviour branches on whether a thread or Bud was made by an agent,
      beyond `listed` defaults and attribution.
- [ ] A parent waiting on children never stalls the worker pool.
