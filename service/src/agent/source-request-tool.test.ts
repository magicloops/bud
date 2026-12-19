import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import { AgentModelRunner } from "./model-runner.js";
import { resolveAgentToolsForEnvironment } from "./tool-definitions.js";
import { parseSourceRequestInput } from "../personal-data/source-requests.js";

const environment = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [{ machineId: "machine", name: "Fixture", os: "test", online: false, isDefault: true }] });
const logger = { info() {}, warn() {}, error() {} };

test("only the CLI accepts permission requests", () => {
  const tools = resolveAgentToolsForEnvironment(environment);
  const runner = new AgentModelRunner({} as never, logger as never, false, false);
  for (const name of ["data_source_request", "data_request_api_key"]) {
    assert.ok(!tools.some(tool => tool.name === name));
    assert.deepEqual(runner.extractToolCalls({ id: "response", content: [], stopReason: "tool_use",
      toolCalls: [{ id: "call", name, input: {} }] }), []);
  }
  const input = { source: "location", purpose: "tell you where you are", level: "always" };
  assert.deepEqual(parseSourceRequestInput(input), input);
  assert.deepEqual(parseSourceRequestInput({ source: "health", purpose: "  check your sleep " }), { source: "health", purpose: "check your sleep" });
  // A strict-schema provider must send every property, so "not set" arrives as null.
  assert.deepEqual(parseSourceRequestInput({ source: "health", purpose: "check your sleep", level: null }), { source: "health", purpose: "check your sleep" });
  assert.deepEqual(parseSourceRequestInput({ source: "contacts", purpose: "find a number", level: null }), { source: "contacts", purpose: "find a number" });
  for (const bad of [{ source: "health", purpose: "x", level: "always" }, { source: "calendar", purpose: "x" }, { source: "location" },
    { source: "location", purpose: "x".repeat(121) }, { source: "location", purpose: "x", grant: true }])
    assert.throws(() => parseSourceRequestInput(bad), /purpose/);
});
