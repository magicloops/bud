import { and, asc, eq, sql } from "drizzle-orm";
import { db, type Database } from "../../db/client.js";
import { terminalPendingCloseTable as pending, type MachineId } from "../../db/schema.js";

type Writer = Pick<Database, "insert">;
export type PendingClose = typeof pending.$inferSelect;

/**
 * A closed terminal row says the service has withdrawn access. It says nothing
 * about the holder process on the machine, which keeps running until the daemon
 * kills it. These rows are that outstanding work.
 *
 * - Written in the same transaction that marks the terminal closed, so there
 *   is no moment when access is gone and the close is not recorded.
 * - Sent when the machine is connected and again on each reconnect.
 * - Removed only when the daemon reports the holder verified gone. A plain
 *   `closed` status, or a session missing from a reconnect report, proves
 *   nothing and removes nothing.
 * - Keyed by machine and session id alone, so a row outlives the terminal row,
 *   the thread and the Bud.
 */
export async function recordPendingClose(tx: Writer, machineId: MachineId, sessionId: string, reason: string | null) {
  await tx.insert(pending).values({ machineId, sessionId, reason }).onConflictDoNothing();
}

export async function listPendingCloses(machineId: MachineId, database: Pick<Database, "select"> = db): Promise<PendingClose[]> {
  return database.select().from(pending).where(eq(pending.machineId, machineId))
    .orderBy(asc(pending.createdAt), asc(pending.sessionId));
}

export async function hasPendingClose(machineId: MachineId, sessionId: string, database: Pick<Database, "select"> = db) {
  const [row] = await database.select({ sessionId: pending.sessionId }).from(pending)
    .where(and(eq(pending.machineId, machineId), eq(pending.sessionId, sessionId))).limit(1);
  return Boolean(row);
}

/** The daemon confirmed the holder is gone. Returns whether a row was waiting on it. */
export async function confirmPendingClose(machineId: MachineId, sessionId: string, database: Pick<Database, "delete"> = db) {
  const removed = await database.delete(pending)
    .where(and(eq(pending.machineId, machineId), eq(pending.sessionId, sessionId)))
    .returning({ sessionId: pending.sessionId });
  return removed.length > 0;
}

/** A close was sent, or the daemon said it could not confirm one. The row stays. */
export async function notePendingCloseAttempt(machineId: MachineId, sessionId: string, error: string | null = null,
  database: Pick<Database, "update"> = db) {
  await database.update(pending).set({
    attempts: error === null ? sql`${pending.attempts} + 1` : pending.attempts,
    lastSentAt: error === null ? sql`now()` : pending.lastSentAt,
    lastError: error,
  }).where(and(eq(pending.machineId, machineId), eq(pending.sessionId, sessionId)));
}
