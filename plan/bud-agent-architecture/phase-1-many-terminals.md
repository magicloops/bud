# Phase 1: Many terminals per thread

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Planned

## Objective

A thread can open, address and close several terminals on its Bud's machine.
The single-terminal experience is unchanged when only one is open.

The ownership model does not change in this phase. "Bud" still means the
device.

## Context

- Decisions: D4 (handles), D5 (send `cwd`), D6 (routes and streams) in
  [the detailed design](../../design/bud-as-agent-machines-and-terminals.md).
- Blockers: B1 to B9 there.
- The daemon needs no structural change: sessions are keyed by session id with
  no cap.

## Design summary

- `terminal_session.handle` (`t1`, `t2`, …), unique per thread, from a counter
  on the thread that never reuses a value. One terminal per thread is marked
  default.
- Terminal tools take an optional `terminal`. Omitted means the default.
- New tools: `terminal_open {cwd?, label?}`, `terminal_close {terminal}`,
  `terminal_list {}`. The `machine` parameter arrives in phase 2.
- REST and SSE move under `/api/threads/:threadId/terminals/:sessionId/…`. One
  SSE connection per terminal. The thread-level routes are deleted.
- Tool results and message `path_context` carry the handle and session id.

## Tasks

### Slice 1a: schema, runtime and API

1. Schema: drop `terminal_session_thread_active_unique_idx`; add `handle`,
   `is_default`, `label`, `open_request_key` (unique per thread where not
   null); add `thread.terminal_handle_seq`; unique
   `(thread_id, handle)`; partial unique on `(thread_id) WHERE is_default AND
   closed_at IS NULL`. Backfill: every open session becomes `t1`, default.
2. `SessionStore`: replace `getSessionForThread` with
   `getDefaultSessionForThread`, `getSessionByHandle`, `listSessionsForThread`.
   `ensureSessionRecordForThread` becomes "open a terminal" and no longer
   treats a unique violation as "someone else won".
   - One `openTerminal` operation, used by `POST /terminals`, by
     `terminal_open` and by the implicit open on first use. In a single
     transaction that locks the thread row: count live terminals and enforce
     the cap, take the next handle from the thread's counter, insert the
     session, and mark it default if the thread has no live default. No
     entry point does any of these steps itself.
   - An explicit open carries a request key (client-supplied for REST; the
     invocation id plus call id for the tool), stored on the session row and
     unique per thread. A retry after a lost response returns the same
     session instead of opening another. The implicit first-use open needs no
     key: under the lock it returns the existing default if there is one.
   - The cap (start with 8) lives here. Over the cap is a 409 for REST and a
     normal tool error for the agent, both naming the limit.
3. Fix every caller that looked a session up by thread alone (list in B2):
   agent cancel, lease-loss interrupt, wait supersession, cwd stamping, thread
   delete, file open. Cancel and interrupt act on terminals with pending work.
4. Runtime state: `pending_tool` and `waiting_for_terminal` carry a session id;
   the terminal-wait finalizer is keyed by session.
5. Send `cwd` in `terminal_ensure` when the session row has one.
6. Routes: `GET/POST /api/threads/:threadId/terminals`, and
   `/terminals/:sessionId/{stream,input,resize,history,snapshot}`, `DELETE`.
   Authorize through the owned thread before attaching listeners. Delete the
   thread-level routes.
7. Thread rows: replace `session_id`, `session_state`, `has_terminal_session`
   with `terminals: [{session_id, handle, label, state, is_default}]` in the
   list, the detail response and the owner feed.
8. File open resolves against where the message was produced, not against the
   thread's current default terminal.
   - Stamp `path_context` with the originating session id, the machine (the
     device `bud_id` in this phase), and the host cwd. Today it carries the
     host cwd only (`service/src/files/file-edge.ts:816-827`).
   - Open uses the recorded machine and cwd. It does not need the originating
     terminal to still be open.
   - Older messages that have a cwd but no session or machine use the thread's
     machine, which is unambiguous until phase 2. Messages with no usable
     `path_context` keep today's behaviour. Write this rule down as the
     "legacy provenance" rule; phase 2 extends it.

### Slice 1b: agent tools

1. Add the optional `terminal` parameter to `terminal_send`,
   `terminal_observe`, `terminal_wait`; add the three new tools.
2. `TerminalToolExecutor`: resolve by handle; an unknown or closed handle is a
   normal tool error that lists the open handles.
3. Results include `terminal` (handle) and the cwd. `path_context` and
   `terminal_visibility` metadata include the session id.
4. System prompt: replace "one persistent terminal session per conversation
   thread" with the new model, and say when a second terminal is worth opening
   (a long-running process, a second directory).
5. Compaction: the "current terminal context" block lists every open terminal.
6. `terminal_open` calls the shared `openTerminal` operation from slice 1a,
   which owns the cap, the handle and the default. The tool adds nothing of
   its own.

### Slice 1c: web

1. `useTerminalSession` takes a session id; one instance per open terminal
   being viewed.
2. Terminal pane: tabs or a switcher by handle and label; open and close
   controls.
3. Auto-open follows the terminal named by the tool call.
4. Thread cards read the `terminals` array. Debug panel takes the selected
   session.
5. Bud settings "Sessions" tab lists several sessions per thread.

## Spec files to update

- [ ] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [ ] `service/src/runtime/runtime.spec.md`, `service/src/runtime/terminal/terminal.spec.md`
- [ ] `service/src/agent/agent.spec.md`
- [ ] `service/src/routes/routes.spec.md`, `service/src/routes/threads/threads.spec.md`
- [ ] `service/src/files/files.spec.md`
- [ ] `web/src/features/threads/threads.spec.md`, `web/src/routes/$budId/budId.spec.md`,
      `web/src/components/workbench/workbench.spec.md`, `web/src/lib/lib.spec.md`
- [ ] `docs/proto.md`, `bud.spec.md` (domain model), `AGENTS.md` §4.2 and §4.3
- [ ] Mobile contract docs found in phase 0
- [ ] `plan/init-auth/validation-checklist.md`

## Impacted contracts

- [ ] WSS protocol (no new frames; `terminal_ensure.config.cwd` is now sent)
- [x] SSE events (terminal stream path; thread row shape on the owner feed)
- [x] DB schema (`pnpm db:push` plus a checked-in migration)
- [x] Agent tools
- [x] Web UI

## Test plan

- Unit: handle allocation never reuses; default terminal rules; tool executor
  resolution and errors.
- Concurrency: with seven terminals live, a REST open and a tool open race
  for the last slot: exactly one succeeds, the other gets the cap error, and
  handles are distinct. With none live, two parallel opens produce exactly
  one default. A REST open retried with the same request key, and a tool call
  replayed after a lost result, each return the original session.
- Integration: two terminals in one thread with independent cwd, byte offsets
  and command lifecycle; cancel interrupts only terminals with pending work;
  closing the default promotes another or leaves none; a file link from a
  message produced in `t2` (in another directory) still opens the right file
  after `t2` is closed.
- Auth: a second user gets 404 on every per-terminal route and on the stream
  before any listener attaches.
- Manual: agent opens a dev server in `t2` and keeps working in `t1`.

## Rollout

- Service and web in one merge per slice. 1a and 1c ship together, since 1a
  removes routes the web uses. 1b can follow.
- No daemon release needed.
- Migration: additive columns and a backfill; the dropped index is the only
  removal.

## Acceptance

- [ ] A thread with one terminal behaves as before, including prompt text
      seen by the model when it never opens a second.
- [ ] A thread can hold two or more live terminals, each streamed separately.
- [ ] No code path looks a terminal up by thread id alone.
- [ ] History shows which terminal each tool result came from.
