import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db, type Database } from "../db/client.js";
import {
  agentContextCheckpointTable,
  llmCallTable,
  messageTable,
  terminalSessionTable,
  threadTable,
  type MachineId,
} from "../db/schema.js";
import { modelContextMessageCreatedAt, modelContextMessageVisible } from "./model-context-order.js";

type Reader = Pick<Database, "select">;

/**
 * How a forked thread reaches its source: which thread, and the point in it
 * the fork was made at. Fixed when the fork is created and never changed, so
 * the inherited part of the conversation is the same on every request.
 */
export type ForkLink = {
  sourceThreadId: string;
  /**
   * Last model-visible message of the source at the fork point; null when it
   * had none. Timestamps are PostgreSQL text, not `Date`: rows carry
   * microseconds, and a boundary rounded to milliseconds would fall before
   * the very row it names.
   */
  messageCreatedAt: string | null;
  messageId: string | null;
  /** Last completed provider call of the source at the fork point; null when it had none. */
  llmCallCreatedAt: string | null;
  llmCallId: string | null;
  /** The source's checkpoint in effect at the fork point; null when it had not compacted. */
  sourceCheckpointId: string | null;
  /** Whether the source had a terminal, which decides what the fork is told about terminals. */
  sourceHadTerminal: boolean;
  /**
   * Set when an agent forked its own thread with `thread_start`. The inherited
   * history ends with that call, so the fork's first input is replayed as the
   * call's result and carries the fork note; no separate note is emitted.
   */
  callId?: string | null;
};

/** What `insertThread` stores for a fork, beyond the link itself. */
export type ForkPoint = ForkLink & {
  terminalMachineId: MachineId | null;
  terminalCwd: string | null;
  /**
   * The Bud content commit on the source's checkpoint; null when it has no
   * checkpoint or the checkpoint recorded none. The fork starts on the source's
   * revision, which is this or else the source's own starting commit.
   */
  sourceCheckpointBudCommit: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The fork link of `threadId`, or null when it is not a fork. Reads a soft-deleted source's link too. */
export async function getForkLink(threadId: string): Promise<ForkLink | null> {
  if (!UUID.test(threadId)) return null;
  const thread = await db.query.threadTable.findFirst({
    where: eq(threadTable.threadId, threadId),
    columns: {
      forkedFromThreadId: true,
      forkMessageId: true,
      forkLlmCallId: true,
      forkSourceCheckpointId: true,
      forkTerminalMachineId: true,
      forkTerminalCwd: true,
      forkCallId: true,
    },
    extras: {
      forkMessageAt: sql<string | null>`${threadTable.forkMessageCreatedAt}::text`.as("fork_message_at"),
      forkLlmCallAt: sql<string | null>`${threadTable.forkLlmCallCreatedAt}::text`.as("fork_llm_call_at"),
    },
  });
  if (!thread?.forkedFromThreadId) return null;
  return {
    sourceThreadId: thread.forkedFromThreadId,
    messageCreatedAt: thread.forkMessageAt ?? null,
    messageId: thread.forkMessageId ?? null,
    llmCallCreatedAt: thread.forkLlmCallAt ?? null,
    llmCallId: thread.forkLlmCallId ?? null,
    sourceCheckpointId: thread.forkSourceCheckpointId ?? null,
    sourceHadTerminal: Boolean(thread.forkTerminalMachineId || thread.forkTerminalCwd),
    callId: thread.forkCallId ?? null,
  };
}

/**
 * The current end of `sourceThreadId`, as a fork point. Call inside the
 * transaction that inserts the fork, with the source row locked, so the
 * boundary and the checkpoint describe one moment.
 *
 * Only completed provider calls count. A call still in flight is recorded
 * after the fork exists, and so falls after the boundary by its timestamp.
 */
export async function captureForkPoint(tx: Reader, sourceThreadId: string): Promise<ForkPoint> {
  const [message] = await tx
    .select({ messageId: messageTable.messageId, createdAt: sql<string>`(${modelContextMessageCreatedAt})::text` })
    .from(messageTable)
    .where(and(eq(messageTable.threadId, sourceThreadId), modelContextMessageVisible))
    .orderBy(desc(modelContextMessageCreatedAt), desc(messageTable.messageId))
    .limit(1);
  const [llmCall] = await tx
    .select({ llmCallId: llmCallTable.llmCallId, createdAt: sql<string>`${llmCallTable.createdAt}::text` })
    .from(llmCallTable)
    .where(and(eq(llmCallTable.threadId, sourceThreadId), eq(llmCallTable.status, "completed")))
    .orderBy(desc(llmCallTable.createdAt), desc(llmCallTable.llmCallId))
    .limit(1);
  const [checkpoint] = await tx
    .select({ checkpointId: agentContextCheckpointTable.checkpointId, budCommit: agentContextCheckpointTable.budCommit })
    .from(agentContextCheckpointTable)
    .where(and(
      eq(agentContextCheckpointTable.threadId, sourceThreadId),
      eq(agentContextCheckpointTable.status, "completed"),
    ))
    .orderBy(desc(agentContextCheckpointTable.createdAt), desc(agentContextCheckpointTable.checkpointId))
    .limit(1);
  // The source's default terminal, if it has one open: where the fork's own
  // first terminal starts. Nothing is opened here.
  const [terminal] = await tx
    .select({ machineId: terminalSessionTable.machineId, cwd: terminalSessionTable.cwd })
    .from(terminalSessionTable)
    .where(and(eq(terminalSessionTable.threadId, sourceThreadId), isNull(terminalSessionTable.closedAt)))
    .orderBy(desc(terminalSessionTable.isDefault), terminalSessionTable.createdAt, terminalSessionTable.sessionId)
    .limit(1);
  return {
    sourceThreadId,
    messageCreatedAt: message?.createdAt ?? null,
    messageId: message?.messageId ?? null,
    llmCallCreatedAt: llmCall?.createdAt ?? null,
    llmCallId: llmCall?.llmCallId ?? null,
    sourceCheckpointId: checkpoint?.checkpointId ?? null,
    sourceHadTerminal: Boolean(terminal),
    terminalMachineId: terminal?.machineId ?? null,
    terminalCwd: terminal?.cwd ?? null,
    sourceCheckpointBudCommit: checkpoint?.budCommit ?? null,
  };
}

/**
 * What the model is told at the fork point. It follows everything shared with
 * the source, so it never changes the request prefix the source would send.
 * A source with no terminal gets no mention of terminals.
 */
export function forkPointNote(fork: Pick<ForkLink, "sourceHadTerminal">): string {
  const base = "This thread was forked from another thread at this point. The conversation above is inherited from that thread; from here on this is a separate thread, and nothing done here appears in the original.";
  return fork.sourceHadTerminal
    ? `${base} Terminals do not carry over: handles used above (such as t1) are not open in this thread, any terminal opened here is new, and earlier shell state (working directory changes, environment variables, running processes) is not present in it.`
    : base;
}
