# Plan: Bud agent architecture (parent implementation spec)

**Status** (2026-12-08): Phases 0 to 4, 1b and 3b are committed and pushed on `feature/bud-agent-architecture`; not deployed, and the daemon changes (1b, 2) are not released. Manual test sessions 1 (Bud content and skills) and 2 (terminals, hand-off, forks) are done to step 2.10; session 3 (a second machine) is deferred, and some items can only be checked at deploy ([manual-test-checklist.md](./manual-test-checklist.md), [manual-test-session.md](./manual-test-session.md)). Next: phase 5's detailed design (slice 5.0); building phase 5 is planned after phases 0 to 4 are merged and deployed, session 3 has run, and the daemon is released.
**Date**: 2026-11-30

## Context

- Designs:
  - [Buds as agents, machines as executors, many terminals per thread](../../design/bud-as-agent-machines-and-terminals.md)
    (decisions D1 to D14, the code audit, blockers B1 to B28)
  - [Overview and sequencing to skills](../../design/agents-machines-and-skills-overview.md)
    (phase 4 and 5 decisions P4-x, P5-x, C1 to C6)
- Background: [reference note on git-defined agents](../../reference/git-defined-agents.md)
- Related specs: [root](../../bud.spec.md), [wire protocol](../../docs/proto.md),
  [db](../../service/src/db/db.spec.md), [agent](../../service/src/agent/agent.spec.md)

## Objective

Change Bud's architecture so it can support skills and, later, MCP.

Target model:

```
User ─1:N─ Bud ─1:N─ Thread ─1:N─ Terminal ─N:1─ Machine
            └──────── grant (N:M) ───────────────┘
```

A Bud is a portable agent that starts barebones and evolves. A machine is a
claimed daemon. A thread is one chat context with a Bud. The first-run flow is:
create an account, message a first Bud with no machine, then add a machine,
start another thread, fork the thread, clone the Bud, or start a new Bud.

Done means phases 0 to 3 are shipped (the architecture) and phases 4 and 5 are
shipped (skills). MCP is deferred and has no phase file.

## Phases

| Phase | File | Outcome | State of design |
|---|---|---|---|
| 0 | [phase-0-groundwork.md](./phase-0-groundwork.md) | Stale docs and duplicate paths cleared; two facts verified | Implemented and committed |
| 1 | [phase-1-many-terminals.md](./phase-1-many-terminals.md) | A thread can have several terminals | Implemented, committed and tested by hand |
| 1b | [phase-1b-lost-terminals.md](./phase-1b-lost-terminals.md) | A terminal whose shell is gone is detected, shown as ended, and restarted in place on first use | Built and committed (`6500c92`); daemon not released; tested by hand with a killed holder and daemon/service restarts (2026-12-07); a machine restart and restarting from inside vim are open |
| 2 | [phase-2-machine-and-bud-split.md](./phase-2-machine-and-bud-split.md) | `machine` and `bud` are separate; grants; a Bud with no machine | Built and committed (`f43244c`; file viewer widening `94edfa0`); daemon not released; grants, the file viewer and Buds are untested by hand (session 3, deferred), and the migration is checked on real data only at deploy |
| 3 | [phase-3-threads-forks-clones-and-handoff.md](./phase-3-threads-forks-clones-and-handoff.md) | Fork a thread, clone a Bud, agent hand-off and messaging | Built and committed (`7bd6b06`); open items in the phase doc. Tested by hand 2026-12-07/08: forks, clones, started threads, messages from another Bud, Stop with children. Fork follow-ups (fork from a message, showing inherited history, remaining fork checks) are in `TODO.md` |
| 3b | [phase-3b-delegated-waits.md](./phase-3b-delegated-waits.md) | `thread_wait` delivers results to the waiting thread instead of parking it; waits on several threads; `thread_stop` | Designed and built 2026-12-07 (from manual test step 2.6), committed (`e815569`); steps 2.5 and 2.6 pass (2026-12-08). Mobile must accept `agent`-origin invocation events before deploy (`TODO.md`) |
| 4 | [phase-4-bud-content-and-skills.md](./phase-4-bud-content-and-skills.md) | `BUD.md`, a git-backed Bud repository, the Bud page, instruction-only skills | Designed (`0f95b65`), built and committed (`66251cf`, slices 4a to 4e); session 1 passes (2026-12-07). Open: the production checks against S3 after the deploy ([bucket and setup](../deploy/bud-content-s3.md), done 2026-12-08), injected-text refusal, the Skills and History tabs in detail, and the context meter's Bud row (`TODO.md`) |
| 5 | [phase-5-machine-mirror.md](./phase-5-machine-mirror.md) | The Bud's repository mirrored one way to its machines | Direction set; detailed design (slice 5.0) in progress 2026-12-08. Building waits for phases 0 to 4 to deploy |

Order is strict for 0 to 3. Phase 4 needs only the Bud entity from phase 2, so
it can start while phase 3 is in progress. Phase 5 needs phase 4. Phase 1b
follows phase 1 and is independent of 4 and 5.

Each phase file lists slices. A slice is one reviewable change that leaves
`main` working.

## Rules that hold across phases

- **No compatibility aliases.** Pre-launch policy applies (AGENTS.md §0). The
  one planned bridge is the daemon reading an identity file that still says
  `bud_id` (phase 2).
- **No mobile bridge.** Only development builds exist (confirmed 2026-11-30).
  Mobile is scoped once, after the whole plan is done, not phase by phase
  (decided 2026-11-30). Each phase file's implementation notes list the
  contract changes a client has to follow.
- **Ownership.** Every new route, stream and table names its owner, filters by
  owner in SQL, returns 404 for another user's resource, and adds an item to
  [the auth validation checklist](../init-auth/validation-checklist.md)
  (AGENTS.md §3.7, §4.6).
- **Schema changes** follow AGENTS.md §6.1: `schema.ts`, `pnpm db:push`,
  `pnpm db:generate`, review the SQL, update `db.spec.md` and
  `migrations.spec.md`. Triggers and functions live only in hand-written
  migrations and must be recreated by hand when names change.
- **Production migration.** Merging to `main` runs the migration, because
  `render.yaml` sets `preDeployCommand: pnpm db:migrate`. Only the team uses
  the service, so no cutover procedure, abort path or maintenance window is
  planned: a brief broken period during a deploy is acceptable. The priority
  is that the migrated data and the new version are correct, so each data
  migration is tested against a copy of real data and checked after it runs.
- **Deploy order.** The service deploys from `main` on merge; the daemon is
  upgraded separately. Each phase states its order (AGENTS.md §4.7).
- **Specs.** Update the spec file of every folder touched, in the same change.
- **Words.** "Fork" is a thread. "Clone" is a Bud. `bud_id` means the agent
  Bud after phase 2 and never a machine.

## Verification commands

```bash
pnpm --dir service test
pnpm --dir web exec tsc -b --noEmit
pnpm --dir web test
cd bud && cargo fmt --check && cargo clippy && cargo test
```

## Risks

| Risk | Where | Mitigation |
|---|---|---|
| Phase 2 migration touches about 25 tables and hand-written triggers | 2a | Mechanical slice with no behaviour change; SQL reviewed by hand; tested on a copy of real data; data checked after it runs |
| Client contract breaks twice (terminal routes, then Bud and machine) | 1, 2 | Service and web ship together per slice; mobile docs updated |
| A conversation can reach more through multi-machine Buds and hand-off | 2, 3 | Per-Bud grants; attributed non-system input; depth and count caps |
| Unreviewed self-edits persist injected text | 4 | Attribution on every commit, changelog and one-step revert on the Bud page, update guidance |
| No spend accounting | 3 | Caps are the only brake; noted as future work |

## Definition of done (per phase)

AGENTS.md §8, plus: the phase's acceptance list passes, the auth checklist has
the new items, `docs/proto.md` matches the code, and the design docs are
updated where implementation changed a decision.

## Future work, not planned here

- MCP and its credential layer.
- Browser on a chosen machine; settings to restrict the file viewer and to
  refuse messages from other Buds.
- Two-way sync and a real git checkout on machines; external GitHub or GitLab
  remotes.
- Secrets storage; memory; time-based compaction; spend accounting.
