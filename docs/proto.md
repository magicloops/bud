# Bud Protocol

## Machines and Buds — 2026-12-01 (phase 2a)

The old `bud` (a claimed daemon install) is now two things. A **machine** is the
install: it keeps its id (`b_<ULID>` for machines claimed before the split,
`m_<ULID>` after), OS, capabilities, status and credentials. A **Bud** is the
agent a thread talks to (`bud_<ULID>`): a name, an accent colour and the
machines it has been granted. In REST and SSE, `bud_id` always means the agent
Bud and `machine_id` always means the device. On the daemon wire the device's
id is still called `bud_id` until the daemon is upgraded (§5, §6).

**Buds**

`GET /api/buds` returns the viewer's Buds in creation order:

```json
[{
  "bud_id": "bud_01H...", "name": "laptop", "accent_color": "oklch(0.70 0.25 330)",
  "created_at": "2026-05-26T22:48:20.000Z",
  "default_machine_id": "b_01H...",
  "machines": [{ "machine_id": "b_01H...", "name": "laptop", "os": "macos", "arch": "arm64",
    "version": "0.4.1", "tags": [], "capabilities": {}, "status": "online",
    "last_seen_at": "2026-05-26T22:48:20.000Z", "created_at": "2026-05-26T22:48:20.000Z",
    "is_default": true }]
}]
```

`default_machine_id` is the machine tools use when a call names none; it is
null for a Bud with no machine. `PATCH /api/buds/:bud_id` takes
`{ "name"?, "accent_color"? }` and returns the same shape. Another user's Bud
is `404 bud_not_found`.

**Machines**

`GET /api/machines` returns the viewer's machine inventory: the machine object
above plus `bud_ids`, the Buds granted it (possibly empty). Device routes are
addressed by machine and authorize the machine's owner; another user's machine
is `404 machine_not_found`:

- `GET /api/machines/:machine_id/sessions` lists the machine's open terminals
  with `thread_id`, `bud_id` and `thread_title`, plus `machine_online`.
  `DELETE /api/machines/:machine_id/sessions/:session_id` closes one and
  returns `closed_on_machine`.
- `proxy-sessions`, `proxied-sites`, `file-sessions`, `browser`,
  `browser/lifecycle` and the `browser/state` stream are under
  `/api/machines/:machine_id/…`.

A thread-derived resource (a file or proxy session created with `thread_id`, a
thread web view, a browser workspace) also requires that the thread's Bud holds
a grant to the machine. Owning both is not enough.

**Thread routes**

- Thread rows keep `bud_id` (the agent Bud). Each entry of `terminals` adds
  `machine_id`. Terminal objects serialize `machine_id`.
- `POST /api/threads/:thread_id/terminals` opens on the default machine of the
  thread's Bud and can fail with `409 no_machine` or `409 machine_not_granted`.
- `POST /api/threads/:thread_id/files/open` resolves the machine from where the
  link's message was produced: the recorded `path_context.machine_id` while
  still granted; for a stamp with a working directory and no machine, the
  machine the Bud was made from; with no path context, the Bud's default
  machine. It answers `424 FILE_MACHINE_UNAVAILABLE` rather than opening the
  same path on another machine.
- Local model ids are `machine-local:<machine_id>:<served id>`. A model is
  usable by a thread only while its machine is granted to the thread's Bud.
  `/api/models` reports `source: { "kind": "bud_local", "machine_id" }`.
- The invocation status `waiting_for_bud` is `waiting_for_machine`.

**Device claim**

The public claim flow reports `approved_machine_id`. Approval returns
`{ "status": "approved", "machine_id", "bud_id" }`, where `bud_id` is a Bud that
can use the machine, or null. A newly claimed machine that no Bud can use gets
a Bud of its own, named after it. The daemon-facing poll still returns
`bud_id`.

**Buds, grants and machines (phase 2b)**

- `POST /api/buds` `{ "name"?, "accent_color"?, "machine_id"?, "default_model"?,
  "default_reasoning_effort"? }` creates a Bud (`201`), with `machine_id` as
  its default machine when given. A new account already has one Bud named
  "Bud" with no machine.
- `PATCH /api/buds/:bud_id` also takes `default_model` (null clears it) and
  `default_reasoning_effort`. Buds serialize both. A thread created with no
  model of its own copies them at creation.
- `DELETE /api/buds/:bud_id` deletes the Bud and its threads and removes its
  grants. Machines are not deleted. Returns `{ "ok", "bud_id",
  "threads_deleted" }`.
- `POST /api/buds/:bud_id/clone` `{ "creation_key"? }` clones a Bud (`201`,
  or `200` on a retry with the same key): a new Bud with the source's colour,
  default model and machine grants, named "<name> copy". It has no threads and
  changes independently afterwards. Buds serialize `cloned_from_bud_id` and
  `listed`.
- Bud content (`BUD.md` and skills), owner only; another user's Bud is `404`
  `bud_not_found` on every route. Commit ids are 40-character git ids, and one
  that is not in this Bud's history is `404` `commit_not_found`.
  - `GET /api/buds/:bud_id/content` → `{ "commit", "bud_md", "files":
    [{ "path", "size", "executable" }], "skills": [{ "name", "description",
    "valid", "problem", "files" }], "built_in_skills": [{ "name",
    "description", "replaced" }] }`. `commit` is null and the Bud's own parts
    empty for a Bud with no content yet. A skill with `valid: false` has a
    missing or malformed `SKILL.md`; `problem` says why and the Bud is not
    shown it. `built_in_skills` are the skills every Bud has; `replaced` is
    true when this Bud has its own skill of that name.
  - `GET /api/buds/:bud_id/content/file?path=&commit=` → `{ "commit", "path",
    "content" }` (the current commit by default); `404` `file_not_found`.
  - `PUT /api/buds/:bud_id/content` `{ "expected_commit": <id or null>,
    "changes": [{ "path", "content": <text or null to delete>,
    "executable"? }], "summary"? }` → `{ "commit", "parent",
    "changed_paths" }`. `409` `{ "error": "stale_commit", "commit" }` when the
    content has changed since `expected_commit`; nothing is written. `400` with
    `error` and `message` when the change is refused (`invalid_path`,
    `file_too_large`, `not_text`, `too_many_files`, `too_many_skills`,
    `invalid_skill`, `catalog_too_large`, `no_change`). A skill a change
    touches must afterwards have a `SKILL.md` whose frontmatter has `name`
    equal to its directory and a `description` of at most 1,024 characters. Only `BUD.md` and `skills/<name>/…` may be written.
  - `GET /api/buds/:bud_id/content/log?before=&limit=` → `{ "commits":
    [{ "commit", "parent", "summary", "actor": "agent" | "user" | "unknown",
    "thread": { "thread_id", "title" } | null, "restores", "committed_at",
    "changed_paths" }], "next_before" }`, newest first. `thread` is set for an
    agent's change while that thread exists.
  - `GET /api/buds/:bud_id/content/commits/:commit` → that entry plus
    `"files": [{ "path", "status": "added" | "modified" | "deleted",
    "patch" }]`, a unified diff against the parent.
  - `POST /api/buds/:bud_id/content/restore` `{ "commit",
    "expected_commit" }` → a new commit with the earlier commit's content;
    `409` `stale_commit` and `400` `no_change` as for `PUT`.
  - `503` `content_unavailable` when the content store cannot be reached.
- Agent tool row `skill_load` carries `kind: "bud_content"`, `ok`, and on
  success `name`, `source` (`"bud"` or `"built_in"`), `description`,
  `instructions`, `files` and, for the Bud's own skill, `commit`. `error` is
  `skill_not_found` (with `available`) or `invalid_skill`.
- Historical tool rows `bud_read` and `bud_apply_patch` carry `kind:
  "bud_content"`, `ok`, and on success `bud_id` and `commit` with `files` or `path` and
  `content` (read), or `changed_paths` and `note` (patch). A refused patch has
  `error`, `message`, and for `patch_does_not_apply` also `head` and
  `current_files`.
- `POST /api/threads/:thread_id/fork` `{ "creation_key"? }` forks a thread
  (`201` `{ "thread_id", "thread" }`, `200` on a retry): a new thread on the
  same Bud whose model context continues from the source's conversation at that
  moment. It captures the Bud's published revision during creation. A retry
  preserves that snapshot. The source checkpoint bounds inherited history.
  No rows are copied and the fork's own transcript starts empty; it has
  no terminal until it opens one, and it can be created with no machine at
  all. Threads serialize `forked_from_thread_id`, `created_by_thread_id` and
  `listed`. "Fork" always means a thread and "clone" always means a Bud.
- **Agent-started threads (phase 3b, 3c).** A thread an agent starts is a
  normal thread with `created_by_thread_id` set and `listed: false`; a Bud an
  agent creates is `listed: false`. Unlisted threads and Buds are absent from
  `GET /api/threads`, the list feed, unseen counts and push, and from
  `GET /api/buds` unless `?include_unlisted=true`. They stay reachable by id.
  - `GET /api/threads/:thread_id/started` returns `{ "threads": [...] }`: the
    threads that thread's agent started, each a list row plus `state`
    (`queued`, `working`, `waiting_for_you`, `waiting_on_thread`,
    `needs_review`, `finished`, `failed`, `stopped`, `idle`) and
    `started_count`.
  - `PATCH /api/threads/:thread_id/listed` `{ "listed" }` and
    `PATCH /api/buds/:bud_id` `{ "listed" }` list or unlist. Listing a thread
    also lists its Bud, since a listed thread on an unlisted Bud would be in
    no list. Thread list rows carry `in_list` (thread and Bud both listed).
  - `POST /api/threads/:thread_id/cancel` (Stop) also stops the threads that
    thread started, and theirs, except any started with `stop_with_me: false`,
    and cancels that thread's pending `thread_wait`s (nothing is delivered
    after Stop). A follow-up message does neither. A thread stopped this way, by another thread or by the waiting strip, also
    has ctrl+c sent to each of its terminals with a command still running; the
    thread's own Stop leaves its own terminals alone. `DELETE /api/threads/:id`
    cancels the thread's pending waits, and a wait for work on it delivers
    that work as `deleted`.
  - An input from another thread's agent is a message row with `role:
    "system"`, `display_role` set to the sending Bud's name, and metadata
    `origin: "agent"`, `source_thread_id`, `source_invocation_id`,
    `source_bud_id`, `source_bud_name`. `agent_invocation.origin` is `agent`.
  - New work uses [delegation commands](#delegation-commands).
    Historical tool rows `thread_start`, `thread_send`, `thread_wait`, `thread_stop` and
    `bud_list` carry `kind: "thread"`, `ok`, `summary`; start, send and stop
    name the other `thread_id` and `bud_id` (start and send also
    `invocation_id`). A wait carries `status` (`finished`: the results are in
    the row; `waiting`: they will be delivered), `until` (`all` | `first`),
    `thread_wait_id` when waiting, and `threads`: per target `thread_id`,
    `bud_id`, `title`, `invocation_id`, `status` (a finished invocation status,
    `deleted`, or `running`), `reason`, `summary` and `final_message`. A wait
    for exactly the same target invocations with the same `until` as one of the
    thread's pending waits returns that wait (same `thread_wait_id`) with
    `already_waiting: true`, and its results are delivered once; a wait that
    only overlaps is a wait of its own.
  - A delivery (phase 3b) is an `agent`-origin message row in the waiting
    thread (attributed to the first finished target) with metadata
    `kind: "thread_wait_delivery"`, `thread_wait_id`, `call_id`, `until` and
    `threads` (per target `thread_id`, `bud_id`, `title`, `invocation_id`,
    `status`, `reason`; the final messages are in the content). It starts a
    turn like any other input. A thread that is idle with a pending wait has
    the started-thread state `waiting_on_thread`.
  - `GET /api/threads/:thread_id/waits` returns `{ "waits": [{ wait_id,
    call_id, until, created_at, threads: [{ thread_id, bud_id, title,
    invocation_id, state }] }] }`: the thread's pending waits, oldest first.
    `state` is `queued`, `working`, `waiting_for_you`, `needs_review`,
    `finished`, `failed`, `stopped` or `deleted`.
  - `POST /api/threads/:thread_id/waits/stop` `{ "thread_id"? }` stops one
    awaited thread, or with no `thread_id` every unfinished one, outright: its
    unfinished work is canceled (running work interrupted) and the threads it
    started with `stop_with_me` stop too, and a command still running in
    any of their terminals gets ctrl+c. Nothing is sent to it. Only a thread
    still queued, working or waiting for its owner in one of this thread's
    pending waits can be named; anything else is `404
    awaited_thread_not_found`. Returns the waits as `GET` does. The wait
    delivers as usual once its condition is met, reporting stopped threads as
    `canceled` with reason `user_canceled`.
- `PUT /api/buds/:bud_id/machines/:machine_id` `{ "is_default"? }` grants a
  machine the viewer owns to a Bud the viewer owns, or moves the default. A
  Bud's first machine is its default. `DELETE` on the same path removes the
  grant (`404 grant_not_found` if there is none). Both return the Bud.
- `DELETE /api/machines/:machine_id` removes a machine from the account. Every
  Bud loses its grant; no Bud and no thread is deleted.
- Removing a grant (or deleting the Bud or the machine) ends what that Bud's
  threads hold on the machine: terminals are closed, file and proxy sessions
  created through those threads are revoked with reason `grant_removed`
  (`bud_deleted`, `machine_deleted`) and an attached stream ends with an
  error, thread web views for sites on the machine are detached, and browser
  workspaces are closed. Other Buds' resources on the machine, and anything
  the owner opened on it without a thread, are untouched. Adding the grant
  back revives nothing.
- Claiming a machine creates no Bud. `POST
  /api/device-auth/flows/:flow_id/approve` takes `{ "bud_id"? }`, and `POST
  /api/device-install-claims` takes `{ "bud_id"? }` (serialized as
  `grant_bud_id`): the machine is granted to that Bud.
- The owner feed `/api/me/thread-list/stream` adds the event
  `machine_presence` with `{ "machine_id", "status": "online" | "offline" }`,
  sent only to the machine's owner.
- Agent tools: `terminal_open` takes an optional `machine` (a machine name).
  When a Bud has more than one machine, `terminal_list` results add
  `machines: [{ machine, os, status, default }]`, terminal entries add
  `machine`, and `terminal_send` / `terminal_observe` / `terminal_wait`
  results add `machine`. With one machine nothing is added.

**Daemon wire (phases 2b and 2c)**

- The machine's id is `machine_id` in `hello`, `hello_proof`, `hello_ack`,
  `reconnect_report`, `data_attach` and the device-auth poll response. Daemons
  released before this call it `bud_id`. During the rollout the service reads
  either name on every one of those frames and sends both in `hello_ack`,
  `data_attach_ack` and the poll response; a daemon reads only its own name.
  The typed envelope fields keep their numbers, so the binary form is the
  same for both. Sections 5 and 6 below still show `bud_id` in older examples.
- `terminal_close` is answered with `terminal_status`:
  - `{ "state": "closed", "info": { "close_confirmed": true, "holder":
    "killed" | "none" } }` once the daemon has found the session's holder
    process through its on-disk registry, killed it and seen it exit (or found
    none). This holds after a daemon restart, when the daemon has no memory of
    the session.
  - `{ "state": "close_failed", "info": { "error": "…" } }` when it could not
    confirm that.
  The `hello` capability `terminal_close_confirmed: true` advertises this. The
  service records a pending close for every terminal it closes, resends
  `terminal_close` on each reconnect, and clears the pending close only on
  `close_confirmed`. A bare `closed` from an older daemon clears nothing.
- **Lost terminals** (hello capability `terminal_session_report: true`). A
  session's holder process does not outlive a machine restart. A daemon with
  this capability:
  - lists in `reconnect_report.terminal_sessions` every session whose holder
    answers at that moment. The service asks, with an attach-only
    `terminal_ensure`, for each started terminal of that machine that is not
    listed. Without the capability the list is ignored: an older daemon sends
    it empty whatever it holds.
  - spawns a holder for `terminal_ensure` only with `mode: "start"`. Any other
    ensure attaches to a live holder or is answered `lost` (below).
  - answers any frame addressed to a session with no holder
    (`terminal_ensure` without `start`, `terminal_send`, `terminal_observe`,
    `terminal_input`, `terminal_resize`, `terminal_grid_watch` enable) with
    `terminal_status` `{ "state": "lost", "info": { "reason":
    "machine_restarted" | "holder_gone" } }`. `machine_restarted` means the
    machine has booted since the holder started. Request frames still get
    their own error result (`session_not_found`) as well.
  - sends the same `lost` status when an attached holder disappears without
    its child having exited (killed, crashed). A shell that exits still
    reports `child_exited` and `closed`.
  - when `start` replaces a holder that ran before, has the new holder write
    one line before the shell starts (`[bud] Shell restarted: …`, preceded by
    sequences that leave the alternate screen and reset modes). It is ordinary
    output at ordinary byte offsets. Offsets continue from the session's ring;
    if the ring is gone they continue from `resume_from_offset`, never from 0.
  The service keeps a lost terminal open in state `lost` and starts a shell
  for it only on an explicit restart. A `terminal_observe_result` or
  `terminal_send_result` may carry `error` alone (no `view`, `output` or
  `lines_captured`); the service also reads `session_not_found` from a daemon
  without the capability as "lost".
- The daemon's busy error code is `MACHINE_BUSY` (was `BUD_BUSY`; the service
  accepts both).

## Mobile performance additions — 2026-09-30

These additive service contracts supersede the older scheduling/create descriptions
below. No daemon change is required. Actual mobile adoption and production latency
measurements remain pending.

### Committed invocation state

The existing owner-authorized thread agent stream emits `agent.invocation_changed`.
Its JSON data is exactly one public `/agent/state.invocations[]` row, including
`invocation_id`, `turn_id`, `input_message_id`, `origin` (`human`, `automation`
or `agent`), `status`, `model`,
`reasoning_effort`, `reserves_thread`, `attempt`, `outcome_code`, scheduling/cancel
timestamps, `created_at`, `updated_at` and optional settled `work_duration_ms`.
Worker IDs, leases, fences and owner IDs remain private.

Publication follows the outer commit and serially reloads current owned state;
it is a current-state feed, not an audit log of every intermediate transition.
Existing opaque SSE IDs and bounded replay apply. Clients merge by invocation ID,
reject older attempts/state and recover from a fresh snapshot on replay loss.
An invocation event updates execution status, not transcript completeness or
model-output activity. Existing canonical transcript recovery remains required.
Publication failure invalidates process-local replay and emits
`agent.resync_required` with `{ "reason": "publication_failed" }`; clients must
refresh messages/state even when no `provided_cursor` is present.

### Atomic new conversation

Authenticated `POST /api/threads` accepts optional `opening_message` with the same
text/client ID/model/reasoning/cwd/viewport fields as the ordinary message write.
It requires an owner-scoped `creation_key` (1–128 characters) on this path:

```json
{"bud_id":"owned-bud","creation_key":"019942ab-0000-7000-8000-000000000001","opening_message":{"text":"Hello","client_id":"019942ab-0000-7000-8000-000000000001","browser_viewport":{"width":390,"height":700}}}
```

First success is 201; equivalent retries are 200. Both return
`{thread_id, thread, message, invocation, agent}` using existing canonical
serializers. `agent` contains `started:false` (this request did not synchronously
start execution), `queued`, `mode` and `machine_status`. On retry, `queued` reflects
the recovered invocation status, and identities stay stable while current state
may have advanced to completed. No stream cursor is returned: use the canonical
bootstrap before attachment, including work completed before the HTTP response.

Thread, opening message, invocation and retry receipt commit atomically. The
receipt stores only a semantic fingerprint and references; reordered JSON object
keys are equivalent, changed input returns 409 `creation_key_conflict`. Omitted
and explicit model options retain their selection semantics. An explicit initial
thread preference is the default for the opening message; its explicit override
follows ordinary admission rules. Retries never resolve a new service default.
Keys remain reserved through deletion; unavailable results return 404
`thread_not_found`. Foreign Buds return 404; anonymous callers return 401.
No opening message preserves the existing empty-thread response.

Requires migration `0048_lush_timeslip.sql` and durable service mode; other modes
return 503 `durable_admission_required` before writes. Deploy the additive schema
and service before the updated web/mobile consumer. Do not remove receipts on
rollback. Updated web replaces create-then-send and preserves exact retry bodies
within the mounted composer; native adoption has not been validated.

## Scope

This document specifies the active on-wire contracts used by Bud:

- Bud daemon ⇄ service over WebSocket binary `BudEnvelope` frames at `/ws`; binary WebSocket is the baseline carrier for current terminal/control traffic and generic stream frames when advertised
- Bud daemon ⇄ service over opt-in HTTP/2 gRPC control streams at `bud.v1.BudControl.Connect`
- Bud daemon ⇄ service over opt-in subordinate HTTP/2 gRPC data streams at `bud.v1.BudData.Attach`
- Service → browser over SSE for thread-scoped agent and terminal streams
- Browser → service thread message writes that participate in the live agent-stream contract

The legacy standalone run transport (`run`, `stdout`, `stderr`, `cancel`, `run_finished`) and browser `/api/runs/*` stream are no longer part of the supported contract.

---

## 1. Conventions

- **Bud**: the Rust daemon running on a device
- **Service**: the Node/Fastify backend
- **Browser client**: the web or native product surface consuming REST/SSE
- **Thread**: the user-owned conversation that also owns the active terminal session
- **Terminal session**: the thread-scoped persistent shell/REPL/TUI runtime on Bud
- **Frame**: one logical daemon-service message, carried as a protobuf `BudEnvelope` binary frame on the active daemon WebSocket path
- **Event**: one SSE frame

Identifiers:
- `bud_id`: stable device identifier
- `thread_id`: stable conversation identifier
- `session_id`: stable thread-terminal identifier
- `message_id`: persisted transcript-row identifier
- `client_id`: stable client-visible message identity used across optimistic UI, live runtime, and later persistence
- `request_id`: per-request id for terminal request/response flows

Timestamps:
- `ts` is milliseconds since UNIX epoch on WebSocket frames
- HTTP/SSE payloads use ISO-8601 strings unless noted otherwise

Wire-format rules:
- Bud-owned request/response bodies, SSE payloads, and WebSocket payloads use `snake_case`
- Unknown fields must be ignored
- Every WebSocket frame includes a reserved `ext` object for forward compatibility

---

## 2. Versioning

- Base WebSocket protocol version: `proto: "0.1"`
- Terminal protocol extension version: `proto: "0.3"` (`0.2` retired by the stem cutover)
- Unknown fields must be ignored by receivers
- Breaking wire changes must bump the relevant `proto`

---

## 3. Transports

### 3.0 Network Upgrade Transition

The codebase now has a Phase 0 transport boundary for the daemon-network upgrade:

- service runtime code sends ordinary daemon control work through `DaemonTransportRouter`
- the current control router implementation is composite and follows `DAEMON_TRANSPORT_POLICY`; the default `websocket_baseline` policy keeps WebSocket first and uses HTTP/2 as fallback
- file/proxy stream work selects an explicit data-plane carrier instead of hard-coding gRPC control/data
- data-plane selection applies the configured carrier policy plus per-carrier health; unhealthy or low-score degraded preferred carriers are skipped in favor of the next eligible WebSocket/HTTP2/QUIC candidate
- file/proxy transport responses include selected-carrier health, candidate summaries, and a selection reason so operators can tell which carrier was used or skipped
- daemon terminal/run modules send outbound payloads through a transport sender wrapper instead of a raw WebSocket sender type
- shared protobuf schema lives in `proto/bud/v1/bud.proto`
- the shared schema now exposes `service BudControl { rpc Connect(stream BudEnvelope) returns (stream BudEnvelope); }` and `service BudData { rpc Attach(stream BudEnvelope) returns (stream BudEnvelope); }`
- service and daemon both encode/decode `BudEnvelope v1` binary frames for WebSocket-capable peers; active daemon sessions must advertise `bud_envelope.websocket_binary`
- WebSocket-capable peers map active terminal/control and core data-plane lifecycle payloads to typed protobuf fields instead of wrapping the whole JSON frame in `frame_json`; intentionally dynamic nested documents such as capabilities, terminal deltas, readiness, and reconnect details remain explicit JSON/bytes subfields
- service and daemon both use `BudEnvelope v1` on the gRPC control stream, with typed oneof payloads carrying transitional `frame_json`
- WebSocket-capable peers dispatch generic stream/proxy/file foundation frames through typed protobuf oneof payload tags; `data_attach`, `data_attach_ack`, `stream_data`, `stream_credit`, `stream_reset`, and `stream_close` use direct protobuf fields, while proxy/file open and WebSocket proxy payloads remain on the bounded `frame_json` bridge
- `LegacyJsonPayload` remains decode-compatible for older binary fixtures and conformance tests, but it is not part of the active WebSocket daemon path
- terminal output emitted by the daemon is chunked to the documented 16 KiB maximum

The current daemon sends the bootstrap `hello` as a protobuf `BudEnvelope` binary frame. New daemons must advertise `capabilities.bud_envelope = { version: 1, websocket_binary: true, stream_frames: true }` when the active transport mode can carry generic stream frames. After that capability is accepted, service and daemon continue sending protobuf `BudEnvelope` binary frames over the same WebSocket connection; legacy JSON text/binary frames are rejected with `PROTO_VERSION_MISMATCH`, and unknown envelope payload oneof fields are rejected with `UNSUPPORTED_PAYLOAD`. The service may parse a pre-negotiation JSON `hello` only to return a useful protocol error to unsupported clients; it does not register legacy JSON daemon sessions.

Phase 1 durable state now exists in the service schema:

- `device_session` records daemon control-session epochs, capabilities, heartbeat, and drain/close state
- `transport_session` records concrete WebSocket/HTTP2/QUIC transport sessions
- `bud_operation` records daemon-directed operation lifecycle with idempotency and typed error fields
- `bud_stream` records stream lifecycle, byte offsets, credits, reset reasons, and typed stream errors
- `audit_event` is the append-only audit foundation for daemon/session/operation/stream events

The daemon keeps no local journal (the unwritten journal foundation was removed in the agent-architecture phase 0 groundwork), so its `reconnect_report` carries empty `operations` and `streams` lists and a null `local_policy_version`. `terminal_sessions` lists the sessions whose holder is alive (see "Lost terminals" above; empty and meaningless from a daemon without `terminal_session_report`). After a successful handshake, the daemon sends that `reconnect_report`; the service records an audit event, compares reported operation/stream ids to durable service state, and replies with `reconciliation_decision`. Unknown service-side matches are reported as `unknown` instead of invented success/failure.

Gateway drain is process-local in the current daemon transport adapters. When enabled, the gateway refuses new long-lived daemon work such as `terminal_ensure`, proxy-open, and file-open/read frames while allowing short control traffic to continue. If an active transport closes or times out, affected durable operation and stream rows owned by that transport are marked `unknown`.

Phase 2 gRPC control is opt-in during rollout:

- service starts the grpc-js listener only when `GRPC_CONTROL_ENABLED=true`
- default listener address is `127.0.0.1:50051`
- daemon uses tonic control only when `BUD_GRPC_CONTROL_URL` is set
- if that opt-in gRPC control carrier is unavailable, the daemon falls back to the configured WebSocket server and advertises WebSocket-capable stream-frame support for that connection
- the existing shared-secret challenge-response flow is the transition credential for gRPC control
- authenticated gRPC sessions register `transport_session.transport_kind = "h2_grpc"`
- terminal lifecycle/control frames may route over gRPC through the same transport router; bulk proxy/file/data migration remains later-phase work

Phase 3 HTTP/2 data fallback is opt-in during rollout:

- service starts the grpc-js data listener only when `GRPC_DATA_ENABLED=true`
- default listener address is `127.0.0.1:50052`
- daemon attaches only when `BUD_GRPC_DATA_URL` is set
- data streams must attach after successful gRPC control authentication
- the first data-stream frame must be `data_attach`
- the service binds `data_attach.bud_id` and `data_attach.device_session_id` to the active authenticated control tracker
- authenticated data streams register `transport_session.transport_kind = "h2_data"`
- the initial concrete migration sends daemon `terminal_output` over `BudData.Attach`
- terminal requests, heartbeat, reconnect reconciliation, terminal status/readiness, and terminal send/observe results remain on control
- if the daemon data channel is unavailable or full, daemon terminal output falls back to the gRPC control stream rather than being dropped
- Phase 4.2 localhost proxy streams negotiate `localhost_http_proxy`; proxy bytes use the selected data-plane carrier, which is WebSocket by default and `h2_data` when explicitly selected/configured
- Phase 5 localhost WebSocket proxy sessions negotiate `localhost_websocket_proxy`; WebSocket control/message/close frames use a dedicated message-oriented proxy frame family over the authenticated binary WebSocket carrier
- Phase 4.4 file streams negotiate `file_read`; file bytes use the selected data-plane carrier, which is WebSocket by default and `h2_data` when explicitly selected/configured
- Bud-local ds4 streams negotiate `local_llm_http`; request and response bytes
  use the selected data-plane carrier, while control frames use logical local
  LLM server id `ds4` rather than raw daemon-local URLs

### 3.1 Bud ⇄ Service WebSocket

- URL: `wss://<host>/ws`
- Encoding: protobuf `BudEnvelope` binary frames; daemon sessions require `bud_envelope.websocket_binary`
- Active terminal/control binary payloads use typed protobuf fields under their oneof payload tags, not whole-frame `frame_json`
- Core data-plane lifecycle binary payloads (`data_attach`, `data_attach_ack`, `stream_data`, `stream_credit`, `stream_reset`, `stream_close`) also use typed protobuf fields under their oneof payload tags
- Peers that also advertise `bud_envelope.stream_frames` can use the same authenticated WebSocket as a control+data carrier for `stream_data`, `stream_credit`, `stream_reset`, `stream_close`, `proxy_open_result`, `proxy_ws_*`, `file_open_result`, and `local_llm_open_result`
- Bud should send `heartbeat` every 30 seconds
- Service marks a Bud offline after `offlineGraceSec` with no accepted heartbeat
- Bud output chunks should stay at or below 16 KiB

### 3.1.1 Bud ⇄ Service gRPC Control

- Service: `bud.v1.BudControl.Connect`
- Encoding: protobuf `BudEnvelope`
- Runtime: grpc-js on the service, tonic/prost on the daemon
- Stream shape: bidirectional long-lived control stream
- Current payload bridge: typed oneof payloads with `frame_json` bytes containing the same JSON frame shapes documented below; field-level payloads currently apply to the active WebSocket binary carrier
- Auth: same `hello` → `hello_challenge` → `hello_proof` → `hello_ack` challenge-response as WebSocket during the transition
- Heartbeats and reconnect reconciliation use the same frame shapes as WebSocket
- Message size default: 4 MiB control envelopes, configurable with `GRPC_CONTROL_MAX_MESSAGE_BYTES`
- Deployed traffic must use TLS or an equivalent trusted HTTP/2 front-door termination path

### 3.1.2 Bud ⇄ Service gRPC Data

- Service: `bud.v1.BudData.Attach`
- Encoding: protobuf `BudEnvelope`
- Runtime: grpc-js on the service, tonic/prost on the daemon
- Stream shape: bidirectional subordinate data stream
- Current payload bridge: typed oneof payloads with `frame_json` bytes containing the same JSON frame shapes documented below; WebSocket binary envelopes use the same typed stream payload tags for the WebSocket carrier
- Auth binding: first frame is `data_attach`; service accepts it only if `bud_id` and `device_session_id` match the active authenticated gRPC control session
- Current migrated traffic: Bud → Service `terminal_output`, Phase 4.2 daemon-backed localhost proxy response bytes, Phase 4.4 daemon-backed file stat/read/range bytes, and Bud-local ds4 response bytes
- Current control fallback: if the daemon-side bounded data queue is closed or full, `terminal_output` is sent on `BudControl.Connect`
- Generic stream frames: `stream_data`, `stream_credit`, `stream_reset`, and `stream_close` are data-plane frames for proxy/file/local-LLM stream work and use the selected carrier; the baseline selected carrier is the authenticated binary WebSocket
- Localhost proxy open frames: `proxy_open` and `proxy_open_result` move over the selected carrier's control side; bytes for accepted streams move over that carrier's data side
- Localhost WebSocket proxy frames: `proxy_ws_open`, `proxy_ws_open_result`, `proxy_ws_message`, `proxy_ws_close`, and `proxy_ws_error` preserve WebSocket message boundaries over the selected WebSocket-capable carrier
- File open frames: `file_open` and `file_open_result` move over the selected carrier's control side; bytes for accepted read/range streams move over that carrier's data side
- Local LLM open frames: `local_llm_open` and `local_llm_open_result` move over
  the selected carrier's control side; request and response bodies for accepted
  streams move over that carrier's data side
- Stream credits: Phase 4.0 tracks per-stream receive/send offsets and credit windows for generic streams; accepted bytes consume credit and credit is re-granted only after the receiver has consumed the bytes
- Chunk limit default: 16 KiB decoded generic stream chunks, configurable with `DATA_PLANE_MAX_CHUNK_BYTES`; gRPC terminal-output chunks keep the legacy `GRPC_DATA_MAX_CHUNK_BYTES` setting
- Generic stream limits: the service enforces per-Bud file/proxy/local-LLM concurrency, max in-flight credit, idle timeout, absolute stream TTL, file-session max bytes, proxy response max bytes, and local LLM request/response byte limits before forwarding bytes to consumers
- Carrier health: the service treats connected carriers as healthy by default, but optional adapters may mark a carrier degraded/unhealthy; carriers below the healthy threshold are not selected for new streams when another eligible candidate exists
- Message size default: 4 MiB data envelopes, configurable with `GRPC_DATA_MAX_MESSAGE_BYTES`
- Deployed traffic must use TLS or an equivalent trusted HTTP/2 front-door termination path

Initial attach frame:

```json
{
  "proto": "0.1",
  "type": "data_attach",
  "id": "01...",
  "ts": 1731,
  "bud_id": "b_01H...",
  "device_session_id": "s_01H...",
  "streams": ["terminal_output", "localhost_http_proxy", "localhost_websocket_proxy", "file_read", "local_llm_http"],
  "max_chunk_bytes": 16384,
  "ext": {}
}
```

Successful attach reply:

```json
{
  "proto": "0.1",
  "type": "data_attach_ack",
  "id": "01...",
  "ts": 1731,
  "bud_id": "b_01H...",
  "device_session_id": "s_01H...",
  "transport_session_id": "ts_01H...",
  "streams": ["terminal_output", "localhost_http_proxy", "localhost_websocket_proxy", "file_read", "local_llm_http"],
  "max_chunk_bytes": 16384,
  "initial_credit_bytes": 1048576,
  "ext": {}
}
```

Generic `stream_data`, `stream_credit`, `stream_reset`, and `stream_close` envelope payloads exist in `proto/bud/v1/bud.proto` for proxy/file work and use direct protobuf fields on the WebSocket BudEnvelope carrier. Runtime credit enforcement is now implemented for generic streams and remains separate from the terminal-output path; terminal output still uses the current bounded queue plus chunk limits. `stream_close.final_offset` must exactly equal the receiver's accepted byte count; a mismatch is a protocol error and resets the stream.

Generic stream data frame:

```json
{
  "proto": "0.1",
  "type": "stream_data",
  "id": "01...",
  "ts": 1731,
  "stream_id": "st_01H...",
  "stream_type": "localhost_http_proxy",
  "offset": 0,
  "data": "base64-bytes",
  "end_stream": false,
  "ext": {}
}
```

Generic stream credit frame:

```json
{
  "proto": "0.1",
  "type": "stream_credit",
  "id": "01...",
  "ts": 1731,
  "stream_id": "st_01H...",
  "receive_offset": 16384,
  "credit_bytes": 16384,
  "ext": {}
}
```

Generic reset/close frames:

```json
{
  "proto": "0.1",
  "type": "stream_reset",
  "id": "01...",
  "ts": 1731,
  "stream_id": "st_01H...",
  "reason": "backpressure",
  "error": {
    "code": "CREDIT_EXHAUSTED",
    "message": "stream frame exceeds available credit",
    "retryable": false
  },
  "ext": {}
}
```

```json
{
  "proto": "0.1",
  "type": "stream_close",
  "id": "01...",
  "ts": 1731,
  "stream_id": "st_01H...",
  "final_offset": 32768,
  "ext": {}
}
```

Localhost proxy open request (Service → Bud on control):

```json
{
  "proto": "0.1",
  "type": "proxy_open",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "stream_id": "st_01H...",
  "proxy_session_id": "ps_01H...",
  "stream_type": "localhost_http_proxy",
  "target_host": "127.0.0.1",
  "target_port": 5173,
  "method": "GET",
  "path": "/index.html?dev=1",
  "headers": {
    "accept": "text/html",
    "cookie": "app_session=abc",
    "content-type": "application/json"
  },
  "request_body_bytes": 27,
  "initial_credit_bytes": 1048576,
  "max_chunk_bytes": 16384,
  "ext": {}
}
```

`target_host` is loopback-only and may be `127.0.0.1`, `::1`, or exact
`localhost`. Durable product web views reuse this same daemon frame family; in
that path `proxy_session_id` may carry the durable `proxied_site_id` for
wire-compatibility while the service owns browser auth, endpoint-host routing,
and product lifecycle state. When `request_body_bytes` is greater than zero,
the service sends exactly that many upload bytes on the same `stream_id` as
generic `stream_data` frames before waiting for `proxy_open_result`; the daemon
assembles the bounded body before opening the local loopback request. Response
bytes continue to flow from daemon to service as `stream_data` frames, with
`stream_reset` canceling either direction.
The service includes a filtered `cookie` header only for durable endpoint-host
proxied-site requests; raw `/api/proxy/:proxy_session_id/*` sessions omit
cookies because they live on the Bud app/API origin. Proxy viewer cookies,
Bud app cookies, auth headers, and reserved Bud proxy cookie names are never
forwarded to the daemon or local target.

Localhost proxy open result (Bud → Service on control):

```json
{
  "proto": "0.1",
  "type": "proxy_open_result",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "stream_id": "st_01H...",
  "accepted": true,
  "status_code": 200,
  "headers": {
    "content-type": "text/html"
  },
  "set_cookies": [
    "app_session=abc; Path=/; HttpOnly; SameSite=Lax"
  ],
  "ext": {}
}
```

Rejected proxy opens use the same frame with `accepted: false` and a typed `error` object.
Accepted opens may include `set_cookies` as a separate array because
`Set-Cookie` is multi-valued and must not be comma-joined in the ordinary
response header map. The service filters these values before browser emission:
`Domain` is stripped so local-app cookies remain endpoint-host scoped, reserved
Bud proxy cookie names/prefixes are rejected, newline-containing values are
rejected, and configured count/byte caps are applied.

Bud-local LLM open request (Service -> Bud on control):

```json
{
  "proto": "0.1",
  "type": "local_llm_open",
  "id": "01...",
  "ts": 1731,
  "operation_id": "llm_op_01H...",
  "stream_id": "llm_st_01H...",
  "stream_type": "local_llm_http",
  "local_llm_server_id": "ds4",
  "method": "POST",
  "path": "/v1/responses",
  "headers": {
    "accept": "text/event-stream",
    "content-type": "application/json"
  },
  "request_body_bytes": 12345,
  "initial_credit_bytes": 1048576,
  "max_chunk_bytes": 16384,
  "ext": {}
}
```

The service sends exactly `request_body_bytes` upload bytes on the same
`stream_id` as generic `stream_data` frames before waiting for
`local_llm_open_result`. The daemon resolves `local_llm_server_id` (`"ds4"`
for the DeepSeek v4 family, `"local"` for the generic chat-completions
server — both share the one configured loopback origin) and allows only
`POST /v1/responses` or `POST /v1/chat/completions` in this
phase. Raw localhost URLs, cookies, browser auth headers, Bud credentials, and
arbitrary endpoint paths are not part of the frame contract.

Bud-local LLM open result (Bud -> Service on control):

```json
{
  "proto": "0.1",
  "type": "local_llm_open_result",
  "id": "01...",
  "ts": 1731,
  "operation_id": "llm_op_01H...",
  "stream_id": "llm_st_01H...",
  "accepted": true,
  "status_code": 200,
  "headers": {
    "content-type": "text/event-stream"
  },
  "compatibility": "openai_responses",
  "request_mode": "ds4_openai_responses",
  "ext": {}
}
```

Rejected local LLM opens use the same frame with `accepted: false` and a typed
`error` object. Accepted responses stream ds4 SSE bytes as generic
`stream_data`, and cancellation/reset uses normal `stream_reset`.

Localhost WebSocket proxy open request (Service → Bud on control):

```json
{
  "proto": "0.1",
  "type": "proxy_ws_open",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "ws_session_id": "st_01H...",
  "proxied_site_id": "site_01H...",
  "stream_type": "localhost_websocket_proxy",
  "target_host": "localhost",
  "target_port": 5173,
  "path": "/@vite/client",
  "protocols": [],
  "max_message_bytes": 1048576,
  "ext": {}
}
```

Bud validates `target_host` using the same loopback-only policy as HTTP proxy
opens and connects only to `ws://` local targets in this phase. `path` includes
the browser path and query. Safe `protocols` values are forwarded to the local
target as `Sec-WebSocket-Protocol`; Bud credentials, proxy viewer cookies, and
browser auth headers are not forwarded to the local WebSocket target.

Localhost WebSocket proxy open result (Bud → Service on control):

```json
{
  "proto": "0.1",
  "type": "proxy_ws_open_result",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "ws_session_id": "st_01H...",
  "accepted": true,
  "selected_protocol": null,
  "ext": {}
}
```

Rejected WebSocket opens use `accepted: false` plus a typed `error` object.
After an accepted open, both peers exchange message-framed payloads:

```json
{
  "proto": "0.1",
  "type": "proxy_ws_message",
  "id": "01...",
  "ts": 1731,
  "ws_session_id": "st_01H...",
  "message_type": "text",
  "data": "{\"type\":\"connected\"}",
  "ext": {}
}
```

For `message_type: "binary"`, `data` is base64. For `message_type: "text"`,
`data` is the UTF-8 text payload. Message senders must enforce the negotiated
`max_message_bytes` ceiling before forwarding.

Close and terminal error frames:

```json
{
  "proto": "0.1",
  "type": "proxy_ws_close",
  "id": "01...",
  "ts": 1731,
  "ws_session_id": "st_01H...",
  "code": 1000,
  "reason": "normal close",
  "ext": {}
}
```

```json
{
  "proto": "0.1",
  "type": "proxy_ws_error",
  "id": "01...",
  "ts": 1731,
  "ws_session_id": "st_01H...",
  "error": {
    "code": "LOCAL_CONNECT_FAILED",
    "message": "local WebSocket connect failed",
    "retryable": true
  },
  "ext": {}
}
```

The service allocates durable operation/stream rows only after endpoint-host
auth succeeds, enforces per-site/per-Bud WebSocket connection limits, and closes
active browser sockets when the selected daemon carrier disconnects. On proxy
endpoint-host browser handshakes, the service may select the first safe
browser-requested subprotocol before the daemon local open completes; full
browser/local selected-subprotocol parity is a later hardening item.

File resolve request (Service → Bud on control):

```json
{
  "proto": "0.1",
  "type": "file_resolve",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "root_key": "workspace",
  "requested_path": "/Users/adam/bud/docs/proto.md",
  "requested_path_kind": "absolute_posix",
  "max_bytes": 1048576,
  "ext": {}
}
```

File resolve result (Bud → Service on control):

```json
{
  "proto": "0.1",
  "type": "file_resolve_result",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "accepted": true,
  "root_key": "workspace",
  "requested_path_kind": "absolute_posix",
  "resolved_against": "absolute_path",
  "resolved_relative_path": "docs/proto.md",
  "content_identity": {
    "size": 4096,
    "modified_ms": 1777132800000
  },
  "size": 4096,
  "ext": {}
}
```

`file_resolve` is metadata-only. The service uses it before creating a
thread-scoped file session for absolute POSIX user-clicked paths. Bud
canonicalizes the requested path, rejects symlinks, directories, non-regular
files, and anything inside the daemon's own state directory, then returns the
root and root-relative target that the service may persist. A file inside the
daemon's workspace comes back with `root_key: "workspace"` and a
workspace-relative path; any other file comes back with `root_key: "fs"` and a
path relative to `/`. Daemons released before this (v0.1.29 and earlier)
reject paths outside the workspace with `POLICY_DENIED`. Rejected file resolves
use `accepted: false` and the same typed `error` object shape as file opens.
The service requires normal `file_read` data-plane availability before sending
the preflight so a successful open can immediately proceed to `HEAD` / `GET`.

File open request (Service → Bud on control):

```json
{
  "proto": "0.1",
  "type": "file_open",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "stream_id": "st_01H...",
  "file_session_id": "fs_01H...",
  "terminal_session_id": "sess_01H...",
  "stream_type": "file_read",
  "root_key": "workspace",
  "relative_path": "src/index.ts",
  "resolution_hint": {
    "kind": "host_cwd",
    "host_cwd": "/Users/adam/bud/service",
    "source_message_id": "22222222-2222-4222-8222-222222222222"
  },
  "mode": "range",
  "range_start": 0,
  "range_end": 1023,
  "expected_content_identity": {
    "size": 4096,
    "modified_ms": 1777132800000
  },
  "max_bytes": 67108864,
  "initial_credit_bytes": 1048576,
  "max_chunk_bytes": 16384,
  "ext": {}
}
```

`expected_content_identity` is only sent for `mode: "range"` when the session has
a stored identity. Normal file-preview `stat` and full `read` requests should
open the current file contents; they do not pin to an older session identity.

File open result (Bud → Service on control):

```json
{
  "proto": "0.1",
  "type": "file_open_result",
  "id": "01...",
  "ts": 1731,
  "operation_id": "op_01H...",
  "stream_id": "st_01H...",
  "accepted": true,
  "status_code": 206,
  "headers": {
    "accept-ranges": "bytes",
    "content-length": "1024",
    "content-range": "bytes 0-1023/4096",
    "content-type": "application/octet-stream",
    "etag": "W/\"bud-4096-1777132800000\""
  },
  "content_identity": {
    "size": 4096,
    "modified_ms": 1777132800000
  },
  "resolved_against": "message_cwd",
  "resolved_relative_path": "service/src/index.ts",
  "size": 4096,
  "ext": {}
}
```

`resolution_hint` is optional and service-created; browsers do not submit cwd hints. When present with `kind: "host_cwd"`, Bud attempts the relative path against that message-time cwd first, wherever that directory is. Hinted requests do not fall back to click-time terminal cwd; an invalid hint, or one where the file is missing, falls back directly to the workspace root candidate.

For contextless opens, when `terminal_session_id` is present, the daemon may query that tmux pane's current directory once and try the `pane_current_path + relative_path` candidate before falling back to the daemon workspace root. Neither candidate is confined to the workspace root. `resolved_against` is optional metadata and currently one of `message_cwd`, `terminal_cwd`, `workspace`, or `absolute_path`; `resolved_relative_path` is the canonical path actually served, workspace-relative when the file is inside the workspace and relative to `/` otherwise.

**File roots.** `root_key` is `workspace` (the daemon's default working directory) or `fs` (the whole filesystem; `relative_path` is relative to `/`, and no cwd candidates are tried). The file viewer can open any regular file the daemon's user can read, with one exception enforced on every request under either root: the daemon's own state (its base directory, terminal state directory, identity file and installation id file), which holds the device secret and other threads' terminal output. Those are rejected with `POLICY_DENIED`, including when reached through a working directory or a symlinked parent directory. Symlinks as the final path component are still rejected. Authorization is unchanged and is the service's: the request resolves through the owned thread and a machine granted to its Bud.

Rejected file opens and resolves use the same frame-family shape with
`accepted: false` and a typed `error` object. Common file error codes include
`POLICY_DENIED`, `UNSUPPORTED_ROOT`, `UNSAFE_PATH`, `UNSAFE_FILE_TYPE`,
`SYMLINK_DENIED`, `FILE_NOT_FOUND`, `RANGE_NOT_SATISFIABLE`,
`FILE_TOO_LARGE`, `CONTENT_CHANGED`, and `LOCAL_READ_FAILED`.

### 3.2 Agent Runtime Snapshot

- URL: `GET /api/threads/:thread_id/agent/state`
- Returns the current best-effort in-flight runtime snapshot for the authorized viewer
- Snapshot includes `active`, `turn_id`, `phase`, `can_cancel`, `stream_cursor`, `pending_tool`, `draft_assistant`, `draft_reasoning`, `environment`, `updated_at`, and best-effort `context_budget`
- `environment` is always returned for the authorized thread, including idle snapshots. It is derived from the machines granted to the thread's Bud and current service transport state, not from client-supplied ids. `machine_id` is the Bud's default machine, where tools run when a call names none; `mode` follows it. `no_machine` means the Bud has been granted no machine.
- Environment shape:

```json
{
  "mode": "normal|machine_offline|no_machine",
  "bud_id": "bud_01H...",
  "machine_id": "b_01H...|null",
  "machine_status": "online|offline|none",
  "reason": "machine_disconnected|no_machine|null",
  "last_seen_at": "2026-05-26T22:48:20.000Z",
  "machines": [
    { "machine_id": "b_01H...", "name": "laptop", "os": "macos", "status": "online", "is_default": true, "cli_available": true, "last_seen_at": "2026-05-26T22:48:20.000Z" }
  ],
  "tools": {
    "terminal": "available|unavailable",
    "web_view": "available|unavailable",
    "ask_user_questions": "available"
  }
}
```

- `machines[].cli_available` is optional. For online grants it reports compatibility with CLI v13 and its operations. Absence means unknown. A compatible daemon still needs a bound terminal, an eligible invocation and permission for the operation.
- The default determines `mode`. Any online grant enables all six terminal schemas. An offline default still prevents local previews and browser commands there. Owned durable turns retain `skill_load` and `ask_user_questions` even without grants. The configured Google pair is restricted to human turns.
- Model-context and budget estimates use the reserving invocation's origin, model and reasoning when available. An idle preview assumes a human turn. Active budget snapshots must match the current turn ID. A later step can see different grants or connectivity.
- `context_budget` reports the shared service utilization/compaction total. Compatible completed provider input plus estimated appended canonical content drives `estimated_input_tokens`; otherwise it falls back to `message_estimated_tokens + tool_schema_tokens`. Raw output/reasoning usage is not added. `basis` is `provider_token_count` for unchanged measured input, `provider_usage_trigger` for measured input plus estimated additions, or `model_agnostic_estimate` for fallback. Optional `provider_usage_estimate` describes the same validated anchor, not independent accounting. Provenance (`source`, `phase`, `turn_id`, `checked_at`) is unchanged.
- `breakdown` entries `{kind,tokens,percent_of_estimated_input}` describe **estimated composition** across system_prompt, bud_content (the Bud's own instructions, `BUD.md`, and the skill catalog), runtime_instructions, compaction_summary, user_messages, assistant_text, reasoning, tool_calls, tool_output, images and tool_schemas. Their sum is the heuristic message/tool total, which may differ from primary usage; percentages use that composition sum. `compaction_count` is completed checkpoints or null when not counted. Existing field shapes remain compatible; clients must not treat categories as measured attribution. Model-context top-level/per-message estimates remain heuristic composition; its nested `context_budget` carries shared utilization.

- `pending_tool` includes `client_id`, `call_id`, `name`, `args`, and `started_at` while an agent tool is running
- `draft_assistant` includes `client_id`, `text`, `started_at`, and `updated_at` while assistant text is streaming or awaiting persistence. Optional `segment_kind: "intermediate" | "final"` is present once text completion has been classified. Its presence means text is complete; it does not mean the turn is durably finished. Absence means classification is not yet known. The enclosing `phase` can remain `streaming_message` during this handoff; clients should use draft classification for text presentation.
- `draft_reasoning` is an additive list of in-flight provider reasoning text visible to the browser but not included in future model-visible conversation reconstruction. Each item includes `client_id`, `text`, `llm_call_id`, `index`, `provider`, `provider_model`, `started_at`, and `updated_at`.
- `phase` may be `waiting_for_user` while the agent is paused on `ask_user_questions` or `data_request_api_key`. Durable pending requests are recovered from the owner-scoped arrays described in §7.1, even when no in-memory tool waiter survives.
- `phase` may be `waiting_for_terminal` while the agent is parked on `terminal.wait` (idle until the daemon reports the terminal settled / the command finished); clients should present it as waiting, not loading, keep the composer enabled (a follow-up message supersedes the wait), and keep cancel available
- For terminal tools, `pending_tool.args` mirrors the model-facing schema (`terminal.run` `{command}`, `terminal.send` `{raw_text|key}`, `terminal.observe` `{view?, lines?}`, `terminal.wait` `{}`); there is no `wait_for` field
- For `terminal.send`, browser-facing `pending_tool.args` uses the model-facing gesture fields: exactly one of `command`, `raw_text`, or `key`. `command` means text plus Enter; `raw_text` means literal text without an implicit Enter; `key` means one semantic key gesture.
- For historical web-view tools, `pending_tool.args` contains only product fields such as
  `target_port`, `path`, `title`, `proxied_site_id`, and `disable`; viewer
  grants, cookies, and daemon stream identifiers are never exposed to the model
  or clients through pending-tool state
- For `ask_user_questions`, `pending_tool.args` is the normalized
  `ask_user_questions_request_v1` payload, including `request_id`, optional
  title/body labels, and skippable question definitions

### 3.2.1 Model Context Document

- URL: `GET /api/threads/:thread_id/model-context`
- Read-only, owner-scoped (`404` for other users' threads). Returns the exact canonical conversation the next provider request for this thread would carry, built by the same conversation loader the agent uses (system prompt, checkpoint replacement history after a compaction, transcript rows, same-provider ledger replay, orphan-call repair) plus the request-time runtime instructions for the Bud's current environment.
- Shape:

```json
{
  "model": "gpt-5.6-sol",
  "provider": "openai",
  "generated_at": "2026-09-03T10:00:00.000Z",
  "turn_active": false,
  "compaction": { "checkpoint_id": "01CHK...", "compacted_through_message_id": "..." },
  "system_prompt": { "scope": "default", "version": "sha256:1a2b3c4d5e6f7a8b" },
  "tools": [{ "name": "terminal_send", "description": "...", "parameters": {} }],
  "tool_schema_tokens": 1600,
  "messages": [
    {
      "index": 0,
      "role": "system",
      "source": { "kind": "system_prompt", "scope": "default", "version": "sha256:..." },
      "content": [{ "type": "text", "text": "..." }],
      "estimated_tokens": 7900
    }
  ],
  "estimated_input_tokens": 108000,
  "context_budget": { "status": "available" }
}
```

- `source.kind` is one of `system_prompt` (`scope`, `version`), `bud_content` (`bud_id`, `commit`: the Bud's `BUD.md` and skill catalog at the commit this thread uses, which changes only when the thread compacts; `commit` is null when the Bud has written nothing and the message lists only the built-in skills), `runtime_instruction`, `fork_note` (`source_thread_id`), `checkpoint_summary` / `checkpoint_history` (`checkpoint_id`), `message` (`message_id`, `client_id`, `role`), `ledger` (`llm_call_id`), or `repair` (a synthesized tool result for an orphaned call). `system_prompt.scope` is `default` today; Bud/thread prompt overrides will add scopes without changing the shape.
- Content blocks are the canonical shapes in snake_case: `text` (optional `assistant_phase`), `image` (`media_type`, `data`), `tool_use` (`id`, `name`, `input`), `tool_result` (`tool_use_id`, `content`, optional `is_error`), `reasoning` (`text`), `reasoning_redacted`.
- `estimated_tokens` uses the heuristic composition estimator; the per-message sum plus `tool_schema_tokens` equals this document’s top-level `estimated_input_tokens`, not necessarily the provider-anchored total in nested `context_budget`. Content is returned in full (no clamping); clients fetch on demand and refetch when a turn ends or a compaction lands. The document never includes provider secrets or raw provider request bodies.

### 3.3 Agent SSE Stream

- URL: `GET /api/threads/:thread_id/agent/stream`
- Authorized, thread-scoped SSE stream
- Fresh attach with no cursor is live-only
- Resume uses `after=<cursor>` primarily; `Last-Event-ID` and `last_event_id` are compatibility inputs
- SSE frame `id:` is the opaque bounded-resume cursor shared with `/agent/state.stream_cursor`
- If a resume cursor misses the bounded replay window, the stream emits `agent.resync_required` and closes. The supplied `provided_cursor` is known invalid for the current backend process; clients must refetch `/messages` and `/agent/state`, then reconnect with the fresh `/agent/state.stream_cursor` rather than retrying the rejected cursor.

### 3.4 Terminal SSE Stream

- URL: `GET /api/threads/:thread_id/terminals/:session_id/stream`
- Authorized, thread-scoped SSE stream
- Carries live terminal output/status/typed terminal events plus Bud online/offline notices for the owning thread
- Reconnect resume: the cursor is a byte offset (see §7.2/§7.3), supplied via `?from_offset=<n>` on first connects (browsers cannot set the header then) or `Last-Event-ID` on reconnects; when both are present the HIGHER cursor wins (native EventSource reconnects reuse the URL's stale query param while sending a fresher header). The server replays durably stored output from the cursor before live forwarding on one ordered stream
- Snapshot bootstrap: `GET /api/threads/:thread_id/terminals/:session_id/snapshot?lines=<n>` returns `{ session_id, mode, integration, alt_screen, history_text, screen_text, screen_ansi?, cols, rows, ring_next_offset }` (prefer `screen_ansi` — ANSI-serialized grid with colors and cursor) — emulator-backed scrollback lines + visible grid; render it, then open the stream with `from_offset=ring_next_offset` for a duplication-free, gap-free handoff. Bulk byte-range backfill remains available via `GET /api/threads/:thread_id/terminals/:session_id/history`

### 3.4.1 Terminal Interrupt

- URL: `POST /api/threads/:thread_id/terminals/:session_id/interrupt`
- Authorized, thread-scoped human interrupt endpoint
- Sends `ctrl+c` through the normal `terminal_send` request path with `key: "ctrl+c"` (dispatch-only, no `await`)
- Rejects older pending send/observe waits for the same terminal session as `interrupted`, excluding the newly-created Ctrl+C request
- Missing active terminal session returns `404 { "error": "no_terminal_session" }`

Successful response:

```json
{
  "ok": true,
  "session_id": "bud-b_123-thread-456",
  "submitted": true,
  "rejected_pending_requests": 1
}
```

### 3.5 Thread Message Write

- URL: `POST /api/threads/:thread_id/messages`
- Request body:

```json
{
  "text": "string",
  "client_id": "uuidv7 optional",
  "cwd": "string optional",
  "model": "string optional",
  "reasoning_effort": "none|low|medium|high optional"
}
```

- New writes return `201` with the canonical user message and agent-start metadata:

```json
{
  "message_id": "uuid",
  "client_id": "uuidv7",
  "message": {
    "message_id": "uuid",
    "client_id": "uuidv7",
    "role": "user",
    "display_role": "User",
    "content": "string",
    "metadata": {},
    "created_at": "2026-05-26T22:48:24.000Z"
  },
  "agent": {
    "started": true,
    "mode": "normal|machine_offline|no_machine",
    "machine_status": "online|offline|none",
    "stream_cursor": "01..."
  }
}
```

- Duplicate same-thread retries using the same authenticated `client_id` return `200` with the existing identifiers and canonical message, without starting a second turn
- Bud offline is not a message-send failure when an offline-aware LLM turn starts. The service skips terminal context sync and terminal ensure for Bud-offline startup, persists the user message, and lets the assistant respond with Bud-specific tools removed.

### 3.6 Thread Read Watermark Write

- URL: `POST /api/threads/:thread_id/read`
- Request body:

```json
{
  "last_seen_message_id": "uuid"
}
```

- Advances the viewer's per-thread read watermark only if the referenced owned message is newer than the currently stored watermark
- Success response:

```json
{
  "ok": true,
  "updated": true,
  "last_seen_message_id": "uuid"
}
```

### 3.6.1 Agent Question Response Write

- URL: `POST /api/threads/:thread_id/agent/question-requests/:request_id/responses`
- Authorized, thread-scoped response endpoint for pending `ask_user_questions`
  tool calls
- The service validates answers against the stored request row, not client-sent
  labels or question definitions
- `client_response_id` is an idempotency key for browser retry after a network
  failure

Request body:

```json
{
  "schema": "ask_user_questions_response_v1",
  "client_response_id": "018f4f2a-0000-7000-9000-000000000000",
  "answers": [
    {
      "question_id": "target_environment",
      "status": "answered",
      "answer": { "kind": "single_choice", "choice_id": "staging" }
    },
    {
      "question_id": "rollback_window",
      "status": "skipped"
    }
  ]
}
```

Successful response:

```json
{
  "ok": true,
  "question_request_id": "qr_01J...",
  "status": "answered",
  "continuation": "live_tool_result",
  "client_id": "018f4f2a-1111-7000-9000-000000000000"
}
```

`continuation` is one of:
- `live_tool_result`: the original in-process agent tool call resumed
- `fallback_user_message`: no live waiter existed, so the service persisted a
  self-contained Q/A user message and started a normal follow-up turn
- `already_answered`: the same accepted `client_response_id` was retried

### 3.7 Notification Summary And Push Registration

- `GET /api/me/notifications/summary`
  - returns `{ "unseen_thread_count": 3, "updated_at": "..." }`
  - `unseen_thread_count` is the number of owned threads whose latest attention-worthy output is newer than the viewer's read watermark
- `PUT /api/me/push/endpoints/:installation_id`
  - creates or updates one owned push registration
- `DELETE /api/me/push/endpoints/:installation_id`
  - deletes one owned push registration

Registration request body:

```json
{
  "platform": "ios",
  "provider": "apns",
  "provider_environment": "sandbox",
  "app_id": "chat.bud.app.staging",
  "token": "<provider-device-token>",
  "enabled": true,
  "alerts_agent_completed": true,
  "alerts_human_input_requested": true,
  "include_message_preview": true
}
```

APNs registration rules:
- accepted Bud APNs topics default to `chat.bud.app` and `chat.bud.app.staging`
- unknown APNs `app_id` values return `400 { "error": "invalid_app_id", "allowed_app_ids": [...] }`
- `provider_environment: "sandbox"` and `"development"` target APNs sandbox delivery; `"production"` targets production APNs delivery
- registering the same APNs provider token or reused installation id under a different authenticated user removes stale prior endpoint ownership before the new registration is stored

### 3.8 Localhost Proxy Sessions

Phase 4.2 adds the browser-facing proxy session contract and a minimal daemon-backed GET/HEAD streaming path.
Phase 4a expands that path to common mutation methods plus bounded request
bodies and browser-disconnect cancellation.

Create session:

- URL: `POST /api/machines/:machine_id/proxy-sessions`
- Authenticated viewer required
- `machine_id` must be a machine the viewer owns
- optional `thread_id` must belong to the same viewer and Bud
- target is restricted to loopback hosts: `localhost`, `127.0.0.1`, or `::1`
- if no active data-plane carrier has negotiated `localhost_http_proxy`, the session records degraded state and proxy edge requests fail closed with `424`

Request body:

```json
{
  "target_host": "localhost",
  "target_port": 5173,
  "allowed_methods": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  "ttl_seconds": 900,
  "thread_id": "uuid optional",
  "display_metadata": {}
}
```

Response:

```json
{
  "proxy_session_id": "ps_01H...",
  "machine_id": "b_01H...",
  "thread_id": null,
  "operation_id": null,
  "active_stream_id": null,
  "target": {
    "host": "127.0.0.1",
    "port": 5173,
    "url": "http://127.0.0.1:5173"
  },
  "allowed_methods": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  "state": "ready",
  "proxy_url": "https://service.example/api/proxy/ps_01H.../",
  "expires_at": "2026-04-27T12:00:00.000Z",
  "revoked_at": null,
  "audit_correlation_id": "pc_01H...",
  "transport": {
    "available": true,
    "code": null,
    "message": null,
    "device_session_id": "ds_01H...",
    "control_transport_session_id": "ts_01H...",
    "data_transport_session_id": "ts_01H...",
    "transport_kind": "websocket",
    "health": {
      "status": "healthy",
      "score": 100,
      "reason": null,
      "checked_at": null
    },
    "selection_reason": "selected websocket with healthy(100)",
    "candidate_transports": [
      {
        "transport_kind": "websocket",
        "role": "control_data",
        "health": {
          "status": "healthy",
          "score": 100,
          "reason": null,
          "checked_at": null
        },
        "available": true,
        "reason": null
      }
    ]
  },
  "degraded": null,
  "created_at": "2026-04-27T11:45:00.000Z",
  "updated_at": "2026-04-27T11:45:00.000Z"
}
```

Additional routes:

- `GET /api/machines/:machine_id/proxy-sessions` lists owned proxy sessions for an owned machine
- `GET /api/proxy-sessions/:proxy_session_id` reads one owned session
- `DELETE /api/proxy-sessions/:proxy_session_id` revokes one owned session
- `/api/proxy/:proxy_session_id/*` authorizes the viewer/session, enforces method/expiry/revocation/transport readiness, and streams through daemon `proxy_open` plus the selected data-plane carrier
- allowed methods are `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, and `OPTIONS`; `CONNECT`, `TRACE`, and unknown methods remain unsupported
- request bodies are buffered at the service under `PROXY_SESSION_MAX_REQUEST_BODY_BYTES`, forwarded as same-stream `stream_data`, and rejected with `413` when too large
- browser disconnects send `stream_reset` so daemon local work can stop instead of continuing in the background
- request and response headers are allowlisted; raw `/api/proxy` sessions do not forward cookies, auth headers, hop-by-hop headers, or non-loopback targets

### 3.8.1 Durable Proxied Sites And Thread Web Views

Product web views are modeled as long-lived Bud-owned `proxied_site` resources,
not as short-lived thread preview sessions. A thread may attach one current web
view, and multiple threads can attach to the same proxied site.

Product routes:

- `POST /api/machines/:machine_id/proxied-sites` creates or reuses an owned proxied site
- `GET /api/machines/:machine_id/proxied-sites` lists owned proxied sites for an owned machine
- `GET /api/proxied-sites/:proxied_site_id` reads one owned proxied site
- `PATCH /api/proxied-sites/:proxied_site_id` updates display name, default path, or enabled state
- `DELETE /api/proxied-sites/:proxied_site_id` disables one owned proxied site
- `GET /api/threads/:thread_id/web-view` reads the thread's current attachment
- `POST /api/threads/:thread_id/web-view/attach` attaches an owned proxied site to the authorized thread
- `DELETE /api/threads/:thread_id/web-view` detaches without disabling the site
- `POST /api/proxied-sites/:proxied_site_id/viewer-grants` mints a short-lived one-time bootstrap URL

Create request:

```json
{
  "target_host": "localhost",
  "target_port": 5173,
  "path": "/",
  "title": "Vite app",
  "reuse_existing": true
}
```

When `reuse_existing` is true (the default), omitting `target_host` reuses
the sole enabled, unexpired view on that machine and port for the same owner
and proxy domain. Multiple such views return 400 `proxied_site_host_required`.
With none, the service opens `localhost`.

An explicit host always keeps its identity. If no exact view exists and
`localhost` overlaps with an existing `127.0.0.1` or `::1` view, or vice versa,
the service returns 409 `proxied_site_overlap` with `existing_host`. Retry with
that host to reuse the view, or choose `allow_distinct_host: true` to open
the requested host separately. This still reuses any exact match. Explicit
`reuse_existing: false` continues to request a new view.

Proxied site response:

```json
{
  "proxied_site_id": "site_01H...",
  "machine_id": "b_01H...",
  "display_name": "Vite app",
  "slug": "vite-app-abc123",
  "endpoint_host": "vite-app-abc123.bud.show",
  "view_url": "https://vite-app-abc123.bud.show/",
  "target_host": "localhost",
  "target_port": 5173,
  "path": "/",
  "access_policy": "private_owner",
  "enabled": true,
  "state": "ready",
  "expires_at": "2026-07-26T12:00:00.000Z",
  "transport": { "available": true },
  "created_at": "2026-04-27T12:00:00.000Z",
  "updated_at": "2026-04-27T12:00:00.000Z"
}
```

Private endpoint-host gateway:

- configured wildcard hosts such as `*.bud.show` route to the service gateway
- local development can use `*.proxy.localhost`
- `/__bud/bootstrap?grant=<token>&to=<path>` consumes a one-time grant, sets a
  host-only viewer cookie, and redirects to the requested path on the endpoint
  host
- viewer cookies use a 7-day max age and a roughly 1-day refresh/update window
  when backed by a still-valid Better Auth session
- gateway traffic resolves endpoint host to `proxied_site`, validates
  enabled/expiry state, validates the endpoint-host viewer cookie, checks
  transport readiness, and only then opens daemon `proxy_open`
- HTTP gateway traffic supports `GET`, `HEAD`, `POST`, `PUT`, `PATCH`,
  `DELETE`, and `OPTIONS`; bounded request bodies are forwarded to the daemon,
  endpoint-host local-app cookies are filtered and forwarded, local-app
  `Set-Cookie` headers are filtered before browser emission, and redirect
  rewriting remains a follow-up phase
- WebSocket gateway upgrades are owner-private and require the same endpoint-host
  viewer cookie before daemon work allocation; accepted upgrades bridge
  browser text/binary messages to daemon `proxy_ws_*` frames
- product routes and thread attachments use authenticated `bud.dev` browser
  auth; iframe/subresource access uses the endpoint-host viewer cookie because
  arbitrary bearer headers are not available for normal browser navigation

### 3.9 File Sessions

Phase 4.4 adds browser-facing file sessions and daemon-backed `HEAD`, full read, and single-range read support.

Create session:

- URL: `POST /api/machines/:machine_id/file-sessions`
- Authenticated viewer required
- `machine_id` must be a machine the viewer owns
- optional `thread_id` must belong to the same viewer and Bud
- root is restricted to `workspace`
- `relative_path` must be POSIX-style, root-relative, non-empty, and must not contain absolute, drive-prefix, backslash, NUL, or parent-directory traversal segments
- if no active data-plane carrier has negotiated `file_read`, the session records degraded state and file edge requests fail closed with `424`

Request body:

```json
{
  "root_key": "workspace",
  "relative_path": "src/index.ts",
  "permissions": ["stat", "read", "range"],
  "max_bytes": 67108864,
  "ttl_seconds": 900,
  "thread_id": "uuid optional",
  "display_metadata": {}
}
```

Thread file-viewer open:

- URL: `POST /api/threads/:thread_id/files/open`
- Authenticated viewer required
- `thread_id` must belong to the viewer; signed-in non-owners receive `404`
- the service derives the machine from the owned thread (where the link's message was produced, else the Bud's default machine) and ignores any client-supplied identity
- accepts workspace-relative path strings and daemon-preflighted absolute POSIX path strings when the Bud advertises `files.resolve.absolute_posix`
- `path` may include `:line`, `:line:column`, or `#Lline` / `#Lline-Lend` metadata
- created sessions use `root_key: "workspace"`, or `"fs"` for an absolute path the daemon resolved outside its workspace, permissions `["stat", "read", "range"]`, the default short TTL, and `max_bytes: 1048576`
- source metadata is display/audit metadata only; opening a file remains user-initiated and does not grant the agent file-read authority
- absolute POSIX opens call daemon `file_resolve` before session creation; accepted results are stored as file sessions under the root the daemon returned (`workspace` or `fs`) with `display_metadata.requested_path_kind = "absolute_posix"` and `display_metadata.resolved_against = "absolute_path"`
- when `source.message_id` belongs to the same authorized thread and that message has server-stamped `metadata.path_context`, the service copies that context into the file session and sends a daemon `resolution_hint`
- context-bearing reads prefer message-time cwd, then workspace root; they do not fall back to click-time terminal cwd
- contextless or pre-rollout reads include the active thread terminal session id when one exists, allowing the daemon to resolve relative links against the tmux pane cwd first and workspace root second

Request body:

```json
{
  "path": "./service/src/files/file-session.ts:42:7",
  "source": {
    "kind": "assistant_message",
    "message_id": "22222222-2222-4222-8222-222222222222",
    "client_id": "33333333-3333-4333-8333-333333333333"
  },
  "viewer_intent": "preview"
}
```

Response:

```json
{
  "file_session": {
    "file_session_id": "fs_01H...",
    "machine_id": "b_01H...",
    "thread_id": "11111111-1111-4111-8111-111111111111",
    "root": { "key": "workspace" },
    "path": {
      "raw_path": "./service/src/files/file-session.ts:42:7",
      "relative_path": "service/src/files/file-session.ts"
    },
    "permissions": ["stat", "read", "range"],
    "state": "ready",
    "file_url": "https://service.example/api/files/fs_01H...",
    "max_bytes": 1048576,
    "expires_at": "2026-05-01T20:15:00.000Z",
    "display_metadata": {
      "raw_path": "./service/src/files/file-session.ts:42:7",
      "line": 42,
      "column": 7,
      "viewer_intent": "preview"
    }
  },
  "viewer": {
    "suggested_kind": "code",
    "language": "typescript",
    "display_name": "file-session.ts",
    "line": 42,
    "column": 7,
    "max_display_bytes": 1048576
  }
}
```

Additional routes:

- `GET /api/machines/:machine_id/file-sessions` lists owned file sessions for an owned machine
- `GET /api/file-sessions/:file_session_id` reads one owned session
- `DELETE /api/file-sessions/:file_session_id` revokes one owned session
- `HEAD /api/files/:file_session_id` authorizes `stat` and returns daemon stat headers through `file_open`
- `GET /api/files/:file_session_id` authorizes `read` and streams the file through daemon `file_open` plus the selected data-plane carrier
- `GET /api/files/:file_session_id` with a single `Range: bytes=start-end`, `bytes=start-`, or `bytes=-suffix` header authorizes `range` and returns `206` when the daemon accepts the range
- unsafe daemon paths, symlinks, non-regular files, out-of-range reads, over-limit reads, stale byte-range content identity, and during-read content identity changes fail closed with typed errors

---

## 4. WebSocket Envelope

Every `/ws` frame must include:

```json
{
  "proto": "0.1",
  "type": "string",
  "id": "01HZX...ULID",
  "ts": 1731300000000,
  "ext": {}
}
```

Terminal-specific frames use the terminal protocol version:

```json
{
  "proto": "0.2",
  "type": "terminal_*",
  "id": "01HZX...ULID",
  "ts": 1731300000000,
  "ext": {}
}
```

---

## 5. Bud Identity and Authentication

Bud connects in one of three modes:

1. **Device claim**: Bud completes `/api/device-auth/*` over HTTP, then reconnects with `bud_id` and proves possession of `device_secret`
2. **Reconnect**: Bud sends `hello` with `bud_id`, then proves possession of `device_secret`
3. **Dev-only token bypass**: local automation may send `hello.token` only when it exactly matches `DEV_BUD_TOKEN_BYPASS`

### 5.1 `hello` (Bud → Service)

`version` is the daemon's release identity — the tag baked at build time (`v0.1.18`), or a `git describe` string for dev builds — never the Cargo crate version (which stays `0.1.0`). The service stores it on `bud.version` on every `hello` and shows it as the daemon version in the Bud settings modal.

Dev-only token bypass example:

```json
{
  "proto": "0.1",
  "type": "hello",
  "id": "01...",
  "ts": 1731,
  "name": "raspi-4",
  "os": "linux",
  "arch": "arm64",
  "version": "v0.1.18",
  "installation_id": "inst_123",
  "token": "<DEV_BUD_TOKEN_BYPASS>",
  "capabilities": {
    "shell_default": "/bin/sh",
    "sessions": true,
    "terminal": true,
    "terminal_proto": "0.2",
    "terminal_send_auto": true,
    "bud_envelope": {
      "version": 1,
      "websocket_binary": true,
      "h2_grpc_control": true,
      "h2_data": true,
      "stream_frames": true
    },
    "proxy": {
      "localhost_http": true,
      "localhost_websocket": true,
      "methods": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      "default_target_host": "localhost",
      "target_hosts": ["localhost", "127.0.0.1", "::1"]
    },
    "files": {
      "workspace_read": true,
      "roots": ["workspace"],
      "permissions": ["stat", "read", "range"],
      "resolve": {
        "absolute_posix": true
      }
    },
    "llm": {
      "local_api": true,
      "servers": [
        {
          "id": "ds4",
          "provider": "ds4",
          "compatibility": ["openai_responses"],
          "request_mode": "ds4_openai_responses",
          "generation_path": "/v1/responses",
          "models": [
            {
              "id": "deepseek-v4-flash",
              "display_name": "ds4 DeepSeek V4",
              "context_window_tokens": 100000,
              "max_output_tokens": 384000
            }
          ],
          "concurrency": 1,
          "healthy": true
        },
        {
          "id": "local",
          "provider": "bud_local",
          "compatibility": ["openai_chat_completions"],
          "request_mode": "openai_chat_completions",
          "generation_path": "/v1/chat/completions",
          "models": [
            {
              "id": "deepseek-v4-flash-0731",
              "display_name": "deepseek-v4-flash-0731",
              "validated": true,
              "context_window_tokens": 1048576
            }
          ],
          "concurrency": 1,
          "healthy": true
        }
      ]
    }
  },
  "ext": {}
}
```

The `llm.servers` list advertises every locally served model
(design/generic-local-llm-support.md): the `ds4` entry is preserved
unchanged whenever the DeepSeek v4 family is detected (older services need
no changes), and the generic `local` entry lists ALL served models with
`validated` flags (curated families) and probe-derived
`context_window_tokens` (vllm `max_model_len`). Unvalidated models surface
in the product as experimental.

Reconnect example:

```json
{
  "proto": "0.1",
  "type": "hello",
  "id": "01...",
  "ts": 1731,
  "name": "workstation",
  "os": "linux",
  "arch": "x86_64",
  "version": "v0.1.18",
  "installation_id": "inst_123",
  "bud_id": "b_01H...",
  "capabilities": {
    "shell_default": "/bin/zsh",
    "sessions": true,
    "terminal": true,
    "terminal_proto": "0.2",
    "terminal_send_auto": true,
    "bud_envelope": {
      "version": 1,
      "websocket_binary": true,
      "h2_grpc_control": true,
      "h2_data": true,
      "stream_frames": true
    },
    "proxy": {
      "localhost_http": true,
      "localhost_websocket": true,
      "methods": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      "default_target_host": "localhost",
      "target_hosts": ["localhost", "127.0.0.1", "::1"]
    },
    "files": {
      "workspace_read": true,
      "roots": ["workspace"],
      "permissions": ["stat", "read", "range"],
      "resolve": {
        "absolute_posix": true
      }
    },
    "llm": {
      "local_api": true,
      "servers": [
        {
          "id": "ds4",
          "provider": "ds4",
          "compatibility": ["openai_responses"],
          "request_mode": "ds4_openai_responses",
          "generation_path": "/v1/responses",
          "models": [
            {
              "id": "deepseek-v4-flash",
              "display_name": "ds4 DeepSeek V4",
              "context_window_tokens": 100000,
              "max_output_tokens": 384000
            }
          ],
          "concurrency": 1,
          "healthy": true
        },
        {
          "id": "local",
          "provider": "bud_local",
          "compatibility": ["openai_chat_completions"],
          "request_mode": "openai_chat_completions",
          "generation_path": "/v1/chat/completions",
          "models": [
            {
              "id": "deepseek-v4-flash-0731",
              "display_name": "deepseek-v4-flash-0731",
              "validated": true,
              "context_window_tokens": 1048576
            }
          ],
          "concurrency": 1,
          "healthy": true
        }
      ]
    }
  },
  "ext": {}
}
```

Rules:
- `token` is only accepted for the local-only `DEV_BUD_TOKEN_BYPASS` path; database-backed legacy enrollment tokens are disabled
- `bud_id` is only present on reconnect
- `installation_id` is optional but, when present, must remain consistent for an already-known Bud
- `name` is the daemon's REQUESTED display name (BUD_DEVICE_NAME, defaulting
  to the machine's short hostname). The service resolves the stored name
  against the owning user's other Buds — a collision gets a numeric suffix
  (`host-2`, `host-3`, …) — and the resolution is stable across reconnects:
  a hello re-sending the raw requested name keeps an already-suffixed stored
  name, while a genuinely different requested name re-resolves fresh
  (renames via BUD_DEVICE_NAME still work). Unowned Buds (dev bypass) store
  the requested name verbatim
- normal first-time onboarding uses browser-mediated device claim before challenge-response reconnect
- `capabilities.terminal_send_auto: true` (daemon ≥ v0.1.15) means the daemon
  accepts `terminal_send` `await:"auto"` and reports readiness/gate facts
  (§6.7.4). Services MUST NOT send `auto` to daemons that omit it: an
  unknown await variant fails the frame parse, which tears down the control
  connection. Without it the service resolves the await itself (submitted
  text with no open command → `command`, else `settled`) and retries a
  legacy `command_in_flight` refusal as `settled`.
- `capabilities.llm` is optional and advertised only after the daemon's local
  ds4 startup probe succeeds; it uses logical server metadata only and must not
  include a raw local URL

### 5.2 `hello_challenge` (Service → Bud)

```json
{
  "proto": "0.1",
  "type": "hello_challenge",
  "id": "01...",
  "ts": 1731,
  "nonce": "base64url-32bytes",
  "ext": {}
}
```

### 5.3 `hello_proof` (Bud → Service)

```json
{
  "proto": "0.1",
  "type": "hello_proof",
  "id": "01...",
  "ts": 1731,
  "bud_id": "b_01H...",
  "hmac": "base64url",
  "ext": {}
}
```

The HMAC is computed from the nonce using the persisted `device_secret`.

### 5.4 `hello_ack` (Service → Bud)

```json
{
  "proto": "0.1",
  "type": "hello_ack",
  "id": "01...",
  "ts": 1731,
  "session_id": "s_01H...",
  "bud_id": "b_01H...",
  "device_secret": "base64url-32bytes",
  "heartbeat_sec": 30,
  "ext": {}
}
```

Notes:
- `device_secret` is only sent on device claim completion or local dev-token bypass
- service registers durable sessions and active in-memory trackers before sending `hello_ack`
- service emits Bud-online notifications only after the Bud is registered and `hello_ack` has been sent

### 5.5 `heartbeat` (Bud → Service)

```json
{
  "proto": "0.1",
  "type": "heartbeat",
  "id": "01...",
  "ts": 1731,
  "ext": {}
}
```

The service only accepts heartbeats from the currently authoritative socket for that Bud.

### 5.6 `reconnect_report` (Bud → Service)

Sent by the daemon after a successful handshake so the service can reconcile durable operation and stream state:

```json
{
  "proto": "0.1",
  "type": "reconnect_report",
  "id": "01...",
  "ts": 1731,
  "bud_id": "b_01H...",
  "device_session_id": "s_01H...",
  "operations": [
    {
      "operation_id": "op_01H...",
      "state": "running",
      "operation_type": "terminal_send",
      "updated_at": "2026-04-25T18:00:00.000Z"
    }
  ],
  "streams": [
    {
      "stream_id": "st_01H...",
      "operation_id": "op_01H...",
      "stream_type": "terminal_interactive",
      "state": "open",
      "send_offset": 0,
      "receive_offset": 16384,
      "updated_at": "2026-04-25T18:00:00.000Z"
    }
  ],
  "terminal_sessions": ["sess_01H..."],
  "local_policy_version": "local",
  "ext": {}
}
```

### 5.7 `reconciliation_decision` (Service → Bud)

Service reply to `reconnect_report`. Each reported operation/stream is returned with the service's current state, or `unknown` if the service cannot match it.

```json
{
  "proto": "0.1",
  "type": "reconciliation_decision",
  "id": "01...",
  "ts": 1731,
  "operations": [
    {
      "operation_id": "op_01H...",
      "state": "unknown",
      "operation_type": "terminal_send",
      "error": {
        "code": "UNKNOWN_OPERATION",
        "message": "daemon reported an operation not known to this service",
        "retryable": true
      }
    }
  ],
  "streams": [],
  "ext": {}
}
```

---

## 6. Terminal Protocol (Bud ⇄ Service, proto `0.3`)

The active execution contract is thread-scoped terminals backed by the daemon's
`stem` runtime: detached PTY holder processes that survive daemon restarts, a
client-side VT emulator, and OSC 133 shell integration. The daemon reports
typed facts (command lifecycle with real exit codes, mode transitions,
damage-quiet settling) — the `0.2` readiness-confidence vocabulary
(`terminal_ready`, `confidence`, `hints`, `wait_for`) is retired.

**Changes from `0.2`** (for readers of old transcripts/fixtures): output is
offset-only (`seq` removed); `terminal_ensure` gained `resume_from_offset` with
`output_gap` reporting; `terminal_event` replaces `terminal_ready`;
`terminal_send` gained `await` and lost `wait_for`/`timeout_ms`/the `keys`
alias; send/observe results carry outcomes and grid facts instead of
readiness/deltas; `terminal_status.info.output_log_bytes` is retired.

### 6.1 Service → Bud Terminal Requests

Request families: `terminal_ensure`, `terminal_resize`, `terminal_send`,
`terminal_observe`, `terminal_input`, `terminal_close`.

`terminal_ensure` attaches to the thread session's holder, or with
`mode: "start"` creates it:

```json
{
  "proto": "0.3",
  "type": "terminal_ensure",
  "id": "01...",
  "ts": 1731,
  "session_id": "sess_01H...",
  "mode": "start",
  "config": { "cols": 120, "rows": 40, "cwd": "/Users/adam/bud" },
  "resume_from_offset": 16384,
  "ext": {}
}
```

- `mode` (optional): `"start"` spawns a holder if none is alive. The service
  sends it for a terminal that has never reported `ready` and for an explicit
  restart of a lost one. Absent or anything else: attach only; with no holder
  the reply is `terminal_status` `lost` and nothing is spawned. A daemon
  without `terminal_session_report` ignores the field and spawns as before.
  Typed envelope field 4.
- `resume_from_offset` (optional) is the service's highest durably stored end
  offset; the daemon backfills ring-buffered output from exactly that offset
  before live output. Omitted or `0` on first ensure.
- If the holder ring has already discarded bytes at that offset, the daemon
  emits a `terminal_event` `output_gap` (§6.4) before any output and resumes at
  the ring's oldest retained offset.
- Ensure failures report `terminal_status` with `state: "none"` and
  `info.error`.
- Ensure `config.cols/rows` are a **spawn-time hint only** (the service's
  last-known cache): the daemon applies them when spawning a fresh holder and
  never resizes a surviving PTY from them — the live renderer owns geometry
  and re-asserts its dimensions via `terminal_resize` when the session reports
  ready (clients must do this; stored dims are not authoritative).

Resize application (daemon, since v0.1.14): a `terminal_resize` that SHRINKS
the width while a readline line is pending at an idle shell prompt (input
written since the last `prompt_ready` with no `command_started` yet — e.g.
between a pasted command and its Enter, or a human composing a long line)
is deferred until the shell consumes the line (`command_started` /
`prompt_ready`), capped at 3 s; grows, rows-only changes, TUI/REPL modes,
and open commands apply immediately. The `ready` status announces the
geometry actually in effect, so viewers converge on it exactly as before —
deferral only changes WHEN `ready` (and the re-armed full frame) arrives.
Rationale: readline redisplays a multi-row line on SIGWINCH with its
pre-reflow row count, which duplicated the command and overwrote the
following output rows whenever a phone took geometry from a wider viewer
mid-command.

`terminal_send` sends one gesture:

```json
{
  "proto": "0.3",
  "type": "terminal_send",
  "id": "01...",
  "ts": 1731,
  "session_id": "sess_01H...",
  "request_id": "req_01H...",
  "text": "git status",
  "submit": true,
  "await": "command",
  "ext": {}
}
```

`await` (§6.7.4): `command` (resolve on the command boundary), `settled`
(resolve when the program's REACTION to the gesture has settled: exact
boundaries — `command_finished`, `prompt_ready`, close — win; otherwise the
screen must be damage-quiet and unchanged for the stall window (1500 ms)
measured from the last change since dispatch, so an ignored gesture returns
after one window and a reply that lands seconds later is part of this
result; `data.reacted` says whether the screen changed at all. A program
that works SILENTLY after the echo is indistinguishable from one that
ignored the gesture and settles after one window (chat TUIs animate a
working indicator, which holds the send) — the caller then waits — since
v0.1.16; earlier daemons resolved on the first 300 ms quiet point, i.e. the
input echo), or **`auto`** — the daemon picks from terminal
state: a submitted line at an idle shell prompt (no open command, no
interactive-foreground evidence, mode `shell`/`unknown`) behaves as
`command`, anything else as `settled`. "Interactive foreground" = the
application enabled bracketed paste (`?2004`) with no open command and no
command/prompt boundary in the preceding second — a foreground program owns
the terminal without a tracked command (a TUI launched from a sentinel
shell, a reattach whose ring evicted the launch markers). On (re)attach the
daemon seeds its open-command and real-marker facts from ring replay, so a
reattach mid-TUI no longer misroutes sends into the command/sentinel path.
The unified `terminal.send` tool sends `auto`, EXCEPT when the service's
durable `terminal_command` rows show an open command — then it sends
`settled` explicitly (reattach-amnesia override; works with every daemon
version). The result reports
`resolved_await`. Input into an OPEN command is gated on readiness before
typing: the program must have PAINTED (screen changed since its
`command_started`) and be damage-quiet, capped at 10 s; the result reports
`gated_ms` and `program_ready` (`false` when the cap expired and the bytes
were typed anyway). Nothing is refused while a command is open (the
`command_in_flight` error is retired) — input goes wherever the foreground
is.

Rules:
- exactly one of `text` (with optional `submit`) or one semantic `key`
  (backend-neutral names: `ctrl+c`, `enter`, `escape`, `up`, `shift+tab`, …)
- `submit: true` dispatches the text as an explicit bracketed paste when the
  application has enabled `?2004` (programmatic text IS a paste — chat TUIs
  use burst/paste heuristics that can otherwise swallow the submit), then a
  short beat, then a real Enter *keypress* (not an appended newline — under
  bracketed paste a trailing newline would be inserted, not executed)
- `await` ∈ `"command"` (resolve on that command's `command_finished` —
  including via the sentinel fallback below — or EARLY with an
  `interactive_started` outcome when the command demonstrably launched an
  interactive program, so `terminal.run codex` returns in ~1s instead of
  riding the timeout — or EARLY with an `input_absorbed` outcome when the
  shell has genuine OSC 133 markers and a quiet point / fresh prompt arrives
  with no `command_started` within a short grace: the text went to a
  foreground program or the shell ran nothing, so no `command_finished` can
  come; sentinel sessions get a parallel backstop — a quiet point / fresh
  prompt while bracketed paste is currently ENABLED cannot be a running
  shell command, so the same grace applies and the outcome data carries
  `bracketed_paste: true`) | `"settled"` (resolve on the next
  damage-quiet `settled` event, on `prompt_ready` — returning to a shell
  prompt is maximal settlement, covering gestures that exit an interactive
  program — or on `command_finished` when the gesture completed a shell
  command, carrying its exit code: send/run substitutability for weaker
  models) | absent (resolve on dispatch). The service
  owns timeout policy; the daemon holds a 4h internal safety cap that resolves
  with `error: "TIMEOUT"`.
- **Sentinel fallback**: when the session shows no live OSC 133 integration and
  the gesture is `text`+`submit`+`await:"command"`, the daemon appends an
  invisible exit-code trailer (`; printf '\033]133;D;%s\a' "$?"`) so
  `command_finished` still carries a real exit code.
- **Busy guard**: `text`+`submit`+`await:"command"` while a command is already
  OPEN (a `command_started` with no finish — e.g. an inline TUI running under
  the shell) is refused with `terminal_send_result` `error:
  "command_in_flight"` and `dispatched: false`; nothing is typed into the PTY.
  Declared command intent is the only signal that distinguishes "run this at a
  prompt" from "type this into the foreground program", so the daemon refuses
  rather than guesses.

`terminal_observe` = `{ session_id, request_id, view, lines?, await?, quiet_ms? }`
with `view ∈ "screen" | "delta" | "history"` (wire default `screen`; the
model-facing tool layer defaults to `delta`). `history` takes optional `lines`
(daemon default 200, cap 2000).

- **Awaited observe** (additive) — the knobless wait: `await ∈ "settled" |
  "command"` (synonyms; both get the unified behavior) blocks until control
  should return to the caller, THEN snapshots (the lock is never held while
  waiting; the result carries `outcome`, §6.6). The race:
  `command_finished` / `prompt_ready` / session close resolve exactly from
  events; `stalled` resolves when screen content the caller has not observed
  (delta vs the observe baseline) stays quiet for the stall window
  (`quiet_ms`, service-owned, daemon default 1500ms) — detected by a 100ms
  quiet+unseen poll, since an at-prompt shell's quiet point emits no event;
  animation resets the timer.
  **Active hold (v0.1.17)**: the long hold covers a terminal that is visibly
  CHANGING (a spinner, a progress bar, streaming output). A visible grid
  that stays static for the daemon's static cap (10s) while the wait would
  otherwise hold resolves `no_activity` — the program is most likely idle
  awaiting input, and the caller gets control back in seconds instead of
  holding to the service budget. Static is judged on the visible grid, not
  damage: identical redraws count as static, cursor blink is not content;
  any visible change resets the static clock. Consequence: a program that
  works with NO painting at all (no spinner, no output) now returns
  `no_activity` per wait rather than holding to its boundary — shell
  commands are still covered exactly by `command_finished`.
  Start snapshot: already quiet with unseen content → `stalled` immediately;
  already quiet, seen, nothing open → `settled` immediately; already quiet,
  seen, command open → hold with the static clock running.
  The service owns the timeout budget (30 minutes for `terminal.wait`); the
  daemon's 4h safety cap resolves with `error: "TIMEOUT"`. Daemons predating
  this field ignore it and return a plain snapshot without `outcome`.

### 6.2 `terminal_status` (Bud → Service)

```json
{
  "proto": "0.3",
  "type": "terminal_status",
  "id": "01...",
  "ts": 1731,
  "session_id": "sess_01H...",
  "state": "ready",
  "info": {
    "pid": 12345,
    "cwd": "/Users/adam/bud",
    "cols": 120,
    "rows": 40,
    "ring_next_offset": 84213,
    "mode": "shell",
    "integration": "osc133"
  },
  "ext": {}
}
```

`pid` is the session's PTY child pid. `mode` ∈ `shell|tui|repl|unknown`;
`integration` ∈ `osc133|sentinel|none`.

### 6.3 `terminal_output` (Bud → Service)

```json
{
  "proto": "0.3",
  "type": "terminal_output",
  "id": "01...",
  "ts": 1731,
  "session_id": "sess_01H...",
  "byte_offset": 16384,
  "data": "base64 payload",
  "ext": {}
}
```

Rules:
- `byte_offset` addresses the FIRST byte of `data`, absolute from session
  start, monotonic per session, and never resets across daemon restarts or
  reattach
- chunks are ≤ 16 KiB and may split UTF-8 code points; reassembly is a consumer
  concern
- delivery is at-least-once: the service treats `(session_id, byte_offset)` as
  the idempotency key (stats and SSE emission gated on first insert)

### 6.4 `terminal_event` (Bud → Service)

```json
{
  "proto": "0.3",
  "type": "terminal_event",
  "id": "01...",
  "ts": 1731,
  "session_id": "sess_01H...",
  "event": "command_finished",
  "data": {
    "command_id": "cmd_01H...",
    "exit_code": 1,
    "duration_ms": 2311,
    "output_byte_start": 16384,
    "output_byte_end": 18101
  },
  "ext": {}
}
```

| `event` | `data` | Emitted when |
|---|---|---|
| `prompt_ready` | `{ "cwd"?: string }` | OSC 133 `A` (shell back at prompt); `cwd` from OSC 7 when available |
| `command_started` | `{ "command_id", "output_byte_start" }` | OSC 133 `B`→`C` (or sentinel-issued command dispatched) |
| `command_finished` | `{ "command_id", "exit_code"?, "duration_ms"?, "output_byte_start", "output_byte_end" }` | OSC 133 `D;<exit>` |
| `mode_changed` | `{ "mode", "integration" }` | alt-screen enter/exit, REPL pattern match, integration detection |
| `settled` | `{ "mode", "quiet_ms" }` | damage-quiet threshold reached in `tui`/`repl`/`unknown` modes, or in `shell` mode while a command is mid-flight (inline TUIs that never enter the alternate screen), or — in any mode — at the first quiet point after a programmatic `terminal_send` gesture (input is activity: a gesture the program ignores, or one typed at an idle prompt, still settles); an idle at-prompt shell otherwise stays silent and emits `prompt_ready` instead |
| `output_gap` | `{ "from_offset", "resume_offset" }` | ring truncation on resume (§6.1) |
| `interactive_started` | `{ "command_id", "signal": "alt_screen"\|"bracketed_paste", "ready", "painted" }` | the OPEN command launched an interactive program (alt-screen entry, or a mid-command bracketed-paste enable — shells keep `?2004` off while a command runs, so an enable is the child speaking). A command-await HOLDS this outcome until the program is READY — painted (screen changed since `command_started`) and damage-quiet — or the 10 s readiness cap expires (`ready:false`); "interactive" is not "ready" (codex enables bracketed paste ~250 ms after exec and paints seconds later) |
| `child_exited` | `{ "exit_code"?, "signal"?: string }` | session root process exited (`signal` is a name such as `"SIGTERM"`) |

Rules:
- `command_id` is a daemon-minted ULID; the service persists `terminal_command`
  rows keyed by it and slices transcript output via the byte range
- `exit_code`/`duration_ms` are **omitted** (not null) when unknown
  (e.g. a `command_finished` synthesized without an observed start)
- an event's byte references never point past output the service has not yet
  been sent
- unknown `event` values must be ignored (additive evolution); the service
  still forwards them to SSE
- `mode: "unknown"` with heuristic settling is the honest fallback; producers
  must not fabricate `command_finished` without a marker or sentinel exit code

### 6.5 `terminal_send_result` (Bud → Service)

```json
{
  "proto": "0.3",
  "type": "terminal_send_result",
  "id": "01...",
  "ts": 1731,
  "session_id": "sess_01H...",
  "request_id": "req_01H...",
  "dispatched": true,
  "outcome": { "event": "command_finished", "data": { "command_id": "cmd_01H...", "exit_code": 0, "duration_ms": 412, "output_byte_start": 0, "output_byte_end": 640 } },
  "error": null,
  "ext": {}
}
```

`outcome` mirrors the terminating `terminal_event` when `await` was requested,
`null` otherwise; `await:"command"` may also terminate with the synthetic
`{ "event": "input_absorbed", "data": { "signal": "settled"|"prompt_ready", ... } }`
outcome (§6.1), or with the synthetic
`{ "event": "command_running", "data": { "mode", "static_ms", "command_id"? } }`
outcome when the command is still running but the visible grid has been
static for the daemon's 10s cap (a server or watcher gone idle, or a silent
step): the active-hold rule of the awaited observe's `no_activity`, applied to
command sends. The service reports it as `status: "still_running"`. Await failures use canonical codes (`TIMEOUT`, `CANCELED`);
validation failures use descriptive strings (`ambiguous_interaction`,
`session_not_found`, …). Screen/delta payloads are not part of send results;
`terminal_observe` is the inspection surface, and byte-exact history is a
service-side read from `terminal_session_output` by offset range.

### 6.6 `terminal_observe_result` (Bud → Service)

```json
{
  "proto": "0.3",
  "type": "terminal_observe_result",
  "id": "01...",
  "ts": 1731,
  "session_id": "sess_01H...",
  "request_id": "req_01H...",
  "view": "screen",
  "output": "base64 text payload",
  "lines_captured": 24,
  "changed": true,
  "mode": "tui",
  "integration": "osc133",
  "alt_screen": true,
  "cursor_row": 3,
  "cursor_col": 11,
  "ring_next_offset": 84213,
  "outcome": { "event": "settled", "data": { "mode": "tui", "quiet_ms": 300 } },
  "error": null,
  "ext": {}
}
```

`outcome` is present only for awaited observes (§6.1 `await`): the
terminating fact `{ event, data }` — `settled` (idle terminal, nothing
unseen; `data.immediate: true` when true at wait start), `stalled` (unseen
content stayed quiet for the stall window — look at it), `no_activity`
(v0.1.17 active hold: the visible grid stayed static for the daemon's 10s
static cap while a command was open — the program is most likely idle
awaiting input; `data.static_ms` reports the static stretch),
`command_finished` (with its exit code), `prompt_ready`, or `closed`.
(`idle` was the pre-knobless command-await vocabulary; consumers keep
tolerating it.)

`ring_next_offset` is the output-stream offset the emulator state reflects at
observe time: a client can render an observation as a snapshot and resume the
output stream from exactly that offset — no duplication, no gap.

`view: "screen"` results also carry `output_ansi` (base64): the grid
serialized as ANSI — SGR color/style runs plus a final cursor-position
sequence — so replaying it reproduces presentation, not just text. The
snapshot endpoint surfaces it as `screen_ansi`; clients should prefer it over
`screen_text` when present (plain text made reloading into a colorful TUI
look broken).

`delta` is a grid-diff: the lines that changed since the previous observe/send
snapshot for the session (`changed: false` with empty output when nothing
did).

### 6.7 Model-facing tool surface (service-side, for reference)

- `terminal.run { command }` → send with `await: "command"` → tool result
  `{ exit_code, duration_ms, command_id, output, truncated?, mode,
  integration, cwd }` (output sliced by the command byte range, tail-kept at
  64 KiB of raw bytes, then rendered as plain text: escape sequences dropped,
  `\r`/`\b` and CSI `K`/`G` line edits applied, CRLF to LF, trailing spaces
  and blank edge lines trimmed; `output_bytes` counts the raw bytes). On service timeout (~2 minutes) the result reports still-running —
  never a fabricated failure. A non-zero exit code is a normal result, not an
  error. While a command is already open the result is `status:
  "terminal_busy"` with guidance (nothing is typed). Every terminal tool
  result carries `open_command` (`{command_id, running_ms}` or null) — the
  fact that distinguishes an idle prompt from an inline TUI running under a
  shell, since both report `mode: "shell"`.
- `terminal.send { raw_text | key, submit? }` → `await: "settled"` followed by
  an explicit `delta` observe (send-plus-proof). `raw_text` presses Enter
  afterward by default (`submit: false` types without submitting; ignored for
  `key` gestures).
- `terminal.observe { view?, lines? }` → tool default `view: "delta"`. Output
  is tail-capped at 32 KiB for the model (`truncated`).
- `terminal.wait {}` → the knobless wait: an awaited `terminal_observe`
  (`await: "settled"`, `quiet_ms: 1500`) with nothing for the model to
  configure (design rule: no foresight — the retired `until` knob mis-chose
  "wait for the program to exit" during inline-TUI sessions). Tool result
  `{ outcome, waited_ms, output (delta since the last look), changed,
  exit_code?, mode, open_command }` with `outcome ∈ settled | stalled |
  no_activity | command_finished | prompt_ready | closed | timeout |
  interrupted | superseded` — `stalled` means unseen output went quiet (a
  TUI question, a finished step): read it and act; `no_activity` means the
  screen stayed static for the daemon's 10s static cap (the program looks
  idle: act instead of re-waiting). Re-waiting after a stall holds while
  the terminal is visibly changing; against a static screen it costs one
  static cap per call. One provider call per wake: the turn parks in
  `/agent/state.phase: "waiting_for_terminal"` (§3.2) for up to the
  30-minute service budget (`timeout` = call again); a human interrupt ends
  it as `interrupted`; a follow-up user message ends it as `superseded` and
  finishes the turn (§7.1 `final.reason`). `terminal.run` may also report
  `status: "input_absorbed"` (§6.1).
- `wait_for` and the readiness-confidence vocabulary do not exist in tool
  schemas or prompts.

### 6.8 Grid Sync (additive; plan/terminal-grid-sync)

**Watch scrollback baseline (2026-08-27, mobile cumulative-scrollback fix):**
a FRESH `terminal_grid_watch enabled` (no live watch loop) starts
scrollback-clean — pending `scrollback_push` backlog accumulated while
unwatched is discarded, never shipped, because the attaching viewer's
snapshot already covers that history. `enabled` while a watch loop is
already live is an idempotent re-arm: the daemon emits one force-full frame
in place, pending pushes survive (they are real deltas for connected
viewers), and `generation` stays continuous. `scrollback_push` is therefore
strictly incremental relative to the frames the current watch has emitted;
`full: true` never redefines it, and history replayed while (re)attaching a
daemon-side session (e.g. after a daemon restart/upgrade) is never counted
as scrolled — it predates the attachment and reaches clients via the
snapshot.

Server-authoritative grid deltas for live client rendering. The byte stream
(§6.3) remains the durable transcript and resume substrate; grid frames are
the live *rendering* transport for clients that opt in, and are emitted only
while at least one viewer is watching. Neither frame has a typed BudEnvelope
slot — both travel via the `legacy_json` payload.

#### 6.8.1 `terminal_grid_watch` (Service → Bud)

```json
{ "type": "terminal_grid_watch", "proto": "0.3", "session_id": "sess_01H...", "enabled": true }
```

- Idempotent. `enabled: true` (re)starts emission and always produces an
  immediate `full` frame; `enabled: false` stops it.
- Watch state dies with the daemon's session attachment and the WS
  connection. The service refcounts grid viewers per session and re-arms on
  **every viewer join** (a newcomer to an already-watched session has no
  baseline, and the daemon cannot target one SSE connection — the fresh full
  is idempotent for existing viewers), on every `terminal_status
  state:"ready"` while viewers exist (covers ensure/reconnect/resize), and
  disarms when the last viewer leaves.

#### 6.8.2 `terminal_grid` (Bud → Service)

```json
{
  "type": "terminal_grid", "proto": "0.3", "session_id": "sess_01H...",
  "generation": 42, "full": false,
  "cols": 120, "rows": 40, "alt_screen": false,
  "cursor": { "row": 12, "col": 7, "visible": true },
  "dirty_rows": [ { "row": 12, "runs": [ { "t": "cargo test", "fg": 2 }, { "t": " ok", "fg": [0, 255, 0], "a": 1 } ] } ],
  "scrollback_push": [ [ { "t": "a line that scrolled off" } ] ],
  "scrollback_dropped": 0
}
```

- **Runs**: a row is maximal same-presentation text runs. `t` required; `fg`/
  `bg` omitted = terminal default, palette index number (0–255) or `[r,g,b]`
  truecolor; `a` attr bitfield (1 bold, 2 dim, 4 italic, 8 underline, 16
  inverse, 32 strikeout), omitted = 0. Wide chars appear once; zero-width
  combiners stay attached; trailing default-styled blanks are trimmed (client
  clears the rest of the row). Run text is cell text: a tab lives in exactly
  one grid cell (the emulator stores `\t` in the tab's start cell) and is
  exported as a single space — clients must never re-expand tabs (CSS
  `white-space: pre` would re-expand at per-span tab stops and misalign
  columns, e.g. BSD `ls` output). The run object is additive (future keys:
  hyperlinks, underline styles).
- **Deltas** are relative to the previously emitted frame. Cadence:
  event-driven — the daemon emits when session activity produces damage,
  after a ~8 ms coalescing beat (a burst of PTY chunks becomes one frame)
  and floored by a ~16 ms minimum inter-frame gap (~60 fps cap; a row
  overwritten many times inside the window ships once, and slow consumers
  skip intermediate states by construction). An idle poll (~100 ms) covers
  predict-gate flips that paint nothing. `full: true` means `dirty_rows` covers every row
  (watch start, resize, viewport scroll, alt-screen toggle). Cursor-only
  changes emit a frame with empty `dirty_rows`.
- **`generation`** is monotonic per daemon session attachment starting at 1.
  A client seeing anything other than `last + 1` (SSE drop, daemon restart —
  which resets to 1) must treat its grid as untrustworthy and recover via
  reconnect (the watch re-arm produces a fresh `full`).
- **`scrollback_push`**: lines pushed into scrollback history since the last
  frame, oldest first (exact even at emulator history-cap saturation; the
  alt screen never pushes). **`scrollback_dropped`** is a best-effort count
  of pushes lost since the last frame (pending-buffer overflow, tracking
  loss); any nonzero value means the client's accumulated scrollback has a
  seam.
- The service forwards frames live (SSE `terminal.grid`, §7.2) and stores
  nothing — grid state is reconstructible, so frames are excluded from the
  SSE replay buffer.

#### 6.8.3 Predictive echo sequencing (additive)

Client-side predictive echo (mosh-style ghost text) rides three additive
fields; all are optional for compatibility with pre-phase-3 peers.

- `terminal_input` (Service → Bud) gains `input_seq` (client-minted,
  monotonic per page session; BudEnvelope typed field **4** — field 3 is the
  retired 0.2 `await_ready`). Browser input posts carry it as `seq` on
  `POST /terminals/:session_id/input`.
- `terminal_grid` gains:
  - `applied_input_seq`: highest `input_seq` the daemon has written to the
    PTY. A client retires its prediction chunks with `seq <= applied` — the
    authoritative echo owns those cells now.
  - `predict_ok`: daemon-computed gate. True only at an interactive prompt:
    mode ∈ {shell, repl} with **no open command**, primary screen, and the
    PTY line discipline not in the silent-canonical state
    (`ICANON && !ECHO`, the classic password prompt). Note this is an
    exclusion, not `ECHO && ICANON`: readline/zle shells sit at the prompt
    in raw mode with kernel echo off and echo app-side — exactly what
    predictions model. A gate flip with no accompanying damage forces a
    frame on the idle poll (a password prompt closes the gate within
    ~100 ms). The
    termios facts come from the v2 holder IPC op `QueryTermios` (holder
    PROTO_VERSION 2); surviving v1 holders answer nothing and the gate
    stays closed.
- Client rules: predict only printable bursts and backspace over the
  unflushed tail; anything else (Enter, control keys, gate closure, failed
  input posts, reconnects) clears all ghosts. Ghosts render in a distinct
  tentative style after the authoritative cursor and are never written into
  grid state.

#### 6.8.4 Mouse + cursor-key facts (additive)

`terminal_grid` frames carry the application's input-mode DECSET facts so
grid clients can encode input correctly (all optional; older daemons omit
them, and mode toggles force a frame even when they damage no cells):

- `mouse: { report, sgr, alt_scroll }` — `report` is the highest enabled
  reporting level (`none` | `click` (1000) | `drag` (1002) | `motion`
  (1003)); `sgr` = extended coordinates (1006); `alt_scroll` = the
  alternate-scroll convention (1007, default-on like real terminals).
- `app_cursor: bool` — DECCKM: cursor keys must be sent as SS3 (`ESC O x`)
  instead of CSI. Pagers in smkx (`less`) ignore CSI arrows entirely.

Client behavior: mouse events are encoded (SGR preferred; legacy X10 with
coordinates clamped to the UTF-8-safe range) only while `report != none`,
with Shift bypassing to native browser selection (terminal convention).
Wheel: `report != none` → SGR wheel buttons 64/65 at the hovered cell;
otherwise in the alt screen with `alt_scroll` → arrow keys (SS3 when
`app_cursor`); otherwise the primary screen scrolls local scrollback
natively.

#### 6.8.5 Scroll-hint delta (additive)

Scrolling marks the whole viewport damaged in the emulator, which would ship
a full frame per scroll step (~KBs at up to 60 fps — the dominant grid-sync
WAN cost). Instead, when a pending full repaint can be explained by a
vertical shift, the daemon emits a **shift delta**:

- `row_shift: n` (non-`full` frames only; omitted when zero): the client
  first moves its viewport content UP by `n` rows (negative = down) —
  `new[i] = old[i + n]` — then applies `dirty_rows` as usual.
- Detection is take-time and identity-based: each viewport row carries a
  stable identity (its cell-buffer address, which survives every emulator
  rotation) plus a content hash; the shift is the dominant offset that maps
  current rows onto the last emitted frame's rows, and every row the shift
  cannot account for byte-for-byte (revealed, rewritten, region-static) is
  included in `dirty_rows`. Correctness never depends on the hint — any
  ambiguity (no baseline, resize, alt toggle, under a quarter of rows
  matching) degrades to a true `full` frame.
- Multiple scroll steps between frames collapse into one net shift; region
  scrolls (vim with a status line) emit the region's shift with the static
  rows re-sent as dirty; whole-screen replacements (a giant output burst)
  legitimately remain fulls.
- Generation contiguity rules are those of ordinary deltas.

Measured on the validation harness: paced scrolling ships ~50 shift frames
per 1 full, at ~5× fewer bytes per frame even on a sparse screen.

#### 6.8.6 Cursor style facts (additive)

The frame `cursor` object gains `shape` (`block` | `underline` | `beam`) and
`blink` — DECSCUSR facts (vi-mode aware via the emulator), frame-worthy on
change like the other input-mode facts since DECSCUSR paints no cells.
Absent on older daemons; clients render a blinking block then. Hidden
cursors remain expressed via `visible`, never as a shape.

The emulator's default style is a **blinking block**, and prompt return
(OSC 133 `A`) resets DECSCUSR back to that default: full-screen apps
(nvim) leave an explicit steady style behind on exit and never restore it,
which would permanently steady the shell cursor. Prompt-level styling
(zsh vi-mode widgets) is emitted after the prompt marker and therefore
lands on top of the reset and is honored normally.

(Client-side, not wire: grid clients must route keyboard focus through a
hidden text element at the cursor position so IME composition, dead keys,
and non-keyboard insertions — emoji pickers — commit as ordinary input text;
mid-composition keydowns, keyCode 229, must not be translated.)

---

## 7. Browser SSE Contracts

All browser-facing streams must authorize the viewer before attaching listeners or replaying buffered data.

### 7.1 Agent Stream Events

`GET /api/threads/:thread_id/agent/stream` may emit:

- `agent.message_start`
  - `{ "turn_id": "01TURN...", "client_id": "uuidv7", "started_at": "2026-04-21T19:00:01.000Z" }`
- `agent.message_delta`
  - `{ "turn_id": "01TURN...", "client_id": "uuidv7", "delta": "Cloning " }`
- `agent.message_done`
  - `{ "turn_id": "01TURN...", "client_id": "uuidv7", "text": "Cloning repository...", "segment_kind": "intermediate", "started_at": "2026-04-21T19:00:01.000Z", "finished_at": "2026-04-21T19:00:05.250Z", "duration_ms": 4250, "duration_source": "service_wall_clock" }`
  - Emitted after the model call finishes, the execution checkpoint passes, and the agent loop validates its continuation/final decision, before ledger/transcript persistence. `segment_kind` is `intermediate` when tools follow, otherwise `final` for a validated answer. Completion and classification are one event, retaining the draft's `client_id`. No provider-specific advance phase prediction is required.
  - Clients complete/classify the row atomically: intermediate text permits the next-action spinner; final text remains the answer without restarting that spinner. Keep turn success/persistence separate until `final`; errors or cancellation can still follow. Reconnects recover the same classification from `draft_assistant.segment_kind`.
  - This is additive: old clients ignore the field and retain previous behavior. No daemon upgrade or schema migration is required.
- `agent.reasoning_start`
  - starts a visible provider reasoning draft row
  - `{ "turn_id": "01TURN...", "client_id": "uuidv7", "llm_call_id": "01LLM...", "index": 0, "provider": "ds4", "provider_model": "deepseek-v4-flash", "started_at": "2026-06-05T20:00:01.000Z" }`
- `agent.reasoning_delta`
  - appends sanitized display text to the draft reasoning row; provider replay payloads are not included
  - `{ "turn_id": "01TURN...", "client_id": "uuidv7", "delta": "I should inspect the terminal state." }`
- `agent.reasoning_done`
  - replaces the draft reasoning row with a persisted canonical `role: "reasoning"` message
  - `{ "turn_id": "01TURN...", "client_id": "uuidv7", "message_id": "uuid", "text": "I should inspect the terminal state.", "message": { "message_id": "uuid", "client_id": "uuidv7", "role": "reasoning", "display_role": "Reasoning", "content": "I should inspect the terminal state.", "metadata": { "artifact_kind": "reasoning", "model_visible": false, "turn_id": "01TURN...", "llm_call_id": "01LLM...", "started_at": "2026-06-05T20:00:01.000Z", "finished_at": "2026-06-05T20:00:05.000Z", "duration_ms": 4000, "duration_source": "service_wall_clock" }, "created_at": "2026-06-05T20:00:05.000Z" } }`
- `agent.tool_call`
  - `{ "turn_id": "01TURN...", "client_id": "uuidv7", "call_id": "call_123", "name": "terminal.send", "args": { ... }, "started_at": "2026-04-21T19:00:01.000Z" }`
  - Terminal tool `args` mirror the model-facing schemas: `terminal.run` exposes `{ "command": "whoami" }`; `terminal.send` exposes exactly one gesture — `{ "raw_text": "partial" }` or `{ "key": "ctrl+c" }`; `terminal.observe` exposes `{ "view": "delta" }`-style args; `terminal.wait` exposes `{ "until": "settled" }`-style args. `wait_for` and legacy `text`/`submit`/`command`-on-send fields do not exist.
  - For historical web-view tools, `args` contains product fields only; examples include
    `target_host`, `target_port`, `path`, `title`, `proxied_site_id`, and
    `disable`. When `web_view.open` omits `target_host`, the service reuses
    the sole live view or defaults to localhost for creation. Multiple live
    views require a host. An explicit overlap can be resolved with the
    existing host or `allow_distinct_host: true`.
  - `web_view.list` accepts optional integer `target_port` (1–65535).
    Filter `proxied_sites` by owner, granted default machine and requested
    port before the 50-row limit. Include all loopback names and saved
    states. The current `web_view` attachment is independent of the filter.
    A port check neither reserves a port nor proves availability.
  - For `ask_user_questions`, `name` is `"ask_user_questions"` and `args` is a
    normalized request:

```json
{
  "schema": "ask_user_questions_request_v1",
  "request_id": "qr_01J...",
  "title": "Deployment details",
  "body": "A few details are needed before I continue.",
  "submit_label": "Send answers",
  "skip_all_label": "Skip all",
  "questions": [
    {
      "id": "target_environment",
      "kind": "single_choice",
      "label": "Which environment should I target?",
      "skippable": true,
      "choices": [
        { "id": "staging", "label": "Staging" },
        { "id": "production", "label": "Production" }
      ]
    }
  ]
}
```

- `agent.tool_result`
  - includes `turn_id`, `client_id`, `call_id`, compact tool `summary`, optional truncation metadata, authoritative `started_at`, `finished_at`, `duration_ms`, `duration_source`, and the persisted canonical `message`
  - completed `terminal.send` results expose gesture metadata in addition to the low-level `submitted` dispatch acknowledgement: `input_dispatched`, `command_sent`, `raw_text_sent`, `key_sent`, and `enter_requested`. Clients should prefer those fields over interpreting `submitted` as "Enter was pressed."
  - terminal tool messages may carry `message.metadata.path_context_before` and `message.metadata.path_context_after` when the service has cached daemon cwd context
  - terminal transport failures are recorded as structured tool results instead of uncaught agent-loop failures. Known offline cases include `error: "machine_offline"`, `code: "MACHINE_DISCONNECTED"`, `retryable: true`, and `ok: false`; timed-out waits use `TIMEOUT`, canceled waits use `CANCELED`, and unavailable sessions use `EXEC_FAILED`.
  - historical web-view tool results include a `web_view` payload with owned proxied-site
    and thread-attachment state. HTTP and WebSocket proxy availability
    describe transport capabilities. Each site's `listener_state` reports
    the last fresh probe or unknown. Neither verifies the application.
    On successful open the agent tests `local_url` and links the user to
    `web_view.view_url` for the selected page. The site's default URL can differ.
  - older tool results can include structured web-view transport failures
  - all tool details above are in `message.tool_payload`; duplicated outer fields are removed
  - `ask_user_questions` results use `message.tool_payload.result` with
    `schema: "ask_user_questions_tool_result_v1"` and `summary_markdown`.
    Tool `message.content` is human-readable summary text, not JSON to parse.
- `agent.message`
  - includes `turn_id`, `client_id`, `message_id`, `text`, and the persisted canonical assistant `message`
  - may represent an intermediate visible assistant text segment before later tool calls; `message.metadata.segment_kind` is `intermediate` for those rows and `final` for final assistant rows
  - persisted assistant rows include `message.metadata.started_at`, `finished_at`, `duration_ms`, and `duration_source`
  - assistant and user messages may carry `message.metadata.path_context` with `schema: "terminal_cwd_v1"`; file-open routes use this server-side metadata when creating a file session from a clicked message link
- `agent.compaction_start`
  - emitted when automatic model-visible context compaction begins; no transcript row is created
  - `{ "turn_id": "01TURN...", "trigger": "auto", "reason": "context_limit|context_error_retry|model_downshift", "phase": "pre_turn|mid_turn", "tokens_before": 123000, "threshold_tokens": 258000, "context_window_tokens": 400000, "usable_context_window_tokens": 400000, "reserved_output_tokens": 128000, "usable_input_window_tokens": 272000, "effective_budget_tokens": 258000, "started_at": "..." }`
- `agent.compaction_done`
  - emitted after the completed checkpoint and its transcript marker row are persisted; the replacement history is never included
  - start payload plus `{ "checkpoint_id": "01CHK...", "tokens_after": 12000, "finished_at": "...", "context_budget"?: { ... }, "message"?: { ... } }`
  - when present, `context_budget` is the post-compaction authoritative budget snapshot and never includes raw checkpoint summaries or replacement history
  - when present (additive), `message` is the persisted `role: "compaction"` transcript row for this checkpoint — the same row `GET /messages` returns — so clients upsert it by `client_id` like any other row; clients that do not know the role should ignore it. Older services omit it.
- `agent.compaction_failed`
  - emitted after the failed checkpoint attempt is recorded when possible; raw provider errors and checkpoint internals are omitted
  - start payload plus `{ "error_code": "context_compaction_failed", "retryable": false, "finished_at": "..." }`
- `thread.title`
  - `{ "thread_id": "uuid", "title": "Short Title", "source": "generated_first_user_message", "updated_at": "..." }`
- `agent.resync_required`
  - `{ "error": "resync_required", "provided_cursor": "01CUR..." }`
- `final`
  - `{ "turn_id": "01TURN...", "status": "succeeded|failed|canceled", "message_id"?: "uuid", "text"?: "...", "reason"?: "superseded_by_user_message" | "waiting_for_threads", "error"?: "..." }`
  - `reason: "waiting_for_threads"`: the turn registered a `thread_wait` and ended without a final answer; the results arrive later as a delivery message (§ agent-started threads) that starts a new turn
- `heartbeat`

Resume rules:
- no-cursor attach is live-only
- bounded replay only replays events after a known cursor
- if the cursor is too old or unknown, the route emits `agent.resync_required`
- clients recover from replay misses by refetching `/messages` and `/agent/state`
- clients must quarantine `agent.resync_required.provided_cursor` and suppress reconnect paths that would reuse it while bootstrap recovery is in flight
- browser clients using native `EventSource` should also treat a `CONNECTING` error with an existing cursor as a stale-cursor recovery signal: close the native source, refresh `/messages` plus `/agent/state`, and attach only after a fresh cursor is available

Earlier personal-data tool rows replay. New [Contacts](#contacts-commands), [Location and Places](#location-and-places-commands) and [Health](#health-commands) commands use terminal frames.
Their `args` contain query fields only; ownership is derived from the admitted
thread and checked against its Bud owner. Results add `kind: "personal_data"`,
`ok`, and optional `error`/`retryable` to the live tool event. The canonical
message carries the full query result, permission version/history cutoff and
uncertainty labels. Missing consent returns `approval_required: true` and
`permission_settings_path: "/data"` in that result; it does not grant access implicitly.
These service-side tools remain available during manual Bud-offline chat.
No daemon frame changes or daemon upgrade are required; older clients can
render the canonical generic tool row. See the
[implemented data API](../plan/personal-data-ingestion-and-agent-triggers/implemented-contact-api.md)
for first-party routes and bounded query semantics.

Durable admission mode (`AGENT_INVOCATION_MODE=durable`; default is legacy)
adds `invocation` to message-create/retry responses. A fresh admission returns
`agent.started: false` and `agent.queued: true`; persistence is not a claim
that execution has begun. `/agent/state` adds bounded `invocations` and
`pending_questions` arrays, scoped to the authenticated thread owner.
Invocation fields include `invocation_id`, `turn_id`, `input_message_id`,
`origin`, `status`, model/reasoning, `reserves_thread`, attempt, outcome and
scheduling/cancellation timestamps. Worker identities and fences are private.
Question rows carry `request_id`, `turn_id`, `client_id`, `call_id`, `request`
and `created_at`. Answer responses may return
`continuation: "durable_invocation"` with `invocation_id`; clients should
refresh canonical state/messages. Client support and controlled server
cutover are required before enabling this mode. No daemon wire change.

#### App data permission requests and recovery

Use the [permission commands](#permission-commands) from a live human
turn. The durable service reports issuance through `features.app_keys`
in `GET /api/data/status`. Both permission names remain presentation
and continuation identifiers after their removal from the provider catalog.

After the request and parked invocation commit together, `agent.tool_call`
uses `name: "data_request_api_key"` and `args` containing the public serialized
request, including `request_id`. The invocation waits for human input and keeps
its thread reservation. The event is a notification, not the durable record.

`GET /api/threads/:thread_id/agent/state` adds `pending_data_requests`, bounded
to 20 entries ordered by creation time and request ID. Each entry contains:

| Field | Meaning |
|---|---|
| `request_id` | Durable access request ID |
| `turn_id`, `call_id` | Original invocation turn and provider tool call |
| `client_id` | Original tool-row ID, or null if unavailable |
| `request` | Public serialized request and immutable permission/destination metadata |
| `created_at` | Request creation timestamp |

Rows require matching owner, thread, invocation and waiting action, a retained
thread reservation and no cancellation request. Older services may omit this
array. Clients refresh canonical state after reconnect and decisions; they must
not rely on SSE replay or a process-local `pending_tool` alone.

Review and decisions use the normal authenticated first-party API:
`POST /api/data/access-requests/:id/decision` accepts
`{decision:"approve"|"decline", expected_version, idempotency_key, review_hash?}`. The
server checks the viewer against the stored request before mutation. Opening a
review or sending an ordinary chat message does not approve access.

Approval, decline or expiry resumes the same invocation and turn when its
selected Bud/model is available. The canonical tool result has
`kind: "app_data_permission"`, `ok`, public `request`, optional public `key`
metadata and a summary. Later tool calls from the paused provider response are
recorded as not executed due to permission; they are not dispatched on resume.
Clients reconcile the original tool row by `client_id` from `/messages`.

Neither pending requests nor ordinary tool results, SSE or transcripts contain
query credentials, verification hashes or encrypted credential envelopes.
The backend helper receives protected delivery through signed setup endpoints.
See the [app data API](../plan/personal-data-ingestion-and-agent-triggers/implemented-app-data-api.md)
and [handoff contract](../plan/personal-data-ingestion-and-agent-triggers/app-key-handoff.md)
for exact request, decision, setup and revocation contracts. Issuing new proposals requires CLI v13. Existing app API credentials remain valid.

#### Automation activation reviews and recovery

Automation management uses [terminal commands](#automation-commands) during a
human invocation. Draft creation and edits require separate approval to run.
`GET /api/data/status` exposes the effective `features.automation_proposals`
capability; clients must treat an absent or false capability as unavailable.

Once an activation proposal and parked invocation commit, `agent.tool_call`
uses `name: "automations_request_activation"` and `args` containing the public
serialized proposal, including its immutable definition, draft/grant versions,
proposal version, status and expiry. The event only announces the durable review.

`GET /api/threads/:thread_id/agent/state` adds `pending_automation_requests` in
durable mode. Each of at most 20 entries contains `proposal_id`, `turn_id`,
`client_id`, `call_id`, `proposal` and `created_at`. Queries require matching
owner/thread/invocation/waiting action, a retained thread reservation and no
cancellation request. Older services omit the array. Clients recover from this
array after reconnect even when `pending_tool` is empty, and reconcile rows by
their original `client_id`.

Human-authenticated review routes are `GET /api/automations/proposals`,
`GET /api/automations/proposals/:id`,
`POST /api/automations/proposals/:id/decision`, and
`POST /api/automations/proposals/:id/cancel`. Decisions accept
`{decision:"approve"|"decline", expected_version, idempotency_key}`; cancellation
accepts `{expected_version, idempotency_key}`. Ownership is checked before
mutation; approval revalidates the exact draft and grant and atomically stores
the activated revision and decision receipt. Opening a review or chatting does
not approve it. Approval being unavailable does not prevent decline/cancel.

Approval, decline, expiry or stale review resumes the same invocation when its
selected Bud/model is available. The canonical result has
`kind: "automation_proposal"`, `ok`, public `proposal` and `summary`. Calls after
the paused call in the same provider response receive
`not_executed_due_to_automation_review`; they are not dispatched automatically.
Canceling the invocation closes its pending review without resuming work.
Ordinary management results use `kind: "automation"`, `ok`, query/mutation args
and the public result in the canonical message. Persisted results replay as
tool results, without executing management operations again.

This is additive REST/SSE behavior with no daemon frame changes or required
daemon upgrade. Older clients may render generic tool results; newer clients
must tolerate missing capability and pending-review fields on older services.

### 7.2 Terminal Stream Events

A thread can hold several terminals (up to 8), each with a per-thread handle
(`t1`, `t2`, …) and one marked default. Terminals are addressed by session id:

- `GET /api/threads/:thread_id/terminals` lists the live ones.
- `POST /api/threads/:thread_id/terminals` opens one: `{ "ensure_default": true }`
  returns the default (creating it only if the thread has none); otherwise
  `{ "cwd"?, "label"?, "request_key"? }` opens another, and a retry with the same
  `request_key` returns the same terminal. `409 terminal_limit_reached` at the cap.
- `DELETE /api/threads/:thread_id/terminals/:session_id` closes one.
- Everything else is per terminal: `/terminals/:session_id/{ensure,snapshot,stream,input,interrupt,resize,history}`.
  One SSE connection per terminal. A session id that does not belong to the
  thread, or is closed, is `404 no_terminal_session`.

The thread-level routes (`/api/threads/:thread_id/terminal…`) are removed. Thread
rows (list, detail, owner feed) carry
`terminals: [{ session_id, handle, label, state, is_default }]` in place of
`session_id`, `session_state` and `has_terminal_session`.

`terminal_ensure.config.cwd` is now sent when the session row has a directory
(the `cwd` given at open, or the last directory the shell reported). No frame
shapes changed and no daemon release is needed.

`GET /api/threads/:thread_id/terminals/:session_id/stream` may emit:

- `terminal.output`
  - `{ "data": "base64 payload", "byte_offset": 16384 }` (no `session_id`: the stream is thread-scoped)
  - SSE `id:` is the chunk's END offset (`byte_offset + decoded length`); a client's `Last-Event-ID` therefore always names the next byte it needs, and the server replays durable output from that offset on reconnect
- `terminal.status`
  - `{ "state": "ready|active|idle|closed", "info"?: { ... } }`, or `{ "state": "closed", "reason": "..." }` when the service closes the session (no `session_id`)
- `terminal.event`
  - `{ "session_id": "sess_01H...", "event": "command_finished", "data": { ... }, "ts": 1731 }` — §6.4 frames forwarded verbatim; non-output events carry no SSE `id` so output offsets stay the resume cursor
- `terminal.grid`
  - `{ "session_id": "sess_01H...", "generation": 42, "full": false, "cols": 120, "rows": 40, "alt_screen": false, "cursor": { ... }, "dirty_rows": [ ... ], "scrollback_push": [ ... ], "scrollback_dropped": 0 }` — §6.8.2 frames forwarded verbatim, minus envelope
  - emitted only to connections that opted in with `?grid=1` registered as grid viewers; carries no SSE `id` and is never buffered/replayed (a reconnecting grid client re-arms the watch and receives a fresh `full` frame)
- `terminal.machine_offline`
  - `{ "machine_id": "b_01H...", "reason": "disconnected" }`
- `terminal.machine_online`
  - `{ "machine_id": "b_01H..." }`
- `heartbeat`

`terminal.machine_offline` / `terminal.machine_online` are live presence signals and
are **never buffered/replayed**: a replayed stale transition reads as fresh
and triggers spurious client reconnects (which loop forever on connections
that never resume by offset).

Grid opt-in: `GET /terminals/:session_id/stream?grid=1` registers the SSE connection as a
grid viewer for its lifetime (refcounted across connections; every join
re-arms `terminal_grid_watch enabled:true`, the last one leaving sends
`enabled:false`). Grid connections attach **live-only** — no buffered-event
replay of any kind; their state rebuilds from the re-arm's full frame. Grid
clients still receive `terminal.status` / `terminal.event`; they ignore
`terminal.output` for rendering.

The old Bud-scoped `/api/terminals/:bud_id/stream` route is not part of the supported contract.

### 7.3 SSE Framing

Example:

```text
id: 01CUR...
event: agent.message
data: {"turn_id":"01TURN...","client_id":"uuidv7","message":{"message_id":"uuid","client_id":"uuidv7","role":"assistant","content":"...","created_at":"2026-03-22T22:10:00.000Z"}}

```

Rules:
- `id:` on the agent stream is the opaque resume cursor
- keep-alive heartbeats are valid SSE events even when no replayable data exists
- first-party clients should key optimistic user rows, draft assistant rows, and pending tool rows by `client_id`
- first-party clients should key draft reasoning rows by `client_id`, overlay `/agent/state.draft_reasoning` after bootstrap/recovery, and reconcile persisted reasoning from `agent.reasoning_done` or `/messages`
- first-party clients must not remove a visible assistant draft just because an `agent.tool_call` arrives; text before or between tool calls is persisted as an assistant `agent.message`
- first-party clients should use `terminal.event` facts (`command_started`/`command_finished`, `mode_changed`, `settled`) to render terminal progress instead of inferring it from elapsed time
- first-party clients should render `ask_user_questions` prompts from either a live `agent.tool_call` or `/agent/state.pending_tool` after refresh, and submit answers through the thread-scoped response route
- first-party clients should treat `/agent/state.phase: "waiting_for_user"` as paused human input rather than background loading, and may send normal follow-up messages through `/api/threads/:thread_id/messages`
- first-party clients should treat `/agent/state.phase: "waiting_for_terminal"` (pending `terminal.wait`) as the agent idling until the terminal settles or its command finishes — not as loading; a follow-up message supersedes the wait (`final.reason: "superseded_by_user_message"`) and starts a fresh turn
- normal follow-up messages while `ask_user_questions` is pending are service-owned supersession: the service stores skipped answers for pending prompts, emits a completed tool row when possible, and may emit successful `final` without `message_id` or `text`
- newly created canonical tool, reasoning, and assistant work rows use the same durable metadata shape under `message.metadata`: `turn_id`, `started_at`, `finished_at`, `duration_ms`, and `duration_source`
- legacy rows may omit some or all of those metadata fields; clients should ignore missing durations rather than inventing estimates
- tool `message.content` remains the model-replay payload and should not be assumed to mirror timing-only metadata fields
- compaction `start`/`failed` events are activity markers only; the durable record of a completed compaction is the `role: "compaction"` transcript row (also attached to `agent.compaction_done.message`)
- reasoning messages are browser-visible transcript rows only; clients must not treat `role: "reasoning"` rows as assistant text for thread previews, push notifications, or model-visible replay
- compaction messages (`role: "compaction"`, `display_role: "Context compacted"`) are browser-visible transcript rows only: `content` is the summary the model now carries in place of the earlier history, and `metadata` carries `artifact_kind: "context_compaction"`, `model_visible: false`, `checkpoint_id`, `turn_id` (live rows only), `trigger`, `reason`, `phase`, `tokens_before`, `tokens_after`, `compacted_through_message_id`, `compacted_through_llm_call_id`, `source_provider`, `source_model`, `source_reasoning_effort`, `replacement_history_message_count`. `created_at` is the checkpoint completion time, i.e. the position of the cut. Clients must not treat them as assistant text for previews, notifications, or replay, and unknown-role handling must render nothing rather than fail

---

## 8. Ordering and Delivery

- Bud must preserve terminal-output order within a session
- `terminal_output.byte_offset` is monotonic per session, absolute from session start, and never resets across daemon restarts or reattach
- terminal history correctness comes from durable storage keyed by `(session_id, byte_offset)`
- agent-stream replay is intentionally bounded and process-local; transcript correctness comes from `/messages` plus `/agent/state`
- a cursor rejected by `agent.resync_required` is not a durable ordering point and must not be retried without a fresh `/agent/state` bootstrap
- push delivery correctness comes from the durable `push_notification_outbox` plus per-thread read-watermark suppression rules rather than any in-memory stream state
- service may ignore heartbeats, closes, or timeouts from superseded Bud sockets after a reconnect replaces the active tracker

---

## 9. Error Codes

Common service/Bud codes:

- `AUTH_FAILED` — invalid dev token bypass, bad device proof, unknown Bud, or installation mismatch
- `PROTO_VERSION_MISMATCH` — invalid envelope or incompatible `proto`
- `UNSUPPORTED_PAYLOAD` — protobuf `BudEnvelope` used an unknown payload oneof field in the reserved payload range
- `BUD_BUSY` — Bud cannot accept the requested work right now
- `EXEC_FAILED` — terminal/session operation failed before completion
- `TIMEOUT` — terminal wait/observe/send operation timed out
- `CANCELED` — user or system canceled the active work
- `MACHINE_DISCONNECTED` — the machine disconnected during active work
- `SERVER_RESTARTED` — service restarted and lost ephemeral runtime state

HTTP auth rules:
- `401` is for unauthenticated browser requests
- `404` is for authenticated users requesting someone else’s owned resource

---

## 10. Illustrative Flows

### 10.1 Device Claim / Dev Bypass

```text
Bud                  Service
---                  -------
/api/device-auth/start ─▶ create pending flow
browser approval ──────▶ issue bud + device_secret
hello(bud_id)  ────────▶ issue nonce
hello_proof    ────────▶ verify HMAC(device_secret, nonce)
hello_ack      ◀─────── session_id
```

Local smoke/dev harnesses may use `hello(token)` only when the token equals `DEV_BUD_TOKEN_BYPASS`.

### 10.2 Reconnect

```text
Bud                  Service
---                  -------
hello(bud_id)  ─────▶ issue nonce
hello_challenge ◀────
hello_proof    ─────▶ verify HMAC(device_secret, nonce)
hello_ack      ◀──── session_id
reconnect_report ───▶ operation/stream summary (empty lists today)
reconciliation_decision ◀── service current/unknown states
```

### 10.3 Terminal Send

```text
Service → Bud: terminal_send{text|key, submit?, await?}
Bud → Service: terminal_output(byte_offset, data)*  +  terminal_event(command_started/command_finished/...)
Bud → Service: terminal_send_result{submitted, delta, readiness, error}
Service → Browser SSE: terminal.output*, terminal.event*, terminal.status as applicable
Agent tool args/results exposed to browsers use `terminal.send{command|raw_text|key}` plus gesture metadata; the `text`/`submit` shape above is the current Service → Bud wire frame.
```

### 10.3.1 Human Terminal Interrupt

```text
Browser → Service: POST /api/threads/:thread_id/terminals/:session_id/interrupt
Service → Bud: terminal_send{key:"ctrl+c"} (dispatch-only)
Service: reject older pending send/observe waits for the session as "interrupted"
Service → Browser SSE: agent.tool_result with conservative interrupted result when an agent tool was pending
```

### 10.4 Agent Resume

```text
Browser: GET /api/threads/:thread_id/agent/state
Browser: GET /api/threads/:thread_id/agent/stream?after=<stream_cursor>
Service: replay newer buffered events if cursor is known
Service: otherwise emit agent.resync_required
```

### 10.5 Ask User Questions

```text
Agent model → Service: ask_user_questions{questions[]}
Service: normalize and persist agent_question_request
Service → Browser SSE: agent.tool_call{client_id:"uuidv7", name:"ask_user_questions", args:{request_id,...}}
Browser → Service: POST /api/threads/:thread_id/agent/question-requests/:request_id/responses
Service: validate answers against stored request
Service → Agent model: one ask_user_questions_tool_result_v1 payload
Service → Browser SSE: agent.tool_result with user_questions result
```

If the service no longer has the live in-memory waiter when the response is
accepted, it persists a user message containing the same self-contained Q/A
summary and starts a normal follow-up agent turn.

If the browser sends a normal follow-up message while the thread has pending
`ask_user_questions` rows, the service closes all pending prompts for that
thread as skipped before persisting the new user message. The message-create
response remains `{ "message_id": "uuid", "client_id": "uuidv7" }`. The old
waiting turn emits a skipped `agent.tool_result` when possible and then:

```json
{
  "turn_id": "01TURN...",
  "status": "succeeded",
  "reason": "superseded_by_user_message"
}
```

No assistant `message_id` or `text` is created for that old turn.

### 10.6 Bud Offline Message Send

```text
Browser → Service: POST /api/threads/:thread_id/messages
Service: authorize thread and resolve owning Bud environment
Service: if Bud is offline, skip terminal context sync and terminal ensure
Service: persist user message
Service: start agent with environment.mode="machine_offline"
Service → Browser: 201 with canonical message and agent.mode="machine_offline"
Service → LLM provider: normal transcript plus offline instruction, with Bud-specific tools omitted
Service → Browser SSE: normal assistant/tool/final events
```

If the Bud reconnects before a later provider step, the service refreshes environment and can offer the normal Bud-specific tool catalog again. If the Bud disconnects during a Bud-specific tool, the tool result is model-visible and the turn may continue.

---

## 11. Security

- production onboarding must use browser-mediated device claim; database-backed legacy enrollment tokens are disabled on daemon gateways
- `DEV_BUD_TOKEN_BYPASS` is local-only and must not be configured in deployed environments
- device secrets must never be logged and should be stored with restrictive local permissions
- reconnect auth should always use challenge-response, not reusable bearer secrets on the wire
- TLS is required for deployed WebSocket traffic
- gRPC data streams must be subordinate to an authenticated gRPC control session and must be rejected if `bud_id` or `device_session_id` does not match the active control tracker
- browser SSE/REST reads must authorize ownership before any replay, attach, or data fetch
- browser `ask_user_questions` response writes must authorize the thread before
  loading the question request row, and request ids belonging to another thread
  or owner return `404`
- browser proxy-session reads, revokes, and edge attaches must authorize `proxy_session.created_by_user_id` before checking or opening daemon streams
- browser proxied-site reads/mutations must authorize `proxied_site.created_by_user_id`; thread web-view attachment must authorize the thread first, derive the Bud from that thread, and then verify the proxied site belongs to the same owner and Bud
- proxy-domain gateway requests must validate the endpoint-host viewer cookie
  before opening daemon operation/stream rows; `bud.dev` cookies, auth headers,
  and Bud credentials must not be forwarded to local apps
- endpoint-host local-app cookies may be forwarded only after stripping proxy
  viewer and reserved Bud proxy cookie names; local-app `Set-Cookie` values
  must be host-only on the endpoint host and cannot overwrite reserved gateway
  auth cookie names
- browser file-session reads, revokes, and edge attaches must authorize `file_session.created_by_user_id` before checking or opening daemon streams
- thread file-viewer opens must authorize the owning thread before creating `file_session` rows, derive the Bud from that thread, and stamp `file_session.created_by_user_id` with the acting viewer
- localhost proxy sessions must deny non-loopback targets at the service boundary; product proxied sites allow only `127.0.0.1`, `::1`, or exact `localhost`, and the daemon re-checks local policy plus `localhost` loopback resolution before any local HTTP side effect
- localhost proxy streams require an authenticated data-plane carrier with `localhost_http_proxy` negotiated. The default open-source baseline is binary `BudEnvelope` over WebSocket; `h2_data` and future QUIC carriers may be selected when configured.
- localhost WebSocket proxy sessions require an authenticated WebSocket-capable carrier with `localhost_websocket_proxy` negotiated. Endpoint-host viewer auth, site state, and connection limits are enforced before daemon WebSocket open allocation.
- file read streams require an authenticated data-plane carrier with `file_read` negotiated. The default open-source baseline is binary `BudEnvelope` over WebSocket; `h2_data` and future QUIC carriers may be selected when configured.
- file sessions are limited to the daemon's `workspace` root in this phase, and the daemon re-checks path, symlink, regular-file, max-byte, range content-identity, and during-read identity policy before sending bytes
- Bud-local LLM streams require an authenticated data-plane carrier with
  `local_llm_http` negotiated and healthy `capabilities.llm` for logical server
  id `ds4`. The daemon accepts only loopback `http://` ds4 origins from local
  config, advertises no raw URL, allows only `POST /v1/responses`, strips
  unsafe headers, and enforces request/response limits.
- future QUIC data sessions must attach with a short-lived token bound to the active authenticated Bud, device session, control transport session, allowed endpoint candidates, and allowed stream families; token issuance/attach is not part of the active WebSocket/HTTP2 protocol yet
- push endpoint registrations and unread/read watermarks are user-owned resources; normal client-directed reads and deletes are scoped to the authenticated owner
- the push registration route may additionally server-side reclaim the same provider token or reused installation id from stale prior ownership so a logged-out account cannot keep receiving notifications for a device now registered by another user

---

## 12. Changelog

- **Current**
  - Command output in terminal tool results is plain text (`commandOutputText`): no colour codes, no OSC 133 `D` marker or zsh partial-line mark, carriage-return redraws resolved to their last state. Service only.
  - The task a fresh thread is started with carries `metadata.kind: "thread_task"` (the model sees it labelled as a task from the user's own agent).
  - Stopping a thread from another thread (`thread_stop`, the waiting strip, Stop's cascade) sends ctrl+c to its running terminal commands. Deliveries for stopped, failed or expired work suggest retrying in the same thread with `thread_send`.
  - A repeated `thread_wait` for the same work returns the pending wait (`already_waiting: true`) instead of a second delivery.
  - Waits strip (phase 3b.4): `GET /api/threads/:thread_id/waits` and `POST /api/threads/:thread_id/waits/stop`.
  - Delegated thread waits (phase 3b, plan/bud-agent-architecture/phase-3b-delegated-waits.md): `thread_wait` takes `threads: [{ thread, invocation? }]` and `until: "all" | "first"`, never parks, and ends the turn (`final.reason: "waiting_for_threads"`) when the results are not ready; they arrive as one `thread_wait_delivery` message. New `thread_stop` tool row. Service and web together, with migrations `0084`/`0085`; no daemon change.
  - Inline-TUI misroute fixes (codex endgame; debug/terminal-send-codex-endgame-misclassification.md, plan/terminal-send-codex-misroute-fix.md). Daemon: per-attachment facts (open command, real-marker evidence) are seeded from ring replay on (re)attach; a bracketed-paste enable with no open command and no boundary within 1 s marks `interactive_foreground`, which `await:"auto"` treats as "not at a prompt"; sentinel command-awaits resolve `input_absorbed` (`data.bracketed_paste: true`) at a quiet point while `?2004` is enabled instead of riding the service budget; every auto resolution logs its decision inputs. Service (effective for all daemon versions): a durable open `terminal_command` row forces `await:"settled"` (reattach-amnesia override); still-running send reports attach a capped current-screen observation; the `terminal_send` tool description routes interrupts through `key` gestures. No frame shape changes.
  - Active hold for command sends: `terminal_send` `await:"command"` (and
    `auto` resolved to a command) resolves a new `command_running` outcome
    (`data.mode`, `data.static_ms`, `data.command_id` when started) once the
    visible grid has been static for the 10s cap, instead of holding to the
    service's 2-minute send budget (a foreground server returned only at the
    budget; debug/terminal-send-server-holds-budget.md). The service maps it
    to `status: "still_running"` with the current screen. Deploy the service
    first: an older service would treat the unknown outcome as program input.
  - Active-hold wait (v0.1.17): an awaited `terminal_observe` holds only while the visible grid is CHANGING; a screen static for the daemon's 10s cap resolves a new `no_activity` outcome (`data.static_ms`) instead of holding to the service budget (design/terminal-launch-proof-and-active-wait.md). Service-side launch proof: `status:"interactive"` and `input_absorbed` send results now attach the settled screen `delta` (send-plus-proof for launches — the trust-prompt incident, debug/terminal-send-interactive-launch-blind-screen.md).
  - `terminal_send` `await:"settled"` (and `auto` inside a program) resolves on the program's settled REACTION (stall window from the last change since dispatch, boundaries win, `data.reacted`) instead of the first quiet point after the echo.
  - `terminal_send` `await:"auto"` (daemon-resolved: command boundary at an idle shell prompt, settle otherwise) with `resolved_await`, `gated_ms`, `program_ready` on the result; input into an open command is gated on readiness (painted + quiet, 10 s cap); `interactive_started` is held until ready and carries `ready`/`painted`; the `command_in_flight` refusal is retired. Model-facing: `terminal.send { text | key, submit? }` is the single input tool (`terminal.run` retired).
  - Daemon: width-shrinking `terminal_resize` is deferred while a readline line is pending at an idle shell prompt (≤3 s, until `command_started`/`prompt_ready`); `ready` announces the applied geometry. Fixes readline-vs-reflow garbling (duplicated command, overwritten output rows) when a narrow viewer takes geometry mid-command.
  - the awaited observe is now KNOBLESS: `await` values are synonyms, the
    model-facing `terminal.wait.until` parameter is retired, and the daemon
    races `command_finished`/`prompt_ready`/close against a new `stalled`
    outcome (unseen content quiet for `quiet_ms`, default 1500ms) — fixes
    command-boundary waits ignoring a TUI that asked a question
    (debug/terminal-wait-codex-question-stall.md)
  - awaited `terminal_observe` (`await`, `quiet_ms` → result `outcome`) backs
    the new model-facing `terminal.wait` tool: one blocking call per wake
    instead of `terminal.observe` polling while a TUI/REPL/script works;
    `/agent/state.phase` gains `waiting_for_terminal`, superseded by a
    follow-up message like `waiting_for_user`. `terminal_send` gestures now
    arm damage-quiet settling (a no-reaction gesture settles instead of
    riding the budget) and `await:"command"` may resolve `input_absorbed`
    (plan/terminal-wait-async-wakeup.md)
  - `hello.name` / device-auth `name` are now REQUESTED display names that the
    service resolves against the owning user's other Buds (numeric-suffix
    dedupe with reconnect stability — see §5.1 rules); no frame shape change
  - the proto `0.3` terminal contract (§6) is ACTIVE via the `stem` backend cutover
    (plan/native-terminal-session-manager): offset-only `terminal_output`,
    `terminal_ensure.resume_from_offset` with `output_gap` reporting, the
    `terminal_event` frame (OSC 133 command lifecycle with daemon-minted command
    ULIDs and real exit codes, mode/integration transitions, damage-quiet
    settling), `terminal_send.await` with slimmed `terminal_send_result`,
    grid-backed `terminal_observe`, the `terminal_command` table, browser
    `terminal.event` SSE with offset-based resume, and the model-facing
    `terminal.run`/`terminal.send`/`terminal.observe` tool surface; `terminal_ready`,
    readiness-confidence/hints, `wait_for`, `timeout_ms`-on-the-wire, the `keys`
    alias, and `terminal_output.seq` are retired (older changelog entries below
    describing that vocabulary are historical)
  - WebSocket-capable terminal/control traffic now uses binary `BudEnvelope` typed payload fields instead of typed `frame_json`; active sessions reject legacy JSON after capability negotiation, while `LegacyJsonPayload` decode support remains for fixtures and conformance tests
  - WebSocket-capable core data-plane lifecycle traffic now uses typed protobuf fields for `data_attach`, `data_attach_ack`, `stream_data`, `stream_credit`, `stream_reset`, and `stream_close`
  - Explicit daemon transport policy defaults to the WebSocket baseline, with opt-in HTTP/2/QUIC preference ordering for hosted deployments
  - Data-plane carrier selection now includes health scores and selected/skipped carrier reasons; unhealthy or low-score degraded optional carriers are demoted without changing file/proxy product contracts
  - Daemon gRPC control attempts fall back to the WebSocket baseline when the opt-in gRPC carrier is unavailable
  - `stream_close.final_offset` mismatches now reset as protocol errors instead of closing cleanly
  - Database-backed legacy enrollment tokens are disabled on WebSocket/gRPC gateways; only device claim and local `DEV_BUD_TOKEN_BYPASS` remain
  - Unknown top-level `BudEnvelope` payload fields now fail with `UNSUPPORTED_PAYLOAD` instead of being silently treated as missing payloads
  - WebSocket-capable daemons can advertise `bud_envelope.stream_frames`; the service registers the authenticated WebSocket as a control+data carrier and dispatches generic stream lifecycle frames through the shared data-plane runtime
  - thread-scoped terminal protocol is the active execution surface
  - opt-in `BudData.Attach` carries daemon terminal output over HTTP/2 data when configured
  - Phase 4.2 localhost proxy sessions stream GET/HEAD responses through daemon `proxy_open` plus data-only generic stream frames
  - Phase 4a expands localhost HTTP proxying to common mutation methods,
    bounded request bodies over same-stream `stream_data`, loopback
    `localhost` defaults, and browser-disconnect cancellation
  - Phase 4b adds endpoint-host local-app cookie forwarding for durable
    proxied sites plus `proxy_open_result.set_cookies` filtering so app cookies
    remain host-only and cannot overwrite reserved proxy viewer cookies
  - Durable owner-private proxied sites and thread web-view attachments now use
    endpoint-host gateway routing plus cookie-backed private viewer bootstrap
    for Web and mobile clients
  - Phase 5 WebSocket proxying adds the `localhost_websocket_proxy` carrier
    family plus `proxy_ws_open`, `proxy_ws_open_result`, `proxy_ws_message`,
    `proxy_ws_close`, and `proxy_ws_error` frames for Vite/HMR-style local-dev
    WebSocket traffic
  - Phase 4.4 file sessions stream stat/read/range responses through daemon `file_open` plus data-only generic stream frames
  - Bud-local ds4 support adds optional `capabilities.llm`, the
    `local_llm_http` stream family, `local_llm_open` /
    `local_llm_open_result`, and Responses-only `/v1/responses` forwarding
    through the authenticated daemon data plane
  - thread-scoped file-viewer opens create 1 MiB file sessions from explicit user clicks in assistant messages, including daemon-preflighted absolute POSIX paths when Bud advertises `files.resolve.absolute_posix`
  - bounded `/agent/state` + `/agent/stream` resume is the active browser runtime contract
  - `agent.resync_required.provided_cursor` is explicitly a rejected cursor; clients must refresh `/messages` plus `/agent/state` and reconnect with the fresh state cursor instead of retrying the same `after` URL
  - `/agent/state.environment` now reports the owning Bud's current availability on idle and active snapshots; Bud-offline message sends can start an LLM turn without terminal ensure, and create-message responses include `agent` startup metadata
  - Bud-offline provider calls use a Bud-specific tool denylist that removes terminal tools while keeping service-level tools such as `ask_user_questions` available by default
  - terminal transport failures during agent tools now persist structured tool results such as `MACHINE_DISCONNECTED`, `TIMEOUT`, `EXEC_FAILED`, or `CANCELED` instead of automatically failing the whole turn
  - `/agent/state.context_budget` and post-compaction budget snapshots expose
    `message_estimated_tokens` and `tool_schema_tokens`; the primary
    `estimated_input_tokens` includes normal agent tool-schema overhead for
    ordinary agent turns
  - automatic context compaction emits additive `agent.compaction_start`,
    `agent.compaction_done`, and `agent.compaction_failed` events without
    exposing checkpoint summaries or replacement history; successful
    compaction events may include a post-compaction `context_budget` snapshot
  - provider reasoning can now stream as `agent.reasoning_start`,
    `agent.reasoning_delta`, and `agent.reasoning_done`, persist as
    `role:"reasoning"` transcript rows, and recover in-flight drafts through
    `/agent/state.draft_reasoning`; provider replay payloads remain in
    `llm_call_item`
  - `agent.message` may persist intermediate assistant text before later tool calls, and clients keep streamed draft text visible when tool calls arrive
  - browser-facing `agent.tool_call.args` and `/agent/state.pending_tool.args` now expose the effective terminal `wait_for` mode, including implicit `terminal_send` settled waits
  - model-facing `ask_user_questions` lets the agent pause for structured user input; `/agent/state.phase` may be `waiting_for_user`, clients submit `ask_user_questions_response_v1` through the thread-scoped response route, and completed tool rows include a self-contained Q/A result
  - normal follow-up messages while `ask_user_questions` is pending now close pending prompts as skipped server-side, finish the old waiting turn with `reason: "superseded_by_user_message"`, and keep the message-create response shape unchanged
  - settled `terminal_send` and `terminal_observe(wait_for:"settled")` now use a service-owned one-hour timeout budget, while non-settled waits keep shorter defaults
  - model-facing terminal tool schemas now advertise only `wait_for` modes `settled`, `changed`, and `none`; lower layers still tolerate compatibility-only `shell_ready` and legacy `screen_stable` where implemented
  - the service owns model-facing terminal timeout policy; `timeout_ms` remains a Bud wire field but is not advertised as a normal agent tool argument
  - human terminal interrupt is thread-scoped at `POST /api/threads/:thread_id/terminals/:session_id/interrupt` and sends `key:"ctrl+c"` through `terminal_send` while rejecting older pending waits as `interrupted`
  - model-facing `terminal.send` now uses `command`, `raw_text`, or `key` instead of `text` plus optional `submit`; browser-facing tool args follow the same shape while the service still adapts to the existing Bud `terminal_send{text|key, submit?}` wire frame
  - completed `terminal.send` tool results now include `input_dispatched`, `command_sent`, `raw_text_sent`, `key_sent`, and `enter_requested` so clients do not infer Enter behavior from `submitted`
  - web views use the [terminal CLI](#terminal-cli-v13). Existing tool rows remain readable.
  - legacy standalone run transport and browser `/api/runs/*` streaming are removed from the supported protocol


### Existing-contact automation reviews

Existing-contact processing uses separate `bp_` proposals and storage, so older
activation-only services cannot interpret a processing review as authority to
enable an automation. Human-only routes are:

- `GET /api/automations/existing-contact-proposals?limit=&cursor=&pending_only=`
- `GET /api/automations/existing-contact-proposals/:id`
- `POST /api/automations/existing-contact-proposals/:id/decision`
- `POST /api/automations/existing-contact-proposals/:id/cancel`

All reads resolve the signed-in owner; supplied bearer authentication takes
precedence over cookies. App query keys are not human review credentials.
Responses are `no-store`; decisions are limited to 4 KiB. Decision bodies use
`{decision: approve | decline, expected_version, idempotency_key}`; cancellation
uses `{expected_version, idempotency_key}`. Neither accepts replacement selection,
member IDs, permissions, owner or acknowledgement fields. Approval is gated by
`/api/data/status`'s additive `features.existing_contact_reviews`; default is false.
Decline/cancel are independent of approval enablement.

Public proposals carry `kind: existing_contacts`, `proposal_id`, `automation_id`,
active `revision`, originating invocation/thread/Bud/call IDs, saved `definition`,
`selection`, `grant_version`, `member_count`, `group_size`, `group_count`, `version`,
`status`, nullable `bootstrap_id`, and expiry/decision/creation/update timestamps.
Internal owner fields, fingerprint and frozen member IDs are omitted. Inventory
returns `{items, next_cursor}` with owner/filter-bound pagination.

Approval atomically captures the reviewed contact revisions and stores the human
decision/receipt; it never activates another rule revision. Changed eligibility
requires a fresh review. Identical decisions return their original receipt.
Client integration and startup enablement are still pending; these HTTP routes
alone do not make the agent operation available. No daemon wire change is required.

Durable continuation support now reconstructs an existing-contact decision as a
tool result with `kind: existing_contact_review`, the original `call_id` and
client tool identity, `ok`, public `proposal` and `summary`. Approved results
reference the already-captured `bootstrap_id`; they do not authorize a second
capture. Trailing undispatched calls receive the existing
`not_executed_due_to_automation_review` result. Pending snapshot lookup is currently
repository-only; agent-state HTTP exposure remains pending.

After a committed existing-contact review the service emits `agent.tool_call`
with name `automations_request_existing_contacts`, public proposal metadata in
`args`, and the original terminal call and client IDs. Empty selections
return `NO_WORK` to the CLI and leave the invocation running.

Durable `/api/threads/:threadId/agent/state` now includes
`pending_bootstrap_requests`, bounded to 20 owner/thread/action-bound entries.
Each contains `proposal_id`, `turn_id`, `client_id`, `call_id`, `created_at` and
public `proposal`. Thread authorization occurs before any repository read.
An empty array is authoritative; absence supports older-service compatibility.
This field is independent of process-local `pending_tool` and issuance gating.

### Automation contact evidence metadata

At the first durable automation start, the existing owner-scoped input message
receives a labeled untrusted JSON contact-evidence block before model_context_at
becomes visible. Additive message metadata `contact_evidence_version: 1` identifies
this input; `automation_admission_text` preserves the original service-generated
input for admission retry comparison. Existing message IDs/owner stamps and event
shapes remain unchanged. No daemon frame or new SSE event is introduced. Evidence
uses the exact delivery/bootstrap revisions filtered by current granted fields and
approved history; it is not an unfiltered iOS payload. See
`plan/personal-data-ingestion-and-agent-triggers/phase-18-contact-trigger-evidence.md`.

### Owner-authorized proxy link resolution

`GET /api/proxied-sites/resolve?endpoint_host=<hostname>` uses the authenticated app/API viewer. Returns the existing serialized proxied-site shape with 200, 404 for unknown/foreign hosts, 401 without auth, 400 for malformed hostnames; successful responses are not cacheable. No network fetch or thread mutation occurs. Clients then POST the clicked absolute path (including optional query and fragment) to the existing viewer-grant endpoint. Grants are minted only for openable owned sites. Origin-changing paths are rejected. Historical hostname rows are preserved across port-only and explicit-host opens. No daemon protocol changes.

### Agent output activity

The authenticated thread agent snapshot includes `output_activity`, either null
or `{ "llm_call_id": "…", "state": "working" }`. States are `working`, `text`,
and `awaiting_completion`. The existing `turn_id` scopes the value.

The same thread SSE stream emits `agent.output_activity`:

```json
{"turn_id":"…","llm_call_id":"…","state":"working"}
```

While the model is writing a tool call, a `working` value also names it:

```json
{"turn_id":"…","llm_call_id":"…","state":"working","tool":{"name":"terminal_send","bytes":18432,"started_at":"2026-12-02T06:51:25.000Z"}}
```

`tool.name` is the tool's name as the model calls it, `bytes` is how much of
the call's JSON arguments has arrived, and `started_at` is when the call began.
The event repeats with a larger `bytes` at most once a second while the
arguments grow, and once more with the final size. `tool` is absent in the
other states and after the model call ends, so it never describes a tool that
is running. It carries no argument content. Clients that do not read it show
the generic indicator.

A null `state` clears that call. Each call begins with working. Otherwise emit
transitions only; no token or argument payloads. Snapshot state/cursor updates precede event
delivery, using existing bounded replay and resync. Old turn/call completions
cannot clear a newer call. Text and awaiting-completion suppress the generic
spinner; working permits it subject to existing wait/final eligibility. This
event does not complete text, classify a final answer or authorize a tool.

Existing authenticated-viewer thread authorization protects both snapshot and
SSE attachment/replay. No new endpoint, DB rows or daemon messages are introduced.
Service/web and rebuilt mobile are a coordinated update; older clients ignore
the event and retain their previous visual behavior. See
[design and provider coverage](../design/assistant-output-activity.md).

### Browser agent tool results (Phase 1)

Historical provider calls and results remain readable in stored conversations.
For live turns see [terminal CLI v13](#terminal-cli-v13) and
[browser handoff](#browser-handoff). Browser script output travels through
terminal results. The `browser_request_handoff` event name remains part of
the UI protocol. Only the service can publish a handoff after a durable park.
Viewer paths grant no access. Private input, tickets and control epochs stay
out of that event.
See [scope and limitations](../plan/bud-owned-browser/phase-0-agent-integration.md).

## Bud-owned browser control version 1

Browser control uses the existing authenticated WS binary or gRPC control carrier,
base `proto: "0.1"`, BudEnvelope v1 payload tags **190** (`browser_command`) and
**191** (`browser_result`). Each typed payload uses bytes `frame_json = 99` for
this bounded versioned document; these are not generic legacy JSON frames.
Phase 2 adds a separate media WebSocket; chat reuses the existing SSE families.

The active connection must advertise:

```json
{"browser":{"version":1,"available":true,"boot_id":"01BOOT...","managed":true,"profile_mode":"persistent","handoff":true,"workspace_idle_timeout_sec":86400}}
```

Absent or incompatible capability prevents dispatch. A new daemon does not
emit browser results unsolicited, so old service/new daemon and new service/old
daemon preserve existing traffic. A daemon upgrade plus explicit configured Chrome
for Testing runtime is required. The service follows control-carrier preference,
captures one authenticated tracker, and never retries on a different carrier.

Service -> Bud:

```json
{
  "proto":"0.1","type":"browser_command","id":"01REQUEST...","ts":1770000000000,"ext":{},
  "browser_version":1,
  "request":{
    "request_id":"01REQUEST...","device_session_id":"s_01DEVICE...",
    "session_id":"browser_01SESSION...","generation":"01GEN...",
    "thread_id":"owned-thread-uuid","owner_user_id":"owner",
    "browser_id":"managed_01RESOURCE...","browser_epoch":3,
    "private_content":false,"browser_paused":false,
    "control_epoch":2,"sequence":1,"expires_at_ms":1770000030000,
    "invocation_id":"01INVOCATION...","invocation_fence":1,
    "command":{"action":"open","url":"https://example.com"}
  }
}
```

Command variants:
- `open {url?}` and `observe {target_id?}`.
- `navigate {url,target_id?}`, `focus {reference}`, `click {reference}`,
  `insert_text {text}` and `close {}`.
- `cancel {}` is internal best-effort cancellation of the exact original
  `request_id`/session/generation. It does not promise rollback of a mutation.

Authority fields are server-created, never model arguments. Existing invocation
lease/fence checks and durable action intent precede send. Daemon admission checks
current hello-ack device session, immutable owner/thread/generation, monotonically
increasing sequence and control epoch, and matching invocation identity within an
epoch. Page operations wait up to four seconds for the serial CDP lock, then
reject busy without page access. Deadline is at most 30 seconds from
the service and no later than the lease expiry; daemon rejects bounds beyond 45
seconds. Terminal receive/heartbeat handling does not await browser work.

Bud -> service:

```json
{
  "proto":"0.1","type":"browser_result","id":"01REPLY...","ts":1770000000500,"ext":{},
  "browser_version":1,
  "result":{
    "request_id":"01REQUEST...","session_id":"browser_01SESSION...","generation":"01GEN...",
    "ok":true,"outcome":"completed","error":null,
    "data":{"state":"ready","profile_mode":"persistent","target_id":"opaque","navigation_requested":true,"targets":[]}
  }
}
```

The service accepts replies only from the captured still-current tracker with
matching request/session/generation. Outcomes: `completed`, `rejected` (no asserted
mutation), `unknown` (may have happened). Static errors include
`browser_unavailable`, `browser_busy`, `browser_authority_lost`,
`browser_call_already_dispatched`, `browser_stale_connection`,
`browser_scope_mismatch`, `browser_stale_request`,
`browser_stale_reference`, `browser_focus_required`, `browser_interrupted`,
`browser_interrupted_reopen_required`, `browser_closed`, and
`browser_outcome_unknown`. No browser error is an automatic retry instruction.

Observe data contains `targets` and `observation` with `target_id`, `document_id`,
`observation_id`, `elements: [{reference,role,name}]`, and `truncated`. References
are opaque, document-bound, replaced by a new observation and invalidated on
connection/epoch changes. No AX values/properties, cookies or CDP endpoints are
serialized. Page labels and text remain untrusted evidence. Navigation results
say requested; observe confirms the page. This is a bounded semantic surface,
not full DOM inspection or screenshot/JavaScript access.

Limits: 24 KiB command input, 128 KiB result, 128 pending service requests,
two active daemon sessions, 256 AX entries (64 KiB serialized element budget), 256-byte names, 64-byte roles,
2048-byte URLs and 8192-byte committed text. Whole CDP messages are capped at
24 MiB (local PNG capture before bounded downscaling). CDP interruption poisons the connection; close/open is explicit recovery.
Normal disconnect preserves live browsers, but outstanding commands are never
replayed. A changed daemon boot invalidates runtime authority; Phase 3l retains workspace identity for explicit recovery. Desired
close persists across offline thread deletion/unclaim. See the
[implementation evidence and limits](../plan/bud-owned-browser/phase-1-agent-browser.md).

### Phase-2 private control and media

`handoff:true` gates all new command variants. Phase-1 peers with `handoff:false`
retain ordinary semantic browsing without receiving these requests. No new
protobuf tags or shared transport streams are added.

Additional `request.command` variants:

```json
{"action":"control","control":{"operation":"pause"}}
{"action":"control","control":{"operation":"acquire","controller_id":"opaque"}}
{"action":"control","control":{"operation":"renew","controller_id":"opaque"}}
{"action":"control","control":{"operation":"prepare_return","controller_id":"opaque"}}
{"action":"control","control":{"operation":"finish_return"}}
{"action":"media_attach","endpoint":"wss://app.bud.dev/ws/browser-media","ticket":"one-use-secret","controller_id":"opaque-or-omitted"}
{"action":"human_input","controller_id":"opaque","target_id":"opaque","document_id":"opaque","frame_token":"opaque","input":{"kind":"click","x":100,"y":100}}
```

Input kinds are `click {x,y}`, `scroll {x,y,delta_y}`, `text {focus_token,text}` and
`key {focus_token,key}`. Keys: Tab, Enter, Backspace, Delete, ArrowLeft, ArrowRight,
Home, End. Input result contains an opaque `focus_token` and a `focus_editable` boolean
for the acknowledged active element. True means a writable supported text input
or textarea, or a contenteditable host with a contained selection (including open
shadow roots). Rich hosts support committed text, Backspace/Delete and Enter;
ranges across nested editable/noneditable islands reject. This does not include
iframe editors or IME composition. No field value is returned. Missing/false never requests automatic
keyboard presentation. The hint grants no input authority. Coordinates refer
to the unscaled captured viewport, not canvas pixels. Stale document, viewport,
focus or frames older than three seconds reject; uncertain inputs are not replayed.

Control uses server-created `invocation_id: viewer_<session_id>` and fence 1;
owner/device/session/generation validation still applies. State transitions advance
epoch/revision; input advances command sequence without changing revision.
Legacy serialized renewal also advances sequence; independent renewal below does not.
Media attachment checks exact authority independently of agent command sequence.
Pause fences before waiting for CDP. Control/input may wait up to four seconds for
the CDP lock; agent operations use the same bounded wait. Private leases expire after 15
seconds and renew every five seconds. Control acknowledgements contain
`control_acknowledged:true`; media attach returns `media_connecting:true`.
Prepare return validates a fresh observation but sends no page contents in its ACK.
Only acknowledged finish plus durable return allows the invocation to resume.
Duplicate/stale Return returns a conflict and cannot cause a second continuation.
Lost ACKs leave service authority paused; recovery requires explicit reacquisition.

The service's durable private-content latch survives pause/restart, while controller
leases do not. Private frames require the exact controlling auth-session/viewer.
Agent evidence is checked again after dispatch; prior-epoch results are discarded.
This protects broker paths, not privileged terminal/host software.

#### Web API and live media

- `GET /api/threads/:thread_id/browser-sessions`: bounded owned inventory.
- `GET /api/browser/sessions/:session_id`: metadata (`session_id`, `thread_id`,
  `bud_id`, `generation`, lifecycle `state`, `control_state`, `revision`, `can_view`,
  `can_take_control`, pending `handoff`). No page contents or controller secrets.
- `POST .../:session_id/control`: `{viewer_id,revision,operation}`, where operation
  is acquire, renew, release, return or close. Close also requests run cancellation.
- `POST .../:session_id/input`: `{viewer_id,target_id,document_id,frame_token,input}`.
- `WS /api/browser/sessions/:session_id/media`: authorize owner/thread/Bud/live
  browser session and trusted Origin before upgrade. First message `{viewer_id}`
  within three seconds binds the viewer; no token in the URL.
- `WS /ws/browser-media`: daemon first message `{ticket}` within three seconds,
  consuming a five-second one-use ticket delivered over authenticated control.
  Ticket binds carrier, session, generation, epoch and relay instance.

Web writes/upgrades require an allowed Origin and live Better Auth browser session.
401 means unauthenticated; foreign resources return 404. Metadata polls at three
seconds in the viewer/five seconds for discovery; no new discovery SSE is required.

Relay demand is `{target_id?}`. Daemon replies with `{busy:true}` or a frame:
`{target_id,document_id,frame_token,width,height,image,targets:[{target_id,origin}]}`.
`image` is base64 JPEG (quality 65, longest side at most 1280 pixels); `width` and
`height` describe the original viewport. The service adds `type:"frame"` for
viewers. Viewer messages are `{type:"ack"}` after decode/draw, or
`{type:"target",target_id}`. `{type:"revoked"}` clears displayed content before
closure. Frame bodies never enter chat SSE, DB, provider ledgers or app logs.

Limits: 1.4 million base64 image characters; 1,420,000-byte media WS messages;
32 active relay groups, three viewers each, 32 pending daemon handshakes; one
outstanding frame credit per viewer; five-second ACK deadline; capture no faster
than ten frames/sec and none with zero eligible viewers. Decode/canvas and credit
are imperative, outside React/chat state. Slow viewers cannot accumulate frames.
The TLS-terminating service is trusted with private content; this is not E2EE.
Single service/gateway instance remains required; hosted edge upgrade validation
is outstanding. Native mobile viewer auth/integration is deferred to Phase 3.

#### Durable handoff in chat

A successful `bud browser handoff` parks the invocation, releases its worker
lease and thread reservation, and emits the existing `agent.tool_call` with
public `handoff_id`, `reason`, `session_id` and `viewer_path`. `/agent/state` restores
the same `pending_tool` from durable rows after restart. Human waiting has no work
spinner. Return restores original call pairing once; subsequent undispatched calls
receive `not_executed_due_to_browser_handoff`. User takeover with no pending tool
adds a system context note to observe again rather than inventing a provider call.
Stop cancels the invocation without implicitly closing Chrome; dismiss/media loss
does not return control. See [Phase 2](../plan/bud-owned-browser/phase-2-private-handoff.md).

### Phase-3a private viewport fitting

Optional `hello.capabilities.browser.viewport_resize:true` advertises the new
request variant below, in the existing version-1 browser command envelope and
frame_json payload on both WS and gRPC. Service MUST check this capability before
sending it. Phase-2 daemons still support viewing/input without fitting; old
services ignore the capability and never send the command. No new protobuf tags.

```json
{"action":"resize_viewport","controller_id":"opaque","target_id":"opaque","document_id":"opaque","width":640,"height":480}
```

The service exposes POST `/api/browser/sessions/:session_id/viewport` with strict
`{viewer_id,target_id,document_id,width,height}` (2 KiB limit). Width is an integer
240–2560 and height 160–2560, both CSS pixels. Cookie session/Origin and owned
Bud/thread/session checks run before mutation; only the existing private controller
can resize. No model tool or passive viewer gains layout authority. Sequence
advances, but epoch/revision and lease remain unchanged. Daemon rechecks controller
and epoch after waiting for the serial CDP lock. Target/document must already exist.

Success data is `{viewport_applied:true,viewport_id,target_id,document_id,width,height}`;
the HTTP response exposes only `{viewport_applied:true,viewport_id}`. The daemon
invalidates old frame/focus/AX references and applies the viewport without
navigation. Captures then include optional `viewport_id`. It is omitted until a
resize command is received, preserving old-service media behavior. New clients
must await a drawn frame matching target/document/viewport_id before using its
actual width/height for coordinates. An ACK alone cannot validate old pixels.
JPEG capture bounds are independent of CSS size. Unknown resize outcomes are not
replayed; explicit reconnect obtains fresh media before input can resume.

Metadata, control responses and inventory include `can_resize_viewport`; inventory
also includes the pending `handoff` identity. These are additive owner-scoped
fields, not authority tokens. Browser discovery reuses existing chat events and
five-second inventory polling; no new SSE family or database migration.


### Independent private-control renewal

Optional `hello.capabilities.browser.independent_renewal:true` permits the service
to send the existing `control/renew` command concurrently with page work. The
request retains current sequence, epoch, owner/thread/generation and controller;
it neither advances the page-operation sequence nor waits for the CDP lock.
Connection/deadline/scope validation and exact live controller/epoch checks still
apply. Renewal cannot revive expired, paused or closed authority.

New service/old daemon keeps serialized renewal; old service/new daemon continues
using the same command, whose extra sequence increment is harmless. No new action,
protobuf tag, table or credential. Unknown input/unconfirmed resize fences service
control and media; late renewal replies cannot restore a revoked controller.
Private leases remain 15 seconds with five-second renewal. Explicit return is
still required before the agent can observe private content.

### Negotiated high-density screenshots

Optional browser capability `hidpi_capture:true` enables owner-authorized session
metadata `can_capture_hidpi`. After reading it, a new viewer may send
`{type:"ack",pixel_ratio:2}` (finite ratio 1–2). Omission selects legacy capture.
The relay forwards optional `pixel_ratio` on demand only to advertising daemons,
using the minimum density when all connected viewers opt in. A newly joined legacy
viewer skips an already in-flight PNG; subsequent demand falls back to JPEG.

Enhanced frames add `image_format:"png"`; width/height remain CSS coordinates.
PNG dimensions are bounded by 2560 per side and four million pixels; the existing
1.4M-character image payload cap is unchanged. Oversized images are recaptured at
half scale, up to four attempts, then discarded rather than sent over budget.
Legacy demands preserve JPEG/1280 behavior and omit image_format. No new control
message or mutation, no density-driven CSS resize, and no new authorization path.
Old services never request enhanced capture; new services omit the demand field
for old daemons. New clients omit ACK density without service metadata support.

### Remote history navigation

Optional `browser.history_navigation:true` gates human input `{kind:"back"}` in
the existing frame-bound input request. The service exposes owner-scoped metadata
`can_navigate_history` and rejects unsupported carriers before dispatch. The daemon
checks controller/epoch, target/document and frame freshness before resolving
Page.getNavigationHistory and calling Page.navigateToHistoryEntry. Empty history
returns rejected/browser_no_previous_page; success returns focus_token:null. No
new rows or authority. New service/old daemon sends no back variant; old service/
new daemon ignores the capability. Unknown outcomes are not retried.


### Agent-owned viewport fitting

Optional `hello.capabilities.browser.agent_viewport_resize:true` permits:

```json
{"action":"fit_viewport","target_id":"opaque","document_id":"opaque","width":640,"height":480}
```

The existing version-1 envelope and viewport HTTP body remain unchanged; metadata
adds `can_resize_agent_viewport`. Service dispatch requires open/agent/nonprivate
state, current capable carrier, owner authorization and the first live media viewer
bound to that owner/generation/epoch and auth-session/viewer identity. Secondary
viewers get `browser_viewport_other_viewer`; no new rows or credentials.

Daemon rechecks current connection, exact epoch, agent authority and selected target
after its bounded FIFO page lock. Document and dimension bounds match private
resize. This viewer command does not consume sequence or replace invocation identity.
Changed dimensions invalidate AX/focus/frame references; the agent must observe
again before using stale references. Identical applied dimensions are a no-op.
Success guarantees `viewport_applied:true,viewport_id`; additional geometry metadata
is optional. Passive failures do not revoke control or media, and do not pause chat.

New service/old daemon disables passive fitting, retaining private fitting when
supported. Old service/new daemon uses existing actions unchanged. No new protobuf
tags, SSE family or migration; a daemon upgrade is required for this capability.


### Browser runtime availability metadata

Existing owner-authorized inventory/session/control responses add runtime_status:
`available`, `disconnected`, `daemon_restarted`, or `ended`. A current capable
carrier with a different boot proves restart; missing carrier reports disconnected.
Closed rows report ended; interrupted rows on a new boot allow explicit recovery.
can_view requires a live runtime; can_take_control also permits confirmed daemon restart. No boot IDs or authority tokens are exposed. A 404
remains non-disclosing and cannot prove restart. Old clients ignore the additive
field; updated web hides ineffective reconnect/page controls for ended browsers.

### Browser viewer control reconciliation

The owner-authorized `GET /api/browser/sessions/:session_id` accepts optional
`viewer_id` (UUID). When supplied, the response includes `owns_control: boolean`,
resolved against the current service controller lease and authenticated session
plus viewer identity. This is not an authority grant; clients never acquire or
resume automatically from it. Omitted query fields preserve the existing response;
clients tolerate older services omitting the field. No daemon message changes.
After service restart, persisted private state remains private but this boolean
is false until explicit acquisition succeeds.

### Browser private viewer recovery

Successful private acquire/renew/recover replies may include `recovery_ticket`.
`POST /api/browser/sessions/:session_id/control` adds operation `recover` with
`recovery_ticket` (max 2048 characters), existing `viewer_id`, and `revision`
(recovery checks the signed epoch against current state instead of relying on
the possibly pre-restart revision). Control body limit is 4096 bytes. Existing
operations are unchanged; old clients ignore the extra response property and
new clients only recover after receiving a ticket. Daemon messages are unchanged.

The service signs a ten-minute, domain-separated proof bound to owner, current
authentication-session/viewer identity, browser ID/generation/daemon boot and
control epoch using a key derived from BETTER_AUTH_SECRET. Login, Origin and
owner checks remain mandatory. No ticket is accepted in a URL or returned in
normal metadata/inventory. Recovery preserves private_content, uses acknowledged
pause/acquire to establish a fresh private lease, and never invokes agent return.
Explicit release/return/other takeover invalidates old epochs. A duplicate proof
for the still-live recovered controller returns that lease without redispatch.
Expired, mismatched or tampered proofs return browser_recovery_invalid.


## Browser semantic observations and agent captures (Phase 3d)

Additive `capabilities.browser.semantic_observations` gates `command.action:
"inspect"` in the existing browser_command envelope. `operation` is snapshot,
visible_dom, page_info, click, focus, fill or scroll. Optional snake_case fields:
target_id, continuation, scope, observation_id, reference, locator:{role,name},
text, delta_y. The service validates operation-specific combinations; locators
match exactly. All existing owner/invocation/generation/epoch/sequence fences apply.

Results carry `data.observation` with target_id, document_id, observation_id,
structured nodes (depth/role/name/text/reference and optional box), rendered text,
truncated, continuation, expires_in_ms, coverage, limitations and viewport
(width/height/scroll_x/scroll_y). Page info returns title/url/document only; action
results acknowledge action_applied or scroll_requested. A new observation replaces
old references. Continuation is bounded to one 60-second snapshot and checks the
current document; navigation/authority changes invalidate it.

Additive `agent_capture` gates `command.action:"capture"` with optional target_id,
endpoint and one-use ticket. This is service-generated, never model-supplied.
The daemon captures one viewport and POSTs bounded JSON image bytes to
`/api/browser/captures`, using `Authorization: Bearer <ticket>` and no redirects.
Ticket binds live carrier, owner, thread, call, session/generation, invocation and
epoch and expires with the request. Capture authorization is rechecked before
storage and evidence delivery. No viewer/controller grant is needed or borrowed.

Control result contains only `data.image_artifact:{id,mime_type,expires_at,path}`
and target_id/document_id. Path is an authenticated thread image resource:
`/api/threads/:thread_id/browser-images/:image_id`. Cookie or mobile bearer resolves
the acting viewer, then existing thread/Bud owner checks run before file access.
Anonymous=401, foreign/deleted/unavailable=404, Cache-Control:no-store. No image
bytes enter ordinary SSE, tool JSON, ledger or control messages. Service hydrates
actual provider image content immediately before a vision-capable model call.

Images: 1.4M base64 characters, seven-day TTL, 128 files per service instance,
eight most recent images per provider request. Storage uses a configured persistent
private filesystem directory; no DB/wire-version migration. Restart with lost
storage returns unavailable for old references. Never recapture for replay.

Mixed versions: new service + old daemon retains default plain observe and rejects
explicit new representations/actions before dispatch; old service + new daemon
receives the old elements shape adapted from the same semantic helper. Unknown
optional capability fields are ignored by older services. No new enum is sent
without advertisement; full effect requires daemon rebuild/helper installation.

## Durable browser waiting metadata (Phase 3e)

No daemon wire changes. `agent.tool_call` may repeat the original call/client ID
with `args.wait_kind: "return_control"`, `handoff_id`, `invocation_id`, `session_id`
and first-party `viewer_path`. This means undispatched durable waiting, not a tool
result. Authorized `/api/threads/:threadId/agent/state` adds `pending_browser_waits`:
`[{turn_id, invocation_id, pending_tool:{client_id,call_id,name,args,started_at}}]`.
It contains at most 50 owner/thread-scoped waits; existing handoffs use kind
`agent`/`user`. No private content or control credentials appear here.
Explicit acknowledged viewer return wakes eligible invocations; original calls
receive truthful deferred results before fresh model work. `/api/threads/:threadId/cancel`
accepts optional JSON `{invocation_id}` to stop only that owned thread invocation.
Old clients retain viewer links; new clients tolerate absent collection metadata.

## Compact browser observations (Phase 3f)

Additive `capabilities.browser.compact_observations` gates optional
`command.compact: true` on semantic `inspect` snapshot/visible_dom requests.
Only the service chooses this flag. Other operations and existing authority,
owner, generation, document and invocation checks are unchanged.

`data.observation.format: "compact_v1"` identifies the compact result. Snapshot
returns structured `text` only; visible_dom returns `nodes` with available boxes
only. Both retain target_id, document_id, observation_id, viewport, coverage,
limitations, truncated, continuation and expires_in_ms. Empty presentational
wrappers are promoted; meaningful table/list structure, ranks and control state
remain. Short observation-qualified references still require current document
and authority checks and are not credentials.

The helper bounds the complete serialized observation to 8 KiB of UTF-8 JSON,
including escaping, metadata and continuation context. The service guards the
final persisted/model-facing tool envelope at 12 KiB. Oversized indivisible
content returns `browser_observation_limit` with guidance instead of silently
skipping content. Continuations advance within one frozen 60-second snapshot,
include ancestor context for text, and reject mode/format mismatches. Coverage
is document/subtree for snapshots and viewport for visible_dom; scrolling does
not paginate a document snapshot. Stored results replay unchanged.

New service + old daemon omits compact and accepts the legacy format. Old
service + new daemon receives legacy serialization unless it opts in. Full
effect requires a daemon rebuild/upgrade and helper installation. No DB or SSE
shape change, migration, retrospective transcript rewrite, or viewer-media change.

### Identity-qualified agent reference clicks (Phase 3g)

The service accepts browser_act click with reference plus the target_id and
observation_id pair, lowering it to the already-supported inspect/click request
only with semantic_observations. Current helper reference-map, target, document
and observation checks apply. Bare-reference clicks retain the legacy form.
No new wire field/variant: old semantic daemons support the request, older
non-semantic daemons reject before dispatch; old services remain unchanged.

## Operation-driven browser viewer (Phase 3h)

Optional `hello.capabilities.browser.operation_driven_media:true` gates optional
`command.operation_driven:true` on the existing `media_attach` action over either
WS or gRPC control. Service sends it only for agent-authorized media; daemon also
requires absent controller ID. Omitted/false selects legacy continuous demand.
No protobuf tag or web frame/ACK schema changes.

Only a negotiated daemon media connection may emit `{refresh:true}`. This contains
no page data and consumes no frame credit. Successful agent actions/fresh observations
and actual viewport fits advance a per-session watch revision; frozen snapshot
continuations, identical fits and renewal do not. Relay coalesces notifications into
one dirty bit and demands a frame only with available credit. Initial/new viewer
attachments, density changes and slow viewers catching up also request fresh pixels.
Updates during delivery remain pending. Bounded busy captures retry up to three
times at existing pacing; exhaustion closes media, never replays browser mutations.

In negotiated mode service sends native WebSocket Ping every three seconds on both
media legs. Native Pong updates liveness without granting image credit. Browsers
answer automatically; daemon handles these frames without page-lock/Chrome work.
Viewer liveness and authorization have ten-second deadlines, separately from the
five-second outstanding-frame ACK deadline. Daemon pong has sixty-second allowance
for draining bounded capture calls. Idle authentication/owner/session/generation/
epoch/controller checks run in the existing sweep, at most one check per viewer
in flight. Existing capture/delivery fences remain mandatory. No heartbeat renews
private control. Revocation/disconnect clears retained client pixels.

New service/old daemon omits operation_driven and uses continuous media. Old
service/new daemon never opts in, so it receives no refresh notices. Existing web
clients work with both: idle frames stay on canvas and native pong requires no
JavaScript change. Full effect requires updated service and rebuilt/upgraded daemon;
private control retains continuous capture. No DB, SSE or provider-payload changes.

## Service-owned turn timing

Additive `agent.turn_timing` on the existing authorized thread agent SSE stream:

```json
{"turn_id":"01TURN...","work_duration_ms":95500}
```

The service publishes after the terminal/review invocation transaction commits,
possibly after `final`. Existing cursor/replay rules apply. This is presentation
metadata, not execution status, a spinner signal or model context.

The paged `/api/threads/:thread_id/messages` response adds optional `turn_timings`
with entries of that shape for eligible turns represented on the page. The query
is bounded to page turn IDs and owner/thread scope. `/agent/state.invocations[]`
adds optional `work_duration_ms` with the same meaning. Succeeded, failed,
canceled and expired totals are nonnegative safe integer milliseconds or null;
needs_review is explicitly null. Active, queued and waiting invocations omit it.

A `needs_review` entry in `/agent/state.invocations[]`, and the same row on
`agent.invocation_changed`, adds `review: { action_count, used_terminal }`:
how many tool intents the run recorded and whether any was a terminal tool.
Other statuses, and invocation objects returned by write routes, omit it; a
client that sees no `review` must assume an action may have run.

A run whose lease expired while `running` with nothing recorded for its turn
(no tool intent, provider call or transcript row) is not reviewed. It moves to
`retry_wait` with `outcome_code: "untouched_lease_expired"`, keeps
`reserves_thread: true`, and is replayed once after 15 seconds.

Duration is accumulated DB-clock running time from acknowledged leased→running
to durable park/defer/finish. Includes provider startup, tools, gaps and final text;
excludes queue/preflight and durable human/retry waits. Unknown end or historical
untracked execution is null, never a partial estimate. No live ticking duration.

Clients merge by turn ID; absent entries do not remove loaded values and explicit
null means unavailable. Whole-turn Worked for uses only this value, once per turn
on its last loaded completed work group; no artifact summation fallback. Late
arrival must not restart activity or alter message identity. Page/state recover
missed events. Old clients ignore additions; new clients against old service show
plain Worked. No daemon changes. See [implementation/mobile handoff](../plan/service-owned-turn-timing.md).

## Passive browser continuity across agent turns (Phase 3j)

Passive media remains attached across agent-only invocation epoch changes by
default. No new capability, request or metadata fields. This browser feature is
not live; backward compatibility is explicitly out of scope for this change.
Use updated daemon, service and web together; no database migration is required.

Initial media attachment still requires the current epoch and device/owner/thread/
generation authority. A local daemon media-fence revision changes on pause and
control/privacy transitions, never on agent epoch advancement alone. Rapid takeover
and return cannot revive an earlier attachment. Connection/session loss still
revokes; checks run idle, before capture, after the page lock and before delivery.
Private media remains exact-epoch/controller-bound, as do existing command/input
checks. Existing image/ACK/refresh messages and capture cadence are unchanged.

Service passive groups bind owner/session/generation and current carrier rather
than invocation epoch. Idle/delivery reauthorize; control fences close groups and
tickets even during awaited authorization. Sizing uses the same identity. Web
preserves canvas/socket across agent-only epochs, clearing on privacy, generation,
permission or connection loss. Viewport fitting retains epoch cancellation.

### Phase 3k shared persistent browser cutover

One service-owned `browser_resource` maps to one owner/environment-bound daemon
profile/process; `browser_session` identifies a thread's tab workspace. Production
capability requires `profile_mode:"persistent"`. The unreleased browser feature
uses coordinated service/daemon/helper/web versions; no old-browser compatibility
path or cookie import is provided. Apply migrations 0044–0046 before service
startup and rebuild/restart the daemon. Other terminal traffic is unchanged.

Every command requires `browser_id`, `browser_epoch`, `private_content` and
`browser_paused` from the durable resource. `browser_epoch` fences Bud-wide
privacy/media/control. Workspace `control_epoch`, invocation fence and sequence
continue ordering thread operations; changing a thread's invocation never grants
access to another workspace. Initial daemon admission restores durable private
intent before starting Chrome. Every target/helper/capture operation checks tab
membership. Verified opener popups inherit their workspace; unassigned native
tabs are hidden. Two workspaces share one FIFO page lock; one media worker per
workspace, bounded by the existing relay credit and viewer limits.

A private takeover revokes all passive media and blocks all agent browser work on
the Bud. Explicit acknowledged return wakes eligible durable waits across those
workspaces. Lease loss, service restart and daemon restart preserve private intent.
Chat and terminal operations remain independent. Cookies/site state are shared
intentionally; tab routing is not isolation from same-origin website behavior.

Internal `command:{action:"lifecycle",reset:boolean}` carries the durable
lifecycle receipt as `request_id`, resource ID in session/thread routing fields,
and profile generation as `generation`; it bypasses workspace admission. The
daemon fences work, drains the shared page lock and confirms owned Chrome exit.
Reset additionally removes stored profile contents while holding the profile lock.
Success returns `data:{lifecycle_acknowledged:true}`. Only an exact current
receipt/global-epoch acknowledgement completes pending Stop/Reset; retries of
these idempotent lifecycle requests never replay agent mutations. Stop retains
private intent and stored data; Reset clears privacy and advances profile generation.

Owner-authenticated GET `/api/machines/:machine_id/browser` returns the active resource's
public status or null. Origin-checked POST `.../browser/lifecycle` accepts
`{revision,operation:"stop"|"reset",confirmed:true}` (reset requires confirmation),
stamps the acting user and returns 202 pending status. Offline intent stays pending.
Session metadata includes `browser_id`, `control_session_id` and the resource's
revision/authority epoch. No profile bytes, cookies or credentials enter these APIs.

Persistent-profile errors include `browser_profile_in_use`,
`browser_profile_permissions`, `browser_profile_recovery_required`, native-store
`browser_secure_storage_unavailable|locked|unsupported`, and
`browser_resource_changed_restart_required`. No unknown Chrome process is killed
or attached, and native storage never falls back to basic/mock mode. macOS is the
current persistent runtime; Linux is unavailable pending secure-store validation.
Phase 3l below implements limited URL recovery; exact tab/Back history restoration remains deferred.

### Phase 3l explicit saved-page recovery

POST `/api/browser/sessions/:session_id/control` accepts `operation:"reopen"` with
existing `viewer_id` and `revision`. Live cookie authentication, allowed Origin,
owned Bud/thread/workspace and revision validation precede dispatch. No URL list or
client-selected owner is accepted. No new rows or ownership stamps are introduced.

Service preserves open workspaces across boot changes, including interrupted old
runtimes. Closed/deleted/retired resources remain closed. Agent admission on an old
boot permits explicit open/close; other actions reject `browser_recovery_required`
(or park under existing private intent).
Explicit pause on the new boot rotates workspace generation while retaining its ID;
old controller proofs, targets and completions remain invalid. Metadata reads do
not create pages. Temporary carrier absence remains disconnected, not restart.

After acknowledged private pause/acquire, service dispatches:

```json
{"action":"reopen_pages","controller_id":"opaque"}
```

This command uses the existing browser envelope, owner/thread/generation, resource
privacy epoch, sequence and bounded deadline. Daemon validates the exact private
controller/workspace before and after page locking. It consumes bounded local hints
before creating new owned tabs, returning
`data:{pages_reopened:true,restored_pages:N,recovery_hints_available:boolean,history_restored:false}` on success. It never imports
history or replays forms/actions. Service renews the private lease before returning
ordinary control metadata; explicit Return remains required for agent access.
No saved URL list enters the HTTP/control response or service inventory.

Missing/filtered hints succeed with `restored_pages:0`; corrupt/unreadable hints
also report `recovery_hints_available:false` and are preserved. Uncertain execution
becomes `browser_recovery_uncertain` and never triggers automatic replay.
Failed recovery remains private/paused. Close cleanup may reach an unallocated
workspace on a fresh boot to remove its hints without opening Chrome.

Updated daemon/service/web are a coordinated cutover for this unreleased feature,
as authorized by the phase plan; no compatibility path or migration is added.
Native restore and surviving-process adoption remain out of scope. See
[Phase 3l](../plan/bud-owned-browser/phase-3l-tab-and-history-recovery.md).


### Background headed browser windows (Phase 3m)

The existing version-1 browser capability adds `native_window:boolean`: true only
for the supported macOS headed runtime. Headless and unsupported platforms omit
native UI via `can_show_window:false`; agent tools and media remain unchanged.
The unreleased browser feature is a coordinated daemon/service/web cutover.

A human-only command in the existing `browser_command.request.command` envelope:

```json
{"action":"native_window","controller_id":"opaque-controller","target_id":"owned-target","show":true}
```

`target_id` is optional (current workspace selection); `show:false` minimizes all
owned workspace windows in the Bud's process. No external window ID/PID is accepted.
All normal owner/thread/generation/connection/sequence checks apply, plus exact
private controller, controlling workspace and browser epoch before and after the
page lock. Success returns `data:{"window_acknowledged":true}`; unsupported/window
failure reports `browser_window_unsupported`/`browser_window_unconfirmed`.
Visibility is not browser authority, liveness or persisted state.

The authenticated, Origin-checked existing session control POST accepts
`operation:"show_window"|"hide_window"` with `viewer_id`, observed `revision`, and
optional `target_id`. Show acquires acknowledged global private control before
reveal. Hide preserves it. Return acknowledges hide before prepare/finish return;
hide failure does not release the controller or resume waiting work. The daemon
also hides at prepare-return. Owner-authorized session/control metadata adds
`can_show_window`; no new DB/SSE/media payload or model tool is introduced.


### Launch-time browser profile color (Phase 3n)

Optional service-owned `browser_command.request.browser_color` is a normalized
`#RRGGBB` string, outside `command` and never a model/client argument. Authorized
`open` and `control/pause` dispatch resolve the owning Bud's current effective
accent (owner-scoped NULL fallback), convert OKLCH to sRGB with channel clipping
and 8-bit rounding, and attach it over existing WS/gRPC frame_json encodings.

The daemon applies it only before launching the persistent root Chrome process,
under profile ownership and surviving-process checks. Existing running processes,
new workspaces, probes, renewal and media do not rewrite preferences. Absent or
invalid seeds preserve appearance; cosmetic file failures retain original data
and permit launch, while ownership/secure-store failures remain fatal. No color
acknowledgement, extra message, capability, database field or live restart.
This unreleased browser change requires coordinated updated service and daemon:
old strict daemons reject the new request field; old services omit it and updated
daemons retain existing appearance. No compatibility branch is provided.


### Empty browser workspaces (Phase 3p)

Existing `open` now ensures a thread-owned page before optional navigation. It may
establish a fresh generation across a daemon restart under agent authority. Private
intent still parks eligible agent calls; neither missing tabs nor unavailable saved
hints release privacy. Other actions remain target/generation-strict. Explicit
open/private pause may repair a channel or replace an exited owned process without
replaying uncertain mutations. Empty private return skips DOM observation only.

Private reopen control responses optionally include
`page_recovery:{restored_pages:number,hints_available:boolean}`. An interrupted,
open workspace can expose `can_take_control` when its carrier supports handoff.
Existing authenticated viewer/owner/Origin checks apply before all operations.

The daemon media payload adds strict `{empty:true}` when authenticated inventory
contains no owned targets. The service relays `{type:"empty"}` to the web viewer.
It uses the same demand credit, delivery authorization and client ACK as an image.
The viewer clears old pixels and input references while retaining the connection
and private lease. This is neither a disconnected nor a revoked session. No new
command variant, table, SSE family or automatic page creation is introduced.

Rollout: full recovery requires updated daemon and service/web. New service with
old daemon retains known failure handling when ensure/reopen cannot succeed; it
does not replay mutations. Old service with new daemon ignores additive recovery
result fields and retains its restrictive restart admission. An old media relay
rejects the new empty payload and ends that media stream, matching its previous
empty-workspace unavailability; the control transport/authority remain intact.
No profile reset or data migration is required.

## Browser add-on runtime capability (Phase 3r)

Additive `hello.capabilities.browser.runtime` describes where the daemon's
browser came from, so operators and (later) the web UI can explain readiness:

```json
{"browser":{"version":1,"available":true,"runtime":{"kind":"system","product":"chrome","version":"Chrome/153.0.8010.53"}}}
```

- `kind`: `system` (installed Google Chrome/Chromium), `managed` (pinned Chrome
  for Testing installed by `bud browser prepare --managed`), or `override`
  (`BUD_BROWSER_*` development environment).
- `product`: `chrome`, `chromium`, `chrome-for-testing`, or `custom`.
- `version`: the `Browser.getVersion` product string observed by the startup
  probe; `null` when the browser is unavailable.

`runtime` is `null` when the add-on is not prepared. The service ignores the
field today; no command, result, SSE or table changes. Availability semantics
are unchanged: the capability is only `available:true` after the daemon's own
launch probe succeeded, met the pinned version floor and secure storage is ready.

## Corrections (Phase 3t)

This document is append-only; the following statements supersede earlier
sections where they conflict. See
[Phase 3t](../plan/bud-owned-browser/phase-3t-review-cleanups.md).

- The old compact observation limits were superseded by the REPL output budgets.
- `POST /api/browser/sessions/:session_id/control` ("Web API and live media"):
  `operation` is one of `acquire`, `renew`, `release`, `return`, `close`,
  `recover` (with `recovery_ticket`), `reopen`, `show_window` or `hide_window`
  (the last two with optional `target_id`). This is the complete list; the
  Phase-2 list of five and the per-phase additions describe the same route.
- Browser help requires a handoff-capable carrier and a live, eligible
  terminal invocation. See [browser handoff](#browser-handoff).
- Relay demand ("Web API and live media"): the service sends
  `{target_id: string | null, pixel_ratio?: number}`. `target_id` is nullable,
  not omitted: `null` means the daemon's current workspace selection.
- Media demand timeout: the daemon closes a media socket that receives no
  message for ten seconds while waiting for demand. This applies in
  operation-driven mode as well as continuous mode; there the service's
  three-second native pings count as traffic, so an idle negotiated socket
  survives without capturing.

## Removal of the flat `observe` command (Phase 3t follow-up)

`capabilities.browser.semantic_observations` is now required (`true`) for a
daemon to be treated as a browser carrier; a hello without it makes the
browser capability unavailable rather than falling back. Consequently the
pre-Phase-3d `browser_command` variant `{action:"observe", target_id?}` and its
flat result `{targets, observation:{target_id, document_id, observation_id,
elements:[{reference, role, name}], truncated}}` no longer exist on either
side. All observations use `{action:"inspect", operation, ...}` as documented
under Phase 3d/3f; the daemon rejects `observe` as an unknown action. This is a
coordinated daemon/service change with no mixed-version support.

## Automatic browser recovery (supersedes explicit page reopening)

Implements [automatic recovery](../design/browser-automatic-recovery.md).
This coordinated development cutover replaces Phase 3l/3p's `reopen_pages` command,
control `operation:reopen`, `page_recovery` reply and acquire-then-return restart
repair. Those historical sections no longer define current recovery behavior.
Existing wire envelopes/capability negotiation, owner/resource/profile identity,
sequence and authority fences remain required. No compatibility alias is retained.

### Ensure command and result

Service sends the existing `browser_request` envelope with
`command:{action:"ensure",explicit_url:boolean}`. `explicit_url` means the next
explicit Open supplies a URL and old pages must not first be restored; it carries
no URL itself. This is internal admission, not an additional model tool.
Ensure does not consume a model action's dispatch receipt. After successful ensure
the tool rechecks its invocation/lease/owner and performs normal fenced admission.
A `browser_act` encountering replacement returns `browser_recovery_required`
without executing: the model must observe and reconsider stale arguments.

Completed result data contains `ensured:true`, `runtime_replaced:boolean`,
`recovery_status` (`ready|private|restored|partial|empty|unavailable`), and
`restored_pages` when restoration was attempted. No saved URL or private content
is returned. A healthy private runtime returns private without restoring pages
or releasing authority. Empty ensure creates no placeholder. Explicit Open or
private Acquire may create a blank page when actually required.

A new runtime establishes authority at request `browser_epoch+1`; the service
commits that transition only against the exact owned open resource revision,
profile generation and workspace generation. The daemon retains a replacement
receipt for a lost acknowledgement. Reconciliation never repeats uncertain
create/navigation calls; stale or changed control/lifecycle authority rejects the
result. Daemon boot change alone is not proof of process loss. An uncertain orphan
or profile owner remains fenced under existing profile/process recovery errors.

### Active viewer API

POST `/api/browser/sessions/:session_id/ensure` accepts strict `{viewer_id:<UUID>}`
with a 1 KiB limit. Authenticate the live web/scoped-mobile viewer, require allowed
Origin, resolve matching viewer identity and owner/thread/Bud before dispatch.
Anonymous requests return 401, foreign/mismatched workspace or viewer 404, invalid
body 400, denied Origin 403, and canonical browser failures 409.

Response includes ordinary public session metadata plus `runtime_replaced`,
`recovery_status` and `private_progress_lost` booleans/status. It does not grant a
controller lease. Active visible viewers ensure before attaching media; inventory
GETs and hidden/background visits never launch or restore Chrome. Retry addresses
a genuine runtime failure, not an uncertain action. Failed screenshot capture
alone neither recreates Chrome nor releases privacy. The existing hosted iOS
viewer shares this lifecycle; native bridge and visit credential shapes are unchanged.

### Privacy and continuation

Only confirmed managed-process replacement clears extinct private authority,
controllers, media grants and observations. Service/network restart with live
Chrome retains privacy. Recovery atomically resolves eligible pending handoffs
through existing continuation rows with NULL `returned_by_user_id`, distinguishing
runtime loss from an actual human Return. Explicit handoff results carry
`browser_handoff_interrupted` and `runtime_replaced:true`; undispatched calls stay
not executed, with guidance to observe before reconsidering. Canceled/completed
runs, deleted/closed workspaces and retired resources cannot resume. No new SSE
family or DB migration is introduced, and uncertain dispatched actions never replay.

### Local checkpoints and upgrade

Version 2 checkpoints preserve complete agent-visible HTTP(S) query/fragment URLs
up to 8 KiB each, 16 pages/workspace and 256 KiB total. Known callback,
authorization and logout paths are stored but not autoloaded. Unsupported/oversized
selection remains explicitly unavailable. Partial/uncertain restoration preserves
the original durable checkpoint; created targets bind directly to the workspace.
Native final-tab closure retains fallback only for explicit Open; logical close
forgets it. No URL mirror is added to service rows or recovery logs.

CDP target events trigger coalesced 250 ms checkpoint writes under the page lock.
All workspace writes freeze during private/paused-private control. Acquire and
FinishReturn flush at the disclosure boundary before acknowledgement; failure
reports `browser_checkpoint_unavailable`. Shutdown cannot replace the frozen
checkpoint with private inventory. Only the last shared page state is restored;
unfinished private progress is not recovered and the viewer explains this.

Deploy matching daemon, browser add-on, service and shared web together; rebuild
with `bud browser prepare` as needed. Old/new recovery pairings are unsupported.
The existing iOS hosted-viewer bridge needs no new native message. Version 1 local
hints are privately backed up without automatic import because disclosure
provenance is unknown. Cookies/sign-ins/profile data remain. Upgrade cannot
recover URLs that were never saved; exact history/form/scroll replay is out of scope.

## Semantic click targeting and observed link URLs

The existing semantic snapshot/visible_dom result retains optional link `url`
exactly as observed, including queries, fragments and relative forms. Compact
snapshot text renders escaped `url="..."`; visible_dom nodes expose `url` without
duplicating text. URLs count toward the existing 32 KiB observation / 36 KiB final
envelope limits and remain frozen during continuation/replay. Unsupported schemes
are untrusted observed text; existing navigation validation still applies.

`browser_click_blocked` is a canonical rejected result only when bounded point
preparation fails before invoking the actual click. It asserts no click was sent,
not an unchanged page (preparation may scroll). It preserves healthy workspace,
control and media state. Once the click invocation starts, ambiguous failure stays
unknown. Playwright's internal action attempts are not an exactly-once guarantee.
A completed input does not prove navigation; the agent observes to verify outcome.

No request arguments, authority fields, human click coordinates, SSE families or
schema change. Existing owner/workspace/document/epoch/private-control checks
apply to URL disclosure and clicking. Deploy updated service with the rebuilt
daemon and prepared helper; no mixed-version compatibility path is added. Native
mobile needs no release. See [design](../design/browser-click-targeting-and-link-urls.md).

## Browser REPL runtime foundation (Phases 1–3)

The daemon accepts `request.command:{action:"exec",code:string}` within the
existing version-1 browser envelope, for an already allocated workspace. Code is
nonempty UTF-8, at most 64 KiB. Phase 2 advertises the REPL capability and
exposes the typed facade through a development-only catalog selection. Authorized
`executeCell` requires matching service, daemon and prepared helper builds. The encoded daemon
command envelope permits 512 KiB for exec only (JSON escaping); other commands
remain bounded to 24 KiB. Decoded source is still bounded to 64 KiB.

Owner/resource/thread/generation, connection, invocation, deadline and sequence
checks run before evaluation. One cell owns a workspace-local worker mutex;
concurrent cells reject `browser_busy`. Admission briefly takes the existing
page lock; execution releases it and each browser bridge operation reacquires it
with authority/sequence checks. A duplicate sequence rejects without evaluation;
the service remains responsible for returning retained durable receipts, not
redispatching a missing/unknown cell. JavaScript exceptions and operation errors
after evaluation starts have `outcome:unknown`, never safe-retry semantics.

The private worker protocol is newline JSON over child stdio (no network port):
`execute {cell_id,code}`, `operation {cell_id,operation_id,command}`,
`operation_result {cell_id,operation_id,ok,data,error}` and
`result {cell_id,ok,text,truncated,error?,images?,output_artifact?}`. Worker-to-host
frames are bounded to 3 MiB, host-to-worker replies to 16 MiB; console
output uses the explicit-output budget, not the protocol stream. Bridge calls are
limited to existing agent open/navigate/inspect/click/focus/text operations;
plus Phase 2 full snapshots, evaluation, frame inventory and ticket-bound image
emission and Phase 3 owned-tab creation/selection/close and target-bound text.
Control, lifecycle, media and nested exec are rejected. The daemon supplies
all authority from the admitted outer request; the worker cannot substitute it.
This is cooperative trusted host execution, not a security sandbox.

Results add `data.runtime_generation`, `runtime_created`, nullable `reset_reason`,
`execution_state` (`completed|failed|interrupted|not_executed|unknown`), and up to 32 KiB
UTF-8 `text`, `truncated` and a separately bounded 2 KiB exception. Not every
pre-admission rejection has runtime metadata. Silence is `(no output)`; the final
expression is not printed implicitly. Ordinary exceptions retain variables.
Reset reasons currently include `worker_exit`, `deadline`, `canceled`,
`connection_lost`, `takeover_timeout`, `browser_stopped`, `workspace_closed` and
`interrupted`. Reset is reported on the interrupted result and next fresh runtime.

Pause fences admission and delivery Bud-wide before draining workspace cells.
Clean cells retain their heap. A single two-second graceful deadline is shared by
all workspaces; forced termination then waits up to 500 ms for each owned worker's
exit (bounded workspace count), with a one-second mutex-drain guard. Failure to
confirm termination returns `browser_repl_stop_unconfirmed` and cannot acknowledge
private acquisition. A clean but now-fenced completion returns only safe runtime
and `execution_state` metadata with `output_withheld:true`, never emitted text or
exception content. Returning control invalidates action references independently
of retained JavaScript data. The cell deadline is at most 30 seconds and no later
than the admitted request expiry; active disconnect/cancel interrupts without replay.

The matching worker ships in the existing prepared helper archive. This checkpoint
changes no web/mobile API or database schema. Phase 2 defaults the non-production provider catalog to REPL
(`BUD_BROWSER_TOOL_MODE=tools` selects old tools); existing running services are not automatically restarted.
See [implementation plan](../plan/bud-owned-browser/repl-implementation.md).

Service receipts live in existing `agent_invocation_action.evidence.browser_cell`:
`code_hash` (SHA-256 UTF-8 source), `request` (authorized identity/sequence/deadline,
with only `{action:"exec"}` as command), and optional immutable `result`. Identity
is committed before send. Matching retries return the receipt only after current
owner/Bud/thread/lease and evidence checks; mismatched source rejects
`browser_cell_conflict`. Missing results are `unknown`, never resubmitted source.
The first outcome is retained after takeover/cancel, even if output cannot be
delivered; stale callers receive only safe execution state and output withholding.
Action completion preserves the receipt. No new schema or persistence of a JS stack.

Service validates cell output fields and the decoded text/error ceilings within a
256 KiB serialized result envelope (JSON escaping). A transport failure after send
adds `execution_state:unknown`; a rejection before send adds `not_executed`.
A JavaScript exception can have partial effects (`failed`, `outcome:unknown`).
Local cell success or worker failure does not change Chrome health. Private
admission uses existing durable handoff records without dispatching code. Return
resolves parked and trailing cells as `executed:false`, `execution_state:not_executed`
for fresh planning; cancellation and confirmed restart reuse existing semantics.
Historical tool pairing works independently of the selected model-facing catalog.


### Browser REPL selective observations (Phase 2)

The `browser` capability adds `repl:boolean`, true only when the prepared worker,
facade and artifact modules exist. The service requires it before dispatching
`exec`; unsupported peers reject clearly, with no cell execution. Coordinated
service/daemon/add-on upgrade; no schema migration or viewer protocol change.

The existing browser request envelope optionally carries service-owned
`repl_images:[{endpoint,ticket}]`, at most two single-use agent-capture uploads.
These are not tool arguments, code, diagnostics or immutable source receipts.
Only supported vision models receive slots; existing upload authorization and
post-operation evidence fences apply independently to each image.

Cell `data` may include `images:[{id,mime_type,expires_at,path?}]` (at most two,
PNG/JPEG references; no base64) and
`output_artifact:{path,bytes,truncated}` (opaque UUID `.txt`, at most 1 MiB).
They remain within the 256 KiB encoded result envelope alongside 32 KiB UTF-8
text and bounded error/reset metadata. Local output files are worker-lifetime,
private and capped at 16; there is no service file-read endpoint. Withheld results
contain neither image nor artifact references.

Full snapshots/evaluation use private daemon/helper stdio, not browser-command
results: 2 MiB structured node/JSON ceilings, 16 MiB encoded IPC ceiling. Model
context receives only explicitly written text and emitted images. Provider replay
hydrates up to eight newest authorized images across observe and exec results.

### Browser REPL interactions (Phase 3)

No new public request, database or viewer contract. Private worker stdio adds
`action:repl` operations `create_tab` (optional HTTP(S) `url`), `select_tab`,
`close_tab` and `insert_text` (`text`, nonempty, at most 8192 UTF-8 bytes).
Except creation, these require an owned `target_id`. The admitted outer cell
supplies authority; worker-supplied tab IDs never confer ownership.

The facade provides `tabs.create(url?)`, `tab.select()`, `tab.close()`,
`tab.getByReference(reference)` and `tab.getByRole(role,{name,exact:true,scope?})`.
Element handles expose click/fill/focus via existing inspect actions and bind an
observation ID at construction. `tab.scroll(delta_y)` sends a single wheel request
to the exact live owned target without `observation_id` (integer −10000…10000).
It retains active-cell, ownership, private-control, sequence and delivery fences.
It may race navigation: observe afterward before making content claims; closed
targets reject without reopening, retargeting or replaying uncertain input.
`tab.insertText(text)` requires a live focus guard on that same tab. New snapshots,
navigation and control changes invalidate old action evidence independently of
retained JavaScript/tab identity. Selection is logical, never native activation.

Tab close updates recovery hints and retains the worker even with no tabs left;
explicit open/create can create a replacement. Workspace close/lifecycle shutdown
still destroys its worker. Browser errors retain uncertain partial-effect outcomes
and trigger at most one coalesced viewer refresh, not transport replacement.
Upgrade the service catalog, rebuilt daemon and prepared helper together; no
mobile/web build or schema migration is required for these facade methods.


## Native semantic actionability (REPL Phase 7)

Supersedes the sampler/error portion of “Semantic click targeting and observed
link URLs”; exact URL preservation remains. Snapshot nodes retain only upstream
`cursor:"pointer"` as an optional hint. Compact text includes `[cursor=pointer]`
and retains hinted nodes/references; it does not invent roles or guarantee input.
Existing field-value exclusions, identity, retention and output limits apply.

The existing private inspect bridge adds `operation:"geometry"`, resolved by
reference or exact locator under the same observation/target authority. It returns
`data.observation:{width,height}` in CSS padding-box units from the exact element
in its own frame. The REPL facade exposes this as `await handle.geometry()`.
It does not return page text or grant access to other workspaces. Zero-sized/inline
client boxes do not support positioned input; default native clicks remain usable.

Inspect/click accepts optional `position:{x,y}` (facade
`handle.click({position:{x,y}})`). Both numbers must be finite and nonnegative;
unknown fields reject. The helper requires x < current width and y < current height
on the same observed element. Values are CSS element-relative coordinates, not
screenshot or top-level frame pixels. Position is click-only; invalid arguments
return `browser_invalid_arguments`. Geometry and action requests retain current
owner/workspace/observation/document/private-control/result-delivery fences.

Normal clicks invoke Playwright on one resolved handle with the existing
three-second click budget. No random/grid sampler, force, sibling substitution or
mutation replay. Native visibility, stability, scrolling and hit checks apply to
both default and explicitly positioned input. Playwright may retry internally;
a completed click still requires outcome verification. The sampler-specific
`browser_click_blocked` code is removed. Native ambiguous failures remain unknown,
without healthy-session teardown; a failed whole cell can have partial effects.

Coordinated service instructions, rebuilt daemon and matching prepared helper are
required; drain active browser cells, update/build/prepare, then restart for smoke
validation. No new route, DB migration, SSE family, web/mobile build or compatibility
mode. Existing capability checks remain. See
[Phase 7](../plan/bud-owned-browser/repl-phase-7-actionability.md).

## Browser state notifications — REPL Phase 7f (2026-09-24)

This section supersedes prior healthy browser inventory/metadata/resource polling
cadences. Existing media frame/ACK, control lease and private-content contracts
are unchanged. No daemon frame or native mobile bridge addition.

Server-only JSON WebSocket feeds:

| Scope | Upgrade path | Authorization |
| --- | --- | --- |
| Thread inventory | `/api/threads/:thread_id/browser-state` | Current viewer owns thread and its Bud |
| Session metadata | `/api/browser/sessions/:session_id/state` | Current viewer owns session/Bud; scoped mobile grant must match session |
| Machine lifecycle | `/api/machines/:machine_id/browser/state` | Current viewer owns the machine |

Resolve existing authenticated cookie/scoped-mobile viewer and validate Origin
before upgrade. Unauthenticated requests return 401, foreign resources 404.
Authorize again before subscription and change delivery, and every 30 seconds
for idle expiry. Revoked/expired scopes close with 4404. A mobile scoped grant
cannot subscribe to thread inventory or Bud scope. No new database rows/stamps.

Messages: `{"type":"ready","revision":0}`, followed by
`{"type":"changed","revision":1}` or `{"type":"heartbeat","revision":1}`.
`revision` is a connection-local hint counter, reset on reconnect, incremented for
change notifications. It is not a persisted resource/session revision, replay
cursor, authority proof or screenshot freshness signal. Payloads contain no URLs,
page titles, content, viewer IDs, private grants or tickets. Client app messages
are unsupported (1008); server max inbound payload is 256 bytes and outgoing
buffering is bounded. Server sends ping plus heartbeat every 15 seconds and
terminates stalled pong transport after 45 seconds. Heartbeats never query metadata.

Changes originate from filtered PostgreSQL AFTER triggers on resource/session/
handoff/Bud/thread state (migration 0042); NOTIFY delivers only after commit.
Old/new scopes are invalidated on reparenting/ownership change. Heartbeat,
dispatch-sequence, renewal-only and timestamp writes do not trigger refresh.
Successful in-memory controller installation and post-registry presence changes
supplement database hints locally. Bud-wide changes reach every affected scope.
Each gateway reserves one session-preserving PG LISTEN connection; its loss closes
feeds, forcing reconnect/current-state reads. This supports separate database
writers but does not remove existing single-gateway media/controller routing.

Clients subscribe before reading, coalesce hints with one in-flight read and one
dirty follow-up per consumer, and reconcile after every reconnect/visible resume.
Embedded pane/viewer/lifecycle share one thread feed; standalone/mobile use a
session feed. No new durable event log or replay is needed. Static passive views
retain their last authorized pixels without healthy periodic HTTP requests.
Hidden passive reads defer; desktop private renewal remains five seconds; mobile
host suspension retains its explicit release behavior. Channel loss fences input
until ready and current authorized metadata; it never reacquires from a hint or
replays input/cells. Definitive HTTP resource/auth failure clears protected state.
Client channel watchdog is 45 seconds, reconnect backoff 1/2/4/8/16/30 seconds;
failed HTTP reconciliation retries 2/4/8/16/30 seconds, not on a healthy idle timer.

Deployment: migrate 0042 before starting updated service/shared web; reload clients.
Startup verifies triggers and fails `browser_state_migration_required_0042` if
missing. LISTEN must not use transaction pooling; account for its reserved pool
slot. No daemon/helper/native iOS rebuild. Existing loaded clients can continue
polling until reload; no permanent legacy polling mode is introduced.


## REPL-only browser cutover — Phase 7g (2026-09-24)

This section supersedes earlier old-tool catalogs, development-only selection,
compact-observation negotiation, pagination and historical browser-result hydration.
The subsequent [CLI migration](#terminal-cli-v13) retires both REPL provider
tools, `browser_exec` and `browser_request_handoff`. The browser skill teaches
`bud browser exec` and `bud browser handoff`.
`BUD_BROWSER_TOOL_MODE` has no effect. Old open/observe/act/close tool names reject
before allocation/dispatch, with no translation or fallback. Exec requires the
existing `repl` capability. Historical pre-REPL results have no compatibility layer.
Stored records are not rewritten or deleted by this change.

The version-1 browser command envelope removes standalone `capture`, `click`,
`focus`, `insert_text` actions and the `inspect.continuation` field. Daemons no
longer advertise `compact_observations`. Internal open/navigate/inspect remain
because the guarded REPL facade uses them; private viewer/lifecycle commands and
native semantic checks are unchanged. Full structured helper captures remain local
under the 2 MiB retained ceiling. No duplicate legacy text or continuation pages.
REPL formatting and the 8 KiB default emitted budget remain, with explicit expansion.

Service-owned `repl_images` and `agent_capture` transfers remain the image path.
Endpoint/ticket validation, owned-target checks, post-operation delivery fences,
image retention and owner-authorized hydration apply to current cell images only.
Current durable receipts, canceled/parked cells, unknown effects and no-replay rules
remain unchanged. This removes neither ownership nor private-control authority.

Drain active old browser invocations and update the service/shared web and daemon
as a coordinated stack. Enabled managed helpers auto-upgrade at daemon startup;
`browser prepare` remains opt-in. Old/new command pairings are unsupported. No
native mobile bridge change or Phase 7g migration; cumulative deployment still
requires Phase 7f migration 0042. Physical matching-stack acceptance remains in
Phase 8; no deployment/restart was performed as part of implementation.

## REPL Phase 8: automatic idle workspace expiry

Browser capability `workspace_idle_timeout_sec: 86400` replaces `max_sessions`.
The fixed resident-workspace count cap and browser_session_limit rejection are
removed. A daemon-local minute sweep expires resources after 24 idle hours;
active page/cell work, attached media and live private control prevent expiry.
Metadata reads and checkpoint events do not renew idle lifetime. Requests keep
existing ownership, sequence, deadline and concurrency bounds.

Expiry closes owned tabs, semantic helpers and REPL workers/artifacts, preserving
eligible public recovery URLs (including query/fragment), persistent profile and
sign-ins. It leaves the logical session reusable: existing ensure reconstructs
pages and the next exec creates a fresh heap. A retained worker record reports
reset_reason idle_expired; after identity pruning runtime_created and the fresh
runtime_generation still identify new memory. No action is replayed. Private
URLs are never checkpointed by expiry and private authority is never auto-returned.
Cleanup failures retain ownership and retry on a later local sweep.

Explicit workspace close remains optional and additionally forgets recovery hints.
Its successful acknowledgement includes bounded worker shutdown; uncertainty
reports browser_repl_stop_unconfirmed with unknown outcome. Phase 8 requires a
rebuilt daemon and matching hosted web/service, but no new helper API, table,
migration or native bridge. Full-branch rollout still requires Phase 7f migration
0042 before the updated service.

Recovery hints retain a 256 KiB total byte bound and 16 pages/workspace; the old
32-workspace checkpoint count limit is removed. A failed checkpoint preserves
previous hints but does not block idle resource cleanup. URL restoration remains
best-effort; a newly created REPL never claims to retain expired bindings.

## Thread-list ordering and invalidation

Thread list/detail/create/model-preference responses expose `last_conversation_at`
(ISO timestamp). It advances only on persisted user messages and explicitly final
assistant responses, with creation fallback and monotonic updates. Consumers sort
by this field, then `created_at`, then `thread_id`, all descending. Generic
`last_activity_at` retains its existing activity meaning.

`GET /api/threads?bud_id=…&limit=50&cursor=…` returns
`{threads,page:{has_more,next_cursor},feed_checkpoint:{epoch,sequence}}`. Limit
is 1–200; archived rows remain included. Cursors bind owner/filter and the complete
descending tuple with millisecond timestamp precision; malformed/mismatched
cursors return 400. Timestamp columns are non-null. SQL scopes both thread and Bud
ownership before limiting. No full count is performed.

`GET /api/me/thread-list/stream` replaces the per-Bud stream. Authenticate, wait
for `ready {epoch,sequence}`, then read a bounded snapshot while buffering patches.
Discard patches through its checkpoint; apply later exact sequences. Events:
`upsert {thread,epoch,sequence}`, `remove {thread_id,epoch,sequence}`,
`resync_required {reason,epoch?,sequence?}`, `heartbeat {}`. Sequences cover all
owned Buds, even when the client displays one. Epoch mismatch/gap, reconnect,
notification loss and queue overflow require resubscription and a fresh snapshot.
There is no durable list resume. Normal upserts need no GET; bounded window holes
can trigger refill. Moving pages are not a frozen inventory.

One shared PostgreSQL listener and owner coordinator materialize canonical rows.
Delivery rechecks viewer and resource ownership; 15-second heartbeats recheck
viewer auth. Queue/backpressure/authorization failure closes the stream. Migration
0049 replaces the old list trigger and adds thread/read/terminal/owner/transcript
publication. Migration 0043's conversation-order maintenance remains. Apply 0048
and 0049 before the coordinated service/web/mobile release; no daemon upgrade.


## Request-driven browser geometry — Mobile M4

Authenticated POST `/api/threads/:thread_id/messages` accepts optional strict
`browser_viewport:{width,height}` in integer CSS pixels (width 240–2560, height
160–2560). Invalid values return 400. Existing viewer/thread/Bud authorization
and message/invocation owner stamps precede persistence. The preference lives in
input message metadata; browser admission resolves that invocation's exact input
message with matching thread/owner, never a global device preference or prompt.
Non-browser requests do not allocate Chrome. No database migration is required.

The existing browser command `request` adds optional `browser_viewport` with the
same strict shape/bounds, outside model code/arguments. At authorized cell browser
entry the daemon records the invocation preference under workspace/page locks.
Target attachment applies it before observation/action, including newly managed
and restored targets. Same-invocation calls do not undo an accepted explicit Fit;
a later invocation with dimensions replaces the preference. Missing hints preserve
current dimensions/defaults. Local-only cells do not resize or request captures.
Canceled/stale/private requests retain existing admission and delivery fences.

This supersedes first-live-viewer sizing and automatic Fit-on-open. Any authorized
live media viewer may explicitly Fit an agent-owned workspace; presence alone
never resizes. Existing resource serialization orders requests. The daemon rejects
Fit with `browser_busy` while a REPL cell holds that workspace, even between bridge
calls. Private Fit still requires the exact controller. Neither path transfers
control. Browser viewport capabilities, target/document checks and reference
invalidation remain; a viewport hint is not a grant.

Both clients scale locally on open, reconnect, rotation and keyboard changes.
Explicit Fit is one mutation without automatic replay. Mobile keeps decoding,
drawing and ACKing behind a cover until the acknowledged target/document/viewport
is drawn in the current generation. Request and matching-frame waits are bounded;
privacy/suspension clears obsolete state, and uncertain private input stays fenced.
No native bridge, media shape, screenshot density or user-agent change.

Coordinated upgrade: rebuild/restart the M4 daemon before deploying M4 service/web,
then reload existing web/WK viewers and rebuild mobile. Old strict daemons reject
the new envelope field; old mounted auto-fit viewers can undo intended sizing.
Use these matching working-tree builds for acceptance; release SHAs are assigned
when committed. No additional helper API or migration is introduced.

## Experimental private screencast media version 1

The local Proposal A candidate is selected only by the service environment
`BUD_BROWSER_STREAMING_EXPERIMENT=1` and an admitted private controller. It is off
by default. Passive operation-driven screenshots retain their existing contract.
Use matching daemon/service/shared-web builds; older strict daemons or viewers
reject the experimental messages and close media. There is no automatic fallback,
new capability advertisement, migration, input endpoint or native bridge message.

Existing owner/thread/Bud authorization, scoped mobile visit, Origin checks,
controller lease and carrier-bound one-use media ticket remain mandatory. Both
media legs use the existing dedicated outbound WebSocket routes; image bytes do
not travel on the daemon control socket. One private viewer is admitted per group.
TLS terminates at the trusted service, so this is not end-to-end encryption.

After daemon ticket admission, the service sends
`{mode:"screencast_v1",target_id:string|null}`. The daemon emits a text reset:
`{type:"reset",media_version:1,media_generation:string,targets:[{target_id,origin}]}`.
Reset is at most 40 KiB, with at most 16 origins of 2048 characters each; IDs are
nonempty and at most 128 characters. It clears client pixels/input evidence and
fences late image decoding. Navigation, resize and target changes create a new
source generation. Unknown/closed selected targets close this experimental stream
instead of silently selecting another page. Existing recovery/Return stays explicit.

Each binary message is `BSC1` (four ASCII bytes), a four-byte unsigned big-endian
JSON-header byte length, UTF-8 JSON header, then one JPEG. Header fields:

- `media_generation`, connection-monotonic positive safe-integer `frame_sequence`;
- `target_id`, `document_id`, `frame_token`, optional/nullable `viewport_id`;
- `width`, `height`: original CSS viewport dimensions, positive and at most 8192;
- `bitmap_width`, `bitmap_height`: integer decoded dimensions, at most 2560 per
  axis and four million pixels total;
- `image_bytes`: exact JPEG byte length; `source_age_ms`: daemon source receipt
  age when sent, between zero and 150 ms. This is not measured end-to-end latency.

Header limit is 4 KiB; image limit is 1 MiB. At most three frames and 2 MiB total
packet bytes may await terminal feedback. Sequence numbers never reset on a
media-generation reset within the same connection. The daemon caps delivery near
30 fps, retains only the latest unsent source frame and discards unsent frames
older than 150 ms. CDP frame ACKs are independent of remote viewer credit.

The viewer sends `{type:"frame_ack",media_generation,frame_sequence,
disposition:"presented"|"discarded"}` exactly once for each delivered packet.
Feedback names an outstanding, actually forwarded frame; duplicate, foreign and
unforwarded acknowledgements close media. The relay may discard its own replaced
pending frames with the same exact feedback. It bounds asynchronous authorization
work and permits only one latest pending image. Reset authorization and outstanding
feedback have one-second deadlines; a stalled/oversized pipeline closes rather
than buffering indefinitely. Native pings/authorization sweeps remain independent
of image credit and never renew private control.

The shared canvas holds one decoding image and one latest pending image, disposing
superseded images. Pixels and input metadata publish atomically. Target selection
fences immediately, discarding old arriving/decoding frames until the next reset.
Unknown/mixed media formats close instead of attempting compatibility decoding.

Existing HTTP human input carries the original displayed `frame_token`; queued
non-wheel input is not rebound to newer pixels. The daemon retains at most 96
receipts per generation for three seconds, then checks current target, document,
layout and focus under the existing input authority. Wheels retain the same
stable generation context and current geometry checks. Retiring authority/source
invalidates all its input evidence immediately. Unknown input is never replayed.

Capture uses a dedicated local CDP attachment with focus emulation scoped to its
admitted target. It neither exposes CDP to clients nor changes the command
attachment's viewport. After one idle second, a bounded screenshot on that same
source connection refreshes static-page evidence; it is not a transport fallback.
Before/after layout, document and intervening-frame checks discard stale idle
captures. It does not hold the command page lock while capturing. Source shutdown
stops screencast and disables focus emulation; Return requires confirmed cleanup
before proceeding. Unconfirmed cleanup fails closed.

Rollout/testing: stage the matching daemon and shared viewer with the service flag
off, then enable only a controlled local service for acceptance. Restart the test
service to change mode and reattach viewers; do not enable on a mixed stack.
Disable the flag and reattach to restore the existing private screenshot path.
Native iOS uses the same hosted canvas and needs no code change for this candidate.
Physical device/network, full-stack ownership, launch supervision and soak gates
remain open in [the experiment plan](../plan/browser-streaming/input-and-wss-integration.md).

## Agent-default browser authority — 2026-09-28 (supersedes earlier handoff lifetime)

Resource ownership remains the authenticated Bud/thread owner. Web requests resolve
live account auth; hosted mobile resolves its exact scoped visit before any read,
input, stream or control operation. No control credential transfers between visits.

Public session/resource `control_state` is `agent|human_private`, derived from a
live override, and `execution_ready` indicates acknowledged agent execution state.
Runtime availability is separately reported. Viewer-qualified session GET includes
`owns_control` and nullable `override_id` only for that authenticated viewer.
Persisted `paused|resume_pending` and `private_content` remain internal cleanup and
disclosure fences, not lasting human authority.

HTTP control POST still carries `viewer_id`, `revision`, `operation`:
- `acquire` is explicit and returns a new `override_id` on acknowledged admission.
- `renew`, `release`, `return` require that exact `override_id`. Release/return are
  idempotent for an ended ID, and never end a newer one. Return marks explicit intent;
  disposal release does not attest human task completion.
- `show_window` explicitly acquires if needed; existing human window/viewport
  operations must match `override_id`. `close` closes the workspace, not the pane.
- `recover` and recovery tickets are removed. Renew is never acquisition.
- `/input` adds required `override_id` alongside existing bounded input/frame/focus
  evidence. Unknown delivery is never replayed. Auth/Origin/owner checks are unchanged.

A takeover lasts at most six seconds from its granted deadline; an active visible
viewer renews every two seconds. Media/status loss, Close, hidden document, native
background/disposal and uncertain input stop renewal and send best-effort release.
Native visit revocation releases only the matching visit's current override.
Reopen, foreground and transport reconnect never acquire. No background networking
promise is required for expiry.

Daemon capability `capabilities.browser.agent_default_control: true` is required
for the service's handoff capability. Existing command envelopes and epoch/sequence
fences remain. Nested `command:{action:"control",control:{...}}` supports:

```json
{"operation":"acquire","controller_id":"<override ID>","lease_expires_at_ms":1790000006000}
{"operation":"renew","controller_id":"<same override ID>","lease_expires_at_ms":1790000008000}
{"operation":"pause"}
{"operation":"end"}
```

Pause is internal takeover admission/drain only. End is service-owned reconciliation
under a newer resource/workspace epoch after DB override retirement, not an
unqualified client unlock. Old release/prepare_return/finish_return daemon variants
are removed. Successful transitions return `control_acknowledged:true`.
Acquire/renew reject expired deadlines. Positive remaining wall-clock time is
capped at 6000ms before conversion to a daemon monotonic deadline on admission;
a timestamp slightly beyond that cap does not reject the grant. Delayed messages
with less remaining time keep that shorter lifetime. This bounds authority but
does not synchronize clocks or eliminate their dependency: large offsets can
still reject grants or give them the full capped lifetime.

Persisted override renewal checks the exact owner/workspace/controller/viewer/
carrier and its existing unexpired database deadline, then sets that deadline to
PostgreSQL `now()+6 seconds`. It does not validate a service-generated expiry
against the database's six-second upper bound. Service cached authority retains
its own dispatch-time deadline and requires timely daemon acknowledgement;
expired or released controllers cannot be revived by renewal.

Local authority checks and a 100ms daemon sweep expire independently of the page
mutex. Input/media are fenced first; bounded channel/window cleanup completes before
agent mutation is admitted. A disconnected runtime can delay execution, never
preserve human ownership. Service persists exact viewer/carrier/deadline and scans
reconciliation independently every 250ms. Restart invalidates earlier overrides;
lost cleanup ACKs retry higher-epoch End without replaying human input. This uses
the existing control receipt channel, not a new unsolicited expiry event.

`bud browser handoff` parks its task without pausing the browser. Taking control
associates its pending task with the override. Acknowledged end resolves eligible
waits once with `resolution_reason`; automatic return has no fictitious human actor
and continuation reports `task_completion_confirmed:false`. Normal chat redirects
an unanswered task as `superseded_by_user_message` / `user_redirected` instead of
claiming it completed. Cancellation/deletion/ownership fences still win.

Apply migrations 0044–0047 with old controllers quiesced, then matching service,
hosted web and daemon before reopening browser work; rebuild native mobile.
No old/new sticky-pause compatibility path is supported. See
[cutover plan](../plan/browser-agent-default/phase-5-validation-and-cutover.md).

## Mobile performance: open, read summary and discovery

`GET /api/threads/:thread_id/open?limit=100` (maximum 200) returns
`{thread, transcript: {messages, turn_timings, page}, agent_state, stream_cursor,
included: {web_view:false, browser:false, context_budget:false}}`. Authorization
precedes data reads; replies are `Cache-Control: no-store`. Required read failure
is an error. Omitted optional fields are not authoritative nulls. Runtime state
and top-level cursor share one boundary captured before the canonical queries;
attach with `agent/stream?after=<stream_cursor>`. This additive route has not yet
passed the full mutation/replay gate for client cutover; retain current recovery.

`POST /api/threads/:thread_id/read` adds
`summary: {unseen_thread_count, updated_at}` to `{ok, updated, last_seen_message_id}`.
The conditional upsert only advances the millisecond timestamp/UUID watermark;
stale requests return the stored winner and a fresh summary too. `updated_at` is
the summary statement time, not a revision or promise against later changes.

Issuer/OpenID/protected-resource discovery responses use
`public, max-age=3600, stale-while-revalidate=15, stale-if-error=86400`. Cache by
issuer/environment. A relevant endpoint/configuration error permits one metadata
refetch before surfacing failure; credential rejection must not cause a discovery
retry loop. Signing-key/JWKS and token caching/lifetimes are independent.

## Compact tool transcript wire contract (coordinated client upgrade)

Tool messages now carry `tool_payload` (object or null) and
`presentation: {kind,id,status}`. `kind` is one of `questions`, `app_permission`,
`automation_activation`, `bootstrap`, `browser_handoff`, `terminal`, `generic`.
`id` is the interactive request/proposal/handoff identifier or null; `status`
retains an explicit stored status, or null if unknown. Pending calls expose the
same vocabulary with status `pending`, while keeping their own `args` envelope.
Tool `content` is human-readable summary (historical plain text is preserved);
non-tool content is unchanged. Metadata retains turn/timing/path/model fields,
without payload duplication. Historical content-only continuations normalize too;
malformed payloads retain display content with generic presentation.

REST messages/open and SSE canonical messages use this same projection.
`agent.tool_result` retains identity, name, summary, truncation reason, service
timing and `message`; result details live only in `message.tool_payload`, no longer
in outer `output`, `delta`, `web_view`, `user_questions` or other result fields.
Stored tool JSON and provider replay are unchanged. Updated web and native
parsers must be ready before this breaking service change is deployed.


### Transcript publication and loaded-history reconciliation

All message INSERTs publish `transcript.message {message}` after commit, including
continuations, compaction and old-timestamp backfills. UPDATE/DELETE publishes
`transcript.invalidated {message_ids}`. Hints carry IDs only; inserts reload current
owner-scoped rows. Publication failure or listener loss invalidates runtime replay.
No durable event ledger is introduced.

Open creates a fresh runtime checkpoint synchronously before required reads and
uses it for both state overlay and attachment. Thus repaired old invalidations are
covered, and later changes replay. Canonical persisted rows win over replayed
drafts/calls/inserts by client identity. Mutations require canonical recovery.
`POST /api/threads/:thread_id/messages/reconcile {message_ids:[UUID...]}` is a
read-only authorized query, 1–200 IDs, returning `{messages,missing_message_ids}`
with no-store. It repairs loaded older rows as well as the latest open window;
foreign and deleted IDs are simply missing. Fence obsolete fetch generations.

See [mobile handoff](../plan/backend-mobile-performance/mobile-api-handoff.md)
for exact migration order, retry rules, inclusions and remaining validation limits.

## Shared client state follow-ups — 2026-10-05

This supersedes earlier idle-budget and message-cursor descriptions. Message
cursors are opaque v2, bound to thread and exact PostgreSQL timestamp/UUID tuple;
old/malformed/wrong-thread values return 400 `invalid_message_cursor`. Reset once
through `/open`, preserving separately tracked optimistic/live evidence.

`/agent/state` and `/open` never reconstruct model context. A matching active-turn
budget may be included; omission is no update. `included.context_budget` means
supplied, including unknown/stale values. Authorized GET
`/api/threads/:thread_id/context-budget` returns only `{context_budget}` with
no-store, using the active decision or existing context accounting.

The owned agent SSE stream adds `agent.pending_requests_changed` with an empty
`{}` payload: it only means "reread pending inventory" (all five arrays).
It uses ordinary stream IDs/bounded replay; duplicate hints may coalesce. Read cheap
state once and replace pending arrays only, including empty arrays. Hints during
a read require a follow-up; ordinary reads never advance stream cursor or overwrite
live runtime drafts. Listener/publication loss requires full canonical resync.
Notifications reflect committed changes, not wall-clock expiry by itself.
As a backstop for a missed hint, clients repeat the same cheap state read once
per 60 seconds while the thread is visible, restarting the interval after any
completed inventory read. The backstop never calls `/open` or `/context-budget`.

Migration 0050 must precede service startup; coordinate web/mobile cursor resets
and budget endpoint adoption. No daemon protocol changes or new auth-revocation
guarantees. See [handoff](../plan/client-state-performance/mobile-api-handoff.md)
and [mutation coverage](../plan/client-state-performance/mutation-coverage.md).


## Google task consent and service access

Google tools return `connect_request:{provider,thread_id,access}` when the requested
service or access is missing. `provider` identifies the supported Google service;
`access` is `read_only` for a read task and `read_write` for a task that changes
Google data. The chat card requests that exact access through Google OAuth after
an explicit click. Settings Connect requests `read_write` for the selected service.
`POST /api/google/connect` carries `selections:[{service,access}]` and optional
`thread_id`; canceled or partial upgrades retain usable existing access. The
callback never performs the requested Google operation automatically.

Authenticated connection inventory reports effective per-service read/write access.
`DELETE /api/google/connection/:connection_id/services/:service` revokes Bud's access
to that service while retaining the other services. Account-wide disconnect remains
separate. Service revocation must not be presented as revoking individual Google
OAuth scopes. Browser mutations require a trusted Origin for cookie authentication;
foreign connections and return threads resolve as 404 before mutation. Credentials
remain service-only; ownership derives from the signed-in viewer and human invocation.

If the grant cannot be verified when publishing a result, the existing
Google tool payload carries `details_withheld:true` and `retryable:false`.
A read or discovery reports `ok:false` with `google_connection_changed`.
A confirmed write reports `ok:true` and `effect_confirmed:true`. Do not
repeat it. These payloads omit account, arguments and returned data.
This does not retract previously published messages.

Google calls use normal tool results and existing transcript recovery. There is no
per-action approval endpoint, approval card, pending-review collection or global
write-policy switch. Deploy matching service/web for the task-access card contract;
no new daemon message is required. See [Google setup and ownership](./google-calendar.md).

## Web view listener availability

On control protocol `0.1`, a daemon advertising `hello.capabilities.listeners: true`
can receive a watch after authentication and `hello_ack`. Use the normal
BudEnvelope `message_id`, `sent_at` and `extensions` with control traffic on
WebSocket or gRPC. The payload uses the existing JSON frame convention
(`id`, `ts`, `ext`) inside typed `frame_json` field 99.

Service to daemon, `ListenerWatch` (field 187) replaces the whole watch.
An empty list cancels it. The service reconciles membership every ten seconds.
Only enabled, unexpired sites for the authenticated machine and its owner are
eligible. Send at most 32 distinct exact loopback endpoints, prioritizing
shared, active and recent sites. Ports are integers from 1 through 65535.

```json
{"type":"listener_watch","proto":"0.1","id":"msg_1","ts":1797033600000,"ext":{},"watch_id":"w1","endpoints":[{"target_host":"localhost","target_port":5173}]}
```

Daemon to service, `ListenerStatus` (field 188) starts each watch at sequence
one with a complete snapshot. Every five seconds, observe the requested
endpoints with at most eight checks in flight. Use a 400 ms timeout per lookup
or connect. Check only loopback addresses. Send changes, plus a full snapshot
every sixth round. Each emitted frame increments the sequence once.

```json
{"type":"listener_status","proto":"0.1","id":"msg_2","ts":1797033600010,"ext":{},"watch_id":"w1","sequence":1,"snapshot":true,"listeners":[{"target_host":"localhost","target_port":5173,"state":"running","ipv4":"running","ipv6":"stopped"}]}
```

Only `localhost`, `127.0.0.1` and `::1` are valid. Family values are null
when absent, `running` on TCP success, `stopped` on refusal and `unknown` on
other failures. An answering family makes the endpoint running. All observed
families must refuse for stopped. No observations means unknown. Connections
carry no application data. No process metadata is exchanged.

Match tracker, machine, watch ID and exact membership. Discard duplicates,
malformed observations and old sequences. A gap invalidates the watch and
requests a new snapshot with a fresh ID. Disconnect or 45 seconds without
fresh evidence makes an endpoint unknown. Deltas refresh only their entries.
Neither a positive answer nor an unknown state establishes app identity.

Authorized site objects include `listener_state` alongside the independent
site `state`. A thread listing a machine's sites supplies `thread_id` to
`GET /api/machines/:machineId/proxied-sites` for a fresh ownership and grant
check. Web polls while visible. There is no new SSE event. A known stopped
site refuses a guest before stream admission or consuming a link. Its ordinary
site expiry remains in force. See [the phase plan](../plan/web-view-apps/phase-1-availability.md).

### Web view share consent

The signed-in owner's share list includes `machine_name`. Creating or resuming
a link requires `expected_target` with `machine_id`, `target_host` and
`target_port`. These fields confirm the site the owner saw. The gateway
always uses the stored target. A mismatch returns `409 share_target_changed`.
The owner must acknowledge the exact keys in `data_access_ack` for any app
with access to Bud data. An ordinary HTTP service can hold an approved key.

A valid link presented to `POST /__bud/share/accept` while the machine is
offline or the listener is confirmed stopped receives state
`not_available_now` without spending a use. Unknown availability alone
does not prevent admission. No listener observation authorizes data access.
See [share requests and rollout](../plan/web-view-sharing/implementation-spec.md).

## Terminal CLI v13

A daemon with a working listener advertises
`capabilities.cli = {"version":13,"operations":["context","receipt","web_view.list","web_view.open","web_view.close","web_view.disable","browser.exec","browser.handoff","source.request","app.request","contacts.search","contacts.get","contacts.history","location.timeline","location.recent","location.visits","location.context","places.list","places.nearby","places.details","places.save","health.workouts","health.sleep","web.search","web.read","google.accounts","google.calendars","google.events","google.event","google.threads","google.thread","google.message","google.drafts","google.draft","google.labels","google.file","google.create-draft","google.star","google.resume","automation.list","automation.get","automation.history","automation.create-draft","automation.update-draft","automation.pause","automation.request-activation","automation.request-existing-contacts","thread.list-buds","thread.start","thread.send","thread.wait","thread.stop","content.read","content.publish"]}`.
These four typed protobuf cases carry the base control envelope with
`frame_json` at field 99 over authenticated WebSocket and gRPC control.
They use the original control connection even with a separate data stream.
Terminal proto 0.3, holder IPC, PTY offsets, command events and terminal SSE stay unchanged.

On each new attachment, `terminal_status` ready includes a fresh ULID
`info.cli_binding_id` and `info.cli_shell_generation`, a lowercase SHA-256
digest of the holder child PID and OS birth time. Resize keeps the binding.
The service binds it to the authenticated transport and live terminal in SQL.
The service supplies a fresh per-thread UUID on execution state changes.
All four frames carry `cli_version: 13`, `binding_id`, `shell_generation`
and `execution_generation` in addition to the envelope.

| Payload | Direction | Additional fields |
| --- | --- | --- |
| `cli_bound` (192) | Service to daemon | `session_id`. Enables the attachment or updates its execution generation. |
| `cli_request` (193) | Daemon to service | `session_id`, fresh ULID `request_id`, absolute Unix `deadline_ms`, `operation`. Only `receipt` requires and accepts `target_request_id`, a ULID. Only `content.*`, `web_view.*`, `browser.*`, `contacts.*`, `location.*`, `places.*`, `health.*`, `app.request`, `source.request`, `automation.*`, `thread.*`, `web.*` and `google.*` commands require and accept an `args` object. |
| `cli_result` (194) | Service to daemon | `request_id` and `code` of `OK`, `DENIED`, `UNAVAILABLE`, `PENDING`, `UNKNOWN` or an operation validation error. Only OK includes `result`. |
| `cli_cancel` (195) | Daemon to service | `session_id` and `request_id`. Abandons the reply and cancels queued work. A committed action keeps its outcome. |

A context result contains the machine display name `machine`, local handle
`terminal` and `available: true`. A receipt returns only the target's
`request_id`, `operation` and `state` for the same machine, owner, Bud
and thread. It never returns previous output or grants authority.

The [daemon socket](../bud/src/terminal/terminal.spec.md#terminal-cli)
normally accepts one big-endian u32 length and UTF-8 JSON body per direction, up to
400 KiB per request and 256 KiB per reply to accommodate JSON escaping.
Publication has separate [size and acknowledgement rules](#contentpublish).
The parsed limit for other calls is 4 KiB except for browser cells, installation requests (16 KiB), and delegation, automation, web research and Google commands (62,464 bytes). Read commands use `{"version":13,"operation":"context"}` or
`{"version":13,"operation":"receipt","target_request_id":"…"}`.
The daemon snapshots the current binding and generation at accept, checks
the peer against the live holder and supplies all acting identifiers.
Before dispatch and delivery the same attachment and generation must
still be valid. Reattachment, disconnect and generation changes invalidate
old requests, except for the payload-free pending acknowledgement below. A surviving process can start a new call with current permissions.

The daemon allows 65 seconds for content, browser, web research and Google replies, 20 seconds for
`places.nearby` and `places.details`, and five seconds for
other operations. The gateway rejects unknown fields, unsupported operations,
past deadlines and deadlines more than 70 seconds ahead for content, browser, web research and Google operations,
25 seconds for those two external lookups or ten seconds otherwise. Per second the service admits at most 64 per machine, 16 per terminal
and 32 per invocation, with outstanding limits of 32, 8 and 16 respectively.
Duplicate machine/request IDs cannot run again. On ambiguous completion use
`bud receipt REQUEST_ID --json`. A fresh execution gets a different ID.

### Bud content operations

Apply [0104](../service/drizzle/migrations/0104_cli_content.sql) after 0103.
Upgrade workers and gateways together, install the matching CLI and restart
daemons. Earlier CLI capabilities leave terminal commands unavailable.
No new protobuf tags, SSE messages, content migration or holder restart.
The [local commands](../plan/skills-and-cli/phase-8c2-local-editing.md)
use the same v13 operations. [8c.3](../plan/skills-and-cli/phase-8c3-agent-integration.md)
ships the content skill with the service and retains `skill_load`. File
reads and publication use the CLI. Resume turns after both ends upgrade.

Both operations require a running invocation and its worker's release.
The authenticated binding selects the terminal's machine, thread and Bud.
A new request never accepts a caller-supplied acting identity. The gateway
retains the input in memory. The action row stores a fingerprint bound to
the machine grant. Ownership, attachment, grant, execution generation,
deadline, lease, fence and cancellation are checked again at settlement.
The standard CLI result has `kind: "content"`, `operation: "read" | "publish"`
and `ok: true` on success.

#### content.read

An empty `args` lists the current revision. Supply `path` for one file or
`commit` for a specific 40-character lowercase Git commit in this Bud's
history. The first response fixes `commit` for all subsequent requests.
A never-written Bud lists zero files and a null commit. Use the returned
`next_offset` as `offset` with that commit and the same path until null.
Nonzero offsets require a commit.

Every successful read includes the service-resolved `scope` with
`bud_id`, `machine_id`, `thread_id` and `session_id`, a `can_publish`
boolean and an opaque `context_id` of 64 lowercase hex characters.
The CLI saves the scope for checkout reuse checks. It keeps the digest
in memory during `edit` and verifies eligibility before starting the child.
No service connection stays open during local editing.

- Listings include `files` with up to 128 entries, each with `path`, `size`
  in bytes, `sha256` in lowercase hex and `executable`. Offsets count entries.
- File replies include those four fields and `content_base64` with up to
  128 KiB of source per page. Offsets count bytes. Concatenate decoded
  bytes in order, check total size and digest, then decode UTF-8. Discard
  partial output on interruption, inconsistent metadata or failed verification.
- Set `hold: true` only on the initial current listing to establish the
  [Phase 5 hold](#bud-repository-mirror-v1). Each result reports
  `mirror_state` as `empty`, `unsupported`, `syncing`, `failed` or `ready`.
  Only a matching live transport reporting the exact commit held returns
  a `ready` absolute `root`. A client needing a local tree can poll by
  commit with a bounded wait. Service reads never wait for the mirror.

#### content.publish

Only human and agent turns can publish. The required args are
`expected_context` from a read, `expected_parent` (null for the first
commit), `summary` (1–200 characters)
and 1–1,000 unique path changes. A replacement includes the complete UTF-8
text encoded in standard padded base64 and a required boolean `executable`.
A deletion has null `content_base64` and omits `executable`. Unmentioned
paths stay unchanged. Apply deletions before replacements in the same batch.

```json
{"expected_context":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","expected_parent":null,"summary":"Add instructions","changes":[{"path":"BUD.md","content_base64":"SGVsbG8K","executable":false}]}
```

At admission compare `expected_context` with the current digest of machine,
terminal, binding, shell generation, transport, execution generation and
grant ID. Matching this precondition grants no authority. Recheck all live
permissions independently. Automatic publication uses the original context.
An explicit `publish` obtains a fresh context in the originating terminal
and keeps the checkout's original parent.

Only this operation permits a local request up to 3 MiB and service args
up to 3 MiB. Limit decoded replacements to 1 MiB in total. Enforce the
[repository limits](../service/src/bud-content/bud-content.spec.md#limitsts)
on the resulting content. The larger envelope allows for base64, path
escaping, mode flags and deletions. Oversize or invalid batches fail whole.

Before dispatch, the daemon sends an additional length-prefixed local
`{"version":13,"request_id":"…"}`. The publisher records the ID and writes
one byte `0x01` within two seconds. Without acknowledgement the daemon
does not dispatch. This handshake only establishes a recovery reference.
It grants no permission. The daemon rechecks the peer and generation.

Success returns `commit`, `parent` and `change_count`. The pointer, receipt
and audit commit together. A `stale_parent` error includes the authorized
`head` alongside `code`. No automatic merge or retry. For ambiguity use
`bud receipt` with the original ID. Preserve the draft if the exact effect
cannot be established. Publication does not imply mirror readiness.

### Delegation commands

Apply [0103](../service/drizzle/migrations/0103_cli_delegation.sql) and [0104](../service/drizzle/migrations/0104_cli_content.sql), upgrade
the gateways and workers together, then install CLI v13 and restart daemons.
Earlier capabilities leave the terminal CLI unavailable. No protobuf or SSE
shape changes. [Skill and examples](../service/src/agent/skills/delegation/SKILL.md).

Only a live human or agent turn on a granted machine may delegate. The
gateway validates the exact [argument schemas](../service/src/agent/thread-cli.ts)
and rejects caller identity fields. Supply one JSON object via `--file PATH`
or `--file -` (60 KiB). The daemon supplies the request ID. Reuse of that
ID is refused. A worker releases each command once. Effects, compact audit
references and receipt commit together. Target messages carry the source
thread, Bud, invocation and `cli_request_id`. The action stores a fingerprint
including the machine grant. Raw task and result content stay out of receipts.

| Operation | Input and result |
| --- | --- |
| `thread.list-buds` | Empty object. Owned Buds with machines and recent listed threads. |
| `thread.start` | `task`, optional `bud`, `context`, `title`, `model`, `stop_with_me`, and `machines` or `name` for a new Bud. Returns `thread_id`, `bud_id`, `invocation_id`, status and context. |
| `thread.send` | `text` and exactly one of `thread` or `bud`. Returns the target IDs and queue status or a new thread. |
| `thread.wait` | `threads` of one to eight objects with `thread` and optional `invocation`. Optional `until` defaults to `all` or can be `first`. Returns finished outcomes or registers one delivery. |
| `thread.stop` | `thread`. Returns target IDs and counts of canceled invocations and linked threads. Running commands receive ctrl+c after commit. |

OK responses have `kind: "thread"`, the operation suffix, `ok: true` and
command fields. Registration alone returns payload-free `PENDING` across
the wait's execution generation change. The CLI prints `status: "waiting"`
and exits successfully. Stop the script. The invocation finishes after this
step, even if its reply was lost. Browser and permission waits still park.
An already satisfied wait returns `status: "finished"` and `threads` immediately.
Equivalent pending waits share one delivery. The existing waits and started
threads routes remain authoritative.

### Automation commands

Migration [0102](../service/drizzle/migrations/0102_cli_automations.sql) introduced automation commands. Upgrade the installed CLI and restart
the daemon. Both carriers use the same eight operations. Only a live human
invocation on a granted machine may issue them. The [skill](../service/src/agent/skills/automations/SKILL.md)
describes JSON input via `--file PATH` or `--file -`. The service validates
[these schemas](../service/src/personal-data/automation-tool-contracts.ts).
The command supplies no acting identity or approval decision.

| Operation | Arguments and result |
| --- | --- |
| `automation.list` | Optional scope thread (default) or all. Returns a compact owner inventory with active destinations and machine_required. |
| `automation.get` | automation_id. Returns the draft, version and active revision. |
| `automation.history` | automation_id, optional limit and cursor. Returns deliveries and next_cursor. |
| `automation.create-draft` | Draft fields. Returns an inactive rule. |
| `automation.update-draft` | automation_id, expected_version, complete definition. Saves the draft only. |
| `automation.pause` | automation_id, expected_version, cancel_pending and cancel_active. Returns the paused rule and cancellation count. |
| `automation.request-activation` | automation_id and expected_version. Opens owner review on the exact saved draft. |
| `automation.request-existing-contacts` | Same identifiers plus sources, search, max_contacts, mode and exclude_previously_delivered. Reviews a frozen selection from an active revision. |

The first six return `OK` with kind automation, the operation suffix, ok true
and the domain fields. The issuing gateway holds arguments in memory. The
worker authorizes the child action. The gateway locks the same grant, binding,
generation and invocation and commits changes with the status receipt. A
duplicate request cannot repeat or retrieve the result. Failures include
`invalid_automation`, `automation_conflict` and `automation_too_large`.

Review arguments persist only while queued. A successful park returns the
payload-free `PENDING` acknowledgement (exit 5) across the generation change.
No eligible contacts returns `NO_WORK` (exit 0) without a park. A decision
resumes the original terminal provider call once, with its CLI request ID and
an uncertain shell outcome. Receipts track the owner's decision. Never replay
the script automatically.

### Research and agent accounts

Research and Google operations require migration 0101.
Terminal commands use the same binding, cancellation and response envelope on
both carriers. Each child has its own receipt. The originating gateway holds
the arguments in memory. The worker authorizes a queued request under the
current lease. The gateway checks the live grant ID, session and invocation
again before provider dispatch and publication.

- [Public web](web-retrieval.md) uses `web.search` and `web.read`.
  The result carries `kind: "web_retrieval"` and operation `search` or `read`.
- The [staged Google host](../service/src/google/google.spec.md#staged-agent-accounts)
  accepts only the listed Google operations during human turns. The normal
  service returns `google_unavailable` without touching a provider. In tests,
  `google.accounts` takes a service and `google.resume` takes the initial
  request ID. See [argument schemas](../service/src/google/mcp-commands.ts).
  A proposal or provider prompt returns PENDING, exit 5, without content.
  Keep the original receipt ID for every continuation. An uncertain effect
  returns UNKNOWN, exit 6. A confirmed write can return only confirmation.
  Results have kind `google`, operation `accounts` or `resume` and `ok`.
  No approval, provider credentials or arbitrary dispatch through CLI frames.

The staged signed-in cookie UI uses GET and POST `/api/google/agent` for
inventory, connection, grant, disconnect and decision. The callback is
GET `/api/google/agent/callback`. See [contracts](../service/src/google/mcp-routes.ts).
Production registers none of these routes. No new SSE or mobile contract.

### Contacts commands

All three require a live invocation, a reviewed Contacts grant for the Bud
and the specific machine selected by the owner. They use the existing control
frames. For example, the CLI sends this local socket request.

```json
{"version":13,"operation":"contacts.search","args":{"search":"Ada","limit":10}}
```

| Operation | Arguments |
| --- | --- |
| `contacts.search` | Optional `search` up to 200 characters, `visibility` of `visible` (default), `hidden` or `all`, `limit`, `cursor` |
| `contacts.get` | `contact_id`, optional `revision_id` belonging to that contact |
| `contacts.history` | `contact_id`, optional `limit`, `cursor` |

IDs are ULIDs. The CLI accepts `--file -` for one JSON argument object on
stdin in place of flags and IDs. Search and history default to 50 records
and allow 1–200. A successful result includes `operation`, `data`,
`permission`, `interpretation` and optional `collection`. JSON stdout adds
`request_id`. Follow `data.next_cursor` with identical arguments until null.
A page can end early at a complete record to fit the 256 KiB reply.
The invocation shares 1,000 rows and 2 MiB across terminals.

Errors include `contacts_invalid_arguments`, `invalid_cursor`, `not_found`,
`projection_too_large`, `data_permission_required`, `source_off` and
`read_budget_exceeded`. Errors leave stdout empty. Lost replies require
fresh reads. The gateway retains the filter only for the original caller.
The worker authorizes the action through the durable queue. The gateway
rechecks authority and commits the access log and usage before release.
See [Phase 6b](../plan/skills-and-cli/phase-6b-contacts.md).

### Location and places commands

Use the [Contacts envelope](#contacts-commands), stdin convention, per-turn
budget and release checks. Select a reviewed Location machine for this Bud.
Context requires both sources on the same machine. The service checks the
source switches, grants, history and automation limits on every request.
Times include a zone and windows span at most 31 days. Pages take optional
`limit` (1–200) and `cursor`. Keep the other arguments unchanged.

| Operation | Arguments |
| --- | --- |
| `location.timeline` | `from`, `to`, optional `kind` of `points`, `visits` or `all`, page |
| `location.recent` | Empty object. Returns stored evidence with age and accuracy. |
| `location.visits` | `from`, `to`, optional `order` of `asc` or `desc`, page |
| `location.context` | `contact_id`, `from`, `to`. Only visible contacts with in-scope detection times. |
| `places.list` | Page |
| `places.nearby` | Optional center, `radius_m` (30–1000), `categories` (up to 20), `text` |
| `places.details` | Geoapify `place_id` |
| `places.save` | `name`, center, optional `radius_m` (50–2000), `note`, `address` |

A center is an authorized `visit_id` or both `latitude` and `longitude`.
Omitting it on nearby uses the latest available evidence. Geoapify receives
coordinates and filters or a place ID. Each attempted external request has
a separate processor access event. The original response is withheld on
revocation. The service cannot recall an earlier disclosure.

The existing owner access decision accepts `can_save_places: true` only
in settings for an allowed Location grant. Omission means false, including
chat approval. Automations cannot save. Place creation and action completion
share one transaction. Check a lost reply with `bud receipt REQUEST_ID`
and list saved places before considering another command. Errors include
`data_invalid_arguments`, `visit_not_found`, `place_save_required`,
`place_lookup_unavailable`, `place_lookup_failed` and `history_outside_grant`.
No new mobile or SSE payloads are required.

### Health commands

Use the [Contacts response envelope](#contacts-commands) and shared turn
budget. The service requires an active invocation, enabled Health source,
reviewed Bud and machine selection, `health.read` and the specific type.
The gateway validates the type again before releasing each page. A workout
trigger cannot read sleep. The app API keeps its own credentials and shape.

| Operation | Arguments and results |
| --- | --- |
| `health.workouts` | `from`, `to` (inclusive starts, at most 366 days), optional `activity_type`, `order` (`asc` by default or `desc`), `limit` (1–200, default 50), `cursor`. Ordered by start and ID. |
| `health.sleep` | `from`, `to` (inclusive local dates, timestamps up to 92 days apart), optional IANA `timezone` (default UTC), `limit` (1–31 nights, default 14), `cursor`. A night runs from local noon to the following noon. |

Use zoned ISO timestamps within the authorized history. Keep all other
arguments unchanged when following `data.next_cursor`. Sleep counts
calendar nights, including `nights_without_records`. An empty page can
have a cursor. The service clips intervals at night and history boundaries,
marks partial nights and never splits a night's summary across pages.
Coverage includes the last receipt time when available. Missing or stale
samples give no evidence of inactivity. Errors include `invalid_timezone`,
`invalid_time_window`, `history_outside_grant` and the shared data errors.
Use `--file -` for JSON arguments on stdin and `--json` for local pipelines.
See the [example](../service/src/agent/skills/health/SKILL.md).

### Web view commands

The local socket uses the same operation names and argument objects as the
control protocol, for example
`{"version":13,"operation":"web_view.list","args":{"target_port":5173}}`.
The CLI derives loopback host, port and path from a literal HTTP URL.

| Operation | Strict arguments | Result with `action` |
| --- | --- | --- |
| `web_view.list` | Optional `target_port` or `after`, mutually exclusive | `proxied_sites` across states and hosts, `web_view` separately, `next_after` for inventory pages of 50. A filtered lookup is complete or fails. |
| `web_view.open` | `target_port`, `path`, optional `target_host` of `localhost`, `127.0.0.1` or `::1`, optional `title` and `allow_distinct_host` | `proxied_site`, `reused`, `local_url`, `web_view` including `selected_path` and the private `view_url`. |
| `web_view.close` | `{}` | `proxied_site_id`, `detached`, `disabled: false`. |
| `web_view.disable` | `proxied_site_id` | `proxied_site_id`, `detached`, `disabled: true`. Revokes guest access. Requires an active turn. |

List and open report `transport.available` and `websocket_transport.available`
separately from site `listener_state`. An unavailable HTTP carrier fails
with `machine_offline`. Other failures include `proxied_site_overlap`,
`web_view_changed` and `web_view_list_too_large`. Results over 60,000
JSON bytes fail. No command mints a guest link.

The source must be the thread's current granted default machine. Admission
captures the intended site and attachment. The service checks them again
inside the transaction that applies a change. Queued input is cleared on
settlement. Receipts carry status only. A list, open or close may also run
when the thread is idle. A parked or expired turn gives no idle authority.

### Web view presentation

The authenticated thread agent stream at
`GET /api/threads/:threadId/agent/stream` sends a live `web_view.changed`
event after commit. It carries `request_id`, `thread_id` and `action`.
An `open` also carries `machine_id`, `proxied_site_id` and `updated_at`
for the attachment. A `detach` signals an empty attachment. The service
checks the owner, current grant and committed result before sending.
No SSE ID is assigned. There is no replay or change to the transcript
cursor. The web app deduplicates requests, refreshes the owned attachment
and respects intervening pane changes. Shell output never triggers a reveal.

### Browser execution

`bud browser exec --file - --json` reads a UTF-8 JavaScript cell. The local
socket and control frame use `operation: "browser.exec"` and strict
`args: {code, summary}`. Source is nonblank and at most 64 KiB. The CLI
supplies a short summary by default. An explicit summary has 1–200 UTF-16
code units. No authority, tab, image upload destination or session identifier
is accepted as a command option.

Only a live invocation on the granted default machine can use this command.
The gateway retains the script in memory. The worker checks the request and
changes its receipt from `queued` to `ready`. The gateway uses the existing
browser broker on the originating transport. The browser transaction checks
the lease, shell binding, execution generation, request fingerprint and
browser control. It consumes the permit and records `unknown` before the
single dispatch. Recovery never resends a cell. A confirmed result settles
as `completed`, `denied` or `unknown`. Cancellation can retire a queued or
ready permit. Workspace recovery and cell execution each retain their own
30-second bound, subject to the lease and deadline.

A transport `OK` carries the domain result `{action:"exec",ok,outcome,error?,data}`.
The CLI includes `request_id` and uses the domain outcome for the exit code.
On failure the diagnostic goes to stderr. A failed or interrupted cell can
have partial effects and exits 6. Private or fenced output is withheld.
`data.images` contains at most two authorized IDs. Only the service attaches
`browser_cli_images: [{id, request_id}]` to the next terminal tool result
of that invocation. The same transaction consumes the references and writes
the message. The provider hydrates them under the shared eight-image budget
after checking owner, thread, machine grant and CLI call. No image bytes
are added to shell output or SSE. No pane change or wait is implied.

### Permission commands

The v13 terminal CLI accepts two more operations with strictly validated args.

- `source.request` takes `source` (contacts, location or health), `purpose`
  (1–120 characters) and optional `level` (always for location).
  A current permission can return payload-free `ALREADY_ALLOWED` with
  exit 0. Location can still ask for a fresh reading.
- `app.request` takes `app_label`, `purpose`, `data_access` and
  `destination` with `installation`, RSA `public_key` and optional
  `proxied_site_id`. Only a named job may omit the site. The CLI requires
  an explicit choice of `--site` or `--script`. The terminal supplies the
  machine. The service resolves the owner, Bud, thread, invocation and lease.

Only pending work during a dispatched terminal operation in a human turn
can park. The worker rechecks the binding, execution generation and lease,
stores the request and action, erases the queued input and parks atomically.
The same thread remains reserved. A payload-free `PENDING` can acknowledge
its own generation rotation. Exit 5 writes the receipt to stderr. On a lost
reply use exit 6 and `bud receipt REQUEST_ID`. Receipts contain status,
request ID and operation only. Never resend an uncertain proposal blindly.

The UI uses `agent.tool_call` names `data_source_request` and
`data_request_api_key` at the terminal call's client ID. Reconnect uses
`pending_source_requests` or `pending_data_requests`. A decision resumes
the original invocation once, pairs the result to the actual provider call
and reports `terminal_outcome: "unknown"`. Unanswered CLI reviews expire
after 24 hours. Owner approval requires the current review hash for named
installations and any affected links. The service returns 409 on a changed
snapshot. All still-active shares on the same owner, machine and port are
suspended in that transaction. The share URLs and guest credentials never
enter the review.

`bud app install` and `bud app contacts|location|health` use the scoped
[app API](../plan/personal-data-ingestion-and-agent-triggers/implemented-app-data-api.md)
directly. They produce no CLI frames. The optional `X-Bud-App-Client: cli`
header labels activity only. A registered destination does not prove where
the caller ran.

### Browser handoff

`bud browser handoff --reason "Please sign in" --json` sends
`operation: "browser.handoff"` with only `args: {reason}`. Supply a
nonblank reason of up to 500 UTF-16 code units, without secrets.
Use the same 65-second deadline as browser execution. This is a deadline
to park, with no deadline imposed on the user by the CLI.

The gateway verifies handoff support on the terminal's transport. The
service requires a running human-origin invocation and a ready workspace
for this thread on its granted default machine. Admission snapshots the
session, boot, workspace generation and control epochs. Only the leased
worker can park, during a dispatched terminal send or wait, or at the
next safe step boundary. It rechecks the target, authority and deadline.
The pending receipt, browser request, continuation and lease release commit
together. No control changes until explicit takeover.

A successful park returns `PENDING` to this request even if its generation
has already rotated. Only this acknowledgement can cross the rotation.
The original shell, binding, generation on the reply, request ID and
transport must still match. No result is included. The CLI writes the
receipt to stderr and exits 5. Stop the script. Only a verified browser
return can resume work. Cancellation or terminal loss after commit
cannot undo the park. A new authorized receipt lookup reports the handoff
state. Completion means control returned and says nothing about task success.

The existing `agent.tool_call` for `browser_request_handoff` presents
the reason, workspace path and handoff ID once. While a terminal call
is outstanding the handoff replaces its pending display using the same
client ID. No shell output triggers presentation. After return the service
records one continuation and marks trailing calls unexecuted. A later
request preserves earlier results, using a service message when there is
no outstanding provider call. Recheck the browser before acting.

### Coordinated upgrade

Apply `0091_terminal_cli.sql`, `0092_terminal_web_views.sql`,
`0093_terminal_browser_exec.sql`, `0094_terminal_browser_handoff.sql` and subsequent migrations through
`0100_app_installations.sql` before service startup. Drain prior workers, deploy
the service, workers, web client and rebuilt iOS review UI, then restart the daemon with its
matching v13 CLI. Earlier CLI capabilities leave the commands unavailable.
Existing holders can reattach. Open a new terminal if a shell predates
socket discovery. Keep the migrations on rollback.

[Phase 4c](../plan/skills-and-cli/phase-4-browser.md) removes the provider
tools. For a coordinated cutover, drain active calls and ensure the target
machines have the matching v13 CLI, daemon and prepared browser before switching
the service. Existing parked waits can resume. There is no additional migration,
protocol version change or UI deployment for 4c.

## Bud repository mirror v1

The daemon advertises `hello.capabilities.bud_mirror = {version: 1, base_dir}`
with its absolute base directory. The authenticated WebSocket and gRPC
control connections use the JSON envelope (`proto: "0.1"`, `type`, `id`,
`ts`, `ext`) via the existing `legacy_json` fallback. Terminal frames and
CLI frames are independent of the mirror.

- Service → daemon `bud_mirror_set` carries `set_id` (UUID), `complete: true`
  and `buds`. Each entry carries `bud_id`, `current` (commit or null),
  `keep` (commit IDs) and `commits` (same order). A commit descriptor has
  `commit` (40 lowercase hex), `manifest_sha256`, `manifest_size` in bytes,
  `manifest_url`, `files_url`, `ticket` and `ticket_expires_at` in Unix ms.
  An entry with `unavailable: true` preserves its last good copy during a
  source failure. Omission releases that Bud's managed directory. A new
  complete set supersedes work in progress.
- Daemon → service `bud_mirror_status` carries `set_id`, `bud_id`,
  `state` (`ready` or `failed`), `current`, `held` (commit IDs) and
  `unmet` (commit → skill name → missing command names). Each ready commit
  has an entry, possibly empty. Failure codes in `error` are
  `ticket_expired`, `download_failed`, `digest_mismatch`, `invalid_manifest`
  and `io_error`. The service accepts only pending reports for the current
  transport and set. Readiness requires exact current and held revisions.
- GET `/api/machine-mirror/:bud/:commit/manifest` returns JSON bytes
  `{bud_id, commit, files: [{path, size, sha256, executable}], skills: [{name, requires}]}`.
  Append a listed SHA-256 digest to `files_url` to GET
  `/api/machine-mirror/:bud/:commit/files/:digest`. Use HTTPS (HTTP only
  on loopback), no redirects, and `Authorization: Bearer <ticket>`.
  HMAC-SHA256 binds machine, Bud, commit and 15-minute expiry to a fresh
  per-grant sync key. Both reads check current transport, ownership and
  live grant before reading and before serving. Acknowledgement or a new
  sync invalidates the key. Invalid access returns 404. Never log tickets.
- Verify sizes and digests (manifest ≤1 MiB, file ≤256 KiB), build each
  read-only tree at `<base_dir>/buds/<bud_id>/commits/<commit>` and
  atomically replace the relative `current` link after successful assembly.
  No skill executes on receipt. Reconcile on connect and check desired state
  every three seconds. Retry reported failure after 15 seconds, missing
  reports after five minutes, and refresh acknowledged sets hourly.
