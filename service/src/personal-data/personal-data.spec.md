# personal-data

`contacts.ts` additionally exports the phase-12 `ExpandedContactFields` type and
`parseExpandedContactFields` foundation: required structured postal-address and
labeled URL arrays, bounded components/list sizes and a 240 KiB encoded field
budget. `parseContactPayload` accepts v2 only with an explicit `allowExpanded`
option; the processor uses that option and normal route startup advertises
`contacts_payload_v2` only after checking the deployed field-permission schema. Scan verification
rejects mixed payload versions while preserving existing stored v1 payload shapes.
Tests cover international structure, empty vs uncollected values, private/extra
fields, size limits, version mismatch and repair/addition rules.

Contact queries default every server-supplied policy without a field list to the
legacy four categories. Explicit postal-address/URL permissions apply to SQL
search and current/history projection, with field-bound cursors. First-party
owner reads without a policy retain all collected fields. PostgreSQL coverage
verifies hidden address/URL searches, legacy grants, explicit rich-only reads and
cursor isolation. App policies and the request tool now accept the two new
categories through their existing immutable human approval flow; old keys keep
their stored allowlists. Agent-wide field consent and mobile collection remain
required before enabling rich capture. No schema change in this foundation.

`AgentDataQueries` now forwards the grant's explicit field choices to contact
search, history and the owner-contact lookup for location context, and reports
the effective choices in `permission.contact_fields`. Unknown categories grant
no access. Persistent grants default to the legacy four categories and accept
explicit field choices through the existing owner-bound update. Omitted fields
preserve saved choices for older clients; explicit empty lists remove all field
access. Every change advances the existing optimistic version. Grant responses
advertise `supported_contact_fields` for compatible client controls; web toggles
and mobile controls are connected. Adapter tests cover rich-only forwarding,
model-injected policy rejection and field revocation during a query. Automation
grant-version checks continue to fence any subsequent permission expansion.

- `grants.test.ts`: dedicated-connection PostgreSQL temporary-table fixture for
  persisted field choices, legacy defaults, old-client preservation, owner
  isolation, invalid categories, empty allowlists and stale versions.

Agent existing-contact selection is now also registered in
`automation-tool-contracts.ts` as `automations_request_existing_contacts`. It
shares the strict bootstrap review schema, rejects human authority fields and
remains separately gated from activation. Worker and agent-loop integration
preserve the repository's proposal/no-work distinction; startup and client review
enablement remain pending. See the agent bootstrap review plan for validation.

## Purpose

App requests use the [CLI v10 permission commands](../../../docs/proto.md#permission-commands).
`app-key-contracts.ts` validates named installations and legacy site requests.
`app-keys.ts` checks ownership, the original Bud and machine grant, and the
original private site when present. The authenticated inventory includes
binding status, disabled sources and a snapshot of links that would pause.
`app-queries.ts` gates API and CLI reads identically and commits the source
recheck, activity and last use under the owner lock. Only a verified key
can be attributed, including blocked or revoked use. The standalone
`app-key-backend.mjs` pins the service origin, supports signed setup retry
and requires an explicit key ID if an installation has multiple keys.
`source-requests.ts` records the requesting machine and verifies its
selection at approval. `AppKeys.expireNext` also settles overdue source
reviews. `access-log.ts` groups by request before pagination, preserves
unattributed historical rows and filters outcomes in owner-scoped SQL.

Main-service personal-data ingestion, Contacts/location projections and first-party queries. Raw events belong to the authenticated user independently of Buds/threads. Agent query integration, automation and app credentials remain in progress under the [implementation plan](../../../plan/personal-data-ingestion-and-agent-triggers/implementation-spec.md).

## Files

- `wire-contract-v2.json`: synthetic shared expanded contact records and manifest with international structured addresses, multiple labels, original untrusted website strings and observed-empty arrays. Identical bytes are bundled into mobile tests.
- `wire-contract-v1.json`: synthetic shared v1 envelopes and ACK examples; identical reviewed bytes are bundled into mobile package tests.
- `wire-contract.test.ts`: pins both shared fixture hashes and checks v2 field preservation/manifest membership plus plain/gzip envelope preservation, baseline manifest validation and actual HTTP ACK serialization with injected persistence/authentication. See the [fixture catalog](../../../plan/personal-data-ingestion-and-agent-triggers/fixture-catalog.md).

- `example-app/` → [example-app.spec.md](./example-app/example-app.spec.md): private loopback contact search/history/location acceptance app using the approved backend helper, with fixed assets and read-only query forwarding. Live private-viewer/agent setup demonstration remains open.

- `app-key-backend.mjs`: standalone downloadable Node backend helper with only built-in imports. Generates/preserves an app-local RSA identity, pins API origin, exposes only public initialization metadata, retrieves/decrypts approved credentials, durably writes private state before signed receipt and retries lost acknowledgements without reminting. Backend query method reads credentials internally, restricts resource paths, rejects redirects and bounds timeout/response bytes. Default private state stays outside app worktrees; custom trusted state roots must not be served or checked into Git.
- `app-key-backend.d.mts`: TypeScript public contract for the standalone helper; private material is absent from return types.
- `app-key-backend.test.ts`: concurrent initialization, mode checks, symlink/unsafe-state rejection, tampered delivery, API-origin pinning, private persistence before receipt and lost-acknowledgement recovery.

- `app-key-routes.ts`: mounted owner-authenticated permission inventory/detail/decision/revoke, separately authenticated app-query routes and signed setup routes. Approval issuance follows the shared startup capability; durable agent continuation is connected. No-store responses, bounded setup/decision bodies, strict argument contracts and fixed error logging. See [API contract](../../../plan/personal-data-ingestion-and-agent-triggers/implemented-app-data-api.md).
- `app-key-maintenance.ts`: service-owned lazy bounded expiry polling, independent of clients/automation activation; clears timers and awaits in-flight work on shutdown. Started by normal personal-data registration and included in its composite stop handle.
- `app-key-routes.test.ts`: human/app/proof auth separation, disabled issuance with owner-first lookup, owner-bound arguments, body limits, no-store, secret-free logs and expiry-worker shutdown draining.

- `app-keys.ts`: owner-locked app permission repository. Fenced running invocation/action intents create immutable requests; human decisions atomically mint one verification/encrypted-envelope record. Strict ordinary serializers omit credential/delivery material. Signed app-only retrieval and installation support retries after restart; installation deletes ciphertext. Owner revoke and bounded expiry invalidate setup; installed-key authentication and post-read permission checks verify current key/request/private-site ownership without a positive auth cache. Routes and runner continuation are connected; issuance requires the explicit startup capability. Approving a key also pauses the share links of the key's app, on every web view of it (the same machine and port; `suspendSiteShares`, in the decision's transaction; their guests' open responses and WebSockets end after commit), since the owner didn't confirm the new data for them (`plan/web-view-sharing`). Making or resuming a share takes the same owner lock before it reads the app's keys, so a share made while a key is approved either names the key or is paused. `authenticate` returns the key's site; `whileShared` says whether its app has a live share link on any web view.
- `app-keys.test.ts`: PostgreSQL ownership/intent/lease checks, request/approval races, immutable retries, injected transaction rollback, encrypted recovery/decryption, receipt separation, ordinary serialization, installation, revoke, expiry and owner-bound pagination. The HTTP fixture has no daemon watch. Approving a key pauses a link with no expiry, resuming requires the exact key, and revoking the link preserves the backend credential.
- `app-queries.ts`: query-key adapter for mounted contact search/detail/history and location timeline/context routes. Enforces app-specific scopes/history/field restrictions, SQL search/projection policy, key/version cursor binding, two-decimal or collected coordinate precision and post-query revocation checks. Logs a read `while_shared` when the key's app has a live share link on any of its web views; if that cannot be read the query fails, so the log never records "not shared" as a guess. App grants are distinct from owner-wide agent permissions.
- `app-queries.test.ts`: scope/history/limit enforcement, SQL-policy forwarding, coordinate rounding without raw-source metadata, context evidence and revocation-during-read withholding.
- `contact-field-policy.test.ts`: PostgreSQL real-query validation using temporary projection tables: name-only grants cannot match hidden phone/email/organization values, current/history projections omit those fields, owner/history filtering holds, and contact/location cursors cannot cross policies or keys.

- `app-key-storage.test.ts`: executes the checked-in phase-7 migration in a rolled-back isolated schema, checking dependency order, owner/thread/site/action associations, duplicate calls/keys, decision attribution and encrypted-handoff state invariants.

- `app-key-contracts.ts`: strict phase-7 request/policy, decision, revoke and setup-proof schemas. Owner/execution identities cannot be supplied by tools; fields and location precision must match scopes; only a public installation key is accepted. Decisions cannot edit the reviewed request. The app-key repository enforces the same immutable policy.
- `app-key-contracts.test.ts`: injected authority rejection, recipient normalization, scope/field/precision consistency and explicit immutable human decisions.

- `app-key-crypto.ts`: app-key handoff primitives: 256-bit query credentials with verification-only hashes, strict RSA public-recipient validation, context-bound OAEP encrypted delivery and separate PSS retrieval/installation proofs. No routes or issuance permission are provided by these primitives; stored owner/state/expiry checks belong to the phase-7 repository. See the [handoff contract](../../../plan/personal-data-ingestion-and-agent-triggers/app-key-handoff.md).
- `app-key-crypto.test.ts`: wrong key/context rejection, private/weak/unsupported PEM rejection, credential verification, explicit envelope serialization and retrieval/installation proof separation.

- `automation-worker.ts`: explicitly started serial polling of matching, live admission and bootstrap admission, at most 25 rounds per poll by default. Each round matches every published event (up to 100) before admitting, so events published together are pending together and can share a run. Each queue gets a turn despite another failing; logs only fixed error codes. Stop clears timers and drains the current transaction before any further admission.
- `automation-worker.test.ts`: lazy start, duplicate-start prevention, bounded/failure-isolated polling and stop-before-next-operation lifecycle tests.

`AutomationBootstrap.captureInTransaction` is the internal shared-transaction
boundary for future typed human decisions. Manual capture and combined activation
delegate through it, preserving owner locks, retry identity and group creation.
The contact processor PostgreSQL fixture injects failure after member/group writes
and verifies no bootstrap work survives the enclosing transaction rollback.
`freezeReviewInTransaction` selects bounded ordered revision IDs under the owner
lock and binds the active definition, rule/grant versions and publication boundary.
`captureReviewedInTransaction` revalidates only those IDs, rejects changed eligibility
instead of replacing members, and retains the original receipt on accepted retries.
These are internal repository operations; persisted proposal storage and human
decision authorization are not yet connected. The fixture covers foreign-owner
rejection, hidden-member invalidation, exact membership and retry after eligibility
changes, with rollback of the surrounding decision transaction.

- `bootstrap-admission.ts`: owner-locked admission of one frozen group into one durable invocation/thread (a new thread is inserted through `insertThread` in `routes/threads/creation-repository.ts`, inside this transaction, so it inherits the Bud's tenant and rolls back with the admission), with current source/grant/target checks, receipt deadline and shared live/bootstrap daily limits. Group and invocation commit together. Scheduled only by the explicit development automation setting; integration gates remain open.

- `automation-bootstrap.ts`: owner-serialized, idempotent capture of at most 1000 frozen contact revisions with source/search/history filters, publication boundary and groups of at most 25. Default exclusion covers pending/admitted live deliveries and pending/admitted bootstrap groups, including admitted groups whose parent request was canceled. Owner-scoped receipt and bounded ordinal pages expose frozen evidence IDs with request-bound cursors. Shared gated capture/combined-activation routes and owner-only read routes are mounted. Combined activation shares one transaction and lock; failed membership capture rolls back activation, and retries preserve the original receipt without reactivation. Capture also materializes durable pending groups in the same transaction. Group admission is implemented separately; Dispatch checks and owner-authorized cancellation are connected; cancellation marks queued groups canceled and requests cancellation of admitted invocations while retaining running reservations until acknowledgement. Progress reads derive effective group states from canonical invocations with bounded group pages, status counts, conversation references and a settled flag distinct from request cancellation. Read-only repeatable-read preview uses the same bounded snapshot selector for saved drafts or active revisions, validates observed rule/grant versions and never activates or persists work. Owner/rule-bound request-list pagination supports recovery across devices. Client controls and scheduling remain pending.

- `automation-policy.ts`: live-delivery or bootstrap-group/revision/owner-bound dispatch authority lookup. Bootstrap checks every frozen group member against current source lineage, visibility and history permission; canceled requests fail closed. Validates immutable target/model, current grant version/scopes/history and non-revoked source lineage. Resolves per-turn data ceilings only for running, leased, uncanceled invocations, with immutable rule scopes/history and invocation/fence/revision cursor binding. Pause defers preflight using `retry_wait`; running checkpoints ignore pause but enforce revocation. Missing or foreign delivery associations fail closed.

- `automation-admission.ts`: owner-serialized delivery admission, current grant/source/target validation, pause/deadline handling and rolling 24-hour owner/rule budgets shared with bootstrap admission through `automationUsage`. Allocates a new thread (through `insertThread` in `routes/threads/creation-repository.ts`, inside the admission transaction, inheriting the Bud's tenant) or resolves the selected existing thread and commits input/invocation/delivery association together. The input (`automation-trigger-text.ts`) reads: the event in plain language and the phone's local time ("Arrived at Home at 5:36 PM.", "… yesterday at 5:36 PM." or "… on Fri, Oct 24 at 5:36 PM.", with no "minutes ago"; the reference says "Reported N minutes after it happened." only past 10 minutes; the time zone comes from the newest `context.time_zone` received up to the trigger's publication, else labelled UTC; schedules use the rule's zone), the rule's instruction verbatim, then a "For reference" section (automation name and ID, time zone, detection, IDs, caveats, where the reply appears). `automation_name` is stamped in metadata for client labels. **Grouping (phase 7.3):**
  - **What groups:** location deliveries (`place.arrived`, `place.departed`, `visit.ended`) for the same conversation (a rule's target thread; new-conversation rules group per rule) become one run. Admission takes the oldest due one plus every other due location delivery for that conversation that passes its own checks and has the same Bud, resolved model and data access, up to 20.
  - **One at a time:** while a location run for the conversation is queued or running, new ones wait (`location_run_in_progress`), then form the next run.
  - **The input:** a time-ordered "Since the last update:" timeline, each rule's instruction once (`For "<rule>": …`), and the reference section with shared lines once and per-event lines labelled.
  - **Metadata** adds `automation_names`, `automation_ids`, `delivery_ids` and `domain_event_ids`. `automation_name` joins the names, so existing clients label "Triggered by A, B and C".
  - **Policy and evidence:** the policy check covers every delivery in a run (any paused rule holds it), and first-start evidence lists every event under `events`.
  - **Stragglers:** a location delivery for an existing conversation whose event happened more than 5 minutes (`STRAGGLER_GRACE_MS`, the departure settle wait plus 2 minutes) before the newest location event already admitted there never starts a run. Closer than that it's treated as new: a departure publishes after its settle wait, so it can be seconds older than a visit end already told.
    - If a compatible location run in that conversation hasn't started (pending, retry_wait or leased; the owner lock keeps it from starting meanwhile), the straggler joins it and the run's input is rewritten as the timeline.
    - Otherwise it becomes a quiet entry: a system message "Earlier: …" (origin automation, `timeline_entry`), with no run and no push. The delivery is `folded`, with `timeline_message_id` set. The agent sees the entry in the conversation history, in order, on its next run. No model calls; remains unscheduled until dispatch policy checks are connected. Contact processor fixtures cover concurrent admission, no duplicate thread, pause, expiry, limits and revoked grants.

- `automation-matcher.ts`: owner-locked durable domain-event matching with publication-time revision selection, source filtering, deadline classification and idempotent delivery insertion. Historical unsequenced events are marked matched without live deliveries. Selected bootstrap membership suppresses delayed live matching at or before the captured boundary, including after snapshot cancellation. Does not call models; the optional automation worker schedules matching and admission.

- `automations.ts`: owner-serialized draft create/update, explicit activation and pause repository. Exposes transaction-scoped create/update/pause for atomic agent mutation receipts and activation for proposal/bootstrap composition. Pause uses optimistic versions and separate queued/active cancellation choices for live deliveries and bootstrap groups, with shared invocation cancellation in the same transaction. Pending-only cancellation preserves started bootstrap continuations; active cancellation follows their input activation stamp. Rechecks owned sources/targets and exact model/reasoning, compares current grant version/scope/history, inserts a revision at the locked publication boundary, and preserves active revisions while editing drafts. Caps an owner at 100 rules so one event has bounded matching work. Owner-scoped list/detail and bounded delivery-history reads are mounted; create/update/pause mutations are mounted with owner checks and optimistic versions. Activation has an owner-authorized POST endpoint gated by a server-supplied capability (off by default). It records explicit standing-work consent with rule/grant version checks. Stable owner-bound creation retry keys dedupe unchanged drafts; a retry after subsequent edits returns conflict rather than overwriting. Detail reads expose draft and active definition from one SQL snapshot; history cursors bind owner/rule and seek by delivery ID. Bounded history adds owner-scoped invocation state and thread/Bud identifiers for transcript links.
- `automations.test.ts`: opt-in PostgreSQL cross-owner/source rejection, consent/version/revocation checks, concurrent activation, frozen boundaries, draft/revision separation, read ownership and invalid/foreign history cursors.

- `automation-proposals.ts`: owner-locked frozen proposal repository. Fenced human-origin invocation/action intents capture draft and grant versions, dedupe retries and enforce pending limits. Typed human decisions atomically activate the exact reviewed version, preserve decision retries and reject cross-owner access. Reads reconcile expired, abandoned and stale proposals; bounded expiry is available for service maintenance. Runner parking/continuation, routes and maintenance scheduling remain pending.
- `automation-proposals.test.ts`: PostgreSQL intent/fence/origin and owner rejection, concurrent creation/approval, conflicting decisions, restart retries, draft/grant invalidation, explicit/automatic cancellation, expiry, cursor binding and injected decision-write rollback of activation.
- `automation-proposal-routes.ts`: mounted encapsulated human-only inventory/detail/decision/cancel routes, with explicit bearer precedence, owner resolution, no-store responses, bounded decision bodies and redacted errors. Approval gate follows owned lookup; decline and cancel remain available independently. `routes.ts` shares the `features.automation_proposals` capability and requires both automation activation and the proposal composition option; production does not enable that option yet.
- `automation-proposal-routes.test.ts`: unauthenticated/app-key rejection, foreign-owner lookup before approval gating, strict decision/query bodies, bounded payloads and owner forwarding. Actual auth integration is separate.
- `automation-proposal-maintenance.ts`: bounded serial expiry polling started by normal route registration, independent of open clients. Stops timers and drains active expiry before database shutdown through the shared stop handle and preClose hook.
- `automation-proposal-maintenance.test.ts`: explicit/idempotent start, shutdown draining, no subsequent batch work after stop and error reporting. Route tests additionally verify mounted inventory precedence and approval/capability agreement.
- `automation-proposal-contracts.ts`: strict initial agent draft/default, activation proposal request and human decision/cancel schemas plus bounded expiry/inventory constants. Agent bodies cannot carry owner, approval, grant or bootstrap authority. Shape normalization preserves server-selected defaults; repository checks supply execution and decision authorization.
- `automation-proposal-contracts.test.ts`: default preservation, explicit target selection, injected authority rejection, unsupported trigger/limit rejection and immutable decision body coverage.
- `automation-tool-contracts.ts`: strict schemas and name guard for seven automation management operations. Optional top-level provider nulls normalize only for known optional fields; injected authority and unknown fields remain rejected. Full replacement draft edits and explicit pause cancellation scopes are required. Agent runtime execution remains pending.
- `automation-management.ts`: fenced human-origin list/get/history and draft/create/update/pause execution. Reads require the matching live action intent and recheck invocation authority before returning. Owner and invocation locks precede writes; transaction-scoped rule mutations and frozen JSON action receipts commit together. Same-lease retries return the stored result without repeating writes and changed arguments fail. Omitted or provider-null create targets use the server-owned originating invocation thread; explicit targets and stored receipts remain unchanged. Defaults use the exact invocation Bud/model/reasoning and bounded requested data access without creating consent. Worker hooks supply server-owned context; agent-loop dispatch remains pending. Isolated invocation proposal tests cover read authority, receipt dedupe, defaults, origin/fence rejection and receipt-write rollback.
- `automation-proposal-storage.test.ts`: executes migration `0033` in a rolled-back isolated PostgreSQL schema; verifies owner/rule/thread/Bud/action associations, duplicate proposal and decision rejection, complete human attribution, expiry/version bounds and same-rule approved revision linkage. Runtime proposal lifecycle remains pending.

- `automation-contracts.ts`: strict snake_case draft/revision, activation, pause and existing-contact processing schemas. Explicit target/model/grant settings, bounded work and separate standing-work/rerun acknowledgements; shape validation does not authorize targets or activate rules.
- `automation-contracts.test.ts`: both thread targets, bounded settings, rejection of injected owner/activation/fallback fields, and explicit activation/rerun consent.
- `automation-bootstrap-review-contracts.ts`: separate agent-requested existing-contact selection and review-kind schemas. Reuses bounded source/search/mode limits; rejects human acknowledgement, owner/grant and frozen membership arguments. These contracts do not yet expose a tool or capture work; see the [review design](../../../plan/personal-data-ingestion-and-agent-triggers/agent-bootstrap-review.md).
- `automation-bootstrap-review-contracts.test.ts`: explicit repeat intent, bounded selection, injected authority/evidence rejection and separation from activation requests and human decisions.
- `automation-bootstrap-proposal-storage.test.ts`: isolated execution of migration 0034, verifying proposal context/owner, contact membership, call/member dedupe, bounded count/fingerprint, complete decision attribution and approved receipt ownership. Runtime transitions remain separate.
- `automation-bootstrap-proposals.ts`: fenced human-origin review creation with bounded frozen membership, canonical fingerprint and relational evidence. Owner-locked decisions verify originating action/reservation, expiry, versions, target and evidence integrity before capturing exactly reviewed contacts in the same transaction. Empty selection returns no work without a proposal. Approvals preserve one receipt; decline/cancel/expiry start no work. Inventory and expiry are bounded and owner-scoped. No routes or runner hooks expose this repository yet.
- `automation-bootstrap-proposals.test.ts`: isolated PostgreSQL indexed-table fixture covering no matches, request/decision dedupe, lease/origin/intent rejection, foreign reads, no reactivation, default prior-work exclusion, explicit repeat reviews, decline/cancel/expiry, lost intent, membership staleness and decision-write rollback. FK behavior is covered separately by the migration fixture.
- `automation-bootstrap-proposal-routes.ts`: mounted human-only existing-contact review inventory/detail/decision/cancel routes. Bearer precedence, owner-first decisions, no-store, bounded request bodies and fixed error logging mirror activation reviews while using separate paths/storage. Approval requires the dedicated composition option as well as automation/proposal enablement. Service-owned expiry uses the existing bounded maintenance class and shared stop handle.
- `automation-bootstrap-proposal-routes.test.ts`: anonymous/app-key rejection, owner forwarding, strict decisions/query fields, body bounds, static inventory-route precedence, separate decline/cancel and mounted capability/approval agreement for all gate combinations.

`Automations.validateTargetsInTransaction` is the shared internal target/model/source
validator used by both activation and existing-contact proposal decisions. It
checks owned targets and exact model selection without publishing a revision.

- `agent-queries.ts`: server-owner-bound adapter for `contacts_search`, `contacts_history`, `location_context` and `timeline_query`. Checks current scopes before reads and the same grant version before delivery; automation queries additionally intersect the immutable rule scope/history ceiling and require its approved grant version; applies SQL contact/revision history bounds, binds contact cursors to policy version, and rejects location windows older than consent. Context requires both scopes. Registered through the agent's personal-data executor.
- `tool-names.ts`: dependency-free tool names and discriminated type shared with agent contracts.
- `agent-queries.test.ts`: scope isolation, attempted owner argument rejection, history-bound forwarding, location-window denial and concurrent permission-change result withholding.
- `location.ts`: validates existing visit/significant-change payloads; SQL owner-scoped bounded time queries and nearest observation to contact detection, preserving accuracy, source and receipt times and explicit uncertainty. Timeline pagination accepts an optional server-only cursor binding for app key/version isolation; default first-party cursor encoding remains unchanged.
- `location.test.ts`: coordinate/accuracy/visit validation and explicit bounded time-window fixtures.
- `grants.ts`: owner-wide agent read permission state, default-deny scopes, history-days setting and owner-locked compare-and-swap updates. Explicit nullable timestamp response matches absent-grant behavior. `verifyFieldSchema` performs a zero-row column check before expanded capture readiness.
- `location-grants.test.ts`: opt-in PostgreSQL projection/backfill, pagination, nearest/missing evidence, revocation/version conflict and Fastify anonymous/foreign-owner checks.
- `contacts.ts`: processing-only Contacts payload/manifest validation and canonical event-set digest verification. Selects approved fields explicitly; allows up to 1,000 phone/email entries per array within the raw ingestion byte cap, including large real-device contact lists.
- `contacts.test.ts`: baseline-action suppression, approved-field validation, complete/unique manifest membership and empty scan fixtures.
- `contact-processor.ts`: transactional raw-job staging and owner-serialized generation publication; complete scans update contacts/revisions and emit only incremental first-observation domain events. Rebuild mode suppresses events. Raw work failures retry after 30 seconds and become failed after ten attempts; database transactions recover interrupted processing.
- `contact-processor.test.ts`: opt-in PostgreSQL reverse-arrival, missing-member/predecessor, concurrent publication, replay and rebuild tests.
- `contact-repair.test.ts`: PostgreSQL complete-replacement repair across missing generations, incomplete/reversed upload, concurrent publication, retained contact IDs/history, absent-contact visibility, late/stale old events, empty replacement and non-repeated domain actions. Uses indexed table copies in a disposable isolated schema so a running service cannot consume fixture work; FK migration coverage remains separate.
- `contracts.ts`: bounded v1-compatible envelope validation, canonical JSON hashing, batch/error types and byte/count limits. Optional top-level `collection_epoch` matches `X-Collection-Epoch`; absent values map to `legacy`.
- `parser.ts`: bounded plain/gzip NDJSON decoding before persistence, fatal UTF-8 handling and per-line redacted rejections. Entire request is parsed before DB writes; corrupt gzip cannot ACK a subset.
- `repository.ts`: Postgres transaction for owner-bound installation/epoch registration, quotas, immutable events and one processing job per event. Intra-batch or stored-payload identity conflicts are rejected. Status queries filter by owner in SQL, including a bounded contact-source inventory with installation/epoch labels, revoked status and truncation flag for rule authoring.
- `access-log.ts`: the access log (bud-mobile `plan/data-sources-ux`, Phase 3). Row times are set by the service to the millisecond, the precision of the list's cursor. `AccessLog.record` appends one row per source read to `data_access_log`: who (`agent` by thread, `automation`, `app` by key, `processor` by name), the operation, the requested window, a record count taken from the result's shape (`countRecords`), the policy version and the outcome. Never content. Write sites: `PersonalDataToolExecutor` (every call for an owned thread, refused or not; an automation run is logged against its automation; `places_nearby` and `place_details` add a `processor` row for Geoapify), `AppDataQueries.execute` (every request by a valid key), `automationStartEvidence` and `automationWorkoutContext` (evidence copied into a run, in the start's transaction), `VisitNaming` (`reverse_geocode`, `nearby_search`) and place search when it is biased towards a coordinate. A successful agent or app read, and automation evidence, is logged before it is handed over, so a read that can't be logged is withheld; refusals and outbound lookups are logged best-effort (`recordQuietly`). `list` pages the owner's log newest first with filters and resolves names only from the owner's own threads, automations and app keys (a deleted thread keeps its row with `exists: false`). `recent` groups the last week per source and actor (an agent's reads by conversation) for `recent_access` in the sources document, with `while_shared_reads`: an app's reads made while its web view had a live share link (`while_shared` on the row, also in `list`); `appReads` adds `reads_last_week` to each app. `changes` merges the switch history, the agent permission history (`agent_data_grant_history`, appended by `DataGrants.update`; each version compared with the one before) and app keys approved or revoked. Routes: `GET /api/data/access`, `GET /api/data/sources/:source/changes`. Not logged: owner browsing, the `db:geoapify-visit-names` script, and Geoapify lookups whose agent call failed afterwards. No pruning yet (`TODO.md`).
- `sources.ts`: data sources (bud-mobile `plan/data-sources-ux`, Phase 1). `SOURCES` maps each source (`location`, `health`, `contacts`) to one read scope and an event-type prefix. `DataSources` holds the account-level switch per source (`data_source_setting`, history appended on each real change; no row means off), each phone's reported iOS permission (`data_installation_source_state`, latest report wins, content-free) and the owner's status document (switch, stored counts and span, phones, agent grant, installed app keys, `allowed_buds` and recent access). `requireOn` is the shared read gate: `AgentDataQueries` and `AppDataQueries` call it before and after a query and fail with 403 `source_off` (with `source`), leaving the grant and app keys untouched. The ingest repository, when given the gate (the routes do; storage fixtures don't), rejects events of an off source in the ACK with `source_off` and stores nothing. The matcher, admissions, first start and resumed work also check the source and Bud. Routes: `GET /api/data/sources`, `PUT /api/data/sources/:source` (`{enabled}`; the changing client is `ios` for a bearer, `web` for a cookie), `PUT /api/data/installations/:installationId/source-state` (answers with the switches).
- `sources.test.ts`: event-type and scope mapping; opt-in PostgreSQL test in an isolated schema for defaults, the read gate, ingest rejection, history, owner isolation and state reports.
- Data sources Phase 2 (permission in chat), also in `sources.ts`: `collection` reads the most recently reporting phone's state per source (`no_phone_reporting`, `permission_not_asked`, `permission_denied`, `permission_restricted`, `reduced_accuracy`, `while_using_only`, or `ok`); `collectionNotes` turns the non-`ok` ones into notes that `AgentDataQueries` adds to a successful tool result as `collection`, so an empty result isn't read as "nothing happened". `access` (switch, agent scope, phone permission) and `readingArrived` (a location event stored and projected, with a bounded wait) settle the answer to a source request.
- `source-requests.ts`: the agent's request for a data source (Phase 2b, replacing the `source_access` question kind). `SourceRequests` opens a request with the tool action that waits on it (or answers at once when nothing needs asking, or the source was declined earlier in the turn), serves the card (`GET /api/data/source-requests/:id`, which marks it seen), turns the source on and saves the reviewed Bud and machine choices in one transaction (`POST …/allow`), settles the user's answer from the service's own state (`POST …/response`) and enqueues the push. Owner only; the agent has no route. A request's outcome appears in the source's Changes (`AccessLog.changes`, kind `request`), never its purpose. See `../agent/agent.spec.md`.
- `contact-queries.ts`: owner-scoped contact list/search/detail/history with owner/filter/policy/field-bound cursors, literal wildcard handling, bounded page count/output bytes and optional server-supplied observation cutoff. Optional app field restrictions apply to both SQL matching and SQL current/history projections. First-party routes do not accept policy from requests and retain their full approved-field view.
- `routes.ts`: encapsulated Fastify parser and authenticated `POST /v1/events/batches`, plus `GET /api/data/status`, contact list/detail/history, automation list/detail/delivery history, and processor lifecycle. Returns an idempotent async `stop` handle that the composition root awaits before pool shutdown; also drains at `preClose`. Explicit supplied bearer takes precedence over cookie identity. No standalone ingest development-user fallback. Normal composition verifies the field-permission schema before starting its processor or advertising expanded capture; status responses are no-store. Injected repository fixtures default to no expanded capability unless they supply a readiness check.
- `parser.test.ts`: old/unknown envelope compatibility, deterministic hashes, partial rejection, ownership mismatches, invalid data/gzip and all byte/count limits.
- `repository.test.ts`: opt-in local PostgreSQL integration tests (`BUD_DATA_DB_TEST=1`) for concurrent dedupe, conflicts, owner isolation, rollback and revocation. Passed after explicitly supplying the Better Auth fixture email-verification flag; see the [debug note](../../../debug/personal-data-ingestion-db-test-failure.md).
- `routes.test.ts`: Fastify injection coverage for auth, owner context, explicit ACK, parser isolation, no ACK on repository failure and draining held processing before database finalization. PostgreSQL durability validation is separate.

## Ownership and persistence

Status now aggregates owner-wide failed/invalid jobs and invalid/day-old pending
scans independently of its bounded detail page. Repair state takes precedence over
pending work. Scan details identify missing predecessors/manifests/records and
include received/expected counts; age never advances or abandons a checkpoint.
Repository PostgreSQL fixtures cover diagnostics, foreign-owner isolation, failures
outside the recent-page limit and restored ready state. No schema change.

Five schema records: `data_owner_state`, `data_installation`, `data_collection_epoch`, `data_event`, `data_processing_job`. All have `created_by_user_id` and nullable `tenant_id`; composite FKs prevent cross-owner installation/epoch/event/job relationships. A physical installation may have separate partitions for different authenticated users. Owner identity never comes from its envelope.

First authenticated ingestion registers its owner/source/epoch. Revoked sources/epochs cannot upload. A locked owner-state row serializes registration and quota accounting. Same `(owner, event_id)` plus identical canonical hash is a duplicate ACK without another job; conflicting content is rejected and original preserved. All new events/jobs and quota changes commit together before success. Contacts jobs are staged and published by the background processor; supported v1 location jobs normalize independently. Previously unsupported v1 location jobs requeue in bounded owner-locked batches; invalid/failed/processed jobs are not requeued. Unknown/health types remain raw with unsupported status. Status reports pending/invalid scans and source freshness.

Limits: 5 MiB encoded, 25 MiB decoded, 256 KiB per line and 500 nonempty lines. Per-process admission permits four uploads, at most one per owner; DB accounting limits an owner to 60 committed batch requests/minute and 1 GiB canonical raw content (constructor-overridable for development/tests). These are operational budgets, not retention/deletion promises. Error logs omit database parameters and raw payloads.

## Dependencies

Fastify, existing bearer/cookie viewer helpers, Drizzle/PostgreSQL, ULID, Node crypto/zlib/util. No added package dependency, LLM call, daemon wire change or external ingest service.

## Validation / remaining phase gates

Focused tests and schema/build validation must be recorded in the implementation checklist. Real OAuth/public-origin/device delivery, PostgreSQL failure injection and deployment migration verification are required before marking phase 1 complete. Later phases add projections/queries, Contacts producer, durable agent invocation and approved app keys.

## Contact publication foundation

V2 records/manifests now publish through the same owner-serialized pipeline,
using `v2_pending` / `v2_repair_pending` staging states that older publishers
cannot consume. Status maps those states to the existing public pending/repair
vocabulary and includes them in backlog/reconciliation counts. Supported raw
recovery includes v2 types. Enrichment preserves identities/history and emits
only genuinely new incremental additions; repairs and replay remain suppressed.
`contact-v2.test.ts` covers reverse arrival, unsupported-job recovery, concurrent
publication, legacy query restrictions, empty fields, repair and v1 fallback in
an isolated PostgreSQL schema. Rich mobile capture remains disabled until consent,
capability and upload compatibility are connected. After rich publication,
rollback must retain field-aware query filtering; pre-field-policy services are
not a safe rollback target because they could expose stored rich fields.

Distinct `contacts.repair_record.v1` / `contacts.repair_scan.v1` events parse as
resync-only complete replacements with an internal repair marker. Staged repairs
use `repair_pending`, preventing an older publisher from
consuming a staged repair during rollback. New status queries include this state
in pending/overdue counts and report missing members instead of skipped predecessors.
Only verified
complete repairs may skip predecessor/observation linkage. Publication retains
source/contact IDs, hides absent prior contacts with revisions, supersedes earlier
unpublished scans and advances the source atomically without domain events. Late
records covered by a published repair receive a superseded processing status.
Existing published scans and action history remain untouched. Ordinary v1 scans
still require exact predecessor linkage. Mobile durable capture/explicit consent and the shared capability are connected.
The existing bounded unsupported-job recovery also requeues repair types;
see [repair contract](../../../plan/personal-data-ingestion-and-agent-triggers/contact-source-repair.md).

Migration `0025_careful_trauma.sql` adds source, scan, staged record, current contact, revision and domain-event tables. All associations carry composite owner foreign keys. Publication uses the existing `data_owner_state` row lock before any source mutation; future rule activation/bootstrap must use the same lock. Processing contains no network/model calls, so transaction rollback recovers interrupted work. Raw ACK is separate from publication. The routes module starts bounded background processing at server readiness and drains active work at shutdown. Query routes use cookie/bearer viewer ownership and SQL filtering. Migration `0026_supreme_human_cannonball.sql` adds location observations and versioned agent grants. First-party self reads need no agent grant; agent tools use the grant-aware adapter and independently authorize thread/Bud ownership. Generated-app access remains pending. The [implemented API](../../../plan/personal-data-ingestion-and-agent-triggers/implemented-contact-api.md) documents routes and current limitations.

## Commit-safe automation boundary

Contact publication now increments the owner counter and stamps each live domain
event in the same owner-locked transaction. Baseline/rebuild/replay do not advance
it. Activation and bootstrap must use this same lock and counter; legacy null
sequences remain historical. The processor PostgreSQL fixture verifies this and
the new automation revision/delivery ownership and dedupe constraints.

## Automation deletion (phase 14)

`automations.ts` adds human-authorized versioned deletion. Under the owner lock it
uses existing pause/cancellation transitions, cancels pending bootstrap requests,
marks pending activation/bootstrap reviews stale and sets terminal `deleted`.
Queued invocations cancel immediately; running invocations retain reservations
until acknowledgement; uncertain `needs_review` runs require their existing review.
List and quota queries exclude tombstones in SQL; owner-only detail/history retain
revisions and conversations. Mutable loads reject tombstones, bootstrap preview,
review and fresh capture reject them, and activation proposal creation rejects them.
Matcher excludes deleted rules, admission fails closed and dispatch/data policy
rejects deleted authority even at running checkpoints that otherwise ignore pause.

`routes.ts` mounts `POST /api/automations/:id/delete` with a strict
`expected_version` body, 1 KiB limit, no-store response and existing human viewer
resolution. No agent deletion tool or app-key authority is added.
`automation-delete.test.ts` executes migration 0036 in an isolated indexed schema
and covers injected HTTP auth, ownership/version/body bounds, concurrent retries,
transaction rollback, live/bootstrap cancellation, retained history/review
reservations, stale proposals, dispatch denial, delayed matching and freed quota.
See [phase 14](../../../plan/personal-data-ingestion-and-agent-triggers/phase-14-automation-deletion-and-chat-status.md).


## Automation context filters (phase 15)

Agent draft creation retains the current invocation's resolved model/reasoning
for omitted or provider-null arguments. Unsupported explicit create selections
return the attempted pair and inherited pair with omit/null recovery guidance;
they are never silently substituted. The isolated invocation proposal fixture
covers both default forms and failed-override rollback. See
[debug note](../../../debug/automation-model-defaults.md).

`GET /api/automations` accepts optional `bud_id`, `thread_id` (requires Bud),
and `state=enabled|paused|draft`; unknown query keys are rejected. The human
viewer is resolved first. Bud/thread ownership and matching Bud are checked
before the owner-filtered list. SQL predicates use the active revision when one
exists and the draft otherwise, before the existing 100-rule bound; deleted rules
remain excluded. Response adds `context_filter: true` and per-item
`active: { revision, definition } | null`, retaining all old fields. No rows are
stamped by these reads. Existing clients/daemons require no changes.
`routes.test.ts` covers auth and strict filter forwarding;
`automations.test.ts` verifies foreign context rejection and active-target
selection despite draft edits. Full contract and rollout: [phase 15](../../../plan/personal-data-ingestion-and-agent-triggers/phase-15-data-navigation-and-workspace-style.md).

## Thread-scoped agent authoring

`automation-tool-contracts.ts` accepts optional `scope: thread | all` for listing;
omission/provider-null defaults to thread. `AutomationManagement` resolves the
Bud/thread from the live fenced human invocation and reuses `Automations.list`
SQL owner/active-target filters. Explicit all remains owner-wide; reads recheck
invocation authority before returning. Results include scope/current_thread_id.
New-thread-per-run rules are visible through all scope, not attached-thread scope.

Automation proposal detail/list/decision serializers add `review_operation`
(create/update), derived from immutable revisions at or before draft_version,
and `destination_thread_title` from an owner/Bud-scoped nondeleted thread lookup.
Initial tool/snapshot payloads retain their original shape; clients fetch details
before approval and use neutral wording on older services. Titles are current
presentation metadata; the frozen definition's target ID remains authoritative.
No schema, grant or standing-rule mutation is introduced by this feature.
See [plan](../../../plan/thread-scoped-automation-authoring.md).

## Contact trigger evidence (phase 18)

- `automation-contact-context.ts`: first-start, owner-locked evidence builder for
  admitted live deliveries and bootstrap groups. Resolves authoritative revision
  references from relational tables, intersects current fields/history with the
  approved automation scope, and serializes exact observed revisions as explicitly
  untrusted JSON. At most 25 contacts and 64 KiB of fields; oversized records keep
  IDs/times with an explicit omission reason and `bud contacts get` recovery guidance.
- `ContactQueries.getRevision` reads an exact owner/contact/revision association,
  including historical fields/visibility and source/observation information, with
  the existing SQL field projection and revision-time history bound.
- `AgentDataQueries` and `tool-names.ts` expose contacts_get(contact_id, revision_id?)
  with the normal scope/ceiling and post-read grant checks. Omitted/null revision
  selects current contact; specified revision never substitutes current fields.
- Tests cover foreign/mismatched IDs, old revisions, field filtering, query-time
  revocation, live/bootstrap startup evidence, later edits, oversized fields and
  unchanged admission retry identity after context enrichment.

Evidence is written to owner-scoped conversation history only at first start;
revocation stops subsequent automated execution/read access, not historical text.
No schema migration or mobile/daemon change is required.

## Automation model inheritance (September 2026)

This supersedes the earlier copied-model default. `automation-model.ts` resolves
`model_mode: inherit | explicit` using owner/Bud-scoped source reads. Existing
thread targets follow their destination; new-thread targets follow the immutable
`origin_thread_id` in the definition, or the service default. Agent origins come
from the fenced invocation; updates preserve origin (changing Bud clears it).
`automation-model.test.ts` covers source changes, retirement/reasoning fallback,
local-model exclusion, owner isolation, deleted origins and migration replay.

Definitions retain top-level model/reasoning fields; only explicit mode uses
them as overrides. Agent omission creates inherited policy rather than copying
the current invocation. Fresh explicit choices are validated; persisted retired
cloud choices fall back without changing the saved policy. Activation and
existing-contact reviews permit this documented fallback. Provider outages and
missing local capabilities are not retirement.

Both admission paths freeze the resolution in input-message
`metadata.model_resolution` and the existing invocation model/effort columns.
Dispatch checks snapshot integrity, target and permission, never the source's
newer model. Bad default configuration fails delivery with
`default_model_unavailable`. Pre-cutover invocations retain their saved models.
Lists/details return `model_resolution` for active behavior and
`draft_model_resolution` separately; review detail resolves the reviewed policy.
Delivery history returns actual invocation model/effort and its recorded resolution.
Reads do not change preferences or grants. Migration 0038 marks prior definitions
inherited; see [implementation plan](../../../plan/automation-model-inheritance-and-fallback.md).

## Timing on automation cancellation

Automation pause/delete and bootstrap cancellation use the invocation-specific
transaction wrapper when calling nested invocation cancellation. Timing and status
commit together; terminal timing SSE publishes only after the outer transaction
commits. Running cancellation still waits for executor acknowledgement.

## Commit-only invocation wakeups

Live/bootstrap admission now uses the shared invocation transaction boundary.
App-key and automation/bootstrap proposal decisions, reconciliation and expiry
register continuation hints in the outer transaction. Successful commit wakes the
existing worker; rollback emits nothing. No new queue, polling worker or connection
is added, and all existing owner locks, decision evidence and row stamps remain.

## Automation triggers and schedules

`automation-contracts.ts` defines the definition as a union discriminated by
`event_type`: `contact.added` (requires `sources` and `contacts.read`) or
`schedule` (requires `schedule`, any subset of scopes including none). Stored
contact definitions parse unchanged; no data migration. `grantCoversDefinition`
is the shared grant check: rules without scopes need no grant, otherwise scopes,
history and (when pinned) the approved grant version must match.
`requireContactDefinition` keeps existing-contact processing and first-start
contact evidence contact-only. `features.automation_triggers` advertises the
supported types to clients.

- `automation-schedule.ts`: Intl-only wall-clock math in IANA zones. Skipped
  spring-forward times shift later; ambiguous fall-back times use their first
  occurrence. `latestWindowAtOrBefore` / `nextWindowAfter` use the local date's
  weekday. `automation-schedule.test.ts` covers offsets, DST and weekday edges.
- `automation-scheduler.ts`: worker step (scan at most every 15 s) that turns the
  latest due window of each enabled schedule rule into a delivery keyed by
  `scheduled_for`. Windows at or before the active revision's activation never
  run (including re-enable after pause); there is no catch-up, so downtime
  produces at most one delivery, `expired` if already past `latest_start_seconds`.
  Inserts recheck rule state under the owner lock and dedupe on the unique window.
- Admission builds trigger-specific input: schedule runs name the local window,
  the previous admitted window and the approved scopes; contact runs are
  unchanged. Policy checks contact lineage only for event deliveries and allow a
  missing grant for scope-free rules. `automationStartEvidence` returns no
  evidence block for schedule deliveries. The matcher ignores non-contact rules.
- Lists and detail add `next_run_at` for enabled schedule rules; delivery
  history adds `scheduled_for`.
- `automation-scheduler.test.ts`: isolated-schema PostgreSQL fixture for
  concurrent schedulers, expiry, paused/fresh rules, throttling, scope-free
  admission/policy/ceiling, previous-window text and pinned-grant failure.

Plan: [location and health agent data](../../../plan/location-and-health-agent-data.md).

## Health (phase 4)

- `health.ts`: validates `health.workout.v2`, `health.sleep_segment.v2` and
  `health.sample_deleted.v1` payloads (HealthKit UUID, times, import mode, source,
  device, kind fields) and projects them inside the processor's owner-locked job
  transaction. One row per owner and HealthKit UUID across devices and epochs;
  re-imports update the row but keep the first `import_mode`. Deletions live in
  `health_sample_deletion`, so a deletion that arrives before its sample still
  hides it. v1 health envelopes stay raw and unsupported. Previously unsupported
  v2 jobs are requeued by the existing recovery pass.
- `HealthQueries.workouts`: bounded (366-day) start-time window, optional
  activity filter, `order` asc (default) or desc, cursors bound to
  owner/window/filter/order.
- `HealthQueries.sleep` (92 days) returns complete nights for every local date
  from `from` to `to`; night D runs from noon on D to noon on D + 1 in the IANA
  zone.
  - Segments overlapping a night are clipped to it. A boundary sweep merges
    overlaps within a source, counting each instant once under its most specific
    sleep stage. Time in bed (`in_bed_minutes`, `stage_minutes.in_bed`) is the
    union of in-bed samples, measured independently of sleep stages.
  - Nights cut by `notBefore` (agent/app approved history) or still in progress
    are `complete: false` with `partial_reasons`.
  - Source choice follows `SLEEP_SELECTION_RULE`; every source's totals are
    listed in `sources`. Empty dates go in `nights_without_records`.
- Both return coverage with `last_received_at` and `read_access: unknown`.
  `HealthQueries.status` adds last-received times to `/api/data/status`.
- Agent grant: `health.read` scope plus `health_types` (`workouts`, `sleep`;
  default both, migration 0052). Commands `bud health workouts` and `bud health sleep` need
  the scope and the matching type, stay within approved history, and honor
  automation ceilings. Automation definitions may request `health.read`.
- App policies add `health_types` (defaulting to `[]`, so stored policies parse
  and hash identically); it must be non-empty exactly when `health.read` is
  requested. Routes `/api/app-data/health/{workouts,sleep}`; the backend helper
  allows those resources and the `timezone`/`activity_type` parameters.
- First-party routes `/api/data/health/workouts` and `/api/data/health/sleep`;
  `features.health_queries` is true.
- `health.test.ts`: payload validation plus an isolated-schema PostgreSQL
  fixture for processing, UUID dedupe, out-of-order deletion, cursors, owner
  isolation, night grouping, source choice and timezones.
- `example-app` shows the last 14 nights of sleep and 30 days of workouts when
  the app key includes them.

## Workout trigger (phase 5)

- `data_domain_event` has exactly one subject: `revision_id` (contact) or
  `workout_id` (migration 0053, FK to `health_workout`).
- `health.ts` publishes `workout.completed` under the processor's owner lock,
  with the shared publication sequence, when a workout row is first inserted from
  incremental collection and no deletion exists. Baseline imports, re-uploads
  (update, not insert) and already-deleted samples publish nothing.
- The `workout.completed` definition has a `workout_filter`
  (`activity_types`, empty = any; `min_duration_minutes`), a
  `max_event_age_seconds` (300 s–7 days, default 6 h from the agent tool) and
  requires `health.read`.
- `automation-matcher.ts` dispatches by event type, and only rules for that type
  see an event. For workouts it records suppressed deliveries for
  `sample_deleted`, `workout_filter_mismatch` and `event_too_old` (age from the
  workout's end against the database clock). The deletion lookup is a separate
  query, because Drizzle does not table-qualify columns inside selected `sql`.
- Admission requires the grant's `workouts` health type, a non-deleted workout
  within approved history (rule and grant, by workout start) and an unrevoked
  source, and builds the run input text.
- First start rechecks the deletion tombstone and the history bound under the
  owner lock. A run's start deadline is the earlier of publication plus
  `latest_start_seconds` and the workout's end plus `max_event_age_seconds`. Policy checks re-verify
  the type and lineage. `automation-workout-context.ts` adds first-start evidence:
  the workout record, plus location observations within 10 minutes of it when
  both the rule and grant include `location.read`.
- `automation-workout.test.ts`: isolated-schema PostgreSQL fixture for
  publication rules, filters, age, deletion before and after matching,
  admission, policy, evidence and withdrawn health types.

## Location capture (phase 6.1)

`location.ts` accepts `location.visit.v2` (adds `visit_key` and `phase`) as a
visit; both versions project into `location_observation`, and the raw event
keeps the key for the 6.3 visit projection. `repository.ts` status adds
`location { last_received_at, latest_visit_at, latest_point_at }`.
`location-status.test.ts` (isolated PostgreSQL) covers v2 projection and owner
isolation. Plan: [location for agents](../../../plan/location-agent-data/README.md).

## Visit names (phase 6.2; named by the service since Phase 11)

- **Source:** the service names visits with Geoapify (`visit-naming.ts`,
  `geoapify.ts`), because Apple's terms don't allow keeping Apple Maps data.
  The phone's `location.visit_named.v1` (MapKit lookups) is `unsupported` and not
  stored.
  - `VisitNaming` names visits started in the last 2 days with no name, or whose
    Geoapify name is older than their latest report (by `received_at`, the
    service clock), and foreground fixes once. It calls Geoapify outside any
    transaction, then upserts the name. A lookup that finds nothing waits 10
    minutes before retrying.
  - It runs every 2 seconds when `GEOAPIFY_API_KEY` is set; without one, visits
    stay unnamed. `DailyCredits` caps calls per UTC day (`GEOAPIFY_DAILY_CREDITS`).
  - A name holds Geoapify's address in the same keys (`full`, `short`, `city`,
    `city_with_context`, `region`, `region_code`) and the nearest named point of
    interest within 100 m (name, category, coordinate, distance).
- **`location_visit_name`** has one row per owner and key, with `source`
  (`geoapify`, or `apple` for older phone lookups, migration 0064) and a nullable
  `raw_event_id` (service names have none). `db:geoapify-visit-names` replaces
  Apple-sourced names, then deletes the rest; each environment needs approval.
- **Unknown places (Phase 12, `place-context.ts`):** a name also keeps `nearby`
  (migration 0065): up to 5 named places within the visit's accuracy (100–200 m,
  `nearbyRadius`), nearest first, never bus stops or bike-share docks (`NOT_A_STAY`), with the most specific Geoapify category, a readable
  `category_label`, and `place_id` and `cuisine` when known (Phase 13); and `address.area` (the neighbourhood). For a visit or fix not at
  a saved place, the agent gets `nearby_places`, `match` (`clear`: the nearest within
  the accuracy, at least 30 m, and the next further by at least the accuracy, at least
  10 m; `several`; `none_close`)
  with `match_note`, and on single visits (`recent`, visit-ended evidence)
  `earlier_visits`: completed visits within 50 m inside the approved history, with the
  place most often named among them when it's at least half. Visit-ended text adds a
  "Nearby …" and a "Visited within 50 m … before" reference line. Rounded app keys get
  none of these.
- **Search, don't guess (November 10):** the stored list is the nearest named places,
  which in a busy block crowd out the likely one (a school at 0 m; the cafe 30 m away
  wasn't listed). Unless `match` is `clear`, the single stored place is withheld:
  `place: null` (`likely_place: null` in visit-ended evidence) with a `next_step`
  (`SEARCH_STEP`) to run `bud places nearby` with the `visit_id` and categories that fit
  the question, the time and the duration. Visit-ended text adds "None of these is a
  clear match: …". The web and phone title such a visit by its street address with
  "Near A, B or C" under it. Stored names still serve the visit lists, trigger text and
  `earlier_visits`, which can't query.
- v2 visits require `visit_key`, which is stored on `location_observation`.
- `LocationQueries.list` and `contactContext` join names and present
  `visit_key`, `address` and `place`.
- `app-queries.ts` reduces names for `rounded_2_decimals` keys to
  city/region with no place.
- Tests: `location.test.ts` (parsing), `location-status.test.ts` (isolated
  PostgreSQL replacement and join) and `app-queries.test.ts` (rounding).

## Visits and recent location (phase 6.3)

- **`location_visit`** (migration 0055, backfilled) holds one row per owner and
  visit key. `projectVisit` merges reports during processing: earliest arrival,
  latest departure, and the coordinate from a completed report, then the most
  accurate one. An arrival's coordinate is usually a fix on the way in: of 64
  visits at saved places (to November 10) the completed point was nearer the stay
  in 45, the arrival in 10, in every accuracy band.
- **`LocationQueries.visits`:** windows of up to 31 days, `order` asc or desc
  (default desc), cursors bound to the window, order and policy. Visits are
  joined to names. A visit's `state` is `completed`, `in_progress` (no
  departure, under a day old), `left` or `end_unknown`.
- **Inferred ends (`inferVisitEnd`):** iOS can miss departures (November 9: a
  park visit, then one at Home, neither completed). A visit with no departure
  is `left` when later data shows the owner elsewhere, with `left { by,
  evidence, last_seen_at, max_duration_s, note }`:
  - `by` is the first accurate reading away from it (`reading_elsewhere`: a
    fix within 100 m or a point within 65 m accuracy, further than the
    combined accuracy and at least 100 m), else the arrival of the next visit
    elsewhere (`later_visit`). Later visits at the same spot (iOS can split a
    stay) don't end it: they count as sightings and the search continues past
    them (up to 50 later visits);
  - a reading away only counts after a reading at the visit or once the phone
    recorded the arrival, since iOS can report an arrival minutes early;
  - `last_seen_at` is the latest reading at the visit before `by`.
  `recent` treats a `left` visit as closed, like a completed one.
- **Labels for uncompleted visits (`visitPlaces`):** until iOS completes a visit its
  coordinate is usually a fix from the way in, so one that fits no saved place is
  labelled with a place presence recorded an arrival at from 2 minutes before to 5
  minutes after the visit's arrival, when it's within 100 m beyond that place's
  radius (November 10: 66 m short of Home, presence arrived 94 s later; it had read
  as a clear match for a cafe). Labels only; presence is unchanged.
- **`LocationQueries.recent`:** the latest in-progress visit, visit end or
  point, with age, `stale` after 2 hours, and a `notBefore` history limit.
- **`list`** accepts `kind: visits | points | all`.
- **Exposure:**
  - CLI commands `bud location recent` and `bud location visits` (`location.read`);
  - routes `/api/data/location/{visits,recent}`;
  - app operations and routes with shared precision rules (`restrict` in
    `app-queries.ts`).
- Test: `location-visits.test.ts`.

## Agent place tools (Phase 13)

- **`location_recent` freshness:** `recent_readings`, newest first: the newest
  observation, fixes (±100 m or better) and points (±65 m or better) from the 15
  minutes before it (`RECENT_WINDOW_MS`), with `speed_mps` from the raw payload
  when known, and the visit when it's the latest or the newest reading is within
  it. From them (`freshness`): `since` (the open visit's arrival, else the earliest
  of an unbroken run of readings within the combined accuracy of the newest),
  `moving` (a speed over 1 m/s or two readings further apart than their accuracy;
  null with one reading and no speed) and `now_note`. Rounded app keys get no
  `recent_readings`.
- **`places_nearby`** (`location.read`): around the latest location (the most
  precise recent reading, with `recent` reporting them all), a `visit_id` within
  approved history, or `latitude`/`longitude`. `categories` are Geoapify
  categories, `text` a name filter. `radius_m` 30–1000, defaulting to the
  accuracy (at least 30 m; 50 m around a coordinate). `Geoapify.searchNearby`
  splits categories into the two groups that mix (`categoryGroup`; both default
  groups without categories), with `conditions=named`, no bus stops, merged by
  distance, up to 10. Each place has `open_now` and `next_change` in the phone's
  time zone (`phoneTimeZone`).
- **`place_details`** (`location.read`): Geoapify Place Details for a `place_id`:
  address, categories, cuisine, hours with `open_now` in the place's time zone
  (else the phone's), website, phone, brand, takeaway, delivery.
- **Hours** (`opening-hours.ts`): `openNow` evaluates OpenStreetMap
  `opening_hours` with the `opening_hours` package (LGPL-3.0, unmodified
  dependency) at the place's wall-clock time; null when unknown or unparseable.
- Lookup failures are `place_lookup_failed` (503), or `place_lookup_unavailable`
  without a key. One credit per Places group or details call; nothing is cached.
- Guidance: the tool descriptions and the system prompt's PERSONAL LOCATION
  section: infer the place, state the assumption, ask only when it matters.
- Tests: `geoapify.test.ts`, `opening-hours.test.ts`, `location-freshness.test.ts`,
  `agent-queries.test.ts`, `location-visits.test.ts`, `app-queries.test.ts`.

## Place presence (phase 7)

- **`place-presence.ts`** keeps one presence state per owner and place
  (`place_presence`: inside or outside, since, `leaving_at`, `approaching_at`,
  linked visit).
  Geofence transitions (`location.region_transition.v1`) and visits both feed
  it under the processor's owner lock.
- **Publishing:** `place.arrived` and `place.departed` are published only when
  the state changes. Each change is a `place_presence_event` (source `region` or
  `visit`), which is the domain event's subject, so a rule runs once per
  arrival whichever signal comes first.
- **Rules:**
  - transitions older than the current state are ignored, but a visit
    overlapping the current stay links to it. One that ended before the stay
    began never links, and is unlinked when its completion shows that;
  - initial geofence reports, and reports from before the place was last
    moved, set state without publishing;
  - a region exit waits in `leaving_at`. Re-entry within 3 minutes (by source
    time) cancels it; a later re-entry publishes the departure and a new
    arrival. That holds even if both are processed before settling, or the
    re-entry is processed first (`last_entered_at`). Otherwise
    `PlacePresence.settleDepartures` (in the automation worker) publishes it;
  - a completed visit is a confirmed departure and publishes at once;
  - a different visit arriving during a stay starts a new stay, if the stay
    came from a visit or a geofence stay is over 12 hours old (its exit was
    missed);
  - moving or resizing a place deletes its presence;
  - each region report carries the `geometry_revision` its geofence was
    installed for (`place.geometry_changed_at` in ms, shown in place
    responses). Reports for a superseded revision are ignored, so the old
    boundary can't trigger the edited place.
- **Readings (phases 7.1–7.2):** `classifyReading` puts a precise reading
  against a place's own radius `r` (not the 100 m geofence). With distance `d`
  and accuracy `a`, it's one of:
  - **definitely inside:** `d + a ≤ r`, and no nearer saved place also contains
    it;
  - **definitely outside:** `d − a > r`;
  - **uncertain:** in between;
  - **unknown:** coarser than 100 m.

  Arriving needs the whole error circle inside, and leaving needs it wholly
  outside.
  - **Region reports** carry their wake reading as `fix`. A report without one,
    or with an unknown one, trusts the geofence.
    - Entered: definitely inside starts an arrival (below); otherwise
      `approaching_at` is set.
    - Exited: definitely outside starts the departure wait; otherwise it's
      ignored.
    - Initial: inside only if definitely inside.
  - **Re-delivered reports** (same place, revision and `occurred_at` as an
    earlier one, whatever `initial` says) are ignored. The first recorded wins.
  - **`applyReading`:** every reading counts for each place the owner is
    inside or approaching. That means the wake reading for the other places,
    `location.fix.v1`, and significant-change points at 65 m or better.
    - Definitely inside a place the owner isn't at: an arrival, whether or
      not it was approaching, once confirmed. A delayed reading older than a
      confirmation at a nearby place (within 1 km) doesn't arrive. Approaches
      stay until the geofence exits, as a hint for agents.
    - **Arrival wait** (`ARRIVAL_CONFIRM_MS`, 30 s): walking past a place can
      put one reading inside it. The first definitely-inside reading sets
      `arriving_at` and `arriving_event_id`. A second one at least 30 s from
      it, in either order, that shows the owner stopped (speed under 0.5 m/s,
      or without a speed, within 15 m of the first), publishes the arrival at
      the earlier time (source
      `region` if it was this place's own geofence report, else `reading`). A
      definitely-outside reading, a definitely-inside reading at another
      place, or an outside geofence exit cancels it, unless that exit is this
      place's own and at least 5 minutes later (`ARRIVAL_STAY_MS`): then it
      arrived at the first reading, and the exit starts the departure wait.
      Visits, and geofence entries without a usable reading, arrive at once.
    - Inside with a departure pending, and definitely inside: a re-entry.
    - Inside, and definitely inside another place: departed at once (with a
      pending exit's earlier time, if any), since the owner is confirmed
      elsewhere. Geofence exits can lag by many minutes.
    - Inside, and definitely outside: the departure wait starts at the
      reading's time, unconfirmed (`leaving_confirmed` false). It settles only
      once a second outside reading at least 30 s later, or a geofence exit,
      confirms it; an inside reading first ends it with no departure. A
      geofence exit's wait is confirmed from the start. A visit completion or
      a reading inside another place still departs at once (at an unconfirmed
      wait's time only if it was within 3 minutes).
    - Departures are applied before arrivals. A region exit applies to its own
      place first, so the exit time is kept.
    - **Inside evidence:** a definitely-inside reading while inside, from any
      source (including a geofence exit whose reading is still inside), is a
      re-entry when a departure is pending. Otherwise it still raises
      `last_entered_at`. A delayed exit or reading from before it
      can't then publish a departure; one more than 3 minutes older publishes
      a departure and a return.
  - **Visits** are at one saved place (`placeOfVisit`): of the places they fit,
    the one where presence had the owner longest during the visit (stays the
    visit started don't count), else the nearest (`visitPlace`). Places can be
    closer together than a visit is accurate, and iOS can merge stays at both
    into one visit. The same rule applies to rule place filters, messages,
    evidence and places listed in query results.
  - **Visit completions** end the stays they confirmed (`visit_id`), even when
    the completed report's revised coordinate no longer matches the place.
  - **`leaving_event_id`** keeps the exit (a region report or a reading), so a
    settled departure has its evidence and source.
  - **Replayed significant-change points** (same time and coordinate) aren't
    stored again.
  - **Processing order:** an owner's due jobs run in the order their events
    happened (`occurred_at`, then `recorded_at`), not of receipt. A batch's job
    IDs share a millisecond, so their order within it was random, and presence
    decisions depend on order. The phone uploads its oldest pending events
    first. A completed visit counts at its departure (`departure_at`, when valid:
    `pg_input_is_valid`), the latest moment it describes; at its arrival, a
    backlog's long visit applied its departure before the readings from during it
    and merged two stays (November 6, `debug/2026-11-06-walk-presence.md`).
- **Follow-up answers (`follow-ups.ts`, phase 7.2):** a batch with a tagged
  region report (`follow_up_id`) or follow-up readings (`location.fix.v1` with
  `follow_up: { id, place_id, geometry_revision, transition }`) gets
  `follow_ups` in its ACK: per follow-up ID, `settled` or `open`. Answers are
  keyed by follow-up, not place, so a late answer for an earlier follow-up
  never stops a newer one.
  - The upload handler first drains that owner's pending jobs inline, so
    presence reflects the batch. The whole step is bounded to 2 s: past that,
    the ACK goes without `follow_ups` and the work continues in the background.
  - **After an entry:** open while an arrival waits for its second reading;
    settled once inside with no departure pending, or once
    the owner is confirmed at another place within 1 km since the report, unless
    this follow-up's newest reading with a speed shows the owner moving
    (`STOPPED_MPS` or more): walking between two nearby places, a reading still
    inside the one being left mustn't stop the follow-up for the other.
    Open while a departure is pending (the previous stay doesn't confirm the
    return), while the place is approaching, or until this
    follow-up's own geofence report (matched by `follow_up_id`) has been
    processed. The phone's first reading can arrive before the report, which
    waits for its wake reading.
  - **Superseded geometry:** a follow-up for another geometry revision is
    settled.
  - **After an exit:** open while it's inside with no confirmed departure wait.
  - Unknown places are settled. Without the inline processor (injected route
    tests), it's omitted.
- **`location.follow_up.v1`** (iOS diagnostics: how a follow-up ended, its mode
  and readings) is stored raw and not processed.
- **`visit.ended`** stays visit-based. The matcher, admission (text says how
  the change was detected, with the reading's distance and accuracy when there
  is one), policy and evidence (`transition` with its `reading`, optional
  `visit`) read the presence event.
- Tests: `place-presence.test.ts` and `automation-places.test.ts`.

## Fixes (phase 6.5)

- **`location.fix.v1`:** a one-off precise position the phone takes when Bud
  comes to the foreground. It's stored in `location_observation` as kind `fix`.
- **Naming:** its `fix_key` (`fix:<uuid>`) goes in the `visit_key` column. That
  column holds the naming key for both visits and fixes, so the service's name
  for the key names the fix through the same join.
- **`recent`:** considers fixes alongside points, and reports `kind: fix` with
  its address and saved `places`.
  - `age_seconds` and `stale` always measure time since the phone observed the
    location. An in-progress visit counts from its arrival, not from now.
  - The newest observation wins: a fix, a coarse point or a visit report. A
    newer fix or point within the combined accuracy (at least 100 m) of an
    in-progress visit adds `within_visit` (the visit and its arrival time).
- **Other queries:** `timeline_query` `kind: points` and the status
  `latest_point_at` include fixes. App keys round fixes like any other
  location.
- Test: `location-visits.test.ts` (near and far fixes, names, invalid keys).

## Places and location triggers (phase 6.4)

- **`place`** (migration 0056): owner, name, centre, radius 50–2,000 m, note,
  `created_by` (`user` or `agent`), `geometry_changed_at` and a soft
  `deleted_at`. `address` (0063, Phase 10): the address the user gave or picked,
  up to 300 characters; blank clears it. Changing only the name, note or address
  keeps presence. Moving more than 50 m (`ADDRESS_DROP_M`) without an `address`
  clears it; the editors drop it themselves and send what the user kept. `places.ts` holds `Places` (list, create with a 200-per-owner
  limit under the owner lock, update, delete) and the matching helpers.
- **Matching:** a visit is at a place when its coordinate is within the radius
  plus the visit's accuracy, capped at 200 m. Places can overlap.
- **Labels:** `visits` and `recent` add `places` (`id`, `name`) to each visit.
  App keys with `rounded_2_decimals` get an empty list.
- **Exposure:** `/api/data/places` (GET, POST, PUT `/:id`, DELETE `/:id`), and
  the CLI commands `bud places list` and `bud places save`. Both require
  Location. Saving also needs a separate owner decision and a human-origin
  turn. It accepts coordinates or a visit within approved history.
- **Place questions (Phase 9):** for an address, a business or a move, agents
  ask an `ask_user_questions` `place` question instead. The user places the pin
  on a map (search stays on the device or in the browser), and accepting the
  answer saves it in the same transaction (`savePlaceAnswers` in
  `user-question-repository.ts`): a new place saved by the user, or the asked-about
  place updated with only what changed. The answer's `address`, the one the user
  accepted, is saved with it.
- **Visit-ended times:** at a saved place, the message uses Bud's own stay there that overlaps the
  visit most, when it differs from the visit by more than 2 minutes (iOS can merge stays at nearby
  places into one visit), and gives iOS's times in the reference. Stays a visit started don't count.
- **Addresses in messages (Phase 10):** a saved place's address is the user's and
  wins over reverse geocoding: "Home is at … (the user's saved address)." on
  arrivals, departures and visit ends, and `address` on the evidence's `place`,
  `saved_places_at_visit` and the `places` on visits and `recent`. Without one, a
  visit end at a saved place says "Home's nearest address from Apple Maps is …". A failed save (deleted place, limit)
  refuses the answer with 409 and the prompt stays.
- **Place search (Phase 11):** `GET /api/places/search?q=&near=lat,lon` searches
  Geoapify (autocomplete, which includes businesses) for the pin editors, 60 a
  minute per owner, and answers `{ results, attribution }`. 503
  `place_lookup_unavailable` without a key. Results can be kept, so a chosen
  result's address can fill a place's Address field.
- **Maps:** `GET /api/maps/token?origin=` (`maps.ts`) issues a 30-minute MapKit
  JS token (ES256 JWT from the team's Apple Maps key, `APPLE_MAPS_KEY_ID`,
  `APPLE_MAPS_TEAM_ID` or `APNS_TEAM_ID`, `APPLE_MAPS_KEY_FILE` or
  `APPLE_MAPS_PRIVATE_KEY`) for a trusted web origin. 503 `maps_unavailable`
  without a key; 400 `invalid_origin` otherwise.
- **Publication:** `projectVisit` calls `publishVisitEvents` for v2 visits
  under the processor's owner lock. When a visit first appears with an arrival
  it publishes `place.arrived` per matching place, unless a precise reading in
  the visit's first 5 minutes, within 1 km of the place, puts the owner
  definitely outside it (walking past; `outsideDuringVisit`). When it first completes it
  publishes `place.departed` per matching place, then `visit.ended`.
  - Only places whose `geometry_changed_at` is at or before the visit's start
    count, so saving, moving or resizing a place never acts on a visit already
    under way.
  - `data_domain_event.visit_id` and `place_id` are the subject; unique indexes
    on (visit, type, place) and (visit, type) for `visit.ended` make
    re-uploads no-ops.
- **Rules:** `place.arrived` and `place.departed` need `place_trigger.place_ids`
  (1–20). `visit.ended` takes `visit_filter` (place IDs, empty for anywhere, and
  a minimum duration). All need `location.read` and `max_event_age_seconds`
  (defaults: 1 hour for arrive/leave, 6 hours for visit-ended).
- **Matcher:**
  - place rules match only their places; a deleted place is `place_deleted`;
  - a filter miss is `visit_filter_mismatch`;
  - age (from arrival or departure) past the maximum is `event_too_old`;
  - the first start is bounded by that time plus the maximum age.
- **Admission and start:**
  - admission rechecks history (`history_outside_grant`) and the place
    (`place_unavailable`), and writes "Arrived at …", "Left … after N
    minutes there" (the stay from the place's previous arrival, else its
    visit) or "A visit at … ended …" (the saved place's name when the visit
    is at one, with its address in the reference) with the visit ID. A visit end
    waits (`visit_naming_pending`, up to 60 s after publication) until the
    visit has a name from after it ended: the phone names it again at iOS's
    final coordinate, and that can be processed after the completion;
  - the policy check fails a run whose visit disappeared;
  - `automation-visit-context.ts` adds visit evidence at first start: times,
    coordinate, accuracy, address, likely place, the trigger place, saved
    places at the visit, and delay.
- Test: `automation-places.test.ts` (isolated PostgreSQL).

## Device diagnostics (bud-mobile Phase 3)

Design: bud-mobile `design/diagnostics-upload.md`; plan: bud-mobile
`plan/diagnostics-logging/phase-3-diagnostics-upload.md`. The phone's diagnostics journal
(content-free log entries), sent when the phone's sharing setting is on: local builds and
verified `@magicloops.dev` accounts by default, everyone else opts in. The service always
accepts.

- **`POST /v1/diagnostics/batches`** (`routes.ts`): ingest auth and `X-Installation-Id`;
  gzip JSON Lines (`diagnostics.ts`, `parseDiagnostics`): a `bud.diagnostics.v1` header with
  the journal's ID, then `launch` and `entry` lines (`seq`, `at`, `uptime`, `launch`, `state`,
  `area`, `level`, `event`, `fields`). Answers `{ acked_through_seq, accepted, duplicates,
  rejected, retry_after_s }`; `acked_through_seq` covers every entry line (stored, duplicate or
  rejected). One upload per owner at a time (`429 upload_busy`); 100,000 entries per
  installation per UTC day (`429 daily_limit`). Limits: 256 KB compressed, 4 MB decoded, 1,000
  entries, 40 fields, 128-character strings, 30 days back, a day ahead.
- **Validation:** `area`, `event`, `state` and field keys are tokens; field strings must be
  tokens, Bud-generated IDs, route templates, timestamps or ID lists (the phone's `LogField`
  rules), else stored as `"invalid"`; nested values are `"invalid"`. Bad lines are counted, not
  stored.
- **`DELETE /v1/diagnostics`:** deletes this installation's entries and launches.
- **Tables** (migration 0066): `device_diagnostic_entry` (unique owner, installation, journal,
  seq; indexes on owner/at, owner/area/at, and GIN `jsonb_path_ops` on `fields`) and
  `device_diagnostic_launch` (owner, installation, launch ID; an `unknown` reason is filled in
  by a later upload). Owner foreign keys cascade.
- **Retention:** indefinite for now (TODO.md: set a limit before public launch).
- **Access:** not exposed to agents, app keys or the web. Read with SQL or
  `pnpm db:diagnostics` (`scripts/diagnostics.ts`, `diagnostics-report.ts`): timeline, errors,
  summary, and a batch's phone entries with the service's `data_event` rows for it.
- Tests: `diagnostics.test.ts` (parser, the phone's fixture `fixtures/diagnostics-upload-v1.jsonl`,
  budget, routes, storage, report).

## Machine and Bud split (agent architecture phase 2a)

An automation definition's `bud_id` is the agent Bud. The split migration rewrote it in
`automation.draft`, `automation_revision.definition` and `automation_proposal.definition`
and marked pending bootstrap proposals stale. A machine-local model in a definition is
valid when its machine is granted to the definition's Bud. App data requests record the approved
`machine_id`. `AppKeys.bindings` checks that the Bud still has a grant on that
machine. Web backends also require the original owner's enabled, unexpired
private site on that machine. Standalone jobs have their own reviewed
installation and key. Restoring a binding can unblock an installed key.
Revocation is permanent.

## Bud and machine consent

- `bud-access.ts` resolves the owner's active Buds, source switches, account limits,
  machine grants, live share counts, enabled rules and open source requests.
  `GET /api/data/bud-access` accepts an optional `bud_id`. `PUT` accepts
  `{ decisions: [{ bud_id, source, allowed, grant_ids, review }] }` as an atomic batch.
  A positive decision needs at least one current grant. Removing access supplies none.
  The viewer supplies ownership through authentication. Unknown Buds return 404.
- Under the owner lock, resolve the Bud and grants again, check the review digest,
  increment the Bud/source version and append the owner decision. Conflicts return 409.
  Allow adds a missing account scope, preserving field, type and history limits.
  Machine-only edits leave the account version unchanged. Settings leave collection
  separate. The chat Allow route takes one matching decision and enables collection.
  A phone response can settle the request but cannot grant access.
- Migration 0096 gives existing Buds version zero only for the owner's existing scopes.
  All three sources require a reviewed, positive version for agent and trigger reads. Terminal delivery
  always requires a reviewed selection with the current grant UUID. Removing and
  regranting a machine cannot restore the old selection. App keys have separate authority.
- `triggerAllowed` checks event sources or the scopes requested by a schedule.
  Data-free schedules keep running. A disabled required source stops new work with
  `data_permission_changed`. Optional workout location is omitted. Agent contact
  proposal matching, counts and review use the permitted field projection. Owner
  browsing retains full fields.
- `access-log.ts` uses one request ID across source rows. Trigger evidence records
  actual counts and all contributing rules, including existing-contact groups, in the
  start transaction. Log failure prevents release. Historical attribution can be null.
  Bud changes include the number of selected machines. No query text or results belong
  in the access log.
- `bud-access.test.ts` exercises 0096 on populated tables, authenticated owner isolation,
  competing saves, changed defaults, clone isolation, grant replacement and revocation.

## Contacts CLI reads

`agent-access.ts` shares source, scope, Bud version and event construction
across [CLI reads](../agent/data-cli.ts).
`agent-queries.ts` runs the same owner-scoped, field-filtered queries on
the caller's transaction. `contact-queries.ts` bounds pages by serialized
whole rows. CLI cursors authenticate the last returned ID with an HMAC over
the owner, query, projection, grant, policy versions and automation context.
History is evaluated again on every page.

`sources.ts` and `bud-access.ts` require review for version-zero Contacts, Location and Health
permissions even for trigger evidence and combined location context.
`automation-policy.ts` checks the approved rules and evidence. Preflight
waits for a selected machine with CLI v10. Missing consent or a removed
selection requires owner review. New CLI reads commit their access event
before release. [Rollout and limits](../../../plan/skills-and-cli/phase-6b-contacts.md).

## Phase 6c · Location and places

- `bud-access.ts` accepts the optional Location decision `can_save_places`
  for owner settings. Chat approval grants reads only. Saving needs an
  explicitly authorized machine and a human-origin invocation. The owner
  can edit agent-created places through the usual Places routes.
- `location.ts` bounds complete rows, checks the start of linked visits and
  filters older observations and hidden contact detections. Combined queries
  require both sources and record one access event per source with a shared
  request ID. `app-queries.ts` independently selects the fields a rounded key
  receives, including nested visit and recent evidence.
- `agent-queries.ts` binds the CLI query to the caller's database and provider.
  `geoapify.ts` shares the default per-process credit allowance. Guarded
  calls check authority and log each outbound attempt before sending.
  `visit-naming.ts` checks the owner's enabled Location setting and change
  time before every call and before storing a result. The backfill uses the
  same checks. A later retry requires a current enabled setting.
- `automation-trigger-text.ts` limits the fallback phone time zone for
  nearby and details results to the approved history window.
- `automation-policy.ts` checks machine readiness per required CLI source.
  Optional workout enrichment stays optional. See [Phase 6c](../../../plan/skills-and-cli/phase-6c-location.md).

## Phase 6d · Health CLI

- `bud-access.ts` checks the specific Health type in the owner grant for
  every CLI authorization and before matching a workout. All source grants
  now require a positive version. App keys keep their independent policy.
- `agent-access.ts` intersects the Health type with the rule. A workout
  trigger cannot authorize sleep. `agent-queries.ts` constructs HealthQueries
  on the caller's connection. The same query projections serve the app API.
- `health.ts` pages workouts by start and ID, and CLI sleep by calendar night.
  Sleep intervals are clipped at local noon and the approved cutoff. The
  interval sweep tracks overlapping stages without rescanning all samples.
  Missing dates advance the cursor. `contracts.ts` shares whole-row byte
  bounds with Location. The app sleep response stays unpaged.
- `automation-policy.ts` requires an online approved Health CLI for required
  Health access, and checks workout lineage, deletion, type and history on
  resume. `automation-workout-context.ts` excludes earlier visits and
  omits optional location evidence when permission is unavailable.
- [Validation](../../../debug/phase-6d-validation.md) covers DST, missing
  nights, restricted types, resumed automation runs and CLI release.
