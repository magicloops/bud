# Browser CLI execution checks

macOS arm64, local PostgreSQL 17 with a disposable database, synthetic owner
and separate gateway and worker processes. Chrome runs headless with a temporary
profile. Only local fixture pages and a provider capability lookup are needed.

```sh
cd service
TMPDIR=/tmp SMOKE_CLI=1 SMOKE_CLI_BROWSER=1 BUD_BROWSER_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" BUD_BROWSER_HELPER="$PWD/../bud/browser-helper/main.mjs" BUD_BROWSER_NODE="$(command -v node)" BUD_BROWSER_HEADED=0 pnpm exec tsx src/scripts/smoke-ws-terminal.ts
```

The initial title cell completed. The screenshot from a file exited 6.

```
{"code":"UNKNOWN","next":"Check bud receipt before retrying.","request_id":"01M9Q8FMS720R1K1KF1XKZJTAD"}
```

The browser receipt settled in 71 ms with unknown outcome. The CLI dropped
the browser's bounded failure diagnostics. A cell can fail after some effects
have happened. Preserve that uncertainty while showing authorized diagnostics
on stderr, and withhold all protected data after takeover. Investigate image
capture with that evidence. Bound fixture connection teardown to avoid an
idle Chrome connection delaying the test. The daemon also drops CLI results
larger than 4 KiB on its envelope path. Match the new frame budget there and
exercise output beyond that limit.

The second run preserved the cell diagnostic `Error: browser_image_unsupported`
with `execution_state: failed`. The test used an unregistered model. A local
registry check returned `No provider found for model: gpt-5.5`. Use the
browser test suite's vision-capable model and fixture key for the capability
lookup. Keep the broker's production vision check intact.

The first new isolated SQL test built an impossible private state.

```
cd service
BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/agent/{browser-tools,terminal-cli,web-view-cli,transcript-writer,conversation-loader,context-budget-snapshot}.test.ts src/browser/{broker,repl,repository,image-references,image-artifacts,transport,agent-capture}.test.ts
error: 'new row for relation "browser_resource" violates check constraint "browser_resource_control_check"'
```

Model private takeover with the associated workspace ID and human control
state. Leave the constraint unchanged.

## Results

The service build, 1,078 standard tests and 64 focused tests passed. The
standard run skipped 71 optional cases. The macOS Rust suite passed,
including the 37 terminal integration tests. Formatting passed. Clippy
reported the existing unnecessary format call in `doctor.rs`. Targeted
service lint reported the existing return-type warnings in the browser
broker and image store.

The [three live smoke configurations](../plan/skills-and-cli/validation-checklist.md#phase-4a-evidence)
passed with Chrome in a temporary profile. File input reused the tab from
stdin. A 6,000-character result crossed the daemon envelope boundary.
The image store supplied the provider input once, including a separate
check for an image emitted before a throw. No live model call was made.

A fresh disposable database accepted `pnpm db:push`. The populated database
received the reviewed 0093 changes only, preserving six existing CLI actions.
The final generated state constraint allows authorized images on uncertain
partial failures. The database tests exercised the checked-in migration
from 0092. A repeat `pnpm db:generate` found no further schema changes.
