# Bud TODOs

> Pruned 2026-08-20: the tmux-era terminal items (wait_for cleanup, tmux
> preflight, the 10ms submit pause, attached-tmux fidelity, PTY-backed
> browser attach, session reattach/roster, schema deploy parity, base-dir
> local mode) were resolved or obsoleted by the stem migration, the grid
> renderer, and the managed-daemon-lifecycle work. History is in git.

## Unhandled failures that reach the process handlers

Since 2026-12-09, `service/src/process-handlers.ts` logs an unhandled rejection
(`Unhandled promise rejection`) and keeps running, and shuts down and restarts on an uncaught
exception. These are a safety net; the gaps below should be fixed where they happen. Found in a
review after the SSE crash ([debug note](debug/sse-write-after-end-crash.md)).

- **Postgres pools have no `'error'` listener.** `pool` (`service/src/db/client.ts`) and
  `authPool` (`service/src/auth/auth.ts`). When Postgres drops an idle connection (Render
  maintenance, restart, network), `pg` emits `'error'` on the pool. With no listener that is an
  uncaught exception, so the service restarts. Highest priority: add a listener that logs. The
  pool replaces the client by itself.
- **The daemon frame handler.** `ws/bud-connection.ts` calls `void this.handleIncoming(raw)` for
  every daemon frame. Only decoding is inside a `try`; the handlers after it await database work.
  A failed query now logs `Unhandled promise rejection` instead of crashing, but the frame is
  silently lost. Catch it there, log with the frame type and machine, and decide per frame
  whether to report an error to the daemon.
- **About 50 other fire-and-forget calls (`void fn()` with no `.catch`).** Each is only a gap if
  the function can reject. Already checked and safe: the push worker loop, the thread-list
  `drain` and presence lookup, and the thread-title calls. To check: the gRPC gateways
  (`handleClose`, `maybeEnd`, `handleTrackerTimeout`), the proxy and file edges
  (`resetFromServiceLimit`, `resetRemote`, `closeFromService`, the transition calls), the
  local-LLM data plane (`daemonStateStore` calls, `resetLocalLlmStream`), the browser media and
  control code (`frame`, `checkViewer`, `reconcile`, `drain`), `attachBrowserState`,
  `addGridViewer` / `removeGridViewer`, `invocation-worker` `renew`, and the `ws/bud-connection.ts`
  close and tracker calls. Find them with
  `grep -rnE "(^|[^a-zA-Z_])void [a-zA-Z_.]+\(" service/src | grep -v test`.
- **Then enforce it:** turn on `@typescript-eslint/no-floating-promises` with `ignoreVoid: false`,
  so a new fire-and-forget call has to say how it handles failure.

## Add `bud.show` to the Public Suffix List — before sign-ups open

`bud.show` is not on the Public Suffix List (checked 2026-12-10; only `show` is), so
browsers treat every `*.bud.show` web view as one site:

- A page on one web view can set a `Domain=bud.show` cookie from script. The gateway
  strips `Domain` from the app's `Set-Cookie` headers, but cannot stop that. Every other
  `*.bud.show` site, and the local app behind it, then receives the cookie.
- Requests between two web views are same-site, so `SameSite` protections do not apply.
- Safe Browsing and mail filters can flag all of `bud.show` for one bad page.

This is harmless while every web view opens only for its owner. Sharing links with people
outside Bud (`design/web-view-sharing.md`) lets any user serve any content to anyone under
the shared domain. Sharing is on in production (2026-12-10) because only test users can
sign in, so only trusted people can make links. The entry must be in place before sign-ups
open to anyone else; until then, turn sharing off (`PROXY_SHARING_ENABLED` in
`render.yaml`) if sign-ups open first.

- Open the PR to `publicsuffix/list` for `bud.show`, in its private section. It needs the
  `_psl` DNS TXT record and a registration with enough time left on it. We have done this
  before for an earlier product.
- Allow weeks for review, then months for browsers to ship it. Start early.
- Nothing in Bud sets a cookie for all of `bud.show`; viewer cookies are host-only. So
  nothing needs to change once the entry is listed.
- Whether shared links also need a separate domain, to keep abuse reports off private
  previews, is still open in the design doc.
- Until the entry is listed, the gateway refuses another origin's WebSocket upgrades and
  changing requests on a web view, so a sibling web view cannot act with a viewer's or
  guest's cookie. Keep that after it is listed: the owner's cookie is `SameSite=None`.

### Bind a share to the app, not the port

A share lets guests in to whatever listens on the site's host and port. When the shared
app stops and another program takes the port, existing links open that program, without
the owner opening anything, and guest use keeps the web view from expiring. Renewing an
expired site already revokes its links; a site that never expires is not covered. Today
the share dialog warns of this, and again for a link that never expires.

**Required before sharing opens beyond the trusted cohort.** The daemon reports an
identity for the listener when it opens a proxied target (the listening process and its
start time, or a value the app serves). The service stores it with the share, and
suspends the app's shares when it changes or cannot be read, until the owner confirms, as
it does when the app is given more personal data. Cross-tier: a daemon release, a frame
field, and a suspended reason in the dialog. A dev server that restarts changes its
process: decide whether a restart in the same working directory counts as the same app.

### Before more than one gateway process

Ending a guest's open responses and WebSockets on revoke, pause, disable and expiry goes
through an in-memory registry (`service/src/proxy/guest-streams.ts`,
`proxy-ws-runtime.ts`): it reaches only the streams of the process that handles the
revoke. Request-rate and concurrent-stream limits are per process too; the daily byte
count is already shared. **Required before running a second gateway process:** deliver
revocations to every process (a PostgreSQL `NOTIFY`, or routing a share's traffic to the
process that holds its machine's connection), and decide where the per-share limits live.

### Exchange share links on a Bud origin

A share link opens `/__bud/share` on the web view's own host, the origin of the app it
lets the guest in to. A service worker the app installed would run on that page for a
returning browser, and could read the link's token. Today the gateway refuses a guest's
service worker script, so a fresh guest browser never gets one. A worker already in a
browser, including one installed during an owner session, still controls the page.

**Required before sharing opens to people who are not trusted to write the apps they
share**, with the Public Suffix List entry above; until then, turn sharing off if
sign-ups open first.

Moving the exchange to a Bud origin removes the dependence on that: the Bud page takes the
token and hands the web view's host a single-use grant, as the owner's bootstrap does. It
changes the link's URL, needs a public page on a Bud origin and a grant table, and the
owner's-own-link check would read the Bud session instead of the viewer cookie. Decide
with the separate-domain question above. Options and a recommendation:
[design/share-link-exchange-origin.md](./design/share-link-exchange-origin.md).

## Browser hand-offs ended by a stop or reset: record why

When the owner stops or resets the agent's browser, `acknowledgeLifecycle`
(`service/src/browser/resource-repository.ts`) closes its workspaces and sets
their pending hand-offs to `canceled`. It does not end the turns parked on those
hand-offs, and it records no reason. A turn does not resume from a canceled hand-off: the
lease query only resumes one that was `returned`. Instead, the invocation
worker's maintenance sweep (`recoverExpired`, about once a second) finds it and
cancels it with `outcome_code` `browser_session_ended`.

So the turn ends, but:

- The reason is lost. The hand-off has no `resolution_reason`, and the turn says
  `browser_session_ended` rather than that the owner stopped or reset the
  browser.
- It ends one sweep later, in a separate transaction, rather than with the stop.
  In between, the thread shows no pending hand-off (those reads match `pending`
  only), but its turn is still `waiting_for_user`.

Removing a machine (2026-12-09) does this directly instead: it cancels the turn
with `requestCancelInTransaction` and writes `machine_deleted` on the turn and
the hand-off, as a superseding message does (`superseded_by_user_message`,
`user_redirected`). Stop and reset could do the same with `browser_stopped` and
`browser_reset`, in `acknowledgeLifecycle`'s transaction, and publish the
cancel.

Check the other paths that cancel a hand-off for the same gap: a superseded
grant (`revokeBudMachineAccess` closes the workspace), and the end-of-override
update in `releaseAuthority`, which cancels rather than returns a hand-off when
its workspace is closed.

## Started threads that need the owner — UX

A thread an agent started (`thread_start`) is unlisted. When it needs its owner (a question, an
approval, a review), it shows "Waiting for you" under the thread that started it and nowhere
else: the parent gets no unseen marker, the rail shows nothing, and no push is sent. Design the
treatment before building more: how the parent thread, the rail and push show it, and how the
owner answers without hunting for the thread. Context:
`plan/bud-agent-architecture/phase-3-threads-forks-clones-and-handoff.md` ("Open items") and
`service/src/notifications/notifications.spec.md` ("Unlisted threads").

## bud-mobile — accept `agent`-origin invocation events

The web client dropped `agent.invocation_changed` events with `origin: "agent"` (thread_wait
deliveries, `thread_send` inputs), so a delivery turn stayed "running" and the composer kept
showing Stop after it finished (fixed in `web/src/features/threads/invocation-state.ts`,
2026-12-08). Check bud-mobile's invocation-event parsing for the same `human | automation` check.

## Fork from a chosen message

A thread can only be forked at its current end, from its rail row (the top-bar fork button was
removed on 2026-12-08). A person should be able to fork from any message in the conversation: a
fork action on each message, making a fork that inherits the conversation up to and including
that message. Phase 3 left "fork at an earlier point" unbuilt.

- Service: `POST /api/threads/:threadId/fork` takes the message to fork at; `captureForkPoint`
  (`service/src/agent/fork-context.ts`) takes that point instead of the source's end. The model
  message and the provider call at or before it, and the source's latest completed checkpoint
  at or before it (a point before the checkpoint's boundary needs the uncompacted history, or is
  refused). Forking at a message inside an unfinished turn, or at a tool call without its result,
  should be refused or moved to the turn's end. The fork's terminal starting point (machine,
  cwd) is the source's current one.
- Web: a fork action on each message row, beside the existing message actions; the rail row
  keeps "fork at the end".
- With [Show a fork's inherited history](#show-a-forks-inherited-history-on-its-page), the fork
  page would show the inherited messages up to that point.

## Show a fork's inherited history on its page

A fork's page shows only its own messages under a "Forked from <title>" marker; the history it
inherited (which the model does see, through the loader's fork segments) is only reachable by
following the link. Found in manual test step 2.10 (2026-12-08); as designed in phase 3 slice 3a,
which asked only for the marker. A fork looks empty until you type in it.

Proposal: show the source's messages up to the fork point, read-only and dimmed, above the marker,
loaded as you scroll up, through the same fork chain the loader reads (`fork-context.ts`,
`conversation-loader.ts`), for a fork of a fork too, with the same owner checks. Web plus the
messages route; no schema change. Add the read path to `plan/init-auth/validation-checklist.md`.

## `terminal_wait` calls a running command "idle"

While a quiet command runs at a shell prompt with OSC 133 integration (`sleep 60 && echo done`),
each `terminal_wait` that times out says "Waited 10s; nothing happened — the program looks
idle", though the command is known to be running (no command-finished mark yet). It should say
the command is still running. The model kept waiting correctly, but the wording invites it to
give up or poke the terminal. Found in manual test step 2.6 (thread `bb344d43`, 2026-12-08).

A command that finishes between two waits loses its exit code. In thread `9e7a86e1` (2026-12-08)
a wait timed out with the command at `running_ms: 59990` ("nothing happened — the program looks
idle"); the command ended 10 ms later with exit 0, and the next wait returned at once as
"output stopped changing — look at it" (`outcome: "stalled"`, `open_command: null`), with the
output `done` but no exit code. The thread reported exit 0, which was right, but it had to infer
it. When the last command finished since the previous observation, the wait should report
"command finished (exit N)" from `terminal_command`.

Design: [design/terminal-wait-command-facts.md](./design/terminal-wait-command-facts.md)
(service-side: a `command_running` outcome, and a durable `terminal_command.reported_at` so a
finish the model was not told about is reported by the next wait). Pick up after the agent
architecture refactor.

## Stopped turns lose what they said

When the user presses Stop, the reply streamed so far is shown, then gone after a refresh: the
cancel path saves no assistant message, no reasoning and no `llm_call` row, so the next turn
does not know what the user saw and the call's cost is unrecorded. Nothing stops a reply that
repeats itself either (the output cap is 128,000 tokens). Found in manual test step 1.15, where
a stopped reply had streamed one repeated line for 2.5 minutes. Plan:
[plan/stopped-turn-record.md](./plan/stopped-turn-record.md).

- [ ] Save the partial reply and reasoning on Stop, marked stopped, with a "Stopped" label
      (web, then bud-mobile)
- [ ] Record the stopped call in `llm_call` (`status: "canceled"`, known or estimated usage)
- [ ] Replay a stopped reply to the model as capped text with a "stopped" note
- [ ] Stop a reply that keeps repeating itself, recorded the same way

## Context meter — revise for Bud content and skills

The context meter has no "Bud instructions" row, though the meter code defines one
(`web/src/components/workbench/context-budget-meter-state.ts`). Cause, found 2026-12-07 in manual
test step 1.15: `getThreadContextBudgetSnapshot` (`service/src/agent/context-budget-snapshot.ts`)
builds its own `AgentConversationLoader` with a checkpoint repository that has only
`getLatestCompletedCheckpoint`. The loader asks for Bud content through an optional
`getBudContent?.()`, so the meter's conversation silently has no BUD.md or skill catalog: the
idle meter undercounts and never shows the row. The agent's own path and the model view use the
full repository, so compaction and the model view are right. Revise the meter while fixing it:

- [ ] Give the snapshot's loader Bud content (or pass the real repository), with a test that a
      Bud with content gets a `bud_content` breakdown entry from the idle snapshot
- [ ] Decide the rows: one "Bud instructions and skills" row, or BUD.md and the skill catalog
      apart (the service would need two breakdown kinds); loaded skills (`skill_load` results)
      count as tool output today
- [ ] Check the 0.5% fold into "Other" does not hide a small but present Bud row

## Model view — nothing from before compaction

The model view (`GET /api/threads/:thread_id/model-context`) shows only what the next request
will contain (R5 in [design/full-transcript-mode.md](./design/full-transcript-mode.md)). After
a compaction there is no way to see what the model had before it, such as the system prompt or
the `BUD.md` commit it ran on, while the chat view still shows the whole history. Found
2026-12-07 in manual test step 1.15. Two ways to close the gap:

- **Cheap:** show the transcript rows above the compaction banner, greyed out as "no longer
  sent to the model". Easy, but these are transcript rows, not what the model saw: no earlier
  system prompt, Bud instructions commit, checkpoint summary or replayed provider items.
- **Accurate (preferred):** rebuild each earlier context window as a collapsed section that
  loads only when opened ("Before compaction 1 · 16:19 · 89.5k tokens"). The loader takes an
  "as of checkpoint" option: the previous checkpoint (or none), rows up to its
  `compacted_through_message_id` / `compacted_through_llm_call_id`, and that window's Bud
  commit (the thread's `bud_commit`, then each checkpoint's). The route gains
  `?before=<checkpoint_id>`. To be exact it needs more plumbing: the system prompt version and
  the tool set are not pinned per window today, so record them on each checkpoint (or on
  `llm_call`); until then a rebuilt window must say "system prompt and tools as of now".

## Drizzle schema check

`pnpm db:push` cannot show whether a database matches `schema.ts`, because drizzle-kit 0.31.6
proposes changes even when they match (checked 2026-12-03 on a database built by `db:migrate`;
README step 5):

- **PostgreSQL 17:** 152 statements that drop and re-add 76 composite unique and foreign-key
  constraints, each identical to the one in the database (compared with `pg_get_constraintdef`).
  Every one has two or more columns and a name under 63 bytes, so this is not the cause fixed
  in [plan/fix-drizzle-push-mismatch](./plan/fix-drizzle-push-mismatch/implementation-spec.md)
  (May 2026: overlong foreign-key names and a one-column primary key). 70 of the 76 include
  `created_by_user_id`: the composite ownership keys and foreign keys, such as
  `agent_invocation_owner_key (id, created_by_user_id)`.
- **PostgreSQL 18 and later:** also a drop for every `NOT NULL`, which 18 stores as named
  constraints (about 800 statements on 19). Accepting would remove them.

Production is on 17 (`render.yaml`) and deploys use `db:migrate`, so neither problem touches
production today. They do mean a schema change can't be checked locally with `db:push`, and local
development has to stay on 17 until the second is fixed.

- [ ] Try drizzle-kit 0.31.11 (latest stable) and 1.0 (beta.22) against 17 and 18 and see which
      of the two problems each fixes.
- [ ] If neither fixes them, find what makes the 76 constraints look different to drizzle (they
      are declared in `schema.ts` and created by the migrations) and change
      the declarations or migrations so a matching database reports no changes.
- [ ] Then add a check that a freshly migrated database matches `schema.ts` (the May plan's
      phase 3 guardrail covers only name length), and update AGENTS.md §6.1, `bud.spec.md` and
      `service/README.md`, which still tell local development to use `db:push`.
- [ ] Before production moves past PostgreSQL 17, confirm the drizzle-kit in use reads 18's
      `NOT NULL` constraints.

## Toolchain versions — bring up to date

Pinned versions lag the current releases (checked 2026-12-03). Upgrade each locally and in
production together, so the two stay the same:

| Tool | Pinned | Where pinned | Latest |
|---|---|---|---|
| pnpm | 10.34.9 | `packageManager` in root, `service/`, `web/` `package.json` | 12.26.0 |
| PostgreSQL | 17 | `render.yaml` (`postgresMajorVersion`); README prerequisites | 19 |
| Node | 22.12.0 | `render.yaml` (`NODE_VERSION`); CI uses `22` | 26.14.0 (LTS) |
| drizzle-kit / drizzle-orm | 0.31.6 / 0.44.7 | `service/package.json` | 0.31.11 / 0.45.4; 1.0 in beta |

- [ ] **pnpm 12:** it fails an install when a dependency's build script isn't approved (today
      esbuild and protobufjs), where 10 only warns. Decide which builds to allow and record that
      in config, regenerate the lockfiles, then move the `packageManager` pin. Confirm Render's
      build uses the pinned version.
- [ ] **PostgreSQL 19:** blocked by "Drizzle schema check" above (`db:push` drops `NOT NULL` on 18
      and later). Then upgrade the Render database, which is a major-version upgrade of a managed
      instance: plan the downtime and a backup, and test the migration chain on 19 first.
- [ ] **Node 26:** update `NODE_VERSION` in `render.yaml`, the CI `node-version`, and `engines`;
      run the service and web test suites on it.
- [ ] **drizzle:** done with the "Drizzle schema check" work; check the 1.0 migration notes before
      leaving 0.x.
- [ ] Rust uses unpinned `stable` (no `rust-toolchain.toml`; CI installs `stable`). Decide whether
      to pin it so local and release builds use the same compiler.

## Device diagnostics — before public launch

Shared device diagnostics (`device_diagnostic_entry`, bud-mobile `design/diagnostics-upload.md`)
are kept indefinitely while we dogfood. Before public launch: set a retention limit and add a
pruning job, and revisit who shares by default (local builds and verified `@magicloops.dev`
accounts today; everyone else opts in on the phone).

## Access log — before public launch

The access log (`data_access_log`, bud-mobile `plan/data-sources-ux` Phase 3) is kept
indefinitely while we dogfood; the plan's default is one year. Before public launch: add a
pruning job with that limit (and decide whether the user can change it, with Phase 5's "keep
for"), and include the log in the user's export.

## Apple place names — cleanup after the Geoapify backfill

Apple's terms don't allow keeping Map Data, so Phase 11 moved visit names and search to Geoapify
(bud #176). Once every environment has run `pnpm db:geoapify-visit-names` (dry run, `--rename`,
then `--delete-apple`, each with approval):

- [ ] Migration: drop `'apple'` from `location_visit_name.source` (its default, which would label a
      name inserted without a source as Apple's, and its check). The migration fails while any
      Apple row remains, so it waits for every environment.
- [ ] Delete `service/src/scripts/geoapify-visit-names.ts` and its `db:geoapify-visit-names` script.
- [ ] Once phone builds from before bud-mobile #82 are gone, remove the `location.visit_named.v1`
      handling (accepted as `unsupported` today).

MapKit stays for drawing maps (the phone's map views, web MapKit JS, `/api/maps/token`): Apple
allows displaying maps.

## Personal data and automations — remaining acceptance

Updated September 8, 2026: the main functionality and phases 15–16 UI changes are implemented. The latest approval-button layout was installed on the iPhone and accepted for development. See [current progress](plan/personal-data-ingestion-and-agent-triggers/progress-checklist.md). Remaining work is validation against the [detailed scenario matrix](plan/personal-data-ingestion-and-agent-triggers/validation-checklist.md) and [phase-8 rollout gate](plan/personal-data-ingestion-and-agent-triggers/phase-8-validation-and-rollout.md); a successful happy path does not complete the failure/recovery cases.

- [ ] **Next: cross-device approvals.** Create an automation or app-access request on mobile and approve/deny on web, then reverse direction. Verify both chats resolve the same review; cover concurrent decisions, edit conflicts, stale/expired reviews, lost responses and interrupted app-key setup. View details and dismissal must make no decision.
- [ ] Retest agent draft creation without specifying a model or reasoning level: inherit the chat's selected pair on the first attempt. Verify explicit overrides and originating-chat/new-chat/other-chat destinations. The model default already existed; the latest fix strengthens guidance against unsupported reasoning overrides and provides clearer recovery errors. See [investigation and regression evidence](debug/automation-model-defaults.md).
- [ ] Validate exact Bud/model offline waiting, reconnect and visible expiry; inject service/daemon interruption around dispatch and prove safe recovery without duplicate completed actions or implicit cloud fallback.
- [ ] Validate busy-thread behavior: automation work queues safely alongside human messages and other invocations, preserving the selected destination and order.
- [ ] Complete physical mobile recovery: first unlock, background/cold callbacks, process kill, storage exhaustion, queue backlog/retry, account/environment switching and denied/limited/regranted Contacts access. Include source repair and foreground no-change/offline status.
- [ ] Verify frozen existing-contact membership while new contacts arrive, repeated decision/retry, cancellation and explicit reprocessing without accidental duplicates.
- [ ] Finish signed-in second-user read/write/stream/app-key/private-preview isolation and the full frontend/chat/terminal/SSE/log credential audit. Owner queries, unauthenticated denial and revoke blocking queries were already validated.
- [ ] Validate staging migrations `0024`–`0036`, mixed client/service versions and safe drain/rollback. Inventory standalone ingest deployments/data and remaining device queues before retirement; preserve or quarantine unmapped legacy data.
- [ ] Record queue age, capture-to-receipt, projection lag, receipt-to-action, retries/quarantine and daily-limit consumption without personal payload logging.
- [ ] Finish mobile preview device checks: VoiceOver/large text, light/dark, rotation, keyboard, both viewport modes, external navigation and the stable initial opening label. Investigate Back's snapshot-then-reload only if it remains disruptive; current behavior was accepted for development.
- [ ] Finish accessibility/responsive checks for the new [chat modal](plan/chat-settings-modal.md) and [approval actions](plan/approval-action-layout.md): narrow layouts, large text, keyboard/VoiceOver focus and dismissal, disabled decisions and retry placement. User acceptance of the latest phone layout is recorded; the complete matrix remains open.

## Personal data — deferred deliverables

- [ ] Location and health for agents, automations and apps: general trigger pipeline, scheduled automations, HealthKit durability and queries, workout triggers, places and timely arrival triggers. Phased in [location and health agent data](plan/location-and-health-agent-data.md). Phases 1–5 are merged; location (6.1–6.4, optional 7) is planned in [location-agent-data](plan/location-agent-data/README.md).
- [ ] Viewer-authenticated app-data broker; development apps currently use explicitly approved owner-scoped backend keys.
- [ ] Dedicated revocable upload-only credentials if background transfer delays outlast bearer validity.
- [ ] Decide shipped sign-out queue disposal (likely discard); retain account/environment-isolated queues during development for testing.
- [ ] Production retention/deletion/backup periods and encryption/key-management design.
- [ ] Revisit contact change-history optimization, additional subscription categories and photos only in a separately scoped change; no Apple Contacts write-back in this pass.

## Immediate

- [ ] **Daemon stalled connection timeout — physical recovery acceptance.** [Clean Close Reconnect Phase 4](./plan/clean-close-reconnect/phase-4-connection-and-authentication-deadlines.md) is implemented with bounded transport setup/authentication, cancellation-safe attempt cleanup and silent-peer retry tests. Validate sleep/resume and network restoration with the updated daemon; release/install remains a separate step. Installed v0.1.25 stalled before authentication completed for over eleven hours; restart restored the same identity. [Incident evidence](./debug/daemon-connection-handshake-stall.md). Established-connection liveness is a separate follow-up.

- [ ] **Daemon release download speed.** Implement [install-script Phase 7](./plan/install-script/phase-7-r2-release-delivery.md): verified R2 mirror, Worker byte serving/cache, gated promotion, historical release backfill and complete-download performance acceptance. [Measured GitHub CDN slowdown](./debug/release-download-throughput.md). Existing installer URLs and SHA-256 verification remain unchanged.

- [ ] **Production browser capture and takeover reliability.** [Both implementation scopes](./plan/browser-streaming/production-capture-and-takeover-reliability.md) are in the working tree: prompt local media retirement, stable shared-viewer takeover and capture-scoped passive focus emulation. The authorized one-time idle-tab repair after a passive screenshot timeout now passes the selected-minimized Chrome reproduction. Validate the updated stack on Render, web and physical iPhone, including the accepted recovery window flash. [Correlated evidence](./debug/production-browser-media-delivery-stall.md).

- [ ] **Browser workspace lifecycle — final pre-merge gate.** Tracked in [REPL Phase 8](./plan/bud-owned-browser/repl-phase-8-workspace-lifecycle.md), including admission/cleanup, usable capacity recovery and outstanding earlier-phase acceptance. The ten-workspace cap is an interim mitigation.

- [ ] **Persistent browser REPL.** REPL-only cutover is implemented in every environment, without historical result adapters. Finish workspace lifecycle and matching-stack acceptance in [Phase 8](./plan/bud-owned-browser/repl-phase-8-workspace-lifecycle.md). Current output defaults to 8 KiB; normal takeover preserves memory. [Plan](./plan/bud-owned-browser/repl-implementation.md). [Design](./design/browser-repl.md).

- [ ] **Browser click targeting and link URLs — manual acceptance.** Implementation and local regressions are complete; validate a real layered-feed run over ngrok using [the design](./design/browser-click-targeting-and-link-urls.md): choose randomized points only within verified areas of the exact target, preserve full observed URLs in existing snapshots, and distinguish pre-click blocking from uncertain outcomes. Cover layered post links versus image/lightbox controls without forced clicks, automatic navigation fallback, or viewer interruption.

- [ ] **Automatic browser recovery acceptance.** Shared persistent profiles/workspaces and [automatic public URL recovery](./design/browser-automatic-recovery.md) are implemented. Complete real web/iPhone/ngrok restart, cross-owner and private-progress-loss checks in the [implementation plan](./plan/bud-owned-browser/automatic-recovery-implementation.md). Coordinate daemon/add-on/service/shared web upgrades. Version 1 hints are backed up without import; sign-ins remain. Exact Back/Forward, form state and unfinished private-page restoration remain out of scope.

- [ ] **Browser support as a daemon add-on.** Implemented locally (2026-09-21); remaining: release-build and Ubuntu acceptance. [Phase 3r](./plan/bud-owned-browser/phase-3r-browser-addon.md) from [design/browser-addon.md](./design/browser-addon.md): manifest under the base dir, system-browser detection first, managed Chromium only as plan B, managed Node/helper released with the daemon, `bud browser prepare/status/remove`, and `doctor` parity. Removes the compile-time helper path and the `BUD_BROWSER_EXECUTABLE` requirement. Linux secure-storage/sandbox caveats stay with Phase 3o.

- [ ] **Browser keyboard, files and clipboard input.** Implement [design/browser-keyboard-files-and-clipboard.md](./design/browser-keyboard-files-and-clipboard.md): start with targeted page keys and explicit daemon-local file attachment, then private viewer file transfer and explicitly supplied clipboard payloads. Reuse browser authority and execution paths; exclude native OS picker automation and implicit system clipboard access.

- [ ] **Simplify agent request building and tool discovery.** Implement [design/agent-request-building.md](./design/agent-request-building.md): select tools from configuration and owned Bud capabilities, prepare messages/tools once for invocation and accounting, and keep invocation/lease checks exclusively in execution. Remove preview-hook branching and duplicate preparation without adding another framework. See the [review](./review/agent-tools-and-context-building.md) for the browser-catalog regression and current architecture.

- **Responsive web: real-device pass**
  - iOS Safari / Android Chrome against prod: soft-keyboard viewport
    behavior, toolbar collapse, programmatic IME focus from tap — the three
    things headless Chromium cannot emulate
    ([design/responsive-web-layout.md](./design/responsive-web-layout.md) status).
- [ ] **Production/development daemon isolation — live acceptance.** Phases 1–2 of the [plan](./plan/daemon-dev-production-isolation.md) are implemented: sourceable Cargo environment, independent state, base-scoped service identities, lifecycle guards and installer isolation. Complete the independently claimed installed-production/checkout-development coexistence checks and production takeover reproduction. [Automated validation and limitations](./debug/daemon-dev-production-isolation.md). No existing installation or state was changed. Local release-channel testing remains deferred.
- **Multi-server local LLM support** (deferred by design — one origin per Bud)
  - `BUD_LOCAL_LLM_URL` is a single origin; multiple models behind that one
    endpoint already work (advertise-all + per-thread picker). Multiple
    SERVERS (e.g. vllm :8888 + ollama :11434) need: config as a list, N
    advertised server entries with distinct ids, a server discriminator in
    the product id (`bud-local:<bud>:<served_id>` collides when two servers
    serve the same model id), per-server stream concurrency (currently one
    active local-LLM stream per Bud), and add/remove semantics for
    `bud llm enable`. The wire contract already supports it
    (`llm.servers[]` + `local_llm_server_id` routing) — no protocol change.
  - Interim answer for users: front multiple backends with a local
    OpenAI-compatible router (LiteLLM proxy / llama-swap) and point the one
    URL at it; the aggregated `/v1/models` advertises the union.
- **Generic local LLM follow-ups** (from [design/generic-local-llm-support.md](./design/generic-local-llm-support.md), phases 1-3 shipped)
  - Phase 4 tool-call validation smoke harness: scripted forced-tool-call plus a
    multi-turn tool loop through the real `bud_local` chat-completions adapter;
    passing families graduate from `experimental` via the override registry.
    Decide whether the smoke gates picker visibility or only the badge.
  - Context compaction for bud-local models: `context-compactor.ts` invokes
    providers without a `ProviderInvocationContext` (no `budId`), so compaction
    on bud-local models throws today — this predates the generic work (bud-local
    ds4 has the same gap). Thread the owning bud through `CompactContextInput`
    or pin compaction to a cloud model when the thread model is bud-local.
  - Live end-to-end validation of the chat-completions provider against a real
    non-DeepSeek server (any llama/Qwen vllm instance): streaming tool calls,
    reasoning normalization (`reasoning_content` and `<think>` variants), and
    turn-scoped replay behavior under vllm prefix caching.
  - Fallback context default when a server reports no length metadata (probe
    coverage varies outside vllm): currently 8k; revisit once real servers land.
- **LLM first visible token latency / prompt caching**
  - Follow up on the 2-4s first-visible-token gap documented in [debug/llm-first-visible-token-latency.md](./debug/llm-first-visible-token-latency.md).
  - New-thread testing showed roughly 1s responses, so prioritize provider-side prompt/cache behavior, context size, max-output defaults, and instrumentation before assuming a local service bottleneck.
  - Add timing logs for provider request dispatch, first raw stream event, first reasoning event, first text delta, and stream completion so UX progress indicators can distinguish real provider latency from hidden reasoning/tool activity.
- **Append-only terminal freshness prompt**
  - Terminal freshness notes were disabled because injecting/removing a transient system message near the top of the model context broke ds4 prompt-cache reuse.
  - Reintroduce this only through an append-only/tail-positioned approach like [design/runtime-context-append-only-prompts.md](./design/runtime-context-append-only-prompts.md), or rely on the agent explicitly calling `terminal.observe` when current terminal state matters.
- **Persistent agent error handling**
  - Phase 6.1 added runtime-only `/agent/state.last_error` surfacing for missed async failures, but it is intentionally in-memory and not durable across service restarts.
  - Revisit the durable product contract from [plan/ds4/phase-6-generic-agent-failure-messages.md](./plan/ds4/phase-6-generic-agent-failure-messages.md): decide whether failures belong in the visible thread timeline, a persisted non-message thread event, durable agent state, or some combination.
  - Keep the model-visibility decision explicit; infrastructure failures should not be replayed into future model context unless a separate sanitized runtime note is deliberately designed.
- **OpenAI prompt cache key policy**
  - Decide whether Bud should set OpenAI `prompt_cache_key` on Responses API requests before implementing it.
  - Document the key granularity and privacy boundary, including provider/model/thread/user/Bud scoping, avoiding raw prompt or PII material in keys, and whether supported cache-retention controls should be used.
- **Live LLM provider smoke tests**
  - Add opt-in live OpenAI and Anthropic smoke tests following [design/live-llm-provider-smoke-tests.md](./design/live-llm-provider-smoke-tests.md).
  - Keep these outside the default unit/CI path; use them for provider contract drift, SDK upgrades, high-risk adapter changes, and advisory cache telemetry.
- **Thread title provider fallback**
  - Thread title generation currently only uses Anthropic Haiku 4.5.
  - Explore a fast OpenAI title-generation model and provider-selection policy so users who bring only an OpenAI key, only an Anthropic key, or both still get reliable thread titles.
- **Assistant timing / non-tool timing follow-up**
  - The tool-timing rollout now provides authoritative per-tool `started_at`, `finished_at`, and `duration_ms`, but exact assistant-response timing is still missing.
  - Follow up with a separate design/implementation pass if product needs authoritative non-tool timing, for example by timestamping assistant draft events or introducing an explicit turn-summary contract, rather than overloading the new tool-timing fields.
- **Web refactor test hardening**
  - Add the deeper automated browser/runtime coverage outlined in [design/web-refactor-test-hardening.md](./design/web-refactor-test-hardening.md), with priority on transcript hook behavior, agent stream reconnect/resync, terminal reconnect/recovery, and a small route-composition smoke layer.
  - The grid-renderer and responsive-layout browser probes (`plan/terminal-grid-sync/harness/`, `plan/responsive-web-layout/`) are the working pattern to build on.
- **Web proxy follow-on hardening**
  - Finish the remaining proxy hardening outlined in [design/web-proxy-follow-on-hardening.md](./design/web-proxy-follow-on-hardening.md).
  - Prioritize daemon/local WebSocket echo tests, authorized browser-to-local gateway echo tests, daemon-disconnect cleanup coverage, per-site/per-Bud limit tests, and product-visible diagnostics for local connect failures, auth-blocked embeds, connection limits, open timeouts, and transport loss.
  - Keep request bodies, local app cookies, public/password sharing, and local HTTPS in their separate planned phases.
- **Streaming JSON renderer replacement**
  - Replace the current web JSON inspection/viewer path with a streaming JSON library so large tool payloads can render incrementally instead of relying on the current heavyweight viewer.
  - Treat this as the point where web code-block rendering/highlighting gets revisited as well, since the renderer boundary will likely change and we still want broad language support up front rather than prematurely narrowing the syntax-highlighter footprint.
- **Streaming tool-call assembly previews**
  - Implement the additive `agent.tool_call_preview` direction from [design/streaming-tool-call-assembly.md](./design/streaming-tool-call-assembly.md), preserving final `agent.tool_call` as the authoritative executable/waiting boundary.
  - Start with earlier `client_id` allocation in `AgentModelRunner`, raw argument deltas for known tools, and structured non-interactive previews for `ask_user_questions`.
- **Send-message client_id idempotency hardening**
  - Follow up on [review/send-message-client-id-idempotency-review.md](./review/send-message-client-id-idempotency-review.md).
  - Add strict duplicate validation so reused `client_id` requests with conflicting text/cwd/request fingerprint return `409` without side effects.
  - Close the inserted-but-not-started gap by adding a durable send/agent-start marker or equivalent recovery path, so a retry after a lost HTTP response can restart or resume the assistant turn exactly once.
- **Cancel vs interrupt contract**
  - Decide and implement the product/API contract for agent cancel vs terminal interrupt so web and mobile do not need to guess whether "stop" means aborting the LLM loop, sending Ctrl+C to the terminal, or both.
- **Self-serve Bud install flow**
  - Implement the authenticated `+`-button install modal from [design/self-serve-bud-install-command-and-local-mode.md](./design/self-serve-bud-install-command-and-local-mode.md), including machine-wide vs local install commands, one-time install tokens, and daemon fallback to the QR/browser claim flow. (`install.sh` and the claim flow exist; the web surface does not.)
- **Terminal/session observability**
  - Expose per-session metrics (bytes in/out, holder restarts, ring truncations) via logs + `/metrics` to feed future dashboards.
  - Surface `last_activity_at` + idle TTLs to the UI so stale sessions are visible.

## Future / Long-Term

- [ ] **Google call admission with parallel tools and horizontal scaling.** Keep the current
  four concurrent calls per user in each Bud service process, across Calendar, Gmail and
  Drive together, as a sufficient local guard for now
  ([PR #185](https://github.com/magicloops/bud/pull/185)). It does not depend on tool calls
  being sequential, and excess calls return retryable `google_busy` without dispatch.
  `google_busy` is not only the admission signal: a connection row locked for two seconds
  and a 45-second wait on another instance's token refresh return it too.
  When adding parallel tool execution and agent routing/failover across instances, revisit
  scheduler backpressure, fairness across a user's conversations, and whether admission
  belongs to an agent owner or needs a shared per-user budget. WebSocket affinity alone
  does not guarantee all of a user's agents run in one process; N processes can admit 4N.
  Keep the database refresh lease for credential correctness separate from call admission
  and any provider rate limits. See the [concurrency plan](plan/google-connection-concurrency.md).

- **Bud-owned browser runtime before real browsing use cases**
  - Suppress unchanged viewer frames after control-lifecycle validation; keep liveness, capture credit, input freshness and lease renewal independent of image updates. See the [media efficiency roadmap](plan/bud-owned-browser/phases.md#media-efficiency-follow-up).
  - Phase 1 normal-agent control is implemented; [setup, validation and remaining release checks](plan/bud-owned-browser/phase-1-agent-browser.md). Add identity-safe orphan/profile scavenging after hard daemon termination; current cleanup covers explicit close and graceful shutdown.
  - Chrome for Testing is the accepted development runtime; see the [decision and validation evidence](plan/bud-owned-browser/phase-0-findings.md#accepted-development-runtime).
  - Before using real accounts or arbitrary sites, revisit browser distribution and security updates, persistent-profile credential protection, and real-site/authentication compatibility. Do not carry the disposable fixture's mock/basic credential settings into persistent profiles.
- **Revisit public web tool naming**
  - Assess whether our Firecrawl-backed custom `web_search` / `web_read` names cause model confusion with OpenAI's hosted Responses API `web_search`; this is a hypothesis, not an observed failure.
  - Compare the current names with `web.search` / `web.read`, provider-compatible underscore names, and Codex's `web.run` namespace approach. Verify period/namespace support across our provider adapters before choosing names.
  - Use [reference/WEB_SEARCH_ARCHITECTURE.md](./reference/WEB_SEARCH_ARCHITECTURE.md) as context. If renamed, cover tool registration, dispatch, transcript replay, prompts, and web/mobile labels together. No naming or behavior changes now.
- **Mobile logout + account switching**
  - Implement the Bud-owned hosted logout and explicit account-switch contract from [design/mobile-auth-logout-and-account-switch.md](./design/mobile-auth-logout-and-account-switch.md) so mobile sign-out clears the hosted auth session and a follow-up sign-in can reliably choose a different account.
- **First-class multi-viewer terminal**
  - Today: last-resize-wins with converge-once, and small viewports are
    geometry observers. A real policy (smallest-client-wins, or per-viewer
    virtual geometry with server-side reflow) is deliberately deferred —
    see the grid-sync design doc's non-goals.
- **Session transcripts & exports**
  - Persist transcripts (UTF-8/plain + ANSI-stripped) to blob storage and expose download/export endpoints.
- **GC & quotas**
  - Enforce idle TTL / hard TTL with cleanup jobs and soft quotas per tenant.
- **Monitoring & admin tooling**
  - Centralized metrics dashboards (sessions open, holder restarts, errors).
  - Admin API to list/force-close sessions and view logs.
