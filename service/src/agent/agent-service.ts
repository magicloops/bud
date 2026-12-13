import { duringTerminal } from "./terminal-cli-runtime.js";
import type { OnTerminalDispatch } from "../runtime/terminal/request-dispatcher.js";
import { GoogleAgentExecutor } from "../google/agent-executor.js";
import { googleConfigured } from "../google/config.js";
import { isGoogleToolDirective } from "./contracts.js";
import { captureContextBaseline } from "./context-accounting.js";
import { loadLatestContextUsageAnchor } from "../llm/provider-ledger.js";
import { BrowserToolExecutor, BrowserToolWait, type BrowserAgentContext } from "./browser-tool-executor.js";
import { validBrowserInput } from "./browser-tools.js";
import { isBrowserToolDirective, type AgentToolCallDirective } from "./contracts.js";
import { WebRetrievalToolExecutor } from "./web-retrieval-tool-executor.js";
import { isWebRetrievalToolDirective } from "./contracts.js";
import { DataRequestError } from "../personal-data/contracts.js";
import type { AgentExecutionHooks, AgentTurnOutcome } from "./execution-lifecycle.js";
import type { InvocationRepository } from "./invocation-repository.js";
import { ulid } from "ulid";
import type { FastifyBaseLogger } from "fastify";
import { eq } from "drizzle-orm";
import { config, type ReasoningEffortSetting } from "../config.js";
import { db } from "../db/client.js";
import { generateMessageClientId } from "../db/message-client-id.js";
import { recordThreadMessageMetadata } from "../db/thread-metadata.js";
import type { SerializedCompactionMessage } from "./compaction-message.js";
import { messageTable, threadTable, type BudId, type MachineId } from "../db/schema.js";
import { listGrantedMachines } from "../machines/grants.js";
import {
  TERMINAL_LOST,
  type TerminalPathContext,
  type TerminalSession,
  type TerminalSessionManager,
} from "../runtime/terminal-session-manager.js";
import type { AgentRuntimeStateManager } from "../runtime/agent-runtime-state.js";
import {
  buildTerminalVisibilityMetadata,
  type TerminalVisibilityMetadata,
} from "../terminal/freshness.js";
import type {
  AssistantMessagePhase,
  CanonicalContentBlock,
  CanonicalMessage,
  CanonicalResponse,
  CanonicalTool,
  ModelSelectionSource,
  ReasoningLevel,
  ResolvedModelReasoning,
} from "../llm/index.js";
import {
  buildRequestMode,
  createLlmCallId,
  isProviderContextWindowError,
  recordLlmCall,
  recordLlmToolResultItem,
  resolveEffectiveModelSelection,
} from "../llm/index.js";
import { AgentCancellationRegistry } from "./cancellation-registry.js";
import { AgentConversationLoader } from "./conversation-loader.js";
import { AgentModelRunner, type StreamedReasoningSegment } from "./model-runner.js";
import {
	  buildToolExecutionTiming,
	  type AgentMessageTiming,
	  type ExecutedAgentTool,
	  type ExecutedTerminalTool,
	  type UserQuestionToolCallDirective,
	  isMachineDisconnectedTransportError,
	  isTerminalToolDirective,
	  isTerminalManageToolDirective,
	  isUserQuestionToolDirective,
      isPersonalDataToolDirective,
      isThreadToolDirective,
      isBudToolDirective,
      isAutomationToolDirective,
      isSourceRequestToolDirective,
	} from "./contracts.js";
import {
  applyRuntimeInstructions,
  buildAgentEnvironmentSnapshot,
  type AgentEnvironmentSnapshot,
} from "./environment.js";
import { TerminalToolExecutor, UnknownTerminalError } from "./terminal-tool-executor.js";
import { AgentTranscriptWriter } from "./transcript-writer.js";
import { PersonalDataToolExecutor } from "./personal-data-tool-executor.js";
import { ThreadToolExecutor, parseThreadWaitArgs, threadToolResult, threadWaitResult, type ExecutedThreadTool } from "./thread-tool-executor.js";
import { BudToolExecutor, budToolResult } from "./bud-tool-executor.js";
import { ThreadWaitError } from "./thread-waits.js";
import {
  AgentUserQuestionRegistry,
  type ResolvedUserQuestionResponse,
} from "./user-question-registry.js";
import {
  acceptAgentQuestionResponse,
  acceptPendingAgentQuestionRequestsAsSkipped,
  buildExecutedUserQuestionTool,
  createAgentQuestionRequest,
  markPendingAgentQuestionRequestsCanceled,
  type AcceptedQuestionResponse,
} from "./user-question-repository.js";
import { ASK_USER_QUESTIONS_TOOL } from "./user-question-contracts.js";
import { resolveAgentToolsForEnvironment } from "./tool-definitions.js";
import { AgentContextCompactor, type CompactContextResult } from "./context-compactor.js";
import {
  type ContextBudget,
  resolveContextBudget,
  estimateCanonicalToolsTokens,
} from "./context-budget.js";
import {
  buildContextBudgetDecision,
  buildContextBudgetStateFromConversation,
  type ContextBudgetSnapshot,
} from "./context-budget-state.js";
import {
  getCurrentContextCheckpointBoundary,
  getLatestCompletedContextCheckpoint,
  type AgentContextCheckpointPhase,
  type AgentContextCheckpointReason,
  type AgentContextCheckpointTrigger,
  countCompletedContextCheckpoints,
} from "./context-checkpoint-repository.js";
import { formatAgentRuntimeFailure } from "./failure-message.js";

export class AgentService {
  private readonly terminalSessionManager: TerminalSessionManager;
  private readonly runtime: AgentRuntimeStateManager;
  private readonly logger: FastifyBaseLogger;
  private readonly debugEnabled: boolean;
  private readonly conversationLoader = new AgentConversationLoader();
  private readonly modelRunner: AgentModelRunner;
  private readonly toolExecutor: TerminalToolExecutor;
  private readonly googleToolExecutor = new GoogleAgentExecutor();
  private readonly webRetrievalToolExecutor = new WebRetrievalToolExecutor(undefined,
    metrics => this.logger.info({ component: "web_retrieval", ...metrics }, "Web retrieval completed"));
  private readonly personalDataToolExecutor = new PersonalDataToolExecutor();
  // `thread_stop` interrupts work running in memory on the stopped thread, as the Stop button does.
  private readonly threadToolExecutor = Object.assign(new ThreadToolExecutor(), { stopThread: (id: string) => this.cancelThread(id, { interruptCommands: true }) });
  private readonly budToolExecutor = new BudToolExecutor();
  private readonly transcriptWriter: AgentTranscriptWriter;
  private readonly contextCompactor: AgentContextCompactor;
  private readonly cancellations = new AgentCancellationRegistry();
  private readonly userQuestions = new AgentUserQuestionRegistry();
  private readonly threadTransitions = new Map<string, Promise<void>>();
  /**
   * Follow-up supersession of a pending `terminal.wait`: the message route
   * rejects the daemon wait and awaits the old turn's finalization here
   * before starting the new turn (mirrors the question-supersede flow).
   */
  private readonly terminalWaitFinalizers = new Map<
    string,
    { finalize: () => void; fail: (error: unknown) => void }
  >();

  constructor(
    terminalSessionManager: TerminalSessionManager,
    runtime: AgentRuntimeStateManager,
    logger: FastifyBaseLogger,
    debugEnabled: boolean,
    openaiDebugEnabled: boolean,
    readonly durableInvocations?: InvocationRepository,
    private readonly appPermissionsEnabled = false,
    private readonly automationToolsEnabled = false,
    private readonly existingContactReviewsEnabled = false,
    private readonly browserToolExecutor?: BrowserToolExecutor,
  ) {
    this.terminalSessionManager = terminalSessionManager;
    this.runtime = runtime;
    this.logger = logger;
    this.debugEnabled = debugEnabled;
    this.modelRunner = new AgentModelRunner(runtime, logger, debugEnabled, openaiDebugEnabled);
    this.toolExecutor = new TerminalToolExecutor(
      terminalSessionManager,
      logger,
      debugEnabled,
      openaiDebugEnabled,
      async (threadId, terminal) => this.getOrCreateSession(threadId, undefined, terminal),
    );
    this.transcriptWriter = new AgentTranscriptWriter(runtime);
    this.contextCompactor = new AgentContextCompactor(logger, debugEnabled);
  }

	  async startUserMessage(
	    threadId: string,
	    options?: {
	      model?: string | null;
	      reasoningEffort?: ReasoningEffortSetting | null;
	      modelSelectionSource?: ModelSelectionSource;
	      ownerUserId?: string | null;
	      environment?: AgentEnvironmentSnapshot | null;
      reservedTurnId?: string;
      signal?: AbortSignal;
      executionHooks?: AgentExecutionHooks;
	    },
	  ): Promise<{
	    sessionId: string | null;
	    environment: AgentEnvironmentSnapshot;
	    streamCursor: string;
      completion: Promise<AgentTurnOutcome>;
	  }> {
	    const model = options?.model ?? config.defaultModel;
    if (this.durableInvocations && !options?.reservedTurnId) throw new Error("durable_admission_required");
	    const modelReasoning = this.modelRunner.resolveModelReasoning(model, options?.reasoningEffort);
    const modelSelection = {
      model: modelReasoning.entry?.id ?? model,
      reasoningEffort: modelReasoning.reasoningLevel,
      source: options?.modelSelectionSource ?? (options?.model ? "explicit_request" : "service_default"),
    } satisfies {
      model: string;
      reasoningEffort: ReasoningLevel;
      source: ModelSelectionSource;
	    };
	    const ownerUserId = options?.ownerUserId ?? (await this.resolveThreadOwnerUserId(threadId));
	    let environment = options?.environment ?? await this.getEnvironmentForThread(threadId);
	    const turnId = options?.reservedTurnId ?? ulid();
	    const controller = new AbortController();
    const abort = () => controller.abort(options?.signal?.reason);
    options?.signal?.addEventListener("abort", abort, { once: true });
    if (options?.signal?.aborted) abort();

	    await this.withThreadTransition(threadId, async () => {
	      if (options?.reservedTurnId && this.cancellations.has(threadId)) {
        options.signal?.removeEventListener("abort", abort);
        throw new Error("thread_already_active");
      }
      this.runtime.startTurn(threadId, turnId, environment);
	      this.cancellations.set(threadId, controller);
	    });

	    try {
	      await options?.executionHooks?.checkpoint();
      if (controller.signal.aborted) throw new Error("agent_canceled");
      let session: TerminalSession | null = null;
	      if (environment.mode === "normal") {
	        try {
	          session = await this.getOrCreateSession(threadId, ownerUserId);
	        } catch (err) {
	          if (!isMachineDisconnectedTransportError(err)) {
	            throw err;
	          }
	          environment = await this.getEnvironmentForThread(threadId);
	          this.runtime.setEnvironment(threadId, environment);
	        }
	      }

	      const completion = this.runAgentFlow({
	        threadId,
	        turnId,
	        sessionId: session?.sessionId ?? null,
	        model,
	        modelReasoning,
	        modelSelection,
	        environment,
	        ownerUserId,
	        controller,
          executionHooks: options?.executionHooks,
      }).finally(() => options?.signal?.removeEventListener("abort", abort));
      void completion.catch((err) => {
	        this.logger.error(
	          { err, sessionId: session?.sessionId ?? null, threadId, component: "agent" },
	          "Agent flow failed",
	        );
	      });

	      const snapshot = this.runtime.getSnapshot(threadId);
	      return {
	        sessionId: session?.sessionId ?? null,
	        environment,
	        streamCursor: snapshot.stream_cursor,
          completion,
	      };
	    } catch (err) {
      options?.signal?.removeEventListener("abort", abort);
      await this.withThreadTransition(threadId, async () => {
        if (this.cancellations.get(threadId) === controller) {
          this.cancellations.clear(threadId);
        }
        const snapshot = this.runtime.getSnapshot(threadId);
        if (snapshot.turn_id === turnId) {
          this.runtime.finishTurn(threadId);
        }
      });
      throw err;
    }
  }

  async getContextTools(environment: AgentEnvironmentSnapshot, threadId: string, ownerUserId: string | null,
    hooks?: AgentExecutionHooks): Promise<CanonicalTool[]> {
    const context: BrowserAgentContext = { threadId, turnId: "", budId: environment.bud_id, machineId: environment.machine_id, ownerUserId: ownerUserId ?? "", signal: new AbortController().signal, invocation: hooks?.invocation };
    const durable = Boolean(this.durableInvocations);
    const browserEligible = hooks ? Boolean(hooks.invocation) : durable;
    const browser = Boolean(browserEligible && this.browserToolExecutor && ownerUserId && environment.mode === "normal" &&
      await this.browserToolExecutor.available(context));
    const browserHandoff = Boolean(browser && this.browserToolExecutor && await this.browserToolExecutor.canHandoff(context));
    return resolveAgentToolsForEnvironment(environment, {
      google: Boolean(ownerUserId && googleConfigured() &&
        (hooks ? hooks.googleEnabled && hooks.invocation : this.durableInvocations)),
      browser, browserHandoff,
      appPermissions: this.appPermissionsEnabled && (hooks ? Boolean(hooks.parkAppDataRequest) : durable),
      sourceRequests: hooks ? Boolean(hooks.parkSourceRequest) : durable,
      automations: this.automationToolsEnabled && (hooks ? Boolean(hooks.executeAutomationTool && hooks.parkAutomationProposal) : durable),
      existingContactReviews: this.existingContactReviewsEnabled && (hooks ? Boolean(hooks.parkBootstrapProposal) : durable),
      // Handing work to other threads needs a durable invocation: for attribution, and to register a wait.
      threads: Boolean(ownerUserId) && (hooks ? Boolean(hooks.invocation && hooks.registerThreadWait) : durable),
      // The Bud's own files need a durable invocation, for attribution.
      budContent: Boolean(ownerUserId) && (hooks ? Boolean(hooks.invocation) : durable),
      budContentEdit: hooks ? hooks.budContentEdit === true : durable,
    });
  }

  /**
   * Stop the thread's in-memory work. With `interruptCommands` (a thread stopped
   * from another thread: `thread_stop`, the waiting strip, or Stop's cascade to
   * the threads it started), commands still running in its terminals get
   * ctrl+c too; the thread's own Stop leaves its terminals alone.
   */
  async cancelThread(threadId: string, options: { interruptCommands?: boolean } = {}): Promise<void> {
    await this.withThreadTransition(threadId, async () => {
      this.cancellations.cancel(threadId);
      this.userQuestions.rejectThread(threadId, new Error("agent_canceled"));
      await markPendingAgentQuestionRequestsCanceled({ threadId });
      await this.terminalSessionManager.rejectPendingRequestsForThread(threadId, "agent_canceled");
    });
    if (options.interruptCommands) await this.terminalSessionManager.interruptRunningCommands(threadId);
  }

  isThreadActive(threadId: string): boolean {
    return this.cancellations.has(threadId);
  }

	  async getPathContextForThread(threadId: string): Promise<TerminalPathContext | null> {
	    const manager = this.terminalSessionManager as {
	      getPathContextForThread?: (threadId: string) => Promise<TerminalPathContext | null>;
	    };
	    return manager.getPathContextForThread?.(threadId) ?? null;
	  }

	  async getEnvironmentForThread(threadId: string): Promise<AgentEnvironmentSnapshot> {
	    const thread = await db.query.threadTable.findFirst({
	      where: eq(threadTable.threadId, threadId),
	      columns: { budId: true },
	    });
	    if (!thread) {
	      throw new Error("thread_not_found");
	    }
	    return this.getEnvironmentForBud(thread.budId);
	  }

	  async getEnvironmentForBud(budId: BudId): Promise<AgentEnvironmentSnapshot> {
	    const machines = await listGrantedMachines(budId);
	    const manager = this.terminalSessionManager as {
	      isMachineOnline?: (machineId: MachineId) => boolean;
	    };
	    return buildAgentEnvironmentSnapshot({
	      budId,
	      machines: machines.map(machine => ({
	        machineId: machine.machineId, name: machine.name, os: machine.os, isDefault: machine.isDefault,
	        online: manager.isMachineOnline?.(machine.machineId) ?? machine.status === "online",
	        lastSeenAt: machine.lastSeenAt,
	      })),
	    });
	  }

	  async submitQuestionResponse(args: {
    threadId: string;
    questionRequestId: string;
    response: unknown;
    answeredByUserId: string;
  }): Promise<{
    questionRequestId: string;
    status: "answered";
    continuation: "live_tool_result" | "fallback_user_message" | "already_answered" | "durable_invocation";
    invocationId?: string;
    messageId?: string;
    clientId?: string;
  }> {
    const transition = await this.withThreadTransition(args.threadId, async () => {
      const accepted = await acceptAgentQuestionResponse({
        threadId: args.threadId,
        questionRequestId: args.questionRequestId,
        response: args.response,
        answeredByUserId: args.answeredByUserId,
      });

      const invocation = await this.durableInvocations?.findByTurn(args.answeredByUserId, args.threadId, accepted.questionRequest.turnId);
      if (invocation) return { kind: "durable_invocation" as const, invocationId: invocation.id };

      if (accepted.alreadyAnswered) {
        return {
          kind: "already_answered" as const,
        };
      }

      if (
        this.userQuestions.resolve(args.questionRequestId, {
          response: accepted.response,
          toolResult: accepted.toolResult,
          continuation: "continue",
        })
      ) {
        return {
          kind: "live_tool_result" as const,
        };
      }

      return {
        kind: "fallback_user_message" as const,
        accepted,
      };
    });

    if (transition.kind === "durable_invocation") {
      return { questionRequestId: args.questionRequestId, status: "answered", continuation: "durable_invocation", invocationId: transition.invocationId };
    }
    if (transition.kind === "already_answered") {
      return {
        questionRequestId: args.questionRequestId,
        status: "answered",
        continuation: "already_answered",
      };
    }

    if (transition.kind === "live_tool_result") {
      return {
        questionRequestId: args.questionRequestId,
        status: "answered",
        continuation: "live_tool_result",
      };
    }

    const fallbackMessage = await this.persistQuestionResponseFallbackMessage(
      transition.accepted,
      args.answeredByUserId,
    );
    return {
      questionRequestId: args.questionRequestId,
      status: "answered",
      continuation: "fallback_user_message",
      messageId: fallbackMessage.messageId,
      clientId: fallbackMessage.clientId,
    };
  }

  async supersedePendingUserQuestionsForFollowUp(args: {
    threadId: string;
    answeredByUserId: string;
  }): Promise<{ superseded: number }> {
    return this.withThreadTransition(args.threadId, async () => {
      const acceptedRows = await acceptPendingAgentQuestionRequestsAsSkipped({
        threadId: args.threadId,
        answeredByUserId: args.answeredByUserId,
      });
      if (acceptedRows.length === 0) {
        return { superseded: 0 };
      }

      const liveFinalizers: Promise<void>[] = [];
      const staleRows: AcceptedQuestionResponse[] = [];
      for (const accepted of acceptedRows) {
        let finalize!: () => void;
        let fail!: (error: unknown) => void;
        const finalized = new Promise<void>((resolve, reject) => {
          finalize = resolve;
          fail = reject;
        });
        const resolvedLiveWaiter = this.userQuestions.resolve(
          accepted.questionRequest.questionRequestId,
          {
            response: accepted.response,
            toolResult: accepted.toolResult,
            continuation: "supersede",
            reason: "superseded_by_user_message",
            onFinalized: finalize,
            onFailed: fail,
          },
        );

        if (resolvedLiveWaiter) {
          liveFinalizers.push(finalized);
        } else {
          staleRows.push(accepted);
        }
      }

      const staleTurns = new Set<string>();
      for (const accepted of staleRows) {
        await this.recordStaleSupersededQuestionToolResult(
          accepted,
          args.answeredByUserId,
        );
        staleTurns.add(accepted.questionRequest.turnId);
      }

      for (const turnId of staleTurns) {
        this.emitSupersededFinalIfCurrent(args.threadId, turnId);
      }

      if (liveFinalizers.length > 0) {
        await Promise.all(liveFinalizers);
      }

      return { superseded: acceptedRows.length };
    });
  }

  /**
   * A normal follow-up message while the turn is parked on `terminal.wait`
   * ends that wait (the terminal keeps running), finishes the old turn with
   * `reason: "superseded_by_user_message"`, and only then lets the caller
   * start the new turn — so two flows never run on one thread.
   */
  async supersedePendingTerminalWaitForFollowUp(args: {
    threadId: string;
  }): Promise<{ superseded: number }> {
    return this.withThreadTransition(args.threadId, async () => {
      const snapshot = this.runtime.getSnapshot(args.threadId);
      if (!snapshot.active || snapshot.phase !== "waiting_for_terminal") {
        return { superseded: 0 };
      }
      const finalized = new Promise<void>((resolve, reject) => {
        this.terminalWaitFinalizers.set(args.threadId, { finalize: resolve, fail: reject });
      });
      const rejected = await this.terminalSessionManager.rejectPendingRequestsForThread(
        args.threadId,
        "superseded_by_user_message",
      );
      if (rejected === 0) {
        // The wait resolved on its own in the meantime; the flow continues
        // normally and will finish (or be superseded) through other paths.
        this.terminalWaitFinalizers.delete(args.threadId);
        return { superseded: 0 };
      }
      await finalized;
      return { superseded: 1 };
    });
  }

  private settleTerminalWaitFinalizer(threadId: string, error?: unknown): void {
    const finalizer = this.terminalWaitFinalizers.get(threadId);
    if (!finalizer) {
      return;
    }
    this.terminalWaitFinalizers.delete(threadId);
    if (error === undefined) {
      finalizer.finalize();
    } else {
      finalizer.fail(error);
    }
  }

	  private async runAgentFlow(args: {
	    threadId: string;
	    turnId: string;
	    sessionId: string | null;
	    model: string;
	    modelReasoning: ResolvedModelReasoning;
	    modelSelection: {
	      model: string;
	      reasoningEffort: ReasoningLevel;
	      source: ModelSelectionSource;
	    };
	    environment: AgentEnvironmentSnapshot;
	    ownerUserId?: string | null;
	    controller: AbortController;
      executionHooks?: AgentExecutionHooks;
	  }): Promise<AgentTurnOutcome> {
	    const { threadId, turnId, model, modelReasoning, modelSelection, ownerUserId, controller } = args;
	    let currentSessionId = args.sessionId;
	    let environment = args.environment;
	    let supersededQuestionResponse: ResolvedUserQuestionResponse | null = null;
    try {
    await args.executionHooks?.checkpoint();
    const providerName = this.modelRunner.resolveProviderName(model);
    let loadedConversation = await this.conversationLoader.loadWithDiagnostics(threadId, {
      provider: providerName,
      targetModel: modelReasoning.providerModel,
      targetReasoning: modelReasoning.reasoning,
    });
    let conversation = loadedConversation.messages;
    let reconstruction = loadedConversation.reconstruction;
    const compactedBoundaryKeys = new Set<string>();
    const browserContext = (): BrowserAgentContext => ({ threadId, turnId,
      budId: environment.bud_id, machineId: environment.machine_id, ownerUserId: ownerUserId ?? "", signal: controller.signal,
      invocation: args.executionHooks?.invocation });
    const browserHandoffAvailable = async () => Boolean(this.browserToolExecutor && ownerUserId &&
      environment.mode === "normal" &&
      await this.browserToolExecutor.canHandoff(browserContext()));
    const browserAvailable = async () => Boolean(this.browserToolExecutor && ownerUserId &&
      environment.mode === "normal" && await this.browserToolExecutor.available(browserContext()));
    const parkForUserBrowser = async (nextCall?:AgentToolCallDirective) => {
      const handoff=await args.executionHooks?.parkUserBrowserHandoff?.(nextCall);
      if(!handoff)return false;
      this.transcriptWriter.emitBrowserHandoff(threadId,turnId,{type:"tool_call",tool:"browser_request_handoff",
        callId:handoff.call_id,args:{reason:handoff.reason}},handoff.client_id,new Date(),handoff);
      this.cancellations.clear(threadId);
      return true;
    };
	    this.debug("Starting agent run", {
	      threadId,
	      sessionId: currentSessionId,
	      model,
	      provider: providerName,
      entries: conversation.length,
      reasoningEffort: modelReasoning.reasoningLevel,
      reconstructionMode: reconstruction.mode,
    });
    if (reconstruction.degraded) {
      this.logger.info(
        {
	          threadId,
	          sessionId: currentSessionId,
	          provider: providerName,
          model,
          component: "agent",
          reconstruction,
        },
        "LLM conversation reconstruction degraded",
      );
    }

      await args.executionHooks?.checkpoint();
      const preTurnCompaction = await this.compactConversationIfNeeded({
	        threadId,
	        machineId: environment.machine_id,
	        turnId,
	        sessionId: currentSessionId,
        model,
        modelReasoning,
        providerName,
        phase: "pre_turn",
        reason: "context_limit",
        // Mirror the main-loop request shape (runtime instructions +
        // tool schemas) so the summary request shares its prompt-cache prefix.
        conversation: applyRuntimeInstructions(conversation, environment),
        tools: await this.getContextTools(environment, threadId, ownerUserId ?? null, args.executionHooks),
        ownerUserId,
        controller,
        compactedBoundaryKeys,
      });
      if (preTurnCompaction) {
        loadedConversation = preTurnCompaction.loadedConversation;
        conversation = loadedConversation.messages;
        reconstruction = loadedConversation.reconstruction;
      }

      let steps = 0;
      while (steps < config.agentMaxSteps) {
        if(await parkForUserBrowser())return {status:"waiting_for_user"};
	        if (controller.signal.aborted) {
	          throw new Error("agent_canceled");
	        }

	        const refreshedEnvironment = await this.refreshEnvironmentForProviderStep({
	          threadId,
	          ownerUserId,
	          currentSessionId,
	        });
	        currentSessionId = refreshedEnvironment.sessionId;
	        environment = refreshedEnvironment.snapshot;
	        this.runtime.setEnvironment(threadId, environment);
	        this.runtime.markThinking(threadId);
	        const modelTools = await this.getContextTools(environment, threadId, ownerUserId ?? null, args.executionHooks);
	        const conversationForModel = applyRuntimeInstructions(
	          conversation,
	          environment,
	        );
        let contextBaseline = captureContextBaseline(conversationForModel, {
          provider: providerName, model: modelReasoning.providerModel, reasoning: modelReasoning.reasoning,
          requestMode: buildRequestMode(providerName), checkpointId: reconstruction.checkpointId ?? null, tools: modelTools,
        });
        let llmCallId = createLlmCallId();
	        let modelResult: {
	          response: CanonicalResponse;
	          assistantClientId: string | null;
          reasoningSegments: StreamedReasoningSegment[];
          assistantTiming: AgentMessageTiming | null;
	        };
	        try {
	          await args.executionHooks?.checkpoint();
          modelResult = await this.modelRunner.invokeModel(
	            threadId,
	            turnId,
	            conversationForModel,
	            model,
	          modelReasoning,
	          controller.signal,
	          modelTools,
	          {
	            threadId,
	            machineId: environment.machine_id,
	            ownerUserId: ownerUserId ?? null,
	          },
	          { llmCallId },
	        );
	        } catch (err) {
          if (controller.signal.aborted) {
            throw new Error("agent_canceled");
          }
          if (!isProviderContextWindowError(err)) {
            throw err;
          }
          await args.executionHooks?.checkpoint();
          const retryCompaction = await this.compactConversationIfNeeded({
	            threadId,
	            machineId: environment.machine_id,
	            turnId,
	            sessionId: currentSessionId,
	            model,
            modelReasoning,
            providerName,
            phase: steps === 0 ? "pre_turn" : "mid_turn",
            reason: "context_error_retry",
            conversation: conversationForModel,
            tools: modelTools,
            ownerUserId,
            controller,
            force: true,
            compactedBoundaryKeys,
          });
          if (!retryCompaction) {
            throw err;
          }
          loadedConversation = retryCompaction.loadedConversation;
          conversation = loadedConversation.messages;
          reconstruction = loadedConversation.reconstruction;
          contextBaseline = captureContextBaseline(applyRuntimeInstructions(conversation, environment), {
            provider: providerName, model: modelReasoning.providerModel, reasoning: modelReasoning.reasoning,
            requestMode: buildRequestMode(providerName), checkpointId: reconstruction.checkpointId ?? null, tools: modelTools,
          });
          llmCallId = createLlmCallId();
	          await args.executionHooks?.checkpoint();
          modelResult = await this.modelRunner.invokeModel(
	            threadId,
	            turnId,
	            applyRuntimeInstructions(conversation, environment),
	            model,
	            modelReasoning,
	            controller.signal,
	            modelTools,
	            {
	              threadId,
	              machineId: environment.machine_id,
	              ownerUserId: ownerUserId ?? null,
	            },
	            { llmCallId },
	          );
	        }
        if (controller.signal.aborted) {
          throw new Error("agent_canceled");
        }
        await args.executionHooks?.checkpoint();
        const {
          response,
          assistantClientId: streamedAssistantClientId,
          reasoningSegments = [],
          assistantTiming = null,
        } = modelResult;
        const toolCalls = this.modelRunner.extractToolCalls(response);
        // A background request may have arrived during the final model step.
        if (!toolCalls.length && await parkForUserBrowser()) return { status: "waiting_for_user" };
        const responseForReplay = response.providerData?.provider === "openai" || providerName === "openai"
          ? {
              ...response,
              content: applyOpenAIAssistantPhaseFallback(
                response.content,
                toolCalls.length > 0 ? "commentary" : "final_answer",
              ),
            }
          : response;
        const finalDirective = toolCalls.length === 0
          ? this.modelRunner.parseFinalResponse(responseForReplay)
          : null;
        controller.signal.throwIfAborted();
        this.modelRunner.completeAssistantDraft(threadId, turnId, modelResult,
          finalDirective ? "final" : "intermediate");
        const visibleText = collectVisibleText(responseForReplay.content);
        let assistantMessageId: string | null = null;

	        if (toolCalls.length > 0 && visibleText.trim().length > 0) {
	          const assistantClientId = streamedAssistantClientId ?? generateMessageClientId();
	          const pathContext = currentSessionId
	            ? await this.getPathContextForSession(currentSessionId)
	            : null;
          const assistantMessage = await this.transcriptWriter.recordAssistantTextSegment({
            threadId,
            turnId,
            message: visibleText,
            clientId: assistantClientId,
            segmentKind: "intermediate",
            followedByToolCall: true,
            llmCallId,
            modelSelection,
            ownerUserId,
            pathContext,
            timing: assistantTiming,
          });
          assistantMessageId = assistantMessage.message_id;
        }

        await recordLlmCall({
          llmCallId,
          threadId,
          turnId,
          stepIndex: steps,
          provider: providerName,
          model: modelReasoning.providerModel,
          requestMode: buildRequestMode(providerName),
          providerResponseId: responseForReplay.id,
          output: responseForReplay.content,
          usage: responseForReplay.usage,
          assistantMessageId,
          ownerUserId,
          reconstruction,
          contextBaseline,
        });

        for (const segment of reasoningSegments) {
          await this.transcriptWriter.recordReasoningSegment({
            threadId,
            turnId,
            clientId: segment.clientId,
            text: segment.text,
            llmCallId: segment.llmCallId,
            index: segment.index,
            stepIndex: steps,
            provider: segment.provider,
            providerModel: segment.providerModel,
            startedAt: segment.startedAt,
            finishedAt: segment.finishedAt,
            modelSelection,
            ownerUserId,
          });
        }

        if (toolCalls.length > 0) {
          conversation.push({
            role: "assistant",
            content: responseForReplay.content,
          });

          const toolResultBlocks: CanonicalContentBlock[] = [];
          // Set when a `thread_wait` in this step registered a delivery: the turn ends after the step.
          let waitingForThreads = false;

          for (const toolCall of toolCalls) {
            if(await parkForUserBrowser(toolCall))return {status:"waiting_for_user"};
            await args.executionHooks?.checkpoint();
            const toolClientId = generateMessageClientId();
            const startedAt = new Date();
            if (await browserHandoffAvailable() && isBrowserToolDirective(toolCall) && toolCall.tool === "browser_request_handoff" && validBrowserInput(toolCall.tool, toolCall.args)) {
              if (!this.browserToolExecutor || !await browserAvailable()) throw new Error("browser_unavailable");
              await args.executionHooks?.beforeTool(toolCall);
              controller.signal.throwIfAborted();
              const handoff = await this.browserToolExecutor.park({ ...browserContext(), directive: toolCall,
                clientId: toolClientId, parkDurably: args.executionHooks?.parkBrowserHandoff });
              controller.signal.throwIfAborted();
              this.transcriptWriter.emitBrowserHandoff(threadId, turnId, toolCall, toolClientId, startedAt, handoff);
              this.cancellations.clear(threadId);
              return { status: "waiting_for_user" };
            }
            let reviewRequestFailure: DataRequestError | null = null;
            let bootstrapNoWork: Record<string, unknown> | null = null;
            if (toolCall.tool === "automations_request_activation") {
              if (!this.automationToolsEnabled || !args.executionHooks?.parkAutomationProposal) throw new Error("automation_tools_unavailable");
              await args.executionHooks.beforeTool(toolCall);
              if (controller.signal.aborted) throw new Error("agent_canceled");
              try {
                const proposal = await args.executionHooks.parkAutomationProposal(toolCall.callId, toolClientId, toolCall.args);
                this.transcriptWriter.emitAutomationProposal(threadId, turnId, toolCall.callId, toolClientId, startedAt, proposal);
                this.cancellations.clear(threadId);
                return { status: "waiting_for_user" };
              } catch (failure) {
                if (!(failure instanceof DataRequestError)) throw failure;
                reviewRequestFailure = failure;
              }
            }
            if (toolCall.tool === "automations_request_existing_contacts") {
              if (!this.automationToolsEnabled || !this.existingContactReviewsEnabled || !args.executionHooks?.parkBootstrapProposal)
                throw new Error("existing_contact_reviews_unavailable");
              await args.executionHooks.beforeTool(toolCall);
              if (controller.signal.aborted) throw new Error("agent_canceled");
              try {
                const result = await args.executionHooks.parkBootstrapProposal(toolCall.callId, toolClientId, toolCall.args);
                if (result.kind === "proposal") {
                  this.transcriptWriter.emitBootstrapProposal(threadId, turnId, toolCall.callId, toolClientId, startedAt, result.proposal);
                  this.cancellations.clear(threadId);
                  return { status: "waiting_for_user" };
                }
                bootstrapNoWork = { outcome: "no_work", member_count: 0, automation_id: result.automation_id };
              } catch (failure) {
                if (!(failure instanceof DataRequestError)) throw failure;
                reviewRequestFailure = failure;
              }
            }
            if (toolCall.tool === "data_request_api_key") {
              if (!this.appPermissionsEnabled || !args.executionHooks?.parkAppDataRequest) throw new Error("app_permissions_unavailable");
              await args.executionHooks.beforeTool(toolCall);
              if (controller.signal.aborted) throw new Error("agent_canceled");
              const request = await args.executionHooks.parkAppDataRequest(toolCall.callId, toolClientId, toolCall.args);
              this.transcriptWriter.emitAppPermissionRequest(threadId, turnId, toolCall.callId, toolClientId, startedAt, request);
              this.cancellations.clear(threadId);
              return { status: "waiting_for_user" };
            }
            // A request for a data source parks like the approvals above, unless the service
            // answers it at once (nothing to ask, or declined earlier in this turn).
            let sourceRequestSettled: Record<string, unknown> | null = null;
            let sourceRequestFailure: DataRequestError | null = null;
            if (isSourceRequestToolDirective(toolCall)) {
              if (!args.executionHooks?.parkSourceRequest) throw new Error("source_requests_unavailable");
              await args.executionHooks.beforeTool(toolCall);
              if (controller.signal.aborted) throw new Error("agent_canceled");
              try {
                const result = await args.executionHooks.parkSourceRequest(toolCall.callId, toolClientId, toolCall.args);
                if (result.kind === "request") {
                  this.transcriptWriter.emitSourceRequest(threadId, turnId, toolCall.callId, toolClientId, startedAt, result.request);
                  this.cancellations.clear(threadId);
                  return { status: "waiting_for_user" };
                }
                sourceRequestSettled = result.result;
              } catch (failure) {
                if (!(failure instanceof DataRequestError)) throw failure;
                sourceRequestFailure = failure;
              }
            }
            // A wait on other threads is delegation: it returns their results at once if they
            // are already done, or registers a delivery and ends the turn after this step.
            let threadWaitSettled: ExecutedThreadTool | null = null;
            if (isThreadToolDirective(toolCall) && toolCall.tool === "thread_wait") {
              if (!args.executionHooks?.registerThreadWait) throw new Error("thread_tools_unavailable");
              await args.executionHooks.beforeTool(toolCall);
              if (controller.signal.aborted) throw new Error("agent_canceled");
              const parsed = parseThreadWaitArgs(toolCall.args);
              try {
                if ("error" in parsed) throw new ThreadWaitError("invalid_arguments", parsed.error);
                const result = await args.executionHooks.registerThreadWait(toolCall.callId, toolClientId, parsed);
                if (result.kind === "waiting") waitingForThreads = true;
                threadWaitSettled = threadToolResult(toolCall, threadWaitResult(result));
              } catch (failure) {
                if (!(failure instanceof ThreadWaitError)) throw failure;
                threadWaitSettled = threadToolResult(toolCall, { error: failure.code, message: failure.message });
              }
            }
            let effectiveToolCall = toolCall;
            let durableQuestionRequestId: string | null = null;
            let pendingQuestionResponse:
              | ReturnType<AgentUserQuestionRegistry["register"]>
              | null = null;

            if (isUserQuestionToolDirective(toolCall)) {
              const created = await createAgentQuestionRequest({
                threadId,
                turnId,
                callId: toolCall.callId,
                clientId: toolClientId,
                request: toolCall.request,
                ownerUserId,
              });
              effectiveToolCall = {
                ...toolCall,
                request: created.request,
              };
              if (args.executionHooks?.parkQuestion) {
                durableQuestionRequestId = created.row.questionRequestId;
              } else {
                pendingQuestionResponse = this.userQuestions.register(threadId, created.row.questionRequestId);
              }
            }

            const { clientArgs } = this.transcriptWriter.emitToolCall(
              threadId,
              turnId,
              effectiveToolCall,
              toolClientId,
              startedAt,
            );

	            this.debug("Dispatching tool call", {
	              sessionId: currentSessionId,
	              threadId,
	              tool: effectiveToolCall.tool,
              ...((isGoogleToolDirective(effectiveToolCall) || isBrowserToolDirective(effectiveToolCall) || isWebRetrievalToolDirective(effectiveToolCall)
                || isPersonalDataToolDirective(effectiveToolCall) || isAutomationToolDirective(effectiveToolCall))
                ? {} : { args: clientArgs }),
              callId: effectiveToolCall.callId,
	            });

	            if (
	              isTerminalToolDirective(effectiveToolCall) ||
	              (!isGoogleToolDirective(effectiveToolCall) && !isUserQuestionToolDirective(effectiveToolCall) && !isWebRetrievalToolDirective(effectiveToolCall) && !isPersonalDataToolDirective(effectiveToolCall) && !isAutomationToolDirective(effectiveToolCall) && !isSourceRequestToolDirective(effectiveToolCall) && !isThreadToolDirective(effectiveToolCall) && !isBudToolDirective(effectiveToolCall))
	            ) {
	              const refreshedToolEnvironment = await this.refreshEnvironmentForProviderStep({
	                threadId,
	                ownerUserId,
	                currentSessionId,
	              });
	              currentSessionId = refreshedToolEnvironment.sessionId;
	              environment = refreshedToolEnvironment.snapshot;
	              this.runtime.setEnvironment(threadId, environment);
	            }

	            let execution: ExecutedAgentTool;
	            let shouldRefreshContext = false;
	            // The terminal this call targets: the one it names, else the default.
	            const targetSessionId = isTerminalToolDirective(effectiveToolCall) && effectiveToolCall.terminal
	              ? (await this.terminalSessionManager.getSessionByHandle(threadId, effectiveToolCall.terminal))?.sessionId ?? null
	              : currentSessionId;
	            const pathContextBefore = isTerminalToolDirective(effectiveToolCall)
	              ? targetSessionId
	                ? await this.getPathContextForSession(targetSessionId)
	                : null
	              : null;

            if (!reviewRequestFailure && !bootstrapNoWork && !isSourceRequestToolDirective(effectiveToolCall) && !threadWaitSettled) await args.executionHooks?.beforeTool(effectiveToolCall);
            if (controller.signal.aborted) throw new Error("agent_canceled");
            if (durableQuestionRequestId && args.executionHooks?.parkQuestion) {
              await args.executionHooks.parkQuestion(effectiveToolCall, durableQuestionRequestId);
              this.cancellations.clear(threadId);
              return { status: "waiting_for_user" };
            }
            if (isTerminalToolDirective(effectiveToolCall)) {
              const terminal = (onDispatched?: OnTerminalDispatch) =>
                this.toolExecutor.execute(threadId, effectiveToolCall, { machines: environment.machines, onDispatched });
              const claim = args.executionHooks?.parkTerminalCliWait;
              const lease = args.executionHooks?.invocation;
              if (lease && claim) {
                const result = await duringTerminal(lease.id, terminal, () => claim({
                  callId: effectiveToolCall.callId, tool: effectiveToolCall.tool, clientId: toolClientId,
                }));
                if ("wait" in result) {
                  const handoff = result.wait;
                  this.transcriptWriter.emitBrowserHandoff(threadId, turnId, { type: "tool_call",
                    tool: "browser_request_handoff", callId: handoff.call_id, args: { reason: handoff.reason } },
                    toolClientId, startedAt, handoff);
                  this.cancellations.clear(threadId);
                  this.settleTerminalWaitFinalizer(threadId);
                  return { status: "waiting_for_user" };
                }
                execution = result.value;
              } else execution = await terminal();
              shouldRefreshContext = effectiveToolCall.tool !== "terminal.observe";
            } else if (isTerminalManageToolDirective(effectiveToolCall)) {
              execution = await this.toolExecutor.executeManage(threadId, effectiveToolCall, { ownerUserId, machines: environment.machines });
            } else if (isBrowserToolDirective(effectiveToolCall)) {
              if (!this.browserToolExecutor) throw new Error("browser_unavailable");
              try {
                execution = await this.browserToolExecutor.execute({ ...browserContext(),
                  waitClientId: args.executionHooks?.browserWaitParked ? toolClientId : undefined }, effectiveToolCall);
              } catch (error) {
                if (!(error instanceof BrowserToolWait)) throw error;
                args.executionHooks!.browserWaitParked!();
                this.transcriptWriter.emitBrowserHandoff(threadId, turnId, effectiveToolCall,
                  toolClientId, startedAt, error.handoff);
                this.cancellations.clear(threadId);
                return { status: "waiting_for_user" };
              }
            } else if (isSourceRequestToolDirective(effectiveToolCall)) {
              const data = sourceRequestSettled ?? { error: sourceRequestFailure?.code ?? "source_request_failed", message: sourceRequestFailure?.message };
              const ok = sourceRequestSettled?.outcome === "granted";
              const summary = sourceRequestSettled ? String(sourceRequestSettled.next ?? "") : "The request was not made: " + String(data.error);
              execution = { directive: effectiveToolCall, args: effectiveToolCall.args, summary, outputTruncationReason: null,
                result: { kind: "source_access", ok, ...(sourceRequestFailure ? { error: sourceRequestFailure.code } : {}) },
                payload: { tool: effectiveToolCall.tool, call_id: effectiveToolCall.callId, args: effectiveToolCall.args,
                  kind: "source_access", ok, ...data, summary } };
            } else if (isThreadToolDirective(effectiveToolCall)) {
              execution = threadWaitSettled ?? (args.executionHooks?.invocation && ownerUserId
                ? await this.threadToolExecutor.execute({ threadId, ownerUserId, invocationId: args.executionHooks.invocation.id }, effectiveToolCall)
                : threadToolResult(effectiveToolCall, { error: "unavailable", message: "Starting and messaging other threads is not available in this turn." }));
            } else if (isBudToolDirective(effectiveToolCall)) {
              execution = args.executionHooks?.invocation && ownerUserId
                ? await this.budToolExecutor.execute({ threadId, ownerUserId, invocationId: args.executionHooks.invocation.id }, effectiveToolCall)
                : budToolResult(effectiveToolCall, { error: "unavailable", message: "This Bud's own files are not available in this turn." });
            } else if (isGoogleToolDirective(effectiveToolCall)) {
              execution = await this.googleToolExecutor.execute(threadId, effectiveToolCall, ownerUserId, controller.signal, args.executionHooks);
            } else if (isWebRetrievalToolDirective(effectiveToolCall)) {
              execution = await this.webRetrievalToolExecutor.execute(threadId, effectiveToolCall, ownerUserId, controller.signal, turnId);
            } else if (isPersonalDataToolDirective(effectiveToolCall)) {
              execution = await this.personalDataToolExecutor.execute(threadId, effectiveToolCall, ownerUserId, controller.signal, turnId);
            } else if (isAutomationToolDirective(effectiveToolCall)) {
              if (!this.automationToolsEnabled || !args.executionHooks?.executeAutomationTool)
                throw new Error("automation_tools_unavailable");
              let data: Record<string, unknown>;
              let error: string | undefined;
              try {
                if (reviewRequestFailure) throw reviewRequestFailure;
                if (effectiveToolCall.tool === "automations_request_existing_contacts") {
                  if (!bootstrapNoWork) throw new Error("bootstrap_request_not_parked");
                  data = bootstrapNoWork;
                } else {
                  if (effectiveToolCall.tool === "automations_request_activation") throw new Error("automation_request_not_parked");
                  data = await args.executionHooks.executeAutomationTool(effectiveToolCall.tool, effectiveToolCall.callId, effectiveToolCall.args);
                }
              }
              catch (failure) {
                if (!(failure instanceof DataRequestError)) throw failure;
                error = failure.code;
                data = { error: failure.code, message: failure.message };
              }
              const summary = error ? "Automation operation was not applied: " + error : bootstrapNoWork ? "No eligible existing contacts matched; no review or work was created." : "Automation operation completed.";
              execution = { directive: effectiveToolCall, args: effectiveToolCall.args, summary, outputTruncationReason: null,
                result: { kind: "automation", ok: !error, error },
                payload: { tool: effectiveToolCall.tool, call_id: effectiveToolCall.callId, args: effectiveToolCall.args,
                  kind: "automation", ok: !error, ...data, summary } };
            } else if (isUserQuestionToolDirective(effectiveToolCall)) {
              if (!pendingQuestionResponse) {
                throw new Error("missing_pending_question_response");
              }
              const resolvedQuestionResponse = await pendingQuestionResponse;
              supersededQuestionResponse =
                resolvedQuestionResponse.continuation === "supersede"
                  ? resolvedQuestionResponse
                  : null;
              execution = buildExecutedUserQuestionTool({
                directive: effectiveToolCall,
                toolResult: resolvedQuestionResponse.toolResult,
              });
            } else {
              throw new Error("unsupported_agent_tool");
            }

	            const finishedAt = new Date();
	            const timing = buildToolExecutionTiming(startedAt, finishedAt);
	            // Stamp the result with the terminal the call actually ran in.
	            const usedSessionId = isTerminalToolDirective(execution.directive)
	              ? (execution as ExecutedTerminalTool).result.sessionId ?? targetSessionId
	              : currentSessionId;
	            const pathContextAfter = shouldRefreshContext
	              ? usedSessionId
	                ? await this.getPathContextForSession(usedSessionId)
	                : null
	              : null;
	            let terminalVisibility: TerminalVisibilityMetadata | null = null;
	            if (isTerminalToolDirective(execution.directive) && usedSessionId) {
	              const terminalExecution = execution as ExecutedTerminalTool;
	              terminalVisibility = await this.buildTerminalVisibilityForToolResult(
	                usedSessionId,
	                terminalExecution.directive.tool === "terminal.observe"
	                  ? "terminal_observe"
	                  : "terminal_send",
	              );
	            }
            await args.executionHooks?.checkpoint();
            controller.signal.throwIfAborted();
            const { payload, message } = await this.transcriptWriter.recordToolResult({
              threadId,
              turnId,
              execution,
              terminalInvocation: isTerminalToolDirective(execution.directive) ? args.executionHooks?.invocation : undefined,
              clientId: toolClientId,
              timing,
              modelSelection,
              ownerUserId,
              llmCallId,
              pathContextBefore,
              pathContextAfter,
              terminalVisibility,
            });

            await recordLlmToolResultItem({
              llmCallId,
              threadId,
              sequence: responseForReplay.content.length + toolResultBlocks.length,
              toolCallId: effectiveToolCall.callId,
              content: JSON.stringify(payload),
              payload,
              messageId: message.message_id,
              ownerUserId,
            });

            await args.executionHooks?.afterTool(effectiveToolCall, execution, message.message_id);

            if (
              isTerminalToolDirective(execution.directive) &&
              (execution as ExecutedTerminalTool).result.superseded === true
            ) {
              // terminal.wait ended by a follow-up user message: the tool row
              // is recorded (above); finish this turn without another
              // provider call and release the route waiting to start the
              // next one.
              this.runtime.emit(threadId, {
                event: "final",
                data: {
                  turn_id: turnId,
                  status: "succeeded",
                  reason: "superseded_by_user_message",
                },
              });
              this.runtime.finishTurn(threadId);
	              this.debug("Agent terminal wait superseded by follow-up user message", {
	                threadId,
	                sessionId: currentSessionId,
	              });
              this.cancellations.clear(threadId);
              this.settleTerminalWaitFinalizer(threadId);
              return { status: "succeeded", reason: "superseded_by_user_message" };
            }

            if (supersededQuestionResponse?.continuation === "supersede") {
              this.runtime.emit(threadId, {
                event: "final",
                data: {
                  turn_id: turnId,
                  status: "succeeded",
                  reason: supersededQuestionResponse.reason ?? "superseded_by_user_message",
                },
              });
              this.runtime.finishTurn(threadId);
	              this.debug("Agent turn superseded by follow-up user message", {
	                threadId,
	                sessionId: currentSessionId,
	              });
              this.cancellations.clear(threadId);
              supersededQuestionResponse.onFinalized?.();
              supersededQuestionResponse = null;
              return { status: "succeeded", reason: "superseded_by_user_message" };
            }

            toolResultBlocks.push({
              type: "tool_result",
              tool_use_id: effectiveToolCall.callId,
              content: JSON.stringify(payload),
            });
          }

          if (toolResultBlocks.length > 0) {
            conversation.push({
              role: "user",
              content: toolResultBlocks,
            });
          }

          if (waitingForThreads) {
            // The results arrive later as a message in this thread, which starts
            // the next turn. Nothing more to do now: no further provider call.
            this.runtime.emit(threadId, {
              event: "final",
              data: { turn_id: turnId, status: "succeeded", reason: "waiting_for_threads" },
            });
            this.runtime.finishTurn(threadId);
            this.cancellations.clear(threadId);
            return { status: "succeeded", reason: "waiting_for_threads" };
          }

          steps += toolCalls.length;
	          await args.executionHooks?.checkpoint();
          const midTurnCompaction = await this.compactConversationIfNeeded({
	            threadId,
	            machineId: environment.machine_id,
	            turnId,
	            sessionId: currentSessionId,
            model,
            modelReasoning,
            providerName,
            phase: "mid_turn",
            reason: "context_limit",
            conversation: applyRuntimeInstructions(conversation, environment),
            tools: modelTools,
            ownerUserId,
            controller,
            compactedBoundaryKeys,
          });
          if (midTurnCompaction) {
            loadedConversation = midTurnCompaction.loadedConversation;
            conversation = loadedConversation.messages;
            reconstruction = loadedConversation.reconstruction;
          }
          continue;
        }

	        const directive = finalDirective!;
	        const assistantClientId = streamedAssistantClientId ?? generateMessageClientId();
	        const pathContext = currentSessionId
	          ? await this.getPathContextForSession(currentSessionId)
	          : null;
        await args.executionHooks?.checkpoint();
        await this.transcriptWriter.recordFinalAssistant({
          threadId,
          turnId,
          message: directive.message,
          status: directive.status,
          clientId: assistantClientId,
          modelSelection,
          ownerUserId,
          llmCallId,
          pathContext,
          timing: assistantTiming,
        });

        this.runtime.finishTurn(threadId);
	        this.debug("Agent final response", {
	          sessionId: currentSessionId,
          status: directive.status,
          textLength: directive.message.length,
        });
        this.cancellations.clear(threadId);
        return { status: directive.status };
      }

      throw new Error("agent reached max steps");
    } catch (err) {
      supersededQuestionResponse?.onFailed?.(err);
      this.settleTerminalWaitFinalizer(threadId, err);
      const canceled =
        controller.signal.aborted ||
        (err instanceof Error && err.message === "agent_canceled");
      this.cancellations.clear(threadId);
      this.userQuestions.rejectThread(threadId, new Error(canceled ? "agent_canceled" : "agent_failed"));
      if (canceled) {
        await markPendingAgentQuestionRequestsCanceled({ threadId, turnId });
      }
      const abortLike =
        canceled ||
        (err instanceof Error &&
          (err.name === "AbortError" || err.message === "The operation was aborted."));

      if (abortLike) {
        this.runtime.emit(threadId, {
          event: "final",
          data: {
            turn_id: turnId,
            status: "canceled",
            error: "Agent turn canceled",
          },
        });
        this.runtime.finishTurn(threadId);
	        this.debug("Agent turn canceled", { threadId, sessionId: currentSessionId });
        return { status: "canceled" };
      }

      const failure = formatAgentRuntimeFailure(err);
      const occurredAt = new Date().toISOString();
      const finalCursor = this.runtime.emit(threadId, {
        event: "final",
        data: {
          turn_id: turnId,
          status: "failed",
          error: failure.message,
          error_code: failure.code,
          retryable: failure.retryable,
        },
      });
      this.runtime.setLastError(
        threadId,
        {
          turn_id: turnId,
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
          occurred_at: occurredAt,
        },
        finalCursor,
      );
      this.runtime.finishTurn(threadId);

	      this.debug("Agent run failed", {
	        sessionId: currentSessionId,
        error: err instanceof Error ? err.message : err,
        errorCode: failure.code,
      });
      throw err;
    }
  }

	  private async refreshEnvironmentForProviderStep(args: {
	    threadId: string;
	    ownerUserId?: string | null;
	    currentSessionId: string | null;
	  }): Promise<{ snapshot: AgentEnvironmentSnapshot; sessionId: string | null }> {
	    let environment = await this.getEnvironmentForThread(args.threadId);
	    let sessionId = args.currentSessionId;

	    if (environment.mode === "normal" && !sessionId) {
	      try {
	        const session = await this.getOrCreateSession(args.threadId, args.ownerUserId);
	        sessionId = session.sessionId;
	      } catch (err) {
	        if (!isMachineDisconnectedTransportError(err)) {
	          throw err;
	        }
	        environment = await this.getEnvironmentForThread(args.threadId);
	        sessionId = null;
	      }
	    }

	    return { snapshot: environment, sessionId };
	  }

	  private async compactConversationIfNeeded(args: {
	    threadId: string;
	    machineId: MachineId | null;
	    turnId: string;
	    sessionId: string | null;
    model: string;
    modelReasoning: ResolvedModelReasoning;
    providerName: ReturnType<AgentModelRunner["resolveProviderName"]>;
    phase: "pre_turn" | "mid_turn";
    reason: "context_limit" | "model_downshift" | "context_error_retry";
    conversation: CanonicalMessage[];
    tools: CanonicalTool[];
    ownerUserId?: string | null;
    controller: AbortController;
    force?: boolean;
    compactedBoundaryKeys?: Set<string>;
  }): Promise<{ loadedConversation: Awaited<ReturnType<AgentConversationLoader["loadWithDiagnostics"]>> } | null> {
    const budget = resolveContextBudget({
      model: args.model,
      modelReasoning: args.modelReasoning,
    });
    const checkpoint = await getLatestCompletedContextCheckpoint(args.threadId);
    const usageAnchor = await loadLatestContextUsageAnchor(args.threadId);
    const checkedAt = new Date();
    const decision = buildContextBudgetDecision({
      model: args.model,
      provider: args.providerName,
      budget,
      conversation: args.conversation,
      checkpoint, usageAnchor,
      requestIdentity: { provider: args.providerName, model: args.modelReasoning.providerModel,
        reasoning: args.modelReasoning.reasoning, requestMode: buildRequestMode(args.providerName),
        checkpointId: checkpoint?.checkpointId ?? null, tools: args.tools },
      source: "active_agent_decision",
      phase: args.phase,
      reason: args.reason,
      turnId: args.turnId,
      toolSchemaTokens: estimateCanonicalToolsTokens(args.tools),
      checkedAt,
      now: checkedAt,
    });
    const estimatedTokens = decision.estimatedTokens;
    this.runtime.setContextBudget(args.threadId, decision.snapshot);
    const decisionLogMeta = buildCompactionDecisionLogMeta({
      threadId: args.threadId,
      turnId: args.turnId,
      phase: args.phase,
      reason: args.reason,
      model: args.model,
      providerName: args.providerName,
      modelReasoning: args.modelReasoning,
      force: args.force === true,
      conversationMessages: args.conversation.length,
      estimatedTokens,
      budget,
      snapshot: decision.snapshot,
    });
    if (!budget.enabled) {
      this.logger.info(
        {
          ...decisionLogMeta,
          skipReason: "auto_compaction_disabled",
        },
        "Skipping context compaction before provider request",
      );
      return null;
    }
    if (budget.invalidReason) {
      this.logger.warn(
        {
          ...decisionLogMeta,
          invalidReason: budget.invalidReason,
        },
        "Context compaction budget policy is invalid",
      );
      if (!args.force) {
        return null;
      }
    }
    if (!args.force && !decision.shouldCompact) {
      this.logger.info(
        {
          ...decisionLogMeta,
          skipReason: "below_threshold",
        },
        "Skipping context compaction before provider request",
      );
      return null;
    }

    const boundaries = await getCurrentContextCheckpointBoundary(args.threadId);
    const boundaryKey = contextCheckpointBoundaryKey(boundaries);
    if (args.compactedBoundaryKeys?.has(boundaryKey)) {
      this.logger.info(
        {
          ...decisionLogMeta,
          boundaryKey,
          skipReason: "duplicate_boundary",
        },
        "Skipping duplicate context compaction for current replay boundary",
      );
      return null;
    }

	    const pathContext = args.phase === "mid_turn" && args.sessionId
	      ? await this.getPathContextForSession(args.sessionId)
	      : null;

    this.logger.info(
      {
        ...decisionLogMeta,
      },
      "Compacting agent context before provider request",
    );

    const trigger = "auto" satisfies AgentContextCheckpointTrigger;
    const eventBase = buildCompactionEventBase({
      turnId: args.turnId,
      trigger,
      reason: args.reason,
      phase: args.phase,
      estimatedTokens,
      budget,
    });
    this.emitCompactionRuntimeEvent(args.threadId, "agent.compaction_start", eventBase);

    let compaction: CompactContextResult;
    try {
      compaction = await this.contextCompactor.compact({
        threadId: args.threadId,
        machineId: args.machineId,
        turnId: args.turnId,
        phase: args.phase,
        trigger,
        reason: args.reason,
        model: args.model,
        provider: args.providerName,
        modelReasoning: args.modelReasoning,
        conversation: args.conversation,
        tools: args.tools,
        inputTokensBefore: estimatedTokens,
        ownerUserId: args.ownerUserId,
        currentTerminalContext: await this.buildCompactionTerminalContext(args.threadId, pathContext),
        signal: args.controller.signal,
      });
    } catch (error) {
      this.emitCompactionRuntimeEvent(args.threadId, "agent.compaction_failed", {
        ...eventBase,
        ...serializeCompactionFailure(error),
        finished_at: new Date().toISOString(),
      });
      throw error;
    }

    const loadedConversation = await this.conversationLoader.loadWithDiagnostics(args.threadId, {
      provider: args.providerName,
      targetModel: args.modelReasoning.providerModel,
      targetReasoning: args.modelReasoning.reasoning,
    });
    const postCompactionCheckedAt = new Date();
    // Diagnostic only; never let a count failure break the turn.
    const compactionCount = await countCompletedContextCheckpoints(args.threadId).catch(() => null);
    const postCompactionBudget = buildContextBudgetStateFromConversation({
      model: args.model,
      provider: args.providerName,
      budget,
      conversation: loadedConversation.messages,
      checkpoint: compaction.checkpoint,
      source: "compaction_event",
      phase: args.phase,
      reason: args.reason,
      turnId: args.turnId,
      toolSchemaTokens: estimateCanonicalToolsTokens(args.tools),
      compactionCount,
      checkedAt: postCompactionCheckedAt,
      now: postCompactionCheckedAt,
    });
    this.runtime.setContextBudget(args.threadId, postCompactionBudget);

    this.emitCompactionRuntimeEvent(args.threadId, "agent.compaction_done", {
      ...eventBase,
      checkpoint_id: compaction.checkpoint.checkpointId,
      tokens_after: compaction.estimatedTokensAfter,
      finished_at: new Date().toISOString(),
      context_budget: postCompactionBudget,
      // The durable transcript row for this cut; clients upsert it like any
      // other message and fall back to a session notice when absent.
      message: compaction.message,
    });
    args.compactedBoundaryKeys?.add(boundaryKey);

    return {
      loadedConversation,
    };
  }

  private async resolveThreadOwnerUserId(threadId: string): Promise<string | null> {
    const thread = await db.query.threadTable.findFirst({
      where: eq(threadTable.threadId, threadId),
      columns: { createdByUserId: true },
    });

    return thread?.createdByUserId ?? null;
  }

  /**
   * What the model is told about its terminals after a compaction. With one
   * terminal this is that terminal's path context, as before. With several,
   * every open terminal is listed so handles survive the summary.
   */
  private async buildCompactionTerminalContext(
    threadId: string,
    pathContext: TerminalPathContext | null,
  ): Promise<string | null> {
    const base = formatTerminalPathContext(pathContext);
    const manager = this.terminalSessionManager as { listSessionsForThread?: (threadId: string) => Promise<TerminalSession[]> };
    const sessions = (await manager.listSessionsForThread?.(threadId)) ?? [];
    if (sessions.length <= 1) {
      return base;
    }
    const open = JSON.stringify(sessions.map((session) => ({
      terminal: session.handle,
      ...(session.label ? { label: session.label } : {}),
      default: session.isDefault,
      cwd: session.cwd,
    })));
    return `${base ? `${base}\n` : ""}Open terminals in this thread (pass a handle as \`terminal\`; omit it for the default): ${open}`;
  }

  private async getOrCreateSession(
    threadId: string,
    ownerUserId?: string | null,
    terminal?: string,
  ): Promise<TerminalSession> {
    // A named terminal must already be open; only the default opens on first use.
    let session = terminal
      ? await this.terminalSessionManager.getSessionByHandle(threadId, terminal)
      : await this.terminalSessionManager.getDefaultSessionForThread(threadId);
    if (!session && terminal) {
      throw new UnknownTerminalError(terminal, await this.terminalSessionManager.listSessionsForThread(threadId));
    }

    if (!session) {
      // No machine is named: the store opens it on the default machine of the thread's Bud.
      const ensured = await this.terminalSessionManager.openTerminal({
        threadId,
        createdByUserId: ownerUserId,
        mode: "default",
      });
      session = ensured.session;

      if (ensured.created) {
        this.logger.info(
          { threadId, sessionId: session.sessionId, machineId: session.machineId, component: "agent" },
          "Created new terminal session for thread",
        );
      }
    }

    // A terminal whose shell is gone is handed to the tool as it is: the tool
    // decides whether the call restarts it (`TerminalToolExecutor`).
    if (session.state === "lost") {
      return session;
    }

    const { ok, resumed, error } = await this.terminalSessionManager.ensureSession(session.sessionId);
    if (!ok) {
      if (error === TERMINAL_LOST) {
        return (await this.terminalSessionManager.getSession(session.sessionId)) ?? session;
      }
      throw new Error(error ?? "Failed to ensure terminal session");
    }

    if (resumed) {
      this.logger.info(
        { sessionId: session.sessionId, component: "agent" },
        "Resumed existing terminal session",
      );
    }

    return session;
  }

  private async getPathContextForSession(sessionId: string): Promise<TerminalPathContext | null> {
    const manager = this.terminalSessionManager as {
      getPathContextForSession?: (sessionId: string) => Promise<TerminalPathContext | null>;
    };
    return manager.getPathContextForSession?.(sessionId) ?? null;
  }

  private async buildTerminalVisibilityForToolResult(
    sessionId: string,
    source: TerminalVisibilityMetadata["source"],
  ): Promise<TerminalVisibilityMetadata | null> {
    const session = await this.terminalSessionManager.getSession(sessionId);
    if (!session) {
      return null;
    }

    return buildTerminalVisibilityMetadata({
      sessionId,
      source,
      outputLogBytes: session.outputLogBytes,
      cwd: session.cwd,
      // Proto 0.3 retired readiness assessments; the watermark now keys off
      // output bytes and cwd only.
      readiness: null,
    });
  }

  private debug(message: string, meta?: Record<string, unknown>): void {
    if (!this.debugEnabled) {
      return;
    }
    this.logger.info({ ...meta, component: "agent" }, message);
  }

  private async persistQuestionResponseFallbackMessage(
    accepted: AcceptedQuestionResponse,
    ownerUserId: string,
  ): Promise<{ messageId: string; clientId: string }> {
    const thread = await db.query.threadTable.findFirst({
      where: eq(threadTable.threadId, accepted.questionRequest.threadId),
    });
    if (!thread) {
      throw new Error("thread_not_found");
    }

    const selection = resolveEffectiveModelSelection({
      threadModel: thread.modelId,
      threadReasoning: thread.reasoningEffort,
      serviceDefaultModel: config.defaultModel,
    });
    const clientId = generateMessageClientId();
    const content = accepted.toolResult.summary_markdown;
    if (this.durableInvocations) {
      const admitted = await this.durableInvocations.admit({ owner: ownerUserId, threadId: thread.threadId,
        origin: "human", idempotencyKey: `legacy-question:${accepted.questionRequest.questionRequestId}`,
        text: content, model: selection.model, reasoningEffort: selection.reasoningEffort,
        metadata: { source: "ask_user_questions", question_request_id: accepted.questionRequest.questionRequestId,
          schema: accepted.toolResult.schema, model: selection.model, reasoning_effort: selection.reasoningEffort } });
      return { messageId: admitted.message.messageId, clientId: admitted.message.clientId };
    }
    const [message] = await db
      .insert(messageTable)
      .values({
        clientId,
        threadId: thread.threadId,
        role: "user",
        displayRole: "User",
        content,
        createdByUserId: ownerUserId,
        metadata: {
          source: "ask_user_questions",
          question_request_id: accepted.questionRequest.questionRequestId,
          schema: accepted.toolResult.schema,
          model: selection.model,
          reasoning_effort: selection.reasoningEffort,
          model_selection_source: selection.source,
        },
      })
      .returning({ messageId: messageTable.messageId });

    await recordThreadMessageMetadata(thread.threadId, content);
    await this.startUserMessage(thread.threadId, {
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      modelSelectionSource: selection.source,
      ownerUserId,
    });

    return { messageId: message.messageId, clientId };
  }

  private async withThreadTransition<T>(
    threadId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.threadTransitions.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.catch(() => undefined).then(() => current);
    this.threadTransitions.set(threadId, next);

    await previous.catch(() => undefined);

    try {
      return await action();
    } finally {
      release();
      if (this.threadTransitions.get(threadId) === next) {
        this.threadTransitions.delete(threadId);
      }
    }
  }

  private async recordStaleSupersededQuestionToolResult(
    accepted: AcceptedQuestionResponse,
    answeredByUserId: string,
  ): Promise<void> {
    const alreadyRecorded = await this.hasMessageForClientId(accepted.questionRequest.clientId);
    if (alreadyRecorded) {
      return;
    }

    const thread = await db.query.threadTable.findFirst({
      where: eq(threadTable.threadId, accepted.questionRequest.threadId),
      columns: {
        threadId: true,
        modelId: true,
        reasoningEffort: true,
        createdByUserId: true,
      },
    });
    if (!thread) {
      throw new Error("thread_not_found");
    }

    const selection = resolveEffectiveModelSelection({
      threadModel: thread.modelId,
      threadReasoning: thread.reasoningEffort,
      serviceDefaultModel: config.defaultModel,
      validateAvailability: false,
    });
    const directive: UserQuestionToolCallDirective = {
      type: "tool_call",
      tool: ASK_USER_QUESTIONS_TOOL,
      request: accepted.request,
      callId: accepted.questionRequest.callId,
    };
    const execution = buildExecutedUserQuestionTool({
      directive,
      toolResult: accepted.toolResult,
    });
    const startedAt = accepted.questionRequest.createdAt;
    const finishedAt = accepted.questionRequest.answeredAt ?? new Date();

    await this.transcriptWriter.recordToolResult({
      threadId: accepted.questionRequest.threadId,
      turnId: accepted.questionRequest.turnId,
      execution,
      clientId: accepted.questionRequest.clientId,
      timing: buildToolExecutionTiming(startedAt, finishedAt),
      modelSelection: {
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        source: selection.source,
      },
      ownerUserId: thread.createdByUserId ?? answeredByUserId,
    });
  }

  private async hasMessageForClientId(clientId: string): Promise<boolean> {
    const [message] = await db
      .select({ messageId: messageTable.messageId })
      .from(messageTable)
      .where(eq(messageTable.clientId, clientId))
      .limit(1);

    return Boolean(message);
  }

  private emitSupersededFinalIfCurrent(threadId: string, turnId: string): void {
    const snapshot = this.runtime.getSnapshot(threadId);
    if (snapshot.turn_id !== turnId) {
      return;
    }

    this.runtime.emit(threadId, {
      event: "final",
      data: {
        turn_id: turnId,
        status: "succeeded",
        reason: "superseded_by_user_message",
      },
    });
    this.runtime.finishTurn(threadId);
    this.cancellations.clear(threadId);
  }

  private emitCompactionRuntimeEvent(
    threadId: string,
    event: "agent.compaction_start" | "agent.compaction_done" | "agent.compaction_failed",
    data: AgentCompactionRuntimeEvent,
  ): void {
    const cursor = this.runtime.emit(threadId, { event, data });
    this.runtime.markThinking(threadId, cursor);
  }
}

type AgentCompactionRuntimeEvent =
  | AgentCompactionStartEvent
  | AgentCompactionDoneEvent
  | AgentCompactionFailedEvent;

type AgentCompactionEventBase = {
  turn_id: string;
  trigger: AgentContextCheckpointTrigger;
  reason: AgentContextCheckpointReason;
  phase: AgentContextCheckpointPhase;
  tokens_before: number;
  threshold_tokens: number | null;
  context_window_tokens: number | null;
  usable_context_window_tokens: number | null;
  reserved_output_tokens: number | null;
  usable_input_window_tokens: number | null;
  effective_budget_tokens: number | null;
  started_at: string;
};

type AgentCompactionStartEvent = AgentCompactionEventBase;

type AgentCompactionDoneEvent = AgentCompactionEventBase & {
  checkpoint_id: string;
  tokens_after: number;
  finished_at: string;
  context_budget?: ContextBudgetSnapshot | null;
  /** The durable `role: "compaction"` transcript row for this checkpoint (additive). */
  message?: SerializedCompactionMessage;
};

type AgentCompactionFailedEvent = AgentCompactionEventBase & {
  error_code: string;
  retryable: boolean;
  finished_at: string;
};

function buildCompactionDecisionLogMeta(args: {
  threadId: string;
  turnId: string;
  phase: AgentContextCheckpointPhase;
  reason: AgentContextCheckpointReason;
  model: string;
  providerName: ReturnType<AgentModelRunner["resolveProviderName"]>;
  modelReasoning: ResolvedModelReasoning;
  force: boolean;
  conversationMessages: number;
  estimatedTokens: number;
  budget: ContextBudget;
  snapshot: ContextBudgetSnapshot;
}): Record<string, unknown> {
  return {
    threadId: args.threadId,
    turnId: args.turnId,
    phase: args.phase,
    reason: args.reason,
    model: args.model,
    provider: args.providerName,
    providerModel: args.modelReasoning.providerModel,
    reasoningEffort: args.modelReasoning.reasoningLevel,
    force: args.force,
    conversationMessages: args.conversationMessages,
    estimatedTokens: args.estimatedTokens,
    estimateBasis: args.snapshot.status === "available" ? args.snapshot.basis : null,
    anchorCallId: args.snapshot.status === "available" ? args.snapshot.provider_usage_estimate?.llm_call_id ?? null : null,
    thresholdTokens: args.budget.thresholdTokens,
    thresholdRatio: args.budget.thresholdRatio,
    percentOfThreshold: safeTokenRatio(args.estimatedTokens, args.budget.thresholdTokens),
    contextWindowTokens: args.budget.contextWindowTokens,
    usableContextWindowTokens: args.budget.usableContextWindowTokens,
    reservedOutputTokens: args.budget.reservedOutputTokens,
    usableInputWindowTokens: args.budget.usableInputWindowTokens,
    effectiveInputBudgetTokens: args.budget.effectiveInputBudgetTokens,
    messageEstimatedTokens: args.snapshot.status === "available"
      ? args.snapshot.message_estimated_tokens
      : null,
    toolSchemaTokens: args.snapshot.status === "available"
      ? args.snapshot.tool_schema_tokens
      : null,
    budgetEnabled: args.budget.enabled,
    budgetInvalidReason: args.budget.invalidReason,
    budgetRequestKind: args.budget.requestKind,
    budgetSource: args.snapshot.source,
    budgetSnapshotStatus: args.snapshot.status,
    budgetSnapshotCheckedAt: args.snapshot.checked_at,
    component: "agent_context_compaction",
  };
}

function buildCompactionEventBase(args: {
  turnId: string;
  trigger: AgentContextCheckpointTrigger;
  reason: AgentContextCheckpointReason;
  phase: AgentContextCheckpointPhase;
  estimatedTokens: number;
  budget: ContextBudget;
}): AgentCompactionEventBase {
  return {
    turn_id: args.turnId,
    trigger: args.trigger,
    reason: args.reason,
    phase: args.phase,
    tokens_before: args.estimatedTokens,
    threshold_tokens: args.budget.thresholdTokens,
    context_window_tokens: args.budget.contextWindowTokens,
    usable_context_window_tokens: args.budget.usableContextWindowTokens,
    reserved_output_tokens: args.budget.reservedOutputTokens,
    usable_input_window_tokens: args.budget.usableInputWindowTokens,
    effective_budget_tokens: args.budget.effectiveInputBudgetTokens,
    started_at: new Date().toISOString(),
  };
}

function safeTokenRatio(numerator: number, denominator: number | null): number | null {
  return denominator && denominator > 0 ? numerator / denominator : null;
}

function serializeCompactionFailure(error: unknown): {
  error_code: string;
  retryable: boolean;
} {
  if (isProviderContextWindowError(error)) {
    return {
      error_code: "context_window_exceeded",
      retryable: true,
    };
  }

  if (error instanceof Error && error.message === "context_compaction_empty_summary") {
    return {
      error_code: "empty_summary",
      retryable: true,
    };
  }

  return {
    error_code: "context_compaction_failed",
    retryable: false,
  };
}

function collectVisibleText(content: CanonicalContentBlock[]): string {
  return content
    .filter((block): block is Extract<CanonicalContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function applyOpenAIAssistantPhaseFallback(
  content: CanonicalContentBlock[],
  fallbackPhase: AssistantMessagePhase,
): CanonicalContentBlock[] {
  return content.map((block) => {
    if (block.type !== "text" || block.assistantPhase) {
      return block;
    }
    return {
      ...block,
      assistantPhase: fallbackPhase,
    };
  });
}

function formatTerminalPathContext(pathContext: TerminalPathContext | null): string | null {
  if (!pathContext) {
    return null;
  }
  return JSON.stringify(pathContext);
}

function contextCheckpointBoundaryKey(
  boundaries: Awaited<ReturnType<typeof getCurrentContextCheckpointBoundary>>,
): string {
  return [
    boundaries.messageCreatedAt ?? "",
    boundaries.messageId ?? "",
    boundaries.llmCallCreatedAt ?? "",
    boundaries.llmCallId ?? "",
  ].join("|");
}
