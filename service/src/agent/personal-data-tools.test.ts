import test from "node:test";
import assert from "node:assert/strict";
import { AgentModelRunner } from "./model-runner.js";
import { AgentConversationLoader } from "./conversation-loader.js";
import { AgentService } from "./agent-service.js";
import { buildToolArgs } from "./contracts.js";
import { resolveAgentToolsForEnvironment } from "./tool-definitions.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import { PERSONAL_DATA_TOOLS } from "../personal-data/tool-names.js";

const logger = { info() {}, warn() {}, error() {} };

test("personal data directives are replayable but unavailable to new model calls", () => {
  const runner = new AgentModelRunner({} as never, logger as never, false, false);
  const loader = new AgentConversationLoader();
  const parse = Reflect.get(loader, "parseStoredToolDirective").bind(loader);
  for (const online of [true, false]) {
    const environment = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [
      { machineId: "machine", name: "Fixture", os: "test", online, isDefault: true }] });
    const names = resolveAgentToolsForEnvironment(environment).map(t => t.name);
    for (const tool of PERSONAL_DATA_TOOLS) {
      assert.ok(!names.includes(tool));
      const args = { from: "2026-10-01T00:00:00Z" };
      const calls = runner.extractToolCalls({ id: "r", content: [], stopReason: "tool_use",
        toolCalls: [{ name: tool, id: "old", input: args }] });
      assert.deepEqual(calls, []);
      const directive = parse(JSON.stringify({ tool, call_id: "old", args }));
      assert.deepEqual(directive, { type: "tool_call" as const, tool, callId: "old", args });
      assert.deepEqual(buildToolArgs(directive), args);
    }
  }
});

test("conversation initialization failures finish runtime state before rejecting completion", async () => {
  let finished = false;
  let failedEvent = false;
  const service = new AgentService({} as never, {
    finishTurn() { finished = true; },
    emit(_thread: string, event: { event: string }) { failedEvent = event.event === "final"; return "cursor"; },
    setLastError() {},
  } as never, logger as never, false, false);
  Reflect.set(service, "conversationLoader", { loadWithDiagnostics: async () => { throw new Error("fixture load failure"); } });
  const runner = Reflect.get(service, "modelRunner") as AgentModelRunner;
  const original = runner.resolveProviderName;
  runner.resolveProviderName = () => "openai";
  try {
    await assert.rejects(Reflect.get(service, "runAgentFlow").call(service, {
      threadId: "thread", turnId: "turn", sessionId: null, model: "fixture",
      modelReasoning: { providerModel: "fixture" }, modelSelection: {}, environment: {}, controller: new AbortController(),
    }), /fixture load failure/);
    assert.ok(finished);
    assert.ok(failedEvent);
  } finally { runner.resolveProviderName = original; }
});
