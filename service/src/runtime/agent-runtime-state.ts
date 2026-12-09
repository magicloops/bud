import type { FastifyReply } from "fastify";
import { monotonicFactory } from "ulid";
import type { ContextBudgetSnapshot } from "../agent/context-budget-state.js";
import type { AgentEnvironmentSnapshot } from "../agent/environment.js";
import type { SseEvent } from "./event-bus.js";
import { endSseStream } from "./sse-stream.js";
import { toolPresentation, type ToolPresentation } from "../agent/message-view.js";

export type AgentOutputActivityState = "working" | "text" | "awaiting_completion";
/** The tool call the model is writing now: its name and how much of its arguments has arrived. */
export type AgentToolWriting = { name: string; bytes: number; started_at: string };
export type AgentOutputActivity = { llm_call_id: string; state: AgentOutputActivityState; tool?: AgentToolWriting };

export type AgentRuntimePhase =
  | "idle"
  | "starting"
  | "thinking"
  | "tool_running"
  | "waiting_for_user"
  | "waiting_for_terminal"
  | "streaming_message";

export type AgentPendingTool = {
  presentation?: ToolPresentation;
  client_id: string;
  call_id: string;
  name: string;
  args: Record<string, unknown>;
  started_at: string;
};

export type AgentDraftAssistant = {
  /** Present only after classified text completion, before persistence. */
  segment_kind?: "intermediate" | "final";
  client_id: string;
  text: string;
  started_at: string;
  updated_at: string;
};

export type AgentDraftReasoning = {
  client_id: string;
  text: string;
  llm_call_id: string;
  index: number;
  provider: string;
  provider_model: string;
  started_at: string;
  updated_at: string;
};

export type AgentRuntimeLastError = {
  turn_id: string;
  code: string;
  message: string;
  retryable: boolean;
  occurred_at: string;
};

export type AgentRuntimeSnapshot = {
  output_activity: AgentOutputActivity | null;
  active: boolean;
  turn_id: string | null;
  phase: AgentRuntimePhase;
  can_cancel: boolean;
  stream_cursor: string;
  pending_tool: AgentPendingTool | null;
  draft_assistant: AgentDraftAssistant | null;
  draft_reasoning: AgentDraftReasoning[];
  environment: AgentEnvironmentSnapshot | null;
  context_budget: ContextBudgetSnapshot | null;
  last_error: AgentRuntimeLastError | null;
  updated_at: string;
};

export type AgentStreamAttachment =
  | {
      status: "attached";
      detach: () => void;
      replayed: number;
      resume_found: boolean | null;
    }
  | {
      status: "resync_required";
      detach: () => void;
      provided_cursor: string;
    };

type InternalSnapshot = {
  output_activity: AgentOutputActivity | null;
  active: boolean;
  turnId: string | null;
  phase: AgentRuntimePhase;
  canCancel: boolean;
  streamCursor: string;
  pendingTool: AgentPendingTool | null;
  draftAssistant:
    | {
        clientId: string;
        segmentKind?: "intermediate" | "final";
        text: string;
        startedAt: Date;
        updatedAt: Date;
    }
    | null;
  draftReasoning: Array<{
    turnId: string;
    clientId: string;
    text: string;
    llmCallId: string;
    index: number;
    provider: string;
    providerModel: string;
    startedAt: Date;
    updatedAt: Date;
  }>;
  environment: AgentEnvironmentSnapshot | null;
  contextBudget: ContextBudgetSnapshot | null;
  lastError: AgentRuntimeLastError | null;
  updatedAt: Date;
};

type BufferEntry = {
  cursor: string;
  event: SseEvent | null;
  recordedAt: number;
};

type Listener = (event: SseEvent) => void;

type AttachOptions = {
  afterCursor?: string | null;
};

const DEFAULT_BUFFER_LIMIT = 256;
const DEFAULT_BUFFER_TTL_MS = 60_000;

export class AgentRuntimeStateManager {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly buffers = new Map<string, BufferEntry[]>();
  private readonly snapshots = new Map<string, InternalSnapshot>();
  private readonly nextCursor = monotonicFactory();
  private readonly bufferLimit: number;
  private readonly bufferTtlMs: number;

  constructor(bufferLimit = DEFAULT_BUFFER_LIMIT, bufferTtlMs = DEFAULT_BUFFER_TTL_MS) {
    this.bufferLimit = bufferLimit;
    this.bufferTtlMs = bufferTtlMs;
  }

  setOutputActivity(
    threadId: string, turnId: string, llmCallId: string,
    state: AgentOutputActivityState | null, begin = false,
    toolWriting?: AgentToolWriting | null,
  ): void {
    const snapshot = this.ensureSnapshot(threadId);
    if (!snapshot.active || snapshot.turnId !== turnId) return;
    const current = snapshot.output_activity;
    if (!begin && current?.llm_call_id !== llmCallId) return;
    // Only work in progress names a tool; text and completion states never do.
    // A working update that names none keeps the one already being written.
    const kept = current?.llm_call_id === llmCallId && current.state === "working" ? current.tool : undefined;
    const named = toolWriting === undefined ? kept : toolWriting;
    const tool = state === "working" && named ? { ...named } : null;
    if (current?.llm_call_id === llmCallId && current.state === state &&
        (current.tool?.name ?? null) === (tool?.name ?? null) &&
        (current.tool?.bytes ?? null) === (tool?.bytes ?? null) &&
        (current.tool?.started_at ?? null) === (tool?.started_at ?? null)) return;
    this.emit(threadId, {
      event: "agent.output_activity",
      data: { turn_id: turnId, llm_call_id: llmCallId, state, ...(tool ? { tool } : {}) },
    }, (cursor) => {
      snapshot.output_activity = state ? { llm_call_id: llmCallId, state, ...(tool ? { tool } : {}) } : null;
      snapshot.streamCursor = cursor;
      snapshot.updatedAt = new Date();
    });
  }

  /** The model call has finished writing its tool calls; what follows is their execution. */
  clearToolWriting(threadId: string, turnId: string, llmCallId: string): void {
    const current = this.ensureSnapshot(threadId).output_activity;
    if (current?.tool && current.llm_call_id === llmCallId) {
      this.setOutputActivity(threadId, turnId, llmCallId, current.state, false, null);
    }
  }

  clearOutputActivity(threadId: string): void {
    const snapshot = this.ensureSnapshot(threadId);
    if (snapshot.turnId && snapshot.output_activity) {
      this.setOutputActivity(threadId, snapshot.turnId, snapshot.output_activity.llm_call_id, null);
    }
  }

  getSnapshot(threadId: string, freshBoundary = false): AgentRuntimeSnapshot {
    const snapshot = this.ensureSnapshot(threadId);
    this.ensureCursorAvailable(threadId, snapshot);
    if (freshBoundary) snapshot.streamCursor = this.pushCheckpoint(threadId);
    return this.serializeSnapshot(snapshot);
  }

  startTurn(
    threadId: string,
    turnId: string,
    environment?: AgentEnvironmentSnapshot | null,
  ): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.output_activity = null;
        snapshot.active = true;
        snapshot.turnId = turnId;
        snapshot.phase = "starting";
        snapshot.canCancel = true;
        snapshot.pendingTool = null;
        snapshot.draftAssistant = null;
        snapshot.draftReasoning = [];
        snapshot.environment = environment ?? null;
        snapshot.contextBudget = null;
        snapshot.lastError = null;
      },
      undefined,
    );
  }

  markThinking(threadId: string, cursor?: string): AgentRuntimeSnapshot {
    this.clearOutputActivity(threadId);
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.phase = "thinking";
        snapshot.pendingTool = null;
      },
      cursor,
    );
  }

  setPendingTool(
    threadId: string,
    pendingTool: AgentPendingTool,
    cursor: string,
  ): AgentRuntimeSnapshot {
    this.clearOutputActivity(threadId);
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.phase = "tool_running";
        snapshot.pendingTool = pendingTool;
        snapshot.draftAssistant = null;
      },
      cursor,
    );
  }

  setPendingUserQuestions(
    threadId: string,
    pendingTool: AgentPendingTool,
    cursor: string,
  ): AgentRuntimeSnapshot {
    this.clearOutputActivity(threadId);
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.phase = "waiting_for_user";
        snapshot.pendingTool = pendingTool;
        snapshot.draftAssistant = null;
      },
      cursor,
    );
  }

  /**
   * `terminal.wait` parks the turn on a terminal fact: same shape as a
   * pending question (idle, cancellable, superseded by a follow-up message)
   * but the wake source is the daemon, not the human — surfaced as its own
   * phase so clients can say "waiting on the terminal" instead of spinning.
   */
  setPendingTerminalWait(
    threadId: string,
    pendingTool: AgentPendingTool,
    cursor: string,
  ): AgentRuntimeSnapshot {
    this.clearOutputActivity(threadId);
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.phase = "waiting_for_terminal";
        snapshot.pendingTool = pendingTool;
        snapshot.draftAssistant = null;
      },
      cursor,
    );
  }

  setDraftAssistant(
    threadId: string,
    clientId: string,
    text: string,
    cursor: string,
    startedAt?: Date,
    segmentKind?: "intermediate" | "final",
  ): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        const currentDraft = snapshot.draftAssistant?.clientId === clientId
          ? snapshot.draftAssistant
          : null;
        snapshot.phase = "streaming_message";
        snapshot.pendingTool = null;
        snapshot.draftAssistant = {
          clientId,
          ...(segmentKind ? { segmentKind } : {}),
          text,
          startedAt: currentDraft?.startedAt ?? startedAt ?? new Date(),
          updatedAt: new Date(),
        };
      },
      cursor,
    );
  }

  clearDraftAssistant(threadId: string, cursor?: string): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.phase = "thinking";
        snapshot.draftAssistant = null;
      },
      cursor,
    );
  }

  setDraftReasoning(
    threadId: string,
    draft: {
      turnId: string;
      clientId: string;
      text: string;
      llmCallId: string;
      index: number;
      provider: string;
      providerModel: string;
      startedAt?: Date;
    },
    cursor: string,
  ): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.phase = "thinking";
        snapshot.pendingTool = null;
        const existingIndex = snapshot.draftReasoning.findIndex(
          (current) => current.clientId === draft.clientId,
        );
        const current = existingIndex >= 0 ? snapshot.draftReasoning[existingIndex] : null;
        const next = {
          turnId: draft.turnId,
          clientId: draft.clientId,
          text: draft.text,
          llmCallId: draft.llmCallId,
          index: draft.index,
          provider: draft.provider,
          providerModel: draft.providerModel,
          startedAt: current?.startedAt ?? draft.startedAt ?? new Date(),
          updatedAt: new Date(),
        };
        if (existingIndex >= 0) {
          snapshot.draftReasoning[existingIndex] = next;
        } else {
          snapshot.draftReasoning.push(next);
        }
      },
      cursor,
    );
  }

  clearDraftReasoning(
    threadId: string,
    clientId: string,
    cursor?: string,
  ): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.phase = "thinking";
        snapshot.draftReasoning = snapshot.draftReasoning.filter(
          (draft) => draft.clientId !== clientId,
        );
      },
      cursor,
    );
  }

  advanceCursor(threadId: string, cursor: string): AgentRuntimeSnapshot {
    return this.updateSnapshot(threadId, () => {}, cursor);
  }

  setContextBudget(
    threadId: string,
    contextBudget: ContextBudgetSnapshot | null,
    cursor?: string,
  ): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.contextBudget = contextBudget;
      },
      cursor,
    );
  }

  clearContextBudget(threadId: string, cursor?: string): AgentRuntimeSnapshot {
    return this.setContextBudget(threadId, null, cursor);
  }

  setLastError(
    threadId: string,
    lastError: AgentRuntimeLastError,
    cursor?: string,
  ): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.lastError = lastError;
      },
      cursor,
    );
  }

  clearLastError(threadId: string, cursor?: string): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.lastError = null;
      },
      cursor,
    );
  }

  setEnvironment(
    threadId: string,
    environment: AgentEnvironmentSnapshot | null,
    cursor?: string,
  ): AgentRuntimeSnapshot {
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.environment = environment;
      },
      cursor,
    );
  }

  finishTurn(threadId: string): AgentRuntimeSnapshot {
    this.clearOutputActivity(threadId);
    return this.updateSnapshot(
      threadId,
      (snapshot) => {
        snapshot.active = false;
        snapshot.turnId = null;
        snapshot.phase = "idle";
        snapshot.canCancel = false;
        snapshot.pendingTool = null;
        snapshot.draftAssistant = null;
        snapshot.draftReasoning = [];
        snapshot.environment = null;
        snapshot.contextBudget = null;
      },
      undefined,
    );
  }

  emit(threadId: string, event: Omit<SseEvent, "id">, beforePublish?: (cursor: string) => void): string {
    if (event.event === "agent.tool_call" && typeof event.data.name === "string") {
      event = { ...event, data: { ...event.data, presentation: toolPresentation(event.data.name,
        (event.data.args ?? {}) as Record<string, unknown>, true) } };
    }
    const emittedEvent: SseEvent = {
      ...event,
      id: this.nextCursor(),
    };

    beforePublish?.(emittedEvent.id!);
    this.appendBuffer(threadId, {
      cursor: emittedEvent.id!,
      event: emittedEvent,
      recordedAt: Date.now(),
    });

    const listeners = this.listeners.get(threadId);
    if (!listeners) {
      return emittedEvent.id!;
    }

    for (const listener of listeners) {
      try {
        listener(emittedEvent);
      } catch {
        // Listener failed (likely disconnected client); continue to others.
      }
    }

    return emittedEvent.id!;
  }

  /** A failed durable publication makes prior replay continuity unknowable. */
  invalidateReplay(): void {
    const threads = new Set([...this.buffers.keys(), ...this.listeners.keys()]);
    this.buffers.clear();
    for (const threadId of threads) {
      this.emit(threadId, { event: "agent.resync_required", data: { reason: "publication_failed" } });
    }
  }

  attach(threadId: string, reply: FastifyReply, options?: AttachOptions): AgentStreamAttachment {
    const attachment = this.prepareAttachment(threadId, options);
    if (attachment.status === "resync_required") {
      reply.log.info(
        {
          channelId: threadId,
          afterCursor: options?.afterCursor ?? null,
          component: "agent_sse",
        },
        "Agent SSE attach requires resync",
      );
      return attachment;
    }

    // A resync ends the stream. The listener stays registered until the client's
    // close is seen, so it ignores what arrives after it has ended the stream.
    let ended = false;
    const listener: Listener = (event) => {
      if (ended || reply.raw.writableEnded || reply.raw.destroyed) return;
      reply.log.info(
        { channelId: threadId, event: event.event, component: "agent_sse" },
        "Agent SSE event emit",
      );
      reply.sse({ event: event.event, data: JSON.stringify(event.data), id: event.id });
      if (event.event === "agent.resync_required") {
        ended = true;
        const set = this.listeners.get(threadId);
        set?.delete(listener);
        if (set?.size === 0) this.listeners.delete(threadId);
        endSseStream(reply);
      }
    };

    const listeners = this.listeners.get(threadId) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(threadId, listeners);

    reply.log.info(
      {
        channelId: threadId,
        buffered: attachment.buffered,
        replaying: attachment.replay.length,
        afterCursor: options?.afterCursor ?? null,
        resumeFound: attachment.resumeFound,
        component: "agent_sse",
      },
      "Agent SSE listener attached",
    );

    if (attachment.replay.length === 0) {
      reply.sse({
        event: "heartbeat",
        data: JSON.stringify(
          attachment.buffered === 0
            ? { ts: Date.now(), initial: true }
            : { ts: Date.now() },
        ),
      });
    }

    for (const event of attachment.replay) {
      listener(event);
    }

    return {
      status: "attached",
      detach: () => {
        const set = this.listeners.get(threadId);
        if (!set) {
          return;
        }

        set.delete(listener);
        reply.log.info(
          { channelId: threadId, remaining: set.size, component: "agent_sse" },
          "Agent SSE listener detached",
        );

        if (set.size === 0) {
          this.listeners.delete(threadId);
        }
      },
      replayed: attachment.replay.length,
      resume_found: attachment.resumeFound,
    };
  }

  attachCallback(threadId: string, callback: Listener, options?: AttachOptions): AgentStreamAttachment {
    const attachment = this.prepareAttachment(threadId, options);
    if (attachment.status === "resync_required") {
      return attachment;
    }

    const listeners = this.listeners.get(threadId) ?? new Set<Listener>();
    listeners.add(callback);
    this.listeners.set(threadId, listeners);

    for (const event of attachment.replay) {
      callback(event);
    }

    return {
      status: "attached",
      detach: () => {
        const set = this.listeners.get(threadId);
        if (!set) {
          return;
        }

        set.delete(callback);
        if (set.size === 0) {
          this.listeners.delete(threadId);
        }
      },
      replayed: attachment.replay.length,
      resume_found: attachment.resumeFound,
    };
  }

  private prepareAttachment(threadId: string, options?: AttachOptions) {
    const snapshot = this.ensureSnapshot(threadId);
    this.ensureCursorAvailable(threadId, snapshot);

    const buffer = this.buffers.get(threadId) ?? [];
    const afterCursor = options?.afterCursor ?? null;

    if (!afterCursor) {
      return {
        status: "attached" as const,
        replay: [] as SseEvent[],
        resumeFound: null as boolean | null,
        buffered: buffer.length,
      };
    }

    const resumeIndex = buffer.findIndex((entry) => entry.cursor === afterCursor);
    if (resumeIndex === -1) {
      return {
        status: "resync_required" as const,
        provided_cursor: afterCursor,
        detach: () => {},
      };
    }

    return {
      status: "attached" as const,
      replay: buffer.slice(resumeIndex + 1).flatMap((entry) => (entry.event ? [entry.event] : [])),
      resumeFound: true,
      buffered: buffer.length,
    };
  }

  private ensureSnapshot(threadId: string): InternalSnapshot {
    const existing = this.snapshots.get(threadId);
    if (existing) {
      this.pruneBuffer(threadId);
      return existing;
    }

    const cursor = this.pushCheckpoint(threadId);
    const snapshot: InternalSnapshot = {
      output_activity: null,
      active: false,
      turnId: null,
      phase: "idle",
      canCancel: false,
      streamCursor: cursor,
      pendingTool: null,
      draftAssistant: null,
      draftReasoning: [],
      environment: null,
      contextBudget: null,
      lastError: null,
      updatedAt: new Date(),
    };
    this.snapshots.set(threadId, snapshot);
    return snapshot;
  }

  private updateSnapshot(
    threadId: string,
    updater: (snapshot: InternalSnapshot) => void,
    cursor?: string,
  ): AgentRuntimeSnapshot {
    const snapshot = this.ensureSnapshot(threadId);
    updater(snapshot);
    // A handoff can emit an activity-clear after the caller's event. Never
    // move the snapshot behind that newer event's cursor.
    snapshot.streamCursor = cursor
      ? (cursor > snapshot.streamCursor ? cursor : snapshot.streamCursor)
      : this.pushCheckpoint(threadId);
    snapshot.updatedAt = new Date();
    return this.serializeSnapshot(snapshot);
  }

  private ensureCursorAvailable(threadId: string, snapshot: InternalSnapshot) {
    this.pruneBuffer(threadId);
    const buffer = this.buffers.get(threadId) ?? [];
    const hasCursor = buffer.some((entry) => entry.cursor === snapshot.streamCursor);
    if (hasCursor) {
      return;
    }

    snapshot.streamCursor = this.pushCheckpoint(threadId);
    snapshot.updatedAt = new Date();
  }

  private pushCheckpoint(threadId: string): string {
    const cursor = this.nextCursor();
    this.appendBuffer(threadId, {
      cursor,
      event: null,
      recordedAt: Date.now(),
    });
    return cursor;
  }

  private appendBuffer(threadId: string, entry: BufferEntry) {
    this.pruneBuffer(threadId);
    const buffer = this.buffers.get(threadId) ?? [];
    buffer.push(entry);

    while (buffer.length > this.bufferLimit) {
      buffer.shift();
    }

    this.buffers.set(threadId, buffer);
  }

  private pruneBuffer(threadId: string) {
    const buffer = this.buffers.get(threadId);
    if (!buffer || buffer.length === 0) {
      return;
    }

    const cutoff = Date.now() - this.bufferTtlMs;
    while (buffer.length > 0 && buffer[0]!.recordedAt < cutoff) {
      buffer.shift();
    }

    while (buffer.length > this.bufferLimit) {
      buffer.shift();
    }

    if (buffer.length === 0) {
      this.buffers.delete(threadId);
    }
  }

  private serializeSnapshot(snapshot: InternalSnapshot): AgentRuntimeSnapshot {
    return {
      output_activity: snapshot.output_activity,
      active: snapshot.active,
      turn_id: snapshot.turnId,
      phase: snapshot.phase,
      can_cancel: snapshot.canCancel,
      stream_cursor: snapshot.streamCursor,
      pending_tool: snapshot.pendingTool ? { ...snapshot.pendingTool,
        presentation: toolPresentation(snapshot.pendingTool.name, snapshot.pendingTool.args, true) } : null,
      draft_assistant: snapshot.draftAssistant
        ? {
            client_id: snapshot.draftAssistant.clientId,
            ...(snapshot.draftAssistant.segmentKind
              ? { segment_kind: snapshot.draftAssistant.segmentKind } : {}),
            text: snapshot.draftAssistant.text,
            started_at: snapshot.draftAssistant.startedAt.toISOString(),
            updated_at: snapshot.draftAssistant.updatedAt.toISOString(),
          }
        : null,
      draft_reasoning: snapshot.draftReasoning.map((draft) => ({
        client_id: draft.clientId,
        text: draft.text,
        llm_call_id: draft.llmCallId,
        index: draft.index,
        provider: draft.provider,
        provider_model: draft.providerModel,
        started_at: draft.startedAt.toISOString(),
        updated_at: draft.updatedAt.toISOString(),
      })),
      environment: snapshot.environment,
      context_budget: snapshot.contextBudget,
      last_error: snapshot.lastError,
      updated_at: snapshot.updatedAt.toISOString(),
    };
  }
}
