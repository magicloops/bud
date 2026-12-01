# Phase 0: Groundwork

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Planned

## Objective

Clear the small debts that later phases would otherwise trip over, and verify
two facts the later designs assume. No product behaviour changes.

## Context

Source: the "Existing debt worth clearing first" list in
[the detailed design, §5](../../design/bud-as-agent-machines-and-terminals.md).
Items marked *(audit)* there were reported by a code audit and should be
re-confirmed in code before changing anything.

## Tasks

### Slice 0a: docs that are wrong today

1. AGENTS.md §4.3 names `terminal.run`, `terminal.send`, `terminal.observe`.
   The live tools are `terminal_send`, `terminal_observe`, `terminal_wait`
   (`service/src/agent/tool-definitions.ts`). Correct the table.
2. `docs/proto.md` shows `session_id` on `terminal.output` and
   `terminal.status`; the emitters do not send it. Fix the doc to match the
   code. Phase 1 moves these streams anyway.
3. `service/drizzle/migrations/migrations.spec.md`: snapshot range is stale.
4. `service/src/db/db.spec.md`: relationship diagram lists push endpoints
   under bud and omits `terminal_command`; index list mentions a removed table.
5. `design/bud-base-dir-and-local-identity.md` and
   `design/terminal-session-lifecycle-and-thread-uniqueness.md`: add a short
   "superseded in part" note at the top (base dir default; tmux).

### Slice 0b: one thread-creation path

1. Confirm whether the plain insert in `service/src/routes/threads/core.ts`
   and the legacy non-durable message path in
   `service/src/routes/threads/messages.ts` are still reachable, given that
   durable mode is described as always on.
2. If unreachable, delete them. If reachable, route them through the
   creation operation in task 3.
3. Extract a transaction-aware creation operation from
   `ThreadCreationRepository.create`
   (`service/src/routes/threads/creation-repository.ts:58`): it takes the
   caller's transaction and an explicit origin, inserts the thread, and stamps
   owner and `tenant_id` from the Bud. It opens no transaction of its own and
   admits nothing. `create` becomes a caller of it: it keeps its own
   transaction, receipt and `origin: "human"` admission.
4. Two live paths insert threads directly today, each inside a transaction
   that also admits the invocation and updates delivery state:
   - scheduled and event automation admission
     (`service/src/personal-data/automation-admission.ts:128`)
   - contact-bootstrap admission
     (`service/src/personal-data/bootstrap-admission.ts:87`)

   Neither stamps `tenant_id`. Move both onto the task 3 operation, passing
   their existing transaction and keeping their automation origin. They must
   not call the public `create`: it would open a second transaction, stamp
   `origin: "human"`, and leave a thread behind if the admission rolled back.
5. Phases 2 and 3 build every creation flow on the task 3 operation.

### Slice 0c: vestiges

1. `capabilities.max_concurrency` is hard-coded to 1 in the daemon and
   enforced nowhere. Remove it from `hello`, the service parser and
   `docs/proto.md`. This needs a daemon release; the service must tolerate its
   absence first.
2. The daemon's reconnect journal is read but never written. Decide: delete
   the read path, or write it. Recommendation: delete it now. Phase 2b does not
   rely on the report for terminal cleanup; it adds a confirmed close that
   reads the holder registry instead.
3. `terminal_command.thread_id` and `bud_id` have no foreign keys. Add the
   thread FK (set null). Leave `bud_id`; phase 2 renames it.

### Slice 0d: verifications (no code unless a gap is found)

1. **Provider prompt caching.** Confirm with live requests whether Anthropic
   requests are cached today. A grep found no cache breakpoints set in
   `service/src/llm/providers/anthropic.ts`, only usage read back. Phase 3's
   fork design and phase 4's reload-at-compaction rule both assume caching
   works. Record the result in `debug/` and fix separately if it is a gap.
2. **Mobile contract docs.** List the docs under `design/` and `reference/`
   that describe the terminal routes and `bud_id` on thread creation, so
   phases 1 and 2 know what to update.

## Spec files to update

- [ ] `AGENTS.md`, `docs/proto.md`
- [ ] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [ ] `service/src/routes/threads/threads.spec.md`,
      `service/src/personal-data/personal-data.spec.md`
- [ ] `bud/src/src.spec.md`, `service/src/ws/ws.spec.md` (slice 0c)

## Impacted contracts

- [x] WSS protocol (removal of `max_concurrency`)
- [ ] SSE events
- [x] DB schema (one FK; `pnpm db:push` plus a checked-in migration)
- [ ] Agent tools
- [ ] Web UI

## Test plan

- Existing suites pass.
- Thread creation, for each of the UI path, automation admission and
  bootstrap admission: the thread inherits `tenant_id` and owner from its
  Bud; the admitted invocation keeps its origin (`human` for the UI,
  automation for the other two); a failure injected after the thread insert
  and before commit leaves no thread row.

## Rollout

- 0a, 0b, 0d: service only.
- 0c: service first (tolerate a missing field), then a daemon release.

## Acceptance

- [ ] AGENTS.md §4.3 matches `tool-definitions.ts`.
- [ ] One operation inserts thread rows; no other `insert` into `thread`
      remains outside scripts and tests.
- [ ] `max_concurrency` and the unused journal read are gone.
- [ ] A `debug/` note records whether each provider's cache is hit today.
