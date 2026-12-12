import type { IncomingHttpHeaders } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { Viewer } from "../auth/session.js";
import { accessorStamp, ownerAccessor, type ProxyAccessor } from "./proxy-accessor.js";
import { config, PROTO_VERSION } from "../config.js";
import { db } from "../db/client.js";
import { proxiedSiteTable, proxySessionTable } from "../db/schema.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import {
  getActiveDataPlaneSessionForMachine,
  checkDataPlaneRuntimeStreamCapacity,
  registerDataPlaneRuntimeStream,
  sendDataPlaneControlFrame,
  sendDataPlaneFrame,
  sendDataPlaneStreamData,
  type DataPlaneSessionTracker,
} from "../transport/data-plane-router.js";
import {
  LOCALHOST_PROXY_STREAM_TYPE,
  PROXY_ALLOWED_METHODS,
  methodAllowedForProxySession,
  pathForRecords,
  type ProxySessionRow,
  type ProxyTransportStatus,
} from "./proxy-session.js";
import { authorizeOpen, trackSiteResponse } from "./app-identity.js";
import type { ProxiedSiteRow } from "./proxied-site.js";
import {
  ProxyRuntimeStream,
  deleteProxyRuntimeStream,
  registerProxyRuntimeStream,
  type ProxyOpenError,
  type ProxyOpenResultFrame,
} from "./proxy-runtime.js";

const PROXY_OPEN_TIMEOUT_MS = 15_000;
const REQUEST_HEADER_ALLOWLIST = new Set([
  "accept",
  "accept-language",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "range",
  "user-agent",
]);
const RESPONSE_HEADER_ALLOWLIST = new Set([
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-length",
  "content-range",
  "content-type",
  "etag",
  "expires",
  "last-modified",
]);

export async function openProxyEdgeStream(args: {
  viewer: Viewer;
  session: ProxySessionRow;
  transportStatus: Extract<ProxyTransportStatus, { available: true }>;
  request: FastifyRequest;
  reply: FastifyReply;
}): Promise<FastifyReply> {
  const { viewer, ...rest } = args;
  return openLocalhostProxyEdgeStream({ ...rest, accessor: ownerAccessor(viewer) });
}

/**
 * Whether the browser has already closed the connection of this request. Its
 * `close` is emitted once: a listener attached after it never runs, so anything
 * that reserves something for the request after asynchronous work asks this first.
 */
export function browserGone(request: FastifyRequest, reply: FastifyReply): boolean {
  return Boolean(reply.raw.destroyed || request.raw.socket?.destroyed);
}

export async function openProxiedSiteEdgeStream(args: {
  accessor: ProxyAccessor;
  site: ProxiedSiteRow;
  transportStatus: Extract<ProxyTransportStatus, { available: true }>;
  request: FastifyRequest;
  reply: FastifyReply;
  /** Sends the service's own error responses in place of the JSON default (a guest's HTML pages). */
  sendError?: ProxyEdgeErrorSender;
}): Promise<FastifyReply> {
  return openLocalhostProxyEdgeStream({
    accessor: args.accessor,
    sendError: args.sendError,
    session: {
      proxySessionId: args.site.proxiedSiteId,
      machineId: args.site.machineId,
      threadId: null,
      operationId: args.site.operationId,
      activeStreamId: args.site.activeStreamId,
      targetHost: args.site.targetHost,
      targetPort: args.site.targetPort,
      allowedMethods: [...PROXY_ALLOWED_METHODS],
      state: "ready",
      displayMetadata: args.site.displayMetadata,
      auditCorrelationId: args.site.auditCorrelationId,
      expiresAt: args.site.expiresAt,
      revokedAt: null,
      revokedByUserId: null,
      revokeReason: null,
      tenantId: args.site.tenantId,
      createdByUserId: args.site.createdByUserId,
      createdAt: args.site.createdAt,
      updatedAt: args.site.updatedAt,
    },
    proxiedSite: args.site,
    transportStatus: args.transportStatus,
    request: args.request,
    reply: args.reply,
    targetPath: proxiedSiteTargetPath(args.request.url),
  });
}

export type ProxyEdgeErrorSender = (status: number, payload: Record<string, unknown>) => FastifyReply;

async function openLocalhostProxyEdgeStream(args: {
  accessor: ProxyAccessor;
  sendError?: ProxyEdgeErrorSender;
  session: ProxySessionRow;
  proxiedSite?: ProxiedSiteRow;
  transportStatus: Extract<ProxyTransportStatus, { available: true }>;
  request: FastifyRequest;
  reply: FastifyReply;
  targetPath?: string;
}): Promise<FastifyReply> {
  // A guest's response ends early with its share: revoked, paused, expired or over its daily bytes.
  const guard = args.accessor.kind === "guest" ? args.accessor.guard : null;
  const fail: ProxyEdgeErrorSender = args.sendError
    ?? ((status, payload) => args.reply.status(status).send(payload));
  const method = args.request.method.toUpperCase();
  if (!methodAllowedForProxySession(args.session, method)) {
    return fail(405, {
      error: "proxy_method_not_allowed",
      message: `Proxy method ${method} is not allowed for this session`,
      allowed_methods: args.session.allowedMethods,
    });
  }
  const requestBodyResult = buildProxyRequestBody(args.request, method);
  if (!requestBodyResult.ok) {
    return fail(requestBodyResult.statusCode, requestBodyResult.payload);
  }
  const requestBody = requestBodyResult.body;
  const requestHeadersResult = buildProxyRequestHeaders(args.request.headers, {
    allowLocalAppCookies: Boolean(args.proxiedSite),
  });
  if (!requestHeadersResult.ok) {
    return fail(requestHeadersResult.statusCode, requestHeadersResult.payload);
  }
  const requestHeaders = requestHeadersResult.headers;

  const dataTracker = getActiveDataPlaneSessionForMachine({
    machineId: args.session.machineId,
    deviceSessionId: args.transportStatus.deviceSessionId,
    streamType: LOCALHOST_PROXY_STREAM_TYPE,
    transportKind: args.transportStatus.transportKind,
  });
  if (!dataTracker) {
    return fail(424, {
      error: "DATA_PLANE_UNAVAILABLE",
      message: "Bud data-plane carrier detached before proxy request could start",
    });
  }
  const stamp = accessorStamp(args.accessor);
  const resourceAuditData = args.proxiedSite
    ? {
        proxied_site_id: args.proxiedSite.proxiedSiteId,
        audit_correlation_id: args.proxiedSite.auditCorrelationId,
        ...stamp.auditData,
      }
    : {
        proxy_session_id: args.session.proxySessionId,
        audit_correlation_id: args.session.auditCorrelationId,
        ...stamp.auditData,
      };

  const daemonStateStore = new DaemonStateStore();
  const capacity = checkDataPlaneRuntimeStreamCapacity({
    machineId: args.session.machineId,
    streamType: LOCALHOST_PROXY_STREAM_TYPE,
    maxConcurrentStreams: config.dataPlaneMaxConcurrentProxyStreamsPerMachine,
  });
  if (!capacity.ok) {
    await daemonStateStore.appendAuditEvent({
      eventType: "proxy.stream_denied",
      machineId: args.session.machineId,
      userId: stamp.userId,
      createdByUserId: stamp.createdByUserId,
      eventData: {
        denied_by: "service",
        reason: "concurrent_stream_limit",
        ...resourceAuditData,
        active_streams: capacity.activeStreams,
        max_concurrent_streams: config.dataPlaneMaxConcurrentProxyStreamsPerMachine,
        transport_kind: dataTracker.transportKind,
        data_transport_session_id: dataTracker.transportSessionId ?? null,
      },
    });
    return fail(429, {
      error: capacity.code,
      message: capacity.message,
      max_concurrent_streams: config.dataPlaneMaxConcurrentProxyStreamsPerMachine,
    });
  }
  const operationId = `op_${ulid()}`;
  const streamId = `st_${ulid()}`;
  const targetPath = args.targetPath ?? proxyTargetPath(args.request.url, args.session.proxySessionId);

  await daemonStateStore.createOperation({
    operationId,
    machineId: args.session.machineId,
    operationType: LOCALHOST_PROXY_STREAM_TYPE,
    trafficClass: "proxy_active",
    state: "offered",
    threadId: args.session.threadId,
    deviceSessionId: args.transportStatus.deviceSessionId,
    transportSessionId: args.transportStatus.controlTransportSessionId,
    request: {
      ...resourceAuditData,
      method,
      target_host: args.session.targetHost,
      target_port: args.session.targetPort,
      ...pathForRecords(targetPath),
    },
    createdByUserId: stamp.createdByUserId,
  });
  await daemonStateStore.createStream({
    streamId,
    operationId,
    machineId: args.session.machineId,
    streamType: LOCALHOST_PROXY_STREAM_TYPE,
    trafficClass: "proxy_active",
    state: "opening",
    deviceSessionId: args.transportStatus.deviceSessionId,
    transportSessionId: args.transportStatus.dataTransportSessionId,
    createdByUserId: stamp.createdByUserId,
  });
  if (args.proxiedSite) {
    await db
      .update(proxiedSiteTable)
      .set({
        operationId,
        activeStreamId: streamId,
        lastAccessedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(proxiedSiteTable.proxiedSiteId, args.proxiedSite.proxiedSiteId));
  } else {
    await db
      .update(proxySessionTable)
      .set({
        operationId,
        activeStreamId: streamId,
        updatedAt: new Date(),
      })
      .where(eq(proxySessionTable.proxySessionId, args.session.proxySessionId));
  }
  await daemonStateStore.appendAuditEvent({
    eventType: "proxy.stream_open",
    machineId: args.session.machineId,
    userId: stamp.userId,
    operationId,
    streamId,
    createdByUserId: stamp.createdByUserId,
    eventData: {
      ...resourceAuditData,
      method,
      ...pathForRecords(targetPath),
      target_host: args.session.targetHost,
      target_port: args.session.targetPort,
      transport_kind: dataTracker.transportKind,
      control_transport_session_id: args.transportStatus.controlTransportSessionId,
      data_transport_session_id: args.transportStatus.dataTransportSessionId,
      max_chunk_bytes: dataTracker.maxChunkBytes,
      initial_credit_bytes: dataTracker.initialCreditBytes,
      max_in_flight_bytes: dataTracker.maxInFlightBytes,
      max_response_bytes: config.proxySessionMaxResponseBytes,
      request_body_bytes: requestBody.byteLength,
      max_request_body_bytes: config.proxySessionMaxRequestBodyBytes,
    },
  });

  let responseCompleted = false;
  let runtime: ProxyRuntimeStream;
  let onClientClosed: () => void = () => undefined;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let ttlTimer: ReturnType<typeof setTimeout> | null = null;
  let untrackSite: (() => void) | undefined;
  let untrackGuard: (() => void) | null = null;
  /** Whether the machine has been asked to open the stream: before that there is nothing there to reset. */
  let openSent = false;
  const clearLimitTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (ttlTimer) {
      clearTimeout(ttlTimer);
      ttlTimer = null;
    }
  };
  const cleanup = () => {
    clearLimitTimers();
    untrackSite?.();
    untrackGuard?.();
    untrackGuard = null;
    deleteProxyRuntimeStream(streamId);
    dataTracker.runtimeStreams.delete(streamId);
    args.request.raw.off("aborted", onClientClosed);
    args.reply.raw.off("close", onClientClosed);
    if (args.proxiedSite) {
      void db
        .update(proxiedSiteTable)
        .set({
          activeStreamId: null,
          updatedAt: new Date(),
        })
        .where(eq(proxiedSiteTable.activeStreamId, streamId))
        .catch(() => null);
    } else {
      void db
        .update(proxySessionTable)
        .set({
          activeStreamId: null,
          updatedAt: new Date(),
        })
        .where(eq(proxySessionTable.activeStreamId, streamId))
        .catch(() => null);
    }
  };
  runtime = new ProxyRuntimeStream(streamId, operationId, cleanup, {
    maxReceivedBytes: config.proxySessionMaxResponseBytes,
    // The response ends at the chunk that takes a share over its daily bytes.
    onData: guard
      ? (bytes) => {
        if (!guard.countBytes(bytes)) {
          void resetFromServiceLimit("share_daily_bytes", {
            code: "PROXY_SHARE_BYTES_EXCEEDED",
            message: "share link used its bytes for today",
            retryable: true,
          });
        }
      }
      : undefined,
  });
  const resetRemote = async (reason: string, error: ProxyOpenError) => {
    try {
      await sendDataPlaneFrame(dataTracker, {
        proto: PROTO_VERSION,
        type: "stream_reset",
        id: `msg_${ulid()}`,
        ts: Date.now(),
        ext: {},
        stream_id: streamId,
        reason,
        error,
      });
    } catch {
      // The durable stream transition below records the local cancellation even
      // when the peer data channel has already disappeared.
    }
  };
  const resetFromServiceLimit = async (reason: string, error: ProxyOpenError) => {
    if (runtime.isComplete() || responseCompleted) {
      return;
    }
    // Closed here first, in this tick and once: nothing more reaches the browser
    // while the machine is told and the rows are written. The stream and operation
    // rows are settled before the audit event, so a slow or failed audit write
    // cannot leave a closed stream recorded as open.
    const remoteReset = openSent ? resetRemote(reason, error) : null;
    runtime.handleReset({ reason, error });
    await remoteReset;
    await daemonStateStore
      .transitionStream({
        streamId,
        from: ["opening", "open", "half_closed_local", "half_closed_remote"],
        to: "reset",
        resetReason: reason,
        error,
      })
      .catch(() => null);
    await daemonStateStore
      .failOperation({ operationId, error })
      .catch(() => null);
    await daemonStateStore
      .appendAuditEvent({
        eventType: "proxy.stream_denied",
        machineId: args.session.machineId,
        userId: stamp.userId,
        operationId,
        streamId,
        createdByUserId: stamp.createdByUserId,
        eventData: {
          denied_by: "service",
          reason,
          error,
          ...resourceAuditData,
          transport_kind: dataTracker.transportKind,
          data_transport_session_id: dataTracker.transportSessionId ?? null,
        },
      })
      .catch(() => null);
  };
  const refreshIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (runtime.isComplete()) {
      // Ended while a chunk was being handled: nothing left to time out.
      return;
    }
    idleTimer = setTimeout(() => {
      void resetFromServiceLimit("idle_timeout", {
        code: "STREAM_IDLE_TIMEOUT",
        message: "proxy stream exceeded the service idle timeout",
        retryable: true,
      });
    }, config.dataPlaneStreamIdleTimeoutMs);
  };
  const startLimitTimers = () => {
    refreshIdleTimer();
    // A guest's response also ends when the share expires, if that comes first.
    const untilShareExpires = guard?.expiresAt
      ? Math.max(0, guard.expiresAt.getTime() - Date.now())
      : Number.POSITIVE_INFINITY;
    const untilSiteExpires = args.proxiedSite ? Math.max(0, args.proxiedSite.expiresAt.getTime() - Date.now()) : Infinity;
    const lifetime = Math.min(untilSiteExpires, untilShareExpires, config.dataPlaneStreamTtlMs);
    ttlTimer = setTimeout(() => {
      if (lifetime === untilSiteExpires) {
        void resetFromServiceLimit("site_expired", {
          code: "PROXIED_SITE_EXPIRED", message: "web view expired", retryable: false,
        });
        return;
      }
      const shareExpiresFirst = lifetime === untilShareExpires;
      void resetFromServiceLimit(shareExpiresFirst ? "share_expired" : "ttl_exceeded", shareExpiresFirst
        ? { code: "PROXY_SHARE_EXPIRED", message: "share link expired while the response was open", retryable: false }
        : { code: "STREAM_TTL_EXCEEDED", message: "proxy stream exceeded the service stream TTL", retryable: true });
    }, lifetime);
  };
  onClientClosed = () => {
    if (runtime.isComplete() || responseCompleted) {
      return;
    }
    if (openSent) {
      void resetRemote("canceled", {
        code: "CLIENT_CLOSED",
        message: "browser client closed the proxy request",
        retryable: false,
      });
    }
    runtime.abortFromClient();
    void daemonStateStore
      .transitionStream({
        streamId,
        from: ["opening", "open", "half_closed_local", "half_closed_remote"],
        to: "reset",
        resetReason: "canceled",
        error: {
          code: "CLIENT_CLOSED",
          message: "browser client closed the proxy request",
          retryable: false,
        },
      })
      .catch(() => null);
    void daemonStateStore
      .transitionOperation({
        operationId,
        from: ["offered", "accepted", "running"],
        to: "canceled",
        error: {
          code: "CLIENT_CLOSED",
          message: "browser client closed the proxy request",
          retryable: false,
        },
      })
      .catch(() => null);
  };

  // From here on, not only once the response has started: a browser that leaves
  // while the machine is still opening the target is noticed too.
  args.request.raw.once("aborted", onClientClosed);
  args.reply.raw.once("close", onClientClosed);
  startLimitTimers();
  registerProxyRuntimeStream(runtime);
  registerDataPlaneRuntimeStream(dataTracker, {
    streamId,
    streamType: LOCALHOST_PROXY_STREAM_TYPE,
    initialReceiveCreditBytes: dataTracker.initialCreditBytes,
    initialSendCreditBytes: requestBody.byteLength,
    onData: async (chunk) => {
      refreshIdleTimer();
      try {
        await runtime.handleData(chunk);
      } catch (err) {
        const error = {
          code:
            err instanceof Error && err.message.includes("exceeded max bytes")
              ? "PROXY_RESPONSE_TOO_LARGE"
              : "PROXY_RESPONSE_STREAM_FAILED",
          message: err instanceof Error ? err.message : "proxy response stream failed",
          retryable: false,
        };
        await daemonStateStore
          .appendAuditEvent({
            eventType: "proxy.stream_denied",
            machineId: args.session.machineId,
            userId: stamp.userId,
            operationId,
            streamId,
            createdByUserId: stamp.createdByUserId,
            eventData: {
              denied_by: "service",
              reason: "response_consumer_failed",
              error,
              ...resourceAuditData,
              transport_kind: dataTracker.transportKind,
              data_transport_session_id: dataTracker.transportSessionId ?? null,
            },
          })
          .catch(() => null);
        await daemonStateStore
          .failOperation({ operationId, error })
          .catch(() => null);
        throw err;
      }
      refreshIdleTimer();
    },
    onReset: async (frame) => {
      runtime.handleReset({
        reason: frame.reason,
        ...(frame.error ? { error: frame.error } : {}),
      });
      const error = frame.error ?? {
        code: "STREAM_RESET",
        message: frame.reason,
        retryable: false,
      };
      if (frame.reason === "canceled") {
        await daemonStateStore
          .transitionOperation({
            operationId,
            from: ["offered", "accepted", "running"],
            to: "canceled",
            error,
          })
          .catch(() => null);
      } else {
        await daemonStateStore
          .transitionOperation({
            operationId,
            from: ["offered"],
            to: "rejected",
            error,
          })
          .catch(() => null);
        await daemonStateStore
          .transitionOperation({
            operationId,
            from: ["accepted", "running"],
            to: "failed",
            error,
          })
          .catch(() => null);
      }
    },
    onClose: async (frame) => {
      runtime.handleClose();
      await daemonStateStore
        .transitionOperation({
          operationId,
          from: ["offered"],
          to: "accepted",
        })
        .catch(() => null);
      await daemonStateStore
        .transitionOperation({
          operationId,
          from: ["accepted"],
          to: "running",
        })
        .catch(() => null);
      await daemonStateStore
        .transitionOperation({
          operationId,
          from: ["running"],
          to: "succeeded",
          result: {
            final_offset: frame.finalOffset,
          },
        })
        .catch(() => null);
    },
  });

  if (args.proxiedSite)
    untrackSite = trackSiteResponse(args.proxiedSite.proxiedSiteId, () => {
      void resetFromServiceLimit("site_disabled", {
        code: "PROXIED_SITE_DISABLED",
        message: "Web view unavailable",
        retryable: false,
      });
    });
  if (guard) {
    // Tracked first, then asked: a share revoked or paused while this request was
    // being set up is seen by the read; one ended after it is ended through the track.
    untrackGuard = guard.track((reason) => {
      void resetFromServiceLimit(reason, {
        code: "PROXY_SHARE_ENDED",
        message: "share link no longer allows this response",
        retryable: false,
      });
    });
    const allowed = await guard.stillAllowed().catch(() => false);
    if (!allowed || runtime.isComplete()) {
      const error = { code: "PROXY_SHARE_ENDED", message: "share link no longer allows this request", retryable: false };
      if (!runtime.isComplete()) {
        runtime.handleReset({ reason: "share_ended", error });
      }
      await daemonStateStore
        .transitionStream({ streamId, from: ["opening"], to: "reset", resetReason: "share_ended", error })
        .catch(() => null);
      await daemonStateStore
        .transitionOperation({ operationId, from: ["offered"], to: "rejected", error })
        .catch(() => null);
      return fail(401, { error: "proxy_viewer_unauthorized" });
    }
  }

  // The browser may have left during the admission and setup above, before
  // anything listened for it: its close will not be heard again. Nothing is
  // opened on the machine for it.
  if (browserGone(args.request, args.reply)) {
    onClientClosed();
    return args.reply;
  }

  const proof = args.proxiedSite ? await authorizeOpen(args.proxiedSite).catch(() => null) : {};
  if (!proof || runtime.isComplete()) {
    await resetFromServiceLimit("identity_lost", {
      code: "APP_IDENTITY_UNAVAILABLE",
      message: "Web view unavailable",
      retryable: false,
    });
    return fail(503, { error: "proxy_unavailable" });
  }
  let openSendError: unknown = null;
  let sent = false;
  try {
    openSent = true;
    sent = sendDataPlaneControlFrame(dataTracker, {
      proto: PROTO_VERSION,
      type: "proxy_open",
      ...proof,
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      operation_id: operationId,
      stream_id: streamId,
      proxy_session_id: args.session.proxySessionId,
      stream_type: LOCALHOST_PROXY_STREAM_TYPE,
      target_host: args.session.targetHost,
      target_port: args.session.targetPort,
      method,
      path: targetPath,
      headers: requestHeaders,
      request_body_bytes: requestBody.byteLength,
      initial_credit_bytes: dataTracker.initialCreditBytes,
      max_chunk_bytes: dataTracker.maxChunkBytes,
    });
  } catch (err) {
    openSendError = err;
  }
  if (!sent) {
    cleanup();
    const error = {
      code: "DATA_PLANE_UNAVAILABLE",
      message:
        openSendError instanceof Error
          ? `selected data-plane carrier failed proxy_open: ${openSendError.message}`
          : "selected data-plane carrier refused proxy_open",
      retryable: true,
    };
    await daemonStateStore.appendAuditEvent({
      eventType: "proxy.stream_denied",
      machineId: args.session.machineId,
      userId: stamp.userId,
      operationId,
      streamId,
      createdByUserId: stamp.createdByUserId,
      eventData: {
        denied_by: "service",
        reason: openSendError ? "carrier_send_failed" : "carrier_refused_open",
        error,
        ...resourceAuditData,
        transport_kind: dataTracker.transportKind,
        data_transport_session_id: dataTracker.transportSessionId ?? null,
      },
    });
    await daemonStateStore.transitionStream({
      streamId,
      from: ["opening"],
      to: "reset",
      resetReason: "transport_lost",
      error,
    });
    await daemonStateStore.transitionOperation({
      operationId,
      from: ["offered"],
      to: "rejected",
      error,
    });
    return fail(424, {
      error: "DATA_PLANE_UNAVAILABLE",
      message: error.message,
    });
  }
  if (requestBody.byteLength > 0) {
    try {
      await sendBufferedProxyRequestBody({
        dataTracker,
        streamId,
        body: requestBody,
      });
    } catch (err) {
      cleanup();
      const error = {
        code: "PROXY_REQUEST_BODY_SEND_FAILED",
        message: err instanceof Error ? err.message : "failed to send proxy request body",
        retryable: true,
      };
      await resetRemote("local_error", error);
      await daemonStateStore
        .transitionStream({
          streamId,
          from: ["opening", "open", "half_closed_local", "half_closed_remote"],
          to: "reset",
          resetReason: "local_error",
          error,
        })
        .catch(() => null);
      await daemonStateStore
        .failOperation({ operationId, error })
        .catch(() => null);
      return fail(424, {
        error: "proxy_request_body_send_failed",
        message: error.message,
      });
    }
  }

  let openResult: ProxyOpenResultFrame;
  try {
    openResult = await runtime.waitForOpen(PROXY_OPEN_TIMEOUT_MS);
  } catch (err) {
    cleanup();
    await resetRemote("timeout", {
      code: "PROXY_OPEN_TIMEOUT",
      message: err instanceof Error ? err.message : "proxy open timed out",
      retryable: true,
    });
    await daemonStateStore
      .transitionStream({
        streamId,
        from: ["opening"],
        to: "reset",
        resetReason: "timeout",
        error: {
          code: "PROXY_OPEN_TIMEOUT",
          message: err instanceof Error ? err.message : "proxy open timed out",
          retryable: true,
        },
      })
      .catch(() => null);
    await daemonStateStore
      .transitionOperation({
        operationId,
        from: ["offered"],
        to: "rejected",
        error: {
          code: "PROXY_OPEN_TIMEOUT",
          message: err instanceof Error ? err.message : "proxy open timed out",
          retryable: true,
        },
      })
      .catch(() => null);
    return fail(504, {
      error: "proxy_open_timeout",
      message: "Bud did not accept the proxy stream before the timeout",
    });
  }

  if (!openResult.accepted) {
    cleanup();
    const error = openResult.error ?? {
      code: "PROXY_OPEN_REJECTED",
      message: "Bud rejected the proxy stream",
      retryable: false,
    };
    await daemonStateStore.appendAuditEvent({
      eventType: "proxy.stream_denied",
      machineId: args.session.machineId,
      userId: stamp.userId,
      operationId,
      streamId,
      createdByUserId: stamp.createdByUserId,
      eventData: {
        denied_by: "daemon",
        reason: "open_rejected",
        error,
        ...resourceAuditData,
        transport_kind: dataTracker.transportKind,
        data_transport_session_id: dataTracker.transportSessionId ?? null,
      },
    });
    await daemonStateStore.transitionStream({
      streamId,
      from: ["opening"],
      to: "reset",
      resetReason: "remote_error",
      error,
    });
    await daemonStateStore.transitionOperation({
      operationId,
      from: ["offered"],
      to: "rejected",
      error,
    });
    const statusCode = statusForProxyOpenError(openResult.error);
    return fail(statusCode, {
      error: (openResult.error?.code ?? "proxy_open_rejected").toLowerCase(),
      message: openResult.error?.message ?? "Bud rejected the proxy stream",
    });
  }

  const statusCode = openResult.status_code ?? 502;
  if (!openResult.status_code) {
    cleanup();
    const error = {
      code: "INVALID_PROXY_OPEN_RESULT",
      message: "Bud accepted the proxy stream without an HTTP status code",
      retryable: false,
    };
    await resetRemote("protocol_error", error);
    await daemonStateStore
      .appendAuditEvent({
        eventType: "proxy.stream_denied",
        machineId: args.session.machineId,
        userId: stamp.userId,
        operationId,
        streamId,
        createdByUserId: stamp.createdByUserId,
        eventData: {
          denied_by: "daemon",
          reason: "invalid_open_result",
          error,
          ...resourceAuditData,
          transport_kind: dataTracker.transportKind,
          data_transport_session_id: dataTracker.transportSessionId ?? null,
        },
      })
      .catch(() => null);
    await daemonStateStore
      .transitionStream({
        streamId,
        from: ["opening", "open", "half_closed_local", "half_closed_remote"],
        to: "reset",
        resetReason: "protocol_error",
        error,
      })
      .catch(() => null);
    await daemonStateStore
      .transitionOperation({
        operationId,
        from: ["offered"],
        to: "rejected",
        error,
      })
      .catch(() => null);
    await daemonStateStore
      .transitionOperation({
        operationId,
        from: ["accepted", "running"],
        to: "failed",
        error,
      })
      .catch(() => null);
    return fail(502, {
      error: "invalid_proxy_open_result",
      message: "Bud accepted the proxy stream without an HTTP status code",
    });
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
    streamId,
    from: ["opening"],
    to: "open",
  });

  const responseHeaders = sanitizeResponseHeaders(openResult.headers);
  for (const [header, value] of Object.entries(responseHeaders)) {
    args.reply.header(header, value);
  }
  args.reply.header("cache-control", privateCacheControl(responseHeaders["cache-control"]));
  appendSetCookieHeaders(
    args.reply,
    filterProxyResponseSetCookies(openResult.set_cookies, {
      allowLocalAppCookies: Boolean(args.proxiedSite),
    }),
  );
  args.reply.status(statusCode);

  if (method === "HEAD" || statusCode === 204 || statusCode === 304) {
    responseCompleted = true;
    return args.reply.send();
  }

  runtime.body.once("end", () => {
    responseCompleted = true;
  });
  return args.reply.send(runtime.body);
}

export function buildProxyRequestBody(
  request: Pick<FastifyRequest, "body" | "headers">,
  method: string,
):
  | { ok: true; body: Buffer }
  | {
      ok: false;
      statusCode: number;
      payload: { error: string; message: string; max_request_body_bytes?: number };
    } {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod === "GET" || normalizedMethod === "HEAD") {
    return { ok: true, body: Buffer.alloc(0) };
  }

  const contentLength = parseContentLength(request.headers["content-length"]);
  if (contentLength !== null && contentLength > config.proxySessionMaxRequestBodyBytes) {
    return {
      ok: false,
      statusCode: 413,
      payload: {
        error: "proxy_request_body_too_large",
        message: "Proxy request body exceeds the configured size limit",
        max_request_body_bytes: config.proxySessionMaxRequestBodyBytes,
      },
    };
  }

  const body = serializeProxyRequestBody(request.body, request.headers["content-type"]);
  if (body.byteLength > config.proxySessionMaxRequestBodyBytes) {
    return {
      ok: false,
      statusCode: 413,
      payload: {
        error: "proxy_request_body_too_large",
        message: "Proxy request body exceeds the configured size limit",
        max_request_body_bytes: config.proxySessionMaxRequestBodyBytes,
      },
    };
  }
  if (contentLength !== null && contentLength > 0 && body.byteLength === 0) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "proxy_request_body_unavailable",
        message: "Proxy request body could not be read by the gateway",
      },
    };
  }

  return { ok: true, body };
}

async function sendBufferedProxyRequestBody(args: {
  dataTracker: DataPlaneSessionTracker;
  streamId: string;
  body: Buffer;
}): Promise<void> {
  for (let offset = 0; offset < args.body.byteLength; offset += args.dataTracker.maxChunkBytes) {
    const end = Math.min(offset + args.dataTracker.maxChunkBytes, args.body.byteLength);
    await sendDataPlaneStreamData(args.dataTracker, {
      streamId: args.streamId,
      data: args.body.subarray(offset, end),
      endStream: end >= args.body.byteLength,
      maxChunkBytes: args.dataTracker.maxChunkBytes,
    });
  }
}

function parseContentLength(value: string | string[] | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function serializeProxyRequestBody(
  body: unknown,
  contentTypeHeader: string | string[] | undefined,
): Buffer {
  if (body === undefined || body === null) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf-8");
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), "utf-8");
  }
  const contentType = Array.isArray(contentTypeHeader)
    ? contentTypeHeader.join(",").toLowerCase()
    : contentTypeHeader?.toLowerCase() ?? "";
  if (typeof body === "object" && (contentType.includes("json") || contentType.length === 0)) {
    return Buffer.from(JSON.stringify(body), "utf-8");
  }
  return Buffer.from(String(body), "utf-8");
}

function proxyTargetPath(rawUrl: string, proxySessionId: string): string {
  const url = new URL(rawUrl, "http://bud.local");
  const prefix = `/api/proxy/${proxySessionId}`;
  const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "/";
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${normalizedPath}${url.search}`;
}

function proxiedSiteTargetPath(rawUrl: string): string {
  const url = new URL(rawUrl, "http://bud.local");
  return `${url.pathname || "/"}${url.search}`;
}

export function buildProxyRequestHeaders(
  headers: IncomingHttpHeaders,
  options: { allowLocalAppCookies?: boolean } = {},
):
  | { ok: true; headers: Record<string, string> }
  | {
      ok: false;
      statusCode: number;
      payload: { error: string; message: string; max_cookie_count?: number; max_cookie_bytes?: number };
    } {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (!REQUEST_HEADER_ALLOWLIST.has(lowerKey)) {
      continue;
    }
    const normalized = Array.isArray(value) ? value.join(", ") : value;
    if (typeof normalized === "string" && normalized.length > 0) {
      sanitized[lowerKey] = normalized;
    }
  }
  if (!options.allowLocalAppCookies) {
    return { ok: true, headers: sanitized };
  }

  const cookieResult = filterProxyRequestCookieHeader(headers.cookie);
  if (!cookieResult.ok) {
    return {
      ok: false,
      statusCode: 431,
      payload: {
        error: cookieResult.error,
        message: cookieResult.message,
        max_cookie_count: config.proxyLocalAppCookieMaxCount,
        max_cookie_bytes: config.proxyLocalAppCookieMaxBytes,
      },
    };
  }
  if (cookieResult.cookieHeader) {
    sanitized.cookie = cookieResult.cookieHeader;
  }
  return { ok: true, headers: sanitized };
}

/**
 * The cache policy of a proxied response, whatever the app sent. What a web view
 * serves is for whoever holds its cookie: `private` keeps it out of any cache
 * between the gateway and the browser, and `no-cache` has the browser ask the
 * gateway before each reuse, so a viewer or guest who is no longer let in is not
 * shown a stored copy. The app's `no-store` is kept.
 */
export function privateCacheControl(fromApp: string | undefined): string {
  return fromApp && /(^|,)\s*no-store\s*(,|$)/i.test(fromApp) ? "private, no-store" : "private, no-cache";
}

function sanitizeResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (RESPONSE_HEADER_ALLOWLIST.has(lowerKey) && value.length > 0) {
      sanitized[lowerKey] = value;
    }
  }
  return sanitized;
}

export function filterProxyResponseSetCookies(
  setCookies: readonly string[] | undefined,
  options: { allowLocalAppCookies?: boolean } = {},
): string[] {
  if (!options.allowLocalAppCookies) {
    return [];
  }
  const filtered: string[] = [];
  let totalBytes = 0;
  for (const raw of setCookies ?? []) {
    const sanitized = sanitizeSetCookieHeader(raw);
    if (!sanitized) {
      continue;
    }
    const nextTotalBytes = totalBytes + Buffer.byteLength(sanitized, "utf-8");
    if (
      filtered.length >= config.proxyLocalAppCookieMaxCount ||
      nextTotalBytes > config.proxyLocalAppCookieMaxBytes
    ) {
      continue;
    }
    filtered.push(sanitized);
    totalBytes = nextTotalBytes;
  }
  return filtered;
}

function filterProxyRequestCookieHeader(
  value: string | string[] | undefined,
):
  | { ok: true; cookieHeader?: string }
  | { ok: false; error: string; message: string } {
  const cookieHeader = Array.isArray(value) ? value.join("; ") : value;
  if (!cookieHeader) {
    return { ok: true };
  }
  if (containsHeaderControlChars(cookieHeader)) {
    return {
      ok: false,
      error: "proxy_cookie_header_invalid",
      message: "Proxy request cookie header contains invalid control characters",
    };
  }

  const pairs: string[] = [];
  for (const rawPair of cookieHeader.split(";")) {
    const pair = rawPair.trim();
    if (!pair) {
      continue;
    }
    const equalsIndex = pair.indexOf("=");
    const name = (equalsIndex >= 0 ? pair.slice(0, equalsIndex) : pair).trim();
    const rawValue = equalsIndex >= 0 ? pair.slice(equalsIndex + 1).trim() : "";
    if (!name || !isSafeCookieName(name) || isReservedProxyCookieName(name)) {
      continue;
    }
    pairs.push(`${name}=${rawValue}`);
  }

  if (pairs.length > config.proxyLocalAppCookieMaxCount) {
    return {
      ok: false,
      error: "proxy_cookie_count_exceeded",
      message: "Proxy request cookie count exceeds the configured limit",
    };
  }

  const filtered = pairs.join("; ");
  if (Buffer.byteLength(filtered, "utf-8") > config.proxyLocalAppCookieMaxBytes) {
    return {
      ok: false,
      error: "proxy_cookie_header_too_large",
      message: "Proxy request cookie header exceeds the configured size limit",
    };
  }

  return filtered ? { ok: true, cookieHeader: filtered } : { ok: true };
}

function sanitizeSetCookieHeader(raw: string): string | null {
  const value = raw.trim();
  if (!value || containsHeaderControlChars(value)) {
    return null;
  }
  const [rawPair, ...rawAttributes] = value.split(";");
  const equalsIndex = rawPair.indexOf("=");
  if (equalsIndex <= 0) {
    return null;
  }
  const name = rawPair.slice(0, equalsIndex).trim();
  const cookieValue = rawPair.slice(equalsIndex + 1).trim();
  if (!isSafeCookieName(name) || isReservedProxyCookieName(name)) {
    return null;
  }

  const attributes: string[] = [];
  for (const rawAttribute of rawAttributes) {
    const attribute = rawAttribute.trim();
    if (!attribute || containsHeaderControlChars(attribute)) {
      continue;
    }
    const attributeName = attribute.split("=", 1)[0]?.trim().toLowerCase();
    if (attributeName === "domain") {
      continue;
    }
    attributes.push(attribute);
  }

  return [`${name}=${cookieValue}`, ...attributes].join("; ");
}

function appendSetCookieHeaders(reply: FastifyReply, cookies: string[]): void {
  if (cookies.length === 0) {
    return;
  }
  const existing = reply.getHeader("Set-Cookie");
  const merged = [
    ...normalizeSetCookieHeaderValue(existing),
    ...cookies,
  ];
  reply.header("Set-Cookie", merged);
}

function normalizeSetCookieHeaderValue(value: number | string | string[] | undefined): string[] {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.map(String);
  }
  return [String(value)];
}

function isReservedProxyCookieName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === config.proxyViewerCookieName.toLowerCase() ||
    lower === "bud_proxy_viewer" ||
    lower === "__host-bud_proxy_viewer" ||
    lower === "__secure-bud_proxy_viewer" ||
    lower.startsWith("bud_proxy_") ||
    lower.startsWith("__host-bud_proxy_") ||
    lower.startsWith("__secure-bud_proxy_")
  );
}

function isSafeCookieName(name: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name);
}

function containsHeaderControlChars(value: string): boolean {
  return /[\r\n\0]/.test(value);
}

function statusForProxyOpenError(error: ProxyOpenError | undefined): number {
  switch (error?.code) {
    case "POLICY_DENIED":
    case "UNSUPPORTED_METHOD":
    case "UNSUPPORTED_TARGET":
      return 403;
    case "LOCAL_CONNECT_TIMEOUT":
      return 504;
    case "LOCAL_CONNECT_FAILED":
    case "LOCAL_REQUEST_FAILED":
      return 502;
    default:
      return 502;
  }
}
