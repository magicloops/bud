import { operations, CLI_VERSION } from "./cli-version.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ServiceInvocationExecutor } from "./invocation-executor.js";
import type { Invocation } from "./invocation-repository.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import type { AgentExecutionHooks } from "./execution-lifecycle.js";

const cli = { version: CLI_VERSION, operations: ["context", "receipt", ...operations] };
const invocation = { id: "inv", turnId: "turn", threadId: "thread", budId: "bud", createdByUserId: "owner",
  origin: "automation", model: "gpt-5.6-sol", reasoningEffort: "low" } as Invocation;
const environment = (online: boolean) => buildAgentEnvironmentSnapshot({ budId: "bud",
  machines: [{ machineId: "machine", name: "Fixture", os: "test", online, isDefault: true, lastSeenAt: null }] });
/** The Bud as preflight loads it: its default machine, plus any further granted machines. */
const owned = (capabilities: Record<string, unknown> = {},
  others: Array<{ machineId: string; capabilities: Record<string, unknown>; isDefault: boolean }> = []) =>
  async () => ({ machines: [{ machineId: "machine", capabilities: { cli, ...capabilities }, isDefault: true }, ...others] });
const localCapabilities = { cli, llm: { servers: [{ id: "local", provider: "bud_local", healthy: true,
  request_mode: "openai_chat_completions", generation_path: "/v1/chat/completions",
  compatibility: ["openai_chat_completions"], models: [{ id: "fixture-local", validated: false }] }] } };

test("automation waits for its machine while manual cloud chat remains available offline", async () => {
  const agent = { getEnvironmentForBud: async () => environment(false) } as never;
  const executor = new ServiceInvocationExecutor(agent, owned(), () => true, false, undefined, async () => "ready");
  assert.equal(await executor.preflight(invocation), "waiting_for_machine");
  assert.equal(await executor.preflight({ ...invocation, origin: "human" }), "ready");
  const absent = new ServiceInvocationExecutor(agent, async () => null, () => true, false, undefined, async () => "ready");
  await assert.rejects(absent.preflight(invocation), /invocation_authority_lost/);
});

test("automations wait for a granted online CLI even without data scopes", async () => {
  const machines: { machineId: string; capabilities: Record<string, unknown>; isDefault: boolean }[] = [];
  let env = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [] });
  const executor = new ServiceInvocationExecutor({ getEnvironmentForBud: async () => env } as never,
    async () => ({ machines }), () => true, false, undefined, async () => "ready");
  assert.equal(env.mode, "no_machine");
  assert.equal(await executor.preflight(invocation), "waiting_for_machine");
  assert.equal(await executor.preflight({ ...invocation, origin: "human" }), "ready");
  // A machine-local model whose machine is not granted keeps an automation waiting for the model...
  assert.equal(await executor.preflight({ ...invocation, model: "machine-local:gone:fixture-local" } as Invocation), "waiting_for_model");
  // ...and is an error for a person, who chose it for this turn.
  await assert.rejects(executor.preflight({ ...invocation, origin: "human", model: "machine-local:gone:fixture-local" } as Invocation),
    /model_machine_not_granted/);

  // Two machines, both offline: wait. One back online: run.
  const two = (first: boolean, second: boolean) => buildAgentEnvironmentSnapshot({ budId: "bud", machines: [
    { machineId: "machine", name: "Default", os: "test", online: first, isDefault: true },
    { machineId: "second", name: "Second", os: "test", online: second, isDefault: false }] });
  env = two(false, false);
  assert.equal(await executor.preflight(invocation), "waiting_for_machine");
  env = two(false, true);
  assert.equal(await executor.preflight(invocation), "waiting_for_machine");
  machines.push({ machineId: "second", capabilities: {}, isDefault: false });
  assert.equal(await executor.preflight(invocation), "waiting_for_machine");
  machines[0].capabilities = { cli };
  assert.equal(await executor.preflight(invocation), "ready");
});

test("preflight preserves exact provider and rejects a local model on a machine the Bud is not granted", async () => {
  const agent = { getEnvironmentForBud: async () => environment(true) } as never;
  const executor = new ServiceInvocationExecutor(agent, owned(), () => false, false, undefined, async () => "ready");
  assert.equal(await executor.preflight(invocation), "waiting_for_model");
  await assert.rejects(executor.preflight({ ...invocation, origin: "human", model: "machine-local:other:llama", reasoningEffort: "none" }),
    /model_machine_not_granted/);
  // An automation waits instead: the grant may come back.
  assert.equal(await executor.preflight({ ...invocation, model: "machine-local:other:llama", reasoningEffort: "none" }), "waiting_for_model");
  assert.equal(await executor.preflight({ ...invocation, model: "machine-local:machine:llama", reasoningEffort: "none" }), "waiting_for_model");
  assert.equal(await executor.preflight({ ...invocation, model: "ds4-deepseek-v4-flash" }), "waiting_for_model");
});

test("executor preserves invocation identity and fences tools if availability changes", async () => {
  let online = true;
  let guarded!: AgentExecutionHooks;
  const agent = {
    getEnvironmentForBud: async () => environment(online),
    startUserMessage: async (thread: string, options: { model: string; reservedTurnId: string; ownerUserId: string; executionHooks: AgentExecutionHooks }) => {
      assert.equal(thread, invocation.threadId);
      assert.equal(options.model, invocation.model);
      assert.equal(options.reservedTurnId, invocation.turnId);
      assert.equal(options.ownerUserId, invocation.createdByUserId);
      guarded = options.executionHooks;
      return { completion: Promise.resolve({ status: "succeeded" }) };
    },
  } as never;
  let dispatched = 0;
  const executor = new ServiceInvocationExecutor(agent, owned(), () => true, false, undefined, async () => "ready");
  assert.deepEqual(await executor.execute(invocation, new AbortController().signal, {
    checkpoint: async () => {}, beforeTool: async () => { dispatched++; }, afterTool: async () => {},
  }), { status: "succeeded" });
  online = false;
  await assert.rejects(guarded.beforeTool({ type: "tool_call", tool: "contacts_search", callId: "call", args: {} }), /selected_execution_unavailable/);
  assert.equal(dispatched, 0);
});

test("healthy advertised local models are reconstructed after service restart", async () => {
  const capabilities = localCapabilities;
  const executor = new ServiceInvocationExecutor({ getEnvironmentForBud: async () => environment(true) } as never,
    owned(capabilities), provider => provider === "bud_local", false, undefined, async () => "ready");
  assert.equal(await executor.preflight({ ...invocation, model: "machine-local:machine:fixture-local", reasoningEffort: "none" }), "ready");
});

test("a machine-local model runs on the granted machine named in its id, default or not", async () => {
  const machines = (defaultOnline: boolean, secondOnline: boolean) => buildAgentEnvironmentSnapshot({ budId: "bud", machines: [
    { machineId: "machine", name: "Default", os: "test", online: defaultOnline, isDefault: true },
    { machineId: "second", name: "Second", os: "test", online: secondOnline, isDefault: false },
  ] });
  let env = machines(true, true);
  const executor = new ServiceInvocationExecutor({ getEnvironmentForBud: async () => env } as never,
    owned({}, [{ machineId: "second", capabilities: localCapabilities, isDefault: false }]),
    provider => provider === "bud_local", false, undefined, async () => "ready");
  const onSecond = { ...invocation, model: "machine-local:second:fixture-local", reasoningEffort: "none" } as Invocation;
  assert.equal(await executor.preflight(onSecond), "ready");
  // The default machine does not serve the model, so its id is not a route to it.
  assert.equal(await executor.preflight({ ...onSecond, model: "machine-local:machine:fixture-local" }), "waiting_for_model");
  // Neither a person's turn nor an automation needs the default machine while another is online.
  env = machines(false, true);
  assert.equal(await executor.preflight({ ...onSecond, origin: "human" }), "ready");
  assert.equal(await executor.preflight(onSecond), "ready");
  env = machines(true, false);
  assert.equal(await executor.preflight({ ...onSecond, origin: "human" }), "waiting_for_model");
  // Online and serving the model, but not granted to this Bud.
  const ungranted = { ...onSecond, model: "machine-local:third:fixture-local" };
  await assert.rejects(executor.preflight({ ...ungranted, origin: "human" }), { code: "model_machine_not_granted" });
  assert.equal(await executor.preflight(ungranted), "waiting_for_model");
});

test("lease interruption releases pending waits and removes its listener after completion", async () => {
  const controller = new AbortController();
  let finish!: (value: { status: "canceled" }) => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const completion = new Promise<{ status: "canceled" }>(resolve => { finish = resolve; });
  let interrupts = 0;
  const executor = new ServiceInvocationExecutor({
    getEnvironmentForBud: async () => environment(true),
    startUserMessage: async () => { started(); return { completion }; },
  } as never, owned(), () => true, false, async threadId => {
    assert.equal(threadId, invocation.threadId);
    interrupts++;
    finish({ status: "canceled" });
  }, async () => "ready");
  const executing = executor.execute(invocation, controller.signal, {
    checkpoint: async () => {}, beforeTool: async () => {}, afterTool: async () => {},
  });
  await entered;
  controller.abort(new Error("lease_lost"));
  assert.deepEqual(await executing, { status: "canceled" });
  assert.equal(interrupts, 1);

  const completedController = new AbortController();
  await executor.execute(invocation, completedController.signal, {
    checkpoint: async () => {}, beforeTool: async () => {}, afterTool: async () => {},
  });
  completedController.abort();
  assert.equal(interrupts, 1, "completed invocation cannot interrupt later thread work");
});

test("automation policy defers paused work and rejects revoked authority before tools", async () => {
  let revoked = false;
  let guarded!: AgentExecutionHooks;
  const agent = {
    getEnvironmentForBud: async () => environment(true),
    startUserMessage: async (_thread: string, options: { executionHooks: AgentExecutionHooks }) => {
      guarded = options.executionHooks;
      return { completion: Promise.resolve({ status: "succeeded" }) };
    },
  } as never;
  const executor = new ServiceInvocationExecutor(agent, owned(), () => true, false,
    undefined, async (_invocation, checkPause) => {
      if (revoked) throw new Error("data_permission_changed");
      return checkPause ? "retry_wait" : "ready";
    });
  assert.equal(await executor.preflight(invocation), "retry_wait");
  let dispatched = false;
  await executor.execute(invocation, new AbortController().signal, {
    checkpoint: async () => {}, beforeTool: async () => { dispatched = true; }, afterTool: async () => {},
  });
  revoked = true;
  await assert.rejects(guarded.beforeTool({ type: "tool_call", tool: "contacts_search", callId: "revoked", args: {} }), /data_permission_changed/);
  assert.equal(dispatched, false);
});


test("retired automation model fails explicitly without running or selecting a replacement", async () => {
  const executor = new ServiceInvocationExecutor({ getEnvironmentForBud: async () => environment(true) } as never,
    owned(), () => true, false, undefined, async () => "ready");
  await assert.rejects(executor.preflight({ ...invocation, model: "gpt-5.5" }), { code: "invalid_model" });
});
