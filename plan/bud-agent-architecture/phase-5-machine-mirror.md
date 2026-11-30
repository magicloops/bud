# Phase 5: The Bud's repository on its machines

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Scoped. Direction is set; a detailed design is the first task.

## Objective

Each Bud's repository (`BUD.md`, skills, scripts) is mirrored one way from the
service to every machine the Bud is granted, so a terminal there can run a
skill's scripts. The copy on the machine is read-only; all edits go through
the service.

## Context

- Direction: [overview, §5](../../design/agents-machines-and-skills-overview.md)
  (P5-1 to P5-8, blockers P5-B1 to P5-B6, "What the one-way mirror avoids, and
  what remains", "Deferred").
- Depends on phase 4 (the repository) and phase 2 (grants).

## Decisions already made

- One-way mirror, plain file tree with a manifest of hashes, no git on the
  machine.
- Read-only on the machine, so an attempted edit fails visibly.
- A directory per Bud under the daemon's base dir, outside the workspace,
  holding one read-only tree per commit and a pointer to the current one.
- **A loaded skill is bound to a commit.** Loading a skill returns the skill's
  root inside a specific commit's tree on the selected machine, and that tree
  is kept while the invocation can still use it. Without this, a thread could
  read instructions from commit A, another thread could publish B, and the
  first thread would run B's script through the path it was given for A. An
  atomic swap of a single directory does not prevent that.
- Loading a skill always selects the Bud's current commit. So after an edit, a
  fresh load in the same turn gets the new script; the same-turn edit-and-run
  workflow is unchanged.
- `BUD.md` and the catalog in a thread's prompt still wait for compaction.
- Removing a grant deletes that Bud's mirror from the machine.
- A Bud's mirror being readable by other Buds' terminals on the same machine
  is accepted.
- The service never runs skill scripts itself.

## Slice 5.0: detailed design (blocks the rest)

Write `design/bud-repository-mirror.md` settling:

1. Sync protocol: the frames that tell a machine to sync a Bud to a commit and
   report the result; the manifest format.
2. Download path: daemon HTTPS pull with a service-supplied digest and
   ticket, reusing `download_verified` from the browser add-on.
3. Readiness: a status report that updates while connected (today
   capabilities are fixed at startup), and the service-side state per
   (Bud, machine).
4. Write-then-run timing: whether the edit tool waits for online granted
   machines, or reports which are behind.
5. Directory layout: per-commit trees, the current pointer, permissions, and
   the environment variable (which names the Bud's directory, not a commit).
   Note that session env values are visible on the holder's argv, which is
   acceptable for a path and not for secrets.
6. Retention of per-commit trees: what counts as "an invocation can still use
   it" (a turn in progress, a parked turn, a long-running process started from
   the tree), how the service tells the daemon a commit is released, and how
   unreferenced trees are collected. Files unchanged between commits should be
   shared, not copied.
7. Offline machines: catch-up on reconnect; removal of a mirror for a grant
   revoked while offline.
8. Host prerequisites: how a skill declares them and how the daemon checks
   them, using the format's free-text `compatibility` field plus Bud metadata.
9. Whether the browser add-on should move onto the same download and
   readiness machinery.

## Expected slices after the design

### 5a: daemon mirror

- Sync frames, manifest apply into a new per-commit tree, pointer advance,
  read-only permissions, per-Bud lock, collection of released trees.
- Status reporting while connected.
- Removal on grant revoke.

### 5b: service sync

- On each accepted commit, notify online granted machines; on reconnect and on
  new grant, sync to current. Track which commits are held by live
  invocations and release them.
- Ticketed download endpoint for repository content.
- Mirror state per (Bud, machine), shown on the Bud page and to the model in
  the machine context block.

### 5c: skills with scripts

- Skill loading returns the commit-specific skill root on the terminal's
  machine and records which commit the invocation holds.
- Sessions get the Bud directory in their environment.
- Prerequisite check before first use; a clear tool error when unmet.
- A first skill with a script, end to end on two machines.

## Spec files to update

- [ ] `bud/bud.spec.md`, `bud/src/src.spec.md`, a new daemon folder spec
- [ ] `proto/bud/v1/v1.spec.md`, `service/src/proto/proto.spec.md`,
      `service/src/ws/ws.spec.md`
- [ ] `service/src/agent/agent.spec.md`, `service/src/db/db.spec.md`,
      `service/drizzle/migrations/migrations.spec.md`
- [ ] `docs/proto.md`, `bud.spec.md`; `plan/init-auth/validation-checklist.md`

## Impacted contracts

- [x] WSS protocol (sync and status frames; a capability gate)
- [x] SSE events (mirror state on the Bud page)
- [x] DB schema
- [x] Agent tools (skill loading returns a machine path)
- [x] Web UI

## Test plan (outline)

- Daemon: manifest apply is atomic; a corrupted download is rejected; an edit
  attempt on the mirror fails; removal on revoke.
- Integration: commit, then a script runs from the mirror on two machines;
  one machine offline catches up on reconnect; a script written in one tool
  call is runnable in the next after a fresh skill load.
- Regression: thread 1 loads a skill at commit A; thread 2 edits that skill's
  helper, publishing B; thread 1 runs the helper through the root it was
  given and gets A's behaviour; thread 1 loads the skill again and gets B.
  A's tree is collected once nothing holds it.
- Auth: the download ticket is bound to the machine, Bud and commit.

## Rollout

- Service first with the capability gate, then a daemon release.
- Machines on an older daemon show the mirror as unavailable; skills with
  scripts report that clearly.

## Acceptance

- [ ] A Bud writes a script into a skill and runs it from a terminal on a
      granted machine in the same turn.
- [ ] The same skill works on a second granted machine with no extra steps.
- [ ] Removing the machine from the Bud removes the mirror.
- [ ] The Bud page shows which commit each machine holds.
