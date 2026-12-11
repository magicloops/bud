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
import type { GuestStreamGuard } from "./proxy-accessor.js";
import { LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE } from "./proxy-session.js";
import { openProxiedSiteWebSocketEdge } from "./proxy-ws-edge.js";
import {
  clearProxyWebSocketRuntimeSessionsForTests,
  handleProxyWebSocketClose,
  handleProxyWebSocketMessage,
  handleProxyWebSocketOpenResult,
} from "./proxy-ws-runtime.js";

// The stored operation and stream rows of a proxied WebSocket end in a terminal
// state however it closes. The rows are held in memory under the state store's
// own transition rules, so a transition the store refuses fails the test.

test("a WebSocket the machine closes normally ends succeeded and closed", async (t) => {
  const h = harness(t);
  const { operationId, streamId } = await h.open();
  assert.deepEqual([h.durable.operations.get(operationId), h.durable.streams.get(streamId)], ["running", "open"]);
  handleProxyWebSocketClose({ ...envelope("proxy_ws_close"), ws_session_id: streamId, code: 1000 });
  await waitFor(() => h.durable.operations.get(operationId) === "succeeded" ? true : null);
  assert.equal(h.durable.streams.get(streamId), "closed");
  assert.deepEqual(h.durable.refused, []);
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

type TestContext = { after(fn: () => void): void };

function harness(t: TestContext) {
  t.after(() => {
    dataPlaneSessions.clear();
    clearProxyWebSocketRuntimeSessionsForTests();
    mock.restoreAll();
  });
  dataPlaneSessions.clear();
  mock.method(db, "update", () => ({ set: () => ({ where: () => Promise.resolve([]) }) }) as never);
  const durable = mockDurableState();
  let openAudit: Promise<void> = Promise.resolve();
  mock.method(DaemonStateStore.prototype, "appendAuditEvent", (event: { eventType: string }) =>
    event.eventType === "proxy.websocket_open" ? openAudit : Promise.resolve());
  const frames: Record<string, unknown>[] = [];
  mock.method(websocketDaemonTransportRouter, "sendFrameToMachine", (_machineId: string, payload: Record<string, unknown>) => {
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
      request: { url: "/socket", headers: {} } as never,
      socket: socket as never,
    });
    const frame = await waitFor(() => frames.filter((sent) => sent.type === "proxy_ws_open")[asked] ?? null);
    return { done, operationId: frame.operation_id as string, streamId: frame.ws_session_id as string };
  };
  const accept = (streamId: string) => {
    handleProxyWebSocketOpenResult({ ...envelope("proxy_ws_open_result"), ws_session_id: streamId, accepted: true });
  };
  return {
    durable,
    frames,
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
