import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";
import WebSocket from "ws";
import { PROTO_VERSION } from "../config.js";
import { db } from "../db/client.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import {
  dataPlaneSessions,
  registerActiveDataPlaneSessionTracker,
} from "../transport/data-plane-router.js";
import { websocketDaemonTransportRouter } from "../transport/websocket-daemon-router.js";
import { mockDurableState } from "./durable-state-fake.js";
import { ownerAccessor, type GuestStreamGuard } from "./proxy-accessor.js";
import { LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE } from "./proxy-session.js";
import { openProxiedSiteWebSocketEdge } from "./proxy-ws-edge.js";
import {
  clearProxyWebSocketRuntimeSessionsForTests,
  countActiveProxyWebSocketRuntimeSessionsForShare,
  handleProxyWebSocketClose,
  handleProxyWebSocketMessage,
  handleProxyWebSocketOpenResult,
} from "./proxy-ws-runtime.js";

// The stored operation and stream rows of a proxied WebSocket end in a terminal
// state however it closes. The rows are held in memory under the state store's
// own transition rules, so a transition the store refuses fails the test.

test("a disabled site refuses owner WebSocket setup before dispatch", async (t) => {
  const h = harness(t, false);
  const socket = new FakeSocket();
  await openProxiedSiteWebSocketEdge({
    accessor: ownerAccessor({ userId: "user-1" } as never),
    site: SITE as never,
    transportStatus: TRANSPORT as never,
    request: { url: "/socket", headers: {} } as never,
    socket: socket as never,
  });
  assert.equal(socket.closes[0]?.code, 1008);
  assert.equal(h.frames.some((frame) => frame.type === "proxy_ws_open"), false);
  assert.equal(h.site.activeStreamId, null);
  assert.deepEqual([...h.durable.streams.values()], ["reset"]);
  assert.deepEqual([...h.durable.operations.values()], ["rejected"]);
  assert.deepEqual(h.durable.refused, []);
});

test("a WebSocket the machine closes normally ends succeeded and closed", async (t) => {
  const h = harness(t);
  const { operationId, streamId } = await h.open();
  assert.deepEqual([h.durable.operations.get(operationId), h.durable.streams.get(streamId)], ["running", "open"]);
  handleProxyWebSocketClose({ ...envelope("proxy_ws_close"), ws_session_id: streamId, code: 1000 });
  await waitFor(() => h.durable.operations.get(operationId) === "succeeded" ? true : null);
  assert.equal(h.durable.streams.get(streamId), "closed");
  assert.deepEqual(h.durable.refused, []);

  // The machine gets the query and the subprotocols; the operation and audit rows do not.
  const asked = h.frames.find((frame) => frame.type === "proxy_ws_open") as { path: string; protocols: string[] };
  assert.deepEqual([asked.path, asked.protocols], ["/socket?key=app-secret-2", ["bearer", "app-secret-3"]]);
  const stored = JSON.stringify(h.durable.records);
  assert.equal(/app-secret|bearer/.test(stored), false);
  const opened = h.durable.records.find((record) => (record as { eventType?: string }).eventType === "proxy.websocket_open") as { eventData: Record<string, unknown> };
  assert.deepEqual([opened.eventData.path, opened.eventData.has_query, opened.eventData.subprotocol_count, opened.eventData.subprotocol_selected],
    ["/socket", true, 2, true]);
});

test("a WebSocket whose browser left during admission is not registered or opened", async (t) => {
  const h = harness(t);
  const socket = new FakeSocket();
  socket.readyState = WebSocket.CLOSED;
  await openProxiedSiteWebSocketEdge({
    accessor: { kind: "guest", ownerUserId: "user-1", shareId: "pss_1", guestSessionId: "psg_1", guard: h.guard },
    site: SITE as never,
    transportStatus: TRANSPORT as never,
    request: { url: "/socket", headers: {} } as never,
    socket: socket as never,
  });
  assert.equal(countActiveProxyWebSocketRuntimeSessionsForShare("pss_1"), 0);
  assert.equal(h.frames.length, 0);
  assert.equal(h.durable.operations.size, 0);
});

test("a guest's WebSocket ended by its share ends failed and reset, at any point of the handshake", async (t) => {
  const h = harness(t);

  // Open, then revoked.
  const opened = await h.open();
  h.cancel("share_revoked");
  await waitFor(() => h.durable.operations.get(opened.operationId) === "failed" ? true : null);
  assert.equal(h.durable.streams.get(opened.streamId), "reset");
  assert.deepEqual(h.socket.closes.map((close) => close.code), [1008]);

  // Open, then over its daily bytes on a message from the machine.
  const capped = await h.open();
  h.allowBytes(false);
  handleProxyWebSocketMessage({ ...envelope("proxy_ws_message"), ws_session_id: capped.streamId, message_type: "text", data: "hello" });
  await waitFor(() => h.durable.operations.get(capped.operationId) === "failed" ? true : null);
  assert.equal(h.durable.streams.get(capped.streamId), "reset");
  h.allowBytes(true);

  // Revoked before the machine answered: never accepted, so rejected.
  const early = await h.offer();
  h.cancel("share_revoked");
  await early.done;
  assert.equal(h.durable.operations.get(early.operationId), "rejected");
  assert.equal(h.durable.streams.get(early.streamId), "reset");

  // Revoked while the open is being recorded: the audit write is held, the rows
  // are already running and open, and the close must still end them.
  const racing = await h.offer();
  let releaseAudit: () => void = () => undefined;
  h.holdOpenAudit(new Promise<void>((resolve) => { releaseAudit = resolve; }));
  h.accept(racing.streamId);
  await waitFor(() => h.durable.operations.get(racing.operationId) === "running" ? true : null);
  h.cancel("share_revoked");
  await waitFor(() => h.durable.operations.get(racing.operationId) === "failed" ? true : null);
  assert.equal(h.durable.streams.get(racing.streamId), "reset");
  const sentBefore = h.frames.length;
  releaseAudit();
  await racing.done;
  // Nothing is started for a socket that closed meanwhile, and its rows stay ended.
  assert.equal(h.frames.length, sentBefore);
  assert.deepEqual([h.durable.operations.get(racing.operationId), h.durable.streams.get(racing.streamId)], ["failed", "reset"]);

  assert.deepEqual(h.durable.refused, []);
});

test("a WebSocket whose message the transport refuses ends failed and reset", async (t) => {
  const h = harness(t);
  const { operationId, streamId } = await h.open();
  h.refuseFrames(true);
  h.socket.emit("message", Buffer.from("hello"), false);
  assert.deepEqual(h.socket.closes.map((close) => close.code), [1011]);
  await waitFor(() => h.durable.operations.get(operationId) === "failed" ? true : null);
  assert.equal(h.durable.streams.get(streamId), "reset");
  assert.deepEqual(h.durable.refused, []);
});

test("a browser that leaves during setup is not left as the site's active stream", async (t) => {
  const h = harness(t);
  // Stream creation is held; the browser closes; then setup names the site's active stream.
  let releaseStream: () => void = () => undefined;
  const create = DaemonStateStore.prototype.createStream;
  let streamId = "";
  mock.method(DaemonStateStore.prototype, "createStream", async function (this: DaemonStateStore, row: { streamId: string }) {
    streamId = row.streamId;
    await new Promise<void>((resolve) => { releaseStream = resolve; });
    return create.call(this, row as never);
  });
  const socket = new FakeSocket();
  const done = openProxiedSiteWebSocketEdge({
    accessor: ownerAccessor({ userId: "user-1" } as never),
    site: SITE as never,
    transportStatus: TRANSPORT as never,
    request: { url: "/socket", headers: {} } as never,
    socket: socket as never,
  });
  await waitFor(() => streamId || null);
  socket.readyState = WebSocket.CLOSED;
  socket.emit("close", 1001, Buffer.alloc(0));
  releaseStream();
  await done;
  assert.equal(h.site.activeStreamId, null);
  assert.equal(h.durable.streams.get(streamId), "reset");
  assert.equal(h.frames.filter((frame) => frame.type === "proxy_ws_open").length, 0);
  assert.deepEqual(h.durable.refused, []);
});

test("a socket that closed during setup does not take the site's active stream from a newer one", async (t) => {
  const h = harness(t);
  // The first socket's stream creation is held, and it closes; a second opens in full.
  let releaseFirst: () => void = () => undefined;
  const create = DaemonStateStore.prototype.createStream;
  let firstStreamId = "";
  mock.method(DaemonStateStore.prototype, "createStream", async function (this: DaemonStateStore, row: { streamId: string }) {
    if (!firstStreamId) {
      firstStreamId = row.streamId;
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
    }
    return create.call(this, row as never);
  });
  const first = new FakeSocket();
  const firstDone = openProxiedSiteWebSocketEdge({
    accessor: ownerAccessor({ userId: "user-1" } as never),
    site: SITE as never,
    transportStatus: TRANSPORT as never,
    request: { url: "/socket", headers: {} } as never,
    socket: first as never,
  });
  await waitFor(() => firstStreamId || null);
  first.readyState = WebSocket.CLOSED;
  first.emit("close", 1001, Buffer.alloc(0));
  const second = await h.open();
  assert.equal(h.site.activeStreamId, second.streamId);
  releaseFirst();
  await firstDone;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.site.activeStreamId, second.streamId);
  assert.equal(h.durable.streams.get(firstStreamId), "reset");
  assert.equal(h.durable.streams.get(second.streamId), "open");
  // Closing the newer one clears it: the site names no stream.
  handleProxyWebSocketClose({ ...envelope("proxy_ws_close"), ws_session_id: second.streamId, code: 1000 });
  await waitFor(() => h.site.activeStreamId === null ? true : null);
});

/** The stream ids a query condition names. */
function streamIdsIn(condition: unknown, seen = new Set<unknown>()): string[] {
  if (typeof condition === "string") return condition.startsWith("st_") ? [condition] : [];
  if (!condition || typeof condition !== "object" || seen.has(condition)) return [];
  seen.add(condition);
  const chunks = (condition as { queryChunks?: unknown[] }).queryChunks;
  const value = (condition as { value?: unknown }).value;
  return [...(chunks ?? []).flatMap((chunk) => streamIdsIn(chunk, seen)), ...streamIdsIn(value, seen)];
}

type TestContext = { after(fn: () => void): void };

function harness(t: TestContext, siteEnabled = true) {
  t.after(() => {
    dataPlaneSessions.clear();
    clearProxyWebSocketRuntimeSessionsForTests();
    mock.restoreAll();
  });
  dataPlaneSessions.clear();
  // The site row's active stream. Naming it sets `activeStreamId`; the clear is
  // conditional on the stream id it names, as in SQL.
  const site: { activeStreamId: string | null } = { activeStreamId: null };
  mock.method(db, "update", () => ({
    set: (value: { activeStreamId?: string | null }) => ({
      where: (condition: unknown) => {
        if (typeof value.activeStreamId === "string") {
          if (!siteEnabled) return Promise.resolve({ rowCount: 0 });
          site.activeStreamId = value.activeStreamId;
        } else if (value.activeStreamId === null && site.activeStreamId !== null && streamIdsIn(condition).includes(site.activeStreamId)) {
          site.activeStreamId = null;
        }
        return Promise.resolve({ rowCount: 1 });
      },
    }),
  }) as never);
  const durable = mockDurableState();
  let openAudit: Promise<void> = Promise.resolve();
  mock.method(DaemonStateStore.prototype, "appendAuditEvent", (event: { eventType: string }) => {
    durable.records.push(event);
    return event.eventType === "proxy.websocket_open" ? openAudit : Promise.resolve();
  });
  const frames: Record<string, unknown>[] = [];
  let refuse = false;
  mock.method(websocketDaemonTransportRouter, "sendFrameToMachine", (_machineId: string, payload: Record<string, unknown>) => {
    if (refuse) return false;
    frames.push(payload);
    return true;
  });
  registerActiveDataPlaneSessionTracker({
    machineId: SITE.machineId,
    deviceSessionId: "ds_test",
    controlTransportSessionId: "ts_control_data",
    transportSessionId: "ts_control_data",
    transportKind: "websocket",
    role: "control_data",
    drainState: "active",
    lastSeenAt: Date.now(),
    streams: new Set([LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE]),
    framesReceived: 0,
    bytesReceived: 0,
    runtimeStreams: new Map(),
    maxChunkBytes: 16 * 1024,
    initialCreditBytes: 1024 * 1024,
    maxInFlightBytes: 1024 * 1024,
    sendFrame: async (frame) => { frames.push(frame as Record<string, unknown>); },
    isActive: () => true,
  });

  let cancel: (reason: string) => void = () => undefined;
  let bytesAllowed = true;
  let socket = new FakeSocket();
  const guard: GuestStreamGuard = {
    expiresAt: null,
    track: (end) => { cancel = end; return () => undefined; },
    stillAllowed: async () => true,
    countBytes: () => bytesAllowed,
  };
  /** Start a socket and wait until the machine has been asked to open it. */
  const offer = async () => {
    socket = new FakeSocket();
    const asked = frames.filter((frame) => frame.type === "proxy_ws_open").length;
    const done = openProxiedSiteWebSocketEdge({
      accessor: { kind: "guest", ownerUserId: "user-1", shareId: "pss_1", guestSessionId: "psg_1", guard },
      site: SITE as never,
      transportStatus: TRANSPORT as never,
      // The app's own URL and subprotocol data: forwarded to the machine, never stored.
      request: { url: "/socket?key=app-secret-2", headers: { "sec-websocket-protocol": "bearer, app-secret-3" } } as never,
      socket: socket as never,
    });
    const frame = await waitFor(() => frames.filter((sent) => sent.type === "proxy_ws_open")[asked] ?? null);
    return { done, operationId: frame.operation_id as string, streamId: frame.ws_session_id as string };
  };
  const accept = (streamId: string) => {
    handleProxyWebSocketOpenResult({ ...envelope("proxy_ws_open_result"), ws_session_id: streamId, accepted: true,
      selected_protocol: "app-secret-3" });
  };
  return {
    durable,
    frames,
    guard,
    site,
    refuseFrames: (refused: boolean) => { refuse = refused; },
    get socket() { return socket; },
    cancel: (reason: string) => cancel(reason),
    allowBytes: (allowed: boolean) => { bytesAllowed = allowed; },
    holdOpenAudit: (until: Promise<void>) => { openAudit = until; },
    offer,
    accept,
    open: async () => {
      const offered = await offer();
      accept(offered.streamId);
      await offered.done;
      return offered;
    },
  };
}

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly sent: unknown[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  send(data: unknown): void { this.sent.push(data); }
  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = WebSocket.CLOSED;
  }
  terminate(): void { this.readyState = WebSocket.CLOSED; }
}

function envelope<T extends string>(type: T) {
  return { proto: PROTO_VERSION, type, id: "msg", ts: Date.now(), ext: {} };
}

const TRANSPORT = {
  available: true,
  code: null,
  message: null,
  deviceSessionId: "ds_test",
  controlTransportSessionId: "ts_control_data",
  dataTransportSessionId: "ts_control_data",
  transportKind: "websocket",
  role: "control_data",
  health: { status: "healthy", score: 100, reason: null, checkedAt: null },
  selectionReason: "test",
  candidateTransports: [],
};

const SITE = {
  proxiedSiteId: "site_ws_test",
  machineId: "machine-ws-1",
  auditCorrelationId: "psc_ws_test",
  targetHost: "127.0.0.1",
  targetPort: 5173,
  expiresAt: new Date(Date.now() + 60_000),
  createdByUserId: "user-1",
};

async function waitFor<T>(read: () => T | null, timeoutMs = 1_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for condition");
}
