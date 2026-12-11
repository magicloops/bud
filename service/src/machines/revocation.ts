import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import {
  agentInvocationTable, auditEventTable, browserHandoffTable, browserResourceTable, browserSessionTable,
  browserViewerVisitTable, budMachineTable, budTable, deviceAuthFlowTable, fileSessionTable, machineTable,
  proxiedSiteTable, proxiedSiteViewerGrantTable, proxiedSiteViewerSessionTable, proxySessionTable,
  terminalPendingCloseTable, terminalSessionTable, threadTable, threadWebViewTable,
  type BudId, type MachineId,
} from "../db/schema.js";
import { InvocationRepository } from "../agent/invocation-repository.js";
import { getFileRuntimeStream } from "../files/file-runtime.js";
import { getProxyRuntimeStream } from "../proxy/proxy-runtime.js";
import { revokeSitesShares } from "../proxy/proxied-site.js";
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
 * Remove a machine from the owner's account. This is a soft delete: the row stays
 * with `deleted_at` set, so threads keep their terminal history and the records
 * that name the machine stay valid. Everything that gave access to it ends:
 *
 * - Every Bud loses its grant, with the same effects as removing each grant.
 * - What the grants did not cover: terminals still open on it, file and proxy
 *   sessions the owner opened directly, web views served from it (sites
 *   disabled, viewer sessions revoked, unused viewer grants deleted, share
 *   links and their guest sessions revoked), and its
 *   browser (profile retired, workspaces closed, threads parked on one of their
 *   handoffs canceled).
 * - Its credential: the device secret is cleared, so the daemon is refused at
 *   its next hello, and so is the secret an old enrollment flow could still
 *   return. The caller drops a live connection after commit.
 * - Its installation id is cleared, so adding the computer again makes a new
 *   machine instead of reviving this one.
 *
 * Pending terminal closes are dropped: nothing can deliver them now. Holders
 * still running on the device stay until the daemon is uninstalled or their
 * shells exit. No Bud and no thread is deleted. Returns null when the owner has
 * no such machine, including one already deleted.
 */
export async function deleteMachine(tx: Transaction, input: { owner: string; machineId: MachineId }): Promise<RevocationEffects | null> {
  const reason = "machine_deleted";
  const [machine] = await tx.select({ machineId: machineTable.machineId }).from(machineTable)
    .where(and(eq(machineTable.machineId, input.machineId), eq(machineTable.createdByUserId, input.owner),
      isNull(machineTable.deletedAt))).for("update").limit(1);
  if (!machine) {
    return null;
  }
  const effects = emptyEffects();
  const grants = await tx.select({ budId: budMachineTable.budId }).from(budMachineTable)
    .where(and(eq(budMachineTable.machineId, input.machineId), eq(budMachineTable.createdByUserId, input.owner)));
  for (const grant of grants) {
    const removed = await removeGrant(tx, { owner: input.owner, budId: grant.budId, machineId: input.machineId, reason });
    if (removed) mergeEffects(effects, removed);
  }

  // Terminals the grants did not reach (none should remain, but a holder left behind is expensive).
  const terminals = await tx.select({ sessionId: terminalSessionTable.sessionId }).from(terminalSessionTable)
    .where(and(eq(terminalSessionTable.machineId, input.machineId), isNull(terminalSessionTable.closedAt)))
    .orderBy(asc(terminalSessionTable.createdAt), asc(terminalSessionTable.sessionId));
  for (const terminal of terminals) {
    await closeTerminalRow(tx, terminal.sessionId, { reason, holderGone: true });
    effects.terminals.push({ sessionId: terminal.sessionId, machineId: input.machineId });
  }
  await tx.delete(terminalPendingCloseTable).where(eq(terminalPendingCloseTable.machineId, input.machineId));

  // File and proxy sessions the owner opened with no thread.
  const files = await tx.update(fileSessionTable)
    .set({ state: "revoked", revokedAt: sql`now()`, revokeReason: reason, updatedAt: sql`now()` })
    .where(and(eq(fileSessionTable.machineId, input.machineId), isNull(fileSessionTable.revokedAt)))
    .returning({ stream: fileSessionTable.activeStreamId });
  effects.fileStreams.push(...files.map(row => row.stream).filter((id): id is string => Boolean(id)));
  const proxies = await tx.update(proxySessionTable)
    .set({ state: "revoked", revokedAt: sql`now()`, revokeReason: reason, updatedAt: sql`now()` })
    .where(and(eq(proxySessionTable.machineId, input.machineId), isNull(proxySessionTable.revokedAt)))
    .returning({ stream: proxySessionTable.activeStreamId });
  effects.proxyStreams.push(...proxies.map(row => row.stream).filter((id): id is string => Boolean(id)));

  // Web views served from the machine.
  await tx.update(proxiedSiteTable)
    .set({ enabled: false, disabledAt: sql`now()`, disabledByUserId: input.owner, disableReason: reason, updatedAt: sql`now()` })
    .where(and(eq(proxiedSiteTable.machineId, input.machineId), eq(proxiedSiteTable.enabled, true)));
  await tx.update(proxiedSiteViewerSessionTable).set({ revokedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(proxiedSiteViewerSessionTable.machineId, input.machineId), isNull(proxiedSiteViewerSessionTable.revokedAt)));
  await tx.delete(proxiedSiteViewerGrantTable)
    .where(and(eq(proxiedSiteViewerGrantTable.machineId, input.machineId), isNull(proxiedSiteViewerGrantTable.consumedAt)));
  await tx.delete(threadWebViewTable).where(eq(threadWebViewTable.machineId, input.machineId));
  await revokeSitesShares(tx, { owner: input.owner, machineId: input.machineId, reason });

  // The browser. Threads parked on a handoff of one of its workspaces are canceled first,
  // so they do not wait for a browser that cannot come back.
  const sessions = (await tx.select({ id: browserSessionTable.id }).from(browserSessionTable)
    .where(and(eq(browserSessionTable.machineId, input.machineId), eq(browserSessionTable.createdByUserId, input.owner),
      isNull(browserSessionTable.closedAt)))).map(row => row.id);
  if (sessions.length > 0) {
    const parked = await tx.selectDistinct({ id: agentInvocationTable.id }).from(agentInvocationTable)
      .innerJoin(browserHandoffTable, and(eq(browserHandoffTable.invocationId, agentInvocationTable.id),
        eq(browserHandoffTable.createdByUserId, input.owner)))
      .where(and(inArray(browserHandoffTable.sessionId, sessions), eq(browserHandoffTable.status, "pending"),
        eq(agentInvocationTable.createdByUserId, input.owner), eq(agentInvocationTable.status, "waiting_for_user")));
    const invocations = new InvocationRepository();
    for (const row of parked) {
      await invocations.requestCancelInTransaction(tx, input.owner, row.id);
      await tx.update(agentInvocationTable).set({ outcomeCode: reason }).where(eq(agentInvocationTable.id, row.id));
      await tx.update(browserHandoffTable).set({ resolutionReason: reason })
        .where(and(eq(browserHandoffTable.invocationId, row.id), eq(browserHandoffTable.createdByUserId, input.owner)));
    }
    await tx.update(browserHandoffTable)
      .set({ status: "canceled", resolvedAt: sql`now()`, resolutionReason: reason })
      .where(and(inArray(browserHandoffTable.sessionId, sessions), eq(browserHandoffTable.status, "pending")));
    await tx.delete(browserViewerVisitTable).where(inArray(browserViewerVisitTable.sessionId, sessions));
    await tx.update(browserSessionTable)
      .set({ state: "closed", desiredState: "closed", closedAt: sql`now()`, updatedAt: sql`now()` })
      .where(inArray(browserSessionTable.id, sessions));
  }
  await tx.update(browserResourceTable)
    .set({ retiredAt: sql`now()`, desiredState: "stopped", lifecycleRequestId: null, updatedAt: sql`now()` })
    .where(and(eq(browserResourceTable.machineId, input.machineId), eq(browserResourceTable.createdByUserId, input.owner),
      isNull(browserResourceTable.retiredAt)));

  // The credential, and the secret an old enrollment flow could still hand out.
  await tx.update(deviceAuthFlowTable).set({ issuedDeviceSecret: null })
    .where(eq(deviceAuthFlowTable.machineId, input.machineId));
  await tx.update(machineTable)
    .set({ deletedAt: sql`now()`, deviceSecret: null, devicePubkey: null, installationId: null, status: "offline" })
    .where(and(eq(machineTable.machineId, input.machineId), eq(machineTable.createdByUserId, input.owner)));
  await tx.insert(auditEventTable).values({
    auditEventId: `aud_${ulid()}`,
    eventType: "machine.deleted",
    machineId: input.machineId,
    userId: input.owner,
    createdByUserId: input.owner,
    eventData: { reason, grants: grants.length, terminals: effects.terminals.length, browser_sessions: sessions.length },
  });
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
