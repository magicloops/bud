import type { FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import type { Viewer } from "../auth/session.js";
import { config, PROTO_VERSION } from "../config.js";
import { db } from "../db/client.js";
import { fileSessionTable, terminalSessionTable } from "../db/schema.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import {
  getActiveDataPlaneSessionForMachine,
  checkDataPlaneRuntimeStreamCapacity,
  registerDataPlaneRuntimeStream,
  sendDataPlaneControlFrame,
  sendDataPlaneFrame,
} from "../transport/data-plane-router.js";
import {
  FILE_READ_STREAM_TYPE,
  type FileSessionPermission,
  type FileSessionRow,
  type FileTransportStatus,
} from "./file-session.js";
import {
  FileRuntimeStream,
  deleteFileRuntimeStream,
  registerFileRuntimeStream,
  type FileOpenError,
  type FileOpenResultFrame,
} from "./file-runtime.js";

const FILE_OPEN_TIMEOUT_MS = 15_000;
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

type FileOpenMode = "stat" | "read" | "range";

type FileRange =
  | { ok: true; rangeStart?: number; rangeEnd?: number; rangeSuffixBytes?: number }
  | { ok: false; message: string };

type AcceptedFileRange = Extract<FileRange, { ok: true }>;

type FileOpenResolutionHint = {
  kind: "host_cwd";
  host_cwd: string;
  source_message_id?: string;
};

type FileOpenRequestArgs = {
  session: FileSessionRow;
  terminalSessionId: string | null;
  mode: FileOpenMode;
  range: AcceptedFileRange;
};

export function buildFileOpenOperationRequest(args: FileOpenRequestArgs): Record<string, unknown> {
  return {
    file_session_id: args.session.fileSessionId,
    root_key: args.session.rootKey,
    relative_path: args.session.relativePath,
    ...terminalSessionField(args.terminalSessionId),
    ...resolutionHintField(args.session),
    mode: args.mode,
    ...fileRangeFields(args.range),
  };
}

export function buildFileOpenControlFrame(args: FileOpenRequestArgs & {
  operationId: string;
  streamId: string;
  messageId: string;
  sentAt: number;
  initialCreditBytes: number;
  maxChunkBytes: number;
}): Record<string, unknown> {
  return {
    proto: PROTO_VERSION,
    type: "file_open",
    id: args.messageId,
    ts: args.sentAt,
    ext: {},
    operation_id: args.operationId,
    stream_id: args.streamId,
    file_session_id: args.session.fileSessionId,
    ...terminalSessionField(args.terminalSessionId),
    stream_type: FILE_READ_STREAM_TYPE,
    root_key: args.session.rootKey,
    relative_path: args.session.relativePath,
    ...resolutionHintField(args.session),
    mode: args.mode,
    ...fileRangeFields(args.range),
    ...expectedContentIdentityField(args.session, args.mode),
    max_bytes: args.session.maxBytes,
    initial_credit_bytes: args.initialCreditBytes,
    max_chunk_bytes: args.maxChunkBytes,
  };
}

export async function openFileEdgeStream(args: {
  viewer: Viewer;
  session: FileSessionRow;
  transportStatus: Extract<FileTransportStatus, { available: true }>;
  request: FastifyRequest;
  reply: FastifyReply;
  requiredPermission: FileSessionPermission;
}): Promise<FastifyReply> {
  const method = args.request.method.toUpperCase();
  const mode: FileOpenMode = method === "HEAD" ? "stat" : args.requiredPermission === "range" ? "range" : "read";
  const range: FileRange = mode === "range" ? parseSingleRange(args.request.headers.range) : { ok: true };
  if (!range.ok) {
    return args.reply.status(416).send({
      error: "invalid_range",
      message: range.message,
    });
  }

  const dataTracker = getActiveDataPlaneSessionForMachine({
    machineId: args.session.machineId,
    deviceSessionId: args.transportStatus.deviceSessionId,
    streamType: FILE_READ_STREAM_TYPE,
    transportKind: args.transportStatus.transportKind,
  });
  if (!dataTracker) {
    return args.reply.status(424).send({
      error: "DATA_PLANE_UNAVAILABLE",
      message: "Bud data-plane carrier detached before file request could start",
    });
  }

  const daemonStateStore = new DaemonStateStore();
  const capacity = checkDataPlaneRuntimeStreamCapacity({
    machineId: args.session.machineId,
    streamType: FILE_READ_STREAM_TYPE,
    maxConcurrentStreams: config.dataPlaneMaxConcurrentFileStreamsPerMachine,
  });
  if (!capacity.ok) {
    await daemonStateStore.appendAuditEvent({
      eventType: "file.stream_denied",
      machineId: args.session.machineId,
      userId: args.viewer.userId,
      createdByUserId: args.viewer.userId,
      eventData: {
        denied_by: "service",
        reason: "concurrent_stream_limit",
        file_session_id: args.session.fileSessionId,
        audit_correlation_id: args.session.auditCorrelationId,
        active_streams: capacity.activeStreams,
        max_concurrent_streams: config.dataPlaneMaxConcurrentFileStreamsPerMachine,
        transport_kind: dataTracker.transportKind,
        data_transport_session_id: dataTracker.transportSessionId ?? null,
      },
    });
    return args.reply.status(429).send({
      error: capacity.code,
      message: capacity.message,
      max_concurrent_streams: config.dataPlaneMaxConcurrentFileStreamsPerMachine,
    });
  }
  const operationId = `op_${ulid()}`;
  const streamId = `st_${ulid()}`;
  const terminalSessionId = await resolveThreadTerminalSessionId(args.session);

  await daemonStateStore.createOperation({
    operationId,
    machineId: args.session.machineId,
    operationType: FILE_READ_STREAM_TYPE,
    trafficClass: "bulk",
    state: "offered",
    threadId: args.session.threadId,
    terminalSessionId,
    deviceSessionId: args.transportStatus.deviceSessionId,
    transportSessionId: args.transportStatus.controlTransportSessionId,
    request: buildFileOpenOperationRequest({
      session: args.session,
      terminalSessionId,
      mode,
      range,
    }),
    createdByUserId: args.viewer.userId,
  });
  await daemonStateStore.createStream({
    streamId,
    operationId,
    machineId: args.session.machineId,
    streamType: FILE_READ_STREAM_TYPE,
    trafficClass: "bulk",
    state: "opening",
    deviceSessionId: args.transportStatus.deviceSessionId,
    transportSessionId: args.transportStatus.dataTransportSessionId,
    createdByUserId: args.viewer.userId,
  });
  await db
    .update(fileSessionTable)
    .set({
      operationId,
      activeStreamId: streamId,
      updatedAt: new Date(),
    })
    .where(eq(fileSessionTable.fileSessionId, args.session.fileSessionId));
  await daemonStateStore.appendAuditEvent({
    eventType: "file.stream_open",
    machineId: args.session.machineId,
    userId: args.viewer.userId,
    operationId,
    streamId,
    createdByUserId: args.viewer.userId,
    eventData: {
      file_session_id: args.session.fileSessionId,
      audit_correlation_id: args.session.auditCorrelationId,
      root_key: args.session.rootKey,
      relative_path: args.session.relativePath,
      ...(terminalSessionId ? { terminal_session_id: terminalSessionId } : {}),
      mode,
      transport_kind: dataTracker.transportKind,
      control_transport_session_id: args.transportStatus.controlTransportSessionId,
      data_transport_session_id: args.transportStatus.dataTransportSessionId,
      max_chunk_bytes: dataTracker.maxChunkBytes,
      initial_credit_bytes: dataTracker.initialCreditBytes,
      max_in_flight_bytes: dataTracker.maxInFlightBytes,
    },
  });

  let responseCompleted = false;
  let runtime: FileRuntimeStream;
  let onClientClosed: () => void = () => undefined;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let ttlTimer: ReturnType<typeof setTimeout> | null = null;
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
    deleteFileRuntimeStream(streamId);
    dataTracker.runtimeStreams.delete(streamId);
    args.request.raw.off("aborted", onClientClosed);
    args.reply.raw.off("close", onClientClosed);
    void db
      .update(fileSessionTable)
      .set({
        activeStreamId: null,
        updatedAt: new Date(),
      })
      .where(eq(fileSessionTable.activeStreamId, streamId))
      .catch(() => null);
  };
  runtime = new FileRuntimeStream(streamId, operationId, cleanup, {
    maxReceivedBytes: args.session.maxBytes,
  });
  const resetRemote = async (reason: string, error: FileOpenError) => {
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
      // Durable transitions below record the local cancellation even when the
      // peer data channel has already disappeared.
    }
  };
  const resetFromServiceLimit = async (reason: string, error: FileOpenError) => {
    if (runtime.isComplete() || responseCompleted) {
      return;
    }
    await daemonStateStore
      .appendAuditEvent({
        eventType: "file.stream_denied",
        machineId: args.session.machineId,
        userId: args.viewer.userId,
        operationId,
        streamId,
        createdByUserId: args.viewer.userId,
        eventData: {
          denied_by: "service",
          reason,
          error,
          file_session_id: args.session.fileSessionId,
          audit_correlation_id: args.session.auditCorrelationId,
          transport_kind: dataTracker.transportKind,
          data_transport_session_id: dataTracker.transportSessionId ?? null,
        },
      })
      .catch(() => null);
    await resetRemote(reason, error);
    runtime.handleReset({ reason, error });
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
      .transitionOperation({
        operationId,
        from: ["offered", "accepted", "running"],
        to: "failed",
        error,
      })
      .catch(() => null);
  };
  const refreshIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
      void resetFromServiceLimit("idle_timeout", {
        code: "STREAM_IDLE_TIMEOUT",
        message: "file stream exceeded the service idle timeout",
        retryable: true,
      });
    }, config.dataPlaneStreamIdleTimeoutMs);
  };
  const startLimitTimers = () => {
    refreshIdleTimer();
    ttlTimer = setTimeout(() => {
      void resetFromServiceLimit("ttl_exceeded", {
        code: "STREAM_TTL_EXCEEDED",
        message: "file stream exceeded the service stream TTL",
        retryable: true,
      });
    }, config.dataPlaneStreamTtlMs);
  };
  onClientClosed = () => {
    if (runtime.isComplete() || responseCompleted) {
      return;
    }
    void resetRemote("canceled", {
      code: "CLIENT_CLOSED",
      message: "browser client closed the file request",
      retryable: false,
    });
    runtime.abortFromClient();
    void daemonStateStore
      .transitionStream({
        streamId,
        from: ["opening", "open", "half_closed_local", "half_closed_remote"],
        to: "reset",
        resetReason: "canceled",
        error: {
          code: "CLIENT_CLOSED",
          message: "browser client closed the file request",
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
          message: "browser client closed the file request",
          retryable: false,
        },
      })
      .catch(() => null);
  };

  args.request.raw.once("aborted", onClientClosed);
  startLimitTimers();
  registerFileRuntimeStream(runtime);
  registerDataPlaneRuntimeStream(dataTracker, {
    streamId,
    streamType: FILE_READ_STREAM_TYPE,
    initialReceiveCreditBytes: dataTracker.initialCreditBytes,
    onData: async (chunk) => {
      refreshIdleTimer();
      try {
        await runtime.handleData(chunk);
      } catch (err) {
        const error = {
          code:
            err instanceof Error && err.message.includes("exceeded max bytes")
              ? "FILE_RESPONSE_TOO_LARGE"
              : "FILE_RESPONSE_STREAM_FAILED",
          message: err instanceof Error ? err.message : "file response stream failed",
          retryable: false,
        };
        await daemonStateStore
          .appendAuditEvent({
            eventType: "file.stream_denied",
            machineId: args.session.machineId,
            userId: args.viewer.userId,
            operationId,
            streamId,
            createdByUserId: args.viewer.userId,
            eventData: {
              denied_by: "service",
              reason: "response_consumer_failed",
              error,
              file_session_id: args.session.fileSessionId,
              audit_correlation_id: args.session.auditCorrelationId,
              transport_kind: dataTracker.transportKind,
              data_transport_session_id: dataTracker.transportSessionId ?? null,
            },
          })
          .catch(() => null);
        await daemonStateStore
          .transitionOperation({
            operationId,
            from: ["offered", "accepted", "running"],
            to: "failed",
            error,
          })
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

  let openSendError: unknown = null;
  let sent = false;
  try {
    sent = sendDataPlaneControlFrame(dataTracker, buildFileOpenControlFrame({
      session: args.session,
      terminalSessionId,
      mode,
      range,
      operationId,
      streamId,
      messageId: `msg_${ulid()}`,
      sentAt: Date.now(),
      initialCreditBytes: dataTracker.initialCreditBytes,
      maxChunkBytes: dataTracker.maxChunkBytes,
    }));
  } catch (err) {
    openSendError = err;
  }
  if (!sent) {
    cleanup();
    const error = {
      code: "DATA_PLANE_UNAVAILABLE",
      message:
        openSendError instanceof Error
          ? `selected data-plane carrier failed file_open: ${openSendError.message}`
          : "selected data-plane carrier refused file_open",
      retryable: true,
    };
    await daemonStateStore.appendAuditEvent({
      eventType: "file.stream_denied",
      machineId: args.session.machineId,
      userId: args.viewer.userId,
      operationId,
      streamId,
      createdByUserId: args.viewer.userId,
      eventData: {
        denied_by: "service",
        reason: openSendError ? "carrier_send_failed" : "carrier_refused_open",
        error,
        file_session_id: args.session.fileSessionId,
        audit_correlation_id: args.session.auditCorrelationId,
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
    return args.reply.status(424).send({
      error: "DATA_PLANE_UNAVAILABLE",
      message: error.message,
    });
  }

  let openResult: FileOpenResultFrame;
  try {
    openResult = await runtime.waitForOpen(FILE_OPEN_TIMEOUT_MS);
  } catch (err) {
    cleanup();
    await resetRemote("timeout", {
      code: "FILE_OPEN_TIMEOUT",
      message: err instanceof Error ? err.message : "file open timed out",
      retryable: true,
    });
    await daemonStateStore
      .transitionStream({
        streamId,
        from: ["opening"],
        to: "reset",
        resetReason: "timeout",
        error: {
          code: "FILE_OPEN_TIMEOUT",
          message: err instanceof Error ? err.message : "file open timed out",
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
          code: "FILE_OPEN_TIMEOUT",
          message: err instanceof Error ? err.message : "file open timed out",
          retryable: true,
        },
      })
      .catch(() => null);
    return args.reply.status(504).send({
      error: "file_open_timeout",
      message: "Bud did not accept the file stream before the timeout",
    });
  }

  if (!openResult.accepted) {
    cleanup();
    const error = openResult.error ?? {
      code: "FILE_OPEN_REJECTED",
      message: "Bud rejected the file stream",
      retryable: false,
    };
    await daemonStateStore.appendAuditEvent({
      eventType: "file.stream_denied",
      machineId: args.session.machineId,
      userId: args.viewer.userId,
      operationId,
      streamId,
      createdByUserId: args.viewer.userId,
      eventData: {
        denied_by: "daemon",
        reason: "open_rejected",
        error,
        file_session_id: args.session.fileSessionId,
        audit_correlation_id: args.session.auditCorrelationId,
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
    return args.reply.status(statusForFileOpenError(openResult.error)).send({
      error: (openResult.error?.code ?? "file_open_rejected").toLowerCase(),
      message: openResult.error?.message ?? "Bud rejected the file stream",
    });
  }

  const statusCode = openResult.status_code ?? 502;
  if (!openResult.status_code) {
    cleanup();
    const error = {
      code: "INVALID_FILE_OPEN_RESULT",
      message: "Bud accepted the file stream without an HTTP status code",
      retryable: false,
    };
    await resetRemote("protocol_error", error);
    await daemonStateStore
      .appendAuditEvent({
        eventType: "file.stream_denied",
        machineId: args.session.machineId,
        userId: args.viewer.userId,
        operationId,
        streamId,
        createdByUserId: args.viewer.userId,
        eventData: {
          denied_by: "daemon",
          reason: "invalid_open_result",
          error,
          file_session_id: args.session.fileSessionId,
          audit_correlation_id: args.session.auditCorrelationId,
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
    return args.reply.status(502).send({
      error: "invalid_file_open_result",
      message: "Bud accepted the file stream without an HTTP status code",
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

  if (openResult.content_identity) {
    await db
      .update(fileSessionTable)
      .set({
        contentIdentity: openResult.content_identity,
        updatedAt: new Date(),
      })
      .where(eq(fileSessionTable.fileSessionId, args.session.fileSessionId));
  }

  for (const [header, value] of Object.entries(sanitizeResponseHeaders(openResult.headers))) {
    args.reply.header(header, value);
  }
  args.reply.status(statusCode);

  if (method === "HEAD" || statusCode === 204 || statusCode === 304) {
    responseCompleted = true;
    return args.reply.send();
  }

  args.reply.raw.once("close", onClientClosed);
  runtime.body.once("end", () => {
    responseCompleted = true;
  });
  return args.reply.send(runtime.body);
}

function parseSingleRange(value: unknown): FileRange {
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, message: "Range header is required for range file reads" };
  }
  if (value.includes(",")) {
    return { ok: false, message: "Multiple byte ranges are not supported" };
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match) {
    return { ok: false, message: "Range must use a single bytes=start-end form" };
  }

  const [, startText, endText] = match;
  if (!startText && !endText) {
    return { ok: false, message: "Range must include a start, end, or suffix length" };
  }

  if (!startText) {
    const suffix = parseSafeInteger(endText);
    if (suffix === null || suffix <= 0) {
      return { ok: false, message: "Suffix byte range must be a positive integer" };
    }
    return { ok: true, rangeSuffixBytes: suffix };
  }

  const start = parseSafeInteger(startText);
  const end = endText ? parseSafeInteger(endText) : null;
  if (start === null || start < 0 || (endText && (end === null || end < 0))) {
    return { ok: false, message: "Range offsets must be safe non-negative integers" };
  }
  if (end !== null && end < start) {
    return { ok: false, message: "Range end must be greater than or equal to range start" };
  }
  return {
    ok: true,
    rangeStart: start,
    ...(end !== null ? { rangeEnd: end } : {}),
  };
}

function terminalSessionField(terminalSessionId: string | null): Record<string, string> {
  return terminalSessionId ? { terminal_session_id: terminalSessionId } : {};
}

function resolutionHintField(session: FileSessionRow): Record<string, FileOpenResolutionHint> {
  const hint = resolutionHintForSession(session);
  return hint ? { resolution_hint: hint } : {};
}

function expectedContentIdentityField(
  session: FileSessionRow,
  mode: FileOpenMode,
): Record<string, Record<string, unknown>> {
  if (mode !== "range" || !session.contentIdentity) {
    return {};
  }
  return { expected_content_identity: session.contentIdentity };
}

function resolutionHintForSession(session: FileSessionRow): FileOpenResolutionHint | null {
  const metadata = session.displayMetadata;
  if (!isRecord(metadata)) {
    return null;
  }
  const pathContext = metadata.path_context;
  if (!isRecord(pathContext)) {
    return null;
  }
  if (
    pathContext.schema !== "terminal_cwd_v1" ||
    pathContext.source !== "terminal_runtime_cache" ||
    pathContext.reported_by !== "prompt_ready_osc7"
  ) {
    return null;
  }
  const hostCwd = typeof pathContext.host_cwd === "string" ? pathContext.host_cwd.trim() : "";
  if (!hostCwd) {
    return null;
  }

  const source = isRecord(metadata.source) ? metadata.source : null;
  const sourceMessageId =
    typeof source?.message_id === "string" && source.message_id.trim()
      ? source.message_id
      : undefined;

  return {
    kind: "host_cwd",
    host_cwd: hostCwd,
    ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fileRangeFields(range: AcceptedFileRange): Record<string, number> {
  return {
    ...(range.rangeStart !== undefined ? { range_start: range.rangeStart } : {}),
    ...(range.rangeEnd !== undefined ? { range_end: range.rangeEnd } : {}),
    ...(range.rangeSuffixBytes !== undefined ? { range_suffix_bytes: range.rangeSuffixBytes } : {}),
  };
}

/**
 * The terminal a file request is resolved against. A thread can hold several
 * terminals in different directories, so "the thread's terminal" is not
 * enough: prefer the terminal recorded on the message the link came from
 * (`path_context.terminal_session_id`) while it is still open, and fall back
 * to the thread's default. The recorded `host_cwd` hint is sent either way,
 * so a link still resolves after its terminal has closed.
 */
async function resolveThreadTerminalSessionId(session: FileSessionRow): Promise<string | null> {
  if (!session.threadId) {
    return null;
  }

  const live = await db
    .select({ sessionId: terminalSessionTable.sessionId })
    .from(terminalSessionTable)
    .where(
      and(
        eq(terminalSessionTable.threadId, session.threadId),
        eq(terminalSessionTable.machineId, session.machineId),
        isNull(terminalSessionTable.closedAt),
      ),
    )
    .orderBy(desc(terminalSessionTable.isDefault), asc(terminalSessionTable.createdAt), asc(terminalSessionTable.sessionId));

  const recorded = recordedTerminalSessionId(session);
  if (recorded && live.some((row) => row.sessionId === recorded)) {
    return recorded;
  }
  return live[0]?.sessionId ?? null;
}

function recordedTerminalSessionId(session: FileSessionRow): string | null {
  const metadata = session.displayMetadata;
  const pathContext = isRecord(metadata) && isRecord(metadata.path_context) ? metadata.path_context : null;
  const recorded = pathContext?.terminal_session_id;
  return typeof recorded === "string" && recorded.trim() ? recorded : null;
}

function parseSafeInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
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

function statusForFileOpenError(error: FileOpenError | undefined): number {
  switch (error?.code) {
    case "POLICY_DENIED":
    case "UNSUPPORTED_ROOT":
    case "UNSAFE_PATH":
    case "UNSAFE_FILE_TYPE":
    case "SYMLINK_DENIED":
      return 403;
    case "FILE_NOT_FOUND":
      return 404;
    case "RANGE_NOT_SATISFIABLE":
      return 416;
    case "FILE_TOO_LARGE":
      return 413;
    case "CONTENT_CHANGED":
      return 409;
    case "LOCAL_READ_FAILED":
      return 502;
    default:
      return 502;
  }
}
