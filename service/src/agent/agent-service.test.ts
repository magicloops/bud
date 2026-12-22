import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { db } from "../db/client.js";
import { ProviderContextWindowError } from "../llm/provider.js";
import { AgentService } from "./agent-service.js";
import {
  buildAgentEnvironmentSnapshot,
  type AgentEnvironmentSnapshot,
} from "./environment.js";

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

function mockCurrentContextCheckpointBoundary() {
  let selectCall = 0;
  mock.method(db, "select", () => ({
    from() {
      return {
        where() {
          return {
            orderBy() {
              return {
                limit() {
                  selectCall += 1;
                  if (selectCall % 2 === 1) {
                    return Promise.resolve([
                      {
                        messageId: "message-boundary-1",
                        createdAt: new Date("2026-05-01T00:00:00.000Z"),
                      },
                    ]);
                  }
                  return Promise.resolve([
                    {
                      llmCallId: "llm-boundary-1",
                      createdAt: new Date("2026-05-01T00:00:01.000Z"),
                    },
                  ]);
                },
              };
            },
          };
        },
      };
    },
  }) as never);
}

type CompactConversationIfNeeded = (args: {
  threadId: string;
  machineId: string | null;
  turnId: string;
  sessionId: string | null;
  model: string;
  modelReasoning: {
    providerModel: string;
    reasoningLevel: string;
    reasoning?: unknown;
  };
  providerName: "openai";
  phase: "pre_turn" | "mid_turn";
  reason: "context_limit" | "context_error_retry";
  conversation: Array<{ role: "user"; content: string }>;
  tools: unknown[];
  ownerUserId?: string | null;
  controller: AbortController;
  force?: boolean;
  compactedBoundaryKeys?: Set<string>;
}) => Promise<unknown>;

function buildNormalEnvironment(): AgentEnvironmentSnapshot {
  return buildAgentEnvironmentSnapshot({
    budId: "bud-1",
    machines: [{ machineId: "machine-1", name: "Fixture", os: "test", online: true, isDefault: true,
      lastSeenAt: new Date("2026-05-01T00:00:00.000Z") }],
  });
}

function stubNormalEnvironment(service: AgentService): AgentEnvironmentSnapshot {
  const environment = buildNormalEnvironment();
  Reflect.set(service, "getEnvironmentForThread", async () => environment);
  return environment;
}

function buildCompactionArgs() {
  return {
    threadId: "017dbb12-3865-44fc-8228-17bc55af2cd5",
    machineId: "machine-1",
    turnId: "01KQG8FX9YZAR32E4RGWVVA67G",
    sessionId: "sess_test",
    model: "gpt-6-astra",
    modelReasoning: {
      providerModel: "gpt-6-astra",
      reasoningLevel: "low",
    },
    providerName: "openai" as const,
    phase: "pre_turn" as const,
    reason: "context_limit" as const,
    conversation: [{ role: "user" as const, content: "Please continue." }],
    tools: [],
    ownerUserId: "user-1",
    controller: new AbortController(),
    force: true,
    compactedBoundaryKeys: new Set<string>(),
  };
}

test("cancelThread aborts the active turn, rejects waits, and cancels pending question rows", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const terminalCalls: Array<{ threadId: string; errorMessage: string }> = [];
  const service = new AgentService(
    {
      async rejectPendingRequestsForThread(threadId: string, errorMessage: string) {
        terminalCalls.push({ threadId, errorMessage });
      },
    } as never,
    {} as never,
    createLogger() as never,
    false,
    false,
  );

  const controller = new AbortController();
  const cancellations = Reflect.get(service, "cancellations") as Map<string, AbortController>;
  cancellations.set("thread-1", controller);

  const updateCapture: { values: Record<string, unknown> | null } = { values: null };
  mock.method(db, "update", () => ({
    set(values: Record<string, unknown>) {
      updateCapture.values = values;
      return {
        where() {
          return Promise.resolve(undefined);
        },
      };
    },
  }) as never);

  await service.cancelThread("thread-1");

  assert.equal(controller.signal.aborted, true);
  assert.equal(service.isThreadActive("thread-1"), false);
  const capturedUpdate = updateCapture.values;
  assert.ok(capturedUpdate);
  assert.equal(capturedUpdate.status, "canceled");
  assert.ok(capturedUpdate.updatedAt instanceof Date);
  assert.deepEqual(terminalCalls, [
    {
      threadId: "thread-1",
      errorMessage: "agent_canceled",
    },
  ]);
});

test("automatic compaction emits start and done runtime events without checkpoint internals", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mockCurrentContextCheckpointBoundary();

  const runtimeEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  const thinkingCursors: string[] = [];
  const runtime = {
    emit(_threadId: string, event: { event: string; data: Record<string, unknown> }) {
      runtimeEvents.push(event);
      return `cursor-${runtimeEvents.length}`;
    },
    setContextBudget() {
      // noop
    },
    markThinking(_threadId: string, cursor?: string) {
      if (cursor) {
        thinkingCursors.push(cursor);
      }
    },
  };
  const service = new AgentService(
    {} as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );

  Reflect.set(service, "contextCompactor", {
    async compact() {
      assert.equal(runtimeEvents[0]?.event, "agent.compaction_start");
      return {
        checkpoint: { checkpointId: "checkpoint-1" },
        replacementHistory: [{ role: "user", content: "secret summary" }],
        estimatedTokensAfter: 42,
      };
    },
  });
  Reflect.set(service, "conversationLoader", {
    async loadWithDiagnostics() {
      return {
        messages: [],
        reconstruction: {
          mode: "canonical_only",
        },
      };
    },
  });

  const compactConversationIfNeeded = Reflect.get(
    service,
    "compactConversationIfNeeded",
  ) as CompactConversationIfNeeded;
  await compactConversationIfNeeded.call(service, buildCompactionArgs());

  assert.deepEqual(runtimeEvents.map((event) => event.event), [
    "agent.compaction_start",
    "agent.compaction_done",
  ]);
  assert.deepEqual(thinkingCursors, ["cursor-1", "cursor-2"]);
  assert.equal(runtimeEvents[0]?.data.turn_id, "01KQG8FX9YZAR32E4RGWVVA67G");
  assert.equal(runtimeEvents[0]?.data.trigger, "auto");
  assert.equal(runtimeEvents[0]?.data.reason, "context_limit");
  assert.equal(runtimeEvents[0]?.data.phase, "pre_turn");
  assert.equal("checkpoint_id" in runtimeEvents[0]!.data, false);
  assert.equal("summary" in runtimeEvents[1]!.data, false);
  assert.equal("replacementHistory" in runtimeEvents[1]!.data, false);
  assert.equal(runtimeEvents[1]?.data.checkpoint_id, "checkpoint-1");
  assert.equal(runtimeEvents[1]?.data.tokens_after, 42);
  assert.equal(
    (runtimeEvents[1]?.data.context_budget as Record<string, unknown> | undefined)?.source,
    "compaction_event",
  );
});

test("automatic compaction skip stores the active budget decision used by the trigger", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const contextBudgets: Array<Record<string, unknown>> = [];
  const runtime = {
    emit() {
      throw new Error("compaction should not emit when below threshold");
    },
    setContextBudget(_threadId: string, snapshot: Record<string, unknown>) {
      contextBudgets.push(snapshot);
    },
    markThinking() {
      // noop
    },
  };
  const service = new AgentService(
    {} as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );

  const compactConversationIfNeeded = Reflect.get(
    service,
    "compactConversationIfNeeded",
  ) as CompactConversationIfNeeded;
  const result = await compactConversationIfNeeded.call(service, {
    ...buildCompactionArgs(),
    force: false,
  });

  assert.equal(result, null);
  assert.equal(contextBudgets.length, 1);
  assert.equal(contextBudgets[0]?.status, "available");
  assert.equal(contextBudgets[0]?.source, "active_agent_decision");
  assert.equal(contextBudgets[0]?.basis, "model_agnostic_estimate");
  assert.equal(contextBudgets[0]?.phase, "pre_turn");
  assert.equal(contextBudgets[0]?.reason, "context_limit");
  assert.equal(contextBudgets[0]?.turn_id, "01KQG8FX9YZAR32E4RGWVVA67G");
});

test("automatic compaction emits sanitized failure events", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mockCurrentContextCheckpointBoundary();

  let failedCheckpointRecorded = false;
  const runtimeEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  const runtime = {
    emit(_threadId: string, event: { event: string; data: Record<string, unknown> }) {
      if (event.event === "agent.compaction_failed") {
        assert.equal(failedCheckpointRecorded, true);
      }
      runtimeEvents.push(event);
      return `cursor-${runtimeEvents.length}`;
    },
    setContextBudget() {
      // noop
    },
    markThinking() {
      // noop
    },
  };
  const service = new AgentService(
    {} as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );

  Reflect.set(service, "contextCompactor", {
    async compact() {
      failedCheckpointRecorded = true;
      throw new Error("raw provider failure with summary text");
    },
  });

  const compactConversationIfNeeded = Reflect.get(
    service,
    "compactConversationIfNeeded",
  ) as CompactConversationIfNeeded;
  await assert.rejects(
    compactConversationIfNeeded.call(service, buildCompactionArgs()),
    /raw provider failure/,
  );

  assert.deepEqual(runtimeEvents.map((event) => event.event), [
    "agent.compaction_start",
    "agent.compaction_failed",
  ]);
  const failed = runtimeEvents[1]!.data;
  assert.equal(failed.error_code, "context_compaction_failed");
  assert.equal(failed.retryable, false);
  assert.equal("error" in failed, false);
  assert.equal("message" in failed, false);
  assert.equal("summary" in failed, false);
  assert.equal("replacement_history" in failed, false);
});

test("a forced compaction retry refreshes grants, runtime instructions and provider tools", async () => {
  const service = new AgentService({} as never, {
    emit() {}, markThinking() {}, setEnvironment() {}, finishTurn() {}, setLastError() {},
  } as never, createLogger() as never, false, false);
  const environment = stubNormalEnvironment(service);
  const args = buildCompactionArgs();
  const loadedConversation = { messages: args.conversation, reconstruction: { mode: "canonical_only" } };
  Reflect.set(service, "conversationLoader", { async loadWithDiagnostics() { return loadedConversation; } });
  Reflect.set(service, "compactConversationIfNeeded", async ({ force }: { force?: boolean }) => {
    if (!force) return null;
    service.getEnvironmentForThread = async () => buildAgentEnvironmentSnapshot({ budId: "bud-1", machines: [] });
    return { loadedConversation };
  });
  const attempts: { messages: unknown; names: string[] }[] = [];
  Reflect.set(service, "modelRunner", {
    resolveProviderName() { return "openai"; },
    async invokeModel(...params: unknown[]) {
      attempts.push({ messages: params[2], names: (params[6] as { name: string }[]).map(tool => tool.name) });
      if (attempts.length === 1) throw new ProviderContextWindowError({
        provider: "openai", model: args.model, message: "fixture overflow",
      });
      throw new Error("retry captured");
    },
  });
  await assert.rejects(Reflect.get(service, "runAgentFlow").call(service, {
    ...args, environment, modelSelection: { model: args.model, reasoningEffort: "low", source: "service_default" },
  }), /retry captured/);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].names.includes("terminal_send"));
  assert.deepEqual(attempts[1].names, ["ask_user_questions"]);
  assert.match(JSON.stringify(attempts[1].messages), /no machine connected/);
});

test("agent flow stores sanitized runtime error after non-cancel provider failure", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const runtimeEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  const lastErrors: Array<Record<string, unknown>> = [];
  let finishCount = 0;
  const runtime = {
    emit(_threadId: string, event: { event: string; data: Record<string, unknown> }) {
      runtimeEvents.push(event);
      return `cursor-${runtimeEvents.length}`;
    },
    setLastError(_threadId: string, error: Record<string, unknown>, cursor?: string) {
      lastErrors.push({ ...error, cursor });
    },
    markThinking() {
      // noop
    },
    setEnvironment() {
      // noop
    },
    finishTurn() {
      finishCount += 1;
    },
  };
  const service = new AgentService(
    {} as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );
  const environment = stubNormalEnvironment(service);

  Reflect.set(service, "conversationLoader", {
    async loadWithDiagnostics() {
      return {
        messages: [{ role: "user", content: "continue" }],
        reconstruction: {
          mode: "canonical_only",
        },
      };
    },
  });
  Reflect.set(service, "compactConversationIfNeeded", async () => null);
  Reflect.set(service, "modelRunner", {
    resolveProviderName() {
      return "openai";
    },
    async invokeModel() {
      throw {
        code: "DATA_PLANE_STREAM_LIMIT_EXCEEDED",
        message: "Machine already has 1 active local_llm_http stream(s)",
        retryable: true,
      };
    },
  });

  const runAgentFlow = Reflect.get(service, "runAgentFlow") as (args: {
    threadId: string;
    turnId: string;
    sessionId: string | null;
    model: string;
    modelReasoning: {
      providerModel: string;
      reasoningLevel: string;
    };
    modelSelection: {
      model: string;
      reasoningEffort: string;
      source: string;
    };
    environment: AgentEnvironmentSnapshot;
    ownerUserId?: string | null;
    controller: AbortController;
  }) => Promise<void>;

  await assert.rejects(
    runAgentFlow.call(service, {
      threadId: "017dbb12-3865-44fc-8228-17bc55af2cd5",
      turnId: "01KQG8FX9YZAR32E4RGWVVA67G",
      sessionId: "sess_test",
      model: "gpt-6-astra",
      modelReasoning: {
        providerModel: "gpt-6-astra",
        reasoningLevel: "low",
      },
      modelSelection: {
        model: "gpt-6-astra",
        reasoningEffort: "low",
        source: "service_default",
      },
      environment,
      ownerUserId: "user-1",
      controller: new AbortController(),
    }),
    (error) => {
      return (
        Boolean(error) &&
        typeof error === "object" &&
        (error as Record<string, unknown>).code === "DATA_PLANE_STREAM_LIMIT_EXCEEDED"
      );
    },
  );

  assert.equal(finishCount, 1);
  assert.equal(runtimeEvents.length, 1);
  assert.equal(runtimeEvents[0]?.event, "final");
  assert.equal(runtimeEvents[0]?.data.status, "failed");
  assert.equal(runtimeEvents[0]?.data.error_code, "DATA_PLANE_STREAM_LIMIT_EXCEEDED");
  assert.equal(runtimeEvents[0]?.data.retryable, true);
  assert.match(String(runtimeEvents[0]?.data.error), /local model is already busy/);
  assert.doesNotMatch(String(runtimeEvents[0]?.data.error), /local_llm_http/);
  assert.equal(lastErrors.length, 1);
  assert.equal(lastErrors[0]?.turn_id, "01KQG8FX9YZAR32E4RGWVVA67G");
  assert.equal(lastErrors[0]?.code, "DATA_PLANE_STREAM_LIMIT_EXCEEDED");
  assert.equal(lastErrors[0]?.cursor, "cursor-1");
});

test("agent flow treats provider failures after user cancel as canceled", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const runtimeEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  let finishCount = 0;
  let lastErrorCount = 0;
  const runtime = {
    emit(_threadId: string, event: { event: string; data: Record<string, unknown> }) {
      runtimeEvents.push(event);
      return `cursor-${runtimeEvents.length}`;
    },
    setLastError() {
      lastErrorCount += 1;
    },
    markThinking() {
      // noop
    },
    setEnvironment() {
      // noop
    },
    finishTurn() {
      finishCount += 1;
    },
  };
  const service = new AgentService(
    {} as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );
  const environment = stubNormalEnvironment(service);

  mock.method(db, "update", () => ({
    set() {
      return {
        where() {
          return Promise.resolve(undefined);
        },
      };
    },
  }) as never);

  Reflect.set(service, "conversationLoader", {
    async loadWithDiagnostics() {
      return {
        messages: [{ role: "user", content: "continue" }],
        reconstruction: {
          mode: "canonical_only",
        },
      };
    },
  });
  Reflect.set(service, "compactConversationIfNeeded", async () => null);
  const testController = new AbortController();
  Reflect.set(service, "modelRunner", {
    resolveProviderName() {
      return "openai";
    },
    async invokeModel(
      _threadId: string,
      _turnId: string,
      _messages: unknown[],
      _model: string,
      _modelReasoning: unknown,
      signal?: AbortSignal,
    ) {
      assert.equal(signal?.aborted, false);
      testController.abort();
      throw {
        code: "MODEL_NO_RESPONSE",
        message: "model stream ended without a response",
        retryable: true,
      };
    },
  });

  const runAgentFlow = Reflect.get(service, "runAgentFlow") as (args: {
    threadId: string;
    turnId: string;
    sessionId: string | null;
    model: string;
    modelReasoning: {
      providerModel: string;
      reasoningLevel: string;
    };
    modelSelection: {
      model: string;
      reasoningEffort: string;
      source: string;
    };
    environment: AgentEnvironmentSnapshot;
    ownerUserId?: string | null;
    controller: AbortController;
  }) => Promise<void>;

  await runAgentFlow.call(service, {
    threadId: "017dbb12-3865-44fc-8228-17bc55af2cd5",
    turnId: "01KQG8FX9YZAR32E4RGWVVA67G",
    sessionId: "sess_test",
    model: "gpt-6-astra",
    modelReasoning: {
      providerModel: "gpt-6-astra",
      reasoningLevel: "low",
    },
    modelSelection: {
      model: "gpt-6-astra",
      reasoningEffort: "low",
      source: "service_default",
    },
    environment,
    ownerUserId: "user-1",
    controller: testController,
  });

  assert.equal(finishCount, 1);
  assert.equal(lastErrorCount, 0);
  assert.equal(runtimeEvents.length, 1);
  assert.equal(runtimeEvents[0]?.event, "final");
  assert.equal(runtimeEvents[0]?.data.status, "canceled");
  assert.equal(runtimeEvents[0]?.data.turn_id, "01KQG8FX9YZAR32E4RGWVVA67G");
});

test("final no-tool response records exactly one LLM call", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const insertedValues: unknown[] = [];
  mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) =>
    callback({ insert: db.insert.bind(db) } as never)
  );
  mock.method(db, "insert", () => ({
    values(values: unknown) {
      insertedValues.push(values);
      return {};
    },
  }) as never);

  const runtimeEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  const loggerEvents: Array<{ message: string; meta: Record<string, unknown> }> = [];
  const logger = {
    info(meta: Record<string, unknown>, message: string) {
      loggerEvents.push({ meta, message });
    },
    warn() {
      // noop
    },
    error() {
      // noop
    },
  };
  const runtime = {
    markThinking() {
      // noop
    },
    setEnvironment() {
      // noop
    },
    setContextBudget() {
      // noop
    },
    finishTurn() {
      // noop
    },
    emit(_threadId: string, event: { event: string; data: Record<string, unknown> }) {
      runtimeEvents.push(event);
      return "cursor-1";
    },
  };
  const service = new AgentService(
    {} as never,
    runtime as never,
    logger as never,
    false,
    false,
  );
  const environment = stubNormalEnvironment(service);

  Reflect.set(service, "conversationLoader", {
    async loadWithDiagnostics() {
      return {
        messages: [],
        reconstruction: {
          mode: "canonical_fallback",
          targetProvider: "openai",
          degraded: true,
          degradedReasons: ["provider_switch_canonical_fallback"],
          sourceProviders: ["anthropic"],
          providerNativeCallCount: 0,
          providerNativeOutputItemCount: 0,
          canonicalFallbackMessageCount: 2,
          omittedProviderOnlyItemCount: 1,
          providerCallCounts: {
            anthropic: 1,
          },
          providerOnlyOutputItemCounts: {
            anthropic: 1,
          },
        },
      };
    },
  });
  Reflect.set(service, "modelRunner", {
    resolveProviderName() {
      return "openai";
    },
    async invokeModel() {
      return {
        assistantClientId: "assistant-client-1",
        response: {
          id: "resp-final",
          content: [{ type: "text", text: "Done." }],
          stopReason: "end_turn",
          usage: {
            input_tokens: 1,
            output_tokens: 1,
          },
        },
      };
    },
    extractToolCalls() {
      return [];
    },
    completeAssistantDraft(_threadId: string, _turnId: string, _result: unknown, kind: string) {
      assert.ok(kind === "final" || kind === "intermediate");
    },
    parseFinalResponse() {
      return {
        message: "Done.",
        status: "succeeded",
      };
    },
  });
  Reflect.set(service, "transcriptWriter", {
    async recordFinalAssistant() {
      return {
        message_id: "message-final-1",
        client_id: "assistant-client-1",
        role: "assistant",
        display_role: "Bud Agent",
        content: "Done.",
        metadata: {},
        created_at: "2026-04-30T22:35:41.721Z",
      };
    },
  });

  const runAgentFlow = Reflect.get(service, "runAgentFlow") as (args: {
    threadId: string;
    turnId: string;
    sessionId: string | null;
    model: string;
    modelReasoning: {
      providerModel: string;
      reasoningLevel: string;
    };
    modelSelection: {
      model: string;
      reasoningEffort: string;
      source: string;
    };
    environment: AgentEnvironmentSnapshot;
    ownerUserId?: string | null;
    controller: AbortController;
  }) => Promise<void>;

  await runAgentFlow.call(service, {
    threadId: "017dbb12-3865-44fc-8228-17bc55af2cd5",
    turnId: "01KQG8FX9YZAR32E4RGWVVA67G",
    sessionId: "sess_test",
    model: "gpt-6-astra",
    modelReasoning: {
      providerModel: "gpt-6-astra",
      reasoningLevel: "low",
    },
    modelSelection: {
      model: "gpt-6-astra",
      reasoningEffort: "low",
      source: "service_default",
    },
    environment,
    ownerUserId: "user-1",
    controller: new AbortController(),
  });

  const llmCallRows = insertedValues.filter(
    (value): value is Record<string, unknown> =>
      Boolean(value) &&
      !Array.isArray(value) &&
      typeof value === "object" &&
      (value as Record<string, unknown>).provider === "openai",
  );
  assert.equal(llmCallRows.length, 1);
  assert.equal(llmCallRows[0]?.providerResponseId, "resp-final");
  const metadata = llmCallRows[0]?.cacheMetadata as Record<string, unknown>;
  const baseline = metadata.context_baseline as Record<string, unknown>;
  assert.equal(baseline.version, 1);
  assert.equal(baseline.message_count, 0);
  assert.match(String(baseline.prefix_hash), /^[a-f0-9]{64}$/);
  const { context_baseline: _baseline, ...otherMetadata } = metadata;
  assert.deepEqual(otherMetadata, {
    reconstruction_mode: "canonical_fallback",
    reconstruction_degraded: true,
    reconstruction_target_provider: "openai",
    reconstruction_source_providers: ["anthropic"],
    reconstruction_provider_native_call_count: 0,
    reconstruction_provider_native_output_item_count: 0,
    reconstruction_canonical_fallback_message_count: 2,
    reconstruction_omitted_provider_only_item_count: 1,
    reconstruction_degraded_reasons: ["provider_switch_canonical_fallback"],
    reconstruction_provider_call_counts: {
      anthropic: 1,
    },
    reconstruction_provider_only_output_item_counts: {
      anthropic: 1,
    },
  });
  const outputItems = insertedValues.find(
    (value): value is Array<Record<string, unknown>> => Array.isArray(value),
  );
  assert.ok(outputItems);
  assert.deepEqual(outputItems[0]?.canonicalPayload, {
    type: "text",
    text: "Done.",
    assistantPhase: "final_answer",
  });
  assert.equal(
    loggerEvents.some((event) => event.message === "LLM conversation reconstruction degraded"),
    true,
  );
});

test("OpenAI tool-loop replay marks pre-tool assistant text as commentary", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });

  const insertedValues: unknown[] = [];
  mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) =>
    callback({ insert: db.insert.bind(db) } as never)
  );
  mock.method(db, "insert", () => ({
    values(values: unknown) {
      insertedValues.push(values);
      return {};
    },
  }) as never);

  const runtime = {
    markThinking() {
      // noop
    },
    setEnvironment() {
      // noop
    },
    setContextBudget() {
      // noop
    },
    finishTurn() {
      // noop
    },
    emit() {
      return "cursor-1";
    },
  };
  const service = new AgentService(
    {
      async getSession() {
        return null;
      },
    } as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );
  const environment = stubNormalEnvironment(service);

  Reflect.set(service, "conversationLoader", {
    async loadWithDiagnostics() {
      return {
        messages: [{ role: "user", content: "Inspect first" }],
        reconstruction: {
          mode: "canonical_only",
          targetProvider: "openai",
          degraded: false,
          degradedReasons: [],
          sourceProviders: [],
          providerNativeCallCount: 0,
          providerNativeOutputItemCount: 0,
          canonicalFallbackMessageCount: 0,
          omittedProviderOnlyItemCount: 0,
          providerCallCounts: {},
          providerOnlyOutputItemCounts: {},
        },
      };
    },
  });

  let invokeCount = 0;
  let secondInvokeMessages: unknown[] | null = null;
  Reflect.set(service, "modelRunner", {
    resolveProviderName() {
      return "openai";
    },
    async invokeModel(_threadId: string, _turnId: string, messages: unknown[]) {
      invokeCount += 1;
      if (invokeCount === 1) {
        return {
          assistantClientId: "assistant-client-1",
          response: {
            id: "resp-tool",
            content: [
              { type: "text", text: "I will inspect first." },
              {
                type: "tool_use",
                id: "call-observe",
                name: "terminal_observe",
                input: { view: "screen" },
              },
            ],
            stopReason: "tool_use",
            toolCalls: [
              {
                id: "call-observe",
                name: "terminal_observe",
                input: { view: "screen" },
              },
            ],
          },
        };
      }
      secondInvokeMessages = messages;
      return {
        assistantClientId: "assistant-client-2",
        response: {
          id: "resp-final",
          content: [{ type: "text", text: "Done." }],
          stopReason: "end_turn",
        },
      };
    },
    extractToolCalls(response: { toolCalls?: unknown[] }) {
      return response.toolCalls?.length
        ? [
            {
              type: "tool_call",
              tool: "terminal.observe",
              callId: "call-observe",
              view: "screen",
            },
          ]
        : [];
    },
    completeAssistantDraft(_threadId: string, _turnId: string, _result: unknown, kind: string) {
      assert.ok(kind === "final" || kind === "intermediate");
    },
    parseFinalResponse() {
      return {
        message: "Done.",
        status: "succeeded",
      };
    },
  });
  Reflect.set(service, "toolExecutor", {
    async execute() {
      return {
        directive: {
          type: "tool_call",
          tool: "terminal.observe",
          callId: "call-observe",
          view: "screen",
        },
        args: { view: "screen" },
        summary: "Observed terminal screen",
        outputTruncationReason: null,
        result: {
          kind: "observation",
          output: "screen",
          view: "screen",
          mode: "shell",
          integration: "osc133",
        },
        payload: {
          tool: "terminal.observe",
          call_id: "call-observe",
          kind: "observation",
          output: "screen",
        },
      };
    },
  });
  Reflect.set(service, "transcriptWriter", {
    async recordAssistantTextSegment() {
      return { message_id: "message-intermediate-1" };
    },
    emitToolCall() {
      return {
        modelArgs: { view: "screen" },
        clientArgs: { view: "screen" },
        cursor: "cursor-tool-call",
      };
    },
    async recordToolResult() {
      return {
        payload: {
          tool: "terminal.observe",
          call_id: "call-observe",
          kind: "observation",
          output: "screen",
        },
        message: { message_id: "message-tool-1" },
        cursor: "cursor-tool-result",
      };
    },
    async recordFinalAssistant() {
      return {
        message_id: "message-final-1",
        client_id: "assistant-client-2",
        role: "assistant",
        display_role: "Bud Agent",
        content: "Done.",
        metadata: {},
        created_at: "2026-05-22T20:00:00.000Z",
      };
    },
  });

  const runAgentFlow = Reflect.get(service, "runAgentFlow") as (args: {
    threadId: string;
    turnId: string;
    sessionId: string | null;
    model: string;
    modelReasoning: {
      providerModel: string;
      reasoningLevel: string;
    };
    modelSelection: {
      model: string;
      reasoningEffort: string;
      source: string;
    };
    environment: AgentEnvironmentSnapshot;
    ownerUserId?: string | null;
    controller: AbortController;
  }) => Promise<void>;

  await runAgentFlow.call(service, {
    threadId: "017dbb12-3865-44fc-8228-17bc55af2cd5",
    turnId: "01KQG8FX9YZAR32E4RGWVVA67G",
    sessionId: "sess_test",
    model: "gpt-6-astra",
    modelReasoning: {
      providerModel: "gpt-6-astra",
      reasoningLevel: "low",
    },
    modelSelection: {
      model: "gpt-6-astra",
      reasoningEffort: "low",
      source: "service_default",
    },
    environment,
    ownerUserId: "user-1",
    controller: new AbortController(),
  });

  assert.ok(secondInvokeMessages);
  assert.deepEqual(secondInvokeMessages[1], {
    role: "assistant",
    content: [
      { type: "text", text: "I will inspect first.", assistantPhase: "commentary" },
      {
        type: "tool_use",
        id: "call-observe",
        name: "terminal_observe",
        input: { view: "screen" },
      },
    ],
  });

  const outputItemGroups = insertedValues.filter(
    (value): value is Array<Record<string, unknown>> => Array.isArray(value),
  );
  assert.deepEqual(outputItemGroups[0]?.[0]?.canonicalPayload, {
    type: "text",
    text: "I will inspect first.",
    assistantPhase: "commentary",
  });
});

test("supersedePendingTerminalWaitForFollowUp rejects the daemon wait and awaits the turn's finalization", async () => {
  const terminalCalls: Array<{ threadId: string; errorMessage: string }> = [];
  const runtime = {
    getSnapshot() {
      return { active: true, turn_id: "turn-1", phase: "waiting_for_terminal" };
    },
  };
  const service = new AgentService(
    {
      async rejectPendingRequestsForThread(threadId: string, errorMessage: string) {
        terminalCalls.push({ threadId, errorMessage });
        return 1;
      },
    } as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );

  let settled = false;
  const supersede = service
    .supersedePendingTerminalWaitForFollowUp({ threadId: "thread-1" })
    .then((result) => {
      settled = true;
      return result;
    });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(terminalCalls, [
    { threadId: "thread-1", errorMessage: "superseded_by_user_message" },
  ]);
  assert.equal(settled, false, "must wait for the old turn to finish");

  // The agent flow records the superseded tool result and finishes the turn.
  (service as unknown as { settleTerminalWaitFinalizer(threadId: string): void })
    .settleTerminalWaitFinalizer("thread-1");
  assert.deepEqual(await supersede, { superseded: 1 });
});

test("supersedePendingTerminalWaitForFollowUp is a no-op unless the turn is parked on terminal.wait", async () => {
  const terminalCalls: string[] = [];
  const runtime = {
    getSnapshot() {
      return { active: true, turn_id: "turn-1", phase: "tool_running" };
    },
  };
  const service = new AgentService(
    {
      async rejectPendingRequestsForThread(threadId: string) {
        terminalCalls.push(threadId);
        return 1;
      },
    } as never,
    runtime as never,
    createLogger() as never,
    false,
    false,
  );

  assert.deepEqual(
    await service.supersedePendingTerminalWaitForFollowUp({ threadId: "thread-1" }),
    { superseded: 0 },
  );
  assert.deepEqual(terminalCalls, []);
});

test("a step that registers a CLI thread wait runs its other calls, then ends the turn without another provider call", async (t) => {
  t.after(() => {
    mock.restoreAll();
  });
  mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) =>
    callback({ insert: db.insert.bind(db) } as never));
  mock.method(db, "insert", () => ({ values() { return {}; } }) as never);

  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  let finished = 0;
  const runtime = {
    markThinking() {}, setEnvironment() {}, setContextBudget() {},
    finishTurn() { finished += 1; },
    emit(_threadId: string, event: { event: string; data: Record<string, unknown> }) { events.push(event); return "cursor"; },
  };
  const service = new AgentService({ async getSession() { return null; } } as never, runtime as never, createLogger() as never, false, false);
  const environment = stubNormalEnvironment(service);
  Reflect.set(service, "conversationLoader", {
    async loadWithDiagnostics() {
      return { messages: [{ role: "user", content: "Research both in parallel" }], reconstruction: { mode: "canonical_only" } };
    },
  });
  const waitArgs = { text: "bud thread wait --file targets.json" };
  let invokeCount = 0;
  Reflect.set(service, "modelRunner", {
    resolveProviderName() { return "openai"; },
    async invokeModel() {
      invokeCount += 1;
      const calls = [{ id: "call-wait", name: "terminal_send", input: waitArgs }, { id: "call-list", name: "terminal_list", input: {} }];
      return { assistantClientId: null, response: { id: "resp", stopReason: "tool_use",
        content: [{ type: "text", text: "Both are running; I will report when they finish." },
          ...calls.map(call => ({ type: "tool_use", ...call }))], toolCalls: calls } };
    },
    extractToolCalls() {
      return [{ type: "tool_call", tool: "terminal.send", ...waitArgs, callId: "call-wait" },
        { type: "tool_call", tool: "terminal.list", callId: "call-list" }];
    },
    completeAssistantDraft() {},
    parseFinalResponse() { assert.fail("no final answer in this turn"); },
  });
  const executed: string[] = [];
  const run = async (_thread: string, directive: { tool: string; callId: string }) => {
    executed.push(directive.tool);
    return { directive, args: {}, summary: "Done", outputTruncationReason: null, result: { kind: "terminal", ok: true },
      payload: { tool: directive.tool, call_id: directive.callId, kind: "terminal", ok: true } };
  };
  Reflect.set(service, "toolExecutor", { execute: run, executeManage: run });
  const recorded: Array<Record<string, unknown>> = [];
  Reflect.set(service, "transcriptWriter", {
    async recordAssistantTextSegment() { return { message_id: "message-intermediate" }; },
    emitToolCall() { return { cursor: "cursor" }; },
    async recordToolResult({ execution }: { execution: { payload: Record<string, unknown> } }) {
      recorded.push(execution.payload);
      return { payload: execution.payload, message: { message_id: `message-tool-${recorded.length}` }, cursor: "cursor" };
    },
    async recordFinalAssistant() { assert.fail("no final assistant message"); },
  });

  const hooks = {
    invocation: { id: "inv-1", fence: 1, workerId: "worker" },
    async checkpoint() {}, async beforeTool() {}, async afterTool() {},
    async hasDelegatedWait() { return recorded.length === 2; },
  };
  const result = await Reflect.get(service, "runAgentFlow").call(service, {
    threadId: "017dbb12-3865-44fc-8228-17bc55af2cd5", turnId: "01KQG8FX9YZAR32E4RGWVVA67G", sessionId: "sess_test",
    model: "gpt-6-astra", modelReasoning: { providerModel: "gpt-6-astra", reasoningLevel: "low" },
    modelSelection: { model: "gpt-6-astra", reasoningEffort: "low", source: "service_default" },
    environment, ownerUserId: "user-1", controller: new AbortController(), executionHooks: hooks,
  });

  assert.deepEqual(result, { status: "succeeded", reason: "waiting_for_threads" });
  assert.equal(invokeCount, 1, "no provider call after the step that registered the wait");
  assert.deepEqual(executed, ["terminal.send", "terminal.list"]);
  assert.deepEqual(recorded.map(payload => payload.tool), executed);
  assert.deepEqual(events.filter(event => event.event === "final").map(event => event.data.reason), ["waiting_for_threads"]);
  assert.equal(finished, 1);
});
