import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentModelRunner } from "./model-runner.js";
import { AgentConversationLoader } from "./conversation-loader.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import { resolveAgentToolsForEnvironment } from "./tool-definitions.js";
import { buildToolArgs, toolNameForConversation } from "./contracts.js";

const logger = { info() {}, warn() {}, error() {} };
test("retired public web calls replay but cannot be dispatched", () => {
  const offline = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [] });
  assert.ok(!resolveAgentToolsForEnvironment(offline).some(t => ["web_search","web_read"].includes(t.name)));
  const runner = new AgentModelRunner({} as never, logger as never, false, false);
  const loader = new AgentConversationLoader();
  for (const tool of ["web_search", "web_read"] as const) {
    const args = tool === "web_search" ? { query: "public documentation" } : { url_or_reference: "https://docs.firecrawl.dev/" };
    assert.deepEqual(runner.extractToolCalls({ id: "response", stopReason: "tool_use", content: [], toolCalls: [{ id: "call", name: tool, input: args }] }), []);
    const directive = Reflect.get(loader, "parseStoredToolDirective").call(loader, JSON.stringify({ tool, call_id: "call", args }));
    assert.deepEqual(buildToolArgs(directive), args);
    assert.equal(toolNameForConversation(directive.tool), tool);
  }
});
