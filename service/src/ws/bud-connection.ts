import { startMirror, receiveMirror, stopMirror } from "../bud-content/mirror.js";
import { TerminalCli } from "../agent/terminal-cli.js";
import { startListeners, stopListeners, receiveListeners } from "../proxy/listener-watch.js";
import { Buffer } from "node:buffer";
import { receiveBrowserResult } from "../browser/transport.js";
import { resolveConnectedMachineName } from "../machine-name.js";
import { registerBudLocalModelsFromCapabilities } from "../llm/local-llm-capabilities.js";
import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import type { RawData } from "ws";
import type WebSocket from "ws";
import { z } from "zod";
import { PROTO_VERSION, config } from "../config.js";
import { db } from "../db/client.js";
import { asMachineId, machineTable, deviceAuthFlowTable } from "../db/schema.js";
import { handleFileOpenResult as handleFileOpenRuntimeResult } from "../files/file-runtime.js";
import { handleFileResolveResult as handleFileResolveRuntimeResult } from "../files/file-resolve.js";
import {
  LOCAL_LLM_HTTP_STREAM_TYPE,
  handleLocalLlmOpenResult,
} from "../llm/local-llm-data-plane.js";
import { decodeBudFrame, encodeBudFrame, UnsupportedBudEnvelopePayloadError } from "../proto/wire.js";
import { handleProxyOpenResult as handleProxyOpenRuntimeResult } from "../proxy/proxy-runtime.js";
import {
  handleProxyWebSocketClose as handleProxyWebSocketRuntimeClose,
  handleProxyWebSocketError as handleProxyWebSocketRuntimeError,
  handleProxyWebSocketMessage as handleProxyWebSocketRuntimeMessage,
  handleProxyWebSocketOpenResult as handleProxyWebSocketRuntimeOpenResult,
} from "../proxy/proxy-ws-runtime.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";
import { isTerminalIntegration, isTerminalMode } from "../terminal/types.js";
import {
  finalizeDataPlaneSessionTracker,
  finalizeDataPlaneSessionsForControlTracker,
  getActiveDataPlaneSessionForMachine,
  handleDataPlaneStreamFrame as handleRuntimeDataPlaneStreamFrame,
  registerActiveDataPlaneSessionTracker,
  type DataPlaneSessionTracker,
} from "../transport/data-plane-router.js";
import { logGatewayDebug } from "./debug.js";
import { machineIdentity,
  EnvelopeSchema,
  ErrorFrameSchema,
  HelloProofSchema,
  HelloSchema,
  ReconnectReportSchema,
  TerminalEnvelopeSchema,
  TerminalEventSchema,
  TerminalGridSchema,
  TerminalObserveResultSchema,
  TerminalOutputSchema,
  TerminalSendResultSchema,
  TerminalStatusSchema,
} from "./protocol.js";
import type { ConnectionState, HelloFrame, HelloWithMachineId } from "./protocol.js";
import {
  SessionTracker,
  clearTrackerTimeout,
  deleteSessionTrackerIfCurrent,
  getActiveSessionTracker,
  registerActiveSessionTracker,
  sessions,
} from "./session-trackers.js";
import type { MachineId } from "../db/schema.js";
import { createBud } from "../buds/repository.js";

export class BudConnection {
  private state: ConnectionState = { kind: "awaiting_hello" };
  private lastPresenceWrite = 0;
  private tracker: SessionTracker | null = null;
  private readonly server: FastifyInstance;
  private readonly socket: WebSocket;
  private readonly terminalSessionManager: TerminalSessionManager;
  private readonly daemonStateStore = new DaemonStateStore();

  constructor(
    server: FastifyInstance,
    socket: WebSocket,
    terminalSessionManager: TerminalSessionManager
  ) {
    this.server = server;
    this.socket = socket;
    this.terminalSessionManager = terminalSessionManager;
    socket.on("close", () => {
      void this.handleClose();
    });
  }

  async start(): Promise<void> {
    this.socket.on("message", (raw: RawData) => {
      void this.handleIncoming(raw);
    });
  }

  private async handleIncoming(raw: RawData): Promise<void> {
    let decoded: string | null;
    try {
      decoded = this.decodeIncomingFrame(raw);
    } catch (err) {
      const violation = webSocketProtocolViolationFromError(err);
      this.server.log.warn(
        { err, code: violation.code, component: "ws_gateway" },
        "Rejected invalid WebSocket protocol frame",
      );
      await this.sendError(violation.code, violation.message);
      this.socket.close();
      return;
    }
    if (!decoded) {
      await this.sendError("PROTO_VERSION_MISMATCH", "Invalid frame encoding");
      this.socket.close();
      return;
    }
    await this.handleRaw(decoded);
  }

  private decodeIncomingFrame(raw: RawData): string | null {
    if (typeof raw === "string") {
      if (this.requiresEnvelopeBinaryFrame()) {
        throw new WebSocketProtocolViolation(
          "PROTO_VERSION_MISMATCH",
          "Binary BudEnvelope frames are required after capability negotiation",
        );
      }
      return raw;
    }
    if (Buffer.isBuffer(raw)) {
      return this.decodeIncomingBuffer(raw);
    }
    if (Array.isArray(raw)) {
      return this.decodeIncomingBuffer(Buffer.concat(raw));
    }
    if (raw instanceof ArrayBuffer) {
      return this.decodeIncomingBuffer(Buffer.from(raw));
    }
    return null;
  }

  private decodeIncomingBuffer(raw: Buffer): string {
    const text = raw.toString("utf-8");
    if (text.trimStart().startsWith("{")) {
      if (this.requiresEnvelopeBinaryFrame()) {
        throw new WebSocketProtocolViolation(
          "PROTO_VERSION_MISMATCH",
          "Binary BudEnvelope frames are required after capability negotiation",
        );
      }
      return text;
    }
    try {
      return JSON.stringify(decodeBudFrame(raw));
    } catch (err) {
      if (err instanceof UnsupportedBudEnvelopePayloadError) {
        throw new WebSocketProtocolViolation("UNSUPPORTED_PAYLOAD", err.message);
      }
      if (this.requiresEnvelopeBinaryFrame()) {
        throw new WebSocketProtocolViolation(
          "PROTO_VERSION_MISMATCH",
          "Invalid binary BudEnvelope frame",
        );
      }
      this.server.log.warn({ err }, "Failed to decode protobuf BudEnvelope; treating as pre-negotiation JSON text");
      return text;
    }
  }

  private async handleRaw(raw: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.server.log.warn({ err }, "Failed to parse WS frame");
      await this.sendError("PROTO_VERSION_MISMATCH", "Invalid JSON");
      this.socket.close();
      return;
    }

    const envelope = EnvelopeSchema.or(TerminalEnvelopeSchema).safeParse(parsed);
    if (!envelope.success) {
      await this.sendError("PROTO_VERSION_MISMATCH", "Invalid envelope");
      this.socket.close();
      return;
    }

    switch (envelope.data.type) {
      case "cli_request":
      case "cli_cancel": {
        const channel = this.cliChannel();
        if (channel) void this.cli.receive(channel, parsed).catch(() => {});
        break;
      }
      case "bud_mirror_status": {
        const tracker = this.getCurrentTracker();
        if (tracker) void receiveMirror(tracker, parsed)?.catch(() => {});
        break;
      }
      case "listener_status": {
        const tracker = this.getCurrentTracker();
        // Keep the control channel responsive while retirement waits for a
        // site lock. A newer report can cancel the pending retirement.
        if (tracker) void receiveListeners(tracker, parsed).catch((err) =>
          this.server.log.warn({ err }, "Listener report failed"));
        break;
      }
      case "browser_result": {
        const tracker = this.getCurrentTracker();
        if (tracker) receiveBrowserResult(tracker, parsed);
        break;
      }
      case "hello":
        await this.handleHello(parsed);
        break;
      case "hello_proof":
        await this.handleHelloProof(parsed);
        break;
      case "heartbeat":
        await this.handleHeartbeat(envelope.data.ts);
        break;
      case "terminal_status":
        await this.handleTerminalStatus(parsed);
        break;
      case "terminal_output":
        await this.handleTerminalOutput(parsed);
        break;
      case "terminal_event":
        await this.handleTerminalEvent(parsed);
        break;
      case "terminal_grid":
        await this.handleTerminalGrid(parsed);
        break;
      case "terminal_observe_result":
        await this.handleTerminalObserveResult(parsed);
        break;
      case "terminal_send_result":
        await this.handleTerminalSendResult(parsed);
        break;
      case "reconnect_report":
        await this.handleReconnectReport(parsed);
        break;
      case "stream_data":
      case "stream_credit":
      case "stream_reset":
      case "stream_close":
        await this.handleDataPlaneStreamFrame(parsed);
        break;
      case "proxy_open_result":
        await this.handleProxyOpenResult(parsed);
        break;
      case "proxy_ws_open_result":
        await this.handleProxyWebSocketOpenResult(parsed);
        break;
      case "proxy_ws_message":
        await this.handleProxyWebSocketMessage(parsed);
        break;
      case "proxy_ws_close":
        await this.handleProxyWebSocketClose(parsed);
        break;
      case "proxy_ws_error":
        await this.handleProxyWebSocketError(parsed);
        break;
      case "file_open_result":
        await this.handleFileOpenResult(parsed);
        break;
      case "local_llm_open_result":
        await this.handleLocalLlmOpenResult(parsed);
        break;
      case "file_resolve_result":
        await this.handleFileResolveResult(parsed);
        break;
      default:
        this.server.log.warn({ type: envelope.data.type }, "Unhandled WS frame type");
        break;
    }
  }

  private async handleTerminalStatus(raw: unknown) {
    if (!config.terminalEnabled) {
      return;
    }
    if (this.state.kind !== "connected") {
      logGatewayDebug({}, "terminal_status received before hello");
      return;
    }
    const result = TerminalStatusSchema.safeParse(raw);
    if (!result.success) {
      logGatewayDebug({ error: result.error.message }, "Invalid terminal_status frame");
      return;
    }

    const channel = this.cliChannel();
    await this.terminalSessionManager.handleTerminalStatus(this.state.machineId, result.data.session_id, {
      state: result.data.state,
      info: result.data.info
    });
    if (channel) await this.cli.status(channel, result.data).catch(() => {
      this.server.log.warn({ component: "terminal_cli" }, "Could not bind terminal CLI");
    });
  }

  private async handleTerminalOutput(raw: unknown) {
    if (!config.terminalEnabled) {
      this.server.log.warn({ component: "ws_gateway" }, "terminal_output ignored; terminalEnabled=false");
      return;
    }
    if (this.state.kind !== "connected") {
      this.server.log.warn({ component: "ws_gateway" }, "terminal_output received before hello");
      return;
    }
    const result = TerminalOutputSchema.safeParse(raw);
    if (!result.success) {
      this.server.log.warn({ error: result.error.message, component: "ws_gateway" }, "Invalid terminal_output frame");
      return;
    }

    this.server.log.info(
      {
        sessionId: result.data.session_id,
        machineId: this.state.machineId,
        byte_offset: result.data.byte_offset,
        component: "ws_gateway"
      },
      "terminal_output frame received from bud"
    );

    await this.terminalSessionManager.handleTerminalOutput(this.state.machineId, result.data.session_id, {
      data: result.data.data,
      byte_offset: result.data.byte_offset
    });
  }

  private async handleTerminalEvent(raw: unknown) {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalEventSchema.safeParse(raw);
    if (!result.success) {
      logGatewayDebug({ error: result.error.message }, "Invalid terminal_event frame");
      return;
    }

    await this.terminalSessionManager.handleTerminalEvent(this.state.machineId, result.data.session_id, {
      event: result.data.event,
      data: result.data.data,
      ts: result.data.ts,
    });
  }

  private async handleTerminalGrid(raw: unknown) {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalGridSchema.safeParse(raw);
    if (!result.success) {
      logGatewayDebug({ error: result.error.message }, "Invalid terminal_grid frame");
      return;
    }

    const { proto: _proto, type: _type, id: _id, ts: _ts, ext: _ext, session_id, ...grid } = result.data;
    await this.terminalSessionManager.handleTerminalGrid(this.state.machineId, session_id, grid);
  }

  private async handleTerminalObserveResult(raw: unknown) {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalObserveResultSchema.safeParse(raw);
    if (!result.success) {
      logGatewayDebug({ error: result.error.message }, "Invalid terminal_observe_result frame");
      return;
    }

    await this.terminalSessionManager.handleObserveResult(this.state.machineId, result.data.session_id, {
      requestId: result.data.request_id,
      view: result.data.view,
      output: result.data.output,
      linesCaptured: result.data.lines_captured,
      changed: result.data.changed ?? undefined,
      ...(isTerminalMode(result.data.mode) ? { mode: result.data.mode } : {}),
      ...(isTerminalIntegration(result.data.integration) ? { integration: result.data.integration } : {}),
      ...(typeof result.data.alt_screen === "boolean" ? { altScreen: result.data.alt_screen } : {}),
      ...(typeof result.data.cursor_row === "number" ? { cursorRow: result.data.cursor_row } : {}),
      ...(typeof result.data.cursor_col === "number" ? { cursorCol: result.data.cursor_col } : {}),
      ...(typeof result.data.ring_next_offset === "number"
        ? { ringNextOffset: result.data.ring_next_offset }
        : {}),
      ...(typeof result.data.output_ansi === "string" ? { outputAnsi: result.data.output_ansi } : {}),
      ...(result.data.outcome ? { outcome: result.data.outcome } : {}),
      error: result.data.error,
    });
  }

  private async handleTerminalSendResult(raw: unknown): Promise<void> {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalSendResultSchema.safeParse(raw);
    if (!result.success) {
      logGatewayDebug({ error: result.error.message }, "Invalid terminal_send_result frame");
      return;
    }

    await this.terminalSessionManager.handleSendResult(this.state.machineId, result.data.session_id, {
      requestId: result.data.request_id,
      dispatched: result.data.dispatched,
      outcome: result.data.outcome ?? null,
      error: result.data.error,
      ...(result.data.resolved_await ? { resolvedAwait: result.data.resolved_await } : {}),
      ...(typeof result.data.gated_ms === "number" ? { gatedMs: result.data.gated_ms } : {}),
      ...(typeof result.data.program_ready === "boolean"
        ? { programReady: result.data.program_ready }
        : {}),
    });
  }

  private async handleHello(raw: unknown) {
    const result = HelloSchema.safeParse(raw);
    if (!result.success) {
      await this.sendError("PROTO_VERSION_MISMATCH", "Malformed hello frame");
      this.socket.close();
      return;
    }
    const frame = result.data;
    if (!helloSupportsEnvelopeBinary(frame)) {
      await this.sendError("PROTO_VERSION_MISMATCH", "BudEnvelope websocket_binary capability is required");
      this.socket.close();
      return;
    }
    if (frame.token) {
      await this.handleEnrollmentHello(frame);
      return;
    }
    if (frame.machine_id) {
      await this.issueChallenge(frame as HelloWithMachineId);
      return;
    }
    await this.sendError("AUTH_FAILED", "hello requires token or machine_id");
    this.socket.close();
  }

  private async handleEnrollmentHello(frame: HelloFrame) {
    if (!frame.token) {
      await this.sendError("AUTH_FAILED", "Missing enrollment token");
      this.socket.close();
      return;
    }
    const bypassToken =
      config.devTokenBypass && frame.token === config.devTokenBypass ? config.devTokenBypass : null;

    // Every machine has an owner. The dev bypass enrolls on behalf of the
    // configured user; without one there is nobody to own the machine.
    const owner = config.devTokenBypassOwner;
    if (!bypassToken || !owner) {
      await this.sendError("AUTH_FAILED", bypassToken
        ? "DEV_BUD_TOKEN_BYPASS_OWNER must name the user who owns dev-enrolled machines"
        : "Enrollment tokens are disabled; use device claim");
      this.socket.close();
      return;
    }

    const machineId = asMachineId(`m_${ulid()}`);
    const deviceSecret = randomBytes(32).toString("base64url");
    const sessionId = `s_${ulid()}`;
    const now = new Date();

    await db.transaction(async (tx) => {
      await tx
        .insert(machineTable)
        .values({
          machineId,
          installationId: frame.installation_id,
          name: frame.name,
          os: frame.os,
          arch: frame.arch,
          version: frame.version,
          status: "online",
          lastSeenAt: now,
          deviceSecret,
          createdByUserId: owner,
          capabilities: frame.capabilities
        })
        .onConflictDoUpdate({
          target: machineTable.machineId,
          set: {
            installationId: frame.installation_id,
            name: frame.name,
            os: frame.os,
            arch: frame.arch,
            version: frame.version,
            status: "online",
            lastSeenAt: now,
            capabilities: frame.capabilities
          }
        });
      await createBud(tx, { owner, name: frame.name, machineId });
    });

    if (bypassToken) {
      this.server.log.warn({ machineId }, "Dev token bypass used for enrollment");
    }
    this.server.log.info({ machineId }, "Bud enrolled");

    this.state = {
      kind: "connected",
      machineId,
      sessionId,
      hello: frame
    };
    await this.registerSession(machineId, sessionId, frame);
    await this.sendFrame(
      "hello_ack",
      {
        session_id: sessionId,
        // Both names until every daemon reads `machine_id`.
        ...machineIdentity(machineId),
        device_secret: deviceSecret,
        heartbeat_sec: config.heartbeatSec
      },
      { useEnvelopeBinary: helloSupportsEnvelopeBinary(frame) },
    );
    this.startListenerWatch();
    await this.terminalSessionManager.emitMachineOnlineForSessions(machineId);
  }

  private async issueChallenge(frame: HelloWithMachineId) {
    const bud = await db.query.machineTable.findFirst({
      where: and(eq(machineTable.machineId, asMachineId(frame.machine_id)), isNull(machineTable.deletedAt))
    });
    if (!bud || !bud.deviceSecret) {
      await this.sendError("AUTH_FAILED", "Unknown machine_id");
      this.socket.close();
      return;
    }
    if (bud.installationId && frame.installation_id && bud.installationId !== frame.installation_id) {
      await this.sendError("AUTH_FAILED", "installation_id mismatch");
      this.socket.close();
      return;
    }

    const nonce = randomBytes(32).toString("base64url");
    this.state = {
      kind: "awaiting_proof",
      machineId: bud.machineId,
      deviceSecret: bud.deviceSecret,
      nonce,
      hello: frame,
      ownerUserId: bud.createdByUserId,
      currentName: bud.name ?? null
    };
    await this.sendFrame("hello_challenge", { nonce });
  }

  private async handleHelloProof(raw: unknown) {
    const result = HelloProofSchema.safeParse(raw);
    if (!result.success) {
      await this.sendError("AUTH_FAILED", "Malformed hello_proof");
      this.socket.close();
      return;
    }
    if (this.state.kind !== "awaiting_proof") {
      await this.sendError("AUTH_FAILED", "Unexpected hello_proof");
      this.socket.close();
      return;
    }
    const { machineId, deviceSecret, nonce, hello, ownerUserId, currentName } = this.state;
    const computed = createHmac("sha256", deviceSecret).update(nonce).digest("base64url");
    if (computed !== result.data.hmac) {
      await this.sendError("AUTH_FAILED", "Invalid proof");
      this.socket.close();
      return;
    }

    // hello.name is the daemon's REQUESTED name (raw hostname by default):
    // stabilize against the owner's other Buds so a deduped name like
    // "host-2" survives reconnects, while an explicit rename via
    // BUD_DEVICE_NAME still re-resolves fresh.
    const resolvedName = await resolveConnectedMachineName(machineId, hello.name, ownerUserId, currentName);

    const sessionId = `s_${ulid()}`;
    await db
      .update(machineTable)
      .set({
        installationId: hello.installation_id ?? undefined,
        status: "online",
        lastSeenAt: new Date(),
        name: resolvedName,
        os: hello.os,
        arch: hello.arch,
        version: hello.version,
        capabilities: hello.capabilities
      })
      .where(and(eq(machineTable.machineId, machineId), isNull(machineTable.deletedAt)));

    if (hello.installation_id) {
      await db
        .update(deviceAuthFlowTable)
        .set({
          status: "completed",
          completedAt: new Date(),
          issuedDeviceSecret: null
        })
        .where(
          and(
            eq(deviceAuthFlowTable.installationId, hello.installation_id),
            eq(deviceAuthFlowTable.machineId, machineId),
            eq(deviceAuthFlowTable.status, "approved")
          )
        );
    }

    this.state = {
      kind: "connected",
      machineId,
      sessionId,
      hello
    };
    await this.registerSession(machineId, sessionId, hello);
    await this.sendFrame("hello_ack", {
      session_id: sessionId,
      // Both names until every daemon reads `machine_id`.
        ...machineIdentity(machineId),
      heartbeat_sec: config.heartbeatSec
    });
    this.startListenerWatch();
    await this.terminalSessionManager.emitMachineOnlineForSessions(machineId);
  }

  private async handleHeartbeat(ts: number) {
    if (this.state.kind !== "connected") {
      return;
    }
    const now = Date.now();
    const tracker = this.getCurrentTracker();
    if (tracker) {
      tracker.lastHeartbeat = ts;
      this.scheduleTimeout(tracker);
    } else {
      this.server.log.info(
        { machineId: this.state.machineId, sessionId: this.state.sessionId },
        "Ignoring heartbeat for superseded bud session"
      );
      return;
    }
    if (now - this.lastPresenceWrite > 5_000) {
      this.lastPresenceWrite = now;
      await db
        .update(machineTable)
        .set({ lastSeenAt: new Date() })
        .where(and(eq(machineTable.machineId, this.state.machineId), isNull(machineTable.deletedAt)));
      await this.daemonStateStore.recordHeartbeat({
        deviceSessionId: tracker.deviceSessionId,
        transportSessionId: tracker.transportSessionId,
      });
    }
  }

  private async handleReconnectReport(raw: unknown): Promise<void> {
    if (this.state.kind !== "connected") {
      return;
    }
    const result = ReconnectReportSchema.safeParse(raw);
    if (!result.success) {
      logGatewayDebug({ error: result.error.message }, "Invalid reconnect_report frame");
      return;
    }
    if (result.data.machine_id !== this.state.machineId) {
      this.server.log.warn(
        { expectedMachineId: this.state.machineId, reportedMachineId: result.data.machine_id },
        "Ignoring reconnect_report with mismatched machine_id",
      );
      return;
    }

    const tracker = this.getCurrentTracker();
    const decision = await this.daemonStateStore.reconcileReconnectReport({
      machineId: this.state.machineId,
      deviceSessionId: result.data.device_session_id ?? tracker?.deviceSessionId ?? this.state.sessionId,
      transportSessionId: tracker?.transportSessionId ?? null,
      operations: result.data.operations,
      streams: result.data.streams,
      terminalSessions: result.data.terminal_sessions,
      localPolicyVersion: result.data.local_policy_version ?? null,
    });

    // The sessions whose holder is alive. Only a daemon that says its list is
    // complete is believed: an older one sends an empty list whatever it holds.
    if (config.terminalEnabled && this.state.hello.capabilities.terminal_session_report === true) {
      await this.terminalSessionManager.reconcileReportedSessions(this.state.machineId, result.data.terminal_sessions);
    }

    await this.sendFrame("reconciliation_decision", {
      operations: decision.operations,
      streams: decision.streams,
    });
  }

  private async handleDataPlaneStreamFrame(raw: unknown): Promise<void> {
    if (this.state.kind !== "connected") {
      this.server.log.warn({ component: "ws_gateway" }, "stream frame received before hello");
      return;
    }
    const tracker = this.getCurrentTracker();
    if (!tracker || !tracker.supportsStreamFrames) {
      this.server.log.warn(
        { machineId: this.state.machineId, component: "ws_gateway" },
        "Ignoring WebSocket stream frame from session without stream-frame support",
      );
      return;
    }
    const dataTracker = getActiveDataPlaneSessionForMachine({
      machineId: this.state.machineId,
      deviceSessionId: tracker.deviceSessionId ?? this.state.sessionId,
      transportKind: "websocket",
      includeDraining: true,
    });
    if (!dataTracker) {
      this.server.log.warn(
        { machineId: this.state.machineId, component: "ws_gateway" },
        "Ignoring WebSocket stream frame without active data-plane tracker",
      );
      return;
    }
    await handleRuntimeDataPlaneStreamFrame(dataTracker, raw, {
      logger: this.server.log,
      daemonStateStore: this.daemonStateStore,
      component: "ws_gateway",
    });
    await this.noteDataPlaneActivity(dataTracker);
  }

  private async handleProxyOpenResult(raw: unknown): Promise<void> {
    const frame = handleProxyOpenRuntimeResult(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid proxy_open_result frame");
      return;
    }
    this.server.log.debug?.(
      {
        streamId: frame.stream_id,
        operationId: frame.operation_id ?? null,
        accepted: frame.accepted,
        statusCode: frame.status_code ?? null,
        errorCode: frame.error?.code ?? null,
        component: "ws_gateway",
      },
      "Handled proxy_open_result frame",
    );
  }

  private async handleProxyWebSocketOpenResult(raw: unknown): Promise<void> {
    const frame = handleProxyWebSocketRuntimeOpenResult(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid proxy_ws_open_result frame");
      return;
    }
    this.server.log.debug?.(
      {
        wsSessionId: frame.ws_session_id,
        operationId: frame.operation_id ?? null,
        accepted: frame.accepted,
        selectedProtocol: frame.selected_protocol ?? null,
        errorCode: frame.error?.code ?? null,
        component: "ws_gateway",
      },
      "Handled proxy_ws_open_result frame",
    );
  }

  private async handleProxyWebSocketMessage(raw: unknown): Promise<void> {
    const frame = handleProxyWebSocketRuntimeMessage(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid proxy_ws_message frame");
      return;
    }
    this.server.log.debug?.(
      {
        wsSessionId: frame.ws_session_id,
        messageType: frame.message_type,
        component: "ws_gateway",
      },
      "Handled proxy_ws_message frame",
    );
  }

  private async handleProxyWebSocketClose(raw: unknown): Promise<void> {
    const frame = handleProxyWebSocketRuntimeClose(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid proxy_ws_close frame");
      return;
    }
    this.server.log.debug?.(
      {
        wsSessionId: frame.ws_session_id,
        closeCode: frame.code ?? null,
        component: "ws_gateway",
      },
      "Handled proxy_ws_close frame",
    );
  }

  private async handleProxyWebSocketError(raw: unknown): Promise<void> {
    const frame = handleProxyWebSocketRuntimeError(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid proxy_ws_error frame");
      return;
    }
    this.server.log.debug?.(
      {
        wsSessionId: frame.ws_session_id,
        errorCode: frame.error.code,
        component: "ws_gateway",
      },
      "Handled proxy_ws_error frame",
    );
  }

  private async handleFileOpenResult(raw: unknown): Promise<void> {
    const frame = handleFileOpenRuntimeResult(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid file_open_result frame");
      return;
    }
    this.server.log.debug?.(
      {
        streamId: frame.stream_id,
        operationId: frame.operation_id ?? null,
        accepted: frame.accepted,
        statusCode: frame.status_code ?? null,
        errorCode: frame.error?.code ?? null,
        component: "ws_gateway",
      },
      "Handled file_open_result frame",
    );
  }

  private async handleLocalLlmOpenResult(raw: unknown): Promise<void> {
    const frame = handleLocalLlmOpenResult(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid local_llm_open_result frame");
      return;
    }
    this.server.log.debug?.(
      {
        streamId: frame.stream_id,
        operationId: frame.operation_id,
        accepted: frame.accepted,
        statusCode: frame.status_code ?? null,
        errorCode: frame.error?.code ?? null,
        component: "ws_gateway",
      },
      "Handled local_llm_open_result frame",
    );
  }

  private async handleFileResolveResult(raw: unknown): Promise<void> {
    const frame = handleFileResolveRuntimeResult(raw);
    if (!frame) {
      this.server.log.warn({ component: "ws_gateway" }, "Invalid file_resolve_result frame");
      return;
    }
    this.server.log.debug?.(
      {
        operationId: frame.operation_id,
        accepted: frame.accepted,
        resolvedAgainst: frame.resolved_against ?? null,
        errorCode: frame.error?.code ?? null,
        component: "ws_gateway",
      },
      "Handled file_resolve_result frame",
    );
  }

  private async registerSession(machineId: MachineId, sessionId: string, hello: HelloFrame) {
    const deviceSession = await this.daemonStateStore.registerDeviceSession({
      deviceSessionId: sessionId,
      machineId,
      capabilities: hello.capabilities,
    });
    // Refresh the dynamic model catalog from the advertised local-LLM
    // servers (generic bud-local models resolve like catalog models).
    registerBudLocalModelsFromCapabilities(machineId, hello.capabilities);
    const transportSession = await this.daemonStateStore.registerTransportSession({
      machineId,
      deviceSessionId: deviceSession.deviceSessionId,
      transportKind: "websocket",
    });
    const tracker: SessionTracker = {
      machineId,
      sessionId,
      browserCapability: hello.capabilities.browser,
      deviceSessionId: deviceSession.deviceSessionId,
      transportSessionId: transportSession.transportSessionId,
      drainState: "active",
      lastHeartbeat: Date.now(),
      socket: this.socket,
      supportsEnvelopeBinary: this.peerSupportsEnvelopeBinary(),
      supportsStreamFrames: helloSupportsStreamFrames(hello),
      streamFamilies: streamFamiliesForHello(hello),
      dataTransportKind: "websocket",
    };
    const previous = registerActiveSessionTracker(sessions, tracker);
    this.tracker = tracker;
    if (tracker.supportsEnvelopeBinary && tracker.supportsStreamFrames && tracker.streamFamilies?.size) {
      let dataTracker: DataPlaneSessionTracker;
      dataTracker = {
        machineId,
        deviceSessionId: deviceSession.deviceSessionId,
        controlTransportSessionId: transportSession.transportSessionId,
        transportSessionId: transportSession.transportSessionId,
        transportKind: "websocket",
        role: "control_data",
        drainState: "active",
        lastSeenAt: Date.now(),
        lastSeenWrite: Date.now(),
        streams: new Set(tracker.streamFamilies),
        framesReceived: 0,
        bytesReceived: 0,
        runtimeStreams: new Map(),
        maxChunkBytes: config.dataPlaneMaxChunkBytes,
        initialCreditBytes: config.dataPlaneInitialCreditBytes,
        maxInFlightBytes: config.dataPlaneMaxInFlightBytes,
        sendFrame: (frame) => this.sendWebSocketDataPlaneFrame(tracker, frame),
        isActive: () =>
          tracker.socket.readyState === tracker.socket.OPEN &&
          getActiveSessionTracker(sessions, machineId, tracker) === tracker,
      };
      const previousDataTracker = registerActiveDataPlaneSessionTracker(dataTracker);
      if (previousDataTracker && previousDataTracker !== dataTracker) {
        previousDataTracker.drainState = "draining";
        await finalizeDataPlaneSessionTracker({
          tracker: previousDataTracker,
          reason: "superseded",
          logger: this.server.log,
          daemonStateStore: this.daemonStateStore,
        });
      }
    }
    this.server.log.info(
      {
        machineId,
        sessionId,
        replacedSessionId: previous?.sessionId ?? null,
        supportsStreamFrames: tracker.supportsStreamFrames ?? false,
        streamFamilies: tracker.streamFamilies ? Array.from(tracker.streamFamilies) : [],
      },
      previous ? "Replaced active bud session tracker" : "Registered active bud session tracker"
    );
    this.scheduleTimeout(tracker);
    if (previous && previous.socket !== tracker.socket && previous.socket.readyState === previous.socket.OPEN) {
      void this.closeTrackerTransport(previous, "superseded", { markUnknown: false });
      this.server.log.warn(
        {
          machineId,
          sessionId,
          replacedSessionId: previous.sessionId
        },
        "Closing superseded bud socket"
      );
      try {
        previous.socket.close();
      } catch {
        /* noop */
      }
    }
  }

  private scheduleTimeout(tracker: SessionTracker) {
    clearTrackerTimeout(tracker);
    tracker.timeout = setTimeout(() => {
      void this.handleTrackerTimeout(tracker);
    }, config.offlineGraceSec * 1000);
  }

  private async handleTrackerTimeout(tracker: SessionTracker): Promise<void> {
    const deleted = deleteSessionTrackerIfCurrent(sessions, tracker);
    if (!deleted) {
      this.server.log.info(
        { machineId: tracker.machineId, sessionId: tracker.sessionId },
        "Ignoring timeout for superseded bud session"
      );
      return;
    }
    this.server.log.warn(
      { machineId: tracker.machineId, sessionId: tracker.sessionId },
      "Active bud session heartbeat timed out"
    );
    await this.closeTrackerTransport(tracker, "heartbeat_timeout");
    await this.handleOfflineTransition(tracker.machineId);
    try {
      tracker.socket.close();
    } catch {
      /* noop */
    }
  }

  private async handleClose() {
    this.cli.close();
    if (this.state.kind === "connected") {
      const deleted = deleteSessionTrackerIfCurrent(sessions, this.tracker);
      if (!deleted) {
        clearTrackerTimeout(this.tracker);
        await this.closeTrackerTransport(this.tracker, "superseded", { markUnknown: false });
        this.server.log.info(
          { machineId: this.state.machineId, sessionId: this.state.sessionId },
          "Ignoring close for superseded bud session"
        );
      } else {
        this.server.log.info(
          { machineId: this.state.machineId, sessionId: this.state.sessionId },
          "Active bud session closed"
        );
        await this.closeTrackerTransport(this.tracker, "socket_closed");
        await this.handleOfflineTransition(this.state.machineId);
      }
    }
    this.tracker = null;
    this.state = { kind: "closed" };
  }

  private readonly cli = new TerminalCli();

  private cliChannel() {
    const tracker = this.getCurrentTracker();
    if (!tracker || !config.terminalEnabled || this.state.kind !== "connected") return null;
    const cli = this.state.hello.capabilities.cli;
    if (cli?.version !== 5 || !["context", "receipt", "web_view.list", "web_view.open", "web_view.close", "web_view.disable", "browser.exec", "browser.handoff"]
      .every(operation => cli.operations.includes(operation)) || !tracker.transportSessionId) return null;
    return {
      transportId: tracker.transportSessionId,
      machineId: tracker.machineId,
      current: () => this.getCurrentTracker() === tracker,
      send: (type: string, body: Record<string, unknown>) => this.sendFrame(type, body),
    };
  }

  private startListenerWatch(): void {
    const tracker = this.getCurrentTracker();
    if (!tracker || this.state.kind !== "connected") return;
    if (this.state.hello.capabilities.bud_mirror?.version === 1) {
      startMirror(tracker, () => this.getCurrentTracker() === tracker, body => this.sendFrame("bud_mirror_set", body));
    }
    startListeners(tracker, this.state.hello.capabilities.listeners === true,
      () => this.getCurrentTracker() === tracker, (body) => this.sendFrame("listener_watch", body),
      (err) => this.server.log.warn({ err, machineId: tracker.machineId }, "Listener watch failed"));
  }

  private getCurrentTracker(): SessionTracker | null {
    if (this.state.kind !== "connected") {
      return null;
    }
    return getActiveSessionTracker(sessions, this.state.machineId, this.tracker);
  }

  private async handleOfflineTransition(machineId: MachineId) {
    await this.terminalSessionManager.rejectPendingRequestsForMachine(machineId, "machine_offline");
    await this.terminalSessionManager.clearCachesForMachine(machineId);
    await this.terminalSessionManager.clearEventBuffersForMachine(machineId);
    await this.terminalSessionManager.suspendSessionsForMachine(machineId);
    await this.terminalSessionManager.emitMachineOfflineForSessions(machineId);
    await markMachineOffline(machineId, this.server);
  }

  private async noteDataPlaneActivity(tracker: DataPlaneSessionTracker): Promise<void> {
    const now = Date.now();
    tracker.lastSeenAt = now;
    if (tracker.lastSeenWrite && now - tracker.lastSeenWrite < 5_000) {
      return;
    }
    tracker.lastSeenWrite = now;
    await this.daemonStateStore.recordHeartbeat({
      deviceSessionId: tracker.deviceSessionId,
      transportSessionId: tracker.transportSessionId,
    });
  }

  private async closeTrackerTransport(
    tracker: SessionTracker | null | undefined,
    reason: string,
    options: { markUnknown?: boolean; markDraining?: boolean } = {},
  ): Promise<void> {
    if (!tracker) {
      return;
    }
    stopMirror(tracker);
    stopListeners(tracker);
    await finalizeDataPlaneSessionsForControlTracker({
      tracker,
      reason,
      markDraining: options.markDraining,
      logger: this.server.log,
      daemonStateStore: this.daemonStateStore,
    });
    if (tracker.transportSessionId) {
      await this.daemonStateStore.closeTransportSession({
        transportSessionId: tracker.transportSessionId,
        reason,
        markUnknown: options.markUnknown,
        markDraining: options.markDraining,
      });
    }
    if (tracker.deviceSessionId) {
      await this.daemonStateStore.closeDeviceSession({
        deviceSessionId: tracker.deviceSessionId,
        reason,
        markDraining: options.markDraining,
      });
    }
  }

  private async sendError(code: string, message: string) {
    const frame = {
      proto: PROTO_VERSION,
      type: "error",
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      code,
      message
    } satisfies z.infer<typeof ErrorFrameSchema>;
    await this.send(frame);
  }

  private async sendFrame(
    type: string,
    payload: Record<string, unknown>,
    options: { useEnvelopeBinary?: boolean } = {},
  ) {
    const frame = {
      proto: PROTO_VERSION,
      type,
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      ...payload
    };
    await this.send(frame, options);
  }

  private async send(frame: Record<string, unknown>, options: { useEnvelopeBinary?: boolean } = {}) {
    if (this.socket.readyState !== this.socket.OPEN) {
      return;
    }
    if (options.useEnvelopeBinary ?? this.peerSupportsEnvelopeBinary()) {
      this.socket.send(encodeBudFrame(frame));
      return;
    }
    this.socket.send(JSON.stringify(frame));
  }

  private async sendWebSocketDataPlaneFrame(
    tracker: SessionTracker,
    frame: Record<string, unknown>,
  ): Promise<void> {
    if (tracker.socket.readyState !== tracker.socket.OPEN) {
      throw new Error("WebSocket data-plane carrier is not active");
    }
    const payload = encodeBudFrame(frame);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (err) {
          reject(err);
          return;
        }
        resolve();
      };
      try {
        tracker.socket.send(payload, done);
        if (tracker.socket.send.length < 2) {
          done();
        }
      } catch (err) {
        reject(err);
      }
    });
  }

  private peerSupportsEnvelopeBinary(): boolean {
    if (this.state.kind === "awaiting_proof" || this.state.kind === "connected") {
      return helloSupportsEnvelopeBinary(this.state.hello);
    }
    return false;
  }

  private requiresEnvelopeBinaryFrame(): boolean {
    return this.peerSupportsEnvelopeBinary();
  }
}

class WebSocketProtocolViolation extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WebSocketProtocolViolation";
    this.code = code;
  }
}

function webSocketProtocolViolationFromError(err: unknown): WebSocketProtocolViolation {
  if (err instanceof WebSocketProtocolViolation) {
    return err;
  }
  if (err instanceof UnsupportedBudEnvelopePayloadError) {
    return new WebSocketProtocolViolation("UNSUPPORTED_PAYLOAD", err.message);
  }
  const message = err instanceof Error ? err.message : "Invalid WebSocket protocol frame";
  return new WebSocketProtocolViolation("PROTO_VERSION_MISMATCH", message);
}

async function markMachineOffline(machineId: MachineId, server: FastifyInstance) {
  await db
    .update(machineTable)
    .set({ status: "offline", lastSeenAt: new Date() })
    .where(eq(machineTable.machineId, machineId));
  server.log.info({ machineId }, "Bud marked offline");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function helloSupportsEnvelopeBinary(hello: HelloFrame): boolean {
  const envelope = hello.capabilities.bud_envelope;
  return envelope?.version === 1 && envelope.websocket_binary === true;
}

function helloSupportsStreamFrames(hello: HelloFrame): boolean {
  const envelope = hello.capabilities.bud_envelope;
  return (
    envelope?.version === 1 &&
    envelope.websocket_binary === true &&
    isRecord(envelope) &&
    envelope.stream_frames === true
  );
}

function streamFamiliesForHello(hello: HelloFrame): Set<string> {
  const families = new Set<string>();
  if (!helloSupportsStreamFrames(hello)) {
    return families;
  }
  if (isRecord(hello.capabilities.files) && hello.capabilities.files.workspace_read === true) {
    families.add("file_read");
  }
  if (isRecord(hello.capabilities.proxy) && hello.capabilities.proxy.localhost_http === true) {
    families.add("localhost_http_proxy");
  }
  if (isRecord(hello.capabilities.proxy) && hello.capabilities.proxy.localhost_websocket === true) {
    families.add("localhost_websocket_proxy");
  }
  if (helloHasHealthyLocalLlmDs4(hello)) {
    families.add(LOCAL_LLM_HTTP_STREAM_TYPE);
  }
  return families;
}

function helloHasHealthyLocalLlmDs4(hello: HelloFrame): boolean {
  const llm = hello.capabilities.llm;
  if (!isRecord(llm) || !Array.isArray(llm.servers)) {
    return false;
  }
  return llm.servers.some((server) => {
    if (!isRecord(server)) {
      return false;
    }
    const compatibility = Array.isArray(server.compatibility) ? server.compatibility : [];
    return (
      server.id === "ds4" &&
      server.provider === "ds4" &&
      server.healthy === true &&
      server.request_mode === "ds4_openai_responses" &&
      server.generation_path === "/v1/responses" &&
      compatibility.includes("openai_responses")
    );
  });
}
