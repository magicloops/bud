import assert from "node:assert/strict";
import test from "node:test";
import type { LLMProvider } from "../llm/provider.js";
import { extractNotificationPreference } from "./preference-judge.js";

const input = { text: "Please keep proactive texts to one sentence.", previousNotification: "Untrusted old notification" };
const preference = { text: "Keep proactive texts to one sentence.", quote: input.text };
function fixture() {
  let output: unknown = { preference }, calls = 0;
  const provider: LLMProvider = { name: "fixture", supportedModels: ["gpt-6-luna"], supportsModel: () => true,
    getModelCapabilities: () => ({ supportsVision: false, supportsTools: true, supportsStreaming: true,
      supportsJsonMode: true, supportsReasoning: true, supportsThinking: false, supportsInterleavedThinking: false,
      maxContextTokens: 64_000, maxOutputTokens: 4096 }),
    invoke: async function* (messages, tools, config, _signal, context) {
      calls++; assert.deepEqual(tools, []); assert.equal(config.toolChoice, "none");
      assert.equal(config.responseFormat, "json");
      assert.match(String(messages[0].content), /Return exactly one JSON object/);
      assert.deepEqual(context, { ownerUserId: "owner", threadId: "chat", machineId: null });
      assert.match(String(messages[0].content), /Never infer a preference from silence/);
      assert.match(String(messages[0].content), /Quoted or forwarded emails/);
      assert.deepEqual(JSON.parse(String(messages[1].content)), { direct_user_message: input.text, previous_notification: input.previousNotification });
      yield { type: "text_delta", index: 0, delta: JSON.stringify(output) };
      yield { type: "message_done", stop_reason: "end_turn" };
    } };
  return { provider, calls: () => calls, set: (value: unknown) => { output = value; }, options: {
    owner: "owner", threadId: "chat", model: "gpt-6-luna",
    providers: { getProviderForModel: () => provider, resolveModelAlias: (model: string) => model } } };
}

test("extractor sends only direct input and bounded untrusted notification context without action tools", async () => {
  const f = fixture(); assert.deepEqual(await extractNotificationPreference(input, f.options), preference);
  f.set({ preference: null }); assert.equal(await extractNotificationPreference(input, f.options), null);
});

test("strict preference output requires exact direct-user quote and rejects new authority/oversize", async () => {
  const f = fixture();
  for (const output of [{ preference: { ...preference, quote: "not said" } }, { preference: { ...preference, recipient: "new person" } },
    { preference: { ...preference, text: "x".repeat(301) } }, { preference: { ...preference, quote: "x".repeat(501) } },
    { preference, enable: true }, { preference: { ...preference, text: " " } }, null]) {
    f.set(output); assert.equal(await extractNotificationPreference(input, f.options), null);
  }
  assert.equal(await extractNotificationPreference({ ...input, text: "x".repeat(4001) }, f.options), null);
  assert.equal(f.calls(), 7);
});

test("cancellation and timeout bound extraction even if provider ignores abort", async t => {
  const f = fixture();
  assert.equal(await extractNotificationPreference(input, { ...f.options, signal: AbortSignal.abort() }), null);
  assert.equal(f.calls(), 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal: AbortSignal | undefined;
  f.provider.invoke = async function* (_messages, _tools, _config, current) {
    signal = current; await new Promise(() => {}); yield { type: "message_done", stop_reason: "end_turn" };
  };
  const pending = extractNotificationPreference(input, { ...f.options, timeoutMs: 20 });
  t.mock.timers.tick(20); assert.equal(await pending, null); assert.equal(signal?.aborted, true);
  t.mock.timers.reset();
});

test("tool use, incomplete/trailing output, provider errors and abort listener race fail closed", async () => {
  const f = fixture();
  for (const bad of ["tool", "partial", "trailing", "error"]) {
    f.provider.invoke = async function* () {
      yield { type: "text_delta", index: 0, delta: JSON.stringify({ preference }) };
      if (bad === "tool") yield { type: "tool_use_done", index: 1, id: "bad", name: "send", input: {} };
      if (bad === "error") yield { type: "error", error: new Error("private") };
      if (bad !== "partial") yield { type: "message_done", stop_reason: "end_turn" };
      if (bad === "trailing") yield { type: "text_delta", index: 0, delta: "extra" };
    };
    assert.equal(await extractNotificationPreference(input, f.options), null, bad);
  }
  const controller = new AbortController(), add = controller.signal.addEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args: Parameters<AbortSignal["addEventListener"]>) => { add(...args); controller.abort(); };
  assert.equal(await extractNotificationPreference(input, { ...f.options, signal: controller.signal }), null);
});
