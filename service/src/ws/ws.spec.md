# ws

WebSocket gateway for bud daemon connections.

## Purpose

Handles real-time communication between the service and bud daemons via WebSocket:
- Daemon connections and authentication
- Device-secret reauth after browser-mediated claim bootstrap
- Terminal session management (tmux-backed)
- Terminal send/observe result routing plus Bud presence tracking

## Files

### `gateway.ts`

Thin Bud WebSocket gateway entrypoint.

Current responsibilities:
- expose `/ws`
- install the gateway-scoped debug logger
- export public tracker/query helpers (`getActiveMachineIds()`, `isMachineOnline()`, `sendFrameToMachine()`) as compatibility wrappers over the composite daemon transport router
- construct the extracted `BudConnection` runtime for each accepted socket

### `bud-connection.ts`

Primary Bud daemon connection state machine extracted from `gateway.ts`.

Owns:
- hello / hello_proof auth flow
- protobuf `BudEnvelope` binary-frame decode/encode for daemon sessions that advertise `bud_envelope.websocket_binary`
- protocol enforcement that rejects daemons without binary-envelope capability, rejects post-negotiation JSON frames, and returns `UNSUPPORTED_PAYLOAD` for unknown envelope payload fields
- durable `device_session` / `transport_session` registration for authenticated daemon connections
- daemon reconnect-report handling and reconciliation-decision replies
- heartbeat handling
- terminal frame parsing and routing (incl. `terminal_grid` grid-sync frames → `TerminalSessionManager.handleTerminalGrid`)
- WebSocket data-plane carrier registration when `bud_envelope.stream_frames` is advertised
- Bud-local LLM capability inspection; healthy ds4 Responses capability adds
  `local_llm_http` to the negotiated WebSocket data-plane stream families
- generic stream lifecycle dispatch into `transport/data-plane-router.ts`
- dispatch of generic stream lifecycle frames before throttled activity heartbeat writes, preserving inbound frame order for the shared data-plane runtime
- daemon `local_llm_open_result` frame dispatch into the service-side local LLM
  data-plane client
- daemon `proxy_ws_*` frame dispatch into the proxied WebSocket runtime
- active-session tracker registration and timeout scheduling
- Bud offline transition side effects

### `protocol.ts`

Shared Zod schemas and type unions for `/ws` frames and connection states.

### `session-trackers.ts`

In-memory active-Bud tracker registry and helper functions used by both the gateway shell and the extracted Bud connection runtime.

Trackers now carry the durable `deviceSessionId`, durable `transportSessionId`, negotiated binary-envelope capability, optional stream-frame capability/families, and drain state for the active WebSocket transport.

### `../transport/gateway-drain.ts`

Gateway drain state is owned by the transport layer and re-exported through `gateway.ts` for operator/test callers. While drain is active, the WebSocket router refuses new long-lived daemon work and the Bud connection close path marks affected durable operation/stream rows `unknown` when the active transport is cut short.

### `debug.ts`

Small gateway logger helper used by both `gateway.ts` and `bud-connection.ts`.

The actual WebSocket-backed send implementation now lives behind `service/src/transport/websocket-daemon-router.ts`, and Phase 2 gRPC control streams live behind `service/src/transport/grpc-daemon-router.ts`; runtime modules depend on the composite transport router instead of importing this gateway directly.

**Connection Lifecycle**:

```
Browser/Client                 Service                      Bud Daemon
     │                           │                              │
     │                           │◄───── WS Connect ────────────│
     │                           │                              │
     │                           │◄───── hello ─────────────────│
     │                           │                              │
     │                           │   (device-secret challenge   │
     │                           │   or dev token bypass)       │
     │                           │                              │
     │                           │────── hello_ack ────────────►│
     │                           │                              │
     │                           │◄───── heartbeat ─────────────│
     │                           │       (periodic)             │
```

**Zod Schemas**:

| Schema | Purpose |
|--------|---------|
| `EnvelopeSchema` | Base frame validation (proto v0.1) |
| `TerminalEnvelopeSchema` | Terminal frame validation (proto v0.2) |
| `HelloSchema` | Initial handshake from bud |
| `HelloProofSchema` | HMAC challenge response |
| `TerminalStatusSchema` | Terminal state changes |
| `TerminalOutputSchema` | Offset-only terminal output chunks (`data`, `byte_offset`; proto 0.3 dropped `seq`) |
| `TerminalEventSchema` | Proto 0.3 semantic event frames (`event`, `data`); unknown event values are tolerated |
| `TerminalObserveResultSchema` | Grid-backed observe results (`view`, `output`, `lines_captured`, `changed`, `mode`, `integration`, `alt_screen`, cursor position, optional `ring_next_offset` stream watermark) |
| `TerminalSendResultSchema` | Transport acks plus optional awaited terminating event (`dispatched`, `outcome`, `error`) |
| `ReconnectReportSchema` | Daemon summary sent after reconnect for operation/stream reconciliation. The daemon keeps no journal, so the lists are empty today |

`TerminalReadySchema` and all readiness/confidence/hints payloads were removed in the proto 0.3 cutover. `TerminalStatusSchema.info` now carries the stem-backed shape (`pid`, `cwd`, `cols`, `rows`, `ring_next_offset`, `mode`, `integration`).

**WebSocket Carrier Modes**:
- the current daemon sends bootstrap `hello` as a binary `BudEnvelope`; the service only tolerates pre-negotiation JSON `hello` enough to return useful protocol errors to unsupported clients
- daemons must advertise `capabilities.bud_envelope = { version: 1, websocket_binary: true }`
- after capability negotiation, the service and daemon exchange protobuf `BudEnvelope` binary frames; JSON text/binary compatibility frames are rejected
- active terminal/control frame types dispatch through typed payload oneof fields with direct protobuf fields rather than whole-frame `frame_json`
- capable daemons can additionally advertise `bud_envelope.stream_frames`; the same authenticated socket is then registered as a control+data data-plane carrier for `file_read`, `localhost_http_proxy`, `localhost_websocket_proxy`, and `local_llm_http` when the corresponding daemon capabilities are present
- `LegacyJsonPayload` remains decode-compatible for older binary fixtures and conformance testing, but not active daemon sessions

**Connection States**:

```typescript
type ConnectionState =
  | { kind: "awaiting_hello" }
  | { kind: "awaiting_proof"; budId; deviceSecret; nonce; hello; ownerUserId; currentName }
  | { kind: "connected"; budId; sessionId; hello }
  | { kind: "closed" };
```

`ownerUserId`/`currentName` carry the challenge-time bud row into the proof
step so `hello_proof` stores a **stabilized** display name via
`resolveConnectedMachineName` (`src/machine-name.ts`): the daemon re-sends its raw
requested name every hello, and a deduped `host-2` must not flip back (same
logic in the gRPC control gateway).

**Session Tracking** now lives in `session-trackers.ts` for WebSocket sessions. The composite transport router also consults the gRPC session tracker when deciding active Bud routing.

**Active-Tracker Guardrails**:

- session registration now clears any superseded tracker's timeout before replacing the active map entry
- a successful replacement closes the superseded socket so only one live Bud session remains authoritative
- heartbeat handling now ignores superseded sockets instead of refreshing the active tracker's timeout/presence
- timeout and close cleanup now check that the tracker being cleaned up is still the active map entry before deleting the Bud session or emitting offline side effects
- active transport close/timeout marks in-flight durable operations and streams `unknown`
- WebSocket close/timeout also finalizes the logical data-plane carrier registered for that socket
- real offline cleanup still clears caches, clears event buffers, suspends sessions, emits `terminal.machine_offline`, and marks the Bud offline, but only for the active tracker

### `gateway.test.ts`

Standalone Node test coverage for the active-tracker helpers re-exported through `gateway.ts`.

**Current Coverage**:
- replacing the active tracker clears the previous timeout
- stale cleanup from a superseded tracker is ignored
- only the currently registered tracker is treated as authoritative
- `sendFrameToMachine(...)` only writes to the authoritative open socket and refuses missing/closed Bud sessions
- sessions without binary-envelope capability are refused rather than receiving JSON text fallback frames
- capable sessions receive protobuf envelope binary frames through the WebSocket carrier
- terminal/control binary envelopes use typed protobuf fields rather than nested `frame_json`
- gateway drain refuses new long-lived daemon work

### `bud-connection.test.ts`

Direct regression coverage for the extracted Bud connection runtime.

**Current Coverage**:
- offline transitions reject pending terminal waits before cache clearing, suspend, and offline emission side effects run
- hello frames without binary-envelope capability fail before auth/registration
- negotiated binary-envelope sessions reject legacy JSON text frames
- unknown protobuf payload fields fail with a typed `UNSUPPORTED_PAYLOAD` error frame
- WebSocket `stream_data` frames dispatch through the shared data-plane runtime, and back-to-back data/close frames are not reordered by activity heartbeat writes
- `terminal_observe_result` frames thread the optional `ring_next_offset` watermark through to the dispatcher payload (`ringNextOffset`), and omit it when the daemon does

**Exported Functions**:

| Function | Purpose |
|----------|---------|
| `registerWsGateway(server, ...)` | Setup `/ws` route and construct `BudConnection` instances |
| `getActiveMachineIds()` | List connected bud IDs |
| `isMachineOnline(budId)` | Check if bud is connected |
| `sendFrameToMachine(budId, frame)` | Compatibility wrapper that sends a message to a specific Bud through the composite daemon transport router |
| `startGatewayDrain(...)` / `clearGatewayDrain()` | Process-local drain controls for refusing new long-lived daemon work during gateway shutdown/deploy |
| `registerActiveSessionTracker(...)` | Replace the active tracker for a Bud while retiring the superseded timeout |
| `getActiveSessionTracker(...)` | Check whether a tracker is still the authoritative active entry for a Bud |
| `deleteSessionTrackerIfCurrent(...)` | Ignore stale timeout/close cleanup from superseded sockets |

**Authentication Flow**:

1. **Browser-Mediated Claim** (normal new bud):
   - Bud starts `/api/device-auth/*` over HTTP and waits for browser approval
   - after approval, Bud reconnects with `bud_id` and completes challenge-response auth
   - `/ws` no longer accepts database-backed legacy enrollment tokens

2. **Dev-Only Token Bypass** (local automation):
   - Bud sends `hello` with `token`
   - service accepts the token only when it exactly matches `DEV_BUD_TOKEN_BYPASS`
   - service creates a local-only Bud record and sends `hello_ack` with `bud_id` and `device_secret`
   - this path is for smoke/dev harnesses only and must not be used for production onboarding

3. **Challenge-Response** (returning bud):
   - Bud sends `hello` with `bud_id`
   - Service sends `hello_challenge` with random `nonce`
   - Bud computes HMAC-SHA256 of nonce with device_secret
   - Bud sends `hello_proof` with `hmac`
   - Service verifies, registers durable/session trackers, then sends `hello_ack`

4. **Claim Completion Sync**:
   - Bud `hello` frames now include `installation_id`
   - successful challenge auth can mark matching `device_auth_flow` rows as `completed`
   - approved claim secrets are cleared only after the daemon reconnects successfully
   - `terminal.machine_online` notifications are emitted only after the Bud has been registered and `hello_ack` has been sent, so follow-up `terminal_ensure` calls can route immediately

**Important**: Browser-mediated claim bootstrap now happens over HTTP (`/api/device-auth/*`) before `/ws`; `/ws` remains the long-lived daemon transport and challenge-response path.

**Hello Payload**:

Bud `hello` frames now include:
```typescript
{
  installation_id?: string;
  token?: string;
  bud_id?: string;
}
```

If a stored Bud already has an `installationId`, the gateway rejects a mismatched `installation_id` during challenge setup.

The gateway also rejects `hello` frames that do not advertise `bud_envelope.version = 1` and `bud_envelope.websocket_binary = true`; this branch has intentionally removed active legacy JSON daemon compatibility.

**Frame Routing**:

| Frame Type | Handler |
|------------|---------|
| `hello` | `handleHello()` - Start auth flow |
| `hello_proof` | `handleHelloProof()` - Verify HMAC |
| `heartbeat` | Update lastHeartbeat timestamp |
| `terminal_status` | `terminalSessionManager.handleTerminalStatus(budId, ...)` |
| `terminal_output` | `terminalSessionManager.handleTerminalOutput(budId, ...)` (offset-only) |
| `terminal_event` | `terminalSessionManager.handleTerminalEvent(budId, ...)` — command lifecycle / mode / settling facts |
| `terminal_observe_result` | `terminalSessionManager.handleObserveResult(budId, ...)` with grid mode facts and the optional `ring_next_offset` watermark |
| `terminal_send_result` | `terminalSessionManager.handleSendResult(budId, ...)` resolving `{ dispatched, outcome }` |

All terminal handlers run only for authenticated (`connected`) sockets and pass the authenticated `budId`; the terminal manager asserts `session.budId === budId` before any write/emit/resolve and drops mismatched frames with a warning (review finding S-C1).
| `reconnect_report` | `DaemonStateStore.reconcileReconnectReport()` then `reconciliation_decision` reply |
| `stream_data` / `stream_credit` / `stream_reset` / `stream_close` | shared data-plane runtime dispatch |
| `proxy_open_result` | proxy runtime open-result delivery |
| `proxy_ws_open_result` / `proxy_ws_message` / `proxy_ws_close` / `proxy_ws_error` | proxied WebSocket runtime delivery |
| `file_open_result` | file runtime open-result delivery |
| `file_resolve_result` | metadata-only file resolve delivery for absolute POSIX open preflight |
| `local_llm_open_result` | Bud-local LLM data-plane open-result delivery |

Database-backed enrollment-token validation is disabled on the gateway. The only token path is the exact `DEV_BUD_TOKEN_BYPASS` local bypass; normal onboarding uses browser-mediated device claim.

**Capabilities Tracking**:

Bud's `hello` frame includes capabilities:
```typescript
{
  shell_default?: string;
  sessions: boolean;
  terminal: boolean;
  terminal_proto?: string;      // "0.3"
  bud_envelope?: {
    version: 1;
    websocket_binary: true;
    stream_frames?: true;
  };
  proxy?: {
    localhost_http?: true;
    localhost_websocket?: true;
    methods?: string[];
    default_target_host?: "localhost";
    target_hosts?: string[];
  };
  files?: { workspace_read?: true; resolve?: { absolute_posix?: true } };
  llm?: {
    local_api?: true;
    servers?: Array<{
      id: "ds4";
      provider: "ds4";
      compatibility: ["openai_responses"];
      request_mode: "ds4_openai_responses";
      generation_path: "/v1/responses";
      healthy: true;
    }>;
  };
}
```

The gateway still tolerates deprecated tmux-shaped hello fields from older daemons during rollout, but it now strips those compatibility fields before persisting `bud.capabilities`. `proxy.localhost_http` and `proxy.localhost_websocket` drive proxy stream-family negotiation; proxy method/host/default metadata is retained as advertised capability context for product surfaces.
`capabilities.llm` is preserved for Bud-local model inventory and data-plane
routing, but it must not contain the daemon-local URL.

## Configuration Used

- `config.heartbeatSec` - Expected heartbeat interval (default: 30)
- `config.offlineGraceSec` - Grace period before marking offline (default: 90)
- `config.devTokenBypass` - Dev-mode token bypass
- `/api/device-auth/*` routes - Claim bootstrap surfaces that feed the post-approval `/ws` reconnect path

## Dependencies

| Import | Purpose |
|--------|---------|
| `fastify` | Server types |
| `ws` | WebSocket types |
| `zod` | Frame validation |
| `crypto` | Challenge-response HMAC and nonce generation |
| `../db/client.js` | Database access |
| `../db/schema.js` | Bud and device-claim tables |
| `../config.js` | Configuration |
| `../runtime/*.js` | Terminal runtime and presence routing |
| `../transport/composite-daemon-router.js` | Daemon transport adapter that follows the explicit carrier policy and falls back across active carriers |
| `../transport/data-plane-router.js` | WebSocket carrier registration and shared generic stream dispatch |

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- No rate limiting on WebSocket messages
- Dev token bypass should be removed for production

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Browser control

`protocol.ts` preserves optional browser capability; `session-trackers.ts` retains it on the authenticated connection. `bud-connection.ts` routes version-1 browser results to exact-tracker correlation before ordinary dispatch. Missing capability omits tools.

## Browser state presence publication

`session-trackers.ts` calls the transport `notifyPresence` seam after changing the
Bud connection registry. Browser state subscribers receive a reauthorized hint
and read current metadata; registry availability is never inferred from an early
DB notification alone. This changes no daemon frame or browser authority rule.

## Machine and Bud split (agent architecture phase 2a)

See [the phase 2 plan](/Users/adam/bud/plan/bud-agent-architecture/phase-2-machine-and-bud-split.md), "Implementation notes (slice 2a)".

A connection authenticates a machine. Internally every `budId` here is now a `machineId`
(trackers, `isMachineOnline`, `sendFrameToMachine`, `getActiveMachineIds`). The wire field was renamed afterwards; see "Wire identity rename" below.

The dev enrollment bypass (`DEV_BUD_TOKEN_BYPASS`) now also needs
`DEV_BUD_TOKEN_BYPASS_OWNER`, the user who owns machines enrolled that way, because a
machine must have an owner. It creates the machine and a Bud with a default grant to it.

## Wire identity rename (agent architecture phase 2c)

The machine's id is `machine_id` on the wire. `HelloSchema`, `HelloProofSchema`,
`ReconnectReportSchema` (`ws/protocol.ts`) and the gRPC `data_attach` schema accept the
previous name `bud_id` as the same field (`acceptLegacyMachineId`), on every frame that
carries the id and on both transports. `hello_ack`, `data_attach_ack` and the device-auth
poll response carry both names (`machineIdentity`) so a daemon on either side of the rename
reads its own. The typed envelope codec (`proto/wire.ts`) keeps the field numbers. Remove the
old name once every daemon has upgraded. `protocol.test.ts` covers both names per frame.
The capability `terminal_close_confirmed` is parsed and stored with the machine.
So is `terminal_session_report`: when the connected daemon advertises it, `handleReconnectReport` (here and in `grpc/control-gateway.ts`) passes `reconnect_report.terminal_sessions` to `TerminalSessionManager.reconcileReportedSessions`. Without it the list is ignored. `TerminalObserveResultSchema` defaults `view`, `output` and `lines_captured`, so a result that carries only `error` parses (it used to be dropped, leaving the request to time out); `terminal_status.info.reason` is typed. `proto/wire.ts` carries `terminal_ensure.mode` as typed field 4.

## Web view listener availability

`protocol.ts` preserves the optional `listeners` hello capability. `bud-connection.ts` starts the watch after hello acknowledgement, routes status through the active tracker and stops it on close or replacement.

## Terminal CLI v10

`protocol.ts` preserves the CLI version and operation list.
`bud-connection.ts` binds [Contacts, Location, Places, Health, identity, receipts, web views, browser cells and handoffs](../../../docs/proto.md#terminal-cli-v10)
to the active transport and tracker after a ready status. Dispatch is asynchronous so
a terminal send can await the CLI. A displaced connection cannot reply.
`bud-connection.test.ts` uses unassigned field 199 for unsupported payloads.

## Repository mirror v1

`protocol.ts` accepts the optional `bud_mirror` hello capability.
`bud-connection.ts` binds `MirrorSync` to the authenticated tracker, sends
complete `bud_mirror_set` frames, routes `bud_mirror_status` responses and
stops reconciliation on disconnect. See [protocol](../../../docs/proto.md#bud-repository-mirror-v1).
