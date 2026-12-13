# Browser CLI retirement

## Environment

macOS arm64, service workspace, local TypeScript. No provider calls.

## Reproduction and observations

Before moving the historical browser catalog out of agent code, checking the comparison script with

```sh
cd service
node --input-type=module -e 'import ts from "typescript";import{readFileSync}from"node:fs";const r=ts.transpileModule(readFileSync("scripts/compare-browser-repl.ts","utf8"),{reportDiagnostics:true});console.log(r.diagnostics.map(d=>[d.start,d.messageText]))'
```

returned `[ [ 2540, "',' expected." ] ]`.

## Expected behavior and proposed fix

The benchmark should still parse and compare its historical REPL catalog after provider retirement. A second colon in the default catalog entry prevents parsing. Keep the single `repl` variant and isolate the frozen schemas under service/scripts. Update the scripts spec.

## Built-in guidance

The first `pnpm --dir service test` reported

```text
not ok 397 - built-in skills: the guidance moved out of the base prompt, with the safety rule left in it
  error: |-
    The input did not match the regular expression /Load it before a browser task/. Input:

    'Use the Bud browser for interactive websites, local UI checks, screenshots and asking the user to take control. Load before browser work or to diagnose unavailable access.'
```

Restore the skill discovery cue and the exact privacy error in the always-visible safety instruction. The test protects both, including when the browser skill is overridden.

## Verification

The comparison script and frozen catalog both transpiled with no diagnostics.
The service build passed and the full suite passed with 1,072 tests and 71
skips. The dedicated PostgreSQL run passed all 179 tests. See the
[Phase 4c checklist](../plan/skills-and-cli/validation-checklist.md#phase-4c-evidence).
