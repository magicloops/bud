import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { asMachineId, budMachineTable, machineTable, terminalSessionTable, threadTable } from "../db/schema.js";
import { isMachineOnline } from "../ws/gateway.js";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";
import { getAuthorizedMachine, requireViewer } from "../auth/session.js";
import { deleteMachine, resetRevokedStreams } from "../machines/revocation.js";
import { disconnectMachine } from "../transport/disconnect-machine.js";
import { invocationTimingTransaction } from "../agent/invocation-timing.js";

type MachineRow = typeof machineTable.$inferSelect;

function normalizeCapabilities(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (Array.isArray(raw)) {
    return { legacy: raw };
  }
  return {};
}

/** A claimed daemon install. Never includes the device secret or public key. */
export function serializeMachine(machine: MachineRow) {
  return {
    machine_id: machine.machineId,
    name: machine.name,
    os: machine.os,
    arch: machine.arch,
    version: machine.version,
    tags: machine.tags ?? [],
    capabilities: normalizeCapabilities(machine.capabilities),
    status: machine.status,
    last_seen_at: machine.lastSeenAt,
    created_at: machine.createdAt,
  };
}

/**
 * The owner's machine inventory. A machine belongs to the account, not to a
 * Bud: `bud_ids` lists the Buds that have been granted it and may be empty.
 */
export async function registerMachineRoutes(
  server: FastifyInstance,
  terminalSessionManager: TerminalSessionManager,
): Promise<void> {
  server.get("/api/machines", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const machines = await db
      .select()
      .from(machineTable)
      .where(and(eq(machineTable.createdByUserId, viewer.userId), isNull(machineTable.deletedAt)))
      .orderBy(asc(machineTable.createdAt), asc(machineTable.machineId));
    const grants = await db
      .select({ machineId: budMachineTable.machineId, budId: budMachineTable.budId })
      .from(budMachineTable)
      .where(eq(budMachineTable.createdByUserId, viewer.userId))
      .orderBy(asc(budMachineTable.createdAt), asc(budMachineTable.budId));

    return machines.map((machine) => ({
      ...serializeMachine(machine),
      bud_ids: grants.filter((grant) => grant.machineId === machine.machineId).map((grant) => grant.budId),
    }));
  });

  // GET /api/machines/:machineId/sessions - Open terminals on the machine, with their threads
  server.get("/api/machines/:machineId/sessions", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const machineId = asMachineId((request.params as { machineId: string }).machineId);
    if (!(await getAuthorizedMachine(viewer, machineId))) {
      return reply.status(404).send({ error: "machine_not_found" });
    }

    const sessions = await db
      .select({
        session_id: terminalSessionTable.sessionId,
        handle: terminalSessionTable.handle,
        label: terminalSessionTable.label,
        is_default: terminalSessionTable.isDefault,
        state: terminalSessionTable.state,
        thread_id: terminalSessionTable.threadId,
        bud_id: threadTable.budId,
        thread_title: threadTable.title,
        thread_deleted_at: threadTable.deletedAt,
        created_at: terminalSessionTable.createdAt,
        started_at: terminalSessionTable.startedAt,
        last_activity_at: terminalSessionTable.lastActivityAt,
        output_bytes: terminalSessionTable.outputLogBytes,
        total_output_bytes: terminalSessionTable.totalOutputBytes,
      })
      .from(terminalSessionTable)
      .leftJoin(threadTable, eq(terminalSessionTable.threadId, threadTable.threadId))
      .where(
        and(
          eq(terminalSessionTable.machineId, machineId),
          eq(terminalSessionTable.createdByUserId, viewer.userId),
          isNull(terminalSessionTable.closedAt),
        ),
      )
      .orderBy(desc(terminalSessionTable.lastActivityAt));

    return {
      sessions: sessions.map((s) => ({
        session_id: s.session_id,
        // A thread can hold several terminals; the handle tells them apart.
        handle: s.handle,
        label: s.label,
        is_default: s.is_default,
        state: s.state,
        thread_id: s.thread_id,
        // The thread's Bud, so a client can link to the conversation.
        bud_id: s.bud_id,
        thread_title: s.thread_title,
        thread_deleted: s.thread_deleted_at !== null,
        created_at: s.created_at?.toISOString() ?? null,
        started_at: s.started_at?.toISOString() ?? null,
        last_activity_at: s.last_activity_at?.toISOString() ?? null,
        output_bytes: s.output_bytes ?? 0,
        total_output_bytes: s.total_output_bytes ?? 0,
      })),
      machine_online: isMachineOnline(machineId),
    };
  });

  // DELETE /api/machines/:machineId/sessions/:sessionId - Close a terminal
  server.delete("/api/machines/:machineId/sessions/:sessionId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = request.params as { machineId: string; sessionId: string };
    const machineId = asMachineId(params.machineId);
    if (!(await getAuthorizedMachine(viewer, machineId))) {
      return reply.status(404).send({ error: "machine_not_found" });
    }

    // The terminal must be on this machine and the viewer's own.
    const session = await terminalSessionManager.getSession(params.sessionId);
    if (!session || session.machineId !== machineId || session.createdByUserId !== viewer.userId) {
      return reply.status(404).send({ error: "session_not_found" });
    }
    if (session.state === "closed") {
      return reply.status(409).send({ error: "session_already_closed" });
    }

    const machineOnline = isMachineOnline(machineId);
    await terminalSessionManager.closeSession(params.sessionId, "user_requested");

    return {
      ok: true,
      session_id: params.sessionId,
      closed_on_machine: machineOnline,
    };
  });

  // DELETE /api/machines/:machineId - Remove a machine from the account
  server.delete("/api/machines/:machineId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }
    const machineId = asMachineId((request.params as { machineId: string }).machineId);
    if (!(await getAuthorizedMachine(viewer, machineId))) {
      return reply.status(404).send({ error: "machine_not_found" });
    }
    // A soft delete: every Bud loses its grant, with the effects of removing each
    // one, and the machine stops authenticating. No Bud and no conversation is
    // deleted, and threads keep their terminal history. The timing transaction
    // publishes the turns it cancels (threads parked on the machine's browser).
    const effects = await invocationTimingTransaction(db, (tx) => deleteMachine(tx, { owner: viewer.userId, machineId }));
    if (!effects) {
      return reply.status(404).send({ error: "machine_not_found" });
    }
    // The row no longer authenticates; a connection opened before the delete is dropped too.
    disconnectMachine(machineId, "machine_deleted");
    resetRevokedStreams(effects, "machine_deleted");
    // The machine can no longer authenticate, so its terminals cannot be closed
    // on it (their pending closes were dropped); drop the service's state for them.
    await terminalSessionManager.afterSessionsClosed(effects.terminals, "machine_deleted");
    return { ok: true, machine_id: machineId };
  });
}
