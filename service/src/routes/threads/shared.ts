import { serializeMessageView } from "../../agent/message-view.js";
import { Buffer } from "node:buffer";
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { config } from "../../config.js";
import { db } from "../../db/client.js";
import { messageTable, threadTable } from "../../db/schema.js";
import { getAuthorizedThread, requireViewer } from "../../auth/session.js";
import {
  getCatalogEntry,
  isModelSelectionError,
  resolveEffectiveModelSelection,
  type EffectiveModelSelection,
  type ReasoningLevel,
} from "../../llm/index.js";
import {
  hasHealthyBudLocalDs4Capability,
  isDs4ProductModel,
  parseBudLocalModelId,
  listBudLocalGenericModels,
} from "../../llm/local-llm-capabilities.js";
import { asBudId, type BudId } from "../../db/schema.js";
import { listGrantedMachines } from "../../machines/grants.js";

type AuthorizedThreadAccess = {
  viewer: NonNullable<Awaited<ReturnType<typeof requireViewer>>>;
  thread: NonNullable<Awaited<ReturnType<typeof getAuthorizedThread>>>;
};

type SerializedThread = {
  thread_id: string;
  bud_id: string;
  title: string | null;
  created_at: Date;
  last_activity_at: Date;
  last_conversation_at: Date;
  last_message_preview: string | null;
  message_count: number;
  pinned: boolean;
  archived: boolean;
  model: string | null;
  reasoning_effort: string | null;
  effective_model: string;
  effective_reasoning_effort: ReasoningLevel;
  model_selection_source: "thread" | "service_default";
  model_warning: string | null;
  /** The thread this one was forked from; null for a thread that is not a fork. */
  forked_from_thread_id: string | null;
  /** The thread whose agent started this one; null when a person did. */
  created_by_thread_id: string | null;
  /** False keeps the thread out of lists, the feed, unseen counts and push. */
  listed: boolean;
};


export const ForkThreadSchema = z.object({
  creation_key: z.string().min(1).max(128).optional(),
}).strict();

export const BrowserViewportSchema = z.object({
  width: z.number().int().min(240).max(2560),
  height: z.number().int().min(160).max(2560),
}).strict();

export const CreateMessageSchema = z.object({
  browser_viewport: BrowserViewportSchema.optional(),
  text: z.string().min(1),
  client_id: z.string().uuid().optional(),
  cwd: z.string().optional(),
  model: z.string().min(1).nullable().optional(),
  reasoning_effort: z.string().min(1).nullable().optional(),
});

export const CreateThreadSchema = z.object({
  bud_id: z.string().min(1).transform(asBudId),
  title: z.string().optional(),
  model: z.string().min(1).nullable().optional(),
  reasoning_effort: z.string().min(1).nullable().optional(),
  creation_key: z.string().min(1).max(128).optional(),
  opening_message: CreateMessageSchema.optional(),
}).refine(body => !body.opening_message || !!body.creation_key, {
  message: "creation_key is required with opening_message", path: ["creation_key"],
});

export const UpdateThreadModelPreferenceSchema = z.object({
  model: z.string().min(1).nullable().optional(),
  reasoning_effort: z.string().min(1).nullable().optional(),
});

export const MarkThreadReadSchema = z.object({
  last_seen_message_id: z.string().uuid(),
});

export const ThreadParamsSchema = z.object({
  threadId: z.string().uuid()
});

export const ThreadListQuerySchema = z.object({
  bud_id: z.string().min(1).transform(asBudId).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(2048).optional(),
}).strict();

export const StreamResumeQuerySchema = z.object({
  after: z.string().min(1).optional(),
  last_event_id: z.string().min(1).optional(),
}).refine((value) => !(value.after && value.last_event_id), {
  message: "after and last_event_id cannot both be set",
});

export const MessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  before: z.string().min(1).optional(),
  after: z.string().min(1).optional(),
}).refine((value) => !(value.before && value.after), {
  message: "before and after cannot both be set",
});

export const TerminalEnsureBodySchema = z
  .object({
    shell: z.string().optional(),
    cwd: z.string().optional(),
    cols: z.number().int().positive().optional(),
    rows: z.number().int().positive().optional()
  })
  .partial();

export const TerminalResizeBodySchema = z.object({
  cols: z.number().int().positive().min(1).max(500),
  rows: z.number().int().positive().min(1).max(200)
});

export const TerminalInputBodySchema = z.object({
  input: z.string().min(1),
  // Grid-sync predictive echo (proto §6.8.3): client-minted monotonic
  // sequence; forwarded to the daemon as terminal_input.input_seq so grid
  // frames can ack it via applied_input_seq.
  seq: z.number().int().nonnegative().optional()
});

export function serializeThread(row: typeof threadTable.$inferSelect): SerializedThread {
  const modelSelection = serializeThreadModelSelection(row);
  return {
    thread_id: row.threadId,
    bud_id: row.budId,
    title: row.title,
    created_at: row.createdAt,
    last_activity_at: row.lastActivityAt,
    last_conversation_at: row.lastConversationAt,
    last_message_preview: row.lastMessagePreview,
    message_count: row.messageCount,
    pinned: row.pinned,
    archived: row.archived,
    ...modelSelection,
    forked_from_thread_id: row.forkedFromThreadId ?? null,
    created_by_thread_id: row.createdByThreadId ?? null,
    listed: row.listed ?? true,
  };
}

export function serializeThreadModelSelection(row: {
  modelId?: string | null;
  reasoningEffort?: string | null;
}): Pick<
  SerializedThread,
  | "model"
  | "reasoning_effort"
  | "effective_model"
  | "effective_reasoning_effort"
  | "model_selection_source"
  | "model_warning"
> {
  if (row.modelId && parseBudLocalModelId(row.modelId) && !getCatalogEntry(row.modelId)) {
    return { model: row.modelId, reasoning_effort: row.reasoningEffort ?? null,
      effective_model: row.modelId, effective_reasoning_effort: (row.reasoningEffort ?? "none") as ReasoningLevel,
      model_selection_source: "thread", model_warning: "The selected local model is currently unavailable; no cloud fallback is enabled." };
  }
  const selection = resolveEffectiveModelSelection({
    threadModel: row.modelId ?? null,
    threadReasoning: row.reasoningEffort ?? null,
    serviceDefaultModel: config.defaultModel,
    validateAvailability: false,
  });

  return {
    model_warning: selection.fallbackFrom ? `${selection.fallbackFrom} unavailable — using ${selection.model}` : null,
    model: row.modelId ?? null,
    reasoning_effort: row.reasoningEffort ?? null,
    effective_model: selection.model,
    effective_reasoning_effort: selection.reasoningEffort,
    model_selection_source: selection.source === "thread" ? "thread" : "service_default",
  };
}

export function toModelSelectionMetadata(
  selection: Pick<EffectiveModelSelection, "model" | "reasoningEffort" | "source" | "fallbackFrom" | "reasoningAdjusted">,
): Record<string, unknown> {
  return {
    model: selection.model,
    reasoning_effort: selection.reasoningEffort,
    model_selection_source: selection.source,
    ...(selection.fallbackFrom ? { model_fallback_from: selection.fallbackFrom, reasoning_adjusted: selection.reasoningAdjusted ?? false } : {}),
  };
}

export function sendModelSelectionError(reply: FastifyReply, error: unknown): boolean {
  if (!isModelSelectionError(error)) {
    return false;
  }

  const bodyPayload: Record<string, unknown> = {
    error: error.code,
    message: error.message,
    model: error.model,
  };
  if ("supportedValues" in error) {
    bodyPayload.supported_values = error.supportedValues;
  }
  reply.code(400).send(bodyPayload);
  return true;
}

export async function sendLocalModelAvailabilityError(
  reply: FastifyReply,
  args: { budId: BudId; model: string },
): Promise<boolean> {
  // Only local models depend on a machine; a cloud model needs no lookup.
  const needsMachine = parseBudLocalModelId(args.model) !== null ||
    (isDs4ProductModel(args.model) && !config.ds4DirectBaseUrl);
  if (!needsMachine) {
    return false;
  }
  const machines = await listGrantedMachines(args.budId);
  // A machine-local id names the machine that serves it. Reject a machine this
  // Bud has not been granted outright (security-relevant: a thread must not
  // select a model on a machine its Bud cannot use), then require that
  // machine to be online and actually serving the id.
  const local = parseBudLocalModelId(args.model);
  if (local) {
    const machine = machines.find((candidate) => candidate.machineId === local.machineId);
    if (!machine) {
      reply.code(424).send({
        error: "local_model_unavailable",
        message: "This local model is served by a machine this Bud cannot use",
        model: args.model,
        bud_id: args.budId,
      });
      return true;
    }
    const served =
      machine.status === "online" &&
      listBudLocalGenericModels(machine.capabilities).some(
        (model) => model.id === local.servedModelId,
      );
    if (served) {
      return false;
    }
    reply.code(424).send({
      error: "local_model_unavailable",
      message: "The machine is not currently serving the selected local model",
      model: args.model,
      bud_id: args.budId,
      machine_id: machine.machineId,
    });
    return true;
  }

  if (!isDs4ProductModel(args.model)) {
    return false;
  }
  if (config.ds4DirectBaseUrl) {
    return false;
  }

  // Machine-local ds4 runs on the Bud's default machine.
  const fallback = machines.find((machine) => machine.isDefault);
  if (fallback?.status === "online" && hasHealthyBudLocalDs4Capability(fallback.capabilities)) {
    return false;
  }

  reply.code(424).send({
    error: "local_model_unavailable",
    message: "Machine-local ds4 is not available for this Bud",
    model: args.model,
    bud_id: args.budId,
  });
  return true;
}

export function serializeMessage(row: typeof messageTable.$inferSelect) {
  return { ...serializeMessageView(row), client_id: row.clientId, created_at: row.createdAt };
}

const MessageCursorSchema = z.object({
  v: z.literal(2),
  thread_id: z.string().uuid(),
  created_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  message_id: z.string().uuid(),
}).strict();

export type MessageCursor = { createdAt: string; messageId: string; threadId: string };

// Separate SQL text selection: neither pg nor Drizzle may map this through Date.
export const messageCursorTimestamp = sql<string>`to_char(${messageTable.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export function encodeMessageCursor(row: { cursorTimestamp: string; messageId: string; threadId: string }): string {
  return Buffer.from(JSON.stringify({ v: 2, thread_id: row.threadId,
    created_at: row.cursorTimestamp, message_id: row.messageId })).toString("base64url");
}

export function decodeMessageCursor(value: string, threadId?: string): MessageCursor | null {
  try {
    if (value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const parsed = MessageCursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf-8")));
    // Date is used ONLY to validate the calendar, never as the SQL boundary.
    const millis = parsed.created_at.slice(0, 23) + "Z";
    if (new Date(millis).toISOString() !== millis || parsed.created_at.startsWith("0000") ||
        (threadId !== undefined && parsed.thread_id !== threadId)) return null;
    return { createdAt: parsed.created_at, messageId: parsed.message_id, threadId: parsed.thread_id };
  } catch { return null; }
}

export function olderThanMessageCursor(cursor: MessageCursor) {
  return sql`(${messageTable.createdAt}, ${messageTable.messageId}) < (${cursor.createdAt}::timestamptz, ${cursor.messageId}::uuid)`;
}

export function newerThanMessageCursor(cursor: MessageCursor) {
  return sql`(${messageTable.createdAt}, ${messageTable.messageId}) > (${cursor.createdAt}::timestamptz, ${cursor.messageId}::uuid)`;
}

export async function requireAuthorizedThreadAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  threadId: string,
): Promise<AuthorizedThreadAccess | null> {
  const viewer = await requireViewer(request, reply);
  if (!viewer) {
    return null;
  }

  const thread = await getAuthorizedThread(viewer, threadId);
  if (!thread) {
    reply.code(404).send({ error: "thread_not_found" });
    return null;
  }

  return { viewer, thread };
}

export function readLastEventId(request: FastifyRequest, queryValue?: string): string | null {
  if (queryValue) {
    return queryValue;
  }

  const header = request.headers["last-event-id"];
  if (Array.isArray(header)) {
    return header[0] ?? null;
  }

  return typeof header === "string" && header.length > 0 ? header : null;
}

export async function findOwnedUserMessageByClientId(
  threadId: string,
  userId: string,
  clientId: string,
): Promise<typeof messageTable.$inferSelect | null> {
  const [message] = await db
    .select()
    .from(messageTable)
    .where(
      and(
        eq(messageTable.threadId, threadId),
        eq(messageTable.createdByUserId, userId),
        eq(messageTable.role, "user"),
        eq(messageTable.clientId, clientId),
      ),
    )
    .limit(1);

  return message ?? null;
}

export function isUniqueViolation(error: unknown): error is { code: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}
