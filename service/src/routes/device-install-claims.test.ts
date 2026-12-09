import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { getTableColumns, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { auth } from "../auth/auth.js";
import { db } from "../db/client.js";
import { budTable } from "../db/schema.js";
import {
  buildInstallCommand,
  registerDeviceInstallClaimRoutes,
} from "./device-install-claims.js";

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
    post: addRoute("POST"),
  } as unknown as FastifyInstance & {
    routes: RegisteredRoute[];
    handlers: Map<string, RouteHandler>;
  };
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
    expiresAt: new Date("2026-05-30T20:00:00.000Z"),
  },
};

test("device install claim routes register issuance and owner read endpoints", async () => {
  const server = createServer();

  await registerDeviceInstallClaimRoutes(server);

  assert.deepEqual(
    server.routes.map(({ method, path }) => `${method} ${path}`).sort(),
    [
      "GET /api/device-install-claims/:installClaimId",
      "POST /api/device-install-claims",
    ].sort(),
  );
});

test("device install claim create requires auth", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => null);

  const server = createServer();
  await registerDeviceInstallClaimRoutes(server);

  const handler = server.handlers.get("POST /api/device-install-claims");
  assert.ok(handler);

  assert.deepEqual(await invokeRoute(handler, { body: {} }), {
    statusCode: 401,
    payload: { error: "unauthorized" },
  });
});

test("device install claim create stamps owner and returns service-generated command", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);

  const insertedValues: Array<Record<string, unknown>> = [];
  mock.method(db, "insert", () => ({
    values(values: Record<string, unknown>) {
      insertedValues.push(values);
      return Promise.resolve();
    },
  }) as never);

  const server = createServer();
  await registerDeviceInstallClaimRoutes(server);

  const handler = server.handlers.get("POST /api/device-install-claims");
  assert.ok(handler);

  const response = await invokeRoute(handler, {
    body: { device_name_hint: "Adam's Mac" },
  });

  assert.equal(response.statusCode, 201);
  const inserted = insertedValues[0];
  assert.ok(inserted);
  assert.equal(inserted.createdByUserId, "user-1");
  assert.equal(inserted.deviceNameHint, "Adam's Mac");
  assert.equal(typeof inserted.claimTokenHash, "string");
  assert.match((response.payload as { claim_id: string }).claim_id, /^bic_/);
  assert.match(
    (response.payload as { install_command: string }).install_command,
    /^curl -fsSL https:\/\/get\.bud\.dev\/install\.sh \| env BUD_CLAIM_ID='bic_/,
  );
  assert.equal(
    (response.payload as { public_install_command: string }).public_install_command,
    "curl -fsSL https://get.bud.dev/install.sh | sh",
  );
});

const dialect = new PgDialect();

/**
 * Answer `db.query.budTable.findFirst` from fixture rows, filtered by the
 * query's own conditions (`column = value` / `column IS NULL` joined by AND),
 * so the ownership check is the route's and not the fixture's.
 */
function mockBudLookup(buds: Array<Record<string, unknown>>) {
  const keyByColumn = new Map(Object.entries(getTableColumns(budTable)).map(([key, column]) => [column.name, key]));
  return mock.method(db.query.budTable, "findFirst", (async (query?: { where?: SQL }) => {
    assert.ok(query?.where, "the Bud lookup must be scoped");
    const rendered = dialect.sqlToQuery(query.where);
    return buds.find((row) => rendered.sql.replace(/^\((.*)\)$/, "$1").split(" and ").every((clause) => {
      const match = /^"[^"]+"\."([^"]+)" (?:= \$(\d+)|is null)$/.exec(clause);
      const key = match ? keyByColumn.get(match[1]!) : undefined;
      if (!match || !key) throw new Error(`unsupported condition: ${clause}`);
      return match[2] ? row[key] === rendered.params[Number(match[2]) - 1] : row[key] == null;
    }));
  }) as never);
}

function mockClaimInsert() {
  const insertedValues: Array<Record<string, unknown>> = [];
  mock.method(db, "insert", () => ({
    values(values: Record<string, unknown>) {
      insertedValues.push(values);
      return Promise.resolve();
    },
  }) as never);
  return insertedValues;
}

test("device install claim create refuses a bud_id that is not the viewer's live Bud and inserts nothing", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const lookup = mockBudLookup([
    { budId: "bud_theirs", createdByUserId: "user-other", deletedAt: null },
    { budId: "bud_deleted", createdByUserId: "user-1", deletedAt: new Date("2026-10-01") },
    { budId: "bud_mine", createdByUserId: "user-1", deletedAt: null },
  ]);
  const insertedValues = mockClaimInsert();

  const server = createServer();
  await registerDeviceInstallClaimRoutes(server);
  const handler = server.handlers.get("POST /api/device-install-claims");
  assert.ok(handler);

  for (const budId of ["bud_theirs", "bud_deleted", "bud_missing"]) {
    assert.deepEqual(await invokeRoute(handler, { body: { bud_id: budId } }), {
      statusCode: 404,
      payload: { error: "bud_not_found" },
    });
  }
  assert.equal(lookup.mock.callCount(), 3);
  assert.deepEqual(insertedValues, []);
});

test("device install claim create stores the viewer's bud_id as the Bud to grant; none stores null", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const lookup = mockBudLookup([
    { budId: "bud_theirs", createdByUserId: "user-other", deletedAt: null },
    { budId: "bud_mine", createdByUserId: "user-1", deletedAt: null },
  ]);
  const insertedValues = mockClaimInsert();

  const server = createServer();
  await registerDeviceInstallClaimRoutes(server);
  const handler = server.handlers.get("POST /api/device-install-claims");
  assert.ok(handler);

  const response = await invokeRoute(handler, { body: { bud_id: "bud_mine" } });
  assert.equal(response.statusCode, 201);
  assert.match((response.payload as { claim_id: string }).claim_id, /^bic_/);
  assert.equal(insertedValues.length, 1);
  assert.equal(insertedValues[0]?.grantBudId, "bud_mine");
  assert.equal(insertedValues[0]?.createdByUserId, "user-1");

  // With no bud_id there is no Bud lookup and nothing to grant.
  assert.equal((await invokeRoute(handler, { body: {} })).statusCode, 201);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(insertedValues.length, 2);
  assert.equal(insertedValues[1]?.grantBudId, null);
});

test("device install claim read serializes grant_bud_id", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const row = {
    installClaimId: "dic_mine",
    claimTokenHash: "secret-hash",
    createdByUserId: "user-1",
    tenantId: null,
    deviceNameHint: null,
    installScope: "machine",
    grantBudId: "bud_mine" as string | null,
    expiresAt: new Date(Date.now() + 60_000),
    redeemedAt: null,
    redeemedMachineId: null,
    redeemedInstallationId: null,
    redeemedUserAgent: null,
    redeemedIp: null,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    updatedAt: new Date("2026-11-01T00:00:00.000Z"),
  };
  const findFirst = mock.method(db.query.deviceInstallClaimTable, "findFirst", async () => row as never);

  const server = createServer();
  await registerDeviceInstallClaimRoutes(server);
  const handler = server.handlers.get("GET /api/device-install-claims/:installClaimId");
  assert.ok(handler);

  const named = (await invokeRoute(handler, { params: { installClaimId: "dic_mine" } })).payload as Record<string, unknown>;
  assert.equal(named.grant_bud_id, "bud_mine");
  assert.equal(named.status, "pending");
  assert.ok(!JSON.stringify(named).includes("secret-hash"));

  findFirst.mock.mockImplementation(async () => ({ ...row, grantBudId: null }) as never);
  const bare = (await invokeRoute(handler, { params: { installClaimId: "dic_mine" } })).payload as Record<string, unknown>;
  assert.equal(bare.grant_bud_id, null);
});

test("device install claim read returns 404 for signed-in non-owner", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.deviceInstallClaimTable, "findFirst", async () => null);

  const server = createServer();
  await registerDeviceInstallClaimRoutes(server);

  const handler = server.handlers.get("GET /api/device-install-claims/:installClaimId");
  assert.ok(handler);

  assert.deepEqual(await invokeRoute(handler, { params: { installClaimId: "dic_other" } }), {
    statusCode: 404,
    payload: { error: "device_install_claim_not_found" },
  });
});

test("install command shell-quotes claim tokens", () => {
  assert.equal(
    buildInstallCommand("bic_a'b"),
    "curl -fsSL https://get.bud.dev/install.sh | env BUD_CLAIM_ID='bic_a'\"'\"'b' sh",
  );
});
