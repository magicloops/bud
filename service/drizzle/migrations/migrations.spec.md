# migrations

### `0072_multiple_google_accounts.sql`

Changes the unique constraint on `google_connection` to cover both the Bud owner
and the verified Google subject. Existing rows, credentials, grant epochs and
refresh leases carry forward. Pending Google choosers can share a null subject.
Apply via `pnpm db:migrate` before deploying matching service and web builds.
See the [implementation plan](../../../plan/multiple-google-accounts.md).

### `0070_google_connections.sql`

Generated from main’s `0069_motionless_reaper` snapshot. Adds one owned
Google OAuth connection per user with encrypted credentials, granted scopes,
expiring session-bound state, ownership FK and status/flow checks. The SQL matches
the previously reviewed Google DDL plus `grant_epoch` (integer, default 0) and
`refresh_lease_until` (nullable timestamp), added
in place before the table reached production: a local database that applied the
earlier 0070 takes the columns with `pnpm db:push`. Deploy with `pnpm db:migrate` before the
matching service and web builds.
See [setup](../../../docs/google-calendar.md) and [debug note](../../../debug/google-direct-oauth.md).

### `0071_google_drive_write_lease.sql`

Creates the internal Drive file reservation table keyed by hashed file ID,
with a holder, acting user, nullable tenant and indexed expiration time.
Apply with `pnpm db:migrate` before deploying the service that reserves files
for edits. Existing Google grants need no backfill.

### `0048_lush_timeslip.sql`

Generated additive thread-creation receipt table, owner/key uniqueness, fingerprint
and key bounds, and deletion-tolerant references. Applied locally transactionally
after canceling db:push's unrelated invocation constraint recreation. Exact SQL
executes in isolated PostgreSQL migration tests; metadata is generated and unedited.
Deploy via db:migrate before enabling the combined-create service/web release.

### `0067_fast_ikaris.sql`

Data sources (bud-mobile `plan/data-sources-ux`, Phase 1): generated tables
`data_source_setting`, `data_source_setting_history` and `data_installation_source_state`,
plus hand-written statements at the end that turn a source on for owners who already have
stored data for it (location observations, workouts or sleep, contact scans) and record that
in the history. New accounts have no rows, so every source starts off. Metadata is generated
and unedited. Executed in an isolated schema by `sources.test.ts` and applied locally in one
transaction. Deploy via `db:migrate` before the phone build that reads the switches.

### `0068_chief_starbolt.sql`

The access log (bud-mobile `plan/data-sources-ux`, Phase 3): generated tables
`data_access_log` and `agent_data_grant_history`, plus one hand-written statement at the end
that copies each owner's current agent permission into the history as its first entry, so
the next change has something to be compared with. Metadata is generated and unedited.
Executed in isolated schemas by `access-log.test.ts` and applied locally in one transaction.
Additive: deploy via `db:migrate` with the service release.

### `0069_motionless_reaper.sql`

The agent's request for a data source (bud-mobile `plan/data-sources-ux`, Phase 2b):
generated table `data_source_request`, plus one hand-written trigger at the end,
`bud_pending_source_request`, which publishes the same content-free thread hint as the other
pending requests (`0050`), and one `UPDATE` that truncates existing `data_access_log.at` values to the
millisecond: the log's page cursor carries milliseconds, and rows are now written at that
precision (`AccessLog.record`). Metadata is generated and unedited. Executed in isolated schemas
by `invocation-source-request.test.ts` and `change-listener.test.ts`, and applied locally.
Additive: deploy via `db:migrate` with the service release, before the phone build that
shows the card.

SQL migration files generated or maintained for schema evolution.

## Purpose

Contains the checked-in SQL migration chain used to align staging with the schema-first local workflow. Managed by Drizzle metadata under `meta/` and applied via `pnpm db:migrate`.

## Files

### `0037_huge_wendigo.sql`

Adds owner/thread-bound web retrieval request receipts and expiring artifacts,
unique call/request identities, status/size checks and budget/owner/expiry
indexes. Additive migration generated from schema; executed in an isolated test
schema and applied locally transactionally after reviewing and aborting
db:push's unrelated constraint recreation. Deploy before enabling retrieval.

### `.gitkeep`

Placeholder to ensure the directory exists in git.

### `0000_opposite_morbius.sql`

**Initial schema**:
- Creates the base `bud`, `enrollment_token`, `thread`, `message`, `run`, `run_step`, and `run_log` tables

### `0001_stiff_magdalene.sql`

**Metadata enrichment**:
- Adds `run_summary`
- Adds Bud/message/thread metadata fields such as `display_name`, message `metadata`, and thread activity counters

### `0002_glorious_james_howlett.sql`

**Legacy sessions**:
- Creates the legacy `session` and `session_log` tables
- Switches `bud.capabilities` to the object-shaped default used by later builds

### `0003_thread_current_session.sql`

**Thread-session linking**:
- Adds `thread.current_session_id`
- Adds `thread_current_session_idx`

### `0004_smart_joystick.sql`

**Bud-scoped terminal infrastructure**:
- Creates `bud_terminal`, `terminal_output`, and `terminal_input_log`
- Extends terminal/session defaults for long-lived tmux-style usage

### `0005_terminal_output_pk_byte_offset.sql`

**Terminal output primary-key fix**:
- Changes `terminal_output` primary key from `(bud_id, seq)` to `(bud_id, byte_offset)`
- Replaces the old offset index with a `(bud_id, seq)` compatibility index

### `0006_terminal_sessions.sql`

**Thread-scoped terminal sessions**:
- Adds `thread.deleted_at` and `thread_deleted_idx`
- Creates `terminal_session`, `terminal_session_output`, and `terminal_session_input_log`
- Drops legacy `bud_terminal`, `terminal_output`, and `terminal_input_log`

### `0007_auth_foundation.sql`

**Auth foundation rollout**:
- Creates the Better Auth tables under the `auth` schema
- Creates `device_auth_flow` and `user_profile`
- Adds `bud.installation_id`
- Adds `terminal_session.state_snapshot`
- Renames the terminal-session FK and unique constraint set to match the current Drizzle schema
- Uses idempotent guards so an existing local database that was already bootstrapped via `pnpm db:push` can be aligned with the checked-in migration history

### `0008_drop_legacy_sessions.sql`

**Legacy session cleanup**:
- Drops `public.session` and `public.session_log`
- Removes `thread.current_session_id` and `thread_current_session_idx`
- Uses `IF EXISTS` guards so replay on an already-clean local database is harmless

### `0009_slim_gauntlet.sql`

**Terminal-session lifecycle fix**:
- Drops the old global uniqueness constraint on `terminal_session.thread_id`
- Adds `terminal_session_thread_active_unique_idx` so only non-closed rows must be unique per thread
- Uses `IF EXISTS` guards for the prior constraint names and index replay safety

### `0010_amazing_lightspeed.sql`

**Schema catch-up for migration parity**:
- Adds `message.client_id`
- Backfills existing message rows before tightening the column to `NOT NULL`
- Adds the final `message_client_id_idx` unique index
- Drops `terminal_session.tmux_session_name` to match the neutral-terminal contract cleanup
- Uses `IF EXISTS` / `IF NOT EXISTS` guards so the migration can be applied safely on environments that previously received part of this schema via `db:push`

### `0011_shallow_stellaris.sql`

**Final legacy standalone-run schema cleanup**:
- Drops `run`, `run_step`, `run_log`, and `run_summary`
- Drops `terminal_session_input_log.run_id`
- Aligns staging/deployed schemas with the service refactor’s removed standalone run/runtime surface

### `0012_plain_vulcan.sql`

**Push notification schema catch-up**:
- Adds thread attention summary columns used by unread/badge semantics
- Creates `thread_read_state` for per-user read watermarks
- Creates `push_endpoint` for owned mobile push endpoint registrations
- Creates `push_notification_outbox` for durable push delivery, suppression, retry, and dead-letter state
- Uses replay-safe `IF NOT EXISTS` / guarded constraint creation so environments that already received the schema via `db:push` can still apply the checked-in migration chain

### `0013_strange_nocturne.sql`

**Network upgrade durability foundation**:
- Creates `device_session` for daemon control-session epochs, heartbeat timestamps, gateway ownership, and drain state
- Creates `transport_session` for WebSocket/HTTP2/QUIC transport records and health metadata
- Creates `bud_operation` for durable daemon-directed operation lifecycle, idempotency, typed errors, ownership stamps, and terminal/thread references
- Creates `bud_stream` for stream lifecycle, type, traffic class, offsets, credits, reset reason, and typed stream errors
- Creates `audit_event` as the append-only audit foundation for daemon/session/operation/stream events
- Adds indexes for Bud/state lookups, thread operation history, transport stream recovery, device heartbeat scanning, and audit queries

### `0014_worthless_frank_castle.sql`

**Phase 4.1 proxy session foundation**:
- Creates `proxy_session` for user-owned localhost proxy sessions
- Stores Bud/thread/operation/active-stream references, localhost target host/port, allowed methods, session state, TTL, revocation fields, display metadata, and audit correlation id
- Adds owner/state, Bud/state, thread, and audit-correlation indexes
- Adds foreign keys to `bud`, `thread`, `bud_operation`, `bud_stream`, and `auth.user`

### `0015_gifted_kinsey_walden.sql`

**Phase 4.3 file session foundation**:
- Creates `file_session` for user-owned file stat/read/range sessions
- Stores Bud/thread/operation/active-stream references, root key, root-relative path, allowed permissions, max bytes, session state, optional content identity, TTL, revocation fields, display metadata, and audit correlation id
- Adds owner/state, Bud/state, thread, and audit-correlation indexes
- Adds foreign keys to `bud`, `thread`, `bud_operation`, `bud_stream`, and `auth.user`

### `0016_keen_wendigo.sql`

**Thread model-preference persistence**:
- Adds nullable `thread.model_id`
- Adds nullable `thread.reasoning_effort`
- Leaves historical threads valid while new writes persist the resolved concrete model/reasoning selection

### `0017_married_invaders.sql`

**LLM provider ledger**:
- Creates `llm_call` for one row per provider invocation, including thread/turn/step, provider/model/request mode, provider response id, status, usage, cache metadata, and ownership stamps
- Creates `llm_call_item` for ordered provider input/output items with canonical and provider payload JSON, visibility classification, tool-call ids, and optional product-message links
- Adds foreign keys to `thread`, `message`, and `llm_call`
- Adds provider diagnostics, call-sequence, thread-created, tool-call, and message-link indexes

### `0018_luxuriant_bloodstorm.sql`

**Durable product web proxy**:
- Creates `proxied_site` for long-lived owner-private web proxy endpoints with generated slugs, endpoint hosts, loopback target host/port/path, enabled/expiry/renewal state, audit correlation, and owner stamps
- Creates `thread_web_view` for the current thread-to-proxied-site attachment
- Creates `proxied_site_viewer_grant` for short-lived one-time bootstrap tokens
- Creates `proxied_site_viewer_session` for hashed endpoint-host viewer cookies with Better Auth session refresh binding
- Adds owner, endpoint-host, attachment, grant, and viewer-session indexes plus foreign keys to `bud`, `thread`, `bud_operation`, `bud_stream`, and `auth.user`

### `0019_married_pixie.sql`

**Agent question request persistence**:
- Creates `agent_question_request` for durable `ask_user_questions` request/response state
- Stores thread/turn/call identity, client-visible tool `client_id`, normalized request JSON, accepted client response JSON, generated tool-result JSON, status, answerer, optional expiry, and owner stamps
- Adds unique `(thread_id, call_id)` and nullable `client_response_id` idempotency indexes
- Adds thread/status and owner/status indexes plus foreign keys to `thread` and `auth.user`

### `0020_aromatic_zemo.sql`

**Drizzle push convergence cleanup**:
- Renames overlong FK constraints that PostgreSQL had truncated at the 63-byte identifier limit to stable explicit names
- Aligns `thread_web_view.thread_id` Drizzle metadata with PostgreSQL one-column primary-key introspection
- Preserves the physical `thread_web_view_pkey` definition as `PRIMARY KEY(thread_id)`
- Avoids data-changing table rewrites; local validation confirmed an immediate second `pnpm db:push` reports no changes

### `0021_worried_luminals.sql`

**Automatic context compaction checkpoint foundation**:
- Creates `agent_context_checkpoint` for durable service-owned model-context compaction checkpoints
- Stores trigger/reason/phase/status, summarizer provider/model/reasoning metadata, raw summary text, provider-neutral replacement history JSON, compacted-through message and LLM-call boundaries, token counts, bounded failure diagnostics, and owner stamps
- Adds thread/status/created, message-boundary, and LLM-boundary indexes
- Adds a cascading foreign key to `thread`

### `0022_bored_rocket_racer.sql`

**Device install claim foundation**:
- Creates `device_install_claim` for 10 minute authenticated one-command Bud install claims
- Stores a unique hash-at-rest bearer token, owner stamp, optional device name hint, install scope, expiry, redemption timestamp, redeemed Bud/install ids, user agent, and IP audit metadata
- Adds owner/expiry, token-hash, and redeemed-Bud indexes
- Adds foreign keys to `auth.user` and `bud`

### `0023_superb_alex_wilder.sql`

**Terminal proto 0.3 cutover (stem terminal command lifecycle)**:
- Creates `terminal_command`: daemon-minted `command_id` ULID PK, `terminal_session_id` FK (cascade), `thread_id`, `bud_id`, owner stamps (`created_by_user_id`, nullable `tenant_id`), `command_started_at`, nullable `command_finished_at` / `exit_code`, and bigint `output_byte_start` / `output_byte_end` for slicing transcript output from `terminal_session_output`
- Adds session/started, thread/started, and bud indexes
- Drops the retired `terminal_session_output.seq` column and `terminal_session_output_seq_idx` (proto 0.3 makes `byte_offset` the sole ordering/dedup/resume coordinate; dropping `seq` is destructive by design for this pre-release cutover)

### `0024_true_luminals.sql`

Personal-data ingestion foundation: creates `data_owner_state`, `data_installation`, `data_collection_epoch`, `data_event` and `data_processing_job`. Adds required owner stamps, composite owner foreign keys with table-level uniqueness, immutable event dedupe and occurrence/receipt/due-work indexes. Generated from schema and reviewed; equivalent schema applied locally via `db:push`. Staging migration verification has not run.

### `0025_careful_trauma.sql`

Contacts projection foundation: creates `contact_source`, `contact_scan`, `contact_scan_record`, `contact`, `contact_revision` and `data_domain_event`, with source/generation/event uniqueness, composite owner foreign keys and lookup indexes. Equivalent schema applied locally via `db:push`; migration generated and reviewed.

### `0026_supreme_human_cannonball.sql`

Creates normalized `location_observation` and owner-wide versioned `agent_data_grant`, with owner/raw-event/epoch foreign keys, unique raw-event association and owner/occurrence lookup index. Generated and reviewed; equivalent schema applied locally via `db:push`. No daemon protocol change or deployment.

### Reasoning Message Role Audit

No migration follows `0022` for adding `reasoning` to the TypeScript
`messageRoleValues` tuple. The Phase 5 reasoning-message audit confirmed
`message.role` is physically PostgreSQL `text` in both the latest Drizzle
snapshot and the local database, no `message_role` enum or role check
constraint exists, and `pnpm db:generate` reports no schema changes.

## Migration Naming

### `0035_flippant_killmonger.sql`

Adds `agent_data_grant.contact_fields` JSONB, required with the legacy four-field
default. Existing grants gain no expanded access. Generated/reviewed SQL applied
locally in a transaction after canceling `db:push`'s unrelated invocation
constraint prompt. No table rebuild, grant-version change or deployment.

Earlier files follow Drizzle Kit's `{sequence}_{adjective}_{noun}.sql` pattern. Later files may use explicit semantic names when they are authored to preserve a deliberate rollout.

### Agent architecture migrations, renumbered (`0073` to `0085`)

The agent architecture branch wrote these as `0070` to `0082`. They were renumbered
when `main` was merged in (2026-12-08), to follow main's Google migrations `0070` to
`0072`, with their SQL unchanged. Their journal `when` values were also reset to the
time of the merge. This matters because `drizzle-kit migrate` applies only the entries
later than the newest one the database has run. Production had already run
`0073_user_files` (from #158, since reverted, `when` 1796770481265), and that is later
than these migrations' original values. With their old values they would have been
skipped. Their snapshots carry main's two Google tables.

The reverted `0073_user_files` is no longer in the folder, but production still has
its `user_file` table and its journal row. The table is unused and is kept until the
upload feature returns. That feature's migration must have a `when` value later than
`0085` and must account for the existing table. The plan is
[merge-main-into-bud-agent-architecture.md](../../../plan/merge-main-into-bud-agent-architecture.md).

### `0073_narrow_cable.sql`

Groundwork for the agent architecture plan (phase 0). Generated, then one
statement added by hand ahead of the generated one: it nulls
`terminal_command.thread_id` where the thread no longer exists, so the new key
can be added. Then adds `terminal_command_thread_fk` (`thread_id` to `thread`,
`ON DELETE SET NULL`). The command row's lifetime is still owned by its
session key (cascade).

Applied locally as exact SQL; no local rows needed the cleanup.

<!-- SPEC:TODO --> Migrations `0066` to `0069` have no entry in this file.

### `0074_clumsy_fabian_cortez.sql`

Many terminals per thread (agent architecture phase 1). Generated, with two
hand-written parts.

Generated: drops `terminal_session_thread_active_unique_idx` (one live terminal
per thread); adds `terminal_session.handle`, `is_default`, `label`,
`open_request_key` and `thread.terminal_handle_seq`; adds partial unique indexes
on `(thread_id, handle)`, on `(thread_id)` for the live default, and on
`(thread_id, open_request_key)`.

Hand-written, between the columns and the indexes: a backfill that makes every
live terminal `t1` and the default, and sets its thread's counter to 1. Rows
closed before this migration keep a null handle.

Hand-written, at the end: `CREATE OR REPLACE FUNCTION bud_thread_joined_changed`
(first defined in `0049`) so a change to a terminal's handle, label or default
flag publishes a thread-summary hint, since the summary now carries them.

Applied locally as exact SQL (168 live sessions backfilled).

### `0075_fancy_hardball.sql`

Machine and Bud split (agent architecture phase 2a). **Hand-written.** The
snapshot was generated from `schema.ts`; the SQL Drizzle proposed (drop and
re-add) was replaced, because it would have lost every device row and every
thread's parent. A schema pushed from `schema.ts` into an empty database and a
copy of real data migrated with this file were compared column by column,
constraint by constraint and index by index: they match.

In order:

1. Owners: a thread with no owner takes its device's owner; unowned devices
   (dev enrollments) and any thread still unowned are deleted.
2. Drops the triggers and the function that name the old shape.
3. `bud` is renamed `machine` and `bud_id` to `machine_id`, so every
   machine-meaning foreign key follows. Owner becomes NOT NULL; adds
   `machine_owner_key` and `machine_owner_idx`.
4. Renames `bud_id` to `machine_id` (and the constraint and index names) in
   the machine-meaning tables listed in `../../src/db/db.spec.md`.
5. Adds `machine_id` to `data_access_request` and `browser_session`, copied
   from `bud_id` while that still holds the machine id.
6. Creates the new `bud` and a temporary map from `(machine, owner)` to a new
   Bud id (`bud_<ULID>`, time part from the machine's `created_at`). A machine
   yields a Bud for its owner; a user with threads on a machine someone else
   owns gets a Bud of their own with no grant.
7. Creates `bud_machine` and one default grant per machine-owner Bud.
8. Drops the composite keys around thread identity, rewrites `bud_id` in
   `thread` and the nine tables that carry it, and re-adds the keys unchanged
   (with user triggers disabled so no client hears about it). Thread owner
   becomes NOT NULL.
9. Rewrites the target `bud_id` inside `automation.draft`,
   `automation_revision.definition` and `automation_proposal.definition`.
   Pending `automation_bootstrap_proposal` rows are marked `stale`: they store
   a SHA-256 of their frozen JSON that SQL cannot recompute.
10. Renames the local model id prefix `bud-local:` to `machine-local:` in
    `thread.model_id`, `agent_invocation.model`, `llm_call.model`,
    `agent_context_checkpoint.source_model` and the automation JSON.
11. Drops `machine.display_name` and `machine.accent_color` (now the Bud's
    `name` and `accent_color`) and the temporary map and function.
12. Recreates triggers and functions: `retire_machine_browser_claim` (was
    `retire_bud_browser_claim`); `browser_state_changed` now notifies
    `machine_id`, resolving it through the session for a hand-off and through
    the Bud's grants for a thread; `browser_state_machine` (was
    `browser_state_bud`); `bud_thread_owner_changed` on both `bud` and
    `machine`.
13. Message `path_context.bud_id` becomes `path_context.machine_id`.
14. `agent_invocation.status` `waiting_for_bud` becomes `waiting_for_machine`
    (check constraint replaced).

Check it with `plan/bud-agent-architecture/phase-2a-post-migration-checks.sql`
after it runs: every check must report 0. Tested on a copy of the local
database (4 machines, 198 threads, 594 invocations, 11 automations): all 29
checks pass and row counts are unchanged.

### `0076_illegal_silverclaw.sql`

Agent architecture phase 2b. Generated, with one hand-written statement:
drizzle-kit cannot name an existing primary key, so the `DROP CONSTRAINT
"thread_web_view_pkey"` before the new composite key was filled in by hand.
Adds `terminal_pending_close`; `bud.default_model_id`,
`bud.default_reasoning_effort`, `bud.deleted_at`; and re-keys
`thread_web_view` by `(thread_id, proxied_site_id)` (existing rows already
satisfy the wider key). Additive otherwise.

### `0077_dark_orphan.sql`

Generated and additive: `device_install_claim.grant_bud_id`, the Bud a claimed
machine is added to (set null when that Bud's row goes).

### `0078_new_colossus.sql`

Generated and additive (agent architecture phase 3a): `thread.created_by_thread_id`
(set null on delete), `thread.forked_from_thread_id` with the fork boundary
(`fork_message_created_at`, `fork_message_id`, `fork_llm_call_created_at`,
`fork_llm_call_id`, `fork_source_checkpoint_id`), the fork's terminal starting
point (`fork_terminal_machine_id`, `fork_terminal_cwd`), `thread.listed`;
`bud.cloned_from_bud_id`, `bud.created_by_thread_id`, `bud.listed`; and
`thread_creation_receipt.bud_id`. No backfill: existing rows are listed and
are not forks.

### `0079_uneven_white_tiger.sql`

Generated and additive (agent architecture phase 3b): `agent_invocation.origin`
gains `agent` (check constraint replaced) with `source_thread_id` and
`source_invocation_id`; new table `thread_wait`; `thread.fork_call_id` and
`thread.cancel_with_creator` (default true).

### `0080_compaction_boundary_precision.sql`

Custom data repair, no schema change. Compaction boundaries
(`agent_context_checkpoint.compacted_through_message_created_at` and
`compacted_through_llm_call_created_at`) were written through a JavaScript
`Date` and so cut to milliseconds, which placed each boundary before the row it
names. The migration sets each boundary to the exact timestamp of the message
(its model-context timestamp) and provider call it names. It touches only
boundaries equal to that timestamp cut to milliseconds, leaves a boundary whose
row is gone, and is safe to run twice.

Applied locally as exact SQL (9 checkpoints, both boundaries each).

### `0081_confused_roxanne_simpson.sql`

Generated and additive (agent architecture phase 4a): `bud.content_commit`
(nullable text), the pointer to a Bud's current content commit. No data step:
existing Buds have null, which reads as empty content.

Applied locally as exact SQL.

### `0082_young_havok.sql`

Generated and additive (agent architecture phase 4b): `thread.bud_commit` and
`agent_context_checkpoint.bud_commit` (nullable text), the Bud content commit a
thread's prompt uses. No data step: existing threads and checkpoints have null,
so a thread from before this change gets its Bud's content at its next
compaction.

Applied locally as exact SQL.

### `0083_naive_longshot.sql`

Generated and additive (agent architecture phase 1b, lost terminals):
`terminal_session.lost_at` (nullable timestamptz) and
`terminal_session.lost_reason` (nullable text), set while `state` is `lost`.
`state` is plain text, so the new value needs no schema change. No data step:
a terminal already stranded by a machine restart becomes `lost` the first time
it is used or its machine reconnects.

Applied locally as exact SQL.

### `0084_retire_parked_thread_waits.sql`

Phase 3b (delegated waits). Generated drop of the old `thread_wait` table, with
two data statements added before it: any invocation still parked on a
`thread_wait` (`waiting_for_user` with a `waiting_for_user` action of kind
`thread_wait`) is canceled with `outcome_code = 'thread_wait_retired'` and its
thread released, and those actions are completed with
`evidence.retired = "thread_wait_parking"`. Existing waits are development data;
nothing is delivered for them. Generated as a separate step from `0085` so
drizzle-kit had no table or column rename to ask about.

Applied locally as exact SQL.

### `0085_delegated_thread_waits.sql`

Phase 3b. Generated and additive: the new `thread_wait` (a delegated wait:
`until`, `status` `pending | delivered | canceled`, the delivered invocation and
message) and `thread_wait_target` (its targets, composite owner foreign key to
the wait). Apply after `0084`.

Applied locally as exact SQL.

### `0086_machine_soft_delete.sql`

Generated and additive: `machine.deleted_at` (nullable) and the partial index
`machine_live_owner_idx` (`created_by_user_id, created_at` where `deleted_at is
null`). Removing a machine becomes a soft delete; no backfill, no foreign key
changes. Apply after `0085`, before the service that reads the column.

Applied locally as exact SQL.

### `0087_web_view_share_links.sql`

Generated and additive (plan `web-view-sharing`): the `proxied_site_share`,
`proxied_site_guest_session` and `proxied_site_share_usage` tables, and
`data_access_log.while_shared` (default false, so existing rows need no
backfill). The foreign keys on `share_id` are named explicitly: drizzle's
default names are over PostgreSQL's 63-byte limit. Apply before the service
that reads them; the feature stays off until `PROXY_SHARING_ENABLED` is set.

Applied locally as exact SQL (`db:push` stops at an unrelated prompt about
`thread_creation_receipt` in the local database).

### `0088_share_links_no_expiry.sql`

Generated (plan `web-view-sharing`): drops `NOT NULL` from `expires_at` on
`proxied_site_share` and `proxied_site_guest_session`, so a link can have no
expiry. Existing rows keep their dates. Deploys with `0087`.

### `0089_share_landing_path.sql`

Generated (plan `web-view-sharing`): `proxied_site_share.landing_path`, text, not
null, default `/`. Where a link takes a guest, fixed when it is made. Existing
links open at `/`, where before they opened at the site's default path. Additive.

Applied locally as exact SQL.

## Subfolder

### `meta/`

Drizzle Kit metadata tracking migration state. Contains:
- `_journal.json` - Migration history
- Snapshot files, one per generated migration; the latest is `0094_snapshot.json`. Hand-written custom migrations may have no snapshot of their own, so the count is lower than the number of SQL files.

`meta/` is operationally important, not disposable. `drizzle-kit generate` uses the latest snapshot chain as its diff baseline; if `_journal.json` entries exist without matching `*_snapshot.json` files, future migration generation can drift into bogus rename prompts instead of clean SQL diffs.

## Usage

```bash
# Generate migration when staging history must catch up with schema.ts
pnpm db:generate

# Apply pending migrations in staging/deployed environments
pnpm db:migrate

# Push schema directly for local development
pnpm db:push
```

## Schema Evolution

```
v0: base Bud/thread/run schema
 │
 ▼
v1: run summary + metadata enrichment
 │
 ▼
v2: legacy session/session_log support
 │
 ▼
v3: thread.current_session_id link
 │
 ▼
v4-5: bud-scoped terminal storage refinements
 │
 ▼
v6: thread-scoped terminal sessions
 │
 ▼
v7: auth foundation + mobile/device auth support
 │
 ▼
v8: drop legacy session tables and thread session pointer
 │
 ▼
v9: active-session uniqueness for terminal_session.thread_id
 │
 ▼
v10: message client-id parity + terminal-session tmux-name cleanup
 │
 ▼
v11: drop dead standalone-run schema remnants
 │
 ▼
v12: push notification endpoint, read-state, attention, and outbox schema
 │
 ▼
v13: network upgrade device sessions, transport sessions, operations, streams, and audit events
 │
 ▼
v14: Phase 4.1 localhost proxy session persistence
 │
 ▼
v15: Phase 4.3 file session persistence
 │
 ▼
v16: thread model-preference persistence
 │
 ▼
v17: LLM provider-call and ordered-item ledger
 │
 ▼
v18: durable proxied-site, thread web-view attachment, viewer-grant, and viewer-session schema
 │
 ▼
v19: agent question request persistence for ask_user_questions
 │
 ▼
v20: Drizzle/PostgreSQL constraint metadata convergence cleanup
 │
 ▼
v21: automatic context compaction checkpoints
 │
 ▼
v22: device install claims
 │
 ▼
v23: terminal proto 0.3 command lifecycle (+ drop terminal_session_output.seq)
```

---

*Referenced by: [../drizzle.spec.md](../drizzle.spec.md)*

### `0027_aspiring_triton.sql`

Creates durable invocation/action tables, stable turn/input/idempotency constraints, owner FKs, lease/state checks and a partial unique active-thread reservation. Adds referenced owner-composite uniqueness on existing message/thread tables without changing their rows. Generated SQL was reviewed and its two referenced unique-constraint statements moved ahead of the dependent FKs. Metadata remains generated. Applied locally via `db:push`; SQL also executes in an isolated-schema test. Runtime adoption and staging deployment remain pending.

### `0028_blue_risque.sql`

Adds `agent_invocation.reserves_thread`, backfills active/review/question reservations and replaces the unique active-thread index with a reservation predicate. Generated SQL was augmented with the backfill before index creation. Column applied by local `db:push`; reviewed backfill/index replacement applied transactionally because push omitted the predicate change. Both invocation migrations execute in isolated-schema validation. Not deployed.

### `0029_absent_white_queen.sql`

Creates automation draft/revision/delivery tables with owner-composite foreign
keys, dedupe, state checks and due/history indexes. Adds owner publication counters
and nullable sequence on historical domain events. Moved the generated domain
owner uniqueness ahead of its dependent delivery FK. Reviewed SQL applied locally
in one transaction after reviewing db:push, whose proposed ordering had the same
FK issue. Metadata remains generated. PostgreSQL publication/delivery constraint
tests pass; deployment and activation/matching integration remain pending.

### `0030_stormy_prima.sql`

Creates owner-bound bootstrap requests and frozen contact-revision membership, including retry uniqueness, count/group/state checks, ordered lookup indexes and composite owner foreign keys. Generated SQL and metadata reviewed; referenced uniqueness precedes dependent foreign keys. Applied the reviewed SQL locally in one transaction after reviewing `pnpm db:push`, excluding unrelated invocation constraint recreation from the push proposal. PostgreSQL snapshot/retry/cutover tests and metadata checks pass. No deployment.

### `0031_next_veda.sql`

Creates durable bootstrap groups with request/group primary key, unique invocation association, owner FKs, admission/state/bounds checks and due/owner indexes. Reviewed generated SQL augmented with membership-derived backfill for preexisting requests, retaining canceled/failed request state. Applied locally in one transaction after reviewing db:push and excluding unrelated constraint recreation. No deployment.

### `0032_flat_wilson_fisk.sql`

Creates immutable app permission requests and one query-key/grant record per
request, with owner/context/action/site FKs, decision/call/key dedupe, actor and
handoff state checks, owner inventory and expiry indexes. Stores verification
hashes and encrypted delivery only. Adds invocation-context/site-owner unique
constraints; these generated statements were moved before dependent FKs without
editing generated metadata. Reviewed SQL applied locally transactionally after
reviewing db:push and excluding unrelated constraint recreation. No deployment.

### `0033_natural_avengers.sql`

Creates automation proposals with frozen definition/draft/grant versions,
owner-bound rule and invocation context, unique originating action call and
decision retry key, expiry, typed status checks and approved-revision association.
Complete human decisions must identify the owner; automatic terminal outcomes
carry no fabricated actor. Generated SQL executed in a rolled-back isolated
schema with ownership/dedupe/state tests. Applied locally in one transaction after
canceling the unrelated invocation constraint prompt in `db:push`. No deployment;
repository transitions and API/runtime adoption remain pending.

### `0034_bored_butterfly.sql`

Creates separate existing-contact proposal and ordered membership tables. Adds
owner/context/action/revision/contact/receipt foreign keys, call/decision/member
uniqueness, owner/expiry indexes and bounded membership/fingerprint/state/actor
checks. Existing activation proposal rows are untouched, preventing older
activation-only code from interpreting new reviews. Generated SQL executes in an
isolated rolled-back schema fixture. Applied locally transactionally after
canceling db:push's unrelated invocation-constraint prompt. Not deployed; typed
decision repository and runtime integration remain pending.

### `0036_magical_ken_ellis.sql`

Expands the automation state constraint to include terminal `deleted`; no rows,
columns or history are removed. Generated metadata remains unedited. Reviewed SQL
applied locally transactionally after canceling db:push's unrelated invocation
constraint recreation prompt. Isolated-schema execution and metadata tests pass.

### `0038_automation_model_inheritance.sql`

Data-only development conversion of existing automation JSON definitions to
inherited policy. Recovers origins from owner/Bud-matching proposal history,
retains prior model/effort values, advances draft versions and marks pending
old-policy reviews stale. Does not mutate admitted invocations or messages.
Generated with `db:generate --custom --name automation_model_inheritance`;
local SQL application and isolated replay/provenance tests pass. Deploy via the
normal migration runner before using the updated service/web/mobile authoring.
Coordinate the upgrade; old authoring code is not a rollback target.

### `0039_bud_browser.sql`

Squashed Bud-owned browser schema (Phase 3q): creates `browser_handoff`,
`browser_resource` and `browser_session` in their final Phase 3k/3p shape,
adds nullable `agent_invocation.work_duration_ms` / `work_started_at`, then the
composite owner FKs (session→thread, session→resource, handoff→session,
handoff→invocation, resource→bud) and all partial/lookup indexes. Generated by
`drizzle-kit generate` from the `0038` snapshot against `schema.ts`; it replaces
the earlier eight-migration chain (`0039_tiny_loners` … `0046_tired_johnny_blaze`)
that never deployed. Validated by migrating a fresh database from `0000` and
diffing against the `db:push` schema, and by the isolated-schema repository and
timing tests. Deploy before starting the updated service. See
[Phase 3q](../../../plan/bud-owned-browser/phase-3q-migration-squash.md).

### `0040_browser_claim_retirement.sql`

Custom (hand-written) migration created with `drizzle-kit generate --custom`.
Adds the `retire_bud_browser_claim()` plpgsql function and the
`browser_claim_retirement` trigger on `bud`, which retires the active
`browser_resource` whenever `created_by_user_id` or `device_secret` changes,
including same-owner reclaims. Drizzle cannot express triggers, so this file is
the only source of that SQL: `db:push` neither creates nor drops it, and future
edits to the trigger need another custom migration. Exercised by
`service/src/browser/repository.test.ts` and `resource-repository.test.ts`.

### `0041_demonic_stephen_strange.sql`

Adds browser_viewer_visit with owner/workspace composite FK, hashed one-use grant
and cookie secrets, bounded expiry and lookup indexes. Generated metadata is
unchanged. Applied reviewed SQL locally and exercised against isolated pre-change
browser tables; deploy via db:migrate before the mobile viewer service release.

## `0042_browser_state_notifications.sql`

Generated custom migration and `meta/0042_snapshot.json`/journal entry for
post-commit browser-state invalidation. Adds `browser_state_changed()` and five
filtered AFTER triggers on browser_resource, browser_session, browser_handoff,
bud and thread. Publishes scope-only PostgreSQL NOTIFY hints; no tables, columns,
backfills or owner stamps change. Requires migration before Phase 7f service
startup. Isolated real-PG tests apply exact SQL and cover commit, rollback,
renewal filtering and cross-connection delivery. Local SQL was applied as one
transaction; db:push was canceled on an unrelated proposal. Deployment uses
`pnpm db:migrate`, not push. Gateway LISTEN requires a session-preserving connection.

### `0043_tired_mauler.sql`

Adds/backfills `thread.last_conversation_at`, atomically advances it on user/final
assistant message insertion, and emits filtered post-commit `bud_thread_list`
hints through two migration-owned triggers. Generated snapshot/journal are
unchanged from Drizzle generation. Local reviewed SQL was applied transactionally
after db:push encountered unrelated invocation-constraint recreation. Deployment:
`pnpm db:migrate` before updated service/web/mobile; no daemon change. Exact SQL
backfill, commit/rollback, duplicate, stale write and hint filtering tests pass.

## Agent-default browser migrations — 0044–0047

- `0044_conscious_skaar.sql`: override identity/viewer/carrier/deadline, complete-lease check and expiry index; handoff override/reason fields.
- `0045_lucky_makkari.sql`: introduces acknowledged end operation in the resource receipt constraint.
- `0046_browser_override_cutover.sql`: generated custom migration; old holds become fenced reconciliation candidates, resource hints include override identity but exclude routine renewals.
- `0047_yielding_sabretooth.sql`: clears obsolete prepare_return/finish_return receipts and restricts operations to pause/acquire/end.

Generated snapshots/journal are unedited. Reviewed SQL applied locally after
canceling unrelated db:push constraint churn. Isolated PostgreSQL fixtures cover
schema transitions and the upgraded notification trigger. Quiesce old browser
workers/controllers, migrate, install matching service/web/daemon/mobile, then
resume. Do not roll back to sticky-pause binaries against this schema.

### `0049_thread_change_publication.sql`

Generated custom migration plus unchanged generated snapshot/journal. Adds five
commit-delivered identity-only change triggers and helper functions; removes the
old per-Bud list notification trigger/function. Conversation-order maintenance
is retained. Exact SQL executes in isolated PostgreSQL tests and was applied
locally. New service startup checks trigger installation; migrate before restart.

### `0050_pending_request_notifications.sql`

Generated custom migration with generated snapshot/journal. Adds seven filtered
pending-inventory AFTER triggers and their function; reuses 0049 notification
helper/channel. Action-table updates outside `waiting_for_user` return before any
row serialization (edited in place 2026-10-06, before any non-local apply). No table data changes. Requires 0049 first and 0050 before updated
service readiness. Local exact SQL and isolated PostgreSQL commit/rollback/expiry/
action/reservation tests pass. db:push was canceled on unrelated constraint churn.

### `0051_schedule_automation_deliveries.sql`

Generated migration with snapshot/journal. `automation_delivery.domain_event_id`
becomes nullable and a nullable `scheduled_for` window is added; a check requires
exactly one of them, and `unique(automation_id, scheduled_for)` prevents running
a schedule window twice across revisions. Existing rows all carry a domain event,
so no data change. Additive for older services, which never read schedule rows.
Applied locally as exact SQL; isolated PostgreSQL scheduler tests pass.

### `0052_health_samples.sql`

Generated migration with snapshot/journal. Adds the health sample and deletion
tables and `agent_data_grant.health_types`. Purely additive; existing rows get
the column default. Applied locally as exact SQL; the isolated PostgreSQL health
fixture passes.

### `0053_workout_domain_events.sql`

Generated migration, with one edit: the `health_workout_owner_key` unique
constraint moved before the foreign key that references it, because Postgres
requires the unique key to exist first. Additive: existing domain events keep
their `revision_id`, which satisfies the new subject check. Applied locally as
exact SQL.

### `0054_location_visit_names.sql`

Generated, plus a final hand-written `UPDATE` that backfills
`location_observation.visit_key` from stored `location.visit.v2` raw envelopes.
Additive and idempotent (it only fills null keys). Applied locally as exact SQL.

### `0055_location_visits.sql`

Generated table, plus a hand-written backfill `INSERT … ON CONFLICT DO NOTHING`.
It groups stored visit observations by key (v1 rows by `v1:<raw event>`), takes
the earliest arrival and latest departure, and uses the completed and most
accurate report for the coordinate. Applied locally (48 visits backfilled).

### `0056_places_and_visit_events.sql`

Generated, then reordered so `location_visit_owner_key` exists before the
`data_domain_visit_fk` that references it. Additive: new table, nullable
columns, a widened subject check (existing rows have exactly one of revision or
workout), and partial unique indexes. Applied locally as exact SQL.

### `0057_place_presence.sql`

The generated tables, column, keys and checks, plus a hand-written conversion
placed before the new unique index and subject check:
- 6.4 place events become visit-sourced `place_presence_event` rows with the
  same IDs;
- their domain events point at those rows (`visit_id` is cleared);
- `place_presence` is filled from each place's latest event, with
  `last_entered_at` for places you're inside.

Applied locally as exact SQL. There were no place events locally, so the
conversion ran on empty data.

### `0058_presence_confirmation.sql`

Phase 7.1. Generated, additive: two nullable `place_presence` columns.
- `approaching_at`: a geofence entry whose precise reading was still short of
  the place.
- `leaving_event_id`: the region exit waiting in `leaving_at`, so the settled
  departure keeps its raw event as evidence.

Applied locally as exact SQL.

### `0059_presence_reading_source.sql`

Phase 7.2. Generated: `place_presence_event.source` also allows `reading`, for
arrivals and departures decided by a precise reading (a fix, a follow-up or a
significant-change point) rather than a geofence report or a visit. It's a
widened check, so existing rows pass. Applied locally as exact SQL.

### `0060_grouped_deliveries.sql`

Phase 7.3. Generated: `automation_delivery_invocation_key` (unique) becomes the
index `automation_delivery_invocation_idx`, so several location deliveries for
one conversation can share a run. Existing rows already satisfy it. Applied
locally as exact SQL.

### `0061_folded_deliveries.sql`

Phase 7.3. Generated, additive: `automation_delivery.status` also allows
`folded`, plus `timeline_message_id` (the quiet conversation entry a straggler
became), with a check that the two go together. Applied locally as exact SQL.


### `0062_arrival_confirmation.sql`

Phase 7.3 follow-up. Generated and additive, plus one hand-written backfill.
Three `place_presence` columns:
- `arriving_at` (nullable): the first definitely-inside reading of an arrival
  waiting for a confirming one (walking past a place can put a reading inside
  it).
- `arriving_event_id` (nullable): that reading's raw event, so the confirmed
  arrival keeps it as evidence.
- `leaving_confirmed` (not null, default false): whether a departure wait can
  settle. A geofence exit starts a confirmed one; one started by a reading needs
  a second outside reading. The backfill sets it for waits already pending, so
  they settle as before.

Applied locally as exact SQL.

### `0063_place_address.sql`

Phase 10. Generated and additive. `place.address` (nullable text): the address the
user gave or picked for the place, a label preferred over reverse geocoding. A
check keeps it null or 1–300 characters. Existing places get null.

Applied locally as exact SQL.

### `0064_geoapify_visit_names.sql`

Phase 11. Generated and additive. `location_visit_name.source` (`apple` by
default, or `geoapify`, checked) and a nullable `raw_event_id`: the service now
names visits with Geoapify, with no raw event behind them. Existing names are
the phone's Apple lookups, labelled `apple`, for the approved replacement and
deletion.

Applied locally as exact SQL.

### `0065_visit_name_nearby.sql`

Phase 12. Generated and additive. `location_visit_name.nearby` (nullable jsonb):
up to 5 named places near a visit or fix, nearest first, with category, label and
distance. Candidates for a visit away from saved places. Existing names get null
until they're named again.

Applied locally as exact SQL.

## 0090_web_view_listener.sql

Adds the owner and machine scoped web view listener table with exact endpoint primary key, machine ownership constraint, bounded target and state checks, observation timestamps and accumulated stopped milliseconds. Apply after 0089 and before the listener-aware service. No historical web views or shares are rewritten.

The primary key is named `web_view_listener_pk`. A local database created
from the earlier branch may have PostgreSQL's truncated constraint name.
For that database only, rename the existing constraint once. Its columns
and listener history stay intact.

```sql
ALTER TABLE public.web_view_listener
  RENAME CONSTRAINT web_view_listener_machine_id_created_by_user_id_target_host_tar
  TO web_view_listener_pk;
```

## 0091_terminal_cli.sql

Adds terminal_cli_epoch, terminal_cli_binding and terminal_cli_action.
The binding follows the terminal, transport, grant and thread by cascading
foreign keys. Scoped receipts survive disconnects. Partial indexes support
the worker queue and expiry scan. Invocation and delegated wait triggers
rotate the generation in the state transition transaction. Terminal and
transport retirement triggers discard stale bindings. The local push
script installs the same trigger definitions from this file.

Apply the migration before starting the updated service. The worker verifies
the tables and triggers at startup. Upgrade the daemon and bundled CLI
together after the service and leave these additive tables on rollback.

## 0092_terminal_web_views.sql

Adds nullable `terminal_cli_action.web_view_input` and replaces the operation
check. The input exists exactly while a web view command is queued.
Existing context and receipt rows are valid with null input. No views,
links or keys change. Apply after 0091 and before starting the v3 service.
Keep both migrations on rollback.

## 0093_terminal_browser_exec.sql

Adds nullable `terminal_cli_action.browser_images` and revises the operation
and state constraints for browser cells. Only a turn-bound browser command
can reach `ready`. Both queued and ready rows have no settlement timestamp.
Completed or uncertain cells may retain one or two image references.
Existing actions and browser sessions are preserved. Apply after 0092 and
before deploying CLI v4. Keep the migration on rollback.

## 0094_terminal_browser_handoff.sql

Extends the operation constraint for `browser.handoff`. The nullable
`handoff_input` snapshot exists only on queued, invocation-bound handoffs.
Existing receipts remain valid. Apply after 0093 and before service startup
for CLI v5. Retain on rollback.

## 0095_bud_repository_mirror.sql

Adds nullable grant mirror state and owner-bound thread revision holds
with a cascading foreign key and retention index. Apply after 0094 before
deploying the service. Existing grants synchronize on connection. No backfill.

## 0096_bud_data_access.sql

Adds grant UUIDs, Bud/source decisions, machine selections, decision history and
access log attribution. Backfills version zero from existing account scopes for
live Buds. No machine selections are backfilled. No app keys or shares change.
Run before starting Phase 6a workers. Local push reuses the initial seed SQL.

## 0097_cli_contacts.sql

Extends CLI action constraints for search, get and history, with row and
byte counts required only on successful Contacts reads. Prior actions keep
null counters. Apply after 0096 before starting the v6 service and workers.
Keep the migration and access history on rollback. Grants, app keys and
web views are unchanged by this SQL.

## 0098_cli_location_places.sql

Extends the CLI operation, ready state and budget constraints. Adds default-off
`can_save_places` to current grants and owner decisions. Apply after 0097
before starting [Phase 6c](../../../plan/skills-and-cli/phase-6c-location.md).

## 0099_cli_health.sql

Extends the CLI operation, ready state and read-budget constraints for
`health.workouts` and `health.sleep`. No new columns or grant updates.
Apply after 0098 before [Phase 6d](../../../plan/skills-and-cli/phase-6d-health.md).
Startup checks for both operations in all three constraints.

## 0100_app_installations.sql

Adds script destinations, source review attribution and CLI v9 proposal
storage. Applies after 0099 without changing existing key, site, link or
review rows. Apply before upgrading workers and the API. Coordinate the
web and mobile review builds before updating daemon machines.

## 0101_cli_integrations.sql

Adds three empty Google agent tables with ownership and decision checks.
Expands CLI operation and ready-state checks for public web research and
staged Google commands. No grant backfill. Apply before CLI v10 service
and worker startup. Retain these additive tables on rollback.

## 0102 · CLI automation management

[0102_cli_automations.sql](0102_cli_automations.sql) replaces the two
terminal CLI action checks. Existing rules, deliveries, grants, proposal
decisions and terminal receipts remain intact. Run before deploying
the v11 service and workers, then restart daemons with the matching CLI.

### `0103_cli_delegation.sql`

Replace the two CLI action checks to permit the five [delegation commands](../../../docs/proto.md#delegation-commands)
with invocation authority and worker release. Existing rows and generation
triggers stay intact. Apply before the coordinated v12 upgrade.

### `0104_cli_content.sql`

Adds `content.read` and `content.publish` to the operation and ready-state
checks on `terminal_cli_action`. Both require a live invocation. No new
columns, stored source text or history rewrite. Apply before CLI v13
workers and gateways. Leave the additive checks in place on rollback.
