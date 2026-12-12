# Debug: Proxy deep links

## Environment and reproduction
Production, September 9 2026. Persona Pages root site and Dennis page site both target 127.0.0.1:5176 on the same Bud. Root-site deep links fail while newly opened page-site links work.

## Observed
Read-only production inspection: both enabled and unexpired; only the Dennis site is currently attached. Site reuse compares default_path; mobile only intercepts current attachment host. Gateway forwards incoming path/query directly. Shell 401 is expected and does not establish a routing failure.

## Proposed fix
Reuse by owner/Bud/host/port; resolve any owned hostname at click time without changing attachment. Preserve aliases, path/query/fragment and existing private viewer grant flow. See ../plan/proxy-origin-links.md.

## Validation results

Service/web builds passed; 37 service proxy/route tests and 3 web resolver tests passed. Changed web files pass ESLint. iOS simulator build and 8 focused WebProxyModelsTests passed (including historical-site opening, attachment preservation, encoded path/query/fragment, external fallback, and reset cancellation). Device/authenticated browser end-to-end verification remains after deployment. No production writes or commits.

## Overlapping loopback names, December 2026

On feature/web-view-sharing with the local PostgreSQL service, open
localhost:5173 and then 127.0.0.1:5173 for the same owner and machine.
The lookup filters by target_host before considering the port. Both opens
can create independent origins. Concurrent opens can also both miss the
same row because lookup runs outside the insert transaction.

Serialize creation per owner, machine and port. Offer a live overlapping
view before creating a second origin. Keep the original HTTP host and
address family on each row because they may select different services.
See [the plan](../plan/proxy-origin-links.md).

Initial service type check (`cd service && pnpm exec tsc --noEmit -p tsconfig.json`) failed during implementation.

```
src/agent/conversation-loader.ts(703,25): error TS2339: Property 'allow_distinct_host' does not exist on type '{ call_id?: string | undefined; tool?: string | undefined; command?: string | undefined; raw_text?: string | undefined; text?: string | undefined; submit?: boolean | undefined; key?: string | undefined; ... 17 more ...; machine?: string | undefined; }'.
```

Added the optional choice to the conversation replay payload type.

During UI test development, `cd web && pnpm exec tsx --tsconfig tsconfig.app.json --test src/components/workbench/share-web-view-dialog.test.tsx src/components/workbench/share-web-view-state.test.ts` failed.

```
not ok 5 - a conflicting open offers reuse and only requests a separate host on explicit choice
  ---
  duration_ms: 50.018917
  type: 'test'
  location: '/Users/adam/bud/web/src/components/workbench/share-web-view-dialog.test.tsx:6:10761'
  failureType: 'testCodeFailure'
  error: "Cannot read properties of undefined (reading 'path')"
  code: 'ERR_TEST_FAILURE'
  name: 'TypeError'
  stack: |-
    TestContext.<anonymous> (/Users/adam/bud/web/src/components/workbench/share-web-view-dialog.test.tsx:286:30)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
```

The fake checked target_host on every POST including attachment, so the
grant request never ran. Scope the simulated conflict to creation.

The corrected test exercised both choices through attachment and viewer
grant creation. Seven web tests and 195 service tests passed, including
the isolated PostgreSQL concurrency cases. Both TypeScript builds passed.

## Agent-created previews, December 12

Local macOS, PostgreSQL and a Python static server. Create a new site on
an idle port previously used by a different project. Opening localhost
on 4173 reused an older project's title and URL. There were no guest links
or app keys in this case. The server could have received traffic through
an old link as soon as it started.

The first proxied GET succeeded about 260 ms before the watcher reported
running. The open summary reported HTTP and WebSocket availability while
the structured result still said stopped. The agent correctly tested the
local page, then handed the user the machine-local address. Its initial
asset command exited zero despite a missing PIL import, recovered with a
standard library generator and tested only one 537 px viewport.

Check for saved ports before starting a new project, describe transport
and listener evidence separately, link the selected owner page and tie
validation claims to the steps that ran. Keep binding and existing-service
reuse unchanged. See [Phases 2–5](../plan/web-view-apps/implementation-spec.md).

Initial implementation checks (from the repository root, with package-local commands)

```
cd service && BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/agent/{web-view-tool-executor,model-runner,conversation-loader,contracts}.test.ts src/llm/providers/openai-tool-schema.test.ts
not ok 35 - the prompt, preview skills and tool agree on the selected owner link and local checks
  ---
  duration_ms: 1.401833
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/web-view-tool-executor.test.ts:1:1440'
  failureType: 'testCodeFailure'
  error: |-
    The input did not match the regular expression /Markdown link.*web_view\.view_url/. Input:

cd service && pnpm build
> @bud/service@0.0.1 build /Users/adam/bud/service
> tsc --project tsconfig.json

src/agent/conversation-loader.test.ts(158,61): error TS2339: Property 'filter' does not exist on type 'string | CanonicalContentBlock[]'.
  Property 'filter' does not exist on type 'string'.
src/agent/conversation-loader.test.ts(158,68): error TS7006: Parameter 'block' implicitly has an 'any' type.
 ELIFECYCLE  Command failed with exit code 2.
```

The guidance test assumed a particular word order in the frontend skill.
Check the link format and URL field independently. The replay fixture must
handle canonical text as well as content blocks.

## Listener constraint round trip

`cd service && pnpm test` exposed a separate failure in the branch's
unreleased listener migration.

```
not ok 413 - latest Drizzle snapshot avoids PostgreSQL identifier round-trip traps
  ---
  duration_ms: 4.721459
  type: 'test'
  location: '/Users/adam/bud/service/src/db/schema-metadata.test.ts:1:965'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected

    + [
    +   'web_view_listener primary key web_view_listener_machine_id_created_by_user_id_target_host_target_port_pk is 74 bytes'
    + ]
    - []

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
  actual:
    0: 'web_view_listener primary key web_view_listener_machine_id_created_by_user_id_target_host_target_port_pk is 74 bytes'
```

The database stores the first 63 bytes as
`web_view_listener_machine_id_created_by_user_id_target_host_tar`. Use
`web_view_listener_pk` explicitly in the schema and 0090. Rename the local
constraint without rebuilding the key. Check that Drizzle converges and
that the same four columns and existing observation rows remain.

## Viewport fixture

A temporary headless Chrome harness initially parsed a misplaced heredoc
terminator as JavaScript (`SyntaxError: Invalid regular expression flags`).
After correcting the invocation, a comparison with innerWidth missed an
injected overflow.

```
AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  actual: [ 'Fixture', 390, 844, '123', 1, false, false ],
  expected: [ 'Fixture', 390, 844, '123', 1, false, true ],
```

Compare the document element's scrollWidth and clientWidth, since innerWidth
can expand to the content width. The fixture then caught the injected 600 px
content at 390 px only, with no overflow at 537 or 1280 px. The frontend
skill now uses this check.

## Preview validation results

- `cd service && pnpm build` passed. ESLint found no errors and two existing
  missing return type warnings in `src/db/schema.ts`. The full
  service suite passed with 1,077 tests and 70 skips. The focused run with
  local PostgreSQL enabled passed 224 tests. The executor also passed with
  HTTPS configured for both bud-proxy.localhost on port 3000 and bud.show.
- Ten web tests passed for link resolution, the web view pane and sharing.
  The browser fixture ran separately from the model. No live model run,
  signed-in cross-device session or physical phone was used.
- Local PostgreSQL retained the same primary key OID, columns and listener
  row after the rename. Applying 0090 in a disposable schema produced the
  same key. `pnpm db:generate` reported no schema changes. The general
  `pnpm db:push` offered to truncate an unrelated thread receipt table.
  Cancelled without applying its proposal. A scoped comparison of the
  listener and machine tables proposed only recreation of the existing
  owner foreign key with the same definition. Left that key intact.
