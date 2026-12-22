# bud-content

A Bud's own content (`BUD.md` and skills) as a git repository the service
manages. This folder holds the repository and its storage (phase 4a), what a
thread's prompt carries from its Bud (phase 4b), and the one path by which
content changes (phase 4c). The agent's tools are in `../agent/bud-tools.ts`
and `../agent/bud-tool-executor.ts`; the owner's routes are in
`../routes/bud-content.ts`. Skills (phase 4e) are parsed and validated here;
the built-in ones live in `../agent/skills/`.

Design: [`design/bud-content-and-skills.md`](../../../design/bud-content-and-skills.md).
Plan: [`plan/bud-agent-architecture/phase-4-bud-content-and-skills.md`](../../../plan/bud-agent-architecture/phase-4-bud-content-and-skills.md).

## Model

- One repository per Bud. History is linear: every change is one commit whose
  only parent is the previous head. Nothing is merged.
- `bud.content_commit` is the only authority for which commit is a Bud's
  current content. Null means nothing has been written, which reads as empty
  content. There is no repository until a Bud's first change.
- Each head is stored as one packfile holding every object reachable from it,
  under `bud-content/packs/<commit>.pack` in the blob store. One read loads the
  whole repository with its history.
- Packs are keyed by commit alone. A clone copies only the pointer and shares
  its source's packs until either Bud changes.
- A change is published by writing the pack, then advancing the pointer only
  if it still equals the commit the change was made against. Losing that race
  is `stale_parent`; the pack written is unreferenced and harmless.
- A commit id is only ever resolved among the objects of the Bud's own head
  pack, and must be a commit. Another Bud's commit is `unknown_revision`.

## Ownership

`BudRepository` does not check who may read or change a Bud. Readers resolve
the Bud for the acting owner first: routes with `getAuthorizedBud`, the agent's
tools from the calling thread, the conversation loader from the thread it is
loading. Every write goes through `BudContentChanges`, which resolves the Bud
for the owner itself, so no caller can write to a Bud it does not own.

## Files

### `repository.ts`

`BudRepository(blobs, pointer)`, the only module that uses `isomorphic-git`.

| Method | Purpose |
|---|---|
| `head(budId)` | The current commit, or null |
| `listFiles(budId, at?)` | Path, mode and size of every file at a commit (the head by default) |
| `readFile(budId, path, at?)` | A file's text, or null when there is no such file |
| `readFiles(budId, wanted, at?)` | The text of every file a predicate accepts, in one unpack |
| `log(budId, { before?, limit })` | Commits newest first, each with its parent, summary, attribution, time and changed paths |
| `diff(budId, commit)` | Each changed file's status and unified diff against the commit's parent |
| `prepareCommit(budId, input)` | Store the pack without advancing the pointer. Return commit, parent, changed paths and a conditional publish operation. |
| `commit(budId, { expectedParent, changes, summary, attribution })` | One commit applying the changes (`content: null` deletes), made the head |
| `restore(budId, { to, expectedParent, attribution })` | A new commit whose content is that of the earlier commit `to` |

Errors are `BudContentError` with a `code`: `stale_parent` (with the current
`head`), `no_change`, `invalid_path`, `unknown_revision`, and `content_missing`
(the pointer names a commit whose pack is gone, which is never treated as empty
content).

`assertContentPath` enforces the structural rules for a path: relative, at most
200 characters, no empty, dot-leading or padded segment, no backslash or
newline. What a repository may contain (top-level names, sizes, counts, skill
frontmatter) is enforced where changes are accepted, in slice 4c.

Each operation unpacks the pack into a temporary git directory and removes it
afterwards. Packs are immutable, so they are cached in memory by commit, up to
32 MB in total.

Also exports `BudContentPointer`, the interface the repository uses to read and
advance the head, and `packKey`.

### `pointer.ts`

`DatabaseBudContentPointer`: `BudContentPointer` on `bud.content_commit`.
`advance` is one `UPDATE … WHERE content_commit IS NOT DISTINCT FROM expected`
and does not move a deleted Bud's pointer.

### `attribution.ts`

Who made a change, as commit trailers: `Bud-Actor` (`agent` or `user`), then
`Bud-Thread`, `Bud-Invocation` and optional `Bud-Call`, or `Bud-User`; a restore
adds `Bud-Restores`. The summary is forced to one bounded line and only the
last paragraph of a message is read as trailers, so text supplied by a model or
a user cannot pose as attribution. Authors are fixed placeholder identities
(`Bud`, `User`, `Bud service` at `bud.invalid`): no person's name or email goes
into a commit, because the history may later be pushed to an outside git host.

### `prompt-text.ts`

Pure text helpers, importable without the database or git: `BUD_MD_PATH`,
`BUD_CONTENT_HEADING`, `renderBudContent(budMd, skills)` (the fixed
service-written framing followed by `BUD.md`, trimmed, then the skill catalog;
either part alone, or null when there is neither) and `isBudContentText`, which
the context budget uses to recognise the message by its heading.

### `prompt.ts`

`BudPromptContentLoader.forThread(threadId, checkpointCommit)` returns the Bud
content a thread uses now, or null: `BUD.md` and the catalog of the Bud's own
skills at the thread's revision, merged with the built-in skills. The revision is `checkpointCommit` (the
`bud_commit` on the thread's own latest completed checkpoint) or else
`thread.bud_commit`. A new thread is created on the Bud's current commit, a
fork on its source's revision, and a checkpoint records the Bud's commit of
that moment, so the Bud's part changes only when the thread compacts. Threads
from before the feature have no revision: they get the built-in skill catalog
alone until they compact.

Content at a commit never changes, so what was read is cached in memory by Bud
and commit (500 entries). A read failure throws; it is never treated as empty
content.

### `accept.ts`

`BudContentChanges`: the one place a change enters a Bud's content, and the
production entry point for `BudRepository.prepareCommit` and `restore`. In order: resolve the Bud
for its owner in SQL (anyone else's is `bud_not_found`), validate, run the
approval check, commit against the expected head.

| Method | Purpose |
|---|---|
| `prepare({ expectedParent, changes, summary })` | Validate and store an immutable candidate. The [CLI](../agent/content-cli.ts) supplies a transaction-bound pointer to publish with its receipt and audit. |
| `change({ expectedParent, changes, summary })` | The owner's edit. A head that has moved is `stale_parent`; the caller decides |
| `patch({ patch, summary })` | The Bud's edit. Applied to the current head; if another change lands first it is applied again (three attempts). A patch that does not parse or apply is `BudPatchRejected` with the head and the current text of the files it named |
| `restore({ to, expectedParent })` | A new commit with an earlier commit's content |

The approval check (`approve`) passes everything today. It is the single place
a future per-user approval setting for executable content goes.

### `limits.ts`

`validateBudChange(existing, changes)` and its limits: only `BUD.md` and
`skills/<name>/…` (name: lowercase letters, digits and single hyphens, at most
64 characters); `BUD.md` at most 24 KB and any other file 256 KB; text only;
at most 500 files and 50 skills; only files under `skills/` may be executable.
A change that breaks a rule is refused whole with `BudChangeError`.

`BudContentChanges.prepare` also checks skills (`validateSkills`): a skill a
change touches must afterwards have a `SKILL.md` that parses (`invalid_skill`),
and the Bud's own catalog must stay within 8 KB (`catalog_too_large`). A
restore is not re-checked.

### `skill.ts` / `skill.test.ts`

Pure skill helpers. `parseSkill(text, directory)` reads a `SKILL.md` in the
Agent Skills format: frontmatter with `name` (equal to the directory, at most
64 lowercase letters, digits and single hyphens) and `description` (at most
1,024 characters, folded to one line), then the instructions. Other
frontmatter fields are accepted and not acted on. `SkillFormatError` says what
is wrong in words a person or a model can act on. `renderSkillCatalog` produces
the "# Skills" block, sorted by name; `mergeSkills` lets a Bud's own skill
replace a built-in one of the same name; `catalogBytes` measures the limit.

### `skills.ts`

`loadBudSkills(repository, budId, commit)`: the Bud's `BUD.md`, its own skills
that parse, and those that do not (with the reason), in one read. An invalid
skill is reported and left out of the catalog, never thrown, so one bad skill
does not take the rest away.

### `patch.ts` / `patch.test.ts`

The patch format the Bud uses, in the style of Codex `apply_patch`
(`*** Begin Patch`, `*** Add File:`, `*** Update File:` with optional
`*** Move to:` and `@@` hunks, `*** Delete File:`, `*** End Patch`). Pure:
`parsePatch` and `applyPatch(operations, read)`. Hunks apply in order, each
found after the one before, matching exactly and then ignoring trailing spaces.
`PatchError` is `invalid_patch` or `patch_does_not_apply` and names the file.

### `index.ts`

Re-exports, and the shared `getBudRepository()` on the configured blob store.

### `repository.test.ts`

Runs against a local blob store and an in-memory pointer: empty Buds, commit,
reading at an earlier revision, file modes, log paging, diff, restore and
undoing a restore, the lost race (early and at the last moment), refused paths
and revisions, isolation between Buds, a clone diverging, a missing pack, and
attribution. Where the `git` binary is present it runs `git fsck --strict` on a
repository rebuilt from the head pack alone.

The pointer on PostgreSQL, two real concurrent commits, a deleted Bud and
cloning are covered in `../agent/fork-context.test.ts`. So is the prompt: a new
thread's revision, a running thread unaffected by a change, a fork repeating
its source's prefix, reload at compaction, placement after runtime
instructions, the budget category, a Bud with no content, and a missing pack.

## TODOs

<!-- SPEC:TODO -->
- Packs other than a Bud's current head are redundant, and each commit writes
  the full history, so stored bytes grow with the square of the commit count.
  Delete superseded packs (checking no other Bud's pointer names them, since
  clones share packs) and purge deleted Buds' content. Measure before moving to
  incremental storage.

## Dependencies

- `isomorphic-git` (git object format, packfiles), `diff` (unified text diffs)
- `../blob/` (storage), `../db/` (the pointer column)

---

*Referenced by: [../src.spec.md](../src.spec.md)*

The built-in [web-view skill](../agent/skills/web-view/SKILL.md) appears
alongside frontend and browser in the skill catalog. Ordinary Bud content
precedence still applies. Global safety guidance stays in the base prompt.

## Machine copies

- `mirror.ts` builds immutable manifests and a bounded in-process byte
  cache, registers ticketed downloads and reconciles complete grant sets
  for current authenticated transports. Only immutable content is cached.
- `machine-paths.ts` resolves a terminal's granted machine, records
  owner-scoped revision holds, checks current transport and skill readiness,
  and supplies machine paths and the terminal content directory.
- `skill.ts` validates optional space-separated `metadata.requires` command
  names and `metadata.bud-cli` operation names. Free-text compatibility
  remains guidance. Prerequisites never grant access.
- See [Phase 5](../../../plan/skills-and-cli/phase-5-scripts.md) for the
  selection, retention and offline contracts.

`machine-paths.ts` uses the [CLI v13 capability](../agent/cli-version.ts)
when checking a skill's declared commands. Contacts, Location, Places and Health can run on any approved
terminal machine. Readiness describes installed commands. Permission is
checked separately on every request.

The [automations skill](../agent/skills/automations/automations.spec.md) declares the eight management commands. The catalog exposes the description, and the selected terminal must support CLI v13.

[Delegation](../agent/skills/delegation/delegation.spec.md) declares all
five thread operations. Catalog tests cover built-in ordering and loading.


### CLI v13 content access

[Content reads](../../../docs/proto.md#contentread) use the same verified
file descriptors and bytes as `mirror.ts`. An initial checkout can hold
the selected revision using `bud_commit_hold`. The server reports a local
root only for that commit on the current transport. Publication uses an
explicit parent and records the terminal action ID as the agent call ID.
The existing model patch tool retains its own retry behavior until retirement.
