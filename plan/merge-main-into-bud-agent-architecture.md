# Plan: merge `main` into `feature/bud-agent-architecture` (PR #190)

## Context

- PR: https://github.com/magicloops/bud/pull/190. The branch forked from `main` at `de6d6f3`
  (2026-11-13).
- `main` has since gained:
  - Google Calendar, Gmail and Drive (`01da0a9`, #182);
  - multiple Google accounts (`5b2a4d5`, #186);
  - file upload and parsing plus the file library (`cd81a59` #158, `b15f868` #159), both
    reverted by `1ee76bf` (2026-12-08).
- A trial merge against the reverted `main` (in a scratch worktree) conflicts in 12 files. The
  rest merges cleanly, including `schema.ts`, which gains main's two Google tables beside ours.
- Reviewed twice: first against `main` with uploads (26 conflicting files, including the browser
  broker and the message route), then after the revert. The upload-related issues are gone; the
  migration timing issue (issue 1) became sharper.

## Main issues

### 1. Migrations: numbers collide, and the timestamps must be later than anything production ran

| | Migrations |
|---|---|
| `main` now | `0070_google_connections`, `0071_google_drive_write_lease`, `0072_multiple_google_accounts` |
| Reverted from `main` | `0073_user_files`, journal `when` 1796770481265 |
| This branch | `0070_narrow_cable` … `0082_delegated_thread_waits` (13 migrations, including the hand-written Bud/machine split in `0072`–`0074` and `0077`'s data fix), `when` 1796100884120 to 1796711788425 |

Drizzle's migrator applies every journal entry whose `when` is later than the newest row in
`drizzle.__drizzle_migrations` (`pg-core/dialect.js`). It does not compare names or hashes.

- `main` auto-deploys, so production has main's `0070`–`0072`.
- **If production also ran `0073_user_files` before the revert**, its row carries
  `when` 1796770481265. That is later than every one of our 13 migrations, so `db:migrate`
  would skip all of them without an error: the new code would deploy without the Bud/machine
  split.

**Resolution**

- Keep main's `0070`–`0072` SQL, snapshots and journal entries as they are.
- Rename ours `0070`–`0082` to `0073`–`0085` (SQL files and `meta/NNNN_snapshot.json`), keeping
  their SQL byte for byte.
- **Give ours new `when` values**, later than both main's entries and the reverted
  1796770481265, in their current order: the time of the merge plus one millisecond per
  migration. Our migrations then apply whether or not `0073_user_files` ever ran.
- Journal: main's three entries, then ours with `idx` 73–85, the new tags and the new `when`
  values.
- Snapshots:
  - Re-chain ours: the first one's `prevId` becomes main's `0072` snapshot id.
  - Add main's two tables (`google_connection`, `google_drive_write_lease`, with main's final
    constraint from `0072`) to each of our snapshots.
- Check:
  - `pnpm db:generate` reports no schema changes.
  - `drizzle-kit check` passes.
  - On a database at main's state (`0000`–`0072`), `pnpm db:migrate` applies `0073`–`0085` and
    `phase-2a-post-migration-checks.sql` reports 0 rows.
  - Repeat on a database that also ran `0073_user_files`.
- This edits `meta/_journal.json` by hand, against AGENTS.md §6.1. Regenerating our migrations
  instead would lose the hand-written split and data fixes. It is done by a script, and the
  diff is reviewed.
- Main's Google tables reference only `auth.user`, so the split does not touch them.

**To confirm before deploying** (production and staging):

```sql
select id, hash, created_at from drizzle.__drizzle_migrations order by created_at desc limit 3;
select to_regclass('public.user_file');
```

Production did run `0073_user_files` before the revert (confirmed 2026-12-08). Its `user_file`
table is left in place, unused, until the upload feature returns after this PR. That feature's
migration needs a `when` later than `0085` and must account for the existing table.

Local databases use `db:push`, which follows `schema.ts`; nothing to do there.

### 2. Bud versus machine in main's Google code

Main's Google code was written when `bud` meant the machine.

- It uses `thread.budId`, `budTable` and `getAuthorizedBud` only to check that a thread belongs
  to a Bud of the owner (`google/agent-executor.ts`, `google/routes.ts`), and to build chat URLs
  `/<budId>/<threadId>`.
- After the split, `bud` is the agent and the web route's `$budId` is the agent Bud, so these
  stay correct unchanged.
- It does not address a machine anywhere.

Main's Google tests running against the split schema confirm it.

### 3. Tool wiring in the agent: union of both sides

- `agent-service.ts`:
  - The "generic tool" guard excludes main's Google tools as well as our thread and Bud tools.
  - The dispatch chain keeps our `thread_*` and Bud tool branches, and main's Google branch.
- `tool-definitions.ts`: the options type has `google?` and our `threads`, `budContent` and
  `budContentEdit` options.
- `failure-message.ts`: keep main's `GOOGLE_OUTCOME_UNKNOWN` message, and our condition
  (`MACHINE_BUSY` or `BUD_BUSY`).
- `server.ts`: keep our `http-listener` import and main's Google imports.

### 4. Packages

- **`service/package.json`:** keep our `isomorphic-git` beside main's `google-auth-library`. The
  AWS SDK clash went away with the revert.
- **`pnpm-lock.yaml`:** take main's, then `pnpm install` to add ours; do not merge it by hand.
- **`service/.env.example`:** merges cleanly (main's Google variables, our blob store).

### 5. Docs

- `plan/init-auth/validation-checklist.md` and `migrations.spec.md` conflict only because both
  sides appended. Keep both, with our migrations renumbered `0073`–`0085`.
- Our docs that name migration numbers need the new numbers:
  - the PR description
  - `implementation-spec.md`
  - `phase-2a-post-migration-checks.sql` (its header names `0072`–`0074`)
  - `phase-3b-delegated-waits.md` (`0081`/`0082`)
  - `db.spec.md`
  - `docs/proto.md` (its changelog names `0081`/`0082`)

## Status

Resolved 2026-12-08 in the working tree; not yet committed. See the results under each step.

## Order

1. Merge `origin/main` into the branch (a merge commit, not a rebase: the branch is pushed and
   has 37 commits).
2. Resolve the code (issue 3), packages (issue 4) and docs (issue 5).
3. Renumber and re-time the migrations (issue 1) by script; check them with `db:generate`,
   `drizzle-kit check`, and migrates from main's state, with and without `0073_user_files`.
4. Run:
   - `tsc`;
   - the full service suite with `BUD_DATA_DB_TEST=1` (main's Google tests against the split
     schema check issue 2);
   - web unit, render and build.
5. A quick manual pass: one Google tool call in a Bud thread.
6. Commit the merge, update PR #190's description (migration numbers, deploy note on `user_file`,
   line counts), and push.

## Risks

- **Production ran `0073_user_files`** and our migrations keep their old timestamps: the split is
  silently skipped. Re-timing removes this. The query above confirms the state before deploying.
- **The snapshot rewrite:** a mistake shows up as `db:generate` proposing changes, and is checked
  before committing.
