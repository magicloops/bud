import assert from "node:assert/strict";
import test from "node:test";
import { TerminalSessionManager } from "./terminal-session-manager.js";
import type { TerminalSession } from "./terminal/session-types.js";

function createLogger() {
  return {
    info() {
      // noop
    },
    warn() {
      // noop
    },
    error() {
      // noop
    },
  };
}

type EmittedEvent = { event: string; data: Record<string, unknown>; id?: string };

function createManager(events: EmittedEvent[] = []) {
  return new TerminalSessionManager(
    createLogger() as never,
    {
      emit(_sessionId: string, event: EmittedEvent) {
        events.push(event);
      },
    } as never,
  );
}

function createSession(overrides: Partial<TerminalSession> = {}): TerminalSession {
  return {
    sessionId: "sess_test",
    threadId: "thread-1",
    machineId: "machine-1",
    instanceId: null,
    handle: "t1",
    isDefault: true,
    label: null,
    closedAt: null,
    lostAt: null,
    lostReason: null,
    state: "ready",
    cols: 200,
    rows: 50,
    cwd: null,
    createdAt: new Date("2026-05-01T19:00:00.000Z"),
    startedAt: null,
    lastActivityAt: new Date("2026-05-01T20:00:00.000Z"),
    outputLogBytes: 0,
    createdByUserId: "user-1",
    tenantId: null,
    ...overrides,
  };
}

function stubSessionStore(
  manager: TerminalSessionManager,
  session: TerminalSession | null,
  extras: Record<string, unknown> = {},
) {
  Reflect.set(manager, "sessionStore", {
    async getSession() {
      return session;
    },
    async updateStatus() {
      // noop
    },
    async updateCwd() {
      // noop
    },
    async markClosed() {
      // noop
    },
    ...extras,
  });
}

test("mode_changed events update the session runtime context and forward to SSE", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManager(events);
  stubSessionStore(manager, createSession());

  await manager.handleTerminalEvent("machine-1", "sess_test", {
    event: "mode_changed",
    data: { mode: "tui", integration: "osc133" },
    ts: 1731,
  });

  const context = manager.getSessionContext("sess_test");
  assert.equal(context.mode, "tui");
  assert.equal(context.integration, "osc133");

  assert.equal(events.length, 1);
  assert.equal(events[0]?.event, "terminal.event");
  assert.deepEqual(events[0]?.data, {
    session_id: "sess_test",
    event: "mode_changed",
    data: { mode: "tui", integration: "osc133" },
    ts: 1731,
  });
  assert.equal(events[0]?.id, undefined);
});

test("prompt_ready events store the latest cwd on runtime state and DB", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManager(events);
  const cwdWrites: Array<{ sessionId: string; cwd: string }> = [];
  stubSessionStore(manager, createSession(), {
    async updateCwd(sessionId: string, cwd: string) {
      cwdWrites.push({ sessionId, cwd });
    },
  });

  await manager.handleTerminalEvent("machine-1", "sess_test", {
    event: "prompt_ready",
    data: { cwd: "/Users/adam/bud" },
    ts: 1731,
  });

  assert.equal(manager.getSessionContext("sess_test").cwd, "/Users/adam/bud");
  assert.deepEqual(cwdWrites, [{ sessionId: "sess_test", cwd: "/Users/adam/bud" }]);
  assert.equal(events[0]?.event, "terminal.event");
});

test("unknown terminal_event values are ignored for processing but still forwarded", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManager(events);
  stubSessionStore(manager, createSession());

  await manager.handleTerminalEvent("machine-1", "sess_test", {
    event: "hologram_ready",
    data: { anything: true },
    ts: 1731,
  });

  assert.equal(manager.getSessionContext("sess_test").mode, "unknown");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.data.event, "hologram_ready");
});

test("child_exited closes the session locally and rejects pending requests", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManager(events);
  let markedClosed = 0;
  stubSessionStore(manager, createSession(), {
    async markClosed() {
      markedClosed += 1;
    },
  });
  let rejected: string | null = null;
  Reflect.set(manager, "requestDispatcher", {
    rejectPendingRequestsForSession(_sessionId: string, reason: string) {
      rejected = reason;
      return 1;
    },
  });

  await manager.handleTerminalEvent("machine-1", "sess_test", {
    event: "child_exited",
    data: { exit_code: 0 },
    ts: 1731,
  });

  assert.equal(markedClosed, 1);
  assert.equal(rejected, "session_closed");
  const statusEvent = events.find((event) => event.event === "terminal.status");
  assert.deepEqual(statusEvent?.data, { state: "closed", reason: "child_exited" });
  const forwarded = events.find((event) => event.event === "terminal.event");
  assert.equal(forwarded?.data.event, "child_exited");
});

test("command_started and command_finished persist owner-stamped command rows", async () => {
  const manager = createManager();
  stubSessionStore(manager, createSession());
  const started: unknown[] = [];
  const finished: unknown[] = [];
  Reflect.set(manager, "commandStore", {
    async recordCommandStarted(session: TerminalSession, event: unknown) {
      started.push({ owner: session.createdByUserId, event });
    },
    async recordCommandFinished(session: TerminalSession, event: unknown) {
      finished.push({ owner: session.createdByUserId, event });
    },
  });

  await manager.handleTerminalEvent("machine-1", "sess_test", {
    event: "command_started",
    data: { command_id: "cmd_1", output_byte_start: 16384 },
    ts: 1_700_000_000_000,
  });
  await manager.handleTerminalEvent("machine-1", "sess_test", {
    event: "command_finished",
    data: {
      command_id: "cmd_1",
      exit_code: 1,
      duration_ms: 2311,
      output_byte_start: 16384,
      output_byte_end: 18101,
    },
    ts: 1_700_000_002_311,
  });

  assert.deepEqual(started, [
    {
      owner: "user-1",
      event: { commandId: "cmd_1", outputByteStart: 16384, ts: 1_700_000_000_000 },
    },
  ]);
  assert.deepEqual(finished, [
    {
      owner: "user-1",
      event: {
        commandId: "cmd_1",
        exitCode: 1,
        durationMs: 2311,
        outputByteStart: 16384,
        outputByteEnd: 18101,
        ts: 1_700_000_002_311,
      },
    },
  ]);
});

test("terminal frames from a machine that does not own the session are dropped", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManager(events);
  stubSessionStore(manager, createSession({ machineId: "machine-owner" }));

  let outputIngested = 0;
  Reflect.set(manager, "outputStore", {
    async handleTerminalOutput() {
      outputIngested += 1;
    },
    getLastOffset() {
      return 0;
    },
    clearSessionCache() {
      // noop
    },
  });
  let sendResults = 0;
  let observeResults = 0;
  Reflect.set(manager, "requestDispatcher", {
    async handleSendResult() {
      sendResults += 1;
    },
    async handleObserveResult() {
      observeResults += 1;
    },
    noteOutputObserved() {
      // noop
    },
  });

  await manager.handleTerminalOutput("machine-intruder", "sess_test", {
    data: Buffer.from("stolen").toString("base64"),
    byte_offset: 0,
  });
  await manager.handleTerminalEvent("machine-intruder", "sess_test", {
    event: "prompt_ready",
    data: { cwd: "/tmp" },
    ts: 1731,
  });
  await manager.handleSendResult("machine-intruder", "sess_test", {
    requestId: "send_1",
    dispatched: true,
    outcome: null,
    error: null,
  });
  await manager.handleObserveResult("machine-intruder", "sess_test", {
    requestId: "obs_1",
    view: "screen",
    output: "",
    linesCaptured: 0,
    error: null,
  });
  await manager.handleTerminalStatus("machine-intruder", "sess_test", { state: "ready" });

  assert.equal(outputIngested, 0);
  assert.equal(sendResults, 0);
  assert.equal(observeResults, 0);
  assert.equal(events.length, 0);
  assert.equal(manager.getSessionContext("sess_test").cwd, null);

  // The owning machine's frames still flow.
  await manager.handleTerminalOutput("machine-owner", "sess_test", {
    data: Buffer.from("ok").toString("base64"),
    byte_offset: 0,
  });
  assert.equal(outputIngested, 1);
});

test("terminal frames for unknown sessions are dropped", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManager(events);
  stubSessionStore(manager, null);

  let ingested = 0;
  Reflect.set(manager, "outputStore", {
    async handleTerminalOutput() {
      ingested += 1;
    },
  });

  await manager.handleTerminalOutput("machine-1", "sess_missing", {
    data: Buffer.from("x").toString("base64"),
    byte_offset: 0,
  });

  assert.equal(ingested, 0);
  assert.equal(events.length, 0);
});

test("getPathContextForSession returns cached cwd metadata without daemon access", async () => {
  const manager = createManager();
  stubSessionStore(
    manager,
    createSession({ cwd: "/Users/adam/bud/service" }),
  );

  assert.deepEqual(await manager.getPathContextForSession("sess_test"), {
    schema: "terminal_cwd_v1",
    source: "terminal_runtime_cache",
    reported_by: "prompt_ready_osc7",
    terminal_session_id: "sess_test",
    terminal: "t1",
    machine_id: "machine-1",
    host_cwd: "/Users/adam/bud/service",
    captured_at: "2026-05-01T20:00:00.000Z",
  });
});

test("ensureSession forwards the stored end offset as resume_from_offset", async () => {
  const manager = createManager();
  const ensureCalls: Array<{ sessionId: string; options: unknown }> = [];
  Reflect.set(manager, "sessionStore", {
    async ensureSession(sessionId: string, options: unknown) {
      ensureCalls.push({ sessionId, options });
      return { ok: true, resumed: false, created: true };
    },
  });
  Reflect.set(manager, "outputStore", {
    async getStoredEndOffset(sessionId: string) {
      assert.equal(sessionId, "sess_test");
      return 84213;
    },
  });

  const result = await manager.ensureSession("sess_test");
  assert.equal(result.ok, true);
  assert.deepEqual(ensureCalls, [
    { sessionId: "sess_test", options: { resumeFromOffset: 84213 } },
  ]);
});

function createGridHarness(session: TerminalSession | null = createSession()) {
  const emitted: Array<{ event: EmittedEvent; options?: { buffer?: boolean } }> = [];
  const sentFrames: Array<Record<string, unknown>> = [];
  const manager = new TerminalSessionManager(
    createLogger() as never,
    {
      emit(_sessionId: string, event: EmittedEvent, options?: { buffer?: boolean }) {
        emitted.push({ event, options });
      },
    } as never,
    {
      sendFrameToMachine(_machineId: string, payload: Record<string, unknown>) {
        sentFrames.push(payload);
        return true;
      },
      isMachineOnline() {
        return true;
      },
      getTransportStatus() {
        return { online: true } as never;
      },
    } as never,
  );
  stubSessionStore(manager, session);
  return { manager, emitted, sentFrames };
}

test("terminal_grid frames forward to SSE unbuffered with ownership enforced", async () => {
  const { manager, emitted } = createGridHarness();

  await manager.handleTerminalGrid("machine-1", "sess_test", {
    generation: 3,
    full: false,
    cols: 120,
    rows: 40,
    alt_screen: false,
    cursor: { row: 1, col: 2, visible: true },
    dirty_rows: [{ row: 1, runs: [{ t: "hello" }] }],
    scrollback_push: [],
    scrollback_dropped: 0,
  });

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]?.event.event, "terminal.grid");
  assert.equal(emitted[0]?.event.data.generation, 3);
  assert.equal(emitted[0]?.event.data.session_id, "sess_test");
  assert.deepEqual(emitted[0]?.options, { buffer: false }, "grid frames must not enter the replay buffer");

  // A non-owning machine's grid frames are dropped.
  await manager.handleTerminalGrid("machine-intruder", "sess_test", { generation: 4 });
  assert.equal(emitted.length, 1);
});

test("grid viewer refcount sends watch enable on first viewer and disable on last", async () => {
  const { manager, sentFrames } = createGridHarness();

  await manager.addGridViewer("sess_test");
  await manager.addGridViewer("sess_test");
  // Every join re-arms: a viewer joining an already-watched session needs a
  // fresh full frame (the daemon cannot target one SSE connection).
  assert.equal(sentFrames.length, 2);
  assert.equal(sentFrames[0]?.type, "terminal_grid_watch");
  assert.equal(sentFrames[0]?.enabled, true);
  assert.equal(sentFrames[0]?.session_id, "sess_test");
  assert.equal(sentFrames[1]?.enabled, true);
  assert.equal(manager.hasGridViewers("sess_test"), true);

  await manager.removeGridViewer("sess_test");
  assert.equal(sentFrames.length, 2, "1 viewer remains — no disable yet");

  await manager.removeGridViewer("sess_test");
  assert.equal(sentFrames.length, 3);
  assert.equal(sentFrames[2]?.enabled, false);
  assert.equal(manager.hasGridViewers("sess_test"), false);

  // Underflow is inert.
  await manager.removeGridViewer("sess_test");
  assert.equal(sentFrames.length, 3);
});

test("ready status re-arms the grid watch while viewers exist", async () => {
  const { manager, sentFrames } = createGridHarness();

  await manager.handleTerminalStatus("machine-1", "sess_test", { state: "ready" });
  assert.equal(sentFrames.length, 0, "no viewers — no watch traffic");

  await manager.addGridViewer("sess_test");
  assert.equal(sentFrames.length, 1);

  // A daemon re-ensure/reconnect reports ready again: watch state died with
  // the old attachment, so the service re-arms.
  await manager.handleTerminalStatus("machine-1", "sess_test", { state: "ready" });
  assert.equal(sentFrames.length, 2);
  assert.equal(sentFrames[1]?.enabled, true);

  await manager.handleTerminalStatus("machine-1", "sess_test", { state: "closed" });
  assert.equal(sentFrames.filter((frame) => frame.type === "terminal_grid_watch").length, 2, "non-ready statuses do not re-arm");
  // A close the daemon announced without proof is answered with a request for a confirmed one.
  assert.deepEqual(sentFrames.filter((frame) => frame.type === "terminal_close").map((frame) => frame.session_id), ["sess_test"]);
});

test("terminal_output SSE emission stays in byte order when an earlier frame's async work finishes later", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManager(events);
  stubSessionStore(manager, createSession());
  Reflect.set(manager, "outputStore", {
    async handleTerminalOutput(
      _sessionId: string,
      payload: { byte_offset?: number },
    ) {
      const offset = payload.byte_offset ?? 0;
      // Simulate DB latency variance: the FIRST frame resolves slower.
      await new Promise((resolve) => setTimeout(resolve, offset === 0 ? 30 : 1));
      events.push({ event: "terminal.output", data: { byte_offset: offset } });
    },
  });

  // Gateways dispatch frames concurrently (`void handleIncoming`) — model that
  // by NOT awaiting the first call before issuing the second.
  const first = manager.handleTerminalOutput("machine-1", "sess_test", {
    byte_offset: 0,
    data: "QUFB",
  } as never);
  const second = manager.handleTerminalOutput("machine-1", "sess_test", {
    byte_offset: 3,
    data: "QkJC",
  } as never);
  await Promise.all([first, second]);

  const offsets = events
    .filter((e) => e.event === "terminal.output")
    .map((e) => e.data.byte_offset);
  assert.deepEqual(offsets, [0, 3], "live SSE must emit in byte order, not completion order");
});

// --- Lost terminals (plan/bud-agent-architecture/phase-1b-lost-terminals.md) ---

function createManagerWithTransport(events: EmittedEvent[], frames: Array<Record<string, unknown>>, online = () => true) {
  return new TerminalSessionManager(
    createLogger() as never,
    { emit(_sessionId: string, event: EmittedEvent) { events.push(event); } } as never,
    {
      isMachineOnline: () => online(),
      sendFrameToMachine: (_machineId: string, frame: Record<string, unknown>) => {
        if (!online()) return false;
        frames.push(frame);
        return true;
      },
      getTransportStatus: () => ({}),
    } as never,
  );
}

/** A store double whose one row can be marked lost and restarted. */
function lostAwareStore(session: TerminalSession) {
  const calls: string[] = [];
  return {
    calls,
    store: {
      async getSession() { return session; },
      async updateStatus(_id: string, payload: { state: string }) { calls.push(`status:${payload.state}`); },
      async markLost(_id: string, reason: "machine_restarted" | "holder_gone") {
        if (session.closedAt || session.state === "lost") return false;
        calls.push(`lost:${reason}`);
        session.state = "lost";
        session.lostReason = reason;
        session.lostAt = new Date();
        return true;
      },
      async beginRestart() {
        if (session.state !== "lost") return null;
        calls.push("beginRestart");
        Object.assign(session, { state: "pending", lostAt: null, lostReason: null, startedAt: null });
        return session;
      },
      async ensureSession() {
        calls.push("ensure");
        return { ok: true, resumed: false, created: true };
      },
      async listStartedSessionIdsForMachine() { return ["sess_test", "sess_gone", "sess_also_gone"]; },
    },
  };
}

test("a `lost` status keeps the terminal open, fails what was waiting on it and tells viewers why", async () => {
  const events: EmittedEvent[] = [];
  const frames: Array<Record<string, unknown>> = [];
  const manager = createManagerWithTransport(events, frames);
  const session = createSession({ startedAt: new Date() });
  const { store, calls } = lostAwareStore(session);
  Reflect.set(manager, "sessionStore", store);
  Reflect.set(manager, "outputStore", { getLastOffset: () => 0, getStoredEndOffset: async () => 0, clearSessionCache() {} });

  const waiting = manager.observeTerminal("sess_test", { view: "screen" });
  const rejected = assert.rejects(waiting, /terminal_lost/);
  await new Promise((resolve) => setImmediate(resolve));
  await manager.handleTerminalStatus("machine-1", "sess_test", { state: "lost", info: { reason: "machine_restarted" } });
  await rejected;

  assert.deepEqual(calls, ["lost:machine_restarted"], "the generic status update is not applied");
  assert.deepEqual(events.at(-1), { event: "terminal.status", data: { state: "lost", info: { reason: "machine_restarted" } } });

  // Nothing more is sent to the machine for it, and each caller is told at once.
  const sent = frames.length;
  await assert.rejects(manager.observeTerminal("sess_test"), /terminal_lost/);
  await assert.rejects(manager.sendInteraction("sess_test", { text: "ls", submit: true }), /terminal_lost/);
  assert.deepEqual(await manager.sendInput("sess_test", Buffer.from("x")), { ok: false, error: "terminal_lost" });
  assert.deepEqual(await manager.sendResize("sess_test", 80, 24), { ok: false, error: "terminal_lost" });
  assert.equal(frames.length, sent);

  // A repeat changes nothing and emits nothing.
  const emitted = events.length;
  await manager.handleTerminalStatus("machine-1", "sess_test", { state: "lost", info: { reason: "holder_gone" } });
  assert.equal(events.length, emitted);
  assert.equal(session.lostReason, "machine_restarted");
});

test("`session_not_found` from the daemon marks the terminal lost and fails the request as terminal_lost", async () => {
  const events: EmittedEvent[] = [];
  const frames: Array<Record<string, unknown>> = [];
  const manager = createManagerWithTransport(events, frames);
  const session = createSession({ startedAt: new Date() });
  const { store, calls } = lostAwareStore(session);
  Reflect.set(manager, "sessionStore", store);
  Reflect.set(manager, "outputStore", { getLastOffset: () => 0, getStoredEndOffset: async () => 0, clearSessionCache() {} });

  const waiting = manager.observeTerminal("sess_test", { view: "screen" });
  const rejected = assert.rejects(waiting, /terminal_lost/);
  await new Promise((resolve) => setImmediate(resolve));
  const requestId = frames.at(-1)?.request_id as string;
  // What a daemon without `terminal_session_report` sends: the error alone.
  await manager.handleObserveResult("machine-1", "sess_test", {
    requestId, view: "screen", output: "", linesCaptured: 0, error: "session_not_found",
  });
  await rejected;
  assert.deepEqual(calls, ["lost:holder_gone"]);
  assert.equal(session.state, "lost");
});

test("a lost status for a closed terminal is ignored", async () => {
  const events: EmittedEvent[] = [];
  const manager = createManagerWithTransport(events, []);
  const { store, calls } = lostAwareStore(createSession({ state: "closed", closedAt: new Date() }));
  Reflect.set(manager, "sessionStore", store);
  await manager.handleTerminalStatus("machine-1", "sess_test", { state: "lost", info: { reason: "holder_gone" } });
  assert.deepEqual(calls, []);
  assert.deepEqual(events, []);
});

test("on connect, each started terminal the machine did not report is asked for with an attach-only ensure", async () => {
  const frames: Array<Record<string, unknown>> = [];
  const manager = createManagerWithTransport([], frames);
  Reflect.set(manager, "sessionStore", lostAwareStore(createSession()).store);

  assert.equal(await manager.reconcileReportedSessions("machine-1" as never, ["sess_test", "sess_unknown_to_service"]), 2);
  assert.deepEqual(frames.map((frame) => [frame.type, frame.session_id, frame.mode]), [
    ["terminal_ensure", "sess_gone", "attach"],
    ["terminal_ensure", "sess_also_gone", "attach"],
  ]);
  frames.length = 0;
  assert.equal(await manager.reconcileReportedSessions("machine-1" as never, ["sess_test", "sess_gone", "sess_also_gone"]), 0);
  assert.deepEqual(frames, []);
});

test("restartTerminal starts a shell only for a lost terminal on an online machine", async () => {
  const events: EmittedEvent[] = [];
  let online = true;
  const manager = createManagerWithTransport(events, [], () => online);
  const session = createSession({ state: "ready", startedAt: new Date() });
  const { store, calls } = lostAwareStore(session);
  Reflect.set(manager, "sessionStore", store);
  Reflect.set(manager, "outputStore", { getLastOffset: () => 0, getStoredEndOffset: async () => 0, clearSessionCache() {} });

  assert.deepEqual(await manager.restartTerminal("sess_test"), { ok: false, error: "not_lost" });

  Object.assign(session, { state: "lost", lostReason: "machine_restarted", lostAt: new Date() });
  online = false;
  assert.deepEqual(await manager.restartTerminal("sess_test"), { ok: false, error: "machine_offline" });
  assert.equal(session.state, "lost", "an offline machine leaves it lost");
  assert.deepEqual(calls, []);

  online = true;
  const restarted = await manager.restartTerminal("sess_test");
  assert.equal(restarted.ok, true);
  assert.deepEqual(calls, ["beginRestart", "ensure"]);
  assert.deepEqual(events.at(-1), { event: "terminal.status", data: { state: "creating", info: {} } });
  // It is no longer lost, so a second restart is refused.
  assert.deepEqual(await manager.restartTerminal("sess_test"), { ok: false, error: "not_lost" });
});

test("interruptRunningCommands sends ctrl+c only to open terminals of the thread with a command still running", async () => {
  const manager = new TerminalSessionManager(
    createLogger() as never,
    { emit() { /* noop */ } } as never,
    { isMachineOnline: (machineId: string) => machineId !== "machine-off", sendFrameToMachine: () => true, getTransportStatus: () => ({}) } as never,
  );
  const sessions = [
    createSession({ sessionId: "sess_running" }),
    createSession({ sessionId: "sess_finished", handle: "t2", isDefault: false }),
    createSession({ sessionId: "sess_idle", handle: "t3", isDefault: false }),
    createSession({ sessionId: "sess_lost", handle: "t4", isDefault: false, state: "lost", lostAt: new Date(), lostReason: "holder_gone" }),
    createSession({ sessionId: "sess_closed", handle: "t5", isDefault: false, closedAt: new Date() }),
    createSession({ sessionId: "sess_offline", handle: "t6", isDefault: false, machineId: "machine-off" }),
  ];
  const listed: string[] = [];
  Reflect.set(manager, "sessionStore", { async listSessionsForThread(threadId: string) { listed.push(threadId); return sessions; } });
  const started = new Date();
  Reflect.set(manager, "commandStore", {
    async getLatestCommandForSession(sessionId: string) {
      if (sessionId === "sess_idle") return null;
      return { commandId: `cmd_${sessionId}`, commandStartedAt: started, commandFinishedAt: sessionId === "sess_finished" ? new Date() : null };
    },
  });
  const interrupted: string[] = [];
  Reflect.set(manager, "interruptSession", async (sessionId: string) => { interrupted.push(sessionId); return { ok: true, sessionId }; });
  assert.equal(await manager.interruptRunningCommands("thread-1"), 1);
  assert.deepEqual(listed, ["thread-1"]);
  assert.deepEqual(interrupted, ["sess_running"]);
});

test("getCommandOutput returns the command's byte range as plain text, with raw byte counts", async () => {
  const manager = createManager();
  const raw = Buffer.from("ok\r\n\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m   \r \r\u001b]133;D;0\u0007\n");
  Reflect.set(manager, "commandStore", {
    async getCommand(commandId: string) {
      return { commandId, terminalSessionId: "sess_test", outputByteStart: 100, outputByteEnd: 100 + raw.length };
    },
  });
  const reads: Array<{ startOffset: number; endOffset: number }> = [];
  Reflect.set(manager, "outputStore", {
    async readRange(_sessionId: string, range: { startOffset: number; endOffset: number }) {
      reads.push(range);
      return { data: raw, truncated: false };
    },
  });

  const result = await manager.getCommandOutput("cmd_1");
  assert.deepEqual(reads, [{ startOffset: 100, endOffset: 100 + raw.length, maxBytes: 64 * 1024 }]);
  assert.equal(result?.output, "ok");
  assert.equal(result?.outputBytes, raw.length);
  assert.equal(result?.truncated, false);
});
