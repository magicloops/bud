# Debug: Contact scan fixture dates outside the permission window

## Environment
- macOS, PostgreSQL 17, service TypeScript tests with mocked model execution.
- Isolated local database `bud_imessage_full_test_20261208_01`.
- Observed on December 8, 2026; no production database or provider calls.

## Repro Steps
From `service/`:

```sh
DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_full_test_20261208_01 BUD_DATA_DB_TEST=1 DOTENV_CONFIG_PATH=/dev/null DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/personal-data/contact-processor.test.ts
```

## Observed
- The full service suite and the isolated fixture fail at `assert.ok(capped)`.
- A temporary diagnostic copy reports the newly matched delivery as
  `failed/contact_evidence_unavailable`, rather than `pending/daily_work_limit`.
- Scan observations are fixed at September 4, 2026. They are now over 95 days
  old, outside the rule's 90-day contact-history grant. Earlier revisions get
  refreshed during the test, but scans 5–8 retain the old dates.
- The fixture and contact-admission production code are unchanged by the
  iMessage work. A temporary copy using recent scan dates passes completely.

## Expected
The synthetic contacts remain eligible for the test's admission and bootstrap
checks. The explicit policy-cutoff test must still distinguish the first and
second scans and reject the older contact revision.

## Proposed Fix
Use one scan anchor from the previous day. Derive every scan/predecessor time,
the policy cutoff, and the older revision from it. Preserve one-second generation
spacing, the cutoff halfway between generations 1 and 2, and the older revision's
82-hour offset. Keep production history enforcement unchanged.

## Validation
- The isolated PostgreSQL fixture passes (1/1) with the command above.
- `pnpm exec tsc --noEmit --pretty false` passes from `service/`.
- `pnpm exec eslint src/personal-data/contact-processor.test.ts` passes.
- No production code or history-grant behavior changed.
