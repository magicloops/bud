import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test, { mock } from "node:test";
import { config, PROTO_VERSION } from "../config.js";
import { db } from "../db/client.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import { mockDurableState } from "./durable-state-fake.js";
import {
  dataPlaneSessions,
  resetRuntimeStreamsForDataPlaneTracker,
} from "../transport/data-plane-router.js";
import { websocketDaemonTransportRouter } from "../transport/websocket-daemon-router.js";
import {
  buildProxyRequestBody,
  buildProxyRequestHeaders,
  filterProxyResponseSetCookies,
  openProxiedSiteEdgeStream,
} from "./proxy-edge.js";
import { registerHttpDataPlaneForTest } from "./web-view-fixtures.js";
import { ownerAccessor } from "./proxy-accessor.js";
import { getProxyRuntimeStream, handleProxyOpenResult } from "./proxy-runtime.js";

test("proxy request body builder preserves buffered bodies for mutation methods", () => {
  const json = buildProxyRequestBody(
    {
      headers: { "content-type": "application/json" },
      body: { name: "Bud" },
    } as never,
    "POST",
  );

  assert.equal(json.ok, true);
  assert.equal(json.ok ? json.body.toString("utf-8") : "", "{\"name\":\"Bud\"}");

  const binary = buildProxyRequestBody(
    {
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from([1, 2, 3]),
    } as never,
    "PATCH",
  );

  assert.equal(binary.ok, true);
  assert.deepEqual(json.ok && binary.ok ? [...binary.body] : [], [1, 2, 3]);
});

test("proxy request body builder ignores GET and rejects unavailable declared bodies", () => {
  const get = buildProxyRequestBody(
    {
      headers: { "content-length": "100" },
      body: Buffer.from("ignored"),
    } as never,
    "GET",
  );
  assert.equal(get.ok, true);
  assert.equal(get.ok ? get.body.byteLength : -1, 0);

  const missing = buildProxyRequestBody(
    {
      headers: { "content-length": "5" },
      body: undefined,
    } as never,
    "POST",
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.ok ? 0 : missing.statusCode, 400);
});

test("proxy request headers forward only endpoint-host local app cookies", () => {
  const endpointHost = buildProxyRequestHeaders(
    {
      accept: "text/html",
      authorization: "Bearer secret",
      cookie: [
        `${config.proxyViewerCookieName}=viewer-token`,
        "app_session=abc",
        "bud_proxy_other=reserved",
        "__Host-bud_proxy_viewer=reserved",
        "theme=dark",
      ].join("; "),
    },
    { allowLocalAppCookies: true },
  );

  assert.equal(endpointHost.ok, true);
  assert.deepEqual(endpointHost.ok ? endpointHost.headers : {}, {
    accept: "text/html",
    cookie: "app_session=abc; theme=dark",
  });

  const rawProxy = buildProxyRequestHeaders(
    {
      cookie: "app_session=abc",
    },
    { allowLocalAppCookies: false },
  );
  assert.equal(rawProxy.ok, true);
  assert.equal(rawProxy.ok ? rawProxy.headers.cookie : "unexpected", undefined);
});

test("proxy request headers reject oversized forwarded cookie sets", () => {
  const tooManyCookies = Array.from(
    { length: config.proxyLocalAppCookieMaxCount + 1 },
    (_, index) => `c${index}=v`,
  ).join("; ");
  const result = buildProxyRequestHeaders(
    { cookie: tooManyCookies },
    { allowLocalAppCookies: true },
  );

  assert.equal(result.ok, false);
  assert.equal(result.ok ? 200 : result.statusCode, 431);
  assert.equal(result.ok ? "" : result.payload.error, "proxy_cookie_count_exceeded");
});

test("proxy response set-cookie filtering keeps app cookies endpoint-host scoped", () => {
  const filtered = filterProxyResponseSetCookies(
    [
      "app_session=abc; Domain=127.0.0.1; Path=/; HttpOnly; SameSite=Lax",
      `${config.proxyViewerCookieName}=evil; Path=/`,
      "bad=line\r\nSet-Cookie: injected=true; Path=/",
      "theme=dark; Max-Age=3600; Secure",
    ],
    { allowLocalAppCookies: true },
  );

  assert.deepEqual(filtered, [
    "app_session=abc; Path=/; HttpOnly; SameSite=Lax",
    "theme=dark; Max-Age=3600; Secure",
  ]);
  assert.deepEqual(
    filterProxyResponseSetCookies(["app_session=abc; Path=/"], {
      allowLocalAppCookies: false,
    }),
    [],
  );
});

test("proxy response set-cookie filtering caps forwarded app cookies", () => {
  const filtered = filterProxyResponseSetCookies(
    Array.from(
      { length: config.proxyLocalAppCookieMaxCount + 1 },
      (_, index) => `c${index}=v; Path=/`,
    ),
    { allowLocalAppCookies: true },
  );

  assert.equal(filtered.length, config.proxyLocalAppCookieMaxCount);
});

test("proxied HTTP edge stream cleans up when data-plane carrier resets after open", async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  dataPlaneSessions.clear();

  const updates: unknown[] = [];
  mockDbUpdate(updates);
  mockDaemonStateStore();
  const controlFrames: Record<string, unknown>[] = [];
  const dataFrames: Record<string, unknown>[] = [];
  mock.method(websocketDaemonTransportRouter, "sendFrameToMachine", (_machineId: string, payload: Record<string, unknown>) => {
    controlFrames.push(payload);
    return true;
  });
  const tracker = registerHttpDataPlaneForTest(PROXIED_SITE_ROW.machineId, dataFrames);
  const request = {
    method: "GET",
    url: "/",
    headers: {},
    body: undefined,
    raw: new EventEmitter(),
  };
  const reply = new TestReply();

  const responsePromise = openProxiedSiteEdgeStream({
    accessor: ownerAccessor({
      userId: "user-1",
      sessionId: "session-1",
      email: "test@example.com",
      authType: "cookie",
    }),
    site: PROXIED_SITE_ROW as never,
    transportStatus: {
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
    } as never,
    request: request as never,
    reply: reply as never,
  });

  const openFrame = await waitFor(() =>
    controlFrames.find((frame) => frame.type === "proxy_open") ?? null,
  );
  assert.equal(tracker.runtimeStreams.has(openFrame.stream_id as string), true);
  assert.ok(getProxyRuntimeStream(openFrame.stream_id as string));

  handleProxyOpenResult({
    proto: PROTO_VERSION,
    type: "proxy_open_result",
    id: "msg_proxy_open_result",
    ts: Date.now(),
    ext: {},
    operation_id: openFrame.operation_id,
    stream_id: openFrame.stream_id,
    accepted: true,
    status_code: 200,
    headers: { "content-type": "text/plain" },
    set_cookies: [],
  });
  await responsePromise;
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.headers["content-type"], "text/plain");
  assert.ok(reply.payload instanceof PassThrough);

  (reply.payload as PassThrough).on("error", () => undefined);
  await resetRuntimeStreamsForDataPlaneTracker({
    tracker,
    reason: "test disconnect",
    logger: { warn() {} } as never,
    daemonStateStore: new DaemonStateStore(),
  });

  assert.equal(getProxyRuntimeStream(openFrame.stream_id as string), null);
  assert.equal(tracker.runtimeStreams.size, 0);
  assert.equal((reply.payload as PassThrough).destroyed, true);
  assert.equal(dataFrames.length, 0);
  await waitFor(() =>
    updates.some((value) => (value as { activeStreamId?: string | null }).activeStreamId === null) ? true : null,
  );
});

test("a revoked share's open response stops at once, while the audit write is still pending", async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  dataPlaneSessions.clear();
  mockDbUpdate();
  const durable = mockDurableState();
  // The audit of the reset never finishes: closing the response must not wait for it.
  let auditsHeld = 0;
  mock.method(DaemonStateStore.prototype, "appendAuditEvent", (event: { eventType: string }) => {
    durable.records.push(event);
    if (event.eventType !== "proxy.stream_denied") return Promise.resolve();
    auditsHeld += 1;
    return new Promise(() => undefined);
  });
  const controlFrames: Record<string, unknown>[] = [];
  const dataFrames: Record<string, unknown>[] = [];
  mock.method(websocketDaemonTransportRouter, "sendFrameToMachine", (_machineId: string, payload: Record<string, unknown>) => {
    controlFrames.push(payload);
    return true;
  });
  const tracker = registerHttpDataPlaneForTest(PROXIED_SITE_ROW.machineId, dataFrames);
  const reply = new TestReply();
  let cancel: (reason: string) => void = () => undefined;
  let forgotten = 0;
  let allowedBytes = Number.POSITIVE_INFINITY;
  const open = () => openProxiedSiteEdgeStream({
    accessor: {
      kind: "guest",
      ownerUserId: "user-1",
      shareId: "pss_1",
      guestSessionId: "psg_1",
      guard: {
        expiresAt: null,
        track: (end) => { cancel = end; return () => { forgotten += 1; }; },
        stillAllowed: async () => true,
        countBytes: (bytes) => (allowedBytes -= bytes) > 0,
      },
    },
    site: PROXIED_SITE_ROW as never,
    transportStatus: TRANSPORT as never,
    // The app's own URL data: forwarded to the machine, never stored.
    request: { method: "GET", url: "/events?token=app-secret-1#frag", headers: {}, body: undefined, raw: new EventEmitter() } as never,
    reply: reply as never,
  });
  const accept = async (responsePromise: Promise<unknown>, after: number) => {
    const openFrame = await waitFor(() => controlFrames.filter((frame) => frame.type === "proxy_open")[after] ?? null);
    handleProxyOpenResult({ proto: PROTO_VERSION, type: "proxy_open_result", id: "msg", ts: Date.now(), ext: {},
      operation_id: openFrame.operation_id, stream_id: openFrame.stream_id, accepted: true, status_code: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "public, max-age=600" }, set_cookies: [] });
    await responsePromise;
    return { streamId: openFrame.stream_id as string, operationId: openFrame.operation_id as string };
  };

  const { streamId, operationId } = await accept(open(), 0);
  assert.equal(reply.headers["cache-control"], "private, no-cache");
  assert.deepEqual([durable.operations.get(operationId), durable.streams.get(streamId)], ["running", "open"]);
  assert.equal(controlFrames.find((frame) => frame.type === "proxy_open")?.path, "/events?token=app-secret-1");
  const body = reply.payload as PassThrough;
  body.on("error", () => undefined);
  const delivered: string[] = [];
  body.on("data", (chunk: Buffer) => delivered.push(chunk.toString()));
  const stream = tracker.runtimeStreams.get(streamId)!;
  await stream.onData?.(Buffer.from("one"), {} as never);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(delivered, ["one"]);

  // Revoked. In the same tick: closed, forgotten, the machine told; nothing waited for.
  cancel("share_revoked");
  assert.equal(body.destroyed, true);
  assert.equal(getProxyRuntimeStream(streamId), null);
  assert.equal(tracker.runtimeStreams.has(streamId), false);
  assert.equal(forgotten, 1);
  assert.equal(dataFrames.filter((frame) => frame.type === "stream_reset").length, 1);
  cancel("share_revoked"); // Once only.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(auditsHeld, 1);
  assert.equal(dataFrames.filter((frame) => frame.type === "stream_reset").length, 1);
  assert.deepEqual(delivered, ["one"]);
  // The stored rows end too, although the audit write never did: the reset does not wait for it.
  await waitFor(() => durable.operations.get(operationId) === "failed" ? true : null);
  assert.equal(durable.streams.get(streamId), "reset");
  assert.deepEqual(durable.refused, []);

  // Over its daily bytes: the response ends at that chunk, and one reset is made, not one per chunk.
  Object.assign(reply, { payload: undefined, sent: false });
  allowedBytes = 4;
  const { streamId: secondId, operationId: secondOperation } = await accept(open(), 1);
  const secondBody = reply.payload as PassThrough;
  secondBody.on("error", () => undefined);
  const secondDelivered: string[] = [];
  secondBody.on("data", (chunk: Buffer) => secondDelivered.push(chunk.toString()));
  const secondStream = tracker.runtimeStreams.get(secondId)!;
  await secondStream.onData?.(Buffer.from("abc"), {} as never);
  await secondStream.onData?.(Buffer.from("def"), {} as never);
  assert.equal(secondBody.destroyed, true);
  assert.equal(tracker.runtimeStreams.has(secondId), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(secondDelivered, ["abc"]);
  assert.equal(dataFrames.filter((frame) => frame.type === "stream_reset").length, 2);
  assert.equal(auditsHeld, 2);
  await waitFor(() => durable.operations.get(secondOperation) === "failed" ? true : null);
  assert.equal(durable.streams.get(secondId), "reset");
  assert.deepEqual(durable.refused, []);

  // The operation and audit rows carry the path and that there was a query, not the query.
  const stored = JSON.stringify(durable.records);
  assert.equal(stored.includes("app-secret-1"), false);
  assert.equal(stored.includes("frag"), false);
  const opened = durable.records.find((record) => (record as { eventType?: string }).eventType === "proxy.stream_open") as { eventData: Record<string, unknown> };
  assert.deepEqual([opened.eventData.path, opened.eventData.has_query], ["/events", true]);
});

test("an owner HTTP request refused by the site update never reaches the daemon", async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  mockDbUpdate([], 0);
  const durable = mockDurableState();
  mock.method(websocketDaemonTransportRouter, "sendFrameToMachine", () => assert.fail("unexpected proxy_open"));
  registerHttpDataPlaneForTest(PROXIED_SITE_ROW.machineId);
  const reply = new TestReply();
  await openProxiedSiteEdgeStream({
    accessor: ownerAccessor({ userId: "user-1" } as never),
    site: PROXIED_SITE_ROW as never,
    transportStatus: TRANSPORT as never,
    request: { method: "GET", url: "/", headers: {}, raw: new EventEmitter() } as never,
    reply: reply as never,
  });
  assert.equal(reply.statusCode, 503);
  assert.deepEqual([...durable.operations.values()], ["rejected"]);
  assert.deepEqual([...durable.streams.values()], ["reset"]);
  assert.deepEqual(durable.refused, []);
});

test("a browser that left before the machine was asked opens nothing there", async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  dataPlaneSessions.clear();
  mockDbUpdate();
  const durable = mockDurableState();
  const controlFrames: Record<string, unknown>[] = [];
  mock.method(websocketDaemonTransportRouter, "sendFrameToMachine", (_machineId: string, payload: Record<string, unknown>) => {
    controlFrames.push(payload);
    return true;
  });
  registerHttpDataPlaneForTest(PROXIED_SITE_ROW.machineId);
  const reply = new TestReply();
  // Gone before the edge listens: its close has been emitted and will not be again.
  Object.assign(reply.raw, { destroyed: true });
  await openProxiedSiteEdgeStream({
    accessor: ownerAccessor({ userId: "user-1" } as never),
    site: PROXIED_SITE_ROW as never,
    transportStatus: TRANSPORT as never,
    request: { method: "GET", url: "/", headers: {}, body: undefined, raw: new EventEmitter() } as never,
    reply: reply as never,
  });
  assert.equal(controlFrames.filter((frame) => frame.type === "proxy_open").length, 0);
  assert.equal(reply.sent, false);
  await waitFor(() => [...durable.operations.values()][0] === "canceled" ? true : null);
  assert.deepEqual([...durable.streams.values()], ["reset"]);
  assert.deepEqual(durable.refused, []);
});

test("an operation and its stream settle to a terminal state from any state they were in", async (t) => {
  t.after(() => mock.restoreAll());
  const durable = mockDurableState();
  const store = new DaemonStateStore();
  const error = { code: "X", message: "x" };
  const settle = async (state: string, run: () => Promise<void>) => {
    durable.operations.set("op", state);
    await run();
    return durable.operations.get("op");
  };
  assert.equal(await settle("offered", () => store.failOperation({ operationId: "op", error })), "rejected");
  assert.equal(await settle("accepted", () => store.failOperation({ operationId: "op", error })), "failed");
  assert.equal(await settle("running", () => store.failOperation({ operationId: "op", error })), "failed");
  assert.equal(await settle("canceled", () => store.failOperation({ operationId: "op", error })), "canceled");
  for (const state of ["offered", "accepted", "running"]) {
    assert.equal(await settle(state, () => store.succeedOperation({ operationId: "op" })), "succeeded");
  }
  for (const state of ["opening", "open", "half_closed_local", "half_closed_remote"]) {
    durable.streams.set("st", state);
    await store.closeStream({ streamId: "st" });
    assert.equal(durable.streams.get("st"), "closed");
  }
  assert.deepEqual(durable.refused, []);
  // What the edges asked for before: refused outright, so nothing was settled.
  await assert.rejects(store.transitionOperation({ operationId: "op", from: ["offered", "accepted", "running"], to: "failed" }));
  await assert.rejects(store.transitionStream({ streamId: "st", from: ["opening", "open"], to: "closed" }));
});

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

class TestReply {
  statusCode = 200;
  payload: unknown = undefined;
  sent = false;
  headers: Record<string, unknown> = {};
  raw = new EventEmitter();

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  code(code: number): this {
    this.statusCode = code;
    return this;
  }

  header(name: string, value: unknown): this {
    this.headers[name] = value;
    return this;
  }

  getHeader(name: string): number | string | string[] | undefined {
    const value = this.headers[name];
    if (typeof value === "number" || typeof value === "string" || Array.isArray(value)) {
      return value as number | string | string[];
    }
    return undefined;
  }

  send(payload?: unknown): this {
    this.payload = payload;
    this.sent = true;
    return this;
  }
}

const PROXIED_SITE_ROW = {
  proxiedSiteId: "site_http_test",
  machineId: "machine-1",
  operationId: null,
  activeStreamId: null,
  displayName: "HTTP app",
  slug: "http-app",
  endpointHost: "http-app.proxy.localhost",
  targetScheme: "http",
  targetHost: "127.0.0.1",
  targetPort: 5173,
  defaultPath: "/",
  accessPolicy: "private_owner",
  enabled: true,
  disabledAt: null,
  disabledByUserId: null,
  disableReason: null,
  displayMetadata: {},
  auditCorrelationId: "psc_http_test",
  expiresAt: new Date(Date.now() + 60_000),
  lastAccessedAt: null,
  lastRenewedAt: null,
  tenantId: null,
  createdByUserId: "user-1",
  createdAt: new Date("2026-05-01T00:00:00Z"),
  updatedAt: new Date("2026-05-01T00:00:00Z"),
};

function mockDbUpdate(updates?: unknown[], rowCount = 1): void {
  mock.method(db, "update", () => ({
    set(value: unknown) {
      updates?.push(value);
      return {
        where() {
          return Promise.resolve({ rowCount });
        },
      };
    },
  }) as never);
}

function mockDaemonStateStore(): void {
  mock.method(DaemonStateStore.prototype, "createOperation", async () => ({}));
  mock.method(DaemonStateStore.prototype, "createStream", async () => ({}));
  mock.method(DaemonStateStore.prototype, "transitionOperation", async () => undefined);
  mock.method(DaemonStateStore.prototype, "transitionStream", async () => undefined);
  mock.method(DaemonStateStore.prototype, "appendAuditEvent", async () => undefined);
}

async function waitFor<T>(read: () => T | null, timeoutMs = 1_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== null) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for condition");
}
