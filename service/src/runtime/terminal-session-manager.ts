import { Buffer } from "node:buffer";
import type { FastifyBaseLogger } from "fastify";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../db/client.js";
import {
  terminalSessionInputLogTable,
  terminalSessionTable
} from "../db/schema.js";
import { TERMINAL_PROTO_VERSION } from "../config.js";
import type {
  DaemonTransportRouter,
  DaemonTransportStatus,
} from "../transport/daemon-router.js";
import { daemonTransportRouter } from "../transport/composite-daemon-router.js";
import { TerminalEventBus } from "./event-bus.js";
import { TerminalIdleMonitor } from "./terminal/idle-monitor.js";
import { summarizeObservedOutput } from "./terminal/logging.js";
import {
  TerminalRequestDispatcher,
  type ObserveOptions,
  type ObserveResponsePayload,
  type ObserveResult,
  type SendInteraction,
  type SendResult,
  type SendResultPayload,
} from "./terminal/request-dispatcher.js";
import {
  TerminalOutputStore,
  type OutputRangeReadResult,
  type OutputTailReadResult,
} from "./terminal/output-store.js";
import {
  TerminalCommandStore,
  type TerminalCommandRecord,
} from "./terminal/terminal-command-store.js";
import { TerminalRuntimeState, type TerminalRuntimeContext } from "./terminal/runtime-state.js";
import { TerminalSessionStore, type OpenTerminalInput } from "./terminal/session-store.js";
import { commandOutputText } from "./terminal/command-output-text.js";
export { MAX_OPEN_TERMINALS_PER_THREAD, TerminalOpenError } from "./terminal/session-store.js";
export type { OpenTerminalInput } from "./terminal/session-store.js";
import { TERMINAL_LOST, type SessionState, type TerminalLostReason, type TerminalSession } from "./terminal/session-types.js";
import type { MachineId } from "../db/schema.js";
import { confirmPendingClose, listPendingCloses, notePendingCloseAttempt } from "./terminal/pending-close.js";

type TerminalStatusPayload = {
  state: string;
  info?: {
    pid?: number;
    cwd?: string;
    cols?: number;
    rows?: number;
    ring_next_offset?: number;
    mode?: string;
    integration?: string;
    /** On `closed`: the daemon verified the holder process exited. */
    close_confirmed?: boolean;
    /** On `close_failed`: why the close could not be confirmed. */
    error?: string;
    /** On `lost`: `machine_restarted` or `holder_gone`. */
    reason?: string;
  };
};

type TerminalOutputPayload = {
  data: string;
  byte_offset: number;
};

type TerminalEventPayload = {
  event: string;
  data: Record<string, unknown>;
  ts: number;
};

/** `terminal_grid` frame minus its envelope/session_id (forwarded verbatim). */
type TerminalGridPayload = Record<string, unknown>;

export type TerminalPathContext = {
  schema: "terminal_cwd_v1";
  source: "terminal_runtime_cache";
  reported_by: "prompt_ready_osc7";
  terminal_session_id: string;
  /** Handle of the terminal within its thread (`t1`). Absent on older stamps. */
  terminal?: string;
  /** Machine the terminal ran on. Absent on stamps written before many-terminals. */
  machine_id?: string;
  host_cwd: string;
  captured_at: string;
};

export type TerminalCommandOutput = {
  command: TerminalCommandRecord;
  /** The command's output byte range as plain text (lossy UTF-8, then `commandOutputText`). */
  output: string;
  /** Number of bytes represented by `output` (before UTF-8 decoding). */
  outputBytes: number;
  /** True when the caller's maxBytes cap trimmed the range (head-trimmed; tail kept). */
  truncated: boolean;
};

export { TERMINAL_LOST } from "./terminal/session-types.js";
export type { SessionState, TerminalLostReason, TerminalSession } from "./terminal/session-types.js";
export type { TerminalRuntimeContext } from "./terminal/runtime-state.js";
export type { TerminalCommandRecord } from "./terminal/terminal-command-store.js";
export type {
  ObserveOptions,
  ObserveResult,
  SendInteraction,
  SendResult,
} from "./terminal/request-dispatcher.js";

export class TerminalSessionManager {
  private readonly logger: FastifyBaseLogger;
  private readonly events: TerminalEventBus;
  private readonly sessionStore: TerminalSessionStore;
  private readonly runtimeState: TerminalRuntimeState;
  private readonly outputStore: TerminalOutputStore;
  private readonly commandStore: TerminalCommandStore;
  private readonly requestDispatcher: TerminalRequestDispatcher;
  private readonly idleMonitor: TerminalIdleMonitor;
  private readonly daemonTransport: DaemonTransportRouter;

  /**
   * Per-session ingest serialization. Gateways dispatch daemon frames
   * concurrently (`void handleIncoming` per socket message), so without this
   * queue, back-to-back terminal_output frames can finish their async DB work
   * out of order and emit SSE out of BYTE order — the browser then renders a
   * byte-perfect stored stream in the wrong order (live-only corruption found
   * in the 2026-08-17 §A validation run: zsh PROMPT_SP `%` artifacts).
   * Storage is offset-keyed and order-insensitive; SSE emission is not.
   * terminal_event frames are chained behind outputs on the same session so
   * event byte references never outrun emitted output (proto §6.4 rule).
   */
  private readonly sessionIngestQueues = new Map<string, Promise<void>>();

  /**
   * Grid-sync viewer refcounts per session (proto §6.8). Grid frames cost
   * WAN bandwidth, so the daemon only emits them while watched: the first
   * viewer sends `terminal_grid_watch enabled:true`, the last one leaving
   * sends `enabled:false`. Watch state dies with the daemon's attachment, so
   * every `ready` status while viewers exist re-arms it (idempotent; the
   * re-arm's fresh full frame is exactly what a client needs after an
   * ensure/resize anyway).
   */
  private readonly gridViewerCounts = new Map<string, number>();

  constructor(
    logger: FastifyBaseLogger,
    events: TerminalEventBus,
    daemonTransport: DaemonTransportRouter = daemonTransportRouter,
  ) {
    this.logger = logger;
    this.events = events;
    this.daemonTransport = daemonTransport;
    this.sessionStore = new TerminalSessionStore(logger, daemonTransport);
    this.runtimeState = new TerminalRuntimeState(logger);
    this.outputStore = new TerminalOutputStore(logger, events);
    this.commandStore = new TerminalCommandStore(logger);
    this.requestDispatcher = new TerminalRequestDispatcher({
      logger,
      getSession: (sessionId) => this.sessionStore.getSession(sessionId),
      getLastOffset: (sessionId) => this.outputStore.getLastOffset(sessionId),
      sendFrameToMachine: (machineId, payload) => this.daemonTransport.sendFrameToMachine(machineId, payload),
      summarizeObservedOutput,
    });
    this.idleMonitor = new TerminalIdleMonitor({
      logger,
      store: this.sessionStore,
      closeSession: (sessionId, reason) => this.closeSession(sessionId, reason),
    });
  }

  isMachineOnline(machineId: MachineId): boolean {
    return this.daemonTransport.isMachineOnline(machineId);
  }

  /**
   * Proto §6.7.4 compatibility gate: whether the session's daemon advertised
   * `capabilities.terminal_send_auto` in its last `hello`. Services must not
   * send `await:"auto"` to daemons that did not — an unknown await variant
   * fails their frame parse and tears down the control connection.
   */
  async supportsTerminalSendAuto(sessionId: string): Promise<boolean> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session) {
      return false;
    }
    const capabilities = await this.sessionStore.getMachineCapabilities(session.machineId);
    return capabilities?.terminal_send_auto === true;
  }

  getMachineTransportStatus(machineId: MachineId): DaemonTransportStatus {
    return this.daemonTransport.getTransportStatus(machineId);
  }

  /** Open a terminal for a thread. See `TerminalSessionStore.openTerminal`. */
  async openTerminal(input: OpenTerminalInput): Promise<{ session: TerminalSession; created: boolean }> {
    return this.sessionStore.openTerminal(input);
  }

  /** The terminal a tool call uses when it names none. */
  async getDefaultSessionForThread(threadId: string): Promise<TerminalSession | null> {
    return this.sessionStore.getDefaultSessionForThread(threadId);
  }

  async getSessionByHandle(threadId: string, handle: string): Promise<TerminalSession | null> {
    return this.sessionStore.getSessionByHandle(threadId, handle);
  }

  /** Every live terminal of the thread, oldest first. */
  async listSessionsForThread(threadId: string): Promise<TerminalSession[]> {
    return this.sessionStore.listSessionsForThread(threadId);
  }

  /**
   * A session addressed by id from a thread-scoped route. Returns it only if
   * it belongs to that thread, so an authorized thread can never be used to
   * reach another thread's terminal.
   */
  async getThreadSession(threadId: string, sessionId: string): Promise<TerminalSession | null> {
    const session = await this.sessionStore.getSession(sessionId);
    return session && session.threadId === threadId ? session : null;
  }

  async getSession(sessionId: string): Promise<TerminalSession | null> {
    return this.sessionStore.getSession(sessionId);
  }

  async getPathContextForSession(sessionId: string): Promise<TerminalPathContext | null> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session?.cwd) {
      return null;
    }

    return buildTerminalPathContext(session);
  }

  /** Path context of the thread's default terminal (where a user message is assumed to be about). */
  async getPathContextForThread(threadId: string): Promise<TerminalPathContext | null> {
    const session = await this.sessionStore.getDefaultSessionForThread(threadId);
    if (!session?.cwd) {
      return null;
    }

    return buildTerminalPathContext(session);
  }

  async ensureSession(sessionId: string): Promise<{ ok: boolean; resumed: boolean; created?: boolean; error?: string }> {
    // resume_from_offset = highest durably stored end offset; the daemon
    // backfills ring-buffered output from exactly this offset (§6.7.2).
    const resumeFromOffset = await this.outputStore.getStoredEndOffset(sessionId);
    return this.sessionStore.ensureSession(sessionId, { resumeFromOffset });
  }

  /**
   * Start a new shell for a lost terminal, in place: same session, handle and
   * stored output. The daemon's new holder writes a line saying the shell was
   * restarted before the shell starts, so every reader sees where the old one
   * ended. Refused unless the terminal is lost.
   */
  async restartTerminal(sessionId: string): Promise<
    | { ok: true; session: TerminalSession }
    | { ok: false; error: "session_not_found" | "not_lost" | "machine_offline" }
  > {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session || session.closedAt) {
      return { ok: false, error: "session_not_found" };
    }
    if (session.state !== "lost") {
      return { ok: false, error: "not_lost" };
    }
    if (!this.daemonTransport.isMachineOnline(session.machineId)) {
      return { ok: false, error: "machine_offline" };
    }
    const restarting = await this.sessionStore.beginRestart(sessionId);
    if (!restarting) {
      // Another restart won the row.
      return { ok: false, error: "not_lost" };
    }
    const ensured = await this.ensureSession(sessionId);
    if (!ensured.ok) {
      // The frame never left: the terminal is still lost, for the same reason.
      await this.sessionStore.markLost(sessionId, session.lostReason ?? "holder_gone");
      return { ok: false, error: "machine_offline" };
    }
    this.logger.info(
      { sessionId, machineId: session.machineId, lostReason: session.lostReason, component: "terminal_session_manager" },
      "Restarting lost terminal"
    );
    this.events.emit(sessionId, { event: "terminal.status", data: { state: "creating", info: {} } });
    return { ok: true, session: (await this.sessionStore.getSession(sessionId)) ?? restarting };
  }

  /**
   * A machine has connected and listed the sessions whose holder is alive.
   * Every other terminal of that machine that has had a shell is asked for
   * with an attach-only `terminal_ensure`: the daemon answers `lost` with the
   * reason, and `handleTerminalStatus` records it. Nothing is started.
   *
   * Call only for a daemon that advertises `terminal_session_report`. An
   * older daemon sends an empty list whatever it holds, and would start a
   * shell for an ensure without a holder.
   */
  async reconcileReportedSessions(machineId: MachineId, liveSessionIds: readonly string[]): Promise<number> {
    const live = new Set(liveSessionIds);
    const expected = await this.sessionStore.listStartedSessionIdsForMachine(machineId);
    const missing = expected.filter((sessionId) => !live.has(sessionId));
    for (const sessionId of missing) {
      this.daemonTransport.sendFrameToMachine(machineId, {
        proto: TERMINAL_PROTO_VERSION,
        type: "terminal_ensure",
        id: `msg_${ulid()}`,
        ts: Date.now(),
        ext: {},
        session_id: sessionId,
        mode: "attach",
      });
    }
    if (missing.length > 0) {
      this.logger.info(
        { machineId, reported: live.size, expected: expected.length, missing: missing.length, component: "terminal_session_manager" },
        "Machine did not report holders for started terminals; asking for each"
      );
    }
    return missing.length;
  }

  private async markSessionLost(sessionId: string, reason: TerminalLostReason): Promise<boolean> {
    const changed = await this.sessionStore.markLost(sessionId, reason);
    if (!changed) {
      return false;
    }
    // What the cache says about the old shell (mode, integration) is void.
    this.runtimeState.clearSessionCache(sessionId);
    this.requestDispatcher.rejectPendingRequestsForSession(sessionId, TERMINAL_LOST);
    this.events.emit(sessionId, {
      event: "terminal.status",
      data: { state: "lost", info: { reason } }
    });
    this.logger.info({ sessionId, reason, component: "terminal_session_manager" }, "Terminal lost: its holder is gone");
    return true;
  }

  async closeSession(sessionId: string, reason = "requested"): Promise<void> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session) {
      return;
    }

    // Withdraw access and record the close first, in one transaction. Whether
    // the frame below is delivered no longer decides anything: an undelivered
    // close is resent when the machine reconnects.
    await this.markSessionClosedLocally(sessionId, reason);
    await this.sendTerminalClose(session.machineId, sessionId, reason);
  }

  private async sendTerminalClose(machineId: MachineId, sessionId: string, reason: string | null): Promise<boolean> {
    const sent = this.daemonTransport.sendFrameToMachine(machineId, {
      proto: TERMINAL_PROTO_VERSION,
      type: "terminal_close",
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      session_id: sessionId,
      reason: reason ?? "requested"
    });
    if (sent) {
      // Bookkeeping only: the pending close itself is what guarantees a resend.
      await notePendingCloseAttempt(machineId, sessionId).catch((err) => {
        this.logger.warn({ machineId, sessionId, err, component: "terminal_session_manager" }, "Could not record a terminal close attempt");
      });
    }
    return sent;
  }

  /**
   * Ask a machine that has just connected to close every terminal the service
   * closed while it could not be reached, or closed without confirmation.
   */
  async resendPendingCloses(machineId: MachineId): Promise<number> {
    const closes = await listPendingCloses(machineId);
    for (const close of closes) {
      await this.sendTerminalClose(machineId, close.sessionId, close.reason);
    }
    if (closes.length > 0) {
      this.logger.info(
        { machineId, count: closes.length, component: "terminal_session_manager" },
        "Resent pending terminal closes"
      );
    }
    return closes.length;
  }

  async sendInput(
    sessionId: string,
    data: Buffer,
    options: { source?: "agent" | "user" | "system"; userId?: string; inputSeq?: number } = {}
  ): Promise<{ ok: boolean; error?: string }> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session) {
      return { ok: false, error: "session_not_found" };
    }
    if (session.state === "lost") {
      return { ok: false, error: TERMINAL_LOST };
    }

    const source = options.source ?? "agent";
    const payload = {
      proto: TERMINAL_PROTO_VERSION,
      type: "terminal_input",
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      session_id: sessionId,
      data: data.toString("base64"),
      // Predictive-echo sequencing (§6.8.3): pass-through, no storage.
      ...(options.inputSeq !== undefined ? { input_seq: options.inputSeq } : {})
    };

    const sent = this.daemonTransport.sendFrameToMachine(session.machineId, payload);
    if (!sent) {
      this.logger.warn({ sessionId }, "Failed to send terminal_input (bud offline)");
      return { ok: false, error: "machine_offline" };
    }

    await this.recordInput(sessionId, data, options);
    await this.bumpInputStats(sessionId, data.length);
    this.debug("terminal_input forwarded", {
      sessionId,
      bytes: data.length,
      source
    });
    return { ok: true };
  }

  async sendResize(sessionId: string, cols: number, rows: number): Promise<{ ok: boolean; error?: string }> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session) {
      return { ok: false, error: "session_not_found" };
    }
    if (session.state === "lost") {
      return { ok: false, error: TERMINAL_LOST };
    }

    const payload = {
      proto: TERMINAL_PROTO_VERSION,
      type: "terminal_resize",
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      session_id: sessionId,
      cols,
      rows
    };

    const sent = this.daemonTransport.sendFrameToMachine(session.machineId, payload);
    if (!sent) {
      this.logger.warn({ sessionId }, "Failed to send terminal_resize (bud offline)");
      return { ok: false, error: "machine_offline" };
    }

    await db
      .update(terminalSessionTable)
      .set({ cols, rows, lastActivityAt: new Date() })
      .where(eq(terminalSessionTable.sessionId, sessionId));

    this.debug("terminal_resize forwarded", { sessionId, cols, rows });
    return { ok: true };
  }

  private enqueueSessionIngest<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.sessionIngestQueues.get(sessionId) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.sessionIngestQueues.set(sessionId, tail);
    void tail.then(() => {
      if (this.sessionIngestQueues.get(sessionId) === tail) {
        this.sessionIngestQueues.delete(sessionId);
      }
    });
    return run;
  }

  async handleTerminalStatus(machineId: MachineId, sessionId: string, payload: TerminalStatusPayload): Promise<void> {
    return this.enqueueSessionIngest(sessionId, () => this.handleTerminalStatusInner(machineId, sessionId, payload));
  }

  private async handleTerminalStatusInner(machineId: MachineId, sessionId: string, payload: TerminalStatusPayload): Promise<void> {
    // Answers to `terminal_close`, handled before the session lookup: the
    // terminal row may be long gone (its thread or Bud deleted) while the
    // close was still owed. A pending close is keyed by this connection's
    // machine, so a machine can only settle its own.
    if (payload.state === "close_failed") {
      await notePendingCloseAttempt(machineId, sessionId, payload.info?.error ?? "close_failed");
      this.logger.warn({ machineId, sessionId, error: payload.info?.error, component: "terminal_session_manager" },
        "Machine could not confirm a terminal close; it stays pending");
      return;
    }
    if (payload.state === "closed" && payload.info?.close_confirmed === true) {
      // Only this proves the holder is gone. A bare `closed` from a daemon
      // without confirmed closes clears nothing.
      await confirmPendingClose(machineId, sessionId);
    }

    const session = await this.resolveOwnedSession(machineId, sessionId, "terminal_status");
    if (!session) {
      return;
    }

    if (payload.state === "lost") {
      // The holder is gone: the daemon found none for a frame addressed to
      // this session, or saw it die. The terminal stays open for a restart.
      if (session.closedAt) {
        return;
      }
      await this.markSessionLost(sessionId, payload.info?.reason === "machine_restarted" ? "machine_restarted" : "holder_gone");
      return;
    }

    await this.sessionStore.updateStatus(sessionId, payload);
    if (payload.state === "closed" && payload.info?.close_confirmed !== true && session.state !== "closed") {
      // The daemon announced a close it did not confirm (the shell exited, or
      // it predates confirmed closes). Ask for the confirmed one.
      await this.sendTerminalClose(machineId, sessionId, "daemon_closed");
    }
    this.runtimeState.applyStatusInfo(sessionId, payload.info);
    this.debug("terminal_status processed", { sessionId, state: payload.state });
    this.events.emit(sessionId, {
      event: "terminal.status",
      data: {
        state: payload.state,
        info: payload.info ?? {}
      }
    });

    // A fresh daemon attachment (ensure/reconnect/resize) reports `ready` and
    // has no watch state — re-arm while grid viewers exist.
    if (payload.state === "ready" && this.hasGridViewers(sessionId)) {
      await this.sendGridWatch(sessionId, true);
    }
  }

  async handleTerminalGrid(machineId: MachineId, sessionId: string, payload: TerminalGridPayload): Promise<void> {
    return this.enqueueSessionIngest(sessionId, () => this.handleTerminalGridInner(machineId, sessionId, payload));
  }

  private async handleTerminalGridInner(machineId: MachineId, sessionId: string, payload: TerminalGridPayload): Promise<void> {
    const session = await this.resolveOwnedSession(machineId, sessionId, "terminal_grid");
    if (!session) {
      return;
    }
    // Live-only forwarding, no storage: grid state is reconstructible (any
    // reconnecting grid viewer re-arms the watch and receives a full frame),
    // and buffering these would evict output events from the replay buffer.
    this.events.emit(
      sessionId,
      {
        event: "terminal.grid",
        data: { session_id: sessionId, ...payload }
      },
      { buffer: false }
    );
  }

  hasGridViewers(sessionId: string): boolean {
    return (this.gridViewerCounts.get(sessionId) ?? 0) > 0;
  }

  async addGridViewer(sessionId: string): Promise<void> {
    const next = (this.gridViewerCounts.get(sessionId) ?? 0) + 1;
    this.gridViewerCounts.set(sessionId, next);
    // EVERY viewer join re-arms (not just 0→1): a viewer joining an
    // already-watched session has no state, and the daemon cannot target one
    // SSE connection — the re-arm's fresh full frame seeds the newcomer and
    // is an idempotent no-op for existing viewers (found live in the browser
    // E2E: a second concurrent viewer could never seed and reconnect-looped).
    await this.sendGridWatch(sessionId, true);
  }

  async removeGridViewer(sessionId: string): Promise<void> {
    const current = this.gridViewerCounts.get(sessionId) ?? 0;
    if (current <= 1) {
      this.gridViewerCounts.delete(sessionId);
      if (current === 1) {
        await this.sendGridWatch(sessionId, false);
      }
      return;
    }
    this.gridViewerCounts.set(sessionId, current - 1);
  }

  private async sendGridWatch(sessionId: string, enabled: boolean): Promise<boolean> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session || session.state === "lost") {
      return false;
    }
    const payload = {
      proto: TERMINAL_PROTO_VERSION,
      type: "terminal_grid_watch",
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      session_id: sessionId,
      enabled
    };
    const sent = this.daemonTransport.sendFrameToMachine(session.machineId, payload);
    if (!sent && enabled) {
      // Bud offline: the eventual reconnect's `ready` status re-arms.
      this.debug("terminal_grid_watch not delivered (bud offline)", { sessionId });
    }
    return sent;
  }

  async handleTerminalOutput(machineId: MachineId, sessionId: string, payload: TerminalOutputPayload): Promise<void> {
    return this.enqueueSessionIngest(sessionId, () => this.handleTerminalOutputInner(machineId, sessionId, payload));
  }

  private async handleTerminalOutputInner(machineId: MachineId, sessionId: string, payload: TerminalOutputPayload): Promise<void> {
    const session = await this.resolveOwnedSession(machineId, sessionId, "terminal_output");
    if (!session) {
      return;
    }

    await this.outputStore.handleTerminalOutput(sessionId, payload, {
      onOutputObserved: ({ sessionId: currentSessionId, requestOffset, endOffset, outputBytes }) => {
        this.requestDispatcher.noteOutputObserved(currentSessionId, {
          requestOffset,
          endOffset,
          outputBytes
        });
      }
    });
  }

  async handleTerminalEvent(machineId: MachineId, sessionId: string, payload: TerminalEventPayload): Promise<void> {
    return this.enqueueSessionIngest(sessionId, () => this.handleTerminalEventInner(machineId, sessionId, payload));
  }

  private async handleTerminalEventInner(machineId: MachineId, sessionId: string, payload: TerminalEventPayload): Promise<void> {
    const session = await this.resolveOwnedSession(machineId, sessionId, "terminal_event");
    if (!session) {
      return;
    }

    const data = payload.data ?? {};
    switch (payload.event) {
      case "prompt_ready": {
        if (typeof data.cwd === "string" && data.cwd.trim().length > 0) {
          this.runtimeState.applyCwd(sessionId, data.cwd);
          try {
            await this.sessionStore.updateCwd(sessionId, data.cwd);
          } catch (err) {
            this.logger.warn({ err, sessionId }, "Failed to persist prompt_ready cwd");
          }
        }
        break;
      }
      case "mode_changed":
        this.runtimeState.applyModeChange(sessionId, data.mode, data.integration);
        break;
      case "command_started":
        if (typeof data.command_id === "string") {
          await this.commandStore.recordCommandStarted(session, {
            commandId: data.command_id,
            outputByteStart: asNonNegativeInteger(data.output_byte_start) ?? 0,
            ts: payload.ts
          });
        }
        break;
      case "command_finished":
        if (typeof data.command_id === "string") {
          await this.commandStore.recordCommandFinished(session, {
            commandId: data.command_id,
            exitCode: asInteger(data.exit_code),
            durationMs: asNonNegativeInteger(data.duration_ms),
            outputByteStart: asNonNegativeInteger(data.output_byte_start),
            outputByteEnd: asNonNegativeInteger(data.output_byte_end),
            ts: payload.ts
          });
        }
        break;
      case "output_gap":
        this.logger.warn(
          {
            sessionId,
            fromOffset: data.from_offset ?? null,
            resumeOffset: data.resume_offset ?? null,
            component: "terminal_session_manager"
          },
          "Terminal output gap reported (daemon ring truncated)"
        );
        break;
      case "settled":
        break;
      case "child_exited":
        // Session lifecycle: the root process exited, so the session is over.
        await this.markSessionClosedLocally(sessionId, "child_exited");
        // The shell is gone but its holder lingers; have the daemon remove it.
        await this.sendTerminalClose(machineId, sessionId, "child_exited");
        break;
      default:
        // Unknown terminal_event values are ignored (additive evolution) but
        // still forwarded to the browser stream below.
        break;
    }

    // Forward every terminal_event to the thread's terminal SSE verbatim
    // (§6.7.7). Non-output events carry no SSE id so Last-Event-ID stays an
    // output byte offset.
    this.events.emit(sessionId, {
      event: "terminal.event",
      data: {
        session_id: sessionId,
        event: payload.event,
        data,
        ts: payload.ts
      }
    });
  }

  async handleObserveResult(machineId: MachineId, sessionId: string, payload: ObserveResponsePayload): Promise<void> {
    return this.enqueueSessionIngest(sessionId, () => this.handleObserveResultInner(machineId, sessionId, payload));
  }

  private async handleObserveResultInner(machineId: MachineId, sessionId: string, payload: ObserveResponsePayload): Promise<void> {
    const session = await this.resolveOwnedSession(machineId, sessionId, "terminal_observe_result");
    if (!session) {
      return;
    }
    if (payload.mode || payload.integration) {
      this.runtimeState.applyModeChange(sessionId, payload.mode, payload.integration);
    }
    await this.requestDispatcher.handleObserveResult(sessionId, await this.lostIfNoHolder(session, payload));
  }

  async handleSendResult(machineId: MachineId, sessionId: string, payload: SendResultPayload): Promise<void> {
    return this.enqueueSessionIngest(sessionId, () => this.handleSendResultInner(machineId, sessionId, payload));
  }

  private async handleSendResultInner(machineId: MachineId, sessionId: string, payload: SendResultPayload): Promise<void> {
    const session = await this.resolveOwnedSession(machineId, sessionId, "terminal_send_result");
    if (!session) {
      return;
    }
    await this.requestDispatcher.handleSendResult(sessionId, await this.lostIfNoHolder(session, payload));
  }

  /**
   * The daemon answered a request with `session_not_found`: it has no holder
   * for this terminal. Record that, and fail the request as `terminal_lost`.
   * (A daemon that reports `lost` itself has usually done so just before.)
   */
  private async lostIfNoHolder<T extends { error: string | null }>(session: TerminalSession, payload: T): Promise<T> {
    if (payload.error !== "session_not_found" || session.closedAt) {
      return payload;
    }
    await this.markSessionLost(session.sessionId, "holder_gone");
    return { ...payload, error: TERMINAL_LOST };
  }

  getSessionContext(sessionId: string): TerminalRuntimeContext {
    return this.runtimeState.getSessionContext(sessionId);
  }

  getLastOffset(sessionId: string): number {
    return this.outputStore.getLastOffset(sessionId);
  }

  async tailOutput(sessionId: string, maxBytes: number): Promise<OutputTailReadResult> {
    return this.outputStore.tailOutput(sessionId, maxBytes);
  }

  async readOutputRange(
    sessionId: string,
    options: { startOffset: number; endOffset?: number; maxBytes: number },
  ): Promise<OutputRangeReadResult> {
    return this.outputStore.readRange(sessionId, options);
  }

  async getStoredOutputBytes(sessionId: string): Promise<number> {
    return this.outputStore.getStoredOutputBytes(sessionId);
  }

  /**
   * Internal API for the agent tool layer (terminal.run): fetch a persisted
   * command row and slice its output text from the durable output store by
   * byte range. UTF-8 decoding is lossy at slice edges; `maxBytes` caps the
   * returned slice, keeping the TAIL of the range (the most recent output).
   */
  async getCommandOutput(
    commandId: string,
    options: { maxBytes?: number } = {},
  ): Promise<TerminalCommandOutput | null> {
    const command = await this.commandStore.getCommand(commandId);
    if (!command) {
      return null;
    }

    const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? 64 * 1024));
    const rangeEnd =
      command.outputByteEnd ?? (await this.outputStore.getStoredEndOffset(command.terminalSessionId));
    const rangeStart = Math.min(command.outputByteStart, rangeEnd);
    const cappedStart = Math.max(rangeStart, rangeEnd - maxBytes);
    const truncatedByCap = cappedStart > rangeStart;

    const read = await this.outputStore.readRange(command.terminalSessionId, {
      startOffset: cappedStart,
      endOffset: rangeEnd,
      maxBytes
    });

    return {
      command,
      // Plain text for the agent: escape sequences, CR overwrites and the
      // closing OSC 133 marker resolved. outputBytes stays the raw byte count.
      output: commandOutputText(read.data.toString("utf-8")),
      outputBytes: read.data.length,
      truncated: truncatedByCap || read.truncated
    };
  }

  /**
   * Most recent `terminal_command` row for a session (by started_at, command_id
   * tie-break). Used by the agent tool layer so a still-running `terminal.run`
   * can report the actual command_id it dispatched.
   */
  async getLatestCommandForSession(sessionId: string): Promise<TerminalCommandRecord | null> {
    return this.commandStore.getLatestCommandForSession(sessionId);
  }

  async observeTerminal(
    sessionId: string,
    options: ObserveOptions = {},
    timeoutMs?: number
  ): Promise<ObserveResult> {
    // Budget: explicit override, else the dispatcher's policy (30s snapshots,
    // the long `TERMINAL_WAIT_TIMEOUT_MS` for awaited observes).
    return this.requestDispatcher.observeTerminal(sessionId, options, timeoutMs);
  }

  async sendInteraction(
    sessionId: string,
    interaction: SendInteraction,
    options: {
      timeoutMs?: number;
      onDispatched?: ObserveOptions["onDispatched"];
      rejectPendingRequestsWith?: string;
      onPendingRequestsRejected?: (count: number) => void;
    } = {}
  ): Promise<SendResult> {
    return this.requestDispatcher.sendInteraction(sessionId, interaction, options);
  }

  /**
   * Send ctrl+c to each of a thread's terminals that has a command still
   * running (its latest `terminal_command` has no finish), so stopping a thread
   * from elsewhere does not leave work running in a terminal nobody watches.
   * Closed and lost terminals and those on an offline machine are skipped.
   * Returns how many were interrupted; failures are logged, not thrown.
   */
  async interruptRunningCommands(threadId: string): Promise<number> {
    let interrupted = 0;
    for (const session of await this.sessionStore.listSessionsForThread(threadId)) {
      if (session.closedAt || session.state === "lost" || !this.isMachineOnline(session.machineId)) continue;
      const latest = await this.commandStore.getLatestCommandForSession(session.sessionId).catch(() => null);
      if (!latest || latest.commandFinishedAt !== null) continue;
      const result = await this.interruptSession(session.sessionId);
      if (result.ok) interrupted += 1;
    }
    return interrupted;
  }

  /** Send ctrl+c to one terminal and reject the requests pending on it. */
  async interruptSession(sessionId: string): Promise<{
    ok: boolean;
    sessionId?: string;
    dispatched?: boolean;
    rejectedPendingRequests?: number;
    error?: string;
  }> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session || session.closedAt) {
      return { ok: false, error: "no_terminal_session" };
    }
    const threadId = session.threadId;

    let rejectedPendingRequests = 0;

    try {
      const result = await this.requestDispatcher.sendInteraction(
        session.sessionId,
        { key: "ctrl+c" },
        {
          rejectPendingRequestsWith: "interrupted",
          onPendingRequestsRejected: (count) => {
            rejectedPendingRequests = count;
          },
        },
      );

      this.logger.info(
        {
          threadId,
          sessionId: session.sessionId,
          dispatched: result.dispatched,
          rejectedPendingRequests,
          component: "terminal_session_manager",
        },
        "Terminal interrupt sent",
      );

      return {
        ok: true,
        sessionId: session.sessionId,
        dispatched: result.dispatched,
        rejectedPendingRequests,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : "terminal_interrupt_failed";
      this.logger.warn(
        {
          threadId,
          sessionId: session.sessionId,
          error,
          rejectedPendingRequests,
          component: "terminal_session_manager",
        },
        "Terminal interrupt failed",
      );
      return {
        ok: false,
        sessionId: session.sessionId,
        rejectedPendingRequests,
        error,
      };
    }
  }

  async fetchStatus(sessionId: string): Promise<{
    state: SessionState | "none";
    info: Record<string, unknown> | null;
  }> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session) {
      return { state: "none", info: null };
    }

    const info: Record<string, unknown> = {
      cols: session.cols,
      rows: session.rows,
      started_at: session.startedAt?.toISOString(),
      last_activity_at: session.lastActivityAt?.toISOString(),
      output_log_bytes: session.outputLogBytes
    };

    return { state: session.state, info };
  }

  async fetchMetrics(sessionId: string): Promise<{
    sessionId: string;
    state: string;
    totalInputBytes: number;
    totalOutputBytes: number;
    storedOutputBytes: number;
    uptime: number | null;
    idleSeconds: number | null;
  }> {
    const row = await db.query.terminalSessionTable.findFirst({
      where: eq(terminalSessionTable.sessionId, sessionId)
    });

    if (!row) {
      return {
        sessionId,
        state: "none",
        totalInputBytes: 0,
        totalOutputBytes: 0,
        storedOutputBytes: 0,
        uptime: null,
        idleSeconds: null
      };
    }

    const now = Date.now();
    const uptime = row.startedAt ? Math.floor((now - row.startedAt.getTime()) / 1000) : null;
    const idleSeconds = row.lastActivityAt
      ? Math.floor((now - row.lastActivityAt.getTime()) / 1000)
      : null;

    return {
      sessionId,
      state: row.state,
      totalInputBytes: row.totalInputBytes ?? 0,
      totalOutputBytes: row.totalOutputBytes ?? 0,
      storedOutputBytes: row.outputLogBytes ?? 0,
      uptime,
      idleSeconds
    };
  }

  async fetchAggregateMetrics(): Promise<{
    totalSessions: number;
    byState: Record<string, number>;
    totalInputBytes: number;
    totalOutputBytes: number;
  }> {
    const all = await db.query.terminalSessionTable.findMany({
      columns: {
        state: true,
        totalInputBytes: true,
        totalOutputBytes: true
      }
    });

    const byState: Record<string, number> = {};
    let totalInputBytes = 0;
    let totalOutputBytes = 0;

    for (const row of all) {
      byState[row.state] = (byState[row.state] ?? 0) + 1;
      totalInputBytes += row.totalInputBytes ?? 0;
      totalOutputBytes += row.totalOutputBytes ?? 0;
    }

    return {
      totalSessions: all.length,
      byState,
      totalInputBytes,
      totalOutputBytes
    };
  }

  startIdleChecks(): void {
    this.idleMonitor.start();
  }

  stopIdleChecks(): void {
    this.idleMonitor.stop();
  }

  async clearCachesForMachine(machineId: MachineId): Promise<void> {
    const sessionIds = await this.sessionStore.listSessionIdsForMachine(machineId);
    this.runtimeState.clearSessionCaches(sessionIds);
    this.outputStore.clearSessionCaches(sessionIds);

    this.logger.info(
      { machineId, sessionCount: sessionIds.length, component: "terminal_session_manager" },
      "Cleared terminal caches for bud"
    );
  }

  async suspendSessionsForMachine(machineId: MachineId): Promise<void> {
    await this.sessionStore.suspendSessionsForMachine(machineId);
  }

  async clearEventBuffersForMachine(machineId: MachineId): Promise<void> {
    const sessionIds = await this.sessionStore.listSessionIdsForMachine(machineId, { activeOnly: true });
    for (const sessionId of sessionIds) {
      this.events.clearBuffer(sessionId);
    }

    this.logger.info(
      { machineId, sessionCount: sessionIds.length, component: "terminal_session_manager" },
      "Cleared event buffers for machine sessions"
    );
  }

  async emitMachineOfflineForSessions(machineId: MachineId): Promise<void> {
    const sessionIds = await this.sessionStore.listSessionIdsForMachine(machineId, { activeOnly: true });
    for (const sessionId of sessionIds) {
      // Presence transitions are live signals, never history: a replayed
      // stale offline/online pair makes clients treat an old transition as
      // fresh and reconnect — which loops forever on connections that never
      // resume by offset (found live in the grid-renderer browser E2E).
      this.events.emit(
        sessionId,
        {
          event: "terminal.machine_offline",
          data: { machine_id: machineId, reason: "disconnected" }
        },
        { buffer: false }
      );
    }

    this.logger.info(
      { machineId, sessionCount: sessionIds.length, component: "terminal_session_manager" },
      "Emitted machine_offline events for sessions"
    );
  }

  async emitMachineOnlineForSessions(machineId: MachineId): Promise<void> {
    const sessionIds = await this.sessionStore.listSessionIdsForMachine(machineId, { activeOnly: true });
    for (const sessionId of sessionIds) {
      // Live-only, like machine_offline above (never replay stale presence).
      this.events.emit(
        sessionId,
        {
          event: "terminal.machine_online",
          data: { machine_id: machineId }
        },
        { buffer: false }
      );
    }

    this.logger.info(
      { machineId, sessionCount: sessionIds.length, component: "terminal_session_manager" },
      "Emitted machine_online events for sessions"
    );
    // Terminals closed while the machine was away still have holders running there.
    await this.resendPendingCloses(machineId);
  }

  /**
   * Reject what is pending on the thread's terminals. Only a terminal with a
   * pending request is touched; the others are left alone.
   */
  async rejectPendingRequestsForThread(threadId: string, errorMessage: string): Promise<number> {
    const sessions = await this.sessionStore.listSessionsForThread(threadId);
    return this.requestDispatcher.rejectPendingRequestsForSessions(
      sessions.map((session) => session.sessionId),
      errorMessage,
    );
  }

  /** Close every live terminal of a thread (thread deletion). */
  async closeSessionsForThread(threadId: string, reason: string): Promise<number> {
    const sessions = await this.sessionStore.listSessionsForThread(threadId);
    for (const session of sessions) {
      await this.closeSession(session.sessionId, reason);
    }
    return sessions.length;
  }

  async rejectPendingRequestsForMachine(machineId: MachineId, errorMessage: string): Promise<number> {
    const sessionIds = await this.sessionStore.listSessionIdsForMachine(machineId, { activeOnly: true });
    return this.requestDispatcher.rejectPendingRequestsForSessions(sessionIds, errorMessage);
  }

  /**
   * S-C1 ownership guard: every inbound terminal frame handler resolves the
   * session and asserts it belongs to the authenticated daemon connection
   * before any write, emit, or pending-request resolution. Mismatches are
   * logged and the frame is dropped.
   */
  private async resolveOwnedSession(
    machineId: MachineId,
    sessionId: string,
    frameType: string,
  ): Promise<TerminalSession | null> {
    const session = await this.sessionStore.getSession(sessionId);
    if (!session) {
      this.logger.warn(
        { sessionId, machineId, frameType, component: "terminal_session_manager" },
        "Dropping terminal frame for unknown session"
      );
      return null;
    }
    if (session.machineId !== machineId) {
      this.logger.warn(
        {
          sessionId,
          frameMachineId: machineId,
          sessionMachineId: session.machineId,
          frameType,
          component: "terminal_session_manager"
        },
        "Dropping terminal frame from bud that does not own the session"
      );
      return null;
    }
    return session;
  }

  /**
   * Finish closing terminals whose rows another transaction has already closed
   * (and recorded pending closes for): drop runtime state, fail what was
   * waiting on them, tell viewers, and ask each machine to kill the holder.
   */
  async afterSessionsClosed(sessions: ReadonlyArray<{ sessionId: string; machineId: MachineId }>, reason: string): Promise<void> {
    for (const session of sessions) {
      this.releaseClosedSession(session.sessionId, reason);
      await this.sendTerminalClose(session.machineId, session.sessionId, reason);
    }
  }

  private async markSessionClosedLocally(sessionId: string, reason: string): Promise<void> {
    await this.sessionStore.markClosed(sessionId, { reason });
    this.releaseClosedSession(sessionId, reason);
  }

  private releaseClosedSession(sessionId: string, reason: string): void {
    this.runtimeState.clearSessionCache(sessionId);
    this.outputStore.clearSessionCache(sessionId);
    this.requestDispatcher.rejectPendingRequestsForSession(sessionId, "session_closed");

    this.events.emit(sessionId, {
      event: "terminal.status",
      data: { state: "closed", reason }
    });

    this.logger.info({ sessionId, reason }, "Session closed");
  }

  private async recordInput(
    sessionId: string,
    data: Buffer,
    options: { source?: "agent" | "user" | "system"; userId?: string }
  ) {
    try {
      await db.insert(terminalSessionInputLogTable).values({
        sessionId,
        data,
        source: options.source ?? "agent",
        userId: options.userId
      });
    } catch (err) {
      this.logger.warn({ sessionId, err }, "Failed to record terminal input");
    }
  }

  private async bumpInputStats(sessionId: string, deltaBytes: number) {
    try {
      await db
        .update(terminalSessionTable)
        .set({
          totalInputBytes: sql`total_input_bytes + ${deltaBytes}`,
          lastInputAt: new Date(),
          lastActivityAt: new Date()
        })
        .where(eq(terminalSessionTable.sessionId, sessionId));
    } catch (err) {
      this.logger.warn({ sessionId, err }, "Failed to update terminal input stats");
    }
  }

  private debug(message: string, meta?: Record<string, unknown>) {
    this.logger.info({ ...meta, component: "terminal_session_manager" }, message);
  }
}

function buildTerminalPathContext(session: TerminalSession): TerminalPathContext {
  return {
    schema: "terminal_cwd_v1",
    source: "terminal_runtime_cache",
    reported_by: "prompt_ready_osc7",
    terminal_session_id: session.sessionId,
    ...(session.handle ? { terminal: session.handle } : {}),
    // The machine that ran the terminal. A file link opens against this, not
    // against whatever the thread's default terminal is later.
    machine_id: session.machineId,
    host_cwd: session.cwd ?? "",
    captured_at: (session.lastActivityAt ?? session.startedAt ?? session.createdAt).toISOString(),
  };
}

function asInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function asNonNegativeInteger(value: unknown): number | null {
  const parsed = asInteger(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}
