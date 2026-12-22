import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { config } from "../config.js";
import type { Database } from "../db/client.js";
import {
  agentInvocationTable as inv,
  budTable,
  messageTable,
  threadTable,
  threadWaitTable as waits,
  threadWaitTargetTable as targets,
} from "../db/schema.js";
import { resolveEffectiveModelSelection } from "../llm/index.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Invocation = typeof inv.$inferSelect;
export type ThreadWait = typeof waits.$inferSelect;
export type ThreadWaitUntil = "all" | "first";

export const THREAD_WAIT_TOOL = "thread_wait";
/** The most threads one wait can name: the live started-thread cap. */
export const MAX_THREAD_WAIT_TARGETS = 8;
/** Metadata `kind` of the message a delivery admits into the waiting thread. */
export const THREAD_WAIT_DELIVERY_KIND = "thread_wait_delivery";

/** Statuses an invocation never leaves. `needs_review` counts: nothing more runs until a person acts. */
export const FINISHED_INVOCATION_STATUSES = ["succeeded", "failed", "canceled", "expired", "needs_review"] as const;
const finished = (status: string) => (FINISHED_INVOCATION_STATUSES as readonly string[]).includes(status);

const MAX_FINAL_MESSAGE_CHARS = 20_000;
/** All final messages of one delivery together, well inside the admission limit. */
const MAX_DELIVERY_FINAL_CHARS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A refusal the model can act on. Reported as a normal tool error. */
export class ThreadWaitError extends Error {
  constructor(readonly code: "thread_not_found" | "invocation_not_found" | "nothing_to_wait_for" | "self_wait" | "invalid_arguments",
    message: string) { super(message); }
}

/** One target's outcome, as the waiting model sees it. */
export type ThreadWaitOutcome = {
  thread_id: string;
  /** The Bud the other thread is on, so a client can link to it. Null only when the thread row is gone. */
  bud_id: string | null;
  title: string | null;
  invocation_id: string;
  /** A finished invocation status, `deleted`, or `running` for a target still at work (`first` only). */
  status: string;
  final_message: string | null;
  reason: string | null;
  summary: string;
};

type TargetRow = {
  position: number; targetInvocationId: string; targetThreadId: string;
  invocation: Pick<Invocation, "id" | "threadId" | "budId" | "turnId" | "status" | "outcomeCode"> | null;
  deletedAt: Date | null; title: string | null; budId: string | null; budName: string | null;
};
const targetDone = (row: TargetRow) => !row.invocation || Boolean(row.deletedAt) || finished(row.invocation.status);

/** The outcome of one target: its status and final assistant message, or why it did not finish normally. */
async function targetOutcome(tx: Transaction, row: TargetRow, maxChars = MAX_FINAL_MESSAGE_CHARS): Promise<ThreadWaitOutcome> {
  const base = { thread_id: row.targetThreadId, bud_id: row.budId, title: row.title, invocation_id: row.targetInvocationId };
  if (!row.invocation || (row.deletedAt && !finished(row.invocation.status))) {
    return { ...base, status: "deleted", final_message: null, reason: "thread_deleted",
      summary: "The other thread was deleted before this work finished." };
  }
  const target = row.invocation;
  if (!finished(target.status)) {
    return { ...base, status: "running", final_message: null, reason: null, summary: "Still working." };
  }
  const [final] = await tx.select({ content: messageTable.content }).from(messageTable)
    .where(and(eq(messageTable.threadId, target.threadId), eq(messageTable.role, "assistant"),
      sql`${messageTable.metadata}->>'turn_id' = ${target.turnId}`))
    .orderBy(desc(messageTable.createdAt), desc(messageTable.messageId)).limit(1);
  const text = final?.content ?? null;
  const summary = target.status === "succeeded" ? "The other thread finished this work."
    : target.status === "needs_review" ? "The other thread stopped and needs its owner to review it. It will not continue on its own."
    // A thread that did not finish keeps its history and terminal: retrying there is usually better than starting another.
    : target.status === "canceled" ? "The other thread's work was stopped before it finished. To try again in the same thread, use bud thread send and then bud thread wait."
    : target.status === "expired" ? "The other thread's work expired before it started. To try again in the same thread, use bud thread send and then bud thread wait."
    : "The other thread's work failed. To try again in the same thread, use bud thread send and then bud thread wait.";
  return { ...base, status: target.status,
    final_message: text && text.length > maxChars
      ? `${text.slice(0, maxChars)}\n[truncated: ${text.length - maxChars} more characters in the other thread]` : text,
    reason: target.status === "succeeded" ? null : target.outcomeCode ?? target.status, summary };
}

/** Each target of a wait with its invocation, thread and Bud, in the order the model named them. */
async function loadTargets(tx: Transaction, owner: string, waitId: string): Promise<TargetRow[]> {
  const rows = await tx.select({ target: targets, invocation: inv, deletedAt: threadTable.deletedAt, title: threadTable.title,
    budId: threadTable.budId, budName: budTable.name }).from(targets)
    .leftJoin(inv, and(eq(inv.id, targets.targetInvocationId), eq(inv.createdByUserId, owner)))
    .leftJoin(threadTable, and(eq(threadTable.threadId, targets.targetThreadId), eq(threadTable.createdByUserId, owner)))
    .leftJoin(budTable, and(eq(budTable.budId, threadTable.budId), eq(budTable.createdByUserId, owner)))
    .where(and(eq(targets.waitId, waitId), eq(targets.createdByUserId, owner))).orderBy(asc(targets.position));
  return rows.map(row => ({ position: row.target.position, targetInvocationId: row.target.targetInvocationId,
    targetThreadId: row.target.targetThreadId, invocation: row.invocation, deletedAt: row.deletedAt,
    title: row.title, budId: row.budId, budName: row.budName }));
}

/** Serializes the wait registrations of one owner. Take it before any invocation row lock. */
export async function lockThreadWaitOwner(tx: Transaction, owner: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"thread-wait:" + owner}, 0))`);
}

export type ThreadWaitRegistration =
  | { kind: "settled"; until: ThreadWaitUntil; outcomes: ThreadWaitOutcome[] }
  | { kind: "waiting"; until: ThreadWaitUntil; wait: ThreadWait; outcomes: ThreadWaitOutcome[];
      /** True when this thread was already waiting for exactly these threads: the existing wait is returned. */
      duplicate?: boolean };

/**
 * Register a delegated wait for invocations on other threads, or return their
 * outcomes at once when the condition already holds (every target finished,
 * or one for `first`).
 *
 * Registration and a target's completion cannot miss each other: this locks
 * every target row (share, in id order) before reading its status and
 * inserting the wait, and completion locks the target row before reading the
 * waits that name it. Either this sees the finished target or the completion
 * sees the committed wait.
 *
 * Registrations of one owner are serialized by an advisory lock, so two turns
 * that each wait on the other cannot deadlock on each other's rows.
 */
export async function registerThreadWait(tx: Transaction, input: {
  owner: string; waiting: Pick<Invocation, "id" | "threadId" | "tenantId">; callId: string; toolClientId: string;
  targets: Array<{ threadId: string; invocationId?: string | null }>; until: ThreadWaitUntil;
}): Promise<ThreadWaitRegistration> {
  const [existing] = await tx.select().from(waits).where(and(eq(waits.waitingInvocationId, input.waiting.id),
    eq(waits.callId, input.callId), eq(waits.createdByUserId, input.owner))).limit(1);
  if (existing) {
    const rows = await loadTargets(tx, input.owner, existing.id);
    return { kind: "waiting", until: existing.until, wait: existing,
      outcomes: await Promise.all(rows.map(row => targetOutcome(tx, row))) };
  }
  if (!input.targets.length) throw new ThreadWaitError("invalid_arguments", "Name at least one thread to wait for.");
  if (input.targets.length > MAX_THREAD_WAIT_TARGETS) {
    throw new ThreadWaitError("invalid_arguments", `One wait can name at most ${MAX_THREAD_WAIT_TARGETS} threads.`);
  }

  const resolved: Array<{ threadId: string; invocationId: string }> = [];
  for (const target of input.targets) {
    if (!UUID.test(target.threadId)) throw new ThreadWaitError("thread_not_found", `No such thread: ${target.threadId}.`);
    if (target.threadId.toLowerCase() === input.waiting.threadId) throw new ThreadWaitError("self_wait", "A thread cannot wait on itself.");
    const [thread] = await tx.select({ threadId: threadTable.threadId }).from(threadTable)
      .where(and(eq(threadTable.threadId, target.threadId), eq(threadTable.createdByUserId, input.owner))).limit(1);
    if (!thread) throw new ThreadWaitError("thread_not_found", `No such thread: ${target.threadId}.`);
    // With no invocation named, the target is the latest work this thread sent there, fixed now.
    const [located] = target.invocationId
      ? await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.id, target.invocationId),
          eq(inv.threadId, thread.threadId), eq(inv.createdByUserId, input.owner))).limit(1)
      : await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.threadId, thread.threadId),
          eq(inv.sourceThreadId, input.waiting.threadId), eq(inv.createdByUserId, input.owner)))
          .orderBy(desc(inv.createdAt), desc(inv.id)).limit(1);
    if (!located) {
      throw target.invocationId
        ? new ThreadWaitError("invocation_not_found", `No such invocation on thread ${target.threadId}.`)
        : new ThreadWaitError("nothing_to_wait_for",
          `This thread has not sent thread ${target.threadId} any work. Use bud thread start or bud thread send first, or name an invocation.`);
    }
    if (!resolved.some(entry => entry.invocationId === located.id)) resolved.push({ threadId: thread.threadId, invocationId: located.id });
  }

  await lockThreadWaitOwner(tx, input.owner);
  // Waiting again for exactly the same work (same targets, same condition) is
  // the same request: return the pending wait, so its results arrive once.
  // A wait that only overlaps is its own delivery.
  const same = await samePendingWait(tx, input.owner, input.waiting.threadId, input.until, resolved.map(entry => entry.invocationId));
  if (same) {
    const rows = await loadTargets(tx, input.owner, same.id);
    return { kind: "waiting", until: same.until, wait: same, duplicate: true,
      outcomes: await Promise.all(rows.map(row => targetOutcome(tx, row))) };
  }
  await tx.select({ id: inv.id }).from(inv).where(inArray(inv.id, resolved.map(entry => entry.invocationId)))
    .orderBy(asc(inv.id)).for("share");
  const id = ulid();
  const rows: TargetRow[] = [];
  for (const [position, entry] of resolved.entries()) {
    const [row] = await tx.select({ invocation: inv, deletedAt: threadTable.deletedAt, title: threadTable.title,
      budId: threadTable.budId, budName: budTable.name }).from(inv)
      .innerJoin(threadTable, eq(threadTable.threadId, inv.threadId))
      .leftJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(inv.id, entry.invocationId), eq(inv.createdByUserId, input.owner))).limit(1);
    rows.push({ position, targetInvocationId: entry.invocationId, targetThreadId: entry.threadId,
      invocation: row?.invocation ?? null, deletedAt: row?.deletedAt ?? null, title: row?.title ?? null,
      budId: row?.budId ?? null, budName: row?.budName ?? null });
  }
  const cap = Math.min(MAX_FINAL_MESSAGE_CHARS, Math.floor(MAX_DELIVERY_FINAL_CHARS / rows.length));
  const outcomes = await Promise.all(rows.map(row => targetOutcome(tx, row, cap)));
  const met = input.until === "all" ? rows.every(targetDone) : rows.some(targetDone);
  if (met) return { kind: "settled", until: input.until, outcomes };

  const [wait] = await tx.insert(waits).values({ id, waitingThreadId: input.waiting.threadId, waitingInvocationId: input.waiting.id,
    callId: input.callId, toolClientId: input.toolClientId, until: input.until, createdByUserId: input.owner,
    tenantId: input.waiting.tenantId }).returning();
  await tx.insert(targets).values(rows.map(row => ({ waitId: id, position: row.position, targetInvocationId: row.targetInvocationId,
    targetThreadId: row.targetThreadId, createdByUserId: input.owner, tenantId: input.waiting.tenantId })));
  return { kind: "waiting", until: input.until, wait, outcomes };
}

/** A pending wait of this thread for exactly these target invocations, with the same condition. */
async function samePendingWait(tx: Transaction, owner: string, waitingThreadId: string, until: ThreadWaitUntil,
  invocationIds: string[]): Promise<ThreadWait | null> {
  const wanted = [...new Set(invocationIds)].sort();
  const pending = await tx.select().from(waits).where(and(eq(waits.createdByUserId, owner),
    eq(waits.waitingThreadId, waitingThreadId), eq(waits.status, "pending"), eq(waits.until, until)))
    .orderBy(asc(waits.createdAt), asc(waits.id));
  for (const wait of pending) {
    const have = (await tx.select({ id: targets.targetInvocationId }).from(targets)
      .where(and(eq(targets.waitId, wait.id), eq(targets.createdByUserId, owner)))).map(row => row.id).sort();
    if (have.length === wanted.length && have.every((id, index) => id === wanted[index])) return wait;
  }
  return null;
}

/** What `deliverThreadWaits` needs from the invocation repository, to admit into the waiting thread. */
export type ThreadWaitAdmit = (tx: Transaction, input: {
  owner: string; threadId: string; origin: "agent"; idempotencyKey: string; text: string; model: string;
  reasoningEffort: string;
  source: { threadId: string; invocationId: string; budId: string; budName: string };
  metadata: Record<string, unknown>;
}) => Promise<{ invocation: { id: string }; message: { messageId: string } }>;

/**
 * Deliver every pending wait whose condition is now true, among those naming
 * the given target invocations or a target on the given thread. Runs in the
 * transaction that finished those targets (or deleted that thread), after the
 * target rows are updated, so the delivery commits with the completion.
 *
 * Each wait row is locked and rechecked, so a wait is delivered once however
 * many of its targets finish at the same moment.
 */
export async function deliverThreadWaits(tx: Transaction, owner: string,
  by: { invocationIds: string[] } | { threadId: string }, admit: ThreadWaitAdmit) {
  const match = "invocationIds" in by
    ? (by.invocationIds.length ? inArray(targets.targetInvocationId, by.invocationIds) : undefined)
    : eq(targets.targetThreadId, by.threadId);
  if (!match) return;
  const candidates = await tx.selectDistinct({ id: waits.id }).from(waits)
    .innerJoin(targets, and(eq(targets.waitId, waits.id), eq(targets.createdByUserId, waits.createdByUserId)))
    .where(and(eq(waits.createdByUserId, owner), eq(waits.status, "pending"), match)).orderBy(asc(waits.id));
  for (const candidate of candidates) {
    const [wait] = await tx.select().from(waits).where(and(eq(waits.id, candidate.id), eq(waits.createdByUserId, owner),
      eq(waits.status, "pending"))).for("update").limit(1);
    if (!wait) continue;
    const rows = await loadTargets(tx, owner, wait.id);
    const done = rows.filter(targetDone);
    if (!(wait.until === "all" ? done.length === rows.length : done.length > 0)) continue;

    const [waiting] = await tx.select({ thread: threadTable, bud: budTable }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, wait.waitingThreadId), eq(threadTable.createdByUserId, owner),
        eq(budTable.createdByUserId, owner), sql`${threadTable.deletedAt} is null`, sql`${budTable.deletedAt} is null`)).limit(1);
    if (!waiting) {
      // Nobody left to tell.
      await tx.update(waits).set({ status: "canceled", resolvedAt: sql`clock_timestamp()` }).where(eq(waits.id, wait.id));
      continue;
    }
    const cap = Math.min(MAX_FINAL_MESSAGE_CHARS, Math.floor(MAX_DELIVERY_FINAL_CHARS / rows.length));
    const outcomes = await Promise.all(rows.map(row => targetOutcome(tx, row, cap)));
    // Attributed to the target that completed the wait: the first finished in the order named.
    const from = done[0];
    const selection = deliveryModel(waiting.thread, waiting.bud);
    const admitted = await admit(tx, { owner, threadId: waiting.thread.threadId, origin: "agent",
      idempotencyKey: `thread-wait:${wait.id}`, text: deliveryText(wait, outcomes),
      model: selection.model, reasoningEffort: selection.reasoningEffort,
      source: { threadId: from.targetThreadId, invocationId: from.targetInvocationId, budId: from.budId ?? "",
        budName: from.budName ?? "Another Bud" },
      metadata: { kind: THREAD_WAIT_DELIVERY_KIND, thread_wait_id: wait.id, call_id: wait.callId, until: wait.until,
        threads: outcomes.map(outcome => ({ thread_id: outcome.thread_id, bud_id: outcome.bud_id, title: outcome.title,
          invocation_id: outcome.invocation_id, status: outcome.status, reason: outcome.reason })) } });
    await tx.update(waits).set({ status: "delivered", deliveredInvocationId: admitted.invocation.id,
      deliveredMessageId: admitted.message.messageId, resolvedAt: sql`clock_timestamp()` }).where(eq(waits.id, wait.id));
  }
}

/**
 * The model for the delivered turn: the waiting thread's, as for any other
 * message to it. Availability is checked when the turn runs (it waits for its
 * model like any other), never here: a refusal would undo the completion
 * this delivery is part of.
 */
function deliveryModel(thread: Pick<typeof threadTable.$inferSelect, "modelId" | "reasoningEffort">,
  bud: Pick<typeof budTable.$inferSelect, "defaultModelId" | "defaultReasoningEffort">) {
  try {
    const selection = resolveEffectiveModelSelection({ threadModel: thread.modelId ?? bud.defaultModelId,
      threadReasoning: thread.modelId ? thread.reasoningEffort : bud.defaultReasoningEffort,
      serviceDefaultModel: config.defaultModel, validateAvailability: false });
    return { model: selection.model, reasoningEffort: selection.reasoningEffort };
  } catch {
    return { model: thread.modelId ?? bud.defaultModelId ?? config.defaultModel,
      reasoningEffort: (thread.modelId ? thread.reasoningEffort : bud.defaultReasoningEffort) ?? "low" };
  }
}

/** The delivered message: one section per target, in the order the model named them. */
export function deliveryText(wait: Pick<ThreadWait, "callId" | "until">, outcomes: ThreadWaitOutcome[]): string {
  const finishedCount = outcomes.filter(outcome => outcome.status !== "running").length;
  const head = wait.until === "first"
    ? `The first of ${outcomes.length} threads you were waiting for (thread_wait ${wait.callId}) has finished.`
    : outcomes.length === 1 ? `The thread you were waiting for (thread_wait ${wait.callId}) has finished.`
    : `All ${outcomes.length} threads you were waiting for (thread_wait ${wait.callId}) have finished.`;
  const sections = outcomes.map(outcome => {
    const name = outcome.title ? `"${outcome.title}" (${outcome.thread_id})` : outcome.thread_id;
    const lines = [`## Thread ${name}: ${outcome.status}${outcome.reason && outcome.status !== "running" ? ` (${outcome.reason})` : ""}`,
      `invocation ${outcome.invocation_id}. ${outcome.summary}`];
    if (outcome.status === "running") lines.push("It keeps running; wait for it again or stop it with bud thread stop if it is no longer needed.");
    else if (outcome.final_message) lines.push("", outcome.final_message);
    return lines.join("\n");
  });
  return [head + (wait.until === "first" && finishedCount > 1 ? ` (${finishedCount} have finished.)` : ""), "", sections.join("\n\n")].join("\n");
}

/** Stop on a thread, or its deletion: nothing is delivered to it afterwards. */
export async function cancelThreadWaitsOf(tx: Transaction, owner: string, waitingThreadIds: string[]) {
  if (!waitingThreadIds.length) return;
  await tx.update(waits).set({ status: "canceled", resolvedAt: sql`clock_timestamp()` })
    .where(and(eq(waits.createdByUserId, owner), eq(waits.status, "pending"), inArray(waits.waitingThreadId, waitingThreadIds)));
}

/** Pending waits of each thread, for the started-threads view. */
export async function pendingThreadWaitCounts(tx: Pick<Database, "select">, owner: string, threadIds: string[]) {
  if (!threadIds.length) return new Map<string, number>();
  const rows = await tx.select({ threadId: waits.waitingThreadId, count: sql<number>`count(*)::integer` }).from(waits)
    .where(and(eq(waits.createdByUserId, owner), eq(waits.status, "pending"), inArray(waits.waitingThreadId, threadIds)))
    .groupBy(waits.waitingThreadId);
  return new Map(rows.map(row => [row.threadId, row.count]));
}

/** A target's state on the waiting thread's page, in the started-threads vocabulary. */
export type ThreadWaitTargetState = "queued" | "working" | "waiting_for_you" | "needs_review" | "finished" | "failed" | "stopped" | "deleted";
const targetState = (row: TargetRow): ThreadWaitTargetState => {
  if (!row.invocation || row.deletedAt) return row.invocation && finished(row.invocation.status) ? stateOf(row.invocation.status) : "deleted";
  return stateOf(row.invocation.status);
};
const stateOf = (status: string): ThreadWaitTargetState =>
  status === "running" || status === "leased" ? "working"
  : status === "waiting_for_user" ? "waiting_for_you"
  : status === "needs_review" ? "needs_review"
  : status === "succeeded" ? "finished"
  : status === "failed" || status === "expired" ? "failed"
  : status === "canceled" ? "stopped" : "queued";
/** States a target can still leave: it is still to finish. */
export const UNFINISHED_TARGET_STATES: readonly ThreadWaitTargetState[] = ["queued", "working", "waiting_for_you"];

export type PendingThreadWait = {
  wait_id: string; call_id: string; until: ThreadWaitUntil; created_at: string;
  threads: Array<{ thread_id: string; bud_id: string | null; title: string | null; invocation_id: string; state: ThreadWaitTargetState }>;
};

/** The pending waits of one thread, oldest first, with each target's live state. Owner-scoped in SQL. */
export async function listPendingThreadWaits(database: Database, owner: string, waitingThreadId: string): Promise<PendingThreadWait[]> {
  return database.transaction(async tx => {
    const rows = await tx.select().from(waits).where(and(eq(waits.createdByUserId, owner),
      eq(waits.waitingThreadId, waitingThreadId), eq(waits.status, "pending"))).orderBy(asc(waits.createdAt), asc(waits.id));
    const result: PendingThreadWait[] = [];
    for (const wait of rows) {
      const loaded = await loadTargets(tx, owner, wait.id);
      result.push({ wait_id: wait.id, call_id: wait.callId, until: wait.until, created_at: wait.createdAt.toISOString(),
        threads: loaded.map(row => ({ thread_id: row.targetThreadId, bud_id: row.budId, title: row.title,
          invocation_id: row.targetInvocationId, state: targetState(row) })) });
    }
    return result;
  });
}

/**
 * The threads awaited by a thread's pending waits whose work is not finished:
 * all of them, or the one named. Only these can be stopped from the waiting
 * thread's page.
 */
export async function unfinishedAwaitedThreads(database: Database, owner: string, waitingThreadId: string, only?: string): Promise<string[]> {
  const pending = await listPendingThreadWaits(database, owner, waitingThreadId);
  const ids = pending.flatMap(wait => wait.threads)
    .filter(thread => UNFINISHED_TARGET_STATES.includes(thread.state) && (!only || thread.thread_id === only))
    .map(thread => thread.thread_id);
  return [...new Set(ids)];
}
