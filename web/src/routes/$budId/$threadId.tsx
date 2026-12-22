import { requestViewport } from '@/features/browser/request-viewport'
import { BrowserWaitActionsContext, BrowserPaneContext, useBrowserPane } from '@/features/browser/pane'
import { BrowserViewer, type BrowserReturnAction } from '@/features/browser/viewer'
import { useAuthSession } from '@/contexts/auth-session-context'
import { ChatDataContext } from '@/components/chat-data-context'
/**
 * Thread View - workspace for an existing thread
 *
 * RELATED FILE: See new.tsx for the new thread workspace.
 * These two routes share similar layout structure and components.
 * When modifying layout or shared behavior, check BOTH files.
 *
 * DO NOT REMOVE THIS COMMENT - it prevents accidental divergence.
 */

import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useIsMobile } from '@/lib/use-viewport'
import { readStoredWorkbenchView, resolveInitialViewMode, writeStoredWorkbenchView } from '@/features/threads/workbench-view'
import { useState, useCallback, useMemo, useRef, useEffect, type CSSProperties, type FormEvent } from 'react'
import { WorkspaceShell } from '@/components/workbench/workspace-shell'
import { ModelContextView } from '@/components/workbench/model-context-view'
import { ChatPaneResizeHandle, useChatPaneWidth } from '@/components/workbench/chat-pane-resize'
import { CommandComposer } from '@/components/workbench/command-composer'
import { ChatTimeline, type ChatTimelineNotice } from '@/components/workbench/chat-timeline'
import { ThreadTerminalPane } from '@/components/workbench/thread-terminal-pane'
import { showTerminalInterrupt } from '@/features/threads/terminal-interrupt'
import { ThreadTerminalGridPane } from '@/components/workbench/thread-terminal-grid-pane'
import { FileViewerPane } from '@/components/workbench/file-viewer-pane'
import { WebViewPane } from '@/components/workbench/web-view-pane'
import { DebugPanel } from '@/components/debug-panel'
import { usePendingRequests, pendingInventory } from '@/features/threads/use-pending-requests'
import { useContextBudget } from '@/features/threads/use-context-budget'
import { useForkSource, useStartedBySource } from '@/features/threads/use-fork-source'
import { useStartedThreads } from '@/features/threads/use-started-threads'
import { useThreadWaits } from '@/features/threads/use-thread-waits'
import { useThreadListed } from '@/features/threads/use-thread-listed'
import { isThreadToolName } from '@/features/threads/started-threads'
import { ThreadLinksContext, type ThreadLinks } from '@/features/threads/thread-links-context'
import { getThread } from '@/lib/threads-api'
import { ForkMarker, StartedByMarker } from '@/components/workbench/fork-marker'
import { StartedThreads } from '@/components/workbench/started-threads'
import { ThreadWaitsStrip } from '@/components/workbench/thread-waits-strip'
import { ThreadListedNotice } from '@/components/workbench/thread-listed-notice'
import { useAgentStream } from '@/features/threads/use-agent-stream'
import { getAgentStateRuntimeErrorMessage } from '@/features/threads/agent-state-error'
import { useFileViewer } from '@/features/threads/use-file-viewer'
import { useWebView } from '@/features/threads/use-web-view'
import { applyTerminalMachinePresence } from '@/features/threads/agent-environment'
import { useTerminalSession } from '@/features/threads/use-terminal-session'
import { useThreadTerminals } from '@/features/threads/use-thread-terminals'
import { TerminalTagContext } from '@/features/threads/terminal-tag-context'
import {
  isTerminalToolName,
  toolTerminalTarget,
  transcriptUsesSeveralTerminals,
  type ToolTerminalTarget,
} from '@/features/threads/thread-terminals'
import { THREAD_MESSAGE_PAGE_LIMIT, useThreadMessages } from '@/features/threads/use-thread-messages'
import { invocationSummary, invocationAllowsLiveActivity, mergeInvocationEvent, invocationNotice, invocationReviewPrompt, readDismissedInvocationNotices, dismissInvocationNotice } from '@/features/threads/invocation-state'
import { submitQuestionResponseFlow, type QuestionResponseContinuation } from '@/features/threads/question-response-submit'
import {
  getStatusFromAgentState,
  createAssistantActivityGateFromAgentState,
  deriveAssistantActivityIndicatorVisible,
  reduceAssistantActivityGate,
} from '@/features/threads/assistant-activity-indicator-state'
import {
  apiFetch,
  apiFetchJson,
  isApiError,
} from '@/lib/transport'
import {
  isAuthRedirectPending,
} from '@/lib/auth-redirect'
import { toLoginRedirect } from '@/lib/route-auth'
import {
  normalizeReasoningForModel,
  isLocalModel,
  useAvailableModels,
  type ReasoningLevel,
} from '@/lib/models'
import type {
  ApiAgentEnvironment,
  ApiAgentState,
  ApiAgentCompactionDoneEvent,
  ApiAgentCompactionFailedEvent,
  ApiAgentCompactionStartEvent,
  ApiAskUserQuestionsRequest,
  ApiAskUserQuestionsResponseInput,
  ApiCreateMessageResponse,
  ApiThreadOpen,
  ApiThread,
} from '@/lib/api-types'
import type { OpenFileCandidate } from '@/lib/file-paths'
import { WebViewEvents, type ViewChange } from '@/features/threads/web-view-events'
import { getToolName } from '@/lib/agent-message-metadata'
import type { TranscriptMode, ViewMode, WorkbenchStatus } from '@/components/workbench/workspace-top-bar'
import { useBudRouteContext } from '@/contexts/bud-route-context'
import { useLayout } from '@/contexts/layout-context'
import { useBudStatus } from '@/contexts/bud-status-context'
import 'xterm/css/xterm.css'

export const Route = createFileRoute('/$budId/$threadId')({
  loader: async ({ params, location }) => {
    try {
      const { transcript: messagePage, agent_state: agentState, thread } = await apiFetchJson<ApiThreadOpen>(
        `/api/threads/${params.threadId}/open?limit=${THREAD_MESSAGE_PAGE_LIMIT}`,
        { redirectOnUnauthorized: false },
      )
      return { messagePage, agentState, thread }
    } catch (error) {
      if (isApiError(error, 401)) {
        throw toLoginRedirect(location.href)
      }
      throw error
    }
  },
  component: ThreadView,
})

function ThreadView() {
  const { threadId } = Route.useParams()
  const { currentUser } = useAuthSession()
  return <ThreadViewContent key={`${currentUser?.user.id}:${threadId}`} />
}

function ThreadViewContent() {
  const { budId, threadId } = Route.useParams()
  const {
    messagePage: initialMessagePage,
    agentState: initialAgentState,
    thread: initialThread,
  } = Route.useLoaderData()
  const { threads, buds, upsertThreadSummary: upsertListRow, patchThreadSummary, defaultMachineId, openAddMachine, openMachineSettings, machineRevision, refreshMachines } = useBudRouteContext()
  const navigate = useNavigate()
  const openThread = useCallback((targetBudId: string, targetThreadId: string) => {
    void navigate({ to: '/$budId/$threadId', params: { budId: targetBudId, threadId: targetThreadId } })
  }, [navigate])
  const forkSource = useForkSource(initialThread)
  const forkMarker = useMemo(() => forkSource && <ForkMarker source={forkSource} onOpenThread={openThread} />, [forkSource, openThread])
  const startedBySource = useStartedBySource(initialThread)
  const startedByMarker = useMemo(
    () => startedBySource && <StartedByMarker source={startedBySource} onOpenThread={openThread} />,
    [startedBySource, openThread],
  )
  // Whether this thread is in the thread list. An unlisted thread is opened by
  // id and must not be put in the list by the upserts below.
  const threadListed = useThreadListed(initialThread, upsertListRow)
  const listedRef = useRef(threadListed.listed)
  listedRef.current = threadListed.listed
  const upsertThreadSummary = useCallback((thread: Parameters<typeof upsertListRow>[0]) => {
    if (listedRef.current) upsertListRow(thread)
  }, [upsertListRow])
  // The title of a thread that is not in the list has no row to live in.
  const [liveTitle, setLiveTitle] = useState<string | null>(null)

  // Thread panel visibility - from global context (shared across all buds/threads)
  const { threadPanelOpen, toggleThreadPanel } = useLayout()

  // Machine presence from the terminal stream; the context maps it to Buds.
  const { updateMachineStatus } = useBudStatus()

  const currentThreadRef = useRef({ threadId })
  if (currentThreadRef.current.threadId !== threadId) currentThreadRef.current = { threadId }
  useEffect(() => {
    currentThreadRef.current = { threadId }
    return () => { currentThreadRef.current = { threadId: '' } }
  }, [threadId])
  const [durableState, setDurableState] = useState(initialAgentState)
  const durableStateRef = useRef(durableState)
  durableStateRef.current = durableState
  const durableSummary = invocationSummary(durableState)
  const reviewedInvocation = durableSummary?.invocation.status === 'needs_review' ? durableSummary.invocation : null
  const reviewPrompt = reviewedInvocation ? invocationReviewPrompt(reviewedInvocation) : null
  const [dismissedNotices, setDismissedNotices] = useState(readDismissedInvocationNotices)
  const durableNotice = invocationNotice(durableSummary, dismissedNotices)
  const reviewKey = reviewedInvocation ? `${threadId}:${reviewedInvocation.invocation_id}:${reviewedInvocation.updated_at}` : null
  const [reviewSubmitting, setReviewSubmitting] = useState(false)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const reviewInFlightRef = useRef(false)
  useEffect(() => {
    setReviewError(null)
  }, [reviewKey])
  const [messageText, setMessageText] = useState('')
  const [status, setStatus] = useState<WorkbenchStatus>(getStatusFromAgentState(initialAgentState))
  const [agentEnvironment, setAgentEnvironment] = useState<ApiAgentEnvironment | null>(
    initialAgentState.environment ?? null,
  )
  const { contextBudget, applyContextBudget, refreshContextBudget } = useContextBudget(threadId, initialAgentState.context_budget)
  const [assistantActivityGate, setAssistantActivityGate] = useState(() =>
    createAssistantActivityGateFromAgentState(initialAgentState),
  )
  const [activeCompaction, setActiveCompaction] = useState<ApiAgentCompactionStartEvent | null>(null)
  const [contextCompactionNotices, setContextCompactionNotices] = useState<ChatTimelineNotice[]>([])
  const [error, setError] = useState<string | null>(() => getAgentStateRuntimeErrorMessage(initialAgentState))
  const [questionSubmitError, setQuestionSubmitError] = useState<string | null>(null)
  // Agent-work collapse inputs (design/web-agent-work-collapse.md): the
  // active run's turn id keeps its work group live; final-event outcomes
  // drive failed/canceled badges (session-local — no persisted run status).
  const [liveTurnId, setLiveTurnId] = useState<string | null>(
    invocationAllowsLiveActivity(initialAgentState) ? initialAgentState.turn_id : null,
  )
  const [turnOutcomes, setTurnOutcomes] = useState<ReadonlyMap<string, 'succeeded' | 'failed' | 'canceled'>>(
    () => new Map(),
  )
  const noteLiveTurn = useCallback((turnId: string) => {
    setLiveTurnId((current) => (current === turnId ? current : turnId))
  }, [])
  // Threads this thread's agent started: read on open, when a turn starts or
  // ends, after a thread tool result, and on a timer while any is still moving.
  const { threads: startedThreads, refresh: refreshStartedThreads } = useStartedThreads(threadId, liveTurnId !== null)
  // What this thread is waiting for (`thread_wait`), shown above the composer with Stop.
  const threadWaits = useThreadWaits(threadId, liveTurnId !== null)
  const refreshThreadWaits = threadWaits.refresh
  const threadLinks = useMemo<ThreadLinks>(() => ({
    openThread: (targetBudId, targetThreadId) => {
      if (targetBudId) return openThread(targetBudId, targetThreadId)
      // A row that names a thread without its Bud (`thread_wait`): read the thread for it.
      getThread(targetThreadId).then(
        (row) => openThread(row.bud_id, row.thread_id),
        (failure) => setError(isApiError(failure, 404) ? 'That thread no longer exists.' : 'Could not open that thread.'),
      )
    },
    budIdForThread: (targetThreadId) => startedThreads.find((thread) => thread.thread_id === targetThreadId)?.bud_id ?? null,
    budAccentColor: (targetBudId) => buds.find((bud) => bud.bud_id === targetBudId)?.accent_color ?? null,
    budId,
    openBudContent: (targetBudId, commit) => {
      void navigate({ to: '/$budId/content', params: { budId: targetBudId }, search: commit ? { commit } : {} })
    },
  }), [budId, buds, navigate, openThread, startedThreads])
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningLevel>('low')
  const isMobile = useIsMobile()
  const { width: chatPaneWidth, setFraction: setChatPaneFraction } = useChatPaneWidth()
  const chatPaneRef = useRef<HTMLDivElement | null>(null)
  // Chat transcript vs the exact model context; session-only, reset per thread.
  const [transcriptMode, setTranscriptMode] = useState<TranscriptMode>('chat')
  useEffect(() => {
    setTranscriptMode('chat')
  }, [threadId])
  const [viewMode, changeView] = useState<ViewMode>(() =>
    resolveInitialViewMode(
      typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
      readStoredWorkbenchView(typeof window !== 'undefined' ? window.localStorage : null),
    ),
  )
  const viewRevision = useRef(0)
  const setViewMode = useCallback((view: ViewMode) => {
    viewRevision.current++
    changeView(view)
  }, [])
  const [webViewEvents] = useState(() => new WebViewEvents(initialMessagePage.messages))
  const revealBrowser = useCallback(() => setViewMode('browser'), [setViewMode])
  const browserPane = useBrowserPane(threadId, initialMessagePage.messages, initialAgentState, revealBrowser, viewRevision)
  const [browserControlError, setBrowserControlError] = useState<{sessionId: string; message: string} | null>(null)
  const [browserReturnAction, setBrowserReturnAction] = useState<BrowserReturnAction | null>(null)
  const handleViewChange = useCallback((view: ViewMode) => {
    // Clicking the already-active viewer tab collapses the viewer: chat
    // fills the workspace on desktop; on mobile it returns to the chat view.
    const next = view === viewMode && view !== 'chat' ? (isMobile ? 'chat' : 'none') : view
    setViewMode(next)
    writeStoredWorkbenchView(typeof window !== 'undefined' ? window.localStorage : null, next)
  }, [setViewMode, isMobile, viewMode])
  // Growing past md with 'chat' selected: chat is no longer a peer view.
  // Shrinking below md: land on the chat view (the desktop viewer selection
  // must not carry over), and 'none' has no mobile meaning either.
  const wasMobileRef = useRef(isMobile)
  useEffect(() => {
    const wasMobile = wasMobileRef.current
    wasMobileRef.current = isMobile
    if (!isMobile && viewMode === 'chat') {
      setViewMode(
        resolveInitialViewMode(false, readStoredWorkbenchView(window.localStorage)),
      )
    } else if (isMobile && (!wasMobile || viewMode === 'none')) {
      setViewMode('chat')
    }
  }, [setViewMode, isMobile, viewMode])
  const grantKey = buds.find(bud => bud.bud_id === budId)?.machines
    .map(machine => machine.machine_id + (machine.is_default ? '*' : '')).join(',')
  const { models, selectedModel, setSelectedModel, defaultReasoningEffort } = useAvailableModels(
    budId, `${machineRevision} ${grantKey}`, initialThread.effective_model)
  const environmentRevision = useRef(0)
  const initializedModelSelectionThreadRef = useRef<string | null>(null)
  const persistModelSelectionSeqRef = useRef(0)
  const explicitSelectionThreadRef = useRef<string | null>(null)
  useEffect(() => { explicitSelectionThreadRef.current = null }, [threadId])
  const outputActivityRevision = useRef(0)
  const refreshSequence = useRef(0)
  const cancelAgentTurnRequestedRef = useRef(false)
  const cancelAgentTurnInFlightRef = useRef(false)
  const shouldAbortForUnauthorized = useCallback((response?: Response | null) => {
    return isAuthRedirectPending() || response?.status === 401
  }, [])
  const handleFeatureError = useCallback((message: string) => {
    setError(message)
  }, [])
  // The thread's live terminals come from its row (kept current by the owner
  // feed); the loader's copy covers a thread outside the loaded list window.
  const threadTerminals = useThreadTerminals({
    threadId,
    rowTerminals: threads.find((thread) => thread.thread_id === threadId)?.terminals ?? initialThread.terminals,
    initialTarget: isTerminalToolName(initialAgentState.pending_tool?.name)
      ? toolTerminalTarget(initialAgentState.pending_tool)
      : null,
    shouldAbortForUnauthorized,
  })
  const {
    selectedSessionId: selectedTerminalSessionId,
    followTool: followToolTerminal,
    applyToolPayload: applyTerminalToolPayload,
  } = threadTerminals
  const resetAssistantActivityGate = useCallback((agentState: ApiAgentState) => {
    setAssistantActivityGate(createAssistantActivityGateFromAgentState(agentState))
  }, [])
  const applyAgentStateError = useCallback((agentState: ApiAgentState) => {
    setError(getAgentStateRuntimeErrorMessage(agentState))
  }, [])
  const {
    messages,
    turnTimings,
    applyTurnTimings,
    messagePage,
    isLoadingOlderMessages,
    olderMessagesLoadFailed,
    chatScrollRef,
    mergeLatestBootstrap,
    applyAgentState,
    applyPendingRequests,
    loadOlderMessages,
    reconcileLoadedMessages,
    addOptimisticUserMessage,
    removeMessage,
    reconcilePersistedUserMessage,
    applyToolCall,
    applyToolResultMessage,
    applyAssistantMessageStart,
    applyAssistantMessageDelta,
    applyAssistantMessageDone,
    applyAssistantMessageEvent,
    applyReasoningStart,
    applyReasoningDelta,
    applyReasoningDone,
    finalizeTurn,
  } = useThreadMessages({
    initialMessagePage,
    initialAgentState,
    threadId,
    onError: handleFeatureError,
    shouldAbortForUnauthorized,
  })
  const agentStreamCursorSetterRef = useRef<(cursor: string | null) => void>(() => {})
  // Auto-open the terminal on the agent's FIRST terminal use in a fresh
  // chat — derived from the transcript, no storage: fires once per thread
  // visit, only when the loaded history shows no prior terminal activity,
  // and only expands a collapsed viewer (never yanks an open web/file
  // view; mobile keeps the chat pane). The pane then shows the terminal that
  // tool call names (its handle, or the session a result ran in), else the
  // default; a terminal the user is already looking at is never switched.
  const viewModeRef = useRef(viewMode)
  viewModeRef.current = viewMode
  const messagesRef = useRef(messages)
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])
  const terminalAutoOpenCheckedRef = useRef(false)
  useEffect(() => {
    terminalAutoOpenCheckedRef.current = false
  }, [threadId])
  const maybeAutoOpenTerminalForTool = useCallback(
    (toolName: string, target: ToolTerminalTarget) => {
      if (terminalAutoOpenCheckedRef.current || !isTerminalToolName(toolName)) {
        return
      }
      // First terminal event of this visit settles the question either way.
      terminalAutoOpenCheckedRef.current = true
      const historyHasTerminal = messagesRef.current.some(
        (message) =>
          message.role === 'tool' && (getToolName(message) ?? '').startsWith('terminal.'),
      )
      if (historyHasTerminal || isMobile || viewModeRef.current !== 'none') {
        return
      }
      followToolTerminal(target)
      setViewMode('terminal')
    },
    [setViewMode, followToolTerminal, isMobile],
  )
  const {
    activeEntry: activeFileEntry,
    openFileCandidate,
    reloadActiveFile,
    closeFileViewer,
  } = useFileViewer({
    threadId,
    onError: handleFeatureError,
    shouldAbortForUnauthorized,
  })
  const webView = useWebView({
    visible: viewMode === 'web',
    machineId: defaultMachineId,
    threadId,
    onError: handleFeatureError,
    shouldAbortForUnauthorized,
  })
  const refreshThreadWebView = webView.refreshWebViews
  const webViewActiveSite = webView.activeSite
  const webViewHttpTransportUnavailable =
    webView.transport?.available === false || webViewActiveSite?.transport?.available === false


  // A mounted thread owns live state; loader refreshes must not rewind it.
  useEffect(() => {
    if (outputActivityRevision.current > 0) return
    setDurableState(initialAgentState)
    setStatus(getStatusFromAgentState(initialAgentState))
    setAgentEnvironment(initialAgentState.environment ?? null)
    applyContextBudget(initialAgentState.context_budget)
    setLiveTurnId(invocationAllowsLiveActivity(initialAgentState) ? initialAgentState.turn_id : null)
    applyAgentStateError(initialAgentState)
    resetAssistantActivityGate(initialAgentState)
  }, [applyContextBudget, applyAgentStateError, initialAgentState, initialMessagePage, resetAssistantActivityGate])

  useEffect(() => {
    setActiveCompaction(null)
    setContextCompactionNotices([])
    setTurnOutcomes(new Map())
  }, [threadId])

  useEffect(() => {
    if (models.length === 0) {
      return
    }

    if (initializedModelSelectionThreadRef.current !== initialThread.thread_id) {
      const threadModel = initialThread.effective_model
      if (threadModel && models.some((model) => model.id === threadModel) && explicitSelectionThreadRef.current !== threadId) {
        setReasoningEffort(
          normalizeReasoningForModel(
            models,
            threadModel,
            initialThread.effective_reasoning_effort ?? defaultReasoningEffort ?? 'low',
          ),
        )
        initializedModelSelectionThreadRef.current = initialThread.thread_id
        return
      }
    }

    setReasoningEffort((current) => {
      const preferred = current === 'none' && defaultReasoningEffort ? defaultReasoningEffort : current
      return normalizeReasoningForModel(models, selectedModel, preferred)
    })
  }, [
    defaultReasoningEffort,
    initialThread.effective_model,
    initialThread.effective_reasoning_effort,
    initialThread.thread_id,
    threadId,
    models,
    selectedModel,
  ])

  useEffect(() => {
    // The loader's `listed` can be older than a change made here; the hook's value is current.
    if (threadListed.listed) upsertListRow({ ...initialThread, listed: true })
  }, [initialThread, threadListed.listed, upsertListRow])

  const currentThread = useMemo(() => {
    return (
      threads.find((thread) => thread.thread_id === threadId) ?? {
        thread_id: initialThread.thread_id,
        bud_id: initialThread.bud_id,
        title: liveTitle ?? initialThread.title,
        created_at: initialThread.created_at,
        last_activity_at: initialThread.last_activity_at,
        last_message_preview: initialThread.last_message_preview,
        message_count: initialThread.message_count,
        pinned: initialThread.pinned,
        archived: initialThread.archived,
        model: initialThread.model,
        reasoning_effort: initialThread.reasoning_effort,
        effective_model: initialThread.effective_model,
        effective_reasoning_effort: initialThread.effective_reasoning_effort,
        model_selection_source: initialThread.model_selection_source,
      }
    )
  }, [initialThread, liveTitle, threadId, threads])

  // Presence is a hint. Only the authorized state endpoint supplies grants and capabilities.
  // Never replay the rest of a possibly older runtime snapshot for a machine event.
  useEffect(() => {
    const revision = ++environmentRevision.current
    const scope = currentThreadRef.current
    let stopped = false
    void apiFetchJson<ApiAgentState>(`/api/threads/${threadId}/agent/state`).then(snapshot => {
      if (stopped || revision !== environmentRevision.current || scope !== currentThreadRef.current) return
      if (snapshot.environment?.bud_id === budId) setAgentEnvironment(snapshot.environment)
    }).catch(() => {
      if (!stopped && revision === environmentRevision.current) setAgentEnvironment(null)
    })
    return () => { stopped = true }
  }, [budId, threadId, machineRevision, grantKey])

  const refreshAgentState = useCallback(async (targetThreadId: string) => {
    const scope = currentThreadRef.current
    const activityRevision = outputActivityRevision.current
    const sequence = ++refreshSequence.current
    void refreshContextBudget()
    const revision = ++environmentRevision.current
    const nextAgentState = await apiFetchJson<ApiAgentState>(`/api/threads/${targetThreadId}/agent/state`)

    if (currentThreadRef.current !== scope || scope.threadId !== targetThreadId || isAuthRedirectPending()) return nextAgentState
    if (activityRevision !== outputActivityRevision.current || sequence !== refreshSequence.current) return nextAgentState
    setDurableState(nextAgentState)
    applyAgentState(nextAgentState)
    setStatus(getStatusFromAgentState(nextAgentState))
    if (revision === environmentRevision.current) setAgentEnvironment(nextAgentState.environment ?? null)
    applyContextBudget(nextAgentState.context_budget)
    applyAgentStateError(nextAgentState)
    resetAssistantActivityGate(nextAgentState)
    return nextAgentState
  }, [refreshContextBudget, applyContextBudget, applyAgentState, applyAgentStateError, resetAssistantActivityGate])

  const refreshAgentBootstrap = useCallback(async (targetThreadId: string) => {
    const scope = currentThreadRef.current
    const activityRevision = outputActivityRevision.current
    const sequence = ++refreshSequence.current
    const revision = ++environmentRevision.current
    const { agent_state: nextAgentState, transcript: nextPage } = await apiFetchJson<ApiThreadOpen>(
      `/api/threads/${targetThreadId}/open?limit=${THREAD_MESSAGE_PAGE_LIMIT}`,
    )

    if (currentThreadRef.current !== scope || scope.threadId !== targetThreadId || isAuthRedirectPending()) return nextAgentState
    if (activityRevision !== outputActivityRevision.current || sequence !== refreshSequence.current) return nextAgentState
    setDurableState(nextAgentState)
    mergeLatestBootstrap(nextPage, nextAgentState)
    await reconcileLoadedMessages()
    if (currentThreadRef.current !== scope) return nextAgentState
    void refreshContextBudget()
    agentStreamCursorSetterRef.current(nextAgentState.stream_cursor)
    setStatus(getStatusFromAgentState(nextAgentState))
    if (revision === environmentRevision.current) setAgentEnvironment(nextAgentState.environment ?? null)
    applyContextBudget(nextAgentState.context_budget)
    setLiveTurnId(invocationAllowsLiveActivity(nextAgentState) ? nextAgentState.turn_id : null)
    applyAgentStateError(nextAgentState)
    resetAssistantActivityGate(nextAgentState)
    return nextAgentState
  }, [applyContextBudget, refreshContextBudget, applyAgentStateError, mergeLatestBootstrap, reconcileLoadedMessages, resetAssistantActivityGate])

  const abandonReviewedInvocation = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!reviewedInvocation || !reviewKey || reviewInFlightRef.current) return
    const scope = currentThreadRef.current
    reviewInFlightRef.current = true
    setReviewSubmitting(true)
    setReviewError(null)
    try {
      const response = await apiFetch(`/api/threads/${threadId}/agent/invocations/${encodeURIComponent(reviewedInvocation.invocation_id)}/abandon`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ acknowledge_possible_effects: true, expected_updated_at: reviewedInvocation.updated_at }),
      })
      if (currentThreadRef.current !== scope || shouldAbortForUnauthorized(response)) return
      if (response.status === 409) {
        await refreshAgentBootstrap(threadId)
        if (currentThreadRef.current === scope) {
          setReviewError('This run changed. Review its current status before trying again.')
        }
        return
      }
      if (!response.ok) throw new Error('Could not stop this run. Please try again.')
      await refreshAgentBootstrap(threadId)
    } catch {
      if (currentThreadRef.current === scope && !isAuthRedirectPending()) {
        setReviewError('Could not confirm this run stopped. Refresh the thread to check its current status.')
      }
    } finally {
      reviewInFlightRef.current = false
      setReviewSubmitting(false)
    }
  }
  const refreshPendingRequests = usePendingRequests(threadId, snapshot => {
    // Inventory reads never replace live lifecycle/drafts or the SSE resume cursor.
    const next = { ...durableStateRef.current, ...pendingInventory(snapshot) }
    durableStateRef.current = next
    setDurableState(next)
    applyPendingRequests(snapshot)
  })

  const handleThreadTitleUpdate = useCallback((title: string) => {
    setLiveTitle(title)
    // The loader's `terminals` may be stale by now; keep the row's own.
    upsertThreadSummary({ ...initialThread, title, terminals: undefined, listed: true })
  }, [initialThread, upsertThreadSummary])

  const persistThreadModelSelection = useCallback(async (
    nextModel: string,
    nextReasoningEffort: ReasoningLevel,
  ) => {
    if (!nextModel) {
      return
    }

    explicitSelectionThreadRef.current = threadId
    const sequence = persistModelSelectionSeqRef.current + 1
    persistModelSelectionSeqRef.current = sequence
    patchThreadSummary(threadId, {
      model: nextModel,
      reasoning_effort: nextReasoningEffort,
      effective_model: nextModel,
      effective_reasoning_effort: nextReasoningEffort,
      model_selection_source: 'thread',
    })

    try {
      const updatedThread = await apiFetchJson<ApiThread>(`/api/threads/${threadId}/model-preference`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: nextModel,
          reasoning_effort: nextReasoningEffort,
        }),
      })

      if (sequence !== persistModelSelectionSeqRef.current) {
        return
      }

      upsertThreadSummary(updatedThread)
      void refreshAgentState(threadId).catch((error) => {
        console.warn('[context-budget] failed to refresh after model preference change', error)
      })
    } catch (err) {
      if (isAuthRedirectPending() || sequence !== persistModelSelectionSeqRef.current) {
        return
      }
      setError(err instanceof Error ? err.message : 'Failed to update model preference')
    }
  }, [patchThreadSummary, refreshAgentState, threadId, upsertThreadSummary])

  const handleModelChange = useCallback((nextModel: string) => {
    const nextReasoningEffort = normalizeReasoningForModel(models, nextModel, reasoningEffort)
    setSelectedModel(nextModel)
    setReasoningEffort(nextReasoningEffort)
    void persistThreadModelSelection(nextModel, nextReasoningEffort)
  }, [models, persistThreadModelSelection, reasoningEffort, setSelectedModel])

  const handleReasoningChange = useCallback((nextReasoningEffort: ReasoningLevel) => {
    setReasoningEffort(nextReasoningEffort)
    if (selectedModel) {
      void persistThreadModelSelection(selectedModel, nextReasoningEffort)
    }
  }, [persistThreadModelSelection, selectedModel])

  const handleOpenFile = useCallback((candidate: OpenFileCandidate) => {
    setError(null)
    setViewMode('file')
    void openFileCandidate(candidate)
  }, [setViewMode, openFileCandidate])

  const handleCloseFileViewer = useCallback(() => {
    closeFileViewer()
    setViewMode('terminal')
  }, [setViewMode, closeFileViewer])

  const presentWebView = useCallback((change: ViewChange | null) => {
    if (!change) return
    const revision = viewRevision.current
    void refreshThreadWebView(change).then(current => {
      if (current && change.kind === 'open' && revision === viewRevision.current) setViewMode('web')
    })
  }, [refreshThreadWebView, setViewMode])

  const handleToolResultMessage = useCallback((message: Parameters<typeof applyToolResultMessage>[0]) => {
    const resultTool = getToolName(message)
    // A thread tool may have started a thread or changed what one is doing.
    if (isThreadToolName(resultTool)) {
      refreshStartedThreads()
      refreshThreadWaits()
    }
    if (resultTool && isTerminalToolName(resultTool)) {
      // `terminal.open` / `close` / `list` results report the live list.
      applyTerminalToolPayload(message.tool_payload)
      // Normally settled by the call; covers a result whose call was missed.
      maybeAutoOpenTerminalForTool(resultTool, toolTerminalTarget(message.tool_payload))
    }
    applyToolResultMessage(message)
    if (getToolName(message) === 'ask_user_questions') {
      setQuestionSubmitError(null)
      setStatus((current) => (current === 'dispatching' ? current : 'streaming'))
    }
    presentWebView(webViewEvents.accept(message))
  }, [applyTerminalToolPayload, applyToolResultMessage, maybeAutoOpenTerminalForTool, refreshStartedThreads, refreshThreadWaits, presentWebView, webViewEvents])

  const handleAssistantMessageStart = applyAssistantMessageStart
  const handleAssistantMessageDelta = applyAssistantMessageDelta
  const handleAssistantMessageDone = useCallback((event: Parameters<typeof applyAssistantMessageDone>[0]) => {
    applyAssistantMessageDone(event)
    if (event.text.trim() && (event.segmentKind === 'final' || event.assistantPhase === 'final_answer')) {
      setAssistantActivityGate(current => reduceAssistantActivityGate(current, {
        type: 'assistant_message_persisted', turnId: event.turnId,
        message: { role: 'assistant', metadata: { segment_kind: 'final' } },
      }))
    }
  }, [applyAssistantMessageDone])
  const handleAssistantMessageEvent = useCallback((event: Parameters<typeof applyAssistantMessageEvent>[0]) => {
    outputActivityRevision.current += 1
    setAssistantActivityGate((current) => reduceAssistantActivityGate(current, {
      type: 'assistant_message_persisted', turnId: event.turnId, message: event.message,
    }))
    applyAssistantMessageEvent(event)
  }, [applyAssistantMessageEvent])

  const handleFinalizeTurn = useCallback((
    turnId: string,
    finalStatus: 'succeeded' | 'failed' | 'canceled',
  ) => {
    setAssistantActivityGate((current) =>
      reduceAssistantActivityGate(current, {
        type: 'final', turnId,
      }),
    )
    outputActivityRevision.current += 1
    setTurnOutcomes((current) => {
      const next = new Map(current)
      next.set(turnId, finalStatus)
      return next
    })
    // A final for an older turn must not clear a newer live run.
    setLiveTurnId((current) => (current === turnId ? null : current))
    finalizeTurn(turnId, finalStatus)
    void refreshAgentState(threadId).catch((error) => {
      console.warn('[context-budget] failed to refresh after final event', error)
    })
  }, [
    finalizeTurn,
    refreshAgentState,
    threadId,
  ])

  const appendContextCompactionNotice = useCallback((notice: ChatTimelineNotice) => {
    setContextCompactionNotices((current) => {
      if (current.some((existing) => existing.notice_id === notice.notice_id)) {
        return current
      }
      return [...current, notice]
    })
  }, [])

  const handleCompactionStart = useCallback((event: ApiAgentCompactionStartEvent) => {
    setActiveCompaction(event)
    setStatus((current) =>
      current === 'waiting_for_user' || current === 'waiting_for_terminal' ? current : 'streaming',
    )
  }, [])

  const handleCompactionDone = useCallback((event: ApiAgentCompactionDoneEvent) => {
    setActiveCompaction(null)
    if (event.context_budget) {
      applyContextBudget(event.context_budget)
    }
    if (event.message) {
      // The durable `role: "compaction"` row: upsert it like any other
      // transcript row so the marker matches what a reload would show.
      applyToolResultMessage(event.message)
    } else {
      // Older service without the row: keep the session-only notice.
      appendContextCompactionNotice({
        notice_id: `context-compaction:${event.checkpoint_id}`,
        kind: 'context_compaction',
        status: 'completed',
        created_at: event.finished_at,
        phase: event.phase,
        tokens_before: event.tokens_before,
        tokens_after: event.tokens_after,
      })
    }
    void refreshAgentState(threadId).catch((error) => {
      console.warn('[context-budget] failed to refresh after compaction event', error)
    })
  }, [applyContextBudget, appendContextCompactionNotice, applyToolResultMessage, refreshAgentState, threadId])

  const handleCompactionFailed = useCallback((event: ApiAgentCompactionFailedEvent) => {
    setActiveCompaction(null)
    appendContextCompactionNotice({
      notice_id: `context-compaction-failed:${event.turn_id}:${event.phase}:${event.finished_at}`,
      kind: 'context_compaction',
      status: 'failed',
      created_at: event.finished_at,
      phase: event.phase,
      tokens_before: event.tokens_before,
      error_code: event.error_code,
    })
  }, [appendContextCompactionNotice])

  const {
    ensureConnected: ensureAgentStreamConnected,
    setStreamCursor: setAgentStreamCursor,
  } = useAgentStream({
    onWebViewChanged: data => { if (threadId) presentWebView(webViewEvents.acceptNotice(threadId, data)) },
    onPendingRequestsChanged: refreshPendingRequests,
    onInvocationChanged: (invocation) => {
      const next = mergeInvocationEvent(durableStateRef.current, invocation)
      if (next === durableStateRef.current) return
      durableStateRef.current = next
      setDurableState(next)
      const selected = invocationSummary(next)?.invocation
      if (selected?.invocation_id === invocation.invocation_id) {
        setStatus(current => invocation.status === 'running' &&
          (current === 'streaming' || current === 'waiting_for_terminal') ? current : getStatusFromAgentState(next))
      }
    },
    onStreamEvent: () => { outputActivityRevision.current += 1 },
    threadId,
    initialStreamCursor: initialAgentState.stream_cursor,
    onStatusChange: setStatus,
    onError: setError,
    onToolCall: (event) => {
      if (event.name === 'browser_request_handoff' && event.args) browserPane.notice(event.args)
      if (event.name === 'data_request_api_key' || event.name === 'automations_request_activation' ||
        (event.name === 'automations_request_existing_contacts' && event.args?.kind === 'existing_contacts' && event.args?.status === 'pending')) {
        setStatus('waiting_for_user')
        void refreshAgentState(threadId).catch(() => {})
        return
      }
      noteLiveTurn(event.turnId)
      // Check BEFORE applyToolCall adds this event's own row to history.
      maybeAutoOpenTerminalForTool(event.name, toolTerminalTarget({ args: event.args }))
      applyToolCall(event)
    },
    onToolResultMessage: handleToolResultMessage,
    onAssistantMessageStart: (event) => {
      noteLiveTurn(event.turnId)
      handleAssistantMessageStart(event)
    },
    onOutputActivity: (event) => {
      outputActivityRevision.current += 1
      setAssistantActivityGate((current) => reduceAssistantActivityGate(current, { type: 'output_activity', ...event }))
      if (event.state === 'working') {
        noteLiveTurn(event.turnId)
        setStatus('streaming')
      }
    },
    onAssistantMessageDelta: handleAssistantMessageDelta,
    onAssistantMessageDone: handleAssistantMessageDone,
    onAssistantMessageEvent: handleAssistantMessageEvent,
    onReasoningStart: (event) => {
      noteLiveTurn(event.turnId)
      applyReasoningStart(event)
    },
    onReasoningDelta: applyReasoningDelta,
    onReasoningDone: applyReasoningDone,
    onCompactionStart: handleCompactionStart,
    onCompactionDone: handleCompactionDone,
    onCompactionFailed: handleCompactionFailed,
    onThreadTitle: handleThreadTitleUpdate,
    onFinalizeTurn: handleFinalizeTurn,
    onTurnTiming: timing => applyTurnTimings([timing]),
    refreshBootstrap: refreshAgentBootstrap,
  })
  agentStreamCursorSetterRef.current = setAgentStreamCursor

  const handleSubmitQuestionResponse = useCallback(async (
    request: ApiAskUserQuestionsRequest,
    response: ApiAskUserQuestionsResponseInput,
  ) => {
    setQuestionSubmitError(null)
    const result = await submitQuestionResponseFlow({
      threadId,
      request,
      response,
      transport: {
        async submitResponse(targetThreadId, requestId, payload) {
          const resp = await apiFetch(
            `/api/threads/${targetThreadId}/agent/question-requests/${encodeURIComponent(requestId)}/responses`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            },
          )
          if (shouldAbortForUnauthorized(resp)) {
            return null
          }
          if (!resp.ok) {
            const body = await resp.json().catch(() => ({}))
            throw new Error(body.message ?? body.error ?? `HTTP ${resp.status}`)
          }

          return await resp.json() as {
            continuation: QuestionResponseContinuation
          }
        },
        refreshBootstrap: refreshAgentBootstrap,
        ensureAgentStreamConnected,
        isAuthRedirectPending,
      },
    })

    if (result.status === 'error') {
      setQuestionSubmitError(result.message)
    }
  }, [ensureAgentStreamConnected, refreshAgentBootstrap, shouldAbortForUnauthorized, threadId])
  const {
    currentSessionId,
    focusTerminal,
    restartTerminal,
    restartingTerminal,
    sendTerminalCtrlC,
    sendTerminalInput,
    sendTerminalResize,
    showDisconnectOverlay,
    terminalCommand,
    terminalConnection,
    terminalGridState,
    terminalPredictionGhost,
    terminalHasOutput,
    terminalInputQueued,
    terminalOutputTruncated,
    terminalPaneRef,
    terminalFacts,
    terminalRenderer,
    terminalScrolledToTop,
    terminalState,
    terminalLostReason,
  } = useTerminalSession({
    threadId,
    // One terminal is rendered at a time: the selected tab. With none
    // selected (the thread has no terminal yet) the hook resolves the default.
    sessionId: selectedTerminalSessionId,
    onTerminalResolved: threadTerminals.noteTerminal,
    onTerminalGone: threadTerminals.forgetTerminal,
    viewMode: viewMode === 'browser' ? 'file' : viewMode,
    threadPanelOpen,
    onError: handleFeatureError,
    shouldAbortForUnauthorized,
    updateMachineStatus,
  })
  const previousTerminalConnectionRef = useRef(terminalConnection)
  const terminalConnectedRecoveryEpochRef = useRef(terminalConnection === 'connected' ? 1 : 0)
  const lastWebViewReconnectRefreshEpochRef = useRef(0)

  useEffect(() => {
    const previousTerminalConnection = previousTerminalConnectionRef.current
    previousTerminalConnectionRef.current = terminalConnection

    if (terminalConnection === 'connected' && previousTerminalConnection !== 'connected') {
      terminalConnectedRecoveryEpochRef.current += 1
    }

    if (
      terminalConnection !== 'connected' ||
      !webViewActiveSite ||
      !webViewHttpTransportUnavailable
    ) {
      return
    }

    const currentRecoveryEpoch = terminalConnectedRecoveryEpochRef.current
    if (
      currentRecoveryEpoch === 0 ||
      lastWebViewReconnectRefreshEpochRef.current === currentRecoveryEpoch
    ) {
      return
    }

    lastWebViewReconnectRefreshEpochRef.current = currentRecoveryEpoch
    void refreshThreadWebView()
  }, [
    refreshThreadWebView,
    terminalConnection,
    webViewActiveSite,
    webViewHttpTransportUnavailable,
  ])

  // The machine of the terminal on screen; the environment follows the Bud's default machine.
  const terminalMachineId = threadTerminals.terminals.find((terminal) => terminal.session_id === currentSessionId)?.machine_id ?? null
  useEffect(() => {
    if (!budId || !terminalMachineId || (terminalConnection !== 'connected' && terminalConnection !== 'offline')) {
      return
    }
    setAgentEnvironment((current) => applyTerminalMachinePresence(current, {
      budId, defaultMachineId, terminalMachineId, online: terminalConnection === 'connected',
    }))
  }, [budId, defaultMachineId, terminalConnection, terminalMachineId])

  const performCancelAgentTurn = useCallback(async () => {
    if (!threadId || cancelAgentTurnInFlightRef.current) return

    cancelAgentTurnRequestedRef.current = false
    cancelAgentTurnInFlightRef.current = true

    try {
      const resp = await apiFetch(`/api/threads/${threadId}/cancel`, { method: 'POST' })
      if (shouldAbortForUnauthorized(resp)) {
        return
      }
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}))
        throw new Error(body.error ?? `HTTP ${resp.status}`)
      }
      void refreshAgentState(threadId).catch((error) => {
        console.warn('[context-budget] failed to refresh after cancel request', error)
      })
    } catch (err) {
      if (isAuthRedirectPending()) {
        return
      }
      console.error('Failed to cancel agent turn', err)
      setError(err instanceof Error ? err.message : 'Failed to cancel agent')
    } finally {
      cancelAgentTurnInFlightRef.current = false
    }
  }, [refreshAgentState, shouldAbortForUnauthorized, threadId])

  const cancelAgentTurn = useCallback(() => {
    setError(null)
    if (status === 'dispatching') {
      cancelAgentTurnRequestedRef.current = true
      return
    }

    void performCancelAgentTurn()
  }, [performCancelAgentTurn, status])

  useEffect(() => {
    if (
      !cancelAgentTurnRequestedRef.current ||
      (status !== 'streaming' && status !== 'waiting_for_user' && status !== 'waiting_for_terminal')
    ) {
      return
    }

    void performCancelAgentTurn()
  }, [performCancelAgentTurn, status])

  const handleSubmit = useCallback(async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!budId || !threadId) {
      setError('No thread selected')
      return
    }
    const formData = new FormData(e.currentTarget)
    const submittedMessage = String(formData.get('message') ?? '')
    const trimmedMessage = submittedMessage.trim()
    const browserViewport = requestViewport(chatPaneRef.current, chatPaneWidth)
    if (!trimmedMessage) {
      setError('Message cannot be empty')
      return
    }

    const sendScope = currentThreadRef.current
    outputActivityRevision.current += 1
    setError(null)
    cancelAgentTurnRequestedRef.current = false
    setStatus('dispatching')
    setAssistantActivityGate((current) =>
      reduceAssistantActivityGate(current, {
        type: 'final',
      }),
    )
    setMessageText('')

    const optimisticId = addOptimisticUserMessage(trimmedMessage)

    try {
      const messageResp = await apiFetch(`/api/threads/${threadId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: trimmedMessage,
          browser_viewport: browserViewport,
          client_id: optimisticId,
          model: explicitSelectionThreadRef.current === threadId ? selectedModel || undefined : undefined,
          reasoning_effort: explicitSelectionThreadRef.current === threadId && selectedModel ? reasoningEffort : undefined
        })
      })
      if (currentThreadRef.current !== sendScope) return
      if (shouldAbortForUnauthorized(messageResp)) {
        removeMessage(optimisticId)
        setStatus('idle')
        return
      }
      if (!messageResp.ok) {
        const body = await messageResp.json().catch(() => ({}))
        if (currentThreadRef.current !== sendScope) return
        if (body.error === 'local_model_unavailable' || body.error === 'invalid_model') {
          setMessageText(current => current || submittedMessage)
          refreshMachines()
          throw new Error('The selected model is unavailable. Reconnect its machine or choose another model.')
        }
        throw new Error(body.error ?? `HTTP ${messageResp.status}`)
      }

      const {
        message_id: persistedMessageId,
        client_id: persistedClientId,
        message: persistedMessage,
        agent,
      } = await messageResp.json() as ApiCreateMessageResponse
      if (currentThreadRef.current !== sendScope) return
      if (agent?.stream_cursor) {
        agentStreamCursorSetterRef.current(agent.stream_cursor)
      }
      reconcilePersistedUserMessage(
        optimisticId,
        persistedMessageId,
        persistedClientId,
        persistedMessage,
      )

      try {
        const nextAgentState = await refreshAgentState(threadId)
        if (!nextAgentState.active && !nextAgentState.invocations) {
          setStatus('dispatching')
        } else if (cancelAgentTurnRequestedRef.current) {
          void performCancelAgentTurn()
        }
      } catch (error) {
        console.warn('[agent-sse] failed to refresh agent state after send', error)
      }

      ensureAgentStreamConnected()
    } catch (err) {
      if (isAuthRedirectPending()) {
        return
      }
      if (currentThreadRef.current !== sendScope) return
      cancelAgentTurnRequestedRef.current = false
      removeMessage(optimisticId)
      setStatus('idle')
      setError(err instanceof Error ? err.message : 'Failed to send message')
    }
  }, [
    addOptimisticUserMessage,
    refreshMachines,
    chatPaneWidth,
    budId,
    ensureAgentStreamConnected,
    performCancelAgentTurn,
    reasoningEffort,
    reconcilePersistedUserMessage,
    refreshAgentState,
    removeMessage,
    selectedModel,
    shouldAbortForUnauthorized,
    threadId,
  ])

  // Tool rows name their terminal only once the thread has shown several.
  const severalTerminalsInTranscript = useMemo(() => transcriptUsesSeveralTerminals(messages), [messages])
  const showTerminalTags = threadTerminals.terminals.length > 1 || severalTerminalsInTranscript

  // Status already incorporates accepted snapshots and newer stream events.
  // Rechecking durableState here would let an old idle snapshot hide live work.
  const activityIndicatorVisible = deriveAssistantActivityIndicatorVisible({
    status,
    activeCompaction: activeCompaction !== null,
    gate: assistantActivityGate,
  })

  return (
    <ThreadLinksContext.Provider value={threadLinks}>
    <TerminalTagContext.Provider value={showTerminalTags}>
    <BrowserPaneContext.Provider value={browserPane.open}>
    <BrowserWaitActionsContext.Provider value={{ visibleSessionId: viewMode === 'browser' ? browserPane.sessionId : null, returnAction: browserReturnAction, handoffs: browserPane.handoffs, error: browserControlError, stop: async (invocationId) => {
      await apiFetchJson(`/api/threads/${threadId}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invocation_id: invocationId }) })
      await refreshAgentBootstrap(threadId)
    } }}>
    <WorkspaceShell
      title={currentThread.title ?? 'Untitled thread'}
      view={viewMode}
      webAvailable={Boolean(webViewActiveSite)}
      browserAvailable={Boolean(browserPane.sessionId)}
      onViewChange={handleViewChange}
      isMobile={isMobile}
      onToggleThreads={toggleThreadPanel}
      threadsOpen={threadPanelOpen}
      alignToPaneRef={chatPaneRef}
      fileViewLabel={activeFileEntry ? 'File' : null}
      transcriptMode={transcriptMode}
      onTranscriptModeChange={setTranscriptMode}
      chatSettings={<ChatDataContext key={threadId} budId={budId} threadId={threadId} />}
      leftPane={(
        <div
          ref={chatPaneRef}
          className={`relative min-h-0 flex-col border-black max-md:w-full md:flex ${
            viewMode === 'none'
              ? 'md:flex-1'
              : 'md:w-[var(--chat-pane-width,20rem)] md:shrink-0 md:border-r-2 lg:w-[var(--chat-pane-width,24rem)]'
          } ${isMobile && viewMode !== 'chat' ? 'hidden' : 'flex'}`}
          style={
            {
              backgroundColor: 'var(--background)',
              ...(chatPaneWidth !== null ? { '--chat-pane-width': chatPaneWidth } : {}),
            } as CSSProperties
          }
        >
          {durableNotice && (
            <div className="flex items-center justify-between gap-3 border-b px-4 py-2 text-sm" role="status">
              <span>{durableNotice.label}</span>
              {durableNotice.dismissKey && (
                <button type="button" className="underline" onClick={() => {
                  const key = durableNotice.dismissKey
                  setDismissedNotices(current => dismissInvocationNotice(current, key))
                }}>Dismiss</button>
              )}
            </div>
          )}
          <ThreadListedNotice
            listed={threadListed.listed}
            startedByThread={initialThread.created_by_thread_id !== null}
            pending={threadListed.pending}
            error={threadListed.error}
            onSetListed={threadListed.setListed}
          />
          <StartedThreads threads={startedThreads} onOpenThread={openThread} />
          {initialThread.model_warning && !isLocalModel(initialThread.effective_model) && explicitSelectionThreadRef.current !== threadId && <p role="status" className="px-4 py-2 text-sm text-amber-700">{initialThread.model_warning}</p>}
          {reviewedInvocation && reviewPrompt && (
            <form onSubmit={abandonReviewedInvocation} className="space-y-3 border-b px-4 py-3 text-sm" aria-label="Review interrupted run">
              <p>{reviewPrompt.text}</p>
              {reviewPrompt.offerTerminal && <button type="button" className="underline" onClick={() => setViewMode('terminal')}>Open terminal</button>}
              <button type="submit" className="rounded border px-3 py-1 disabled:opacity-50"
                disabled={reviewSubmitting}>
                {reviewSubmitting ? 'Stopping…' : 'Stop run'}
              </button>
              {reviewError && <p role="alert">{reviewError}</p>}
            </form>
          )}
          {transcriptMode === 'model' && (
            <ModelContextView
              threadId={threadId}
              // Refetch when a turn ends or a compaction lands.
              refreshKey={`${liveTurnId === null ? 'idle' : 'active'}:${contextCompactionNotices.length}`}
              modelLabel={models.find((model) => model.id === contextBudget?.model)?.display_name ?? null}
            />
          )}
          <div className={transcriptMode === 'model' ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
          <ChatTimeline
            key={threadId}
            threadId={threadId}
            responseActive={status === 'dispatching' || status === 'streaming'}
            messages={messages}
            notices={contextCompactionNotices}
            liveTurnId={liveTurnId}
            turnOutcomes={turnOutcomes}
            turnTimings={turnTimings}
            activityIndicatorVisible={activityIndicatorVisible}
            activityIndicatorWorkStarted={assistantActivityGate.workStarted}
            activityIndicatorLabel={activeCompaction ? 'Compacting context...' : undefined}
            activityIndicatorToolWriting={assistantActivityGate.toolWriting}
            hasOlderMessages={messagePage.has_more_before}
            isLoadingOlderMessages={isLoadingOlderMessages}
            olderMessagesLoadFailed={olderMessagesLoadFailed}
            onLoadOlderMessages={loadOlderMessages}
            scrollContainerRef={chatScrollRef}
            onOpenFile={handleOpenFile}
            onSubmitQuestionResponse={handleSubmitQuestionResponse}
            questionSubmitError={questionSubmitError}
            forkMarker={forkMarker}
            startedByMarker={startedByMarker}
          />
          </div>
          {viewMode !== 'none' && (
            <ChatPaneResizeHandle paneRef={chatPaneRef} onFractionChange={setChatPaneFraction} />
          )}
        </div>
      )}
      rightPane={(
        <div
          className={`relative flex-1 overflow-hidden ${
            viewMode === 'none' || (isMobile && viewMode === 'chat') ? 'hidden' : 'flex'
          }`}
        >
          <ThreadTerminalPane
            error={error}
            status={status}
            terminalCommand={terminalCommand}
            terminalConnection={terminalConnection}
            terminalHasOutput={terminalHasOutput}
            terminalInputQueued={terminalInputQueued}
            terminalOutputTruncated={terminalOutputTruncated}
            terminalPaneRef={terminalPaneRef}
            terminalFacts={terminalFacts}
            terminalScrolledToTop={terminalScrolledToTop}
            terminalState={terminalState}
            terminalLostReason={terminalLostReason}
            onRestartTerminal={restartTerminal}
            restartingTerminal={restartingTerminal}
            showInterrupt={showTerminalInterrupt({
              connection: terminalConnection,
              chip: terminalCommand,
              mode: terminalFacts?.mode ?? null,
              grid: terminalRenderer === 'grid' ? terminalGridState : null,
            })}
            terminalRenderer={terminalRenderer}
            gridPane={
              terminalRenderer === 'grid' ? (
                <ThreadTerminalGridPane
                  // Geometry and scroll state belong to one terminal.
                  key={currentSessionId ?? 'none'}
                  state={terminalGridState}
                  connected={terminalConnection === 'connected'}
                  predictionGhost={terminalPredictionGhost}
                  onInput={sendTerminalInput}
                  onResize={sendTerminalResize}
                  assertGeometry={!isMobile}
                />
              ) : null
            }
            viewMode={viewMode === 'web' ? 'web' : 'terminal'}
            webViewPane={(
              <WebViewPane
                activePath={webView.activePath}
                activeSite={webView.activeSite}
                errorMessage={webView.errorMessage}
                iframeSrc={webView.iframeSrc}
                onDetach={webView.detachWebView}
                onOpenLocalApp={webView.openLocalApp}
                onOpenStandalone={webView.openStandaloneWebView}
                onReload={webView.reloadWebView}
                onSelectSite={webView.selectSite}
                sites={webView.sites}
                status={webView.status}
                transport={webView.transport}
                websocketTransport={webView.websocketTransport}
              />
            )}
            showDisconnectOverlay={showDisconnectOverlay}
            onCancelAgentTurn={cancelAgentTurn}
            onFocusTerminal={focusTerminal}
            onInterruptTerminal={sendTerminalCtrlC}
            terminals={threadTerminals.terminals}
            selectedSessionId={selectedTerminalSessionId ?? currentSessionId}
            onSelectTerminal={threadTerminals.selectTerminal}
            onOpenTerminal={threadTerminals.openTerminal}
            onCloseTerminal={threadTerminals.closeTerminal}
            openingTerminal={threadTerminals.opening}
            closingSessionId={threadTerminals.closingSessionId}
            terminalNotice={threadTerminals.notice}
            onDismissTerminalNotice={threadTerminals.dismissNotice}
            onAddMachine={openAddMachine}
          />
          {viewMode === 'browser' && (
            <div className="absolute inset-0 z-20 flex min-h-0 bg-background">
              {browserPane.sessionId ? (
                <BrowserViewer stateFeed={browserPane.stateFeed} key={browserPane.sessionId} sessionId={browserPane.sessionId} embedded onReturnActionChange={setBrowserReturnAction} onControlErrorChange={setBrowserControlError} onDismiss={() => setViewMode(isMobile ? 'chat' : 'none')} />
              ) : <p className="p-4 text-sm text-muted-foreground">No active browser. Ask your Bud to open a page.</p>}
            </div>
          )}
          {viewMode === 'file' && (
            <div className="absolute inset-0 z-20 flex">
              <FileViewerPane
                entry={activeFileEntry}
                onClose={handleCloseFileViewer}
                onReload={reloadActiveFile}
                onOpenMarkdownPreviewFile={handleOpenFile}
              />
            </div>
          )}
        </div>
      )}
      composer={(
        <>
        <ThreadWaitsStrip waits={threadWaits.waits} stopping={threadWaits.stopping} error={threadWaits.error}
          onStop={(awaited) => { void threadWaits.stop(awaited) }} onOpenThread={openThread} alignToPaneRef={chatPaneRef} />
        <CommandComposer
          messageText={messageText}
          onMessageChange={setMessageText}
          messageHistory={messages}
          hasOlderMessages={messagePage.has_more_before}
          isLoadingOlderMessages={isLoadingOlderMessages}
          olderMessagesError={olderMessagesLoadFailed}
          onLoadOlderMessages={loadOlderMessages}
          status={status}
          onSubmit={handleSubmit}
          onCancelAgentTurn={cancelAgentTurn}
          canCancelInvocation={durableSummary?.canCancel ?? false}
          error={error}
          models={models}
          selectedModel={selectedModel}
          onModelChange={handleModelChange}
          reasoningEffort={reasoningEffort}
          onReasoningChange={handleReasoningChange}
          environment={agentEnvironment}
          onMachineSettings={openMachineSettings}
          onRefreshMachines={refreshMachines}
          contextBudget={contextBudget}
          onViewModelContext={() => setTranscriptMode('model')}
          alignToPaneRef={chatPaneRef}
          autoFocusKey={threadId}
        />
        </>
      )}
      debugPanel={(
        <DebugPanel
          sessionId={currentSessionId}
          terminalState={terminalState}
          terminalConnection={terminalConnection}
        />
      )}
    />
    </BrowserWaitActionsContext.Provider>
    </BrowserPaneContext.Provider>
    </TerminalTagContext.Provider>
    </ThreadLinksContext.Provider>
  )
}
