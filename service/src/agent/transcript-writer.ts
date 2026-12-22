import { serializeMessageView } from "./message-view.js";
import { db, type Database } from "../db/client.js";
import { takeBrowserCliImages } from "./browser-cli.js";
import { recordThreadAttentionMetadata, recordThreadMessageMetadata } from "../db/thread-metadata.js";
import { budTable, messageTable, pushNotificationOutboxTable, threadTable } from "../db/schema.js";
import type { AgentRuntimeStateManager } from "../runtime/agent-runtime-state.js";
import { ulid } from "ulid";
import { eq, sql } from "drizzle-orm";
import {
  buildAgentMessageTiming,
  buildToolArgs,
  type AgentMessageTiming,
  type AgentToolCallDirective,
  type ExecutedAgentTool,
  type ToolExecutionTiming,
  serializeAgentMessageTiming,
} from "./contracts.js";
import { buildAssistantPreviewBody, buildNotificationTitle } from "../notifications/index.js";
import type {
  AssistantMessagePhase,
  CanonicalProviderId,
  ModelSelectionSource,
  ReasoningLevel,
} from "../llm/index.js";
import type { TerminalPathContext } from "../runtime/terminal-session-manager.js";
import type { TerminalVisibilityMetadata } from "../terminal/freshness.js";
import { ASK_USER_QUESTIONS_TOOL } from "./user-question-contracts.js";

type PersistedAgentMessage = {
  messageId: string;
  clientId: string | null;
  role: string;
  displayRole: string | null;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
};

export type SerializedAgentMessage = ReturnType<typeof serializeMessageView>;

type AgentMessageModelSelection = {
  model: string;
  reasoningEffort: ReasoningLevel;
  source: ModelSelectionSource;
};

export class AgentTranscriptWriter {
  private readonly runtime: AgentRuntimeStateManager;

  constructor(runtime: AgentRuntimeStateManager) {
    this.runtime = runtime;
  }

  emitToolCall(
    threadId: string,
    turnId: string,
    directive: AgentToolCallDirective,
    clientId: string,
    startedAt: Date,
  ): {
    modelArgs: Record<string, unknown>;
    clientArgs: Record<string, unknown>;
    cursor: string;
  } {
    const modelArgs = buildToolArgs(directive);
    const clientArgs = modelArgs;
    const cursor = this.runtime.emit(threadId, {
      event: "agent.tool_call",
      data: {
        turn_id: turnId,
        client_id: clientId,
        call_id: directive.callId,
        name: directive.tool,
        args: clientArgs,
        started_at: startedAt.toISOString(),
      },
    });

    const pendingTool = {
      client_id: clientId,
      call_id: directive.callId,
      name: directive.tool,
      args: clientArgs,
      started_at: startedAt.toISOString(),
    };

    if (directive.tool === ASK_USER_QUESTIONS_TOOL) {
      this.runtime.setPendingUserQuestions(threadId, pendingTool, cursor);
    } else if (directive.tool === "terminal.wait") {
      this.runtime.setPendingTerminalWait(threadId, pendingTool, cursor);
    } else {
      this.runtime.setPendingTool(threadId, pendingTool, cursor);
    }

    return { modelArgs, clientArgs, cursor };
  }

  // A pending handoff reveals Browser. It is a UI event, independent of the
  // terminal call (if any) whose result will be paired on return.
  emitBrowserHandoff(threadId: string, turnId: string, handoff: {
    handoff_id: string; viewer_path: string; client_id: string; call_id: string; reason: string;
  }, startedAt = new Date()): void {
    const pendingTool = { client_id: handoff.client_id, call_id: handoff.call_id, name: "browser_request_handoff",
      args: { ...handoff }, started_at: startedAt.toISOString() };
    const cursor = this.runtime.emit(threadId, { event: "agent.tool_call", data: { turn_id: turnId, ...pendingTool } });
    this.runtime.setPendingUserQuestions(threadId, pendingTool, cursor);
  }

  emitAppPermissionRequest(threadId: string, turnId: string, callId: string, clientId: string, startedAt: Date, request: Record<string, unknown>): void {
    const pendingTool = { client_id: clientId, call_id: callId, name: "data_request_api_key",
      args: request, started_at: startedAt.toISOString() };
    const cursor = this.runtime.emit(threadId, { event: "agent.tool_call", data: { turn_id: turnId, ...pendingTool } });
    this.runtime.setPendingUserQuestions(threadId, pendingTool, cursor);
  }

  emitSourceRequest(threadId: string, turnId: string, callId: string, clientId: string, startedAt: Date, request: Record<string, unknown>): void {
    const pendingTool = { client_id: clientId, call_id: callId, name: "data_source_request",
      args: request, started_at: startedAt.toISOString() };
    const cursor = this.runtime.emit(threadId, { event: "agent.tool_call", data: { turn_id: turnId, ...pendingTool } });
    this.runtime.setPendingUserQuestions(threadId, pendingTool, cursor);
  }

  emitAutomationProposal(threadId: string, turnId: string, callId: string, clientId: string, startedAt: Date, proposal: Record<string, unknown>): void {
    const pendingTool = { client_id: clientId, call_id: callId, name: "automations_request_activation",
      args: proposal, started_at: startedAt.toISOString() };
    const cursor = this.runtime.emit(threadId, { event: "agent.tool_call", data: { turn_id: turnId, ...pendingTool } });
    this.runtime.setPendingUserQuestions(threadId, pendingTool, cursor);
  }

  emitBootstrapProposal(threadId: string, turnId: string, callId: string, clientId: string, startedAt: Date, proposal: Record<string, unknown>): void {
    const pendingTool = { client_id: clientId, call_id: callId, name: "automations_request_existing_contacts",
      args: proposal, started_at: startedAt.toISOString() };
    const cursor = this.runtime.emit(threadId, { event: "agent.tool_call", data: { turn_id: turnId, ...pendingTool } });
    this.runtime.setPendingUserQuestions(threadId, pendingTool, cursor);
  }

  async recordToolResult(args: {
    threadId: string;
    turnId: string;
    execution: ExecutedAgentTool;
    terminalInvocation?: { id: string; fence: number; workerId: string };
    clientId: string;
    timing: ToolExecutionTiming;
    modelSelection: AgentMessageModelSelection;
    ownerUserId?: string | null;
    llmCallId?: string | null;
    pathContextBefore?: TerminalPathContext | null;
    pathContextAfter?: TerminalPathContext | null;
    terminalVisibility?: TerminalVisibilityMetadata | null;
  }): Promise<{ payload: Record<string, unknown>; message: SerializedAgentMessage; cursor: string; published: ExecutedAgentTool }> {
    const {
      threadId,
      turnId,
      execution,
      clientId,
      timing,
      modelSelection,
      ownerUserId,
      llmCallId,
      pathContextBefore,
      pathContextAfter,
      terminalVisibility,
    } = args;
    const serializedTiming = serializeAgentMessageTiming(timing);
    const persist = (database: Pick<Database, "insert">, payload: Record<string, unknown>) => {
      const persistedMetadata = {
        ...payload,
        turn_id: turnId,
        ...serializedTiming,
        ...serializeModelSelectionMetadata(modelSelection),
        ...(llmCallId ? { llm_call_id: llmCallId } : {}),
        ...(pathContextBefore ? { path_context_before: pathContextBefore } : {}),
        ...(pathContextAfter ? { path_context_after: pathContextAfter } : {}),
        ...(terminalVisibility ? { terminal_visibility: terminalVisibility } : {}),
      };
      return database
        .insert(messageTable)
        .values({
          clientId,
          threadId,
          role: "tool",
          displayRole: "Tool",
          content: JSON.stringify(payload),
          createdByUserId: ownerUserId ?? undefined,
          metadata: persistedMetadata,
        })
        .returning({
          messageId: messageTable.messageId,
          clientId: messageTable.clientId,
          role: messageTable.role,
          displayRole: messageTable.displayRole,
          content: messageTable.content,
          metadata: messageTable.metadata,
          createdAt: messageTable.createdAt,
        });
    };
    const { terminalInvocation } = args;
    const publication = "publication" in execution ? execution.publication : undefined;
    const { payload, toolMessage, published } = publication || (terminalInvocation && ownerUserId)
      ? await db.transaction(async tx => {
        // Publication is the transcript commit. The event, provider ledger
        // and next model input all consume this same authorized result.
        const published = publication && (publication.owner !== ownerUserId || !await publication.check(tx))
          ? publication.withheld : execution;
        const images = terminalInvocation && ownerUserId
          ? await takeBrowserCliImages(tx, terminalInvocation, threadId, ownerUserId) : [];
        const payload = images.length ? { ...published.payload, browser_cli_images: images } : published.payload;
        const [toolMessage] = await persist(tx, payload);
        return { payload, toolMessage, published };
      })
      : { payload: execution.payload, toolMessage: (await persist(db, execution.payload))[0], published: execution };

    await recordThreadMessageMetadata(threadId, published.summary);

    const serializedMessage = this.serializePersistedMessage(toolMessage);
    const cursor = this.runtime.emit(threadId, {
      event: "agent.tool_result",
      data: {
        turn_id: turnId,
        client_id: clientId,
        call_id: execution.directive.callId,
        message_id: serializedMessage.message_id,
        name: execution.directive.tool,
        summary: published.summary,
        output_truncation_reason: execution.outputTruncationReason,
        ...serializedTiming,
        message: serializedMessage,
      },
    });

    this.runtime.markThinking(threadId, cursor);

    return {
      payload,
      message: serializedMessage,
      published,
      cursor,
    };
  }

  async recordFinalAssistant(args: {
    threadId: string;
    turnId: string;
    message: string;
    status: "succeeded" | "failed";
    clientId: string;
    modelSelection: AgentMessageModelSelection;
    ownerUserId?: string | null;
    llmCallId?: string | null;
    pathContext?: TerminalPathContext | null;
    timing?: AgentMessageTiming | null;
  }): Promise<SerializedAgentMessage> {
    const {
      threadId,
      turnId,
      message,
      status,
      clientId,
      modelSelection,
      ownerUserId,
      llmCallId,
      pathContext,
      timing,
    } = args;
    const serializedTiming = serializeAgentMessageTiming(resolveAgentMessageTiming(timing));
    const assistantMessage = await db.transaction(async (tx) => {
      const [insertedMessage] = await tx
        .insert(messageTable)
        .values({
          clientId,
          threadId,
          role: "assistant",
          displayRole: "Bud Agent",
          content: message,
          createdByUserId: ownerUserId ?? undefined,
          metadata: {
            status,
            turn_id: turnId,
            segment_kind: "final",
            assistant_phase: "final_answer",
            ...serializedTiming,
            ...(llmCallId ? { llm_call_id: llmCallId } : {}),
            ...(pathContext ? { path_context: pathContext } : {}),
            attention_kind: "assistant_completed",
            ...serializeModelSelectionMetadata(modelSelection),
          },
        })
        .returning({
          messageId: messageTable.messageId,
          clientId: messageTable.clientId,
          role: messageTable.role,
          displayRole: messageTable.displayRole,
          content: messageTable.content,
          metadata: messageTable.metadata,
          createdAt: messageTable.createdAt,
        });

      await recordThreadMessageMetadata(threadId, message, tx);
      await recordThreadAttentionMetadata(
        {
          threadId,
          messageId: insertedMessage.messageId,
          messageCreatedAt: insertedMessage.createdAt,
          kind: "assistant_completed",
        },
        tx,
      );

      const [threadInfo] = await tx
        .select({
          budId: threadTable.budId,
          threadTitle: threadTable.title,
          threadOwnerUserId: threadTable.createdByUserId,
          budName: budTable.name,
          listed: sql<boolean>`${threadTable.listed} and ${budTable.listed}`,
        })
        .from(threadTable)
        .innerJoin(budTable, eq(threadTable.budId, budTable.budId))
        .where(eq(threadTable.threadId, threadId))
        .limit(1);

      const budLabel = threadInfo?.budName ?? "Bud";
      const title = buildNotificationTitle(threadInfo?.threadTitle ?? null, budLabel);
      const body = buildAssistantPreviewBody(message);
      const notificationUserId = ownerUserId ?? threadInfo?.threadOwnerUserId ?? null;
      const payload = {
        kind: "assistant_completed",
        thread_id: threadId,
        message_id: insertedMessage.messageId,
        client_id: insertedMessage.clientId,
        bud_id: threadInfo?.budId ?? null,
        sent_at: insertedMessage.createdAt.toISOString(),
      } satisfies Record<string, unknown>;

      // An unlisted thread does not notify: the thread that started it reports the result.
      if (notificationUserId && threadInfo?.listed !== false) {
        await tx.insert(pushNotificationOutboxTable).values({
          notificationId: ulid(),
          userId: notificationUserId,
          threadId,
          messageId: insertedMessage.messageId,
          kind: "assistant_completed",
          status: "pending",
          dedupeKey: `user:${notificationUserId}:thread:${threadId}:message:${insertedMessage.messageId}:kind:assistant_completed`,
          collapseKey: `thread:${threadId}`,
          title,
          body,
          payload,
          createdByUserId: notificationUserId,
        });
      }

      return insertedMessage;
    });

    const serializedMessage = this.serializePersistedMessage(assistantMessage);
    const cursor = this.runtime.emit(threadId, {
      event: "agent.message",
      data: {
        turn_id: turnId,
        client_id: clientId,
        message_id: serializedMessage.message_id,
        text: message,
        message: serializedMessage,
      },
    });

    this.runtime.clearDraftAssistant(threadId, cursor);
    this.runtime.emit(threadId, {
      event: "final",
      data: {
        turn_id: turnId,
        status,
        text: message,
        message_id: serializedMessage.message_id,
      },
    });

    return serializedMessage;
  }

  async recordAssistantTextSegment(args: {
    threadId: string;
    turnId: string;
    message: string;
    clientId: string;
    segmentKind: "intermediate" | "final";
    modelSelection: AgentMessageModelSelection;
    ownerUserId?: string | null;
    llmCallId?: string | null;
    followedByToolCall?: boolean;
    pathContext?: TerminalPathContext | null;
    timing?: AgentMessageTiming | null;
  }): Promise<SerializedAgentMessage> {
    const {
      threadId,
      turnId,
      message,
      clientId,
      segmentKind,
      modelSelection,
      ownerUserId,
      llmCallId,
      followedByToolCall,
      pathContext,
      timing,
    } = args;
    const serializedTiming = serializeAgentMessageTiming(resolveAgentMessageTiming(timing));
    const [insertedMessage] = await db
      .insert(messageTable)
      .values({
        clientId,
        threadId,
        role: "assistant",
        displayRole: "Bud Agent",
        content: message,
        createdByUserId: ownerUserId ?? undefined,
        metadata: {
          status: "succeeded",
          turn_id: turnId,
          segment_kind: segmentKind,
          assistant_phase: assistantPhaseForSegment(segmentKind),
          ...serializedTiming,
          ...(llmCallId ? { llm_call_id: llmCallId } : {}),
          ...(followedByToolCall ? { followed_by_tool_call: true } : {}),
          ...(pathContext ? { path_context: pathContext } : {}),
          ...serializeModelSelectionMetadata(modelSelection),
        },
      })
      .returning({
        messageId: messageTable.messageId,
        clientId: messageTable.clientId,
        role: messageTable.role,
        displayRole: messageTable.displayRole,
        content: messageTable.content,
        metadata: messageTable.metadata,
        createdAt: messageTable.createdAt,
      });

    await recordThreadMessageMetadata(threadId, message);

    const serializedMessage = this.serializePersistedMessage(insertedMessage);
    const cursor = this.runtime.emit(threadId, {
      event: "agent.message",
      data: {
        turn_id: turnId,
        client_id: clientId,
        message_id: serializedMessage.message_id,
        text: message,
        message: serializedMessage,
      },
    });

    this.runtime.clearDraftAssistant(threadId, cursor);
    return serializedMessage;
  }

  async recordReasoningSegment(args: {
    threadId: string;
    turnId: string;
    clientId: string;
    text: string;
    llmCallId: string;
    index: number;
    stepIndex: number;
    provider: CanonicalProviderId;
    providerModel: string;
    startedAt: Date;
    finishedAt: Date;
    modelSelection: AgentMessageModelSelection;
    ownerUserId?: string | null;
  }): Promise<SerializedAgentMessage> {
    const {
      threadId,
      turnId,
      clientId,
      text,
      llmCallId,
      index,
      stepIndex,
      provider,
      providerModel,
      startedAt,
      finishedAt,
      modelSelection,
      ownerUserId,
    } = args;
    const serializedTiming = serializeAgentMessageTiming(
      buildAgentMessageTiming(startedAt, finishedAt),
    );
    const [insertedMessage] = await db
      .insert(messageTable)
      .values({
        clientId,
        threadId,
        role: "reasoning",
        displayRole: "Reasoning",
        content: text,
        createdByUserId: ownerUserId ?? undefined,
        metadata: {
          artifact_kind: "reasoning",
          model_visible: false,
          status: "succeeded",
          turn_id: turnId,
          llm_call_id: llmCallId,
          step_index: stepIndex,
          provider,
          provider_model: providerModel,
          reasoning_index: index,
          reasoning_kind: reasoningKindForProvider(provider),
          ...serializedTiming,
          ...serializeModelSelectionMetadata(modelSelection),
        },
      })
      .returning({
        messageId: messageTable.messageId,
        clientId: messageTable.clientId,
        role: messageTable.role,
        displayRole: messageTable.displayRole,
        content: messageTable.content,
        metadata: messageTable.metadata,
        createdAt: messageTable.createdAt,
      });

    const serializedMessage = this.serializePersistedMessage(insertedMessage);
    const cursor = this.runtime.emit(threadId, {
      event: "agent.reasoning_done",
      data: {
        turn_id: turnId,
        client_id: clientId,
        message_id: serializedMessage.message_id,
        text,
        message: serializedMessage,
      },
    });

    this.runtime.clearDraftReasoning(threadId, clientId, cursor);
    return serializedMessage;
  }

  private serializePersistedMessage(message: PersistedAgentMessage): SerializedAgentMessage {
    return serializeMessageView(message);
  }
}

function serializeModelSelectionMetadata(
  selection: AgentMessageModelSelection,
): Record<string, unknown> {
  return {
    model: selection.model,
    reasoning_effort: selection.reasoningEffort,
    model_selection_source: selection.source,
  };
}

function resolveAgentMessageTiming(timing?: AgentMessageTiming | null): AgentMessageTiming {
  if (timing) {
    return timing;
  }

  const now = new Date();
  return buildAgentMessageTiming(now, now);
}

function assistantPhaseForSegment(
  segmentKind: "intermediate" | "final",
): AssistantMessagePhase {
  return segmentKind === "intermediate" ? "commentary" : "final_answer";
}

function reasoningKindForProvider(provider: CanonicalProviderId): "summary" | "thinking" {
  return provider === "anthropic" ? "thinking" : "summary";
}
