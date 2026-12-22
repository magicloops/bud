import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { loadInspectionContext } from "../routes/threads/state-loader.js";
import { AGENT_SYSTEM_PROMPT } from "./system-prompt.js";
import { BUILT_IN_SKILLS } from "./skills/index.js";
import { AgentService } from "./agent-service.js";
import { buildAgentEnvironmentInstruction, buildAgentEnvironmentSnapshot } from "./environment.js";
import { sessions, type SessionTracker } from "../ws/session-trackers.js";
import type { AgentExecutionHooks } from "./execution-lifecycle.js";

test("live and idle catalogs exclude both browser tools even on a capable default machine", async t => {
  const budId = randomUUID(), machineId = randomUUID();
  sessions.set(machineId, {
    machineId, sessionId: "device",
    browserCapability: { version: 1, available: true, boot_id: "boot", managed: true, profile_mode: "persistent", semantic_observations: true, repl: true, handoff: true, agent_default_control: true },
    socket: { readyState: 1, OPEN: 1, send() { assert.fail("catalog lookup must not dispatch"); } },
  } as unknown as SessionTracker);
  t.after(() => sessions.delete(machineId));
  const makeService = (durable: boolean) => new AgentService(
    {} as never, {} as never, { info() {}, warn() {}, error() {} } as never,
    false, false, durable ? {} as never : undefined,
  );
  const environment = buildAgentEnvironmentSnapshot({ budId, machines: [{ machineId, name: "Fixture", os: "test", online: true, isDefault: true }] });
  const hooks: AgentExecutionHooks = {
    googleEnabled: true,
    invocation: { id: "invocation", fence: 1, workerId: "worker" },
    async checkpoint() {}, async beforeTool() {}, async afterTool() {},
  };
  const service = makeService(true);
  const live = await service.getContextTools(environment, "thread", "owner", hooks);
  const idle = await service.getContextTools(environment, "thread", "owner");
  assert.deepEqual(live, idle);
  for (const tool of live) assert.doesNotMatch(tool.name, /^(thread_(start|send|stop|wait)|bud_list)$/);
  assert.ok(live.some(tool => tool.name === "terminal_send"));
  for (const tools of [live, idle,
    await makeService(false).getContextTools(environment, "thread", "owner"),
    await service.getContextTools(environment, "thread", "owner", { ...hooks, invocation: undefined }),
    await service.getContextTools(buildAgentEnvironmentSnapshot({ budId, machines: [{ machineId, name: "Fixture", os: "test", online: false, isDefault: true }] }), "thread", "owner", hooks),
    // The machine is connected, but this Bud holds no grant to it.
    await service.getContextTools(buildAgentEnvironmentSnapshot({ budId, machines: [] }), "thread", "owner", hooks),
  ]) {
    for (const tool of tools) assert.doesNotMatch(tool.name, /^(browser_|bud_read$|bud_apply_patch$)/);
  }
  assert.ok(live.some(tool => tool.name === "skill_load"));
  sessions.delete(machineId);
  assert.equal((await service.getContextTools(environment, "thread", "owner", hooks))
    .some(tool => tool.name.startsWith("browser_")), false);
});

test("inspection and live tools agree across grants, reservations and Google configuration", async t => {
  const saved = { googleClientId: config.googleClientId, googleClientSecret: config.googleClientSecret };
  const previous = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
  t.after(() => {
    Object.assign(config, saved);
    if (previous === undefined) delete process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
    else process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = previous;
  });
  Object.assign(config, { googleClientId: "fixture", googleClientSecret: "fixture" });
  const first = { machineId: "m", name: "Mac", os: "macos", online: true, isDefault: true };
  const down = { ...first, online: false };
  const second = { ...first, machineId: "s", name: "Server", isDefault: false };
  for (const machines of [[], [down], [first], [down, second]]) {
    const env = buildAgentEnvironmentSnapshot({ budId: "bud", machines });
    for (const origin of ["human", "automation", "agent"]) {
      const service = new AgentService({} as never, {} as never, {} as never, false, false, {
        async reservedContext(owner: string, thread: string) {
          assert.deepEqual([owner, thread], ["owner", "thread"]);
          return { origin, model: "reserved", reasoningEffort: "high" };
        },
      } as never);
      service.getEnvironmentForBud = async () => env;
      for (const google of [false, true]) {
        process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = google ? "fixture" : "";
        const inspected = await loadInspectionContext("owner", { budId: "bud", threadId: "thread" } as never, service);
        assert.equal(inspected.thread.modelId, "reserved");
        const live = await service.getContextTools(env, "thread", "owner", {
          invocation: { id: "inv", workerId: "worker", fence: 1 }, googleEnabled: origin === "human",
          async checkpoint() {}, async beforeTool() {}, async afterTool() {},
        });
        assert.deepEqual(inspected.tools, live);
        const names = live.map(tool => tool.name);
        assert.equal(new Set(names).size, names.length);
        assert.deepEqual(names.sort(), [
          "ask_user_questions", "skill_load",
          ...(machines.some(m => m.online)
            ? ["terminal_send", "terminal_observe", "terminal_wait", "terminal_open", "terminal_close", "terminal_list"] : []),
          ...(origin === "human" && google ? ["google_call", "google_search_tools"] : []),
        ].sort());
      }
    }
  }
});

test("prompt and skills use current names and keep safety guidance before skill loading", () => {
  for (const text of [AGENT_SYSTEM_PROMPT, ...BUILT_IN_SKILLS.map(skill => skill.body)]) {
    assert.doesNotMatch(text, /multi_tool_use\.parallel|terminal\.(send|observe|wait|list|open|close)\b|\bbud_(read|apply_patch)\b/);
  }
  assert.match(AGENT_SYSTEM_PROMPT, /open_command.*input/);
  assert.match(AGENT_SYSTEM_PROMPT, /first send restarts.*without typing/);
  assert.match(AGENT_SYSTEM_PROMPT, /original receipt/);
  assert.match(AGENT_SYSTEM_PROMPT, /pinned root.*when ready/);
  const env = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [
    { machineId: "m", name: "Mac", os: "macos", online: true, isDefault: true, cliAvailable: false },
  ] });
  assert.equal(env.tools.terminal, "available");
  assert.equal(env.machines[0].cli_available, false);
  assert.match(buildAgentEnvironmentInstruction(env)!, /matching daemon.*fresh terminal/);
});
