import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { db } from "../db/client.js";
import { AgentService } from "../agent/agent-service.js";
import { AgentModelRunner } from "../agent/model-runner.js";
import { AgentConversationLoader } from "../agent/conversation-loader.js";
import { buildAgentEnvironmentSnapshot } from "../agent/environment.js";
import { resolveAgentToolsForEnvironment } from "../agent/tool-definitions.js";
import { buildToolArgs, toolNameForConversation, type IMessageToolCallDirective } from "../agent/contracts.js";
import type { AgentExecutionHooks } from "../agent/execution-lifecycle.js";
import type { CanonicalMessage, CanonicalResponse } from "../llm/index.js";
import { IMessageAgentExecutor } from "./agent-executor.js";
import { MessagingError } from "./config.js";
import type { messagingService } from "./service.js";

const logger = { info() {}, warn() {}, error() {} };
const offline = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [
  { machineId: "machine", name: "Computer", os: "darwin", online: false, isDefault: true },
] });
const hooks: AgentExecutionHooks = {
  imessageEnabled: true, invocation: { id: "invocation", workerId: "worker", fence: 7 },
  async checkpoint() {}, async beforeTool() {}, async afterTool() {},
};
const call: IMessageToolCallDirective = { type: "tool_call", tool: "imessage_send", callId: "call", args: { text: "Dinner is at Olive at 7." } };
const queued = { delivery_id: "delivery", message_id: "message", status: "pending" as const, note: "queued, not delivery confirmation" };
type Send = typeof messagingService.sendFromTool;

function fixture() {
  const calls: Parameters<Send>[0][] = [];
  const executor = new IMessageAgentExecutor({ sendFromTool: async args => { calls.push(args); return queued; } }, () => true);
  const execute = (directive = call, owner: string | null = "alice", context: AgentExecutionHooks | undefined = hooks) =>
    executor.execute("thread", "turn", directive, owner, new AbortController().signal, context);
  return { calls, executor, execute };
}

test("iMessage catalog is opt-in, works offline, and parser/replay preserve call IDs and invalid arguments", () => {
  assert.ok(!resolveAgentToolsForEnvironment(offline).some(tool => tool.name === "imessage_send"));
  const tools = resolveAgentToolsForEnvironment(offline, { imessage: true });
  const definition = tools.find(tool => tool.name === "imessage_send")!;
  assert.deepEqual(definition.parameters.required, ["text"]);
  assert.deepEqual(Object.keys(definition.parameters.properties!), ["text"]);
  assert.equal(definition.parameters.additionalProperties, false);
  assert.ok(!tools.some(tool => tool.name === "terminal_send"));
  const runner = new AgentModelRunner({} as never, logger as never, false, false);
  const loader = new AgentConversationLoader();
  for (const args of [call.args, { text: null, recipient: "+15555550123" }]) {
    const [directive] = runner.extractToolCalls({ id: "response", stopReason: "tool_use", content: [],
      toolCalls: [{ id: call.callId, name: call.tool, input: args }] });
    assert.deepEqual(buildToolArgs(directive), args);
    assert.equal(toolNameForConversation(directive.tool), "imessage_send");
    assert.deepEqual(Reflect.get(loader, "parseStoredToolDirective").call(loader,
      JSON.stringify({ tool: call.tool, call_id: call.callId, args })), directive);
  }
});

test("unavailable, legacy, automation, and ownerless calls never enqueue", async () => {
  const { executor, calls } = fixture();
  for (const context of [undefined, { ...hooks, imessageEnabled: false }, { ...hooks, invocation: undefined }]) {
    assert.equal((await executor.execute("thread", "turn", call, "alice", new AbortController().signal, context)).result.error, "imessage_unavailable");
  }
  assert.equal((await executor.execute("thread", "turn", call, null, new AbortController().signal, hooks)).result.error, "imessage_unavailable");
  const unconfigured = new IMessageAgentExecutor({ sendFromTool: async () => assert.fail("must not enqueue") }, () => false);
  assert.equal((await unconfigured.execute("thread", "turn", call, "alice", new AbortController().signal, hooks)).result.error, "imessage_unavailable");
  assert.equal(calls.length, 0);
});

test("only nonblank text of up to 4000 characters is accepted, never caller-selected routing", async () => {
  const { calls, execute } = fixture();
  const invalid: Record<string, unknown>[] = [ {}, { text: null }, { text: 1 }, { text: "" }, { text: " \n\t" },
    { text: "x".repeat(4001) }, { text: "Hi", phone: "+15555550123" }, { text: "Hi", owner: "bob" },
    { text: "Hi", thread_id: "other" }, { text: "Hi", connection_id: "other" } ];
  for (const args of invalid) {
    const result = await execute({ ...call, args });
    assert.equal(result.result.error, "imessage_invalid_arguments");
    assert.equal(result.result.retryable, false);
  }
  assert.equal(calls.length, 0);
  assert.equal((await execute({ ...call, args: { text: "x".repeat(4000) } })).result.ok, true);
  assert.equal(calls.length, 1);
});

test("enqueue receives only server-owned identity and fencing; success reports pending, never delivery", async () => {
  const { calls, execute } = fixture();
  let checked = false;
  const result = await execute(call, "alice", { ...hooks, checkpoint: async () => { assert.equal(calls.length, 0); checked = true; } });
  assert.ok(checked);
  assert.deepEqual(calls, [{ owner: "alice", threadId: "thread", turnId: "turn", invocationId: "invocation",
    invocationFence: 7, workerId: "worker", callId: "call", text: call.args.text }]);
  assert.deepEqual(result.result, { kind: "imessage", ok: true, error: undefined, retryable: false });
  assert.equal(result.payload.status, "pending");
  assert.equal(result.payload.delivery_id, "delivery");
  assert.match(result.summary, /not confirmed/);
});

test("lease rejection and cancellation stop before enqueue and preserve their cause", async () => {
  const { executor, calls } = fixture();
  const lost = new Error("lease_lost");
  await assert.rejects(executor.execute("thread", "turn", call, "alice", new AbortController().signal,
    { ...hooks, checkpoint: async () => { throw lost; } }), error => error === lost);
  const controller = new AbortController();
  const canceled = new Error("canceled");
  await assert.rejects(executor.execute("thread", "turn", call, "alice", controller.signal,
    { ...hooks, checkpoint: async () => { controller.abort(canceled); } }), error => error === canceled);
  assert.equal(calls.length, 0);
});

test("an existing delivery reports its actual status without inviting an automatic resend", async () => {
  const expectations: Record<string, RegExp> = { sending: /being submitted/, sent: /Delivery and reading are not confirmed/,
    delivered: /was delivered. Reading is not confirmed/, read: /delivered and read/,
    failed: /failed. Review/, canceled: /canceled. Review/, unknown: /uncertain.*do not send it again automatically/ };
  for (const [status, summary] of Object.entries(expectations)) {
    const executor = new IMessageAgentExecutor({ sendFromTool: async () => ({ ...queued, status }) }, () => true);
    const result = await executor.execute("thread", "turn", call, "alice", new AbortController().signal, hooks);
    assert.equal(result.payload.status, status);
    assert.match(result.summary, summary);
    assert.equal(result.result.retryable, false);
  }
  const fenced = new IMessageAgentExecutor({ sendFromTool: async () => { throw new MessagingError("imessage_invocation_unavailable"); } }, () => true);
  await assert.rejects(fenced.execute("thread", "turn", call, "alice", new AbortController().signal, hooks), /imessage_invocation_unavailable/);
});

test("link rejections are safe tool errors; unknown persistence outcomes halt without exposing internals", async () => {
  for (const code of ["imessage_not_found", "imessage_not_connected", "imessage_disconnected", "imessage_thread_not_linked"]) {
    const executor = new IMessageAgentExecutor({ sendFromTool: async () => { throw new MessagingError(code); } }, () => true);
    const result = await executor.execute("thread", "turn", call, "alice", new AbortController().signal, hooks);
    assert.equal(result.result.error, code);
    assert.equal(result.result.retryable, false);
  }
  for (const failure of [new Error("postgres://secret private text"), new MessagingError("private provider details")]) {
    const executor = new IMessageAgentExecutor({ sendFromTool: async () => { throw failure; } }, () => true);
    await assert.rejects(executor.execute("thread", "turn", call, "alice", new AbortController().signal, hooks), error => {
      assert.ok(error instanceof MessagingError);
      assert.equal(error.code, "imessage_enqueue_unknown");
      assert.doesNotMatch(String(error), /secret|private/);
      return true;
    });
  }
});

for (const unknown of [false, true]) test(`agent loop ${unknown ? "halts after uncertain enqueue" : "records queued iMessage evidence in its owning conversation"}`, async t => {
  t.after(() => mock.restoreAll());
  mock.method(db, "insert", () => ({ values: () => ({}) }) as never);
  mock.method(db, "transaction", async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert: db.insert.bind(db) }));
  const runtime = { markThinking() {}, setEnvironment() {}, finishTurn() {}, setLastError() {}, emit() { return "cursor"; } };
  const service = new AgentService({} as never, runtime as never, logger as never, false, false);
  Reflect.set(service, "getEnvironmentForThread", async () => offline);
  Reflect.set(service, "compactConversationIfNeeded", async () => null);
  Reflect.set(service, "conversationLoader", { loadWithDiagnostics: async () => ({ messages: [], reconstruction: { mode: "canonical_only" } }) });
  let enqueues = 0, intents = 0, recorded = false, completed = false, modelCalls = 0;
  const executor = new IMessageAgentExecutor({ sendFromTool: async args => {
    assert.equal(intents, 1);
    assert.equal(args.owner, "alice");
    assert.equal(args.threadId, "thread");
    enqueues++;
    if (unknown) throw new Error("lost database response");
    return queued;
  } }, () => true);
  Reflect.set(service, "imessageToolExecutor", executor);
  let delivered: CanonicalMessage[] = [];
  const runner = Reflect.get(service, "modelRunner") as AgentModelRunner;
  mock.method(runner, "resolveProviderName", () => "openai");
  mock.method(runner, "invokeModel", async (_thread: string, _turn: string, messages: CanonicalMessage[]) => {
    modelCalls++;
    const response: CanonicalResponse = modelCalls === 1
      ? { id: "r1", stopReason: "tool_use", content: [{ type: "tool_use", id: call.callId, name: call.tool, input: call.args }],
        toolCalls: [{ id: call.callId, name: call.tool, input: call.args },
          ...(unknown ? [{ id: "must-not-dispatch", name: call.tool, input: call.args }] : [])] }
      : { id: "r2", stopReason: "end_turn", content: [{ type: "text", text: "Queued your dinner details." }] };
    delivered = messages;
    return { response, assistantClientId: null, reasoningSegments: [], assistantTiming: null };
  });
  Reflect.set(service, "transcriptWriter", {
    emitToolCall: () => ({ clientArgs: call.args }),
    recordToolResult: async (args: { execution: { payload: Record<string, unknown> }; ownerUserId: string }) => {
      assert.equal(args.ownerUserId, "alice"); recorded = true;
      return { payload: args.execution.payload, message: { message_id: "tool-message" } };
    }, recordFinalAssistant: async () => { assert.ok(recorded); },
  });
  const result = Reflect.get(service, "runAgentFlow").call(service, { threadId: "thread", turnId: "turn", sessionId: null, model: "fixture",
    modelReasoning: { providerModel: "fixture", reasoningLevel: "low" },
    modelSelection: { model: "fixture", reasoningEffort: "low", source: "explicit_request" },
    environment: offline, ownerUserId: "alice", controller: new AbortController(), executionHooks: {
      ...hooks, beforeTool: async () => { assert.equal(enqueues, 0); intents++; },
      afterTool: async () => { assert.ok(recorded); completed = true; },
    } });
  if (unknown) {
    await assert.rejects(result, /imessage_enqueue_unknown/);
    assert.equal(modelCalls, 1); assert.equal(recorded, false); assert.equal(completed, false);
  } else {
    await result;
    assert.equal(modelCalls, 2); assert.ok(completed);
    assert.match(JSON.stringify(delivered), /queued, not delivery confirmation/);
  }
  assert.equal(intents, 1); assert.equal(enqueues, 1);
});
