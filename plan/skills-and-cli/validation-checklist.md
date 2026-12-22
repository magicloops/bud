# Skills and CLI validation

[Phase index](skills-and-cli.spec.md) · [Shared contracts](implementation-spec.md)

These are planned checks. Record the build, OS, carrier, provider, fixture
and evidence with each result. Use isolated test owners, synthetic personal
data and controlled accounts. Keep this list separate from production data.

## Baseline and presentation · Phase 1

- [ ] Save the eligible tools, initial prompt and schema tokens, cached and
  uncached usage, first useful action latency, step count and completion
  result for the same starting tasks used at each migration.
- [ ] Recreate the local dashboard task from thread
  `4194dcbe-8241-485f-9e95-fbce5f427987` with a test app. List, test,
  screenshot and reconnect leave the preview in place. Failed or stale
  opens do not reveal. A fresh handoff reveals once without takeover.
- [ ] Verify manual selection, terminal focus, dismissal, tab reload, slow
  inventory responses, thread switches and mobile recovery.

## Unix and authority · Phase 2

- [ ] Run a real terminal on macOS and Linux with a supported shell.
  Verify a direct command, help, shell function, pipe, input redirection,
  command substitution, Python subprocess, parallel requests, an installed
  script and a nested coding agent. Inspect exit codes and stderr separately.
- [ ] Repeat with an old holder after daemon upgrade. Check dev and
  production base directories, disconnected service, changed PATH,
  missing socket, malformed input, large messages and interrupted pipe.
- [ ] Use two owners, two Buds for one owner, two threads with `t1` and
  two machines with identical ports. Test unrelated local shell, copied
  environment, detached job, stale generation and grant revocation.
- [ ] Run an `existing_thread` rule twice, including an intervening human
  turn. Verify the same session ID, working directory and environment.
  Check an occupied terminal, first use with no terminal and a canceled run.
- [ ] Run a `new_thread` rule twice. Verify distinct threads and terminal
  session IDs, lazy first open, no access to the origin's terminals and
  no teardown on completion. Confirm retry stays in the admitted thread.
- [ ] Exercise a watcher across idle, human, automation and parked states.
  Check the current permissions across every terminal in the thread,
  including a fresh call by a process started during a previous automation.
  Test that human-only operations preserve independent approval checks.
- [ ] Delay a request from turn A until turn B has used the same live
  shell. Reject the old execution generation even on first delivery. Repeat across
  a reconnect, a worker lease change and a restart under the same ID.
- [ ] Test both carriers with separate service instances for gateway and
  worker. Hold a terminal send open while the nested CLI needs a reply.
  Verify another terminal, cancellation and heartbeats still work.
- [ ] Duplicate a request, vary its payload, disconnect around commit,
  expire a lease and restart a worker. Verify one effect or an explicit
  unknown outcome. A late result never reaches a different caller.

## First migrations · Phases 3–5

- [x] A nested script checks port history, refuses an unchecked or saved
  port and opens an existing service on the intended loopback host.
  Verify preserved owner URLs, guest access rules, detach and disable.
- [ ] Redirect CLI output to a file. The UI still reflects a committed
  preview. Print similar text from an unrelated process. No UI change.
- [ ] Exercise browser images, interactive takeover, private mode,
  simultaneous handoffs, stop, approval after CLI exit and service restart.
  Verify a single continuation and no repeated browser action.
- [ ] Load revision A, publish B and run A. Reload and run B on another
  machine. Check missing dependencies and grant removal during sync.

## Personal data · Phase 6

Use synthetic records and two owners. The [review reproductions](../../debug/personal-data-authorization-review.md)
document the baseline. Record passing regression tests and rollout evidence
separately for each [phase](phase-6-personal-data.md).

- [x] **6a.1** Reproduce and fix disabled-source automation evidence,
  excluded-field matching and missing bootstrap access events. Check both
  thread modes, grouped rules, optional enrichment and log failure.
- [x] **6a.2** Approve a Bud with one machine and with several. Test zero
  machines, two Buds on one host, a changed default, removal and regrant,
  a clone, an old phone response and a stale approval.
- [x] **6a.3** Exercise 0096 on a populated fixture, check old service
  grants and logs, reject unreviewed terminal access, and verify owner
  isolation and stale review conflicts. See [validation notes](../../debug/phase-6a-validation.md).
- [ ] **6a rollout** On a physical phone and web, confirm owner isolation,
  existing rules, keys and links. Check the warning with a shared server
  with and without an app key. Exercise the first live CLI read in 6b.
- [x] **6b** Compare search, detail, revision and history. Exercise hidden
  contacts, cursor reuse, oversized records and concurrent page budgets.
  Revoke during release with separate gateway and worker on both carriers.
- [x] **6b** Deny idle, parked, canceled and stale calls across terminals.
  Exercise restricted automations, delayed replies and fresh calls on a
  surviving terminal. Check printed and piped output, a local server and
  empty stdout on refusal. See [local evidence](../../debug/phase-6b-validation.md).
- [ ] **6b rollout** Repeat with a paired daemon and a shared web view.
  Verify a guest receives no direct authority. Check that the owner sees
  how a surviving server can make a new request during a later turn.
- [x] **6c** Check both grants for contact context, rounded app results,
  history cutoffs and source changes before and during external lookups.
  Prove the save policy and reconcile a lost reply without a duplicate.
  See [local evidence](../../debug/phase-6c-validation.md).
- [ ] **6c rollout** Pair a v7 daemon and check Location review, a saved place
  in the owner editor and attribution with configured Geoapify. Use synthetic coordinates.
- [x] **6d** Exercise independent workout and sleep grants, location
  enrichment, missing days and daylight saving changes. Compare a piped
  aggregate with printed records in terminal history and model context.
  See [local evidence](../../debug/phase-6d-validation.md).
- [ ] **6d rollout** With a paired v13 daemon, review Health access on
  the web and compare a recent workout and a week of sleep with the phone.
  Repeat the comparison with a missing night and a revoked selection.
- [x] **6e.1** Exercise API and CLI reads for a named job and a web
  backend, with a running, completed and canceled turn. Check all three
  domains, limits, blocked and restored grants and permanent revocation.
- [x] **6e.2** Check owner review, changed links, durable continuation,
  safe installation retries, duplicate responses and the 0099 upgrade
  with existing credentials, an active link and a pending review.
- [x] **6e.3** Verify owner isolation, grouped activity, denials, decision
  times, share indicators and web and iOS controls in automated tests.
  See [local evidence](../../debug/phase-6e-validation.md).
- [ ] **6e rollout** Pair a v13 daemon and phone. Check a live broader Bud grant
  against a narrower app grant and compare requests and reads on both clients.
  Interrupt setup, restart, retry and revoke. Check a second signed-in owner,
  live event delivery, receipts, diagnostics and mirrored skills for disclosure.
  Repeat the CLI flows on Linux.

## Integrations · Phase 7

Use isolated owners, synthetic Google responses and controlled public
pages. For each CLI family repeat the [terminal checks](#unix-and-authority--phase-2)
on both carriers. Record local evidence and rollout checks separately.

- [x] **[7a](phase-7a-google-authorization.md)** [Trace eligibility, consent and races](../../debug/phase-7a-google.md).
  Compare [34 operations](phase-7a-operations.md) with published MCP schemas.
  Record [Google requirements and decisions](phase-7a-review.md) for account
  visibility, machine selection, writes and interim catalog access.
- [ ] **7a follow-up** Confirm the agent client, retention and provider
  questions with Google. Verify Cloud project configuration and actual MCP
  behavior with authorized test accounts before release.
- [x] **[7b.1 release checks](../../debug/phase-7a-google.md#fix-and-verification)** Block late
  results after revoke, disconnect, regrant or reduced scopes. Preserve
  confirmation of completed writes without releasing their details.
- [x] **Synthetic pilot** Test ten projections, draft and star changes, refusal of folders, separate reviews, concurrent redemption, pagination, disconnect and cancellation. [Evidence](../../debug/phase-7-cli.md).
- [ ] **[7b](phase-7b-google-reads.md)** Compare ten proposed read workflows and excluded operations.
  Verify account selection, selected machines, scopes, stale generations,
  Google review, pagination, device delivery and removal of retained copies.
- [ ] **[7c](phase-7c-google-writes.md)** Test draft creation, starring and
  folder creation with synthetic responses. Reject the other 18 operations
  and unsupported arguments. Verify exact local review, separate Google
  confirmation, policy blocks and no duplicate on restart or lost reply.
  Retire the two live Google tools together.
- [x] **7d automated** Both carriers, terminal errors, quota race, saved snapshots, redirect, cancellation, retired catalog and replay. [Evidence](../../debug/phase-7-cli.md).
- [ ] **[7d](phase-7d-web-research.md)** Compare search, saved page offsets,
  citations and expiry. Reject local URLs and foreign references. Test disabled
  configuration, concurrent budgets, restart and canceled delivery. Verify
  old citations render after both retrieval tools leave the live catalog.
- [ ] **Rollout** Exercise natural requests without naming commands. Compare
  eligible tools, context cost and task results. Check unsupported versions,
  reconnect, retained history and rollback with an unresolved action.

## Agent operations · Phase 8

- [x] **8a** Test draft creation and replacement, version conflicts, pause,
  activation and existing-contact decisions, permitted fields, grant loss,
  grouped rule attribution, shell continuity and separate new-thread runs.
  Exercise zero grants, deadlines and retry. See [evidence](../../debug/phase-8a-cli.md).
- [ ] **8a rollout** Confirm owner warnings, cancellation, pending reviews
  after a client restart, expiry offline and reconnect with a live daemon.
- [x] **8b** Verify one-shot starts, owner checks, automation denial,
  fork snapshots, grant subsets, cancellation and exactly one delivery.
  Exercise an early result and registration across a generation change.
  See [evidence](../../debug/phase-8b-cli.md).
- [ ] **8b rollout** On matching live v13 machines, check the started
  threads and pending waits panels, send a follow-up and stop linked work.
- [x] **[8c.1](phase-8c1-content-publication.md)** Publish to an empty Bud.
  Check one attributed commit for a multi-file update, mode change and
  deletion. Reject an invalid batch in full. Read a historical revision
  across pages while the head moves. Test maximum sizes and encoded limits.
- [x] **8c.1** Race a second machine, owner edit and restore against the
  same parent. Cancel, revoke or replace the worker during pack storage.
  Verify the pointer, audit and receipt agree after rollback or reply loss.
  Check duplicate requests, two owners and two Buds on one machine.
  Confirm terminal code cannot approve actions or publish in an automation.
  See [local evidence](../../debug/phase-8c1-cli.md).
- [x] **[8c.2](phase-8c2-local-editing.md)** Use a real terminal to test
  checkout, status, diff, publish and automatic publication. Verify two
  drafts stay independent and the mirror stays unchanged during edits.
  Reject links, incomplete scans and unsupported files. Preserve edits
  made while a publication is in flight.
- [x] **8c.2** Interrupt the child, change execution generation, restart
  the daemon and reconnect. Verify no implicit retry, offline diff after
  pruning and explicit recovery from a stale base or an unknown outcome.
  [macOS results](../../debug/phase-8c2-cli.md) cover both carriers.
  Linux remains in the rollout checks below.
- [x] **[8c.3](phase-8c3-agent-integration.md)** Author a skill on one
  machine and load it on another. Verify new chat, fork, nested fork,
  checkpoint, explicit reload, pinned script, clone and restore behavior.
  Check source history, unchanged prompt reuse and changed prompt cost.
- [x] **8c.3** Retire both content tools while preserving replay. Exercise
  service prompts, owner edits and skill instructions without a daemon.
  Check the [local catalog and prefix results](../../debug/phase-8c3-cli.md).
- [ ] **8c.3 / [9c](phase-9c-validation.md)** Ask for a reusable skill in natural language.
  Compare completion, recovery guidance and billed cache use across
  providers for new chats, unchanged forks and changed forks.
- [ ] **8c rollout** Rehearse migration and rollback with a pending request.
  Check WebSocket and both gRPC modes, separate gateways and workers,
  surviving holders and unsupported versions. Record macOS and Linux
  evidence separately.

## Completion · Phase 9 and each rollout

### 9a · Prompt and tools

- [x] Pin the [9c baseline](phase-9c-validation.md#comparison-baseline)
  before edits. Record the prompt version, eligible names and separate
  schema, base, runtime and catalog estimates.
- [x] Exercise the [catalog matrix](phase-9a-prompt-and-tools.md) across
  machines, turn origins and conditional Google access. Compare inspector,
  budget, retry, compaction and provider inputs. Reject retired live calls
  and replay historical conversations.
- [x] Check discovery, essential preconditions, overrides, pinned scripts
  and a newly published skill. Record matched before and after estimates.

### 9b · Machine and model recovery

- [x] Check grant-aware recovery, preserved local selection, editable draft,
  stop and explicit refresh in web tests. Exercise iOS DTOs, send rejection
  and terminal presence on the simulator.

- [ ] Exercise [each recovery state](phase-9b-machine-recovery.md#user-experience)
  on web and mobile. Include first setup, missing or incompatible CLI,
  offline local model, an alternate grant, lost shell and automation expiry.
- [ ] Disconnect during work and approval. Reconnect mid-turn and after
  reload. Verify current grants and tool eligibility, owner isolation,
  canceled waits, preserved history and no duplicate effects.

### 9c · End-to-end validation

- [x] [Local comparisons and release decision](../../debug/phase-9-validation.md#comparison-results)
  include all ten initial requests, paired agent tests, builds and real
  macOS terminal and browser smokes on all three transports.

- [ ] Run the [starting tasks](phase-9c-validation.md#starting-tasks)
  on paired builds without naming tools. Record completion, discovery,
  latency and reported usage across providers. Include a nested agent,
  compaction, historical replay and changed and unchanged forks.
- [ ] Reconcile prior phases' open checks. Record Linux and macOS,
  mobile and web, WebSocket and both gRPC modes separately. Check auth,
  specifications, protocol, migrations, clean and populated databases,
  unsupported versions and rollback with a pending approval.
- [x] Link the comparison report. Document regressions, retests, remaining
  exceptions including Google, untested cases and the release decision.

## Local evidence for the presentation and context pilot

On 2026-12-12, macOS arm64, working tree based on `add686b`, local
PostgreSQL and synthetic owners. No provider was called. The service's
static estimator measured 8,766 base prompt tokens before and 8,351 after.
The 23 canonical tool definitions remain at 6,560 estimated tokens. These
figures exclude dynamic context, skill descriptions and provider caching.

- [x] Web component tests cover initial and repeated inventory, passive
  browser discovery, explicit handoff, unsuccessful and replayed results,
  matching attachments, concurrent refreshes, manual choice and unmount.
- [x] Real sh holders ran pipes, redirection, command substitution, a shell
  function, a Python subprocess and a background job. Unrelated, detached
  and superseded sessions failed closed. Malformed frames, oversized frames,
  stale sockets, unsafe paths and offline help and exit codes were exercised.
- [x] The service's isolated schema tests cover two Buds sharing one
  machine, duplicate handles, revoked grants, terminal and owner changes,
  duplicate requests, concurrent cancellation and capacity limits.
- [x] Real daemon and local gateways returned the expected machine and
  handle to a redirected file. Both gRPC modes passed. WebSocket passed
  before and after a daemon restart with a surviving holder.

Run the following from the repository root with a local test database.
A short temporary directory keeps Unix socket paths within the OS limit.

```sh
cargo test --manifest-path bud/Cargo.toml --test terminal_stem cli_
BUD_DATA_DB_TEST=1 pnpm --dir service exec node --import tsx --test src/agent/terminal-cli.test.ts
SMOKE_CLI=1 TMPDIR=/tmp SMOKE_WS_TERMINAL_MODE=offline-close pnpm --dir service exec tsx src/scripts/smoke-ws-terminal.ts
SMOKE_CLI=1 TMPDIR=/tmp pnpm --dir service exec tsx src/scripts/smoke-grpc-data-terminal.ts
SMOKE_CLI=1 TMPDIR=/tmp SMOKE_GRPC_DATA_MODE=control-fallback pnpm --dir service exec tsx src/scripts/smoke-grpc-data-terminal.ts
```

## Phase 2 local evidence

On macOS arm64 with PostgreSQL 17 and synthetic users, working tree based
on `db9b4be`. No live provider or external account was used.

- [x] CLI v2 ran in real shells, including a Python watcher that crossed
  generations. Its earlier call returned unknown with no protected output.
  Its fresh call worked. A child in a separate PTY session was denied.
- [x] Separate worker and gateway processes exercised idle and parallel
  turn-bound requests and a scoped receipt over WebSocket and both gRPC
  modes. The surviving WS holder rebound after a daemon restart. The WS
  offline-close test passed three consecutive runs.
- [x] The database-enabled service run covered 35 tests across the CLI,
  scheduler, invocation repository, worker, cancellation and terminal store.
  The scheduler tests cover admission separately from the shell tests.
- [x] An isolated schema ran migration 0091, tested startup without a
  required trigger and exercised normal terminal creation and reuse,
  automation policy across terminals, grant version changes, pending waits,
  canceled and expired actions, worker takeover and startup recovery.
- [x] An atomic fixture recorded one pending decision during competing
  claims. A reconnect could recover its state without protected input.
  Tests also covered an unknown result and disconnect before execution.
- [x] Rehearsed the local schema push in a disposable database. The
  populated development database received only the reviewed SQL from
  0091. See [the debug note](../../debug/terminal-cli-generation.md).
- [ ] Linux is deferred. A real nested coding agent, scheduler-driven
  automation runs with persistent shell state and provider and mobile
  checks remain open. Use the existing tools until each domain passes
  its migration checks.

## Phase 3 evidence

Local macOS arm64, PostgreSQL 17, v3 CLI, synthetic owners and invocation.
Reuse the three Phase 2 smoke commands above with a disposable database.

- [x] WebSocket and gRPC data runs checked a port from Python, opened a
  running localhost dashboard with redirected output, resolved the live
  notice independently, refused the saved port, reused the site and
  detached. Explicit disable returned a completed receipt, preserved the
  running server and left the port in saved history. The control-only
  gRPC run refused the lookup without a preview.
- [x] Database tests covered the second terminal, IPv4 and IPv6, ambiguous
  hosts, stopped and expired sites, page boundaries, owner and machine
  isolation, grant changes, old links, explicit disable, lost replies,
  changed selections, altered queued arguments and failed attachment rollback.
- [x] Web tests covered stale, duplicate and unrelated notices, transcript
  history and terminal output. The service and web builds passed.
- [x] Static catalog fell from 23 tools to 20. Estimated schema tokens
  fell from 6,560 to 5,997 and prompt tokens rose from 8,351 to 8,358,
  a combined reduction of 556. These are local estimates.
- [ ] Run Linux, a real nested coding agent, live provider measurements
  and a signed-in browser walkthrough including dismissal and reconnect.

## Phase 4a evidence

macOS arm64, local PostgreSQL 17, CLI v4, headless Chrome and a synthetic
invocation. Use a disposable database. Run the three Phase 2 smoke commands
above with these additional environment variables set from the repository root.

```sh
export SMOKE_CLI_BROWSER=1 BUD_BROWSER_HEADED=0
export BUD_BROWSER_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export BUD_BROWSER_HELPER="$PWD/bud/browser-helper/main.mjs"
export BUD_BROWSER_NODE="$(command -v node)"
```

- [x] Real PTYs on WebSocket, gRPC data and gRPC control-only connections
  loaded a loopback page through stdin and reused its tab from a file.
  WebSocket also exercised the surviving holder after a daemon restart.
- [x] A 64,000-byte padded source, 6,000-character output and redirected
  screenshot succeeded. A script throwing after capture preserved authorized
  evidence and returned exit 6. The receipt contains no script or output.
- [x] The service collected each image once, charged the shared budget and
  hydrated the provider input. No external provider request was made.
  A stale fence and another owner could not collect the references.
- [x] Database tests cover browser authorization, takeover just before
  delivery, duplicate dispatch, transcript persistence and replay. See
  [validation notes](../../debug/browser-cli-exec.md).
- [ ] Linux, nested coding agent and live provider checks remain open.

## Phase 4b evidence

- [x] macOS arm64, PostgreSQL 17 and CLI v5. The Phase 4a smoke commands
  now finish with a real handoff in Chrome on WS, gRPC data and gRPC
  control fallback. A separate worker parks the synthetic human turn.
  The CLI exits 5 and reports only a pending receipt on stderr.
- [x] Rust PTY test rotates the generation before the reply. Service
  tests cover competing calls, stale control, terminal loss, cancellation,
  machine deletion, viewer mismatch, explicit help and a fresh worker.
  A repeated return produces no second continuation.
- [x] Agent loop tests race terminal output and a background request
  against finalization. The deferred provider batch records unexecuted
  calls. The late request preserves a completed terminal action.
- [x] Web unit and render suites cover pane selection and recovery.
- [ ] Live provider and manual cross-device takeover through the UI.
  Linux remains deferred.

## Phase 4c evidence

- [x] Idle and active catalogs omit both browser schemas even with a
  connected, capable default machine. New provider calls cannot dispatch
  retired names. Stored REPL results and images still replay.
- [x] The built-in browser, frontend and web-view guidance uses CLI commands.
  The privacy rule remains in the base prompt. The service schema estimator
  reports 1,935 tokens for the two removed schemas together or 1,786 for exec
  alone. Skill instructions load on demand. These estimates exclude the
  prompt, skill text and tool results.
- [x] Service build and suite passed. On macOS, 179 focused tests passed
  with PostgreSQL enabled. The Phase 4a and 4b Chrome smokes passed on
  WebSocket, gRPC data and control fallback. Web unit and render suites passed.
- [ ] Linux, live provider, nested coding agent and manual cross-device
  acceptance remain open.

## Phase 5 evidence

- [x] On macOS with a disposable PostgreSQL database, built service, web
  and daemon. Ran the service suite, database authorization tests, daemon
  library tests serially and the web unit and render suites.
- [x] Run the following separately against an isolated migrated service DB
  with a debug daemon build and a short temporary directory path.

```sh
TMPDIR=/tmp SMOKE_CLI=1 SMOKE_SKILL=1 pnpm --dir service exec tsx src/scripts/smoke-ws-terminal.ts
TMPDIR=/tmp SMOKE_CLI=1 SMOKE_SKILL=1 pnpm --dir service exec tsx src/scripts/smoke-grpc-data-terminal.ts
```

- [x] Load A, edit from another thread, run A and freshly loaded B.
  Exercise the preview helper through a shell pipe, parallel CLI reads and
  a marker-checked local page. In the WebSocket smoke, grant a second
  offline daemon, reconnect, run B and revoke the grant. Confirm cleanup.
- [x] Check an overridden built-in, missing command, unknown terminal,
  offline load, grant removal and rejected tickets in automated tests.
- [ ] Run the helper from a real nested coding agent in an active terminal.
  Check its CLI context and receipts against the originating thread and
  verify denial outside an active invocation. The subprocess smoke uses
  Python and the real CLI and does not call a model provider.
- [ ] Click current, historical, missing and cross-owner paths in a signed-in
  browser. Check the Machines tab through reconnect. Repeat on Linux and
  coordinate the separate mobile client's link handling.
