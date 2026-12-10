# scripts

Standalone utility scripts for querying and debugging.

## Purpose

Command-line tools for inspecting data outside the main service. Useful for debugging and ad-hoc queries.

## Files

### `evaluate-google-importance.ts`

Opt-in semantic evaluation of the Google importance policy using synthetic mail
and calendar changes. Exercises the production normalizer and classifier with
the configured provider; no Google requests, stored user content, or notification
delivery. From `service/`, run `pnpm exec tsx scripts/evaluate-google-importance.ts`.
`GOOGLE_IMPORTANCE_MODEL` optionally selects a registered model. Results contain
scenario names, expected statuses/decisions, predicted decisions and failures.
Explicit attention assertions distinguish required action without a deadline
from time-sensitive notices needing no reply; passive/resolved and injected
instructions stay quiet. Unexpected deferrals or incorrect decisions fail the
run; the unread-attachment fixture must defer. `--check-inputs` checks each
fixture's exact preparation status without a model call and explicitly does not
measure classification quality.

### `query-messages.ts`

Query messages for a thread.

**Usage**:
```bash
npx tsx scripts/query-messages.ts <thread-id>
```

**Output**: Lists messages with role, timestamp, and content preview.

### `query-terminal-output.ts`

Query terminal session output history.

**Usage**:
```bash
npx tsx scripts/query-terminal-output.ts <session-id> [options]
```

**Options**:
- `--bytes <n>` - Limit output bytes
- `--since <offset>` - Start from byte offset
- `--raw` - Output raw bytes (no formatting)

**Output**: Terminal output with byte offsets and timestamps.

### `compare-browser-repl.ts`

Opt-in Phase 4 comparison using actual provider usage and disposable Chrome,
semantic engine and REPL worker. Fixed table, article and form tasks run with
the current REPL catalog, repeating three times by default. An optional saved REPL
catalog enables alternating baseline/candidate prompt comparison. No old-tool
execution backend remains. Writes
0600 JSON reports to an explicit path; no service DB or user Chrome profile.
Requires `OPENAI_API_KEY`, `BUD_BROWSER_NODE`, `BUD_BROWSER_EXECUTABLE` and
`BUD_BROWSER_LIVE_MODEL` (or `DEFAULT_MODEL`). Optional
`BUD_BROWSER_COMPARISON_REPEATS=1..5` and
`BUD_BROWSER_COMPARISON_EFFORT=low|high` (default low). Phase 5 reuses the
same fixtures with console/native completion output. Run from `service/`:
`pnpm exec tsx scripts/compare-browser-repl.ts /tmp/browser-comparison.json`.
An optional third argument is a previously saved `BROWSER_REPL_TOOLS` JSON
catalog. This Phase 6 mode compares baseline/candidate guidance on the same
corrected helper; it adds nested-record attribution, ordinal cards, tail caveats
with follow-up, partial loading and seeded overflow recovery. Phase 7c adds
`semantic_records`: nested custom elements exposing article roles, explicit
partial coverage, repeated authors and an evidence-reuse follow-up. The report records
prompt/fixture/helper/harness hashes, exact answer and mutation checks, actual
provider usage, first/peak context, natural versus forced overflows, literal budget
request cells, operation counts and tool/total time. A 16-provider-call ceiling
counts exhaustion as failure. HTTP fixture routing applies to the whole disposable
context; trusted Node execution is not a security sandbox. Optional
`BUD_BROWSER_COMPARISON_FIXTURES=name,name` selects a known subset for focused
reruns (recorded in the report). See
[Phase 6 results](../../debug/browser-repl-phase6.md).
Opt-in Phase 7 `disclosure,layered` fixtures check expansion/post confirmation
and count unintended profile/preview events using the real agent and element API.
Engine errors are canonicalized like the product helper, without raw Playwright
call logs that would give the comparison agent additional diagnostic evidence.
This is output/agent measurement, not daemon ownership or physical viewer acceptance.

Phase 7b adds the `repeated_urls` neutral fixture and optional
`BUD_BROWSER_COMPARISON_BASELINE_HELPER` (frozen helper directory plus the saved
catalog argument). `BUD_BROWSER_COMPARISON_BUDGETS=8192,16384,32768` runs candidate
budgets using the existing explicit per-cell budget API and corresponding guidance.
Reports record budget and baseline module hashes, with the same correctness,
provider usage and timing metrics. This does not change production defaults.

### Accessibility representation spike

`compare-browser-accessibility.mjs` captures raw Chrome AX, browser-use-pi's
projection, raw Playwright ARIA JSON and the current Bud full compact REPL
snapshot on disposable fixed fixtures and public live pages. Three alternating
captures record complete private artifacts, JSON byte/node counts, repeated text,
field coverage, preview sizes and timing. No provider calls, service DB, running
Bud browser/profile, or production behavior changes. Requires installed helper
dependencies and `BUD_BROWSER_EXECUTABLE`; run from `service/` with
`node scripts/compare-browser-accessibility.mjs /tmp/bud-ax-spike`.
See [findings](../../debug/browser-accessibility-spike.md), including the initial
string-child/state omissions and corrected-runtime follow-up. Phase 6 comparisons
use that corrected runtime on both sides.

## Dependencies

| Import | Purpose |
|--------|---------|
| `../src/db/client.js` | Database connection |
| `../src/db/schema.js` | Table definitions |
| `drizzle-orm` | Query helpers |
| `../src/google/importance-input.js`, `importance-classifier.js` | Production normalization and importance policy for the opt-in semantic evaluation |
| `../src/llm/index.js` | Configured provider initialization and model lookup for semantic evaluation |

## Note

These scripts are in `service/scripts/` (top-level), separate from `service/src/scripts/` (internal utilities).

---

*Referenced by: [../service.spec.md](../service.spec.md)*
