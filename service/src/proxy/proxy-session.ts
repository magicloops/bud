import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/client.js";
import {
  auditEventTable,
  proxySessionTable,
  threadTable,
} from "../db/schema.js";
import type { Viewer } from "../auth/session.js";
import {
  serializeCarrierHealth,
  serializeCarrierSelectionCandidate,
  type CarrierHealth,
  type CarrierSelectionCandidate,
} from "../transport/carrier-health.js";
import {
  selectDataPlaneCarrier,
  type DataPlaneTransportKind,
  type DataPlaneUnavailableCode,
} from "../transport/data-plane-router.js";
import type { MachineId } from "../db/schema.js";
import { threadMayUseMachine } from "../machines/grants.js";

export const LOCALHOST_PROXY_STREAM_TYPE = "localhost_http_proxy";
export const LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE = "localhost_websocket_proxy";
export const DEFAULT_PROXY_SESSION_TTL_SECONDS = 15 * 60;
export const MIN_PROXY_SESSION_TTL_SECONDS = 60;
export const MAX_PROXY_SESSION_TTL_SECONDS = 60 * 60;
export const PROXY_ALLOWED_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
export const DEFAULT_PROXY_ALLOWED_METHODS = PROXY_ALLOWED_METHODS;

const proxyMethodSet = new Set<string>(PROXY_ALLOWED_METHODS);

export const CreateProxySessionBodySchema = z.object({
  target_host: z.string().optional().default("localhost"),
  target_port: z.number().int().min(1).max(65535),
  allowed_methods: z.array(z.string()).optional(),
  ttl_seconds: z
    .number()
    .int()
    .min(MIN_PROXY_SESSION_TTL_SECONDS)
    .max(MAX_PROXY_SESSION_TTL_SECONDS)
    .optional()
    .default(DEFAULT_PROXY_SESSION_TTL_SECONDS),
  thread_id: z.string().uuid().optional(),
  display_metadata: z.record(z.unknown()).optional().default({}),
});

export type CreateProxySessionBody = z.infer<typeof CreateProxySessionBodySchema>;
export type ProxySessionRow = typeof proxySessionTable.$inferSelect;

export type ProxyTransportStatus =
  | {
      available: true;
      code: null;
      message: null;
      deviceSessionId: string;
      controlTransportSessionId: string | null;
      dataTransportSessionId: string | null;
      transportKind: DataPlaneTransportKind;
      health: CarrierHealth;
      selectionReason: string;
      candidateTransports: CarrierSelectionCandidate[];
    }
  | {
      available: false;
      code: DataPlaneUnavailableCode;
      message: string;
      deviceSessionId: string | null;
      controlTransportSessionId: string | null;
      dataTransportSessionId: string | null;
      transportKind: DataPlaneTransportKind | null;
      health: CarrierHealth | null;
      selectionReason: string;
      candidateTransports: CarrierSelectionCandidate[];
    };

export class ProxySessionValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ProxySessionValidationError";
  }
}

export function normalizeProxyTargetHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (!["127.0.0.1", "::1", "localhost"].includes(normalized)) {
    throw new ProxySessionValidationError(
      "unsupported_proxy_target",
      "Only localhost loopback proxy targets are allowed",
    );
  }
  return normalized;
}

export function normalizeProxyAllowedMethods(methods?: string[]): string[] {
  const requested = methods && methods.length > 0 ? methods : [...DEFAULT_PROXY_ALLOWED_METHODS];
  const normalized: string[] = [];
  for (const method of requested) {
    const value = method.trim().toUpperCase();
    if (!proxyMethodSet.has(value)) {
      throw new ProxySessionValidationError(
        "unsupported_proxy_method",
        `Proxy method ${method} is not allowed`,
      );
    }
    if (!normalized.includes(value)) {
      normalized.push(value);
    }
  }
  if (normalized.length === 0) {
    throw new ProxySessionValidationError(
      "empty_proxy_methods",
      "At least one proxy method must be allowed",
    );
  }
  if (normalized.includes("GET") && !normalized.includes("HEAD")) {
    normalized.push("HEAD");
  }
  return normalized;
}

/**
 * What a proxied request's URL may leave in the operation and audit rows: its
 * path, and whether it had a query. The query and fragment are the app's own
 * data (tokens, invitation codes, search terms) and are forwarded to the
 * machine, never stored.
 */
export function pathForRecords(targetPath: string): { path: string; has_query: boolean } {
  const cut = targetPath.search(/[?#]/);
  return {
    path: cut === -1 ? targetPath : targetPath.slice(0, cut),
    has_query: targetPath.includes("?"),
  };
}

/**
 * What a WebSocket's subprotocols may leave in those rows: how many were offered
 * and whether one was chosen. Apps pass credentials as subprotocol values.
 */
export function subprotocolsForRecords(offered: readonly string[], selected?: string | null): {
  subprotocol_count: number;
  subprotocol_selected?: boolean;
} {
  return selected === undefined
    ? { subprotocol_count: offered.length }
    : { subprotocol_count: offered.length, subprotocol_selected: Boolean(selected) };
}

export function resolveProxyTransportStatus(machineId: MachineId): ProxyTransportStatus {
  const carrier = selectDataPlaneCarrier({
    machineId,
    streamType: LOCALHOST_PROXY_STREAM_TYPE,
  });

  return proxyTransportStatusFromCarrier(carrier);
}

export function resolveWebSocketProxyTransportStatus(machineId: MachineId): ProxyTransportStatus {
  const carrier = selectDataPlaneCarrier({
    machineId,
    streamType: LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE,
  });

  return proxyTransportStatusFromCarrier(carrier);
}

function proxyTransportStatusFromCarrier(
  carrier: ReturnType<typeof selectDataPlaneCarrier>,
): ProxyTransportStatus {
  if (carrier.available) {
    return {
      available: true,
      code: null,
      message: null,
      deviceSessionId: carrier.deviceSessionId,
      controlTransportSessionId: carrier.controlTransportSessionId,
      dataTransportSessionId: carrier.dataTransportSessionId,
      transportKind: carrier.transportKind,
      health: carrier.health,
      selectionReason: carrier.selectionReason,
      candidateTransports: carrier.candidateTransports,
    };
  }

  return {
    available: false,
    code: carrier.code,
    message: carrier.message,
    deviceSessionId: carrier.deviceSessionId,
    controlTransportSessionId: carrier.controlTransportSessionId,
    dataTransportSessionId: carrier.dataTransportSessionId,
    transportKind: carrier.transportKind,
    health: carrier.health,
    selectionReason: carrier.selectionReason,
    candidateTransports: carrier.candidateTransports,
  };
}

export async function createProxySession(args: {
  viewer: Viewer;
  machineId: MachineId;
  body: CreateProxySessionBody;
  transportStatus?: ProxyTransportStatus;
}): Promise<{ session: ProxySessionRow; transportStatus: ProxyTransportStatus }> {
  const targetHost = normalizeProxyTargetHost(args.body.target_host);
  const allowedMethods = normalizeProxyAllowedMethods(args.body.allowed_methods);
  const transportStatus = args.transportStatus ?? resolveProxyTransportStatus(args.machineId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + args.body.ttl_seconds * 1000);
  const proxySessionId = `ps_${ulid()}`;
  const auditCorrelationId = `pc_${ulid()}`;

  const session = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(proxySessionTable)
      .values({
        proxySessionId,
        machineId: args.machineId,
        threadId: args.body.thread_id ?? undefined,
        targetHost,
        targetPort: args.body.target_port,
        allowedMethods,
        state: transportStatus.available ? "ready" : "unavailable",
        displayMetadata: args.body.display_metadata,
        auditCorrelationId,
        expiresAt,
        createdByUserId: args.viewer.userId,
      })
      .returning();

    await tx.insert(auditEventTable).values({
      auditEventId: `aud_${ulid()}`,
      eventType: "proxy.session_create",
      machineId: args.machineId,
      userId: args.viewer.userId,
      createdByUserId: args.viewer.userId,
      eventData: {
        proxy_session_id: proxySessionId,
        audit_correlation_id: auditCorrelationId,
        thread_id: args.body.thread_id ?? null,
        target_host: targetHost,
        target_port: args.body.target_port,
        allowed_methods: allowedMethods,
        state: transportStatus.available ? "ready" : "unavailable",
        transport: serializeProxyTransportStatus(transportStatus),
      },
    });

    return row;
  });

  return { session, transportStatus };
}

export async function getAuthorizedProxySession(
  viewer: Viewer,
  proxySessionId: string,
): Promise<ProxySessionRow | null> {
  const [row] = await db
    .select()
    .from(proxySessionTable)
    .where(
      and(
        eq(proxySessionTable.proxySessionId, proxySessionId),
        eq(proxySessionTable.createdByUserId, viewer.userId),
      ),
    )
    .limit(1);
  if (!row) {
    return null;
  }
  // A session opened through a thread lives on that thread's grant, rechecked
  // on every use: one the revocation sweep missed still fails here. A session
  // the owner opened on the machine directly (no thread) needs no grant.
  if (row.threadId && !(await threadMayUseMachine(row.threadId, row.machineId))) {
    return null;
  }
  return row;
}

export async function listAuthorizedProxySessionsForMachine(args: {
  viewer: Viewer;
  machineId: MachineId;
  limit?: number;
}): Promise<ProxySessionRow[]> {
  return db
    .select()
    .from(proxySessionTable)
    .where(
      and(
        eq(proxySessionTable.machineId, args.machineId),
        eq(proxySessionTable.createdByUserId, args.viewer.userId),
      ),
    )
    .orderBy(desc(proxySessionTable.createdAt))
    .limit(args.limit ?? 50);
}

export async function revokeAuthorizedProxySession(args: {
  viewer: Viewer;
  proxySessionId: string;
  reason?: string;
}): Promise<ProxySessionRow | null> {
  const existing = await getAuthorizedProxySession(args.viewer, args.proxySessionId);
  if (!existing) {
    return null;
  }
  if (existing.revokedAt) {
    return existing;
  }

  const now = new Date();
  const [row] = await db
    .update(proxySessionTable)
    .set({
      state: "revoked",
      revokedAt: now,
      revokedByUserId: args.viewer.userId,
      revokeReason: args.reason ?? "user_requested",
      updatedAt: now,
    })
    .where(
      and(
        eq(proxySessionTable.proxySessionId, args.proxySessionId),
        eq(proxySessionTable.createdByUserId, args.viewer.userId),
      ),
    )
    .returning();

  await db.insert(auditEventTable).values({
    auditEventId: `aud_${ulid()}`,
    eventType: "proxy.session_revoke",
    machineId: existing.machineId,
    userId: args.viewer.userId,
    createdByUserId: args.viewer.userId,
    eventData: {
      proxy_session_id: args.proxySessionId,
      audit_correlation_id: existing.auditCorrelationId,
      reason: args.reason ?? "user_requested",
    },
  });

  return row ?? existing;
}

export async function getAuthorizedThreadForProxySession(args: {
  viewer: Viewer;
  threadId: string;
  machineId: MachineId;
}): Promise<typeof threadTable.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(threadTable)
    .where(
      and(
        eq(threadTable.threadId, args.threadId),
        eq(threadTable.createdByUserId, args.viewer.userId),
      ),
    )
    .limit(1);
  // Owning the thread and the machine is not enough: the thread's Bud must hold a grant.
  return row && (await threadMayUseMachine(row.threadId, args.machineId)) ? row : null;
}

export function serializeProxySession(
  session: ProxySessionRow,
  transportStatus?: ProxyTransportStatus,
): Record<string, unknown> {
  const degraded = transportStatus?.available === false
    ? {
        available: false,
        code: transportStatus.code,
        message: transportStatus.message,
      }
    : null;

  return {
    proxy_session_id: session.proxySessionId,
    machine_id: session.machineId,
    thread_id: session.threadId,
    operation_id: session.operationId,
    active_stream_id: session.activeStreamId,
    target: {
      host: session.targetHost,
      port: session.targetPort,
      url: `http://${session.targetHost}:${session.targetPort}`,
    },
    allowed_methods: session.allowedMethods,
    state: effectiveProxySessionState(session),
    proxy_url: proxySessionUrl(session.proxySessionId),
    expires_at: session.expiresAt.toISOString(),
    revoked_at: session.revokedAt?.toISOString() ?? null,
    audit_correlation_id: session.auditCorrelationId,
    transport: transportStatus ? serializeProxyTransportStatus(transportStatus) : null,
    degraded,
    created_at: session.createdAt.toISOString(),
    updated_at: session.updatedAt.toISOString(),
  };
}

export function serializeProxyTransportStatus(status: ProxyTransportStatus): Record<string, unknown> {
  return {
    available: status.available,
    code: status.code,
    message: status.message,
    device_session_id: status.deviceSessionId,
    control_transport_session_id: status.controlTransportSessionId,
    data_transport_session_id: status.dataTransportSessionId,
    transport_kind: status.transportKind,
    health: serializeCarrierHealth(status.health),
    selection_reason: status.selectionReason,
    candidate_transports: status.candidateTransports.map(serializeCarrierSelectionCandidate),
  };
}

export function effectiveProxySessionState(session: ProxySessionRow): ProxySessionRow["state"] {
  if (session.revokedAt) {
    return "revoked";
  }
  if (session.expiresAt.getTime() <= Date.now()) {
    return "expired";
  }
  return session.state;
}

export function proxySessionUrl(proxySessionId: string): string {
  return new URL(`/api/proxy/${proxySessionId}/`, config.appBaseUrl).toString();
}

export function methodAllowedForProxySession(session: ProxySessionRow, method: string): boolean {
  const normalized = method.toUpperCase();
  return session.allowedMethods.includes(normalized);
}
