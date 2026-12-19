import { createHash } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../../db/client.js";
import { budTable, machineTable, threadTable, messageTable, agentInvocationTable, threadCreationReceiptTable as receipts } from "../../db/schema.js";
import { InvocationRepository, InvocationError, type InvocationAdmission } from "../../agent/invocation-repository.js";
import { invocationTimingTransaction } from "../../agent/invocation-timing.js";
import type { BudId, MachineId } from "../../db/schema.js";
import { captureForkPoint } from "../../agent/fork-context.js";
import { cloneBud, createBud, FIRST_BUD_NAME, grantMachine, type Bud } from "../../buds/repository.js";

/** Parsed semantic input only; sorted object keys make JSON ordering irrelevant. */
export function creationFingerprint(input: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
      .filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]));
    return value;
  };
  return createHash("sha256").update(JSON.stringify(canonical(input))).digest("hex");
}

type CreationInput = { owner: string; budId: BudId; key: string; fingerprint: string;
    bud?: BudChoice; context?: ThreadContext; origin?: InvocationAdmission["origin"];
    source?: InvocationAdmission["source"] } & CreationProvenance;
type PrepareCreation = (bud: { budId: BudId; defaultModelId: string | null; defaultReasoningEffort: string | null }) => Promise<PreparedCreation | null>;

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Every way of starting work is one operation with two independent choices
 * (design D8): which Bud, and which context.
 *
 * | Product action          | Bud      | Context |
 * |-------------------------|----------|---------|
 * | New Bud                 | new      | fresh   |
 * | New thread on a Bud     | existing | fresh   |
 * | Fork a thread           | existing | fork    |
 * | Clone a Bud             | clone    | fresh   |
 */
export type BudChoice =
  | { kind: "existing"; budId: BudId }
  | { kind: "new"; name?: string | null; machineIds?: MachineId[] }
  | { kind: "clone"; sourceBudId: BudId };

export type ThreadContext =
  | { kind: "fresh" }
  /**
   * Same Bud, conversation kept up to the source's current end, new terminal.
   * `callId` is set when an agent forks its own thread: the `thread_start`
   * call the inherited history ends with.
   */
  | { kind: "fork"; sourceThreadId: string; callId?: string };

/** Who started it, and whether it shows in lists. Attributes only: nothing branches on them. */
export type CreationProvenance = { createdByThreadId?: string | null; listed?: boolean;
  /** Whether Stop on the creating thread also stops this one. Default true. */
  cancelWithCreator?: boolean };

/**
 * Resolve the Bud choice inside the caller's transaction: find the existing
 * Bud, or create or clone one. The owner must own every Bud and machine named.
 */
export async function resolveBudChoice(tx: Transaction, owner: string, choice: BudChoice,
  provenance: CreationProvenance = {}): Promise<{ bud: Bud; created: boolean }> {
  if (choice.kind === "existing") {
    const [bud] = await tx.select().from(budTable).where(and(eq(budTable.budId, choice.budId),
      eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).for("share").limit(1);
    if (!bud) throw new InvocationError("bud_not_found");
    return { bud, created: false };
  }
  const budProvenance = { createdByThreadId: provenance.createdByThreadId, listed: provenance.listed };
  if (choice.kind === "clone") {
    const bud = await cloneBud(tx, { owner, sourceBudId: choice.sourceBudId, ...budProvenance });
    if (!bud) throw new InvocationError("bud_not_found");
    return { bud, created: true };
  }
  const bud = await createBud(tx, { owner, name: choice.name?.trim() || FIRST_BUD_NAME, ...budProvenance });
  for (const machineId of choice.machineIds ?? []) {
    // `grantMachine` trusts its caller on ownership; the grant's composite
    // foreign key refuses a machine the owner does not have.
    const [machine] = await tx.select({ machineId: machineTable.machineId }).from(machineTable)
      .where(and(eq(machineTable.machineId, machineId), eq(machineTable.createdByUserId, owner),
        isNull(machineTable.deletedAt))).limit(1);
    if (!machine) throw new InvocationError("machine_not_found");
    await grantMachine(tx, { owner, budId: bud.budId, machineId });
  }
  return { bud, created: true };
}

/**
 * The one place a thread row is inserted. Runs inside the caller's transaction
 * and admits nothing, so a caller that also admits an invocation or updates
 * delivery state rolls the thread back with the rest. The owner must own the
 * Bud; the thread inherits the Bud's tenant.
 *
 * A fork is on its source's Bud and needs nothing from a machine: it succeeds
 * when the Bud has no machine, the source has no terminal, or the machine is
 * offline. It records where the source's default terminal was, and its own
 * first terminal opens there on first use.
 */
export async function insertThread(tx: Transaction, input: { owner: string; budId: BudId;
  title?: string | null; modelId: string | null; reasoningEffort: string | null;
  context?: ThreadContext } & CreationProvenance) {
  const [bud] = await tx.select({ tenantId: budTable.tenantId, defaultModelId: budTable.defaultModelId,
    defaultReasoningEffort: budTable.defaultReasoningEffort, contentCommit: budTable.contentCommit }).from(budTable).where(and(eq(budTable.budId, input.budId),
    eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt))).for("share").limit(1);
  if (!bud) throw new InvocationError("bud_not_found");
  const provenance = { createdByThreadId: input.createdByThreadId ?? null, listed: input.listed ?? true,
    cancelWithCreator: input.cancelWithCreator ?? true };

  if (input.context?.kind === "fork") {
    // Lock the source so its end, its checkpoint and its handle counter are read at one moment.
    const [source] = await tx.select().from(threadTable).where(and(eq(threadTable.threadId, input.context.sourceThreadId),
      eq(threadTable.createdByUserId, input.owner), isNull(threadTable.deletedAt))).for("update").limit(1);
    if (!source) throw new InvocationError("thread_not_found");
    if (source.budId !== input.budId) throw new InvocationError("fork_requires_same_bud");
    const point = await captureForkPoint(tx, source.threadId);
    const [thread] = await tx.insert(threadTable).values({ budId: input.budId,
      title: input.title ?? forkTitle(source.title),
      // The source's model, so the fork's first request repeats the source's
      // prefix and hits the provider cache. An explicit choice still wins.
      modelId: input.modelId ?? source.modelId,
      reasoningEffort: input.modelId ? input.reasoningEffort : source.reasoningEffort,
      // Handles in the inherited history never name a terminal in the fork.
      terminalHandleSeq: source.terminalHandleSeq,
      forkedFromThreadId: source.threadId,
      // Written as PostgreSQL read them, at full precision (see `ForkLink`).
      forkMessageCreatedAt: point.messageCreatedAt ? sql`${point.messageCreatedAt}::timestamptz` : null,
      forkMessageId: point.messageId,
      forkLlmCallCreatedAt: point.llmCallCreatedAt ? sql`${point.llmCallCreatedAt}::timestamptz` : null,
      forkLlmCallId: point.llmCallId,
      forkSourceCheckpointId: point.sourceCheckpointId,
      forkTerminalMachineId: point.terminalMachineId, forkTerminalCwd: point.terminalCwd,
      forkCallId: input.context.callId ?? null,
      // The source's Bud content revision, not the Bud's current one: the
      // fork's prompt must repeat its source's.
      budCommit: point.sourceCheckpointBudCommit ?? source.budCommit,
      ...provenance, createdByUserId: input.owner, tenantId: bud.tenantId }).returning();
    return thread;
  }

  // A thread created with no model of its own starts on its Bud's default.
  // It is copied here, at creation: changing the Bud's default later is for
  // the threads that come after.
  const inherit = input.modelId === null && bud.defaultModelId !== null;
  const [thread] = await tx.insert(threadTable).values({ budId: input.budId, title: input.title ?? null,
    modelId: inherit ? bud.defaultModelId : input.modelId,
    reasoningEffort: inherit ? bud.defaultReasoningEffort : input.reasoningEffort,
    // A new thread sees the Bud's content as it is now.
    budCommit: bud.contentCommit,
    ...provenance, createdByUserId: input.owner, tenantId: bud.tenantId }).returning();
  return thread;
}

const THREAD_TITLE_MAX_LENGTH = 200;
function forkTitle(sourceTitle: string | null): string {
  const base = sourceTitle?.trim();
  if (!base) return "Fork";
  const suffix = " (fork)";
  return `${base.slice(0, THREAD_TITLE_MAX_LENGTH - suffix.length)}${suffix}`;
}

type PreparedCreation = {
  title?: string;
  modelId: string | null;
  reasoningEffort: string | null;
  admission: Omit<InvocationAdmission, "owner" | "threadId" | "origin" | "idempotencyKey">;
};

export class ThreadCreationRepository {
  constructor(private readonly database: Database = db) {}

  /** Serializes every creation with the same key, so a retry never does the work twice. */
  private async lockKey(tx: Transaction, owner: string, key: string) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([owner, key])}, 0))`);
    const [receipt] = await tx.select().from(receipts).where(and(eq(receipts.createdByUserId, owner),
      eq(receipts.creationKey, key))).limit(1);
    return receipt ?? null;
  }

  /**
   * A thread with its first message, admitted in one transaction. `bud`
   * defaults to the existing Bud `budId`; `context` defaults to fresh.
   */
  async create(input: CreationInput, prepare: PrepareCreation) {
    return invocationTimingTransaction(this.database, tx => this.createInTransaction(tx, input, prepare)).catch(error => {
      if (error instanceof CreationAbandoned) return null;
      throw error;
    });
  }

  async createInTransaction(tx: Transaction, input: CreationInput, prepare: PrepareCreation) {
    const choice = input.bud ?? { kind: "existing" as const, budId: input.budId };
    // The unique constraint is the durable invariant. This transaction lock
    // also serializes preparation, so a retry never resolves new defaults.
    const receipt = await this.lockKey(tx, input.owner, input.key);
    if (receipt) {
      if (receipt.fingerprint !== input.fingerprint) throw new InvocationError("creation_key_conflict");
      if (!receipt.threadId || !receipt.messageId || !receipt.invocationId) throw new InvocationError("thread_not_found");
      const [result] = await tx.select({ thread: threadTable, message: messageTable, invocation: agentInvocationTable })
        .from(threadTable).innerJoin(messageTable, and(eq(messageTable.messageId, receipt.messageId),
          eq(messageTable.threadId, threadTable.threadId), eq(messageTable.createdByUserId, input.owner)))
        .innerJoin(agentInvocationTable, and(eq(agentInvocationTable.id, receipt.invocationId),
          eq(agentInvocationTable.threadId, threadTable.threadId), eq(agentInvocationTable.inputMessageId, messageTable.messageId),
          eq(agentInvocationTable.createdByUserId, input.owner)))
        .where(and(eq(threadTable.threadId, receipt.threadId),
          // A retry names the same existing Bud. A Bud this creation made is found through its thread.
          choice.kind === "existing" ? eq(threadTable.budId, choice.budId) : undefined,
          eq(threadTable.createdByUserId, input.owner), isNull(threadTable.deletedAt))).limit(1);
      if (!result) throw new InvocationError("thread_not_found");
      return { ...result, duplicate: true };
    }
    const provenance = { createdByThreadId: input.createdByThreadId, listed: input.listed, cancelWithCreator: input.cancelWithCreator };
    const { bud, created } = await resolveBudChoice(tx, input.owner, choice, provenance);
    const prepared = await prepare(bud);
    if (!prepared) {
      // Nothing may outlive a refused creation, a Bud made for it included.
      if (created) throw new CreationAbandoned();
      return null;
    }
    const thread = await insertThread(tx, { owner: input.owner, budId: bud.budId, title: prepared.title,
      modelId: prepared.modelId, reasoningEffort: prepared.reasoningEffort, context: input.context, ...provenance });
    const receiptId = ulid();
    const admitted = await new InvocationRepository(this.database).admitInTransaction(tx, {
      ...prepared.admission, owner: input.owner, threadId: thread.threadId,
      origin: input.origin ?? "human", source: input.source, idempotencyKey: `thread_creation:${receiptId}`,
    });
    await tx.insert(receipts).values({ id: receiptId, creationKey: input.key, fingerprint: input.fingerprint,
      threadId: thread.threadId, messageId: admitted.message.messageId, invocationId: admitted.invocation.id,
      budId: created ? bud.budId : null, createdByUserId: input.owner, tenantId: bud.tenantId });
    const [currentThread] = await tx.select().from(threadTable).where(eq(threadTable.threadId, thread.threadId));
    return { thread: currentThread, ...admitted };
  }

  /**
   * The same operation with no first message: a forked thread the user has
   * not typed in yet, or a cloned Bud with no thread. `context: null` makes
   * the Bud only. With a `key`, a retry returns what the first call made.
   */
  async createWithoutMessage(input: { owner: string; bud: BudChoice; context: ThreadContext | null;
    key?: string | null; fingerprint?: string; title?: string | null } & CreationProvenance) {
    return this.database.transaction(async tx => {
      if (input.key) {
        const receipt = await this.lockKey(tx, input.owner, input.key);
        if (receipt) {
          if (receipt.fingerprint !== input.fingerprint) throw new InvocationError("creation_key_conflict");
          const [thread] = receipt.threadId ? await tx.select().from(threadTable).where(and(
            eq(threadTable.threadId, receipt.threadId), eq(threadTable.createdByUserId, input.owner),
            isNull(threadTable.deletedAt))).limit(1) : [];
          const budId = thread?.budId ?? receipt.budId;
          const [bud] = budId ? await tx.select().from(budTable).where(and(eq(budTable.budId, budId),
            eq(budTable.createdByUserId, input.owner), isNull(budTable.deletedAt))).limit(1) : [];
          if (!bud || (input.context && !thread)) throw new InvocationError(input.context ? "thread_not_found" : "bud_not_found");
          return { bud, thread: thread ?? null, duplicate: true };
        }
      }
      const provenance = { createdByThreadId: input.createdByThreadId, listed: input.listed, cancelWithCreator: input.cancelWithCreator };
      const { bud, created } = await resolveBudChoice(tx, input.owner, input.bud, provenance);
      const thread = input.context ? await insertThread(tx, { owner: input.owner, budId: bud.budId,
        title: input.title, modelId: null, reasoningEffort: null, context: input.context, ...provenance }) : null;
      if (input.key) {
        await tx.insert(receipts).values({ id: ulid(), creationKey: input.key, fingerprint: input.fingerprint!,
          threadId: thread?.threadId ?? null, budId: created ? bud.budId : null,
          createdByUserId: input.owner, tenantId: bud.tenantId });
      }
      return { bud, thread, duplicate: false };
    });
  }
}

class CreationAbandoned extends Error {}
