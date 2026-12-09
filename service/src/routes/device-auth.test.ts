import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { ZodError } from "zod";
import { auth } from "../auth/auth.js";
import { db } from "../db/client.js";
import { budMachineTable, budTable, deviceAuthFlowTable, deviceInstallClaimTable, machineTable } from "../db/schema.js";
import { registerDeviceAuthRoutes } from "./device-auth.js";
import { hashDeviceInstallClaimToken } from "./device-install-claims.js";

type RouteHandler = (request: Record<string, unknown>, reply: TestReply) => Promise<unknown> | unknown;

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

function createServer(): FastifyInstance & { handlers: Map<string, RouteHandler> } {
  const handlers = new Map<string, RouteHandler>();
  const addRoute =
    (method: string) =>
    (path: string, handler: RouteHandler) => {
      handlers.set(`${method} ${path}`, handler);
    };

  return {
    handlers,
    get: addRoute("GET"),
    post: addRoute("POST"),
  } as unknown as FastifyInstance & { handlers: Map<string, RouteHandler> };
}

async function invokeRoute(
  handler: RouteHandler,
  request: Record<string, unknown> = {},
): Promise<{ statusCode: number; payload: unknown }> {
  const reply = new TestReply();
  const result = await handler({ headers: {}, ip: "127.0.0.1", ...request }, reply);
  return {
    statusCode: reply.statusCode,
    payload: reply.sent ? reply.payload : result,
  };
}

type Row = Record<string, unknown>;
type Write = { table: unknown; values: Row };

const dialect = new PgDialect();

/**
 * Evaluate a drizzle condition against a fixture row, so the fake transaction
 * filters by what the code under test actually asked for (owner, Bud id,
 * `deleted_at IS NULL`). Supports `column = value` and `column IS NULL` joined
 * by AND; anything else throws rather than silently matching.
 */
function rowMatches(table: unknown, condition: SQL | undefined, row: Row): boolean {
  if (!condition) return true;
  const query = dialect.sqlToQuery(condition);
  const keyByColumn = new Map(Object.entries(getTableColumns(table as PgTable)).map(([key, column]) => [column.name, key]));
  return query.sql.replace(/^\((.*)\)$/, "$1").split(" and ").every((clause) => {
    const match = /^"[^"]+"\."([^"]+)" (?:= \$(\d+)|is null)$/.exec(clause);
    const key = match ? keyByColumn.get(match[1]!) : undefined;
    if (!match || !key) throw new Error(`unsupported condition: ${clause}`);
    return match[2] ? row[key] === query.params[Number(match[2]) - 1] : row[key] == null;
  });
}

type BudFixture = { budId: string; createdByUserId: string; tenantId?: string | null; deletedAt?: Date | null };
type GrantFixture = { budId: string; machineId: string; isDefault: boolean; createdByUserId?: string };

/**
 * A table-aware transaction stand-in for the claim flow. Bud and grant reads
 * are filtered by the query's own conditions; writes are recorded with their
 * table, so a test can tell the machine insert from a Bud or grant insert.
 */
function makeClaimTx(options: {
  claimToken?: string;
  /** The Bud the install claim asks the machine to be added to. */
  grantBudId?: string | null;
  flow?: Row | null;
  /** The machine already enrolled for this installation id, if any. */
  existingMachine?: Row | null;
  /** The owner's machines (name de-duplication input). */
  ownedMachines?: Array<{ machineId: string; name: string }>;
  /** Every Bud in the fixture database, whoever owns it. */
  buds?: BudFixture[];
  /** Grants that already exist. */
  grants?: GrantFixture[];
}) {
  const inserts: Write[] = [];
  const updates: Write[] = [];
  const into = (table: unknown) => inserts.filter((write) => write.table === table).map((write) => write.values);
  const updated = (table: unknown) => updates.filter((write) => write.table === table).map((write) => write.values);
  /** Grants as a later read would see them: the fixture's plus the ones inserted. */
  const grantRows = (): Row[] => [...(options.grants ?? []), ...into(budMachineTable)];
  const rowsFor = (table: unknown, condition: SQL | undefined): Row[] => {
    if (table === machineTable) return options.ownedMachines ?? [];
    if (table === budTable) return (options.buds ?? []).filter((row) => rowMatches(table, condition, row));
    if (table === budMachineTable) return grantRows().filter((row) => rowMatches(table, condition, row));
    throw new Error("unexpected select");
  };
  const tx = {
    query: {
      deviceInstallClaimTable: {
        findFirst: async () => ({
          installClaimId: "dic_test",
          claimTokenHash: hashDeviceInstallClaimToken(options.claimToken ?? ""),
          createdByUserId: "user-claim-owner",
          tenantId: null,
          deviceNameHint: null,
          installScope: "machine",
          grantBudId: options.grantBudId ?? null,
          expiresAt: new Date(Date.now() + 60_000),
          redeemedAt: null,
          redeemedMachineId: null,
          redeemedInstallationId: null,
          redeemedUserAgent: null,
          redeemedIp: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      deviceAuthFlowTable: {
        findFirst: async () => options.flow ?? null,
      },
      machineTable: {
        findFirst: async () => options.existingMachine ?? null,
      },
    },
    select() {
      return {
        from(table: unknown) {
          let condition: SQL | undefined;
          const chain = {
            where: (next: SQL) => {
              condition = next;
              return chain;
            },
            for: () => chain,
            limit: () => chain,
            then: (resolve: (value: Row[]) => unknown, reject: (reason: unknown) => unknown) =>
              Promise.resolve().then(() => rowsFor(table, condition)).then(resolve, reject),
          };
          return chain;
        },
      };
    },
    insert(table: unknown) {
      return {
        values(values: Row) {
          inserts.push({ table, values });
          return {
            returning: async () => [values],
            then: (resolve: (value: undefined) => unknown, reject: (reason: unknown) => unknown) =>
              Promise.resolve(undefined).then(resolve, reject),
          };
        },
      };
    },
    update(table: unknown) {
      return {
        set(values: Row) {
          updates.push({ table, values });
          return {
            where() {
              return Promise.resolve();
            },
          };
        },
      };
    },
  };
  return { tx, inserts, updates, into, updated, grantRows };
}

async function startWithClaim(tx: unknown, body: Row, headers: Row = {}) {
  mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) =>
    callback(tx),
  );
  const server = createServer();
  await registerDeviceAuthRoutes(server);
  const handler = server.handlers.get("POST /api/device-auth/start");
  assert.ok(handler);
  return invokeRoute(handler, { headers, body: { capabilities: {}, ...body } });
}

test("device auth start redeems valid install claims into an owner-stamped machine and creates no Bud", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const claimToken = "bic_test";
  // The owner has a Bud, but the claim names none: the machine joins nothing.
  const claim = makeClaimTx({ claimToken, buds: [{ budId: "bud_mine", createdByUserId: "user-claim-owner" }] });
  const response = await startWithClaim(claim.tx, {
    installation_id: "install-1",
    name: "Test Bud",
    os: "macos",
    arch: "aarch64",
    claim_id: claimToken,
  }, { "user-agent": "bud-test" });

  assert.equal(response.statusCode, 201);
  // Claiming a machine creates the machine only: no Bud, and no grant unless the claim names a Bud.
  assert.deepEqual(claim.inserts.map((write) => write.table), [deviceAuthFlowTable, machineTable]);
  assert.equal(claim.into(deviceAuthFlowTable)[0]?.installationId, "install-1");

  // The device: owner-stamped, with a new-style machine id.
  const [machine] = claim.into(machineTable);
  assert.equal(machine?.createdByUserId, "user-claim-owner");
  assert.equal(machine?.name, "Test Bud");
  assert.equal(machine?.installationId, "install-1");
  assert.match(String(machine?.machineId), /^m_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(!("accentColor" in machine!) && !("displayName" in machine!), "presentation belongs to the Bud");

  assert.ok(claim.updated(deviceAuthFlowTable).some((update) =>
    update.approvedByUserId === "user-claim-owner" && update.status === "approved" && update.machineId === machine?.machineId));
  assert.ok(
    claim.updated(deviceInstallClaimTable).some(
      (update) =>
        update.redeemedMachineId === machine?.machineId &&
        update.redeemedInstallationId === "install-1" &&
        update.redeemedUserAgent === "bud-test" &&
        update.redeemedIp === "127.0.0.1",
    ),
  );
});

test("device auth claim suffixes the requested name when the owner already has it", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const claimToken = "bic_test_dupe";
  const claim = makeClaimTx({
    claimToken,
    ownedMachines: [
      { machineId: "b_existing", name: "mbp" },
      { machineId: "m_existing2", name: "mbp-2" },
    ],
  });
  const response = await startWithClaim(claim.tx, {
    installation_id: "install-2",
    name: "mbp",
    os: "macos",
    arch: "aarch64",
    claim_id: claimToken,
  }, { "user-agent": "bud-test" });

  assert.equal(response.statusCode, 201);
  assert.equal(claim.into(machineTable)[0]?.name, "mbp-3");
  assert.deepEqual(claim.into(budTable), []);
});

const START_BODY = { installation_id: "install-3", name: "studio", os: "linux", arch: "x86_64" };

test("redeeming an install claim that names a Bud grants the new machine to it", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const claimToken = "bic_test_grant";
  const claim = makeClaimTx({
    claimToken,
    grantBudId: "bud_mine",
    buds: [
      { budId: "bud_other", createdByUserId: "user-claim-owner" },
      { budId: "bud_mine", createdByUserId: "user-claim-owner", tenantId: "tenant-1" },
    ],
  });
  const response = await startWithClaim(claim.tx, { ...START_BODY, claim_id: claimToken });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(claim.inserts.map((write) => write.table), [deviceAuthFlowTable, machineTable, budMachineTable]);
  const [machine] = claim.into(machineTable);
  // The Bud had no machine, so this one is its default; the grant is stamped from the claim's owner and the Bud's tenant.
  assert.deepEqual(claim.into(budMachineTable), [{
    budId: "bud_mine", machineId: machine?.machineId, isDefault: true, tenantId: "tenant-1", createdByUserId: "user-claim-owner",
  }]);
  assert.ok(claim.updated(deviceInstallClaimTable).some((update) => update.redeemedMachineId === machine?.machineId));
});

test("an install claim's Bud is only granted when it is the claim owner's live Bud", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  for (const bud of [
    { budId: "bud_named", createdByUserId: "user-other" },
    { budId: "bud_named", createdByUserId: "user-claim-owner", deletedAt: new Date("2026-10-01") },
  ]) {
    const claimToken = "bic_test_grant_refused";
    const claim = makeClaimTx({ claimToken, grantBudId: "bud_named", buds: [bud] });
    const response = await startWithClaim(claim.tx, { ...START_BODY, claim_id: claimToken });

    // The machine is still claimed and the claim redeemed; it just joins no Bud.
    assert.equal(response.statusCode, 201);
    assert.deepEqual(claim.inserts.map((write) => write.table), [deviceAuthFlowTable, machineTable]);
    assert.equal(claim.updated(deviceInstallClaimTable).length, 1);
    mock.restoreAll();
  }
});

const EXISTING_MACHINE = {
  machineId: "b_legacy",
  installationId: "install-4",
  name: "mbp",
  createdByUserId: "user-claim-owner",
};

test("re-claiming a machine keeps its id and its grants: no second machine, no Bud, no grant", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const claimToken = "bic_test_reclaim";
  const claim = makeClaimTx({
    claimToken,
    existingMachine: EXISTING_MACHINE,
    ownedMachines: [{ machineId: "b_legacy", name: "mbp" }],
    buds: [{ budId: "bud_existing", createdByUserId: "user-claim-owner" }],
    grants: [{ budId: "bud_existing", machineId: "b_legacy", isDefault: true }],
  });
  const response = await startWithClaim(claim.tx, {
    installation_id: "install-4",
    name: "mbp",
    os: "macos",
    arch: "aarch64",
    claim_id: claimToken,
  });

  assert.equal(response.statusCode, 201);
  // Only the flow row is inserted; the machine is updated in place with a fresh secret.
  assert.deepEqual(claim.inserts.map((write) => write.table), [deviceAuthFlowTable]);
  const [machineUpdate] = claim.updated(machineTable);
  assert.equal(machineUpdate?.name, "mbp", "its own name is not counted as taken");
  assert.equal(typeof machineUpdate?.deviceSecret, "string");
  // Machines claimed before the split keep their `b_` id.
  assert.ok(claim.updated(deviceAuthFlowTable).some((update) => update.machineId === "b_legacy"));
  assert.ok(claim.updated(deviceInstallClaimTable).some((update) => update.redeemedMachineId === "b_legacy"));
});

test("re-claiming a machine that no Bud can use does not give it a Bud", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const claimToken = "bic_test_reclaim_bare";
  const claim = makeClaimTx({
    claimToken,
    existingMachine: EXISTING_MACHINE,
    ownedMachines: [{ machineId: "b_legacy", name: "mbp" }],
    buds: [{ budId: "bud_existing", createdByUserId: "user-claim-owner" }],
    grants: [],
  });
  const response = await startWithClaim(claim.tx, {
    installation_id: "install-4",
    name: "mbp",
    os: "macos",
    arch: "aarch64",
    claim_id: claimToken,
  });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(claim.inserts.map((write) => write.table), [deviceAuthFlowTable]);
  assert.ok(claim.updated(deviceInstallClaimTable).some((update) => update.redeemedMachineId === "b_legacy"));
});

test("re-claiming with a Bud named adds the machine without displacing the Bud's default, and not twice", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const reclaim = async (grants: GrantFixture[]) => {
    const claimToken = "bic_test_reclaim_grant";
    const claim = makeClaimTx({
      claimToken,
      grantBudId: "bud_existing",
      existingMachine: EXISTING_MACHINE,
      ownedMachines: [{ machineId: "b_legacy", name: "mbp" }],
      buds: [{ budId: "bud_existing", createdByUserId: "user-claim-owner" }],
      grants,
    });
    const response = await startWithClaim(claim.tx, {
      installation_id: "install-4",
      name: "mbp",
      os: "macos",
      arch: "aarch64",
      claim_id: claimToken,
    });
    assert.equal(response.statusCode, 201);
    mock.restoreAll();
    return claim;
  };

  // The Bud already has a default machine: this one is added beside it.
  const added = await reclaim([{ budId: "bud_existing", machineId: "m_first", isDefault: true }]);
  assert.deepEqual(added.into(budMachineTable), [{
    budId: "bud_existing", machineId: "b_legacy", isDefault: false, tenantId: undefined, createdByUserId: "user-claim-owner",
  }]);

  // The Bud already has this machine: nothing is inserted.
  const already = await reclaim([{ budId: "bud_existing", machineId: "b_legacy", isDefault: true }]);
  assert.deepEqual(already.inserts.map((write) => write.table), [deviceAuthFlowTable]);
});

const FLOW_ROW = {
  flowId: "daf_test",
  installationId: "install-5",
  pollSecretHash: "unused",
  requestedName: "studio",
  requestedOs: "macos",
  requestedArch: "aarch64",
  requestedVersion: "0.2.0",
  requestedCapabilities: {},
  status: "pending",
  approvedByUserId: null as string | null,
  machineId: null as string | null,
  issuedDeviceSecret: null as string | null,
  errorCode: null,
  lastPolledAt: null,
  approvedAt: null as Date | null,
  completedAt: null,
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
};

const SESSION = {
  user: { id: "user-1", email: "test@example.com", emailVerified: true, name: "Test User", image: null },
  session: { id: "session-1", expiresAt: new Date(Date.now() + 60_000) },
};

/** Approve FLOW_ROW as SESSION's user, against `claim`'s fixture database. */
async function approveFlow(claim: ReturnType<typeof makeClaimTx>, request: Row = {}) {
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const transaction = mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) => callback(claim.tx));
  // After the transaction the route looks up the viewer's grant on the machine.
  const lookups: Array<{ where: string; params: unknown[]; orderBy: string; limit: number }> = [];
  mock.method(db, "select", () => {
    let condition: SQL | undefined;
    let order: SQL[] = [];
    const chain = {
      from: (table: unknown) => {
        assert.equal(table, budMachineTable);
        return chain;
      },
      where: (next: SQL) => {
        condition = next;
        return chain;
      },
      orderBy: (...next: SQL[]) => {
        order = next;
        return chain;
      },
      limit: async (count: number) => {
        const where = dialect.sqlToQuery(condition!);
        lookups.push({ where: where.sql, params: where.params, orderBy: dialect.sqlToQuery(sql.join(order, sql`, `)).sql, limit: count });
        return claim.grantRows().filter((row) => rowMatches(budMachineTable, condition, row)).slice(0, count)
          .map((grant) => ({ budId: grant.budId }));
      },
    };
    return chain as never;
  });

  const server = createServer();
  await registerDeviceAuthRoutes(server);
  const handler = server.handlers.get("POST /api/device-auth/flows/:flowId/approve");
  assert.ok(handler);
  const response = await invokeRoute(handler, { params: { flowId: "daf_test" }, ...request });
  return { response, lookups, transaction };
}

test("approving a flow creates the machine and no Bud; with no grant the response names no Bud", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const claim = makeClaimTx({ flow: FLOW_ROW, buds: [{ budId: "bud_mine", createdByUserId: "user-1" }] });
  const { response, lookups } = await approveFlow(claim);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(claim.inserts.map((write) => write.table), [machineTable]);
  const [machine] = claim.into(machineTable);
  assert.equal(machine?.createdByUserId, "user-1");
  assert.match(String(machine?.machineId), /^m_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(claim.updated(deviceAuthFlowTable).some((update) =>
    update.approvedByUserId === "user-1" && update.status === "approved" && update.machineId === machine?.machineId));
  assert.deepEqual(response.payload, { status: "approved", machine_id: machine?.machineId, bud_id: null });

  // The Bud in the response is the viewer's oldest grant on this machine.
  assert.deepEqual(lookups, [{
    where: '("bud_machine"."machine_id" = $1 and "bud_machine"."created_by_user_id" = $2)',
    params: [machine?.machineId, "user-1"],
    orderBy: '"bud_machine"."created_at" asc, "bud_machine"."bud_id" asc',
    limit: 1,
  }]);
});

test("approving with the viewer's bud_id grants the machine to that Bud", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const claim = makeClaimTx({
    flow: FLOW_ROW,
    buds: [
      { budId: "bud_other", createdByUserId: "user-1" },
      { budId: "bud_mine", createdByUserId: "user-1", tenantId: "tenant-1" },
    ],
  });
  const { response } = await approveFlow(claim, { body: { bud_id: "bud_mine" } });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(claim.inserts.map((write) => write.table), [machineTable, budMachineTable]);
  const [machine] = claim.into(machineTable);
  assert.deepEqual(claim.into(budMachineTable), [{
    budId: "bud_mine", machineId: machine?.machineId, isDefault: true, tenantId: "tenant-1", createdByUserId: "user-1",
  }]);
  assert.deepEqual(response.payload, { status: "approved", machine_id: machine?.machineId, bud_id: "bud_mine" });
});

test("approving with another user's bud_id approves the machine and grants nothing", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const claim = makeClaimTx({
    flow: FLOW_ROW,
    buds: [
      { budId: "bud_theirs", createdByUserId: "user-other" },
      { budId: "bud_mine", createdByUserId: "user-1" },
    ],
  });
  const { response } = await approveFlow(claim, { body: { bud_id: "bud_theirs" } });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(claim.inserts.map((write) => write.table), [machineTable]);
  const [machine] = claim.into(machineTable);
  assert.equal(machine?.createdByUserId, "user-1");
  assert.deepEqual(response.payload, { status: "approved", machine_id: machine?.machineId, bud_id: null });
});

test("approve rejects a body with an unknown field or an empty bud_id before touching the flow", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const claim = makeClaimTx({ flow: FLOW_ROW, buds: [{ budId: "bud_mine", createdByUserId: "user-1" }] });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  const transaction = mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) => callback(claim.tx));

  const server = createServer();
  await registerDeviceAuthRoutes(server);
  const handler = server.handlers.get("POST /api/device-auth/flows/:flowId/approve");
  assert.ok(handler);

  for (const body of [{ budId: "bud_mine" }, { bud_id: "bud_mine", machine_id: "m_x" }, { bud_id: "" }]) {
    await assert.rejects(invokeRoute(handler, { params: { flowId: "daf_test" }, body }), ZodError);
  }
  assert.equal(transaction.mock.callCount(), 0);
  assert.deepEqual([claim.inserts, claim.updates], [[], []]);
});

test("approve requires a signed-in viewer and refuses a flow another user approved", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const transaction = mock.method(db, "transaction", async () => {
    throw new Error("must not run");
  });
  const getSession = mock.method(auth.api, "getSession", async () => null);

  const server = createServer();
  await registerDeviceAuthRoutes(server);
  const handler = server.handlers.get("POST /api/device-auth/flows/:flowId/approve");
  assert.ok(handler);
  assert.deepEqual(await invokeRoute(handler, { params: { flowId: "daf_test" } }),
    { statusCode: 401, payload: { error: "unauthorized" } });
  assert.equal(transaction.mock.callCount(), 0);

  // A second user cannot take over a flow the first user already approved.
  getSession.mock.mockImplementation(async () => SESSION as never);
  const claim = makeClaimTx({
    flow: { ...FLOW_ROW, status: "approved", approvedByUserId: "user-other", machineId: "m_taken", approvedAt: new Date() },
  });
  transaction.mock.mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) => callback(claim.tx)) as never);
  assert.deepEqual(await invokeRoute(handler, { params: { flowId: "daf_test" } }),
    { statusCode: 409, payload: { error: "device_claim_conflict" } });
  assert.deepEqual([claim.inserts, claim.updates], [[], []]);
});

test("the public flow names the approved machine; the daemon-facing poll names it both ways", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const pollSecret = "poll-secret";
  const { createHash } = await import("node:crypto");
  const approved = {
    ...FLOW_ROW,
    status: "approved",
    approvedByUserId: "user-1",
    machineId: "m_approved",
    issuedDeviceSecret: "device-secret",
    approvedAt: new Date("2026-09-01T00:00:00.000Z"),
    pollSecretHash: createHash("sha256").update(pollSecret).digest("hex"),
  };
  mock.method(db.query.deviceAuthFlowTable, "findFirst", async () => approved as never);
  mock.method(db, "update", () => ({ set: () => ({ where: async () => undefined }) }) as never);

  const server = createServer();
  await registerDeviceAuthRoutes(server);
  const flowHandler = server.handlers.get("GET /api/device-auth/flows/:flowId");
  const pollHandler = server.handlers.get("POST /api/device-auth/poll");
  assert.ok(flowHandler);
  assert.ok(pollHandler);

  const flow = (await invokeRoute(flowHandler, { params: { flowId: "daf_test" } })).payload as Row;
  assert.equal(flow.status, "approved");
  assert.equal(flow.approved_machine_id, "m_approved");
  assert.ok(!("approved_bud_id" in flow));
  // The unauthenticated flow page never carries the device secret.
  assert.ok(!JSON.stringify(flow).includes("device-secret"));

  const poll = await invokeRoute(pollHandler, { body: { flow_id: "daf_test", poll_secret: pollSecret } });
  assert.deepEqual(poll.payload, {
    status: "approved",
    // The upgraded daemon reads `machine_id`, the previous one `bud_id`.
    machine_id: "m_approved",
    bud_id: "m_approved",
    device_secret: "device-secret",
    expires_at: approved.expiresAt.toISOString(),
  });
  assert.deepEqual(
    await invokeRoute(pollHandler, { body: { flow_id: "daf_test", poll_secret: "wrong" } }),
    { statusCode: 404, payload: { error: "device_auth_flow_not_found" } },
  );
});
