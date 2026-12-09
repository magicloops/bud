import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test, { mock } from "node:test";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { budMachineTable, budTable, machineTable } from "../db/schema.js";
import { decodeLegacyJsonFrame } from "../proto/wire.js";
import {
  dataPlaneSessions,
  registerActiveDataPlaneSessionTracker,
  registerDataPlaneRuntimeStream,
  type DataPlaneSessionTracker,
} from "../transport/data-plane-router.js";
import { BudConnection } from "./bud-connection.js";
import { sessions, type SessionTracker } from "./session-trackers.js";

function createServer() {
  return {
    log: {
      info() {
        // noop
      },
      warn() {
        // noop
      },
      error() {
        // noop
      },
      debug() {
        // noop
      },
    },
  };
}

function createSocket() {
  let readyState = 1;
  const sentFrames: Array<string | Buffer> = [];
  return {
    OPEN: 1,
    get readyState() {
      return readyState;
    },
    on() {
      // noop
    },
    send(payload: string | Buffer) {
      sentFrames.push(payload);
    },
    close() {
      readyState = 3;
    },
    sentFrames,
  };
}

test("handleOfflineTransition rejects pending waits before suspending the machine's sessions", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(db, "update", () => ({
    set() {
      return {
        async where() {
          return undefined;
        },
      };
    },
  }) as never);

  const calls: string[] = [];
  const connection = new BudConnection(
    createServer() as never,
    createSocket() as never,
    {
      async rejectPendingRequestsForMachine() {
        calls.push("rejectPendingRequestsForMachine");
      },
      async clearCachesForMachine() {
        calls.push("clearCachesForMachine");
      },
      async clearEventBuffersForMachine() {
        calls.push("clearEventBuffersForMachine");
      },
      async suspendSessionsForMachine() {
        calls.push("suspendSessionsForMachine");
      },
      async emitMachineOfflineForSessions() {
        calls.push("emitMachineOfflineForSessions");
      },
    } as never,
  );
  const handleOfflineTransition = Reflect.get(connection, "handleOfflineTransition") as (
    machineId: string,
  ) => Promise<void>;

  await handleOfflineTransition.call(connection, "machine-1");

  assert.deepEqual(calls, [
    "rejectPendingRequestsForMachine",
    "clearCachesForMachine",
    "clearEventBuffersForMachine",
    "suspendSessionsForMachine",
    "emitMachineOfflineForSessions",
  ]);
});

test("hello frames without binary BudEnvelope support are rejected before auth", async () => {
  const socket = createSocket();
  const connection = new BudConnection(
    createServer() as never,
    socket as never,
    {
      async rejectPendingRequestsForMachine() {
        // noop
      },
    } as never,
  );

  const handleRaw = Reflect.get(connection, "handleRaw") as (raw: string) => Promise<void>;
  await handleRaw.call(
    connection,
    JSON.stringify({
      proto: "0.1",
      type: "hello",
      id: "msg_hello",
      ts: 1777132800000,
      ext: {},
      name: "bud-test",
      os: "darwin",
      arch: "arm64",
      token: "enroll_test",
      capabilities: {
        sessions: true,
        terminal: true,
      },
    }),
  );

  assert.equal(socket.readyState, 3);
  assert.equal(socket.sentFrames.length, 1);
  const errorFrame = JSON.parse(socket.sentFrames[0] as string) as Record<string, unknown>;
  assert.equal(errorFrame.type, "error");
  assert.equal(errorFrame.code, "PROTO_VERSION_MISMATCH");
  assert.match(errorFrame.message as string, /websocket_binary/);
});

test("binary BudEnvelope sessions reject legacy JSON text frames", async () => {
  const socket = createSocket();
  const connection = new BudConnection(
    createServer() as never,
    socket as never,
    {
      async rejectPendingRequestsForMachine() {
        // noop
      },
    } as never,
  );
  Reflect.set(connection, "state", {
    kind: "connected",
    machineId: "b_test",
    sessionId: "s_test",
    hello: binaryEnvelopeHello(),
  });

  const handleIncoming = Reflect.get(connection, "handleIncoming") as (raw: string | Buffer) => Promise<void>;
  await handleIncoming.call(
    connection,
    JSON.stringify({
      proto: "0.1",
      type: "heartbeat",
      id: "msg_heartbeat",
      ts: 1777132800000,
      ext: {},
      session_id: "s_test",
    }),
  );

  assert.equal(socket.readyState, 3);
  assert.equal(socket.sentFrames.length, 1);
  const [encoded] = socket.sentFrames;
  assert.ok(Buffer.isBuffer(encoded));
  const errorFrame = decodeLegacyJsonFrame(encoded);
  assert.equal(errorFrame.type, "error");
  assert.equal(errorFrame.code, "PROTO_VERSION_MISMATCH");
  assert.match(errorFrame.message as string, /Binary BudEnvelope/);
});

test("unknown protobuf payload fields fail with typed unsupported-payload errors", async () => {
  const socket = createSocket();
  const connection = new BudConnection(
    createServer() as never,
    socket as never,
    {
      async rejectPendingRequestsForMachine() {
        // noop
      },
    } as never,
  );
  Reflect.set(connection, "state", {
    kind: "connected",
    machineId: "b_test",
    sessionId: "s_test",
    hello: binaryEnvelopeHello(),
  });

  const handleIncoming = Reflect.get(connection, "handleIncoming") as (raw: string | Buffer) => Promise<void>;
  await handleIncoming.call(connection, encodeEnvelopeWithUnknownPayloadField(192)); // 190/191 are browser control.

  assert.equal(socket.readyState, 3);
  assert.equal(socket.sentFrames.length, 1);
  const [encoded] = socket.sentFrames;
  assert.ok(Buffer.isBuffer(encoded));
  const errorFrame = decodeLegacyJsonFrame(encoded);
  assert.equal(errorFrame.type, "error");
  assert.equal(errorFrame.code, "UNSUPPORTED_PAYLOAD");
  assert.match(errorFrame.message as string, /192/);
});

test("WebSocket stream frames dispatch into the shared data-plane runtime", async (t) => {
  t.after(() => {
    sessions.clear();
    dataPlaneSessions.clear();
  });
  sessions.clear();
  dataPlaneSessions.clear();

  const socket = createSocket();
  const connection = new BudConnection(createServer() as never, socket as never, {
    async rejectPendingRequestsForMachine() {
      // noop
    },
  } as never);
  Reflect.set(connection, "daemonStateStore", {
    async recordHeartbeat() {
      // noop
    },
  });

  const sessionTracker: SessionTracker = {
    machineId: "b_test",
    sessionId: "s_test",
    deviceSessionId: "ds_test",
    transportSessionId: "ts_ws",
    drainState: "active",
    lastHeartbeat: Date.now(),
    socket: socket as never,
    supportsEnvelopeBinary: true,
    supportsStreamFrames: true,
    streamFamilies: new Set(["localhost_http_proxy"]),
  };
  sessions.set("b_test", sessionTracker);
  Reflect.set(connection, "tracker", sessionTracker);
  Reflect.set(connection, "state", {
    kind: "connected",
    machineId: "b_test",
    sessionId: "s_test",
    hello: {
      capabilities: {
        sessions: true,
        terminal: true,
        bud_envelope: {
          version: 1,
          websocket_binary: true,
          stream_frames: true,
        },
      },
    },
  });

  const chunks: Buffer[] = [];
  const sentFrames: Record<string, unknown>[] = [];
  const dataTracker: DataPlaneSessionTracker = {
    machineId: "b_test",
    deviceSessionId: "ds_test",
    controlTransportSessionId: "ts_ws",
    transportSessionId: "ts_ws",
    transportKind: "websocket",
    role: "control_data",
    drainState: "active",
    lastSeenAt: Date.now(),
    streams: new Set(["localhost_http_proxy"]),
    framesReceived: 0,
    bytesReceived: 0,
    runtimeStreams: new Map(),
    maxChunkBytes: 16 * 1024,
    initialCreditBytes: 1024 * 1024,
    maxInFlightBytes: 1024 * 1024,
    sendFrame(frame) {
      sentFrames.push(frame);
    },
    isActive() {
      return true;
    },
  };
  registerActiveDataPlaneSessionTracker(dataTracker);
  registerDataPlaneRuntimeStream(dataTracker, {
    streamId: "st_test",
    streamType: "localhost_http_proxy",
    initialReceiveCreditBytes: 16,
    onData(chunk) {
      chunks.push(chunk);
    },
  });

  const handleRaw = Reflect.get(connection, "handleRaw") as (raw: string) => Promise<void>;
  await handleRaw.call(
    connection,
    JSON.stringify({
      proto: "0.1",
      type: "stream_data",
      id: "msg_stream_data",
      ts: 1777132800000,
      ext: {},
      stream_id: "st_test",
      stream_type: "localhost_http_proxy",
      offset: 0,
      data: Buffer.from("hello").toString("base64"),
      end_stream: false,
    }),
  );

  assert.deepEqual(chunks.map((chunk) => chunk.toString("utf8")), ["hello"]);
  assert.deepEqual(sentFrames.map((frame) => frame.type), ["stream_credit"]);
});

test("WebSocket stream frame dispatch is not blocked by activity heartbeat writes", async (t) => {
  t.after(() => {
    sessions.clear();
    dataPlaneSessions.clear();
  });
  sessions.clear();
  dataPlaneSessions.clear();

  const socket = createSocket();
  const connection = new BudConnection(createServer() as never, socket as never, {
    async rejectPendingRequestsForMachine() {
      // noop
    },
  } as never);
  let releaseHeartbeat!: () => void;
  const heartbeatCanFinish = new Promise<void>((resolve) => {
    releaseHeartbeat = resolve;
  });
  Reflect.set(connection, "daemonStateStore", {
    async recordHeartbeat() {
      await heartbeatCanFinish;
    },
    async transitionStream() {
      // noop
    },
    async appendAuditEvent() {
      // noop
    },
  });

  const sessionTracker: SessionTracker = {
    machineId: "b_test",
    sessionId: "s_test",
    deviceSessionId: "ds_test",
    transportSessionId: "ts_ws",
    drainState: "active",
    lastHeartbeat: Date.now(),
    socket: socket as never,
    supportsEnvelopeBinary: true,
    supportsStreamFrames: true,
    streamFamilies: new Set(["localhost_http_proxy"]),
  };
  sessions.set("b_test", sessionTracker);
  Reflect.set(connection, "tracker", sessionTracker);
  Reflect.set(connection, "state", {
    kind: "connected",
    machineId: "b_test",
    sessionId: "s_test",
    hello: {
      capabilities: {
        sessions: true,
        terminal: true,
        bud_envelope: {
          version: 1,
          websocket_binary: true,
          stream_frames: true,
        },
      },
    },
  });

  const resetFrames: unknown[] = [];
  const closeFrames: unknown[] = [];
  const sentFrames: Record<string, unknown>[] = [];
  const dataTracker: DataPlaneSessionTracker = {
    machineId: "b_test",
    deviceSessionId: "ds_test",
    controlTransportSessionId: "ts_ws",
    transportSessionId: "ts_ws",
    transportKind: "websocket",
    role: "control_data",
    drainState: "active",
    lastSeenAt: Date.now(),
    streams: new Set(["localhost_http_proxy"]),
    framesReceived: 0,
    bytesReceived: 0,
    runtimeStreams: new Map(),
    maxChunkBytes: 16 * 1024,
    initialCreditBytes: 1024 * 1024,
    maxInFlightBytes: 1024 * 1024,
    sendFrame(frame) {
      sentFrames.push(frame);
    },
    isActive() {
      return true;
    },
  };
  registerActiveDataPlaneSessionTracker(dataTracker);
  registerDataPlaneRuntimeStream(dataTracker, {
    streamId: "st_test",
    streamType: "localhost_http_proxy",
    initialReceiveCreditBytes: 16,
    onReset(frame) {
      resetFrames.push(frame);
    },
    onClose(frame) {
      closeFrames.push(frame);
    },
  });

  const handleRaw = Reflect.get(connection, "handleRaw") as (raw: string) => Promise<void>;
  const dataPromise = handleRaw.call(
    connection,
    JSON.stringify({
      proto: "0.1",
      type: "stream_data",
      id: "msg_stream_data",
      ts: 1777132800000,
      ext: {},
      stream_id: "st_test",
      stream_type: "localhost_http_proxy",
      offset: 0,
      data: Buffer.from("hello").toString("base64"),
      end_stream: false,
    }),
  );
  const closePromise = handleRaw.call(
    connection,
    JSON.stringify({
      proto: "0.1",
      type: "stream_close",
      id: "msg_stream_close",
      ts: 1777132800001,
      ext: {},
      stream_id: "st_test",
      final_offset: 5,
    }),
  );

  await closePromise;

  assert.deepEqual(resetFrames, []);
  assert.equal(closeFrames.length, 1);
  assert.deepEqual(sentFrames.map((frame) => frame.type), ["stream_credit"]);

  releaseHeartbeat();
  await dataPromise;
});

function binaryEnvelopeHello() {
  return {
    proto: "0.1",
    type: "hello",
    id: "msg_hello",
    ts: 1777132800000,
    ext: {},
    name: "bud-test",
    os: "darwin",
    arch: "arm64",
    capabilities: {
      sessions: true,
      terminal: true,
      bud_envelope: {
        version: 1,
        websocket_binary: true,
        stream_frames: true,
      },
    },
  };
}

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

function encodeVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(fieldNumber << 3), encodeVarint(value)]);
}

function encodeVarint(value: number): Buffer {
  const chunks: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    chunks.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  chunks.push(remaining);
  return Buffer.from(chunks);
}

test("terminal frames from a socket authenticated as a different machine are dropped (S-C1)", async () => {
  const { TerminalSessionManager } = await import("../runtime/terminal-session-manager.js");
  const emitted: Array<Record<string, unknown>> = [];
  const manager = new TerminalSessionManager(
    createServer().log as never,
    {
      emit(_sessionId: string, event: Record<string, unknown>) {
        emitted.push(event);
      },
    } as never,
  );
  Reflect.set(manager, "sessionStore", {
    async getSession(sessionId: string) {
      return {
        sessionId,
        threadId: "thread-1",
        machineId: "b_owner",
        instanceId: null,
        state: "active",
        cols: 200,
        rows: 50,
        cwd: null,
        createdAt: new Date(),
        startedAt: null,
        lastActivityAt: null,
        outputLogBytes: 0,
        createdByUserId: "user-1",
        tenantId: null,
      };
    },
    async updateStatus() {
      throw new Error("updateStatus must not run for cross-bud frames");
    },
    async updateCwd() {
      throw new Error("updateCwd must not run for cross-bud frames");
    },
    async markClosed() {
      throw new Error("markClosed must not run for cross-bud frames");
    },
  });
  let outputIngests = 0;
  Reflect.set(manager, "outputStore", {
    async handleTerminalOutput() {
      outputIngests += 1;
    },
  });
  let resolvedResults = 0;
  Reflect.set(manager, "requestDispatcher", {
    async handleSendResult() {
      resolvedResults += 1;
    },
    async handleObserveResult() {
      resolvedResults += 1;
    },
  });

  const socket = createSocket();
  const connection = new BudConnection(createServer() as never, socket as never, manager);
  Reflect.set(connection, "state", {
    kind: "connected",
    machineId: "b_intruder",
    sessionId: "s_intruder",
    hello: binaryEnvelopeHello(),
  });

  const handleRaw = Reflect.get(connection, "handleRaw") as (raw: string) => Promise<void>;
  const base = { proto: "0.3", id: "msg_t", ts: 1777132800000, ext: {}, session_id: "sess_victim" };
  await handleRaw.call(
    connection,
    JSON.stringify({
      ...base,
      type: "terminal_output",
      data: Buffer.from("stolen").toString("base64"),
      byte_offset: 0,
    }),
  );
  await handleRaw.call(
    connection,
    JSON.stringify({
      ...base,
      type: "terminal_event",
      event: "command_finished",
      data: { command_id: "cmd_1", exit_code: 0, duration_ms: 1, output_byte_start: 0, output_byte_end: 1 },
    }),
  );
  await handleRaw.call(
    connection,
    JSON.stringify({
      ...base,
      type: "terminal_send_result",
      request_id: "send_1",
      dispatched: true,
      outcome: null,
      error: null,
    }),
  );

  assert.equal(outputIngests, 0);
  assert.equal(resolvedResults, 0);
  assert.equal(emitted.length, 0);
});

test("terminal_observe_result frames thread ring_next_offset through to the dispatcher", async () => {
  const { TerminalSessionManager } = await import("../runtime/terminal-session-manager.js");
  const manager = new TerminalSessionManager(
    createServer().log as never,
    {
      emit() {
        // noop
      },
    } as never,
  );
  Reflect.set(manager, "sessionStore", {
    async getSession(sessionId: string) {
      return {
        sessionId,
        threadId: "thread-1",
        machineId: "b_owner",
        instanceId: null,
        state: "active",
        cols: 200,
        rows: 50,
        cwd: null,
        createdAt: new Date(),
        startedAt: null,
        lastActivityAt: null,
        outputLogBytes: 0,
        createdByUserId: "user-1",
        tenantId: null,
      };
    },
  });
  const observePayloads: Array<Record<string, unknown>> = [];
  Reflect.set(manager, "requestDispatcher", {
    async handleObserveResult(_sessionId: string, payload: Record<string, unknown>) {
      observePayloads.push(payload);
    },
  });

  const socket = createSocket();
  const connection = new BudConnection(createServer() as never, socket as never, manager);
  Reflect.set(connection, "state", {
    kind: "connected",
    machineId: "b_owner",
    sessionId: "s_owner",
    hello: binaryEnvelopeHello(),
  });

  const handleRaw = Reflect.get(connection, "handleRaw") as (raw: string) => Promise<void>;
  await handleRaw.call(
    connection,
    JSON.stringify({
      proto: "0.3",
      id: "msg_obs",
      ts: 1777132800000,
      ext: {},
      type: "terminal_observe_result",
      session_id: "sess_owner",
      request_id: "obs_1",
      view: "screen",
      output: Buffer.from("hello", "utf-8").toString("base64"),
      lines_captured: 5,
      changed: true,
      mode: "shell",
      integration: "osc133",
      alt_screen: false,
      ring_next_offset: 84213,
      error: null,
    }),
  );

  assert.equal(observePayloads.length, 1);
  assert.equal(observePayloads[0]?.requestId, "obs_1");
  assert.equal(observePayloads[0]?.ringNextOffset, 84213);

  // ring_next_offset stays optional: older daemons omitting it still parse.
  await handleRaw.call(
    connection,
    JSON.stringify({
      proto: "0.3",
      id: "msg_obs2",
      ts: 1777132800001,
      ext: {},
      type: "terminal_observe_result",
      session_id: "sess_owner",
      request_id: "obs_2",
      view: "screen",
      output: Buffer.from("hello", "utf-8").toString("base64"),
      lines_captured: 5,
      error: null,
    }),
  );

  assert.equal(observePayloads.length, 2);
  assert.equal(observePayloads[1]?.requestId, "obs_2");
  assert.equal("ringNextOffset" in (observePayloads[1] ?? {}), false);
});

test("terminal frames on an unauthenticated socket are dropped before any session access", async () => {
  const probe = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "then") {
          return undefined;
        }
        return () => {
          throw new Error(`terminal manager must not be reached pre-hello (${String(property)})`);
        };
      },
    },
  );

  const socket = createSocket();
  const connection = new BudConnection(createServer() as never, socket as never, probe as never);

  const handleRaw = Reflect.get(connection, "handleRaw") as (raw: string) => Promise<void>;
  const base = { proto: "0.3", id: "msg_t", ts: 1777132800000, ext: {}, session_id: "sess_x" };
  await handleRaw.call(
    connection,
    JSON.stringify({ ...base, type: "terminal_output", data: "aGk=", byte_offset: 0 }),
  );
  await handleRaw.call(
    connection,
    JSON.stringify({ ...base, type: "terminal_event", event: "settled", data: { mode: "tui", quiet_ms: 200 } }),
  );
  await handleRaw.call(
    connection,
    JSON.stringify({
      ...base,
      type: "terminal_send_result",
      request_id: "send_1",
      dispatched: true,
      outcome: null,
      error: null,
    }),
  );
  await handleRaw.call(
    connection,
    JSON.stringify({
      ...base,
      type: "terminal_observe_result",
      request_id: "obs_1",
      view: "screen",
      output: "",
      lines_captured: 0,
      error: null,
    }),
  );
  await handleRaw.call(connection, JSON.stringify({ ...base, type: "terminal_status", state: "ready" }));
});

test("dev enrollment bypass needs an owner, and enrolls a machine with a Bud granted it by default", async (t) => {
  const previous = { token: config.devTokenBypass, owner: config.devTokenBypassOwner };
  t.after(() => {
    config.devTokenBypass = previous.token;
    config.devTokenBypassOwner = previous.owner;
    mock.restoreAll();
  });
  config.devTokenBypass = "dev-bypass-token";

  const writes: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const transaction = mock.method(db, "transaction", (async (callback: (tx: unknown) => Promise<unknown>) => callback({
    // createBud reads the owner's other Buds to pick the next accent.
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert(table: unknown) {
      return {
        values(values: Record<string, unknown>) {
          writes.push({ table, values });
          const done = Promise.resolve(undefined);
          return {
            onConflictDoUpdate: () => done,
            returning: async () => [values],
            then: done.then.bind(done),
          };
        },
      };
    },
  })) as never);

  const enroll = async (token: string) => {
    const socket = createSocket();
    const online: string[] = [];
    const connection = new BudConnection(createServer() as never, socket as never, {
      async rejectPendingRequestsForMachine() {
        // noop
      },
      async emitMachineOnlineForSessions(machineId: string) {
        online.push(machineId);
      },
    } as never);
    const registered: string[] = [];
    Reflect.set(connection, "registerSession", async (machineId: string) => {
      registered.push(machineId);
    });
    const handleRaw = Reflect.get(connection, "handleRaw") as (raw: string) => Promise<void>;
    await handleRaw.call(connection, JSON.stringify({ ...binaryEnvelopeHello(), installation_id: "install-dev", token }));
    return {
      socket, online, registered,
      // Pre-auth errors go out as JSON text; the hello_ack uses the binary envelope.
      frames: socket.sentFrames.map((frame) => typeof frame === "string"
        ? JSON.parse(frame) as Record<string, unknown>
        : decodeLegacyJsonFrame(frame) as Record<string, unknown>),
    };
  };

  // Without an owner there is nobody to own the machine: refused, nothing written.
  config.devTokenBypassOwner = "";
  const ownerless = await enroll("dev-bypass-token");
  assert.equal(ownerless.socket.readyState, 3);
  assert.deepEqual(ownerless.frames.map((frame) => [frame.type, frame.code]), [["error", "AUTH_FAILED"]]);
  assert.match(ownerless.frames[0]!.message as string, /DEV_BUD_TOKEN_BYPASS_OWNER/);
  // A token that is not the bypass token is refused whether or not an owner is configured.
  config.devTokenBypassOwner = "user-dev";
  const wrongToken = await enroll("some-other-token");
  assert.equal(wrongToken.socket.readyState, 3);
  assert.deepEqual(wrongToken.frames.map((frame) => [frame.type, frame.code]), [["error", "AUTH_FAILED"]]);
  assert.equal(transaction.mock.callCount(), 0);
  assert.deepEqual([ownerless.registered, wrongToken.registered, writes], [[], [], []]);

  // With an owner: a machine owned by that user, a Bud of theirs made from it, and a default grant.
  const enrolled = await enroll("dev-bypass-token");
  assert.equal(enrolled.socket.readyState, 1);
  assert.deepEqual(writes.map((write) => write.table), [machineTable, budTable, budMachineTable]);
  const [machine, bud, grant] = writes.map((write) => write.values);
  assert.match(String(machine!.machineId), /^m_/);
  assert.deepEqual([machine!.createdByUserId, machine!.installationId, machine!.name, machine!.status],
    ["user-dev", "install-dev", "bud-test", "online"]);
  assert.match(String(bud!.budId), /^bud_/);
  assert.deepEqual([bud!.createdByUserId, bud!.name, bud!.originMachineId], ["user-dev", "bud-test", machine!.machineId]);
  assert.deepEqual(grant, {
    budId: bud!.budId, machineId: machine!.machineId, isDefault: true, tenantId: null, createdByUserId: "user-dev",
  });
  assert.deepEqual([enrolled.registered, enrolled.online], [[machine!.machineId], [machine!.machineId]]);
  // `hello_ack` travels as a typed envelope here, where the id is a numbered
  // field: each daemon decodes it under its own name for it.
  const [ack] = enrolled.frames;
  assert.equal(ack!.type, "hello_ack");
  assert.equal(ack!.machine_id, machine!.machineId);
  assert.equal(ack!.device_secret, machine!.deviceSecret);
});
