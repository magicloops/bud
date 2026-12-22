# src

Source code for the Bud device daemon. The daemon is split into focused modules so the service-facing runtime contract, the stem-backed terminal runtime, device-auth bootstrap, and the legacy run executor can evolve independently.

## Files

### `main.rs`

Thin CLI entrypoint:

- prints build metadata for `--version` before entering normal CLI parsing
- handles internal `service-run <base>` before Tokio: loads installer-format `bud.env` as data, then execs the same binary with an explicit base directory
- parses terminal commands, including `source` and `app`, without loading daemon defaults. App read help reflects the app API's limits and flags.
- for daemon commands, loads selected `bud.env` defaults and parses `BudArgs` with `clap` before Tokio; direct CLI > shell > file precedence
- initializes tracing
- runs the daemon inside a Tokio `LocalSet`
- delegates all real runtime behavior to `bud::run(...)`

### `lib.rs`

Crate root for the daemon runtime.

- declares the internal modules
- re-exports `BudArgs`, `BudCommand`, `ServiceCommand`, and `setup_tracing()`
- fences foreground run/claim with per-state-directory locks and rejects stored identity/service-origin mismatch before connecting (`identity::validate_server`; `ws`/`wss` read as `http`/`https`, and for local development the same loopback host and explicit port match with or without TLS, never a deployed host)
- exposes `run(args)` as the single high-level entry used by `main.rs`, dispatching subcommands (`doctor`, `claim`, lifecycle verbs `start|stop|restart|status|logs`, `service install|uninstall`) before entering the long-running daemon loop; `run` or no subcommand = foreground daemon

### `config.rs`

CLI and environment configuration.

- defines `BudArgs`
- defines `BudCommand` (doctor, claim, run, start/stop/restart/status/logs, service install/uninstall, llm probe/enable/disable, upgrade, browser prepare/status/remove), `ServiceCommand`, `LlmCommand`, `BrowserCommand` (+ `BrowserPrepareArgs`/`BrowserStatusArgs`/`BrowserRemoveArgs`), `LogsArgs`, `DoctorArgs`, and `DoctorFormat`
- owns daemon defaults for server URL, optional gRPC control/data URLs, optional install claim id, base-dir/local mode, identity path overrides, terminal base dir overrides, terminal dimensions, reconnect timing, and debug mode
- resolves the device display name via `BudArgs::device_name()`: explicit `--name`/`BUD_DEVICE_NAME` when set, otherwise the machine's short hostname (label before the first dot; `bud` fallback) — the old hardcoded `bud-dev` default is gone; the service may suffix the name (`host-2`, …) on the owning account
- owns optional Bud-local ds4 configuration through `BUD_LOCAL_LLM_DS4_URL`, `BUD_LOCAL_LLM_DS4_CONTEXT_TOKENS`, and `BUD_LOCAL_LLM_DS4_MAX_OUTPUT_TOKENS` (default 384000)
- loads selected `bud.env` as defaults; duplicate assignments use the last value, file base/local selectors are ignored, and file identity/terminal overrides outside the base reject
- resolves effective daemon paths so machine installs default to `~/.bud` plus `$HOME` while `--local` derives `.bud` and cwd from the launch directory

### `instance.rs`

Canonical base/identity/terminal-root locking for foreground and managed daemons.
Existing symlink ancestors resolve before lock/service identity selection. The
nonblocking close-on-exec locks survive reconnects but are released on daemon
exit; detached terminal holders do not inherit them through exec. Locked owner
metadata backs PID/status checks so stale pidfiles do not authorize signaling.
Independent state roots can run concurrently; shared advanced overrides reject.

### `doctor.rs`

Local diagnostic command implementation.

- evaluates the effective config and path resolution used by the daemon runtime
- checks OS/architecture support, base-dir and terminal artifact writability, identity file permissions, service URL parsing, production TLS trust when applicable, shell availability, and user-service manager hints (terminal support is native via `stem`; no external multiplexer preflight remains)
- checks the stem terminal registry (`<terminal base dir>/term`): exists or is created via `stem::registry::Registry` (mode 0700), is a directory, is writable, and warns with a `chmod 700` remediation on permission drift
- runs a holder smoke check when terminal support is enabled: spawns a real detached holder via the daemon's own executable (`bud term-hold` through `stem::registry::Registry::ensure`, the production spawn path) against a short throwaway temp dir, verifies socket + Hello, kills it, and verifies registry GC; time-boxed (8s overall) with an error and remediation on failure
- probes installed supervision directives best-effort: warns when a `*bud*.plist` under `~/Library/LaunchAgents` lacks `AbandonProcessGroup=true` (macOS defense-in-depth) or a `*bud*.service` under the systemd user config dir lacks `KillMode=process` (load-bearing on Linux — sessions do not survive daemon restarts without it; see `spikes/holder-survival/findings.md`); "not service-managed" is informational, never a failure
- reports the optional browser add-on from `<base_dir>/browser/manifest.json` using read-only add-on resolution and the shared readiness probe (never startup installation): not prepared (warning with `bud browser prepare`), invalid `BUD_BROWSER_*` override (error), usable, usable-with-notes (stale pins, Linux secure-storage caveat), or probe failed; it never claims readiness the daemon will refuse
- prints human-readable output by default and JSON when `bud doctor --format json` is requested
- `bud doctor --cleanup-tmux` is a one-shot best-effort kill of legacy tmux-era `s_*` sessions; it is a silent no-op when no tmux binary exists

### `lifecycle.rs`

Managed daemon lifecycle (design/managed-daemon-lifecycle.md Option A).

- `ServiceManager::detect()` → launchd (macOS) / systemd user (Linux with a
  reachable user manager) / none
- derives nondefault service names from a SHA-256 of the canonical base; default
  `~/.bud` retains `dev.bud.daemon` / `bud.service` for installed deployments.
  Mutation verifies existing definitions point at the selected base/executable.
- generates the launchd plist (`~/Library/LaunchAgents/<selected-label>.plist`;
  directly executes `bud service-run <base>` (no shell); the pre-runtime bootstrap
  loads `bud.env` on each launch, preserving file-over-inherited-env precedence
  and explicit base-dir selection; `RunAtLoad`, `KeepAlive.SuccessfulExit=false`,
  `AbandonProcessGroup=true`, `ProcessType=Interactive` for responsive terminal
  and browser work, stdout/err → `<base>/logs/daemon.log`) and the
  systemd user unit (`~/.config/systemd/user/<selected-unit>`;
  direct `service-run <base>` with quoted/escaped arguments, `Restart=on-failure`, **`KillMode=process`**,
  `StandardOutput/Error=append:` the same log file) — generated content is
  cross-validated against the doctor's supervision parsers in tests
- launchd reload retries bootstrap exit 5 for at most five seconds after a
  successful bootout, allowing asynchronous registration removal to finish;
  first-install/other errors fail immediately and preserve launchctl diagnostics
- `service install` writes + loads the service (bootstrap/systemd restart) and
  best-effort `loginctl enable-linger` on Linux; `service uninstall` unloads
  and removes it; identity is never touched
- macOS start/restart regenerate and reload the installed plist, migrating old
  shell registrations while retaining holder-safe supervision
- Managed replacement first signals the verified selected daemon and waits up
  to 50 seconds for both instance-lock release and actual process exit before
  launchd unload/bootstrap. This protects the first upgrade from an old loaded
  five-second job. A replacement PID or unconfirmed profile cleanup blocks reload.
  Generated launchd `ExitTimeOut` and systemd `TimeoutStopSec` are 45 seconds;
  systemd refresh stops/verifies/starts rather than replacing unconfirmed cleanup.
  Live orphan Chrome is reported, never adopted or killed through a stored PID.
- macOS upgrades invoke the updated binary's service install, applying Interactive
  scheduling to the replacement daemon. Owned Chrome must also relaunch; surviving
  orphan processes are not retroactively migrated. See
  [launch-policy scope and rollout](../../plan/macos-interactive-daemon.md).
- verbs `start|stop|restart` dispatch to the platform manager when the service
  file exists, otherwise a detached fallback (`<base>/bud.pid` plus locked owner metadata):
  `setsid` spawn with explicit base and selected file configuration, SIGTERM to the daemon pid
  only — never process groups, never holders
- managed startup requires a server in the selected `bud.env`; it clears inherited
  `BUD_*` variables before applying that file and pins the base explicitly.
  Foreground restart and browser restart offers instruct the user to rerun Cargo;
  they do not silently replace it with a managed instance.
- `status` prints selected base/executable/service identity, distinguishes CLI
  build and managed/interactive server settings, and scopes holder counts to the
  selected terminal root; running-daemon build is explicitly unqueried.
- `status` prints manager kind + service state, daemon pid, identity summary
  (or a `bud claim` hint), server URL from `bud.env`, holder count, log path;
  `logs [-n] [-f]` tails `<base>/logs/daemon.log`
- `parse_env_file` handles the installer's single-quoted `KEY='value'` format;
  `upsert_env_var`/`remove_env_var` edit `bud.env` surgically (single config
  home); upserts reject read errors and collapse duplicate assignments so an
  older trailing value cannot override the new selection
- `bud llm probe|enable|disable`: probes candidate URLs (configured →
  `127.0.0.1:8888/v1` → `127.0.0.1:8000/v1`) through the daemon's own ds4
  detection (`local_llm::probe_ds4_url` — one rule for installer, CLI, and
  connect-time capability), persists/removes `BUD_LOCAL_LLM_DS4_URL` in
  `bud.env`; `status` reports the llm state (serving id / unreachable / not
  configured)

### `upgrade.rs`

`bud upgrade [--check]` (design/managed-daemon-lifecycle.md phase 2):
fetches the get.bud.dev stable manifest (`BUD_UPGRADE_BASE_URL`
override), compares the baked release version (`BUD_BUILD_VERSION`;
dev fallback: git describe / `v<crate>-dev`), downloads the target's archive
(baked `BUD_BUILD_TARGET`, runtime os/arch fallback), verifies sha256,
extracts the binary, and installs via the ETXTBSY-safe staged rename.
Refreshes managed registration by invoking the newly installed binary with
`--base-dir <base> service install` (or restarts the pidfile daemon) so the new inode runs;
"different version" — including rollbacks — counts as an update, since
the manifest is the authority on stable. `bud status` gains a
best-effort version/update line (1.5s budget, silent on failure).
**Dev-build guard** (`upgrade_gate`, pure + unit-tested): a binary
without a baked `BUD_BUILD_VERSION` always "differs" from stable, so
`bud upgrade` would destroy a locally built binary — it refuses with the
build string and a `--force` hint (`bud upgrade --force` replaces
deliberately; `--check` stays informational); release builds are
untouched, rollback-as-update included. `bud status` on a dev build
prints a dev line and skips the manifest probe (the nag would be
permanent and would advise a refused command).

### `browser_cli.rs`

`bud browser prepare|status|remove` (design/browser-addon.md, Phase 3r): the
explicit opt-in/removal path and the only downloader. `prepare` detects
an installed Google Chrome/Chromium (preference-ordered per OS, snap Chromium
and Edge/Brave reported but not used), or installs the pinned managed Chrome for
Testing as plan B (`--managed`, or offered when nothing usable exists), installs
the pinned Node runtime and unpacks the embedded helper (dev overrides
`--helper-dir`/`--node` record a checkout instead), probes through the real
launch path, and writes the manifest only on success. `status` re-probes and
prints staleness against the daemon's pins plus host caveats; `remove` deletes
the manifest and managed pieces (profiles only with `--profiles`). Both end by
offering the same daemon restart `bud upgrade` uses (`--yes`, `--no-restart`).
Startup upgrades already-enabled managed helpers separately. Prepare/remove share
its stable base-directory installation lock and drop it before a restart. Status
and doctor never install or enable helpers.

On macOS, prepare offers a native-window (headed) choice for site sign-ins;
`--headed` and `--headless` are mutually exclusive scriptable alternatives.
The prompt defaults to the last `BUD_BROWSER_HEADED` assignment in the selected
base's `bud.env`, then inherited environment, then headed on macOS (headless
elsewhere). The prompt explains that a window makes account sign-in easier.
`--yes` and non-TTY setup use the same default, preserving prior choices. Explicit
`--headed` rejects unsupported non-macOS hosts before installation. After a
successful probe, prepare persists `BUD_BROWSER_HEADED=1|0` using the shared env
writer, then offers restart. The probe remains headless; this does not certify
headed launch. Native windows start minimized and use the same persistent profile.
Status reports the configured next-start mode (JSON `configured_headed`), not a
claim about the live Chrome process. Foreground `bud run` loads selected `bud.env` defaults; an explicit shell setting wins. Managed startup clears inherited Bud settings and loads its selected file.

### `app.rs`

Top-level daemon orchestrator. `claim_only()` (backing `bud claim`) runs the device-claim flow and exits instead of connecting, enabling the installer's claim-then-service handoff.

**`BudApp`** coordinates:

- identity loading and device-claim bootstrap
- WebSocket connect / reconnect behavior
- WebSocket bootstrap now sends `hello` as a binary `BudEnvelope` instead of JSON text
- opt-in tonic gRPC control connect / reconnect behavior when `BUD_GRPC_CONTROL_URL` is set
- falls back to the WebSocket baseline when the opt-in gRPC control carrier is unavailable, while preserving auth failures instead of looping through fallback
- opt-in tonic gRPC data attachment after control authentication when `BUD_GRPC_DATA_URL` is set
- handshake and challenge-response auth
- bounds WebSocket and optional gRPC control setup to 30 seconds, the complete
  network authentication exchange to 20 seconds, and optional gRPC data setup
  to 10 seconds; stage timing logs distinguish setup from authentication
- expires silent attempts without invalidating identity; retries/falls back
  through existing policy. Healthy authenticated sessions have no startup timer
- aborts owned gRPC setup writers on error or cancellation, even with retained
  sender clones; persists enrollment credentials after the network deadline
- live reconnect report emission after handshake. There is no local journal (`journal.rs` was removed; nothing ever wrote one), so the report carries empty operation, stream and terminal-session lists. The service replies with `reconciliation_decision`, which the daemon logs
- heartbeat scheduling
- routing inbound server frames to the run or terminal subsystems; terminal frames are **spawned per request** (`task::spawn_local`), never awaited inline in the dispatch loop, so long `await: "command"` sends cannot block heartbeats/credits (review finding D-H1); per-session ordering lives inside the terminal manager
- transport shutdown cleanup that clears run/terminal senders, aborts stale
  WebSocket writer tasks, and cancels proxy/file stream work before reconnect
- routing Phase 4 `proxy_open` requests and same-stream request body data to
  the localhost proxy adapter
- routing Phase 5 `proxy_ws_open` / `proxy_ws_message` / `proxy_ws_close` / `proxy_ws_error` requests to the localhost WebSocket proxy adapter
- routing Phase 4.4 `file_open` requests to the workspace file adapter
- routing Phase 7 `file_resolve` requests to the workspace file adapter for metadata-only absolute POSIX preflight
- skips the fresh terminal-session cwd query for `file_open` frames that already carry a message-time `host_cwd` resolution hint
- resolved base-dir/local defaults for identity, installation id, terminal state, legacy run cwd, and file workspace root
- routing WebSocket-received `stream_data`, `stream_credit`, `stream_reset`,
  and `stream_close` frames to the file/proxy/local-LLM managers where supported
- routing `local_llm_open` requests to the Bud-local ds4 forwarding adapter when
  `BUD_LOCAL_LLM_DS4_URL` is configured and the startup probe is healthy
- capability advertisement in the `hello` frame, now including behavior-oriented terminal fields plus localhost proxy/workspace file-read support when the active transport mode can carry generic stream frames; WebSocket-mode daemons additionally advertise `proxy.localhost_websocket`; proxy target-host capabilities advertise exact `localhost`, `127.0.0.1`, and `::1` with `localhost` as the default target host
- optional `capabilities.llm` advertisement for a healthy local ds4 server using
  logical server id `ds4`, Responses-only compatibility, and no raw local URL

**Key types**:

- `BudApp` - process-wide runtime owner
- `SessionMeta` - server-issued session bookkeeping
- `HelloTransportMode` - active hello/capability shape selector for WebSocket vs gRPC attempts
- `HandshakeError` - separates `AUTH_FAILED` reauth from transport/protocol failures

### `protocol.rs`

Bud <-> service frame definitions and protocol validation.

- defines `Envelope`, handshake frames, `RunFrame`, and all `terminal_*` inbound frames per the proto `0.3` terminal contract (docs/proto.md §6.7)
- `TerminalEnsureFrame` carries optional `resume_from_offset` for offset-exact output backfill
- `TerminalSendFrame` is the single-gesture surface `{ text?, submit?, key?, await? }`; `await` is a typed enum (`command` | `settled`), and the retired `wait_for`/`timeout_ms`/plural-`keys` vocabulary no longer deserializes
- `TerminalObserveFrame` keeps `view: screen|delta|history` plus optional `lines`; wait vocabulary removed
- `TerminalInputFrame` is raw base64 keyboard bytes plus optional `input_seq` (predictive-echo sequencing, §6.8.3; BudEnvelope typed field 4 — field 3 stays reserved for the retired 0.2 `await_ready`)
- owns the outbound 0.3 frame builders used by the terminal runtime: `terminal_output_frame` (offset-addressed, no `seq`), `terminal_event_frame` (§6.7.3 vocabulary), `terminal_status_frame` (stem-backed info), `terminal_send_result_frame` (`dispatched`/`outcome`/`error`), `terminal_observe_result_frame` (grid-backed `TerminalObservation`), and `terminal_grid_frame` (§6.8.2 grid-sync deltas); parses `terminal_grid_watch` (§6.8.1)
- `FileOpenFrame` accepts an optional `resolution_hint` so service-created file sessions can prefer message-time cwd without a click-time terminal query
- `FileResolveFrame` carries metadata-only absolute POSIX file preflight requests before service-side file-session creation
- `ProxyWebSocketOpenFrame`, `ProxyWebSocketMessageFrame`, `ProxyWebSocketCloseFrame`, and `ProxyWebSocketErrorFrame` carry the Phase 5 message-oriented WebSocket proxy contract
- `ProxyOpenFrame` carries optional `request_body_bytes` for bounded
  service-to-daemon HTTP proxy uploads
- `LocalLlmOpenFrame` carries logical Bud-local LLM open requests for
  `local_llm_http` streams; the active ds4 path is limited to
  `POST /v1/responses`
- HTTP proxy open results may include out-of-band `set_cookies` arrays emitted
  by the local target and filtered by the service before browser delivery
- keeps `PROTO_VERSION = "0.1"` and `TERMINAL_PROTO_VERSION = "0.3"`
- exposes `validate_inbound_envelope_proto(...)` so the app layer rejects mismatched inbound protocol versions before dispatch

### `proto_wire.rs`

Minimal protobuf wire codec for `BudEnvelope v1` compatibility frames.

- proto `0.3` terminal frames are carried as `frame_json` inside their typed payload messages; field-level protobuf encoding for terminal frames retired with the `0.2` contract
- `terminal_event` has no oneof slot in `bud.proto` and travels via the self-describing `legacy_json` payload (field 100); `terminal_ready` (slot 130) is retired
- keeps inbound decode tolerance for field-level terminal payloads a service encoder may still emit: retired 0.2 wait/readiness fields are skipped, new 0.3 fields decode at the next free numbers (`terminal_ensure.resume_from_offset = 3`, `terminal_send.await = 9`, `terminal_observe.await = 7` / `quiet_ms = 8` — the service DOES field-level-encode observes, so awaited-observe fields must exist here or they silently drop; regression `decodes_inbound_field_level_awaited_observe`); int32 fields (`terminal_observe.lines`) arrive as sign-extended 64-bit varints when negative (tail notation) — `decode_i32_varint` recovers the sign, regression `decodes_negative_observe_lines_from_sign_extended_varint`
- stamps `proto: "0.3"` when reconstructing terminal frames from field-level payloads
- encodes core stream lifecycle frames under typed payload tags with direct protobuf fields so WebSocket binary `BudEnvelope` can carry the file/proxy data plane
- maps the `local_llm_http` stream family in the protobuf/json stream-type
  vocabulary so local LLM bytes can use the same generic stream lifecycle frames
- maps Phase 5 `proxy_ws_*` frame types to typed protobuf payload tags with transitional `frame_json`
- keeps legacy `LegacyJsonPayload` encode/decode helpers for conformance fixtures
- decodes protobuf envelopes back to JSON text before handing off to existing frame handlers
- shares conformance fixture coverage with the service through `proto/fixtures/legacy-terminal-ensure.json`
- tolerates unknown protobuf fields while validating the envelope version and required compatibility payload

### `grpc_control.rs`

tonic/prost adapter for the Phase 2 daemon control client.

- includes generated `bud.v1` protobuf bindings from [../../proto/bud/v1/bud.proto](../../proto/bud/v1/bud.proto)
- opens `BudControl.Connect` bidirectional streams
- converts outbound JSON frames into generated `BudEnvelope` messages with `transport_kind = H2_GRPC`
- exposes a shared transport-kind-aware JSON-to-envelope helper used by the data client
- converts inbound generated `BudEnvelope` messages back to JSON text for the existing frame dispatcher
- keeps generated protobuf details out of terminal/run modules

### `grpc_data.rs`

tonic/prost adapter for the Phase 3 daemon data client.

- opens `BudData.Attach` bidirectional streams after gRPC control authentication
- converts outbound JSON frames into generated `BudEnvelope` messages with `transport_kind = H2_DATA`
- currently supports the terminal-output data stream while control, heartbeat, terminal requests, and request-scoped terminal results stay on the control stream
- negotiates `localhost_http_proxy`, `localhost_websocket_proxy`, `file_read`,
  and `local_llm_http` alongside `terminal_output` when the corresponding
  daemon capabilities are configured
- routes generic `stream_data`, `stream_credit`, and `stream_reset` frames into
  the localhost proxy and file managers where supported, rejecting unsupported
  stream families with typed `stream_reset`

### `proxy/` → [proxy/proxy.spec.md](./proxy/proxy.spec.md)

Daemon-side localhost HTTP and WebSocket proxy adapter.

- validates `proxy_open` requests against local loopback/method policy
- performs no-redirect `http://<loopback-host>:<port>` requests for
  `127.0.0.1`, `::1`, or exact `localhost`
- assembles bounded request bodies from same-stream `stream_data` before
  opening local mutation requests
- revalidates `localhost` resolution as loopback before opening a local request
- returns `proxy_open_result` accept/reject metadata on control
- returns local target `Set-Cookie` values as `proxy_open_result.set_cookies`
  for service-side endpoint-host filtering
- streams response bytes as generic `stream_data` frames over the active data-plane carrier
- waits for service `stream_credit` and stops on `stream_reset`
- cancels active HTTP and WebSocket proxy work when the active daemon transport
  disconnects
- dials local `ws://` loopback targets for `proxy_ws_open`
- bridges WebSocket text/binary messages with `proxy_ws_message`
- propagates WebSocket close/error state with `proxy_ws_close` and `proxy_ws_error`
- has focused local WebSocket echo coverage for `127.0.0.1`, text/binary
  forwarding, local close propagation, unsafe target rejection, `localhost`
  loopback resolution validation, and typed local connect failure reporting

### `files/` → [files/files.spec.md](./files/files.spec.md)

Daemon-side Phase 4.4 workspace file adapter.

- validates `file_open` and `file_resolve` requests against local root/path policy: roots `workspace` and `fs`, any regular file the daemon's user can read, never the daemon's own state directories
- uses the thread terminal pane cwd as the first relative-path candidate when service provides terminal context
- uses a server-provided message-time cwd resolution hint before terminal cwd, wherever that cwd is, and skips terminal cwd entirely for hinted requests
- rejects symlinks, non-regular files, files inside the daemon's state directories, and over-limit reads
- supports stat, full read, and single byte-range read modes
- computes and checks file content identity
- returns `file_open_result` and `file_resolve_result` accept/reject metadata on control, including accepted-open/resolve resolution metadata
- streams file bytes as generic `stream_data` frames over the active data-plane carrier
- waits for service `stream_credit` and stops on `stream_reset`
- cancels active file streams when the active daemon transport disconnects

### `local_llm.rs`

DeepSeek v4 family detection accepts versioned served ids (`deepseek-v4-flash-0731`): the canonical `deepseek-v4-flash` id is spoken platform-wide, the probe captures the ACTUAL served id, and the daemon rewrites the request `model` field at the edge before forwarding to the local server (`rewrite_model_field`; content-length is recomputed since it is not on the forwarded-header allowlist). `probe_ds4_url`/`ds4_served_model` are shared with `bud llm` verbs. The capability now advertises every served
model: the ds4 server entry is preserved unchanged when the family is
present, and a generic `local` server (provider `bud_local`, request mode
`openai_chat_completions`, path `/v1/chat/completions`) lists all models
with `validated` flags and probe-derived context windows
(`list_served_models`/`build_capability`). `BUD_LOCAL_LLM_URL` is the generic env key (`bud llm enable` writes it and removes the legacy ds4-named key; the ds4 var wins as family alias when present); the config URL parser accepts the documented `/v1` form and reduces any path to the origin (probe/enable delegate to the SAME parser — two-parser drift once silently discarded persisted config at startup); the open-frame policy
allows server ids `ds4`/`local` and both generation paths.

Daemon-side Bud-local LLM adapter for ds4.

- reads optional `BUD_LOCAL_LLM_DS4_URL` config and accepts only loopback
  `http://` origins without path, query, or fragment; `127.0.0.0` is rejected
  because it does not reach a normal loopback listener
- probes `GET /v1/models` with a short timeout before advertising
  `capabilities.llm`
- advertises logical server metadata only: `id: "ds4"`, provider `ds4`,
  compatibility `openai_responses`, request mode `ds4_openai_responses`, and
  generation path `/v1/responses`
- handles service `local_llm_open` frames by forwarding only
  `POST /v1/responses` to the configured loopback origin
- strips request headers to `accept` and `content-type`, returns only safe
  response headers, enforces bounded request/response bodies, and streams bytes
  through generic `stream_data` / `stream_credit` / `stream_reset` /
  `stream_close`
- enforces one active stream per daemon plus explicit idle and total-TTL guards
  (one-hour idle timeout and two-hour total TTL) so slow local inference can run
  while abandoned streams fail instead of hanging forever
- aborts active local LLM streams when the active daemon transport disconnects

### `transport.rs`

Daemon-side transport sender boundary.

- defines `TransportSender` and `TransportKind`
- wraps the active WebSocket writer or gRPC control frame sender
- optionally wraps a bounded gRPC data frame sender for data-plane-capable sessions
- sends protobuf envelope binary frames when the service negotiated `bud_envelope.websocket_binary`; active terminal/control binary frames use direct typed payload fields
- exposes `send_transport_frame(...)` and `send_transport_message(...)`
- lets terminal and legacy run modules emit daemon payloads without depending directly on raw WebSocket sender types
- routes `terminal_output` over the gRPC data channel when attached and falls back to the control channel if the data channel is unavailable
- routes generic `stream_data`, `stream_credit`, `stream_reset`, and `stream_close` over the WebSocket carrier when connected by WebSocket, or over the gRPC data channel when connected by gRPC with data attached
- has no QUIC implementation yet; future QUIC data adapters must reuse the same `BudEnvelope` stream lifecycle frames and keep WebSocket fallback behavior intact

### `util.rs`

Small shared helpers used across modules.

- HMAC proof generation
- ULID message ids and millisecond timestamps
- shell/path helpers
- tracing initialization

### `identity.rs`

Local device identity persistence.

- loads/stores `DeviceIdentity`
- keeps the stable sibling `installation-id` file separate from the secret-bearing identity file
- clears invalid identity state when the backend rejects stored credentials
- writes private files with `0600` permissions
- validates stored service origin before run/claim (HTTP/WS and HTTPS/WSS equivalents accepted); mismatch preserves credentials and requires a separate base. Local development only: the same loopback host (`localhost`, `127.0.0.1`, `::1`) and explicit port is one service with or without TLS, so a dev claim works under both `pnpm dev` and `pnpm dev:https`; deployed hosts and default ports are never relaxed

### `claim.rs`

Browser-mediated device-claim bootstrap.

- starts and polls `/api/device-auth/*`
- includes `BUD_CLAIM_ID` / `--claim-id` during bootstrap when present so authenticated install commands can redeem without QR approval
- renders human-readable terminal instructions
- prints a terminal QR code for headless setups
- derives the HTTP base URL from the configured WebSocket origin
- reports `version::release_version()` (the release tag / git describe), not
  the crate version, so the service's `bud.version` matches `bud --version`

### `version.rs`

Build metadata helpers for release artifacts.

- formats the `bud --version` output
- exposes the release version, build commit, target triple, and Cargo profile
  from compile-time environment values emitted by `build.rs`
- `release_version()` is the daemon's single version identity: `bud upgrade`,
  `bud --version`, the `hello` frame (`app.rs`), and the device-claim request
  (`claim.rs`) all use it. `CARGO_PKG_VERSION` (`0.1.0`, never bumped) only
  feeds the `v<crate>-dev` fallback
- `is_release_build()` — true only when the release pipeline baked
  `BUD_BUILD_VERSION`; gates the `bud upgrade` dev-build guard and the
  `bud status` update nag
- dev builds self-describe precisely: `build.rs` bakes
  `git describe --tags --long --always --dirty` as `BUD_BUILD_DESCRIBE`
  (e.g. `v0.1.9-0-g1845b9b-dirty`); outside a git checkout the fallback is
  `v<crate>-dev` — both unmistakably non-release
- detects `--version` / `-V` only before the `--` argument separator so release artifacts
  are inspectable without running service setup or tracing

### `run.rs`

Legacy queued command executor retained as reference functionality.

- preserves the old one-shot `run` frame path
- owns shell spawn, stdout/stderr chunking, and `run_finished`
- remains intentionally isolated from the terminal runtime so future non-terminal capabilities still have a reference path

### `terminal/` → [terminal/terminal.spec.md](./terminal/terminal.spec.md)

Terminal runtime rebuilt on `stem` (Phase 2 cutover). Implements the proto
`0.3` terminal contract end to end:

- `terminal/mod.rs` — module composition; re-exports `TerminalConfig` / `TerminalManager`
- `terminal/manager.rs` — session lifecycle over `stem::registry` (holders re-exec `bud term-hold`; base dir `<terminal-base-dir>/term`, 0700) and all `terminal_*` handlers: ensure with `resume_from_offset` backfill, single-gesture send with `await: command|settled|auto` outcomes (auto = daemon-resolved; input into an open program gated on painted+quiet readiness, `interactive_started` held until ready) and the sentinel exit-code fallback (design D6c), grid-backed observe (`screen`/`delta`/`history`), raw input, resize (width shrinks deferred while a readline line is pending at an idle shell prompt — readline-vs-reflow garble fix), close, and grid-watch (§6.8: per-entry event-driven emit task — pump-notified via `SessionShared.grid_dirty`, ~8 ms coalescing, ~16 ms min inter-frame gap, ~100 ms idle poll — draining `Session::take_grid_frame` into `terminal_grid` frames stamped with `predict_ok` (cached-termios interactive-prompt gate, §6.8.3 — forced frame on gate flips) and `applied_input_seq`; immediate full on enable, dies with the entry; per-frame provenance logs — `watch_start`/`rearm`/`gate_flip`/`damage` — with warn-level anchor forensics on outsized scrollback pushes); per-session mutex serializes gestures while awaits resolve off-lock (review finding D-H1). Lost sessions (agent-architecture phase 1b): `handle_ensure` spawns only for `mode: "start"` and otherwise answers a session with no holder with `terminal_status` `lost`; `report_if_lost` sends that status (with `info.reason` from `Registry::lost_reason`) from every handler that finds no holder (send, observe, input, resize, grid-watch enable) and from the pump wrapper when an attached holder vanishes without a child exit (`run_pump` now returns that fact instead of announcing `closed`); `live_session_ids()` feeds `reconnect_report.terminal_sessions`; a `start` that replaces an earlier holder passes `StartOptions { min_offset: resume_from_offset, notice }`, where `restart_notice` is the "[bud] Shell restarted" line preceded by sequences that leave the alternate screen and reset modes
- `terminal/grid.rs` — `stem::GridFrame` → `terminal_grid` payload serialization (run encoding: `t`/`fg`/`bg`/`a`, defaults omitted; palette index number or `[r,g,b]`)
- `terminal/session_task.rs` — event pump mapping `stem::Event`s onto `terminal_output` (≤16 KiB offset-addressed chunks, no `seq`), `terminal_event` (§6.7.3 vocabulary with daemon-minted `cmd_<ULID>` ids and measured `duration_ms`), and `terminal_status` frames; feeds the broadcast channel awaits correlate against
- `terminal/repl_registry.rs` — conservative REPL prompt registry (product policy) injected into stem's `ModeMachine`
- `terminal/shims.rs` — shell-integration shims (design D6b): zsh `ZDOTDIR`, bash `--rcfile`, fish/other passthrough, `BUD_NO_SHELL_INTEGRATION=1` opt-out

The former tmux adapter, `TerminalBackend` trait, capture/delta heuristics,
readiness detectors, and fake backend were deleted with the `0.2` contract.

## Architecture

```text
main.rs
  |
  v
lib.rs::run(...)
  |
  v
app.rs::BudApp
  |
  +--> identity.rs / claim.rs
  |
  +--> run.rs
  |
  +--> proxy/
  |
  +--> files/
  |
  +--> local_llm.rs
  |
  +--> terminal/mod.rs
         |
         +--> terminal/manager.rs
         +--> terminal/session_task.rs
         +--> terminal/repl_registry.rs
         +--> terminal/shims.rs
         |
         v
       stem (workspace member crate: registry -> `bud term-hold` holders,
             Session events, emulator, key encoding)
```

## Terminal Runtime Responsibilities

- maintain per-session stem attachments (holder ensure, attach/replay,
  event pump, detection window) and interpret inbound `terminal_*` frames
- translate stem facts (OSC 133 lifecycle, modes, settling, output offsets)
  onto the proto `0.3` wire vocabulary — no readiness/confidence guessing
- own product policy layered above stem: REPL prompt registry, shell
  integration shims, sentinel exit-code fallback, history caps, grid-diff
  delta baselines

## Tests

High-value local tests now live next to the extracted abstractions:

- `config.rs`
  - effective base-dir/local/cwd path derivation and explicit override precedence
- `version.rs`
  - version output includes build metadata and version flags are detected
- `app.rs`
  - WebSocket session shutdown does not wait for stale cloned transport senders
  - silent WebSocket upgrade/TLS/auth, ping noise and gRPC setup/auth deadlines
  - automatic same-identity retry, reconciliation and healthy idle lifetime
  - pending-attempt cancellation, writer abort, enrollment persistence and
    explicit auth-rejection classification
  - gRPC transport timeout falls back to authenticated WebSocket; optional data
    timeout returns without waiting for writer channel drain
- `protocol.rs`
  - inbound protocol validation (0.3 terminal frames; 0.2 refused)
  - deserialization coverage for every inbound 0.3 terminal frame (resume offset, await modes, retired-vocabulary rejection)
  - shape tests for every outbound 0.3 builder (output/event/status/send-result/observe-result, retired-field absence)
- `proto_wire.rs`
  - protobuf compatibility envelope fixture encode/decode
  - terminal frames round-trip as `frame_json` under typed payload slots; `terminal_event` via `legacy_json`
  - inbound field-level decode tolerance (`terminal_send.await`, `terminal_ensure.resume_from_offset`, `terminal_observe.lines`)
- `doctor.rs`
  - production TLS skip/probe behavior and command/path quoting helpers
  - terminal-registry check paths (create-with-0700, mode-drift warning, non-directory rejection) and the 0700 mode rule
  - holder-smoke skip when terminal support is disabled
  - supervision-directive parsing (launchd `AbandonProcessGroup`, systemd `KillMode`) and bud-named service-file discovery
- `proxy/mod.rs`
  - localhost proxy-open policy validation
  - transport-disconnect cleanup resets waiting HTTP proxy streams and closes active WebSocket proxy sessions
- `files/mod.rs`
  - workspace file-open policy and range selection
  - transport-disconnect cleanup resets waiting file streams
- `local_llm.rs`
  - loopback-only ds4 origin normalization
  - local LLM open-frame method/path/server policy
  - request-header allowlist behavior
  - request-body byte cap, idle timeout, response-credit idle timeout, and
    single-stream concurrency behavior
- `transport.rs`
  - gRPC data-channel terminal-output routing and control fallback
- `terminal/manager.rs`
  - grid-diff delta semantics, session env defaults/overrides, sentinel trailer shape
- `terminal/session_task.rs`
  - output chunking with preserved offsets, command ULID/duration minting, finish-without-start omission, child-exit → closed status, event vocabulary mapping
- `terminal/repl_registry.rs`
  - REPL prompt matches and conservative non-matches
- `terminal/shims.rs`
  - zsh/bash shim file generation; fish/unknown passthrough
- `tests/term_hold.rs` (integration, single-binary re-exec: daemonized `bud term-hold` spawn/reuse/kill through `stem::registry`)
- `tests/terminal_stem.rs` (integration, real `bud term-hold` holders). Each test's temp directory is a `TestDir`, whose drop stops every holder started under it (SIGTERM, then SIGKILL after 3 s; a pid is signalled only if its command line names the session directory), so a run leaves no holder or shell behind whether tests pass or fail
  - lost sessions: a killed holder is reported `lost`, attach spawns nothing, `start` replaces it with the notice first at the old offset and the earlier output replayed; a started holder never reuses offsets the service has stored
  - ensure→ready status, sentinel exit codes 0/1 on `/bin/sh`, observe/resize, close-kills-holder, offset-exact reattach without duplicates or gaps, two-session non-blocking concurrency (D-H1), zsh/bash shim OSC 133 marker flows
- `tests/doctor.rs` (integration, real binary via `CARGO_BIN_EXE_bud`)
  - `bud doctor --format json` on a fresh base dir reports `terminal_registry`, `holder_smoke` (real `bud term-hold` spawn/probe/kill), and `supervision_directives` ok; registry created at `<base>/term` with mode 0700

## Dependencies

External crates (from `Cargo.toml`):

| Crate | Purpose |
|-------|---------|
| `stem` (workspace member) | Native terminal session manager: holder registry/spawn, `Session` attach/events, emulator, key encoding |
| `tokio` | Async runtime with process, fs, sync features |
| `tokio-tungstenite` | WebSocket client, configured with native Rustls roots so local mkcert CAs trusted by the OS work for HTTPS parity dev |
| `tonic` / `tonic-prost` / `prost` | gRPC control/data clients and generated protobuf message support |
| `tokio-stream` | Adapts control/data stream outbound channels for tonic |
| `clap` | CLI argument parsing |
| `serde` / `serde_json` | JSON serialization |
| `nix` | Unix utilities for the legacy run executor |
| `anyhow` | Error handling |
| `base64` | Data encoding for frames |
| `hmac` / `sha2` | Authentication |
| `reqwest` | Device-auth bootstrap HTTP client, no-redirect localhost proxy/local LLM requests, ds4 model probes, and bounded `bud doctor` production TLS trust checks; configured with native Rustls roots so local mkcert CAs trusted by the OS work for HTTPS parity dev |
| `qrcodegen` | Terminal QR rendering |
| `tracing` / `tracing-subscriber` | Logging |
| `ulid` | Message ID generation |
| `chrono` | Timestamp formatting |
| `shellexpand` | Path tilde expansion |

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- stem API gaps worked around in the terminal runtime (tracked for a stem follow-up): `Session` exposes neither `integration()` nor ring stats (the manager opens an extra `HolderClient` for `stat`), and `mark_no_integration()` / `mark_sentinel_integration()` swallow their resulting ModeChange (the daemon re-emits `mode_changed` itself).
- The legacy queued `run` path is intentionally retained as reference functionality, not as the primary runtime model, so ownership is deliberately light until a future capability expansion needs it.
- Device-auth bootstrap still depends on outbound HTTPS from the daemon; there is no offline/local fallback beyond presenting the claim URL and QR code.

---

*Referenced by: [bud.spec.md](../bud.spec.md)*

## Bud-owned browser control

`browser/` ([spec](./browser/browser.spec.md)) owns managed Chromium lifetime and
serial CDP operations. `app.rs` probes it once, advertises `capabilities.browser`,
binds hello-ack device sessions, and spawns browser operations outside the control
receive loop for both WS and gRPC. Disconnect fences work without closing browsers.
`main.rs` handles SIGINT/SIGTERM by awaiting browser manager shutdown (see
[Shared browser shutdown](#shared-browser-shutdown-phase-3k)) before dropping
runtime tasks and owned children; `doctor.rs` reports the optional runtime and `BUD_BROWSER_EXECUTABLE` setup guidance.
`proto_wire.rs` maps browser command/result to envelope tags 190/191.

## Shared browser shutdown (Phase 3k)

`app.rs` configures the browser manager with persistent Bud base and service
identity. The outer run/signal boundary awaits manager shutdown before dropping
its LocalSet; a second signal during that cleanup does not cancel it. Identity clearing also drains the owned browser. Detached terminal holders
remain independent. See [browser runtime](./browser/browser.spec.md).

Shutdown has a 30-second monotonic process deadline. REPL draining, page locking
and public checkpoints share five seconds; root locking gets at most five more.
Process ownership is retained independently of page/root locks so skipped or
failed preparation cannot prevent termination. CDP close gets two seconds,
acknowledged close one second to flush, then owned-child SIGTERM/SIGKILL and exit
confirmation use the remaining bounded budget. No whole-cleanup timeout drops
the termination future. Admission remains fenced while late work drains.
Identity re-claim installs a fresh manager with the same runtime configuration
after confirmed cleanup; old task clones remain fenced. The outer run loop keeps
the app alive through shutdown and closes its current manager, including one
replaced during re-claim.
See [Phase 7](../../plan/daemon-readiness/phase-7-browser-safe-upgrade-and-restart.md).

Browser REPL Phase 1 adds an exec-specific 512 KiB encoded command envelope in
`app.rs`, accommodating JSON escaping of the manager's 64 KiB decoded source
limit. Other browser commands retain their 24 KiB boundary. The envelope
regression covers worst-case escaping and rejection of oversized other commands.

## Web view listener availability

`app.rs` advertises `listeners` and dispatches `listener_watch` to the [proxy manager](proxy/proxy.spec.md). `proto_wire.rs` maps control payloads 187 and 188 on both carriers. Transport cleanup cancels the watch.

## Terminal CLI

- `content_workspace.rs` builds independent private drafts, verifies pinned manifest hashes and modes, and saves the base, lock and unresolved request beside the working tree. It uses `rustix` for descriptor-relative walks without following links. Local snapshots must match on two scans.
- `content_client.rs` reads pinned pages, waits up to 15 seconds for mirror readiness, records the request ID before acknowledging dispatch and carries the original context through publication.
- `cli_content.rs` implements `bud content read|checkout|status|diff|publish|edit`, uses `similar` for bounded unified diffs and runs child argv in the checkout with output on stderr. It validates [content reads and publications](../../docs/proto.md#bud-content-operations) for terminal IPC. Only publication accepts a 3 MiB frame, bounded to 1 MiB of decoded replacement bytes. `cli.rs` sends the request ID before dispatch and preserves stale-parent errors.
- `cli_contacts.rs` validates search, detail, revision and history requests, bounded JSON stdin and output for humans and pipelines.
- `cli_browser.rs` validates `browser handoff --reason`, implements `browser exec`, reads a bounded file or stdin and handles JSON, partial failures and terminal-safe display. `browser_cli.rs` still manages the add-on.
- `cli_web_view.rs` defines list, open, close and disable, validates literal HTTP loopback targets and renders results and errors.
- `cli.rs` implements context, receipt and web view clients, bounded Unix listener and process identity checks. It manages `term/.cli/v1.sock` and the per-installation executable link.
- `config.rs`, `main.rs` and `lib.rs` parse and run the commands without starting daemon services. `app.rs` owns listener lifetime and advertises availability.
- [Terminal manager](terminal/terminal.spec.md#terminal-cli) owns attachment checks and pending requests. `proto_wire.rs` maps [control fields 192–195](../../docs/proto.md#terminal-cli-v13).

## Repository mirror

`lib.rs` registers `mirror.rs`. `app.rs` advertises the capability, dispatches
complete sets and cancels obsolete work. `mirror.rs` verifies ticketed pulls,
hard-links objects by digest and mode, publishes sealed commit trees with
an atomic current link, probes declared commands in the login shell, reports
readiness and removes released trees. A marker distinguishes managed Bud
directories. Tests cover confinement, integrity, cleanup and prerequisites.

## Location, Places and Health CLI

`cli_data.rs` defines all three clap command groups and validates their flags,
JSON stdin and socket arguments. `cli.rs` shares the personal-data output
format and error handling with `cli_contacts.rs`. `app.rs` advertises the
complete [v13 operation set](../../docs/proto.md#terminal-cli-v13).

## CLI permissions

`cli_app.rs` validates the two proposal commands and routes explicit
installation setup and reads through the embedded Node helper. Only public
proposal fields enter the socket. `config.rs` and `lib.rs` expose the
commands. The app client never retries under the live Bud identity.

## CLI integrations

`cli_integrations.rs` supplies typed search and read commands, staged
Google commands with bounded file or stdin input, result binding and
terminal-safe display. `cli.rs` checks the operation at the socket.
The manager grants a 65-second deadline for these commands. CLI v13
requires service migration 0104 and a matching daemon restart.

## Automation management

`config.rs` and `lib.rs` route `bud automation` to `cli.rs`.
`cli_integrations.rs` implements eight named commands with a shared
60 KiB JSON reader and operation-bound output. `app.rs` advertises
the full [v13 operation set](../../docs/proto.md#terminal-cli-v13).
Only payload-free pending acknowledgements for the two automation
reviews may cross execution generation changes.

## Delegation

`config.rs`, `lib.rs` and `cli.rs` route `bud thread` to the JSON command
parser and renderer in `cli_integrations.rs`. The five [operations](../../docs/proto.md#delegation-commands)
use five-second deadlines. A pending wait reports successful registration.
It has no target content and does not park for user input.
