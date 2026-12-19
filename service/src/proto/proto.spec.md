# proto

Protocol-level TypeScript helpers for the daemon-network upgrade.

## Purpose

This folder defines service-owned types and the current in-repo protobuf wire codec for the transport-independent Bud protocol envelope.

## Files

### `envelope.ts`

Defines the Phase 0 envelope constants and TypeScript types:

- `BUD_ENVELOPE_VERSION`
- `TrafficClass`
- `TransportKind`
- `StreamType` values including `localhost_websocket_proxy` and `local_llm_http`
- `BudError`
- `BudEnvelope`
- small runtime guards for traffic classes, transport kinds, and envelope-shaped values

These helpers are intentionally transport-neutral. Active WebSocket daemon sessions now require binary `BudEnvelope` capability and carry terminal/control frames as direct typed protobuf payload fields; legacy JSON support is retained only for pre-negotiation error handling, fixtures, and conformance tests.

### `wire.ts`

Small protobuf wire encoder/decoder for the `BudEnvelope` WebSocket compatibility carrier.

Exports:
- `makeLegacyJsonEnvelope(...)`
- `encodeBudEnvelope(...)`
- `decodeBudEnvelope(...)`
- `decodeBudEnvelopePayloadCase(...)`
- `decodeBudEnvelopePayloadEncoding(...)`
- `UnsupportedBudEnvelopePayloadError`
- `encodeBudFrame(...)`
- `decodeBudFrame(...)`
- `encodeLegacyJsonFrame(...)`
- `decodeLegacyJsonFrame(...)`

The shared schema is [../../../proto/bud/v1/bud.proto](../../../proto/bud/v1/bud.proto). It defines the Phase 2 `BudControl.Connect` bidirectional gRPC stream plus the transport-independent `BudEnvelope`. Active WebSocket terminal/control frame types dispatch through typed oneof payload fields such as `terminal_ensure`, `terminal_output`, `terminal_event`, `terminal_send_result`, `terminal_observe_result`, `reconnect_report`, and `reconciliation_decision`, and those payloads encode direct protobuf fields instead of whole-frame `frame_json`.

Terminal payloads follow the terminal proto `0.3` cutover (docs/proto.md §6.7): `terminal_ready` (payload field 130) is removed and reserved; `terminal_event` is field 131 (`session_id`, `event`, JSON `data_json`); `terminal_output` drops `seq` (reserved field 2); `terminal_ensure` gains `resume_from_offset` (field 3); `terminal_send` drops `observe_after_ms`/`wait_for`/`timeout_ms` (reserved 6-8) and gains `await` (field 9); `terminal_send_result` reserves `submitted`/`delta_json`/`readiness_json`/`host_cwd` (3-5, 7) and gains `dispatched` (8) plus JSON `outcome_json` (9); `terminal_observe` reserves `wait_for`/`timeout_ms` (5-6); `terminal_observe_result` reserves `output_bytes`/`truncated`/`readiness_json`/`host_cwd` (5, 8, 9, 11) and gains `mode` (12), `integration` (13), `alt_screen` (14), `cursor_row` (15), `cursor_col` (16); `terminal_input` reserves the `await_ready` message (field 3) and the `AwaitReady` message is deleted. `protoForFrameType(...)` stamps decoded terminal frames as proto `0.3`.

Core data-plane lifecycle payloads (`data_attach`, `data_attach_ack`, `stream_data`, `stream_credit`, `stream_reset`, `stream_close`) also use direct protobuf fields on the WebSocket BudEnvelope carrier, with stream-type mapping that includes local LLM HTTP streams. Unknown top-level payload oneof fields in the reserved payload range throw `UnsupportedBudEnvelopePayloadError`, allowing the WebSocket gateway to send a typed `UNSUPPORTED_PAYLOAD` error. Proxy/file open, file resolve, local LLM open, and Phase 5 `proxy_ws_*` payloads plus the grpc-js adapter still dispatch through typed payload tags with transitional `frame_json` until generated bindings replace the compatibility bridge. `LegacyJsonPayload` remains decode-compatible and can still be forced in conformance tests, but it is not part of active WebSocket daemon sessions.

### `wire.test.ts`

Conformance coverage against [../../../proto/fixtures/legacy-terminal-ensure.json](../../../proto/fixtures/legacy-terminal-ensure.json) (regenerated for terminal proto 0.3 with `resume_from_offset`), shared with the Rust daemon tests, plus assertions that terminal/control and core data-plane lifecycle frames — including the new `terminal_event` and the 0.3 send-result/observe-result shapes — use typed fields rather than nested `frame_json`, unsafe `uint64` values are rejected before JS rounding, and unknown payload fields fail with typed unsupported-payload behavior.

## Dependencies

- [../../../plan/swappable-transport/implementation-spec.md](../../../plan/swappable-transport/implementation-spec.md) - current swappable-transport plan
- [../../../docs/proto.md](../../../docs/proto.md) - current wire protocol documentation

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- Replace the in-repo compatibility wire codec with generated protobuf types after the HTTP/2 gRPC stack choice is validated.

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Browser envelope slots

`wire.ts` encodes browser_command/browser_result as tags 190/191 with bounded JSON bridge payloads. `wire.test.ts` uses unassigned tag 192 for unknown-payload rejection. Existing terminal field encodings are unchanged.

## Wire identity rename (agent architecture phase 2c)

`wire.ts` and `envelope.ts` name the machine's id `machine_id`. Encoding reads `machine_id`
and falls back to `bud_id` for frames built by code from before the rename
(`machineIdField`); decoding writes `machine_id`. Field numbers are unchanged, so the binary
form is identical for old and new daemons.

## Web view listener availability

`wire.ts` maps `listener_watch` and `listener_status` to typed payload fields 187 and 188. [Transport tests](../proxy/listener-watch.test.ts) cover WebSocket and gRPC round trips.

`wire.ts` maps [CLI control fields 192–195](../../../docs/proto.md#terminal-cli-v11).
`wire.test.ts` exercises rejection with field 199, outside those assignments.

## Mirror frames

`bud_mirror_set` and `bud_mirror_status` travel through the existing
`legacy_json` control fallback. See the [v1 mirror contract](../../../docs/proto.md#bud-repository-mirror-v1).
No new protobuf fields or generated bindings are required.
