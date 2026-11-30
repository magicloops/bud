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
- A fixed directory per Bud under the daemon's base dir, outside the
  workspace; terminals get its path in an environment variable.
- Scripts and skill instructions are read at the Bud's current commit when
  used. `BUD.md` and the catalog in a thread's prompt still wait for
  compaction.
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
5. Directory layout, permissions, and the environment variable name. Note
   that session env values are visible on the holder's argv, which is
   acceptable for a path and not for secrets.
6. Offline machines: catch-up on reconnect; removal of a mirror for a grant
   revoked while offline.
7. Host prerequisites: how a skill declares them and how the daemon checks
   them, using the format's free-text `compatibility` field plus Bud metadata.
8. Whether the browser add-on should move onto the same download and
   readiness machinery.

## Expected slices after the design

### 5a: daemon mirror

- Sync frames, manifest apply (add, replace, delete), atomic swap, read-only
  permissions, per-Bud lock.
- Status reporting while connected.
- Removal on grant revoke.

### 5b: service sync

- On each accepted commit, notify online granted machines; on reconnect and on
  new grant, sync to current.
- Ticketed download endpoint for repository content.
- Mirror state per (Bud, machine), shown on the Bud page and to the model in
  the machine context block.

### 5c: skills with scripts

- Skill loading returns the skill's root on the terminal's machine.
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
  call is runnable in the next.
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
