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
