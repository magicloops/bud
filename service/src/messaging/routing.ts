import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { budTable, threadTable } from "../db/schema.js";
import { InvocationRepository } from "../agent/invocation-repository.js";
import { config } from "../config.js";
import { resolveEffectiveModelSelection } from "../llm/index.js";
import { MessagingError } from "./config.js";

export type MessagingTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Resolve the owned binding, including a deleted chat, without restoring it. */
export async function resolveMessagingBinding(tx: MessagingTransaction, owner: string, threadId: string) {
  const [row] = await tx.select({ thread: threadTable, tenantId: budTable.tenantId }).from(threadTable)
    .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
    .where(and(eq(threadTable.threadId, threadId), eq(threadTable.createdByUserId, owner),
      eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).for("share").limit(1);
  if (!row) throw new MessagingError("imessage_not_found");
  return row;
}

/** Migration seam: channel identity is stable; Bud/Machine execution belongs here. */
export async function resolveMessagingThread(tx: MessagingTransaction, owner: string, threadId: string) {
  const row = await resolveMessagingBinding(tx, owner, threadId);
  if (row.thread.deletedAt) throw new MessagingError("imessage_not_found");
  return row;
}

export async function admitMessagingText(database: Database, tx: MessagingTransaction, input: {
  owner: string; threadId: string; connectionId: string; providerMessageId: string; sourceKey: string; text: string;
}) {
  const { thread } = await resolveMessagingThread(tx, input.owner, input.threadId);
  const selection = resolveEffectiveModelSelection({ threadModel: thread.modelId, threadReasoning: thread.reasoningEffort,
    serviceDefaultModel: config.defaultModel, allowRetiredFallback: true, validateAvailability: false });
  return new InvocationRepository(database).admitInTransaction(tx, {
    owner: input.owner, threadId: thread.threadId, origin: "human", idempotencyKey: input.sourceKey,
    text: input.text, model: selection.model, reasoningEffort: selection.reasoningEffort,
    metadata: { channel: "imessage", messaging_connection_id: input.connectionId,
      provider_message_id: input.providerMessageId, model: selection.model, reasoning_effort: selection.reasoningEffort,
      model_selection_source: selection.source },
  });
}
