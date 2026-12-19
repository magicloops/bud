import { isTurnTiming } from './turn-timing'
import { isInvocationEvent } from './invocation-state'
import { useCallback, useEffect, useRef } from 'react'
import { createAuthEventSource } from '@/lib/transport'
import { isAuthRedirectPending } from '@/lib/auth-redirect'
import type {
  ApiAgentCompactionDoneEvent,
  ApiAgentCompactionFailedEvent,
  ApiAgentCompactionStartEvent,
  ApiAgentState,
  ApiAgentInvocation,
  ApiOutputActivity,
  ApiMessage,
  ApiTurnTiming,
} from '@/lib/api-types'
import {
  getThreadStreamHeartbeatConfig,
  getThreadStreamReconnectDelay,
  hasMissedThreadStreamHeartbeat,
} from '@/features/threads/thread-stream-timing'
import { createRecoveryDiagnostics, recoveryFailure } from './recovery-diagnostics'
import { getAgentStreamErrorRecoveryAction } from './agent-stream-recovery'
import { getAgentStateRuntimeErrorMessage } from './agent-state-error'

type AgentToolCallEvent = {
  turn_id: string
  client_id: string
  call_id: string
  name: string
  args?: Record<string, unknown>
  started_at?: string
}

type AgentToolResultEvent = {
  turn_id: string
  client_id: string
  call_id: string
  message_id?: string
  name: string
  started_at?: string
  finished_at?: string
  duration_ms?: number
  message?: ApiMessage
}

type AgentMessageStartEvent = {
  turn_id: string
  client_id: string
  started_at?: string
}

type AgentMessageDeltaEvent = {
  turn_id: string
  client_id: string
  delta: string
}

type AgentMessageDoneEvent = {
  segment_kind?: 'intermediate' | 'final'
  assistant_phase?: string
  turn_id: string
  client_id: string
  text: string
  started_at?: string
  finished_at?: string
  duration_ms?: number
  duration_source?: string
}

type AgentMessageEvent = {
  turn_id: string
  client_id: string
  message_id: string
  text: string
  message?: ApiMessage
}

type AgentReasoningStartEvent = {
  turn_id: string
  client_id: string
  llm_call_id: string
  index: number
  provider: string
  provider_model: string
  started_at?: string
}

type AgentReasoningDeltaEvent = {
  turn_id: string
  client_id: string
  delta: string
}

type AgentReasoningDoneEvent = {
  turn_id: string
  client_id: string
  message_id: string
  text: string
  message?: ApiMessage
}

type AgentFinalEvent = {
  turn_id: string
  status: 'succeeded' | 'failed' | 'canceled'
  message_id?: string
  text?: string
  error?: string
  error_code?: string
  retryable?: boolean
}

type ThreadTitleEvent = {
  thread_id: string
  title: string
  source: 'generated_first_user_message'
  updated_at: string
}

type UseAgentStreamArgs = {
  onWebViewChanged?: (data: unknown) => void
  onPendingRequestsChanged?: () => void
  onInvocationChanged?: (invocation: ApiAgentInvocation) => void
  onTurnTiming?: (timing: ApiTurnTiming) => void
  onStreamEvent: () => void
  onOutputActivity: (event: { turnId: string; llmCallId: string; state: ApiOutputActivity["state"] | null; tool: ApiOutputActivity["tool"] | null }) => void
  threadId: string | null
  initialStreamCursor: string | null
  onStatusChange: (
    status: 'idle' | 'streaming' | 'waiting_for_user' | 'waiting_for_terminal',
  ) => void
  onError: (message: string | null) => void
  onToolCall: (event: {
    turnId: string
    clientId: string
    callId: string
    name: string
    args?: Record<string, unknown>
    startedAt?: string
  }) => void
  onToolResultMessage: (message: ApiMessage) => void
  onAssistantMessageStart: (event: { turnId: string; clientId: string; startedAt?: string }) => void
  onAssistantMessageDelta: (event: { turnId: string; clientId: string; delta: string }) => void
  onAssistantMessageDone: (event: {
    turnId: string
    clientId: string
    text: string
    startedAt?: string
    finishedAt?: string
    durationMs?: number
    durationSource?: string
    segmentKind?: 'intermediate' | 'final'
    assistantPhase?: string
  }) => void
  onAssistantMessageEvent: (event: {
    turnId: string
    clientId: string
    messageId: string
    text: string
    message?: ApiMessage
  }) => void
  onReasoningStart: (event: {
    turnId: string
    clientId: string
    llmCallId: string
    index: number
    provider: string
    providerModel: string
    startedAt?: string
  }) => void
  onReasoningDelta: (event: { turnId: string; clientId: string; delta: string }) => void
  onReasoningDone: (event: {
    turnId: string
    clientId: string
    messageId: string
    text: string
    message?: ApiMessage
  }) => void
  onCompactionStart?: (event: ApiAgentCompactionStartEvent) => void
  onCompactionDone?: (event: ApiAgentCompactionDoneEvent) => void
  onCompactionFailed?: (event: ApiAgentCompactionFailedEvent) => void
  onThreadTitle: (title: string) => void
  onFinalizeTurn: (turnId: string, status: 'succeeded' | 'failed' | 'canceled') => void
  refreshBootstrap: (threadId: string) => Promise<ApiAgentState>
}

export function useAgentStream({
  threadId,
  initialStreamCursor,
  onStatusChange,
  onStreamEvent,
  onError,
  onToolCall,
  onToolResultMessage,
  onOutputActivity,
  onAssistantMessageStart,
  onAssistantMessageDelta,
  onAssistantMessageDone,
  onAssistantMessageEvent,
  onReasoningStart,
  onReasoningDelta,
  onReasoningDone,
  onCompactionStart,
  onCompactionDone,
  onCompactionFailed,
  onThreadTitle,
  onFinalizeTurn,
  onTurnTiming,
  onWebViewChanged,
  onPendingRequestsChanged,
  onInvocationChanged,
  refreshBootstrap,
}: UseAgentStreamArgs) {
  const diagnosticsRef = useRef<ReturnType<typeof createRecoveryDiagnostics> | null>(null)
  const activeCleanupRef = useRef<(() => void) | null>(null)
  const eventSourceRef = useRef<EventSource | null>(null)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const recoveryInFlightRef = useRef(false)
  const recoveryEpochRef = useRef(0)
  const reconnectAttemptRef = useRef(0)
  const lastEventTimeRef = useRef<number>(Date.now())
  const cursorRef = useRef<string | null>(initialStreamCursor)
  const threadIdRef = useRef<string | null>(null)
  const callbacksRef = useRef({
    onStatusChange,
    onStreamEvent,
    onError,
    onToolCall,
    onToolResultMessage,
    onOutputActivity,
    onAssistantMessageStart,
    onAssistantMessageDelta,
    onAssistantMessageDone,
    onAssistantMessageEvent,
    onReasoningStart,
    onReasoningDelta,
    onReasoningDone,
    onCompactionStart,
    onCompactionDone,
    onCompactionFailed,
    onThreadTitle,
    onFinalizeTurn,
    onTurnTiming,
    onWebViewChanged,
    onPendingRequestsChanged,
    onInvocationChanged,
    refreshBootstrap,
  })

  useEffect(() => {
    callbacksRef.current = {
      onStatusChange,
    onStreamEvent,
      onError,
      onToolCall,
      onToolResultMessage,
      onOutputActivity,
    onAssistantMessageStart,
      onAssistantMessageDelta,
      onAssistantMessageDone,
      onAssistantMessageEvent,
      onReasoningStart,
      onReasoningDelta,
      onReasoningDone,
      onCompactionStart,
      onCompactionDone,
      onCompactionFailed,
      onThreadTitle,
      onFinalizeTurn,
      onTurnTiming,
      onWebViewChanged,
      onPendingRequestsChanged,
      onInvocationChanged,
      refreshBootstrap,
    }
  }, [
    onAssistantMessageDelta,
    onAssistantMessageDone,
    onAssistantMessageEvent,
    onOutputActivity,
    onAssistantMessageStart,
    onReasoningDelta,
    onReasoningDone,
    onReasoningStart,
    onCompactionDone,
    onCompactionFailed,
    onCompactionStart,
    onError,
    onFinalizeTurn,
    onTurnTiming,
    onWebViewChanged,
    onPendingRequestsChanged,
    onInvocationChanged,
    onStatusChange,
    onStreamEvent,
    onThreadTitle,
    onToolCall,
    onToolResultMessage,
    refreshBootstrap,
  ])

  useEffect(() => {
    cursorRef.current = initialStreamCursor
  }, [initialStreamCursor, threadId])

  const connectAgentStream = useCallback((agentThreadId: string) => {
    threadIdRef.current = agentThreadId
    const resumeSuffix = cursorRef.current ? `?after=${encodeURIComponent(cursorRef.current)}` : ''

    const agentStream = createAuthEventSource(`/api/threads/${agentThreadId}/agent/stream${resumeSuffix}`)
    const source = agentStream.source
    eventSourceRef.current = source

    let heartbeatCheckInterval: ReturnType<typeof setInterval> | null = null
    let suppressErrorReconnect = false

    const cleanupAgent = () => {
      if (heartbeatCheckInterval) {
        clearInterval(heartbeatCheckInterval)
        heartbeatCheckInterval = null
      }
      source.close()
      if (eventSourceRef.current === source) {
        eventSourceRef.current = null
      }
    }

    activeCleanupRef.current = cleanupAgent

    const clearReconnectTimer = () => {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
    }

    const clearRecoveryTimer = () => {
      if (recoveryTimerRef.current) {
        clearTimeout(recoveryTimerRef.current)
        recoveryTimerRef.current = null
      }
    }

    const recoverBootstrap = (reason: string) => {
      if (isAuthRedirectPending()) {
        cleanupAgent()
        return
      }
      if (recoveryInFlightRef.current) {
        return
      }

      clearReconnectTimer()
      clearRecoveryTimer()
      cleanupAgent()

      cursorRef.current = null
      recoveryInFlightRef.current = true
      const recoveryEpoch = recoveryEpochRef.current + 1
      recoveryEpochRef.current = recoveryEpoch
      diagnosticsRef.current?.start(reason)
      diagnosticsRef.current?.attempt(reason)

      void callbacksRef.current.refreshBootstrap(agentThreadId)
        .then((nextAgentState) => {
          if (recoveryEpochRef.current !== recoveryEpoch) {
            return
          }
          recoveryInFlightRef.current = false
          cursorRef.current = nextAgentState.stream_cursor
          reconnectAttemptRef.current = 0
          callbacksRef.current.onError(getAgentStateRuntimeErrorMessage(nextAgentState))
          if (threadIdRef.current === agentThreadId && !isAuthRedirectPending()) {
            connectAgentStream(agentThreadId)
          }
        })
        .catch((error) => {
          if (recoveryEpochRef.current !== recoveryEpoch) {
            return
          }
          recoveryInFlightRef.current = false
          if (isAuthRedirectPending() || threadIdRef.current !== agentThreadId) {
            return
          }

          diagnosticsRef.current?.failure(error)
          callbacksRef.current.onError('Connection interrupted. Reconnecting…')
          if (!recoveryFailure(error).retryable) {
            diagnosticsRef.current?.finish('stopped')
            callbacksRef.current.onError('Could not access this conversation. Reload to retry.')
            return
          }

          const nextAttempt = reconnectAttemptRef.current + 1
          reconnectAttemptRef.current = nextAttempt
          const delay = getThreadStreamReconnectDelay(nextAttempt)
          diagnosticsRef.current?.scheduled(reason, delay, source.readyState)
          recoveryTimerRef.current = setTimeout(() => {
            recoveryTimerRef.current = null
            if (threadIdRef.current === agentThreadId && !isAuthRedirectPending()) {
              recoverBootstrap(reason)
            }
          }, delay)
        })
    }

    const scheduleReconnect = (reason: string) => {
      if (isAuthRedirectPending()) {
        cleanupAgent()
        return
      }
      if (reconnectTimerRef.current) {
        return
      }

      clearRecoveryTimer()
      cleanupAgent()
      const nextAttempt = reconnectAttemptRef.current + 1
      reconnectAttemptRef.current = nextAttempt
      const delay = getThreadStreamReconnectDelay(nextAttempt)
      diagnosticsRef.current?.start(reason)
      diagnosticsRef.current?.attempt(reason)
      diagnosticsRef.current?.scheduled(reason, delay, source.readyState)
      clearReconnectTimer()
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null
        if (threadIdRef.current && !isAuthRedirectPending()) {
          connectAgentStream(threadIdRef.current)
        }
      }, delay)
    }

    source.addEventListener('open', () => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      if (heartbeatCheckInterval) {
        clearInterval(heartbeatCheckInterval)
        heartbeatCheckInterval = null
      }
      if (reconnectTimerRef.current) {
        clearReconnectTimer()
      }

      reconnectAttemptRef.current = 0
      diagnosticsRef.current?.finish()
      lastEventTimeRef.current = Date.now()

      const { heartbeatTimeoutMs, checkIntervalMs } = getThreadStreamHeartbeatConfig(import.meta.env.DEV)
      heartbeatCheckInterval = setInterval(() => {
        if (source.readyState !== EventSource.OPEN) {
          return
        }

        if (hasMissedThreadStreamHeartbeat(lastEventTimeRef.current, Date.now(), heartbeatTimeoutMs)) {
          scheduleReconnect('heartbeat_timeout')
        }
      }, checkIntervalMs)
    })

    source.addEventListener('heartbeat', () => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      lastEventTimeRef.current = Date.now()
    })

    source.addEventListener('web_view.changed', evt => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      // A live hint carries no resumable cursor and can inherit the preceding event ID.
      try { callbacksRef.current.onWebViewChanged?.(JSON.parse(evt.data)) } catch { /* malformed hint */ }
    })

    source.addEventListener('agent.pending_requests_changed', evt => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      if (evt.lastEventId && evt.lastEventId === cursorRef.current) return
      // The payload is empty: the hint only means "reread pending inventory".
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onPendingRequestsChanged?.()
    })

    source.addEventListener('agent.invocation_changed', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      if (evt.lastEventId && evt.lastEventId === cursorRef.current) return
      try {
        const data: unknown = JSON.parse(evt.data)
        if (!isInvocationEvent(data)) return
        callbacksRef.current.onStreamEvent()
        lastEventTimeRef.current = Date.now()
        cursorRef.current = evt.lastEventId || cursorRef.current
        callbacksRef.current.onInvocationChanged?.(data)
      } catch { console.warn('[agent-sse] invalid invocation event') }
    })

    source.addEventListener('agent.turn_timing', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      if (evt.lastEventId && evt.lastEventId === cursorRef.current) return
      try {
        const data: unknown = JSON.parse(evt.data)
        if (!isTurnTiming(data)) return
        lastEventTimeRef.current = Date.now()
        cursorRef.current = evt.lastEventId || cursorRef.current
        // Timing never changes active-turn, text streaming, or spinner state.
        callbacksRef.current.onTurnTiming?.(data)
      } catch (error) {
        console.warn('[agent-sse] failed to parse turn timing', error)
      }
    })

    source.addEventListener('agent.output_activity', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      if (evt.lastEventId && evt.lastEventId === cursorRef.current) return
      try {
        const data = JSON.parse(evt.data)
        if (typeof data.turn_id !== 'string' || typeof data.llm_call_id !== 'string' ||
            ![null, 'working', 'text', 'awaiting_completion'].includes(data.state)) return
        lastEventTimeRef.current = Date.now()
        cursorRef.current = evt.lastEventId || cursorRef.current
        const tool = data.tool && typeof data.tool.name === 'string' && typeof data.tool.bytes === 'number' &&
          typeof data.tool.started_at === 'string'
          ? { name: data.tool.name, bytes: data.tool.bytes, started_at: data.tool.started_at } : null
        callbacksRef.current.onOutputActivity({ turnId: data.turn_id, llmCallId: data.llm_call_id, state: data.state, tool })
      } catch (error) {
        console.warn('[agent-sse] failed to parse output activity', error)
      }
    })

    source.addEventListener('agent.tool_call', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      try {
        const data = JSON.parse(evt.data) as AgentToolCallEvent
        callbacksRef.current.onStatusChange(
          data.name === 'ask_user_questions' || data.name === 'browser_request_handoff' || data.args?.wait_kind === 'return_control'
            ? 'waiting_for_user'
            : data.name === 'terminal.wait'
              ? 'waiting_for_terminal'
              : 'streaming',
        )
        callbacksRef.current.onToolCall({
          turnId: data.turn_id,
          clientId: data.client_id,
          callId: data.call_id,
          name: data.name,
          args: data.args,
          startedAt: data.started_at,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse tool_call', error)
      }
    })

    source.addEventListener('transcript.message', evt => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      try {
        const { message } = JSON.parse(evt.data) as { message: ApiMessage }
        if (!message || typeof message.client_id !== 'string' || typeof message.message_id !== 'string') return
        callbacksRef.current.onStreamEvent()
        lastEventTimeRef.current = Date.now()
        cursorRef.current = evt.lastEventId || cursorRef.current
        callbacksRef.current.onToolResultMessage(message)
      } catch { recoverBootstrap('invalid_transcript_event') }
    })
    source.addEventListener('transcript.invalidated', () => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      recoverBootstrap('transcript_mutated')
    })

    source.addEventListener('agent.tool_result', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      try {
        const data = JSON.parse(evt.data) as AgentToolResultEvent
        if (data.message) {
          callbacksRef.current.onToolResultMessage(data.message)
        }
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.tool_result', error)
      }
    })

    source.addEventListener('agent.message_start', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onStatusChange('streaming')
      try {
        const data = JSON.parse(evt.data) as AgentMessageStartEvent
        callbacksRef.current.onAssistantMessageStart({
          turnId: data.turn_id,
          clientId: data.client_id,
          startedAt: data.started_at,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.message_start', error)
      }
    })

    source.addEventListener('agent.message_delta', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onStatusChange('streaming')
      try {
        const data = JSON.parse(evt.data) as AgentMessageDeltaEvent
        callbacksRef.current.onAssistantMessageDelta({
          turnId: data.turn_id,
          clientId: data.client_id,
          delta: data.delta,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.message_delta', error)
      }
    })

    source.addEventListener('agent.message_done', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      try {
        const data = JSON.parse(evt.data) as AgentMessageDoneEvent
        callbacksRef.current.onAssistantMessageDone({
          turnId: data.turn_id,
          clientId: data.client_id,
          text: data.text,
          startedAt: data.started_at,
          finishedAt: data.finished_at,
          durationMs: data.duration_ms,
          durationSource: data.duration_source,
          segmentKind: data.segment_kind,
          assistantPhase: data.assistant_phase,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.message_done', error)
      }
    })

    source.addEventListener('agent.message', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      try {
        const data = JSON.parse(evt.data) as AgentMessageEvent
        callbacksRef.current.onAssistantMessageEvent({
          turnId: data.turn_id,
          clientId: data.client_id,
          messageId: data.message_id,
          text: data.text,
          message: data.message,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.message', error)
      }
    })

    source.addEventListener('agent.reasoning_start', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onStatusChange('streaming')
      try {
        const data = JSON.parse(evt.data) as AgentReasoningStartEvent
        callbacksRef.current.onReasoningStart({
          turnId: data.turn_id,
          clientId: data.client_id,
          llmCallId: data.llm_call_id,
          index: data.index,
          provider: data.provider,
          providerModel: data.provider_model,
          startedAt: data.started_at,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.reasoning_start', error)
      }
    })

    source.addEventListener('agent.reasoning_delta', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onStatusChange('streaming')
      try {
        const data = JSON.parse(evt.data) as AgentReasoningDeltaEvent
        callbacksRef.current.onReasoningDelta({
          turnId: data.turn_id,
          clientId: data.client_id,
          delta: data.delta,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.reasoning_delta', error)
      }
    })

    source.addEventListener('agent.reasoning_done', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      try {
        const data = JSON.parse(evt.data) as AgentReasoningDoneEvent
        callbacksRef.current.onReasoningDone({
          turnId: data.turn_id,
          clientId: data.client_id,
          messageId: data.message_id,
          text: data.text,
          message: data.message,
        })
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.reasoning_done', error)
      }
    })

    source.addEventListener('agent.compaction_start', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onStatusChange('streaming')
      try {
        const data = JSON.parse(evt.data) as ApiAgentCompactionStartEvent
        callbacksRef.current.onCompactionStart?.(data)
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.compaction_start', error)
      }
    })

    source.addEventListener('agent.compaction_done', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onStatusChange('streaming')
      try {
        const data = JSON.parse(evt.data) as ApiAgentCompactionDoneEvent
        callbacksRef.current.onCompactionDone?.(data)
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.compaction_done', error)
      }
    })

    source.addEventListener('agent.compaction_failed', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      callbacksRef.current.onStatusChange('streaming')
      try {
        const data = JSON.parse(evt.data) as ApiAgentCompactionFailedEvent
        callbacksRef.current.onCompactionFailed?.(data)
      } catch (error) {
        console.warn('[agent-sse] failed to parse agent.compaction_failed', error)
      }
    })

    source.addEventListener('thread.title', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      try {
        const data = JSON.parse(evt.data) as ThreadTitleEvent
        callbacksRef.current.onThreadTitle(data.title)
      } catch (error) {
        console.warn('[agent-sse] failed to parse thread.title', error)
      }
    })

    source.addEventListener('agent.resync_required', () => {
      if (threadIdRef.current !== agentThreadId || eventSourceRef.current !== source) {
        return
      }

      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      lastEventTimeRef.current = Date.now()
      suppressErrorReconnect = true

      recoverBootstrap('explicit_resync')
    })

    source.addEventListener('final', (evt) => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      callbacksRef.current.onStreamEvent()
      lastEventTimeRef.current = Date.now()
      cursorRef.current = evt.lastEventId || cursorRef.current
      let finalEvent: AgentFinalEvent | null = null
      try {
        finalEvent = JSON.parse(evt.data) as AgentFinalEvent
      } catch (error) {
        console.warn('[agent-sse] failed to parse final event', error)
      }
      if (reconnectTimerRef.current) {
        clearReconnectTimer()
      }
      callbacksRef.current.onStatusChange('idle')
      if (finalEvent?.turn_id) {
        callbacksRef.current.onFinalizeTurn(finalEvent.turn_id, finalEvent.status)
      }
      if (finalEvent?.status === 'failed') {
        callbacksRef.current.onError(finalEvent.error ?? 'Agent turn failed')
      } else {
        callbacksRef.current.onError(null)
      }
    })

    source.addEventListener('error', () => {
      if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
      void agentStream.checkUnauthorized().then((unauthorized) => {
        if (eventSourceRef.current !== source || threadIdRef.current !== agentThreadId) return
        const recoveryAction = getAgentStreamErrorRecoveryAction({
          unauthorized,
          authRedirectPending: isAuthRedirectPending(),
          suppressErrorReconnect,
          hasCurrentThread: threadIdRef.current === agentThreadId && eventSourceRef.current === source,
          hasCursor: cursorRef.current !== null,
          readyState: source.readyState,
          connectingState: EventSource.CONNECTING,
          closedState: EventSource.CLOSED,
        })

        if (recoveryAction === 'auth_stop') {
          cleanupAgent()
          diagnosticsRef.current?.finish('stopped')
          return
        }
        if (recoveryAction === 'bootstrap_recover') {
          recoverBootstrap('native_connecting_error')
          return
        }
        if (recoveryAction === 'manual_reconnect') {
          scheduleReconnect('connection_error')
        }
      })
    })

    return cleanupAgent
  }, [])

  useEffect(() => {
    if (!threadId) {
      threadIdRef.current = null
      eventSourceRef.current?.close()
      eventSourceRef.current = null
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      if (recoveryTimerRef.current) {
        clearTimeout(recoveryTimerRef.current)
        recoveryTimerRef.current = null
      }
      recoveryInFlightRef.current = false
      recoveryEpochRef.current += 1
      reconnectAttemptRef.current = 0
      return
    }

    if (eventSourceRef.current) {
      eventSourceRef.current.close()
      eventSourceRef.current = null
    }
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    if (recoveryTimerRef.current) {
      clearTimeout(recoveryTimerRef.current)
      recoveryTimerRef.current = null
    }
    recoveryInFlightRef.current = false
    recoveryEpochRef.current += 1
    reconnectAttemptRef.current = 0

    diagnosticsRef.current = createRecoveryDiagnostics('agent-sse', threadId)
    connectAgentStream(threadId)

    return () => {
      activeCleanupRef.current?.()
      threadIdRef.current = null
      recoveryEpochRef.current += 1
      recoveryInFlightRef.current = false
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
      if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current)
      reconnectTimerRef.current = null
      recoveryTimerRef.current = null
      diagnosticsRef.current?.finish('stopped')
    }
  }, [threadId, connectAgentStream])

  useEffect(() => {
    return () => {
      eventSourceRef.current?.close()
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
      }
      if (recoveryTimerRef.current) {
        clearTimeout(recoveryTimerRef.current)
      }
      recoveryInFlightRef.current = false
      recoveryEpochRef.current += 1
    }
  }, [])

  const ensureConnected = useCallback(() => {
    if (!threadIdRef.current) {
      return
    }

    const source = eventSourceRef.current
    if (source && source.readyState !== EventSource.CLOSED) {
      return
    }

    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    if (recoveryTimerRef.current) {
      clearTimeout(recoveryTimerRef.current)
      recoveryTimerRef.current = null
    }
    recoveryInFlightRef.current = false
    recoveryEpochRef.current += 1
    reconnectAttemptRef.current = 0
    connectAgentStream(threadIdRef.current)
  }, [connectAgentStream])

  const setStreamCursor = useCallback((cursor: string | null) => {
    cursorRef.current = cursor
  }, [])

  return {
    ensureConnected,
    setStreamCursor,
  }
}
