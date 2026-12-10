import { test } from "node:test";
import assert from "node:assert/strict";
import { ServiceInvocationExecutor } from "./invocation-executor.js";
import type { Invocation } from "./invocation-repository.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import type { AgentExecutionHooks } from "./execution-lifecycle.js";

const invocation = { id: "inv", turnId: "turn", threadId: "thread", budId: "bud", createdByUserId: "owner",
  origin: "automation", model: "gpt-5.6-sol", reasoningEffort: "low" } as Invocation;
const environment = (online: boolean) => buildAgentEnvironmentSnapshot({ budId: "bud",
  machines: [{ machineId: "machine", name: "Fixture", os: "test", online, isDefault: true, lastSeenAt: null }] });
/** The Bud as preflight loads it: its default machine, plus any further granted machines. */
const owned = (capabilities: Record<string, unknown> = {},
  others: Array<{ machineId: string; capabilities: Record<string, unknown>; isDefault: boolean }> = []) =>
  async () => ({ machines: [{ machineId: "machine", capabilities, isDefault: true }, ...others] });
const localCapabilities = { llm: { servers: [{ id: "local", provider: "bud_local", healthy: true,
  request_mode: "openai_chat_completions", generation_path: "/v1/chat/completions",
  compatibility: ["openai_chat_completions"], models: [{ id: "fixture-local", validated: false }] }] } };

test("automation waits for its machine while manual cloud chat remains available offline", async () => {
  const agent = { getEnvironmentForBud: async () => environment(false) } as never;
  const executor = executorForTest(agent, owned(), () => true, false, undefined, async () => "ready", async () => {});
  assert.equal(await executor.preflight(invocation), "waiting_for_machine");
  assert.equal(await executor.preflight({ ...invocation, origin: "human" }), "ready");
  const absent = executorForTest(agent, async () => null, () => true, false, undefined, async () => "ready");
  await assert.rejects(absent.preflight(invocation), /invocation_authority_lost/);
});

test("an automation runs on a Bud with no machine and waits only while all its machines are offline", async () => {
  let env = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [] });
  const executor = executorForTest({ getEnvironmentForBud: async () => env } as never,
    async () => ({ machines: [] }), () => true, false, undefined, async () => "ready", async () => {});
  // No machine: nothing to wait for. The turn gets the "no machine" environment.
  assert.equal(env.mode, "no_machine");
  assert.equal(await executor.preflight(invocation), "ready");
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
  assert.equal(await executor.preflight(invocation), "ready");
});

test("preflight preserves exact provider and rejects a local model on a machine the Bud is not granted", async () => {
  const agent = { getEnvironmentForBud: async () => environment(true) } as never;
  const executor = executorForTest(agent, owned(), () => false, false, undefined, async () => "ready", async () => {});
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
  const executor = executorForTest(agent, owned(), () => true, false, undefined, async () => "ready");
  assert.deepEqual(await executor.execute(invocation, new AbortController().signal, {
    checkpoint: async () => {}, beforeTool: async () => { dispatched++; }, afterTool: async () => {},
  }), { status: "succeeded" });
  online = false;
  await assert.rejects(guarded.beforeTool({ type: "tool_call", tool: "contacts_search", callId: "call", args: {} }), /selected_execution_unavailable/);
  assert.equal(dispatched, 0);
});

test("healthy advertised local models are reconstructed after service restart", async () => {
  const capabilities = localCapabilities;
  const executor = executorForTest({ getEnvironmentForBud: async () => environment(true) } as never,
    owned(capabilities), provider => provider === "bud_local", false, undefined, async () => "ready");
  assert.equal(await executor.preflight({ ...invocation, model: "machine-local:machine:fixture-local", reasoningEffort: "none" }), "ready");
});

test("a machine-local model runs on the granted machine named in its id, default or not", async () => {
  const machines = (defaultOnline: boolean, secondOnline: boolean) => buildAgentEnvironmentSnapshot({ budId: "bud", machines: [
    { machineId: "machine", name: "Default", os: "test", online: defaultOnline, isDefault: true },
    { machineId: "second", name: "Second", os: "test", online: secondOnline, isDefault: false },
  ] });
  let env = machines(true, true);
  const executor = executorForTest({ getEnvironmentForBud: async () => env } as never,
    owned({}, [{ machineId: "second", capabilities: localCapabilities, isDefault: false }]),
    provider => provider === "bud_local", false, undefined, async () => "ready", async () => {});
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
  const executor = executorForTest({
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
  const executor = executorForTest(agent, owned(), () => true, false,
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
  const executor = executorForTest({ getEnvironmentForBud: async () => environment(true) } as never,
    owned(), () => true, false, undefined, async () => "ready");
  await assert.rejects(executor.preflight({ ...invocation, model: "gpt-5.5" }), { code: "invalid_model" });
});

test("iMessage grants are limited to configured human turns and incoming connection revocation fences tools", async t => {
  const vars = { SENDBLUE_API_KEY: "fixture", SENDBLUE_API_SECRET: "fixture", SENDBLUE_FROM_NUMBER: "+15555550123",
    SENDBLUE_WEBHOOK_SECRET: "x".repeat(32), SENDBLUE_PUBLIC_BASE_URL: "https://bud.example" };
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  let guarded!: AgentExecutionHooks, revoked = false, checked = 0, dispatched = false;
  const agent = { getEnvironmentForBud: async () => environment(true),
    startUserMessage: async (_thread: string, options: { executionHooks: AgentExecutionHooks }) => {
      guarded = options.executionHooks;
      return { completion: Promise.resolve({ status: "succeeded" }) };
    } } as never;
  const executor = executorForTest(agent, owned(), () => true, false,
    undefined, async () => "ready", async () => { checked++; if (revoked) throw new Error("imessage_disconnected"); });
  const lifecycle = { ...hooksForTest(), imessageEnabled: true, beforeTool: async () => { dispatched = true; } };
  await executor.execute(invocation, new AbortController().signal, lifecycle);
  assert.equal(guarded.imessageEnabled, false, "automation cannot grant itself messaging access");
  assert.equal(checked, 0);
  await executor.execute({ ...invocation, origin: "agent" }, new AbortController().signal, lifecycle);
  assert.equal(guarded.imessageEnabled, false, "delegated and forked agents cannot inherit human messaging access");
  assert.equal(checked, 0, "agent-origin inputs are not mistaken for phone replies");
  const human = { ...invocation, origin: "human" as const };
  await executor.execute(human, new AbortController().signal, lifecycle);
  assert.equal(guarded.imessageEnabled, true);
  assert.ok(checked > 0);
  revoked = true;
  await assert.rejects(guarded.beforeTool({ type: "tool_call", tool: "imessage_send", callId: "call", args: { text: "Hi" } }), /imessage_disconnected/);
  assert.equal(dispatched, false);
  revoked = false;
  delete process.env.SENDBLUE_API_KEY;
  await executor.execute(human, new AbortController().signal, lifecycle);
  assert.equal(guarded.imessageEnabled, false, "partial credentials do not expose messaging");
});

function hooksForTest(): AgentExecutionHooks {
  return { checkpoint: async () => {}, beforeTool: async () => {}, afterTool: async () => {} };
}

function executorForTest(...args: ConstructorParameters<typeof ServiceInvocationExecutor>) {
  args[7] ??= { handles: async () => false, execute: async () => { throw new Error("unexpected notification"); } };
  args[8] ??= async () => {};
  return new ServiceInvocationExecutor(...args);
}

test("approved notification runs without an offline computer and never starts the tool agent", async () => {
  let delegated = 0, allowed = true;
  const executor = executorForTest({
    getEnvironmentForBud: async () => { throw new Error("notification must not need machine environment"); },
    startUserMessage: async () => { throw new Error("notification must not start tool-enabled chat"); },
  } as never, owned(), () => true, false, undefined, async () => "ready", async () => {}, {
    handles: async current => { if (!allowed) throw new Error("initiative_authority_lost"); return current.origin === "automation"; },
    execute: async (current, signal, hooks) => {
      assert.equal(current, invocation);
      assert.equal(signal.aborted, false);
      assert.equal(hooks.imessageEnabled, false);
      assert.equal(hooks.googleEnabled, false);
      assert.equal(hooks.budContentEdit, false);
      await assert.rejects(hooks.beforeTool({ type: "tool_call", tool: "imessage_send", callId: "forbidden", args: {} }), /notification_tools_forbidden/);
      await hooks.checkpoint();
      delegated++;
      return { status: "succeeded", reason: "initiative_sent" };
    },
  });
  assert.equal(await executor.preflight(invocation), "ready");
  assert.deepEqual(await executor.execute(invocation, new AbortController().signal, hooksForTest()), { status: "succeeded", reason: "initiative_sent" });
  assert.equal(delegated, 1);
  await assert.rejects(executor.preflight({ ...invocation, model: "machine-local:machine:fixture-local" }), /notification_requires_cloud_model/);
  allowed = false;
  await assert.rejects(executor.execute(invocation, new AbortController().signal, hooksForTest()), /initiative_authority_lost/);
  assert.equal(delegated, 1);
});

test("notification preference learning follows only successful human completion and is awaited within its lease", async () => {
  const human = { ...invocation, origin: "human" as const }, controller = new AbortController();
  let complete!: (value: { status: "succeeded" }) => void, learned!: () => void, entered!: () => void;
  const completion = new Promise<{ status: "succeeded" }>(resolve => { complete = resolve; });
  const learning = new Promise<void>(resolve => { learned = resolve; });
  const learningEntered = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0, settled = false;
  const executor = executorForTest({ getEnvironmentForBud: async () => environment(true),
    startUserMessage: async () => ({ completion }) } as never,
  owned(), () => true, false, undefined, async () => "ready", async () => {}, undefined,
  async (current, signal) => { calls++; assert.equal(current, human); assert.equal(signal, controller.signal); entered(); await learning; });
  const executing = executor.execute(human, controller.signal, hooksForTest()).then(value => { settled = true; return value; });
  await Promise.resolve(); assert.equal(calls, 0);
  complete({ status: "succeeded" }); await learningEntered;
  assert.equal(settled, false, "worker cannot complete its invocation while preference persistence is pending");
  learned(); assert.deepEqual(await executing, { status: "succeeded" }); assert.equal(calls, 1);
});

test("preference failures preserve the reply and nonhuman or unfinished outcomes never learn", async () => {
  let status: "succeeded" | "failed" | "canceled" | "waiting_for_user" = "succeeded", calls = 0;
  const executor = executorForTest({ getEnvironmentForBud: async () => environment(true),
    startUserMessage: async () => ({ completion: Promise.resolve({ status }) }) } as never,
  owned(), () => true, false, undefined, async () => "ready", async () => {}, undefined,
  async () => { calls++; throw new Error("private provider failure"); });
  const signal = new AbortController().signal;
  assert.deepEqual(await executor.execute({ ...invocation, origin: "human" }, signal, hooksForTest()), { status: "succeeded" });
  assert.equal(calls, 1);
  for (const origin of ["automation", "agent"] as const)
    assert.deepEqual(await executor.execute({ ...invocation, origin }, signal, hooksForTest()), { status: "succeeded" });
  for (const outcome of ["failed", "canceled", "waiting_for_user"] as const) {
    status = outcome;
    assert.deepEqual(await executor.execute({ ...invocation, origin: "human" }, signal, hooksForTest()), { status });
  }
  assert.equal(calls, 1);
});
