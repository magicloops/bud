# Phase 5: The Bud's repository on its machines

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status** · Implemented with [CLI Phase 5](../skills-and-cli/phase-5-scripts.md).
The original scope follows. See the [current protocol](../../docs/proto.md#bud-repository-mirror-v1)
and [validation checklist](../skills-and-cli/validation-checklist.md#phase-5-evidence)
for actual contracts and remaining manual checks.

## Objective

Each Bud's repository (`BUD.md`, skills, scripts) is mirrored one way from the
service to every machine the Bud is granted, so a terminal there can run a
skill's scripts. The copy on the machine is read-only; all edits go through
the service.

Every Bud file also has one path that agents and users can both use: the
agent cites it and runs commands with it, and a person who opens it sees the
Bud's current file, whether or not any machine holds a copy.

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
- **One path per Bud file.** A Bud file is named by its path in the mirror
  (`<base_dir>/buds/<bud_id>/current/<path>`, or `commits/<sha>/` for a
  pinned tree). The Bud's tools hand that path out; the agent never builds it
  and needs no rule about how to cite Bud files. Opening the path in the web
  shows the file from the service's repository, never from a machine. See
  slice 5.1.

## Slice 5.0: detailed design (blocks the rest)

Drafted 2026-12-08 in [`design/bud-repository-mirror.md`](../../design/bud-repository-mirror.md)
(open questions at its end). It settles:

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
   The path shape below `<base_dir>` is fixed by slice 5.1
   (`buds/<bud_id>/current/…` and `buds/<bud_id>/commits/<sha>/…`); settle
   only what lies around it.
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

## Slice 5.1: one path per Bud file (can ship before the mirror)

### Why

In manual test step 1.13 (thread `733e72a9-5efc-47c6-9422-85671b5aabfe`) the
agent wrote a skill and replied "Saved at
[skills/todo-app-local/SKILL.md](/Users/adam/bud/skills/todo-app-local/SKILL.md)".
It had joined the Bud path to the terminal's working directory, which is a
path that does not exist. The chat turns paths into file actions in links and
in inline code alike (`markdown-file-actions.ts`), so backticks alone would
not have helped. A prompt rule ("don't link Bud files") hides the problem; the
aim is instead one path that is real on the machine once the mirror exists,
and that opens correctly before then, with no machine, or with the machine
offline.

### Design

- **Path shape.** `<base_dir>/buds/<bud_id>/current/<path>` for the Bud's
  current content, `<base_dir>/buds/<bud_id>/commits/<sha>/<path>` for one
  commit. `<base_dir>` is the daemon's base dir (`~/.bud`, `~/.bud-dev` in
  development, or a configured `base_dir`). The machine reports its absolute
  base dir to the service, and tool results use the base dir of the thread's
  current machine, so the path is absolute and real there. A Bud with no
  machine, or a machine that has not reported one, gets `~/.bud/buds/…`: it
  still opens in the chat, because the web matches on what follows `buds/`.
- **Tools hand out the path.** `bud_read` (each listed file and the read
  file), `bud_apply_patch` (each changed path) and `skill_load` (the skill's
  root and `SKILL.md`) return `machine_path` beside the repository path.
  Until the mirror exists on that machine the result also says
  `on_machine: false` and a short note that the path opens in the chat but is
  not yet a file a terminal can read. With the mirror (5c) it is true, and
  `skill_load` returns the commit-specific root as already decided.
- **The web resolves it.** The chat's file-path recognition (links and inline
  code) matches `…/buds/<bud_id>/(current|commits/<sha>)/<path>` whatever
  precedes it, and opens the Bud page's file view instead of the machine file
  viewer: `/$budId/content` gains `?path=` beside `?commit=`. The Bud is
  resolved with `getAuthorizedBud` for the viewer as for any Bud page; a Bud
  the viewer does not own is a 404, so a pasted path cannot read another
  user's content. A path that matches the shape but names no file opens the
  Bud page with a "not in this version" message, not an error page.
- **Even with the mirror**, opening the path shows the service's copy: the
  repository is the source of truth, it is editable from there, and it does
  not depend on which machine is online or how far behind its mirror is.
- **Prompt.** No new formatting rule. The BUD.md and skills section says only
  that the tools give each file's path, that this is the path to cite, and
  whether a terminal can read it yet.
- **Mobile** renders the same chat Markdown; it needs the same match and a
  route to its Bud content view (bud-mobile, coordinated with this slice).

### Open points

- How the machine reports its base dir: a `hello` field (fixed per daemon
  run) is enough.
- Whether `bud_list` should also carry each Bud's path prefix, for agents
  that message another Bud about its files.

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
  machine (the 5.1 `machine_path`, now with `on_machine: true`) and records
  which commit the invocation holds.
- Sessions get the Bud directory in their environment.
- Prerequisite check before first use; a clear tool error when unmet.
- A first skill with a script, end to end on two machines.

## Spec files updated

- [x] `bud/bud.spec.md`, `bud/src/src.spec.md`
- [x] `proto/bud/v1/v1.spec.md`, `service/src/proto/proto.spec.md`,
      `service/src/ws/ws.spec.md`
- [x] `service/src/agent/agent.spec.md`, `service/src/db/db.spec.md`,
      `service/drizzle/migrations/migrations.spec.md`
- [x] `docs/proto.md`, `bud.spec.md`; `plan/init-auth/validation-checklist.md`
- [x] 5.1: `service/src/bud-content/bud-content.spec.md` (tool results),
      `web/src/components/message-renderers/message-renderers.spec.md` (path
      matching),
      `web/src/routes/$budId/budId.spec.md` (`?path=`), `AGENTS.md` §4.3
      (`bud_read`, `skill_load`, `bud_apply_patch` results)

## Impacted contracts

- [x] WSS protocol (sync and status frames; a capability gate)
- [ ] SSE events (the Machines tab polls the existing API)
- [x] DB schema
- [x] Agent tools (skill loading returns a machine path; 5.1: every Bud
      content tool returns `machine_path`)
- [x] Web UI (5.1: Bud file paths open the Bud page's file view)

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
- 5.1: tool results carry `machine_path` with the machine's base dir, and the
  default for a Bud with no machine; the web matcher opens `current` and
  `commits/<sha>` paths, in links and inline code, on the Bud page at that
  file and version; a path naming another user's Bud is a 404; a missing file
  opens the Bud page with a message. Manual: repeat test step 1.13 and click
  the path in the reply.

## Rollout

- Service first with the capability gate, then a daemon release.
- Machines on an older daemon show the mirror as unavailable; skills with
  scripts report that clearly.

## Acceptance

- [ ] 5.1: after writing a skill, the agent's reply names its file by the
      path the tool gave, and clicking it opens that file on the Bud page,
      for a Bud with a machine and one without.
- [x] A Bud writes a script into a skill and runs it from a terminal on a
      granted machine in the same turn.
- [x] The same skill works on a second granted machine with no extra steps.
- [x] Removing the machine from the Bud removes the mirror.
- [x] The Bud page shows which commit each machine holds.
