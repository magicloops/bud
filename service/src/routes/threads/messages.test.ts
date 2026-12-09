import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { auth } from "../../auth/auth.js";
import { config } from "../../config.js";
import { db } from "../../db/client.js";
import { providerRegistry } from "../../llm/index.js";
import { registerThreadMessageRoutes } from "./messages.js";

type RouteHandler = (request: Record<string, unknown>, reply: TestReply) => Promise<unknown> | unknown;
type InsertedReadState = {
  threadId?: string;
  userId?: string;
  lastSeenMessageId?: string;
};

class TestReply {
  statusCode = 200;
  payload: unknown = undefined;
  sent = false;

  header(): this { return this; }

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
    log: {
      info() {
        // noop
      },
      warn() {
        // noop
      },
      debug() {
        // noop
      },
      error() {
        // noop
      },
    },
    get: addRoute("GET"),
    post: addRoute("POST"),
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

const ACCESS = {
  thread: {
    threadId: "11111111-1111-4111-8111-111111111111",
    budId: "bud-1",
    title: null,
    lastActivityAt: new Date("2026-04-21T20:00:00.000Z"),
    lastMessagePreview: null,
    messageCount: 1,
    pinned: false,
    archived: false,
    modelId: null,
    reasoningEffort: null,
    deletedAt: null,
    tenantId: null,
    createdByUserId: "user-1",
    createdAt: new Date("2026-04-21T20:00:00.000Z"),
    updatedAt: new Date("2026-04-21T20:00:00.000Z"),
    lastAttentionMessageId: null,
    lastAttentionMessageCreatedAt: null,
    lastAttentionKind: null,
  },
};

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

test("POST /api/threads/:threadId/read upserts the watermark when the message is newer", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadMessageRoutes(
    server,
    {} as never,
    {} as never,
  );

  const handler = server.routes.get("POST /api/threads/:threadId/read");
  assert.ok(handler, "expected read-watermark route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => ACCESS.thread as never);
  mock.method(db, "execute", async () => ({ rows: [{ unseen_thread_count: 0, updated_at: new Date("2026-09-30T00:00:00.000Z") }] }) as never);

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            limit() {
              return Promise.resolve([
                {
                  messageId: "22222222-2222-4222-8222-222222222222",
                  createdAt: new Date("2026-04-21T20:15:00.000Z"),
                },
              ]);
            },
          };
        },
      };
    },
  }) as never);

  mock.method(db.query.threadReadStateTable, "findFirst", async () => ({
    threadId: ACCESS.thread.threadId,
    userId: SESSION.user.id,
    lastSeenMessageId: "33333333-3333-4333-8333-333333333333",
    lastSeenMessageCreatedAt: new Date("2026-04-21T20:10:00.000Z"),
  }) as never);

  let insertedValues: InsertedReadState | null = null;
  let conflictConfig: Record<string, unknown> | null = null;

  mock.method(db, "insert", () => ({
    values(values: InsertedReadState) {
      insertedValues = values;
      return {
        onConflictDoUpdate(config: Record<string, unknown>) {
          conflictConfig = config;
          return { returning: async () => [{ lastSeenMessageId: values.lastSeenMessageId }] };
        },
      };
    },
  }) as never);

  const response = await invokeRoute(handler, {
    params: { threadId: ACCESS.thread.threadId },
    body: { last_seen_message_id: "22222222-2222-4222-8222-222222222222" },
    headers: {},
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.payload, {
    ok: true,
    updated: true,
    last_seen_message_id: "22222222-2222-4222-8222-222222222222",
    summary: { unseen_thread_count: 0, updated_at: "2026-09-30T00:00:00.000Z" },
  });
  const capturedInsert = insertedValues as InsertedReadState | null;
  assert.equal(capturedInsert?.threadId, ACCESS.thread.threadId);
  assert.equal(capturedInsert?.userId, SESSION.user.id);
  assert.equal(capturedInsert?.lastSeenMessageId, "22222222-2222-4222-8222-222222222222");
  assert.ok(conflictConfig, "expected onConflictDoUpdate to be configured");
});

test("POST /api/threads/:threadId/read returns updated=false for stale watermarks", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadMessageRoutes(
    server,
    {} as never,
    {} as never,
  );

  const handler = server.routes.get("POST /api/threads/:threadId/read");
  assert.ok(handler, "expected read-watermark route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => ACCESS.thread as never);
  mock.method(db, "execute", async () => ({ rows: [{ unseen_thread_count: 0, updated_at: new Date("2026-09-30T00:00:00.000Z") }] }) as never);

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            limit() {
              return Promise.resolve([
                {
                  messageId: "22222222-2222-4222-8222-222222222222",
                  createdAt: new Date("2026-04-21T20:15:00.000Z"),
                },
              ]);
            },
          };
        },
      };
    },
  }) as never);

  mock.method(db.query.threadReadStateTable, "findFirst", async () => ({
    threadId: ACCESS.thread.threadId,
    userId: SESSION.user.id,
    lastSeenMessageId: "44444444-4444-4444-8444-444444444444",
    lastSeenMessageCreatedAt: new Date("2026-04-21T20:20:00.000Z"),
  }) as never);

  let insertCalled = false;
  mock.method(db, "insert", () => {
    insertCalled = true;
    return { values: () => ({ onConflictDoUpdate: () => ({ returning: async () => [] }) }) } as never;
  });

  const response = await invokeRoute(handler, {
    params: { threadId: ACCESS.thread.threadId },
    body: { last_seen_message_id: "22222222-2222-4222-8222-222222222222" },
    headers: {},
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.payload, {
    ok: true,
    updated: false,
    last_seen_message_id: "44444444-4444-4444-8444-444444444444",
    summary: { unseen_thread_count: 0, updated_at: "2026-09-30T00:00:00.000Z" },
  });
  assert.equal(insertCalled, true);
});

test("GET /api/threads/:threadId/messages returns intermediate assistant phase metadata", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadMessageRoutes(
    server,
    {} as never,
    {} as never,
  );

  const handler = server.routes.get("GET /api/threads/:threadId/messages");
  assert.ok(handler, "expected message history route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => ACCESS.thread as never);

  const commentaryMessage = {
    messageId: "55555555-5555-4555-8555-555555555555",
    clientId: "66666666-6666-4666-8666-666666666666",
    threadId: ACCESS.thread.threadId,
    role: "assistant",
    displayRole: "Bud Agent",
    content: "I will inspect the terminal first.",
    metadata: {
      status: "succeeded",
      turn_id: "turn-1",
      segment_kind: "intermediate",
      assistant_phase: "commentary",
      followed_by_tool_call: true,
    },
    createdByUserId: SESSION.user.id,
    createdAt: new Date("2026-05-22T20:00:05.000Z"),
    updatedAt: new Date("2026-05-22T20:00:05.000Z"),
  };

  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            orderBy() {
              return {
                limit() {
                  return Promise.resolve([commentaryMessage]);
                },
              };
            },
          };
        },
      };
    },
  }) as never);

  const response = await invokeRoute(handler, {
    params: { threadId: ACCESS.thread.threadId },
    query: { limit: 100 },
    headers: {},
  });

  assert.equal(response.statusCode, 200);
  const payload = response.payload as {
    messages: Array<Record<string, unknown>>;
    page: Record<string, unknown>;
  };
  assert.deepEqual(payload.messages, [
    {
      message_id: commentaryMessage.messageId,
      client_id: commentaryMessage.clientId,
      role: "assistant",
      display_role: "Bud Agent",
      content: "I will inspect the terminal first.",
      metadata: {
        status: "succeeded",
        turn_id: "turn-1",
        segment_kind: "intermediate",
        assistant_phase: "commentary",
        followed_by_tool_call: true,
      },
      created_at: commentaryMessage.createdAt,
    },
  ]);
  assert.equal(payload.page.limit, 100);
  assert.equal(payload.page.returned, 1);
  assert.equal(payload.page.has_more_before, false);
  assert.equal(payload.page.has_more_after, false);
  assert.equal(typeof payload.page.before_cursor, "string");
  assert.equal(payload.page.before_cursor, payload.page.after_cursor);
});

test("POST /api/threads/:threadId/messages rejects invalid explicit reasoning before persistence", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadMessageRoutes(
    server,
    {} as never,
    {} as never,
  );

  const handler = server.routes.get("POST /api/threads/:threadId/messages");
  assert.ok(handler, "expected create-message route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => ACCESS.thread as never);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);

  let selectCalled = false;
  mock.method(db, "select", () => {
    selectCalled = true;
    throw new Error("select should not be called for invalid model selection");
  });

  const response = await invokeRoute(handler, {
    params: { threadId: ACCESS.thread.threadId },
    body: {
      text: "hello",
      model: "gpt-6-astra",
      reasoning_effort: "none",
    },
    headers: {},
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.payload, {
    error: "invalid_reasoning_effort",
    message: "Reasoning effort none is not supported by gpt-6-astra",
    model: "gpt-6-astra",
    supported_values: ["low", "medium", "high", "xhigh", "max"],
  });
  assert.equal(selectCalled, false);
});

test("POST /api/threads/:threadId/messages rejects ds4 max reasoning while context is 100k", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadMessageRoutes(
    server,
    {} as never,
    {} as never,
  );

  const handler = server.routes.get("POST /api/threads/:threadId/messages");
  assert.ok(handler, "expected create-message route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => ACCESS.thread as never);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "ds4" }) as never);

  let selectCalled = false;
  mock.method(db, "select", () => {
    selectCalled = true;
    throw new Error("select should not be called for invalid ds4 reasoning");
  });

  const response = await invokeRoute(handler, {
    params: { threadId: ACCESS.thread.threadId },
    body: {
      text: "hello",
      model: "ds4-deepseek-v4-flash",
      reasoning_effort: "max",
    },
    headers: {},
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.payload, {
    error: "invalid_reasoning_effort",
    message: "Reasoning effort max is not supported by ds4-deepseek-v4-flash",
    model: "ds4-deepseek-v4-flash",
    supported_values: ["none", "low"],
  });
  assert.equal(selectCalled, false);
});

/**
 * The two reads message admission makes through `db.select`: the client-id
 * lookup (`…limit()`, no earlier message) and the Bud's granted machines
 * (`…orderBy()`, as `listGrantedMachines` reads them).
 */
function mockMessageAndMachineReads(
  machines: Array<{ machineId: string; status: string; isDefault: boolean; capabilities: unknown }>,
) {
  return mock.method(db, "select", () => {
    const chain = {
      from: () => chain, innerJoin: () => chain, where: () => chain,
      limit: async () => [],
      orderBy: async () => machines.map(({ isDefault, ...machine }) => ({ machine, isDefault })),
    };
    return chain as never;
  });
}

test("POST /api/threads/:threadId/messages rejects unavailable machine-local ds4 before message insert", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = null;
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });

  const server = createServer();
  await registerThreadMessageRoutes(
    server,
    {
      supersedePendingUserQuestionsForFollowUp() {
        throw new Error("agent service should not be called when local model is unavailable");
      },
    } as never,
    {} as never,
  );

  const handler = server.routes.get("POST /api/threads/:threadId/messages");
  assert.ok(handler, "expected create-message route to register");

  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => ACCESS.thread as never);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "ds4" }) as never);
  // No earlier message with this client id; the Bud's default machine is offline.
  mockMessageAndMachineReads([{ machineId: "machine-1", status: "offline", isDefault: true, capabilities: {} }]);

  let insertCalled = false;
  mock.method(db, "insert", () => {
    insertCalled = true;
    throw new Error("message insert should not be called when local model is unavailable");
  });

  const response = await invokeRoute(handler, {
    params: { threadId: ACCESS.thread.threadId },
    body: {
      text: "hello",
      model: "ds4-deepseek-v4-flash",
      reasoning_effort: "none",
    },
    headers: {},
  });

  assert.equal(response.statusCode, 424);
  assert.deepEqual(response.payload, {
    error: "local_model_unavailable",
    message: "Machine-local ds4 is not available for this Bud",
    model: "ds4-deepseek-v4-flash",
    bud_id: "bud-1",
  });
  assert.equal(insertCalled, false);
});

test("durable message admission stamps the viewer and does not launch a detached turn", async t => {
  t.after(() => mock.restoreAll());
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.threadTable, "findFirst", async () => ACCESS.thread as never);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);
  mockMessageAndMachineReads([{ machineId: "machine-1", status: "offline", isDefault: true, capabilities: {} }]);
  const server = createServer();
  let admitted = 0;
  await registerThreadMessageRoutes(server, {
    durableInvocations: { admit: async (input: Record<string, unknown>) => {
      admitted++;
      assert.equal(input.owner, SESSION.user.id);
      assert.equal(input.threadId, ACCESS.thread.threadId);
      assert.equal(input.origin, "human");
      assert.deepEqual((input.metadata as Record<string, unknown>).browser_viewport, {width:390,height:740});
      assert.equal(input.model, "gpt-5.6-sol");
      return { duplicate: false, message: { messageId: "msg", clientId: input.clientId, role: "user", content: input.text, metadata: {}, createdAt: new Date() },
        invocation: { id: "inv", turnId: "turn", status: "pending", model: input.model, origin: "human" } };
    } },
    getEnvironmentForBud: async () => ({ mode: "machine_offline", machine_status: "offline" }),
    startUserMessage: async () => { throw new Error("must not detach"); },
    supersedePendingUserQuestionsForFollowUp: async () => { throw new Error("must not steal a question reservation"); },
  } as never, { maybeGenerateFromFirstUserMessage: async () => {} } as never);
  const handler = server.routes.get("POST /api/threads/:threadId/messages")!;
  const response = await invokeRoute(handler, { headers: {}, params: { threadId: ACCESS.thread.threadId },
    body: { text: "hello", browser_viewport: {width:390,height:740}, model: "gpt-5.6-sol", reasoning_effort: "low", client_id: "018f4f2a-0000-7000-9000-000000000000" } });
  assert.equal(response.statusCode, 201);
  assert.equal(admitted, 1);
  const payload = response.payload as { invocation: { invocation_id: string }; agent: { started: boolean; queued: boolean } };
  assert.equal(payload.invocation.invocation_id, "inv");
  assert.equal(payload.agent.started, false);
  assert.equal(payload.agent.queued, true);
});


test("message viewport rejects malformed geometry at admission", async () => {
  const { CreateMessageSchema } = await import("./shared.js");
  for (const browser_viewport of [{width:239,height:740},{width:390,height:2561},{width:NaN,height:740},{width:390.5,height:740},{width:"390",height:740},{width:390,height:740,viewer_id:"foreign"}]) {
    assert.equal(CreateMessageSchema.safeParse({text:"hello",browser_viewport}).success,false);
  }
  assert.equal(CreateMessageSchema.safeParse({text:"hello"}).success,true);
});


test("message reconciliation authorizes before reading and bounds identifiers", async t => {
  t.after(() => mock.restoreAll());
  const server = createServer();
  await registerThreadMessageRoutes(server, {} as never, {} as never);
  const handler = server.routes.get("POST /api/threads/:threadId/messages/reconcile")!;
  const session = mock.method(auth.api, "getSession", async () => null as never);
  const thread = mock.method(db.query.threadTable, "findFirst", async () => null as never);
  const read = mock.method(db, "select", () => { throw new Error("unexpected read"); });
  const request = { headers: {}, params: { threadId: ACCESS.thread.threadId }, body: { message_ids: [ACCESS.thread.threadId] } };
  assert.equal((await invokeRoute(handler, request)).statusCode, 401);
  session.mock.mockImplementation(async () => SESSION as never);
  assert.equal((await invokeRoute(handler, request)).statusCode, 404);
  thread.mock.mockImplementation(async () => ACCESS.thread as never);
  assert.equal((await invokeRoute(handler, { ...request, body: { message_ids: Array(201).fill(ACCESS.thread.threadId) } })).statusCode, 400);
  assert.equal(read.mock.callCount(), 0);
  read.mock.mockImplementation(() => ({ from: () => ({ where: () => ({ limit: async (limit: number) => {
    assert.equal(limit, 200); return [];
  } }) }) }) as never);
  assert.deepEqual((await invokeRoute(handler, request)).payload, { messages: [], missing_message_ids: [ACCESS.thread.threadId] });
});
