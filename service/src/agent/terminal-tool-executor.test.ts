import assert from "node:assert/strict";
import test from "node:test";
import { TerminalToolExecutor, UnknownTerminalError } from "./terminal-tool-executor.js";
import { TerminalOpenError } from "../runtime/terminal-session-manager.js";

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

function createExecutor(terminalSessionManager: Record<string, unknown>) {
  return new TerminalToolExecutor(
    terminalSessionManager as never,
    createLogger() as never,
    false,
    false,
    async () => ({ sessionId: "sess_test" } as never),
  );
}

test("terminal.send of a command at a prompt returns exit code 0 with output", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction(
      sessionId: string,
      interaction: { text?: string; submit?: boolean; key?: string; await?: string },
    ) {
      assert.equal(sessionId, "sess_test");
      assert.deepEqual(interaction, {
        text: "pwd",
        submit: true,
        await: "auto",
      });
      return {
        dispatched: true,
        outcome: {
          event: "command_finished",
          data: {
            command_id: "cmd_01",
            exit_code: 0,
            duration_ms: 42,
            output_byte_start: 0,
            output_byte_end: 6,
          },
        },
      };
    },
    async getCommandOutput(commandId: string) {
      assert.equal(commandId, "cmd_01");
      return {
        command: { commandId: "cmd_01", exitCode: 0, outputByteStart: 0, outputByteEnd: 6 },
        output: "/repo\n",
        outputBytes: 6,
        truncated: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "pwd",
    callId: "call_run_ok",
  });

  assert.equal(execution.result.kind, "command");
  assert.equal(execution.result.status, "completed");
  assert.equal(execution.result.commandId, "cmd_01");
  assert.equal(execution.result.exitCode, 0);
  assert.equal(execution.result.durationMs, 42);
  assert.equal(execution.result.output, "/repo\n");
  assert.equal(execution.result.truncated, false);
  assert.equal(execution.result.mode, "shell");
  assert.equal(execution.result.cwd, "/repo");
  assert.equal(execution.result.error, undefined);
  assert.deepEqual(execution.args, { text: "pwd" });
  assert.equal(execution.payload.exit_code, 0);
  assert.equal(execution.payload.duration_ms, 42);
  assert.equal(execution.payload.output, "/repo\n");
  assert.equal(execution.payload.command_id, "cmd_01");
  assert.equal(execution.payload.ok, undefined);
  assert.equal(execution.outputTruncationReason, null);
  assert.equal(execution.summary, 'Ran "pwd" (exit 0 in 42ms)');
});

test("terminal.send with a failing command is a normal tool result, not an error", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "sentinel", cwd: "/repo" };
    },
    async sendInteraction() {
      return {
        dispatched: true,
        outcome: {
          event: "command_finished",
          data: { command_id: "cmd_02", exit_code: 1, duration_ms: 1500 },
        },
      };
    },
    async getCommandOutput() {
      return {
        command: { commandId: "cmd_02", exitCode: 1 },
        output: "grep: no matches\n",
        outputBytes: 17,
        truncated: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "grep -r missing_symbol src/",
    callId: "call_run_exit1",
  });

  assert.equal(execution.result.kind, "command");
  assert.equal(execution.result.status, "completed");
  assert.equal(execution.result.exitCode, 1);
  assert.equal(execution.result.error, undefined);
  assert.equal(execution.result.errorCode, undefined);
  assert.equal(execution.payload.exit_code, 1);
  assert.equal(execution.payload.ok, undefined);
  assert.equal(execution.payload.code, undefined);
  assert.match(execution.summary, /exit 1/);
});

test("terminal.send service timeout reports still-running, never a fabricated failure", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction() {
      throw new Error("send_timeout");
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "sleep 999999",
    callId: "call_run_timeout",
  });

  assert.equal(execution.result.kind, "command");
  assert.equal(execution.result.status, "still_running");
  assert.equal(execution.result.error, undefined);
  assert.equal(execution.result.errorCode, undefined);
  assert.equal(execution.result.exitCode, undefined);
  assert.equal(execution.payload.status, "still_running");
  assert.equal(execution.payload.ok, undefined);
  assert.match(String(execution.payload.note), /terminal\.observe/);
  assert.match(execution.summary, /still running/);
});

test("terminal.send still-running report carries the dispatched command_id from the command store", async () => {
  const lookups: string[] = [];
  let dispatched = false;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction() {
      dispatched = true;
      throw new Error("send_timeout");
    },
    async getLatestCommandForSession(sessionId: string) {
      lookups.push(sessionId);
      // Real ordering: the pre-dispatch busy check sees NO open command (the
      // row only exists once the dispatched command's started event lands).
      if (!dispatched) {
        return null;
      }
      return {
        commandId: "cmd_running",
        terminalSessionId: sessionId,
        commandStartedAt: new Date("2026-08-17T10:00:00.000Z"),
        commandFinishedAt: null,
        exitCode: null,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "sleep 999999",
    callId: "call_run_timeout_cmd_id",
  });

  // Pre-check + still-running command_id recovery + openCommand fact.
  assert.equal(lookups.length >= 2, true);
  assert.equal(execution.result.status, "still_running");
  assert.equal(execution.result.commandId, "cmd_running");
  assert.equal(execution.payload.command_id, "cmd_running");
  assert.match(String(execution.payload.note), /terminal\.observe/);
});

test("terminal.send still-running report keeps command_id null when the latest command already finished", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction() {
      throw new Error("send_timeout");
    },
    async getLatestCommandForSession(sessionId: string) {
      // The started event for the timed-out run was lost; the newest persisted
      // command is an older, finished one — reporting it would mislabel it.
      return {
        commandId: "cmd_previous",
        terminalSessionId: sessionId,
        commandStartedAt: new Date("2026-08-17T09:00:00.000Z"),
        commandFinishedAt: new Date("2026-08-17T09:00:05.000Z"),
        exitCode: 0,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "sleep 999999",
    callId: "call_run_timeout_stale_cmd",
  });

  assert.equal(execution.result.status, "still_running");
  assert.equal(execution.result.commandId, null);
  assert.equal(execution.payload.command_id, null);
});

test("terminal.send still-running report attaches the current screen", async () => {
  let observedView: string | null = null;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "sentinel", cwd: "/repo" };
    },
    async sendInteraction() {
      throw new Error("send_timeout");
    },
    async observeTerminal(_sessionId: string, options: { view?: string }) {
      observedView = options.view ?? null;
      return {
        view: "screen",
        output: "\u203a /stop\n Unrecognized command '/stop;'",
        linesCaptured: 2,
        changed: true,
        mode: "shell",
        integration: "sentinel",
        altScreen: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "/stop",
    callId: "call_still_running_screen",
  });

  // A budget burn must never be blind (codex misroute incident): the report
  // carries a capped current-screen observation so a misrouted send is
  // visible on the FIRST timeout.
  assert.equal(execution.result.status, "still_running");
  assert.equal(observedView, "screen");
  assert.match(String(execution.result.output), /Unrecognized command/);
  assert.match(String(execution.payload.output), /Unrecognized command/);
  assert.match(String(execution.result.note), /current screen/);
});

test("terminal.send tail-kept truncation is surfaced with a truncation reason", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: null };
    },
    async sendInteraction() {
      return {
        dispatched: true,
        outcome: {
          event: "command_finished",
          data: { command_id: "cmd_03", exit_code: 0, duration_ms: 10 },
        },
      };
    },
    async getCommandOutput() {
      return {
        command: { commandId: "cmd_03", exitCode: 0 },
        output: "...tail of a very long output",
        outputBytes: 29,
        truncated: true,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "yes | head -c 1000000",
    callId: "call_run_truncated",
  });

  assert.equal(execution.result.truncated, true);
  assert.equal(execution.payload.truncated, true);
  assert.equal(execution.outputTruncationReason, "service_backfill_limit");
  assert.equal(execution.payload.output_truncation_reason, "service_backfill_limit");
});

test("a submitted line that settled without a command boundary is a normal interaction ack", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "none", cwd: null };
    },
    async sendInteraction() {
      return {
        dispatched: true,
        outcome: { event: "settled", data: { mode: "shell", quiet_ms: 500 } },
        resolvedAwait: "settled",
      };
    },
    async observeTerminal() {
      return { view: "delta", output: "$ pwd", linesCaptured: 1, changed: true };
    },
    async getLatestCommandForSession() {
      return null;
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "pwd",
    callId: "call_send_settled",
  });

  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.error, undefined);
  assert.equal(execution.payload.ok, undefined);
  assert.deepEqual(execution.result.delta, { changed: true, text: "$ pwd" });
});

test("terminal.send inside a program awaits auto and returns the post-send delta", async () => {
  const observeCalls: Array<Record<string, unknown>> = [];
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "repl", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction(
      sessionId: string,
      interaction: { text?: string; submit?: boolean; key?: string; await?: string },
    ) {
      assert.equal(sessionId, "sess_test");
      assert.deepEqual(interaction, {
        text: "print(1 + 1)",
        submit: true,
        await: "auto",
      });
      return {
        dispatched: true,
        outcome: { event: "settled", data: { mode: "repl", quiet_ms: 400 } },
      };
    },
    async observeTerminal(sessionId: string, options: Record<string, unknown>) {
      observeCalls.push(options);
      assert.equal(sessionId, "sess_test");
      return {
        view: "delta",
        output: ">>> print(1 + 1)",
        linesCaptured: 1,
        changed: true,
        mode: "repl",
        integration: "osc133",
        altScreen: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "print(1 + 1)",
    callId: "call_send_raw",
  });

  assert.deepEqual(observeCalls, [{ view: "delta" }]);
  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.dispatched, true);
  assert.equal(execution.result.textSent, true);
  assert.equal(execution.result.keySent, null);
  assert.deepEqual(execution.result.delta, { changed: true, text: ">>> print(1 + 1)" });
  assert.equal(execution.result.changed, true);
  assert.equal(execution.result.mode, "repl");
  assert.equal(execution.result.altScreen, false);
  assert.deepEqual(execution.args, { text: "print(1 + 1)" });
  assert.equal(execution.payload.dispatched, true);
  assert.deepEqual(execution.payload.delta, { changed: true, text: ">>> print(1 + 1)" });
  assert.equal(execution.summary, 'Type "print(1 + 1)"; observed new terminal content');
});

test("terminal.send key gestures dispatch one semantic key with settled proof", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "tui", integration: "none", cwd: null };
    },
    async sendInteraction(
      _sessionId: string,
      interaction: { text?: string; submit?: boolean; key?: string; await?: string },
    ) {
      assert.deepEqual(interaction, { key: "ctrl+c", await: "auto" });
      return {
        dispatched: true,
        outcome: { event: "settled", data: { mode: "tui", quiet_ms: 300 } },
      };
    },
    async observeTerminal() {
      return {
        view: "delta",
        output: "",
        linesCaptured: 0,
        changed: false,
        mode: "shell",
        integration: "osc133",
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    key: "ctrl+c",
    callId: "call_send_key",
  });

  assert.equal(execution.result.dispatched, true);
  assert.equal(execution.result.textSent, false);
  assert.equal(execution.result.keySent, "ctrl+c");
  assert.deepEqual(execution.result.delta, { changed: false, text: "" });
  assert.equal(execution.result.mode, "shell");
  assert.equal(execution.summary, "Send key ctrl+c; no visible change on screen");
});

test("terminal.send settle timeout returns dispatched with a screen fallback note", async () => {
  const observedViews: unknown[] = [];
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "tui", integration: "none", cwd: null };
    },
    async sendInteraction() {
      throw new Error("send_timeout");
    },
    async observeTerminal(_sessionId: string, options: { view?: string }) {
      observedViews.push(options.view);
      return {
        view: "screen",
        output: "spinner still going",
        linesCaptured: 1,
        mode: "tui",
        integration: "none",
        altScreen: true,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    key: "enter",
    callId: "call_send_settle_timeout",
  });

  assert.deepEqual(observedViews, ["screen"]);
  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.dispatched, true);
  assert.equal(execution.result.error, undefined);
  assert.equal(execution.result.delta, null);
  assert.equal(execution.result.output, "spinner still going");
  assert.equal(execution.result.altScreen, true);
  assert.match(String(execution.result.note), /never settled/);
  assert.match(execution.summary, /still active without settling/);
});

test("terminal.send rejects empty input before touching the runtime", async () => {
  let sendCalls = 0;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: null, cwd: null };
    },
    async sendInteraction() {
      sendCalls += 1;
      throw new Error("should_not_run");
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    callId: "call_send_empty",
  });

  assert.equal(sendCalls, 0);
  assert.equal(execution.result.error, "empty_interaction");
  assert.equal(execution.result.dispatched, false);
  assert.equal(
    execution.summary,
    "Invalid terminal.send input: provide text or key",
  );
});

test("terminal.send rejects ambiguous text plus key before touching the runtime", async () => {
  let sendCalls = 0;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: null, cwd: null };
    },
    async sendInteraction() {
      sendCalls += 1;
      throw new Error("should_not_run");
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "y",
    key: "enter",
    callId: "call_send_ambiguous",
  });

  assert.equal(sendCalls, 0);
  assert.equal(execution.result.error, "ambiguous_interaction");
  assert.equal(execution.result.dispatched, false);
  assert.equal(
    execution.summary,
    "Invalid terminal.send input: provide exactly one of text or key",
  );
});

test("terminal.observe defaults to the delta view", async () => {
  const observeCalls: Array<Record<string, unknown>> = [];
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async observeTerminal(sessionId: string, options: Record<string, unknown>) {
      observeCalls.push(options);
      assert.equal(sessionId, "sess_test");
      return {
        view: "delta",
        output: "new output line",
        linesCaptured: 1,
        changed: true,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.observe",
    callId: "call_observe_default",
  });

  assert.deepEqual(observeCalls, [{ view: "delta", lines: -50 }]);
  assert.equal(execution.result.kind, "observation");
  assert.equal(execution.result.view, "delta");
  assert.equal(execution.result.output, "new output line");
  assert.equal(execution.result.changed, true);
  assert.equal(execution.result.mode, "shell");
  assert.equal(execution.payload.view, "delta");
  assert.equal(execution.payload.lines_captured, 1);
  assert.equal(execution.summary, "Observed terminal delta");
});

test("terminal.send wait interrupted by the user stays a conservative tool result", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "repl", integration: "none", cwd: null };
    },
    async sendInteraction() {
      throw new Error("interrupted");
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "work on this",
    callId: "call_send_interrupted",
  });

  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.error, "interrupted");
  assert.equal(execution.result.dispatched, true);
  assert.equal(execution.result.delta, null);
  assert.equal(
    execution.summary,
    "Terminal send wait was interrupted by the user after the input was sent",
  );
});

test("terminal.send wait interrupted by the user reports an unresolved command", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: null };
    },
    async sendInteraction() {
      throw new Error("interrupted");
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "npm install",
    callId: "call_run_interrupted",
  });

  assert.equal(execution.result.kind, "command");
  assert.equal(execution.result.status, "still_running");
  assert.equal(execution.result.error, "interrupted");
  assert.equal(execution.result.exitCode, undefined);
  assert.match(String(execution.result.note), /terminal\.observe/);
});

test("terminal.observe wait interrupted by the user stays a conservative tool result", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: null, cwd: null };
    },
    async observeTerminal() {
      throw new Error("interrupted");
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.observe",
    callId: "call_observe_interrupted",
  });

  assert.equal(execution.result.kind, "observation");
  assert.equal(execution.result.error, "interrupted");
  assert.equal(execution.result.output, "");
  assert.equal(execution.summary, "Terminal observe wait was interrupted by the user");
});

test("bud offline before session resolution returns a retryable structured result", async () => {
  const executor = new TerminalToolExecutor(
    {} as never,
    createLogger() as never,
    false,
    false,
    async () => {
      throw new Error("machine_offline");
    },
  );

  const execution = await executor.execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "pwd",
    callId: "call_run_offline",
  });

  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.error, "machine_offline");
  assert.equal(execution.result.errorCode, "MACHINE_DISCONNECTED");
  assert.equal(execution.result.retryable, true);
  assert.equal(execution.payload.ok, false);
  assert.equal(execution.payload.code, "MACHINE_DISCONNECTED");
  assert.equal(
    execution.summary,
    "The machine disconnected before terminal input could be confirmed.",
  );
});

test("bud disconnect during terminal.send returns a retryable structured result", async () => {
  const executor = createExecutor({
    getSessionContext() {
      return { mode: "shell", integration: null, cwd: null };
    },
    async sendInteraction() {
      throw new Error("machine_disconnected");
    },
  });

  const execution = await executor.execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    key: "enter",
    callId: "call_send_offline",
  });

  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.dispatched, false);
  assert.equal(execution.result.error, "machine_offline");
  assert.equal(execution.result.errorCode, "MACHINE_DISCONNECTED");
  assert.equal(execution.result.retryable, true);
  assert.equal(execution.payload.ok, false);
  assert.equal(
    execution.summary,
    "The machine disconnected before terminal input could be confirmed.",
  );
});

test("terminal.send into an open program is delivered (never refused) and carries the gate facts", async () => {
  let interaction: Record<string, unknown> | null = null;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction(_sessionId: string, sent: Record<string, unknown>) {
      interaction = sent;
      // The daemon gated the input on readiness (painted + quiet) for 1.8 s
      // before typing, then settled.
      return {
        dispatched: true,
        outcome: { event: "settled", data: { mode: "shell", quiet_ms: 300 } },
        resolvedAwait: "settled",
        gatedMs: 1800,
        programReady: true,
      };
    },
    async observeTerminal() {
      return { view: "delta", output: "> ls -t debug/*.md", linesCaptured: 1, changed: true };
    },
    async getLatestCommandForSession(sessionId: string) {
      // An inline TUI (codex) launched earlier: open command, mode still shell.
      return {
        commandId: "cmd_codex",
        terminalSessionId: sessionId,
        commandStartedAt: new Date(Date.now() - 90_000),
        commandFinishedAt: null,
        exitCode: null,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "ls -t debug/*.md | head -5",
    callId: "call_send_into_program",
  });

  // Reattach-amnesia override: the durable open command row forces an
  // explicit settled await (the daemon's per-attachment facts may have
  // forgotten the open command across a reattach and would misroute the
  // text into the command/sentinel path).
  assert.deepEqual(interaction, {
    text: "ls -t debug/*.md | head -5",
    submit: true,
    await: "settled",
  });
  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.dispatched, true);
  assert.equal(execution.result.gatedMs, 1800);
  assert.equal(execution.result.programReady, true);
  assert.equal(execution.payload.gated_ms, 1800);
  assert.equal(execution.payload.program_ready, true);
  const openCommand = execution.payload.open_command as { command_id: string; running_ms: number };
  assert.equal(openCommand.command_id, "cmd_codex");
  assert.equal(openCommand.running_ms >= 90_000, true);
  assert.deepEqual(execution.result.delta, { changed: true, text: "> ls -t debug/*.md" });
});

test("terminal.send typed after the ready window expired notes it for verification", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction() {
      return {
        dispatched: true,
        outcome: { event: "settled", data: { mode: "shell", quiet_ms: 300 } },
        resolvedAwait: "settled",
        gatedMs: 10_000,
        programReady: false,
      };
    },
    async observeTerminal() {
      return { view: "delta", output: "", linesCaptured: 0, changed: false };
    },
    async getLatestCommandForSession() {
      return null;
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "hello",
    callId: "call_send_not_ready",
  });

  assert.equal(execution.result.programReady, false);
  assert.match(String(execution.payload.note), /typed anyway/);
});

test("terminal.send resolving with interactive_started becomes a normal 'interactive' result", async () => {
  let dispatchedInteractive = false;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction() {
      dispatchedInteractive = true;
      return {
        dispatched: true,
        outcome: {
          event: "interactive_started",
          data: { command_id: "cmd_codex", signal: "bracketed_paste", ready: true, painted: true },
        },
      };
    },
    async getLatestCommandForSession(sessionId: string) {
      // Real ordering: the open command row only exists post-dispatch.
      if (!dispatchedInteractive) {
        return null;
      }
      return {
        commandId: "cmd_codex",
        terminalSessionId: sessionId,
        commandStartedAt: new Date(Date.now() - 500),
        commandFinishedAt: null,
        exitCode: null,
      };
    },
    async observeTerminal() {
      // Launch proof: the screen the program painted — here an intermediate
      // consent prompt, exactly what the agent must read before typing.
      return {
        view: "delta",
        output: "Do you trust the files in this directory?\n> Yes, continue",
        linesCaptured: 2,
        changed: true,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "codex",
    callId: "call_interactive",
  });

  assert.equal(execution.result.status, "interactive");
  assert.equal(execution.result.commandId, "cmd_codex");
  assert.equal(execution.result.error, undefined);
  assert.deepEqual(execution.result.readiness, { ready: true, painted: true });
  assert.equal(execution.payload.ready, true);
  assert.equal(execution.payload.painted, true);
  assert.deepEqual(execution.result.delta, {
    changed: true,
    text: "Do you trust the files in this directory?\n> Yes, continue",
  });
  const payloadDelta = execution.payload.delta as { changed: boolean; text: string };
  assert.equal(payloadDelta.changed, true);
  assert.match(payloadDelta.text, /trust the files/);
  assert.match(String(execution.payload.note), /read it before typing/);
  assert.match(execution.summary, /ready for input/);
  const openCommand = execution.payload.open_command as { command_id: string };
  assert.equal(openCommand.command_id, "cmd_codex");
});

test("a launch whose program never painted within the ready window says so", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction() {
      return {
        dispatched: true,
        outcome: {
          event: "interactive_started",
          data: { command_id: "cmd_slow", signal: "bracketed_paste", ready: false, painted: false },
        },
      };
    },
    async getLatestCommandForSession() {
      return null;
    },
    async observeTerminal() {
      return {
        view: "delta",
        output: "",
        linesCaptured: 0,
        changed: false,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "slow-tui",
    callId: "call_interactive_not_ready",
  });

  assert.equal(execution.result.status, "interactive");
  assert.deepEqual(execution.result.readiness, { ready: false, painted: false });
  assert.match(String(execution.payload.note), /terminal\.wait/);
  assert.match(execution.summary, /has not painted yet/);
});

test("terminal.send of a shell command at a prompt resolves as a command with the real exit code", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async sendInteraction() {
      // await:"auto" at a prompt resolved as a command boundary.
      return {
        dispatched: true,
        outcome: {
          event: "command_finished",
          data: { command_id: "cmd_send_ls", exit_code: 1, duration_ms: 40 },
        },
      };
    },
    async observeTerminal() {
      return { view: "delta", output: "ls: nope", linesCaptured: 1, changed: true };
    },
    async getLatestCommandForSession() {
      return null;
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "ls /missing",
    callId: "call_send_command",
  });

  assert.equal(execution.result.kind, "command");
  assert.equal(execution.result.exitCode, 1);
  assert.equal(execution.payload.exit_code, 1);
  assert.match(execution.summary, /exit 1/);
});

test("terminal.wait is knobless: one awaited observe with the stall window, boundary facts win", async () => {
  const observeCalls: Array<Record<string, unknown>> = [];
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return { commandId: "cmd_open", commandStartedAt: new Date(Date.now() - 5000), commandFinishedAt: null };
    },
    async observeTerminal(sessionId: string, options: Record<string, unknown>) {
      observeCalls.push(options);
      assert.equal(sessionId, "sess_test");
      return {
        view: "delta",
        output: "build finished\n$ ",
        linesCaptured: 2,
        changed: true,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
        outcome: { event: "command_finished", data: { command_id: "cmd_open", exit_code: 0 } },
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_cmd",
  });

  assert.deepEqual(observeCalls, [
    { view: "delta", lines: -50, await: "settled", quietMs: 1500 },
  ]);
  assert.equal(execution.result.kind, "wait");
  assert.equal(execution.result.waitOutcome, "command_finished");
  assert.equal(execution.result.waitExitCode, 0);
  assert.equal(execution.payload.outcome, "command_finished");
  assert.equal(execution.payload.exit_code, 0);
  assert.equal(execution.payload.output, "build finished\n$ ");
  assert.equal(typeof execution.payload.waited_ms, "number");
  assert.equal("until" in execution.payload, false);
  assert.match(execution.summary, /command finished \(exit 0\)/);
});

test("terminal.wait maps a stalled outcome to look-at-it guidance", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return { commandId: "cmd_codex", commandStartedAt: new Date(Date.now() - 60_000), commandFinishedAt: null };
    },
    async observeTerminal() {
      return {
        view: "delta",
        output: "Apply this patch? [y/n]",
        linesCaptured: 1,
        changed: true,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
        outcome: { event: "stalled", data: { mode: "shell", quiet_ms: 1500 } },
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_stalled",
  });

  assert.equal(execution.result.waitOutcome, "stalled");
  assert.equal(execution.payload.outcome, "stalled");
  assert.equal(execution.payload.output, "Apply this patch? [y/n]");
  assert.match(String(execution.payload.note), /answer with terminal\.send/);
  assert.match(execution.summary, /output stopped changing/);
});

test("terminal.wait maps no_activity to act-instead-of-waiting guidance", async () => {
  // Active-hold wait: a static screen ceded control after the daemon's
  // static cap — the program is most likely idle awaiting input.
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return { commandId: "cmd_codex", commandStartedAt: new Date(Date.now() - 60_000), commandFinishedAt: null };
    },
    async observeTerminal() {
      return {
        view: "delta",
        output: "",
        linesCaptured: 0,
        changed: false,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
        outcome: { event: "no_activity", data: { mode: "shell", static_ms: 10_000 } },
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_no_activity",
  });

  assert.equal(execution.result.waitOutcome, "no_activity");
  assert.equal(execution.payload.outcome, "no_activity");
  assert.match(String(execution.payload.note), /look at the screen and act/);
  assert.match(execution.summary, /nothing happened/);
});

test("terminal.wait already-idle terminals resolve as settled immediately", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return null;
    },
    async observeTerminal() {
      return {
        view: "delta",
        output: "",
        linesCaptured: 0,
        changed: false,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
        outcome: { event: "settled", data: { mode: "shell", quiet_ms: 0, immediate: true } },
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_settled",
  });

  assert.equal(execution.result.waitOutcome, "settled");
  assert.equal(execution.payload.changed, false);
  assert.equal(execution.summary, "Terminal is already settled");
});

test("terminal.wait budget expiry is a normal timeout result with a delta fallback and call-again guidance", async () => {
  let calls = 0;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return { commandId: "cmd_open", commandStartedAt: new Date(Date.now() - 1000), commandFinishedAt: null };
    },
    async observeTerminal(_sessionId: string, options: Record<string, unknown>) {
      calls += 1;
      if (options.await) {
        throw new Error("observe_timeout");
      }
      return { view: "delta", output: "still going", linesCaptured: 1, changed: true, mode: "shell" };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_timeout",
  });

  assert.equal(calls, 2);
  assert.equal(execution.result.kind, "wait");
  assert.equal(execution.result.waitOutcome, "timeout");
  assert.equal(execution.result.error, undefined);
  assert.equal(execution.payload.outcome, "timeout");
  assert.equal(execution.payload.output, "still going");
  assert.match(String(execution.payload.note), /call terminal\.wait again/);
  assert.match(execution.summary, /still busy/);
});

test("terminal.wait superseded by a follow-up message flags the result and skips the extra observe", async () => {
  let calls = 0;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return null;
    },
    async observeTerminal() {
      calls += 1;
      throw new Error("superseded_by_user_message");
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_superseded",
  });

  assert.equal(calls, 1);
  assert.equal(execution.result.superseded, true);
  assert.equal(execution.result.waitOutcome, "superseded");
  assert.equal(execution.payload.outcome, "superseded");
  assert.equal(execution.summary, "Terminal wait ended because the user sent a new message");
});

test("terminal.wait interrupted by the user stays a conservative tool result", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return null;
    },
    async observeTerminal(_sessionId: string, options: Record<string, unknown>) {
      if (options.await) {
        throw new Error("interrupted");
      }
      return { view: "delta", output: "^C", linesCaptured: 1, changed: true, mode: "shell" };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_interrupted",
  });

  assert.equal(execution.result.waitOutcome, "interrupted");
  assert.equal(execution.result.error, "interrupted");
  assert.equal(execution.payload.output, "^C");
  assert.equal(execution.summary, "Terminal wait was interrupted by the user");
});

test("terminal.wait against a daemon without awaited observes notes the immediate snapshot", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "unknown", integration: "none", cwd: null };
    },
    async getLatestCommandForSession() {
      return null;
    },
    async observeTerminal() {
      return { view: "delta", output: "", linesCaptured: 0, changed: false, mode: "unknown" };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.wait",
    callId: "call_wait_legacy",
  });

  assert.equal(execution.result.waitOutcome, "settled");
  assert.match(String(execution.payload.note), /does not support waiting/);
});

test("terminal.send maps the daemon's input_absorbed outcome to an honest status", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return null;
    },
    async sendInteraction() {
      return {
        dispatched: true,
        outcome: { event: "input_absorbed", data: { signal: "prompt_ready" } },
      };
    },
    async observeTerminal() {
      return {
        view: "delta",
        output: "$ ",
        linesCaptured: 1,
        changed: true,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "   ",
    callId: "call_absorbed",
  });

  assert.equal(execution.result.kind, "command");
  assert.equal(execution.result.status, "input_absorbed");
  assert.equal(execution.result.error, undefined);
  assert.equal(execution.payload.status, "input_absorbed");
  assert.deepEqual(execution.result.delta, { changed: true, text: "$ " });
  assert.match(String(execution.payload.note), /no shell command started/);
});

test("terminal.send reports an idle running command (the daemon's command_running) as still running", async () => {
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return { commandId: "cmd_from_rows", commandFinishedAt: null };
    },
    async sendInteraction() {
      return {
        dispatched: true,
        outcome: { event: "command_running", data: { mode: "shell", static_ms: 10_100, command_id: "cmd_server" } },
      };
    },
    async observeTerminal() {
      return {
        view: "screen",
        output: "$ python3 -m http.server 8123\nServing HTTP on :: port 8123 ...",
        linesCaptured: 2,
        mode: "shell",
        integration: "osc133",
        altScreen: false,
      };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "python3 -m http.server 8123",
    callId: "call_server",
  });

  assert.equal(execution.result.kind, "command");
  assert.equal(execution.result.status, "still_running");
  assert.equal(execution.result.commandId, "cmd_server");
  assert.equal(execution.result.error, undefined);
  assert.match(String(execution.result.output), /Serving HTTP/);
  assert.match(String(execution.payload.note), /no change for 10 seconds/);
  assert.doesNotMatch(String(execution.payload.note), /wait budget/);
});

test("terminal.observe output is tail-capped for the model", async () => {
  const big = Array.from({ length: 4000 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async getLatestCommandForSession() {
      return null;
    },
    async observeTerminal() {
      return { view: "history", output: big, linesCaptured: 4000, mode: "shell" };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.observe",
    view: "history",
    callId: "call_observe_big",
  });

  assert.equal(execution.result.truncated, true);
  assert.equal(execution.outputTruncationReason, "service_observe_limit");
  assert.ok(Buffer.byteLength(String(execution.payload.output), "utf-8") < 33 * 1024);
  assert.match(String(execution.payload.output), /^\[\.\.\. earlier output omitted/);
  assert.ok(String(execution.payload.output).endsWith("line 3999 " + "x".repeat(20)));
  assert.equal(execution.payload.output_truncation_reason, "service_observe_limit");
});

test("legacy daemons (no terminal_send_auto) get service-resolved awaits and a command_in_flight retry", async () => {
  const awaits: string[] = [];
  let openCommandVisible = false;
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async supportsTerminalSendAuto() {
      return false;
    },
    async getLatestCommandForSession(sessionId: string) {
      return openCommandVisible
        ? {
            commandId: "cmd_late",
            terminalSessionId: sessionId,
            commandStartedAt: new Date(Date.now() - 1_000),
            commandFinishedAt: null,
            exitCode: null,
          }
        : null;
    },
    async sendInteraction(_sessionId: string, interaction: { await?: string }) {
      awaits.push(interaction.await ?? "none");
      if (interaction.await === "command") {
        // A program opened between the service check and the dispatch: the
        // legacy daemon refuses command-awaits into it.
        openCommandVisible = true;
        throw new Error("command_in_flight");
      }
      return {
        dispatched: true,
        outcome: { event: "settled", data: { mode: "shell", quiet_ms: 300 } },
      };
    },
    async observeTerminal() {
      return { view: "delta", output: "> ls", linesCaptured: 1, changed: true };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "ls",
    callId: "call_legacy_daemon",
  });

  // No open command at check time → "command"; refusal → retried as "settled".
  assert.deepEqual(awaits, ["command", "settled"]);
  assert.equal(execution.result.kind, "interaction_ack");
  assert.equal(execution.result.dispatched, true);
  const openCommand = execution.payload.open_command as { command_id: string };
  assert.equal(openCommand.command_id, "cmd_late");
});

test("legacy daemons: text into a known-open program is dispatched as settled directly", async () => {
  const awaits: string[] = [];
  const terminalSessionManager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async supportsTerminalSendAuto() {
      return false;
    },
    async getLatestCommandForSession(sessionId: string) {
      return {
        commandId: "cmd_codex",
        terminalSessionId: sessionId,
        commandStartedAt: new Date(Date.now() - 60_000),
        commandFinishedAt: null,
        exitCode: null,
      };
    },
    async sendInteraction(_sessionId: string, interaction: { await?: string }) {
      awaits.push(interaction.await ?? "none");
      return {
        dispatched: true,
        outcome: { event: "settled", data: { mode: "shell", quiet_ms: 300 } },
      };
    },
    async observeTerminal() {
      return { view: "delta", output: "", linesCaptured: 0, changed: false };
    },
  };

  const execution = await createExecutor(terminalSessionManager).execute("thread_test", {
    type: "tool_call",
    tool: "terminal.send",
    text: "Build the site",
    callId: "call_legacy_program_input",
  });

  assert.deepEqual(awaits, ["settled"]);
  assert.equal(execution.result.kind, "interaction_ack");
});

function terminalRow(handle: string, overrides: Record<string, unknown> = {}) {
  return { sessionId: `sess_${handle}`, handle, isDefault: handle === "t1", label: null, state: "ready", cwd: `/repo/${handle}`, machineId: "machine_test", ...overrides };
}

test("a call that names a terminal runs there, and every result says which terminal it came from", async () => {
  const resolved: Array<string | undefined> = [];
  const observed: string[] = [];
  const manager = {
    getSessionContext() {
      return { mode: "shell", integration: "osc133", cwd: "/repo" };
    },
    async observeTerminal(sessionId: string) {
      observed.push(sessionId);
      return { view: "screen", output: "$ ", linesCaptured: 1 };
    },
    async getLatestCommandForSession() {
      return null;
    },
  };
  const executor = new TerminalToolExecutor(manager as never, createLogger() as never, false, false,
    async (_threadId, terminal) => {
      resolved.push(terminal);
      return terminalRow(terminal ?? "t1") as never;
    });

  const named = await executor.execute("thread_test", { type: "tool_call", tool: "terminal.observe", view: "screen", terminal: "t2", callId: "call_1" });
  assert.deepEqual([named.result.terminal, named.result.sessionId], ["t2", "sess_t2"]);
  // `terminal` is what the model asked for; `terminal_handle` is where the call ran.
  assert.deepEqual([named.payload.terminal, named.payload.terminal_handle, named.payload.terminal_session_id], ["t2", "t2", "sess_t2"]);

  const unnamed = await executor.execute("thread_test", { type: "tool_call", tool: "terminal.observe", view: "screen", callId: "call_2" });
  assert.deepEqual([unnamed.payload.terminal, unnamed.payload.terminal_handle], [undefined, "t1"]);
  assert.deepEqual(resolved, ["t2", undefined]);
  assert.deepEqual(observed, ["sess_t2", "sess_t1"]);
});

test("an unknown or closed terminal handle is a normal tool error that lists the open terminals", async () => {
  const executor = new TerminalToolExecutor({} as never, createLogger() as never, false, false,
    async (_threadId, terminal) => {
      throw new UnknownTerminalError(terminal!, [terminalRow("t1"), terminalRow("t3")] as never);
    });

  for (const directive of [
    { type: "tool_call", tool: "terminal.send", text: "ls", terminal: "t2", callId: "c1" },
    { type: "tool_call", tool: "terminal.observe", terminal: "t2", callId: "c2" },
    { type: "tool_call", tool: "terminal.wait", terminal: "t2", callId: "c3" },
  ] as const) {
    const execution = await executor.execute("thread_test", directive);
    assert.equal(execution.payload.ok, false);
    assert.equal(execution.payload.error, 'No open terminal "t2" in this thread. Open terminals: t1 (default), t3.');
    assert.equal(execution.payload.retryable, false);
    assert.equal(execution.payload.terminal_handle, undefined, "nothing ran, so no terminal is stamped");
  }
});

test("terminal_open, terminal_list and terminal_close manage the thread's terminals", async () => {
  let live = [terminalRow("t1")];
  const opens: Array<Record<string, unknown>> = [];
  const closed: string[] = [];
  let ensureOk = true;
  let atLimit = false;
  const manager = {
    async listSessionsForThread() {
      return live;
    },
    async getSessionByHandle(_threadId: string, handle: string) {
      return live.find((row) => row.handle === handle) ?? null;
    },
    async openTerminal(input: Record<string, unknown>) {
      opens.push(input);
      if (atLimit) throw new TerminalOpenError("terminal_limit_reached", live.map((row) => row.handle));
      const row = terminalRow("t2", { label: input.label ?? null, cwd: input.cwd ?? null });
      live = [...live, row];
      return { session: row, created: true };
    },
    async ensureSession() {
      return ensureOk ? { ok: true, resumed: false } : { ok: false, resumed: false, error: "machine_offline" };
    },
    async closeSession(sessionId: string) {
      closed.push(sessionId);
      live = live.filter((row) => row.sessionId !== sessionId);
    },
  };
  const executor = createExecutor(manager);
  const context = { ownerUserId: "user-1" };

  const opened = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.open", cwd: "/srv/app", label: "dev server", callId: "call_open" }, context);
  assert.deepEqual(opens[0], { threadId: "thread_test", machineId: undefined, createdByUserId: "user-1", mode: "explicit",
    cwd: "/srv/app", label: "dev server", requestKey: "tool:call_open" });
  assert.equal(opened.result.ok, true);
  assert.deepEqual(opened.payload.opened, { terminal: "t2", session_id: "sess_t2", label: "dev server", default: false, state: "ready", cwd: "/srv/app", machine_id: "machine_test" });
  assert.equal("machines" in opened.payload, false, "one machine: nothing to choose between");
  assert.deepEqual((opened.payload.terminals as Array<{ terminal: string }>).map((row) => row.terminal), ["t1", "t2"]);
  // The call's own arguments stay at the top level for replay.
  assert.deepEqual([opened.payload.cwd, opened.payload.label], ["/srv/app", "dev server"]);

  const listed = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.list", callId: "call_list" }, context);
  assert.equal(listed.summary, "Open terminals: t1 (default), t2.");

  const missing = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.close", terminal: "t9", callId: "call_x" }, context);
  assert.deepEqual([missing.result.ok, missing.payload.error], [false, 'No open terminal "t9" in this thread. Open terminals: t1 (default), t2.']);

  const closedResult = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.close", terminal: "t2", callId: "call_close" }, context);
  assert.deepEqual([closedResult.result.ok, closedResult.payload.closed, closed], [true, "t2", ["sess_t2"]]);

  // At the cap, refusal is a normal tool error that states the limit.
  atLimit = true;
  const refused = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.open", callId: "call_cap" }, context);
  assert.equal(refused.result.ok, false);
  assert.match(String(refused.payload.error), /already has 8 open terminals, which is the limit/);

  // A terminal that cannot start is not left behind.
  atLimit = false;
  ensureOk = false;
  const failed = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.open", callId: "call_offline" }, context);
  assert.equal(failed.result.ok, false);
  assert.match(String(failed.payload.error), /could not be started \(machine_offline\), so it was not opened/);
  assert.deepEqual(live.map((row) => row.handle), ["t1"]);
});

test("terminal_open can name one of the Bud's machines, and results name the machine when there are several", async () => {
  const machines = [
    { machine_id: "m-laptop", name: "laptop", os: "macos", status: "online", is_default: true, last_seen_at: null },
    { machine_id: "m-server", name: "server", os: "linux", status: "online", is_default: false, last_seen_at: null },
  ] as never;
  let live = [terminalRow("t1", { machineId: "m-laptop" })];
  const opens: Array<Record<string, unknown>> = [];
  const manager = {
    getSessionContext() { return { mode: "shell", integration: "osc133", cwd: "/repo" }; },
    async observeTerminal() { return { view: "screen", output: "$ ", linesCaptured: 1 }; },
    async getSession(sessionId: string) { return live.find((row) => row.sessionId === sessionId) ?? null; },
    async listSessionsForThread() { return live; },
    async openTerminal(input: Record<string, unknown>) {
      opens.push(input);
      const row = terminalRow("t2", { machineId: input.machineId ?? "m-laptop" });
      live = [...live, row];
      return { session: row, created: true };
    },
    async ensureSession() { return { ok: true, resumed: false }; },
    async getLatestCommandForSession() { return null; },
  };
  const executor = new TerminalToolExecutor(manager as never, createLogger() as never, false, false,
    async (_threadId, terminal) => live.find((row) => row.handle === (terminal ?? "t1")) as never);
  const context = { ownerUserId: "user-1", machines };

  // Named by its name, case-insensitively: the machine id is what reaches the store.
  const opened = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.open", machine: "Server", callId: "call_open" }, context);
  assert.equal(opened.result.ok, true);
  assert.equal(opens[0].machineId, "m-server");
  assert.equal(opened.payload.machine, "Server", "the call's own argument stays at the top level for replay");
  assert.deepEqual((opened.payload.opened as { machine?: string; machine_id: string }).machine, "server");

  // A name the Bud does not have is a normal tool error listing its machines; nothing is opened.
  const unknown = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.open", machine: "desktop", callId: "call_bad" }, context);
  assert.equal(unknown.result.ok, false);
  assert.match(String(unknown.payload.error), /no machine named "desktop".*laptop, server/);
  assert.equal(opens.length, 1);

  // terminal_list says which machines there are and where each terminal runs.
  const listed = await executor.executeManage("thread_test", { type: "tool_call", tool: "terminal.list", callId: "call_list" }, context);
  assert.deepEqual(listed.payload.machines, [
    { machine: "laptop", os: "macos", status: "online", default: true },
    { machine: "server", os: "linux", status: "online", default: false },
  ]);
  assert.deepEqual((listed.payload.terminals as Array<{ terminal: string; machine?: string }>).map((row) => [row.terminal, row.machine]),
    [["t1", "laptop"], ["t2", "server"]]);

  // A terminal call on a Bud with several machines names the machine it ran on.
  const observed = await executor.execute("thread_test", { type: "tool_call", tool: "terminal.observe", terminal: "t2", callId: "call_obs" }, { machines });
  assert.equal(observed.payload.machine, "server");
  // With one machine nothing is added, so a single-machine thread reads as before.
  const single = await executor.execute("thread_test", { type: "tool_call", tool: "terminal.observe", callId: "call_obs2" }, { machines: [machines[0]] as never });
  assert.equal("machine" in single.payload, false);
});

// --- Lost terminals (plan/bud-agent-architecture/phase-1b-lost-terminals.md) ---

function lostSession(overrides: Record<string, unknown> = {}) {
  return { sessionId: "sess_lost", handle: "t2", state: "lost", lostReason: "machine_restarted", cwd: "/srv/app", closedAt: null, ...overrides };
}

function createExecutorFor(session: Record<string, unknown>, terminalSessionManager: Record<string, unknown>) {
  return new TerminalToolExecutor(terminalSessionManager as never, createLogger() as never, false, false, async () => session as never);
}

test("terminal.send to a lost terminal restarts it, sends nothing and fails saying so", async () => {
  const calls: string[] = [];
  const session = lostSession();
  const execution = await createExecutorFor(session, {
    async restartTerminal(sessionId: string) {
      calls.push(`restart:${sessionId}`);
      session.state = "ready";
      return { ok: true, session };
    },
    async getSession() { return session; },
    async sendInteraction() { calls.push("send"); throw new Error("must not be called"); },
  }).execute("thread_test", { type: "tool_call", tool: "terminal.send", terminal: "t2", text: "y", callId: "call_lost" });

  assert.deepEqual(calls, ["restart:sess_lost"], "the input is never typed into the new shell");
  assert.equal(execution.payload.ok, false);
  assert.equal(execution.payload.code, "TERMINAL_RESTARTED");
  assert.equal(execution.payload.dispatched, false);
  assert.equal(execution.payload.text_sent, false);
  assert.equal(execution.payload.terminal_handle, "t2");
  const error = String(execution.payload.error);
  assert.match(error, /^Input not sent\./);
  assert.match(error, /the machine restarted/);
  assert.match(error, /a new shell was started in \/srv\/app/);
  assert.match(error, /Nothing was typed/);
  assert.match(error, /call terminal_send again/);
  assert.equal(execution.summary, "Terminal t2 was restarted (the machine restarted); the input was not sent");
});

test("terminal.send to a lost terminal on an offline machine starts nothing", async () => {
  const session = lostSession({ lostReason: "holder_gone" });
  const execution = await createExecutorFor(session, {
    async restartTerminal() { return { ok: false, error: "machine_offline" }; },
    async getSession() { return session; },
  }).execute("thread_test", { type: "tool_call", tool: "terminal.send", text: "ls", callId: "call_offline" });
  assert.equal(execution.payload.ok, false);
  assert.equal(execution.payload.code, "MACHINE_DISCONNECTED");
  assert.match(String(execution.payload.error), /^Input not sent\..*its machine is offline/);
});

test("terminal.observe and terminal.wait on a lost terminal start nothing and say what a send does", async () => {
  for (const tool of ["terminal.observe", "terminal.wait"] as const) {
    const execution = await createExecutorFor(lostSession(), {
      async restartTerminal() { throw new Error("must not restart"); },
      async observeTerminal() { throw new Error("must not observe"); },
    }).execute("thread_test", { type: "tool_call", tool, terminal: "t2", callId: `call_${tool}` } as never);
    assert.equal(execution.payload.ok, false);
    assert.equal(execution.payload.code, "TERMINAL_LOST");
    assert.match(String(execution.payload.error), /Terminal t2 has no shell: the machine restarted/);
    assert.match(String(execution.payload.error), /next terminal_send to it starts a new shell/);
  }
});

test("a terminal found lost in the middle of a send is restarted without the input being retried", async () => {
  const calls: string[] = [];
  const session = lostSession({ state: "ready", lostReason: null });
  const execution = await createExecutorFor(session, {
    getSessionContext() { return { mode: "shell", integration: "osc133", cwd: "/srv/app" }; },
    async supportsTerminalSendAuto() { return true; },
    async sendInteraction() {
      calls.push("send");
      Object.assign(session, { state: "lost", lostReason: "holder_gone" });
      throw new Error("terminal_lost");
    },
    async getSession() { return session; },
    async restartTerminal() { calls.push("restart"); session.state = "ready"; return { ok: true, session }; },
  }).execute("thread_test", { type: "tool_call", tool: "terminal.send", text: "npm test", callId: "call_mid" });
  assert.deepEqual(calls, ["send", "restart"]);
  assert.equal(execution.payload.code, "TERMINAL_RESTARTED");
  assert.match(String(execution.payload.error), /its shell process is gone/);
});
