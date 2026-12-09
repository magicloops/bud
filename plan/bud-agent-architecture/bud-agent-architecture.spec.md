# bud-agent-architecture

Implementation planning documents for changing what a Bud is: from a claimed
device with single-terminal threads, to a portable, evolving agent that works
across machines through many terminals and can carry skills.

## Purpose

This folder turns the design work in:

- [../../design/bud-as-agent-machines-and-terminals.md](../../design/bud-as-agent-machines-and-terminals.md)
- [../../design/agents-machines-and-skills-overview.md](../../design/agents-machines-and-skills-overview.md)

into a phased implementation and validation plan.

The plan assumes:

- a Bud is its own entity with one or more threads; a machine is a claimed
  daemon; a Bud uses machines through grants and can have none
- "fork" means a thread and "clone" means a Bud
- no compatibility aliases and no mobile bridge (only development builds exist)
- phases 0 to 3 deliver the architecture; phases 4 and 5 deliver skills; MCP
  is deferred and has no phase file
- phases 4 and 5 each begin with a detailed design doc

## Files

### `implementation-spec.md`

Parent spec: objective, target model, phase table, rules that hold across
phases, verification commands, risks, definition of done, and future work.

### `phase-0-groundwork.md`

Stale docs corrected, one thread-creation path, removal of vestigial daemon
fields, and two verifications (provider prompt caching, mobile contract docs).

### `phase-1-many-terminals.md`

Several terminals per thread: per-thread handles, an optional `terminal`
target on terminal tools, open/close/list tools, session-addressed REST and
SSE, and the web terminal switcher.

### `phase-1b-lost-terminals.md`

Built: detecting a terminal whose holder is gone (machine restart or a
killed holder), a `lost` state, a message in the pane,
and restart in place on first use. Needs a daemon release.

### `phase-2-machine-and-bud-split.md`

Splitting today's `bud` table into `machine` and `bud`, the grant table, a Bud
with no machine, the per-machine agent environment, Bud and machine routes and
UI, the wire field rename, and the widened file viewer.

### `phase-3-threads-forks-clones-and-handoff.md`

One creation operation for new threads, forks and clones; cache-preserving
fork by loader read-through; agent hand-off, messaging and waiting; list
visibility; cancel rules and caps.

### `phase-3b-delegated-waits.md`

Built and committed; steps 2.5 and 2.6 pass by hand (2026-12-08): `thread_wait` registers a delivery and ends the turn
instead of parking it; the results of all (or the first of) the threads it
names arrive in the waiting thread as one quiet attributed message; user
messages in the meantime are ordinary turns; `thread_stop` stops a started
thread. Replaces phase 3's parking contract, its supersede rule and its cycle
check.

### `phase-4-bud-content-and-skills.md`

Built and committed (design in `design/bud-content-and-skills.md`): `BUD.md`,
the git-backed Bud repository in a blob store, the `apply_patch`-style edit
tool, reload at compaction, the Bud page, and instruction-only skills.

### `phase-5-machine-mirror.md`

Scoped; detailed design in progress (slice 5.0, 2026-12-08): the one-way, read-only mirror of a Bud's
repository on its machines, sync and readiness, and skills with scripts.
Slice 5.1, one path per Bud file that tools hand out and the web opens on the
Bud page, can ship before the mirror.

### `manual-test-checklist.md`

What has to be checked by hand, by phase, with what has been ticked off and
when. Updated in the same change as any behaviour only a person can confirm.

### `manual-test-session.md`

Scripts for covering most of the checklist in three sessions: Bud content and
skills (one daemon), then terminals, forks and hand-off (one daemon), then a
second machine. Each step separates what to do and the message to paste from
what should happen, and names the checklist items it covers. Ends with what
the sessions cannot reach (machine restart, existing data, S3, released
daemon, Anthropic).

### `phase-2a-post-migration-checks.sql`

Read-only checks to run after migrations 0072 to 0074. Every check row should
report 0.

## Dependencies

- Phases 0 to 3 are strictly ordered.
- Phase 4 needs phase 2; it can overlap with phase 3.
- Phase 1b needs phase 1 and a daemon release.
- Phase 5 needs phases 2 and 4, and a daemon release.

## TODOs

<!-- SPEC:TODO -->
- Review `design/bud-repository-mirror.md` (phase 5, slice 5.0; drafted 2026-12-08) and settle its open questions.
- Plan MCP and its credential layer once skills have shipped.
