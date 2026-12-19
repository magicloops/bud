import type { OnTerminalDispatch } from "../runtime/terminal/request-dispatcher.js";
import { Buffer } from "node:buffer";
import type { FastifyBaseLogger } from "fastify";
import {
  MAX_OPEN_TERMINALS_PER_THREAD,
  TERMINAL_LOST,
  TerminalOpenError,
  type TerminalSession,
  type TerminalSessionManager,
} from "../runtime/terminal-session-manager.js";
import type { MachineId } from "../db/schema.js";
import type { AgentEnvironmentMachine } from "./environment.js";
import type { TerminalEventOutcome } from "../terminal/types.js";
import {
  buildToolArgs,
  normalizeAgentTransportError,
  serializeTerminalDelta,
  type ExecutedTerminalTool,
  type ExecutedTerminalManageTool,
  type AgentTransportToolError,
  type TerminalCallResult,
  type TerminalListEntry,
  type TerminalMachineEntry,
  type TerminalManageToolCallDirective,
  type TerminalToolCallDirective,
  type TerminalWaitOutcome,
} from "./contracts.js";

/**
 * Stall window the service requests for `terminal.wait` (the knobless wait):
 * activity that occurs DURING the wait and then stays quiet this long
 * returns control to the model (`stalled`) — a TUI question, a finished
 * step. Silent programs never trip it, and re-waiting after a stall holds
 * until NEW activity, so at most one wake per quiet stretch.
 */
export const TERMINAL_WAIT_STALL_QUIET_MS = 1500;

/**
 * Tail-keeping cap on observe/wait output handed to the model. Every tool
 * payload is persisted verbatim and replayed into every later provider
 * call, so an uncapped screen/history dump is paid for forever.
 */
export const TERMINAL_OBSERVE_OUTPUT_CAP_BYTES = 32 * 1024;

/**
 * Resolves the terminal a tool call runs in and makes sure it is started.
 * `terminal` is a handle (`t2`); omitted means the thread's default, which is
 * opened on first use. An unknown or closed handle throws `UnknownTerminalError`.
 */
type SessionResolver = (threadId: string, terminal?: string) => Promise<TerminalSession>;

/** A tool call named a terminal handle that is not open in this thread. */
export class UnknownTerminalError extends Error {
  constructor(readonly terminal: string, readonly openTerminals: TerminalSession[]) {
    super("unknown_terminal");
  }
}

function describeOpenTerminals(sessions: TerminalSession[]): string {
  if (sessions.length === 0) {
    return "This thread has no open terminal; omit `terminal` to use the default one (it opens on first use).";
  }
  return "Open terminals: " + sessions
    .map((session) => `${session.handle ?? session.sessionId}${session.isDefault ? " (default)" : ""}${
      session.state === "lost" ? " (lost: its shell is gone)" : ""}`)
    .join(", ") + ".";
}

function lostReasonText(session: TerminalSession): string {
  return session.lostReason === "machine_restarted" ? "the machine restarted" : "its shell process is gone";
}

const LOST_STATE_NOTE =
  "Programs that were running in it are gone, and so is its shell state (environment variables, " +
  "an activated virtualenv, background jobs, the directory stack).";

/** How long a restart is given to report a running shell before the tool answers anyway. */
const RESTART_READY_WAIT_MS = 8000;

function isTerminalLostError(err: unknown): boolean {
  return err instanceof Error && err.message === TERMINAL_LOST;
}

/** The Bud's machines for one turn, from the agent environment. */
export type ToolMachines = ReadonlyArray<AgentEnvironmentMachine>;

/** A machine is named to the model only when the Bud has more than one to tell apart. */
function machineNameFor(machines: ToolMachines | undefined, machineId: string): string | undefined {
  return machines && machines.length > 1 ? machines.find((machine) => machine.machine_id === machineId)?.name : undefined;
}

function terminalListEntry(session: TerminalSession, machines?: ToolMachines): TerminalListEntry {
  const machine = machineNameFor(machines, session.machineId);
  return {
    terminal: session.handle ?? session.sessionId,
    session_id: session.sessionId,
    label: session.label,
    default: session.isDefault,
    state: session.state,
    ...(session.state === "lost" && session.lostReason ? { lost_reason: session.lostReason } : {}),
    cwd: session.cwd,
    machine_id: session.machineId,
    ...(machine ? { machine } : {}),
  };
}

function machineEntries(machines: ToolMachines): TerminalMachineEntry[] {
  return machines.map((machine) => ({ machine: machine.name, os: machine.os, status: machine.status, default: machine.is_default }));
}

type TerminalSendGesture = {
  kind: "text" | "key";
  text?: string;
  /** text only: press Enter after the text (default true). */
  submit?: boolean;
  key?: string;
};

type TerminalSendGestureResolution =
  | {
      ok: true;
      gesture: TerminalSendGesture;
    }
  | {
      ok: false;
      error: string;
    };

const INTERACTIVE_STARTED_NOTE =
  "The command launched an interactive program (it painted its UI and went quiet; it will not " +
  "finish on its own). The delta shows what it painted — read it before typing: freshly launched " +
  "programs often show an intermediate prompt (trust/consent/login/update) before their real input " +
  "surface, and selector prompts are answered with keys, not pasted text. Drive it with further " +
  "terminal.send calls, wait for it to finish working with terminal.wait, and exit it (its own " +
  'quit command, or terminal.send key "ctrl+c") before running further shell commands.';

const INTERACTIVE_NOT_READY_NOTE =
  "The command launched an interactive program, but it had not painted a UI and gone quiet within " +
  "the readiness window. It may still be starting; the delta shows whatever it has painted so far. " +
  "Use terminal.wait (returns when output stops changing) before sending it input.";

const STILL_RUNNING_NOTE =
  "The command has not finished within the service wait budget and is still running in the terminal. " +
  "Do not treat this as success or failure. Use terminal.wait to wait for it to finish (terminal.observe " +
  'only to glance at progress), or terminal.send with key "ctrl+c" to interrupt it.';

const COMMAND_IDLE_NOTE =
  "The command is still running, and the terminal has shown no change for 10 seconds: most likely a " +
  "server or watcher waiting for work, or a step that prints nothing. Do not treat this as success or " +
  "failure. A server you started is running now; carry on, and use another terminal for other " +
  'commands. Otherwise use terminal.wait to wait for it, or terminal.send with key "ctrl+c" to stop it. ' +
  "The output below is the current screen.";

const INPUT_ABSORBED_NOTE =
  "The text was typed, but no shell command started: the shell ran nothing (or a foreground program " +
  "consumed the input). Nothing is being awaited. The delta shows what the terminal shows now; " +
  "continue with terminal.send.";

const PROGRAM_NOT_READY_NOTE =
  "The foreground program had not painted a UI and gone quiet within the readiness window, so the " +
  "input was typed anyway. Verify with the delta below or terminal.observe that it was accepted.";

const WAIT_TIMEOUT_NOTE =
  "The terminal was still busy when the service wait budget expired. Nothing is wrong: call " +
  "terminal.wait again to keep waiting, use terminal.observe to look at the screen, or terminal.send " +
  'key "ctrl+c" to interrupt.';

const WAIT_INTERRUPTED_NOTE =
  "The wait ended because the user interrupted the terminal. Use terminal.observe before assuming " +
  "anything about the program's state.";

const WAIT_SUPERSEDED_NOTE =
  "The wait ended because the user sent a new message; the terminal keeps running and the new " +
  "message starts a fresh turn.";

const WAIT_IDLE_NOTE =
  "No command is running and the terminal is idle at a prompt, so there was nothing to wait for.";

const WAIT_STALLED_NOTE =
  "Output appeared during the wait and then stopped changing — the program is likely waiting for " +
  "input or finished a step. Read the output above; if it asked a question, answer with " +
  "terminal.send. Calling terminal.wait again is safe: it holds until new activity or the command " +
  "actually ends.";

const WAIT_NO_ACTIVITY_NOTE =
  "Nothing happened during the wait and the screen is unchanged. The program is most likely idle " +
  "and awaiting input — look at the screen and act. Only wait again if you have a concrete reason " +
  "to believe it is working without painting anything.";

const WAIT_CLOSED_NOTE =
  "The terminal session's root process exited while waiting; the session is closed.";

const LEGACY_DAEMON_WAIT_NOTE =
  "This Bud's daemon does not support waiting (it predates terminal.wait; upgrade it with `bud upgrade`), " +
  "so this result is an immediate snapshot rather than a wait. Avoid tight observe loops: prefer " +
  "fewer, spaced-out observations.";

const INTERRUPTED_RUN_NOTE =
  "The wait was interrupted by the user after the input was dispatched. The command may have been " +
  "interrupted or may still be running. Use terminal.observe before assuming anything about its outcome.";

const SEND_TIMEOUT_NOTE =
  "The input was dispatched, but the program kept producing output and never settled within the " +
  "service wait budget. Use terminal.wait to wait for it to settle, or terminal.observe to inspect " +
  "the current screen.";

const MISSING_OUTPUT_NOTE =
  "The command finished, but its recorded output could not be loaded. Use terminal.observe with " +
  'view "history" if you need to see what it printed.';

export class TerminalToolExecutor {
  private readonly terminalSessionManager: TerminalSessionManager;
  private readonly logger: FastifyBaseLogger;
  private readonly debugEnabled: boolean;
  private readonly openaiDebugEnabled: boolean;
  private readonly resolveSession: SessionResolver;

  constructor(
    terminalSessionManager: TerminalSessionManager,
    logger: FastifyBaseLogger,
    debugEnabled: boolean,
    openaiDebugEnabled: boolean,
    resolveSession: SessionResolver,
  ) {
    this.terminalSessionManager = terminalSessionManager;
    this.logger = logger;
    this.debugEnabled = debugEnabled;
    this.openaiDebugEnabled = openaiDebugEnabled;
    this.resolveSession = resolveSession;
  }

  async execute(
    threadId: string,
    directive: TerminalToolCallDirective,
    options: { machines?: ToolMachines; onDispatched?: OnTerminalDispatch } = {},
  ): Promise<ExecutedTerminalTool> {
    const result = await this.executeDirective(threadId, directive, options.onDispatched);
    const args = buildToolArgs(directive);
    // With several machines the result says which one the terminal is on.
    let machine: string | undefined;
    if (result.sessionId && options.machines && options.machines.length > 1) {
      const session = await this.terminalSessionManager.getSession(result.sessionId);
      machine = session ? machineNameFor(options.machines, session.machineId) : undefined;
    }
    const summary = this.buildToolSummary(directive, result);
    const outputTruncationReason =
      result.truncated === true
        ? result.kind === "command"
          ? "service_backfill_limit"
          : "service_observe_limit"
        : null;

    return {
      directive,
      args,
      summary,
      outputTruncationReason,
      result,
      payload: { ...this.buildPayload(directive, args, summary, result, outputTruncationReason), ...(machine ? { machine } : {}) },
    };
  }

  private buildPayload(
    directive: TerminalToolCallDirective,
    args: Record<string, unknown>,
    summary: string,
    result: TerminalCallResult,
    outputTruncationReason: ExecutedTerminalTool["outputTruncationReason"],
  ): Record<string, unknown> {
    const base: Record<string, unknown> = {
      tool: directive.tool,
      call_id: directive.callId,
      ...args,
      // The terminal the call ran in. `terminal` (from args) is only what
      // the model asked for and is absent when it named none.
      ...(result.terminal ? { terminal_handle: result.terminal } : {}),
      ...(result.sessionId ? { terminal_session_id: result.sessionId } : {}),
      summary,
      kind: result.kind,
      ...(result.mode !== undefined ? { mode: result.mode } : {}),
      ...(result.integration !== undefined ? { integration: result.integration } : {}),
      ...(result.altScreen !== undefined ? { alt_screen: result.altScreen } : {}),
      ...(result.openCommand !== undefined
        ? {
            open_command: result.openCommand
              ? {
                  command_id: result.openCommand.commandId,
                  running_ms: result.openCommand.runningMs,
                }
              : null,
          }
        : {}),
      ...(result.cwd ? { cwd: result.cwd } : {}),
      ...(typeof result.gatedMs === "number" ? { gated_ms: result.gatedMs } : {}),
      ...(typeof result.programReady === "boolean" ? { program_ready: result.programReady } : {}),
      ...(result.note ? { note: result.note } : {}),
      ...(result.error !== undefined
        ? {
            error: result.error,
            ok: false,
            ...(result.errorCode !== undefined ? { code: result.errorCode } : {}),
            ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
          }
        : {}),
    };

    switch (result.kind) {
      case "command":
        return {
          ...base,
          ...(result.status !== undefined ? { status: result.status } : {}),
          ...(result.readiness !== undefined
            ? { ready: result.readiness.ready, painted: result.readiness.painted }
            : {}),
          ...(result.commandId !== undefined ? { command_id: result.commandId } : {}),
          ...(result.exitCode !== undefined ? { exit_code: result.exitCode } : {}),
          ...(result.durationMs !== undefined ? { duration_ms: result.durationMs } : {}),
          ...(result.delta !== undefined ? { delta: serializeTerminalDelta(result.delta) } : {}),
          ...(result.output !== undefined ? { output: result.output } : {}),
          ...(result.outputBytes !== undefined ? { output_bytes: result.outputBytes } : {}),
          ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
          ...(outputTruncationReason
            ? { output_truncation_reason: outputTruncationReason }
            : {}),
        };
      case "interaction_ack":
        return {
          ...base,
          dispatched: result.dispatched === true,
          ...(result.textSent !== undefined ? { text_sent: result.textSent } : {}),
          ...(result.interactionExitCode !== undefined
            ? { exit_code: result.interactionExitCode }
            : {}),
          ...(result.submitted !== undefined ? { submitted: result.submitted } : {}),
          ...(result.keySent !== undefined ? { key_sent: result.keySent } : {}),
          delta: serializeTerminalDelta(result.delta),
          ...(result.changed !== undefined ? { changed: result.changed } : {}),
          ...(result.output !== undefined ? { output: result.output } : {}),
        };
      case "observation":
        return {
          ...base,
          ...(result.view !== undefined ? { view: result.view } : {}),
          ...(result.output !== undefined ? { output: result.output } : {}),
          ...(result.outputBytes !== undefined ? { output_bytes: result.outputBytes } : {}),
          ...(result.linesCaptured !== undefined ? { lines_captured: result.linesCaptured } : {}),
          ...(result.changed !== undefined ? { changed: result.changed } : {}),
          ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
          ...(outputTruncationReason
            ? { output_truncation_reason: outputTruncationReason }
            : {}),
        };
      case "wait":
        return {
          ...base,
          ...(result.waitOutcome !== undefined ? { outcome: result.waitOutcome } : {}),
          ...(result.waitedMs !== undefined ? { waited_ms: result.waitedMs } : {}),
          ...(result.waitExitCode !== undefined ? { exit_code: result.waitExitCode } : {}),
          ...(result.output !== undefined ? { output: result.output } : {}),
          ...(result.outputBytes !== undefined ? { output_bytes: result.outputBytes } : {}),
          ...(result.linesCaptured !== undefined ? { lines_captured: result.linesCaptured } : {}),
          ...(result.changed !== undefined ? { changed: result.changed } : {}),
          ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
          ...(outputTruncationReason
            ? { output_truncation_reason: outputTruncationReason }
            : {}),
        };
    }
  }

  private async executeDirective(
    threadId: string,
    directive: TerminalToolCallDirective,
    onDispatched?: OnTerminalDispatch,
  ): Promise<TerminalCallResult> {
    let session: TerminalSession;
    try {
      session = await this.resolveSession(threadId, directive.terminal);
    } catch (err) {
      if (err instanceof UnknownTerminalError) {
        // A normal tool error the model can correct: say what is open.
        const error = `No open terminal "${err.terminal}" in this thread. ${describeOpenTerminals(err.openTerminals)}`;
        return this.buildTransportFailureResult(directive, {
          error,
          code: "EXEC_FAILED",
          retryable: false,
          summary: error,
        });
      }
      const transportError = this.normalizeTerminalTransportError(directive, err);
      if (transportError) {
        return this.buildTransportFailureResult(directive, transportError);
      }
      throw err;
    }
    const sessionId = session.sessionId;

    let result: TerminalCallResult;
    if (session.state === "lost") {
      result = await this.executeOnLostTerminal(session, directive);
    } else {
      try {
        result = await this.executeOnSession(sessionId, directive, onDispatched);
      } catch (err) {
        if (!isTerminalLostError(err)) {
          throw err;
        }
        // The holder turned out to be gone during this call. Nothing was typed.
        const lost = (await this.terminalSessionManager.getSession(sessionId)) ?? session;
        result = await this.executeOnLostTerminal(lost, directive);
      }
    }
    // Every result says which terminal it came from.
    return { ...result, terminal: session.handle, sessionId };
  }

  /**
   * A call addressed to a terminal whose shell is gone.
   *
   * `terminal.send` starts a new shell in its place and does NOT send the
   * input: a keystroke meant for a program that was running (an answer to a
   * prompt, ctrl+c) must not land in a fresh shell. The result is a failure
   * so it cannot be read as the command having run. Observing or waiting
   * starts nothing and says what a send would do.
   */
  private async executeOnLostTerminal(
    session: TerminalSession,
    directive: TerminalToolCallDirective,
  ): Promise<TerminalCallResult> {
    const handle = session.handle ?? session.sessionId;
    const why = lostReasonText(session);
    if (directive.tool !== "terminal.send") {
      const error = `Terminal ${handle} has no shell: ${why}. ${LOST_STATE_NOTE} There is nothing to ${
        directive.tool === "terminal.wait" ? "wait for" : "observe"}. The next terminal_send to it starts a new shell there ` +
        "(that first call does not send its input), or close it with terminal_close.";
      return this.buildTransportFailureResult(directive, {
        error, code: "TERMINAL_LOST", retryable: false, summary: `Terminal ${handle} has no shell (${why})`,
      });
    }

    const restarted = await this.terminalSessionManager.restartTerminal(session.sessionId);
    if (!restarted.ok && restarted.error === "machine_offline") {
      const error = `Input not sent. Terminal ${handle} has no shell (${why}) and its machine is offline, so a new one could not be started. ${LOST_STATE_NOTE}`;
      return this.buildTransportFailureResult(directive, {
        error, code: "MACHINE_DISCONNECTED", retryable: true, summary: `Terminal ${handle} has no shell and its machine is offline`,
      });
    }
    // `not_lost`: something else restarted it between the lookup and here.
    // Either way a new shell is starting and this input was not typed.
    const ready = await this.waitForRestartedShell(session.sessionId);
    const cwd = ready?.cwd ?? session.cwd;
    const error = `Input not sent. Terminal ${handle} had no shell (${why}), so a new shell was started${
      cwd ? ` in ${cwd}` : ""}. ${LOST_STATE_NOTE} Nothing was typed. ` +
      (ready ? "The new shell is ready: " : "The new shell is still starting: ") +
      "decide what to run now and call terminal_send again.";
    return this.buildTransportFailureResult(directive, {
      error, code: "TERMINAL_RESTARTED", retryable: true, summary: `Terminal ${handle} was restarted (${why}); the input was not sent`,
    });
  }

  private async waitForRestartedShell(sessionId: string): Promise<TerminalSession | null> {
    const deadline = Date.now() + RESTART_READY_WAIT_MS;
    for (;;) {
      const session = await this.terminalSessionManager.getSession(sessionId);
      if (session && (session.state === "ready" || session.state === "active" || session.state === "idle")) {
        return session;
      }
      if (!session || session.closedAt || session.state === "lost" || Date.now() >= deadline) {
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async executeOnSession(
    sessionId: string,
    directive: TerminalToolCallDirective,
    onDispatched?: OnTerminalDispatch,
  ): Promise<TerminalCallResult> {
    switch (directive.tool) {
      case "terminal.send":
        return this.executeSend(sessionId, directive, onDispatched);
      case "terminal.observe":
        return this.executeObserve(sessionId, directive);
      case "terminal.wait":
        return this.executeWait(sessionId, directive, onDispatched);
    }
  }

  /**
   * `terminal_open` / `terminal_close` / `terminal_list`. These change or
   * read which terminals the thread has; they send nothing to a shell.
   */
  async executeManage(
    threadId: string,
    directive: TerminalManageToolCallDirective,
    context: { ownerUserId?: string | null; machines?: ToolMachines },
  ): Promise<ExecutedTerminalManageTool> {
    const args = buildToolArgs(directive);
    const finish = (
      outcome: { ok: true; summary: string; data: Record<string, unknown>; sessionId?: string } | { ok: false; error: string },
      terminals: TerminalSession[],
    ): ExecutedTerminalManageTool => {
      const summary = outcome.ok ? outcome.summary : outcome.error;
      return {
        directive,
        args,
        summary,
        outputTruncationReason: null,
        result: { kind: "terminals", ok: outcome.ok, ...(outcome.ok ? {} : { error: outcome.error }),
          ...(outcome.ok && outcome.sessionId ? { sessionId: outcome.sessionId } : {}) },
        payload: {
          tool: directive.tool,
          call_id: directive.callId,
          ...args,
          kind: "terminals",
          ok: outcome.ok,
          ...(outcome.ok ? outcome.data : { error: outcome.error }),
          terminals: terminals.map((session) => terminalListEntry(session, context.machines)),
          // Listed only when there is a choice to make.
          ...(directive.tool === "terminal.list" && context.machines && context.machines.length > 1
            ? { machines: machineEntries(context.machines) } : {}),
          summary,
        },
      };
    };

    switch (directive.tool) {
      case "terminal.list": {
        const terminals = await this.terminalSessionManager.listSessionsForThread(threadId);
        return finish({ ok: true, summary: terminals.length === 0
          ? "No terminal is open in this thread yet; the default one opens on first use."
          : describeOpenTerminals(terminals), data: {} }, terminals);
      }
      case "terminal.close": {
        const session = await this.terminalSessionManager.getSessionByHandle(threadId, directive.terminal);
        if (!session) {
          const terminals = await this.terminalSessionManager.listSessionsForThread(threadId);
          return finish({ ok: false, error: `No open terminal "${directive.terminal}" in this thread. ${describeOpenTerminals(terminals)}` }, terminals);
        }
        await this.terminalSessionManager.closeSession(session.sessionId, "agent_closed");
        const terminals = await this.terminalSessionManager.listSessionsForThread(threadId);
        return finish({ ok: true, summary: `Closed terminal ${directive.terminal}. ${describeOpenTerminals(terminals)}`,
          data: { closed: directive.terminal } }, terminals);
      }
      case "terminal.open": {
        // A named machine must be one of the Bud's; the store checks the grant again.
        let machineId: MachineId | undefined;
        if (directive.machine) {
          const wanted = directive.machine.toLowerCase();
          const match = (context.machines ?? []).find((machine) => machine.name.toLowerCase() === wanted || machine.machine_id === directive.machine);
          if (!match) {
            const terminals = await this.terminalSessionManager.listSessionsForThread(threadId);
            const names = (context.machines ?? []).map((machine) => machine.name);
            return finish({ ok: false, error: `This Bud has no machine named "${directive.machine}". ` +
              (names.length > 0 ? `Its machines: ${names.join(", ")}.` : "It has no machine.") }, terminals);
          }
          machineId = match.machine_id;
        }
        let opened: { session: TerminalSession; created: boolean };
        try {
          opened = await this.terminalSessionManager.openTerminal({
            threadId,
            machineId,
            createdByUserId: context.ownerUserId,
            mode: "explicit",
            cwd: directive.cwd,
            label: directive.label,
            // A replay of this same call (a lost result, a restart) returns
            // the terminal the first attempt opened.
            requestKey: `tool:${directive.callId}`,
          });
        } catch (err) {
          if (err instanceof TerminalOpenError && err.code === "terminal_limit_reached") {
            const terminals = await this.terminalSessionManager.listSessionsForThread(threadId);
            return finish({ ok: false, error: `This thread already has ${MAX_OPEN_TERMINALS_PER_THREAD} open terminals, which is the limit. ` +
              `Close one with terminal_close before opening another. ${describeOpenTerminals(terminals)}` }, terminals);
          }
          if (err instanceof TerminalOpenError && (err.code === "no_machine" || err.code === "machine_not_granted")) {
            const terminals = await this.terminalSessionManager.listSessionsForThread(threadId);
            return finish({ ok: false, error: err.code === "no_machine"
              ? "This Bud has no machine to open a terminal on."
              : "This Bud has not been given access to that machine." }, terminals);
          }
          throw err;
        }
        // Start the shell now so a bad `cwd` or an offline machine is reported
        // here, not on the first command.
        const ensured = await this.terminalSessionManager.ensureSession(opened.session.sessionId);
        const terminals = await this.terminalSessionManager.listSessionsForThread(threadId);
        const handle = opened.session.handle ?? opened.session.sessionId;
        if (!ensured.ok) {
          await this.terminalSessionManager.closeSession(opened.session.sessionId, "open_failed");
          const remaining = await this.terminalSessionManager.listSessionsForThread(threadId);
          return finish({ ok: false, error: `The terminal could not be started (${ensured.error ?? "terminal_unavailable"}), so it was not opened. ${describeOpenTerminals(remaining)}` }, remaining);
        }
        return finish({ ok: true, sessionId: opened.session.sessionId,
          summary: `Opened terminal ${handle}${opened.session.label ? ` ("${opened.session.label}")` : ""}. Pass terminal: "${handle}" to use it.`,
          data: { opened: terminalListEntry(opened.session, context.machines) } }, terminals);
      }
    }
  }

  private async buildFinishedCommandResult(
    sessionId: string,
    outcome: TerminalEventOutcome,
  ): Promise<TerminalCallResult> {
    const data = outcome.data ?? {};
    const commandId = typeof data.command_id === "string" ? data.command_id : null;
    const outcomeExitCode = typeof data.exit_code === "number" ? Math.trunc(data.exit_code) : null;
    const outcomeDurationMs =
      typeof data.duration_ms === "number" && Number.isFinite(data.duration_ms)
        ? Math.max(0, Math.trunc(data.duration_ms))
        : null;

    let commandOutput: Awaited<ReturnType<TerminalSessionManager["getCommandOutput"]>> = null;
    if (commandId) {
      try {
        commandOutput = await this.terminalSessionManager.getCommandOutput(commandId);
      } catch (err) {
        this.logger.warn(
          { err, sessionId, commandId, component: "agent" },
          "Failed to load terminal command output after command_finished",
        );
      }
    }

    const exitCode = commandOutput?.command.exitCode ?? outcomeExitCode;
    const result: TerminalCallResult = {
      kind: "command",
      status: "completed",
      commandId,
      exitCode,
      durationMs: outcomeDurationMs,
      output: commandOutput?.output ?? "",
      outputBytes: commandOutput?.outputBytes ?? 0,
      truncated: commandOutput?.truncated ?? false,
      ...(commandOutput ? {} : { note: MISSING_OUTPUT_NOTE }),
      ...this.sessionContextFacts(sessionId),
    };

    this.debug("terminal.send command finished", {
      sessionId,
      commandId,
      exitCode,
      durationMs: outcomeDurationMs,
      outputBytes: result.outputBytes,
      truncated: result.truncated,
    });
    if (typeof result.output === "string") {
      this.logTerminalOutput("terminal.send command output", result.output);
    }

    return result;
  }

  /** The session's open command (started, unfinished), or null. */
  private async resolveOpenCommand(
    sessionId: string
  ): Promise<{ commandId: string; runningMs: number } | null> {
    try {
      const latest = await this.terminalSessionManager.getLatestCommandForSession(sessionId);
      if (latest && latest.commandFinishedAt === null) {
        return {
          commandId: latest.commandId,
          runningMs: Math.max(0, Date.now() - latest.commandStartedAt.getTime()),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private async buildStillRunningResult(
    sessionId: string,
    options: { includeScreen?: boolean; note?: string; commandId?: string | null } = {},
  ): Promise<TerminalCallResult> {
    // Screen proof on the awaited-send budget burn (codex misroute
    // incident): a still-running report used to be screenless, leaving the
    // agent blind exactly when the send had been misrouted into a foreground
    // program. A capped screen glance costs little on genuine long commands
    // and shows a misroute immediately.
    let observed: Partial<TerminalCallResult> = {};
    if (options.includeScreen) {
      try {
        const capture = await this.terminalSessionManager.observeTerminal(sessionId, {
          view: "screen",
        });
        const capped = capObservedOutput(capture.output);
        observed = {
          output: capped.output,
          outputBytes: capped.outputBytes,
          truncated: capped.truncated,
          ...(capture.mode !== undefined ? { mode: capture.mode } : {}),
          ...(capture.integration !== undefined ? { integration: capture.integration } : {}),
          ...(capture.altScreen !== undefined ? { altScreen: capture.altScreen } : {}),
        };
        this.logTerminalOutput("terminal.send still-running screen", capture.output);
      } catch (err) {
        this.logger.warn(
          { err, sessionId, component: "agent" },
          "Screen observation for still-running report failed",
        );
      }
    }
    return {
      kind: "command",
      status: "still_running",
      commandId: options.commandId ?? (await this.resolveLatestRunningCommandId(sessionId)),
      note:
        options.note ??
        (observed.output !== undefined
          ? `${STILL_RUNNING_NOTE} The output below is the current screen.`
          : STILL_RUNNING_NOTE),
      ...this.sessionContextFacts(sessionId),
      ...observed,
      openCommand: await this.resolveOpenCommand(sessionId),
    };
  }

  /**
   * The command_started event (which carries command_id) is consumed by the
   * terminal runtime ingest path while the awaited send is still pending, so a
   * timed-out/interrupted run recovers its command_id from the persisted
   * command rows: the session's most recent command, but only while it is
   * still unfinished — a finished latest command means the started event for
   * this run was lost, and reporting that command_id would mislabel an older
   * command.
   */
  private async resolveLatestRunningCommandId(sessionId: string): Promise<string | null> {
    try {
      const latest = await this.terminalSessionManager.getLatestCommandForSession(sessionId);
      if (latest && latest.commandFinishedAt === null) {
        return latest.commandId;
      }
      return null;
    } catch (err) {
      this.logger.warn(
        { err, sessionId, component: "agent" },
        "Failed to resolve latest running command for still-running report",
      );
      return null;
    }
  }

  /**
   * terminal.send — the single input tool. The daemon resolves
   * `await:"auto"` from terminal state: a submitted line at a shell prompt
   * awaits the command boundary (real exit code, output); input into a
   * running program is gated on readiness (painted + quiet) and awaits
   * settle. One call, two result shapes (`kind:"command"` /
   * `kind:"interaction_ack"`), no classification by the model.
   */
  private async executeSend(
    sessionId: string,
    directive: Extract<TerminalToolCallDirective, { tool: "terminal.send" }>,
    onDispatched?: OnTerminalDispatch,
  ): Promise<TerminalCallResult> {
    const gestureResolution = this.resolveTerminalSendGesture(directive);
    if (!gestureResolution.ok) {
      return {
        kind: "interaction_ack",
        dispatched: false,
        textSent: false,
        keySent: null,
        delta: null,
        error: gestureResolution.error,
        ...this.sessionContextFacts(sessionId),
      };
    }

    const gesture = gestureResolution.gesture;
    this.debug("terminal.send", {
      sessionId,
      gesture: gesture.kind,
      hasText: gesture.kind === "text",
      key: gesture.kind === "key" ? gesture.key : undefined,
    });

    // Compatibility gate (proto §6.7.4): only daemons advertising
    // `terminal_send_auto` accept `await:"auto"` — an unknown await variant
    // fails their frame parse and tears down the control connection. For
    // older daemons the service resolves the await itself with the same
    // rule (submitted text with no open command → command, else settled)
    // and retries a legacy `command_in_flight` refusal as settled.
    const supportsAuto = await this.daemonSupportsSendAuto(sessionId);
    // Reattach-amnesia override (debug/terminal-send-codex-endgame-
    // misclassification.md): the daemon's per-attachment facts forget the
    // open command across reattaches (deploy reconnects, daemon restarts),
    // so `await:"auto"` can misroute input meant for a long-lived inline TUI
    // into the command/sentinel path. The durable `terminal_command` row
    // survives those reattaches; when it says a command is open, this send
    // is program input — request `settled` explicitly. Safe on stale rows:
    // sentinel commands only ever get complete rows (inserted at `D`), so a
    // stale-open row implies a genuine-OSC133 shell, where settled awaits
    // still resolve `command_finished` with real exit codes.
    const dbOpenCommand = await this.resolveOpenCommand(sessionId);
    const interaction = {
      // text submits by default (commands, REPLs, prompts, chat TUIs);
      // explicit submit:false supports composing without a trailing Enter.
      ...(gesture.kind === "text" ? { text: gesture.text, submit: gesture.submit ?? true } : {}),
      ...(gesture.kind === "key" ? { key: gesture.key } : {}),
    };
    const legacyAwait = (): "command" | "settled" =>
      gesture.kind === "text" && (gesture.submit ?? true) && !dbOpenCommand
        ? "command"
        : "settled";

    let sendResult: Awaited<ReturnType<TerminalSessionManager["sendInteraction"]>>;
    try {
      try {
        sendResult = await this.terminalSessionManager.sendInteraction(sessionId, {
          ...interaction,
          await: supportsAuto ? (dbOpenCommand ? "settled" : "auto") : legacyAwait(),
        }, { onDispatched });
      } catch (err) {
        if (!supportsAuto && err instanceof Error && err.message.includes("command_in_flight")) {
          // Legacy daemon refused a command-await because a command opened
          // between our check and the dispatch: deliver as program input.
          sendResult = await this.terminalSessionManager.sendInteraction(sessionId, {
            ...interaction,
            await: "settled",
          }, { onDispatched });
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (this.isInterruptedError(err)) {
        const openCommand = await this.resolveOpenCommand(sessionId);
        if (this.submittedLineIsACommand(sessionId, gesture, openCommand)) {
          return {
            kind: "command",
            status: "still_running",
            commandId: openCommand?.commandId ?? (await this.resolveLatestRunningCommandId(sessionId)),
            error: "interrupted",
            note: INTERRUPTED_RUN_NOTE,
            ...this.sessionContextFacts(sessionId),
            openCommand,
          };
        }
        return {
          kind: "interaction_ack",
          dispatched: true,
          ...this.gestureSentFacts(gesture, true),
          delta: null,
          error: "interrupted",
          ...this.sessionContextFacts(sessionId),
          openCommand,
        };
      }
      if (this.isLocalSendTimeoutError(err)) {
        return this.buildSendTimeoutResult(sessionId, gesture);
      }
      const transportError = this.normalizeTerminalTransportError(directive, err);
      if (transportError) {
        return this.buildTransportFailureResult(directive, transportError);
      }
      throw err;
    }

    const gateFacts: Pick<TerminalCallResult, "gatedMs" | "programReady"> = {
      ...(typeof sendResult.gatedMs === "number" ? { gatedMs: sendResult.gatedMs } : {}),
      ...(typeof sendResult.programReady === "boolean" ? { programReady: sendResult.programReady } : {}),
    };

    if (!sendResult.dispatched) {
      return {
        kind: "interaction_ack",
        dispatched: false,
        ...this.gestureSentFacts(gesture, false),
        delta: null,
        error: "input_not_dispatched",
        errorCode: "EXEC_FAILED",
        retryable: true,
        errorSummary: "The terminal did not accept the input for dispatch.",
        ...this.sessionContextFacts(sessionId),
      };
    }

    const outcome = sendResult.outcome;
    if (outcome && outcome.event === "command_finished") {
      // The text ran as a shell command: run-quality result.
      return {
        ...(await this.buildFinishedCommandResult(sessionId, outcome)),
        ...gateFacts,
      };
    }
    if (outcome && outcome.event === "interactive_started") {
      // The command launched a program; the daemon held this result until
      // the program was READY (painted + quiet) or the readiness cap expired.
      const data = (outcome.data ?? {}) as {
        command_id?: string;
        signal?: string;
        ready?: boolean;
        painted?: boolean;
      };
      const ready = data.ready !== false;
      // Launch proof: what the program painted (a trust prompt, a login
      // screen, its real input surface) — the agent reads this before typing.
      const proof = await this.captureDeltaProof(sessionId, "terminal.send launch delta");
      return {
        kind: "command",
        status: "interactive",
        commandId: typeof data.command_id === "string" ? data.command_id : null,
        readiness: { ready, painted: data.painted === true || ready },
        delta: proof.delta,
        note: [ready ? INTERACTIVE_STARTED_NOTE : INTERACTIVE_NOT_READY_NOTE, proof.failureNote]
          .filter(Boolean)
          .join(" "),
        ...gateFacts,
        ...this.sessionContextFacts(sessionId),
        ...proof.observeFacts,
        openCommand: await this.resolveOpenCommand(sessionId),
      };
    }
    if (outcome && outcome.event === "command_running") {
      // The daemon's active hold (debug/terminal-send-server-holds-budget.md):
      // the command is still running but its screen stayed static for the
      // static cap — a server or watcher gone idle. Same result as the budget
      // expiring, minutes sooner.
      const data = (outcome.data ?? {}) as { command_id?: string };
      return {
        ...(await this.buildStillRunningResult(sessionId, {
          includeScreen: true,
          note: COMMAND_IDLE_NOTE,
          commandId: typeof data.command_id === "string" ? data.command_id : null,
        })),
        ...gateFacts,
      };
    }
    if (outcome && outcome.event === "input_absorbed") {
      const proof = await this.captureDeltaProof(sessionId, "terminal.send absorbed delta");
      return {
        kind: "command",
        status: "input_absorbed",
        commandId: null,
        delta: proof.delta,
        note: [INPUT_ABSORBED_NOTE, proof.failureNote].filter(Boolean).join(" "),
        ...gateFacts,
        ...this.sessionContextFacts(sessionId),
        ...proof.observeFacts,
        openCommand: await this.resolveOpenCommand(sessionId),
      };
    }

    // Input into a running program (settled / prompt_ready / dispatch-only):
    // send-plus-proof — capture the screen delta so the model sees what the
    // input actually changed.
    let delta: TerminalCallResult["delta"] = null;
    let observeFacts: Partial<TerminalCallResult> = {};
    let note: string | undefined =
      sendResult.programReady === false ? PROGRAM_NOT_READY_NOTE : undefined;
    try {
      const capture = await this.terminalSessionManager.observeTerminal(sessionId, {
        view: "delta",
      });
      delta = { changed: capture.changed ?? capture.output.length > 0, text: capture.output };
      observeFacts = {
        ...(capture.mode !== undefined ? { mode: capture.mode } : {}),
        ...(capture.integration !== undefined ? { integration: capture.integration } : {}),
        ...(capture.altScreen !== undefined ? { altScreen: capture.altScreen } : {}),
      };
      this.logTerminalOutput("terminal.send delta", capture.output);
    } catch (err) {
      this.logger.warn(
        { err, sessionId, component: "agent" },
        "Post-send delta observation failed",
      );
      note =
        "The input was dispatched and the terminal settled, but the follow-up delta observation " +
        "failed. Use terminal.observe to inspect the screen.";
    }

    return {
      kind: "interaction_ack",
      dispatched: true,
      ...this.gestureSentFacts(gesture, true),
      delta,
      ...(delta ? { changed: delta.changed } : {}),
      ...(note ? { note } : {}),
      ...gateFacts,
      ...this.sessionContextFacts(sessionId),
      ...observeFacts,
      openCommand: await this.resolveOpenCommand(sessionId),
    };
  }

  /**
   * Send-plus-proof for command-shaped send results (interactive launches,
   * absorbed input): capture the settled screen delta and observe facts so
   * the model sees what the terminal shows. Failure degrades to a note —
   * the send result itself still returns.
   */
  private async captureDeltaProof(
    sessionId: string,
    label: string,
  ): Promise<{
    delta: TerminalCallResult["delta"];
    observeFacts: Partial<TerminalCallResult>;
    failureNote?: string;
  }> {
    try {
      const capture = await this.terminalSessionManager.observeTerminal(sessionId, {
        view: "delta",
      });
      this.logTerminalOutput(label, capture.output);
      return {
        delta: { changed: capture.changed ?? capture.output.length > 0, text: capture.output },
        observeFacts: {
          ...(capture.mode !== undefined ? { mode: capture.mode } : {}),
          ...(capture.integration !== undefined ? { integration: capture.integration } : {}),
          ...(capture.altScreen !== undefined ? { altScreen: capture.altScreen } : {}),
        },
      };
    } catch (err) {
      this.logger.warn(
        { err, sessionId, component: "agent" },
        "Post-send delta observation failed",
      );
      return {
        delta: null,
        observeFacts: {},
        failureNote:
          "The follow-up delta observation failed; use terminal.observe to inspect the screen.",
      };
    }
  }

  /** Daemon capability check; managers without the method (tests) count as modern. */
  private async daemonSupportsSendAuto(sessionId: string): Promise<boolean> {
    const manager = this.terminalSessionManager as {
      supportsTerminalSendAuto?: (sessionId: string) => Promise<boolean>;
    };
    if (typeof manager.supportsTerminalSendAuto !== "function") {
      return true;
    }
    try {
      return await manager.supportsTerminalSendAuto(sessionId);
    } catch (err) {
      this.logger.warn(
        { err, sessionId, component: "agent" },
        "Daemon capability lookup failed; assuming legacy send awaits",
      );
      return false;
    }
  }

  /**
   * Without a daemon outcome (timeout / interrupt) the service cannot know
   * how `await:"auto"` resolved. A submitted line is a command when a
   * command is known to be open, or when the session was at a shell — at a
   * prompt a submitted line is a command by construction, and the started
   * event may simply not have landed yet.
   */
  private submittedLineIsACommand(
    sessionId: string,
    gesture: TerminalSendGesture,
    openCommand: { commandId: string; runningMs: number } | null,
  ): boolean {
    if (gesture.kind !== "text" || !(gesture.submit ?? true)) {
      return false;
    }
    return openCommand !== null || this.sessionContextFacts(sessionId).mode === "shell";
  }

  private async buildSendTimeoutResult(
    sessionId: string,
    gesture: TerminalSendGesture,
  ): Promise<TerminalCallResult> {
    // The service wait budget expired. A submitted line that opened a
    // command is a normal still-running report; otherwise the program is
    // still actively producing output — fall back to a cheap screen
    // observation so the model still gets proof.
    const openCommand = await this.resolveOpenCommand(sessionId);
    if (this.submittedLineIsACommand(sessionId, gesture, openCommand)) {
      return this.buildStillRunningResult(sessionId, { includeScreen: true });
    }
    let output: string | undefined;
    let observeFacts: Partial<TerminalCallResult> = {};
    try {
      const capture = await this.terminalSessionManager.observeTerminal(sessionId, {
        view: "screen",
      });
      output = capture.output;
      observeFacts = {
        ...(capture.mode !== undefined ? { mode: capture.mode } : {}),
        ...(capture.integration !== undefined ? { integration: capture.integration } : {}),
        ...(capture.altScreen !== undefined ? { altScreen: capture.altScreen } : {}),
      };
    } catch (err) {
      this.logger.warn(
        { err, sessionId, component: "agent" },
        "Screen observation after send settle timeout failed",
      );
    }

    return {
      kind: "interaction_ack",
      dispatched: true,
      ...this.gestureSentFacts(gesture, true),
      delta: null,
      ...(output !== undefined ? { output } : {}),
      note: SEND_TIMEOUT_NOTE,
      ...this.sessionContextFacts(sessionId),
      ...observeFacts,
      openCommand,
    };
  }

  private async executeObserve(
    sessionId: string,
    directive: Extract<TerminalToolCallDirective, { tool: "terminal.observe" }>,
  ): Promise<TerminalCallResult> {
    // Tool-layer default view is "delta" (what changed since the last look);
    // the runtime-level default is "screen", so pass the view explicitly.
    const view = directive.view ?? "delta";
    const lines = directive.lines ?? -50;

    this.debug("terminal.observe", { sessionId, view, lines });

    let capture: Awaited<ReturnType<TerminalSessionManager["observeTerminal"]>>;
    try {
      capture = await this.terminalSessionManager.observeTerminal(sessionId, { view, lines });
    } catch (err) {
      if (this.isInterruptedError(err)) {
        return {
          kind: "observation",
          view,
          output: "",
          outputBytes: 0,
          error: "interrupted",
          ...this.sessionContextFacts(sessionId),
        };
      }
      const transportError = this.normalizeTerminalTransportError(directive, err);
      if (transportError) {
        return this.buildTransportFailureResult(directive, transportError);
      }
      throw err;
    }

    this.logTerminalOutput(`terminal.observe (${capture.view})`, capture.output);
    const capped = capObservedOutput(capture.output);

    return {
      kind: "observation",
      view: capture.view,
      output: capped.output,
      outputBytes: capped.outputBytes,
      truncated: capped.truncated,
      linesCaptured: capture.linesCaptured,
      ...(capture.changed !== undefined ? { changed: capture.changed } : {}),
      ...this.sessionContextFacts(sessionId),
      ...(capture.mode !== undefined ? { mode: capture.mode } : {}),
      ...(capture.integration !== undefined ? { integration: capture.integration } : {}),
      ...(capture.altScreen !== undefined ? { altScreen: capture.altScreen } : {}),
      openCommand: await this.resolveOpenCommand(sessionId),
    };
  }

  /**
   * terminal.wait: one blocking call per wake. The daemon blocks on the
   * requested fact (awaited observe, proto §6.1) and snapshots the delta
   * afterwards, so the model gets "what changed while I waited" in the same
   * result. Ends early on a human interrupt, a follow-up user message
   * (`superseded` — the agent loop then finishes the turn), or the service
   * budget (`timeout` — call again).
   */
  private async executeWait(
    sessionId: string,
    directive: Extract<TerminalToolCallDirective, { tool: "terminal.wait" }>,
    onDispatched?: OnTerminalDispatch,
  ): Promise<TerminalCallResult> {
    // Knobless: the daemon races every fact (command_finished, prompt_ready,
    // close, activity-then-quiet stall, already-idle) — the model chooses
    // nothing (design/terminal-send-settled-by-default.md: no foresight).
    const startedAt = Date.now();
    this.debug("terminal.wait", { sessionId });

    let capture: Awaited<ReturnType<TerminalSessionManager["observeTerminal"]>>;
    try {
      capture = await this.terminalSessionManager.observeTerminal(sessionId, {
        view: "delta",
        lines: -50,
        await: "settled",
        quietMs: TERMINAL_WAIT_STALL_QUIET_MS,
        ...(onDispatched && { onDispatched }),
      });
    } catch (err) {
      const waitedMs = Date.now() - startedAt;
      if (this.isInterruptedError(err)) {
        return this.buildWaitEndedResult(sessionId, "interrupted", waitedMs, {
          error: "interrupted",
          note: WAIT_INTERRUPTED_NOTE,
          observe: true,
        });
      }
      if (this.isSupersededError(err)) {
        // No follow-up observe: the old turn must finish promptly so the
        // user's new message can start its turn.
        return {
          ...(await this.buildWaitEndedResult(sessionId, "superseded", waitedMs, {
            note: WAIT_SUPERSEDED_NOTE,
            observe: false,
          })),
          superseded: true,
        };
      }
      if (this.isLocalObserveTimeoutError(err)) {
        return this.buildWaitEndedResult(sessionId, "timeout", waitedMs, {
          note: WAIT_TIMEOUT_NOTE,
          observe: true,
        });
      }
      const transportError = this.normalizeTerminalTransportError(directive, err);
      if (transportError) {
        return this.buildTransportFailureResult(directive, transportError);
      }
      throw err;
    }

    const waitedMs = Date.now() - startedAt;
    const outcomeEvent = capture.outcome?.event;
    const waitOutcome: TerminalWaitOutcome =
      outcomeEvent === "settled" ||
      outcomeEvent === "stalled" ||
      outcomeEvent === "no_activity" ||
      outcomeEvent === "command_finished" ||
      outcomeEvent === "prompt_ready" ||
      outcomeEvent === "idle" ||
      outcomeEvent === "closed"
        ? outcomeEvent
        : "settled";
    const legacyDaemon = capture.outcome === undefined || capture.outcome === null;
    const exitCode =
      outcomeEvent === "command_finished" && typeof capture.outcome?.data.exit_code === "number"
        ? Math.trunc(capture.outcome.data.exit_code)
        : undefined;
    const note = legacyDaemon
      ? LEGACY_DAEMON_WAIT_NOTE
      : waitOutcome === "stalled"
        ? WAIT_STALLED_NOTE
        : waitOutcome === "no_activity"
          ? WAIT_NO_ACTIVITY_NOTE
          : waitOutcome === "idle"
            ? WAIT_IDLE_NOTE
            : waitOutcome === "closed"
              ? WAIT_CLOSED_NOTE
              : undefined;

    this.logTerminalOutput("terminal.wait delta", capture.output);
    const capped = capObservedOutput(capture.output);
    this.debug("terminal.wait resolved", {
      sessionId,
      outcome: waitOutcome,
      waitedMs,
      immediate: capture.outcome?.data.immediate === true,
    });

    return {
      kind: "wait",
      waitOutcome,
      waitedMs,
      ...(exitCode !== undefined ? { waitExitCode: exitCode } : {}),
      output: capped.output,
      outputBytes: capped.outputBytes,
      truncated: capped.truncated,
      linesCaptured: capture.linesCaptured,
      ...(capture.changed !== undefined ? { changed: capture.changed } : {}),
      ...(note ? { note } : {}),
      ...this.sessionContextFacts(sessionId),
      ...(capture.mode !== undefined ? { mode: capture.mode } : {}),
      ...(capture.integration !== undefined ? { integration: capture.integration } : {}),
      ...(capture.altScreen !== undefined ? { altScreen: capture.altScreen } : {}),
      openCommand: await this.resolveOpenCommand(sessionId),
    };
  }

  private async buildWaitEndedResult(
    sessionId: string,
    waitOutcome: Extract<TerminalWaitOutcome, "timeout" | "interrupted" | "superseded">,
    waitedMs: number,
    options: { note: string; error?: string; observe: boolean },
  ): Promise<TerminalCallResult> {
    let observed: Partial<TerminalCallResult> = {};
    if (options.observe) {
      // Best-effort delta so the model still sees what happened meanwhile.
      try {
        const capture = await this.terminalSessionManager.observeTerminal(sessionId, {
          view: "delta",
          lines: -50,
        });
        const capped = capObservedOutput(capture.output);
        observed = {
          output: capped.output,
          outputBytes: capped.outputBytes,
          truncated: capped.truncated,
          linesCaptured: capture.linesCaptured,
          ...(capture.changed !== undefined ? { changed: capture.changed } : {}),
          ...(capture.mode !== undefined ? { mode: capture.mode } : {}),
          ...(capture.integration !== undefined ? { integration: capture.integration } : {}),
          ...(capture.altScreen !== undefined ? { altScreen: capture.altScreen } : {}),
        };
      } catch (err) {
        this.logger.warn(
          { err, sessionId, component: "agent" },
          "Delta observation after an ended terminal.wait failed",
        );
      }
    }
    return {
      kind: "wait",
      waitOutcome,
      waitedMs,
      ...(options.error ? { error: options.error } : {}),
      note: options.note,
      ...this.sessionContextFacts(sessionId),
      ...observed,
      openCommand: await this.resolveOpenCommand(sessionId),
    };
  }

  private sessionContextFacts(sessionId: string): Partial<TerminalCallResult> {
    try {
      const context = this.terminalSessionManager.getSessionContext(sessionId);
      return {
        mode: context.mode,
        integration: context.integration ?? null,
        cwd: context.cwd ?? null,
      };
    } catch {
      return {};
    }
  }

  private gestureSentFacts(
    gesture: TerminalSendGesture,
    dispatched: boolean,
  ): Pick<TerminalCallResult, "textSent" | "keySent" | "submitted"> {
    return {
      textSent: dispatched && gesture.kind === "text",
      ...(gesture.kind === "text"
        ? { submitted: dispatched && (gesture.submit ?? true) }
        : {}),
      keySent: dispatched && gesture.kind === "key" ? gesture.key ?? null : null,
    };
  }

  private buildToolSummary(
    directive: TerminalToolCallDirective,
    result: TerminalCallResult,
  ): string {
    if (result.errorSummary) {
      return result.errorSummary;
    }

    switch (directive.tool) {
      case "terminal.send": {
        if (result.error === "ambiguous_interaction") {
          return "Invalid terminal.send input: provide exactly one of text or key";
        }
        if (result.error === "empty_interaction") {
          return "Invalid terminal.send input: provide text or key";
        }
        if (result.kind === "command") {
          const command = truncateForSummary(directive.text ?? "");
          if (result.error === "interrupted") {
            return `Command ${command} was dispatched, but the wait was interrupted by the user`;
          }
          if (result.status === "still_running") {
            return `Command ${command} is still running; wait for it with terminal.wait`;
          }
          if (result.status === "interactive") {
            return result.readiness?.ready === false
              ? `Launched ${command}; the program has not painted yet`
              : `Launched ${command}; the program is ready for input`;
          }
          if (result.status === "input_absorbed") {
            return `Typed ${command}; no shell command started`;
          }
          if (typeof result.exitCode === "number") {
            const duration =
              typeof result.durationMs === "number" ? ` in ${formatDuration(result.durationMs)}` : "";
            return `Ran ${command} (exit ${result.exitCode}${duration})`;
          }
          return `Ran ${command}`;
        }
        if (result.error === "interrupted") {
          return "Terminal send wait was interrupted by the user after the input was sent";
        }
        const action = describeSendGesture(directive);
        if (result.note && !result.delta) {
          return `${action}; the program is still active without settling`;
        }
        if (result.delta && !result.delta.changed) {
          return `${action}; no visible change on screen`;
        }
        if (result.delta?.changed) {
          return `${action}; observed new terminal content`;
        }
        return action;
      }
      case "terminal.observe": {
        if (result.error === "interrupted") {
          return "Terminal observe wait was interrupted by the user";
        }
        const view = result.view ?? directive.view ?? "delta";
        if (typeof directive.lines === "number") {
          return `Observed terminal ${view} (${directive.lines} lines)`;
        }
        return `Observed terminal ${view}`;
      }
      case "terminal.wait": {
        const waited =
          typeof result.waitedMs === "number" ? formatDuration(result.waitedMs) : null;
        switch (result.waitOutcome) {
          case "interrupted":
            return "Terminal wait was interrupted by the user";
          case "superseded":
            return "Terminal wait ended because the user sent a new message";
          case "timeout":
            return `Waited ${waited ?? "for the budget"}; the terminal is still busy`;
          case "stalled":
            return `Waited ${waited ?? ""}; output stopped changing — look at it`.replace("  ", " ");
          case "no_activity":
            return `Waited ${waited ?? ""}; nothing happened — the program looks idle`.replace(
              "  ",
              " ",
            );
          case "idle":
            return "Nothing to wait for: the terminal is idle at a prompt";
          case "closed":
            return `Waited ${waited ?? ""}; the terminal session closed`.replace("  ", " ");
          case "command_finished":
            return typeof result.waitExitCode === "number"
              ? `Waited ${waited ?? ""}; command finished (exit ${result.waitExitCode})`.replace("  ", " ")
              : `Waited ${waited ?? ""}; command finished`.replace("  ", " ");
          case "prompt_ready":
            return `Waited ${waited ?? ""}; back at the shell prompt`.replace("  ", " ");
          case "settled":
            return result.waitedMs !== undefined && result.waitedMs < 1000
              ? "Terminal is already settled"
              : `Waited ${waited ?? ""}; terminal settled`.replace("  ", " ");
          default:
            return waited ? `Waited ${waited} for the terminal` : "Waited for the terminal";
        }
      }
    }
  }

  private resolveTerminalSendGesture(
    directive: Extract<TerminalToolCallDirective, { tool: "terminal.send" }>,
  ): TerminalSendGestureResolution {
    const textPresent = typeof directive.text === "string";
    const keyPresent = typeof directive.key === "string";

    if (textPresent && keyPresent) {
      return { ok: false, error: "ambiguous_interaction" };
    }

    if (textPresent) {
      if ((directive.text ?? "").length === 0) {
        return { ok: false, error: "empty_interaction" };
      }
      return {
        ok: true,
        gesture: {
          kind: "text",
          text: directive.text,
          submit: directive.submit ?? true,
        },
      };
    }

    if (keyPresent) {
      const key = directive.key?.trim();
      if (!key) {
        return { ok: false, error: "empty_interaction" };
      }
      return {
        ok: true,
        gesture: { kind: "key", key },
      };
    }

    return { ok: false, error: "empty_interaction" };
  }

  private normalizeTerminalTransportError(
    directive: TerminalToolCallDirective,
    err: unknown,
  ): AgentTransportToolError | null {
    // Not a transport failure: the terminal's shell is gone. `executeDirective`
    // answers that for every tool.
    if (isTerminalLostError(err)) {
      throw err;
    }
    const isObserve = directive.tool === "terminal.observe" || directive.tool === "terminal.wait";
    return normalizeAgentTransportError(err, {
      MACHINE_DISCONNECTED: isObserve
        ? "The machine disconnected before terminal output could be observed."
        : "The machine disconnected before terminal input could be confirmed.",
      TIMEOUT: isObserve
        ? "Terminal observation timed out before the machine returned a result."
        : "Terminal input was sent, but the machine did not return a result before the timeout.",
      EXEC_FAILED: isObserve
        ? "Terminal output could not be observed because the terminal session was unavailable."
        : "Terminal input could not be delivered because the terminal session was unavailable.",
    });
  }

  private buildTransportFailureResult(
    directive: TerminalToolCallDirective,
    transportError: AgentTransportToolError,
  ): TerminalCallResult {
    const base = {
      error: transportError.error,
      errorCode: transportError.code,
      retryable: transportError.retryable,
      errorSummary: transportError.summary,
    };

    switch (directive.tool) {
      case "terminal.send":
        return {
          kind: "interaction_ack",
          dispatched: transportError.code === "TIMEOUT",
          textSent: false,
          keySent: null,
          delta: null,
          ...base,
        };
      case "terminal.observe":
        return {
          kind: "observation",
          view: directive.view ?? "delta",
          output: "",
          outputBytes: 0,
          ...base,
        };
      case "terminal.wait":
        return {
          kind: "wait",
          ...base,
        };
    }
  }

  private isInterruptedError(err: unknown): boolean {
    return err instanceof Error && err.message === "interrupted";
  }

  private isSupersededError(err: unknown): boolean {
    return err instanceof Error && err.message === "superseded_by_user_message";
  }

  private isLocalSendTimeoutError(err: unknown): boolean {
    return err instanceof Error && err.message === "send_timeout";
  }

  private isLocalObserveTimeoutError(err: unknown): boolean {
    return err instanceof Error && err.message === "observe_timeout";
  }

  private logTerminalOutput(tool: string, output: string): void {
    if (!this.openaiDebugEnabled) {
      return;
    }

    const lines = output.split("\n");
    const maxLines = 30;

    console.log(`\n┌─ ${tool} output (${lines.length} lines) ─────────────────────`);

    for (const line of lines.slice(0, maxLines)) {
      console.log(`│ ${line}`);
    }

    if (lines.length > maxLines) {
      console.log(`│ ... (${lines.length - maxLines} more lines)`);
    }

    console.log(`└${"─".repeat(50)}\n`);
  }

  private debug(message: string, meta?: Record<string, unknown>): void {
    if (!this.debugEnabled) {
      return;
    }
    this.logger.info({ ...meta, component: "agent" }, message);
  }
}

/** Tail-keeping cap for model-facing observe/wait output (see the constant). */
export function capObservedOutput(
  output: string,
  capBytes = TERMINAL_OBSERVE_OUTPUT_CAP_BYTES,
): { output: string; outputBytes: number; truncated: boolean } {
  const outputBytes = Buffer.byteLength(output, "utf-8");
  if (outputBytes <= capBytes) {
    return { output, outputBytes, truncated: false };
  }
  const buffer = Buffer.from(output, "utf-8");
  let tail = buffer.subarray(buffer.length - capBytes).toString("utf-8");
  // Drop a partial first line (and any replacement char from a split
  // multi-byte sequence) so the kept tail starts on a line boundary.
  const firstNewline = tail.indexOf("\n");
  if (firstNewline >= 0 && firstNewline < tail.length - 1) {
    tail = tail.slice(firstNewline + 1);
  }
  return {
    output: `[... earlier output omitted (${outputBytes - capBytes} bytes) ...]\n${tail}`,
    outputBytes,
    truncated: true,
  };
}

function truncateForSummary(text: string, maxChars = 96): string {
  const normalized = text.trim();
  const quoted = JSON.stringify(normalized);
  if (quoted.length <= maxChars) {
    return quoted;
  }
  return `${quoted.slice(0, Math.max(0, maxChars - 4)).trimEnd()}..."`;
}

function describeSendGesture(
  directive: Extract<TerminalToolCallDirective, { tool: "terminal.send" }>,
): string {
  if (typeof directive.text === "string" && directive.text.trim()) {
    return `Type ${truncateForSummary(directive.text)}`;
  }
  if (directive.key) {
    return `Send key ${directive.key}`;
  }
  return "Send interactive input";
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  const seconds = durationMs / 1000;
  if (seconds < 60) {
    return `${Number(seconds.toFixed(seconds < 10 ? 1 : 0))}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return `${minutes}m${remainder > 0 ? ` ${remainder}s` : ""}`;
}
