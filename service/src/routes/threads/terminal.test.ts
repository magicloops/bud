import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { auth } from "../../auth/auth.js";
import { db } from "../../db/client.js";
import { registerThreadTerminalRoutes } from "./terminal.js";

type RouteHandler = (request: Record<string, unknown>, reply: TestReply) => Promise<unknown> | unknown;

class TestReply {
  statusCode = 200;
  payload: unknown = undefined;
  sent = false;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  code(code: number): this {
    this.statusCode = code;
    return this;
  }

  send(payload: unknown): unknown {
    this.payload = payload;
    this.sent = true;
    return payload;
  }
}

function createServer(): FastifyInstance & { routes: Map<string, RouteHandler> } {
  const routes = new Map<string, RouteHandler>();

  const addRoute =
    (method: string) =>
    (path: string, handler: RouteHandler) => {
      routes.set(`${method} ${path}`, handler);
    };

  return {
    routes,
    get: addRoute("GET"),
    post: addRoute("POST"),
    delete: addRoute("DELETE"),
  } as unknown as FastifyInstance & { routes: Map<string, RouteHandler> };
}

async function invokeRoute(
  handler: RouteHandler,
  request: Record<string, unknown> = {},
): Promise<{ statusCode: number; payload: unknown }> {
  const reply = new TestReply();
  const result = await handler(request, reply);

  return {
    statusCode: reply.statusCode,
    payload: reply.sent ? reply.payload : result,
  };
}

const THREAD_ID = "11111111-1111-4111-8111-111111111111";

const SESSION = {
  user: {
    id: "user-1",
    email: "test@example.com",
    emailVerified: true,
    name: "Test User",
    image: null,
  },
  session: {
    id: "session-1",
    expiresAt: new Date("2026-04-21T21:00:00.000Z"),
  },
};

const THREAD = {
  threadId: THREAD_ID,
  budId: "bud-1",
  title: null,
  lastActivityAt: new Date("2026-04-21T20:00:00.000Z"),
  lastMessagePreview: null,
  messageCount: 1,
  pinned: false,
  archived: false,
  deletedAt: null,
  tenantId: null,
  createdByUserId: "user-1",
  createdAt: new Date("2026-04-21T20:00:00.000Z"),
  updatedAt: new Date("2026-04-21T20:00:00.000Z"),
  lastAttentionMessageId: null,
  lastAttentionMessageCreatedAt: null,
  lastAttentionKind: null,
};

test("POST /api/threads/:threadId/terminals/:sessionId/interrupt sends Ctrl+C through the terminal manager", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  const interruptCalls: string[] = [];
  await registerThreadTerminalRoutes(
    server,
    {
      async getThreadSession(threadId: string, sessionId: string) {
        return threadId === THREAD_ID && sessionId === "sess-1" ? { sessionId, threadId, closedAt: null } : null;
      },
      async interruptSession(sessionId: string) {
        interruptCalls.push(sessionId);
        return {
          ok: true,
          sessionId: "sess-1",
          dispatched: true,
          rejectedPendingRequests: 1,
        };
      },
    } as never,
    {} as never,
  );

  const handler = server.routes.get("POST /api/threads/:threadId/terminals/:sessionId/interrupt");
  assert.ok(handler, "expected terminal interrupt route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const response = await invokeRoute(handler, {
    params: { threadId: THREAD_ID, sessionId: "sess-1" },
    headers: {},
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(interruptCalls, ["sess-1"]);
  assert.deepEqual(response.payload, {
    ok: true,
    session_id: "sess-1",
    submitted: true,
    rejected_pending_requests: 1,
  });
});

test("POST /api/threads/:threadId/terminals/:sessionId/interrupt returns 404 without an active terminal session", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadTerminalRoutes(
    server,
    {
      // The session id names another thread's terminal (or none): it never resolves.
      async getThreadSession() {
        return null;
      },
      async interruptSession() {
        throw new Error("must not interrupt a terminal the thread does not own");
      },
    } as never,
    {} as never,
  );

  const handler = server.routes.get("POST /api/threads/:threadId/terminals/:sessionId/interrupt");
  assert.ok(handler, "expected terminal interrupt route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const response = await invokeRoute(handler, {
    params: { threadId: THREAD_ID, sessionId: "sess-1" },
    headers: {},
  });

  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.payload, { error: "no_terminal_session" });
});

type ObserveCall = { sessionId: string; options: { view?: string; lines?: number } };

function createSnapshotManager(overrides: Record<string, unknown> = {}) {
  const observeCalls: ObserveCall[] = [];
  const manager = {
    async getThreadSession() {
      return {
        sessionId: "sess-1",
        threadId: THREAD_ID,
        machineId: "machine-1",
        state: "active",
        cols: 120,
        rows: 40,
        createdAt: new Date(),
        startedAt: null,
        lastActivityAt: null,
      };
    },
    isMachineOnline() {
      return true;
    },
    async observeTerminal(sessionId: string, options: { view?: string; lines?: number }) {
      observeCalls.push({ sessionId, options });
      if (options.view === "history") {
        return {
          view: "history",
          output: "line one\nline two",
          linesCaptured: 2,
        };
      }
      return {
        view: "screen",
        output: "prompt $ ",
        linesCaptured: 1,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
        ringNextOffset: 84213,
      };
    },
    getSessionContext() {
      return { mode: "unknown", integration: null, cwd: null };
    },
    getLastOffset() {
      return 42;
    },
    ...overrides,
  };
  return { manager, observeCalls };
}

async function invokeSnapshot(
  manager: Record<string, unknown>,
  request: Record<string, unknown>,
): Promise<{ statusCode: number; payload: unknown }> {
  const server = createServer();
  await registerThreadTerminalRoutes(server, manager as never, {} as never);
  const handler = server.routes.get("GET /api/threads/:threadId/terminals/:sessionId/snapshot");
  assert.ok(handler, "expected terminal snapshot route to register");
  return invokeRoute(handler, {
    params: { threadId: THREAD_ID, sessionId: "sess-1" },
    headers: {},
    log: { warn() {} },
    ...request,
  });
}

test("GET /terminal/snapshot observes history then screen and reports the screen watermark", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const { manager, observeCalls } = createSnapshotManager();
  const response = await invokeSnapshot(manager, { query: {} });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(observeCalls, [
    { sessionId: "sess-1", options: { view: "history", lines: 1000 } },
    { sessionId: "sess-1", options: { view: "screen" } },
  ]);
  assert.deepEqual(response.payload, {
    session_id: "sess-1",
    mode: "shell",
    integration: "osc133",
    alt_screen: false,
    history_text: "line one\nline two",
    screen_text: "prompt $ ",
    cols: 120,
    rows: 40,
    ring_next_offset: 84213,
  });
});

test("GET /terminal/snapshot caps lines at 2000 and falls back to runtime context and stored watermark", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const observeCalls: ObserveCall[] = [];
  const { manager } = createSnapshotManager({
    async observeTerminal(sessionId: string, options: { view?: string; lines?: number }) {
      observeCalls.push({ sessionId, options });
      // Older daemon: no mode/integration/ring_next_offset facts on results.
      return {
        view: options.view ?? "screen",
        output: options.view === "history" ? "old history" : "old screen",
        linesCaptured: 1,
      };
    },
    getSessionContext() {
      return { mode: "tui", integration: "none", cwd: "/repo" };
    },
  });

  const response = await invokeSnapshot(manager, { query: { lines: "99999" } });

  assert.equal(response.statusCode, 200);
  assert.equal(observeCalls[0]?.options.lines, 2000);
  const payload = response.payload as Record<string, unknown>;
  assert.equal(payload.mode, "tui");
  assert.equal(payload.integration, "none");
  assert.equal(payload.alt_screen, false);
  assert.equal(payload.ring_next_offset, 42);
});

test("GET /terminal/snapshot returns 401 for unauthenticated requests", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => null as never);

  const { manager } = createSnapshotManager();
  const response = await invokeSnapshot(manager, { query: {} });

  assert.equal(response.statusCode, 401);
});

test("GET /terminal/snapshot returns 404 without an open terminal session", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const { manager } = createSnapshotManager({
    async getThreadSession() {
      return null;
    },
  });
  const response = await invokeSnapshot(manager, { query: {} });

  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.payload, { error: "no_terminal_session" });
});

test("GET /terminal/snapshot returns 503 when the machine is offline", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const offline = createSnapshotManager({
    isMachineOnline() {
      return false;
    },
  });
  const offlineResponse = await invokeSnapshot(offline.manager, { query: {} });
  assert.equal(offlineResponse.statusCode, 503);
  assert.deepEqual(offlineResponse.payload, { error: "machine_offline" });

  // Race: the machine drops between the online check and the observe dispatch.
  const raced = createSnapshotManager({
    async observeTerminal() {
      throw new Error("machine_offline");
    },
  });
  const racedResponse = await invokeSnapshot(raced.manager, { query: {} });
  assert.equal(racedResponse.statusCode, 503);
  assert.deepEqual(racedResponse.payload, { error: "machine_offline" });
});

test("GET /terminal/snapshot returns 502 when a daemon observe fails or times out", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const { manager } = createSnapshotManager({
    async observeTerminal(_sessionId: string, options: { view?: string }) {
      if (options.view === "history") {
        return { view: "history", output: "line", linesCaptured: 1 };
      }
      throw new Error("observe_timeout");
    },
  });
  const response = await invokeSnapshot(manager, { query: {} });

  assert.equal(response.statusCode, 502);
  assert.deepEqual(response.payload, { error: "observe_failed" });
});

test("GET /terminal/stream resumes from a byte-offset Last-Event-ID via durable replay", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const { TerminalEventBus } = await import("../../runtime/event-bus.js");
  const terminalEvents = new TerminalEventBus();
  const stored = Buffer.from("hello world", "utf-8");

  const server = createServer();
  await registerThreadTerminalRoutes(
    server,
    {
      async getThreadSession() {
        return {
          sessionId: "sess-1",
          threadId: THREAD_ID,
          machineId: "machine-1",
          state: "active",
          cols: 200,
          rows: 50,
          createdAt: new Date(),
          startedAt: null,
          lastActivityAt: null,
        };
      },
      async readOutputRange(
        sessionId: string,
        options: { startOffset: number; endOffset?: number; maxBytes: number },
      ) {
        if (sessionId !== "sess-1") {
          throw new Error("unexpected session");
        }
        const data = stored.subarray(options.startOffset);
        return {
          data,
          startOffset: options.startOffset,
          endOffset: options.startOffset + data.length,
          truncated: false,
          nextOffset: null,
        };
      },
    } as never,
    terminalEvents as never,
  );

  const handler = server.routes.get("GET /api/threads/:threadId/terminals/:sessionId/stream");
  assert.ok(handler, "expected terminal stream route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const sseEvents: Array<{ event?: string; data?: string; id?: string }> = [];
  const closeCallbacks: Array<() => void> = [];
  const reply = new TestReply() as TestReply & {
    sse: (evt: { event?: string; data?: string; id?: string }) => void;
    raw: { on: (event: string, cb: () => void) => void };
    log: { warn: (...args: unknown[]) => void };
  };
  reply.sse = (evt) => {
    sseEvents.push(evt);
  };
  reply.raw = {
    on(event, cb) {
      if (event === "close") {
        closeCallbacks.push(cb);
      }
    },
  };
  reply.log = { warn() {} };
  t.after(() => {
    for (const cb of closeCallbacks) {
      cb();
    }
  });

  await handler(
    {
      params: { threadId: THREAD_ID, sessionId: "sess-1" },
      query: {},
      headers: { "last-event-id": "4" },
      log: { warn() {} },
    },
    reply,
  );

  // Live events after replay: an overlapping chunk (dropped), a new chunk and
  // a terminal.event (both forwarded).
  terminalEvents.emit("sess-1", {
    event: "terminal.output",
    data: { data: Buffer.from("world").toString("base64"), byte_offset: 6 },
    id: "11",
  });
  terminalEvents.emit("sess-1", {
    event: "terminal.output",
    data: { data: Buffer.from("!").toString("base64"), byte_offset: 11 },
    id: "12",
  });
  terminalEvents.emit("sess-1", {
    event: "terminal.event",
    data: { session_id: "sess-1", event: "prompt_ready", data: { cwd: "/tmp" }, ts: 1 },
  });

  const outputEvents = sseEvents.filter((evt) => evt.event === "terminal.output");
  assert.equal(outputEvents.length, 2);

  const replayed = JSON.parse(outputEvents[0]!.data!) as { data: string; byte_offset: number };
  assert.equal(replayed.byte_offset, 4);
  assert.equal(Buffer.from(replayed.data, "base64").toString("utf-8"), "o world");
  assert.equal(outputEvents[0]!.id, "11");

  const live = JSON.parse(outputEvents[1]!.data!) as { data: string; byte_offset: number };
  assert.equal(live.byte_offset, 11);
  assert.equal(outputEvents[1]!.id, "12");

  const forwardedEvent = sseEvents.find((evt) => evt.event === "terminal.event");
  assert.ok(forwardedEvent, "expected terminal.event to be forwarded live");
});

// Shared harness for the resume-cursor matrix: durable store holds
// "hello world" (offsets 0..11); after attach, live events replay an
// overlapping chunk at 6, a new chunk at 11, and a terminal.event.
async function runStreamResume(request: {
  query: Record<string, string>;
  headers: Record<string, string>;
}): Promise<{
  sseEvents: Array<{ event?: string; data?: string; id?: string }>;
  cleanup: () => void;
}> {
  const { TerminalEventBus } = await import("../../runtime/event-bus.js");
  const terminalEvents = new TerminalEventBus();
  const stored = Buffer.from("hello world", "utf-8");

  const server = createServer();
  await registerThreadTerminalRoutes(
    server,
    {
      async getThreadSession() {
        return {
          sessionId: "sess-1",
          threadId: THREAD_ID,
          machineId: "machine-1",
          state: "active",
          cols: 200,
          rows: 50,
          createdAt: new Date(),
          startedAt: null,
          lastActivityAt: null,
        };
      },
      async readOutputRange(
        sessionId: string,
        options: { startOffset: number; endOffset?: number; maxBytes: number },
      ) {
        if (sessionId !== "sess-1") {
          throw new Error("unexpected session");
        }
        const data = stored.subarray(options.startOffset);
        return {
          data,
          startOffset: options.startOffset,
          endOffset: options.startOffset + data.length,
          truncated: false,
          nextOffset: null,
        };
      },
    } as never,
    terminalEvents as never,
  );

  const handler = server.routes.get("GET /api/threads/:threadId/terminals/:sessionId/stream");
  assert.ok(handler, "expected terminal stream route to register");

  const sseEvents: Array<{ event?: string; data?: string; id?: string }> = [];
  const closeCallbacks: Array<() => void> = [];
  const reply = new TestReply() as TestReply & {
    sse: (evt: { event?: string; data?: string; id?: string }) => void;
    raw: { on: (event: string, cb: () => void) => void };
    log: { warn: (...args: unknown[]) => void };
  };
  reply.sse = (evt) => {
    sseEvents.push(evt);
  };
  reply.raw = {
    on(event, cb) {
      if (event === "close") {
        closeCallbacks.push(cb);
      }
    },
  };
  reply.log = { warn() {} };

  await handler(
    {
      params: { threadId: THREAD_ID, sessionId: "sess-1" },
      query: request.query,
      headers: request.headers,
      log: { warn() {} },
    },
    reply,
  );

  terminalEvents.emit("sess-1", {
    event: "terminal.output",
    data: { data: Buffer.from("world").toString("base64"), byte_offset: 6 },
    id: "11",
  });
  terminalEvents.emit("sess-1", {
    event: "terminal.output",
    data: { data: Buffer.from("!").toString("base64"), byte_offset: 11 },
    id: "12",
  });
  terminalEvents.emit("sess-1", {
    event: "terminal.event",
    data: { session_id: "sess-1", event: "prompt_ready", data: { cwd: "/tmp" }, ts: 1 },
  });

  return {
    sseEvents,
    cleanup: () => {
      for (const cb of closeCallbacks) {
        cb();
      }
    },
  };
}

test("GET /terminal/stream resumes from ?from_offset with replay-then-live ordering and cursor filtering", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const { sseEvents, cleanup } = await runStreamResume({
    query: { from_offset: "4" },
    headers: {},
  });
  t.after(cleanup);

  const outputEvents = sseEvents.filter((evt) => evt.event === "terminal.output");
  assert.equal(outputEvents.length, 2);

  // Replayed durable output first, from exactly the requested cursor.
  const replayed = JSON.parse(outputEvents[0]!.data!) as { data: string; byte_offset: number };
  assert.equal(replayed.byte_offset, 4);
  assert.equal(Buffer.from(replayed.data, "base64").toString("utf-8"), "o world");
  assert.equal(outputEvents[0]!.id, "11");

  // The live chunk at offset 6 overlaps the replay (< replay end 11) and is
  // filtered; the live chunk at 11 flows through after the replay.
  const live = JSON.parse(outputEvents[1]!.data!) as { data: string; byte_offset: number };
  assert.equal(live.byte_offset, 11);
  assert.equal(outputEvents[1]!.id, "12");

  const forwardedEvent = sseEvents.find((evt) => evt.event === "terminal.event");
  assert.ok(forwardedEvent, "expected terminal.event to be forwarded live");
});

test("GET /terminal/stream resumes from the HIGHEST cursor when both are present", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  // from_offset higher than the header: from_offset wins.
  {
    const { sseEvents, cleanup } = await runStreamResume({
      query: { from_offset: "6" },
      headers: { "last-event-id": "0" },
    });
    t.after(cleanup);
    const outputEvents = sseEvents.filter((evt) => evt.event === "terminal.output");
    assert.equal(outputEvents.length, 2);
    const replayed = JSON.parse(outputEvents[0]!.data!) as { data: string; byte_offset: number };
    assert.equal(replayed.byte_offset, 6);
    assert.equal(Buffer.from(replayed.data, "base64").toString("utf-8"), "world");
  }

  // Native EventSource auto-reconnect: stale from_offset in the reused URL,
  // fresher Last-Event-ID header — the header must win or the reconnect
  // replays already-rendered output.
  {
    const { sseEvents, cleanup } = await runStreamResume({
      query: { from_offset: "0" },
      headers: { "last-event-id": "6" },
    });
    t.after(cleanup);
    const outputEvents = sseEvents.filter((evt) => evt.event === "terminal.output");
    assert.equal(outputEvents.length, 2);
    const replayed = JSON.parse(outputEvents[0]!.data!) as { data: string; byte_offset: number };
    assert.equal(replayed.byte_offset, 6, "stale from_offset must not beat a fresher Last-Event-ID");
  }
});

function terminalFixture(handle: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionId: `sess-${handle}`,
    threadId: THREAD_ID,
    machineId: "machine-1",
    handle,
    label: null,
    isDefault: handle === "t1",
    state: "ready",
    cwd: null,
    cols: 120,
    rows: 40,
    createdAt: new Date("2026-04-21T20:00:00.000Z"),
    startedAt: null,
    lastActivityAt: null,
    closedAt: null,
    ...overrides,
  };
}

test("terminal collection routes list, open and close a thread's terminals", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const { TerminalOpenError } = await import("../../runtime/terminal-session-manager.js");
  const server = createServer();
  const opens: Array<Record<string, unknown>> = [];
  const closed: string[] = [];
  let atLimit = false;
  let machineRefusal: "no_machine" | "machine_not_granted" | null = null;
  await registerThreadTerminalRoutes(
    server,
    {
      async listSessionsForThread() {
        return [terminalFixture("t1"), terminalFixture("t2", { label: "dev server" })];
      },
      async openTerminal(input: Record<string, unknown>) {
        opens.push(input);
        if (machineRefusal) throw new TerminalOpenError(machineRefusal);
        if (atLimit) throw new TerminalOpenError("terminal_limit_reached", ["t1", "t2"]);
        return input.mode === "default"
          ? { session: terminalFixture("t1"), created: false }
          : { session: terminalFixture("t3", { label: input.label ?? null, cwd: input.cwd ?? null }), created: true };
      },
      async getThreadSession(threadId: string, sessionId: string) {
        // sess-other belongs to another thread, so it never resolves here.
        return threadId === THREAD_ID && sessionId === "sess-t2" ? terminalFixture("t2") : null;
      },
      async closeSession(sessionId: string) {
        closed.push(sessionId);
      },
    } as never,
    {} as never,
  );
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);
  const call = (route: string, request: Record<string, unknown> = {}) =>
    invokeRoute(server.routes.get(route)!, { params: { threadId: THREAD_ID }, headers: {}, ...request });

  const listed = await call("GET /api/threads/:threadId/terminals");
  assert.deepEqual((listed.payload as { terminals: Array<Record<string, unknown>> }).terminals.map((row) => [row.session_id, row.handle, row.label, row.is_default]),
    [["sess-t1", "t1", null, true], ["sess-t2", "t2", "dev server", false]]);
  // A terminal names the machine it runs on; the thread's Bud is not repeated on it.
  for (const row of (listed.payload as { terminals: Array<Record<string, unknown>> }).terminals) {
    assert.equal(row.machine_id, "machine-1");
    assert.ok(!("bud_id" in row));
  }

  // First view: the default terminal, created only if the thread has none.
  const ensured = await call("POST /api/threads/:threadId/terminals", { body: { ensure_default: true } });
  assert.deepEqual([ensured.statusCode, (ensured.payload as Record<string, unknown>).created], [200, false]);
  assert.deepEqual(opens[0], { threadId: THREAD_ID, createdByUserId: "user-1", mode: "default" });

  // An explicit open carries its request key through to the one open operation.
  const opened = await call("POST /api/threads/:threadId/terminals", { body: { cwd: "/srv/app", label: "dev server", request_key: "k1" } });
  assert.equal(opened.statusCode, 201);
  assert.deepEqual(opens[1], { threadId: THREAD_ID, createdByUserId: "user-1", mode: "explicit",
    cwd: "/srv/app", label: "dev server", requestKey: "k1" });
  assert.deepEqual([(opened.payload as Record<string, unknown>).handle, (opened.payload as Record<string, unknown>).created], ["t3", true]);
  assert.equal((opened.payload as Record<string, unknown>).machine_id, "machine-1");
  // The route never names a machine: the store resolves the default machine of the thread's Bud.
  assert.ok(opens.every((input) => !("machineId" in input) && !("budId" in input)));

  const unknownField = await call("POST /api/threads/:threadId/terminals", { body: { machine: "m1" } });
  assert.equal(unknownField.statusCode, 400);

  // The thread's Bud has no machine to open a terminal on (or not the one asked for).
  for (const code of ["no_machine", "machine_not_granted"] as const) {
    machineRefusal = code;
    for (const body of [{ ensure_default: true }, {}]) {
      const noMachine = await call("POST /api/threads/:threadId/terminals", { body });
      assert.deepEqual([noMachine.statusCode, noMachine.payload], [409, { error: code }]);
    }
  }
  machineRefusal = null;

  atLimit = true;
  const refused = await call("POST /api/threads/:threadId/terminals", { body: {} });
  assert.equal(refused.statusCode, 409);
  assert.deepEqual(refused.payload, { error: "terminal_limit_reached", limit: 8, open_terminals: ["t1", "t2"] });

  const closedOwn = await call("DELETE /api/threads/:threadId/terminals/:sessionId", { params: { threadId: THREAD_ID, sessionId: "sess-t2" } });
  assert.deepEqual([closedOwn.statusCode, closed], [200, ["sess-t2"]]);
  // A session id from another thread is a 404 and is never closed.
  const closedOther = await call("DELETE /api/threads/:threadId/terminals/:sessionId", { params: { threadId: THREAD_ID, sessionId: "sess-other" } });
  assert.deepEqual([closedOther.statusCode, closed], [404, ["sess-t2"]]);
});

test("per-terminal routes return 404 for a terminal the thread does not own, before touching it", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  const touched: string[] = [];
  const refuse = (name: string) => async () => { touched.push(name); throw new Error(`${name} must not run`); };
  await registerThreadTerminalRoutes(
    server,
    {
      async getThreadSession() {
        return null;
      },
      ensureSession: refuse("ensureSession"),
      sendInput: refuse("sendInput"),
      sendResize: refuse("sendResize"),
      interruptSession: refuse("interruptSession"),
      observeTerminal: refuse("observeTerminal"),
      tailOutput: refuse("tailOutput"),
      readOutputRange: refuse("readOutputRange"),
      addGridViewer: refuse("addGridViewer"),
      restartTerminal: refuse("restartTerminal"),
      isMachineOnline: () => true,
    } as never,
    { attach: refuse("attach"), attachCallback: refuse("attachCallback") } as never,
  );
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const perTerminal = [...server.routes.keys()].filter((route) => route.includes(":sessionId") && !route.startsWith("DELETE"));
  assert.equal(perTerminal.length, 9);
  for (const route of perTerminal) {
    const response = await invokeRoute(server.routes.get(route)!, {
      params: { threadId: THREAD_ID, sessionId: "sess-other" },
      headers: {}, query: {}, body: { input: "x", cols: 80, rows: 24 }, log: { warn() {} },
    });
    assert.equal(response.statusCode, 404, route);
    assert.deepEqual(response.payload, { error: "no_terminal_session" }, route);
  }
  assert.deepEqual(touched, []);
});

// --- Lost terminals (plan/bud-agent-architecture/phase-1b-lost-terminals.md) ---

const LOST = {
  sessionId: "sess-1", threadId: THREAD_ID, machineId: "machine-1", handle: "t1", label: null, isDefault: true,
  state: "lost", lostAt: new Date("2026-12-01T05:00:00.000Z"), lostReason: "machine_restarted",
  cwd: "/srv/app", cols: 120, rows: 40, closedAt: null, createdAt: new Date("2026-12-01T04:00:00.000Z"),
  startedAt: new Date("2026-12-01T04:00:01.000Z"), lastActivityAt: null,
};

async function invokeTerminalRoute(route: string, manager: Record<string, unknown>, request: Record<string, unknown> = {}) {
  const server = createServer();
  await registerThreadTerminalRoutes(server, {
    async getThreadSession(threadId: string, sessionId: string) {
      return threadId === THREAD_ID && sessionId === "sess-1" ? LOST : null;
    },
    ...manager,
  } as never, {} as never);
  const handler = server.routes.get(route);
  assert.ok(handler, `expected ${route} to register`);
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);
  return invokeRoute(handler, { params: { threadId: THREAD_ID, sessionId: "sess-1" }, headers: {}, log: { warn() {} }, ...request });
}

test("a lost terminal is listed with why, and its shell routes answer 409 terminal_lost without reaching the machine", async (t) => {
  t.after(() => { mock.restoreAll(); });
  const untouched = () => { throw new Error("must not reach the machine"); };
  const manager = {
    async listSessionsForThread() { return [LOST]; },
    ensureSession: untouched, observeTerminal: untouched, interruptSession: untouched, isMachineOnline: untouched,
    async sendInput() { return { ok: false, error: "terminal_lost" }; },
    async sendResize() { return { ok: false, error: "terminal_lost" }; },
  };
  const lost = { error: "terminal_lost", session_id: "sess-1", lost_reason: "machine_restarted" };

  const listed = await invokeTerminalRoute("GET /api/threads/:threadId/terminals", manager);
  const [terminal] = (listed.payload as { terminals: Array<Record<string, unknown>> }).terminals;
  assert.deepEqual([terminal.state, terminal.lost_reason, terminal.lost_at, terminal.handle],
    ["lost", "machine_restarted", "2026-12-01T05:00:00.000Z", "t1"]);

  for (const [route, request] of [
    ["POST /api/threads/:threadId/terminals/:sessionId/ensure", {}],
    ["GET /api/threads/:threadId/terminals/:sessionId/snapshot", { query: {} }],
    ["POST /api/threads/:threadId/terminals/:sessionId/interrupt", {}],
    ["POST /api/threads/:threadId/terminals/:sessionId/input", { body: { input: "x" } }],
    ["POST /api/threads/:threadId/terminals/:sessionId/resize", { body: { cols: 80, rows: 24 } }],
  ] as const) {
    const response = await invokeTerminalRoute(route, manager, request);
    assert.deepEqual([route, response.statusCode, response.payload], [route, 409, lost]);
  }
});

test("POST /terminals/:sessionId/restart restarts a lost terminal and maps refusals", async (t) => {
  t.after(() => { mock.restoreAll(); });
  const restarted = await invokeTerminalRoute("POST /api/threads/:threadId/terminals/:sessionId/restart", {
    async restartTerminal(sessionId: string) {
      assert.equal(sessionId, "sess-1");
      return { ok: true, session: { ...LOST, state: "creating", lostAt: null, lostReason: null, startedAt: null } };
    },
  });
  assert.equal(restarted.statusCode, 200);
  const payload = restarted.payload as Record<string, unknown>;
  assert.deepEqual([payload.session_id, payload.state, payload.handle, "lost_reason" in payload], ["sess-1", "creating", "t1", false]);

  for (const [error, status, body] of [
    ["not_lost", 409, "not_lost"], ["machine_offline", 503, "machine_offline"], ["session_not_found", 404, "no_terminal_session"],
  ] as const) {
    const response = await invokeTerminalRoute("POST /api/threads/:threadId/terminals/:sessionId/restart", {
      async restartTerminal() { return { ok: false, error }; },
    });
    assert.deepEqual([response.statusCode, response.payload], [status, { error: body, session_id: "sess-1" }]);
  }
});

test("POST /terminals/:sessionId/restart is refused for a terminal of another thread and when signed out", async (t) => {
  t.after(() => { mock.restoreAll(); });
  const never = { async restartTerminal() { throw new Error("must not restart"); } };
  const other = await invokeTerminalRoute("POST /api/threads/:threadId/terminals/:sessionId/restart", never,
    { params: { threadId: THREAD_ID, sessionId: "sess-of-another-thread" } });
  assert.deepEqual([other.statusCode, other.payload], [404, { error: "no_terminal_session" }]);

  const server = createServer();
  await registerThreadTerminalRoutes(server, never as never, {} as never);
  mock.method(auth.api, "getSession", async () => null as never);
  const signedOut = await invokeRoute(server.routes.get("POST /api/threads/:threadId/terminals/:sessionId/restart")!,
    { params: { threadId: THREAD_ID, sessionId: "sess-1" }, headers: {} });
  assert.equal(signedOut.statusCode, 401);
});
