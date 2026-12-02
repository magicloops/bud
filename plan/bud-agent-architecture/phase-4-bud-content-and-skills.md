# Phase 4: Bud content and instruction-only skills

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: All slices (4a to 4e) built 2026-12-01; uncommitted, not deployed, and largely unverified outside automated tests (see the manual test checklist). Design drafted for review ([design/bud-content-and-skills.md](../../design/bud-content-and-skills.md), 2026-12-01). Reviewed the same day; its choices are confirmed. Nothing built.

## Objective

A Bud has content of its own that evolves: a `BUD.md` (its counterpart to
AGENTS.md) and skills, in a git-backed repository the service manages. The Bud
and the user can both change it, every change is tracked, and the user can see
and revert changes on a Bud page. Skills here are instructions only; running a
skill's scripts on a machine is phase 5.

## Context

- Direction: [overview, §4](../../design/agents-machines-and-skills-overview.md)
  (P4-1 to P4-16, C1 to C6, "What free self-editing requires", "Write any
  time, reload at compaction", "Git library or git binary").
- Outside facts checked 2026-11-30: overview, §10.
- Depends on the `bud` entity from phase 2. Does not depend on phase 3, except
  that clone must copy the repository once both exist.

## Decisions already made

- One git repository per Bud, managed by the service, stored in a blob store
  (Amazon S3 in production, local files in development). The database holds a
  pointer to the current commit. External remotes come later.
- A Bud edits its own `BUD.md`, skills and scripts with no approval. Approval
  for executable content is a future setting, off by default, with one place
  in the change path for the check.
- The Bud's edit tool is `apply_patch`-style.
- The user edits `BUD.md` and skills on a Bud page that also shows the
  changelog and reverts.
- Writes happen at any time; a thread reloads the Bud's content only at
  compaction. A thread's revision is stored on its checkpoint.
- Update guidance tells the Bud to record what the user asked for or what it
  verified by doing, and never to write secrets.
- Standard `SKILL.md` directories, unchanged.

## Slice 4.0: detailed design (blocks the rest)

Drafted: [`design/bud-content-and-skills.md`](../../design/bud-content-and-skills.md).
Its section 12 records the choices made there and their review. It settles:

1. Git implementation: confirm the library choice against real needs (blob
   format, revert, diff for the changelog, later push to GitHub and GitLab).
   Define the repository interface.
2. Repository layout: `BUD.md`, `skills/<name>/SKILL.md`, where Bud-specific
   metadata lives.
3. Blob keys, the pointer row, and the publish order (write blob, then advance
   pointer with an expected-parent check).
4. Prompt composition: service base prompt plus `BUD.md`; where the skill
   catalog sits; how this fits the append-only prompt and the context budget.
5. Checkpoint changes: the Bud commit on `agent_context_checkpoint`; what a
   thread with no checkpoint uses.
6. The acceptance function all edits pass through, and the commit attribution
   format (thread and turn, or user).
7. Ownership and routes for the Bud page (AGENTS.md §3.7).
8. The first skills: moving browser and frontend guidance out of the default
   prompt.

## Expected slices after the design

### 4a: repository and storage

**Built 2026-12-01, not deployed.** `service/src/blob/` and
`service/src/bud-content/`; migration `0078`. Nothing calls it from a route or
a tool yet.

- Blob store interface with local and S3-compatible backends.
- Repository service: read file, apply commit against an expected parent,
  log, diff, restore. A Bud has no repository until its first change (copy on
  write). A clone copies the pointer and shares the source's packs.
- Pointer column on `bud`. No backfill.
- Open: the S3 backend has not been run against Amazon S3 itself.

### 4b: prompt and reload

**Built 2026-12-01, not deployed.** Migration `0079`. Nothing can write Bud
content until 4c, so no thread shows a difference yet.

- The loader emits `BUD.md` at the thread's commit as a system message after
  the base prompt and runtime instructions.
- Record the commit on checkpoints and on thread creation; reload at
  compaction; forks inherit the source's revision.
- Context budget accounting includes `BUD.md`.

### 4c: edit paths

**Built 2026-12-01, not deployed.** Tools `bud_read` and `bud_apply_patch`,
`BudContentChanges`, and the six owner routes (the page that uses them is 4d).
Not yet tried with a real model.

- `apply_patch`-style tool scoped to the Bud's repository; a failed patch
  returns current content so the Bud can retry.
- Update guidance in the base prompt.
- User edit routes.

### 4d: Bud page

**Built 2026-12-01, not deployed and not opened in a browser.** Route
`/$budId/content`, reached from Bud settings → General → "Open instructions
and skills", with three tabs: Instructions, Skills, History. `bud_read` and
`bud_apply_patch` rows in a thread now show a summary, and a patch row links
to its change.

- Current `BUD.md` and skills, editable.
- Changelog with who or what made each change, diffs, and revert.

### 4e: instruction-only skills

**Built 2026-12-01, not deployed and not tried with a real model.** The
frontend and browser guidance has left the base prompt; whether a Bud loads
the skills when it should is unverified and should be checked before deploy.

- Catalog of name and description in context, fixed until compaction.
- A skill-loading tool that returns a skill's `SKILL.md` and lists its files.
- Validation of frontmatter on commit (required `name` and `description`,
  limits from the spec).
- Built-in skills shipped with the service; a Bud's skill of the same name
  replaces one.
- `browser` and `frontend` as the first built-in skills, with their guidance
  removed from the base prompt. Check with real prompts that each is loaded
  when it should be.

## Spec files to update

- [ ] `service/src/agent/agent.spec.md`, `service/src/db/db.spec.md`,
      `service/drizzle/migrations/migrations.spec.md`,
      `service/src/routes/routes.spec.md`, `service/service.spec.md`
- [ ] A new folder spec for the repository and blob code
- [ ] `web/src/routes/routes.spec.md` and the new page's folder spec
- [ ] `docs/proto.md`, `bud.spec.md`, `render.yaml` notes if storage config
      is added; `plan/init-auth/validation-checklist.md`

## Impacted contracts

- [ ] WSS protocol
- [x] SSE events (if the Bud page or thread shows live change events)
- [x] DB schema
- [x] Agent tools
- [x] Web UI

## Test plan (outline)

- Repository: concurrent commits against one parent (one wins, one retries);
  revert; clone preserves history; local and S3-compatible backends behave the
  same.
- Reload: a `BUD.md` change is absent from a running thread's prompt until
  compaction and present in a new thread at once.
- Edit tool: stale patch fails cleanly; the service base prompt cannot be
  changed.
- Auth: Bud page routes are owner-only.

## Rollout

- Production needs an Amazon S3 bucket and credentials configured on Render
  before 4a deploys (owner task).
- No daemon release.

## Acceptance

- [ ] "Always use pnpm here" results in a commit to `BUD.md`, visible on the
      Bud page, attributed to the thread and turn.
- [ ] A new thread on that Bud follows the instruction without being told.
- [ ] The user can edit and revert on the Bud page.
- [ ] A skill's instructions load on demand and the catalog does not change
      mid-conversation.
