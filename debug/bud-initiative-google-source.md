# Debug: Google initiative source validation

## Environment
macOS, Node 22.23.2, pnpm 10.34.9. Synthetic Google connection transport;
`DOTENV_CONFIG_PATH=/dev/null`, no live Google reads, model calls or sends.

## Observed
The first collector run passed all 19 focused tests. Running
`pnpm exec eslint src/initiative/google-source.ts src/initiative/google-source.test.ts`
reported `no-control-regex` at the identifier validator for escaped control codes.

## Proposed fix
Use character-code checks for forbidden ID characters, as existing Google modules
do. Preserve the identifier/path restrictions; rerun tests and lint. The initiative
spec documents the collector's cursor, snapshot and timezone contracts.

## Validation

- Focused source suite: **25 passed, zero failed, zero skipped**. It covers
  initial baselines, two accounts, paginated/batched history replay, interrupted
  reads, stale/expired cursors, cancellation tombstones, recurring instance IDs,
  all-day timezones, horizon renewal, bounded evidence and permission races.
- Source/test ESLint and `git diff --check` pass after the character-code change.
- Full service `tsc --noEmit --project tsconfig.json` reported no errors in the
  collector or its tests. At that intermediate point other agents were still
  writing the repository and automation union integration; the whole-build
  result is therefore pending their completion, not claimed as passing here.

Commands from `service/`:

```sh
DOTENV_CONFIG_PATH=/dev/null pnpm exec node --import tsx --test src/initiative/google-source.test.ts
DOTENV_CONFIG_PATH=/dev/null pnpm exec eslint src/initiative/google-source.ts src/initiative/google-source.test.ts
DOTENV_CONFIG_PATH=/dev/null pnpm exec tsc --noEmit --project tsconfig.json
```

No database changes, live account reads, real model calls or notifications were
used for these collector tests. Full source persistence/worker authority checks
belong to the repository integration tests.

## Integration review

- Repository cursor storage caps at 128 KiB, below the collector's initial
  512 KiB pending-ID limit. Replace persisted ID arrays with a processed offset
  and prefix hash; re-read the same fixed history page on continuation. Stable
  prefixes continue, changed prefixes replay from zero under stable dedup IDs.
  Keep the original history ID until every item/page is drained.
- Horizon renewal must not invalidate authorized deferred candidates. Drain
  the existing incremental Calendar scan first, then refresh the horizon in the
  same generation. Known changed events remain candidates; newly entering IDs
  are silent baseline evidence. Repository supersession rejects an older
  candidate when newer evidence for the same event is committed. Revoked grants
  and expired provider tokens continue to reset generations.
- The integrated regressions pass: a 1,000-message history page with long IDs
  produces a durable cursor under 1 KiB, changed prefixes replay stable dedup
  identities, and Calendar maintenance keeps the generation while distinguishing
  unchanged/new IDs from changed known events.
- Review found that removal of one Calendar ACL can return 403/404 while the
  overall account OAuth scope remains valid. Cached pending evidence must not
  send after that definitive access loss. Surface
  `initiative_source_access_lost` from those Calendar reads; repository failure
  handling invalidates the generation and clears the cursor under owner locking.
  Collection may retry, but restored access must establish a silent baseline.
  Transient 429/5xx and API-configuration errors do not imply permission loss.
