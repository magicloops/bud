# files

Service-side file-session and file-stream bridge for Phase 4 of the daemon network upgrade.

## Purpose

This folder owns browser-created file sessions, daemon absolute-path preflight, and the HTTP edge-to-daemon stream bridge for read-only file access. File sessions are user-owned, Bud-scoped, short-lived, root-relative after daemon normalization, revocable, auditable, and fail closed unless the Bud has an active data-plane carrier with `file_read` support.

## Files

### `file-session.ts`

File session helpers and route-facing contracts.

- validates the file root as `workspace` or `fs` (`isFileRootKey`, `normalizeFileRootKey`); `fs` is the whole filesystem with paths relative to `/`, and the daemon refuses its own state directory under either root
- validates paths as POSIX-style root-relative paths with no absolute, drive-prefix, backslash, NUL, or parent-directory traversal segments
- parses product-viewer path strings from assistant output, including optional `:line`, `:line:column`, and `#Lline` metadata, classifying either relative paths or absolute POSIX paths for daemon preflight
- normalizes file permissions, defaulting to `stat`, `read`, and `range`
- resolves whether the Bud has an active WebSocket/HTTP2 data-plane carrier with `file_read` negotiated
- creates owned `file_session` rows with TTL, configurable default max-byte limit, optional initial content identity, audit correlation id, display metadata, and transport degraded state
- applies a 1 MiB `VIEWER_FILE_SESSION_MAX_BYTES` ceiling for user-clicked file previews
- records `file.session_create` and `file.session_revoke` audit events
- reads and lists sessions with SQL owner filters
- serializes the stable browser REST response shape, including `path.raw_path` for viewer-created sessions, carrier health, candidate transports, and selection reason for operator debugging

### `file-resolve.ts`

Metadata-only daemon absolute-path preflight bridge.

- builds `file_resolve` control frames for absolute POSIX user-clicked paths
- waits for daemon `file_resolve_result` frames by `operation_id`
- validates resolve result shape before route code creates a file session
- checks stored Bud capabilities for `files.resolve.absolute_posix`
- exposes a pure capability helper for tests and rollout gating

### `file-edge.ts`

Browser-facing file edge implementation.

- authorizes an owned file session before opening daemon work
- supports `HEAD`, full `GET`, and single `Range` `GET`
- creates durable `bud_operation` and `bud_stream` rows for each file request
- attaches the active thread terminal session id, when one exists, so unhinted daemon requests can try tmux pane-cwd resolution before workspace-root fallback
- sends a `resolution_hint.kind = "host_cwd"` object when the file session display metadata carries trusted message-time path context
- enforces per-Bud file stream concurrency, per-stream idle/TTL limits, max chunk/credit windows, and the file-session byte ceiling
- sends `file_open` metadata over the selected carrier's control side
- streams daemon file chunks from the selected data-plane carrier into the Fastify reply body
- stores daemon-provided `content_identity` back onto the file session
- sends `expected_content_identity` only for byte-range reads, so normal preview `HEAD` and full `GET` requests open the current file contents even when an older session identity is stale
- maps daemon open rejection, timeout, transport loss, and client close to typed HTTP/durable states
- fails and resets durable state when carrier send throws or when an accepted daemon open-result omits the required HTTP status code
- records stream-open and service/daemon denial audit events with selected carrier metadata
- sanitizes response headers before sending them to the browser
- exposes pure frame/request builders so tests can verify optional `terminal_session_id` and message-cwd `resolution_hint` propagation without standing up the data-plane runtime

### `file-runtime.ts`

In-memory bridge between daemon `file_open_result` / generic stream frames and one active HTTP response.

- waits for daemon accept/reject
- writes `stream_data` chunks to a `PassThrough`
- enforces the service-side max received byte count before forwarding chunks to the browser
- turns reset/close frames into HTTP stream completion or failure
- preserves runtime registration when zero-byte `HEAD/stat` closes arrive before gRPC control `file_open_result`
- preserves optional daemon resolution metadata such as `resolved_against` and `resolved_relative_path`
- deletes the runtime registration when the stream closes or resets

### `file-session.test.ts`

Focused unit coverage for root/path validation, product-viewer path parsing, permission normalization, carrier-neutral transport readiness checks, and selected-carrier health metadata.

### `file-runtime.test.ts`

Focused unit coverage for open-result delivery and response-body chunk handling.

### `file-edge.test.ts`

Focused unit coverage for file-edge request/frame assembly.

**Coverage**:
- includes `terminal_session_id` in durable operation metadata and daemon `file_open` frames when terminal context is available
- a thread can hold several terminals in different directories, so the terminal context is chosen by provenance: the terminal recorded on the message the link came from (`path_context.terminal_session_id`) while it is still open, otherwise the thread's default terminal. The recorded `host_cwd` hint is sent either way, so a link still resolves after its terminal has closed. New `path_context` stamps also carry the terminal handle (`terminal`) and the device (`bud_id`); older stamps without them resolve against the thread's Bud, which is unambiguous until a Bud can have several machines (the "legacy provenance" rule that the machine/Bud split extends)
- includes `resolution_hint` in durable operation metadata and daemon `file_open` frames when server-side path context exists on the file session
- omits terminal context when unavailable and omits expected content identity for non-range preview reads

## Dependencies

- [../db/db.spec.md](../db/db.spec.md) - `file_session` schema and audit rows
- [../routes/routes.spec.md](../routes/routes.spec.md) - REST route registration and browser-visible behavior
- [../transport/transport.spec.md](../transport/transport.spec.md) - data-plane carrier selection and stream runtime
- [../ws/ws.spec.md](../ws/ws.spec.md) - daemon `file_resolve_result` control-frame delivery
- [../../../plan/swappable-transport/phase-1-carrier-neutral-data-plane-runtime.md](../../../plan/swappable-transport/phase-1-carrier-neutral-data-plane-runtime.md) - carrier-neutral runtime sequencing

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- Later file work still needs configurable daemon roots, parent-file-relative Markdown links, binary/image/PDF preview expansion, and broader UI coverage for denied/expired/offline states.

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Machine and Bud split (agent architecture phase 2a)

File sessions are keyed by machine (`file_session.machine_id`, routes under
`/api/machines/:machine_id/file-sessions`). A session created with a `thread_id` also
requires that the thread's Bud holds a grant to the machine
(`getAuthorizedThreadForFileSession`). The thread file-open route picks the machine from
where the link's message was produced and never falls back to another machine; see
`../routes/threads/threads.spec.md`.
