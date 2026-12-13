import { startMirror, receiveMirror, stopMirror } from "../bud-content/mirror.js";
import { TerminalCli } from "../agent/terminal-cli.js";
import { startListeners, stopListeners, receiveListeners } from "../proxy/listener-watch.js";
import { createHmac, randomBytes } from "node:crypto";
import { receiveBrowserResult } from "../browser/transport.js";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import type { FastifyBaseLogger } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { PROTO_VERSION, config } from "../config.js";
import { db } from "../db/client.js";
import { asMachineId, machineTable, deviceAuthFlowTable } from "../db/schema.js";
import { resolveConnectedMachineName } from "../machine-name.js";
import { handleFileOpenResult } from "../files/file-runtime.js";
import { handleFileResolveResult as handleFileResolveRuntimeResult } from "../files/file-resolve.js";
import { handleLocalLlmOpenResult } from "../llm/local-llm-data-plane.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import { handleProxyOpenResult } from "../proxy/proxy-runtime.js";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";
import { isTerminalIntegration, isTerminalMode } from "../terminal/types.js";
import { finalizeGrpcDataSessionsForControlTracker } from "./data-gateway.js";
import { decodeGrpcLegacyJsonEnvelope, encodeGrpcLegacyJsonEnvelope } from "./envelope-codec.js";
import {
  deleteGrpcSessionTrackerIfCurrent,
  getActiveGrpcSessionTracker,
  grpcSessions,
  grpcDaemonTransportRouter,
  registerActiveGrpcSessionTracker,
  clearGrpcTrackerTimeout,
  type GrpcBudEnvelope,
  type GrpcControlCall,
  type GrpcSessionTracker,
} from "../transport/grpc-daemon-router.js";
import { clearGatewayDrain, startGatewayDrain } from "../transport/gateway-drain.js";
import { websocketDaemonTransportRouter } from "../transport/websocket-daemon-router.js";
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
} from "../ws/protocol.js";
import type { ConnectionState, HelloFrame, HelloWithMachineId } from "../ws/protocol.js";
import type { MachineId } from "../db/schema.js";
import { createBud } from "../buds/repository.js";

export type GrpcControlGatewayHandle = {
  close(): Promise<void>;
};

type LoadedBudProto = {
  bud: {
    v1: {
      BudControl: grpc.ServiceClientConstructor;
    };
  };
};

const GRPC_CONTROL_SHUTDOWN_REASON = "grpc_control_gateway_shutdown";

export async function startGrpcControlGateway(
  terminalSessionManager: TerminalSessionManager,
  logger: FastifyBaseLogger,
): Promise<GrpcControlGatewayHandle | null> {
  if (!config.grpcControlEnabled) {
    return null;
  }

  const server = new grpc.Server(grpcServerOptions());
  const services = loadBudControlServices();
  server.addService(services.BudControl.service, {
    connect(call: GrpcControlCall) {
      const connection = new GrpcControlConnection(call, terminalSessionManager, logger);
      connection.start();
    },
  });

  const address = `${config.grpcControlHost}:${config.grpcControlPort}`;
  await new Promise<void>((resolve, reject) => {
    server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });

  logger.info({ address, component: "grpc_control_gateway" }, "gRPC control gateway listening");

  return {
    async close() {
      startGatewayDrain({ reason: GRPC_CONTROL_SHUTDOWN_REASON });
      const activeSessions = Array.from(grpcSessions.values());
      const finalizations = await Promise.allSettled(
        activeSessions.map(async (session) => {
          session.drainState = "draining";
          if (!session.call.destroyed) {
            session.call.end();
          }
          await finalizeGrpcSessionTracker({
            tracker: session,
            reason: GRPC_CONTROL_SHUTDOWN_REASON,
            markDraining: true,
            terminalSessionManager,
            logger,
          });
        }),
      );
      for (const result of finalizations) {
        if (result.status === "rejected") {
          logger.error(
            { err: result.reason, component: "grpc_control_gateway" },
            "Failed to finalize gRPC session during shutdown",
          );
        }
      }

      return new Promise<void>((resolve) => {

        let done = false;
        let forceTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (forced: boolean) => {
          if (done) {
            return;
          }
          done = true;
          if (forceTimer) {
            clearTimeout(forceTimer);
          }
          clearGatewayDrain();
          logger.info({ forced, component: "grpc_control_gateway" }, "gRPC control gateway stopped");
          resolve();
        };
        forceTimer = setTimeout(() => {
          server.forceShutdown();
          finish(true);
        }, 5_000);
        server.tryShutdown(() => {
          finish(false);
        });
      });
    },
  };
}

export async function finalizeGrpcSessionTracker(args: {
  tracker: GrpcSessionTracker;
  reason: string;
  markDraining?: boolean;
  terminalSessionManager: TerminalSessionManager;
  logger: FastifyBaseLogger;
  daemonStateStore?: DaemonStateStore;
}): Promise<void> {
  const { tracker, reason, terminalSessionManager, logger } = args;
  if (tracker.finalized || tracker.finalizing) {
    clearGrpcTrackerTimeout(tracker);
    return;
  }

  tracker.drainState = args.markDraining ? "draining" : tracker.drainState;
  deleteGrpcSessionTrackerIfCurrent(tracker);
  clearGrpcTrackerTimeout(tracker);

  await closeGrpcTrackerDurable(args.daemonStateStore ?? new DaemonStateStore(), tracker, reason, {
    markDraining: args.markDraining,
    logger,
  });
  await handleOfflineTransitionIfNoOtherTransport(tracker.machineId, terminalSessionManager, logger);
}

class GrpcControlConnection {
  private state: ConnectionState = { kind: "awaiting_hello" };
  private tracker: GrpcSessionTracker | null = null;
  private lastPresenceWrite = 0;
  private inboundEnded = false;
  private pending = 0;
  private terminal = false;
  private closed = false;
  private readonly daemonStateStore = new DaemonStateStore();

  constructor(
    private readonly call: GrpcControlCall,
    private readonly terminalSessionManager: TerminalSessionManager,
    private readonly logger: FastifyBaseLogger,
  ) {}

  start(): void {
    this.call.on("data", (message: GrpcBudEnvelope) => {
      if (this.terminal) {
        return;
      }
      this.call.pause();
      this.pending += 1;
      void (async () => {
        try {
          const frame = decodeGrpcLegacyJsonEnvelope(message);
          await this.handleFrame(frame);
        } catch (err) {
          this.logger.warn({ err, component: "grpc_control_gateway" }, "Failed to process gRPC Bud frame");
          await this.sendError("PROTO_VERSION_MISMATCH", "Invalid gRPC BudEnvelope");
          this.endStream();
        } finally {
          this.pending -= 1;
          if (!this.terminal && !this.call.destroyed && !this.inboundEnded) {
            this.call.resume();
          }
          void this.maybeEnd();
        }
      })();
    });

    this.call.on("end", () => {
      this.inboundEnded = true;
      void this.maybeEnd();
    });

    this.call.on("cancelled", () => {
      void this.handleClose("client_cancelled");
    });

    this.call.on("error", (err) => {
      this.logger.warn({ err, component: "grpc_control_gateway" }, "gRPC control stream error");
      void this.handleClose("stream_error");
    });
  }

  private async maybeEnd(): Promise<void> {
    if (!this.inboundEnded || this.pending > 0 || this.terminal) {
      return;
    }
    this.endStream();
    await this.handleClose("stream_ended");
  }

  private async handleFrame(frame: Record<string, unknown>): Promise<void> {
    const envelope = EnvelopeSchema.or(TerminalEnvelopeSchema).safeParse(frame);
    if (!envelope.success) {
      await this.sendError("PROTO_VERSION_MISMATCH", "Invalid envelope");
      this.endStream();
      return;
    }

    switch (envelope.data.type) {
      case "cli_request":
      case "cli_cancel": {
        const channel = this.cliChannel();
        if (channel) void this.cli.receive(channel, frame).catch(() => {});
        break;
      }
      case "bud_mirror_status": {
        const tracker = this.getCurrentTracker();
        if (tracker) void receiveMirror(tracker, frame)?.catch(() => {});
        break;
      }
      case "listener_status": {
        const tracker = this.getCurrentTracker();
        // Keep the control channel responsive while retirement waits for a
        // site lock. A newer report can cancel the pending retirement.
        if (tracker) void receiveListeners(tracker, frame).catch((err) =>
          this.logger.warn({ err }, "Listener report failed"));
        break;
      }
      case "browser_result": {
        const tracker = this.getCurrentTracker();
        if (tracker) receiveBrowserResult(tracker, frame);
        break;
      }
      case "hello":
        await this.handleHello(frame);
        break;
      case "hello_proof":
        await this.handleHelloProof(frame);
        break;
      case "heartbeat":
        await this.handleHeartbeat(envelope.data.ts);
        break;
      case "terminal_status":
        await this.handleTerminalStatus(frame);
        break;
      case "terminal_output":
        await this.handleTerminalOutput(frame);
        break;
      case "terminal_event":
        await this.handleTerminalEvent(frame);
        break;
      case "terminal_grid":
        await this.handleTerminalGrid(frame);
        break;
      case "terminal_observe_result":
        await this.handleTerminalObserveResult(frame);
        break;
      case "terminal_send_result":
        await this.handleTerminalSendResult(frame);
        break;
      case "reconnect_report":
        await this.handleReconnectReport(frame);
        break;
      case "proxy_open_result":
        await this.handleProxyOpenResult(frame);
        break;
      case "file_open_result":
        await this.handleFileOpenResult(frame);
        break;
      case "file_resolve_result":
        await this.handleFileResolveResult(frame);
        break;
      case "local_llm_open_result":
        await this.handleLocalLlmOpenResult(frame);
        break;
      default:
        this.logger.warn(
          { type: envelope.data.type, component: "grpc_control_gateway" },
          "Unhandled gRPC Bud frame type",
        );
        break;
    }
  }

  private async handleHello(raw: unknown): Promise<void> {
    const result = HelloSchema.safeParse(raw);
    if (!result.success) {
      await this.sendError("PROTO_VERSION_MISMATCH", "Malformed hello frame");
      this.endStream();
      return;
    }
    const frame = result.data;
    if (frame.token) {
      await this.handleEnrollmentHello(frame);
      return;
    }
    if (frame.machine_id) {
      await this.issueChallenge(frame as HelloWithMachineId);
      return;
    }
    await this.sendError("AUTH_FAILED", "hello requires token or machine_id");
    this.endStream();
  }

  private async handleEnrollmentHello(frame: HelloFrame): Promise<void> {
    if (!frame.token) {
      await this.sendError("AUTH_FAILED", "Missing enrollment token");
      this.endStream();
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
      this.endStream();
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
          capabilities: frame.capabilities,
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
            capabilities: frame.capabilities,
          },
        });
      await createBud(tx, { owner, name: frame.name, machineId });
    });

    if (bypassToken) {
      this.logger.warn({ machineId, component: "grpc_control_gateway" }, "Dev token bypass used for enrollment");
    }

    this.state = { kind: "connected", machineId, sessionId, hello: frame };
    await this.registerSession(machineId, sessionId, frame);
    await this.sendFrame("hello_ack", {
      session_id: sessionId,
      // Both names until every daemon reads `machine_id`.
        ...machineIdentity(machineId),
      device_secret: deviceSecret,
      heartbeat_sec: config.heartbeatSec,
    });
    this.startListenerWatch();
    await this.terminalSessionManager.emitMachineOnlineForSessions(machineId);
  }

  private async issueChallenge(frame: HelloWithMachineId): Promise<void> {
    const bud = await db.query.machineTable.findFirst({
      where: and(eq(machineTable.machineId, asMachineId(frame.machine_id)), isNull(machineTable.deletedAt)),
    });
    if (!bud || !bud.deviceSecret) {
      await this.sendError("AUTH_FAILED", "Unknown machine_id");
      this.endStream();
      return;
    }
    if (bud.installationId && frame.installation_id && bud.installationId !== frame.installation_id) {
      await this.sendError("AUTH_FAILED", "installation_id mismatch");
      this.endStream();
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
      currentName: bud.name ?? null,
    };
    await this.sendFrame("hello_challenge", { nonce });
  }

  private async handleHelloProof(raw: unknown): Promise<void> {
    const result = HelloProofSchema.safeParse(raw);
    if (!result.success) {
      await this.sendError("AUTH_FAILED", "Malformed hello_proof");
      this.endStream();
      return;
    }
    if (this.state.kind !== "awaiting_proof") {
      await this.sendError("AUTH_FAILED", "Unexpected hello_proof");
      this.endStream();
      return;
    }
    const { machineId, deviceSecret, nonce, hello, ownerUserId, currentName } = this.state;
    const computed = createHmac("sha256", deviceSecret).update(nonce).digest("base64url");
    if (computed !== result.data.hmac) {
      await this.sendError("AUTH_FAILED", "Invalid proof");
      this.endStream();
      return;
    }

    // Stabilized display name — hello.name is the requested name (see
    // bud-name.ts); a deduped "host-2" must survive reconnects.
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
        capabilities: hello.capabilities,
      })
      .where(and(eq(machineTable.machineId, machineId), isNull(machineTable.deletedAt)));

    if (hello.installation_id) {
      await db
        .update(deviceAuthFlowTable)
        .set({
          status: "completed",
          completedAt: new Date(),
          issuedDeviceSecret: null,
        })
        .where(
          and(
            eq(deviceAuthFlowTable.installationId, hello.installation_id),
            eq(deviceAuthFlowTable.machineId, machineId),
            eq(deviceAuthFlowTable.status, "approved"),
          ),
        );
    }

    this.state = { kind: "connected", machineId, sessionId, hello };
    await this.registerSession(machineId, sessionId, hello);
    await this.sendFrame("hello_ack", {
      session_id: sessionId,
      // Both names until every daemon reads `machine_id`.
        ...machineIdentity(machineId),
      heartbeat_sec: config.heartbeatSec,
    });
    this.startListenerWatch();
    await this.terminalSessionManager.emitMachineOnlineForSessions(machineId);
  }

  private async handleHeartbeat(ts: number): Promise<void> {
    if (this.state.kind !== "connected") {
      return;
    }
    const tracker = this.getCurrentTracker();
    if (!tracker) {
      this.logger.info(
        { machineId: this.state.machineId, sessionId: this.state.sessionId, component: "grpc_control_gateway" },
        "Ignoring heartbeat for superseded gRPC Bud session",
      );
      return;
    }
    tracker.lastHeartbeat = ts;
    this.scheduleTimeout(tracker);

    const now = Date.now();
    if (now - this.lastPresenceWrite > 5_000) {
      this.lastPresenceWrite = now;
      await db.update(machineTable).set({ lastSeenAt: new Date() }).where(and(eq(machineTable.machineId, this.state.machineId), isNull(machineTable.deletedAt)));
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
      this.logger.warn(
        { error: result.error.message, component: "grpc_control_gateway" },
        "Invalid reconnect_report frame",
      );
      return;
    }
    if (result.data.machine_id !== this.state.machineId) {
      this.logger.warn(
        {
          expectedMachineId: this.state.machineId,
          reportedMachineId: result.data.machine_id,
          component: "grpc_control_gateway",
        },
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

  private async handleProxyOpenResult(raw: unknown): Promise<void> {
    const frame = handleProxyOpenResult(raw);
    if (!frame) {
      this.logger.warn(
        { component: "grpc_control_gateway" },
        "Invalid proxy_open_result frame",
      );
      return;
    }
    this.logger.debug?.(
      {
        streamId: frame.stream_id,
        operationId: frame.operation_id ?? null,
        accepted: frame.accepted,
        statusCode: frame.status_code ?? null,
        errorCode: frame.error?.code ?? null,
        component: "grpc_control_gateway",
      },
      "Handled proxy_open_result frame",
    );
  }

  private async handleFileOpenResult(raw: unknown): Promise<void> {
    const frame = handleFileOpenResult(raw);
    if (!frame) {
      this.logger.warn(
        { component: "grpc_control_gateway" },
        "Invalid file_open_result frame",
      );
      return;
    }
    this.logger.debug?.(
      {
        streamId: frame.stream_id,
        operationId: frame.operation_id ?? null,
        accepted: frame.accepted,
        statusCode: frame.status_code ?? null,
        errorCode: frame.error?.code ?? null,
        component: "grpc_control_gateway",
      },
      "Handled file_open_result frame",
    );
  }

  private async handleFileResolveResult(raw: unknown): Promise<void> {
    const frame = handleFileResolveRuntimeResult(raw);
    if (!frame) {
      this.logger.warn(
        { component: "grpc_control_gateway" },
        "Invalid file_resolve_result frame",
      );
      return;
    }
    this.logger.debug?.(
      {
        operationId: frame.operation_id,
        accepted: frame.accepted,
        resolvedAgainst: frame.resolved_against ?? null,
        errorCode: frame.error?.code ?? null,
        component: "grpc_control_gateway",
      },
      "Handled file_resolve_result frame",
    );
  }

  private async handleLocalLlmOpenResult(raw: unknown): Promise<void> {
    const frame = handleLocalLlmOpenResult(raw);
    if (!frame) {
      this.logger.warn(
        { component: "grpc_control_gateway" },
        "Invalid local_llm_open_result frame",
      );
      return;
    }
    this.logger.debug?.(
      {
        streamId: frame.stream_id,
        operationId: frame.operation_id,
        accepted: frame.accepted,
        statusCode: frame.status_code ?? null,
        errorCode: frame.error?.code ?? null,
        component: "grpc_control_gateway",
      },
      "Handled local_llm_open_result frame",
    );
  }

  private async handleTerminalStatus(raw: unknown): Promise<void> {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalStatusSchema.safeParse(raw);
    if (!result.success) {
      this.logger.warn(
        { error: result.error.message, component: "grpc_control_gateway" },
        "Invalid terminal_status frame",
      );
      return;
    }
    const channel = this.cliChannel();
    await this.terminalSessionManager.handleTerminalStatus(this.state.machineId, result.data.session_id, {
      state: result.data.state,
      info: result.data.info,
    });
    if (channel) await this.cli.status(channel, result.data).catch(() => {
      this.logger.warn({ component: "terminal_cli" }, "Could not bind terminal CLI");
    });
  }

  private async handleTerminalOutput(raw: unknown): Promise<void> {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalOutputSchema.safeParse(raw);
    if (!result.success) {
      this.logger.warn(
        { error: result.error.message, component: "grpc_control_gateway" },
        "Invalid terminal_output frame",
      );
      return;
    }
    await this.terminalSessionManager.handleTerminalOutput(this.state.machineId, result.data.session_id, {
      data: result.data.data,
      byte_offset: result.data.byte_offset,
    });
  }

  private async handleTerminalEvent(raw: unknown): Promise<void> {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalEventSchema.safeParse(raw);
    if (!result.success) {
      this.logger.warn(
        { error: result.error.message, component: "grpc_control_gateway" },
        "Invalid terminal_event frame",
      );
      return;
    }
    await this.terminalSessionManager.handleTerminalEvent(this.state.machineId, result.data.session_id, {
      event: result.data.event,
      data: result.data.data,
      ts: result.data.ts,
    });
  }

  private async handleTerminalGrid(raw: unknown): Promise<void> {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalGridSchema.safeParse(raw);
    if (!result.success) {
      this.logger.warn(
        { error: result.error.message, component: "grpc_control_gateway" },
        "Invalid terminal_grid frame",
      );
      return;
    }
    const { proto: _proto, type: _type, id: _id, ts: _ts, ext: _ext, session_id, ...grid } = result.data;
    await this.terminalSessionManager.handleTerminalGrid(this.state.machineId, session_id, grid);
  }

  private async handleTerminalObserveResult(raw: unknown): Promise<void> {
    if (!config.terminalEnabled || this.state.kind !== "connected") {
      return;
    }
    const result = TerminalObserveResultSchema.safeParse(raw);
    if (!result.success) {
      this.logger.warn(
        { error: result.error.message, component: "grpc_control_gateway" },
        "Invalid terminal_observe_result frame",
      );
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
      this.logger.warn(
        { error: result.error.message, component: "grpc_control_gateway" },
        "Invalid terminal_send_result frame",
      );
      return;
    }
    await this.terminalSessionManager.handleSendResult(this.state.machineId, result.data.session_id, {
      requestId: result.data.request_id,
      dispatched: result.data.dispatched,
      outcome: result.data.outcome ?? null,
      error: result.data.error,
    });
  }

  private async registerSession(machineId: MachineId, sessionId: string, hello: HelloFrame): Promise<void> {
    const deviceSession = await this.daemonStateStore.registerDeviceSession({
      deviceSessionId: sessionId,
      machineId,
      capabilities: hello.capabilities,
    });
    const transportSession = await this.daemonStateStore.registerTransportSession({
      machineId,
      deviceSessionId: deviceSession.deviceSessionId,
      transportKind: "h2_grpc",
      remoteAddr: this.call.getPeer?.(),
      userAgent: "grpc-js",
    });
    const tracker: GrpcSessionTracker = {
      machineId,
      sessionId,
      browserCapability: hello.capabilities.browser,
      deviceSessionId: deviceSession.deviceSessionId,
      transportSessionId: transportSession.transportSessionId,
      drainState: "active",
      lastHeartbeat: Date.now(),
      call: this.call,
    };
    const previous = registerActiveGrpcSessionTracker(tracker);
    this.tracker = tracker;
    this.logger.info(
      {
        machineId,
        sessionId,
        replacedSessionId: previous?.sessionId ?? null,
        component: "grpc_control_gateway",
      },
      previous ? "Replaced active gRPC Bud session tracker" : "Registered active gRPC Bud session tracker",
    );
    this.scheduleTimeout(tracker);
    if (previous && previous.call !== tracker.call && !previous.call.destroyed) {
      await this.closeTrackerTransport(previous, "superseded", { markUnknown: false });
      previous.call.end();
    }
  }

  private scheduleTimeout(tracker: GrpcSessionTracker): void {
    if (tracker.timeout) {
      clearTimeout(tracker.timeout);
    }
    tracker.timeout = setTimeout(() => {
      void this.handleTrackerTimeout(tracker);
    }, config.offlineGraceSec * 1000);
  }

  private async handleTrackerTimeout(tracker: GrpcSessionTracker): Promise<void> {
    const deleted = deleteGrpcSessionTrackerIfCurrent(tracker);
    if (!deleted) {
      this.logger.info(
        { machineId: tracker.machineId, sessionId: tracker.sessionId, component: "grpc_control_gateway" },
        "Ignoring timeout for superseded gRPC Bud session",
      );
      return;
    }
    this.logger.warn(
      { machineId: tracker.machineId, sessionId: tracker.sessionId, component: "grpc_control_gateway" },
      "Active gRPC Bud session heartbeat timed out",
    );
    await this.closeTrackerTransport(tracker, "heartbeat_timeout");
    await this.handleOfflineTransitionIfNoOtherTransport(tracker.machineId);
    this.closed = true;
    this.terminal = true;
    this.tracker = null;
    this.state = { kind: "closed" };
    if (!this.call.destroyed) {
      this.call.end();
    }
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
      (err) => this.logger.warn({ err, machineId: tracker.machineId }, "Listener watch failed"));
  }

  private getCurrentTracker(): GrpcSessionTracker | null {
    if (this.state.kind !== "connected") {
      return null;
    }
    return getActiveGrpcSessionTracker(this.state.machineId, this.tracker);
  }

  private async handleClose(reason: string): Promise<void> {
    this.cli.close();
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.terminal = true;
    if (this.state.kind === "connected") {
      const deleted = deleteGrpcSessionTrackerIfCurrent(this.tracker);
      if (!deleted) {
        clearGrpcTrackerTimeout(this.tracker);
        if (this.tracker?.finalizing || this.tracker?.finalized) {
          this.logger.info(
            { machineId: this.state.machineId, sessionId: this.state.sessionId, component: "grpc_control_gateway" },
            "Ignoring close for finalized gRPC Bud session",
          );
        } else {
          await this.closeTrackerTransport(this.tracker, "superseded", { markUnknown: false });
          this.logger.info(
            { machineId: this.state.machineId, sessionId: this.state.sessionId, component: "grpc_control_gateway" },
            "Ignoring close for superseded gRPC Bud session",
          );
        }
      } else {
        this.logger.info(
          { machineId: this.state.machineId, sessionId: this.state.sessionId, reason, component: "grpc_control_gateway" },
          "Active gRPC Bud session closed",
        );
        await this.closeTrackerTransport(this.tracker, reason);
        await this.handleOfflineTransitionIfNoOtherTransport(this.state.machineId);
      }
    }
    this.tracker = null;
    this.state = { kind: "closed" };
  }

  private async handleOfflineTransitionIfNoOtherTransport(machineId: MachineId): Promise<void> {
    await handleOfflineTransitionIfNoOtherTransport(machineId, this.terminalSessionManager, this.logger);
  }

  private async closeTrackerTransport(
    tracker: GrpcSessionTracker | null | undefined,
    reason: string,
    options: { markUnknown?: boolean; markDraining?: boolean } = {},
  ): Promise<void> {
    if (!tracker) {
      return;
    }
    stopMirror(tracker);
    stopListeners(tracker);
    await closeGrpcTrackerDurable(this.daemonStateStore, tracker, reason, {
      ...options,
      logger: this.logger,
    });
  }

  private async sendError(code: string, message: string): Promise<void> {
    const frame = {
      proto: PROTO_VERSION,
      type: "error",
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      code,
      message,
    } satisfies z.infer<typeof ErrorFrameSchema>;
    await this.send(frame);
  }

  private async sendFrame(type: string, payload: Record<string, unknown>): Promise<void> {
    await this.send({
      proto: PROTO_VERSION,
      type,
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      ...payload,
    });
  }

  private async send(frame: Record<string, unknown>): Promise<void> {
    if (this.call.destroyed) {
      return;
    }
    const envelope = encodeGrpcLegacyJsonEnvelope(frame, { transportKind: "h2_grpc" });
    if (this.call.write(envelope)) {
      return;
    }
    await once(this.call, "drain");
  }

  private endStream(): void {
    if (!this.call.destroyed) {
      this.call.end();
    }
    this.terminal = true;
    void this.handleClose("server_closed");
  }
}

async function handleOfflineTransitionIfNoOtherTransport(
  machineId: MachineId,
  terminalSessionManager: TerminalSessionManager,
  logger: FastifyBaseLogger,
): Promise<void> {
  if (grpcDaemonTransportRouter.isMachineOnline(machineId) || websocketDaemonTransportRouter.isMachineOnline(machineId)) {
    return;
  }
  await terminalSessionManager.rejectPendingRequestsForMachine(machineId, "machine_offline");
  await terminalSessionManager.clearCachesForMachine(machineId);
  await terminalSessionManager.clearEventBuffersForMachine(machineId);
  await terminalSessionManager.suspendSessionsForMachine(machineId);
  await terminalSessionManager.emitMachineOfflineForSessions(machineId);
  await markMachineOffline(machineId, logger);
}

async function closeGrpcTrackerDurable(
  daemonStateStore: DaemonStateStore,
  tracker: GrpcSessionTracker,
  reason: string,
  options: { markUnknown?: boolean; markDraining?: boolean; logger: FastifyBaseLogger },
): Promise<void> {
  tracker.finalizing = true;
  try {
    await finalizeGrpcDataSessionsForControlTracker({
      tracker,
      reason,
      markDraining: options.markDraining,
      logger: options.logger,
      daemonStateStore,
    });
    if (tracker.deviceSessionId) {
      await daemonStateStore.closeDeviceSession({
        deviceSessionId: tracker.deviceSessionId,
        reason,
        markDraining: options.markDraining,
      });
    }
    if (tracker.transportSessionId) {
      await daemonStateStore.closeTransportSession({
        transportSessionId: tracker.transportSessionId,
        reason,
        markUnknown: options.markUnknown,
        markDraining: options.markDraining,
      });
    }
    tracker.finalized = true;
  } finally {
    tracker.finalizing = false;
  }
}

async function markMachineOffline(machineId: MachineId, logger: FastifyBaseLogger): Promise<void> {
  await db
    .update(machineTable)
    .set({ status: "offline", lastSeenAt: new Date() })
    .where(eq(machineTable.machineId, machineId));
  logger.info({ machineId, component: "grpc_control_gateway" }, "Bud marked offline");
}

function grpcServerOptions(): grpc.ChannelOptions {
  const options: grpc.ChannelOptions = {
    "grpc.max_receive_message_length": config.grpcControlMaxMessageBytes,
    "grpc.max_send_message_length": config.grpcControlMaxMessageBytes,
  };
  if (config.grpcControlMaxConcurrentStreams !== null) {
    options["grpc.max_concurrent_streams"] = config.grpcControlMaxConcurrentStreams;
  }
  if (config.grpcControlMaxSessionMemory !== null) {
    options["grpc-node.max_session_memory"] = config.grpcControlMaxSessionMemory;
  }
  if (config.grpcControlEnableChannelz !== null) {
    options["grpc.enable_channelz"] = config.grpcControlEnableChannelz;
  }
  return options;
}

function loadBudControlServices(): LoadedBudProto["bud"]["v1"] {
  const protoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../proto");
  const protoPath = path.join(protoDir, "bud/v1/bud.proto");
  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: false,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
    includeDirs: [protoDir],
  });
  const loaded = grpc.loadPackageDefinition(packageDefinition) as unknown as LoadedBudProto;
  return loaded.bud.v1;
}
