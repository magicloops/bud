import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import {
  auditEventTable, browserSessionTable, browserViewerVisitTable, budMachineTable, budTable, fileSessionTable,
  machineTable, proxySessionTable, terminalSessionTable, threadTable, threadWebViewTable,
  type BudId, type MachineId,
} from "../db/schema.js";
import { getFileRuntimeStream } from "../files/file-runtime.js";
import { getProxyRuntimeStream } from "../proxy/proxy-runtime.js";
import { closeTerminalRow } from "../runtime/terminal/session-store.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** What a revocation closed, for the caller to finish outside the transaction. */
export type RevocationEffects = {
  terminals: Array<{ sessionId: string; machineId: MachineId }>;
  fileStreams: string[];
  proxyStreams: string[];
  /** Machines whose browser lost a workspace; their state streams need a nudge. */
  browserMachines: MachineId[];
  threads: string[];
};

export const emptyEffects = (): RevocationEffects => ({ terminals: [], fileStreams: [], proxyStreams: [], browserMachines: [], threads: [] });

/**
 * End everything one Bud's threads hold on one machine. Called inside the
 * transaction that removes the grant (or deletes the Bud or the machine), so
 * access and the things that depended on it go together.
 *
 * Owning the machine is not what gave these resources their access; the grant
 * was. So this does not touch what the owner opened on the machine directly
 * (no thread), nor anything another Bud's threads hold there.
 *
 * - Terminals: closed, each with a pending close for its holder.
 * - File and proxy sessions created through the Bud's threads: revoked with
 *   `grant_removed`. Their attached streams are reset after commit.
 * - Web views the Bud's threads attached for sites on the machine: detached.
 * - Browser workspaces of the Bud's threads on the machine: marked to close
 *   (the browser cleanup loop closes them on the machine) and their mobile
 *   viewer visits deleted.
 *
 * Nothing here is revived if the grant is added back.
 */
export async function revokeBudMachineAccess(tx: Transaction, input: {
  owner: string; budId: BudId; machineId: MachineId; reason: string;
}): Promise<RevocationEffects> {
  const effects = emptyEffects();
  const threads = (await tx.select({ threadId: threadTable.threadId }).from(threadTable)
    .where(and(eq(threadTable.budId, input.budId), eq(threadTable.createdByUserId, input.owner)))).map(row => row.threadId);
  if (threads.length === 0) {
    return effects;
  }
  effects.threads = threads;

  const terminals = await tx.select({ sessionId: terminalSessionTable.sessionId }).from(terminalSessionTable)
    .where(and(inArray(terminalSessionTable.threadId, threads), eq(terminalSessionTable.machineId, input.machineId),
      isNull(terminalSessionTable.closedAt)))
    .orderBy(asc(terminalSessionTable.createdAt), asc(terminalSessionTable.sessionId));
  for (const terminal of terminals) {
    await closeTerminalRow(tx, terminal.sessionId, { reason: input.reason });
    effects.terminals.push({ sessionId: terminal.sessionId, machineId: input.machineId });
  }

  const files = await tx.update(fileSessionTable)
    .set({ state: "revoked", revokedAt: sql`now()`, revokeReason: input.reason, updatedAt: sql`now()` })
    .where(and(inArray(fileSessionTable.threadId, threads), eq(fileSessionTable.machineId, input.machineId),
      isNull(fileSessionTable.revokedAt)))
    .returning({ id: fileSessionTable.fileSessionId, stream: fileSessionTable.activeStreamId });
  effects.fileStreams = files.map(row => row.stream).filter((id): id is string => Boolean(id));

  const proxies = await tx.update(proxySessionTable)
    .set({ state: "revoked", revokedAt: sql`now()`, revokeReason: input.reason, updatedAt: sql`now()` })
    .where(and(inArray(proxySessionTable.threadId, threads), eq(proxySessionTable.machineId, input.machineId),
      isNull(proxySessionTable.revokedAt)))
    .returning({ id: proxySessionTable.proxySessionId, stream: proxySessionTable.activeStreamId });
  effects.proxyStreams = proxies.map(row => row.stream).filter((id): id is string => Boolean(id));

  await tx.delete(threadWebViewTable)
    .where(and(inArray(threadWebViewTable.threadId, threads), eq(threadWebViewTable.machineId, input.machineId)));

  const browsers = await tx.update(browserSessionTable)
    .set({ desiredState: "closed", updatedAt: sql`now()` })
    .where(and(inArray(browserSessionTable.threadId, threads), eq(browserSessionTable.machineId, input.machineId),
      isNull(browserSessionTable.closedAt)))
    .returning({ id: browserSessionTable.id });
  if (browsers.length > 0) {
    await tx.delete(browserViewerVisitTable).where(inArray(browserViewerVisitTable.sessionId, browsers.map(row => row.id)));
    effects.browserMachines.push(input.machineId);
  }

  if (terminals.length + files.length + proxies.length + browsers.length > 0) {
    await tx.insert(auditEventTable).values({
      auditEventId: `aud_${ulid()}`,
      eventType: "machine.grant_revoked",
      machineId: input.machineId,
      userId: input.owner,
      createdByUserId: input.owner,
      eventData: { bud_id: input.budId, reason: input.reason, terminals: terminals.length,
        file_sessions: files.length, proxy_sessions: proxies.length, browser_sessions: browsers.length },
    });
  }
  return effects;
}

export function mergeEffects(into: RevocationEffects, more: RevocationEffects): RevocationEffects {
  into.terminals.push(...more.terminals);
  into.fileStreams.push(...more.fileStreams);
  into.proxyStreams.push(...more.proxyStreams);
  into.browserMachines.push(...more.browserMachines);
  into.threads.push(...more.threads);
  return into;
}

/**
 * Remove one grant. If it was the Bud's default, the oldest remaining grant
 * becomes the default; a Bud may also be left with no machine.
 * Returns null when there was no such grant for this owner.
 */
export async function removeGrant(tx: Transaction, input: {
  owner: string; budId: BudId; machineId: MachineId; reason?: string;
}): Promise<RevocationEffects | null> {
  // Lock the Bud so two grant changes on it cannot interleave.
  const [bud] = await tx.select({ budId: budTable.budId }).from(budTable)
    .where(and(eq(budTable.budId, input.budId), eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt)))
    .for("update").limit(1);
  if (!bud) {
    return null;
  }
  const [removed] = await tx.delete(budMachineTable)
    .where(and(eq(budMachineTable.budId, input.budId), eq(budMachineTable.machineId, input.machineId),
      eq(budMachineTable.createdByUserId, input.owner)))
    .returning({ isDefault: budMachineTable.isDefault });
  if (!removed) {
    return null;
  }
  if (removed.isDefault) {
    const [next] = await tx.select({ machineId: budMachineTable.machineId }).from(budMachineTable)
      .where(eq(budMachineTable.budId, input.budId))
      .orderBy(asc(budMachineTable.createdAt), asc(budMachineTable.machineId)).limit(1);
    if (next) {
      await tx.update(budMachineTable).set({ isDefault: true })
        .where(and(eq(budMachineTable.budId, input.budId), eq(budMachineTable.machineId, next.machineId)));
    }
  }
  return revokeBudMachineAccess(tx, { ...input, reason: input.reason ?? "grant_removed" });
}

/**
 * Delete a Bud and its threads. Both are soft deletes (`deleted_at`), as a
 * thread's always was: invocations, browser workspaces and review records
 * reference threads without cascading. Every machine the Bud could use is
 * revoked first and its grants removed, so nothing it held on a machine
 * survives it. Returns null when the owner has no such Bud.
 */
export async function deleteBud(tx: Transaction, input: { owner: string; budId: BudId }): Promise<RevocationEffects | null> {
  const [bud] = await tx.select({ budId: budTable.budId }).from(budTable)
    .where(and(eq(budTable.budId, input.budId), eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt)))
    .for("update").limit(1);
  if (!bud) {
    return null;
  }
  const effects = emptyEffects();
  // Terminals can outlive a grant only through a bug, but a holder left behind
  // is expensive, so revoke by where the Bud's terminals actually are as well.
  const granted = await tx.select({ machineId: budMachineTable.machineId }).from(budMachineTable)
    .where(eq(budMachineTable.budId, input.budId));
  const used = await tx.selectDistinct({ machineId: terminalSessionTable.machineId }).from(terminalSessionTable)
    .innerJoin(threadTable, eq(threadTable.threadId, terminalSessionTable.threadId))
    .where(and(eq(threadTable.budId, input.budId), isNull(terminalSessionTable.closedAt)));
  for (const machineId of new Set([...granted, ...used].map(row => row.machineId))) {
    mergeEffects(effects, await revokeBudMachineAccess(tx, { owner: input.owner, budId: input.budId, machineId, reason: "bud_deleted" }));
  }
  await tx.delete(budMachineTable).where(eq(budMachineTable.budId, input.budId));
  await tx.update(threadTable).set({ deletedAt: sql`now()` })
    .where(and(eq(threadTable.budId, input.budId), eq(threadTable.createdByUserId, input.owner), isNull(threadTable.deletedAt)));
  await tx.update(budTable).set({ deletedAt: sql`now()` })
    .where(and(eq(budTable.budId, input.budId), eq(budTable.createdByUserId, input.owner)));
  return effects;
}

/**
 * Delete a machine from the owner's account. Every Bud loses its grant to it,
 * with the same effects as removing each grant. No Bud and no thread is
 * deleted. Returns null when the owner has no such machine.
 *
 * The machine row's pending closes go with it: a deleted machine can no longer
 * authenticate, so nothing could deliver them. Holders still running on that
 * device stay until the daemon is uninstalled or their shells exit.
 */
export async function deleteMachine(tx: Transaction, input: { owner: string; machineId: MachineId }): Promise<RevocationEffects | null> {
  const [machine] = await tx.select({ machineId: machineTable.machineId }).from(machineTable)
    .where(and(eq(machineTable.machineId, input.machineId), eq(machineTable.createdByUserId, input.owner))).for("update").limit(1);
  if (!machine) {
    return null;
  }
  const effects = emptyEffects();
  const grants = await tx.select({ budId: budMachineTable.budId }).from(budMachineTable)
    .where(and(eq(budMachineTable.machineId, input.machineId), eq(budMachineTable.createdByUserId, input.owner)));
  for (const grant of grants) {
    const removed = await removeGrant(tx, { owner: input.owner, budId: grant.budId, machineId: input.machineId, reason: "machine_deleted" });
    if (removed) mergeEffects(effects, removed);
  }
  await tx.delete(machineTable).where(and(eq(machineTable.machineId, input.machineId), eq(machineTable.createdByUserId, input.owner)));
  return effects;
}

/**
 * The part of a revocation that is not database state: reset streams that are
 * still attached, so a viewer sees an explicit error instead of a stream left
 * to drain. Terminals are finished by the terminal session manager
 * (`afterSessionsClosed`), which the caller invokes with `effects.terminals`.
 */
export function resetRevokedStreams(effects: RevocationEffects, reason = "grant_removed"): void {
  const error = { code: "GRANT_REMOVED", message: "This Bud no longer has access to the machine", retryable: false };
  for (const streamId of effects.fileStreams) {
    getFileRuntimeStream(streamId)?.handleReset({ reason, error });
  }
  for (const streamId of effects.proxyStreams) {
    getProxyRuntimeStream(streamId)?.handleReset({ reason, error });
  }
}

/** Run a revocation in its own transaction. */
export async function withRevocation<T>(operation: (tx: Transaction) => Promise<T>, database: Database = db): Promise<T> {
  return database.transaction(operation);
}
