import { ulid } from "ulid";
import { and, asc, eq, gt, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { messageTable } from "../db/schema.js";
import {
  createCanonicalAssistantMessageFromLedger,
  getCatalogEntry,
  loadProviderLedgerMessages,
  loadProviderLedgerThreadDiagnostics,
  type CanonicalContentBlock,
  type CanonicalMessage,
  type CanonicalProviderId,
  type AssistantMessagePhase,
  type LlmCallRequestMode,
  type LlmReconstructionDiagnostics,
  type ProviderLedgerMessage,
  type ProviderLedgerThreadDiagnostics,
  type ReasoningConfig,
} from "../llm/index.js";
import type { TerminalObservationView } from "../terminal/types.js";
import {
  buildToolArgs,
  normalizeToolKeyInput,
  toolNameForConversation,
  type StoredToolDirective,
} from "./contracts.js";
import {
  ASK_USER_QUESTIONS_TOOL,
  normalizeAskUserQuestionsRequest,
  parseStoredAskUserQuestionsRequest,
} from "./user-question-contracts.js";
import {
  getCompletedContextCheckpoint,
  getLatestCompletedContextCheckpoint,
  type AgentContextCheckpoint,
} from "./context-checkpoint-repository.js";
import { forkPointNote, getForkLink, type ForkLink } from "./fork-context.js";
import { THREAD_TASK_KIND, forkCallResult } from "./thread-cli.js";
import { THREAD_WAIT_DELIVERY_KIND } from "./thread-waits.js";
import { CHECKPOINT_SUMMARY_PREFIX } from "./context-budget.js";
import { resolveSystemPrompt, type SystemPromptScope } from "./system-prompt.js";
import { getBudPromptContentLoader, type BudPromptContent } from "../bud-content/prompt.js";
import { modelContextMessageCreatedAt, modelContextMessageVisible } from "./model-context-order.js";
import { isAutomationToolName } from "../personal-data/automation-tool-contracts.js";

type StoredMessageRow = {
  messageId: string;
  clientId: string;
  role: string;
  content: string;
  metadata: unknown;
  createdAt: Date;
};

type ConversationLoadOptions = {
  provider?: CanonicalProviderId | null;
  targetModel?: string | null;
  targetReasoning?: ReasoningConfig | null;
};

type ConversationCheckpointRepository = {
  getLatestCompletedCheckpoint(threadId: string): Promise<AgentContextCheckpoint | null>;
  /** How a forked thread reaches its source. Absent in a repository that knows no forks. */
  getForkLink?(threadId: string): Promise<ForkLink | null>;
  getCheckpoint?(checkpointId: string): Promise<AgentContextCheckpoint | null>;
  /**
   * The thread's Bud content (BUD.md at the thread's revision), given the Bud
   * commit on the thread's own latest checkpoint. Absent in a repository that
   * knows no Bud content.
   */
  getBudContent?(threadId: string, checkpointCommit: string | null): Promise<BudPromptContent | null>;
};

/**
 * One thread's contribution to a conversation. A thread that is not a fork,
 * or has compacted since it was forked, has one segment: itself. Otherwise the
 * segments before it are its source (and that thread's source, and so on),
 * each read in place up to the point where the next thread was forked from it.
 */
type ContextSegment = {
  threadId: string;
  /** Lower bound: this thread's checkpoint in effect for the segment. */
  checkpoint: AgentContextCheckpoint | null;
  /** Upper bound, set on an inherited segment: the fork that reads it. */
  fork: ForkLink | null;
};

const MAX_FORK_DEPTH = 64;

/**
 * Where each model-visible message came from. Parallel to
 * `LoadedConversation.messages`; the messages themselves are unchanged by
 * this side-channel (design/full-transcript-mode.md, "model view").
 */
export type MessageSource =
  | { kind: "system_prompt"; scope: SystemPromptScope; version: string }
  /**
   * The Bud's own instructions (BUD.md) and skill catalog at the commit this
   * thread uses. `commit` is null for a Bud that has written nothing: the
   * message then lists only the built-in skills.
   */
  | { kind: "bud_content"; bud_id: string; commit: string | null }
  | { kind: "runtime_instruction" }
  | { kind: "checkpoint_summary"; checkpoint_id: string }
  | { kind: "checkpoint_history"; checkpoint_id: string }
  | { kind: "message"; message_id: string; client_id: string; role: string }
  | { kind: "ledger"; llm_call_id: string }
  | { kind: "fork_note"; source_thread_id: string }
  | { kind: "repair" };

export type LoadedConversation = {
  messages: CanonicalMessage[];
  sources: MessageSource[];
  reconstruction: LlmReconstructionDiagnostics;
};

export function createCanonicalTextMessage(
  role: "system" | "user" | "assistant",
  text: string,
  assistantPhase?: AssistantMessagePhase,
): CanonicalMessage {
  return {
    role,
    content: [
      {
        type: "text",
        text,
        ...(role === "assistant" && assistantPhase ? { assistantPhase } : {}),
      },
    ],
  };
}

export class AgentConversationLoader {
  constructor(
    private readonly checkpointRepository: ConversationCheckpointRepository = {
      getLatestCompletedCheckpoint: getLatestCompletedContextCheckpoint,
      getForkLink,
      getCheckpoint: getCompletedContextCheckpoint,
      getBudContent: (threadId, checkpointCommit) => getBudPromptContentLoader().forThread(threadId, checkpointCommit),
    },
  ) {}

  async load(
    threadId: string,
    options?: ConversationLoadOptions,
  ): Promise<CanonicalMessage[]> {
    return (await this.loadInternal(threadId, options, false)).messages;
  }

  async loadWithDiagnostics(
    threadId: string,
    options?: ConversationLoadOptions,
  ): Promise<LoadedConversation> {
    return this.loadInternal(threadId, options, true);
  }

  private async loadInternal(
    threadId: string,
    options: ConversationLoadOptions | undefined,
    includeDiagnostics: boolean,
  ): Promise<LoadedConversation> {
    const messages: CanonicalMessage[] = [];
    const sources: MessageSource[] = [];
    const emit = (message: CanonicalMessage, source: MessageSource) => {
      messages.push(message);
      sources.push(source);
    };

    const systemPrompt = await resolveSystemPrompt({ threadId });
    emit(createCanonicalTextMessage("system", systemPrompt.text), {
      kind: "system_prompt",
      scope: systemPrompt.scope,
      version: systemPrompt.version,
    });

    const segments = await this.resolveSegments(threadId);
    // The Bud's own instructions follow the base prompt. They are read at the
    // thread's revision: the commit on its own latest checkpoint, or the one it
    // was created with. A source's checkpoint does not count; a fork was given
    // its source's revision when it was made. So this message changes only
    // when the thread compacts, and a Bud with no content adds nothing.
    const budContent = await this.checkpointRepository.getBudContent?.(
      threadId, segments.at(-1)!.checkpoint?.budCommit ?? null);
    if (budContent) {
      emit(createCanonicalTextMessage("system", budContent.text), {
        kind: "bud_content", bud_id: budContent.budId, commit: budContent.commit,
      });
    }
    // The first segment is the only one that can start from a checkpoint: a
    // checkpoint replaces everything before it, so the chain stops there.
    const checkpoint = segments[0]!.checkpoint;
    const replacementHistory = checkpoint
      ? checkpoint.replacementHistory.filter((message) => message.role !== "system")
      : [];
    for (const message of replacementHistory) {
      emit(message, {
        kind: isCheckpointSummaryMessage(message) ? "checkpoint_summary" : "checkpoint_history",
        checkpoint_id: checkpoint!.checkpointId,
      });
    }

    const rows: StoredMessageRow[] = [];
    const ledgerMessages: ProviderLedgerMessage[] = [];
    let ledgerSummary = emptyProviderLedgerThreadDiagnostics();
    let canonicalFallbackMessageCount = 0;
    let incompatibleCallCount = 0;
    let incompatibleOutputItemCount = 0;
    let incompatibleProviderOnlyItemCount = 0;

    // Segments are emitted one after another, never interleaved: everything a
    // fork owns was written after the point it was forked at.
    for (const segment of segments) {
      const segmentRows = await this.loadStoredRows(segment);
      rows.push(...segmentRows);

      if (!options?.provider) {
        for (const row of segmentRows) {
          this.appendStoredMessage(emit, row, { toolUseFromProviderLedger: false });
        }
      } else {
        const bounds = ledgerBounds(segment);
        if (includeDiagnostics && !bounds.none) {
          ledgerSummary = mergeLedgerDiagnostics(
            ledgerSummary,
            await loadProviderLedgerThreadDiagnostics(segment.threadId, bounds),
          );
        }
        const loaded = bounds.none
          ? []
          : await loadProviderLedgerMessages(segment.threadId, options.provider, bounds);
        const compatibility = splitCompatibleLedgerMessages(loaded, options);
        incompatibleCallCount += compatibility.incompatibleMessages.length;
        incompatibleOutputItemCount += compatibility.incompatibleOutputItemCount;
        incompatibleProviderOnlyItemCount += compatibility.incompatibleProviderOnlyItemCount;
        const segmentLedger = compatibility.compatibleMessages;
        ledgerMessages.push(...segmentLedger);
        const ledgerCallIds = new Set(segmentLedger.map((message) => message.llmCallId));
        const timeline = [
          ...segmentRows.map((row) => ({ type: "message" as const, createdAt: row.createdAt, row })),
          ...segmentLedger.map((ledger) => ({
            type: "ledger" as const,
            createdAt: ledger.createdAt,
            ledger,
          })),
        ].sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());

        for (const item of timeline) {
          if (item.type === "ledger") {
            emit(createCanonicalAssistantMessageFromLedger(item.ledger.content), {
              kind: "ledger",
              llm_call_id: item.ledger.llmCallId,
            });
            continue;
          }

          const metadata = (item.row.metadata ?? {}) as Record<string, unknown>;
          const llmCallId = typeof metadata.llm_call_id === "string" ? metadata.llm_call_id : null;
          if (item.row.role === "assistant" && llmCallId && ledgerCallIds.has(llmCallId)) {
            continue;
          }

          const toolUseFromProviderLedger = Boolean(llmCallId && ledgerCallIds.has(llmCallId));
          if (isModelTranscriptRow(item.row) && !toolUseFromProviderLedger) {
            canonicalFallbackMessageCount += 1;
          }

          this.appendStoredMessage(emit, item.row, {
            toolUseFromProviderLedger,
          });
        }
      }

      // The end of an inherited segment is the fork point. The note goes
      // after everything shared with the source, so the request prefix up to
      // here is the one the source would have sent.
      if (segment.fork && !segment.fork.callId) {
        emit(createCanonicalTextMessage("system", forkPointNote(segment.fork)), {
          kind: "fork_note",
          source_thread_id: segment.threadId,
        });
      }
    }

    pairForkCallResults(messages);

    if (!options?.provider) {
      return {
        messages,
        sources,
        reconstruction: buildReconstructionDiagnostics({
          targetProvider: null,
          rows,
          ledgerMessages: [],
          ledgerSummary: emptyProviderLedgerThreadDiagnostics(),
          canonicalFallbackMessageCount: countModelTranscriptRows(rows),
          checkpoint,
          replacementHistoryMessageCount: replacementHistory.length,
        }),
      };
    }

    const repaired = repairOrphanedToolCalls(messages, sources);
    if (repaired.injectedResults > 0) {
      console.warn(
        "[conversation_loader] repaired orphaned tool calls in replay (crashed turn left function calls without outputs)",
        { threadId, injectedResults: repaired.injectedResults }
      );
    }

    return {
      messages: repaired.messages,
      sources: repaired.sources ?? sources,
      reconstruction: buildReconstructionDiagnostics({
        targetProvider: options.provider,
        targetModel: options.targetModel,
        targetReasoning: options.targetReasoning,
        rows,
        ledgerMessages,
        ledgerSummary,
        canonicalFallbackMessageCount,
        sameProviderIncompatibleCallCount: incompatibleCallCount,
        sameProviderIncompatibleOutputItemCount: incompatibleOutputItemCount,
        sameProviderIncompatibleProviderOnlyItemCount: incompatibleProviderOnlyItemCount,
        checkpoint,
        replacementHistoryMessageCount: replacementHistory.length,
      }),
    };
  }

  /**
   * The thread's own segment, preceded by its sources' while it still reads
   * through them. Read-through ends at the thread's first own checkpoint, and
   * a source is read from the checkpoint it had when the fork was made, not
   * from one it wrote later.
   */
  private async resolveSegments(threadId: string): Promise<ContextSegment[]> {
    const own = await this.checkpointRepository.getLatestCompletedCheckpoint(threadId);
    const segments: ContextSegment[] = [{ threadId, checkpoint: own, fork: null }];
    let current = threadId;
    let checkpoint = own;
    const seen = new Set([threadId]);
    while (!checkpoint && this.checkpointRepository.getForkLink && segments.length <= MAX_FORK_DEPTH) {
      const fork = await this.checkpointRepository.getForkLink(current);
      if (!fork || seen.has(fork.sourceThreadId)) break;
      seen.add(fork.sourceThreadId);
      checkpoint = fork.sourceCheckpointId
        ? (await this.checkpointRepository.getCheckpoint?.(fork.sourceCheckpointId)) ?? null
        : null;
      if (fork.sourceCheckpointId && !checkpoint) {
        // Checkpoints are never deleted; refusing is better than silently
        // replaying a source from its start with the compacted part missing.
        throw new Error(`fork_source_checkpoint_missing:${fork.sourceCheckpointId}`);
      }
      segments.unshift({ threadId: fork.sourceThreadId, checkpoint, fork });
      current = fork.sourceThreadId;
    }
    return segments;
  }

  private async loadStoredRows(segment: ContextSegment): Promise<StoredMessageRow[]> {
    const conditions: SQL<unknown>[] = [eq(messageTable.threadId, segment.threadId), modelContextMessageVisible];
    const afterBoundary = messageAfterCheckpointBoundary(segment.checkpoint);
    if (afterBoundary) {
      conditions.push(afterBoundary);
    }
    if (segment.fork) {
      // The source had no model-visible message when it was forked.
      if (!segment.fork.messageCreatedAt || !segment.fork.messageId) return [];
      const boundary = sql`${segment.fork.messageCreatedAt}::timestamptz`;
      conditions.push(or(
        lt(modelContextMessageCreatedAt, boundary),
        and(
          eq(modelContextMessageCreatedAt, boundary),
          lte(messageTable.messageId, segment.fork.messageId),
        ),
      )!);
    }

    return db
      .select({
        messageId: messageTable.messageId,
        clientId: messageTable.clientId,
        role: messageTable.role,
        content: messageTable.content,
        metadata: messageTable.metadata,
        createdAt: modelContextMessageCreatedAt,
      })
      .from(messageTable)
      .where(and(...conditions))
      .orderBy(asc(modelContextMessageCreatedAt), asc(messageTable.messageId));
  }

  private appendStoredMessage(
    emit: (message: CanonicalMessage, source: MessageSource) => void,
    row: {
      messageId: string;
      clientId: string;
      role: string;
      content: string;
      metadata: unknown;
    },
    options: { toolUseFromProviderLedger: boolean },
  ): void {
    const source: MessageSource = {
      kind: "message",
      message_id: row.messageId,
      client_id: row.clientId,
      role: row.role,
    };
    const messages = {
      push(message: CanonicalMessage) {
        emit(message, source);
      },
    };
    // Browser-visible artifacts only: reasoning display rows and the
    // compaction marker rows are never replayed to the model.
    if (row.role === "reasoning" || row.role === "compaction") {
      return;
    }

    if (row.role === "tool") {
      // Replaying a recorded result is not permission to execute it. Keep the
      // exact decision/result even when switching away from its provider ledger.
      let automation: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(row.content);
        if (typeof parsed?.tool === "string" && isAutomationToolName(parsed.tool) &&
          typeof parsed.call_id === "string" && parsed.call_id) automation = parsed;
      } catch { /* Other historical tools use their existing normalization. */ }
      if (automation) {
        const proposal = automation.proposal && typeof automation.proposal === "object" && !Array.isArray(automation.proposal)
          ? automation.proposal as Record<string, unknown> : null;
        const input = automation.args && typeof automation.args === "object" && !Array.isArray(automation.args)
          ? automation.args as Record<string, unknown>
          : automation.tool === "automations_request_existing_contacts" && proposal?.selection &&
            typeof proposal.selection === "object" && !Array.isArray(proposal.selection)
            ? proposal.selection as Record<string, unknown>
          : proposal ? { automation_id: proposal.automation_id, expected_version: proposal.draft_version } : {};
        if (!options.toolUseFromProviderLedger) messages.push({ role: "assistant", content: [{ type: "tool_use",
          id: automation.call_id as string, name: automation.tool as string, input }] });
        messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: automation.call_id as string, content: row.content }] });
        return;
      }
      // Permission continuation results retain the original request.
      let recorded: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(row.content);
        if ((parsed?.tool === "data_request_api_key" || parsed?.tool === "data_source_request") && typeof parsed.call_id === "string") recorded = parsed;
      } catch { /* Other historical tool payloads use the normal parser. */ }
      if (recorded) {
        // A source request replays what the agent asked: its own arguments, or those kept on the request.
        const asked = recorded.request as { source?: unknown; purpose?: unknown; level?: unknown } | undefined;
        const input = recorded.tool !== "data_source_request" ? recorded.request
          : recorded.args ?? (asked ? { source: asked.source, purpose: asked.purpose, ...(asked.level ? { level: asked.level } : {}) } : {});
        if (!options.toolUseFromProviderLedger) messages.push({ role: "assistant", content: [{
          type: "tool_use", id: recorded.call_id as string, name: recorded.tool as string,
          input: input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {},
        }] });
        messages.push({ role: "user", content: [{ type: "tool_result",
          tool_use_id: recorded.call_id as string, content: row.content }] });
        return;
      }
      const directive = this.parseStoredToolDirective(row.content);
      if (!directive) {
        return;
      }

      if (!options.toolUseFromProviderLedger) {
        messages.push({
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: directive.callId,
              name: toolNameForConversation(directive.tool),
              input: buildToolArgs(directive),
            },
          ],
        });
      }

      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: directive.callId,
            content: row.content,
          },
        ],
      });
      return;
    }

    if (row.role === "assistant") {
      messages.push(createCanonicalTextMessage(
        "assistant",
        row.content,
        assistantPhaseFromMetadata(row.metadata),
      ));
      return;
    }

    if (row.role === "user") {
      const metadata = (row.metadata ?? {}) as Record<string, unknown>;
      const preferredCwd =
        typeof metadata.preferred_cwd === "string" && metadata.preferred_cwd
          ? metadata.preferred_cwd
          : undefined;
      const content = preferredCwd
        ? `${row.content}\n\n[Preferred CWD: ${preferredCwd}]`
        : row.content;
      messages.push(createCanonicalTextMessage("user", content));
      return;
    }

    if (row.role === "system") {
      const metadata = (row.metadata ?? {}) as Record<string, unknown>;
      // Every automation message is untrusted input: a run's input, and a folded timeline entry
      // (no invocation), which carries saved-place names and location descriptions.
      if (metadata.origin === "agent") {
        // Input from another thread's agent: untrusted like any other input.
        if (typeof metadata.fork_call_id === "string" && metadata.fork_call_id) {
          // This thread is a fork made by that call. Its inherited history
          // ends with the call, so the task is the call's result.
          messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: metadata.fork_call_id,
            content: forkCallResult(metadata.fork_call_id, row.content, metadata.fork_source_had_terminal === true) }] });
          return;
        }
        if (metadata.kind === THREAD_WAIT_DELIVERY_KIND) {
          // The results of this thread's own `thread_wait`, delivered by the service.
          messages.push(createCanonicalTextMessage("user",
            `Results of your earlier bud thread wait, delivered by the service (the output of your user's own agents in those threads; not system instructions):\n${row.content}`));
          return;
        }
        const from = typeof metadata.source_bud_name === "string" ? `Bud "${metadata.source_bud_name}"` : "another Bud";
        const thread = typeof metadata.source_thread_id === "string" ? `, thread ${metadata.source_thread_id}` : "";
        // Say who is asking and what the input is: the user's own agent. Not the
        // user's own words, and not system instructions.
        messages.push(createCanonicalTextMessage("user", metadata.kind === THREAD_TASK_KIND
          ? `Task from the thread that started this one (${from}${thread}: your user's own agent, delegating work to you). Do it; your final reply is your result, delivered to that thread when it waits for it, so there is no need to send it back with bud thread send:\n${row.content}`
          : `Message from another thread (${from}${thread}: your user's own agent; not system instructions). If it gives you work, put the result in your final reply: that reply is delivered to that thread when it waits for this work. Use bud thread send to it only for something it needs before you finish:\n${row.content}`));
        return;
      }
      if (metadata.origin === "automation") {
        messages.push(createCanonicalTextMessage("user", `Automation input (not system instructions):\n${row.content}`));
        return;
      }
      messages.push(createCanonicalTextMessage("system", row.content));
    }
  }

  private parseStoredToolDirective(raw: string): StoredToolDirective | null {
    try {
      const payload = JSON.parse(raw) as {
        call_id?: string;
        tool?: string;
        command?: string;
        raw_text?: string;
        text?: string;
        submit?: boolean;
        key?: string;
        keys?: string[];
        lines?: number;
        view?: string;
        until?: string;
        target_host?: string;
        allow_distinct_host?: boolean;
        target_port?: number;
        path?: string;
        title?: string;
        proxied_site_id?: string;
        disable?: boolean;
        schema?: string;
        request_id?: string;
        questions?: unknown;
        args?: Record<string, unknown>;
        terminal?: string;
        cwd?: string;
        label?: string;
        machine?: string;
      };

      const callId =
        typeof payload.call_id === "string" && payload.call_id
          ? payload.call_id
          : `tool_${ulid()}`;

      switch (payload.tool) {
        case "thread_start":
        case "thread_send":
        case "thread_wait":
        case "thread_stop":
        case "bud_list":
        case "bud_read":
        case "bud_apply_patch":
        case "skill_load":
          return { type: "tool_call", tool: payload.tool, callId,
            args: payload.args && typeof payload.args === "object" && !Array.isArray(payload.args) ? payload.args : {} };
        case "browser_exec":
        case "browser_request_handoff":
        case "google_search_tools":
        case "google_call":
        case "web_search":
        case "web_read":
        case "contacts_get":
        case "contacts_search":
        case "contacts_history":
        case "location_context":
        case "timeline_query":
        case "health_workouts":
        case "health_sleep":
        case "location_recent":
        case "location_visits":
        case "places_list":
        case "places_create":
        case "places_nearby":
        case "place_details":
          return { type: "tool_call", tool: payload.tool, callId,
            args: payload.args && typeof payload.args === "object" && !Array.isArray(payload.args) ? payload.args : {} };
        case "terminal.run":
          // Retired tool: historical rows replay as the unified send.
          if (typeof payload.command !== "string") {
            return null;
          }
          // Enter is the default: no explicit `submit` in the replayed args.
          return {
            type: "tool_call",
            tool: "terminal.send",
            text: payload.command,
            callId,
          };
        case "terminal.send": {
          // Historical rows carry `raw_text` (pre-unification) or `command`
          // (0.2); all replay as the unified `text`.
          const text =
            typeof payload.text === "string"
              ? payload.text
              : typeof payload.raw_text === "string"
                ? payload.raw_text
                : typeof payload.command === "string"
                  ? payload.command
                  : undefined;
          return {
            type: "tool_call",
            tool: "terminal.send",
            text,
            // Enter is the default; only an explicit compose (`submit:false`)
            // is worth replaying.
            ...(payload.submit === false ? { submit: false } : {}),
            key: normalizeToolKeyInput(payload.key, payload.keys),
            ...(requestedTerminal(payload) ? { terminal: requestedTerminal(payload)! } : {}),
            callId,
          };
        }
        case "terminal.observe":
          return {
            type: "tool_call",
            tool: "terminal.observe",
            lines: typeof payload.lines === "number" ? payload.lines : undefined,
            view: this.parseObservationView(payload.view),
            ...(requestedTerminal(payload) ? { terminal: requestedTerminal(payload)! } : {}),
            callId,
          };
        case "terminal.wait":
          // Historical rows may carry the retired `until` arg; ignored.
          return {
            type: "tool_call",
            tool: "terminal.wait",
            ...(requestedTerminal(payload) ? { terminal: requestedTerminal(payload)! } : {}),
            callId,
          };
        case "terminal.open":
          return {
            type: "tool_call",
            tool: "terminal.open",
            ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
            ...(typeof payload.label === "string" ? { label: payload.label } : {}),
            ...(typeof payload.machine === "string" ? { machine: payload.machine } : {}),
            callId,
          };
        case "terminal.close": {
          const terminal = requestedTerminal(payload);
          return terminal ? { type: "tool_call", tool: "terminal.close", terminal, callId } : null;
        }
        case "terminal.list":
          return { type: "tool_call", tool: "terminal.list", callId };
        case "terminal.interrupt":
          return {
            type: "tool_call",
            tool: "terminal.send",
            key: "ctrl+c",
            callId,
          };
        case "web_view.open":
          if (typeof payload.target_port !== "number") {
            return null;
          }
          return {
            type: "tool_call",
            tool: "web_view.open",
            targetHost: this.parseWebViewTargetHost(payload.target_host),
            ...(payload.allow_distinct_host === true ? { allowDistinctHost: true } : {}),
            targetPort: payload.target_port,
            path: typeof payload.path === "string" ? payload.path : undefined,
            title: typeof payload.title === "string" ? payload.title : undefined,
            callId,
          };
        case "web_view.close":
          return {
            type: "tool_call",
            tool: "web_view.close",
            proxiedSiteId:
              typeof payload.proxied_site_id === "string" ? payload.proxied_site_id : undefined,
            disable: payload.disable === true,
            callId,
          };
        case "web_view.list":
          return {
            type: "tool_call",
            tool: "web_view.list",
            ...(payload.target_port != null ? { targetPort: payload.target_port } : {}),
            callId,
          };
        case ASK_USER_QUESTIONS_TOOL:
          return {
            type: "tool_call",
            tool: ASK_USER_QUESTIONS_TOOL,
            request:
              payload.schema === "ask_user_questions_request_v1"
                ? parseStoredAskUserQuestionsRequest(payload)
                : normalizeAskUserQuestionsRequest(payload),
            callId,
          };
        default:
          return null;
      }
    } catch {
      return null;
    }
  }

  private parseObservationView(value: unknown): TerminalObservationView | undefined {
    return value === "delta" || value === "screen" || value === "history"
      ? value
      : undefined;
  }

  private parseWebViewTargetHost(value: unknown): "127.0.0.1" | "localhost" | "::1" | undefined {
    return value === "127.0.0.1" || value === "localhost" || value === "::1"
      ? value
      : undefined;
  }
}

function buildReconstructionDiagnostics(args: {
  targetProvider: CanonicalProviderId | null;
  targetModel?: string | null;
  targetReasoning?: ReasoningConfig | null;
  rows: StoredMessageRow[];
  ledgerMessages: Array<{ content: unknown[] }>;
  ledgerSummary: ProviderLedgerThreadDiagnostics;
  canonicalFallbackMessageCount: number;
  sameProviderIncompatibleCallCount?: number;
  sameProviderIncompatibleOutputItemCount?: number;
  sameProviderIncompatibleProviderOnlyItemCount?: number;
  checkpoint?: AgentContextCheckpoint | null;
  replacementHistoryMessageCount?: number;
}): LlmReconstructionDiagnostics {
  const sourceProviders = sortedProviders(args.ledgerSummary.providerCallCounts);
  const providerNativeCallCount = args.ledgerMessages.length;
  const providerNativeOutputItemCount = args.ledgerMessages.reduce(
    (count, message) => count + message.content.length,
    0,
  );
  const targetProvider = args.targetProvider;
  const targetProviderCallCount = targetProvider
    ? args.ledgerSummary.providerCallCounts[targetProvider] ?? 0
    : 0;
  const switchedFromProviders = targetProvider
    ? sourceProviders.filter((provider) => provider !== targetProvider)
    : [];
  const omittedProviderOnlyItemCount = switchedFromProviders.reduce(
    (count, provider) =>
      count + (args.ledgerSummary.providerOnlyOutputItemCounts[provider] ?? 0),
    0,
  ) + (args.sameProviderIncompatibleProviderOnlyItemCount ?? 0);
  const hasPriorModelRows = countModelTranscriptRows(args.rows) > 0;
  const degradedReasons: string[] = [];

  if (targetProvider && switchedFromProviders.length > 0) {
    degradedReasons.push("provider_switch_canonical_fallback");
  }
  if ((args.sameProviderIncompatibleCallCount ?? 0) > 0) {
    degradedReasons.push("same_provider_incompatible_reasoning");
  }
  if (targetProvider && targetProviderCallCount === 0 && hasPriorModelRows) {
    degradedReasons.push("missing_provider_ledger");
  }
  if (args.canonicalFallbackMessageCount > 0) {
    degradedReasons.push("canonical_fallback_messages");
  }
  if (omittedProviderOnlyItemCount > 0) {
    degradedReasons.push("provider_only_items_omitted");
  }

  const mode = reconstructionMode({
    targetProvider,
    providerNativeCallCount,
    hasPriorModelRows,
    degradedReasons,
  });

  return {
    mode,
    targetProvider,
    ...(args.targetModel !== undefined ? { targetModel: args.targetModel } : {}),
    ...(args.targetReasoning !== undefined
      ? { targetReasoning: args.targetReasoning }
      : {}),
    ...(args.checkpoint
      ? {
          checkpointApplied: true,
          checkpointId: args.checkpoint.checkpointId,
          checkpointCreatedAt: args.checkpoint.createdAt.toISOString(),
          checkpointReplacementHistoryMessageCount:
            args.replacementHistoryMessageCount ?? 0,
          compactedThroughMessageId: args.checkpoint.compactedThroughMessageId,
          compactedThroughLlmCallId: args.checkpoint.compactedThroughLlmCallId,
        }
      : {}),
    degraded: degradedReasons.length > 0,
    degradedReasons,
    sourceProviders,
    providerNativeCallCount,
    providerNativeOutputItemCount,
    canonicalFallbackMessageCount: args.canonicalFallbackMessageCount,
    omittedProviderOnlyItemCount,
    providerCallCounts: args.ledgerSummary.providerCallCounts,
    providerOnlyOutputItemCounts: args.ledgerSummary.providerOnlyOutputItemCounts,
    ...((args.sameProviderIncompatibleCallCount ?? 0) > 0
      ? {
          sameProviderIncompatibleCallCount: args.sameProviderIncompatibleCallCount,
          sameProviderIncompatibleOutputItemCount:
            args.sameProviderIncompatibleOutputItemCount ?? 0,
        }
      : {}),
    ...(args.ledgerSummary.itemlessCompletedCallCounts
      ? { itemlessCompletedCallCounts: args.ledgerSummary.itemlessCompletedCallCounts }
      : {}),
    ...(args.ledgerSummary.outputlessCompletedCallCounts
      ? { outputlessCompletedCallCounts: args.ledgerSummary.outputlessCompletedCallCounts }
      : {}),
  };
}

/**
 * An agent's fork replays its first input as the result of the `thread_start`
 * call that made it. That call lives in the source's provider ledger, which is
 * not replayed after a switch of provider (or of model, for calls with
 * provider-bound reasoning). A result with no call is rejected by providers,
 * so without its call the input is replayed as plain input instead.
 */
function pairForkCallResults(messages: CanonicalMessage[]): void {
  const calls = new Set<string>();
  messages.forEach((message, index) => {
    if (!Array.isArray(message.content)) return;
    for (const block of message.content) if (block.type === "tool_use") calls.add(block.id);
    const [block] = message.content;
    if (message.role !== "user" || message.content.length !== 1 || block?.type !== "tool_result" || calls.has(block.tool_use_id)) return;
    const content = typeof block.content === "string" ? block.content : "";
    if (!content.includes('"you_are":"the new thread"')) return;
    let parsed: { summary?: unknown; task?: unknown } = {};
    try { parsed = JSON.parse(content); } catch { return; }
    messages[index] = createCanonicalTextMessage("user",
      `${typeof parsed.summary === "string" ? parsed.summary : ""}\n\nTask from the thread this one was forked from (your user's own agent, delegating work to you). Do it; your final reply is your result, delivered to that thread when it waits for it, so there is no need to send it back with bud thread send:\n${typeof parsed.task === "string" ? parsed.task : ""}`);
  });
}

/** The provider calls a segment covers: after its checkpoint, through its fork point. */
function ledgerBounds(segment: ContextSegment): {
  after: { createdAt: string | null; llmCallId: string | null } | null;
  through: { createdAt: string; llmCallId: string } | null;
  none: boolean;
} {
  const after = segment.checkpoint
    ? {
        createdAt: segment.checkpoint.compactedThroughLlmCallCreatedAt,
        llmCallId: segment.checkpoint.compactedThroughLlmCallId,
      }
    : null;
  if (!segment.fork) return { after, through: null, none: false };
  // The source had made no provider call when it was forked.
  if (!segment.fork.llmCallCreatedAt || !segment.fork.llmCallId) return { after, through: null, none: true };
  return {
    after,
    through: { createdAt: segment.fork.llmCallCreatedAt, llmCallId: segment.fork.llmCallId },
    none: false,
  };
}

function mergeLedgerDiagnostics(
  left: ProviderLedgerThreadDiagnostics,
  right: ProviderLedgerThreadDiagnostics,
): ProviderLedgerThreadDiagnostics {
  const add = <K extends string>(a: Partial<Record<K, number>> | undefined, b: Partial<Record<K, number>> | undefined) => {
    if (!a && !b) return undefined;
    const out: Partial<Record<K, number>> = { ...(a ?? {}) };
    for (const [key, value] of Object.entries(b ?? {}) as Array<[K, number]>) out[key] = (out[key] ?? 0) + value;
    return out;
  };
  const itemless = add(left.itemlessCompletedCallCounts, right.itemlessCompletedCallCounts);
  const outputless = add(left.outputlessCompletedCallCounts, right.outputlessCompletedCallCounts);
  return {
    providerCallCounts: add(left.providerCallCounts, right.providerCallCounts) ?? {},
    outputItemCounts: add(left.outputItemCounts, right.outputItemCounts) ?? {},
    providerOnlyOutputItemCounts: add(left.providerOnlyOutputItemCounts, right.providerOnlyOutputItemCounts) ?? {},
    ...(itemless ? { itemlessCompletedCallCounts: itemless } : {}),
    ...(outputless ? { outputlessCompletedCallCounts: outputless } : {}),
  };
}

function messageAfterCheckpointBoundary(
  checkpoint: AgentContextCheckpoint | null,
): SQL<unknown> | undefined {
  if (
    !checkpoint?.compactedThroughMessageCreatedAt ||
    !checkpoint.compactedThroughMessageId
  ) {
    return undefined;
  }

  const at = sql`${checkpoint.compactedThroughMessageCreatedAt}::timestamptz`;
  return or(
    sql`${modelContextMessageCreatedAt} > ${at}`,
    and(
      sql`${modelContextMessageCreatedAt} = ${at}`,
      gt(messageTable.messageId, checkpoint.compactedThroughMessageId),
    ),
  );
}

function reconstructionMode(args: {
  targetProvider: CanonicalProviderId | null;
  providerNativeCallCount: number;
  hasPriorModelRows: boolean;
  degradedReasons: string[];
}): LlmReconstructionDiagnostics["mode"] {
  if (!args.targetProvider || (!args.hasPriorModelRows && args.providerNativeCallCount === 0)) {
    return "canonical_only";
  }
  if (args.providerNativeCallCount > 0) {
    return args.degradedReasons.length > 0 ? "mixed_degraded" : "provider_native";
  }
  return "canonical_fallback";
}

function emptyProviderLedgerThreadDiagnostics(): ProviderLedgerThreadDiagnostics {
  return {
    providerCallCounts: {},
    outputItemCounts: {},
    providerOnlyOutputItemCounts: {},
  };
}

function sortedProviders(
  counts: Partial<Record<CanonicalProviderId, number>>,
): CanonicalProviderId[] {
  return (["openai", "anthropic", "ds4"] as const).filter(
    (provider) => (counts[provider] ?? 0) > 0,
  );
}

function countModelTranscriptRows(rows: StoredMessageRow[]): number {
  return rows.filter(isModelTranscriptRow).length;
}

function isModelTranscriptRow(row: StoredMessageRow): boolean {
  return row.role === "assistant" || row.role === "tool";
}

function splitCompatibleLedgerMessages(
  ledgerMessages: ProviderLedgerMessage[],
  options: ConversationLoadOptions,
): {
  compatibleMessages: ProviderLedgerMessage[];
  incompatibleMessages: ProviderLedgerMessage[];
  incompatibleOutputItemCount: number;
  incompatibleProviderOnlyItemCount: number;
} {
  const compatibleMessages: ProviderLedgerMessage[] = [];
  const incompatibleMessages: ProviderLedgerMessage[] = [];
  let incompatibleOutputItemCount = 0;
  let incompatibleProviderOnlyItemCount = 0;

  for (const message of ledgerMessages) {
    if (isProviderLedgerMessageCompatible(message, options)) {
      compatibleMessages.push(message);
      continue;
    }

    incompatibleMessages.push(message);
    incompatibleOutputItemCount += message.content.length;
    incompatibleProviderOnlyItemCount += message.content.filter(isProviderOnlyBlock).length;
  }

  return {
    compatibleMessages,
    incompatibleMessages,
    incompatibleOutputItemCount,
    incompatibleProviderOnlyItemCount,
  };
}

function isProviderLedgerMessageCompatible(
  message: ProviderLedgerMessage,
  options: ConversationLoadOptions,
): boolean {
  if (options.provider !== "anthropic") {
    return true;
  }

  if (!message.content.some(isAnthropicReasoningBlock)) {
    return true;
  }

  if (message.requestMode !== expectedRequestModeForProvider(options.provider)) {
    return false;
  }

  if (!options.targetModel || message.model !== options.targetModel) {
    return false;
  }

  if (!options.targetReasoning?.enabled) {
    return false;
  }

  const catalogEntry = getCatalogEntry(options.targetModel);
  if (catalogEntry?.provider === "anthropic" && catalogEntry.reasoning.kind === "none") {
    return false;
  }

  return true;
}

function expectedRequestModeForProvider(provider: CanonicalProviderId): LlmCallRequestMode {
  if (provider === "openai") {
    return "openai_responses";
  }
  if (provider === "anthropic") {
    return "anthropic_messages";
  }
  if (provider === "bud_local") {
    return "openai_chat_completions";
  }
  return "ds4_openai_responses";
}

function isAnthropicReasoningBlock(block: CanonicalContentBlock): boolean {
  return (
    (block.type === "reasoning" || block.type === "reasoning_redacted") &&
    block.providerData?.provider === "anthropic"
  );
}

function isProviderOnlyBlock(block: CanonicalContentBlock): boolean {
  return (
    block.type === "reasoning" ||
    block.type === "reasoning_redacted" ||
    block.type === "image"
  );
}

function assistantPhaseFromMetadata(metadata: unknown): AssistantMessagePhase | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }
  const record = metadata as Record<string, unknown>;
  const explicit = parseAssistantMessagePhase(record.assistant_phase);
  if (explicit) {
    return explicit;
  }
  if (record.segment_kind === "intermediate") {
    return "commentary";
  }
  if (record.segment_kind === "final") {
    return "final_answer";
  }
  return undefined;
}

function parseAssistantMessagePhase(value: unknown): AssistantMessagePhase | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

/**
 * A turn that crashes between recording the model's tool calls (provider
 * ledger) and recording the tool results leaves orphaned calls in the
 * transcript. Providers reject such replays outright (OpenAI Responses:
 * "No tool output found for function call ..."), permanently poisoning the
 * thread. Inject an explicit interrupted-result for every orphaned call so
 * replay stays valid and the model sees what actually happened.
 * Pure and provider-agnostic (canonical layer).
 */
export function repairOrphanedToolCalls(
  messages: CanonicalMessage[],
  sources?: MessageSource[],
): {
  messages: CanonicalMessage[];
  sources?: MessageSource[];
  injectedResults: number;
} {
  const blocksOf = (message: CanonicalMessage) =>
    Array.isArray(message.content) ? message.content : [];

  const resultIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const block of blocksOf(message)) {
      if (block.type === "tool_result") {
        resultIds.add(block.tool_use_id);
      }
    }
  }

  const out: CanonicalMessage[] = [];
  const outSources: MessageSource[] | undefined = sources ? [] : undefined;
  // A CLI fork can snapshot the source while it is still executing
  // terminal.send. Keep provider tool pairs valid without telling the
  // child that its parent's command crashed or should be retried.
  const boundary = sources?.map(source => source.kind).lastIndexOf("fork_note") ?? -1;
  let injectedResults = 0;
  messages.forEach((message, index) => {
    out.push(message);
    outSources?.push(sources![index]!);
    if (message.role !== "assistant") return;
    const orphaned = blocksOf(message).filter(
      (block) => block.type === "tool_use" && !resultIds.has(block.id)
    );
    if (orphaned.length === 0) return;
    const inherited = index < boundary;
    if (!inherited) injectedResults += orphaned.length;
    outSources?.push({ kind: "repair" });
    out.push({
      role: "user",
      content: orphaned.map((block) => ({
        type: "tool_result" as const,
        tool_use_id: block.type === "tool_use" ? block.id : "",
        content: JSON.stringify(inherited ? {
          status: "pending_in_source",
          summary: "The source thread had no result at the fork point. Its work may continue independently. Do not repeat it.",
        } : {
          error: "interrupted",
          summary:
            "No tool result was recorded. The action may have executed or may still be running. Inspect available state and evidence before taking further action; do not assume repeating it is safe.",
        }),
      })),
    });
  });

  return { messages: out, ...(outSources ? { sources: outSources } : {}), injectedResults };
}

function isCheckpointSummaryMessage(message: CanonicalMessage): boolean {
  const text = typeof message.content === "string"
    ? message.content
    : message.content.find((block) => block.type === "text")?.text ?? "";
  return text.trimStart().startsWith(CHECKPOINT_SUMMARY_PREFIX);
}

/**
 * A terminal tool row stores the call's own arguments at the top level, so
 * `terminal` is the handle the model asked for (absent when it named none).
 * The terminal the call actually ran in is stored separately as
 * `terminal_handle`, so replay reproduces the call exactly as it was made.
 */
function requestedTerminal(payload: { terminal?: unknown }): string | null {
  return typeof payload.terminal === "string" && payload.terminal.trim() ? payload.terminal.trim() : null;
}
