import { Buffer } from "node:buffer";
import type { FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { RawData } from "ws";
import WebSocket from "ws";
import { accessorStamp, type ProxyAccessor } from "./proxy-accessor.js";
import { config, PROTO_VERSION } from "../config.js";
import { db } from "../db/client.js";
import { proxiedSiteTable } from "../db/schema.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import {
  getActiveDataPlaneSessionForMachine,
  registerDataPlaneRuntimeStream,
  sendDataPlaneControlFrame,
} from "../transport/data-plane-router.js";
import {
  LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE,
  pathForRecords,
  subprotocolsForRecords,
  type ProxyTransportStatus,
} from "./proxy-session.js";
import { authorizeOpen } from "./app-identity.js";
import type { ProxiedSiteRow } from "./proxied-site.js";
import {
  ProxyWebSocketRuntimeSession,
  countActiveProxyWebSocketRuntimeSessionsForMachine,
  countActiveProxyWebSocketRuntimeSessionsForSite,
  deleteProxyWebSocketRuntimeSession,
  registerProxyWebSocketRuntimeSession,
  type ProxyWebSocketCloseFrame,
  type ProxyWebSocketError,
  type ProxyWebSocketErrorFrame,
  type ProxyWebSocketOpenResultFrame,
} from "./proxy-ws-runtime.js";

const WEBSOCKET_SUBPROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_PENDING_BROWSER_MESSAGES_BEFORE_OPEN = 16;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export async function openProxiedSiteWebSocketEdge(args: {
  accessor: ProxyAccessor;
  site: ProxiedSiteRow;
  transportStatus: Extract<ProxyTransportStatus, { available: true }>;
  request: FastifyRequest;
  socket: WebSocket;
}): Promise<void> {
  // The browser may have left during the gateway's admission: its close is not
  // heard again, so a socket registered now would stay counted and open on the machine.
  if (args.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  const dataTracker = getActiveDataPlaneSessionForMachine({
    machineId: args.site.machineId,
    deviceSessionId: args.transportStatus.deviceSessionId,
    streamType: LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE,
    transportKind: args.transportStatus.transportKind,
  });
  if (!dataTracker) {
    closeSocket(args.socket, 1013, "proxy WebSocket transport unavailable");
    return;
  }

  const daemonStateStore = new DaemonStateStore();
  // A guest's socket ends early with its share: revoked, paused, expired or over its daily bytes.
  const guard = args.accessor.kind === "guest" ? args.accessor.guard : null;
  const stamp = accessorStamp(args.accessor);
  const resourceAuditData = {
    proxied_site_id: args.site.proxiedSiteId,
    audit_correlation_id: args.site.auditCorrelationId,
    ...stamp.auditData,
  };
  const siteActive = countActiveProxyWebSocketRuntimeSessionsForSite(args.site.proxiedSiteId);
  if (siteActive >= config.proxyWebSocketMaxConnectionsPerSite) {
    await appendWsDeniedEvent({
      daemonStateStore,
      accessor: args.accessor,
      site: args.site,
      reason: "site_connection_limit",
      error: {
        code: "PROXY_WS_SITE_LIMIT_EXCEEDED",
        message: "proxied site has too many active WebSocket connections",
        retryable: true,
      },
      eventData: {
        ...resourceAuditData,
        active_connections: siteActive,
        max_connections: config.proxyWebSocketMaxConnectionsPerSite,
      },
    });
    closeSocket(args.socket, 1013, "proxied site WebSocket limit exceeded");
    return;
  }

  const machineActive = countActiveProxyWebSocketRuntimeSessionsForMachine(args.site.machineId);
  if (machineActive >= config.proxyWebSocketMaxConnectionsPerMachine) {
    await appendWsDeniedEvent({
      daemonStateStore,
      accessor: args.accessor,
      site: args.site,
      reason: "bud_connection_limit",
      error: {
        code: "PROXY_WS_BUD_LIMIT_EXCEEDED",
        message: "Bud has too many active proxied WebSocket connections",
        retryable: true,
      },
      eventData: {
        ...resourceAuditData,
        active_connections: machineActive,
        max_connections: config.proxyWebSocketMaxConnectionsPerMachine,
      },
    });
    closeSocket(args.socket, 1013, "Machine WebSocket proxy limit exceeded");
    return;
  }

  const operationId = `op_${ulid()}`;
  const wsSessionId = `st_${ulid()}`;
  const targetPath = proxiedSiteTargetPath(args.request.url);
  const protocols = sanitizeSubprotocols(args.request.headers["sec-websocket-protocol"]);

  let runtime: ProxyWebSocketRuntimeSession;
  let browserClosed = false;
  let daemonOpen = false;
  let cancelExpiryTimer: (() => void) | null = null;
  let untrackGuard: (() => void) | null = null;
  /** The durable rows being settled after a close the service made. */
  let settled: Promise<void> = Promise.resolve();
  /** Whether the machine has been asked to open the socket: before that it knows nothing of it. */
  let openSent = false;
  const pendingBrowserMessages: Array<{ data: Buffer; isBinary: boolean }> = [];
  /** The site stops naming this socket as its active stream, if it does. */
  const clearActiveStream = () =>
    db
      .update(proxiedSiteTable)
      .set({
        activeStreamId: null,
        updatedAt: new Date(),
      })
      .where(eq(proxiedSiteTable.activeStreamId, wsSessionId))
      .then(() => undefined, () => undefined);
  const cleanup = () => {
    cancelExpiryTimer?.();
    cancelExpiryTimer = null;
    untrackGuard?.();
    untrackGuard = null;
    deleteProxyWebSocketRuntimeSession(wsSessionId);
    dataTracker.runtimeStreams.delete(wsSessionId);
    args.socket.off("close", onBrowserClose);
    args.socket.off("message", onBrowserMessage);
    void clearActiveStream();
  };
  // Each asks only for transitions its stored state allows (DaemonStateStore), so
  // the rows end in a terminal state whichever point of the handshake the close came at.
  const transitionOpenFailure = async (reason: string, error: ProxyWebSocketError) => {
    await daemonStateStore
      .transitionStream({
        streamId: wsSessionId,
        from: ["opening", "open", "half_closed_local", "half_closed_remote"],
        to: "reset",
        resetReason: reason,
        error,
      })
      .catch(() => null);
    if (reason === "canceled") {
      await daemonStateStore
        .transitionOperation({ operationId, from: ["offered", "accepted", "running"], to: "canceled", error })
        .catch(() => null);
    } else {
      await daemonStateStore.failOperation({ operationId, error }).catch(() => null);
    }
  };
  const transitionSuccess = async (result?: Record<string, unknown>) => {
    await daemonStateStore.closeStream({ streamId: wsSessionId }).catch(() => null);
    await daemonStateStore.succeedOperation({ operationId, result }).catch(() => null);
  };
  const onDaemonClose = (frame: ProxyWebSocketCloseFrame) => {
    void transitionSuccess({
      close_code: frame.code ?? null,
      close_reason: frame.reason ?? null,
    });
  };
  const onDaemonError = (frame: ProxyWebSocketErrorFrame) => {
    void transitionOpenFailure("remote_error", frame.error);
  };
  runtime = new ProxyWebSocketRuntimeSession(
    wsSessionId,
    operationId,
    args.site.machineId,
    args.site.proxiedSiteId,
    args.socket,
    (frame) => openSent && sendDataPlaneControlFrame(dataTracker, frame),
    cleanup,
    {
      onDaemonClose,
      onDaemonError,
      // Every close the service makes settles the rows here: the ones asked for
      // below, and the ones the runtime makes itself (a share over its daily
      // bytes, a message too large) or is told to from outside (the site disabled).
      onServiceClose: (reason, error) => {
        settled = transitionOpenFailure(reason, error);
      },
    },
  );
  if (args.accessor.kind === "guest") {
    runtime.shareId = args.accessor.shareId;
  }
  runtime.countBytes = guard ? (bytes) => guard.countBytes(bytes) : null;

  const closeFromService = async (reason: string, error: ProxyWebSocketError, closeCode = 1011) => {
    runtime.closeFromService(reason, error, closeCode);
    await settled;
  };
  const onBrowserMessage = (data: RawData, isBinary: boolean) => {
    if (!daemonOpen) {
      const buffer = cloneRawData(data);
      if (buffer.byteLength > config.proxyWebSocketMaxMessageBytes) {
        void closeFromService("message_too_large", {
          code: "PROXY_WS_MESSAGE_TOO_LARGE",
          message: "browser WebSocket message exceeded the service message limit",
          retryable: false,
        });
        return;
      }
      if (pendingBrowserMessages.length >= MAX_PENDING_BROWSER_MESSAGES_BEFORE_OPEN) {
        void closeFromService(
          "open_backpressure",
          {
            code: "PROXY_WS_OPEN_BACKPRESSURE",
            message: "browser sent too many WebSocket messages before the local proxy opened",
            retryable: true,
          },
          1013,
        );
        return;
      }
      pendingBrowserMessages.push({ data: buffer, isBinary });
      return;
    }
    runtime.sendBrowserMessage(data, isBinary);
  };
  const onBrowserClose = (code: number, reason: Buffer) => {
    browserClosed = true;
    runtime.abortFromBrowser(code, reason);
    void transitionOpenFailure("canceled", {
      code: "CLIENT_CLOSED",
      message: "browser WebSocket closed the proxy session",
      retryable: false,
    });
  };
  args.socket.once("close", onBrowserClose);
  args.socket.on("message", onBrowserMessage);

  // Registered in the same tick as the connection counts above and the caller's
  // per-share count: upgrades arriving together cannot all pass a limit, and the
  // socket can be found and closed from here on, before any of the setup below.
  registerProxyWebSocketRuntimeSession(runtime);
  untrackGuard = guard?.track((reason) => {
    void closeFromService(reason, {
      code: reason === "share_suspended" ? "PROXY_SHARE_SUSPENDED" : "PROXY_SHARE_REVOKED",
      message: reason === "share_suspended" ? "share link is paused" : "share link was revoked",
      retryable: false,
    }, 1008);
  }) ?? null;
  // The site's expiry, or the guest's share's when that comes first.
  const shareExpiresFirst = Boolean(guard?.expiresAt && guard.expiresAt.getTime() < args.site.expiresAt.getTime());
  cancelExpiryTimer = scheduleExpiryTimer(shareExpiresFirst && guard?.expiresAt ? guard.expiresAt : args.site.expiresAt, () => {
    void closeFromService(
      shareExpiresFirst ? "share_expired" : "site_expired",
      shareExpiresFirst
        ? { code: "PROXY_SHARE_EXPIRED", message: "share link expired while WebSocket proxy was open", retryable: false }
        : { code: "PROXIED_SITE_EXPIRED", message: "proxied site expired while WebSocket proxy was open", retryable: false },
      1008,
    );
  });

  try {
    await daemonStateStore.createOperation({
      operationId,
      machineId: args.site.machineId,
      operationType: LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE,
      trafficClass: "proxy_active",
      state: "offered",
      threadId: null,
      deviceSessionId: args.transportStatus.deviceSessionId,
      transportSessionId: args.transportStatus.controlTransportSessionId,
      request: {
        ...resourceAuditData,
        target_host: args.site.targetHost,
        target_port: args.site.targetPort,
        ...pathForRecords(targetPath),
        ...subprotocolsForRecords(protocols),
      },
      createdByUserId: stamp.createdByUserId,
    });
    await daemonStateStore.createStream({
      streamId: wsSessionId,
      operationId,
      machineId: args.site.machineId,
      streamType: LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE,
      trafficClass: "proxy_active",
      state: "opening",
      deviceSessionId: args.transportStatus.deviceSessionId,
      transportSessionId: args.transportStatus.dataTransportSessionId,
      createdByUserId: stamp.createdByUserId,
    });
    // Not for a socket that closed while its rows were made: the site may name a
    // newer socket by now, and writing this one over it and clearing it again
    // would leave the site naming none.
    if (!runtime.isComplete()) {
      await db
        .update(proxiedSiteTable)
        .set({
          operationId,
          activeStreamId: wsSessionId,
          lastAccessedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(proxiedSiteTable.proxiedSiteId, args.site.proxiedSiteId));
    }
  } catch (err) {
    // The socket is already registered: do not leave it open and counted.
    runtime.closeFromService("local_error", {
      code: "PROXY_WS_SETUP_FAILED",
      message: "proxied WebSocket could not be set up",
      retryable: true,
    });
    throw err;
  }

  // Asked only now that the socket is tracked: a share revoked or paused during
  // the setup above is seen by this read; one ended later is closed through the track.
  if (guard && !runtime.isComplete() && !(await guard.stillAllowed().catch(() => false))) {
    await closeFromService("share_ended", {
      code: "PROXY_SHARE_ENDED",
      message: "share link no longer allows this WebSocket",
      retryable: false,
    }, 1008);
  }
  const proof = await authorizeOpen(args.site).catch(() => null);
  if (!proof && !runtime.isComplete()) {
    await closeFromService(
      "site_disabled",
      { code: "APP_IDENTITY_UNAVAILABLE", message: "Web view unavailable", retryable: false },
      1008,
    );
  }
  if (runtime.isComplete() || !proof) {
    // Closed during setup (the browser left, or the share ended): the rows made
    // above did not exist yet when the close tried to settle them, and if it
    // closed during the write above the site was named this socket's after the
    // close had cleared it. Clears only this socket's id.
    await clearActiveStream();
    await transitionOpenFailure("canceled", {
      code: "CLOSED_BEFORE_OPEN",
      message: "proxied WebSocket closed before it was opened on the machine",
      retryable: false,
    });
    return;
  }

  registerDataPlaneRuntimeStream(dataTracker, {
    streamId: wsSessionId,
    streamType: LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE,
    initialReceiveCreditBytes: 0,
    onReset: async (frame) => {
      const error = frame.error ?? {
        code: "DATA_PLANE_STREAM_CLOSED",
        message: "data-plane carrier closed before proxied WebSocket completed",
        retryable: true,
      };
      runtime.closeFromService("transport_lost", error);
      await transitionOpenFailure("transport_lost", error);
    },
  });

  openSent = true;
  const sent = sendDataPlaneControlFrame(dataTracker, {
    proto: PROTO_VERSION,
    type: "proxy_ws_open",
    ...proof,
    id: `msg_${ulid()}`,
    ts: Date.now(),
    ext: {},
    operation_id: operationId,
    ws_session_id: wsSessionId,
    proxied_site_id: args.site.proxiedSiteId,
    stream_type: LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE,
    target_host: args.site.targetHost,
    target_port: args.site.targetPort,
    path: targetPath,
    protocols,
    max_message_bytes: config.proxyWebSocketMaxMessageBytes,
  });
  if (!sent) {
    await closeFromService("transport_lost", {
      code: "DATA_PLANE_UNAVAILABLE",
      message: "selected data-plane carrier refused proxy WebSocket open",
      retryable: true,
    }, 1013);
    return;
  }

  let openResult: ProxyWebSocketOpenResultFrame;
  try {
    openResult = await runtime.waitForOpen(config.proxyWebSocketOpenTimeoutMs);
  } catch (err) {
    await closeFromService("timeout", {
      code: "PROXY_WS_OPEN_TIMEOUT",
      message: err instanceof Error ? err.message : "proxy WebSocket open timed out",
      retryable: true,
    }, 1013);
    return;
  }

  if (browserClosed) {
    return;
  }
  if (!openResult.accepted) {
    await closeFromService("open_rejected", openResult.error ?? {
      code: "PROXY_WS_OPEN_REJECTED",
      message: "Bud rejected the proxied WebSocket",
      retryable: false,
    });
    return;
  }

  await daemonStateStore.transitionOperation({
    operationId,
    from: ["offered"],
    to: "accepted",
  });
  await daemonStateStore.transitionOperation({
    operationId,
    from: ["accepted"],
    to: "running",
  });
  await daemonStateStore.transitionStream({
    streamId: wsSessionId,
    from: ["opening"],
    to: "open",
  });
  await daemonStateStore.appendAuditEvent({
    eventType: "proxy.websocket_open",
    machineId: args.site.machineId,
    userId: stamp.userId,
    operationId,
    streamId: wsSessionId,
    createdByUserId: stamp.createdByUserId,
    eventData: {
      ...resourceAuditData,
      ...pathForRecords(targetPath),
      target_host: args.site.targetHost,
      target_port: args.site.targetPort,
      transport_kind: dataTracker.transportKind,
      control_transport_session_id: args.transportStatus.controlTransportSessionId,
      data_transport_session_id: args.transportStatus.dataTransportSessionId,
      max_message_bytes: config.proxyWebSocketMaxMessageBytes,
      ...subprotocolsForRecords(protocols, openResult.selected_protocol ?? null),
    },
  });

  if (runtime.isComplete()) {
    // Closed while the open was being recorded: already settled, nothing to start.
    return;
  }
  daemonOpen = true;
  for (const pending of pendingBrowserMessages.splice(0)) {
    if (!runtime.sendBrowserMessage(pending.data, pending.isBinary)) {
      return;
    }
  }
  runtime.startIdleTimer(() => {
    void closeFromService("idle_timeout", {
      code: "PROXY_WS_IDLE_TIMEOUT",
      message: "proxied WebSocket exceeded the service idle timeout",
      retryable: true,
    }, 1001);
  });
}

function proxiedSiteTargetPath(rawUrl: string): string {
  const url = new URL(rawUrl, "http://bud.local");
  return `${url.pathname || "/"}${url.search}`;
}

function sanitizeSubprotocols(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(",") : value ?? "";
  return raw
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol, index, protocols) =>
      protocol.length > 0 &&
      protocol.length <= 128 &&
      WEBSOCKET_SUBPROTOCOL_TOKEN.test(protocol) &&
      protocols.indexOf(protocol) === index,
    )
    .slice(0, 8);
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(code, truncateCloseReason(reason));
  }
}

function cloneRawData(data: RawData): Buffer {
  if (typeof data === "string") {
    return Buffer.from(data, "utf8");
  }
  if (Buffer.isBuffer(data)) {
    return Buffer.from(data);
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data.map((part) => Buffer.from(part)));
  }
  return Buffer.from(data);
}

function truncateCloseReason(reason: string): string {
  const sanitized = reason.replace(/[\r\n]/g, " ").slice(0, 120);
  return Buffer.byteLength(sanitized, "utf8") <= 123
    ? sanitized
    : sanitized.slice(0, 80);
}

function scheduleExpiryTimer(expiresAt: Date, onExpire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let canceled = false;

  const scheduleNext = () => {
    if (canceled) {
      return;
    }
    const delay = expiresAt.getTime() - Date.now();
    if (delay <= 0) {
      onExpire();
      return;
    }
    timer = setTimeout(scheduleNext, Math.min(delay, MAX_TIMER_DELAY_MS));
  };

  scheduleNext();

  return () => {
    canceled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

async function appendWsDeniedEvent(args: {
  daemonStateStore: DaemonStateStore;
  accessor: ProxyAccessor;
  site: ProxiedSiteRow;
  reason: string;
  error: ProxyWebSocketError;
  eventData: Record<string, unknown>;
}): Promise<void> {
  await args.daemonStateStore
    .appendAuditEvent({
      eventType: "proxy.websocket_denied",
      machineId: args.site.machineId,
      userId: accessorStamp(args.accessor).userId,
      createdByUserId: args.accessor.ownerUserId,
      eventData: {
        denied_by: "service",
        reason: args.reason,
        error: args.error,
        ...args.eventData,
      },
    })
    .catch(() => null);
}
