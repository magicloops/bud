# Debug: isolated live initiative database upgrade

## Environment

- Local PostgreSQL 17 on loopback; no external database access.
- Existing pre-main live runtime uses `bud_imessage_live_test_20261208_01`.
- Isolated acceptance database: `bud_initiative_live_test_20261208_02`.
- Current branch includes the Bud/Machine split, messaging, and initiative.
- No service, worker, daemon, or provider is started by this preparation.

## Observed

The live test database was initialized with `db:push` plus readiness triggers,
not the migration runner. It has no migration journal, no Machine table, and
neither the 0073 terminal-command foreign key nor 0074 terminal handles. Its
verified messaging tables already exist. The custom 0040 browser-claim
retirement trigger is absent, although 0075 expects to replace it.

The source holds legitimate browser/device claims, one connected Google
account, the verified messaging connection and canonical transcript. It has
two unfinished invocations (one pending and one needing review), no automation
rules or deliveries, and no pending/sending messaging deliveries.

## Proposed setup

1. Take a private custom-format `pg_dump` and restore into the new database.
   The dump and setup receipt remain ignored under `.bud-debug/initiative-live`
   with private directory/file permissions. Never modify the source database.
2. Apply reviewed 0040, then exact checked-in 0073–0085 on the clone. Compare
   existing messaging columns, constraints and indexes against the reviewed
   0086 schema before skipping its already-present DDL. Apply 0087 and 0088.
3. Cancel copied unfinished invocation work in the clone with a documented
   SQL transition: release reservations/leases, increment fences, clear active
   work timing and record an isolation reason. Preserve all transcript and
   identity rows. Confirm all runnable external-work queues are empty.
4. Run the checked-in post-split ownership checks and schema/identity parity
   checks. Hand the new database URL to the parent task without starting it.

The live Google Calendar permission remains read-only. The human-authorized
test fixture is created and edited in the normal Google Calendar UI; Bud
collects it through its existing read-only connection.

## Results

- Created the private custom-format dump with
  `pg_dump -h127.0.0.1 -p5432 -Usp -Fc -d bud_imessage_live_test_20261208_01`
  and restored using `pg_restore --exit-on-error --no-owner` into the new clone.
  The dump is 505,266 bytes, mode 0600, inside a mode-0700 ignored directory.
- Applied exact 0040, 0073–0085, 0087, and 0088 with
  `psql -X -v ON_ERROR_STOP=1 --single-transaction -q -f <migration>` against
  only `bud_initiative_live_test_20261208_02`; every migration succeeded.
- Existing 0086 messaging DDL matched the independently migrated baseline:
  all 34 columns, 14 constraints and 10 indexes. No messaging table rebuild.
- Baseline comparison also exposed two older missing custom triggers. Installed
  the exact 0043 conversation timestamp backfill/function/trigger, and 0069
  pending-source-request trigger. The obsolete 0043 list trigger stays retired.
  The clone now has the same 21 custom trigger definitions as the clean baseline.
- All 29 checks in `plan/bud-agent-architecture/phase-2a-post-migration-checks.sql`
  returned zero problems. The one legitimate device became a Machine and gained
  one owner-matching Bud/default grant; both thread UUIDs survived unchanged.
- Private before/after hashes confirmed all nine protected datasets unchanged:
  auth user/session/account, encrypted Google connection, verified messaging
  binding, all 36 messaging receipts, all 68 message contents/identities, both
  thread owners, and the claimed device installation/secret.
- A database-name-guarded, owner-scoped SQL transaction canceled exactly two
  copied unfinished invocations and suppressed four pending APNs outbox rows.
  It did not fabricate an approving/canceling user. No pending question/action,
  browser work, operation, processing job, domain event, automation, delivery,
  bootstrap group, wait, messaging send, or thread reservation remains runnable.
- Schema parity: application columns match the clean current baseline plus the
  new 0088 preference column; all 437 constraints are equivalent (three differ
  only in AND-parenthesization). Of 332 indexes, three inherited nonunique
  `db:push` lookup indexes include null rows where the historical migration
  versions are partial. Their query correctness and uniqueness semantics match;
  no unrelated index rebuild was performed.
- Read-only post-check of the original database still shows no Machine table,
  the original pending/review invocations and four pending push rows. The
  original runtime and database were not changed or restarted.
- After preservation checks, the normal `GoogleConnections.call` calendar-list
  read succeeded against the clone, refreshing its expired token through the
  normal encrypted credential/lease path. Two pages listed 28 calendar metadata
  records; the connected account's owned primary uses `America/Los_Angeles`,
  and no owned calendar was labeled test/Bud/sandbox. Grant epoch remained 1
  and effective access remained read-only. Only the clone's normal token cache
  changed; no event was read or changed by this preparation.

The private setup receipt and exact isolation SQL are under the ignored
`.bud-debug/initiative-live/` directory. No application source or migration
metadata changed for this local setup; no service was started by this task.
This note contains no credentials, phone numbers, or private event contents.
