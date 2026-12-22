# bud

Rust device daemon that runs on user machines and connects to the Bud service via WebSocket or the Phase 2 opt-in gRPC control stream. It bootstraps device auth, maintains the on-device runtime for cloud-hosted agents, and provides native persistent terminals through the `stem` workspace crate (detached holder processes, VT emulation, OSC 133 semantic events) speaking the proto `0.3` terminal contract.

## Purpose

The Bud daemon:

1. bootstraps auth through a browser claim flow, with a dev-only token bypass for local automation
2. maintains a persistent WebSocket connection, or attempts an opt-in tonic gRPC control stream before falling back to WebSocket on non-auth transport failures, with automatic reconnect and heartbeats
3. executes the retained legacy queued `run` path for one-shot command work
4. manages thread-scoped interactive terminal sessions on `stem` holders that survive daemon restarts, with offset-exact output resume
5. sends a `reconnect_report` after reconnect so the service can reconcile operation/stream outcomes (the lists are empty: the daemon keeps no journal)
6. reports typed terminal facts — OSC 133 command lifecycle with real exit codes, mode/integration transitions, damage-quiet settling — instead of readiness-confidence guesses
7. tears down transport-bound proxy/file work on disconnect so stale stream tasks cannot block reconnect
8. optionally advertises and forwards a configured loopback ds4 server through
   the authenticated data plane using logical `local_llm_http` streams
9. exposes `bud doctor` diagnostics for installer and human preflight checks

## Files

### `README.md`

Contributor-facing usage guide for the daemon.

### `.env.example`

Shell-export template for local daemon development.

### `.env.https.example`

Optional shell-export template for routing the daemon through the local
mkcert+Caddy HTTPS parity profile at
`wss://localhost:3443/ws`.

### `Cargo.toml`

Rust package manifest for the daemon crate and its runtime dependencies. Also the
**Cargo workspace root** (members: `stem/`) since the Phase-1 `stem` work; the `bud`
package depends on `stem` and forwards the hidden `bud term-hold` argv to
`stem::holder::main` before clap/tokio initialize (single-binary holder plan).

### `stem/` (workspace member crate)

Bud's native terminal session manager — the tmux replacement (persistent PTY
sessions via detached holder processes, VT emulation, OSC 133 semantic events).
See [stem/stem.spec.md](./stem/stem.spec.md); wired into the daemon runtime by
the Phase-2 cutover (`plan/native-terminal-session-manager/`), which deleted
the tmux backend and the proto `0.2` readiness vocabulary.

### `build.rs`

Cargo build script for generated protobuf bindings and release metadata.

- compiles `../proto/bud/v1/bud.proto` through `tonic-prost-build`
- embeds the prepared browser helper and vendored dependencies; the explicit
  source/watch list includes the isolated `repl-worker.mjs`
  entrypoint alongside the engine and serializers. `browser prepare` enables the
  add-on; subsequent daemon starts automatically reconcile this exact embedded
  bundle before readiness. No startup Node/Chrome downloads or profile changes;
  failures leave browser unavailable while daemon startup continues
- emits build commit, target triple, and Cargo profile into the compiled binary
  from CI-provided `BUD_BUILD_*` environment variables or local build
  fallbacks

## Subfolders

### `browser-helper/` → [browser-helper.spec.md](./browser-helper/browser-helper.spec.md)

Private Node 22+/Playwright semantic snapshot and locator runtime for managed
Chrome. Install its locked dependencies before enabling the browser.


### `src/` -> [src.spec.md](./src/src.spec.md)

Modular daemon implementation split across:

- `main.rs` for the thin entrypoint
- `lib.rs` for crate wiring
- `app.rs` for top-level runtime orchestration
- `config.rs`, `doctor.rs`, `protocol.rs`, `util.rs` for shared types/helpers and local diagnostics
- `identity.rs` and `claim.rs` for device-auth bootstrap and persistence
- `version.rs` for `bud --version` build metadata
- `run.rs` for the retained reference run path
- `proto_wire.rs` for protobuf `BudEnvelope` typed-payload compatibility encode/decode
- `grpc_control.rs` for tonic/prost `BudControl.Connect` client bindings and envelope conversion
- `transport.rs` for the daemon-side transport sender boundary that wraps WebSocket writes or gRPC control-stream frame writes
- `local_llm.rs` for optional Bud-local ds4 probing, capability
  advertisement, loopback-only `/v1/responses` forwarding, and bounded
  idle/TTL/concurrency stream guards
- `terminal/mod.rs` for terminal runtime composition
- `terminal/manager.rs` for stem-backed session lifecycle and the `terminal_*` handlers
- `terminal/session_task.rs` for the stem-event → proto 0.3 frame pump
- `terminal/repl_registry.rs` and `terminal/shims.rs` for REPL prompt policy and shell-integration shims

### `tests/` → [tests.spec.md](./tests/tests.spec.md)

Executable-level diagnostics, terminal persistence and isolated instance/lifecycle tests.

### `target/` (git-ignored)

Cargo build artifacts. Not tracked in version control.

## Architecture

```text
                     BudApp
                        |
        +---------------+---------------+
        |                               |
   identity / claim                 run executor
        |
        +-------------------+
                            |
                      terminal runtime
                            |
              stem (holder registry + Session)
                            |
              detached `bud term-hold` holders
```

Key boundary decisions:

- `app.rs` owns connection lifecycle and frame dispatch for both WebSocket and opt-in gRPC control.
- Startup is bounded: transport setup 30 seconds, network authentication 20
  seconds, optional gRPC data attachment setup 10 seconds. Silent peers trigger
  existing retry/fallback without deleting device identity. Setup writers are
  cancellation-owned; credential persistence occurs after the network exchange.
  Healthy sessions are not subject to startup deadlines. See
  [recovery scope](../plan/clean-close-reconnect/phase-4-connection-and-authentication-deadlines.md)
  for remaining physical resume validation and established-liveness follow-up.
- `app.rs` owns transport shutdown cleanup, including aborting the WebSocket writer task and canceling proxy/file stream work before reconnect.
- `app.rs` also cancels local LLM stream work on disconnect and advertises
  `capabilities.llm` only when the configured ds4 probe is healthy.
- `proto_wire.rs` owns the compatibility envelope carrier codec used by both WebSocket binary frames and the tonic gRPC adapter.
- `grpc_control.rs` owns generated tonic/prost bindings and converts generated `BudEnvelope` messages to/from JSON-frame text for the existing handlers.
- `transport.rs` owns the transport-neutral sender seam; it carries JSON payloads directly for legacy peers, wraps them in typed-payload protobuf `BudEnvelope` binary frames after WebSocket capability negotiation, or forwards JSON payloads to the gRPC control writer.
- `app.rs` sends a live `reconnect_report` after handshake and logs `reconciliation_decision` replies. The unwritten `journal.rs` foundation was removed; the report's lists are empty.
- `terminal/manager.rs` owns session lifecycle and request handling directly on `stem`'s native API (design D10: no backend trait); `terminal/session_task.rs` owns the fact-to-wire mapping.
- Terminal frame handlers are spawned per request in `app.rs`, never awaited inline, with per-session serialization inside the manager (review finding D-H1).
- `run.rs` stays isolated as legacy/reference functionality rather than shaping the main terminal runtime.

## Terminal Session Lifecycle (proto 0.3)

```text
terminal_ensure  -> attach to the session's holder with resume_from_offset
                    backfill and send ready status; spawn one only with
                    mode "start"; with no holder and no "start", reply
                    status "lost" and spawn nothing
terminal_input   -> raw keyboard bytes written verbatim to the PTY
terminal_send    -> single gesture ({text, submit} or one semantic key) with
                    optional awaited outcome: "command" (command_finished with
                    real exit code; sentinel fallback without shell integration)
                    or "settled" (damage-quiet event)
terminal_observe -> explicit grid-backed screen/delta/history observation
terminal_resize  -> stem resize plus status with new geometry
terminal_close   -> holder kill and closed status
```

Lost sessions (`plan/bud-agent-architecture/phase-1b-lost-terminals.md`,
capability `terminal_session_report`): holders do not outlive a machine
restart. `reconnect_report.terminal_sessions` lists the sessions whose holder
answers. Any frame addressed to a session with no holder is answered with
`terminal_status` `lost` and `info.reason` (`machine_restarted` when the
machine booted after the holder started, else `holder_gone`), and so is an
attached holder that vanishes without its child exiting. A `start` that
replaces an earlier holder has the new one write a "[bud] Shell restarted"
line (after leaving any alternate screen and resetting modes) before the shell
starts, and the ring continues from the old offsets, or from
`resume_from_offset` if the ring is gone.

## Output Streaming

1. each holder keeps a capped file-backed ring of raw PTY output with absolute byte offsets
2. the daemon's per-session pump forwards live and backfilled bytes as offset-addressed `terminal_output` frames (≤16 KiB chunks, no `seq`)
3. `terminal_ensure.resume_from_offset` makes resume offset-exact across daemon restarts; ring truncation surfaces as an `output_gap` event

## Terminal Facts (replaces readiness)

The daemon reports facts, not confidence scores: `terminal_event` carries `prompt_ready`, `command_started` / `command_finished` (daemon-minted `cmd_<ULID>` ids, exit codes, durations, output byte ranges), `mode_changed` (`shell`/`tui`/`repl`/`unknown` × `osc133`/`sentinel`/`none`), `settled`, `output_gap`, and `child_exited`. Shell integration comes from injected zsh/bash shims (fish is native); sessions without markers degrade to `integration: none`, where `terminal.run`-style sends use the sentinel exit-code trailer.

## Usage

### First-Time Device Claim

```bash
cargo run -- --terminal-enabled
```

On first run without a stored device secret, the daemon:

1. generates or loads a stable `installation_id`
2. calls `/api/device-auth/start`
3. prints a claim URL plus terminal QR code
4. polls `/api/device-auth/poll` until approval
5. persists `bud_id` and `device_secret` to the configured identity path

### Dev Token Bypass

```bash
cargo run -- --token <enrollment-token> --terminal-enabled
```

The token path is for local automation only and must match the service `DEV_BUD_TOKEN_BYPASS`; production onboarding uses the browser-mediated claim flow.

### Subsequent Connections

```bash
cargo run -- --terminal-enabled
```

The daemon loads the stored identity plus sibling `installation-id`, sends `hello`, answers the HMAC challenge, and resumes the normal runtime loop.

### Local Diagnostics

```bash
cargo run -- doctor
cargo run -- --terminal-enabled doctor --format json
```

`bud doctor` checks the effective base directory, identity file permissions, service URL derivation, production TLS trust when applicable, shell path, terminal artifact directory, and user-service manager availability. It also verifies the stem terminal registry (`<terminal base dir>/term`, mode 700), runs a real holder spawn/probe/kill smoke through `bud term-hold` when terminal support is enabled, and warns when an installed launchd plist / systemd user unit is missing the holder-survival supervision directives (`AbandonProcessGroup=true` / `KillMode=process`, per `spikes/holder-survival/findings.md`). `bud doctor --cleanup-tmux` is a one-shot best-effort cleanup of legacy tmux-era `s_*` sessions (silent no-op without a tmux binary).

## CLI Options

| Option | Env Variable | Default | Description |
|--------|--------------|---------|-------------|
| `--server` | `BUD_SERVER_URL` | `wss://localhost:8443/ws` | Service endpoint used for WebSocket control and device-claim HTTP origin derivation |
| `--grpc-control-url` | `BUD_GRPC_CONTROL_URL` | - | Optional tonic gRPC control endpoint such as `http://127.0.0.1:50051`; non-auth connection failures fall back to the WebSocket baseline |
| `--token` | `BUD_ENROLLMENT_TOKEN` | - | Dev-only token-bypass credential for local automation |
| `--claim-id` | `BUD_CLAIM_ID` | - | Service-generated install claim identifier for authenticated one-command setup |
| `--name` | `BUD_DEVICE_NAME` | `bud-dev` | Device name |
| `--base-dir` | `BUD_BASE_DIR` | `~/.bud` or launch-dir `.bud` in local mode | Root for daemon identity, installation id, terminal logs, and future state |
| `--local` | `BUD_LOCAL` | `false` | Derive default base dir and cwd from the launch directory for development/workspace-local Buds |
| `--cwd` | `BUD_DEFAULT_CWD` | `$HOME` or launch directory in local mode | Default working directory for run, terminal, and file workspace behavior |
| `--identity-file` | `BUD_IDENTITY_FILE` | `<base-dir>/identity.json` | Advanced identity storage override |
| `--terminal-base-dir` | `BUD_TERMINAL_BASE_DIR` | `<base-dir>` | Advanced terminal log/session artifact override |
| `--terminal-enabled` | `BUD_TERMINAL_ENABLED` | `false` | Enable terminals |
| `--terminal-cols` | `BUD_TERMINAL_COLS` | `200` | Terminal width |
| `--terminal-rows` | `BUD_TERMINAL_ROWS` | `50` | Terminal height |
| `--local-llm-ds4-url` | `BUD_LOCAL_LLM_DS4_URL` | - | Optional loopback `http://` ds4 API origin, without `/v1`, used for Bud-local ds4 capability/proxying |
| `--local-llm-ds4-context-tokens` | `BUD_LOCAL_LLM_DS4_CONTEXT_TOKENS` | `100000` | Context-window metadata advertised for the configured local ds4 model |
| `--local-llm-ds4-max-output-tokens` | `BUD_LOCAL_LLM_DS4_MAX_OUTPUT_TOKENS` | `128000` | Max-output metadata advertised for the configured local ds4 model |
| `--debug` | `BUD_DEBUG` | `false` | Debug logging |

Subcommand:

| Command | Description |
|---------|-------------|
| `doctor` | Runs local preflight diagnostics; supports `--format text|json`, `--strict`, and one-shot `--cleanup-tmux` |

`bud --version` prints the daemon package version plus build commit, target
triple, and profile so installed release artifacts are inspectable.

Production defaults to `~/.bud`; development templates and
`source ../dev/daemon-env.sh http|https` select `~/.bud-dev`, preserving direct
Cargo execution. Independent claims, terminal roots and browser profiles are
required. Nondefault lifecycle names derive from the canonical base; runtime
locks reject duplicate/shared-state daemons. See [usage](./README.md#local-run-alongside-production).

The default local env template targets `ws://localhost:3000/ws`. The optional
HTTPS parity template targets `wss://localhost:3443/ws` through the repo-root
Caddy profile.

## Dependencies

### Runtime requirements

- `bash` or `sh` for shell execution (terminal sessions are native via `stem`; no external multiplexer)

### Build requirements

- Rust stable toolchain
- system trust store support for TLS
- `protoc` available on `PATH` for tonic/prost code generation

The daemon's Rustls-backed HTTP and WebSocket clients use native OS root
certificates, so the optional local HTTPS profile trusts mkcert certificates
after `mkcert -install`.

## Known Issues

<!-- SPEC:TODO -->
- The daemon still assumes the claim-flow HTTP origin can be derived from the configured `--server` URL; gRPC control users should point `BUD_SERVER_URL` at the service HTTP origin when not using WebSocket.
- The legacy queued `run` path remains by design with limited ownership; it is retained as reference functionality for future capability work rather than as a first-class runtime direction.
- Optional HTTP/2 gRPC still keeps a bounded `frame_json` compatibility bridge in the adapter, while WebSocket terminal/control and core stream lifecycle frames use typed protobuf fields. Future QUIC work must reuse the typed payload contract instead of copying the bridge.

---

*Parent spec: [../bud.spec.md](../bud.spec.md)*

## Managed browser capability (Phases 1–2)

The daemon can launch one owner-bound persistent Chrome with thread tab workspaces for ordinary
agent chats. Configure `BUD_BROWSER_EXECUTABLE` with the full executable path,
run `bud doctor`, then restart the daemon. The probe must succeed before browser
availability is advertised. Two concurrent thread sessions are supported; terminal
holders remain independent. Private handoff fences agent access while the owner
uses the web viewer; bounded screenshots travel over a separate media WebSocket,
and private input never enters the agent transcript. Losing the viewer or its
control lease leaves the browser paused until an explicit return of control.
Profile persistence and mobile viewer support remain later phases. See
[browser runtime](./src/browser/browser.spec.md),
[setup/validation](../plan/bud-owned-browser/phase-1-agent-browser.md), and
[private handoff](../plan/bud-owned-browser/phase-2-private-handoff.md).

Shared browser shutdown drains page work and confirms owned Chrome exit before
releasing the profile lock. Persistent native-store support is currently macOS-only;
probes/tests retain disposable profiles. See the browser runtime spec for privacy,
stop/reset and surviving-process recovery limits.

Upgrade/restart cleanup now uses a 30-second browser deadline, independently
accessible process ownership and best-effort bounded preparation. Generated
launchd/systemd stop budgets are 45 seconds; CLI waits allow 50 seconds.
Launchd replacement signals/waits before unloading even an old five-second job.
Unconfirmed daemon/profile exit blocks replacement; terminal process-group
preservation remains unchanged. See [Phase 7](../plan/daemon-readiness/phase-7-browser-safe-upgrade-and-restart.md).

## Machine identity and confirmed close

- The daemon is one **machine** to the service. Its id is `machine_id` in the identity file
  and on the wire (`hello`, `hello_proof`, `hello_ack`, `data_attach`, `reconnect_report`,
  the device-auth poll). An identity file that still says `bud_id` is read and rewritten on
  first load (`src/identity.rs`). The service must be on a version that accepts
  `machine_id` before this daemon is rolled out.
- `terminal_close` is confirmed: see `src/terminal/terminal.spec.md` and
  `stem/stem.spec.md` (`Registry::terminate`). `hello` advertises
  `terminal_close_confirmed`.
- The busy error code is `MACHINE_BUSY`.

## Web view listener availability

The [proxy watcher](src/proxy/proxy.spec.md) reports TCP availability on requested loopback endpoints through the authenticated control session. It makes no identity claim.

## Terminal commands

Run `bud context [--json]` in a connected terminal to see the machine name
and handle. JSON includes a request ID. Use `bud receipt REQUEST_ID [--json]`
to recover the state on that machine in that thread. Local help works offline.
Exit codes are 0 success, 1 output failure, 2 usage, 3 denial, 4 unavailable,
5 pending and 6 unknown outcome. Errors go to stderr. Check the status
and enable pipefail in pipelines. See [CLI v13](../docs/proto.md#terminal-cli-v13).

Use [`bud content`](../plan/skills-and-cli/phase-8c2-local-editing.md)
for the Bud's own files. `read` fetches published text. `checkout`
prints an absolute draft path under the installation's private
`term/.cli/` directory. From that checkout, `status` and `diff` work
offline. `publish -m SUMMARY` requires the same terminal in a live
human or agent turn. `edit -m SUMMARY -- PROGRAM [ARG…]` runs a local
program in a fresh draft and publishes changed files on success.
The daemon and CLI ship together with [v13](../docs/proto.md#bud-content-operations).

Use `bud contacts search`, `get` or `history` on an approved machine during
an active turn. Supply a JSON filter via `--file -` to keep it out of argv.
Pipe JSON to a local program to keep records out of retained terminal output.
See the [Contacts skill](../service/src/agent/skills/contacts/SKILL.md).

Use `bud web-view list --port 5173 --json` before starting a new app.
`bud web-view open 5173` reuses one live target. Supply a full loopback
HTTP URL for a specific host and page. `close` detaches. `disable SITE_ID`
requires an active turn and revokes guest links. The commands use the
default machine only. A missing HTTP carrier leaves the port unchecked.

In a live turn on the default machine, pipe JavaScript to
`bud browser exec --file - --json` or pass a UTF-8 file. An optional
`--summary` describes the intended action. Use
`await repl.emitImage(await tab.screenshot())` to attach a screenshot for
a vision-capable model. Error details go to stderr and exit 6 means effects
are uncertain. Inspect the receipt and browser before retrying.

For human help in that browser, run `bud browser handoff --reason "Please sign in" --json`.
Exit 5 reports PENDING on stderr. Stop the script. The owning turn resumes
separately after verified return of control. Check the page and terminal.

## Skill scripts

Daemons advertise repository mirror v1 and their absolute base directory.
They synchronize read-only Bud trees for active grants, report prerequisites
and remove released trees. A script runs only through a normal terminal.
See [wire contract](../docs/proto.md#bud-repository-mirror-v1) and
[rollout](../plan/skills-and-cli/phase-5-scripts.md#rollout).

Use `bud location` for observations, visits and contact context and
`bud places` for saved places and Geoapify lookups. The service holds the
provider key. A save requires separate permission. Reconcile interrupted
saves with `bud receipt`. See [commands](../docs/proto.md#location-and-places-commands).

Use `bud health workouts` or `bud health sleep` for approved Health types.
Both accept JSON arguments from stdin and return bounded pages. See the
[v8 Health contract](../docs/proto.md#health-commands) and [comparison example](../service/src/agent/skills/health/SKILL.md).

## Application commands

Build from the repository checkout. `cli_app.rs` embeds the public backend
helper from the service tree and requires Node 20+ at runtime for app work.
Install the v13 binary and restart the daemon with the matching service.
`bud app` queries can run between turns. `bud source request` and
`bud app request` use the active human turn.

## Automation commands

[bud automation](../docs/proto.md#automation-commands) accepts a JSON object
through a file or stdin. Owner review exits with status 5. Stop the script
and inspect the terminal after the decision. The daemon never retries a write.
