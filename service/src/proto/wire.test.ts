import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Buffer } from "node:buffer";
import {
  decodeBudEnvelope,
  decodeBudEnvelopePayloadEncoding,
  decodeBudEnvelopePayloadCase,
  decodeLegacyJsonFrame,
  encodeBudEnvelope,
  encodeLegacyJsonFrame,
  makeLegacyJsonEnvelope,
  UnsupportedBudEnvelopePayloadError,
} from "./wire.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../proto/fixtures/legacy-terminal-ensure.json", import.meta.url), "utf-8"),
) as {
  binary_base64: string;
  sent_at: string;
  message_id: string;
  frame: Record<string, unknown>;
};

test("encodes the shared legacy terminal fixture as BudEnvelope protobuf", () => {
  const envelope = makeLegacyJsonEnvelope(fixture.frame, {
    messageId: fixture.message_id,
    sentAt: fixture.sent_at,
    trafficClass: "interactive",
    transportKind: "websocket",
  });

  assert.equal(
    Buffer.from(encodeBudEnvelope(envelope, { forceLegacyJsonPayload: true })).toString("base64"),
    fixture.binary_base64,
  );
});

test("decodes the shared legacy terminal fixture", () => {
  const bytes = Buffer.from(fixture.binary_base64, "base64");
  const envelope = decodeBudEnvelope(bytes);

  assert.equal(envelope.envelope_version, 1);
  assert.equal(envelope.message_id, fixture.message_id);
  assert.equal(envelope.sent_at, fixture.sent_at);
  assert.equal(envelope.traffic_class, "interactive");
  assert.equal(envelope.transport_kind, "websocket");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), fixture.frame);
});

test("encodes known frames as typed protobuf payloads", () => {
  const bytes = encodeLegacyJsonFrame(fixture.frame, {
    messageId: fixture.message_id,
    sentAt: new Date(fixture.frame.ts as number).toISOString(),
    trafficClass: "interactive",
    transportKind: "websocket",
  });

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "terminal_ensure");
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.notEqual(Buffer.from(bytes).toString("base64"), fixture.binary_base64);
  assert.deepEqual(decodeLegacyJsonFrame(bytes), fixture.frame);
});

test("round-trips terminal result frames with typed protobuf fields", () => {
  const frame = {
    proto: "0.3",
    type: "terminal_send_result",
    id: "msg_terminal_send_result",
    ts: 1777132800000,
    ext: {},
    session_id: "sess_test",
    request_id: "req_test",
    dispatched: true,
    outcome: {
      event: "command_finished",
      data: {
        command_id: "cmd_test",
        exit_code: 0,
        duration_ms: 412,
        output_byte_start: 0,
        output_byte_end: 640,
      },
    },
    error: null,
  };

  const bytes = encodeLegacyJsonFrame(frame);

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "terminal_send_result");
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("round-trips terminal event frames with typed protobuf fields", () => {
  const frame = {
    proto: "0.3",
    type: "terminal_event",
    id: "msg_terminal_event",
    ts: 1777132800000,
    ext: {},
    session_id: "sess_test",
    event: "mode_changed",
    data: { mode: "tui", integration: "osc133" },
  };

  const bytes = encodeLegacyJsonFrame(frame);

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "terminal_event");
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("round-trips terminal observe result frames with typed protobuf fields", () => {
  const frame = {
    proto: "0.3",
    type: "terminal_observe_result",
    id: "msg_terminal_observe_result",
    ts: 1777132800000,
    ext: {},
    session_id: "sess_test",
    request_id: "obs_test",
    view: "screen",
    output: Buffer.from("grid text").toString("base64"),
    lines_captured: 24,
    changed: true,
    mode: "tui",
    integration: "osc133",
    alt_screen: true,
    cursor_row: 3,
    cursor_col: 11,
    error: null,
  };

  const bytes = encodeLegacyJsonFrame(frame);

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "terminal_observe_result");
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("round-trips terminal output frames with typed protobuf fields (offset-only)", () => {
  const frame = {
    proto: "0.3",
    type: "terminal_output",
    id: "msg_terminal_output",
    ts: 1777132800000,
    ext: {},
    session_id: "sess_test",
    data: Buffer.from("hello").toString("base64"),
    byte_offset: 1024,
  };

  const bytes = encodeLegacyJsonFrame(frame);

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "terminal_output");
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("round-trips reconnect reports with typed protobuf fields", () => {
  const frame = {
    proto: "0.1",
    type: "reconnect_report",
    id: "msg_reconnect_report",
    ts: 1777132800000,
    ext: {},
    machine_id: "bud_test",
    device_session_id: "dev_test",
    operations: [
      {
        operation_id: "op_test",
        state: "running",
        operation_type: "terminal",
        updated_at: "2026-04-25T16:00:00.000Z",
      },
    ],
    streams: [
      {
        stream_id: "st_test",
        operation_id: "op_test",
        stream_type: "terminal_interactive",
        state: "open",
        send_offset: 12,
        receive_offset: 34,
        updated_at: "2026-04-25T16:00:00.000Z",
      },
    ],
    local_policy_version: "policy_test",
    terminal_sessions: ["sess_test"],
  };

  const bytes = encodeLegacyJsonFrame(frame);

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "reconnect_report");
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("round-trips core data-plane frames with typed protobuf fields", () => {
  const frames = [
    {
      proto: "0.1",
      type: "data_attach",
      id: "msg_data_attach",
      ts: 1777132800000,
      ext: {},
      machine_id: "b_test",
      device_session_id: "s_test",
      control_transport_session_id: "ts_control",
      streams: ["file_read", "localhost_http_proxy"],
      max_chunk_bytes: 16384,
      initial_credit_bytes: 1048576,
    },
    {
      proto: "0.1",
      type: "data_attach_ack",
      id: "msg_data_attach_ack",
      ts: 1777132800000,
      ext: {},
      machine_id: "b_test",
      device_session_id: "s_test",
      transport_session_id: "ts_data",
      streams: ["file_read"],
      max_chunk_bytes: 16384,
      initial_credit_bytes: 1048576,
    },
    {
      proto: "0.1",
      type: "stream_data",
      id: "msg_stream_data",
      ts: 1777132800000,
      ext: {},
      stream_id: "st_test",
      stream_type: "file_read",
      offset: 0,
      data: Buffer.from("hello").toString("base64"),
      end_stream: false,
    },
    {
      proto: "0.1",
      type: "stream_credit",
      id: "msg_stream_credit",
      ts: 1777132800000,
      ext: {},
      stream_id: "st_test",
      receive_offset: 5,
      credit_bytes: 1024,
    },
    {
      proto: "0.1",
      type: "stream_reset",
      id: "msg_stream_reset",
      ts: 1777132800000,
      ext: {},
      stream_id: "st_test",
      reason: "protocol_error",
      error: {
        code: "OFFSET_MISMATCH",
        message: "bad offset",
        retryable: false,
      },
    },
    {
      proto: "0.1",
      type: "stream_close",
      id: "msg_stream_close",
      ts: 1777132800000,
      ext: {},
      stream_id: "st_test",
      final_offset: 5,
    },
  ];

  for (const frame of frames) {
    const bytes = encodeLegacyJsonFrame(frame, { transportKind: "h2_data" });
    const envelope = decodeBudEnvelope(bytes);

    assert.equal(decodeBudEnvelopePayloadCase(bytes), frame.type);
    assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
    assert.equal(envelope.transport_kind, "h2_data");
    assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
  }
});

test("rejects uint64 values outside JavaScript's safe integer range", () => {
  assert.throws(
    () =>
      encodeLegacyJsonFrame({
        proto: "0.3",
        type: "terminal_output",
        id: "msg_terminal_output",
        ts: 1777132800000,
        ext: {},
        session_id: "sess_test",
        data: Buffer.from("hello").toString("base64"),
        byte_offset: Number.MAX_SAFE_INTEGER + 1,
      }),
    /safe integer/,
  );

  const payload = Buffer.concat([
    encodeStringField(1, "sess_test"),
    encodeLengthDelimitedField(3, Buffer.from("hello", "utf8")),
    encodeVarintField(4, BigInt(Number.MAX_SAFE_INTEGER) + 1n),
  ]);
  const bytes = Buffer.concat([
    encodeVarintField(1, 1),
    encodeStringField(2, "msg_terminal_output"),
    encodeStringField(10, "2026-04-25T16:00:00.000Z"),
    encodeVarintField(11, 2),
    encodeLengthDelimitedField(129, payload),
  ]);

  assert.throws(() => decodeBudEnvelope(bytes), /terminal_output\.byte_offset.*safe integer/);
});

test("encodes proxy open frames as typed protobuf payloads", () => {
  const frame = {
    proto: "0.1",
    type: "proxy_open",
    id: "msg_proxy_open",
    ts: 1777132800000,
    ext: {},
    operation_id: "op_test",
    stream_id: "st_test",
    proxy_session_id: "ps_test",
    stream_type: "localhost_http_proxy",
    target_host: "127.0.0.1",
    target_port: 5173,
    method: "GET",
    path: "/",
    headers: {},
    initial_credit_bytes: 1048576,
    max_chunk_bytes: 16384,
  };
  const bytes = encodeLegacyJsonFrame(frame, { transportKind: "h2_grpc" });

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "proxy_open");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("encodes file open frames as typed protobuf payloads", () => {
  const frame = {
    proto: "0.1",
    type: "file_open",
    id: "msg_file_open",
    ts: 1777132800000,
    ext: {},
    operation_id: "op_test",
    stream_id: "st_test",
    file_session_id: "fs_test",
    terminal_session_id: "sess_test",
    stream_type: "file_read",
    root_key: "workspace",
    relative_path: "src/index.ts",
    mode: "range",
    range_start: 0,
    range_end: 10,
    max_bytes: 1048576,
    initial_credit_bytes: 1048576,
    max_chunk_bytes: 16384,
  };
  const bytes = encodeLegacyJsonFrame(frame, { transportKind: "h2_grpc" });

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "file_open");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("encodes file resolve frames as typed protobuf payloads", () => {
  const frame = {
    proto: "0.1",
    type: "file_resolve",
    id: "msg_file_resolve",
    ts: 1777132800000,
    ext: {},
    operation_id: "op_test",
    root_key: "workspace",
    requested_path: "/Users/adam/bud/docs/proto.md",
    requested_path_kind: "absolute_posix",
    max_bytes: 1048576,
  };
  const bytes = encodeLegacyJsonFrame(frame, { transportKind: "h2_grpc" });

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "file_resolve");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("encodes file resolve result frames as typed protobuf payloads", () => {
  const frame = {
    proto: "0.1",
    type: "file_resolve_result",
    id: "msg_file_resolve_result",
    ts: 1777132800000,
    ext: {},
    operation_id: "op_test",
    accepted: true,
    root_key: "workspace",
    requested_path_kind: "absolute_posix",
    resolved_against: "absolute_path",
    resolved_relative_path: "docs/proto.md",
    content_identity: { size: 4096, modified_ms: 1777132800000 },
    size: 4096,
  };
  const bytes = encodeLegacyJsonFrame(frame, { transportKind: "h2_grpc" });

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "file_resolve_result");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("encodes proxy WebSocket frames as typed protobuf payloads", () => {
  const frames = [
    {
      frame: {
        proto: "0.1",
        type: "proxy_ws_open",
        id: "msg_proxy_ws_open",
        ts: 1777132800000,
        ext: {},
        operation_id: "op_test",
        ws_session_id: "st_ws_test",
        proxied_site_id: "site_test",
        stream_type: "localhost_websocket_proxy",
        target_host: "localhost",
        target_port: 5173,
        path: "/@vite/client",
        protocols: [],
        max_message_bytes: 1048576,
      },
      payloadCase: "proxy_ws_open",
    },
    {
      frame: {
        proto: "0.1",
        type: "proxy_ws_message",
        id: "msg_proxy_ws_message",
        ts: 1777132800000,
        ext: {},
        ws_session_id: "st_ws_test",
        message_type: "text",
        data: "hello",
      },
      payloadCase: "proxy_ws_message",
    },
  ];

  for (const { frame, payloadCase } of frames) {
    const bytes = encodeLegacyJsonFrame(frame, { transportKind: "websocket" });
    assert.equal(decodeBudEnvelopePayloadCase(bytes), payloadCase);
    assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
  }
});

test("tolerates unknown protobuf fields", () => {
  const bytes = Buffer.concat([
    Buffer.from(fixture.binary_base64, "base64"),
    Buffer.from([0xd2, 0x0f, 0x00]), // field 250, length-delimited, zero bytes
  ]);

  assert.deepEqual(decodeLegacyJsonFrame(bytes), fixture.frame);
});

test("rejects unknown protobuf payload fields with a typed unsupported-payload error", () => {
  const bytes = encodeEnvelopeWithUnknownPayloadField(192); // 190/191 are browser control.

  assert.throws(() => decodeBudEnvelope(bytes), UnsupportedBudEnvelopePayloadError);
  assert.throws(() => decodeBudEnvelopePayloadCase(bytes), UnsupportedBudEnvelopePayloadError);
  assert.throws(() => decodeBudEnvelopePayloadEncoding(bytes), UnsupportedBudEnvelopePayloadError);
});

function encodeEnvelopeWithUnknownPayloadField(fieldNumber: number): Buffer {
  return Buffer.concat([
    encodeVarintField(1, 1),
    encodeStringField(2, "msg_unknown_payload"),
    encodeStringField(10, "2026-04-25T16:00:00.000Z"),
    encodeVarintField(11, 1),
    encodeLengthDelimitedField(fieldNumber, Buffer.alloc(0)),
  ]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeLengthDelimitedField(fieldNumber, Buffer.from(value, "utf8"));
}

function encodeLengthDelimitedField(fieldNumber: number, bytes: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function encodeVarintField(fieldNumber: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber << 3), encodeVarint(value)]);
}

function encodeVarint(value: number | bigint): Buffer {
  const chunks: number[] = [];
  let remaining = BigInt(value);
  while (remaining >= 0x80n) {
    chunks.push(Number((remaining & 0x7fn) | 0x80n));
    remaining >>= 7n;
  }
  chunks.push(Number(remaining));
  return Buffer.from(chunks);
}

test("round-trips awaited terminal observe frames (await + quiet_ms survive the typed codec)", () => {
  // Regression: the first live terminal.wait drill silently degraded to a
  // plain snapshot because the typed field-level codec dropped await/quiet_ms
  // (encoded by the dispatcher, never written to the wire). Fields 7-8.
  const frame = {
    proto: "0.3",
    type: "terminal_observe",
    id: "msg_terminal_observe",
    ts: 1777132800000,
    ext: {},
    session_id: "sess_test",
    request_id: "obs_test",
    view: "delta",
    // Negative lines (the production tail-notation default) must survive:
    // the int32 writer used to drop negatives entirely.
    lines: -50,
    await: "settled",
    quiet_ms: 2000,
  };

  const bytes = encodeLegacyJsonFrame(frame);

  assert.equal(decodeBudEnvelopePayloadCase(bytes), "terminal_observe");
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});

test("terminal_ensure carries its mode as a typed field", () => {
  const frame = {
    proto: "0.3",
    type: "terminal_ensure",
    id: "msg_terminal_ensure_mode",
    ts: 1777132800000,
    ext: {},
    session_id: "sess_test",
    mode: "start",
    config: { cols: 120, rows: 40, cwd: "/srv/app" },
    resume_from_offset: 900,
  };
  const bytes = encodeLegacyJsonFrame(frame);
  assert.equal(decodeBudEnvelopePayloadEncoding(bytes), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(bytes), frame);
});
