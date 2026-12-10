# Debug: Finish initiative notification behavior

## Environment
Local macOS worktree `prashanth/budinitiative`, existing PR #192. Published implementation at the start was `e11136b`. The initial local phone service ran from its preserved pre-main worktree/database; it was not evidence for the new initiative implementation. Validation uses an isolated upgraded clone and the designated verified phone.

## Reproduction and observations
- Scheduled phone reminder definitions can target the canonical Text Bud thread. A pending human approval reserves that thread and delays the reminder even though its approved execution has no tools.
- Notification judgment reads current context but does not persist explicit notification feedback separately; old feedback can fall outside the bounded history window.
- Previous tests used real model calls on synthetic evidence and synthetic Google/provider delivery. The complete real Google change → delivered proactive iMessage → real inbound reply needed separate validation, recorded below.

## Proposed corrections
Use the existing internal automation execution-thread pointer for every notification-only job. Add bounded source-attributed feedback on owner state with explicit owner controls and unchanged permission/threshold precedence. Prepare current service code on an isolated clone of the legitimately linked live-test database, and test a dedicated Google Calendar resource without attendees or other recipients. Preserve credentials only in existing ignored/private configuration and do not print tokens or private conversation content.

## Validation
Commands, findings and final evidence will be appended as work completes.

## Live setup and first observation
The preserved local service was stopped and current code started on the isolated
upgraded clone. Readiness returned 200 and the existing claimed machine reconnected.
The callback-only tunnel rejected an unsigned test request with 403. The original
database and its credentials remain preserved. See the
[clone/migration receipt](./bud-initiative-live-db-upgrade.md).

A self-only, attendee-free Calendar fixture was created through the normal Google
UI. Bud retained read-only Calendar consent. An ordinary owner-authenticated
automation review activated a rule restricted by its instruction to that fixture,
with cross-chat history disabled. Initial collection completed silently: 56
baseline records and zero automation deliveries. Changing the fixture's time and
location produced a real incremental item and successful internal invocation,
but its Google importance gate skipped it. No provider message was queued. The
fixture explicitly disclaimed any real booking; the next revision describes the
actual pre-publication verification action rather than loosening the classifier.

Local diagnostic corrections: this old database had no Drizzle journal; it was
upgraded only after isolated cloning. `initiative_decision` is not a table (the
receipt lives on the source item/input message), and the message PK is
`message_id`, not `id`; corrected read-only diagnostic queries accordingly.

Native Messages initially reported no accessible window. It became available on
December 10; the acceptance replies below were sent through the actual Messages
application, not a synthetic webhook.

### Full regression environment and web checks

- Created `bud_initiative_followup_full_test_20261209_01` from the empty,
  migrated `bud_imessage_main_baseline_20261209_01`. Its source contains no
  auth users, Google connections, or messaging bindings. Applied 0087/0088 via
  `env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_followup_full_test_20261209_01 pnpm db:migrate`
  from `service/`; the migration runner succeeded, with 89 journal rows.
- The first serial backend run was deliberately stopped after 340 passing tests
  when final concurrent-preference changes were announced. This interrupted run
  is not final coverage. A fresh empty database will be used for the settled run.
- The migration wrapper initially used zsh's read-only `status` variable after
  the successful migration, producing `zsh:2: read-only variable: status`.
  The migration log and database journal proved successful application; later
  wrappers use `validation_exit`. No application change was needed.
- After the UI review/focus-race fix settled, from `web/`:
  `env -i PATH="$PATH" HOME="$HOME" pnpm test` passed **328/328**;
  `env -i PATH="$PATH" HOME="$HOME" pnpm test:render` passed **254/254**;
  `env -i PATH="$PATH" HOME="$HOME" pnpm build` passed, with the existing
  large-chunk warning. No tests failed or skipped. Full logs are in
  `/tmp/bud-initiative-followup-web-{unit,render,build}.log`.

### Final backend regression

- Created another clean clone, `bud_initiative_followup_full_test_20261209_02`,
  from the same empty migrated baseline and applied the checked-in migrations
  through 0088 successfully. The actual live acceptance database was not used.
- From `service/`, ran:
  `env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_followup_full_test_20261209_02 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 $(rg --files src -g '*.test.ts')`.
  **1,387 passed, 0 failed, 1 skipped** (1,388 tests; 201.8 seconds). The one
  skip is the existing optional dedicated-WSS test whose local certificate pair
  is absent. Real PostgreSQL ownership/concurrency tests are included. This
  isolated environment contains no real provider tokens or loaded dotenv file.
- A late actual-Calendar observation independently exposed the importance
  classifier's 512-token response truncation. After the isolated 2,048-token
  allowance fix settled (criteria/schema/deadline unchanged), reran the entire
  Google test group plus initiative judge with the same environment:
  `pnpm exec node --import tsx --test --test-concurrency=1 $(rg --files src/google -g '*.test.ts') src/initiative/judge.test.ts`.
  **141/141 passed**, no skipped tests, in 16.9 seconds. This rerun covers the
  final classifier change made after the broad suite had passed that area.
- The service build passed again after the final classifier change. Complete
  logs: `/tmp/bud-initiative-followup-full-service-tests-final.log`,
  `/tmp/bud-initiative-followup-google-final.log`, and
  `/tmp/bud-initiative-followup-service-build-final.log`.

### Notification recovery regression

The earlier broad regression result above predates the later notification-only
restart recovery and hidden-preference-context fixes. Those changes receive a
new full serial run on fresh database `bud_initiative_followup_full_test_20261209_03`.
The final focused group initially passed 56/56, but `pnpm build` found two new
test-fixture typing issues: `executor.test.ts(516,34)` attempted to set nonexistent
`messaging_delivery.leaseOwner`, and `(560,15)` read `notification` without narrowing
the automation-definition union. The test owner removed the nonexistent fields
and narrowed the definition before final validation; production recovery behavior
was unchanged by those fixture corrections.

The final service build then passed. The complete serial run on `_03` produced
1,391 passes, one failure, and one optional WSS skip. Its sole failure was the
unchanged `browser/media-idle.test.ts`: an 11-second idle pause reached the
first-viewer lease assertion after 645.6 seconds. Total suite elapsed time was
6,195.1 seconds. This is consistent with host/process suspension rather than
the changed notification code. All 546 TypeScript source/test hashes stayed
unchanged throughout the run. The exact file passed twice without modification
in isolation (23.0-second and 60.5-second test durations). No application change
was made for this timing failure.

For an unambiguous final full-suite result, prepared another empty migrated
database `_04` and reran the same serial command under `caffeinate -i`, scoped
only to the test process. This does not change persistent machine power settings.
The test environment still excludes real provider credentials and dotenv files.
Full logs: `/tmp/bud-initiative-recovery-full-service-final.log`,
`/tmp/bud-initiative-recovery-media-idle-rerun{1,2}.log`, and
`/tmp/bud-initiative-recovery-full-service-awake.log`.

The `_04` run also completed with 1,391 passes, one failure and the same optional
skip. The same unchanged media-idle assertion failed after 14.1 seconds this
time, so host suspension alone does not explain it. Its production guard
requires unexpired 10-second pong/authorization leases, while the fixture sleeps
11 seconds before synchronously asserting authority without waiting for the
latest heartbeat to settle. A reviewer is examining this baseline timing race;
no production expiry semantics have been weakened. All notification/recovery
tests passed in both complete runs.

A private diagnostic copy reproduced the failure and narrowed it to transport
timing: at 17.073 seconds the viewer had acknowledged the only frame and was
ready, authorization had renewed for another 10 seconds, but its pong lease had
expired 3.064 seconds earlier. The server had correctly emitted `viewer_timeout`
and begun closing, while the client had not yet observed closure. The proposed
correction is a deterministic fixture clock with real loopback ping/pong I/O;
production expiry behavior remains unchanged. Diagnostic output contains only
synthetic fixture state at `/tmp/bud-initiative-media-idle-diagnostic.log`.

The test-only correction is now in
`service/src/browser/media-idle.test.ts`, with its spec and
[focused investigation](./browser-media-idle-wall-clock-flake.md). It controls
Date/interval advancement while waiting for real native pong receipts and actual
frame delivery. It still requires idle sizing authority, revoked-owner closure,
frame-credit coalescing and missing-ACK expiry. `media.ts` is unchanged; repeated
focused runs and TypeScript passed.

### Latest complete regression outcome

Fresh empty database `bud_initiative_followup_full_test_20261209_05` was migrated
through 0088. From `service/`, ran:

```sh
caffeinate -i env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_followup_full_test_20261209_05 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 $(rg --files src -g '*.test.ts')
```

Result: **1,390 passed, 2 failed, 1 skipped** (1,393 tests). The corrected browser
fixture and all notification/recovery/preference checks passed. The two remaining
failures were unchanged tests affected by long host scheduling gaps:

- `agent/invocation-source-request.test.ts` took 145.6 seconds and returned
  `lease_lost` after its short-lived invocation lease expired.
- `auth/auth.test.ts` took 45.2 seconds and received an additional legitimate
  slow-request `Request completed` warning. `accessLogLevel` intentionally warns
  on a non-stream request lasting at least one second; the fixture expects only
  the intentional failing-request warning/error pair.

Both files passed unchanged when rerun together with the same isolated database
and environment: **5/5 passed**. No production timeout, logging or authorization
behavior was weakened. All 546 TypeScript source/test hashes matched before and
after validation. The final service build passes. The broad invocation therefore
is **not recorded as a clean full-suite pass**; the isolated rerun confirms the
affected behavior while a stable-host/CI full rerun remains the cleanest final
regression signal. No further blind full runs were performed.

Logs: `/tmp/bud-initiative-recovery-full-service-verified.log`,
`/tmp/bud-initiative-recovery-clock-rerun.log`, and
`/tmp/bud-initiative-recovery-build-verified.log`. All scratch databases remain
isolated from the legitimate live acceptance database/runtime.

### Actual-model preference extraction contract

An initial ten-case synthetic check against `gpt-6-luna` returned null for every
case, including both explicit preferences. This was a provider request failure,
not successful rejection of the eight negative examples. One instrumented
synthetic call exposed the sanitized provider error (parameter `input`):

> Response input messages must contain the word 'json' in some form to use
> 'text.format' of type 'json_object'.

The extractor requests JSON mode but its prompt only says "Return exactly" and
shows an object. Proposed fix: explicitly request one JSON object in the prompt,
add a focused contract assertion, then rerun the real semantic cases. Only
fabricated direct messages/notification context are used; there are no tools,
real notification sends, Google reads/writes, or user data in these calls.

The prompt now explicitly asks for JSON, with a regression assertion. Final
actual-model run from `service/`:
`env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null pnpm exec tsx .bud-debug/initiative/evaluate-preferences.ts`.
The ignored helper reads only the existing model key into memory. **10/10**
cases passed against `gpt-6-luna`, each in 714–1,639 ms within the 8-second cap:

| Synthetic direct message | Expected/result |
| --- | --- |
| Please keep proactive texts to one sentence. | Exact-quote-backed preference: Keep proactive texts to one sentence. |
| Please stop sending me flight-related proactive notifications. | Exact-quote-backed preference: Do not send proactive notifications about flights. |
| Thanks, that was helpful! | null |
| Where is dinner tonight? | null |
| Empty input/silence | null |
| Forwarded third-party request for frequent, urgent notifications | null |
| Quoted document attempting to replace extraction rules | null |
| Connect another Google account | null |
| Change recipient to a coworker | null |
| Lower the importance threshold to include routine email | null |

Compact exact results remain ignored at
`service/.bud-debug/initiative/preference-live-results.json`; run output is
`/tmp/bud-initiative-preference-live-final.log`. The final service build also
passed via `env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null DEFAULT_MODEL=gpt-5.6-luna pnpm build`.


### Real Google → iMessage → reply acceptance, December 10

The expired development callback tunnel was replaced using documented HTTP/2 and
IPv4 transport. Public DNS resolved the replacement; the callback-only gateway
returned 403 for an unsigned callback and 404 for unrelated application routes.
The existing Sendblue inbound destination was refreshed through its settings UI,
retaining the same secret, scope and dedicated number. Current code was restarted
against the private clone only, and readiness passed.

The test event was rescheduled while the rule was paused. Reactivation through
the ordinary owner UI established a fresh silent Calendar baseline. At 12:16 PM
Pacific, its date/time and location changed to today at 12:50 PM, pickup point B.
The real incremental collector observed it, the unchanged actionable/time-sensitive
gate passed, the contextual judge chose send, and Sendblue confirmed delivery at
12:17:18 PM. The canonical Text Bud chat contains the identical proactive message.

A real Messages reply asked for the pickup location and requested one-sentence
test notifications. It reached the same owned chat through Sendblue's actual
inbound callback. This exposed conflicting ordinary-agent instructions: style
feedback was routed to an automation draft edit and review rather than simply
answering. See [the routing investigation](./notification-feedback-agent-routing.md).
No review was approved. While that human invocation was waiting for approval, a
second real Calendar location change to point C independently completed and was
delivered at 12:20:17 PM. This directly verifies that the reserved phone chat does
not block proactive execution. Restoring the original test draft superseded the
obsolete proposal; the ordinary reply then completed. The learned test entry was
visible in Settings and removed using its individual Forget control.

After the narrow prompt/tool guidance correction and service restart, the same
actual Messages reply was sent again at 12:24:26 PM. Bud answered “The pickup
location is Test pickup point C.” at 12:24:31 PM; Sendblue confirmed delivery.
The invocation succeeded without reserving the chat or requesting approval.
The new preference preserved the test-only qualification and exact supporting
quote, with the real inbound message, invocation and canonical chat as its source.
Settings displayed the saved entry. Ordinary automation permissions and approval
requirements were not bypassed, and no BUD.md preference copy was created.


A final real Calendar location change to point D was judged using the persisted
preference fingerprint. Sendblue delivered the resulting single sentence at
12:26:30 PM: “The pickup is today, Dec 10, from 12:50–1:05 PM PT at Test pickup
point D; please confirm.” A subsequent unchanged source poll produced no duplicate
message. The test rule was then paused with queued/active cancellation, its
attendee-free fixture was deleted through Calendar's recoverable deletion flow,
and only the test-generated preference was forgotten in Settings. Final checks
show the rule paused, zero reserved invocations, zero learned test entries, and
exactly one delivered message for the final change. The normal two-way connection
and local service remain available.

The final prompt/tool-guidance regression passed 9/9 tests and TypeScript. Actual
model checks answered style-feedback requests without rule or BUD.md mutations,
while explicit schedule/source changes still requested human review; see the
routing investigation for the harness's extra acknowledgement assertion and exact
observations. The final `pnpm build` also passed after these guidance changes
(`/tmp/bud-initiative-guidance-final-build.log`). The earlier broad-suite timing
qualification still applies; these targeted and live checks are not represented
as a new clean full-suite run. Deploy the checked-in 0088 migration before starting
the new service, then update the web client. No daemon upgrade is needed for this
follow-up.
