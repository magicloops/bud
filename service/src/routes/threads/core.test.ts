import assert from "node:assert/strict";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { auth } from "../../auth/auth.js";
import { config } from "../../config.js";
import { db } from "../../db/client.js";
import { providerRegistry } from "../../llm/index.js";
import { registerThreadCoreRoutes } from "./core.js";
import { ThreadCreationRepository } from "./creation-repository.js";
import { InvocationError } from "../../agent/invocation-repository.js";
import { daemonTransportRouter } from "../../transport/composite-daemon-router.js";
import { sendLocalModelAvailabilityError } from "./shared.js";

type RouteHandler = (request: Record<string, unknown>, reply: TestReply) => Promise<unknown> | unknown;

test("combined creation authorizes before admission and returns current retry state", async t => {
  t.after(() => mock.restoreAll());
  const server = createServer();
  let admitted = 0;
  let owner = "owner";
  let budOwned = true;
  let conflict = false;
  mock.method(auth.api, "getSession", async () => owner ? { user: { id: owner }, session: { id: "session", expiresAt: new Date(Date.now() + 60000) } } as never : null);
  mock.method(db.query.budTable, "findFirst", async () => budOwned ? { budId: "bud", createdByUserId: owner } as never : undefined);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);
  // The model-availability check reads the Bud's granted machines; a cloud model needs none.
  mockGrantedMachines([]);
  mock.method(ThreadCreationRepository.prototype, "create", async (
    input: Parameters<ThreadCreationRepository["create"]>[0],
    prepare: Parameters<ThreadCreationRepository["create"]>[1],
  ) => {
    admitted++;
    assert.equal(input.owner, "owner");
    if (conflict) throw new InvocationError("creation_key_conflict");
    const prepared = await prepare({ budId: input.budId, defaultModelId: null, defaultReasoningEffort: null });
    assert.equal(prepared!.admission.model, "gpt-5.6-sol");
    assert.equal(prepared!.admission.metadata?.preferred_cwd, "/workspace");
    assert.deepEqual(prepared!.admission.metadata?.browser_viewport, { width: 390, height: 700 });
    return { duplicate: true, thread: { threadId: "thread", budId: "bud", modelId: "gpt-5.6-sol", reasoningEffort: "low" },
      message: { messageId: "message", clientId: "client", role: "user", content: "Hello", createdAt: new Date() },
      invocation: { id: "invocation", turnId: "turn", status: "succeeded", workStartedAt: null, workDurationMs: 1 },
    } as never;
  });
  await registerThreadCoreRoutes(server, {} as never, {
    durableInvocations: {}, getEnvironmentForBud: async () => ({ mode: "normal", machine_status: "online" }),
  } as never);
  const handler = server.routes.get("POST /api/threads")!;
  const request = { headers: {}, body: { bud_id: "bud", creation_key: "key", model: "gpt-5.6-sol",
    opening_message: { text: "Hello", cwd: "/workspace", browser_viewport: { width: 390, height: 700 } } } };
  const response = await invokeRoute(handler, request);
  assert.equal(response.statusCode, 200);
  assert.equal((response.payload as { agent: { queued: boolean } }).agent.queued, false);
  assert.equal((response.payload as { invocation: { status: string } }).invocation.status, "succeeded");
  conflict = true;
  assert.equal((await invokeRoute(handler, request)).statusCode, 409);
  const before = admitted;
  budOwned = false;
  assert.equal((await invokeRoute(handler, request)).statusCode, 404);
  owner = "";
  assert.equal((await invokeRoute(handler, request)).statusCode, 401);
  assert.equal(admitted, before);
});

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
    get: addRoute("GET"),
    post: addRoute("POST"),
    patch: addRoute("PATCH"),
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

test("GET /api/threads includes unread-attention fields in the serialized response", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadCoreRoutes(server, {} as never);

  const handler = server.routes.get("GET /api/threads");
  assert.ok(handler, "expected thread list route to register");

  mock.method(auth.api, "getSession", async () => ({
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
  }) as never);

  const rows = [
    {
      threadId: "11111111-1111-4111-8111-111111111111",
      budId: "bud-1",
      title: "Deploy work",
      createdAt: new Date("2026-04-21T20:00:00.000Z"),
      lastActivityAt: new Date("2026-04-21T20:20:00.000Z"),
      lastConversationAt: new Date("2026-04-21T20:20:00.000Z"),
      lastMessagePreview: "Done",
      messageCount: 4,
      pinned: false,
      archived: false,
      modelId: "gpt-5.6-sol",
      reasoningEffort: "low",
      lastAttentionMessageId: "22222222-2222-4222-8222-222222222222",
      lastAttentionMessageCreatedAt: new Date("2026-04-21T20:19:00.000Z"),
      lastAttentionKind: "assistant_completed",
      lastSeenMessageId: "33333333-3333-4333-8333-333333333333",
      lastSeenMessageCreatedAt: new Date("2026-04-21T20:10:00.000Z"),
      terminals: [{ session_id: "session-abc", handle: "t1", label: null, state: "ready", is_default: true }],
    },
    {
      threadId: "44444444-4444-4444-8444-444444444444",
      budId: "bud-1",
      title: "Already read",
      createdAt: new Date("2026-04-21T19:00:00.000Z"),
      lastActivityAt: new Date("2026-04-21T19:30:00.000Z"),
      lastConversationAt: new Date("2026-04-21T19:30:00.000Z"),
      lastMessagePreview: "Earlier",
      messageCount: 2,
      pinned: false,
      archived: false,
      modelId: null,
      reasoningEffort: null,
      lastAttentionMessageId: "55555555-5555-4555-8555-555555555555",
      lastAttentionMessageCreatedAt: new Date("2026-04-21T19:10:00.000Z"),
      lastAttentionKind: "assistant_completed",
      lastSeenMessageId: "66666666-6666-4666-8666-666666666666",
      lastSeenMessageCreatedAt: new Date("2026-04-21T19:15:00.000Z"),
      terminals: [],
    },
  ];

  mock.method(db, "select", () => {
    const chain = {
      from() {
        return chain;
      },
      innerJoin() {
        return chain;
      },
      leftJoin() {
        return chain;
      },
      where() {
        return chain;
      },
      orderBy() { return chain; },
      limit() {
        return Promise.resolve(rows);
      },
    };

    return chain;
  });

  const response = await invokeRoute(handler, {
    query: {},
    headers: {},
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual((response.payload as { threads: unknown[] }).threads, [
    {
      thread_id: "11111111-1111-4111-8111-111111111111",
      bud_id: "bud-1",
      title: "Deploy work",
      created_at: new Date("2026-04-21T20:00:00.000Z"),
      last_activity_at: new Date("2026-04-21T20:20:00.000Z"),
      last_conversation_at: new Date("2026-04-21T20:20:00.000Z"),
      last_message_preview: "Done",
      message_count: 4,
      pinned: false,
      archived: false,
      forked_from_thread_id: null, created_by_thread_id: null, listed: true, in_list: true,
      model: "gpt-5.6-sol",
      reasoning_effort: "low",
      effective_model: "gpt-5.6-sol",
      effective_reasoning_effort: "low",
      model_selection_source: "thread", model_warning: null,
      has_unseen_attention: true,
      last_attention_kind: "assistant_completed",
      terminals: [{ session_id: "session-abc", handle: "t1", label: null, state: "ready", is_default: true }],
    },
    {
      thread_id: "44444444-4444-4444-8444-444444444444",
      bud_id: "bud-1",
      title: "Already read",
      created_at: new Date("2026-04-21T19:00:00.000Z"),
      last_activity_at: new Date("2026-04-21T19:30:00.000Z"),
      last_conversation_at: new Date("2026-04-21T19:30:00.000Z"),
      last_message_preview: "Earlier",
      message_count: 2,
      pinned: false,
      archived: false,
      forked_from_thread_id: null, created_by_thread_id: null, listed: true, in_list: true,
      model: null,
      reasoning_effort: null,
      effective_model: "gpt-5.6-luna",
      effective_reasoning_effort: "high",
      model_selection_source: "service_default", model_warning: null,
      has_unseen_attention: false,
      last_attention_kind: "assistant_completed",
      terminals: [],
    },
  ]);
});

test("PATCH /api/threads/:threadId/model-preference persists resolved thread model selection", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadCoreRoutes(server, {} as never);

  const handler = server.routes.get("PATCH /api/threads/:threadId/model-preference");
  assert.ok(handler, "expected thread model preference route to register");

  const thread = {
    threadId: "11111111-1111-4111-8111-111111111111",
    budId: "bud-1",
    title: null,
    createdAt: new Date("2026-04-21T20:00:00.000Z"),
    lastActivityAt: new Date("2026-04-21T20:00:00.000Z"),
    lastConversationAt: new Date("2026-04-21T20:00:00.000Z"),
    lastMessagePreview: null,
    messageCount: 0,
    pinned: false,
    archived: false,
    modelId: null,
    reasoningEffort: null,
    deletedAt: null,
    tenantId: null,
    createdByUserId: "user-1",
    updatedAt: new Date("2026-04-21T20:00:00.000Z"),
    lastAttentionMessageId: null,
    lastAttentionMessageCreatedAt: null,
    lastAttentionKind: null,
  };
  let updateValues: Record<string, unknown> | null = null;

  mock.method(auth.api, "getSession", async () => ({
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
  }) as never);
  mock.method(db.query.threadTable, "findFirst", async () => thread as never);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);
  // The model-availability check reads the Bud's granted machines; a cloud model needs none.
  mockGrantedMachines([]);
  mock.method(db, "update", () => ({
    set(values: Record<string, unknown>) {
      updateValues = values;
      return {
        where() {
          return {
            returning() {
              return Promise.resolve([
                {
                  ...thread,
                  modelId: values.modelId,
                  reasoningEffort: values.reasoningEffort,
                },
              ]);
            },
          };
        },
      };
    },
  }) as never);

  const response = await invokeRoute(handler, {
    params: { threadId: thread.threadId },
    body: { model: "gpt-5.6-sol", reasoning_effort: null },
    headers: {},
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(updateValues, {
    modelId: "gpt-5.6-sol",
    reasoningEffort: "low",
  });
  assert.deepEqual(response.payload, {
    thread_id: thread.threadId,
    bud_id: "bud-1",
    title: null,
    created_at: new Date("2026-04-21T20:00:00.000Z"),
    last_activity_at: new Date("2026-04-21T20:00:00.000Z"),
    last_conversation_at: new Date("2026-04-21T20:00:00.000Z"),
    last_message_preview: null,
    message_count: 0,
    pinned: false,
    archived: false,
    model: "gpt-5.6-sol",
    reasoning_effort: "low",
    effective_model: "gpt-5.6-sol",
    effective_reasoning_effort: "low",
    model_selection_source: "thread", model_warning: null,
    forked_from_thread_id: null, created_by_thread_id: null, listed: true,
  });
});

test("POST /api/threads/:threadId/fork authorizes the source and forks on its own Bud", async (t) => {
  t.after(() => mock.restoreAll());
  const server = createServer();
  await registerThreadCoreRoutes(server, {} as never);
  const handler = server.routes.get("POST /api/threads/:threadId/fork")!;
  const source = { threadId: "11111111-1111-4111-8111-111111111111", budId: "bud-1", createdByUserId: "user-1", deletedAt: null };
  const forked = { ...source, threadId: "22222222-2222-4222-8222-222222222222", title: "Deploy work (fork)",
    forkedFromThreadId: source.threadId, createdByThreadId: null, listed: true, modelId: null, reasoningEffort: null };
  let duplicate = false;
  const create = mock.method(ThreadCreationRepository.prototype, "createWithoutMessage",
    async () => ({ bud: { budId: "bud-1" }, thread: forked, duplicate }) as never);
  const request = (body?: unknown) => invokeRoute(handler, { params: { threadId: source.threadId }, body, headers: {} });

  mock.method(auth.api, "getSession", async () => null);
  assert.equal((await request()).statusCode, 401);

  // Signed in, but the thread is another user's: 404, and nothing is created.
  mock.method(auth.api, "getSession", async () => ({ user: { id: "user-2" },
    session: { id: "session", expiresAt: new Date(Date.now() + 60000) } }) as never);
  mock.method(db.query.threadTable, "findFirst", async () => undefined);
  assert.equal((await request()).statusCode, 404);
  assert.equal(create.mock.callCount(), 0);

  mock.method(auth.api, "getSession", async () => ({ user: { id: "user-1" },
    session: { id: "session", expiresAt: new Date(Date.now() + 60000) } }) as never);
  mock.method(db.query.threadTable, "findFirst", async () => source as never);
  mock.method(db.query.budTable, "findFirst", async () => ({ budId: "bud-1", createdByUserId: "user-1" }) as never);
  assert.equal((await request({ bud_id: "bud-2" })).statusCode, 400, "the Bud is never the caller's choice");
  assert.equal(create.mock.callCount(), 0);

  const created = await request({ creation_key: "k1" });
  assert.equal(created.statusCode, 201);
  const payload = created.payload as { thread_id: string; thread: Record<string, unknown> };
  assert.equal(payload.thread_id, forked.threadId);
  assert.equal(payload.thread.forked_from_thread_id, source.threadId);
  const input = create.mock.calls[0]!.arguments[0] as Record<string, unknown>;
  assert.equal(input.owner, "user-1");
  assert.deepEqual(input.bud, { kind: "existing", budId: "bud-1" });
  assert.deepEqual(input.context, { kind: "fork", sourceThreadId: source.threadId });
  assert.equal(input.key, "k1");

  duplicate = true;
  assert.equal((await request({ creation_key: "k1" })).statusCode, 200);

  create.mock.mockImplementation(async () => { throw new InvocationError("creation_key_conflict"); });
  assert.equal((await request({ creation_key: "k1" })).statusCode, 409);
});

test("PATCH /api/threads/:threadId/model-preference rejects missing model", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const server = createServer();
  await registerThreadCoreRoutes(server, {} as never);

  const handler = server.routes.get("PATCH /api/threads/:threadId/model-preference");
  assert.ok(handler, "expected thread model preference route to register");

  mock.method(auth.api, "getSession", async () => ({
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
  }) as never);
  mock.method(db.query.threadTable, "findFirst", async () => ({
    threadId: "11111111-1111-4111-8111-111111111111",
    budId: "bud-1",
    createdByUserId: "user-1",
  }) as never);

  let updateCalled = false;
  mock.method(db, "update", () => {
    updateCalled = true;
    throw new Error("update should not be called for invalid model preference");
  });

  const response = await invokeRoute(handler, {
    params: { threadId: "11111111-1111-4111-8111-111111111111" },
    body: {},
    headers: {},
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.payload, {
    error: "invalid_model",
    message: "Model is required",
    model: "null",
  });
  assert.equal(updateCalled, false);
});

test("PATCH /api/threads/:threadId/model-preference rejects unavailable machine-local ds4", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = null;
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });

  const server = createServer();
  await registerThreadCoreRoutes(server, {} as never);

  const handler = server.routes.get("PATCH /api/threads/:threadId/model-preference");
  assert.ok(handler, "expected thread model preference route to register");

  const thread = {
    threadId: "11111111-1111-4111-8111-111111111111",
    budId: "bud-1",
    title: null,
    createdAt: new Date("2026-04-21T20:00:00.000Z"),
    lastActivityAt: new Date("2026-04-21T20:00:00.000Z"),
    lastConversationAt: new Date("2026-04-21T20:00:00.000Z"),
    lastMessagePreview: null,
    messageCount: 0,
    pinned: false,
    archived: false,
    modelId: null,
    reasoningEffort: null,
    deletedAt: null,
    tenantId: null,
    createdByUserId: "user-1",
    updatedAt: new Date("2026-04-21T20:00:00.000Z"),
    lastAttentionMessageId: null,
    lastAttentionMessageCreatedAt: null,
    lastAttentionKind: null,
  };

  mock.method(auth.api, "getSession", async () => ({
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
  }) as never);
  mock.method(db.query.threadTable, "findFirst", async () => thread as never);
  // The thread's Bud has a default machine, but it is offline.
  mockGrantedMachines([{ machineId: "machine-1", status: "offline", isDefault: true, capabilities: DS4_CAPABILITIES }]);
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "ds4" }) as never);

  let updateCalled = false;
  mock.method(db, "update", () => {
    updateCalled = true;
    throw new Error("update should not be called when local model is unavailable");
  });

  const response = await invokeRoute(handler, {
    params: { threadId: thread.threadId },
    body: { model: "ds4-deepseek-v4-flash", reasoning_effort: "none" },
    headers: {},
  });

  assert.equal(response.statusCode, 424);
  assert.deepEqual(response.payload, {
    error: "local_model_unavailable",
    message: "Machine-local ds4 is not available for this Bud",
    model: "ds4-deepseek-v4-flash",
    bud_id: "bud-1",
  });
  assert.equal(updateCalled, false);
});

type GrantedMachineFixture = { machineId: string; status: string; isDefault: boolean; capabilities: unknown };

/** What `listGrantedMachines` reads for the thread's Bud; nothing reaches a real database. */
function mockGrantedMachines(machines: GrantedMachineFixture[]) {
  return mock.method(db, "select", () => {
    const chain = {
      from: () => chain, innerJoin: () => chain, where: () => chain,
      orderBy: async () => machines.map(({ isDefault, ...machine }) => ({ machine, isDefault })),
    };
    return chain as never;
  });
}

const DS4_CAPABILITIES = {
  llm: {
    local_api: true,
    servers: [{
      id: "ds4", provider: "ds4", compatibility: ["openai_responses"], request_mode: "ds4_openai_responses",
      generation_path: "/v1/responses", models: [{ id: "deepseek-v4-flash" }], concurrency: 1, healthy: true,
    }],
  },
};

const GENERIC_CAPABILITIES = {
  llm: {
    local_api: true,
    servers: [{
      id: "local", provider: "bud_local", compatibility: ["openai_chat_completions"], request_mode: "openai_chat_completions",
      generation_path: "/v1/chat/completions", models: [{ id: "qwen:7b" }], healthy: true,
    }],
  },
};

test("local model availability follows the Bud's granted machines", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = null;
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });
  const check = async (machines: GrantedMachineFixture[], model: string) => {
    mock.restoreAll();
    mockGrantedMachines(machines);
    const reply = new TestReply();
    const refused = await sendLocalModelAvailabilityError(reply as never, { budId: "bud-1", model });
    return { refused, statusCode: reply.statusCode, payload: reply.payload as Record<string, unknown> | undefined };
  };
  const online = (machineId: string, isDefault: boolean, capabilities: unknown): GrantedMachineFixture =>
    ({ machineId, status: "online", isDefault, capabilities });

  // ds4 runs on the default machine: a Bud with no machine, or with ds4 only on another machine, cannot use it.
  const ds4 = "ds4-deepseek-v4-flash";
  assert.equal((await check([], ds4)).statusCode, 424);
  assert.equal((await check([online("machine-1", true, {}), online("machine-2", false, DS4_CAPABILITIES)], ds4)).statusCode, 424);
  assert.deepEqual(await check([online("machine-1", true, DS4_CAPABILITIES)], ds4),
    { refused: false, statusCode: 200, payload: undefined });

  // A machine-local id names its machine. One the Bud has not been granted is refused outright,
  // without revealing whether that machine exists or is serving the model.
  const local = "machine-local:machine-2:qwen:7b";
  assert.deepEqual(await check([online("machine-1", true, GENERIC_CAPABILITIES)], local), {
    refused: true, statusCode: 424,
    payload: { error: "local_model_unavailable", message: "This local model is served by a machine this Bud cannot use",
      model: local, bud_id: "bud-1" },
  });
  // Granted but offline, or online without the model: unavailable, naming the machine.
  for (const machine of [
    { machineId: "machine-2", status: "offline", isDefault: false, capabilities: GENERIC_CAPABILITIES },
    online("machine-2", false, {}),
  ]) {
    const result = await check([online("machine-1", true, GENERIC_CAPABILITIES), machine], local);
    assert.deepEqual([result.refused, result.statusCode, result.payload?.error, result.payload?.machine_id],
      [true, 424, "local_model_unavailable", "machine-2"]);
  }
  // Granted, online and serving it: allowed even though it is not the default machine.
  assert.deepEqual(await check([online("machine-1", true, {}), online("machine-2", false, GENERIC_CAPABILITIES)], local),
    { refused: false, statusCode: 200, payload: undefined });
});

test("DELETE /api/threads/:threadId requires every terminal's machine to be connected", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const threadId = "11111111-1111-4111-8111-111111111111";
  mock.method(auth.api, "getSession", async () => ({
    user: { id: "user-1", email: "test@example.com", emailVerified: true, name: "Test User", image: null },
    session: { id: "session-1", expiresAt: new Date("2026-04-21T21:00:00.000Z") },
  }) as never);
  let owned = true;
  mock.method(db.query.threadTable, "findFirst", async () =>
    owned ? { threadId, budId: "bud-1", createdByUserId: "user-1", deletedAt: null } as never : undefined);
  mock.method(daemonTransportRouter, "getActiveMachineIds", () => []);
  const deleted: Array<Record<string, unknown>> = [];
  mock.method(db, "update", () => ({
    set(values: Record<string, unknown>) {
      deleted.push(values);
      return { where: async () => undefined };
    },
  }) as never);

  const closed: Array<[string, string]> = [];
  const server = createServer();
  await registerThreadCoreRoutes(server, {
    closeSessionsForThread: async (thread: string, reason: string) => { closed.push([thread, reason]); },
  } as never);
  const handler = server.routes.get("DELETE /api/threads/:threadId");
  assert.ok(handler);
  const request = { params: { threadId }, headers: {} };

  // A second user gets 404 before any terminal is touched.
  owned = false;
  assert.equal((await invokeRoute(handler, request)).statusCode, 404);
  assert.deepEqual([closed, deleted], [[], []]);
  owned = true;

  // No machine is connected. The delete still goes through: closing a
  // terminal queues the close for its machine, which gets it on reconnect.
  const response = await invokeRoute(handler, request);
  assert.equal(response.statusCode, 200);
  assert.equal((response.payload as { ok: boolean }).ok, true);
  assert.deepEqual(closed, [[threadId, "thread_deleted"]]);
  assert.equal(deleted.length, 1);
  assert.ok(deleted[0]?.deletedAt instanceof Date);
});
