import { requestViewport } from '@/features/browser/request-viewport'
/**
 * New Thread View - workspace for composing a new thread
 *
 * RELATED FILE: See $threadId.tsx for the existing thread workspace.
 * These two routes share similar layout structure and components.
 * When modifying layout or shared behavior, check BOTH files.
 *
 * DO NOT REMOVE THIS COMMENT - it prevents accidental divergence.
 */

import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState, useCallback, useRef, useEffect, type CSSProperties, type FormEvent } from 'react'
import { WorkspaceShell } from '@/components/workbench/workspace-shell'
import { ChatPaneResizeHandle, useChatPaneWidth } from '@/components/workbench/chat-pane-resize'
import { ChatTimeline, type ChatMessage } from '@/components/workbench/chat-timeline'
import { CommandComposer } from '@/components/workbench/command-composer'
import { DebugPanel } from '@/components/debug-panel'
import { useLayout } from '@/contexts/layout-context'
import { useBudStatus } from '@/contexts/bud-status-context'
import { newChatRecoveryState } from '@/features/threads/agent-environment'
import { useBudRouteContext } from '@/contexts/bud-route-context'
import {
  normalizeReasoningForModel,
  useAvailableModels,
  type ReasoningLevel,
} from '@/lib/models'
import type { ViewMode } from '@/components/workbench/workspace-top-bar'
import { generateMessageClientId } from '@/lib/messages'
import { apiFetch } from '@/lib/transport'
import type { Terminal } from 'xterm'
import type { FitAddon } from 'xterm-addon-fit'
import 'xterm/css/xterm.css'

export const Route = createFileRoute('/$budId/new')({
  component: NewThreadView,
})

function NewThreadView() {
  const { budId } = Route.useParams()
  const navigate = useNavigate()

  // Thread panel visibility - from global context (shared across all buds/threads)
  const { threadPanelOpen, toggleThreadPanel } = useLayout()
  const { width: chatPaneWidth, setFraction: setChatPaneFraction } = useChatPaneWidth()
  const chatPaneRef = useRef<HTMLDivElement | null>(null)

  const [messageText, setMessageText] = useState('')
  const [optimisticMessage, setOptimisticMessage] = useState<ChatMessage | null>(null)
  const [status, setStatus] = useState<'idle' | 'dispatching' | 'streaming'>('idle')
  const [error, setError] = useState<string | null>(null)
  const creationAttemptRef = useRef<{ intent: string; body: string; clientId: string } | null>(null)
  const submittingRef = useRef(false)
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningLevel>('low')
  // Until the user explicitly picks a level, follow the service default for
  // the selected model (e.g. Luna defaults to "high"); the pre-load 'low'
  // seed must not stick just because the default model also supports low.
  const reasoningTouchedRef = useRef(false)
  const modelTouchedRef = useRef(false)
  const [viewMode, setViewMode] = useState<ViewMode>('none')
  // Clicking the already-active viewer tab collapses the viewer.
  const handleViewChange = useCallback((view: ViewMode) => {
    setViewMode((current) => (view === current && view !== 'chat' ? 'none' : view))
  }, [])
  // The picker starts on the Bud's default model and follows a change to it in Bud settings.
  const { buds, machineRevision, refreshMachines, openMachineSettings } = useBudRouteContext()
  const { machineStatuses } = useBudStatus()
  const bud = buds.find((entry) => entry.bud_id === budId)
  const { models, selectedModel, setSelectedModel, defaultReasoningEffort } = useAvailableModels(
    budId, `${machineRevision} ${bud?.default_model ?? ''} ${bud?.default_reasoning_effort ?? ''}`, bud?.default_model)

  // Terminal state (no connection in "new thread" mode)
  const [terminalState] = useState<string>('idle')
  const [terminalConnection] = useState<'connected' | 'reconnecting' | 'disconnected'>('disconnected')
  const terminalPaneRef = useRef<HTMLDivElement | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)

  const handleModelChange = (nextModel: string) => {
    modelTouchedRef.current = true
    setSelectedModel(nextModel)
    setReasoningEffort((current) => normalizeReasoningForModel(models, nextModel, current))
  }

  const handleReasoningChange = (nextReasoningEffort: ReasoningLevel) => {
    reasoningTouchedRef.current = true
    setReasoningEffort(nextReasoningEffort)
  }

  useEffect(() => {
    setReasoningEffort((current) => {
      const preferred =
        (!reasoningTouchedRef.current || current === 'none') && defaultReasoningEffort
          ? defaultReasoningEffort
          : current
      return normalizeReasoningForModel(models, selectedModel, preferred)
    })
  }, [defaultReasoningEffort, models, selectedModel])

  // Initialize xterm
  useEffect(() => {
    const initTerminal = async () => {
      if (!terminalPaneRef.current || terminalRef.current) return

      const { Terminal } = await import('xterm')
      const { FitAddon } = await import('xterm-addon-fit')

      const term = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: 'JetBrains Mono, Menlo, Monaco, Consolas, monospace',
        theme: {
          background: '#1a1a1a',
          foreground: '#e0e0e0',
          cursor: '#e0e0e0',
        },
        allowProposedApi: true,
      })

      const fitAddon = new FitAddon()
      term.loadAddon(fitAddon)

      term.open(terminalPaneRef.current)
      fitAddon.fit()

      terminalRef.current = term
      fitAddonRef.current = fitAddon
    }

    initTerminal()

    return () => {
      terminalRef.current?.dispose()
      terminalRef.current = null
      fitAddonRef.current = null
    }
  }, [])

  // Fit terminal on resize
  useEffect(() => {
    const handleResize = () => {
      fitAddonRef.current?.fit()
    }
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (submittingRef.current) return
    if (!budId) {
      setError('No Bud selected')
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

    setError(null)
    setStatus('dispatching')
    setMessageText('')
    const model = (modelTouchedRef.current || reasoningTouchedRef.current) ? selectedModel || undefined : undefined
    const reasoning = model ? reasoningEffort : undefined
    const intent = JSON.stringify({ bud_id: budId, text: trimmedMessage, model, reasoning_effort: reasoning })
    if (creationAttemptRef.current?.intent !== intent) {
      const clientId = generateMessageClientId()
      creationAttemptRef.current = { intent, clientId, body: JSON.stringify({ bud_id: budId,
        creation_key: clientId, model, reasoning_effort: reasoning,
        opening_message: { text: trimmedMessage, client_id: clientId, browser_viewport: browserViewport },
      }) }
    }
    // Keep the exact geometry and IDs when retrying a lost response.
    const attempt = creationAttemptRef.current
    const clientId = attempt.clientId
    submittingRef.current = true
    setOptimisticMessage({ message_id: clientId, client_id: clientId, role: 'user', display_role: 'User',
      content: trimmedMessage, created_at: new Date().toISOString(), metadata: { optimistic: true } })

    try {
      // Create and admit atomically; the destination loader recovers any work
      // completed before this response. No late stream cursor is assumed safe.
      const threadResp = await apiFetch('/api/threads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: attempt.body,
      })
      if (!threadResp.ok) {
        const body = await threadResp.json().catch(() => ({}))
        if (body.error === 'local_model_unavailable' || body.error === 'invalid_model') {
          refreshMachines()
          throw new Error('The selected model is unavailable. Reconnect its machine or choose another model.')
        }
        throw new Error(body.error ?? `HTTP ${threadResp.status}`)
      }
      const { thread_id } = (await threadResp.json()) as { thread_id: string }

      // Navigate to the new thread
      await navigate({ to: '/$budId/$threadId', params: { budId, threadId: thread_id } })
    } catch (err) {
      setOptimisticMessage(null)
      setMessageText(submittedMessage)
      setStatus('idle')
      setError(err instanceof Error ? err.message : 'Failed to create thread')
    } finally {
      submittingRef.current = false
    }
  }

  const terminalOverlayMessage = 'Terminal session will be created when you start a conversation.'

  return (
    <WorkspaceShell
      title="New Thread"
      view={viewMode}
      onViewChange={handleViewChange}
      onToggleThreads={toggleThreadPanel}
      threadsOpen={threadPanelOpen}
      alignToPaneRef={chatPaneRef}
      leftPane={(
        <div
          ref={chatPaneRef}
          className={`relative flex w-full flex-col border-black ${
            viewMode === 'none'
              ? 'md:flex-1'
              : 'md:w-[var(--chat-pane-width,20rem)] md:shrink-0 md:border-r-2 lg:w-[var(--chat-pane-width,24rem)]'
          }`}
          style={
            {
              backgroundColor: 'var(--background)',
              ...(chatPaneWidth !== null ? { '--chat-pane-width': chatPaneWidth } : {}),
            } as CSSProperties
          }
        >
          {optimisticMessage ? <ChatTimeline messages={[optimisticMessage]} activityIndicatorVisible={status === 'dispatching'} /> :
          <div className="flex flex-1 items-center justify-center p-4">
            <div className="text-center text-muted-foreground">
              <p className="text-lg font-medium">Start a new conversation</p>
              <p className="mt-1 text-sm">Send a message to create a thread and terminal session</p>
            </div>
          </div>}
          {viewMode !== 'none' && (
            <ChatPaneResizeHandle paneRef={chatPaneRef} onFractionChange={setChatPaneFraction} />
          )}
        </div>
      )}
      rightPane={(
        <div
          className={`relative flex-1 flex-col overflow-hidden border-l-2 border-black bg-black ${
            viewMode === 'none' ? 'hidden' : 'flex'
          }`}
        >
          {viewMode === 'web' && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-muted/30 p-8 text-center">
              <div className="rounded-2xl border-4 border-black bg-card px-10 py-8 shadow-[6px_6px_0px_rgba(0,0,0,1)]">
                <p className="text-lg font-mono font-semibold text-card-foreground">Web preview placeholder</p>
                <p className="text-sm text-muted-foreground">Screencasts or browser mirroring will live here.</p>
              </div>
            </div>
          )}
          <div className={`relative flex-1 min-h-0 overflow-hidden ${viewMode === 'web' ? 'invisible' : ''}`}>
            <div ref={terminalPaneRef} className="h-full w-full overflow-hidden font-mono text-sm" />
            {viewMode === 'terminal' && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/60">
                <p className="px-4 text-center text-sm text-muted-foreground">
                  {terminalOverlayMessage}
                </p>
              </div>
            )}
          </div>
        </div>
      )}
      composer={(
        <CommandComposer
          messageText={messageText}
          onMessageChange={setMessageText}
          status={status}
          onSubmit={handleSubmit}
          error={error}
          models={models}
          selectedModel={selectedModel}
          onModelChange={handleModelChange}
          reasoningEffort={reasoningEffort}
          onReasoningChange={handleReasoningChange}
          environment={bud ? newChatRecoveryState(bud, machineStatuses) : null}
          onMachineSettings={openMachineSettings}
          onRefreshMachines={refreshMachines}
          alignToPaneRef={chatPaneRef}
          autoFocusKey={`${budId}:${viewMode}`}
        />
      )}
      debugPanel={(
        <DebugPanel
          sessionId={null}
          terminalState={terminalState}
          terminalConnection={terminalConnection}
        />
      )}
    />
  )
}
