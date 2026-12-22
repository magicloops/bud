import { notifyCliWait } from "./terminal-cli-runtime.js";
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { db } from "../db/client.js";
import { AgentService } from "./agent-service.js";
import { AgentModelRunner } from "./model-runner.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import type { CanonicalTool } from "../llm/index.js";
const logger = { info() {}, warn() {}, error() {} };
const environment = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [{ machineId: "machine", name: "Fixture", os: "test", online: true, isDefault: true }] });
for (const permission of ["automation.request-activation", "automation.request-existing-contacts"]) {
  const call = { id: "proposal-call", name: "terminal_send", input: { text: `bud automation ${permission.split(".")[1]} --file request.json` } };

  test(`agent parks ${permission} after terminal dispatch and emits committed public metadata`, async t => {
    t.after(() => mock.restoreAll());
    mock.method(db, "insert", () => ({ values: () => ({}) }) as never);
    mock.method(db, "transaction", async (callback: (tx: unknown) => Promise<unknown>) => callback({
      insert: db.insert.bind(db), select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [] }) }) }) }),
    }));
    const events: string[] = [];
    const publicProposal = { proposal_id: "ap_proposal", status: "pending", version: 0, definition: { name: "Contacts" } };
    const runtime = {
      setPendingTool() {}, markThinking() {}, setEnvironment() {},
      finishTurn() { events.push("finished"); },
      emit(_thread: string, event: { event: string; data: Record<string, unknown> }) {
        assert.equal(event.event, "agent.tool_call", JSON.stringify({events, event}));
        if (event.data.name === "terminal.send") return "sent";
        assert.deepEqual(event.data.args, publicProposal);
        assert.ok(events.includes("parked"));
        events.push("emitted"); return "cursor";
      },
      setPendingUserQuestions(_thread: string, pending: { args: unknown }) {
        assert.deepEqual(pending.args, publicProposal); events.push("waiting");
      },
    };
    const service = new AgentService({} as never, runtime as never, logger as never, false, false);
    Reflect.set(service, "toolExecutor", {
      async execute(_thread: string, _call: unknown, options: { onDispatched: (detach: () => void) => void }) {
        events.push("dispatched");
        options.onDispatched(() => {});
        notifyCliWait("invocation");
        return {};
      },
    });
    Reflect.set(service, "refreshEnvironmentForProviderStep", async () => ({ snapshot: environment, sessionId: null }));
    Reflect.set(service, "compactConversationIfNeeded", async () => null);
    Reflect.set(service, "conversationLoader", { loadWithDiagnostics: async () => ({ messages: [], reconstruction: { mode: "canonical_only" } }) });
    const runner = Reflect.get(service, "modelRunner") as AgentModelRunner;
    mock.method(runner, "resolveProviderName", () => "openai");
    mock.method(runner, "invokeModel", async (...args: unknown[]) => {
      assert.ok((args[6] as CanonicalTool[]).some(tool => tool.name === call.name));
      assert.ok(!(args[6] as CanonicalTool[]).some(tool => tool.name.startsWith("automations_")));
      events.push("provider");
      const calls = [call, { id: "later", name: "terminal_list", input: {} }];
      return { response: { id: "response", stopReason: "tool_use" as const,
        content: calls.map(tool => ({ type: "tool_use" as const, ...tool })), toolCalls: calls },
        assistantClientId: null, provider: "openai" as const, providerModel: "fixture", reasoningSegments: [], assistantTiming: null };
    });
    const result = await Reflect.get(service, "runAgentFlow").call(service, {
      threadId: "thread", turnId: "turn", sessionId: null, model: "fixture",
      modelReasoning: { providerModel: "fixture", reasoningLevel: "low" }, modelSelection: {}, environment,
      ownerUserId: "owner", controller: new AbortController(), executionHooks: {
        checkpoint: async () => { assert.ok(!events.includes("parked")); },
        beforeTool: async (directive: { tool: string }) => { assert.equal(directive.tool, "terminal.send"); events.push("intent"); },
        invocation: { id: "invocation" },
        parkTerminalCliWait: async ({ callId, clientId }: { callId: string; clientId: string }) => {
          assert.equal(callId, call.id); assert.match(clientId, /^[0-9a-f-]{36}$/);
          assert.equal(events.at(-1), "dispatched");
          events.push("parked");
          return { permission, client_id: clientId, call_id: callId, request: publicProposal };
        },
        afterTool: async () => { assert.fail("must not finish an unanswered tool"); },
      },
    });
    assert.deepEqual(result, { status: "waiting_for_user" });
    assert.deepEqual(events, ["provider", "intent", "dispatched", "parked", "emitted", "waiting"]);
  });
}
