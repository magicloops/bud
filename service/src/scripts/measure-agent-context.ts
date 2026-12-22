/** Offline comparison using the same prompt, catalog and estimator as the agent. */
import assert from "node:assert/strict";
import { OpenAIProvider } from "../llm/providers/openai.js";
import { AGENT_SYSTEM_PROMPT, AGENT_SYSTEM_PROMPT_VERSION } from "../agent/system-prompt.js";
import { buildAgentEnvironmentSnapshot, buildRuntimeInstructionMessages } from "../agent/environment.js";
import { resolveAgentToolsForEnvironment } from "../agent/tool-definitions.js";
import { estimateCanonicalMessagesTokens, estimateCanonicalToolsTokens } from "../agent/context-budget.js";
import { BUILT_IN_SKILLS } from "../agent/skills/index.js";
import { renderBudContent } from "../bud-content/prompt-text.js";
import { mergeSkills } from "../bud-content/skill.js";

const machine = (isDefault: boolean, online: boolean) => ({
  machineId: isDefault ? "primary" : "secondary", name: isDefault ? "Laptop" : "Server",
  os: isDefault ? "macos" : "linux", online, isDefault,
});
const fixtures = {
  connected: [machine(true, true)],
  secondary: [machine(true, false), machine(false, true)],
  disconnected: [machine(true, false)],
  none: [],
};
const system = (content: string) => ({ role: "system" as const, content });
const estimate = (content: string) => estimateCanonicalMessagesTokens([system(content)]);
const base = estimate(AGENT_SYSTEM_PROMPT);
const rows = [];
for (const [state, machines] of Object.entries(fixtures)) {
  const environment = buildAgentEnvironmentSnapshot({ budId: "fixture", machines });
  const runtime = estimateCanonicalMessagesTokens(buildRuntimeInstructionMessages(environment));
  for (const google of [false, true]) {
    const tools = resolveAgentToolsForEnvironment(environment, { budContent: true, google });
    const schemas = estimateCanonicalToolsTokens(tools);
    const catalog = estimate(renderBudContent(null, BUILT_IN_SKILLS)!);
    rows.push({ state, google, tools: tools.map(tool => tool.name), base, runtime, schemas, catalog,
      total: base + runtime + schemas + catalog });
  }
}
const override = mergeSkills(BUILT_IN_SKILLS, [{ name: "browser", description: "Use the fixture browser.", body: "Fixture" }]);
const variants = {
  override: estimate(renderBudContent(null, override)!),
  changedFork: estimate(renderBudContent("Run the tests first.", override)!),
  history: estimateCanonicalMessagesTokens(Array.from({ length: 100 }, (_, i) => ({
    role: i % 2 ? "assistant" as const : "user" as const, content: "Fixture message " + i,
  }))),
  summary: estimateCanonicalMessagesTokens([{ role: "user", content: "Fixture summary" }]),
};
const skillBodies = Object.fromEntries(BUILT_IN_SKILLS.map(skill => [skill.name, estimate(skill.body)]));
// Keep requests identical to the Phase 9c tasks. Capture the serialized adapter
// input locally. This measures the initial request only, never model behavior.
const tasks = [
  ["tests", "Run the tests and tell me which ones failed."],
  ["dashboard", "Show me the dashboard that's already running and check the layout."],
  ["port", "Start another copy for my changes."],
  ["handoff", "Open the account page and let me sign in."],
  ["sleep", "Compare this week's sleep with last week's."],
  ["research", "Check these public release notes and cite the change."],
  ["publish", "Remember how to check this build and have another conversation try it."],
  ["schedule", "Run this check every Monday."],
  ["recovery", "My computer went offline. Help me get back to work."],
  ["conversation", "Explain why the sky looks blue in one sentence."],
] as const;
const config = { model: "gpt-6-astra", reasoning: { enabled: true, effort: "medium" as const } };
const cases = [];
for (const [id, request] of tasks) {
  const state = id === "recovery" ? "disconnected" : "connected";
  const environment = buildAgentEnvironmentSnapshot({ budId: "fixture", machines: fixtures[state] });
  const tools = resolveAgentToolsForEnvironment(environment, { budContent: true, google: false });
  const messages = [system(AGENT_SYSTEM_PROMPT), ...buildRuntimeInstructionMessages(environment),
    system(renderBudContent(null, BUILT_IN_SKILLS)!), { role: "user" as const, content: request }];
  const estimatedInput = estimateCanonicalMessagesTokens(messages) + estimateCanonicalToolsTokens(tools);
  const provider = new OpenAIProvider("fixture", { baseURL: "http://127.0.0.1:1" });
  let requestBytes = 0;
  Object.assign(provider, { client: { responses: {
    async create(params: { tools: { name: string }[]; input: unknown }) {
      assert.deepEqual(params.tools.map(tool => tool.name), tools.map(tool => tool.name));
      assert.ok(JSON.stringify(params.input).includes(request));
      requestBytes = Buffer.byteLength(JSON.stringify(params));
      return { id: "fixture", status: "completed", output: [] };
    },
  } } });
  await provider.invokeSync(messages, tools, config);
  assert.ok(requestBytes > 0);
  cases.push({ id, request, state, estimatedInput, requestBytes });
}
console.log(JSON.stringify({ version: AGENT_SYSTEM_PROMPT_VERSION, rows, variants, skillBodies, config, cases }, null, 2));
