import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { AgentService } from "./agent-service.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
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
    false, false, durable ? {} as never : undefined, false, false, false,
  );
  const environment = buildAgentEnvironmentSnapshot({ budId, machines: [{ machineId, name: "Fixture", os: "test", online: true, isDefault: true }] });
  const hooks: AgentExecutionHooks = {
    googleEnabled: true,
    invocation: { id: "invocation", fence: 1, workerId: "worker" },
    // A turn the user started can change its Bud's own files, as the idle catalog assumes.
    budContentEdit: true,
    async checkpoint() {}, async beforeTool() {}, async afterTool() {},
    // A turn the user started can ask for a data source, as the idle catalog assumes.
    async parkSourceRequest() { throw new Error("catalog lookup must not park"); },
    // And any durable turn can wait on another thread.
    async registerThreadWait() { throw new Error("catalog lookup must not register a wait"); },
  };
  const service = makeService(true);
  const live = await service.getContextTools(environment, "thread", "owner", hooks);
  const idle = await service.getContextTools(environment, "thread", "owner");
  assert.deepEqual(live, idle);
  assert.ok(live.some(tool => tool.name === "terminal_send"));
  for (const tools of [live, idle,
    await makeService(false).getContextTools(environment, "thread", "owner"),
    await service.getContextTools(environment, "thread", "owner", { ...hooks, invocation: undefined }),
    await service.getContextTools(buildAgentEnvironmentSnapshot({ budId, machines: [{ machineId, name: "Fixture", os: "test", online: false, isDefault: true }] }), "thread", "owner", hooks),
    // The machine is connected, but this Bud holds no grant to it.
    await service.getContextTools(buildAgentEnvironmentSnapshot({ budId, machines: [] }), "thread", "owner", hooks),
  ]) assert.equal(tools.some(tool => tool.name.startsWith("browser_")), false);
  sessions.delete(machineId);
  assert.equal((await service.getContextTools(environment, "thread", "owner", hooks))
    .some(tool => tool.name.startsWith("browser_")), false);
});
