import { InvalidModelSelectionError } from "../llm/reasoning-policy.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { InvocationWorker } from "./invocation-worker.js";
import { InvocationError, type Invocation } from "./invocation-repository.js";
import type { AgentExecutionHooks } from "./execution-lifecycle.js";

const invocation = { id: "inv", threadId: "thread", createdByUserId: "owner", fence: 1, workerId: "worker" } as Invocation;
const directive = { type: "tool_call", tool: "contacts_search", callId: "call", args: {} } as const;

test("wake fills free slots and completion refills without another timer tick", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: string[] = [];
  const pending = Array.from({length: 6}, (_, i) => ({...invocation, id: `inv-${i}`, threadId: `thread-${i}`}));
  const releases: (() => void)[] = [];
  const repo = {...repository(events), claim: async () => { events.push('claim'); return pending.shift() ?? null; }};
  const worker = new InvocationWorker({preflight: async () => 'ready', execute: async () => {
    await new Promise<void>(resolve => releases.push(resolve));
    return {status: 'succeeded'};
  }}, repo);
  worker.start();
  for (let i = 0; i < 20; i++) worker.wake();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(releases.length, 4);
  assert.equal(pending.length, 2);
  assert.equal(events.filter(e => e === 'recover').length, 1);
  releases[0]();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(releases.length, 5);
  // Stop before releasing remaining tasks so no new execution can begin.
  const stopping = worker.stop();
  releases.slice(1).forEach(release => release());
  await stopping;
  assert.equal(pending.length, 1);
});

test("empty wakes do not spin and an admission hint claims before fallback", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: string[] = [];
  let eligible: Invocation | null = null;
  let executions = 0;
  const worker = new InvocationWorker({preflight: async () => 'ready', execute: async () => {
    executions++; return {status:'succeeded'};
  }}, {...repository(events), claim: async () => { events.push('claim'); const row = eligible; eligible = null; return row; }});
  worker.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(events.filter(e => e === 'claim').length, 1);
  eligible = invocation;
  worker.wake();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(executions, 1);
  assert.ok(events.filter(e => e === 'claim').length <= 4);
  await worker.stop();
});
function repository(events: string[]) {
  return {
    recoverExpired: async () => { events.push("recover"); return 0; },
    expireQueued: async () => { events.push("expire"); return 0; },
    claim: async () => { events.push("claim"); return invocation; },
    heartbeat: async () => { events.push("fence"); },
    start: async () => { events.push("running"); },
    defer: async (_row: unknown, status: string) => { events.push(status); },
    recordAction: async () => { events.push("intent"); return {} as never; },
    parkQuestion: async () => { events.push("park"); },
    parkTerminalCliWait: async () => { events.push("park_permission"); return { permission: "app.request", request: { request_id: "request" } } as never; },
    prepareQuestionContinuation: async () => { events.push("restore"); return []; },
    completeAction: async (_row: unknown, _call: string, evidence: unknown) => { events.push("evidence"); assert.doesNotMatch(JSON.stringify(evidence), /private contact/); },
    finish: async (_row: unknown, status: string) => { events.push(status); },
  };
}

test("invocation worker fences dispatch and stores evidence before completion", async () => {
  const events: string[] = [];
  const worker = new InvocationWorker({
    preflight: async () => "ready",
    execute: async (_row, signal, hooks) => {
      assert.equal(signal.aborted, false);
      await hooks.checkpoint();
      await hooks.beforeTool(directive);
      events.push("dispatch");
      await hooks.afterTool(directive, { result: { kind: "personal_data" }, payload: { private: "private contact" } } as never, "message-id");
      return { status: "succeeded" };
    },
  }, repository(events));
  assert.equal(await worker.runOnce(), true);
  assert.ok(events.indexOf("intent") < events.indexOf("dispatch"));
  assert.ok(events.indexOf("dispatch") < events.indexOf("evidence"));
  assert.ok(events.indexOf("evidence") < events.indexOf("succeeded"));
});

test("unavailable selected model releases lease without execution or fallback", async () => {
  const events: string[] = [];
  const worker = new InvocationWorker({ preflight: async () => "waiting_for_model", execute: async () => { throw new Error("must not execute"); } }, repository(events));
  await worker.runOnce();
  assert.ok(events.includes("waiting_for_model"));
  assert.ok(!events.includes("running"));
  assert.ok(!events.includes("failed"));
});

test("lease loss aborts executor and prevents later dispatch", async () => {
  const events: string[] = [];
  const repo = repository(events);
  let owned = true;
  repo.heartbeat = async () => { if (!owned) throw new Error("lease_lost"); };
  const worker = new InvocationWorker({ preflight: async () => "ready", execute: async (_row, signal, hooks: AgentExecutionHooks) => {
    owned = false;
    await assert.rejects(hooks.beforeTool(directive), /lease_lost/);
    assert.equal(signal.aborted, true);
    await assert.rejects(hooks.checkpoint(), /lease_lost/);
    throw new Error("lease_lost");
  } }, repo);
  await worker.runOnce();
  assert.ok(!events.includes("intent"));
  assert.ok(events.includes("needs_review"));
});

test("shutdown racing with claim does not launch newly claimed work", async () => {
  const events: string[] = [];
  const repo = repository(events);
  let release!: (row: Invocation) => void;
  let claimed!: () => void;
  const claimStarted = new Promise<void>(resolve => { claimed = resolve; });
  repo.claim = async () => { claimed(); return new Promise<Invocation>(resolve => { release = resolve; }); };
  const worker = new InvocationWorker({ preflight: async () => { throw new Error("must not preflight"); }, execute: async () => { throw new Error("must not execute"); } }, repo);
  const running = worker.runOnce();
  await claimStarted;
  await worker.stop();
  release(invocation);
  assert.equal(await running, true);
  assert.ok(!events.includes("running"));
  assert.ok(!events.includes("failed"));
});

test("a parked question releases the worker without completing or renewing its invocation", async () => {
  const events: string[] = [];
  const repo = repository(events);
  repo.heartbeat = async () => { assert.ok(!events.includes("park")); events.push("fence"); };
  const worker = new InvocationWorker({ preflight: async () => "ready", execute: async (_row, _signal, hooks) => {
    const question = { ...directive, tool: "ask_user_questions", request: {} } as never;
    await hooks.beforeTool(question);
    assert.ok(hooks.parkQuestion);
    await hooks.parkQuestion(question, "question-id");
    return { status: "waiting_for_user" };
  } }, repo);
  await worker.runOnce();
  assert.equal(events.at(-1), "park");
  assert.ok(!events.includes("succeeded"));
  assert.ok(!events.includes("failed"));
});


test("pause winning after preflight defers without execution or failure", async () => {
  const events: string[] = [];
  const repo = repository(events);
  repo.start = async () => { throw new InvocationError("automation_paused"); };
  const worker = new InvocationWorker({ preflight: async () => "ready", execute: async () => {
    events.push("executed"); return { status: "succeeded" };
  } }, repo);
  await worker.runOnce();
  assert.equal(events.at(-1), "retry_wait");
  assert.ok(!events.includes("executed"));
  assert.ok(!events.includes("failed"));
});

test("a parked app permission releases execution without renewing or completing", async () => {
  const events: string[] = [];
  const repo = repository(events);
  repo.claim = async () => ({ ...invocation, origin: "human" as const });
  repo.heartbeat = async () => { assert.ok(!events.includes("park_permission")); events.push("fence"); };
  const worker = new InvocationWorker({ preflight: async () => "ready", execute: async (_row, _signal, hooks) => {
    assert.ok(hooks.parkTerminalCliWait);
    const request = await hooks.parkTerminalCliWait({ callId: "call", clientId: "client", tool: "terminal.send" });
    assert.ok(request && "permission" in request);
    assert.equal(request.request.request_id, "request");
    return { status: "waiting_for_user" };
  } }, repo);
  await worker.runOnce();
  assert.equal(events.at(-1), "park_permission");
  assert.ok(!events.includes("succeeded"));
  assert.ok(!events.includes("failed"));
});

test("unavailable model records an actionable failure before running", async () => {
  const events: string[] = [];
  let outcome: string | undefined;
  const repo = { ...repository(events), finish: async (_row: unknown, status: string, code?: string) => {
    events.push(status); outcome = code;
  } };
  await new InvocationWorker({
    preflight: async () => { throw new InvalidModelSelectionError("gpt-5.5"); },
    execute: async () => { throw new Error("must not execute"); },
  }, repo).runOnce();
  assert.equal(outcome, "invalid_model");
  assert.ok(!events.includes("running"));
});

test("a CLI browser park stops heartbeats before committing the new fence", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: string[] = [];
  const worker = new InvocationWorker({ preflight: async () => "ready", execute: async (_row, signal, hooks) => {
    const wait = await hooks.parkTerminalCliWait!({ tool: "terminal.send", callId: "call", clientId: "client" });
    assert.ok(wait && "handoff_id" in wait);
    assert.equal(wait.handoff_id, "help");
    assert.equal(signal.aborted, false);
    return { status: "waiting_for_user" };
  } }, {
    ...repository(events),
    claim: async () => ({ ...invocation, origin: "human" as const }),
    parkTerminalCliWait: async () => {
      events.push("parking");
      t.mock.timers.tick(15_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      return { handoff_id: "help", viewer_path: "/browser/session", client_id: "client", call_id: "call",
        session_id: "session", reason: "Sign in", invocation_id: "inv", wait_kind: "agent" };
    },
  });
  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(events.slice(events.indexOf("parking")), ["parking"]);
});
