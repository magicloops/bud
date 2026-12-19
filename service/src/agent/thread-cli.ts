import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { config } from "../config.js";
import type { Database } from "../db/client.js";
import {
  agentInvocationTable as inv,
  asBudId,
  budMachineTable,
  budTable,
  machineTable,
  threadTable,
  type BudId,
  type MachineId,
} from "../db/schema.js";
import { isModelSelectionError, resolveEffectiveModelSelection } from "../llm/index.js";
import { ThreadCreationRepository, creationFingerprint, type BudChoice, type ThreadContext } from "../routes/threads/creation-repository.js";
import { forkPointNote } from "./fork-context.js";
import { InvocationError, InvocationRepository, type InvocationSource } from "./invocation-repository.js";
import { FINISHED_INVOCATION_STATUSES, MAX_THREAD_WAIT_TARGETS, registerThreadWait, ThreadWaitError } from "./thread-waits.js";

/** How deep agent-started threads may nest: a thread a person started is depth 0. */
export const MAX_AGENT_THREAD_DEPTH = 3;
/** Threads with unfinished work that one person-started thread may have running beneath it. */
export const MAX_LIVE_AGENT_THREADS_PER_ROOT = 8;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const optional = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().transform(value => value ?? undefined);

const startSchema = z.object({
  task: z.string().trim().min(1).max(50_000),
  bud: optional(z.string().trim().min(1).max(128)),
  context: optional(z.enum(["fresh", "fork"])),
  machines: optional(z.array(z.string().trim().min(1).max(128)).max(16)),
  name: optional(z.string().trim().min(1).max(120)),
  title: optional(z.string().trim().min(1).max(200)),
  model: optional(z.string().trim().min(1).max(256)),
  stop_with_me: optional(z.boolean()),
}).strict();
const sendSchema = z.object({
  thread: optional(z.string().trim().min(1).max(128)),
  bud: optional(z.string().trim().min(1).max(128)),
  text: z.string().trim().min(1).max(50_000),
}).strict();

const waitSchema = z.object({
  threads: z.array(z.object({
    thread: z.string().trim().min(1).max(128),
    invocation: optional(z.string().trim().min(1).max(128)),
  }).strict()).min(1).max(MAX_THREAD_WAIT_TARGETS),
  until: optional(z.enum(["all", "first"])),
}).strict();
const stopSchema = z.object({ thread: z.string().trim().min(1).max(128) }).strict();

export const threadCommands = {
  "thread.list-buds": z.object({}).strict(),
  "thread.start": startSchema,
  "thread.send": sendSchema,
  "thread.wait": waitSchema,
  "thread.stop": stopSchema,
};
export type ThreadOperation = keyof typeof threadCommands;
export function isThreadCommand(operation: string): operation is ThreadOperation {
  return Object.hasOwn(threadCommands, operation);
}

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type ThreadCommand = { operation: ThreadOperation; args: Record<string, unknown>; requestId: string };

export class DelegationError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

type Caller = { threadId: string; ownerUserId: string; invocationId: string };

export class ThreadCommands {
  private readonly creation: ThreadCreationRepository;
  private readonly invocations: InvocationRepository;
  readonly interrupted: string[] = [];

  constructor(private readonly database: Transaction, connection: Database) {
    this.creation = new ThreadCreationRepository(connection);
    this.invocations = new InvocationRepository(connection);
  }

  // The owning CLI transaction holds the owner lock and the calling
  // invocation. Refusals must unwind this transaction, including any Bud
  // created before model selection or admission failed.
  async execute(context: Caller, command: ThreadCommand): Promise<Record<string, unknown>> {
    try {
      switch (command.operation) {
        case "thread.list-buds": return await this.listBuds(context);
        case "thread.start": return await this.start(context, command);
        case "thread.send": return await this.send(context, command);
        case "thread.stop": return await this.stop(context, command);
        case "thread.wait": {
          const { thread } = await this.caller(context);
          const args = waitSchema.parse(command.args);
          const result = await registerThreadWait(this.database, {
            owner: context.ownerUserId,
            waiting: { id: context.invocationId, threadId: thread.threadId, tenantId: thread.tenantId },
            callId: command.requestId, toolClientId: randomUUID(), until: args.until ?? "all",
            targets: args.threads.map(t => ({ threadId: t.thread, invocationId: t.invocation })),
          });
          return result.kind === "waiting" ? { status: "waiting", thread_wait_id: result.wait.id }
            : { status: "finished", until: result.until, threads: result.outcomes };
        }
      }
    } catch (error) {
      if (error instanceof z.ZodError) throw new DelegationError("invalid_arguments", "Check the command arguments.");
      if (error instanceof InvocationError || error instanceof ThreadWaitError || isModelSelectionError(error))
        throw new DelegationError(error.code, error.message);
      throw error;
    }
  }

  /** The calling thread, its Bud and what it is allowed to hand out. */
  private async caller(context: Caller) {
    const [row] = await this.database.select({ thread: threadTable, bud: budTable }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, context.threadId), eq(threadTable.createdByUserId, context.ownerUserId),
        eq(budTable.createdByUserId, context.ownerUserId), isNull(threadTable.deletedAt), isNull(budTable.deletedAt))).limit(1);
    if (!row) throw new DelegationError("thread_not_found", "This thread is no longer available.");
    // Sharing a terminal with a human turn never authorizes an automation.
    const [invocation] = await this.database.select({ origin: inv.origin, model: inv.model, reasoningEffort: inv.reasoningEffort })
      .from(inv).where(and(eq(inv.id, context.invocationId), eq(inv.threadId, context.threadId), eq(inv.budId, row.bud.budId),
        eq(inv.createdByUserId, context.ownerUserId))).limit(1);
    if (!invocation) throw new DelegationError("unavailable", "Starting and messaging other threads is not available in this turn.");
    if (invocation.origin === "automation") {
      throw new DelegationError("automation_origin_denied", "Automated runs cannot start or message other threads.");
    }
    const source: InvocationSource = { threadId: row.thread.threadId, invocationId: context.invocationId,
      budId: row.bud.budId, budName: row.bud.name };
    return { ...row, source, invocation };
  }

  private async listBuds(context: Caller) {
    const owner = context.ownerUserId;
    const { thread: self } = await this.caller(context);
    const buds = await this.database.select().from(budTable)
      .where(and(eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt)))
      .orderBy(asc(budTable.createdAt), asc(budTable.budId));
    const budIds = buds.map(bud => bud.budId);
    const machines = budIds.length ? await this.database.select({ budId: budMachineTable.budId, isDefault: budMachineTable.isDefault,
      machineId: machineTable.machineId, name: machineTable.name, status: machineTable.status })
      .from(budMachineTable).innerJoin(machineTable, and(eq(machineTable.machineId, budMachineTable.machineId),
        eq(machineTable.createdByUserId, owner), isNull(machineTable.deletedAt)))
      .where(and(eq(budMachineTable.createdByUserId, owner), inArray(budMachineTable.budId, budIds))) : [];
    // Recent listed threads per Bud, so a sender can name one.
    const threads = budIds.length ? (await this.database.execute<{ thread_id: string; bud_id: string; title: string | null; last_activity_at: Date }>(sql`
      select thread_id, bud_id, title, last_activity_at from (
        select t.thread_id, t.bud_id, t.title, t.last_activity_at,
          row_number() over (partition by t.bud_id order by t.last_activity_at desc, t.thread_id) as position
        from thread t where t.created_by_user_id = ${owner} and t.deleted_at is null and t.listed
          and t.bud_id in (${sql.join(budIds.map(id => sql`${id}`), sql`, `)})
      ) ranked where position <= 8 order by last_activity_at desc`)).rows : [];
    return { buds: buds.map(bud => ({
      bud_id: bud.budId, name: bud.name, this_bud: bud.budId === self.budId, listed: bud.listed,
      machines: machines.filter(machine => machine.budId === bud.budId).map(machine => ({ machine_id: machine.machineId,
        name: machine.name, status: machine.status, is_default: machine.isDefault })),
      threads: threads.filter(thread => thread.bud_id === bud.budId).map(thread => ({ thread_id: thread.thread_id,
        title: thread.title, this_thread: thread.thread_id === self.threadId,
        last_activity_at: new Date(thread.last_activity_at).toISOString() })),
    })) };
  }

  /**
   * Limits on agent-started threads, enforced where one is created. A thread
   * a person started is depth 0 and is the root the live count belongs to.
   */
  private async enforceCaps(owner: string, creatorThreadId: string) {
    const lineage = (await this.database.execute<{ thread_id: string; depth: number }>(sql`
      with recursive up as (
        select thread_id, created_by_thread_id, 0 as depth from thread
          where thread_id = ${creatorThreadId}::uuid and created_by_user_id = ${owner}
        union all
        select parent.thread_id, parent.created_by_thread_id, up.depth + 1 from thread parent
          join up on parent.thread_id = up.created_by_thread_id
          where parent.created_by_user_id = ${owner} and up.depth < 64
      ) select thread_id, depth from up order by depth desc`)).rows;
    const creatorDepth = lineage.length - 1;
    if (creatorDepth + 1 > MAX_AGENT_THREAD_DEPTH) {
      throw new DelegationError("depth_limit", `Threads started by agents can be nested ${MAX_AGENT_THREAD_DEPTH} deep, and this thread is already at that depth. Do the work here instead.`);
    }
    const root = lineage[0]?.thread_id ?? creatorThreadId;
    const [live] = (await this.database.execute<{ live: number }>(sql`
      with recursive down as (
        select thread_id from thread where created_by_thread_id = ${root}::uuid and created_by_user_id = ${owner}
        union all
        select child.thread_id from thread child join down on child.created_by_thread_id = down.thread_id
          where child.created_by_user_id = ${owner}
      ) select count(*)::integer as live from down d join thread t on t.thread_id = d.thread_id
        where t.deleted_at is null and exists (select 1 from agent_invocation i where i.thread_id = d.thread_id
          and i.status not in (${sql.join(FINISHED_INVOCATION_STATUSES.map(status => sql`${status}`), sql`, `)}))`)).rows;
    if ((live?.live ?? 0) >= MAX_LIVE_AGENT_THREADS_PER_ROOT) {
      throw new DelegationError("live_thread_limit", `${MAX_LIVE_AGENT_THREADS_PER_ROOT} threads started from this conversation are still working, which is the limit. Let one finish (bud thread wait delivers its result) or stop one (bud thread stop) before starting another.`);
    }
  }

  private async start(context: Caller, directive: ThreadCommand) {
    const args = startSchema.parse(directive.args);
    const owner = context.ownerUserId;
    const caller = await this.caller(context);
    const fork = args.context === "fork";
    const budArg = args.bud && args.bud !== "self" && args.bud !== caller.bud.budId ? args.bud : null;

    if (fork && budArg) throw new DelegationError("fork_requires_same_bud", "context \"fork\" only works on this Bud. Omit bud, or use context \"fresh\".");
    if (args.machines && budArg !== "new") throw new DelegationError("invalid_arguments", "machines only applies with bud \"new\".");
    if (args.name && budArg !== "new") throw new DelegationError("invalid_arguments", "name only applies with bud \"new\".");

    let choice: BudChoice;
    if (!budArg) choice = { kind: "existing", budId: caller.bud.budId };
    else if (budArg === "clone") choice = { kind: "clone", sourceBudId: caller.bud.budId };
    else if (budArg === "new") choice = { kind: "new", name: args.name, machineIds: await this.grantedSubset(owner, caller.bud.budId, args.machines ?? []) };
    else {
      const [target] = await this.database.select({ budId: budTable.budId }).from(budTable).where(and(eq(budTable.budId, asBudId(budArg)),
        eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).limit(1);
      if (!target) throw new DelegationError("bud_not_found", "No such Bud. Use bud thread list-buds to see this user's Buds.");
      choice = { kind: "existing", budId: target.budId };
    }
    await this.enforceCaps(owner, caller.thread.threadId);

    const threadContext: ThreadContext = fork
      ? { kind: "fork", sourceThreadId: caller.thread.threadId } : { kind: "fresh" };
    const result = await this.creation.createInTransaction(this.database, { owner, budId: caller.bud.budId, bud: choice, context: threadContext,
      key: `agent:${context.invocationId}:${directive.requestId}`, fingerprint: creationFingerprint({ operation: directive.operation, ...args }),
      origin: "agent", source: caller.source, createdByThreadId: caller.thread.threadId, listed: false,
      cancelWithCreator: args.stop_with_me ?? true,
    }, async bud => {
      // A fork starts on this thread's model so its first request repeats this thread's prefix.
      const selection = resolveEffectiveModelSelection({
        ...(args.model && !fork ? { requestedModel: args.model } : {}),
        // The model this turn is running on, which can differ from the thread's
        // stored preference if that changed mid-turn.
        threadModel: fork ? caller.invocation.model : bud.defaultModelId,
        threadReasoning: fork ? caller.invocation.reasoningEffort : bud.defaultReasoningEffort,
        serviceDefaultModel: config.defaultModel, allowRetiredFallback: true,
      });
      // A fork keeps that model as its own, so a later Bud default does not move it off the shared prefix.
      const explicit = selection.source === "explicit_request" || fork;
      return { title: args.title, modelId: explicit ? selection.model : null, reasoningEffort: explicit ? selection.reasoningEffort : null,
        admission: { text: args.task, model: selection.model, reasoningEffort: selection.reasoningEffort,
          // The terminal command is not a model call. Use a normal fork
          // snapshot and an attributed task, with no synthetic tool result.
          metadata: { kind: THREAD_TASK_KIND, cli_request_id: directive.requestId } } };
    });
    if (!result) throw new DelegationError("not_created", "The thread could not be created.");
    return { thread_id: result.thread.threadId, invocation_id: result.invocation.id, bud_id: result.thread.budId,
      context: fork ? "fork" : "fresh", status: result.invocation.status,
      next: "The new thread is working on its own. Call bud thread wait with this thread id (with any others you start) to have its result delivered here." };
  }

  /** Machines for a new Bud, by id or name, never more than the creating Bud has. */
  private async grantedSubset(owner: string, budId: BudId, wanted: string[]): Promise<MachineId[]> {
    if (!wanted.length) return [];
    const granted = await this.database.select({ machineId: machineTable.machineId, name: machineTable.name })
      .from(budMachineTable).innerJoin(machineTable, and(eq(machineTable.machineId, budMachineTable.machineId),
        eq(machineTable.createdByUserId, owner), isNull(machineTable.deletedAt)))
      .where(and(eq(budMachineTable.budId, budId), eq(budMachineTable.createdByUserId, owner))).for("share");
    return [...new Set(wanted.map(name => {
      const match = granted.find(machine => machine.machineId === name) ?? granted.find(machine => machine.name === name);
      if (!match) throw new DelegationError("machine_not_granted",
        `This Bud has no machine "${name}", so it cannot give it to another Bud. Its machines: ${granted.map(machine => machine.name).join(", ") || "none"}.`);
      return match.machineId;
    }))];
  }

  /**
   * Stop another thread of this owner, as the Stop button would: its queued
   * and running work, and the threads it started with `stop_with_me`. A wait
   * on it then delivers it as canceled.
   */
  private async stop(context: Caller, directive: ThreadCommand) {
    const args = stopSchema.parse(directive.args);
    const owner = context.ownerUserId;
    const caller = await this.caller(context);
    if (!UUID.test(args.thread)) throw new DelegationError("thread_not_found", "No such thread. Use bud thread list-buds to see thread ids.");
    if (args.thread.toLowerCase() === caller.thread.threadId) throw new DelegationError("self_stop", "A thread cannot stop itself; finish this turn instead.");
    const [target] = await this.database.select({ threadId: threadTable.threadId, budId: threadTable.budId }).from(threadTable)
      .where(and(eq(threadTable.threadId, args.thread), eq(threadTable.createdByUserId, owner), isNull(threadTable.deletedAt))).limit(1);
    if (!target) throw new DelegationError("thread_not_found", "No such thread. Use bud thread list-buds to see thread ids.");
    const stopped = await this.invocations.stopThreadInTransaction(this.database, owner, target.threadId);
    if (stopped.threadIds.includes(context.threadId)) throw new DelegationError("self_stop", "This cascade would stop the calling thread.");
    this.interrupted.push(...stopped.threadIds);
    return { thread_id: target.threadId, bud_id: target.budId, stopped_invocations: stopped.stoppedInvocations,
        stopped_started_threads: stopped.threadIds.length - 1 };
  }

  private async send(context: Caller, directive: ThreadCommand) {
    const args = sendSchema.parse(directive.args);
    const owner = context.ownerUserId;
    if (args.thread && args.bud) throw new DelegationError("invalid_arguments", "Choose a thread or a Bud.");
    if (!args.thread) {
      if (!args.bud) throw new DelegationError("invalid_arguments", "Name a thread, or a Bud to start a new thread on.");
      // A message that names a Bud and no thread starts a new thread there.
      return this.start(context, { ...directive, args: { task: args.text, bud: args.bud } });
    }
    const caller = await this.caller(context);
    if (!UUID.test(args.thread)) throw new DelegationError("thread_not_found", "No such thread. Use bud thread list-buds to see thread ids.");
    if (args.thread.toLowerCase() === caller.thread.threadId) throw new DelegationError("self_send", "A thread cannot message itself.");
    const [target] = await this.database.select({ thread: threadTable, bud: budTable }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, args.thread), eq(threadTable.createdByUserId, owner),
        eq(budTable.createdByUserId, owner), isNull(threadTable.deletedAt), isNull(budTable.deletedAt))).limit(1);
    if (!target) throw new DelegationError("thread_not_found", "No such thread. Use bud thread list-buds to see thread ids.");
    const selection = resolveEffectiveModelSelection({ threadModel: target.thread.modelId ?? target.bud.defaultModelId,
      threadReasoning: target.thread.modelId ? target.thread.reasoningEffort : target.bud.defaultReasoningEffort,
      serviceDefaultModel: config.defaultModel });
    const admitted = await this.invocations.admitInTransaction(this.database, { metadata: { cli_request_id: directive.requestId }, owner, threadId: target.thread.threadId, origin: "agent", source: caller.source,
      idempotencyKey: `agent-send:${context.invocationId}:${directive.requestId}`, text: args.text,
      model: selection.model, reasoningEffort: selection.reasoningEffort });
    const [busy] = await this.database.select({ id: inv.id }).from(inv).where(and(eq(inv.threadId, target.thread.threadId),
      eq(inv.reservesThread, true), sql`${inv.id} <> ${admitted.invocation.id}`)).orderBy(desc(inv.createdAt)).limit(1);
    return { thread_id: target.thread.threadId, invocation_id: admitted.invocation.id, bud_id: target.thread.budId,
        queued_behind_current_turn: Boolean(busy), status: admitted.invocation.status,
        next: "Call bud thread wait with this thread id to have the reply delivered here." };
  }
}

/** Attributed input for fresh threads and CLI forks. */
export const THREAD_TASK_KIND = "thread_task";

/** Replay historical forks created by the retired thread_start model tool. */
export function forkCallResult(callId: string, task: string, sourceHadTerminal: boolean): string {
  return JSON.stringify({ tool: "thread_start", call_id: callId, kind: "thread", ok: true, you_are: "the new thread",
    summary: `${forkPointNote({ sourceHadTerminal })} You are the new thread this call created, not the thread that made the call. Do the task below and make your final reply the result (it is delivered to the original thread when that thread waits for it, so there is no need to send it back with bud thread send); the original thread is carrying on separately.`,
    task });
}
