import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { auth } from "../auth/auth.js";
import { BUD_ACCENT_PALETTE } from "../bud-accent.js";
import { and, asc, eq, isNull } from "drizzle-orm";
import { FIRST_BUD_NAME } from "../buds/repository.js";
import { db } from "../db/client.js";
import { asBudId, asMachineId, budMachineTable, budTable, machineTable } from "../db/schema.js";
import { providerRegistry } from "../llm/index.js";
import { registerBudRoutes } from "./buds.js";
import { ThreadCreationRepository } from "./threads/creation-repository.js";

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

  // Fastify's alias for `status`; the model-selection errors use it.
  code(code: number): this {
    return this.status(code);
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
    post: addRoute("POST"),
    put: addRoute("PUT"),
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

const BUD_ROW = {
  budId: "bud_1",
  name: "mbp",
  accentColor: BUD_ACCENT_PALETTE[0]! as string | null,
  originMachineId: "m_1" as string | null,
  defaultModelId: null as string | null,
  defaultReasoningEffort: null as string | null,
  deletedAt: null as Date | null,
  tenantId: null,
  createdByUserId: "user-1",
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
};

const MACHINE_ROW = {
  machineId: "m_1",
  installationId: "install-1",
  name: "mbp",
  os: "macos",
  arch: "aarch64",
  version: "0.1.18",
  tags: [] as string[],
  capabilities: {},
  status: "online",
  lastSeenAt: new Date("2026-09-01T00:00:00.000Z"),
  deviceSecret: "secret",
  devicePubkey: "pubkey",
  tenantId: null,
  createdByUserId: "user-1",
  createdAt: new Date("2026-08-01T00:00:00.000Z"),
};

type GrantRow = { budId: string; isDefault: boolean; machine: typeof MACHINE_ROW };
type SelectCall = { from?: unknown; where?: unknown; orderBy?: unknown[] };

/**
 * `db.select` stand-in: each call resolves to the next entry of `results`,
 * whatever the chain (`from`/`innerJoin`/`where`/`orderBy`), and records the
 * table and ordering it was asked for.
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
      where(condition: unknown) { call.where = condition; return chain; },
      orderBy(...args: unknown[]) { call.orderBy = args; return chain; },
      then(resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) {
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return chain as never;
  });
  return calls;
}

const SECOND_USER = { ...SESSION, user: { ...SESSION.user, id: "user-2" } };

/**
 * `db.select` stand-in for the read a route does after a write
 * (`loadSerializedBud`): the owner's Buds, then the Bud's granted machines.
 * Also answers `listGrantedMachines`, which reads the same grant rows.
 */
function mockBudReads(buds: () => unknown[], grants: () => unknown[] = () => []) {
  return mock.method(db, "select", () => {
    let table: unknown;
    const chain = {
      from(source: unknown) { table = source; return chain; },
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      then(resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) {
        return Promise.resolve(table === budTable ? buds() : grants()).then(resolve, reject);
      },
    };
    return chain as never;
  });
}

type TxOp = {
  op: "select" | "insert" | "update" | "delete";
  table?: unknown;
  values?: unknown;
  where?: unknown;
  locked?: boolean;
};

/**
 * A transaction stand-in. Every statement is recorded in order with its table,
 * values and condition; `rows` supplies what a statement resolves to (selects
 * and `returning()` alike).
 */
function makeTx(rows: (op: TxOp) => unknown[] = () => []) {
  const ops: TxOp[] = [];
  const statement = (kind: TxOp["op"], table?: unknown) => {
    const op: TxOp = { op: kind, table };
    ops.push(op);
    const chain = {
      from(source: unknown) { op.table = source; return chain; },
      innerJoin: () => chain,
      where(condition: unknown) { op.where = condition; return chain; },
      orderBy: () => chain,
      limit: () => chain,
      for() { op.locked = true; return chain; },
      values(values: unknown) { op.values = values; return chain; },
      set(values: unknown) { op.values = values; return chain; },
      returning: () => chain,
      then(resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) {
        return Promise.resolve().then(() => rows(op)).then(resolve, reject);
      },
    };
    return chain;
  };
  const tx = {
    select: () => statement("select"),
    selectDistinct: () => statement("select"),
    insert: (table: unknown) => statement("insert", table),
    update: (table: unknown) => statement("update", table),
    delete: (table: unknown) => statement("delete", table),
  };
  const writes = () => ops.filter((op) => op.op !== "select");
  return { tx, ops, writes };
}

/** `db.transaction` runs the route's callback against `tx`. */
function runTransactionWith(tx: unknown) {
  return mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) => callback(tx));
}

function forbidTransaction() {
  return mock.method(db, "transaction", async () => {
    throw new Error("must not open a transaction");
  });
}

type ClosedCall = [Array<{ sessionId: string; machineId: string }>, string];

/** The terminal session manager as the Bud routes use it: only `afterSessionsClosed`. */
function createTerminals(log?: string[]) {
  const closed: ClosedCall[] = [];
  const manager = {
    async afterSessionsClosed(sessions: ClosedCall[0], reason: string) {
      log?.push("afterSessionsClosed");
      closed.push([[...sessions], reason]);
    },
  };
  return { manager: manager as never, closed };
}

const NO_TERMINALS = createTerminals().manager;

const LIST = "GET /api/buds";
const CREATE = "POST /api/buds";
const CLONE = "POST /api/buds/:budId/clone";
const UPDATE = "PATCH /api/buds/:budId";
const DELETE_BUD = "DELETE /api/buds/:budId";
const GRANT = "PUT /api/buds/:budId/machines/:machineId";
const UNGRANT = "DELETE /api/buds/:budId/machines/:machineId";

async function registerHandler(route: string, terminals: unknown = NO_TERMINALS) {
  const server = createServer();
  await registerBudRoutes(server, terminals as never);
  const handler = server.handlers.get(route);
  assert.ok(handler, route);
  return handler;
}

const ownedBud = (userId: string, budId = "bud_1") =>
  and(eq(budTable.budId, asBudId(budId)), eq(budTable.createdByUserId, userId), isNull(budTable.deletedAt));
const ownedMachine = (userId: string, machineId = "m_1") =>
  and(eq(machineTable.machineId, asMachineId(machineId)), eq(machineTable.createdByUserId, userId),
    isNull(machineTable.deletedAt));

async function registerPatchHandler() {
  const server = createServer();
  await registerBudRoutes(server, NO_TERMINALS);
  const handler = server.handlers.get("PATCH /api/buds/:budId");
  assert.ok(handler);
  return handler;
}

test("bud routes register the agent inventory, lifecycle and grant endpoints", async () => {
  const server = createServer();

  await registerBudRoutes(server, NO_TERMINALS);

  // The device inventory and its sessions live in routes/machines.ts.
  assert.deepEqual(
    server.routes.map(({ method, path }) => `${method} ${path}`).sort(),
    [LIST, CREATE, CLONE, UPDATE, DELETE_BUD, GRANT, UNGRANT].sort(),
  );
});

test("GET /api/buds rejects unauthenticated requests before reading", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => null);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });

  const server = createServer();
  await registerBudRoutes(server, NO_TERMINALS);
  const handler = server.handlers.get("GET /api/buds");
  assert.ok(handler);
  assert.deepEqual(await invokeRoute(handler, {}), { statusCode: 401, payload: { error: "unauthorized" } });
  assert.equal(select.mock.callCount(), 0);
});

test("GET /api/buds lists by creation order and resolves missing accents positionally", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  // The query orders by created_at asc (bud_id tiebreak); the mock returns
  // rows in that order and records the orderBy arguments.
  const rows = [
    { ...BUD_ROW, budId: "bud_1", accentColor: null, createdAt: new Date("2026-01-01") },
    { ...BUD_ROW, budId: "bud_2", accentColor: BUD_ACCENT_PALETTE[4], createdAt: new Date("2026-02-01") },
    { ...BUD_ROW, budId: "bud_3", accentColor: null, createdAt: new Date("2026-03-01") },
  ];
  const calls = mockSelects([rows, []]);

  const server = createServer();
  await registerBudRoutes(server, NO_TERMINALS);
  const handler = server.handlers.get("GET /api/buds");
  assert.ok(handler);

  const response = await invokeRoute(handler, {});
  assert.equal(response.statusCode, 200);
  // Ordered by created_at asc then bud_id asc.
  assert.equal(calls[0]?.from, budTable);
  // Owner-filtered in SQL; a deleted Bud is not listed, nor is one an agent created (unlisted).
  assert.deepEqual(calls[0]?.where, and(eq(budTable.createdByUserId, "user-1"), isNull(budTable.deletedAt), eq(budTable.listed, true)));
  // `include_unlisted=true` drops only the listed filter, never the owner filter.
  const all = mockSelects([rows, []]);
  assert.equal((await invokeRoute(handler, { query: { include_unlisted: "true" } })).statusCode, 200);
  assert.deepEqual(all[0]?.where, and(eq(budTable.createdByUserId, "user-1"), isNull(budTable.deletedAt), undefined));
  assert.deepEqual(calls[0]?.orderBy, [asc(budTable.createdAt), asc(budTable.budId)]);
  assert.deepEqual(
    (response.payload as Array<{ bud_id: string; accent_color: string }>).map((bud) => [bud.bud_id, bud.accent_color]),
    [
      ["bud_1", BUD_ACCENT_PALETTE[0]], // oldest → pink
      ["bud_2", BUD_ACCENT_PALETTE[4]], // persisted green kept
      ["bud_3", BUD_ACCENT_PALETTE[1]], // next NULL row → orange
    ],
  );
});

test("GET /api/buds serializes each Bud with its granted machines, default first", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const buds = [
    { ...BUD_ROW, budId: "bud_1", defaultModelId: "gpt-6-luna", defaultReasoningEffort: "high", createdAt: new Date("2026-01-01") },
    { ...BUD_ROW, budId: "bud_2", name: "no machine yet", originMachineId: null, createdAt: new Date("2026-02-01") },
  ];
  // Grant order from the query is by grant creation; the default is not first.
  const grants: GrantRow[] = [
    { budId: "bud_1", isDefault: false, machine: { ...MACHINE_ROW, machineId: "m_old", name: "old", status: "offline" } },
    { budId: "bud_1", isDefault: true, machine: { ...MACHINE_ROW, machineId: "m_1" } },
  ];
  const calls = mockSelects([buds, grants]);

  const server = createServer();
  await registerBudRoutes(server, NO_TERMINALS);
  const handler = server.handlers.get("GET /api/buds");
  assert.ok(handler);

  const response = await invokeRoute(handler, {});
  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.from, budMachineTable);
  assert.deepEqual(response.payload, [
    {
      bud_id: "bud_1",
      name: "mbp",
      accent_color: BUD_ACCENT_PALETTE[0],
      default_model: "gpt-6-luna",
      default_reasoning_effort: "high",
      created_at: new Date("2026-01-01"),
      cloned_from_bud_id: null,
      listed: true,
      default_machine_id: "m_1",
      machines: [
        {
          machine_id: "m_1", name: "mbp", os: "macos", arch: "aarch64", version: "0.1.18", tags: [], capabilities: {},
          status: "online", last_seen_at: MACHINE_ROW.lastSeenAt, created_at: MACHINE_ROW.createdAt, is_default: true,
        },
        {
          machine_id: "m_old", name: "old", os: "macos", arch: "aarch64", version: "0.1.18", tags: [], capabilities: {},
          status: "offline", last_seen_at: MACHINE_ROW.lastSeenAt, created_at: MACHINE_ROW.createdAt, is_default: false,
        },
      ],
    },
    {
      bud_id: "bud_2",
      name: "no machine yet",
      accent_color: BUD_ACCENT_PALETTE[0],
      // No default of its own: a new thread uses the service default.
      default_model: null,
      default_reasoning_effort: null,
      created_at: new Date("2026-02-01"),
      cloned_from_bud_id: null,
      listed: true,
      default_machine_id: null,
      machines: [],
    },
  ]);
  // Device credentials and the retired display_name never reach the wire.
  const wire = JSON.stringify(response.payload);
  for (const leaked of ["secret", "pubkey", "device_secret", "deviceSecret", "display_name"]) {
    assert.ok(!wire.includes(leaked), leaked);
  }
});

test("PATCH /api/buds/:budId rejects unauthenticated requests", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => null);
  const update = mock.method(db, "update", () => {
    throw new Error("must not write");
  });

  const handler = await registerPatchHandler();
  assert.deepEqual(
    await invokeRoute(handler, { params: { budId: "bud_1" }, body: { name: "x" } }),
    { statusCode: 401, payload: { error: "unauthorized" } },
  );
  assert.equal(update.mock.callCount(), 0);
});

test("PATCH /api/buds/:budId returns 404 for signed-in non-owners before writing", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SECOND_USER as never);
  // The owner-filtered Bud lookup finds nothing for the second user.
  const findFirst = mock.method(db.query.budTable, "findFirst", async (_query?: unknown) => null);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  const update = mock.method(db, "update", () => {
    throw new Error("must not write");
  });

  const handler = await registerPatchHandler();
  const bodies = [
    { name: "x" },
    { accent_color: BUD_ACCENT_PALETTE[3] },
    // The model is not validated (and no machine is looked up) for a Bud the viewer does not own.
    { default_model: "gpt-6-luna" },
    { default_model: null },
    { default_model: "machine-local:m_1:qwen:7b", default_reasoning_effort: "high" },
  ];
  for (const body of bodies) {
    assert.deepEqual(
      await invokeRoute(handler, { params: { budId: "bud_1" }, body }),
      { statusCode: 404, payload: { error: "bud_not_found" } },
      JSON.stringify(body),
    );
  }
  assert.equal(findFirst.mock.callCount(), bodies.length);
  assert.deepEqual((findFirst.mock.calls[0]?.arguments[0] as { where: unknown }).where, ownedBud("user-2"));
  assert.equal(select.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
});

test("PATCH /api/buds/:budId validates the body", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const findFirst = mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const update = mock.method(db, "update", () => {
    throw new Error("must not write");
  });

  const handler = await registerPatchHandler();
  for (const body of [
    {},
    { accent_color: "#ff0000" },
    { accent_color: "oklch(0.5 0.1 10)" }, // in oklch form but too dark for the tinted chips
    { accent_color: "oklch(0.70 0.23 360)" },
    { display_name: "nope" }, // retired with the machine/Bud split; unknown keys are rejected
    { name: "ok", display_name: "nope" },
    { name: "x".repeat(121) },
    { name: 42 },
    { name: null },
    { name: "" }, // a Bud's name is its own now: there is no daemon name to reset to
    { name: "   " },
    { default_model: "" },
    { default_model: 42 },
    { default_model: "x".repeat(257) },
    { default_model: "gpt-6-luna", default_reasoning_effort: "" },
    { default_model: "gpt-6-luna", default_reasoning_effort: 3 },
    { default_model: "gpt-6-luna", model: "gpt-6-luna" },
  ]) {
    assert.deepEqual(
      await invokeRoute(handler, { params: { budId: "bud_1" }, body }),
      { statusCode: 400, payload: { error: "invalid_bud_update" } },
      JSON.stringify(body),
    );
  }
  assert.equal(findFirst.mock.callCount(), 0, "invalid bodies never reach the ownership lookup");
  assert.equal(update.mock.callCount(), 0);
});

test("PATCH /api/buds/:budId updates name and accent_color for the owner", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  // The owner's two Buds as stored: the older one has no persisted accent.
  const stored = [
    { ...BUD_ROW, budId: "bud_old", name: "old", accentColor: null as string | null, createdAt: new Date("2026-01-01") },
    { ...BUD_ROW },
  ];
  mock.method(db.query.budTable, "findFirst", async () => stored[1] as never);
  // After the write the route re-reads the owner's Buds (accent resolution) and the Bud's machines.
  const grants: GrantRow[] = [{ budId: "bud_1", isDefault: true, machine: MACHINE_ROW }];
  mock.method(db, "select", () => {
    let table: unknown;
    const chain = {
      from(source: unknown) { table = source; return chain; },
      innerJoin: () => chain,
      where: () => chain,
      orderBy: async () => (table === budTable ? stored : grants),
    };
    return chain as never;
  });

  const sets: Array<Record<string, unknown>> = [];
  let target = 1;
  mock.method(db, "update", () => ({
    set(values: Record<string, unknown>) {
      sets.push(values);
      return {
        where() {
          return {
            async returning() {
              stored[target] = { ...stored[target]!, ...values };
              return [stored[target]];
            },
          };
        },
      };
    },
  }) as never);

  const handler = await registerPatchHandler();

  const renamed = await invokeRoute(handler, {
    params: { budId: "bud_1" },
    body: { name: "  studio mac  ", accent_color: BUD_ACCENT_PALETTE[3] },
  });
  assert.equal(renamed.statusCode, 200);
  assert.deepEqual(sets[0], { name: "studio mac", accentColor: BUD_ACCENT_PALETTE[3] });
  const payload = renamed.payload as Record<string, unknown>;
  assert.equal(payload.bud_id, "bud_1");
  assert.equal(payload.name, "studio mac");
  assert.ok(!("display_name" in payload));
  assert.equal(payload.accent_color, BUD_ACCENT_PALETTE[3]);
  // The response is the same shape as the list: the Bud with its machines.
  assert.equal(payload.default_machine_id, "m_1");
  assert.deepEqual((payload.machines as Array<Record<string, unknown>>).map((m) => [m.machine_id, m.name, m.is_default]),
    [["m_1", "mbp", true]]);

  // Custom (hue-picker) colors are accepted as long as they are in-range oklch.
  const custom = await invokeRoute(handler, { params: { budId: "bud_1" }, body: { accent_color: "oklch(0.70 0.23 200)" } });
  assert.equal(custom.statusCode, 200);
  assert.deepEqual(sets[1], { accentColor: "oklch(0.70 0.23 200)" });
  assert.equal((custom.payload as Record<string, unknown>).name, "studio mac");
  assert.equal((custom.payload as Record<string, unknown>).accent_color, "oklch(0.70 0.23 200)");

  // Renaming the Bud leaves its machine's name alone.
  const nameOnly = await invokeRoute(handler, { params: { budId: "bud_1" }, body: { name: "Atlas" } });
  assert.deepEqual(sets[2], { name: "Atlas" });
  assert.equal((nameOnly.payload as Record<string, unknown>).name, "Atlas");
  assert.deepEqual((nameOnly.payload as { machines: Array<{ name: string }> }).machines.map((m) => m.name), ["mbp"]);

  // Renaming a Bud with no persisted accent does not write one, and the wire
  // value is resolved positionally as in the list, never NULL.
  target = 0;
  mock.method(db.query.budTable, "findFirst", async () => stored[0] as never);
  const legacy = await invokeRoute(handler, { params: { budId: "bud_old" }, body: { name: "Elder" } });
  assert.deepEqual(sets[3], { name: "Elder" });
  assert.deepEqual(
    [(legacy.payload as Record<string, unknown>).bud_id, (legacy.payload as Record<string, unknown>).name, (legacy.payload as Record<string, unknown>).accent_color],
    ["bud_old", "Elder", BUD_ACCENT_PALETTE[0]],
  );
});

/** `db.update(bud)` stand-in: records what was set and applies it to `stored[0]`. */
function mockBudUpdate(stored: Array<Record<string, unknown>>) {
  const sets: Array<Record<string, unknown>> = [];
  mock.method(db, "update", () => ({
    set(values: Record<string, unknown>) {
      sets.push(values);
      return {
        where() {
          return {
            async returning() {
              stored[0] = { ...stored[0]!, ...values };
              return [stored[0]];
            },
          };
        },
      };
    },
  }) as never);
  return sets;
}

const GENERIC_CAPABILITIES = {
  llm: {
    local_api: true,
    servers: [{
      id: "local", provider: "bud_local", compatibility: ["openai_chat_completions"], request_mode: "openai_chat_completions",
      generation_path: "/v1/chat/completions", models: [{ id: "qwen:7b" }], healthy: true,
    }],
  },
};

test("PATCH /api/buds/:budId sets, validates and clears the Bud's default model", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);
  const stored: Array<Record<string, unknown>> = [{ ...BUD_ROW }];
  mock.method(db.query.budTable, "findFirst", async () => stored[0] as never);
  mockBudReads(() => stored, () => [{ budId: "bud_1", isDefault: true, machine: MACHINE_ROW }]);
  const sets = mockBudUpdate(stored);
  const handler = await registerPatchHandler();
  const patch = (body: Record<string, unknown>) => invokeRoute(handler, { params: { budId: "bud_1" }, body });

  const set = await patch({ default_model: "gpt-6-luna", default_reasoning_effort: "high" });
  assert.equal(set.statusCode, 200);
  assert.deepEqual(sets, [{ defaultModelId: "gpt-6-luna", defaultReasoningEffort: "high" }]);
  const payload = set.payload as Record<string, unknown>;
  assert.deepEqual([payload.bud_id, payload.default_model, payload.default_reasoning_effort], ["bud_1", "gpt-6-luna", "high"]);

  // A model alone gets an effort the model supports; the stored pair is never half-set.
  const modelOnly = await patch({ default_model: "gpt-6-luna" });
  assert.equal(modelOnly.statusCode, 200);
  assert.equal(sets[1]?.defaultModelId, "gpt-6-luna");
  assert.equal(typeof sets[1]?.defaultReasoningEffort, "string");
  assert.deepEqual(Object.keys(sets[1]!).sort(), ["defaultModelId", "defaultReasoningEffort"]);

  // An effort without a model is refused after the ownership lookup and before any write.
  for (const body of [{ default_reasoning_effort: "high" }, { default_reasoning_effort: null }, { name: "x", default_reasoning_effort: "low" }]) {
    assert.deepEqual(await patch(body), {
      statusCode: 400,
      payload: { error: "invalid_bud_update", message: "default_reasoning_effort needs default_model" },
    }, JSON.stringify(body));
  }
  // An effort the model does not support is the thread route's error, with the supported values.
  const badEffort = await patch({ default_model: "gpt-6-luna", default_reasoning_effort: "bogus" });
  assert.equal(badEffort.statusCode, 400);
  assert.equal((badEffort.payload as Record<string, unknown>).error, "invalid_reasoning_effort");
  assert.equal((badEffort.payload as Record<string, unknown>).model, "gpt-6-luna");
  assert.ok(Array.isArray((badEffort.payload as Record<string, unknown>).supported_values));
  assert.equal(sets.length, 2, "nothing was written for the refused bodies");

  // null clears both columns, alone or alongside another field, whatever effort is sent with it.
  const cleared = await patch({ default_model: null });
  assert.equal(cleared.statusCode, 200);
  assert.deepEqual(sets[2], { defaultModelId: null, defaultReasoningEffort: null });
  assert.deepEqual(
    [(cleared.payload as Record<string, unknown>).default_model, (cleared.payload as Record<string, unknown>).default_reasoning_effort],
    [null, null],
  );
  await patch({ name: "Atlas", default_model: null, default_reasoning_effort: "high" });
  assert.deepEqual(sets[3], { name: "Atlas", defaultModelId: null, defaultReasoningEffort: null });
});

test("PATCH /api/buds/:budId refuses a model no provider serves", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  // No provider is mocked: the registry in this process serves nothing.
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const update = mock.method(db, "update", () => {
    throw new Error("must not write");
  });
  const handler = await registerPatchHandler();

  const response = await invokeRoute(handler, { params: { budId: "bud_1" }, body: { default_model: "not-a-model" } });
  assert.equal(response.statusCode, 400);
  assert.equal((response.payload as Record<string, unknown>).error, "invalid_model");
  assert.equal((response.payload as Record<string, unknown>).model, "not-a-model");
  assert.equal(update.mock.callCount(), 0);
});

test("PATCH /api/buds/:budId only accepts a machine-local default served by a machine the Bud is granted", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "bud_local" }) as never);
  const stored: Array<Record<string, unknown>> = [{ ...BUD_ROW }];
  mock.method(db.query.budTable, "findFirst", async () => stored[0] as never);
  let grants: GrantRow[] = [{ budId: "bud_1", isDefault: true, machine: MACHINE_ROW }];
  mockBudReads(() => stored, () => grants);
  const sets = mockBudUpdate(stored);
  const handler = await registerPatchHandler();
  const local = "machine-local:m_2:qwen:7b";
  const patch = () => invokeRoute(handler, { params: { budId: "bud_1" }, body: { default_model: local } });

  // m_2 is not granted to this Bud.
  assert.deepEqual(await patch(), {
    statusCode: 424,
    payload: { error: "local_model_unavailable", message: "This local model is served by a machine this Bud cannot use",
      model: local, bud_id: "bud_1" },
  });
  assert.equal(sets.length, 0);

  // Granted, online and serving it.
  grants = [...grants, { budId: "bud_1", isDefault: false,
    machine: { ...MACHINE_ROW, machineId: "m_2", capabilities: GENERIC_CAPABILITIES } }];
  const accepted = await patch();
  assert.equal(accepted.statusCode, 200);
  assert.equal(sets.length, 1);
  assert.equal(sets[0]?.defaultModelId, local);
  assert.equal((accepted.payload as Record<string, unknown>).default_model, local);
});

test("PATCH /api/buds/:budId returns 404 when the Bud is gone by the time it is written", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  mock.method(db, "update", () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }) as never);
  const handler = await registerPatchHandler();

  assert.deepEqual(
    await invokeRoute(handler, { params: { budId: "bud_1" }, body: { name: "x" } }),
    { statusCode: 404, payload: { error: "bud_not_found" } },
  );
  assert.equal(select.mock.callCount(), 0);
});

test("the new Bud routes reject unauthenticated requests before any read, write or revocation", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => null);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  const update = mock.method(db, "update", () => {
    throw new Error("must not write");
  });
  const transaction = forbidTransaction();
  const findBud = mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const findMachine = mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const terminals = createTerminals();

  const unauthorized = { statusCode: 401, payload: { error: "unauthorized" } };
  const requests: Array<[string, Record<string, unknown>]> = [
    [CREATE, { body: { name: "x", machine_id: "m_1" } }],
    [DELETE_BUD, { params: { budId: "bud_1" } }],
    [GRANT, { params: { budId: "bud_1", machineId: "m_1" }, body: { is_default: true } }],
    [UNGRANT, { params: { budId: "bud_1", machineId: "m_1" } }],
  ];
  for (const [route, request] of requests) {
    assert.deepEqual(await invokeRoute(await registerHandler(route, terminals.manager), request), unauthorized, route);
  }
  assert.equal(select.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
  assert.equal(findBud.mock.callCount(), 0);
  assert.equal(findMachine.mock.callCount(), 0);
  assert.deepEqual(terminals.closed, []);
});

test("Bud delete and grant routes return 404 for a signed-in non-owner before any write or revocation", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SECOND_USER as never);
  // The owner-filtered Bud lookup finds nothing for the second user, even
  // though the machine lookup would (it must never be reached).
  const findBud = mock.method(db.query.budTable, "findFirst", async (_query?: unknown) => null);
  const findMachine = mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  const update = mock.method(db, "update", () => {
    throw new Error("must not write");
  });
  const transaction = forbidTransaction();
  const terminals = createTerminals();

  const notFound = { statusCode: 404, payload: { error: "bud_not_found" } };
  const requests: Array<[string, Record<string, unknown>]> = [
    [DELETE_BUD, { params: { budId: "bud_1" } }],
    [GRANT, { params: { budId: "bud_1", machineId: "m_1" } }],
    [GRANT, { params: { budId: "bud_1", machineId: "m_1" }, body: { is_default: true } }],
    [UNGRANT, { params: { budId: "bud_1", machineId: "m_1" } }],
  ];
  for (const [route, request] of requests) {
    assert.deepEqual(await invokeRoute(await registerHandler(route, terminals.manager), request), notFound, route);
  }
  assert.equal(findBud.mock.callCount(), requests.length);
  for (const call of findBud.mock.calls) {
    // Resolved for the acting viewer, and never a deleted Bud.
    assert.deepEqual((call.arguments[0] as { where: unknown }).where, ownedBud("user-2"));
  }
  assert.equal(findMachine.mock.callCount(), 0);
  assert.equal(select.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
  assert.deepEqual(terminals.closed, []);
});

test("POST /api/buds validates the body before any lookup or write", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const findMachine = mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const transaction = forbidTransaction();
  const handler = await registerHandler(CREATE);

  for (const body of [
    { display_name: "nope" },
    { name: "ok", bud_id: "bud_mine" },
    { name: "ok", created_by_user_id: "user-2" },
    { name: "ok", is_default: true },
    { accent_color: "#ff0000" },
    { accent_color: "oklch(0.5 0.1 10)" }, // too dark for the tinted chips
    { accent_color: "oklch(0.70 0.23 360)" },
    { name: "" },
    { name: "   " },
    { name: "x".repeat(121) },
    { name: 42 },
    { machine_id: "" },
    { machine_id: 7 },
    { default_model: "" },
  ]) {
    assert.deepEqual(
      await invokeRoute(handler, { body }),
      { statusCode: 400, payload: { error: "invalid_bud" } },
      JSON.stringify(body),
    );
  }
  assert.equal(findMachine.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
});

/** The transaction `POST /api/buds` runs: `createBud`'s reads and inserts, answered from fixtures. */
function makeCreateTx(others: Array<Record<string, unknown>> = []) {
  const created: Array<Record<string, unknown>> = [];
  const { tx, ops, writes } = makeTx((op) => {
    if (op.op === "select" && op.table === budTable) return others;
    if (op.op === "insert" && op.table === budTable) {
      const row = { ...BUD_ROW, ...(op.values as Record<string, unknown>), createdAt: new Date("2026-10-01T00:00:00.000Z") };
      // `returning()` is awaited once; keep one row per insert.
      if (!created.some((bud) => bud.budId === row.budId)) created.push(row);
      return [row];
    }
    if (op.op === "insert" && op.table === budMachineTable) return [];
    if (op.op === "update" && op.table === budTable) {
      Object.assign(created[0]!, op.values);
      return [];
    }
    throw new Error(`unexpected ${op.op}`);
  });
  const grants = () => ops
    .filter((op) => op.op === "insert" && op.table === budMachineTable)
    .map((op) => op.values as { budId: string; machineId: string; isDefault: boolean })
    .map((grant) => ({ budId: grant.budId, isDefault: grant.isDefault, machine: { ...MACHINE_ROW, machineId: grant.machineId } }));
  return { tx, ops, writes, created, grants };
}

test("POST /api/buds with no name creates an owner-stamped Bud named FIRST_BUD_NAME with no machine", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const findMachine = mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const create = makeCreateTx();
  const transaction = runTransactionWith(create.tx);
  mockBudReads(() => create.created, create.grants);
  const handler = await registerHandler(CREATE);

  // No body at all is the same as an empty one.
  const response = await invokeRoute(handler, {});
  assert.equal(response.statusCode, 201);
  assert.equal(transaction.mock.callCount(), 1);
  assert.equal(findMachine.mock.callCount(), 0, "no machine was named, so none is looked up");

  // One write: the Bud. No grant, and no default-model write.
  assert.deepEqual(create.writes().map((op) => [op.op, op.table]), [["insert", budTable]]);
  const inserted = create.writes()[0]!.values as Record<string, unknown>;
  assert.equal(FIRST_BUD_NAME, "Bud");
  assert.equal(inserted.name, FIRST_BUD_NAME);
  assert.equal(inserted.createdByUserId, "user-1");
  assert.equal(inserted.originMachineId, null);
  assert.equal(inserted.tenantId, null);
  assert.match(String(inserted.budId), /^bud_[0-9A-HJKMNP-TV-Z]{26}$/);
  // The owner's first Bud takes the first palette colour.
  assert.equal(inserted.accentColor, BUD_ACCENT_PALETTE[0]);

  assert.deepEqual(response.payload, {
    bud_id: inserted.budId,
    name: FIRST_BUD_NAME,
    accent_color: BUD_ACCENT_PALETTE[0],
    default_model: null,
    default_reasoning_effort: null,
    created_at: new Date("2026-10-01T00:00:00.000Z"),
    cloned_from_bud_id: null,
    listed: true,
    default_machine_id: null,
    machines: [],
  });
});

test("POST /api/buds grants the named machine as the new Bud's default", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const findMachine = mock.method(db.query.machineTable, "findFirst", async (_query?: unknown) => MACHINE_ROW as never);
  const create = makeCreateTx([{ budId: "bud_0", accentColor: BUD_ACCENT_PALETTE[0], createdAt: new Date("2026-01-01") }]);
  runTransactionWith(create.tx);
  mockBudReads(() => create.created, create.grants);
  const handler = await registerHandler(CREATE);

  const response = await invokeRoute(handler, {
    body: { name: "  Atlas  ", accent_color: BUD_ACCENT_PALETTE[3], machine_id: "m_1" },
  });
  assert.equal(response.statusCode, 201);
  // The machine is resolved for the acting viewer before anything is created.
  assert.deepEqual((findMachine.mock.calls[0]?.arguments[0] as { where: unknown }).where, ownedMachine("user-1"));

  assert.deepEqual(create.writes().map((op) => [op.op, op.table]), [["insert", budTable], ["insert", budMachineTable]]);
  const bud = create.writes()[0]!.values as Record<string, unknown>;
  assert.deepEqual(
    [bud.name, bud.accentColor, bud.originMachineId, bud.createdByUserId],
    ["Atlas", BUD_ACCENT_PALETTE[3], "m_1", "user-1"],
  );
  assert.deepEqual(create.writes()[1]!.values, {
    budId: bud.budId, machineId: "m_1", isDefault: true, tenantId: null, createdByUserId: "user-1",
  });

  const payload = response.payload as Record<string, unknown>;
  assert.deepEqual([payload.bud_id, payload.name, payload.default_machine_id], [bud.budId, "Atlas", "m_1"]);
  assert.deepEqual((payload.machines as Array<Record<string, unknown>>).map((m) => [m.machine_id, m.is_default]), [["m_1", true]]);
});

test("POST /api/buds returns 404 and creates nothing for a machine the viewer does not own", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SECOND_USER as never);
  // m_1 belongs to user-1: the owner-filtered lookup finds nothing for user-2.
  const findMachine = mock.method(db.query.machineTable, "findFirst", async (_query?: unknown) => null);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  const transaction = forbidTransaction();
  const handler = await registerHandler(CREATE);

  for (const body of [{ machine_id: "m_1" }, { name: "Mine now", machine_id: "m_1", default_model: "gpt-6-luna" }]) {
    assert.deepEqual(
      await invokeRoute(handler, { body }),
      { statusCode: 404, payload: { error: "machine_not_found" } },
      JSON.stringify(body),
    );
  }
  assert.equal(findMachine.mock.callCount(), 2);
  assert.deepEqual((findMachine.mock.calls[0]?.arguments[0] as { where: unknown }).where, ownedMachine("user-2"));
  assert.equal(transaction.mock.callCount(), 0);
  assert.equal(select.mock.callCount(), 0);
});

test("POST /api/buds validates a default model before creating and stores it with the Bud", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const provider = mock.method(providerRegistry, "getProviderForModel", () => {
    throw new Error("No provider found");
  });
  const create = makeCreateTx();
  const transaction = runTransactionWith(create.tx);
  mockBudReads(() => create.created, create.grants);
  const handler = await registerHandler(CREATE);

  const unknownModel = await invokeRoute(handler, { body: { default_model: "not-a-model" } });
  assert.equal(unknownModel.statusCode, 400);
  assert.equal((unknownModel.payload as Record<string, unknown>).error, "invalid_model");
  const effortOnly = await invokeRoute(handler, { body: { default_reasoning_effort: "high" } });
  assert.equal(effortOnly.statusCode, 400);
  assert.equal((effortOnly.payload as Record<string, unknown>).message, "default_reasoning_effort needs default_model");
  assert.equal(transaction.mock.callCount(), 0, "a refused model creates nothing");

  provider.mock.mockImplementation(() => ({ name: "openai" }) as never);
  const response = await invokeRoute(handler, { body: { default_model: "gpt-6-luna", default_reasoning_effort: "high" } });
  assert.equal(response.statusCode, 201);
  assert.deepEqual(create.writes().map((op) => [op.op, op.table]), [["insert", budTable], ["update", budTable]]);
  const bud = create.writes()[0]!.values as Record<string, unknown>;
  assert.deepEqual(create.writes()[1]!.values, { defaultModelId: "gpt-6-luna", defaultReasoningEffort: "high" });
  // The model is written to the Bud just created, in the same transaction.
  assert.deepEqual(create.writes()[1]!.where, eq(budTable.budId, bud.budId as never));
  const payload = response.payload as Record<string, unknown>;
  assert.deepEqual([payload.bud_id, payload.default_model, payload.default_reasoning_effort], [bud.budId, "gpt-6-luna", "high"]);
});

type Grant = { machineId: string; isDefault: boolean };

/** The transaction the grant route runs: the Bud lock, then its current grants. */
function makeGrantTx(grants: Grant[]) {
  return makeTx((op) => {
    if (op.op === "select" && op.table === budTable) return [{ budId: "bud_1" }];
    if (op.op === "select" && op.table === budMachineTable) return grants;
    if (op.op === "select") throw new Error("unexpected select");
    return [];
  });
}

async function putGrant(grants: Grant[], machineId: string, body?: Record<string, unknown>) {
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  mock.method(db.query.machineTable, "findFirst", async () => ({ ...MACHINE_ROW, machineId }) as never);
  const grant = makeGrantTx(grants);
  runTransactionWith(grant.tx);
  mockBudReads(() => [BUD_ROW], () => [{ budId: "bud_1", isDefault: true, machine: MACHINE_ROW }]);
  const handler = await registerHandler(GRANT);
  const response = await invokeRoute(handler, { params: { budId: "bud_1", machineId }, body });
  return { response, ...grant };
}

const clearDefault = {
  op: "update", table: budMachineTable, values: { isDefault: false },
  where: and(eq(budMachineTable.budId, asBudId("bud_1")), eq(budMachineTable.isDefault, true)),
};
const insertGrant = (machineId: string, isDefault: boolean) => ({
  op: "insert", table: budMachineTable,
  values: { budId: "bud_1", machineId, isDefault, tenantId: null, createdByUserId: "user-1" },
});
const setGrantDefault = (machineId: string, isDefault: boolean) => ({
  op: "update", table: budMachineTable, values: { isDefault },
  where: and(eq(budMachineTable.budId, asBudId("bud_1")), eq(budMachineTable.machineId, asMachineId(machineId))),
});

test("PUT /api/buds/:budId/machines/:machineId validates the body before any lookup", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const findBud = mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const findMachine = mock.method(db.query.machineTable, "findFirst", async () => MACHINE_ROW as never);
  const transaction = forbidTransaction();
  const handler = await registerHandler(GRANT);

  for (const body of [{ default: true }, { is_default: true, machine_id: "m_2" }, { is_default: "yes" }, { is_default: null }]) {
    assert.deepEqual(
      await invokeRoute(handler, { params: { budId: "bud_1", machineId: "m_1" }, body }),
      { statusCode: 400, payload: { error: "invalid_grant" } },
      JSON.stringify(body),
    );
  }
  assert.equal(findBud.mock.callCount(), 0);
  assert.equal(findMachine.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
});

test("PUT /api/buds/:budId/machines/:machineId returns 404 for a machine the viewer does not own", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  // The viewer owns the Bud; the machine is another user's.
  const findMachine = mock.method(db.query.machineTable, "findFirst", async (_query?: unknown) => null);
  const transaction = forbidTransaction();
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  const handler = await registerHandler(GRANT);

  assert.deepEqual(
    await invokeRoute(handler, { params: { budId: "bud_1", machineId: "m_theirs" }, body: { is_default: true } }),
    { statusCode: 404, payload: { error: "machine_not_found" } },
  );
  assert.deepEqual((findMachine.mock.calls[0]?.arguments[0] as { where: unknown }).where, ownedMachine("user-1", "m_theirs"));
  assert.equal(transaction.mock.callCount(), 0);
  assert.equal(select.mock.callCount(), 0);
});

test("PUT /api/buds/:budId/machines/:machineId makes a Bud's first machine its default", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  // No body: nothing was asked about the default.
  const { response, ops, writes } = await putGrant([], "m_1");

  assert.equal(response.statusCode, 200);
  // The Bud is locked before its grants are read.
  assert.deepEqual(
    [ops[0]?.op, ops[0]?.table, ops[0]?.locked, ops[1]?.op, ops[1]?.table],
    ["select", budTable, true, "select", budMachineTable],
  );
  assert.deepEqual(ops[0]?.where, eq(budTable.budId, asBudId("bud_1")));
  assert.deepEqual(ops[1]?.where, eq(budMachineTable.budId, asBudId("bud_1")));
  assert.deepEqual(writes(), [clearDefault, insertGrant("m_1", true)]);
  // The response is the Bud in the list's shape.
  const payload = response.payload as Record<string, unknown>;
  assert.deepEqual([payload.bud_id, payload.default_machine_id], ["bud_1", "m_1"]);
});

test("PUT /api/buds/:budId/machines/:machineId keeps the existing default when another machine is added", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const existing = [{ machineId: "m_1", isDefault: true }];

  const added = await putGrant(existing, "m_2");
  assert.equal(added.response.statusCode, 200);
  assert.deepEqual(added.writes(), [insertGrant("m_2", false)]);

  mock.restoreAll();
  const explicit = await putGrant(existing, "m_2", { is_default: false });
  assert.deepEqual(explicit.writes(), [insertGrant("m_2", false)]);
});

test("PUT /api/buds/:budId/machines/:machineId moves the default only when is_default: true is sent", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const existing = [{ machineId: "m_1", isDefault: true }, { machineId: "m_2", isDefault: false }];

  // A new machine named as the default: the old default is cleared first.
  const added = await putGrant(existing, "m_3", { is_default: true });
  assert.equal(added.response.statusCode, 200);
  assert.deepEqual(added.writes(), [clearDefault, insertGrant("m_3", true)]);

  // An already granted machine becomes the default without a second grant row.
  mock.restoreAll();
  const moved = await putGrant(existing, "m_2", { is_default: true });
  assert.deepEqual(moved.writes(), [clearDefault, setGrantDefault("m_2", true)]);

  // Granting it again without is_default leaves it a non-default grant.
  mock.restoreAll();
  const repeated = await putGrant(existing, "m_2");
  assert.deepEqual(repeated.writes(), [setGrantDefault("m_2", false)]);

  // Repeating the default's grant keeps it the default.
  mock.restoreAll();
  const same = await putGrant(existing, "m_1");
  assert.deepEqual(same.writes(), [clearDefault, setGrantDefault("m_1", true)]);

  // The default is changed by naming a new one, never by unsetting it.
  mock.restoreAll();
  const unset = await putGrant(existing, "m_1", { is_default: false });
  assert.equal(unset.response.statusCode, 200);
  assert.deepEqual(unset.writes(), []);
});

const EFFECTS = {
  terminals: [{ sessionId: "sess_1", machineId: "m_1" }, { sessionId: "sess_2", machineId: "m_2" }],
  // No such stream is attached in this process; resetting it is a no-op.
  fileStreams: ["fstream_gone"],
  proxyStreams: ["pstream_gone"],
  browserMachines: ["m_1"],
  threads: ["thread-1", "thread-2", "thread-3"],
};

test("DELETE /api/buds/:budId finishes the revocation after the transaction with reason bud_deleted", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const log: string[] = [];
  // The revocation's SQL is covered against PostgreSQL in machines/revocation.test.ts;
  // here the transaction resolves to what it would return.
  const transaction = mock.method(db, "transaction", async () => {
    log.push("transaction");
    return EFFECTS;
  });
  const terminals = createTerminals(log);
  const handler = await registerHandler(DELETE_BUD, terminals.manager);

  assert.deepEqual(await invokeRoute(handler, { params: { budId: "bud_1" } }), {
    statusCode: 200,
    payload: { ok: true, bud_id: "bud_1", threads_deleted: 3 },
  });
  assert.equal(transaction.mock.callCount(), 1);
  assert.deepEqual(terminals.closed, [[EFFECTS.terminals, "bud_deleted"]]);
  assert.deepEqual(log, ["transaction", "afterSessionsClosed"]);
});

test("DELETE /api/buds/:budId returns 404 when the revocation finds no Bud for the owner", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  // Deleted between the ownership lookup and the lock.
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const gone = makeTx(() => []);
  runTransactionWith(gone.tx);
  const terminals = createTerminals();
  const handler = await registerHandler(DELETE_BUD, terminals.manager);

  assert.deepEqual(
    await invokeRoute(handler, { params: { budId: "bud_1" } }),
    { statusCode: 404, payload: { error: "bud_not_found" } },
  );
  // The real deleteBud ran: it looked for the viewer's own, undeleted Bud and stopped.
  assert.equal(gone.ops.length, 1);
  assert.deepEqual([gone.ops[0]?.op, gone.ops[0]?.table, gone.ops[0]?.locked], ["select", budTable, true]);
  assert.deepEqual(gone.ops[0]?.where, ownedBud("user-1"));
  assert.deepEqual(terminals.closed, []);
});

test("DELETE /api/buds/:budId/machines/:machineId finishes the revocation with reason grant_removed", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const log: string[] = [];
  const transaction = mock.method(db, "transaction", async () => {
    log.push("transaction");
    return EFFECTS;
  });
  // After the grant is gone the Bud has one machine left.
  mockBudReads(() => [BUD_ROW], () => [{ budId: "bud_1", isDefault: true, machine: { ...MACHINE_ROW, machineId: "m_2" } }]);
  const terminals = createTerminals(log);
  const handler = await registerHandler(UNGRANT, terminals.manager);

  const response = await invokeRoute(handler, { params: { budId: "bud_1", machineId: "m_1" } });
  assert.equal(response.statusCode, 200);
  assert.equal(transaction.mock.callCount(), 1);
  assert.deepEqual(terminals.closed, [[EFFECTS.terminals, "grant_removed"]]);
  assert.deepEqual(log, ["transaction", "afterSessionsClosed"]);
  // The response is the Bud as it is now.
  const payload = response.payload as Record<string, unknown>;
  assert.deepEqual([payload.bud_id, payload.default_machine_id], ["bud_1", "m_2"]);
  assert.deepEqual((payload.machines as Array<Record<string, unknown>>).map((m) => m.machine_id), ["m_2"]);
});

test("DELETE /api/buds/:budId/machines/:machineId returns 404 when there is no such grant", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read");
  });
  // The Bud is there; deleting the grant matches no row.
  const none = makeTx((op) => (op.op === "select" && op.table === budTable ? [{ budId: "bud_1" }] : []));
  runTransactionWith(none.tx);
  const terminals = createTerminals();
  const handler = await registerHandler(UNGRANT, terminals.manager);

  assert.deepEqual(
    await invokeRoute(handler, { params: { budId: "bud_1", machineId: "m_other" } }),
    { statusCode: 404, payload: { error: "grant_not_found" } },
  );
  // The real removeGrant ran for this viewer's Bud and the machine in the URL, and stopped at the missing grant.
  assert.deepEqual(none.ops.map((op) => [op.op, op.table]), [["select", budTable], ["delete", budMachineTable]]);
  assert.deepEqual(none.ops[0]?.where, ownedBud("user-1"));
  assert.deepEqual(none.ops[1]?.where, and(
    eq(budMachineTable.budId, asBudId("bud_1")),
    eq(budMachineTable.machineId, asMachineId("m_other")),
    eq(budMachineTable.createdByUserId, "user-1"),
  ));
  assert.deepEqual(terminals.closed, []);
  assert.equal(select.mock.callCount(), 0);
});

test("POST /api/buds/:budId/clone authorizes the source before creating anything", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const create = mock.method(ThreadCreationRepository.prototype, "createWithoutMessage", async () => {
    throw new Error("must not create");
  });
  const handler = await registerHandler(CLONE);

  mock.method(auth.api, "getSession", async () => null);
  assert.equal((await invokeRoute(handler, { params: { budId: "bud_1" } })).statusCode, 401);

  // Signed in, but the Bud is another user's: the same 404 as a Bud that does not exist.
  mock.method(auth.api, "getSession", async () => SECOND_USER as never);
  mock.method(db.query.budTable, "findFirst", async () => undefined);
  assert.deepEqual(await invokeRoute(handler, { params: { budId: "bud_1" } }),
    { statusCode: 404, payload: { error: "bud_not_found" } });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  assert.equal((await invokeRoute(handler, { params: { budId: "bud_1" }, body: { name: "x" } })).statusCode, 400);
  assert.equal(create.mock.callCount(), 0);
});

test("POST /api/buds/:budId/clone runs the one creation operation with the clone choice and no thread", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => BUD_ROW as never);
  const clone = { ...BUD_ROW, budId: "bud_2", name: "Bud copy", clonedFromBudId: "bud_1" };
  mockBudReads(() => [BUD_ROW, clone]);
  let duplicate = false;
  const create = mock.method(ThreadCreationRepository.prototype, "createWithoutMessage",
    async () => ({ bud: clone, thread: null, duplicate }) as never);
  const handler = await registerHandler(CLONE);

  const first = await invokeRoute(handler, { params: { budId: "bud_1" }, body: { creation_key: "k1" } });
  assert.equal(first.statusCode, 201);
  const payload = first.payload as Record<string, unknown>;
  assert.deepEqual([payload.bud_id, payload.name, payload.cloned_from_bud_id], ["bud_2", "Bud copy", "bud_1"]);
  const input = create.mock.calls[0]!.arguments[0] as Record<string, unknown>;
  assert.equal(input.owner, "user-1");
  assert.deepEqual(input.bud, { kind: "clone", sourceBudId: "bud_1" });
  assert.equal(input.context, null);
  assert.equal(input.key, "k1");

  // A retry with the same key returns the same clone, as 200.
  duplicate = true;
  assert.equal((await invokeRoute(handler, { params: { budId: "bud_1" }, body: { creation_key: "k1" } })).statusCode, 200);
});
