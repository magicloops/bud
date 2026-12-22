import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAIProvider } from "./openai.js";
import { resolveAgentToolsForEnvironment } from "../../agent/tool-definitions.js";
import { buildAgentEnvironmentSnapshot } from "../../agent/environment.js";

for (const [model, effort] of [
  ["gpt-6-astra", "medium"],
  ["gpt-6.1-sol", "medium"],
  ["gpt-6-sol", "medium"],
  ["gpt-6-luna", "high"],
] as const) {
  test(`${model} accepts the full enabled tool catalog without forwarding uniqueItems`, async () => {
    const tools = resolveAgentToolsForEnvironment(
      buildAgentEnvironmentSnapshot({ budId: "fixture", machines: [{ machineId: "machine", name: "Fixture", os: "test", online: true, isDefault: true }] }),
      { budContent: true },
    );
    tools.push({ name: "fixture_unique", description: "Exercise uniqueItems removal",
      parameters: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, uniqueItems: true } }, required: [] } });
    const original = structuredClone(tools);
    assert.ok(JSON.stringify(tools).includes('"uniqueItems":true'));
    const provider = new OpenAIProvider("fixture-key");
    let requests = 0;
    const visit = (node: any): void => {
      if (!node || typeof node !== "object") return;
      assert.equal(Object.hasOwn(node, "uniqueItems"), false);
      if (node.properties) {
        assert.deepEqual(node.required, Object.keys(node.properties));
        assert.equal(node.additionalProperties, false);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else visit(value);
      }
    };
    (provider as any).client.responses.create = async (params: any) => {
      requests++;
      assert.equal(params.model, model);
      assert.deepEqual(params.reasoning, { effort, summary: "auto" });
      assert.deepEqual(params.include, ["reasoning.encrypted_content"]);
      assert.equal(params.temperature, undefined);
      assert.equal(params.top_p, undefined);
      assert.deepEqual(params.tools.map((tool: { name: string }) => tool.name), tools.map(tool => tool.name));
      assert.equal(params.tools.length, tools.length);
      for (const tool of params.tools) {
        assert.equal(tool.strict, true);
        visit(tool.parameters);
      }
      assert.ok(!params.tools.some((t: { name: string }) => t.name.startsWith("automations_")));
      const response = { id: "fixture", status: "completed", output: [] };
      if (!params.stream) return response;
      return (async function* () { yield { type: "response.completed", response }; })();
    };
    const config = { model, reasoning: { enabled: true, effort } };
    await provider.invokeSync([{ role: "user", content: "Schema fixture" }], tools, config);
    for await (const _event of provider.invoke([{ role: "user", content: "Schema fixture" }], tools, config)) { /* consume */ }
    assert.equal(requests, 2);
    assert.deepEqual(tools, original);
  });
}
