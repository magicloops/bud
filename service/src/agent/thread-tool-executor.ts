import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { config } from "../config.js";
import { db, type Database } from "../db/client.js";
import {
  agentInvocationTable as inv,
  asBudId,
  budMachineTable,
  budTable,
  machineTable,
  terminalSessionTable,
  threadTable,
  type BudId,
  type MachineId,
} from "../db/schema.js";
import { isModelSelectionError, resolveEffectiveModelSelection } from "../llm/index.js";
import { ThreadCreationRepository, creationFingerprint, type BudChoice, type ThreadContext } from "../routes/threads/creation-repository.js";
import { forkPointNote } from "./fork-context.js";
import { InvocationError, InvocationRepository, type InvocationSource } from "./invocation-repository.js";
import { FINISHED_INVOCATION_STATUSES, MAX_THREAD_WAIT_TARGETS, type ThreadWaitRegistration, type ThreadWaitUntil } from "./thread-waits.js";
import type { ThreadToolName } from "./thread-tools.js";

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

/** `thread_wait` arguments, or why they are not valid. */
export function parseThreadWaitArgs(args: Record<string, unknown>):
  { targets: Array<{ threadId: string; invocationId: string | null }>; until: ThreadWaitUntil } | { error: string } {
  const parsed = waitSchema.safeParse(args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: `Invalid arguments: ${issue?.path.join(".") || "input"}: ${issue?.message ?? "invalid"}` };
  }
  return { targets: parsed.data.threads.map(entry => ({ threadId: entry.thread, invocationId: entry.invocation ?? null })),
    until: parsed.data.until ?? "all" };
}

/** The `thread_wait` result: the outcomes now, or a registered delivery. */
export function threadWaitResult(result: ThreadWaitRegistration): { data: Record<string, unknown>; summary: string } {
  const count = result.outcomes.length;
  const noun = count === 1 ? "thread" : "threads";
  if (result.kind === "settled") {
    const done = result.outcomes.filter(outcome => outcome.status !== "running").length;
    return { data: { status: "finished", until: result.until, threads: result.outcomes },
      summary: done === count ? (count === 1 ? "The thread has finished." : `All ${count} threads have finished.`)
        : `${done} of ${count} threads have finished; the others are still running.` };
  }
  if (result.duplicate) {
    return { data: { status: "waiting", until: result.until, thread_wait_id: result.wait.id, already_waiting: true, threads: result.outcomes },
      summary: `Already waiting for ${count === 1 ? "this thread" : `these ${count} threads`}: this is the same wait as before, `
        + "and its results will arrive in this thread once, as one message. This turn ends after this step; "
        + "there is no need to wait again for the same work." };
  }
  return { data: { status: "waiting", until: result.until, thread_wait_id: result.wait.id, threads: result.outcomes },
    summary: `Waiting for ${count} ${noun}. ${result.until === "first" ? "When the first one finishes" : count === 1 ? "When it finishes" : "When all of them have finished"}, `
      + "the results arrive in this thread as one message, and you continue from there. This turn ends after this step, "
      + "so anything the user should read now must be in this step. The user can keep talking to you meanwhile; "
      + "do not wait again for the same work." };
}

export type ThreadToolDirective = { type: "tool_call"; tool: ThreadToolName; args: Record<string, unknown>; callId: string };
export type ExecutedThreadTool = {
  directive: ThreadToolDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: null;
  result: { kind: "thread"; ok: boolean; error?: string; retryable?: boolean };
  payload: Record<string, unknown>;
};

/** A refusal reported to the model as a normal tool error. */
class ThreadToolError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export type ThreadToolContext = {
  threadId: string;
  ownerUserId: string;
  /** The invocation making the call. Everything it admits elsewhere is attributed to it. */
  invocationId: string;
};

/** Build the result for a thread tool from data or a refusal. Also used for `thread_wait`. */
export function threadToolResult(directive: ThreadToolDirective, outcome: { data: Record<string, unknown>; summary: string }
  | { error: string; message: string }): ExecutedThreadTool {
  const failed = "error" in outcome;
  const summary = failed ? outcome.message : outcome.summary;
  return { directive, args: directive.args, summary, outputTruncationReason: null,
    result: { kind: "thread", ok: !failed, ...(failed ? { error: outcome.error } : {}) },
    payload: { tool: directive.tool, call_id: directive.callId, args: directive.args, kind: "thread", ok: !failed,
      ...(failed ? { error: outcome.error, message: outcome.message } : outcome.data), summary } };
}

export class ThreadToolExecutor {
  /** Interrupts work running in memory on a stopped thread; set by the agent service. */
  stopThread?: (threadId: string) => Promise<void>;

  constructor(private readonly database: Database = db,
    private readonly creation = new ThreadCreationRepository(database),
    private readonly invocations = new InvocationRepository(database)) {}

  async execute(context: ThreadToolContext, directive: ThreadToolDirective): Promise<ExecutedThreadTool> {
    try {
      const outcome = directive.tool === "bud_list" ? await this.listBuds(context)
        : directive.tool === "thread_start" ? await this.start(context, directive)
        : directive.tool === "thread_send" ? await this.send(context, directive)
        : directive.tool === "thread_stop" ? await this.stop(context, directive)
        : (() => { throw new ThreadToolError("unsupported_tool", "This tool is not handled here."); })();
      return threadToolResult(directive, outcome);
    } catch (error) {
      if (error instanceof ThreadToolError) return threadToolResult(directive, { error: error.code, message: error.message });
      if (error instanceof z.ZodError) {
        const issue = error.issues[0];
        return threadToolResult(directive, { error: "invalid_arguments",
          message: `Invalid arguments: ${issue?.path.join(".") || "input"}: ${issue?.message ?? "invalid"}` });
      }
      if (isModelSelectionError(error)) return threadToolResult(directive, { error: error.code, message: error.message });
      if (error instanceof InvocationError) {
        return threadToolResult(directive, { error: error.code, message: `The request was refused: ${error.code}.` });
      }
      throw error;
    }
  }

  /** The calling thread, its Bud and what it is allowed to hand out. */
  private async caller(context: ThreadToolContext) {
    const [row] = await this.database.select({ thread: threadTable, bud: budTable }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, context.threadId), eq(threadTable.createdByUserId, context.ownerUserId),
        eq(budTable.createdByUserId, context.ownerUserId), isNull(threadTable.deletedAt), isNull(budTable.deletedAt))).limit(1);
    if (!row) throw new ThreadToolError("thread_not_found", "This thread is no longer available.");
    // The calling invocation must be this thread's and this owner's, and not an
    // automation run (see the worker: those are not offered these tools).
    const [invocation] = await this.database.select({ origin: inv.origin, model: inv.model, reasoningEffort: inv.reasoningEffort })
      .from(inv).where(and(eq(inv.id, context.invocationId), eq(inv.threadId, context.threadId),
        eq(inv.createdByUserId, context.ownerUserId))).limit(1);
    if (!invocation) throw new ThreadToolError("unavailable", "Starting and messaging other threads is not available in this turn.");
    if (invocation.origin === "automation") {
      throw new ThreadToolError("automation_origin_denied", "Automated runs cannot start or message other threads.");
    }
    const source: InvocationSource = { threadId: row.thread.threadId, invocationId: context.invocationId,
      budId: row.bud.budId, budName: row.bud.name };
    return { ...row, source, invocation };
  }

  private async listBuds(context: ThreadToolContext) {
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
    return { summary: `${buds.length} Bud${buds.length === 1 ? "" : "s"}.`, data: { buds: buds.map(bud => ({
      bud_id: bud.budId, name: bud.name, this_bud: bud.budId === self.budId, listed: bud.listed,
      machines: machines.filter(machine => machine.budId === bud.budId).map(machine => ({ machine_id: machine.machineId,
        name: machine.name, status: machine.status, is_default: machine.isDefault })),
      threads: threads.filter(thread => thread.bud_id === bud.budId).map(thread => ({ thread_id: thread.thread_id,
        title: thread.title, this_thread: thread.thread_id === self.threadId,
        last_activity_at: new Date(thread.last_activity_at).toISOString() })),
    })) } };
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
      throw new ThreadToolError("depth_limit", `Threads started by agents can be nested ${MAX_AGENT_THREAD_DEPTH} deep, and this thread is already at that depth. Do the work here instead.`);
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
      throw new ThreadToolError("live_thread_limit", `${MAX_LIVE_AGENT_THREADS_PER_ROOT} threads started from this conversation are still working, which is the limit. Let one finish (thread_wait delivers its result) or stop one (thread_stop) before starting another.`);
    }
  }

  private async start(context: ThreadToolContext, directive: ThreadToolDirective) {
    const args = startSchema.parse(directive.args);
    const owner = context.ownerUserId;
    const caller = await this.caller(context);
    const fork = args.context === "fork";
    const budArg = args.bud && args.bud !== "self" && args.bud !== caller.bud.budId ? args.bud : null;

    if (fork && budArg) throw new ThreadToolError("fork_requires_same_bud", "context \"fork\" only works on this Bud. Omit bud, or use context \"fresh\".");
    if (args.machines && budArg !== "new") throw new ThreadToolError("invalid_arguments", "machines only applies with bud \"new\".");
    if (args.name && budArg !== "new") throw new ThreadToolError("invalid_arguments", "name only applies with bud \"new\".");

    let choice: BudChoice;
    if (!budArg) choice = { kind: "existing", budId: caller.bud.budId };
    else if (budArg === "clone") choice = { kind: "clone", sourceBudId: caller.bud.budId };
    else if (budArg === "new") choice = { kind: "new", name: args.name, machineIds: await this.grantedSubset(owner, caller.bud.budId, args.machines ?? []) };
    else {
      const [target] = await this.database.select({ budId: budTable.budId }).from(budTable).where(and(eq(budTable.budId, asBudId(budArg)),
        eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).limit(1);
      if (!target) throw new ThreadToolError("bud_not_found", "No such Bud. Use bud_list to see this user's Buds.");
      choice = { kind: "existing", budId: target.budId };
    }
    await this.enforceCaps(owner, caller.thread.threadId);

    const threadContext: ThreadContext = fork
      ? { kind: "fork", sourceThreadId: caller.thread.threadId, callId: directive.callId } : { kind: "fresh" };
    const [terminal] = fork ? await this.database.select({ id: terminalSessionTable.sessionId }).from(terminalSessionTable)
      .where(and(eq(terminalSessionTable.threadId, caller.thread.threadId), isNull(terminalSessionTable.closedAt))).limit(1) : [];
    const result = await this.creation.create({ owner, budId: caller.bud.budId, bud: choice, context: threadContext,
      key: `agent:${context.invocationId}:${directive.callId}`, fingerprint: creationFingerprint({ tool: "thread_start", ...args }),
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
          // A fresh thread's first input is the task it was started for; the loader labels it as such.
          metadata: fork ? { fork_call_id: directive.callId, fork_source_had_terminal: Boolean(terminal) } : { kind: THREAD_TASK_KIND } } };
    });
    if (!result) throw new ThreadToolError("not_created", "The thread could not be created.");
    const data = { thread_id: result.thread.threadId, invocation_id: result.invocation.id, bud_id: result.thread.budId,
      context: fork ? "fork" : "fresh", status: result.invocation.status,
      next: "The new thread is working on its own. Call thread_wait with this thread id (with any others you start) to have its result delivered here." };
    return { data, summary: fork ? "Forked this thread; the fork is working on the task." : "Started a new thread on the task." };
  }

  /** Machines for a new Bud, by id or name, never more than the creating Bud has. */
  private async grantedSubset(owner: string, budId: BudId, wanted: string[]): Promise<MachineId[]> {
    if (!wanted.length) return [];
    const granted = await this.database.select({ machineId: machineTable.machineId, name: machineTable.name })
      .from(budMachineTable).innerJoin(machineTable, and(eq(machineTable.machineId, budMachineTable.machineId),
        eq(machineTable.createdByUserId, owner), isNull(machineTable.deletedAt)))
      .where(and(eq(budMachineTable.budId, budId), eq(budMachineTable.createdByUserId, owner)));
    return [...new Set(wanted.map(name => {
      const match = granted.find(machine => machine.machineId === name) ?? granted.find(machine => machine.name === name);
      if (!match) throw new ThreadToolError("machine_not_granted",
        `This Bud has no machine "${name}", so it cannot give it to another Bud. Its machines: ${granted.map(machine => machine.name).join(", ") || "none"}.`);
      return match.machineId;
    }))];
  }

  /**
   * Stop another thread of this owner, as the Stop button would: its queued
   * and running work, and the threads it started with `stop_with_me`. A wait
   * on it then delivers it as canceled.
   */
  private async stop(context: ThreadToolContext, directive: ThreadToolDirective) {
    const args = stopSchema.parse(directive.args);
    const owner = context.ownerUserId;
    const caller = await this.caller(context);
    if (!UUID.test(args.thread)) throw new ThreadToolError("thread_not_found", "No such thread. Use bud_list to see thread ids.");
    if (args.thread === caller.thread.threadId) throw new ThreadToolError("self_stop", "A thread cannot stop itself; finish this turn instead.");
    const [target] = await this.database.select({ threadId: threadTable.threadId, budId: threadTable.budId }).from(threadTable)
      .where(and(eq(threadTable.threadId, args.thread), eq(threadTable.createdByUserId, owner), isNull(threadTable.deletedAt))).limit(1);
    if (!target) throw new ThreadToolError("thread_not_found", "No such thread. Use bud_list to see thread ids.");
    const stopped = await this.invocations.stopThread(owner, target.threadId);
    for (const touched of stopped.threadIds) await this.stopThread?.(touched);
    return { summary: stopped.stoppedInvocations ? "Stopped that thread's work." : "That thread had no work running.",
      data: { thread_id: target.threadId, bud_id: target.budId, stopped_invocations: stopped.stoppedInvocations,
        stopped_started_threads: stopped.threadIds.length - 1 } };
  }

  private async send(context: ThreadToolContext, directive: ThreadToolDirective) {
    const args = sendSchema.parse(directive.args);
    const owner = context.ownerUserId;
    if (!args.thread) {
      if (!args.bud) throw new ThreadToolError("invalid_arguments", "Name a thread, or a Bud to start a new thread on.");
      // A message that names a Bud and no thread starts a new thread there.
      const started = await this.start(context, { ...directive, args: { task: args.text, bud: args.bud } });
      return { ...started, summary: "Started a new thread on that Bud with this message." };
    }
    const caller = await this.caller(context);
    if (!UUID.test(args.thread)) throw new ThreadToolError("thread_not_found", "No such thread. Use bud_list to see thread ids.");
    if (args.thread === caller.thread.threadId) throw new ThreadToolError("self_send", "A thread cannot message itself.");
    const [target] = await this.database.select({ thread: threadTable, bud: budTable }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, args.thread), eq(threadTable.createdByUserId, owner),
        eq(budTable.createdByUserId, owner), isNull(threadTable.deletedAt), isNull(budTable.deletedAt))).limit(1);
    if (!target) throw new ThreadToolError("thread_not_found", "No such thread. Use bud_list to see thread ids.");
    const selection = resolveEffectiveModelSelection({ threadModel: target.thread.modelId ?? target.bud.defaultModelId,
      threadReasoning: target.thread.modelId ? target.thread.reasoningEffort : target.bud.defaultReasoningEffort,
      serviceDefaultModel: config.defaultModel });
    const admitted = await this.invocations.admit({ owner, threadId: target.thread.threadId, origin: "agent", source: caller.source,
      idempotencyKey: `agent-send:${context.invocationId}:${directive.callId}`, text: args.text,
      model: selection.model, reasoningEffort: selection.reasoningEffort });
    const [busy] = await this.database.select({ id: inv.id }).from(inv).where(and(eq(inv.threadId, target.thread.threadId),
      eq(inv.reservesThread, true), sql`${inv.id} <> ${admitted.invocation.id}`)).orderBy(desc(inv.createdAt)).limit(1);
    return { summary: busy ? "Message queued; that thread reads it when its current turn ends." : "Message sent.",
      data: { thread_id: target.thread.threadId, invocation_id: admitted.invocation.id, bud_id: target.thread.budId,
        queued_behind_current_turn: Boolean(busy), status: admitted.invocation.status,
        next: "Call thread_wait with this thread id to have the reply delivered here." } };
  }
}

/**
 * How a fork made by `thread_start` reads that call: the inherited history
 * ends with the call, and the fork's first input is its result.
 */
/** `message.metadata.kind` of the task a fresh thread was started with (`thread_start`, or `thread_send` to a Bud). */
export const THREAD_TASK_KIND = "thread_task";

export function forkCallResult(callId: string, task: string, sourceHadTerminal: boolean): string {
  return JSON.stringify({ tool: "thread_start", call_id: callId, kind: "thread", ok: true, you_are: "the new thread",
    summary: `${forkPointNote({ sourceHadTerminal })} You are the new thread this call created, not the thread that made the call. Do the task below and make your final reply the result (it is delivered to the original thread when that thread waits for it, so there is no need to send it back with thread_send); the original thread is carrying on separately.`,
    task });
}
