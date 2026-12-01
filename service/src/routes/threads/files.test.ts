import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { auth } from "../../auth/auth.js";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { config } from "../../config.js";
import { db, pool as servicePool } from "../../db/client.js";
import { budMachineTable, budTable, messageTable, threadTable } from "../../db/schema.js";
import { handleFileResolveResult } from "../../files/file-resolve.js";
import {
  dataPlaneSessions,
  registerActiveDataPlaneSessionTracker,
  type DataPlaneSessionTracker,
} from "../../transport/data-plane-router.js";
import { daemonTransportRouter } from "../../transport/composite-daemon-router.js";
import { registerThreadFileRoutes } from "./files.js";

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

function createServer(): FastifyInstance & {
  handlers: Map<string, RouteHandler>;
  post: (path: string, handler: RouteHandler) => void;
} {
  const handlers = new Map<string, RouteHandler>();
  return {
    handlers,
    post(path: string, handler: RouteHandler) {
      handlers.set(`POST ${path}`, handler);
    },
  } as unknown as FastifyInstance & {
    handlers: Map<string, RouteHandler>;
    post: (path: string, handler: RouteHandler) => void;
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
    expiresAt: new Date("2026-05-01T21:00:00.000Z"),
  },
};

const THREAD = {
  threadId: "11111111-1111-4111-8111-111111111111",
  budId: "bud-1",
  title: null,
  lastMessagePreview: null,
  lastActivityAt: new Date("2026-05-01T20:00:00.000Z"),
  messageCount: 0,
  pinned: false,
  archived: false,
  modelId: null,
  reasoningEffort: null,
  deletedAt: null,
  lastAttentionMessageId: null,
  lastAttentionMessageCreatedAt: null,
  lastAttentionKind: null,
  tenantId: null,
  createdByUserId: "user-1",
  createdAt: new Date("2026-05-01T20:00:00.000Z"),
};

const MACHINE_WITH_FILE_RESOLVE = {
  machineId: "machine-1",
  createdByUserId: "user-1",
  capabilities: {
    files: {
      workspace_read: true,
      roots: ["workspace"],
      permissions: ["stat", "read", "range"],
      resolve: { absolute_posix: true },
    },
  },
};

function makeDataPlaneTracker(streams: string[]): DataPlaneSessionTracker {
  return {
    machineId: "machine-1",
    deviceSessionId: "ds_1",
    controlTransportSessionId: "ts_ws",
    transportSessionId: "ts_ws",
    transportKind: "websocket",
    role: "control_data",
    drainState: "active",
    lastSeenAt: Date.now(),
    streams: new Set(streams),
    framesReceived: 0,
    bytesReceived: 0,
    runtimeStreams: new Map(),
    maxChunkBytes: 16 * 1024,
    initialCreditBytes: 1024 * 1024,
    maxInFlightBytes: 1024 * 1024,
    sendFrame() {
      // noop
    },
    isActive() {
      return true;
    },
  };
}

/**
 * The reads file-open makes through `db.select`, answered per table so none
 * reaches a database. This stands in for the rows only; the grant rules
 * themselves are exercised against real tables in the last test of this file
 * and in machines/grants.test.ts.
 */
function mockFileOpenReads(fixture: {
  /** `metadata` of the message the link came from; omitted when there is none. */
  messageMetadata?: Record<string, unknown>;
  originMachineId?: string | null;
  /** The Bud's granted machines. */
  machines?: Array<{ machineId: string; isDefault: boolean }>;
  /** What the "may this thread use the recorded machine" lookup finds. */
  recordedMachine?: { machineId: string } | null;
}) {
  return mock.method(db, "select", () => {
    let table: unknown;
    let joined = false;
    const rows = (): unknown[] => {
      if (table === messageTable) return fixture.messageMetadata ? [{ metadata: fixture.messageMetadata }] : [];
      if (table === budTable) return [{ originMachineId: fixture.originMachineId ?? null }];
      if (table === budMachineTable) {
        return (fixture.machines ?? []).map(({ isDefault, ...machine }) => ({ machine, isDefault }));
      }
      if (table === threadTable) {
        if (!joined) return [{ budId: THREAD.budId }];
        // Two joined lookups start from the thread: "may it use the recorded
        // machine" and "what is its Bud's default machine".
        if (fixture.recordedMachine !== undefined) return fixture.recordedMachine ? [{ machine: fixture.recordedMachine }] : [];
        const fallback = (fixture.machines ?? []).find((machine) => machine.isDefault);
        return fallback ? [{ machine: { machineId: fallback.machineId } }] : [];
      }
      throw new Error("unexpected select");
    };
    const chain = {
      from(source: unknown) { table = source; return chain; },
      innerJoin() { joined = true; return chain; },
      where: () => chain,
      limit: async () => rows(),
      orderBy: async () => rows(),
    };
    return chain as never;
  });
}

const TERMINAL_PATH_CONTEXT = {
  schema: "terminal_cwd_v1",
  source: "terminal_runtime_cache",
  reported_by: "prompt_ready_osc7",
  terminal_session_id: "sess_test",
  terminal: "t1",
  machine_id: "machine-1",
  host_cwd: "/Users/adam/bud/service",
  captured_at: "2026-05-01T20:00:00.000Z",
};

test("thread file-open route rejects unauthenticated requests", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(auth.api, "getSession", async () => null);

  const server = createServer();
  await registerThreadFileRoutes(server);

  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);

  assert.deepEqual(
    await invokeRoute(handler, {
      params: { threadId: THREAD.threadId },
      body: { path: "README.md" },
    }),
    { statusCode: 401, payload: { error: "unauthorized" } },
  );
});

test("thread file-open route returns 404 for non-owned threads", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => null);

  const server = createServer();
  await registerThreadFileRoutes(server);

  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);

  assert.deepEqual(
    await invokeRoute(handler, {
      params: { threadId: THREAD.threadId },
      body: { path: "README.md" },
    }),
    { statusCode: 404, payload: { error: "thread_not_found" } },
  );
});

test("thread file-open route creates a viewer-scoped file session", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);
  // The link's message was produced in a terminal on machine-1, which the Bud is still granted.
  mockFileOpenReads({
    messageMetadata: { path_context: TERMINAL_PATH_CONTEXT },
    machines: [{ machineId: "machine-1", isDefault: true }],
    recordedMachine: { machineId: "machine-1" },
  });

  let insertedSession: Record<string, unknown> | null = null;
  mock.method(db, "transaction", (async (callback: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      insert() {
        return {
          values(values: Record<string, unknown>) {
            if ("fileSessionId" in values) {
              insertedSession = values;
              return {
                returning: async () => [
                  {
                    ...values,
                    operationId: null,
                    activeStreamId: null,
                    contentIdentity: null,
                    revokedAt: null,
                    revokedByUserId: null,
                    revokeReason: null,
                    tenantId: null,
                    createdAt: new Date("2026-05-01T20:00:00.000Z"),
                    updatedAt: new Date("2026-05-01T20:00:00.000Z"),
                  },
                ],
              };
            }
            return Promise.resolve();
          },
        };
      },
    };
    return callback(tx);
  }) as never);

  const server = createServer();
  await registerThreadFileRoutes(server);

  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);

  const response = await invokeRoute(handler, {
    params: { threadId: THREAD.threadId },
    body: {
      path: "./service/src/files/file-session.ts:42:7",
      source: {
        kind: "assistant_message",
        message_id: "22222222-2222-4222-8222-222222222222",
        client_id: "33333333-3333-4333-8333-333333333333",
      },
    },
  });

  assert.equal(response.statusCode, 201);
  const capturedSession = insertedSession as Record<string, unknown> | null;
  assert.ok(capturedSession);
  assert.equal(capturedSession.machineId, "machine-1");
  assert.ok(!("budId" in capturedSession));
  assert.equal(capturedSession.threadId, THREAD.threadId);
  assert.equal(capturedSession.createdByUserId, "user-1");
  assert.equal(capturedSession.rootKey, "workspace");
  assert.equal(capturedSession.relativePath, "service/src/files/file-session.ts");
  assert.equal(capturedSession.maxBytes, 1024 * 1024);
  assert.deepEqual(capturedSession.permissions, ["stat", "read", "range"]);
  assert.deepEqual((capturedSession.displayMetadata as Record<string, unknown>).path_context, TERMINAL_PATH_CONTEXT);

  const payload = response.payload as {
    file_session: {
      thread_id: string;
      machine_id: string;
      max_bytes: number;
      path: { raw_path: string; relative_path: string };
      display_metadata: {
        line: number;
        column: number;
        path_context: Record<string, unknown>;
      };
    };
    viewer: { suggested_kind: string; language: string; line: number; column: number };
  };
  assert.equal(payload.file_session.machine_id, "machine-1");
  assert.ok(!("bud_id" in payload.file_session));
  assert.equal(payload.file_session.thread_id, THREAD.threadId);
  assert.equal(payload.file_session.max_bytes, 1024 * 1024);
  assert.equal(payload.file_session.path.raw_path, "./service/src/files/file-session.ts:42:7");
  assert.equal(payload.file_session.path.relative_path, "service/src/files/file-session.ts");
  assert.equal(payload.file_session.display_metadata.line, 42);
  assert.equal(payload.file_session.display_metadata.column, 7);
  assert.equal(payload.file_session.display_metadata.path_context.host_cwd, "/Users/adam/bud/service");
  assert.equal(payload.viewer.suggested_kind, "code");
  assert.equal(payload.viewer.language, "typescript");
  assert.equal(payload.viewer.line, 42);
  assert.equal(payload.viewer.column, 7);
});

// A file inside the daemon's workspace comes back under the `workspace` root;
// one outside it comes back under `fs`, with a path relative to `/`.
for (const resolved of [
  { rootKey: "workspace", relativePath: "docs/proto.md" },
  { rootKey: "fs", relativePath: "Users/adam/bud/docs/proto.md" },
]) test(`thread file-open route resolves absolute POSIX paths through the daemon (${resolved.rootKey} root)`, async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);
  mock.method(db.query.machineTable, "findFirst", async () => MACHINE_WITH_FILE_RESOLVE as never);
  // No message recorded where the link was produced: the Bud's default machine is used.
  mockFileOpenReads({ machines: [{ machineId: "machine-1", isDefault: true }] });
  registerActiveDataPlaneSessionTracker(makeDataPlaneTracker(["file_read"]));

  let resolveFrame: Record<string, unknown> | null = null;
  let resolveMachineId: string | null = null;
  mock.method(daemonTransportRouter, "sendFrameToMachine", (machineId: string, frame: Record<string, unknown>) => {
    resolveFrame = frame;
    resolveMachineId = machineId;
    queueMicrotask(() => {
      handleFileResolveResult({
        proto: "0.1",
        type: "file_resolve_result",
        id: "msg_file_resolve_result",
        ts: Date.now(),
        ext: {},
        operation_id: frame.operation_id,
        accepted: true,
        root_key: resolved.rootKey,
        requested_path_kind: "absolute_posix",
        resolved_against: "absolute_path",
        resolved_relative_path: resolved.relativePath,
        content_identity: { size: 4096, modified_ms: 1777132800000 },
        size: 4096,
      });
    });
    return true;
  });

  let insertedSession: Record<string, unknown> | null = null;
  mock.method(db, "transaction", (async (callback: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      insert() {
        return {
          values(values: Record<string, unknown>) {
            if ("fileSessionId" in values) {
              insertedSession = values;
              return {
                returning: async () => [
                  {
                    ...values,
                    operationId: null,
                    activeStreamId: null,
                    contentIdentity: values.contentIdentity ?? null,
                    revokedAt: null,
                    revokedByUserId: null,
                    revokeReason: null,
                    tenantId: null,
                    createdAt: new Date("2026-05-01T20:00:00.000Z"),
                    updatedAt: new Date("2026-05-01T20:00:00.000Z"),
                  },
                ],
              };
            }
            return Promise.resolve();
          },
        };
      },
    };
    return callback(tx);
  }) as never);

  const server = createServer();
  await registerThreadFileRoutes(server);

  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);

  const response = await invokeRoute(handler, {
    params: { threadId: THREAD.threadId },
    body: {
      path: "/Users/adam/bud/docs/proto.md:12",
      source: {
        kind: "markdown_preview",
        message_id: "22222222-2222-4222-8222-222222222222",
        client_id: "33333333-3333-4333-8333-333333333333",
      },
    },
  });

  assert.equal(response.statusCode, 201);
  const capturedResolveFrame = resolveFrame as Record<string, unknown> | null;
  assert.ok(capturedResolveFrame);
  assert.equal(resolveMachineId, "machine-1");
  assert.equal(capturedResolveFrame.type, "file_resolve");
  assert.equal(capturedResolveFrame.requested_path, "/Users/adam/bud/docs/proto.md");
  assert.equal(capturedResolveFrame.requested_path_kind, "absolute_posix");

  const capturedSession = insertedSession as Record<string, unknown> | null;
  assert.ok(capturedSession);
  assert.equal(capturedSession.machineId, "machine-1");
  assert.equal(capturedSession.rootKey, resolved.rootKey);
  assert.equal(capturedSession.relativePath, resolved.relativePath);
  assert.deepEqual(capturedSession.contentIdentity, { size: 4096, modified_ms: 1777132800000 });
  assert.equal((capturedSession.displayMetadata as Record<string, unknown>).requested_path_kind, "absolute_posix");
  assert.equal((capturedSession.displayMetadata as Record<string, unknown>).resolved_against, "absolute_path");

  const payload = response.payload as {
    file_session: {
      path: { raw_path: string; relative_path: string };
      content_identity: Record<string, unknown>;
      display_metadata: Record<string, unknown>;
    };
    viewer: { display_name: string; suggested_kind: string; line: number };
  };
  assert.equal(payload.file_session.path.raw_path, "/Users/adam/bud/docs/proto.md:12");
  assert.equal(payload.file_session.path.relative_path, resolved.relativePath);
  assert.deepEqual(payload.file_session.content_identity, { size: 4096, modified_ms: 1777132800000 });
  assert.equal(payload.file_session.display_metadata.resolved_against, "absolute_path");
  assert.equal(payload.viewer.display_name, "proto.md");
  assert.equal(payload.viewer.suggested_kind, "markdown");
  assert.equal(payload.viewer.line, 12);
});

test("thread file-open route maps daemon absolute path denial to 403", async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);
  mock.method(db.query.machineTable, "findFirst", async () => MACHINE_WITH_FILE_RESOLVE as never);
  // No message recorded where the link was produced: the Bud's default machine is used.
  mockFileOpenReads({ machines: [{ machineId: "machine-1", isDefault: true }] });
  mock.method(db, "transaction", async () => {
    throw new Error("transaction should not run for denied resolve");
  });
  registerActiveDataPlaneSessionTracker(makeDataPlaneTracker(["file_read"]));
  mock.method(daemonTransportRouter, "sendFrameToMachine", (_machineId: string, frame: Record<string, unknown>) => {
    queueMicrotask(() => {
      handleFileResolveResult({
        proto: "0.1",
        type: "file_resolve_result",
        id: "msg_file_resolve_result",
        ts: Date.now(),
        ext: {},
        operation_id: frame.operation_id,
        accepted: false,
        error: {
          code: "POLICY_DENIED",
          message: "path is outside the Bud file-viewer scope",
          retryable: false,
        },
      });
    });
    return true;
  });

  const server = createServer();
  await registerThreadFileRoutes(server);

  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);

  const response = await invokeRoute(handler, {
    params: { threadId: THREAD.threadId },
    body: { path: "/Users/adam/secrets.txt" },
  });

  assert.equal(response.statusCode, 403);
  assert.equal((response.payload as { code: string }).code, "POLICY_DENIED");
});

test("thread file-open route rejects a resolve result under an unknown root", async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);
  mock.method(db.query.machineTable, "findFirst", async () => MACHINE_WITH_FILE_RESOLVE as never);
  // No message recorded where the link was produced: the Bud's default machine is used.
  mockFileOpenReads({ machines: [{ machineId: "machine-1", isDefault: true }] });
  mock.method(db, "transaction", async () => {
    throw new Error("transaction should not run for an invalid resolve result");
  });
  registerActiveDataPlaneSessionTracker(makeDataPlaneTracker(["file_read"]));
  mock.method(daemonTransportRouter, "sendFrameToMachine", (_machineId: string, frame: Record<string, unknown>) => {
    queueMicrotask(() => {
      handleFileResolveResult({
        proto: "0.1",
        type: "file_resolve_result",
        id: "msg_file_resolve_result",
        ts: Date.now(),
        ext: {},
        operation_id: frame.operation_id,
        accepted: true,
        root_key: "home",
        requested_path_kind: "absolute_posix",
        resolved_against: "absolute_path",
        resolved_relative_path: "secrets.txt",
        content_identity: { size: 1, modified_ms: 1 },
        size: 1,
      });
    });
    return true;
  });

  const server = createServer();
  await registerThreadFileRoutes(server);

  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);

  const response = await invokeRoute(handler, {
    params: { threadId: THREAD.threadId },
    body: { path: "/Users/adam/secrets.txt" },
  });

  assert.equal(response.statusCode, 502);
  assert.equal((response.payload as { error: string }).error, "invalid_file_resolve_result");
});

test("thread file-open route rejects unsupported path forms", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  const server = createServer();
  await registerThreadFileRoutes(server);

  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);

  const response = await invokeRoute(handler, {
    params: { threadId: THREAD.threadId },
    body: { path: "https://example.com/file.ts" },
  });

  assert.equal(response.statusCode, 400);
  assert.equal((response.payload as { error: string }).error, "invalid_file_path");
});

test("thread file-open route reports FILE_MACHINE_UNAVAILABLE before any daemon work or session", async (t) => {
  t.after(() => {
    dataPlaneSessions.clear();
    mock.restoreAll();
  });
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);
  mock.method(db.query.machineTable, "findFirst", async () => MACHINE_WITH_FILE_RESOLVE as never);
  const transaction = mock.method(db, "transaction", async () => {
    throw new Error("no file session may be created");
  });
  const sendFrame = mock.method(daemonTransportRouter, "sendFrameToMachine", () => {
    throw new Error("no machine may be asked to resolve the path");
  });
  registerActiveDataPlaneSessionTracker(makeDataPlaneTracker(["file_read"]));

  const server = createServer();
  await registerThreadFileRoutes(server);
  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);
  const unavailable = {
    statusCode: 424,
    payload: { error: "FILE_MACHINE_UNAVAILABLE", message: "The machine this file is on is not available to this Bud" },
  };
  const source = { kind: "assistant_message", message_id: "22222222-2222-4222-8222-222222222222" };

  // A Bud with no default machine and a link with no recorded machine.
  mockFileOpenReads({ machines: [] });
  for (const path of ["README.md", "/Users/adam/bud/README.md"]) {
    assert.deepEqual(await invokeRoute(handler, { params: { threadId: THREAD.threadId }, body: { path } }), unavailable);
  }
  mock.restoreAll();
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => THREAD as never);

  // The message recorded machine-1, the Bud no longer holds it, and machine-2 is the default:
  // the link must not fall back to machine-2, where the same path could be a different file.
  mockFileOpenReads({
    messageMetadata: { path_context: TERMINAL_PATH_CONTEXT },
    machines: [{ machineId: "machine-2", isDefault: true }],
    recordedMachine: null,
  });
  for (const path of ["README.md", "/Users/adam/bud/README.md"]) {
    assert.deepEqual(await invokeRoute(handler, { params: { threadId: THREAD.threadId }, body: { path, source } }), unavailable);
  }
  assert.equal(transaction.mock.callCount(), 0);
  assert.equal(sendFrame.mock.callCount(), 0);
});

test("thread file-open opens on the machine the link's message recorded, and never falls back", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  // The route reads through the service pool, so point it at an isolated schema.
  // This is the last test in the file: it ends the pool when it finishes.
  const isolated = `thread_files_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  t.after(async () => {
    mock.restoreAll();
    try { await admin.query(`drop schema if exists "${isolated}" cascade`); }
    finally { await admin.end(); await servicePool.end(); }
  });
  await admin.query(`create schema "${isolated}"`);
  for (const table of ["machine", "bud", "bud_machine", "thread", "message", "file_session", "audit_event"]) {
    await admin.query(`create table "${isolated}"."${table}" (like public."${table}" including all)`);
  }
  const q = (sql: string, params: unknown[] = []) => admin.query(sql.replaceAll("$S", `"${isolated}"`), params);

  const owner = SESSION.user.id;
  const [machineA, machineB, foreignMachine] = ["m_a", "m_b", "m_foreign"];
  for (const [id, user] of [[machineA, owner], [machineB, owner], [foreignMachine, "user-2"]]) {
    await q(`insert into $S.machine (machine_id, name, os, arch, created_by_user_id) values ($1, $1, 'test', 'test', $2)`, [id, user]);
  }
  // The Bud was made from A and later had B added and made its default.
  const budId = "bud_files";
  await q(`insert into $S.bud (bud_id, name, origin_machine_id, created_by_user_id) values ($1, 'Fixture', $2, $3)`, [budId, machineA, owner]);
  const grant = (machine: string, isDefault: boolean) => q(
    `insert into $S.bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ($1, $2, $3, $4)`,
    [budId, machine, isDefault, owner]);
  const revoke = (machine: string) => q(`delete from $S.bud_machine where bud_id = $1 and machine_id = $2`, [budId, machine]);
  await grant(machineA, false);
  await grant(machineB, true);
  const threadId = randomUUID();
  await q(`insert into $S.thread (thread_id, bud_id, created_by_user_id) values ($1, $2, $3)`, [threadId, budId, owner]);

  const stamp = (extra: Record<string, unknown>) => ({
    schema: "terminal_cwd_v1", source: "terminal_runtime_cache", reported_by: "prompt_ready_osc7",
    terminal_session_id: "sess_test", host_cwd: "/srv/app", captured_at: "2026-05-01T20:00:00.000Z", ...extra,
  });
  const newMessage = async (metadata: Record<string, unknown>, thread = threadId) => {
    const messageId = randomUUID();
    await q(`insert into $S.message (message_id, thread_id, role, content, client_id, metadata, created_by_user_id)
      values ($1, $2, 'assistant', 'see README.md', $3, $4, $5)`, [messageId, thread, randomUUID(), JSON.stringify(metadata), owner]);
    return messageId;
  };
  const onA = await newMessage({ path_context: stamp({ terminal: "t1", machine_id: machineA }) });
  const onB = await newMessage({ path_context: stamp({ terminal: "t2", machine_id: machineB }) });
  // Stamped before a message recorded its machine: a working directory only.
  const legacy = await newMessage({ path_context: stamp({}) });
  const unstamped = await newMessage({});
  const onForeign = await newMessage({ path_context: stamp({ machine_id: foreignMachine }) });

  mock.method(auth.api, "getSession", async () => SESSION as never);
  const server = createServer();
  await registerThreadFileRoutes(server);
  const handler = server.handlers.get("POST /api/threads/:threadId/files/open");
  assert.ok(handler);
  const sessionRows = async () => (await q(
    `select machine_id, thread_id, created_by_user_id from $S.file_session order by created_at, file_session_id`)).rows;
  /** Opens `README.md` from a message; returns the machine it opened on, or the error. */
  const open = async (messageId?: string) => {
    const before = (await sessionRows()).length;
    const response = await invokeRoute(handler, {
      params: { threadId },
      body: { path: "README.md", ...(messageId ? { source: { kind: "assistant_message", message_id: messageId } } : {}) },
    });
    const rows = await sessionRows();
    if (response.statusCode !== 201) {
      assert.equal(rows.length, before, "a refused open creates no file session");
      return [response.statusCode, (response.payload as { error: string }).error];
    }
    assert.equal(rows.length, before + 1);
    const machine = (response.payload as { file_session: { machine_id: string } }).file_session.machine_id;
    assert.deepEqual(rows.at(-1), { machine_id: machine, thread_id: threadId, created_by_user_id: owner });
    return [201, machine];
  };
  const unavailable = [424, "FILE_MACHINE_UNAVAILABLE"];

  // B is the default, but a link opens where its message was produced.
  assert.deepEqual(await open(onA), [201, machineA]);
  assert.deepEqual(await open(onB), [201, machineB]);
  // A legacy stamp ran on the machine the Bud was made from, not on today's default.
  assert.deepEqual(await open(legacy), [201, machineA]);
  // Nothing recorded (no stamp, no source message, or a message id that is not in this thread): the default machine.
  assert.deepEqual(await open(unstamped), [201, machineB]);
  assert.deepEqual(await open(), [201, machineB]);
  assert.deepEqual(await open(randomUUID()), [201, machineB]);
  // A recorded machine the Bud was never granted is unavailable, even with a stray grant row for another owner's machine.
  assert.deepEqual(await open(onForeign), unavailable);
  await grant(foreignMachine, false);
  assert.deepEqual(await open(onForeign), unavailable);

  // A's grant is removed: its links report unavailable instead of opening B's file at the same path.
  await revoke(machineA);
  assert.deepEqual(await open(onA), unavailable);
  assert.deepEqual(await open(legacy), unavailable);
  assert.deepEqual(await open(onB), [201, machineB]);
  assert.deepEqual(await open(), [201, machineB]);

  // Granting A again restores its links; making A the default does not move B's.
  await q(`update $S.bud_machine set is_default = false where bud_id = $1`, [budId]);
  await grant(machineA, true);
  assert.deepEqual(await open(onA), [201, machineA]);
  assert.deepEqual(await open(onB), [201, machineB]);
  assert.deepEqual(await open(), [201, machineA]);

  // With no machine left, nothing opens.
  await revoke(machineA);
  await revoke(machineB);
  assert.deepEqual(await open(onB), unavailable);
  assert.deepEqual(await open(), unavailable);
});
