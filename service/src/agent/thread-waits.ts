import { and, desc, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { Database } from "../db/client.js";
import {
  agentInvocationTable as inv,
  messageTable,
  threadTable,
  threadWaitTable as waits,
} from "../db/schema.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Invocation = typeof inv.$inferSelect;
export type ThreadWait = typeof waits.$inferSelect;

export const THREAD_WAIT_TOOL = "thread_wait";

/** Statuses an invocation never leaves. `needs_review` counts: nothing more runs until a person acts. */
export const FINISHED_INVOCATION_STATUSES = ["succeeded", "failed", "canceled", "expired", "needs_review"] as const;
const finished = (status: string) => (FINISHED_INVOCATION_STATUSES as readonly string[]).includes(status);

const MAX_FINAL_MESSAGE_CHARS = 20_000;
const MAX_CHAIN = 64;

/** A refusal the model can act on. Reported as a normal tool error. */
export class ThreadWaitError extends Error {
  constructor(readonly code: "thread_not_found" | "invocation_not_found" | "nothing_to_wait_for" | "self_wait" | "wait_cycle",
    message: string) { super(message); }
}

/** What a wait resolves to: the target invocation's outcome, as the waiting model sees it. */
export type ThreadWaitOutcome = {
  thread_id: string;
  /** The Bud the other thread is on, so a client can link to it. Null only when the thread row is gone. */
  bud_id: string | null;
  invocation_id: string;
  /** A finished invocation status, or `deleted` / `superseded` / `canceled` for a wait that ended another way. */
  status: string;
  final_message: string | null;
  reason: string | null;
  summary: string;
};

/**
 * The outcome of a finished target: its status and its final assistant message,
 * or the reason it did not finish normally.
 */
export async function threadWaitOutcome(tx: Transaction, target: Pick<Invocation, "id" | "threadId" | "budId" | "turnId" | "status" | "outcomeCode">,
  deleted = false): Promise<ThreadWaitOutcome> {
  if (deleted) {
    return { thread_id: target.threadId, bud_id: target.budId, invocation_id: target.id, status: "deleted", final_message: null,
      reason: "thread_deleted", summary: "The other thread was deleted before this work finished." };
  }
  const [final] = await tx.select({ content: messageTable.content }).from(messageTable)
    .where(and(eq(messageTable.threadId, target.threadId), eq(messageTable.role, "assistant"),
      sql`${messageTable.metadata}->>'turn_id' = ${target.turnId}`))
    .orderBy(desc(messageTable.createdAt), desc(messageTable.messageId)).limit(1);
  const text = final?.content ?? null;
  const summary = target.status === "succeeded" ? "The other thread finished this work."
    : target.status === "needs_review" ? "The other thread stopped and needs its owner to review it. It will not continue on its own."
    : target.status === "canceled" ? "The other thread's work was stopped before it finished."
    : target.status === "expired" ? "The other thread's work expired before it started."
    : "The other thread's work failed.";
  return { thread_id: target.threadId, bud_id: target.budId, invocation_id: target.id, status: target.status,
    final_message: text && text.length > MAX_FINAL_MESSAGE_CHARS
      ? `${text.slice(0, MAX_FINAL_MESSAGE_CHARS)}\n[truncated: ${text.length - MAX_FINAL_MESSAGE_CHARS} more characters in the other thread]` : text,
    reason: target.status === "succeeded" ? null : target.outcomeCode ?? target.status, summary };
}

/** Serializes every wait registration of one owner. Take it before any invocation row lock. */
export async function lockThreadWaitOwner(tx: Transaction, owner: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"thread-wait:" + owner}, 0))`);
}

/**
 * Register a wait for one invocation on another thread, or return its outcome
 * at once when it has already finished.
 *
 * Runs in the transaction that parks the waiting invocation.
 *
 * - Every registration first takes a transaction-scoped advisory lock keyed by
 *   the owner. All threads in a chain of waits share an owner, so this one lock
 *   serializes every pair of registrations that could close a cycle: the second
 *   sees the first's edge. Lock order is always owner lock, the caller's own
 *   lease row, then the target row.
 * - The target is fixed here. With no invocation named it is the latest one
 *   the waiting thread admitted on the target thread; a later turn there does
 *   not move the wait.
 * - A completion cannot be lost. The wait is a row, and the waiting invocation
 *   becomes runnable whenever its target is finished (`claim` reads that from
 *   the two rows), so it does not matter which of the two commits first.
 */
export async function registerThreadWait(tx: Transaction, input: {
  owner: string; waiting: Pick<Invocation, "id" | "threadId" | "tenantId">; callId: string; toolClientId: string;
  targetThreadId: string; targetInvocationId?: string | null;
}): Promise<{ kind: "settled"; outcome: ThreadWaitOutcome } | { kind: "waiting"; wait: ThreadWait }> {
  // Re-entrant: `parkThreadWait` already took it, before locking its lease row.
  await lockThreadWaitOwner(tx, input.owner);

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.targetThreadId)) {
    throw new ThreadWaitError("thread_not_found", "No such thread.");
  }
  if (input.targetThreadId === input.waiting.threadId) {
    throw new ThreadWaitError("self_wait", "A thread cannot wait on itself.");
  }
  const [thread] = await tx.select({ threadId: threadTable.threadId, deletedAt: threadTable.deletedAt }).from(threadTable)
    .where(and(eq(threadTable.threadId, input.targetThreadId), eq(threadTable.createdByUserId, input.owner))).limit(1);
  if (!thread) throw new ThreadWaitError("thread_not_found", "No such thread.");

  const located = input.targetInvocationId
    ? await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.id, input.targetInvocationId),
        eq(inv.threadId, thread.threadId), eq(inv.createdByUserId, input.owner))).limit(1)
    : await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.threadId, thread.threadId),
        eq(inv.sourceThreadId, input.waiting.threadId), eq(inv.createdByUserId, input.owner)))
        .orderBy(desc(inv.createdAt), desc(inv.id)).limit(1);
  if (!located[0]) {
    throw input.targetInvocationId
      ? new ThreadWaitError("invocation_not_found", "No such invocation on that thread.")
      : new ThreadWaitError("nothing_to_wait_for",
        "This thread has not sent that thread any work. Use thread_start or thread_send first, or name an invocation.");
  }
  const [target] = await tx.select().from(inv).where(eq(inv.id, located[0].id)).for("update").limit(1);
  if (!target) throw new ThreadWaitError("invocation_not_found", "No such invocation on that thread.");

  if (thread.deletedAt || finished(target.status)) {
    return { kind: "settled", outcome: await threadWaitOutcome(tx, target, Boolean(thread.deletedAt) && !finished(target.status)) };
  }

  const cycle = await findWaitCycle(tx, input.owner, input.waiting, target);
  if (cycle) {
    throw new ThreadWaitError("wait_cycle",
      `Waiting here would never end: ${cycle.join(" is waiting on ")} is waiting on this thread. Do not wait; continue, or finish this turn first.`);
  }

  const [wait] = await tx.insert(waits).values({ id: ulid(), waitingInvocationId: input.waiting.id,
    waitingThreadId: input.waiting.threadId, callId: input.callId, targetInvocationId: target.id,
    targetThreadId: target.threadId, toolClientId: input.toolClientId, createdByUserId: input.owner,
    tenantId: input.waiting.tenantId }).returning();
  return { kind: "waiting", wait };
}

/**
 * Follow what the target is blocked on. An invocation is blocked by the
 * invocation it waits for, and a queued one is also blocked by whatever holds
 * its thread. If the chain reaches the caller's thread, parking the caller
 * would deadlock. Returns the threads on the cycle, or null.
 *
 * Only correct under the owner lock taken by `registerThreadWait`.
 */
async function findWaitCycle(tx: Transaction, owner: string, waiting: Pick<Invocation, "id" | "threadId">,
  target: Pick<Invocation, "id" | "threadId" | "reservesThread">): Promise<string[] | null> {
  const path: string[] = [];
  const seen = new Set<string>();
  let frontier: Array<Pick<Invocation, "id" | "threadId" | "reservesThread">> = [target];
  while (frontier.length && seen.size < MAX_CHAIN) {
    const next: typeof frontier = [];
    for (const node of frontier) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      path.push(`thread ${node.threadId}`);
      if (node.threadId === waiting.threadId) return path;
      const blockers = await tx.select({ id: inv.id, threadId: inv.threadId, reservesThread: inv.reservesThread, status: inv.status })
        .from(inv).where(and(eq(inv.createdByUserId, owner), sql`(
          ${inv.id} in (select w.target_invocation_id from thread_wait w
            where w.waiting_invocation_id = ${node.id} and w.status = 'waiting')
          or (${!node.reservesThread} and ${inv.threadId} = ${node.threadId}::uuid and ${inv.reservesThread} and ${inv.id} <> ${node.id})
        )`));
      for (const blocker of blockers) if (!finished(blocker.status)) next.push(blocker);
    }
    frontier = next;
  }
  return null;
}

/** A follow-up from the user ends the waiting thread's wait. The target keeps running. */
export async function supersedeThreadWaits(tx: Transaction, owner: string, waitingThreadId: string) {
  await tx.update(waits).set({ status: "superseded", resolvedAt: sql`clock_timestamp()` })
    .where(and(eq(waits.waitingThreadId, waitingThreadId), eq(waits.createdByUserId, owner), eq(waits.status, "waiting")));
}

/** Stop on the waiting turn removes its wait. */
export async function cancelThreadWaits(tx: Transaction, owner: string, waitingInvocationId: string) {
  await tx.update(waits).set({ status: "canceled", resolvedAt: sql`clock_timestamp()` })
    .where(and(eq(waits.waitingInvocationId, waitingInvocationId), eq(waits.createdByUserId, owner), eq(waits.status, "waiting")));
}

/**
 * The result a resumed turn records for its `thread_wait` call. Returns null
 * while the wait is still open.
 */
export async function settleThreadWait(tx: Transaction, owner: string, waitingInvocationId: string, waitId: string):
  Promise<{ wait: ThreadWait; outcome: ThreadWaitOutcome } | null> {
  const [wait] = await tx.select().from(waits).where(and(eq(waits.id, waitId),
    eq(waits.waitingInvocationId, waitingInvocationId), eq(waits.createdByUserId, owner))).for("update").limit(1);
  if (!wait) return null;
  const [targetThread] = await tx.select({ budId: threadTable.budId }).from(threadTable)
    .where(and(eq(threadTable.threadId, wait.targetThreadId), eq(threadTable.createdByUserId, owner))).limit(1);
  const base = { thread_id: wait.targetThreadId, bud_id: targetThread?.budId ?? null,
    invocation_id: wait.targetInvocationId, final_message: null };
  if (wait.status === "superseded") {
    return { wait, outcome: { ...base, status: "superseded", reason: "user_message",
      summary: "The user sent a new message, so this wait ended. The other thread keeps running; wait again later if its result is still needed." } };
  }
  if (wait.status === "canceled") {
    return { wait, outcome: { ...base, status: "canceled", reason: "wait_canceled", summary: "This wait was stopped." } };
  }
  const [row] = await tx.select({ target: inv, deletedAt: threadTable.deletedAt }).from(inv)
    .innerJoin(threadTable, eq(threadTable.threadId, inv.threadId))
    .where(and(eq(inv.id, wait.targetInvocationId), eq(inv.createdByUserId, owner))).limit(1);
  let outcome: ThreadWaitOutcome;
  if (!row) outcome = { ...base, status: "deleted", reason: "thread_deleted", summary: "The other thread was deleted before this work finished." };
  else if (finished(row.target.status)) outcome = await threadWaitOutcome(tx, row.target);
  else if (row.deletedAt) outcome = await threadWaitOutcome(tx, row.target, true);
  else return null;
  if (wait.status === "waiting") {
    await tx.update(waits).set({ status: "resolved", resolvedAt: sql`clock_timestamp()` }).where(eq(waits.id, wait.id));
  }
  return { wait, outcome };
}

/**
 * SQL for `claim`: a parked `thread_wait` is ready when the wait was ended
 * (superseded) or its target can no longer change. Correlated to the outer
 * `agent_invocation` row.
 */
export const threadWaitReadySql = sql`exists (
  select 1 from agent_invocation_action a join thread_wait w on w.id = a.evidence->>'thread_wait_id'
  where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user' and a.kind = ${THREAD_WAIT_TOOL}
    and w.waiting_invocation_id = agent_invocation.id and w.created_by_user_id = agent_invocation.created_by_user_id
    and (w.status <> 'waiting' or not exists (
      select 1 from agent_invocation target join thread target_thread on target_thread.thread_id = target.thread_id
      where target.id = w.target_invocation_id and target_thread.deleted_at is null
        and target.status not in ('succeeded','failed','canceled','expired','needs_review')
    ))
)`;
