import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { auth } from "../auth/auth.js";
import { and, asc, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { asMachineId, budMachineTable, machineTable, terminalSessionTable } from "../db/schema.js";
import { registerMachineRoutes } from "./machines.js";

type RouteHandler = (request: Record<string, unknown>, reply: TestReply) => Promise<unknown> | unknown;
type RegisteredRoute = {
  method: string;
  path: string;
};

class TestReply {
  statusCode = 200;
  payload: unknown = undefined;
  sent = false;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  send(payload: unknown): unknown {
    this.payload = payload;
    this.sent = true;
    return payload;
  }
}

function createServer(): FastifyInstance & {
  routes: RegisteredRoute[];
  handlers: Map<string, RouteHandler>;
} {
  const routes: RegisteredRoute[] = [];
  const handlers = new Map<string, RouteHandler>();

  const addRoute =
    (method: string) =>
    (path: string, handler: RouteHandler) => {
      routes.push({ method, path });
      handlers.set(`${method} ${path}`, handler);
    };

  return {
    routes,
    handlers,
    get: addRoute("GET"),
    patch: addRoute("PATCH"),
    delete: addRoute("DELETE"),
  } as unknown as FastifyInstance & { routes: RegisteredRoute[]; handlers: Map<string, RouteHandler> };
}

async function invokeRoute(
  handler: RouteHandler,
  request: Record<string, unknown> = {},
): Promise<{ statusCode: number; payload: unknown }> {
  const reply = new TestReply();
  const result = await handler({ headers: {}, ...request }, reply);
  return {
    statusCode: reply.statusCode,
    payload: reply.sent ? reply.payload : result,
  };
}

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

const MACHINE_ROW = {
  machineId: "m_1",
  installationId: "install-1",
  name: "mbp",
  os: "macos",
  arch: "aarch64",
  version: "0.1.18",
  tags: null as string[] | null,
  capabilities: {} as unknown,
  status: "online",
  lastSeenAt: new Date("2026-09-01T00:00:00.000Z"),
  deviceSecret: "secret",
  devicePubkey: "pubkey",
  tenantId: null,
  createdByUserId: "user-1",
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
};

type SelectCall = { from?: unknown; orderBy?: unknown[] };

/**
 * `db.select` stand-in: each call resolves to the next entry of `results`,
 * whatever the chain, and records the table and ordering it was asked for.
 */
function mockSelects(results: unknown[][]): SelectCall[] {
  const calls: SelectCall[] = [];
  mock.method(db, "select", () => {
    const call: SelectCall = {};
    const rows = results[calls.length] ?? [];
    calls.push(call);
    const chain = {
      from(table: unknown) { call.from = table; return chain; },
      innerJoin() { return chain; },
      leftJoin() { return chain; },
      where() { return chain; },
      orderBy(...args: unknown[]) { call.orderBy = args; return chain; },
      then(resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) {
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return chain as never;
  });
  return calls;
}

type ClosedSessions = Array<{ sessionId: string; machineId: string }>;
type ManagerCalls = {
  getSession: string[];
  closeSession: Array<[string, string]>;
  afterSessionsClosed: Array<[ClosedSessions, string]>;
};
const NO_CALLS: ManagerCalls = { getSession: [], closeSession: [], afterSessionsClosed: [] };

/** A session manager that knows one terminal and records what it is asked. */
function createManager(session: Record<string, unknown> | null) {
  const calls: ManagerCalls = { getSession: [], closeSession: [], afterSessionsClosed: [] };
  const manager = {
    async getSession(sessionId: string) {
      calls.getSession.push(sessionId);
      return session;
    },
    async closeSession(sessionId: string, reason: string) {
      calls.closeSession.push([sessionId, reason]);
    },
    async afterSessionsClosed(sessions: ClosedSessions, reason: string) {
      calls.afterSessionsClosed.push([[...sessions], reason]);
    },
  };
  return { manager: manager as never, calls };
}

const TERMINAL = { sessionId: "sess_1", machineId: "m_1", createdByUserId: "user-1", state: "ready" };

async function register(manager: unknown = {}) {
  const server = createServer();
  await registerMachineRoutes(server, manager as never);
  return server;
}

function handlerFor(server: Awaited<ReturnType<typeof register>>, route: string): RouteHandler {
  const handler = server.handlers.get(route);
  assert.ok(handler, route);
  return handler;
}

const LIST = "GET /api/machines";
const SESSIONS = "GET /api/machines/:machineId/sessions";
const CLOSE = "DELETE /api/machines/:machineId/sessions/:sessionId";
const REMOVE = "DELETE /api/machines/:machineId";

const SECOND_USER = { ...SESSION, user: { ...SESSION.user, id: "user-2" } };
const ownedMachine = (userId: string, machineId = "m_1") =>
  and(eq(machineTable.machineId, asMachineId(machineId)), eq(machineTable.createdByUserId, userId),
    isNull(machineTable.deletedAt));

function forbidTransaction() {
  return mock.method(db, "transaction", async () => {
    throw new Error("must not open a transaction");
  });
}

test("machine routes register the device inventory and session endpoints", async () => {
  const server = await register();

  assert.deepEqual(
    server.routes.map(({ method, path }) => `${method} ${path}`).sort(),
    [CLOSE, LIST, REMOVE, SESSIONS].sort(),
  );
});

test("machine routes reject unauthenticated requests before any read or daemon work", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => null);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  const findFirst = mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const transaction = forbidTransaction();
  const { manager, calls } = createManager(TERMINAL);
  const server = await register(manager);

  const unauthorized = { statusCode: 401, payload: { error: "unauthorized" } };
  assert.deepEqual(await invokeRoute(handlerFor(server, LIST), {}), unauthorized);
  assert.deepEqual(await invokeRoute(handlerFor(server, SESSIONS), { params: { machineId: "m_1" } }), unauthorized);
  assert.deepEqual(
    await invokeRoute(handlerFor(server, CLOSE), { params: { machineId: "m_1", sessionId: "sess_1" } }),
    unauthorized,
  );
  assert.deepEqual(await invokeRoute(handlerFor(server, REMOVE), { params: { machineId: "m_1" } }), unauthorized);
  assert.equal(select.mock.callCount(), 0);
  assert.equal(findFirst.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
  assert.deepEqual(calls, NO_CALLS);
});

test("GET /api/machines lists the viewer's machines in creation order with the Buds granted each", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const machines = [
    { ...MACHINE_ROW, machineId: "b_legacy", tags: ["dev"], capabilities: ["terminal"], createdAt: new Date("2026-01-01") },
    { ...MACHINE_ROW, machineId: "m_2", name: "studio", status: "offline", lastSeenAt: null, createdAt: new Date("2026-02-01") },
    { ...MACHINE_ROW, machineId: "m_3", name: "spare", createdAt: new Date("2026-03-01") },
  ];
  const grants = [
    { machineId: "b_legacy", budId: "bud_1" },
    { machineId: "m_2", budId: "bud_1" },
    { machineId: "b_legacy", budId: "bud_2" },
  ];
  const calls = mockSelects([machines, grants]);
  const server = await register();

  const response = await invokeRoute(handlerFor(server, LIST), {});
  assert.equal(response.statusCode, 200);
  assert.equal(calls[0]?.from, machineTable);
  // Creation order, which never changes, with machine_id as the tiebreak.
  assert.deepEqual(calls[0]?.orderBy, [asc(machineTable.createdAt), asc(machineTable.machineId)]);
  assert.equal(calls[1]?.from, budMachineTable);
  assert.deepEqual(response.payload, [
    {
      machine_id: "b_legacy", name: "mbp", os: "macos", arch: "aarch64", version: "0.1.18", tags: ["dev"],
      capabilities: { legacy: ["terminal"] }, status: "online", last_seen_at: MACHINE_ROW.lastSeenAt,
      created_at: new Date("2026-01-01"), bud_ids: ["bud_1", "bud_2"],
    },
    {
      machine_id: "m_2", name: "studio", os: "macos", arch: "aarch64", version: "0.1.18", tags: [],
      capabilities: {}, status: "offline", last_seen_at: null,
      created_at: new Date("2026-02-01"), bud_ids: ["bud_1"],
    },
    {
      // A machine belongs to the account: it is listed even with no Bud granted.
      machine_id: "m_3", name: "spare", os: "macos", arch: "aarch64", version: "0.1.18", tags: [],
      capabilities: {}, status: "online", last_seen_at: MACHINE_ROW.lastSeenAt,
      created_at: new Date("2026-03-01"), bud_ids: [],
    },
  ]);
  // Device credentials never reach the wire.
  const wire = JSON.stringify(response.payload);
  for (const leaked of ["secret", "pubkey", "installation"]) {
    assert.ok(!wire.includes(leaked), leaked);
  }
});

test("GET /api/machines returns nothing for a viewer who owns no machine", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SECOND_USER as never);
  // Both reads are owner-filtered in SQL, so a second user gets empty results.
  mockSelects([[], []]);
  const server = await register();

  assert.deepEqual(await invokeRoute(handlerFor(server, LIST), {}), { statusCode: 200, payload: [] });
});

test("machine routes return 404 for signed-in non-owners before reading, closing or revoking", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SECOND_USER as never);
  // The owner-filtered machine lookup finds nothing for the second user.
  const findFirst = mock.method(db.query.machineTable, "findFirst", async (_query?: unknown) => null);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read sessions");
  });
  const transaction = forbidTransaction();
  const { manager, calls } = createManager(TERMINAL);
  const server = await register(manager);

  const notFound = { statusCode: 404, payload: { error: "machine_not_found" } };
  assert.deepEqual(await invokeRoute(handlerFor(server, SESSIONS), { params: { machineId: "m_1" } }), notFound);
  assert.deepEqual(
    await invokeRoute(handlerFor(server, CLOSE), { params: { machineId: "m_1", sessionId: "sess_1" } }),
    notFound,
  );
  assert.deepEqual(await invokeRoute(handlerFor(server, REMOVE), { params: { machineId: "m_1" } }), notFound);
  assert.equal(findFirst.mock.callCount(), 3);
  for (const call of findFirst.mock.calls) {
    // Resolved for the acting viewer, not by machine id alone.
    assert.deepEqual((call.arguments[0] as { where: unknown }).where, ownedMachine("user-2"));
  }
  assert.equal(select.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
  assert.deepEqual(calls, NO_CALLS);
});

test("GET /api/machines/:machineId/sessions lists the machine's open terminals with their threads", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const at = (iso: string) => new Date(iso);
  const calls = mockSelects([[
    {
      session_id: "sess_1", handle: "t1", label: null, is_default: true, state: "ready",
      thread_id: "thread-1", bud_id: "bud_1", thread_title: "Deploy", thread_deleted_at: null,
      created_at: at("2026-09-01T00:00:00.000Z"), started_at: at("2026-09-01T00:00:01.000Z"),
      last_activity_at: at("2026-09-01T00:05:00.000Z"), output_bytes: 120, total_output_bytes: 4096,
    },
    {
      // Its thread was deleted; the row still lists so the terminal can be closed.
      session_id: "sess_2", handle: "t2", label: "dev server", is_default: false, state: "pending",
      thread_id: "thread-2", bud_id: "bud_2", thread_title: null, thread_deleted_at: at("2026-09-02T00:00:00.000Z"),
      created_at: null, started_at: null, last_activity_at: null, output_bytes: null, total_output_bytes: null,
    },
  ]]);
  const server = await register();

  const response = await invokeRoute(handlerFor(server, SESSIONS), { params: { machineId: "m_1" } });
  assert.equal(response.statusCode, 200);
  assert.equal(calls[0]?.from, terminalSessionTable);
  assert.deepEqual(response.payload, {
    sessions: [
      {
        session_id: "sess_1", handle: "t1", label: null, is_default: true, state: "ready",
        thread_id: "thread-1", bud_id: "bud_1", thread_title: "Deploy", thread_deleted: false,
        created_at: "2026-09-01T00:00:00.000Z", started_at: "2026-09-01T00:00:01.000Z",
        last_activity_at: "2026-09-01T00:05:00.000Z", output_bytes: 120, total_output_bytes: 4096,
      },
      {
        session_id: "sess_2", handle: "t2", label: "dev server", is_default: false, state: "pending",
        thread_id: "thread-2", bud_id: "bud_2", thread_title: null, thread_deleted: true,
        created_at: null, started_at: null, last_activity_at: null, output_bytes: 0, total_output_bytes: 0,
      },
    ],
    // No daemon is connected in this process.
    machine_online: false,
  });
});

test("DELETE /api/machines/:machineId/sessions/:sessionId only closes the viewer's terminal on that machine", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const params = { machineId: "m_1", sessionId: "sess_1" };

  const refused: Array<[string, Record<string, unknown> | null, number, string]> = [
    ["unknown terminal", null, 404, "session_not_found"],
    // The viewer owns both machines, but the terminal is on the other one.
    ["terminal on another machine", { ...TERMINAL, machineId: "m_2" }, 404, "session_not_found"],
    ["another user's terminal", { ...TERMINAL, createdByUserId: "user-2" }, 404, "session_not_found"],
    ["already closed", { ...TERMINAL, state: "closed" }, 409, "session_already_closed"],
  ];
  for (const [label, session, statusCode, error] of refused) {
    const { manager, calls } = createManager(session);
    const server = await register(manager);
    assert.deepEqual(await invokeRoute(handlerFor(server, CLOSE), { params }), { statusCode, payload: { error } }, label);
    assert.deepEqual(calls.closeSession, [], label);
  }

  const { manager, calls } = createManager(TERMINAL);
  const server = await register(manager);
  assert.deepEqual(await invokeRoute(handlerFor(server, CLOSE), { params }), {
    statusCode: 200,
    // The machine is offline here, so the close is recorded but not yet carried out on it.
    payload: { ok: true, session_id: "sess_1", closed_on_machine: false },
  });
  assert.deepEqual(calls, { getSession: ["sess_1"], closeSession: [["sess_1", "user_requested"]], afterSessionsClosed: [] });
});

test("DELETE /api/machines/:machineId finishes the revocation after the transaction with reason machine_deleted", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const findFirst = mock.method(db.query.machineTable, "findFirst", async (_query?: unknown) => MACHINE_ROW as never);
  const effects = {
    terminals: [{ sessionId: "sess_1", machineId: "m_1" }, { sessionId: "sess_2", machineId: "m_1" }],
    // No such stream is attached in this process; resetting it is a no-op.
    fileStreams: ["fstream_gone"],
    proxyStreams: ["pstream_gone"],
    browserMachines: ["m_1"],
    threads: ["thread-1"],
  };
  // The revocation's SQL is covered against PostgreSQL in machines/revocation.test.ts;
  // here the transaction resolves to what it would return.
  const transaction = mock.method(db, "transaction", async () => effects);
  const { manager, calls } = createManager(TERMINAL);
  const server = await register(manager);

  assert.deepEqual(await invokeRoute(handlerFor(server, REMOVE), { params: { machineId: "m_1" } }), {
    statusCode: 200,
    payload: { ok: true, machine_id: "m_1" },
  });
  assert.deepEqual((findFirst.mock.calls[0]?.arguments[0] as { where: unknown }).where, ownedMachine("user-1"));
  assert.equal(transaction.mock.callCount(), 1);
  // The machine can no longer be reached: its terminals are dropped, not closed one by one.
  assert.deepEqual(calls, { getSession: [], closeSession: [], afterSessionsClosed: [[effects.terminals, "machine_deleted"]] });
});

test("DELETE /api/machines/:machineId returns 404 when the revocation finds no machine for the owner", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  // Removed between the ownership lookup and the lock.
  mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const statements: Array<{ op: string; table?: unknown; where?: unknown; locked?: boolean }> = [];
  const statement = (op: string, table?: unknown) => {
    const entry: (typeof statements)[number] = { op, table };
    statements.push(entry);
    const chain = {
      from(source: unknown) { entry.table = source; return chain; },
      where(condition: unknown) { entry.where = condition; return chain; },
      for() { entry.locked = true; return chain; },
      limit: async () => [],
    };
    return chain;
  };
  const tx = {
    select: () => statement("select"),
    delete: (table: unknown) => statement("delete", table),
    update: (table: unknown) => statement("update", table),
    insert: (table: unknown) => statement("insert", table),
  };
  mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) => callback(tx));
  const { manager, calls } = createManager(TERMINAL);
  const server = await register(manager);

  assert.deepEqual(
    await invokeRoute(handlerFor(server, REMOVE), { params: { machineId: "m_1" } }),
    { statusCode: 404, payload: { error: "machine_not_found" } },
  );
  // The real deleteMachine ran: it looked for the viewer's own machine and stopped.
  assert.equal(statements.length, 1);
  assert.deepEqual([statements[0]?.op, statements[0]?.table, statements[0]?.locked], ["select", machineTable, true]);
  assert.deepEqual(statements[0]?.where, ownedMachine("user-1"));
  assert.deepEqual(calls, NO_CALLS);
});
