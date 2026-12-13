import { notifyCliWait } from "./terminal-cli-runtime.js";
import type { AgentExecutionHooks } from "./execution-lifecycle.js";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { parseBrowserCli } from "./browser-cli.js";
import { buildToolArgs, toolNameForConversation } from "./contracts.js";
import { AgentModelRunner } from "./model-runner.js";
import { AgentConversationLoader } from "./conversation-loader.js";
import { AgentService } from "./agent-service.js";
import { AgentRuntimeStateManager } from "../runtime/agent-runtime-state.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import { db } from "../db/client.js";
import { providerRegistry, type CanonicalTool, type CanonicalMessage, type LLMProvider } from "../llm/index.js";

const logger = { info() {}, warn() {}, error() {} };
const context = { threadId: "thread", budId: "bud", machineId: "machine", ownerUserId: "alice", turnId: "turn", signal: new AbortController().signal };
const retired = ["browser_exec", "browser_request_handoff"];

test("stored browser calls replay but cannot be dispatched by a new provider step", () => {
  const runner = new AgentModelRunner({} as never, logger as never, false, false);
  const loader = new AgentConversationLoader();
  for (const name of [...retired, "browser_open", "browser_observe", "browser_act", "browser_close"]) {
    const input = name === "browser_exec" ? {summary: "Inspect the page", code: "console.log(1)"} : { reason: "Sign in" };
    assert.deepEqual(runner.extractToolCalls({ id: "r", content: [], stopReason: "tool_use",
      toolCalls: [{ id: "call", name, input }] }), []);
    if (!retired.includes(name)) continue;
    const stored = Reflect.get(loader, "parseStoredToolDirective").call(loader,
      JSON.stringify({ tool: name, call_id: "call", args: input }));
    assert.equal(stored.callId, "call");
    assert.equal(toolNameForConversation(stored.tool), name);
    assert.deepEqual(buildToolArgs(stored), input);
  }
});

test("browser CLI cells enforce the byte limit and accept only source and a short intent", () => {
  const code = "é".repeat(32768);
  assert.deepEqual(parseBrowserCli({code, summary: " Inspect "}), {code, summary: "Inspect"});
  for (const args of [{code: code + "x"}, {code: " "}, {summary: null}, {summary: " "},
    {summary: "x".repeat(201)}, {owner: "other"}, {request_id: null}]) {
    assert.equal(parseBrowserCli({code: "1", summary: "Read", ...args}), null);
  }
});

async function loopFixture(t: any, responses: Array<Array<{ name: string; input: Record<string, unknown> }> | ((messages: CanonicalMessage[]) => Array<{ name: string; input: Record<string, unknown> }>)>) {
  t.after(() => mock.restoreAll());
  const writes: any[] = [];
  mock.method(db, "execute", async () => [] as never);
  mock.method(db, "insert", () => ({ values: (values: any) => {
    writes.push(values);
    return { returning: async () => [{ ...values, messageId: `message-${writes.length}`, createdAt: new Date() }] };
  } }) as never);
  mock.method(db, "transaction", async (fn: any) => fn({ insert: db.insert.bind(db), execute: db.execute.bind(db), select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [] }) }) }) }) }));
  mock.method(db, "update", () => ({ set: () => ({ where: async () => undefined }) }) as never);
  const runtime = new AgentRuntimeStateManager();
  const environment = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [{ machineId: "machine", name: "Fixture", os: "test", online: true, isDefault: true }] });
  const service = new AgentService({} as never, runtime, logger as never, false, false, undefined, false, false, false);
  Reflect.set(service, "refreshEnvironmentForProviderStep", async () => ({ snapshot: environment, sessionId: null }));
  Reflect.set(service, "compactConversationIfNeeded", async () => null);
  Reflect.set(service, "conversationLoader", { loadWithDiagnostics: async () => ({ messages: [], reconstruction: { mode: "canonical_only" } }) });
  const previous = providerRegistry.getProvider("openai");
  providerRegistry.unregister("openai");
  t.after(() => { providerRegistry.unregister("openai"); if (previous) providerRegistry.register(previous); });
  const requests: CanonicalMessage[][] = [];
  const provider: LLMProvider = {
    name: "openai", supportedModels: ["browser-fixture"], supportsModel: () => true,
    getModelCapabilities: () => ({ supportsVision: false, supportsTools: true, supportsReasoning: false, maxContextTokens: 100000, maxOutputTokens: 1000 }) as never,
    async *invoke(messages, tools: CanonicalTool[]) {
      requests.push(structuredClone(messages));
      assert.equal(tools.some(tool => retired.includes(tool.name)), false);
      yield { type: "message_start", id: `response-${requests.length}` };
      const next = responses[requests.length - 1];
      assert.ok(next, "unexpected extra model step");
      const calls = typeof next === "function" ? next(messages) : next;
      if (calls.length === 0) {
        yield { type: "content_start", index: 0, content_type: "text" };
        yield { type: "text_delta", index: 0, delta: "Fixture completed." };
        yield { type: "content_done", index: 0 };
        yield { type: "message_done", stop_reason: "end_turn" };
        return;
      }
      for (const [index, call] of calls.entries()) yield { type: "tool_use_done", index, id: `call-${requests.length}-${index}`, ...call };
      yield { type: "message_done", stop_reason: "tool_use" };
    },
  };
  providerRegistry.register(provider);
  const events: any[] = [];
  runtime.attachCallback("thread", event => events.push(event));
  runtime.startTurn("thread", "turn", environment);
  const run = (hooks?: Partial<AgentExecutionHooks>) => Reflect.get(service, "runAgentFlow").call(service, { ...context, sessionId: null,
    model: "browser-fixture", modelReasoning: { providerModel: "browser-fixture", reasoningLevel: "none", reasoning: { enabled: false } },
    modelSelection: { model: "browser-fixture", reasoningEffort: "none", source: "explicit_request" },
    environment, controller: new AbortController(), executionHooks: {
      checkpoint: async () => {}, beforeTool: async () => {}, afterTool: async () => {}, ...hooks,
    } });
  return { run, requests, writes, events, runtime, service };
}

test("a parked terminal dispatch wins over racing output and suppresses trailing model calls", async t => {
  const fixture = await loopFixture(t, [[{ name: "terminal_send", input: { text: "script" } },
    { name: "terminal_send", input: { text: "trailing" } }]]);
  let claims = 0;
  Reflect.set(fixture.service, "toolExecutor", {
    async execute(_thread: string, _call: unknown, options: { onDispatched: (detach: () => void) => void }) {
      notifyCliWait("turn"); // No request is on the wire yet.
      assert.equal(claims, 0);
      options.onDispatched(() => {});
      notifyCliWait("turn");
      notifyCliWait("turn");
      return { result: { exitCode: 0 } };
    },
  });
  const outcome = await fixture.run({
    invocation: { id: "turn", workerId: "worker", fence: 1 },
    parkTerminalCliWait: async boundary => {
      claims++;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(boundary.tool, "terminal.send");
      return { handoff_id: "only", viewer_path: "/browser/browser_fixture", client_id: boundary.clientId,
        call_id: boundary.callId, session_id: "browser_fixture", reason: "Sign in", invocation_id: "turn", wait_kind: "agent" };
    },
  });
  assert.equal(outcome.status, "waiting_for_user");
  assert.equal(claims, 1);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.writes.filter(row => row.role === "tool").length, 0);
  const calls = fixture.events.filter(e => e.event === "agent.tool_call").map(e => e.data);
  assert.deepEqual(calls.map(e => e.name), ["terminal.send", "browser_request_handoff"]);
  assert.equal(calls[1].client_id, calls[0].client_id);
  assert.equal(calls[1].args.reason, "Sign in");
  assert.equal(fixture.runtime.getSnapshot("thread").phase, "waiting_for_user");
});

test("background handoff can park before the final provider response is committed", async t => {
  let queued = false;
  const fixture = await loopFixture(t, [() => { queued = true; return []; }]);
  const outcome = await fixture.run({
    parkUserBrowserHandoff: async () => queued ? { handoff_id: "wait", viewer_path: "/browser/browser_fixture",
      client_id: "new", call_id: "late", reason: "Confirm choice" } : null,
  });
  assert.equal(outcome.status, "waiting_for_user");
  assert.equal(fixture.events.filter(e => e.event === "final").length, 0);
  assert.equal(fixture.writes.filter(row => row.role === "assistant").length, 0);
  assert.equal(fixture.runtime.getSnapshot("thread").pending_tool?.client_id, "new");
});

test("REPL cells reach the next provider step and transcript without local page data", async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bud-agent-output-'));
  const child = spawn(process.env.BUD_BROWSER_NODE ?? process.execPath,
    [fileURLToPath(new URL('../../../bud/browser-helper/repl-worker.mjs', import.meta.url)), directory],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(async () => { child.kill(); await rm(directory, {recursive:true, force:true}); });
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const send = (value: unknown) => child.stdin.write(JSON.stringify(value)+'\n');
  let calls = 0;
  const runCell = async (code: string) => {
    const cell_id = String(++calls);
    send({type:'execute', cell_id, code});
    while (true) {
      const next = await lines.next();
      assert.equal(next.done, false, 'worker exited');
      const message = JSON.parse(next.value!);
      if (message.type === 'result') {
        assert.equal(message.ok, true, message.error);
        return {ok:true, outcome:'completed', data:{...message, execution_state:'completed', runtime_generation:'runtime'}};
      }
      // Full source data enters the actual worker; only selected output may leave.
      const data = message.command.action === 'open' ? {target_id:'owned'} :
        {nodes:[{name:'Selected story'},{name:'Retained detail'},{name:'UNEMITTED_SOURCE_DATA'}]};
      send({type:'operation_result', cell_id, operation_id:message.operation_id, ok:true, data});
    }
  };
  const command = (code: string) => ({ name: "terminal_send", input: {
    text: "bud browser exec --file - --json <<'JS'\n" + code + "\nJS",
  } });
  const fixture = await loopFixture(t, [
    [command('var page = await browser.tabs.open("https://example.com"); var snapshot = await page.snapshot(); snapshot.nodes[0].name;')],
    messages => { assert.match(JSON.stringify(messages), /Selected story/); return [command('console.log(snapshot.nodes[1].name)')]; },
    messages => { assert.match(JSON.stringify(messages), /Retained detail/); return []; },
  ]);
  Reflect.set(fixture.service, "toolExecutor", {
    async execute(_thread: string, directive: { text: string; tool: string; callId: string }) {
      const output = JSON.stringify(await runCell(directive.text.split("\n")[1]));
      return { directive, args: {text: directive.text}, summary: "Browser script", outputTruncationReason: null,
        result: {kind: "command", exitCode: 0, output},
        payload: {tool: directive.tool, call_id: directive.callId, output} };
    },
  });
  assert.equal((await fixture.run()).status, 'succeeded');
  assert.equal(calls, 2);
  const nextContext = JSON.stringify(fixture.requests[2]);
  assert.equal(nextContext.match(/Selected story/g)?.length, 1);
  assert.equal(nextContext.match(/Retained detail/g)?.length, 1);
  assert.doesNotMatch(nextContext, /UNEMITTED_SOURCE_DATA/);
  const written = fixture.writes.filter(row => row.role === 'tool');
  assert.equal(written.length, 2);
  assert.ok(written.every(row => row.createdByUserId === 'alice' && /terminal\.send/.test(row.content)));
});
