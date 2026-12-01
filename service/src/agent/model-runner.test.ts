import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { config } from "../config.js";
import {
  providerRegistry,
  type CanonicalStreamEvent,
  type CanonicalTool,
  type LLMProvider,
  type ModelCapabilities,
  type ModelConfig,
} from "../llm/index.js";
import { buildAgentEnvironmentInstruction, buildAgentEnvironmentSnapshot } from "./environment.js";
import { AgentModelResponseError, AgentModelRunner } from "./model-runner.js";
import type {
  ModelContextDriftPromptCaptureArgs,
  ModelContextDriftRecorderLike,
  ModelContextDriftResponseCaptureArgs,
} from "./model-context-drift-recorder.js";
import { resolveAgentToolsForEnvironment } from "./tool-definitions.js";

function createRuntime() {
  const events: Array<{ threadId: string; event: string; data: Record<string, unknown> }> = [];
  const draftReasoning: Array<{
    threadId: string;
    draft: Record<string, unknown>;
    cursor: string;
  }> = [];
  return {
    events,
    draftReasoning,
    emit(threadId: string, event: { event: string; data: Record<string, unknown> }) {
      events.push({ threadId, event: event.event, data: event.data });
      return `cursor_${events.length}`;
    },
    setOutputActivity() {},
    setDraftAssistant() {
      // noop
    },
    setDraftReasoning(
      threadId: string,
      draft: Record<string, unknown>,
      cursor: string,
    ) {
      draftReasoning.push({ threadId, draft, cursor });
    },
    getSnapshot() {
      return { stream_cursor: "cursor_snapshot" };
    },
  };
}

function createLogger() {
  return {
    info() {
      // noop
    },
    warn() {
      // noop
    },
    error() {
      // noop
    },
  };
}

function createProvider(
  name: "anthropic" | "openai",
  supportedModels: string[],
  onInvoke?: (tools: CanonicalTool[], config: ModelConfig) => void,
  events?: CanonicalStreamEvent[],
  buildDebugRequestSnapshot?: NonNullable<LLMProvider["buildDebugRequestSnapshot"]>,
): LLMProvider {
  const capabilities: ModelCapabilities = {
    supportsVision: true,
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
    async *invoke(_messages, tools, modelConfig): AsyncIterable<CanonicalStreamEvent> {
      onInvoke?.(tools, modelConfig);
      yield* (events ?? [
        { type: "message_start", id: "resp_test" },
        { type: "message_done", stop_reason: "end_turn" },
      ]);
    },
    supportsModel(model: string) {
      return name === "openai" ? model.startsWith("gpt-") : model.startsWith("claude-");
    },
    getModelCapabilities() {
      return capabilities;
    },
    ...(buildDebugRequestSnapshot ? { buildDebugRequestSnapshot } : {}),
  };
}

function registerTestProviders(t: TestContext) {
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register(
    createProvider("openai", [
      "gpt-6-astra",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]),
  );
  providerRegistry.register(
    createProvider("anthropic", [
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-opus-4-7",
      "claude-haiku-4-5-20251001",
    ]),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    providerRegistry.unregister("anthropic");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });
}

test("resolveReasoningEffort follows model-specific reasoning policies", (t) => {
  registerTestProviders(t);
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
    "none",
  );

  assert.equal(runner.resolveReasoningEffort("gpt-5.6-sol", "xhigh"), "xhigh");
  assert.equal(runner.resolveReasoningEffort("claude-opus-4-6"), "high");
  assert.equal(runner.resolveReasoningEffort("claude-opus-4-7"), "xhigh");
  assert.throws(
    () => runner.resolveReasoningEffort("claude-sonnet-4-6", "xhigh"),
    /Reasoning effort xhigh is not supported/,
  );
});

test("invokeModel caps max output tokens from selected model capabilities", async (t) => {
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");
  const previousAgentMaxOutputTokens = config.agentMaxOutputTokens;
  const capturedConfigs: ModelConfig[] = [];
  let capabilityModel: string | null = null;

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register({
    name: "openai",
    supportedModels: ["gpt-5.6-sol"],
    async *invoke(_messages, _tools, modelConfig): AsyncIterable<CanonicalStreamEvent> {
      capturedConfigs.push(modelConfig);
      yield { type: "message_start", id: "resp_cap" };
      yield { type: "message_done", stop_reason: "end_turn" };
    },
    supportsModel(model: string) {
      return model.startsWith("gpt-");
    },
    getModelCapabilities(model: string) {
      capabilityModel = model;
      return {
        supportsVision: true,
        supportsTools: true,
        supportsStreaming: true,
        supportsJsonMode: true,
        maxContextTokens: 128000,
        maxOutputTokens: 32000,
        supportsReasoning: true,
        supportsThinking: false,
        supportsInterleavedThinking: false,
      };
    },
  });
  config.agentMaxOutputTokens = 128000;

  t.after(() => {
    config.agentMaxOutputTokens = previousAgentMaxOutputTokens;
    providerRegistry.unregister("openai");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });

  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  await runner.invokeModel(
    "thread_test",
    "turn_test",
    [{ role: "user", content: "hello" }],
    "gpt-5.6-sol",
    runner.resolveModelReasoning("gpt-5.6-sol"),
  );

  assert.equal(capabilityModel, "gpt-5.6-sol");
  assert.equal(capturedConfigs[0]?.maxOutputTokens, 32000);
});

test("invokeModel advertises only public wait modes and no timeout_ms", async (t) => {
  let capturedTools: CanonicalTool[] = [];
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register(
    createProvider("openai", ["gpt-5.6-sol"], (tools) => {
      capturedTools = tools;
    }),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });

  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  await runner.invokeModel(
    "thread_test",
    "turn_test",
    [{ role: "user", content: "hello" }],
    "gpt-5.6-sol",
    runner.resolveModelReasoning("gpt-5.6-sol"),
  );

  const sendTool = capturedTools.find((tool) => tool.name === "terminal_send");
  const observeTool = capturedTools.find((tool) => tool.name === "terminal_observe");
  const waitTool = capturedTools.find((tool) => tool.name === "terminal_wait");
  const webViewOpenTool = capturedTools.find((tool) => tool.name === "web_view_open");
  const webViewCloseTool = capturedTools.find((tool) => tool.name === "web_view_close");
  const webViewListTool = capturedTools.find((tool) => tool.name === "web_view_list");
  const askUserQuestionsTool = capturedTools.find((tool) => tool.name === "ask_user_questions");
  assert.ok(sendTool);
  // terminal_run is retired: terminal_send is the single input tool.
  assert.equal(capturedTools.some((tool) => tool.name === "terminal_run"), false);
  assert.ok(observeTool);
  assert.ok(waitTool);
  assert.ok(webViewOpenTool);
  assert.ok(webViewCloseTool);
  assert.ok(webViewListTool);
  assert.ok(askUserQuestionsTool);

  const sendProperties = sendTool.parameters.properties as Record<string, unknown>;
  const observeProperties = observeTool.parameters.properties as Record<string, unknown>;
  // Every terminal I/O tool takes an optional `terminal` handle and nothing else new.
  assert.deepEqual(Object.keys(sendProperties).sort(), ["key", "submit", "terminal", "text"]);
  assert.deepEqual(Object.keys(observeProperties).sort(), ["lines", "terminal", "view"]);
  assert.deepEqual(
    (observeProperties.view as { enum?: unknown }).enum,
    ["delta", "screen", "history"],
  );
  // terminal_wait is knobless: no parameters at all — the daemon races the
  // facts; the model never chooses a wait mode.
  const waitProperties = waitTool.parameters.properties as Record<string, unknown>;
  assert.deepEqual(Object.keys(waitProperties), ["terminal"]);
  assert.deepEqual(waitTool.parameters.required, []);
  assert.deepEqual(sendTool.parameters.required, []);
  // Terminal management tools: open takes optional cwd/label, close requires a handle.
  const byName = (name: string) => capturedTools.find((tool) => tool.name === name)!;
  assert.deepEqual(Object.keys(byName("terminal_open").parameters.properties as object).sort(), ["cwd", "label", "machine"]);
  assert.deepEqual(byName("terminal_open").parameters.required, []);
  assert.deepEqual(byName("terminal_close").parameters.required, ["terminal"]);
  assert.deepEqual(Object.keys(byName("terminal_list").parameters.properties as object), []);
  // Retired 0.2 vocabulary must not appear in any tool schema.
  const serializedTools = JSON.stringify(capturedTools);
  for (const retired of ["wait_for", "shell_ready", "screen_stable", "readiness", "looks_like", "observe_after_ms", "timeout_ms"]) {
    assert.equal(serializedTools.includes(retired), false, `tool schemas leak ${retired}`);
  }
  assert.deepEqual(webViewOpenTool.parameters.required, ["target_port"]);
  const webViewOpenProperties = webViewOpenTool.parameters.properties as Record<string, unknown>;
  assert.match(
    (webViewOpenProperties.target_host as { description?: string }).description ?? "",
    /Defaults to localhost/,
  );
  assert.match(
    (webViewOpenProperties.target_host as { description?: string }).description ?? "",
    /preserve that exact host/,
  );
  const askProperties = askUserQuestionsTool.parameters.properties as Record<string, unknown>;
  const questionsSchema = askProperties.questions as { maxItems?: number; items?: { properties?: Record<string, unknown> } };
  assert.equal(questionsSchema.maxItems, undefined);
  assert.deepEqual(
    (questionsSchema.items?.properties?.kind as { enum?: unknown }).enum,
    ["boolean", "single_choice", "multi_choice", "text", "number", "place"],
  );
});

test("offline environment tool catalog removes Bud-specific tools only", async (t) => {
  let capturedTools: CanonicalTool[] = [];
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register(
    createProvider("openai", ["gpt-5.6-sol"], (tools) => {
      capturedTools = tools;
    }),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });

  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );
  const environment = buildAgentEnvironmentSnapshot({ budId: "bud-1", machines: [{ machineId: "machine", name: "Fixture", os: "test", online: false, isDefault: true }] });

  await runner.invokeModel(
    "thread_test",
    "turn_test",
    [{ role: "user", content: "hello" }],
    "gpt-5.6-sol",
    runner.resolveModelReasoning("gpt-5.6-sol"),
    undefined,
    resolveAgentToolsForEnvironment(environment, { webRetrieval: false }),
  );

  assert.deepEqual(capturedTools.map((tool) => tool.name), [
    "contacts_get", "contacts_search", "contacts_history", "location_context", "timeline_query", "location_recent", "location_visits", "places_list", "places_create", "places_nearby", "place_details", "health_workouts", "health_sleep", "ask_user_questions",
  ]);
});

test("environment snapshot follows the Bud's default machine across zero, one and two granted machines", () => {
  const seen = new Date("2026-05-01T00:00:00.000Z");
  const machine = (machineId: string, online: boolean, isDefault: boolean) =>
    ({ machineId, name: machineId, os: "test", online, isDefault, lastSeenAt: seen });
  const toolNames = (environment: ReturnType<typeof buildAgentEnvironmentSnapshot>) =>
    resolveAgentToolsForEnvironment(environment, { webRetrieval: false }).map((tool) => tool.name);
  const unavailable = { terminal: "unavailable", web_view: "unavailable", ask_user_questions: "available" };

  // A Bud with no grant: nothing to run on, which is not the same as offline.
  const none = buildAgentEnvironmentSnapshot({ budId: "bud-1", machines: [] });
  assert.deepEqual(none, { mode: "no_machine", bud_id: "bud-1", machine_id: null, machine_status: "none",
    reason: "no_machine", last_seen_at: null, machines: [], tools: unavailable });
  assert.match(buildAgentEnvironmentInstruction(none) ?? "", /has no machine connected yet/);
  assert.ok(!toolNames(none).includes("terminal_send"));
  assert.ok(toolNames(none).includes("ask_user_questions"));

  const online = buildAgentEnvironmentSnapshot({ budId: "bud-1", machines: [machine("m-1", true, true)] });
  assert.deepEqual(online, { mode: "normal", bud_id: "bud-1", machine_id: "m-1", machine_status: "online",
    reason: null, last_seen_at: seen.toISOString(),
    machines: [{ machine_id: "m-1", name: "m-1", os: "test", status: "online", is_default: true, last_seen_at: seen.toISOString() }],
    tools: { terminal: "available", web_view: "available", ask_user_questions: "available" } });
  assert.equal(buildAgentEnvironmentInstruction(online), null);
  assert.ok(toolNames(online).includes("terminal_send"));

  const offline = buildAgentEnvironmentSnapshot({ budId: "bud-1", machines: [machine("m-1", false, true)] });
  assert.deepEqual([offline.mode, offline.machine_id, offline.machine_status, offline.reason, offline.machines[0].status],
    ["machine_offline", "m-1", "offline", "machine_disconnected", "offline"]);
  assert.deepEqual(offline.tools, unavailable);
  assert.match(buildAgentEnvironmentInstruction(offline) ?? "", /machine is currently offline/);
  assert.ok(!toolNames(offline).includes("terminal_send"));

  // Two machines: the mode is the default's, whatever the other one is doing.
  const defaultDown = buildAgentEnvironmentSnapshot({ budId: "bud-1", machines: [machine("m-1", false, true), machine("m-2", true, false)] });
  assert.deepEqual([defaultDown.mode, defaultDown.machine_id, defaultDown.machine_status], ["machine_offline", "m-1", "offline"]);
  assert.deepEqual(defaultDown.machines.map((entry) => [entry.machine_id, entry.status, entry.is_default]),
    [["m-1", "offline", true], ["m-2", "online", false]]);
  // Terminal tools stay: they work on the machine that is online. Web views are on the default machine.
  assert.deepEqual(defaultDown.tools, { terminal: "available", web_view: "unavailable", ask_user_questions: "available" });
  assert.ok(toolNames(defaultDown).includes("terminal_open"));
  assert.ok(!toolNames(defaultDown).includes("web_view_open"));
  assert.match(buildAgentEnvironmentInstruction(defaultDown) ?? "", /default machine is currently offline.*m-1 \(test, offline, default\); m-2 \(test, online\).*terminal_open/);
  const otherDown = buildAgentEnvironmentSnapshot({ budId: "bud-1", machines: [machine("m-1", false, false), machine("m-2", true, true)] });
  assert.deepEqual([otherDown.mode, otherDown.machine_id, otherDown.machine_status, otherDown.reason], ["normal", "m-2", "online", null]);
  assert.equal(otherDown.machines.length, 2);
  // Several machines, default online: the model is told what they are. One machine: nothing is added.
  assert.match(buildAgentEnvironmentInstruction(otherDown) ?? "", /can use several machines: m-1 \(test, offline\); m-2 \(test, online, default\)/);
  assert.deepEqual(otherDown.tools, { terminal: "available", web_view: "available", ask_user_questions: "available" });
});

test("invokeModel carries provider diagnostics from message_done", async (t) => {
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register(
    createProvider("openai", ["gpt-5.6-sol"], undefined, [
      { type: "message_start", id: "resp_test" },
      {
        type: "message_done",
        stop_reason: "end_turn",
        providerData: {
          provider: "openai",
          payload: {
            id: "resp_raw",
            output: [],
          },
        },
      },
    ]),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });

  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  const { response } = await runner.invokeModel(
    "thread_test",
    "turn_test",
    [{ role: "user", content: "hello" }],
    "gpt-5.6-sol",
    runner.resolveModelReasoning("gpt-5.6-sol"),
  );

  assert.equal(response.providerData?.provider, "openai");
  assert.deepEqual(response.providerData?.payload, {
    id: "resp_raw",
    output: [],
  });
});

test("invokeModel emits and returns visible reasoning segments", async (t) => {
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register(
    createProvider("openai", ["gpt-5.6-sol"], undefined, [
      { type: "message_start", id: "resp_reasoning" },
      { type: "reasoning_start", index: 0 },
      { type: "reasoning_delta", index: 0, delta: "Check terminal state." },
      {
        type: "reasoning_done",
        index: 0,
        block: {
          type: "reasoning",
          text: "Check terminal state.",
          providerData: {
            provider: "openai",
            payload: { type: "reasoning", id: "rs_1" },
          },
        },
      },
      { type: "content_start", index: 1, content_type: "text", assistantPhase: "final_answer" },
      { type: "text_delta", index: 1, delta: "Done.", assistantPhase: "final_answer" },
      { type: "content_done", index: 1 },
      { type: "message_done", stop_reason: "end_turn" },
    ]),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });

  const runtime = createRuntime();
  const runner = new AgentModelRunner(
    runtime as never,
    createLogger() as never,
    false,
    false,
  );

  const result = await runner.invokeModel(
    "thread_test",
    "turn_test",
    [{ role: "user", content: "hello" }],
    "gpt-5.6-sol",
    runner.resolveModelReasoning("gpt-5.6-sol"),
    undefined,
    undefined,
    undefined,
    { llmCallId: "llm-call-1" },
  );

  assert.equal(runtime.events.some(event => event.event === "agent.message_done"), false);
  runner.completeAssistantDraft("thread_test", "turn_test", result, "final");
  assert.equal(result.reasoningSegments.length, 1);
  assert.equal(result.reasoningSegments[0]?.text, "Check terminal state.");
  assert.equal(result.reasoningSegments[0]?.llmCallId, "llm-call-1");
  assert.equal(result.reasoningSegments[0]?.provider, "openai");
  assert.deepEqual(
    runtime.events.map((event) => event.event),
    [
      "agent.reasoning_start",
      "agent.reasoning_delta",
      "agent.message_start",
      "agent.message_delta",
      "agent.message_done",
    ],
  );
  assert.equal(runtime.events[0]?.data.llm_call_id, "llm-call-1");
  assert.equal(runtime.events[1]?.data.delta, "Check terminal state.");
  assert.equal(runtime.draftReasoning.at(-1)?.draft.text, "Check terminal state.");
  const messageStart = runtime.events.find((event) => event.event === "agent.message_start");
  const messageDone = runtime.events.find((event) => event.event === "agent.message_done");
  assert.equal(typeof messageStart?.data.started_at, "string");
  assert.equal(messageDone?.data.started_at, messageStart?.data.started_at);
  assert.equal(typeof messageDone?.data.finished_at, "string");
  assert.equal(typeof messageDone?.data.duration_ms, "number");
  assert.equal(messageDone?.data.duration_source, "service_wall_clock");
  assert.equal(messageDone?.data.segment_kind, "final");
  assert.ok(result.assistantTiming);
  assert.equal(result.assistantTiming.startedAt.toISOString(), messageStart?.data.started_at);
  assert.equal(result.assistantTiming.durationMs, messageDone?.data.duration_ms);
});

test("invokeModel captures model context drift prompt and response when recorder is provided", async (t) => {
  const promptCaptures: ModelContextDriftPromptCaptureArgs[] = [];
  const responseCaptures: ModelContextDriftResponseCaptureArgs[] = [];
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register(
    createProvider("openai", ["gpt-5.6-sol"], undefined, [
      { type: "message_start", id: "resp_context_drift" },
      { type: "content_start", index: 0, content_type: "text", assistantPhase: "final_answer" },
      { type: "text_delta", index: 0, delta: "done", assistantPhase: "final_answer" },
      { type: "content_done", index: 0 },
      { type: "message_done", stop_reason: "end_turn" },
    ], (messages, tools, config) => ({
      model: config.model,
      messageCount: messages.length,
      toolCount: tools.length,
    })),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });

  const recorder: ModelContextDriftRecorderLike = {
    capturePrompt(args) {
      promptCaptures.push(args);
      return 42;
    },
    captureResponse(args) {
      responseCaptures.push(args);
    },
  };
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
    "low",
    recorder,
  );

  const modelReasoning = runner.resolveModelReasoning("gpt-5.6-sol");
  const { response } = await runner.invokeModel(
    "thread_test",
    "turn_test",
    [{ role: "user", content: "hello" }],
    "gpt-5.6-sol",
    modelReasoning,
  );

  assert.equal(promptCaptures.length, 1);
  assert.equal(promptCaptures[0]?.threadId, "thread_test");
  assert.equal(promptCaptures[0]?.turnId, "turn_test");
  assert.equal(promptCaptures[0]?.provider, "openai");
  assert.equal(promptCaptures[0]?.productModel, "gpt-5.6-sol");
  assert.equal(promptCaptures[0]?.providerModel, "gpt-5.6-sol");
  assert.equal(promptCaptures[0]?.reasoningEffort, modelReasoning.reasoningLevel);
  assert.equal(promptCaptures[0]?.messages.length, 1);
  assert.ok(promptCaptures[0]?.tools.some((tool) => tool.name === "terminal_observe"));
  assert.equal(promptCaptures[0]?.modelConfig.model, "gpt-5.6-sol");
  assert.deepEqual(promptCaptures[0]?.providerRenderedRequest, {
    model: "gpt-5.6-sol",
    messageCount: 1,
    toolCount: promptCaptures[0]?.tools.length,
  });

  assert.equal(responseCaptures.length, 1);
  assert.equal(responseCaptures[0]?.sequence, 42);
  assert.equal(responseCaptures[0]?.threadId, "thread_test");
  assert.equal(responseCaptures[0]?.turnId, "turn_test");
  assert.equal(responseCaptures[0]?.response, response);
});

test("OpenAI debug logging emits structured LLM response payload", () => {
  const logs: Array<{ meta: Record<string, unknown>; message: string }> = [];
  const logger = {
    info(meta: Record<string, unknown>, message: string) {
      logs.push({ meta, message });
    },
    warn() {
      // noop
    },
    error() {
      // noop
    },
  };
  const runner = new AgentModelRunner(
    createRuntime() as never,
    logger as never,
    false,
    true,
  );
  const canonicalResponse = {
    id: "resp_debug",
    content: [{ type: "text" as const, text: "hello\nworld" }],
    stopReason: "end_turn" as const,
    usage: {
      input_tokens: 1,
      output_tokens: 2,
    },
  };

  const debugCanonicalResponse = Reflect.get(runner, "debugCanonicalResponse").bind(runner) as (
    response: typeof canonicalResponse,
  ) => void;
  debugCanonicalResponse(canonicalResponse);

  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.message, "LLM response payload");
  assert.equal(logs[0]?.meta.component, "agent");
  assert.equal(typeof logs[0]?.meta.llm_response, "object");
  assert.deepEqual(logs[0]?.meta.llm_response, canonicalResponse);
});

test("invokeModel keeps text blocks around multiple tool calls", async (t) => {
  const previousOpenAI = providerRegistry.getProvider("openai");
  const previousAnthropic = providerRegistry.getProvider("anthropic");

  providerRegistry.unregister("openai");
  providerRegistry.unregister("anthropic");
  providerRegistry.register(
    createProvider("openai", ["gpt-5.6-sol"], undefined, [
      { type: "message_start", id: "resp_interleaved" },
      { type: "content_start", index: 0, content_type: "text", assistantPhase: "commentary" },
      { type: "text_delta", index: 0, delta: "before tool", assistantPhase: "commentary" },
      { type: "content_done", index: 0 },
      {
        type: "tool_use_done",
        index: 1,
        id: "call_observe",
        name: "terminal_observe",
        input: { view: "screen" },
      },
      { type: "content_start", index: 2, content_type: "text", assistantPhase: "commentary" },
      { type: "text_delta", index: 2, delta: "between tools", assistantPhase: "commentary" },
      { type: "content_done", index: 2 },
      {
        type: "tool_use_done",
        index: 3,
        id: "call_send",
        name: "terminal_send",
        input: { command: "pwd" },
      },
      { type: "message_done", stop_reason: "tool_use" },
    ]),
  );

  t.after(() => {
    providerRegistry.unregister("openai");
    if (previousOpenAI) {
      providerRegistry.register(previousOpenAI);
    }
    if (previousAnthropic) {
      providerRegistry.register(previousAnthropic);
    }
  });

  const runtime = createRuntime();
  const runner = new AgentModelRunner(
    runtime as never,
    createLogger() as never,
    false,
    false,
  );

  const { response, assistantClientId, provider, providerModel } = await runner.invokeModel(
    "thread_test",
    "turn_test",
    [{ role: "user", content: "hello" }],
    "gpt-5.6-sol",
    runner.resolveModelReasoning("gpt-5.6-sol"),
  );

  assert.equal(provider, "openai");
  assert.equal(providerModel, "gpt-5.6-sol");
  assert.ok(assistantClientId);
  assert.deepEqual(response.content, [
    { type: "text", text: "before tool", assistantPhase: "commentary" },
    {
      type: "tool_use",
      id: "call_observe",
      name: "terminal_observe",
      input: { view: "screen" },
    },
    { type: "text", text: "between tools", assistantPhase: "commentary" },
    {
      type: "tool_use",
      id: "call_send",
      name: "terminal_send",
      input: { command: "pwd" },
    },
  ]);
  assert.deepEqual(
    runner.extractToolCalls(response).map((directive) => directive.callId),
    ["call_observe", "call_send"],
  );
});

test("extractToolCall normalizes legacy keys arrays to canonical semantic key strings", () => {
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  const directive = runner.extractToolCall({
    id: "resp_legacy_key",
    content: [],
    stopReason: "tool_use",
    toolCalls: [
      {
        id: "call_send_legacy",
        name: "terminal_send",
        input: {
          keys: ["C-c"],
        },
      },
    ],
  });

  assert.deepEqual(directive, {
    type: "tool_call",
    tool: "terminal.send",
    text: undefined,
    key: "ctrl+c",
    callId: "call_send_legacy",
  });
});

test("extractToolCall parses terminal_send text and tolerates the legacy raw_text field", () => {
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  assert.deepEqual(
    runner.extractToolCall({
      id: "resp_send_text",
      content: [],
      stopReason: "tool_use",
      toolCalls: [
        { id: "call_send_1", name: "terminal_send", input: { text: "git status" } },
      ],
    }),
    {
      type: "tool_call",
      tool: "terminal.send",
      text: "git status",
      key: undefined,
      callId: "call_send_1",
    },
  );

  assert.deepEqual(
    runner.extractToolCall({
      id: "resp_send_legacy_text",
      content: [],
      stopReason: "tool_use",
      toolCalls: [
        { id: "call_send_2", name: "terminal_send", input: { raw_text: "y", submit: false } },
      ],
    }),
    {
      type: "tool_call",
      tool: "terminal.send",
      text: "y",
      submit: false,
      key: undefined,
      callId: "call_send_2",
    },
  );

  // terminal_run is retired: unknown tool names produce no directive.
  assert.equal(
    runner.extractToolCall({
      id: "resp_run_retired",
      content: [],
      stopReason: "tool_use",
      toolCalls: [{ id: "call_run_1", name: "terminal_run", input: { command: "git status" } }],
    }),
    null,
  );
});

test("extractToolCalls parses web view tool directives", () => {
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  const directives = runner.extractToolCalls({
    id: "resp_web_view_tools",
    content: [],
    stopReason: "tool_use",
    toolCalls: [
      {
        id: "call_web_open",
        name: "web_view_open",
        input: {
          target_host: "localhost",
          target_port: 3000,
          path: "/dashboard",
          title: "Dashboard",
        },
      },
      {
        id: "call_web_close",
        name: "web_view_close",
        input: {
          proxied_site_id: "site_test",
          disable: true,
        },
      },
      {
        id: "call_web_list",
        name: "web_view_list",
        input: {},
      },
    ],
  });

  assert.deepEqual(directives, [
    {
      type: "tool_call",
      tool: "web_view.open",
      targetHost: "localhost",
      targetPort: 3000,
      path: "/dashboard",
      title: "Dashboard",
      callId: "call_web_open",
    },
    {
      type: "tool_call",
      tool: "web_view.close",
      proxiedSiteId: "site_test",
      disable: true,
      callId: "call_web_close",
    },
    {
      type: "tool_call",
      tool: "web_view.list",
      callId: "call_web_list",
    },
  ]);
});

test("extractToolCalls parses ask_user_questions directives", () => {
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  const directives = runner.extractToolCalls({
    id: "resp_question_tools",
    content: [],
    stopReason: "tool_use",
    toolCalls: [
      {
        id: "call_questions",
        name: "ask_user_questions",
        input: {
          title: "Deploy",
          questions: [
            {
              question_id: "env",
              kind: "single_choice",
              label: "Environment?",
              choices: [
                { choice_id: "staging", label: "Staging" },
                { choice_id: "production", label: "Production" },
              ],
            },
          ],
        },
      },
    ],
  });

  assert.equal(directives.length, 1);
  assert.equal(directives[0]?.tool, "ask_user_questions");
  assert.equal(directives[0]?.callId, "call_questions");
  if (directives[0]?.tool === "ask_user_questions") {
    assert.equal(directives[0].request.schema, "ask_user_questions_request_v1");
    assert.equal(directives[0].request.questions[0]?.skippable, true);
  }
});

test("extractToolCalls rejects malformed ask_user_questions directives before client exposure", () => {
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  assert.throws(
    () =>
      runner.extractToolCalls({
        id: "resp_question_tools_invalid",
        content: [],
        stopReason: "tool_use",
        toolCalls: [
          {
            id: "call_questions",
            name: "ask_user_questions",
            input: {
              questions: [
                {
                  question_id: "env",
                  kind: "single_choice",
                  label: "Environment?",
                },
              ],
            },
          },
        ],
      }),
    /single_choice questions require at least one choice/,
  );
});

test("parseFinalResponse includes bounded model response diagnostics on empty output", () => {
  const runner = new AgentModelRunner(
    createRuntime() as never,
    createLogger() as never,
    false,
    false,
  );

  const providerPayload = {
    id: "resp_raw",
    status: "completed",
    output: [
      {
        type: "reasoning",
        id: "rs_1",
        summary: [],
      },
    ],
  };

  assert.throws(
    () =>
      runner.parseFinalResponse({
        id: "resp_test",
        content: [
          {
            type: "reasoning",
            text: "",
            providerData: {
              provider: "openai",
              payload: {
                type: "reasoning",
                id: "rs_1",
                summary: [],
              },
            },
          },
        ],
        stopReason: "end_turn",
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          reasoning_tokens: 2,
        },
        toolCalls: [],
        providerData: {
          provider: "openai",
          payload: providerPayload,
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentModelResponseError);
      assert.equal(err.code, "MODEL_EMPTY_RESPONSE");
      assert.match(err.message, /model returned no text or tool call/);
      assert.match(err.message, /resp_raw/);
      assert.equal(err.modelResponse.id, "resp_test");
      assert.equal(err.modelResponse.stopReason, "end_turn");

      const providerData = err.modelResponse.providerData as {
        provider: string;
        payload: { id: string; status: string };
      };
      assert.equal(providerData.provider, "openai");
      assert.equal(providerData.payload.id, "resp_raw");
      assert.equal(providerData.payload.status, "completed");

      return true;
    },
  );
});
