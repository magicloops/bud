import assert from "node:assert/strict";
import test, { mock, type TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import { auth } from "../auth/auth.js";
import { config } from "../config.js";
import { db } from "../db/client.js";
import {
  providerRegistry,
  type CanonicalStreamEvent,
  type LLMProvider,
  type ModelCapabilities,
} from "../llm/index.js";
import { registerModelsRoutes } from "./models.js";

type RouteHandler = (request: Record<string, unknown>, reply: TestReply) => Promise<unknown> | unknown;
type ModelsPayload = {
  models: Array<{
    id: string;
    provider: string;
    provider_model: string;
    display_name: string;
    is_default: boolean;
    reasoning: {
      kind: string;
      levels: Array<{ value: string; label: string }>;
      default_level: string;
    };
    capabilities: {
      context_window_tokens: number;
      usable_context_window_tokens: number | null;
      reserved_output_tokens: number | null;
      usable_input_window_tokens: number | null;
      max_output_tokens: number;
    };
    source?: {
      kind: string;
      machine_id?: string;
    };
    request_mode?: string;
    compatibility?: string[];
  }>;
  service_default_model: string | null;
  default_model: string | null;
  default_reasoning_effort: string | null;
};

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
  return {
    routes,
    get(path: string, handler: RouteHandler) {
      routes.set(`GET ${path}`, handler);
    },
  } as unknown as FastifyInstance & { routes: Map<string, RouteHandler> };
}

function createProvider(
  name: "anthropic" | "openai" | "ds4",
  supportedModels: string[],
): LLMProvider {
  const capabilities: ModelCapabilities = {
    supportsVision: name !== "ds4",
    supportsTools: true,
    supportsStreaming: true,
    supportsJsonMode: name === "openai",
    maxContextTokens: 128000,
    maxOutputTokens: 32000,
    supportsReasoning: name === "openai",
    supportsThinking: name === "anthropic",
    supportsInterleavedThinking: name === "anthropic",
  };

  return {
    name,
    supportedModels,
    async *invoke(): AsyncIterable<CanonicalStreamEvent> {
      // noop
    },
    supportsModel(model: string) {
      if (name === "openai") {
        return model.startsWith("gpt-");
      }
      if (name === "anthropic") {
        return model.startsWith("claude-");
      }
      return model === "deepseek-v4-flash";
    },
    getModelCapabilities() {
      return capabilities;
    },
  };
}

function registerTestProviders(t: TestContext) {
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");
  const previousDs4 = providerRegistry.getProvider("ds4");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.unregister("ds4");
  providerRegistry.register(
    createProvider("anthropic", [
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-haiku-4-5-20251001",
      "claude-opus-4-7",
    ]),
  );
  providerRegistry.register(
    createProvider("openai", [
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    providerRegistry.unregister("anthropic");
    providerRegistry.unregister("ds4");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
    if (previousDs4) {
      providerRegistry.register(previousDs4);
    }
  });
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
    expiresAt: new Date("2026-04-23T21:00:00.000Z"),
  },
};

test("GET /api/models returns catalog-backed reasoning metadata", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDefaultModel = config.defaultModel;
  config.defaultModel = "gpt-6-luna";
  t.after(() => {
    config.defaultModel = previousDefaultModel;
  });
  registerTestProviders(t);
  mock.method(auth.api, "getSession", async () => SESSION as never);

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");

  const reply = new TestReply();
  const result = await handler({ headers: {} }, reply);
  const payload = (reply.sent ? reply.payload : result) as ModelsPayload;

  assert.equal(reply.statusCode, 200);
  assert.equal(payload.service_default_model, "gpt-6-luna");
  assert.equal(payload.default_model, "gpt-6-luna");
  assert.equal(payload.default_reasoning_effort, "high");
  assert.equal(payload.models.some((model) => "available" in model), false);
  assert.deepEqual(payload.models.map((model) => model.id), [
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-opus-4-7",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
  ]);

  const opus47 = payload.models.find((model) => model.id === "claude-opus-4-7");
  assert.ok(opus47);
  assert.equal(opus47.reasoning.kind, "anthropic_output_effort");
  assert.deepEqual(opus47.reasoning.levels.map((level) => level.value), [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.equal(opus47.reasoning.default_level, "xhigh");

  const luna = payload.models.find((model) => model.id === "gpt-6-luna");
  assert.ok(luna);
  assert.equal(luna.is_default, true);
  assert.equal(luna.capabilities.usable_context_window_tokens, 272_000);
  assert.equal(luna.capabilities.usable_input_window_tokens, 272_000);
  assert.deepEqual(luna.reasoning.levels.map((level) => level.value), [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.equal(luna.reasoning.default_level, "high");

  const astra = payload.models.find((model) => model.id === "gpt-6-astra");
  assert.ok(astra);
  assert.equal(astra.is_default, false);
  assert.equal(astra.capabilities.context_window_tokens, 1_050_000);
  assert.equal(astra.capabilities.usable_context_window_tokens, 272_000);
  assert.equal(astra.capabilities.reserved_output_tokens, 128_000);
  assert.equal(astra.capabilities.usable_input_window_tokens, 272_000);
  assert.equal(astra.capabilities.max_output_tokens, 128_000);
  assert.deepEqual(astra.reasoning.levels.map((level) => level.value), [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  assert.equal(astra.reasoning.default_level, "medium");
});

test("GET /api/models includes direct local-dev ds4 model when provider is registered", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = "http://127.0.0.1:8000/v1";
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });
  registerTestProviders(t);
  providerRegistry.register(createProvider("ds4", ["deepseek-v4-flash"]));
  mock.method(auth.api, "getSession", async () => SESSION as never);

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");

  const reply = new TestReply();
  const result = await handler({ headers: {} }, reply);
  const payload = (reply.sent ? reply.payload : result) as ModelsPayload;
  const ds4 = payload.models.find((model) => model.id === "ds4-deepseek-v4-flash");

  assert.ok(ds4);
  assert.equal(ds4.provider, "ds4");
  assert.equal(ds4.provider_model, "deepseek-v4-flash");
  assert.equal(ds4.reasoning.kind, "ds4_responses_reasoning_effort");
  assert.deepEqual(ds4.reasoning.levels, [
    { value: "none", label: "Fast" },
    { value: "low", label: "Thinking" },
  ]);
  assert.equal(ds4.reasoning.default_level, "none");
  assert.deepEqual(ds4.source, { kind: "service_local_dev" });
  assert.equal(ds4.capabilities.context_window_tokens, 100_000);
  assert.equal(ds4.capabilities.usable_context_window_tokens, 100_000);
  assert.equal(ds4.capabilities.reserved_output_tokens, 20_000);
  assert.equal(ds4.capabilities.usable_input_window_tokens, 80_000);
  assert.equal(ds4.capabilities.max_output_tokens, 384_000);
});

test("GET /api/models excludes Bud-local ds4 when no Bud scope is provided", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = null;
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });
  registerTestProviders(t);
  providerRegistry.register(createProvider("ds4", ["deepseek-v4-flash"]));
  mock.method(auth.api, "getSession", async () => SESSION as never);

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");

  const reply = new TestReply();
  const result = await handler({ headers: {}, query: {} }, reply);
  const payload = (reply.sent ? reply.payload : result) as ModelsPayload;

  assert.equal(reply.statusCode, 200);
  assert.equal(payload.models.some((model) => model.id === "ds4-deepseek-v4-flash"), false);
});

/** The Bud the viewer owns, and the machines it has been granted (as `listGrantedMachines` reads them). */
function mockBudWithMachines(
  machines: Array<{ machineId: string; status: string; isDefault: boolean; capabilities: unknown }>,
  bud: { defaultModelId?: string | null; defaultReasoningEffort?: string | null } = {},
) {
  mock.method(db.query.budTable, "findFirst", async () => ({ budId: "bud-1", name: "Bud", createdByUserId: "user-1",
    defaultModelId: null, defaultReasoningEffort: null, ...bud }) as never);
  const select = mock.method(db, "select", () => {
    const chain = {
      from: () => chain, innerJoin: () => chain, where: () => chain,
      orderBy: async () => machines.map(({ isDefault, ...machine }) => ({ machine, isDefault })),
    };
    return chain as never;
  });
  return select;
}

function ds4Capabilities(maxOutputTokens: number) {
  return {
    llm: {
      local_api: true,
      servers: [
        {
          id: "ds4",
          provider: "ds4",
          compatibility: ["openai_responses"],
          request_mode: "ds4_openai_responses",
          generation_path: "/v1/responses",
          models: [
            {
              id: "deepseek-v4-flash",
              display_name: "ds4 DeepSeek V4",
              context_window_tokens: 100000,
              max_output_tokens: maxOutputTokens,
            },
          ],
          concurrency: 1,
          healthy: true,
        },
      ],
    },
  };
}

test("GET /api/models appends healthy machine-local ds4 for an owned Bud whose default machine is online", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = null;
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });
  registerTestProviders(t);
  providerRegistry.register(createProvider("ds4", ["deepseek-v4-flash"]));
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mockBudWithMachines([{ machineId: "machine-1", status: "online", isDefault: true, capabilities: ds4Capabilities(512000) }]);

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");

  const reply = new TestReply();
  const result = await handler({ headers: {}, query: { bud_id: "bud-1" } }, reply);
  const payload = (reply.sent ? reply.payload : result) as ModelsPayload;
  const ds4 = payload.models.find((model) => model.id === "ds4-deepseek-v4-flash");

  assert.equal(reply.statusCode, 200);
  assert.ok(ds4);
  assert.equal(ds4.provider, "ds4");
  assert.equal(ds4.provider_model, "deepseek-v4-flash");
  assert.equal(ds4.reasoning.kind, "ds4_responses_reasoning_effort");
  assert.deepEqual(ds4.reasoning.levels, [
    { value: "none", label: "Fast" },
    { value: "low", label: "Thinking" },
  ]);
  assert.equal(ds4.reasoning.default_level, "none");
  assert.equal(ds4.request_mode, "ds4_openai_responses");
  assert.deepEqual(ds4.compatibility, ["openai_responses"]);
  assert.deepEqual(ds4.source, { kind: "bud_local", machine_id: "machine-1" });
  assert.equal(ds4.capabilities.context_window_tokens, 100000);
  assert.equal(ds4.capabilities.usable_context_window_tokens, 100000);
  assert.equal(ds4.capabilities.reserved_output_tokens, 20000);
  assert.equal(ds4.capabilities.usable_input_window_tokens, 80000);
  assert.equal(ds4.capabilities.max_output_tokens, 384000);
});

test("GET /api/models preserves lower machine-local ds4 output caps", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = null;
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });
  registerTestProviders(t);
  providerRegistry.register(createProvider("ds4", ["deepseek-v4-flash"]));
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mockBudWithMachines([{ machineId: "machine-1", status: "online", isDefault: true, capabilities: ds4Capabilities(128000) }]);

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");

  const reply = new TestReply();
  const result = await handler({ headers: {}, query: { bud_id: "bud-1" } }, reply);
  const payload = (reply.sent ? reply.payload : result) as ModelsPayload;
  const ds4 = payload.models.find((model) => model.id === "ds4-deepseek-v4-flash");

  assert.equal(reply.statusCode, 200);
  assert.ok(ds4);
  assert.equal(ds4.capabilities.max_output_tokens, 128000);
});

test("GET /api/models returns 404 for non-owned Bud-scoped inventory", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  registerTestProviders(t);
  mock.method(auth.api, "getSession", async () => SESSION as never);
  mock.method(db.query.budTable, "findFirst", async () => null);
  const select = mock.method(db, "select", () => {
    throw new Error("must not read another user's machines");
  });

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");

  const reply = new TestReply();
  const result = await handler({ headers: {}, query: { bud_id: "other-bud" } }, reply);

  assert.equal(reply.statusCode, 404);
  assert.deepEqual(reply.sent ? reply.payload : result, { error: "bud_not_found" });
  assert.equal(select.mock.callCount(), 0);
});

test("GET /api/models offers ds4 only from the Bud's default machine, and only while it is online", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDirectBaseUrl = config.ds4DirectBaseUrl;
  config.ds4DirectBaseUrl = null;
  t.after(() => {
    config.ds4DirectBaseUrl = previousDirectBaseUrl;
  });
  registerTestProviders(t);
  providerRegistry.register(createProvider("ds4", ["deepseek-v4-flash"]));
  mock.method(auth.api, "getSession", async () => SESSION as never);

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");
  const hasDs4 = async () => {
    const reply = new TestReply();
    const result = await handler({ headers: {}, query: { bud_id: "bud-1" } }, reply);
    assert.equal(reply.statusCode, 200);
    const payload = (reply.sent ? reply.payload : result) as ModelsPayload;
    return payload.models.some((model) => model.id === "ds4-deepseek-v4-flash");
  };

  // A Bud with no machine has no local models.
  mockBudWithMachines([]);
  assert.equal(await hasDs4(), false);
  mock.restoreAll();
  mock.method(auth.api, "getSession", async () => SESSION as never);

  // The default machine is offline; ds4 on another granted machine is not offered in its place.
  mockBudWithMachines([
    { machineId: "machine-1", status: "offline", isDefault: true, capabilities: ds4Capabilities(128000) },
    { machineId: "machine-2", status: "online", isDefault: false, capabilities: ds4Capabilities(128000) },
  ]);
  assert.equal(await hasDs4(), false);
});

test("GET /api/models starts a Bud's picker on the Bud's default model, else the service default", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  const previousDefaultModel = config.defaultModel;
  config.defaultModel = "gpt-6-luna";
  t.after(() => {
    config.defaultModel = previousDefaultModel;
  });
  registerTestProviders(t);

  const server = createServer();
  await registerModelsRoutes(server);
  const handler = server.routes.get("GET /api/models");
  assert.ok(handler, "expected models route to register");
  const defaultsFor = async (bud: { defaultModelId?: string | null; defaultReasoningEffort?: string | null }) => {
    mock.restoreAll();
    mock.method(auth.api, "getSession", async () => SESSION as never);
    mockBudWithMachines([], bud);
    const reply = new TestReply();
    const result = await handler({ headers: {}, query: { bud_id: "bud-1" } }, reply);
    assert.equal(reply.statusCode, 200);
    const payload = (reply.sent ? reply.payload : result) as ModelsPayload;
    return {
      model: payload.default_model,
      reasoning: payload.default_reasoning_effort,
      service: payload.service_default_model,
      flagged: payload.models.filter((model) => model.is_default).map((model) => model.id),
    };
  };

  assert.deepEqual(await defaultsFor({ defaultModelId: "gpt-5.6-luna", defaultReasoningEffort: "medium" }),
    { model: "gpt-5.6-luna", reasoning: "medium", service: "gpt-6-luna", flagged: ["gpt-5.6-luna"] });
  // No Bud default: the service default, as before.
  assert.deepEqual(await defaultsFor({}),
    { model: "gpt-6-luna", reasoning: "high", service: "gpt-6-luna", flagged: ["gpt-6-luna"] });
  // A Bud default that is not offered now (a machine-local model with its machine offline).
  assert.equal((await defaultsFor({ defaultModelId: "machine-local:m_1:qwen" })).model, "gpt-6-luna");
});
