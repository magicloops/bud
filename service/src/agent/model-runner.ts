import { isThreadToolName } from "./thread-tools.js";
import { isBudToolName } from "./bud-tools.js";
import { hydrateBrowserImages } from "../browser/image-artifacts.js";
import { isBrowserToolName } from "./browser-tools.js";
import { isAutomationToolName, parseAutomationToolInput } from "../personal-data/automation-tool-contracts.js";
import { ulid } from "ulid";
import type { FastifyBaseLogger } from "fastify";
import { config, type ReasoningEffortSetting } from "../config.js";
import { generateMessageClientId } from "../db/message-client-id.js";
import type { AgentRuntimeStateManager, AgentToolWriting } from "../runtime/agent-runtime-state.js";
import {
  providerRegistry,
  type CanonicalContentBlock,
  type CanonicalMessage,
  type CanonicalProviderId,
  type CanonicalReasoningBlock,
  type CanonicalResponse,
  type CanonicalStopReason,
  type CanonicalTool,
  type CanonicalToolCall,
  type LLMProvider,
  type ModelConfig,
  type AssistantMessagePhase,
  resolveModelReasoning,
  type ResolvedModelReasoning,
  type TokenUsage,
} from "../llm/index.js";
import type { ProviderInvocationContext } from "../llm/provider.js";
import {
  buildAgentMessageTiming,
  serializeAgentMessageTiming,
  type AgentMessageTiming,
  normalizeToolKeyInput,
  type AgentFinalDirective,
  type AgentToolCallDirective,
} from "./contracts.js";
import {
  ASK_USER_QUESTIONS_TOOL,
  normalizeAskUserQuestionsRequest,
} from "./user-question-contracts.js";
import { AGENT_CANONICAL_TOOLS } from "./tool-definitions.js";
import { appKeyRequestSchema, parseAppKeyInput } from "../personal-data/app-key-contracts.js";
import {
  createModelContextDriftRecorder,
  type ModelContextDriftRecorderLike,
} from "./model-context-drift-recorder.js";

type StreamedModelResponse = {
  llmCallId?: string;
  response: CanonicalResponse;
  assistantClientId: string | null;
  provider: CanonicalProviderId;
  providerModel: string;
  reasoningSegments: StreamedReasoningSegment[];
  assistantTiming: AgentMessageTiming | null;
};

/** How often the size of a tool call being written is republished. */
const TOOL_WRITING_REPORT_INTERVAL_MS = 1_000;
const MODEL_RESPONSE_TEXT_PREVIEW_CHARS = 4_000;
const MODEL_RESPONSE_JSON_PREVIEW_CHARS = 8_000;
const MODEL_RESPONSE_ERROR_MESSAGE_CHARS = 12_000;
const FALLBACK_AGENT_MAX_OUTPUT_TOKENS = 128_000;

type ModelResponseDiagnostic = {
  id: string;
  stopReason: CanonicalStopReason;
  usage?: TokenUsage;
  content: unknown[];
  toolCalls?: unknown[];
  providerData?: unknown;
};

export type StreamedReasoningSegment = {
  clientId: string;
  index: number;
  text: string;
  llmCallId: string;
  provider: CanonicalProviderId;
  providerModel: string;
  startedAt: Date;
  finishedAt: Date;
  block: Extract<CanonicalReasoningBlock, { type: "reasoning" }>;
};

type ActiveReasoningDraft = {
  clientId: string;
  index: number;
  text: string;
  llmCallId: string;
  provider: CanonicalProviderId;
  providerModel: string;
  startedAt: Date;
};

type ModelInvocationStreamContext = {
  llmCallId?: string | null;
};

export class AgentModelResponseError extends Error {
  readonly code: string;
  readonly modelResponse: ModelResponseDiagnostic;

  constructor(message: string, response: CanonicalResponse, code: string) {
    const modelResponse = buildModelResponseDiagnostic(response);
    super(
      `${message}; response=${truncateText(
        stringifyForDiagnostic(modelResponse),
        MODEL_RESPONSE_ERROR_MESSAGE_CHARS,
      )}`,
    );
    this.name = "AgentModelResponseError";
    this.code = code;
    this.modelResponse = modelResponse;
  }
}

export class AgentModelRunner {
  private readonly runtime: AgentRuntimeStateManager;
  private readonly logger: FastifyBaseLogger;
  private readonly debugEnabled: boolean;
  private readonly defaultReasoningEffort: ReasoningEffortSetting;
  private readonly contextDriftRecorder: ModelContextDriftRecorderLike | null;

  constructor(
    runtime: AgentRuntimeStateManager,
    logger: FastifyBaseLogger,
    debugEnabled: boolean,
    // Unused here since the response payload log was removed; kept so the
    // positional arguments of the 29 call sites stay as they are.
    _openaiDebugEnabled: boolean,
    defaultReasoningEffort: ReasoningEffortSetting = config.agentReasoningEffortDefault,
    contextDriftRecorder?: ModelContextDriftRecorderLike | null,
  ) {
    this.runtime = runtime;
    this.logger = logger;
    this.debugEnabled = debugEnabled;
    this.defaultReasoningEffort = defaultReasoningEffort;
    this.contextDriftRecorder = contextDriftRecorder ?? createModelContextDriftRecorder({
      enabled: config.agentContextDriftDebug,
      logger,
    });
  }

  resolveReasoningEffort(
    model: string,
    requested?: ReasoningEffortSetting | null,
  ): ReasoningEffortSetting {
    return this.resolveModelReasoning(model, requested).reasoningLevel;
  }

  resolveModelReasoning(
    model: string,
    requested?: ReasoningEffortSetting | null,
  ): ResolvedModelReasoning {
    return resolveModelReasoning(model, requested, this.defaultReasoningEffort);
  }

  resolveProviderName(model: string): CanonicalProviderId {
    const provider = providerRegistry.getProviderForModel(model);
    return provider.name as CanonicalProviderId;
  }

  async invokeModel(
    threadId: string,
    turnId: string,
    messages: CanonicalMessage[],
    model: string,
    modelReasoning: ResolvedModelReasoning,
    signal?: AbortSignal,
    tools: CanonicalTool[] = AGENT_CANONICAL_TOOLS,
    invocationContext?: ProviderInvocationContext,
    streamContext?: ModelInvocationStreamContext,
  ): Promise<StreamedModelResponse> {
    const { providerModel, reasoning, reasoningLevel } = modelReasoning;
    const last = messages.at(-1);
    const lastRole = last?.role ?? "n/a";
    this.debug("Calling LLM via provider", {
      entries: messages.length,
      lastRole,
      reasoningEffort: reasoningLevel,
      model,
    });

    const provider = providerRegistry.getProviderForModel(model);
    const providerName = provider.name as CanonicalProviderId;

    const modelConfig: ModelConfig = {
      model: providerModel,
      maxOutputTokens: resolveModelMaxOutputTokens({
        provider,
        productModel: model,
        providerModel,
        logger: this.logger,
      }),
      reasoning,
      responseFormat: "text",
    };
    const providerRenderedRequest = this.contextDriftRecorder
      ? buildProviderDebugRequestSnapshot(provider, messages, tools, modelConfig, this.logger, invocationContext)
      : undefined;
    const contextDriftSequence = this.contextDriftRecorder?.capturePrompt({
      threadId,
      turnId,
      provider: providerName,
      productModel: model,
      providerModel,
      reasoningEffort: reasoningLevel,
      messages,
      tools,
      modelConfig,
      providerRenderedRequest,
    }) ?? null;

    const textBlocks = new Map<number, { text: string; assistantPhase?: AssistantMessagePhase }>();
    const textPhases = new Map<number, AssistantMessagePhase>();
    const reasoningBlocks = new Map<number, CanonicalReasoningBlock>();
    const reasoningDrafts = new Map<number, ActiveReasoningDraft>();
    const reasoningSegments = new Map<number, StreamedReasoningSegment>();
    const reasoningStartedAt = new Map<number, Date>();
    const toolCallsByIndex = new Map<number, CanonicalToolCall>();
    const pendingTextPrefixes = new Map<number, string>();
    const seenTextIndexes = new Set<number>();

    let responseId: string | null = null;
    let stopReason: CanonicalStopReason = "end_turn";
    let usage: TokenUsage | undefined;
    let providerData: CanonicalResponse["providerData"] | undefined;
    let draftText = "";
    let hasDraftText = false;
    let textBlockCount = 0;
    let assistantClientId: string | null = null;
    let assistantStartedAt: Date | null = null;
    let assistantTiming: AgentMessageTiming | null = null;
    const liveLlmCallId = streamContext?.llmCallId ?? ulid();
    let productiveTextIndex: number | null = null;
    let hasTool = false;
    const activity = (state: "working" | "text" | "awaiting_completion", tool?: AgentToolWriting) =>
      this.runtime.setOutputActivity(threadId, turnId, liveLlmCallId, state, false, tool);
    // Tool calls being written, by stream index. `reported` is what clients
    // were last told; its size is refreshed at most once per interval.
    const toolsWriting = new Map<number, { current: AgentToolWriting; reported: AgentToolWriting; reportedAt: number }>();
    this.runtime.setOutputActivity(threadId, turnId, liveLlmCallId, "working", true);

    const ensureAssistantClientId = () => {
      assistantClientId ??= generateMessageClientId();
      return assistantClientId;
    };

    const emitAssistantDraftStart = () => {
      if (hasDraftText) {
        return;
      }
      const clientId = ensureAssistantClientId();
      assistantStartedAt ??= new Date();
      const cursor = this.runtime.emit(threadId, {
        event: "agent.message_start",
        data: {
          turn_id: turnId,
          client_id: clientId,
          started_at: assistantStartedAt.toISOString(),
        },
      });
      this.runtime.setDraftAssistant(threadId, clientId, draftText, cursor, assistantStartedAt);
      hasDraftText = true;
    };

    const emitAssistantDraftDelta = (delta: string) => {
      if (!delta) {
        return;
      }
      emitAssistantDraftStart();
      const clientId = ensureAssistantClientId();
      draftText += delta;
      const cursor = this.runtime.emit(threadId, {
        event: "agent.message_delta",
        data: {
          turn_id: turnId,
          client_id: clientId,
          delta,
        },
      });
      this.runtime.setDraftAssistant(threadId, clientId, draftText, cursor, assistantStartedAt ?? undefined);
    };

    const ensureReasoningDraft = (index: number): ActiveReasoningDraft => {
      const existing = reasoningDrafts.get(index);
      if (existing) {
        return existing;
      }

      const draft: ActiveReasoningDraft = {
        clientId: generateMessageClientId(),
        index,
        text: "",
        llmCallId: liveLlmCallId,
        provider: providerName,
        providerModel,
        startedAt: reasoningStartedAt.get(index) ?? new Date(),
      };
      reasoningDrafts.set(index, draft);

      const cursor = this.runtime.emit(threadId, {
        event: "agent.reasoning_start",
        data: {
          turn_id: turnId,
          client_id: draft.clientId,
          llm_call_id: draft.llmCallId,
          index,
          provider: providerName,
          provider_model: providerModel,
          started_at: draft.startedAt.toISOString(),
        },
      });
      this.runtime.setDraftReasoning(
        threadId,
        {
          turnId,
          clientId: draft.clientId,
          text: draft.text,
          llmCallId: draft.llmCallId,
          index,
          provider: providerName,
          providerModel,
          startedAt: draft.startedAt,
        },
        cursor,
      );

      return draft;
    };

    const emitReasoningDelta = (index: number, delta: string) => {
      if (!delta) {
        return;
      }
      const draft = ensureReasoningDraft(index);
      draft.text += delta;
      const cursor = this.runtime.emit(threadId, {
        event: "agent.reasoning_delta",
        data: {
          turn_id: turnId,
          client_id: draft.clientId,
          delta,
        },
      });
      this.runtime.setDraftReasoning(
        threadId,
        {
          turnId,
          clientId: draft.clientId,
          text: draft.text,
          llmCallId: draft.llmCallId,
          index,
          provider: providerName,
          providerModel,
          startedAt: draft.startedAt,
        },
        cursor,
      );
    };

    try {
      const hydratedMessages = await hydrateBrowserImages(messages, invocationContext,
        provider.getModelCapabilities(model).supportsVision);
      signal?.throwIfAborted();
      for await (const event of provider.invoke(hydratedMessages, tools, modelConfig, signal, invocationContext)) {
        // Only productive boundaries change activity. Tail metadata for older
        // blocks must not steal activity from newer text.
        if (event.type === "tool_use_start") {
          hasTool = true;
          productiveTextIndex = null;
          const writing = { name: event.name, bytes: 0, started_at: new Date().toISOString() };
          toolsWriting.set(event.index, { current: writing, reported: { ...writing }, reportedAt: Date.now() });
          activity("working", writing);
        } else if (event.type === "tool_use_delta" && event.delta.length > 0) {
          hasTool = true;
          productiveTextIndex = null;
          const writing = toolsWriting.get(event.index);
          if (writing) {
            writing.current.bytes += Buffer.byteLength(event.delta);
            if (Date.now() - writing.reportedAt >= TOOL_WRITING_REPORT_INTERVAL_MS) {
              writing.reported = { ...writing.current };
              writing.reportedAt = Date.now();
            }
          }
          activity("working", writing?.reported);
        } else if (event.type === "reasoning_start" ||
                   (event.type === "reasoning_delta" && event.delta.length > 0)) {
          productiveTextIndex = null;
          activity("working");
        }
        switch (event.type) {
          case "content_done":
            if (productiveTextIndex === event.index) {
              activity(hasTool || textBlocks.get(event.index)?.assistantPhase === "commentary"
                ? "working" : "awaiting_completion");
              productiveTextIndex = null;
            }
            break;
          case "message_start":
            responseId = event.id;
            break;
          case "message_done":
            stopReason = event.stop_reason;
            usage = event.usage;
            providerData = event.providerData;
            break;
          case "content_start":
            if (event.content_type === "text") {
              if (event.assistantPhase) {
                textPhases.set(event.index, event.assistantPhase);
              }
              if (!seenTextIndexes.has(event.index)) {
                pendingTextPrefixes.set(event.index, textBlockCount > 0 ? "\n" : "");
                seenTextIndexes.add(event.index);
                textBlockCount += 1;
              }
            } else if (event.content_type === "reasoning") {
              reasoningStartedAt.set(event.index, reasoningStartedAt.get(event.index) ?? new Date());
            }
            break;
          case "text_delta": {
            let prefix = pendingTextPrefixes.get(event.index);
            if (prefix === undefined && !seenTextIndexes.has(event.index)) {
              prefix = textBlockCount > 0 ? "\n" : "";
              seenTextIndexes.add(event.index);
              textBlockCount += 1;
            }
            if (prefix !== undefined) {
              pendingTextPrefixes.delete(event.index);
              emitAssistantDraftDelta(prefix);
            }
            const current = textBlocks.get(event.index);
            const assistantPhase = current?.assistantPhase ?? event.assistantPhase ?? textPhases.get(event.index);
            textBlocks.set(event.index, {
              text: `${current?.text ?? ""}${event.delta}`,
              ...(assistantPhase ? { assistantPhase } : {}),
            });
            if (event.delta.length > 0 && textBlocks.get(event.index)?.text.trim()) {
              productiveTextIndex = event.index;
              activity("text");
            }
            emitAssistantDraftDelta(event.delta);
            break;
          }
          case "tool_use_done": {
            hasTool = true;
            // Publish the final size, which the interval may have skipped.
            const written = toolsWriting.get(event.index);
            if (written) activity("working", written.current);
            toolCallsByIndex.set(event.index, {
              id: event.id,
              name: event.name,
              input: event.input,
            });
            break;
          }
          case "reasoning_start":
            reasoningStartedAt.set(event.index, reasoningStartedAt.get(event.index) ?? new Date());
            break;
          case "reasoning_delta":
            emitReasoningDelta(event.index, event.delta);
            break;
          case "reasoning_done":
            reasoningBlocks.set(event.index, event.block);
            if (event.block.type === "reasoning" && event.block.text.trim().length > 0) {
              const draft = ensureReasoningDraft(event.index);
              const finalText = event.block.text;
              if (finalText.startsWith(draft.text) && finalText.length > draft.text.length) {
                emitReasoningDelta(event.index, finalText.slice(draft.text.length));
              } else {
                draft.text = finalText;
                this.runtime.setDraftReasoning(
                  threadId,
                  {
                    turnId,
                    clientId: draft.clientId,
                    text: draft.text,
                    llmCallId: draft.llmCallId,
                    index: draft.index,
                    provider: draft.provider,
                    providerModel: draft.providerModel,
                    startedAt: draft.startedAt,
                  },
                  this.runtime.getSnapshot(threadId).stream_cursor,
                );
              }
              reasoningSegments.set(event.index, {
                ...draft,
                text: finalText,
                block: event.block,
                finishedAt: new Date(),
              });
            }
            break;
          case "reasoning_redacted":
            reasoningBlocks.set(event.index, event.block);
            break;
          case "error":
            throw event.error;
        }
      }
      // Nothing is being written any more; the calls run next.
      this.runtime.clearToolWriting(threadId, turnId, liveLlmCallId);
    } catch (error) {
      this.runtime.setOutputActivity(threadId, turnId, liveLlmCallId, null);
      throw error;
    }

    if (hasDraftText) {
      const finishedAt = new Date();
      assistantTiming = buildAgentMessageTiming(assistantStartedAt ?? finishedAt, finishedAt);
    }

    const orderedIndexes = Array.from(
      new Set([
        ...textBlocks.keys(),
        ...reasoningBlocks.keys(),
        ...toolCallsByIndex.keys(),
      ]),
    ).sort((left, right) => left - right);

    const content: CanonicalContentBlock[] = [];
    for (const index of orderedIndexes) {
      const reasoningBlock = reasoningBlocks.get(index);
      if (reasoningBlock) {
        content.push(reasoningBlock);
      }

      const textBlock = textBlocks.get(index);
      if (textBlock !== undefined) {
        content.push({
          type: "text",
          text: textBlock.text,
          ...(textBlock.assistantPhase ? { assistantPhase: textBlock.assistantPhase } : {}),
        });
      }

      const toolCall = toolCallsByIndex.get(index);
      if (toolCall) {
        content.push({
          type: "tool_use",
          id: toolCall.id,
          name: toolCall.name,
          input: toolCall.input,
        });
      }
    }

    const response: CanonicalResponse = {
      id: responseId ?? ulid(),
      content,
      stopReason,
      usage,
      toolCalls: Array.from(toolCallsByIndex.entries())
        .sort(([left], [right]) => left - right)
        .map(([, toolCall]) => toolCall),
      providerData,
    };

    this.debug("LLM response received", {
      responseId: response.id,
      stopReason: response.stopReason,
      toolCallCount: response.toolCalls?.length ?? 0,
    });
    this.contextDriftRecorder?.captureResponse({
      sequence: contextDriftSequence,
      threadId,
      turnId,
      response,
    });

    return {
      response,
      llmCallId: liveLlmCallId,
      assistantClientId,
      provider: providerName,
      providerModel,
      reasoningSegments: Array.from(reasoningSegments.entries())
        .sort(([left], [right]) => left - right)
        .map(([, segment]) => segment),
      assistantTiming,
    };
  }

  // The loop calls this only after validating its continuation/final decision.
  // Completion classifies the draft; it does not promise durable turn success.
  completeAssistantDraft(
    threadId: string,
    turnId: string,
    result: Pick<StreamedModelResponse, "response" | "assistantClientId" | "assistantTiming" | "llmCallId">,
    segmentKind: "intermediate" | "final",
  ): void {
    if (result.llmCallId) {
      this.runtime.setOutputActivity(threadId, turnId, result.llmCallId,
        segmentKind === "final" ? "awaiting_completion" : "working");
    }
    if (!result.assistantClientId || !result.assistantTiming) return;
    const text = result.response.content
      .filter((block): block is Extract<CanonicalContentBlock, { type: "text" }> => block.type === "text")
      .map((block) => block.text).join("\n");
    const cursor = this.runtime.emit(threadId, {
      event: "agent.message_done",
      data: {
        turn_id: turnId,
        client_id: result.assistantClientId,
        text,
        segment_kind: segmentKind,
        ...serializeAgentMessageTiming(result.assistantTiming),
      },
    });
    this.runtime.setDraftAssistant(threadId, result.assistantClientId, text, cursor,
      result.assistantTiming.startedAt, segmentKind);
  }

  parseFinalResponse(response: CanonicalResponse): AgentFinalDirective {
    if (response.stopReason === "max_tokens") {
      throw new AgentModelResponseError(
        "model response incomplete: max_tokens reached",
        response,
        "MODEL_MAX_TOKENS",
      );
    }

    if (response.stopReason !== "end_turn" && response.stopReason !== "stop_sequence") {
      throw new AgentModelResponseError(
        "model response did not finish with a final answer",
        response,
        "MODEL_INVALID_COMPLETION",
      );
    }

    const textBlocks = response.content.filter(
      (block): block is Extract<CanonicalContentBlock, { type: "text" }> => block.type === "text",
    );
    const aggregated = textBlocks.map((block) => block.text).join("\n");

    const trimmed = aggregated.trim();
    if (!trimmed) {
      throw new AgentModelResponseError(
        "model returned no text or tool call",
        response,
        "MODEL_EMPTY_RESPONSE",
      );
    }

    return {
      type: "final",
      status: "succeeded",
      message: trimmed,
    };
  }

  extractToolCall(response: CanonicalResponse): AgentToolCallDirective | null {
    return this.extractToolCalls(response)[0] ?? null;
  }

  extractToolCalls(response: CanonicalResponse): AgentToolCallDirective[] {
    const toolCalls = response.toolCalls;
    if (!toolCalls || toolCalls.length === 0) {
      return [];
    }

    return toolCalls
      .map((toolCall) => this.extractToolCallDirective(toolCall))
      .filter((directive): directive is AgentToolCallDirective => Boolean(directive));
  }

  private extractToolCallDirective(toolCall: CanonicalToolCall): AgentToolCallDirective | null {
    const args = toolCall.input;
    // Preserve invalid calls as directives so execution can return a paired
    // validation error, rather than silently dropping a provider call ID.
    if (isBrowserToolName(toolCall.name)) return { type: "tool_call", tool: toolCall.name,
      callId: toolCall.id, args };
    if (isAutomationToolName(toolCall.name)) return { type: "tool_call", tool: toolCall.name, callId: toolCall.id,
      args: parseAutomationToolInput(toolCall.name, args) };

    // Kept as given: invalid arguments are answered with a tool error when the call runs.
    if (isThreadToolName(toolCall.name)) return { type: "tool_call", tool: toolCall.name, callId: toolCall.id, args };
    if (isBudToolName(toolCall.name)) return { type: "tool_call", tool: toolCall.name, callId: toolCall.id, args };

    switch (toolCall.name) {
      // Kept as given: an invalid request is answered with a validation error when it runs.
      case "data_source_request":
        return { type: "tool_call", tool: "data_source_request", callId: toolCall.id, args };
      case "data_request_api_key": {
        const parsed = parseAppKeyInput(appKeyRequestSchema, args);
        return { type: "tool_call", tool: "data_request_api_key", callId: toolCall.id,
          args: { ...parsed, destination: { ...parsed.destination, public_key: parsed.destination.public_key.public_key } } };
      }
      case "imessage_send":
        // Preserve malformed input for a paired, explicit executor rejection.
        return { type: "tool_call", tool: toolCall.name, callId: toolCall.id, args };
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
        return { type: "tool_call", tool: toolCall.name, callId: toolCall.id,
          args: Object.fromEntries(Object.entries(args).filter(([key, value]) =>
            value !== null || !["search", "visibility", "limit", "cursor", "activity_type", "timezone", "order", "kind"].includes(key))) };
      case "terminal_send":
        return {
          type: "tool_call",
          tool: "terminal.send",
          // `raw_text` is the pre-unification field name; tolerate it.
          text:
            typeof args.text === "string"
              ? args.text
              : typeof args.raw_text === "string"
                ? args.raw_text
                : undefined,
          ...(typeof args.submit === "boolean" ? { submit: args.submit } : {}),
          key: normalizeToolKeyInput(args.key, args.keys),
          ...(typeof args.terminal === "string" && args.terminal.trim() ? { terminal: args.terminal.trim() } : {}),
          callId: toolCall.id,
        };
      case "terminal_observe":
        return {
          type: "tool_call",
          tool: "terminal.observe",
          lines: typeof args.lines === "number" ? args.lines : undefined,
          view:
            args.view === "delta" || args.view === "screen" || args.view === "history"
              ? args.view
              : undefined,
          ...(typeof args.terminal === "string" && args.terminal.trim() ? { terminal: args.terminal.trim() } : {}),
          callId: toolCall.id,
        };
      case "terminal_wait":
        return {
          type: "tool_call",
          tool: "terminal.wait",
          ...(typeof args.terminal === "string" && args.terminal.trim() ? { terminal: args.terminal.trim() } : {}),
          callId: toolCall.id,
        };
      case "terminal_open":
        return {
          type: "tool_call",
          tool: "terminal.open",
          ...(typeof args.cwd === "string" && args.cwd.trim() ? { cwd: args.cwd.trim() } : {}),
          ...(typeof args.label === "string" && args.label.trim() ? { label: args.label.trim() } : {}),
          ...(typeof args.machine === "string" && args.machine.trim() ? { machine: args.machine.trim() } : {}),
          callId: toolCall.id,
        };
      case "terminal_close":
        if (typeof args.terminal !== "string" || !args.terminal.trim()) {
          return null;
        }
        return {
          type: "tool_call",
          tool: "terminal.close",
          terminal: args.terminal.trim(),
          callId: toolCall.id,
        };
      case "terminal_list":
        return {
          type: "tool_call",
          tool: "terminal.list",
          callId: toolCall.id,
        };
      case "web_view_open":
        if (typeof args.target_port !== "number") {
          return null;
        }
        return {
          type: "tool_call",
          tool: "web_view.open",
          targetHost: parseWebViewTargetHost(args.target_host),
          targetPort: args.target_port,
          path: typeof args.path === "string" ? args.path : undefined,
          title: typeof args.title === "string" ? args.title : undefined,
          callId: toolCall.id,
        };
      case "web_view_close":
        return {
          type: "tool_call",
          tool: "web_view.close",
          proxiedSiteId:
            typeof args.proxied_site_id === "string" ? args.proxied_site_id : undefined,
          disable: args.disable === true,
          callId: toolCall.id,
        };
      case "web_view_list":
        return {
          type: "tool_call",
          tool: "web_view.list",
          callId: toolCall.id,
        };
      case ASK_USER_QUESTIONS_TOOL:
        return {
          type: "tool_call",
          tool: ASK_USER_QUESTIONS_TOOL,
          request: normalizeAskUserQuestionsRequest(args),
          callId: toolCall.id,
        };
      default:
        return null;
    }
  }

  private debug(message: string, meta?: Record<string, unknown>): void {
    if (!this.debugEnabled) {
      return;
    }
    this.logger.info({ ...meta, component: "agent" }, message);
  }
}

function buildModelResponseDiagnostic(response: CanonicalResponse): ModelResponseDiagnostic {
  return {
    id: response.id,
    stopReason: response.stopReason,
    usage: response.usage,
    content: response.content.map((block) => diagnosticContentBlock(block)),
    toolCalls: response.toolCalls?.map((toolCall) => ({
      id: toolCall.id,
      name: toolCall.name,
      input: boundedJsonValue(toolCall.input),
    })),
    providerData: diagnosticProviderData(response.providerData),
  };
}

function diagnosticContentBlock(block: CanonicalContentBlock): unknown {
  switch (block.type) {
    case "text":
      return {
        type: "text",
        charCount: block.text.length,
        text: truncateText(block.text, MODEL_RESPONSE_TEXT_PREVIEW_CHARS),
        assistantPhase: block.assistantPhase,
      };
    case "image":
      return {
        type: "image",
        source: {
          type: block.source.type,
          media_type: block.source.media_type,
          data_char_count: block.source.data.length,
        },
      };
    case "tool_use":
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: boundedJsonValue(block.input),
      };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        is_error: block.is_error,
        content: typeof block.content === "string"
          ? {
              charCount: block.content.length,
              text: truncateText(block.content, MODEL_RESPONSE_TEXT_PREVIEW_CHARS),
            }
          : block.content.map((nested) => diagnosticContentBlock(nested)),
      };
    case "reasoning":
      return {
        type: "reasoning",
        charCount: block.text.length,
        text: truncateText(block.text, MODEL_RESPONSE_TEXT_PREVIEW_CHARS),
        providerData: diagnosticProviderData(block.providerData),
      };
    case "reasoning_redacted":
      return {
        type: "reasoning_redacted",
        providerData: diagnosticProviderData(block.providerData),
      };
  }
}

function diagnosticProviderData(providerData: CanonicalResponse["providerData"]): unknown {
  if (!providerData) {
    return undefined;
  }
  return {
    provider: providerData.provider,
    payload: boundedJsonValue(providerData.payload),
  };
}

function boundedJsonValue(value: unknown): unknown {
  const serialized = stringifyForDiagnostic(value);
  if (serialized.length <= MODEL_RESPONSE_JSON_PREVIEW_CHARS) {
    try {
      return JSON.parse(serialized) as unknown;
    } catch {
      return serialized;
    }
  }
  return {
    truncated: true,
    charCount: serialized.length,
    preview: serialized.slice(0, MODEL_RESPONSE_JSON_PREVIEW_CHARS),
  };
}

function stringifyForDiagnostic(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (_key, nested) => {
      if (typeof nested === "bigint") {
        return nested.toString();
      }
      if (typeof nested === "object" && nested !== null) {
        if (seen.has(nested)) {
          return "[Circular]";
        }
        seen.add(nested);
      }
      return nested;
    });
    return serialized ?? "undefined";
  } catch (err) {
    return JSON.stringify({
      unserializable: true,
      reason: err instanceof Error ? err.message : String(err),
    }) ?? "{\"unserializable\":true}";
  }
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}... [truncated ${value.length - maxChars} chars]`;
}

function parseWebViewTargetHost(value: unknown): "127.0.0.1" | "localhost" | "::1" | undefined {
  if (value === "127.0.0.1" || value === "localhost" || value === "::1") {
    return value;
  }
  return undefined;
}

function buildProviderDebugRequestSnapshot(
  provider: {
    name: string;
    buildDebugRequestSnapshot?: (
      messages: CanonicalMessage[],
      tools: CanonicalTool[],
      config: ModelConfig,
      context?: ProviderInvocationContext,
    ) => unknown;
  },
  messages: CanonicalMessage[],
  tools: CanonicalTool[],
  modelConfig: ModelConfig,
  logger: FastifyBaseLogger,
  invocationContext?: ProviderInvocationContext,
): unknown {
  if (!provider.buildDebugRequestSnapshot) {
    return undefined;
  }

  try {
    return provider.buildDebugRequestSnapshot(messages, tools, modelConfig, invocationContext);
  } catch (err) {
    logger.warn(
      { err, component: "agent", provider: provider.name },
      "Skipping provider-rendered context drift snapshot after provider debug request build failure",
    );
    return undefined;
  }
}

function resolveModelMaxOutputTokens(args: {
  provider: LLMProvider;
  productModel: string;
  providerModel: string;
  logger: FastifyBaseLogger;
}): number {
  const configuredMaxOutputTokens = positiveIntegerOrNull(config.agentMaxOutputTokens) ??
    FALLBACK_AGENT_MAX_OUTPUT_TOKENS;
  const capabilityMaxOutputTokens = resolveCapabilityMaxOutputTokens(args);
  if (capabilityMaxOutputTokens === null) {
    args.logger.warn(
      {
        component: "agent",
        provider: args.provider.name,
        model: args.productModel,
        providerModel: args.providerModel,
        configuredMaxOutputTokens,
      },
      "Falling back to configured agent max output tokens because model capabilities were unavailable",
    );
    return configuredMaxOutputTokens;
  }

  return Math.min(configuredMaxOutputTokens, capabilityMaxOutputTokens);
}

function resolveCapabilityMaxOutputTokens(args: {
  provider: LLMProvider;
  productModel: string;
  providerModel: string;
  logger: FastifyBaseLogger;
}): number | null {
  const productCapability = getCapabilityMaxOutputTokens(args.provider, args.productModel, args.logger);
  if (productCapability !== null) {
    return productCapability;
  }
  if (args.providerModel === args.productModel) {
    return null;
  }
  return getCapabilityMaxOutputTokens(args.provider, args.providerModel, args.logger);
}

function getCapabilityMaxOutputTokens(
  provider: LLMProvider,
  model: string,
  logger: FastifyBaseLogger,
): number | null {
  try {
    return positiveIntegerOrNull(provider.getModelCapabilities(model).maxOutputTokens);
  } catch (err) {
    logger.warn(
      { err, component: "agent", provider: provider.name, model },
      "Failed to resolve model capabilities for output-token cap",
    );
    return null;
  }
}

function positiveIntegerOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}
