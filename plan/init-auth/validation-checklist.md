# Auth Validation Checklist

## Explicit notification preferences

- [x] Injected-viewer HTTP fixtures authenticate before `GET/PATCH
  /api/initiative/preferences`, derive owner from the viewer, ignore query-owner
  selection, reject body-owner fields and require trusted Origin for cookie writes.
  Anonymous requests return 401; stale edits return 409 and foreign entry IDs 404.
- [x] Isolated PostgreSQL fixtures prove owner-separated inventory and edits,
  restart persistence, exact source-message attribution, replay receipts and a
  20-entry bound. Hidden/deleted/foreign sources are omitted from inventory;
  revoked phone/history/rule authority removes them from applied context.
- [x] Only current direct human inputs with a live approved notification rule
  reach learning. Stale invocation leases, cancellation and authority loss cannot
  commit; simultaneous feedback merges and manual disable/edit/reset wins over
  inference already in flight. Reset/forget cannot be undone by input replay.
- [x] Real database dispatch checks cancel queued generated texts when applied
  feedback is edited, removed, reset or its source disappears. Standing rules,
  selected recipients/sources and the Google importance gate retain precedence.
- [x] Mounted web fixtures discard obsolete owner/read/write responses, including
  focus/pageshow during pending edits, without rendering the old feedback again.
- [ ] Two real cookie/mobile bearer accounts: inspect/edit/remove/reset/toggle,
  copied foreign entry IDs, sign-out and account switch during requests. Injected
  authentication and synthetic fixtures do not establish live account behavior.

The resource belongs to the authenticated personal-data owner in the existing
`data_owner_state` row. Viewer resolution precedes owner-filtered SQL; writes
serialize on that owner's policy lock. Learned source IDs and quotes come from
live owner-stamped human message/invocation rows, never model-selected identity.
There is no new table, recipient grant or stream. Disabling learning preserves
saved entries; source authorization remains required whenever they influence a
notification. Provider sends already begun cannot be recalled.

## Initiative and approved phone reminders

- [x] Isolated PostgreSQL activation checks require explicit acknowledgment,
  current Google account/service grants and an exact owned verified phone binding;
  sources stay absent while a rule is only a draft.
- [x] Source fixtures cover independent account/service/calendar state, lease
  exclusion, cursor/evidence atomic rollback, replay deduplication, silent grant
  resets, superseded evidence and revocation before commit.
- [x] Admission fixtures preserve owner-stamped internal unlisted chats, isolate
  ordinary schedules from phone reminders, reject personal-data tool scopes for
  notifications and force pending/active cancellation on pause.
- [x] Context/executor PostgreSQL fixtures exclude foreign, hidden, deleted,
  delegated and automated chats; source conversation visibility is rechecked
  before evaluation and queued delivery. Google revocation after enqueue cancels
  the text; stale lease, policy, destination and context cannot send.
- [x] Actual admission/worker regression keeps a human Text Bud question pending
  while two approved reminder occurrences complete in one owned internal chat;
  ordinary schedules remain blocked by that human reservation. Pointer/visibility
  loss rejects notification evaluation and queued provider delivery.
- [x] Delivery history uses the exact stored revision after phone relinking and
  rule changes. Foreign/deleted destinations return no chat link; foreign owners
  cannot read the history. Internal execution IDs remain separate from delivery.
- [ ] Real cookie/mobile bearer cross-account create/read/review/pause, account
  switching during selection and copied foreign Google/phone IDs return no data.
- [ ] Real selected Google accounts, Calendar ACL loss/restoration, model judgment
  and designated phone delivery after restart; synthetic tests do not establish
  live provider behavior or the quality of notification decisions.

Existing automation routes resolve the authenticated viewer before owner-filtered
SQL and retain human activation/decision stamps. New source/item rows inherit the
rule owner and tenant; composite foreign keys preserve lineage. The recipient
comes from the reviewed verified binding, never source text or model output.
Pause/revision/source loss fences queued work; already-started external sends
cannot be recalled. No new anonymous API or global browser inventory is added.

## Direct Google Calendar

- [x] Isolated PostgreSQL + injected-viewer HTTP fixtures: owner-filtered inventory,
  anonymous 401, foreign connection 404 and hostile Origin 403.
- [x] OAuth fixture: owner/session binding, single-use state, expiry, PKCE,
  fixed Google destinations, encrypted restart persistence and no cross-user tokens.
- [x] Concurrent use/disconnect fixture: completed disconnect removes credentials
  and cannot be undone by the earlier in-flight connection operation.
- [x] Agent fixtures: no legacy/automated/foreign dispatch; ownership loss withholds
  evidence; uncertain writes stop with unresolved action and no trailing calls.
- [x] Local signed-in Settings renders the configured Google Calendar card and
  Connect button; anonymous inventory requests return 401 through Vite.
- [x] Chat-connect injected-route/isolated-DB fixtures reject foreign/deleted return
  threads and hostile Origin, bind encrypted return context to validated state,
  consume it once and reauthorize callback destinations. Arbitrary URLs are rejected.
- [x] Mounted chat fixtures fence owner/thread/unmount races, require explicit
  click for OAuth, and verify connection from inventory rather than URL status.
- [x] User confirmed real Calendar listing with a different email from Bud login.
- [ ] Real disconnected-account chat consent/denial/return, including two signed-in
  accounts and thread deletion during consent; fixture auth does not prove this gate.
- [ ] Real Google two-account consent, refresh/restart, revocation and account switch.
- [ ] Real Calendar read/create/edit/delete against test data, including service
  restart, consent denial and revoked Google permission.

Connections belong to the authenticated user, independent of device/thread.
Routes resolve requireViewer before SQL; agent calls derive owner from the human
invocation and recheck matching live thread/Bud ownership. Rows stamp owner and
nullable tenant. OAuth tokens never enter browser inventory or model evidence.

## Gmail and Drive incremental access

- [x] Isolated PostgreSQL/Google fixtures: service grants checked independently,
  existing Calendar retained during canceled/partial consent, different Google
  subject rejected, existing refresh token reused only for the verified same account.
- [x] Owned connection/return-thread and Origin checks apply to Gmail/Drive starts;
  unsupported service names and foreign connections cannot dispatch.
- [x] Gmail MIME rejects header/sender injection; Drive inputs cannot select an
  arbitrary account, HTTP host or local path. No automatic mutation retry.
- [x] Mounted web tests: all three cards remain outside Worked; Calendar-only
  access cannot mark Gmail/Drive connected; owner/thread/service changes and
  unmount fence obsolete requests/navigation. Account-wide disconnect is explicit.
- [ ] Real two-account Gmail/Drive consent, refresh, revocation and chat return.
- [ ] Real test-mail draft/send/reply/labels/trash and test-file upload/read/edit/
  move/trash/restore. Hosted enablement and public OAuth verification remain pending.

No new tables/routes: ownership and stamps remain those of google_connection and
the human invocation/thread. Readable mail/file evidence enters the normal owned
transcript and selected model; credentials remain service-only. See
[setup and limits](../../docs/google-services.md).

## Google task consent and service revocation

- [ ] Two-account cookie/bearer checks: inventory exposes only the viewer's effective
  service grants; per-service revoke returns anonymous 401 and foreign-connection
  404, with missing/hostile cookie Origin rejected before mutation.
- [ ] Task cards request exactly read-only or read/write access, bind the owned
  return thread, and discard late responses on account/thread changes.
- [ ] Canceled/partial upgrades retain existing service access; read-only consent
  cannot authorize a mutation, and OAuth callbacks never dispatch the task.
- [ ] Revoke one service and verify its tool calls fail before Google dispatch,
  including in-flight consent/refresh races, while other services remain usable.
- [ ] Explicit reconnect restores only the selected service/access; account-wide
  disconnect still removes all credentials. Verify no tokens enter inventory,
  chat cards, transcript or provider evidence.

Connections belong to the authenticated user. New revoke writes resolve the viewer
before owner-filtered SQL and serialize with credential changes; no client-supplied
owner is trusted. Existing connection owner/tenant stamps remain unchanged. Agent
calls recheck the live thread/Bud owner and effective grant before dispatch.

## Production browser capture/takeover reliability — October 13

- [x] Local media fences retire idle sockets even with silent peers and coalesced
  takeover/return; passive agent epochs do not invalidate media. In-flight capture
  drains and loses delivery authority on disconnect without poisoning command CDP.
- [x] Shared desktop/mobile viewer tests reject late old-socket callbacks, restore
  passive viewing on failed acquire and release the exact override on real private loss.
- [x] Existing service control/relay fixtures retain owner resolution, idle auth
  revocation and post-fence delivery withholding; no authorization bypass was added.
- [ ] Two real accounts on Render: foreign cookie/scoped-mobile media remains 404;
  logout/unclaim/visit expiry during capture or takeover clears private pixels.
- [ ] Two owned workspaces and competing web/phone viewers: pending focus cleanup
  cannot affect another target or a replacement source; capture cannot grant control.
- [ ] Passive timeout repair on Render: only the owned minimized window containing
  its idle tab may be restored/re-minimized. Revocation during restoration permits
  parking only, with no new capture delivery or input; normal/foreign windows remain unchanged.

Existing Bud/thread/workspace ownership and authenticated viewer/override resolution
remain authoritative. No new routes, rows, grants, owner stamps or schema changes.
See [the implementation plan](../browser-streaming/production-capture-and-takeover-reliability.md).

## Backend mobile performance

- [x] Atomic creation PostgreSQL fixtures: foreign Bud rejected before preparation,
  owner/key isolation, matching thread/message/invocation owner and tenant stamps,
  retry reauthorization and retained key after soft/physical deletion.
- [ ] Real two-account cookie/bearer combined-create, lost-response retry and
  account switch; foreign results must return 404 without a new admission.
- [ ] Real invocation stream attachment/replay and idle ownership/auth revocation
  with the new committed lifecycle events; no worker, lease or fence exposure.

Creation resolves the authenticated viewer and owned Bud before the transaction,
then repeats SQL ownership checks. The new receipt inherits owner/tenant. Streams
retain existing thread authorization before attach. Agent-stream periodic
reauthorization is not implemented by this change; revocation policy remains the
separate R7 design, and live revocation validation above is still pending.

Companion checklist for [implementation-spec.md](./implementation-spec.md).

Use this as the running manual verification list while auth, device claim, ownership enforcement, and settings hardening land across Phases 2-5.
Keep it current as we verify behavior locally and as Phase 4/5 work changes the expected surface.

## Status Legend

- `[ ]` not yet run
- `[x]` verified
- `[-]` deferred until a later phase

## Verified So Far

- [x] Device reauth: delete only the local Bud secret, keep `installation_id`, reclaim, and confirm the same `bud_id` comes back.

## Foundational Checks

### Web Auth

- [ ] Anonymous `/` redirects to `/login`.
- [ ] Google OAuth sign-in succeeds.
- [x] Logout succeeds and returns the browser to an unauthenticated state.
- [ ] `GET /api/me` returns `401` while logged out.
- [ ] `GET /api/me` returns the expected normalized current-user payload after login.

### GitHub + Auto-Link

- [ ] GitHub OAuth sign-in succeeds.
- [ ] Same-email auto-link works when signing in with the second provider using the same verified email.
  Success condition: the second provider lands in the same Bud account rather than creating a new user.

### Device Claim

- [ ] Fresh Bud claim works from a local machine using the printed link.
- [ ] Fresh Bud claim works by scanning the QR code from a phone.
- [ ] The browser claim flow never displays the long-lived `device_secret`.
- [ ] The browser claim flow never exposes the long-lived `device_secret` in claim-page API responses.

### Device Install Claims

- [ ] Authenticated `POST /api/device-install-claims` returns a complete service-generated install command.
- [ ] Unauthenticated `POST /api/device-install-claims` returns `401`.
- [ ] Signed-in users cannot read another user's install claim (`404`).
- [ ] Expired install claim identifiers cannot redeem.
- [ ] Already redeemed install claim identifiers cannot redeem twice.
- [ ] Successful install claim redemption stamps `bud.created_by_user_id` from the issuing user.
- [ ] Browser install-claim responses never expose the long-lived `device_secret`.

### Local Ownership Sanity

- [ ] Existing backfilled Buds still appear for local user `dbjb0l3yvGQzdmlFcadq9o7G9efaTcOe`.
- [ ] Existing backfilled threads/messages/runs still appear correctly for that same user.
- [ ] Newly claimed Buds are created with the expected owner user id in the database.

## Run Now After Phase 4 Lands

### List And Read Scoping

- [ ] `GET /api/buds` returns only the signed-in user’s Buds.
- [ ] `PATCH /api/buds/:budId` (display name / accent color) returns `404` for another user’s Bud and `401` when logged out.
- [ ] `GET /api/threads/:threadId/model-context` returns `404` for another user’s thread and `401` when logged out, and never loads the conversation first.
- [ ] `GET /api/threads` returns only the signed-in user’s threads.
- [ ] Direct navigation to another user’s `/$budId/$threadId` fails cleanly.
- [ ] Resource-scoped unauthorized access returns `404` rather than leaking existence.

### Write And Stream Authorization

- [ ] A second user cannot post messages to another user’s thread.
- [ ] A second user cannot attach to another user’s terminal SSE stream.
- [ ] A second user cannot send terminal input, interrupt, or resize requests to another user’s thread.
- [ ] A second user gets `404` on `GET`/`POST /api/threads/:thread_id/terminals` and on every `/terminals/:session_id/…` route of another user's thread, and the stream route returns before attaching any listener.
- [ ] A signed-in user cannot reach another thread's terminal by putting its session id under a thread they own: every per-terminal route (`ensure`, `snapshot`, `stream`, `input`, `interrupt`, `resize`, `history`, `DELETE`) returns `404 no_terminal_session`.
- [ ] `POST /api/threads/:threadId/terminals/:sessionId/restart` (restart a lost terminal): a second user gets `404` for another user's thread, a session id from another thread gets `404 no_terminal_session`, and signed out gets `401`. A terminal that is not lost is refused (`409 not_lost`), so the route cannot start a second shell.
- [ ] Opening a terminal (`POST /terminals`, agent `terminal_open`, first use) stamps `created_by_user_id` from the owning thread.
- [ ] A second user cannot create file-viewer sessions through another user’s thread.
- [ ] A second user cannot read, fetch, or revoke another user’s file sessions.
- [ ] A second user cannot see another user’s run history.

### Ownership Stamping

- [ ] New thread rows have the correct `created_by_user_id`.
- [ ] New message rows have the correct `created_by_user_id`.
- [ ] New run rows have the correct `created_by_user_id`.
- [ ] New terminal session rows have the correct `created_by_user_id`.
- [ ] New terminal input log rows record the acting human `user_id`.
- [ ] New file viewer `file_session` rows have the correct `created_by_user_id`.

### Second-User Verification Pass

- [ ] Create a second real user and confirm they cannot see the first user’s Buds, threads, runs, sessions, or messages.
- [ ] Confirm the original local dev user still sees all preserved backfilled prototype fixtures.
- [ ] Confirm a newly claimed Bud for user A does not appear for user B.
- [ ] Confirm raw copied URLs from user A do not load for user B.

## Run After Phase 5 Or Before Launch

### Settings And Linked Accounts

- [x] `/settings` renders successfully for an authenticated user.
- [-] Settings shows linked-account state for GitHub and Google.
- [x] Username editing works and persists.
- [-] Avatar rendering uses provider image when available.
- [-] Avatar rendering falls back to generated initials when no provider image exists.
- [x] Explicit provider linking from settings works when same-email auto-linking does not apply.

### Session And Expiry Behavior

- [x] Expired browser sessions redirect cleanly back to `/login`.
- [x] Terminal and agent reconnect loops stop after auth expiry instead of spinning forever.
- [-] Login resumes back to the intended route after reauthentication.

## Latest Manual Passes

- [x] 2026-03-16: `/settings` username save verified locally.
- [x] 2026-03-16: explicit GitHub/Google provider linking from `/settings` verified locally.
- [x] 2026-03-16: browser sign-out flow verified locally.
- [x] 2026-03-16: active-thread session-expiry redirect verified locally, including SSE reconnect-loop shutdown.

## Notes

- Keep this checklist up to date as items are verified or deferred.
- Reuse the same preserved local data set for Phase 4/5 multi-user verification where practical.
- If behavior changes materially, update this checklist and the relevant phase plan docs together.

## Personal-data ingestion foundation

- [ ] `POST /v1/events/batches` rejects unauthenticated/invalid bearer requests before parsing or persistence; a supplied invalid bearer cannot fall back to another account cookie.
- [ ] Envelope actor/installation/epoch mismatches cannot write another account's data. All accepted installation/epoch/event/job rows inherit the authenticated owner.
- [ ] `GET /api/data/status` filters sources and processing counts by owner in SQL and requires authentication.
- [ ] Two users sharing a physical installation ID receive separate data partitions; duplicate event IDs cannot cross owner boundaries.
- [ ] Revoked installation/collection epochs cannot be revived by upload retry.

## Personal-data contact queries

- [x] PostgreSQL tests verify contact list SQL ownership and foreign contact/detail/history exclusion (`404`).
- [x] Contact pagination cursors are bound to owner and filter, preventing reuse across owner contexts.
- [ ] Real OAuth/cookie requests to `/api/data/contacts`, `/api/data/contacts/:id` and `/api/data/contacts/:id/history` return `401` anonymously and only owner data after login.
- [ ] Contact source/scan status is consistent between mobile and web after incomplete/reversed uploads.

Resource ownership is the authenticated personal-data user, independent of Bud/thread. Route authentication runs before queries; worker records inherit raw-event ownership through composite FKs. Agent/app access will require separate grants and is not exposed by these first-party routes.

## Location and agent permission state

- [x] Fastify/PostgreSQL fixtures verify anonymous location/grant reads and grant writes return 401, foreign location lists are empty and foreign contact context returns 404.
- [x] Grant updates stamp the authenticated owner/updater, ignore client-selected owner fields, reject stale versions, and default to no scopes for other owners.
- [x] Location cursors bind owner/time window and unsupported-job recovery cannot cross an explicit owner filter.
- [ ] Real OAuth mobile/web permission editing, conflict/reload, sign-out and location-map presentation.
- [ ] Agent tools enforce current scopes/history bounds and revoked grants before reading.

## Durable invocation admission (disabled pending cutover)

- [x] PostgreSQL fixtures verify atomic input/invocation owner stamps, foreign-thread admission rejection, foreign invocation list/turn lookup exclusion, and owner-only question recovery.
- [x] Route fixture verifies authenticated owner is passed to admission and no detached start or question supersession occurs.
- [x] PostgreSQL AgentService fixture verifies an accepted durable answer retry returns the original invocation instead of starting a fallback turn.
- [ ] Real OAuth/cookie requests verify anonymous/foreign-owner admission, invocation state, pending-question reads and cancellation before server enablement.
- [ ] Both clients recover the same invocation/question after service restart and record the authenticated cancellation actor.

- [x] Durable invocation abandonment: route authenticates and authorizes thread before mutation; repository repeats thread/Bud/invocation owner checks and stamps owner on audit/cancellation. Fixtures verify 401 unauthenticated, 404 foreign thread/invocation, 400 absent acknowledgement, 409 stale/non-review state, and concurrent idempotency. Real cross-account UI validation remains pending.

## Automation management reads

- [x] Fastify fixtures reject anonymous list/detail/delivery reads before repository calls and pass only the authenticated viewer as owner.
- [x] PostgreSQL fixtures verify owner-filtered lists, foreign detail/history 404, and rejection of cross-owner history cursors.
- [ ] Real mobile/web authentication verifies the same rule revisions and delivery histories across account switches.

Automation rows belong to their creating personal-data user. Authentication precedes queries; list/detail/revision/delivery SQL includes owner predicates. These read routes stamp no rows.

- [x] Automation draft/create/pause Fastify + PostgreSQL fixtures verify anonymous 401, foreign edit/pause 404, strict owner-field rejection, owner/updater stamps, create dedupe, and stale-version 409.
- [ ] Real authenticated mobile/web draft-edit and pause parity, including sign-out during a pending mutation.

- [x] PostgreSQL fixtures verify owner-only contact-source inventory and correct delivery-to-owned-conversation linkage.
- [ ] Web `/automations` account-switch/unmount handling, save retries/conflicts, pause controls and conversation links verified in browser.

The web editor uses the root authenticated viewer gate, remounts by owner, and calls existing owner-scoped APIs. All writes retain server owner/updater stamping; source and invocation additions are read-only owner-filtered projections.

- [x] Activation route fixtures verify anonymous 401, foreign rule 404, missing acknowledgement 400, stale grant/rule 409, successful immutable activation and disabled server capability 503.
- [ ] Mobile/web activation consent and delivery conversation navigation verified with real authenticated accounts.

- [x] Bootstrap Fastify/PostgreSQL fixtures verify anonymous reads/combined writes return 401, foreign receipt/member/combined access returns 404, injected owner fields return 400, and disabled capture/combined activation return 503. Snapshot reads filter owner in SQL; member cursors bind owner/rule/request.
- [ ] Real mobile/web bootstrap consent, retry, progress and cancellation across account switches.

- [x] Bootstrap cancellation Fastify/PostgreSQL fixtures verify anonymous 401, foreign request 404, queued-group cancellation and running cancellation owner stamp/reservation retention. Bootstrap dispatch and query ceilings reject foreign invocation owners, altered models, canceled requests and revoked grants.

- [x] Bootstrap progress Fastify/PostgreSQL fixtures verify anonymous 401, foreign request 404, bounded group pagination and owner-scoped invocation/thread linkage. Running cancellation remains unsettled until acknowledgement. Rule-pause fixtures verify queued cancellation preserves started bootstrap work and active cancellation records its request.

- [x] Bootstrap preview/list PostgreSQL and Fastify fixtures verify authenticated owner scoping, foreign 404/anonymous 401, bounded pagination, stale grant rejection, no preview writes and draft preview without activation.

- [ ] Web existing-contact preview/approval, immutable capture retries, history/progress, cancellation and sign-out during requests verified in browser. UI uses the authenticated owner-remounted automation editor and existing owner-scoped APIs; browser runtime initialization is currently unavailable.

## App data permission and query routes

- [x] Fastify fixtures verify anonymous human routes return 401, query keys cannot approve/revoke, explicit invalid bearer cannot fall back to a cookie, and owned disabled approval returns 503 only after ownership lookup.
- [x] PostgreSQL/Fastify fixtures verify foreign request 404, owner-filtered inventory/cursors, atomic decision/key owner stamps, installation proof, installed-only query auth, scope/argument rejection and immediate revoke denial.
- [x] SQL fixtures verify restricted contact fields affect both matching and projection; app/location cursors cannot cross key/policy contexts. Adapter fixtures withhold data after mid-read revocation and round coarse coordinates.
- [x] Route fixtures verify proof/body separation, no-store and omission of credential/signature/error contents from normal logs/responses. Full provider/transcript/generated-asset inspection remains pending.
- [ ] Real mobile OAuth and browser cookie approvals, opposite-client decision/revoke, navigation/account-switch handling and generated backend setup are verified together.

Human permission resources belong to the authenticated viewer; repository SQL
filters and stamps owner/decision/revocation actor. App-query identity is resolved
only from its installed verification-hash credential. Signed setup proves the
specific recipient and operation; it confers no human permission or query access.

- [x] Pending app-request snapshot: route fixtures verify authorization before reads; PostgreSQL verifies owner/thread/action matching, fresh-repository recovery, stable client identity and removal after decision/cancel.
- [ ] Web app inventory approval/decline/revoke, cross-client refresh, unchanged retry bodies and account switching verified with real authentication in the browser.

## Automation proposal reviews

- [x] PostgreSQL fixtures verify frozen proposal owner/context/action bindings, owner-filtered inventory/cursors, foreign detail/decision exclusion, human actor stamping and atomic activation/decision rollback.
- [x] Fastify fixtures verify anonymous/app-key rejection, owned lookup before approval gating, strict decision bodies, no-store responses and mounted proposal inventory precedence over rule detail.
- [x] Isolated PostgreSQL continuation fixtures verify owner/thread/action-bound pending recovery and no reclaim after cancellation; approved/declined/stale/expired results restore once to the original invocation.
- [ ] Real browser cookie/mobile bearer tests verify explicit bearer precedence, opposite-client approval and account switching during pending decisions.

Proposals belong to the authenticated personal-data user. Human routes resolve
the viewer before repository access; owner SQL and composite keys bind the review
to its rule and originating invocation. New proposals inherit the invocation's
owner/tenant; accepted decisions stamp the authenticated owner. App query keys
cannot supply human identity. Approval and the advertised proposal capability
remain off until the explicit composition setting is enabled.
# Existing-contact automation review boundary

- [x] Injected route fixtures verify human owner forwarding, anonymous/app-query-key rejection, foreign-resource 404 before approval gating, no-store and bounded decisions.
- [x] Mounted fixtures verify separate inventory paths, capability/approval agreement and decline/cancel availability while approval is disabled.
- [x] PostgreSQL repository/storage fixtures verify owner-bound invocation/action/member/receipt associations and rejection of automated-origin requests.
- [ ] Validate actual cookie/mobile bearer identities across two accounts, including opposite-client decisions and account switching. Injected authentication does not prove this live gate.
# Existing-contact thread recovery

- [x] Route fixture verifies no bootstrap proposal reads before authentication and thread ownership, stable public recovery with an empty runtime snapshot, and removal after resolution.
- [ ] Verify recovery in two real signed-in clients: owner sees the saved review; a different account cannot read the thread or review.

## Automation deletion

- [x] Injected Fastify auth and isolated PostgreSQL tests verify anonymous/app-key 401, foreign owner 404, strict expected version, stale 409, no-store, owner-stamped cancellation, retained owner-only history and atomic retries.
- [ ] Real cookie/mobile bearer cross-account deletion and sign-out/navigation during pending deletion; confirmation cancel leaves the rule unchanged.


## Context filters and inline decisions (phases 15–16)

- [x] Injected route tests resolve the viewer before list dispatch and reject injected owner query parameters; pass only validated context filters.
- [x] PostgreSQL tests reject another user's Bud/thread and filter by the immutable active target despite draft changes.
- [x] Web/native recovery fixtures preserve canonical request identity, suppress stale pending state and keep approval rows outside collapsed work.
- [ ] Real two-account browser/mobile checks: inline Allow/Enable/Deny, opposite-client resolution, interrupted submission, details dismissal and account switching.
- [ ] Browser navigation to `/data/contacts`, exact request links and filtered Automations retains only the authenticated owner's state.

Context reads stamp no rows. Inline decisions reuse existing owner-authorized,
versioned human endpoints and their existing decision/cancellation actors.

## Thread-scoped automation authoring
- [x] Local PostgreSQL: default/null thread listing excludes other threads and
  foreign-owner rows, even when a foreign row claims the same destination.
- [x] Explicit all listing still filters owner; foreign invocation context fails.
- [x] Proposal detail/decision owner rejection remains covered with added review
  metadata; title lookup filters owner, Bud and nondeleted destination.
- [ ] Live two-account review: another user's proposal/title remains inaccessible.

## Contact trigger evidence
- [x] Exact revision lookup rejects foreign owners and mismatched contact IDs.
- [x] Exact revision fields and history are filtered by server-owned permission.
- [x] First start rejects revoked Contacts permission before publishing evidence.
- [x] Query-time permission changes withhold contacts_get results.
- [ ] Live two-account validation: trigger evidence and resulting transcript are
  visible only to the owning user; data revocation prevents subsequent starts.

### Proxy hostname resolution

- [ ] Verify `/api/proxied-sites/resolve?endpoint_host=...` returns 401 without auth, 404 for another owner's or missing site, and metadata only for the owner (including another owned Bud).
- [ ] Open historical proxy links on web/mobile without changing the current thread attachment; grant ownership and disabled/expired enforcement remain intact.

## Automation model inheritance

- [x] Local PostgreSQL: model source reads filter owner and Bud; foreign destinations fail and deleted new-thread origins use only the service default.
- [x] Agent creation binds origin to the fenced human invocation; tool arguments cannot invent origin, and updates retain authoring provenance.
- [x] Bootstrap admission follows the origin's latest model; later source changes do not alter its snapshot or bypass dispatch permissions.
- [ ] Live two-account web/mobile check: model warnings/review details/history expose only owned source and invocation data; changing an automation target cannot access another user's thread.

Existing owner/tenant stamping and authenticated viewer resolution are unchanged.
Model projection reads add no grant or new management authority.

## Bud-owned browser — experimental phase 0

- [x] Local PostgreSQL temporary-table fixture exercises the actual executor
  ownership SQL, including Bud mismatch/unclaim, soft deletion and withholding
  a result when deletion happens during dispatch. This tests SQL authority only, not cookie/bearer resolution.

- [x] Fixture authority rejects other owners and forged fields before relay work;
  exact Origin and one-use host tickets are covered by relay tests.
- [x] Agent executor fixture rejects wrong owner before dispatch and withholds
  observations after authority changes or cancellation; transcript writes inherit
  the invocation owner.
- [x] Real Chrome/Rust/relay fixture fences agent observations during private
  takeover and returns fresh evidence only after explicit viewer return. Fake
  private input is absent from model requests.
- [ ] Repeat owner/other-owner checks using real cookie/bearer sessions and real
  thread/Bud rows, including revocation during an in-flight read or viewer return.
- [ ] Before product enablement: durable handoff/worker cancellation and stale
  fence rejection, profile ownership, device unclaim, account switching and
  first-party web/mobile recovery. Fixture persistence does not validate these.

Browser authority derives from the invocation owner and matching thread/Bud SQL
ownership, never model arguments. Viewer authority uses the existing authenticated
relay route before control; no new database rows are added in phase 0. See
[findings](../bud-owned-browser/phase-0-findings.md).

## Bud-owned browser — Phase 1 runtime

- [x] Real normal authenticated HTTP chat reaches the actual owner-bound daemon
  through the production broker and persists owner-stamped tool results.
- [x] Local PostgreSQL tests reject foreign owner/Bud, stale invocation fence,
  deleted thread and unclaimed Bud; late evidence is withheld after scope loss.
- [x] Repository test verifies owner/tenant stamps, single active thread session,
  durable no-replay receipt, service identity recovery and deletion close intent.
- [x] WS/gRPC codec and transport tests reject stale tracker/generation results;
  live Chrome manager tests reject foreign scope, stale references and duplicates.
- [ ] Live two-account OAuth/device-unclaim race against the running browser.
- [-] Viewer grants, browser inventory routes and handoff UI: Phase 2/3.

No browser-specific viewer route was introduced. Acting identity comes from the
admitted invocation; ownership is checked before dispatch and before page evidence
is returned. Internal cleanup is privileged lifecycle work, never a global read API.

## Bud-owned browser — Phase 2 private handoff

- [x] Isolated PostgreSQL checks: foreign owner inventory/get/close excluded;
  handoff/continuation records inherit matching owner, thread, Bud and invocation.
- [x] Local anonymous browser-session GET returns 401 before reading content.
- [x] Controller fixture rejects foreign owner, second controller and stale Return;
  unknown return acknowledgement and release leave the invocation paused.
- [x] Daemon authority fixtures reject stale/foreign controller and old-epoch agent
  evidence; private state remains hidden after media loss/lease expiry.
- [x] Real loopback media sockets reject ticket replay and stop sending frames
  after auth revocation; a slow viewer cannot accumulate frames or block another.
- [x] Canonical continuation fixtures restore one original invocation/turn across
  OpenAI/Anthropic/ds4 ledger shapes; cancellation wins over explicit return.
- [ ] Real cookie-authenticated owner/foreign-owner GET/list/control/input/media
  and Origin-denied writes/upgrades, including guessed/copied session IDs.
- [ ] Real sign-out, account switch, unclaim, thread deletion and service restart
  revoke connected media/input; private content remains unavailable to other tabs.
- [ ] Actual agent → viewer → private login → Return with no credential-bearing
  input, frames or URLs in transcript, provider ledger, app/access logs.

New routes resolve the live Better Auth browser session before owner-scoped SQL
and upgrade; private control additionally binds auth session plus viewer UUID.
Browser/handoff rows carry owner and nullable tenant; explicit return stamps the
acting user. Tickets are memory-only and never URL parameters. See
[implementation evidence](../../debug/bud-browser-phase-2.md).

## Bud-owned browser — Phase 3a pane and viewport

- [x] Controller fixture rejects foreign owner and other viewer before viewport
  dispatch; missing capability dispatches nothing; resize preserves epoch/revision.
- [x] Codec tests carry resize over both WS/gRPC encodings; absent capability
  remains false and upgraded carrier advertises fitting.
- [x] Mounted pane test suppresses initial-history/duplicate handoff reveals and
  drops late responses from a previous thread visit.
- [x] Live localhost HTTPS viewport POST without authentication returns 401.
- [ ] Real cookie requests to POST `/api/browser/sessions/:id/viewport`: foreign 404 (including while owner is busy), untrusted Origin 403, malformed
  size 400; second viewer cannot resize or receive private frames.
- [ ] Sign-out/thread switch/dismiss during resize clears media and input; no
  late acknowledgement reopens the pane or returns the agent's authority.

Resize reuses the owned browser resource and existing controller identity, with
owner lookup before occupancy and again inside the mutation. No rows are created;
existing session sequence updates remain owner-authorized. No global read added.


## Agent-owned browser fitting

- [x] Controller fixtures reject foreign owners and non-elected viewers before
  passive fit dispatch; private state cannot use passive authority.
- [x] Live media fixtures bind sizing to owner/generation/epoch and the first
  connected viewer, transferring eligibility after disconnect.
- [ ] Real cookie/Origin checks for passive viewport fitting, including sign-out
  during fit and two viewers with different sizes. Existing 401/404 rules apply.


- [ ] Browser runtime_status is returned only after existing session/thread/Bud
  owner checks; anonymous/foreign session reads remain 401/404. Confirmed restart
  clears stale private UI; missing session never reveals another owner's state.

### Browser viewer recovery

- [ ] Recovery POST still requires a live cookie session, allowed Origin and owned
  browser/thread/Bud before ticket validation or dispatch; foreign IDs return 404.
- [ ] Another viewer UUID or login session cannot use a captured recovery proof.
- [ ] Expiry, signature tampering, daemon boot/generation change, explicit release,
  return and takeover invalidate proofs; no private pixels reach other viewers.
- [ ] Same mounted viewer recovers through service restart without resuming agent
  work or replaying input; duplicate recovery does not duplicate transitions.
- [ ] Tickets do not appear in URLs, logs, transcripts or agent tool payloads.


### Browser agent screenshots (Phase 3d)

- [x] Upload fixture rejects consumed/disposed tickets, disconnected carriers,
  revoked evidence, wrong target, malformed image and oversized request bodies.
- [x] Immutable artifact lookup binds owner/thread/tool call; provider hydration
  performs fresh owner authorization and does not hydrate for text-only models.
- [ ] Real cookie and mobile bearer GET: anonymous 401, other owner/deleted
  thread/Bud 404, sign-out/account switch during image fetch, no-store response.
- [ ] Live takeover during capture/upload prevents late evidence reaching the
  model; no image or upload ticket in SSE, transcript or operational logs.

Artifacts stamp owner, thread, Bud, call, session/generation/epoch and document
from the service-authorized request. No database table or global viewer read.


- [ ] Phase 3e manual: anonymous wait state/cancel returns 401; foreign thread or
  invocation returns 404; two owner waits recover without leaking browser content;
  only the controlling viewer can return, and stopping an old wait preserves chat.


## Operation-driven browser media (Phase 3h)

- [x] Loopback relay fixtures revoke idle viewers when authentication or owner
  authority fails, without requiring another screenshot. Missing frame ACK times
  out even while native pongs continue. Live sizing authority survives idle periods.
- [x] New/slow viewers share bounded capture credit; refresh during delivery is
  retained. Native liveness grants neither frame credit nor private control.
- [x] Canvas regression clears retained pixels on revocation; real Chrome tests
  fence disconnected capture and keep private renewal independent.
- [ ] Real two-account sign-out/unclaim/thread deletion while agent viewer is idle;
  other owner cannot attach or retain pixels. Existing resource ownership applies.
- [ ] Takeover while agent capture is in flight, return, service reconnect and
  multiple real viewers: no private content reaches a passive/previous viewer.

No routes or rows are added. Existing browser-session/thread/Bud owner resolution
and authenticated viewer binding govern attachment, idle checks and delivery.

## Service-owned turn timing

- [x] Isolated PostgreSQL timing lookup excludes foreign owners and wrong threads,
  deduplicates page turn IDs and exposes no open interval/worker credentials.
- [ ] Real cookie/bearer checks: anonymous messages/state/SSE return 401; another
  owner's thread returns 404 before timing lookup or stream attachment/replay.
- [ ] Account switch clears loaded timing, including an in-flight latest refresh.

No new resource or owner stamping. Existing authorized thread APIs carry timing;
page lookup additionally filters invocation owner and thread in SQL.

## Agent viewer continuity (Phase 3j)

- [x] Relay fixtures preserve the same passive group across agent epochs and retain
  owner-bound first-viewer sizing; private media remains epoch/controller-bound.
- [x] An authorization result arriving after a control fence delivers no frame.
- [x] Daemon authority fixtures reject a pre-takeover attachment even after return;
  stale agent commands and private controller checks retain exact authority.
- [ ] Real two-account takeover during capture, sign-out/unclaim/thread deletion,
  return and reconnect: no private pixels reach a passive or previous viewer.
- [ ] Real agent follow-up turns preserve media connection IDs; private takeover
  and return replace those connections and clear old pixels.

No resource or row-stamping changes. Existing authenticated browser-session,
thread and Bud ownership gates protect metadata, attachment, idle checks and delivery.

## Shared persistent browser (Phase 3k)

- [x] PostgreSQL fixtures reject foreign resource ownership/workspace links,
  serialize concurrent resource creation and validate exact lifecycle receipts.
- [x] Bud owner and same-owner device-secret change retires the old resource;
  its profile identity cannot be reused by a subsequent claim.
- [x] Live disposable Chrome tests block cross-workspace targets/observations and
  passive media during global private control; stop/reset retain or clear privacy
  as specified. Existing media tests fence delayed delivery by resource identity.
- [ ] Real cookie sessions: GET `/api/buds/:bud_id/browser` and POST lifecycle
  return 401 anonymously, 404 for another owner's Bud, and reject untrusted Origin
  before writes. Reset without confirmation and stale revision cannot dispatch.
- [ ] Two real signed-in threads: private takeover fences both agents/viewers;
  return wakes only eligible waits, while chat/terminal continue.
- [ ] Offline Stop/Reset stays pending until the matching daemon acknowledges;
  account switch, unclaim and viewer loss cannot restore old private content.

Resources inherit Bud owner/tenant; workspaces inherit matching thread/Bud owner.
Lifecycle requests stamp `requested_by_user_id` from the authenticated viewer.
All new routes resolve live cookie auth and owned Bud before resource SQL or I/O.
Native secure-store and real-account restart acceptance is tracked in Phase 3k.

## Automatic browser recovery (supersedes explicit Phase 3l recovery)

- [x] Controller fixtures reject foreign owners before joining an ensure; concurrent
  owner requests share one attempt. Unknown acknowledgements preserve privacy.
- [x] PostgreSQL fixtures validate resource/workspace revision, generation and owner
  before atomic readiness/authority release; stale completion and cancellation win.
- [x] Disposable Chrome tests keep live private authority, freeze public URL writes,
  fence stale actions after replacement, and preserve workspace target ownership.
- [ ] Real cookie/scoped-mobile POST `/api/browser/sessions/:id/ensure`: anonymous
  401, foreign workspace or mismatched visit/viewer 404, bad Origin 403, strict body.
- [ ] Real visible/hidden iPhone lifecycle: only visible ensure launches/restores;
  account switch, revoke, delete or close during ensure cannot deliver old content.
- [ ] Two real users and threads: restart restores only last shared URLs, never
  private navigation; interrupted handoff is not presented as successful human work.

Ensure owns no new rows: resource ownership derives from Bud and workspace from
thread; authenticated viewer/scoped visit precedes all reads and writes. Runtime
replacement resolves handoffs with no fabricated human-return actor. Saved URLs
stay daemon-local. Inventory remains read-only and owner-filtered.

## Browser native windows — Phase 3m

- [x] Coordinator tests: foreign owner cannot acquire/reveal; stale revision,
  unsupported capability and another viewer reject before dispatch.
- [x] Daemon fixture: wrong private controller/workspace and authority revoked
  during the page-lock wait reject native reveal.
- [x] Show first pauses/acquires globally; hide preserves private control; failed
  hide never resumes browser waits and preserves the renewable controller.
- [ ] Signed-in two-user HTTP check: control POST retains cookie/Origin validation,
  foreign workspace 404, and only owned target IDs can be revealed.
- [ ] Host acceptance: lifecycle/delete/reconnect while native Show is pending;
  manually closed/fullscreen windows and native dialogs. No personal Chrome is
  targeted. Window visibility never authorizes page reads or resumes an agent.


## Browser launch color — Phase 3n

- [x] Isolated PostgreSQL admission rejects foreign owners/Buds before color
  dispatch; another owner's palette choice cannot affect the NULL fallback.
- [x] Private recovery resolves changed Bud color after owned session admission;
  ordinary observe/acquire omit color. No new viewer route or owner-stamped row.
- [x] Strict daemon schema accepts color only as service envelope metadata, not
  an open action argument; profile identity/ownership locks are unchanged.
- [ ] Real two-account Bud settings and next-launch visual acceptance, including
  reclaim/reset and installed-theme precedence. Existing settings auth applies.

## Phase 3p: empty browser workspace recovery

- [x] Isolated repository/continuation tests preserve invocation ownership, private
  parking and stale-generation rejection across fresh restart open.
- [x] Media tests recheck delivery authority for empty markers; revoked viewers
  receive no empty state or old image. Real-Chrome fixtures retain target isolation.
- [ ] Repeat with two authenticated users: a foreign workspace status/control/media
  request remains 404 and cannot create/restore pages or release private authority.
- [ ] Actual owner flow: close last tab, reopen through agent, restart, recover empty
  private workspace and return; check old proofs and references remain rejected.

## Mobile browser scoped visits (Phase 3b)

- [x] Isolated PostgreSQL: one-use grant races, wrong-owner/secret refresh,
  expiry non-revival, owner-only revocation, resource retirement and stable
  service-restart identity. Migration executes against pre-change browser tables.
- [x] Control operation allowlist rejects close, Stop/Reset and host-window actions.
- [ ] Real bearer mint/inventory: anonymous 401 and foreign workspace/thread 404.
- [ ] Real scoped-cookie REST/WS: wrong workspace/viewer 404, Origin rejection,
  generic account/chat/Bud routes unavailable, expiry and revocation stop delivery.
- [ ] Real phone sign-out/unclaim/thread deletion during capture or takeover,
  desktop/phone private exclusion, background privacy cover and explicit return.

Visits inherit workspace owner/tenant. Native grants are not control leases.
Private input and screenshots never enter native chat state or persisted visits.


## Browser REPL observation experiment

- [x] Real-Chrome daemon fixtures reject foreign target access and fence cell
  output during takeover; clean Return retains bindings but invalidates references.
- [x] Image hydration fixtures enforce owner/thread/call, vision and current
  evidence authorization for two emissions per cell. Ordinary records contain IDs.
- [ ] Real authenticated agent/viewer handoff with two accounts: no private text,
  images or local artifact references reach the other user or a fenced invocation.

No new route or table. Workspace owner comes from existing thread/Bud admission;
image metadata inherits that authorized call. Local files live only on the daemon.

## Browser state feeds (Phase 7f)

- [x] Unauthenticated upgrades to thread browser-state, session state and Bud browser
  state reject with 401 before listener attachment (HTTP integration tests).
- [x] Signed-in cross-owner scopes reject 404; thread checks include its owning Bud.
- [x] Mobile session mismatch rejects before lookup/subscription; no thread/Bud
  subscription is granted by a session-scoped mobile credential.
- [x] Live feeds reauthorize before changed hints and on a separate idle security
  timer; denied authorization closes without delivering metadata. Mounted tests
  verify definitive revocation clears viewer content/input.
- [x] Notifications carry bounded scope/counter hints, never private content,
  controller grants or recovery tickets. Existing owner-filtered reads remain
  authoritative; no new persisted rows require stamping.
- [ ] Physical signed-in web/mobile logout, grant expiry, owner revocation and
  cross-viewer takeover/Return acceptance; carry results into Phase 8.

## Stable thread list stream

- [x] Anonymous list-stream requests return 401 before subscribing.
- [x] Foreign Bud requests return 404 before LISTEN/subscription.
- [x] Hints for another Bud are ignored; current ownership loss closes the stream
  before delivering another hint (route tests).
- [ ] Real cookie/bearer session expiry and account-switch browser/mobile exercise.
- [x] Thread list reads retain SQL owner predicates; no new user-stamped rows.

## Mobile browser thread discovery — M1

- [x] Signed-JWT/test-JWKS HTTP and loopback WS fixtures: missing/invalid/expired
  bearer 401, foreign thread 404 before attachment, absent native Origin accepted,
  hostile Origin 403. Real token verifier; owner database reads are mocked.
- [x] Attached bearer token expiry, auth-user deletion, thread deletion/owner loss
  and Bud unclaim close 4404 before changed delivery. Existing stream tests cover
  periodic idle reauthorization; SQL helpers bind the original owner.
- [x] Bearer credentials do not widen session-state, media, metadata or Bud-state
  routes. Existing scoped-cookie tests reject thread/Bud/wrong-session access.
- [x] Native selection/account and cancellation fixtures discard delayed replies;
  current REPL history preserves withheld output and exact cancellation identity.
- [ ] Physical two-account login/logout, OAuth refresh during idle WSS, copied
  thread IDs and account switch while discovery/image retrieval are in flight.
- [ ] 60-second physical matching-stack settled traffic: zero recurring native
  inventory GETs; count transport heartbeats separately.

No new rows. JWT verification retains existing access-token TTL semantics; this
phase does not add immediate refresh-token-driven access-token revocation.

## Mobile visit recovery — M2

- [x] HTTP fixtures reject foreign/null/empty bootstrap Origin before redemption;
  deliberate no-Origin and trusted Origin succeed with scoped cookie/no-store.
- [x] Empty/stale scoped cookies cannot fall back to full-account authentication.
- [x] Native bearer renewal distinguishes visit expiry (410) from account auth (401).
- [x] Real PostgreSQL fixtures verify idle expiry, absolute cap and owner-local
  abandoned grant cleanup; no expired visit is revived.
- [x] Native fixtures reject forged security origin, subframes, duplicate IDs and
  stale ACKs, fence disposed grants/renewals, and stop missing-workspace recovery.
- [ ] Physical two-account revoke/unclaim/deletion during WK recovery, real OAuth
  refresh, lock-screen/app-switcher privacy and competing desktop private control.

Recovery mints through existing authenticated owner-scoped workspace routes and
retains owner/tenant stamping. New visits receive no old private proof or input.


## Request-driven viewport — mobile M4

- [x] Route/SQL fixtures validate bounded geometry and resolve only the admitted
  invocation's owner/thread-bound input metadata; existing foreign/private/stale
  admission tests pass. No extra browser allocation or owner-stamped table.
- [x] Relay/controller tests retain live viewer ownership checks; both eligible
  public viewers can explicitly Fit, without changing private-controller rules.
- [x] Real Chrome rejects public Fit during a running cell and applies request
  dimensions before observation/new tabs; same-invocation Fit is retained.
- [ ] Real two-account web/mobile request and Fit: foreign 404 before dispatch,
  hostile Origin denied, scoped visit restricted to its session; revoke/unclaim
  during a covered transition cannot reveal retained private frames.

The historical first-viewer sizing-election checks above are superseded by M4.
Presence grants no mutation; authorized explicit Fit still serializes and never
steals private control. Message/invocation owner and tenant stamps are unchanged.


## Native chat browser return

- [x] Coordinator tests reject foreign owners, stale revision and wrong/completed
  handoff; unknown transition ACK does not return private authority.
- [x] HTTP tests deny missing bearer and scoped viewer cookies on return-from-chat.
- [x] Isolated PostgreSQL continuation uses the controlling workspace from another
  thread and resumes the original REPL wait without replaying its cell.
- [ ] Real two-account bearer calls: foreign 404, revoked ownership rejection,
  malformed body 400 and supplied hostile Origin 403 before dispatch.
- [ ] Physical phone Return after dismissal/expiry: no sheet, eligible turn resumes;
  another live viewer is fenced and stale cards cannot return a newer takeover.

Resource owner derives from authorized Bud/thread/workspace; existing handoff
return stamps the owner as returned_by_user_id. No new table or client controller.

## Proposal A private screencast experiment

- [x] Relay fixtures withhold binary frames on failed/late authorization and dispose
  pending deliveries on control revocation. Exact forwarded-credit checks reject
  duplicate, foreign-generation and unforwarded acknowledgements.
- [x] Disposable Chrome rejects retired frame evidence after navigation, preserves
  focus/text guards and confirms source/focus cleanup before Return.
- [x] TLS WebSocket fixture verifies ticket-bound experiment selection and stream
  revocation with injected authority; it does not prove live SQL/account checks.
- [ ] Real cookie/scoped-mobile owner and second-account media attachment: foreign
  workspace 404, hostile Origin denied, copied/expired/reused ticket rejected.
- [ ] Logout, unclaim, visit expiry, competing controller and Return during blocked
  decode/authorization clear private pixels and never resume/replay human input.
- [ ] Two owned workspaces: target selection cannot capture/input the other
  workspace, including popup, native-window and navigation races on matching builds.

No new routes or rows. Existing browser-session/thread/Bud ownership and exact
private controller govern this flagged media mode; source IDs and frame receipts
are not credentials. See `plan/browser-streaming/input-and-wss-integration.md`.

## Saved browser agent view

- [x] Route fixtures: expired scoped visit 401, wrong session/owner 404 before
  artifact lookup; successful response no-store and image-only.
- [x] Artifact lookup filters owner/thread/session/generation. Relay tests prove
  private frames and post-fence delivery cannot enter the public snapshot cache.
- [x] Mounted mobile regression shows a read-only saved frame without private
  media/control writes and discards late responses after suspension.
- [ ] Physical two-account web/iPhone: reopen after takeover shows saved agent
  pixels; account switch, deletion/unclaim and visit revocation clear them.

Existing workspace ownership and authenticated viewer resolution protect this GET;
no new rows, row stamps or private media authority.

## Agent-default browser override validation — 2026-09-28

- [x] Exact owner/viewer/override/carrier checks for renewal and input; expired IDs cannot revive.
- [x] Old release cannot end a newer override; passive visit revocation cannot end another device's control.
- [x] Owned resource/thread/Bud SQL reads remain scoped; internal archived-workspace cleanup is not exposed as inventory.
- [x] Automatic continuation preserves cancellation/deletion fences and does not stamp a human completion actor.
- [x] Notification renewals stay quiet; takeover identity changes invalidate metadata after commit.
- [ ] Physical account-switch/logout during takeover and local/ngrok end/reconnect smoke checks.

## Backend/mobile performance additions

- [x] Open denies anonymous/foreign threads before required reads.
- [x] Message reconciliation authorizes before SQL and bounds IDs to 200; missing
  requested IDs reveal no foreign message content.
- [x] List cursors bind owner/Bud filter; SQL excludes foreign Buds, including tied
  pagination fixtures. Owner SSE authorizes before LISTEN/delivery and closes on loss.
- [x] Atomic creation and monotonic read-watermark fixtures cover owner isolation.
- [ ] Repeat with actual native bearer client and production proxy after rollout.

## Shared client state performance follow-ups

- [x] Budget route fixture denies anonymous/foreign thread before runtime reads;
  state inventory reads remain owner/thread scoped.
- [x] Exact-cursor PostgreSQL fixture excludes foreign owner/thread rows.
- [x] Pending publisher rechecks current thread/Bud ownership; owner loss publishes
  no hint. Replay invalidates on publication/listener failure. No new row stamps.
- [ ] Two real accounts using cookie/bearer: budget/open/state/messages and pending
  attach/replay deny foreign resources; logout/account switch fences late reads.
- [ ] Two real clients: create/resolve/expire each review kind with no later model
  output; verify pending-only convergence and restart/resync.

New budget reads use requireAuthorizedThreadAccess before runtime/context work.
Pending hints carry kinds only on the already-authorized thread stream. This does
not implement Phase 5 account disablement or immediate credential revocation.

## Machine and Bud split (agent architecture phase 2a)

Resources: a **machine** is owned by the user who claimed it
(`machine.created_by_user_id`, never null). A **Bud** is owned by its creator
(`bud.created_by_user_id`, never null). A grant (`bud_machine`) carries the
same owner as both, enforced by composite foreign keys. A thread uses a
machine only through its Bud's grant.

- [ ] `GET /api/buds` and `GET /api/machines` filter by owner in SQL; a second
  user sees none of the first user's rows.
- [ ] `PATCH /api/buds/:bud_id` returns `404` for a signed-in non-owner before
  any write.
- [ ] Every `/api/machines/:machine_id/…` route (`sessions`, `sessions/:id`
  delete, `proxy-sessions`, `proxied-sites`, `file-sessions`, `browser`,
  `browser/lifecycle`, `browser/state`) returns `404` for a signed-in
  non-owner before any read, write or daemon work; the state stream refuses
  before attaching a listener.
- [ ] Grant check, one user: Buds A and B, machine M granted only to A. A
  thread of B cannot open a terminal on M (`machine_not_granted`), cannot
  create a file or proxy session on M with its `thread_id`, cannot attach a
  web view for a site on M, and cannot select a `machine-local:` model served
  by M.
- [ ] A grant row cannot be inserted for a Bud and a machine with different
  owners (database constraint).
- [ ] Thread file open with a link produced on machine A opens on A while A is
  granted, and answers `FILE_MACHINE_UNAVAILABLE` after A's grant is removed,
  never opening the same path on another machine.
- [ ] Browser: after a grant row is removed, the viewer inventory no longer
  returns that Bud's workspace and its mobile visit token no longer resolves;
  another Bud's workspace on the same machine is unaffected.

## Buds, grants and revocation (agent architecture phase 2b)

- [ ] `POST /api/buds` with another user's `machine_id` is `404` and creates
  nothing. `PUT /api/buds/:bud_id/machines/:machine_id` is `404` when either
  the Bud or the machine is another user's; the database also refuses such a
  grant.
- [ ] `DELETE /api/buds/:bud_id`, `DELETE /api/buds/:bud_id/machines/:machine_id`
  and `DELETE /api/machines/:machine_id` are `404` for a signed-in non-owner
  before any write or revocation.
- [ ] Revocation with one user, Buds A and B on machine M (each with an open
  file session, one with an attached stream, a proxy session and a browser
  workspace): remove A's grant. A's file URL fails, A's stream ends with an
  error, A's proxy and browser sessions are closed; all of B's keep working.
- [ ] Offline revocation with a real daemon (`pnpm smoke:ws-terminal:offline-close`):
  the terminal is refused at once; after the machine reconnects with a fresh
  daemon process, the holder is gone on the machine and the pending close is
  cleared.
- [ ] `machine_presence` on the owner feed reaches only the machine's owner.
- [ ] A claim that names another user's Bud approves the machine and grants
  nothing.

## Forks and clones (agent architecture phase 3a)

- [ ] `POST /api/threads/:thread_id/fork` on another user's thread returns
  `404` and creates nothing.
- [ ] `POST /api/buds/:bud_id/clone` on another user's Bud returns `404` and
  creates nothing.
- [ ] A forked thread is owned by the forking user, is on the source's Bud,
  and its model context contains nothing from any other thread.
- [ ] A cloned Bud's grants are stamped with the cloning user and cover only
  machines the source Bud had.

## Bud content (agent architecture phase 4c)

- [ ] `GET /api/buds/:bud_id/content`, `…/content/file`, `…/content/log` and
  `…/content/commits/:commit` on another user's Bud return `404` and read
  nothing from the content store.
- [ ] `PUT /api/buds/:bud_id/content` and `POST …/content/restore` on another
  user's Bud return `404` and write nothing.
- [ ] A commit id belonging to another user's Bud, sent on the viewer's own
  Bud, returns `404` on the file, commit and restore routes.
- [ ] A change made in the product is attributed to the acting user; a change
  made by `bud_apply_patch` is attributed to its thread, invocation and call.
- [ ] `bud_read` and `bud_apply_patch` reach only the calling thread's Bud; an
  invocation of another thread or owner is refused.
- [ ] The changelog names a thread only when it belongs to the viewer and
  still exists.

## Agent hand-off and visibility (agent architecture phase 3b, 3c)

- [ ] An agent's `thread_start`, `thread_send` and `thread_wait` naming another
  user's Bud or thread return a not-found tool error and create or admit
  nothing.
- [ ] `bud_list` returns only the calling thread owner's Buds and threads.
- [ ] `GET /api/threads/:id/waits` for another user's thread is `404`, and
  lists only the viewer's waits and targets.
- [ ] `POST /api/threads/:id/waits/stop` for another user's thread is `404`;
  naming a thread that is not an unfinished target of this thread's pending
  waits (another user's, or one of the viewer's own) is `404` and stops
  nothing.
- [ ] A Bud an agent creates gets only machines its creating Bud holds.
- [ ] `GET /api/threads/:thread_id/started` and
  `PATCH /api/threads/:thread_id/listed` return `404` for another user's
  thread.
- [ ] Unlisted threads and Buds are absent from `GET /api/threads`, the list
  feed, unseen counts and push for their owner, and never visible to anyone
  else.
- [ ] Stop on a thread cancels only threads of the same owner that it started.

## Multiple Google accounts

- [ ] With two Bud users signed in, try another viewer's connection ID for inventory-dependent discovery, targeted consent, service revocation and account removal. Expect owner-filtered inventory and 404 for the foreign ID.
- [ ] Connect two Google identities under one Bud user. Cancel one consent flow while completing the other and verify that each address retains its own service permissions.
- [ ] With both identities connected to the same service, verify the requested account in chat, then revoke it and repeat a read on the other account.

## Two-way iMessage

- [x] Injected-viewer HTTP fixtures reject anonymous inventory/connect/disconnect,
  hostile or missing cookie Origin, foreign Buds and supplied owner fields before
  mutation. Inventory returns no challenge hash, credential or callback secret.
- [x] Isolated PostgreSQL fixtures verify owner-filtered inventory, hashed expiring
  challenges, exact phone/line binding, replay rejection, active-pair uniqueness,
  atomic inbound deduplication and matching thread/message/invocation row stamps.
- [x] Provider fixtures reject missing/wrong webhook secrets, wrong receiving
  lines, outbound echoes, unsupported groups and malformed payloads. Status
  callbacks bind an unguessable capability to one exact outgoing delivery.
- [x] Dispatch and tool fixtures recheck owner/thread/connection, invocation lease,
  cancellation and unlink; foreign recipients cannot be selected by model input.
- [x] Real database workers preserve FIFO across competing workers, cancel unsent
  messages on unlink or ownership loss and never automatically repeat uncertain
  sends. Late callbacks reconcile status without regressing delivered/read.
- [x] Mounted Settings fixtures clear old account state, expire pending challenges,
  stop verification polling and distinguish queued/sent from delivered/read.
- [x] Isolated PostgreSQL recovery fixtures reject foreign thread/Bud ownership
  and removed Buds, preserve verification and owner/tenant stamps when a new text
  replaces a deleted chat, and keep old invocations/outbox bound to their old thread.
- [x] Isolated PostgreSQL replay fixtures verify that retries of an already handled
  message do not recreate a deleted chat; concurrent fresh retries create one chat
  and one admission, and receipt failure rolls back the new chat and rebinding.
- [x] Mounted Settings recovery fixture keeps the verified phone card after chat
  deletion, hides the deleted-chat link and shows the fresh link only after an
  inventory refresh. Reading Settings neither re-verifies nor recreates a chat.
- [ ] Live Sendblue account and designated phone: complete linking, exchange texts,
  continue after a service restart, verify the same transcript in Bud, and unlink.
- [ ] Two real signed-in accounts: copied Bud/thread IDs return 404; account switch,
  expired sessions and ownership loss cannot read or continue another connection.
- [ ] Two real signed-in accounts after Text Bud deletion: the owner remains
  connected and their next text creates a fresh owned chat; the other user cannot
  read its inventory/history, recover it through copied IDs or receive stale output.

Connections and deliveries carry owner/tenant; canonical messages and invocations
inherit the resolved owned thread. Browser routes resolve Better Auth before SQL.
Provider ingress resolves the owner only through a verified connection; incoming
text cannot authorize structured approvals or supply an owner/thread destination.
Deleted-chat recovery rechecks the original thread and Bud owner under transaction
locks before creating a fresh owner/tenant-stamped thread. The connection identity
and phone verification persist; deleted history and old invocation authority do not
move to the new thread. Inventory remains owner-filtered and does not recreate chats.
See [setup and migration contract](../../docs/imessage.md). Local fixtures use fake
model/provider transports and do not establish real phone delivery.

## Google importance preview

- [x] Injected-viewer Fastify tests: anonymous preview returns 401, missing or
  hostile cookie Origin returns 403, and another owner's connection returns 404
  before Google or model calls. Successful replies use no-store/no-referrer.
- [x] Preview bodies reject supplied owner, email, content, previous event,
  model, recipient and notify fields, plus invalid item IDs and oversized bodies.
  The server reads the requested item through the selected account with GET only.
- [x] PostgreSQL fixtures verify owner-filtered authorization and read-only grant
  intersection, including narrowed provider scopes, locally revoked access,
  another owned Google account and a different Bud owner's connection.
- [x] Revocation after reading prevents classification; revoke, disconnect or
  a replacement grant during classification withholds the old decision. Failed
  or cancelled assessments release the per-owner preview admission slot.
- [x] Missing Calendar update baselines defer without classifying; only trusted
  internal callers can supply prior event state. Deferred results never notify.
- [ ] Repeat preview with actual cookie/mobile bearer sessions for two Bud users,
  including sign-out during an in-flight assessment. These fixtures inject the
  viewer and simulate Google/model responses; they do not prove live consent or
  semantic model accuracy.

The preview reads an existing Google connection owned by the authenticated
viewer. It creates no rows, transcript messages, notification outbox items or
monitoring subscription. Grant epoch and effective service access are checked
before Google dispatch, before classification and before returning evidence.
