import { useCallback, useRef, useState } from 'react'
import { apiFetch } from '@/lib/transport'
import { isAuthRedirectPending } from '@/lib/auth-redirect'
import { generateMessageClientId } from '@/lib/messages'
import type { ApiOpenTerminalResponse, ApiTerminalLimitReached } from '@/lib/api-types'
import {
  removeThreadTerminal,
  resolveToolTerminalSessionId,
  selectTerminalSessionId,
  terminalsFromToolPayload,
  upsertThreadTerminal,
  type ThreadTerminal,
  type ToolTerminalTarget,
} from '@/features/threads/thread-terminals'

type UseThreadTerminalsArgs = {
  threadId: string
  /** `terminals` of the thread row (list, `/open` or owner feed); undefined until known. */
  rowTerminals: ThreadTerminal[] | undefined
  /** Terminal named by a tool that was already pending when the thread opened. */
  initialTarget?: ToolTerminalTarget | null
  shouldAbortForUnauthorized: (response?: Response | null) => boolean
}

const EMPTY: ThreadTerminal[] = []

/**
 * The thread's live terminals and which one the pane shows.
 *
 * The thread row is the source of truth and replaces the local list whenever
 * it changes. Local changes (a terminal this client opened or closed, the
 * default the pane bootstrapped, a `terminal.open`/`close`/`list` tool result)
 * are applied at once so the pane does not wait for the owner feed.
 */
export function useThreadTerminals({
  threadId,
  rowTerminals,
  initialTarget = null,
  shouldAbortForUnauthorized,
}: UseThreadTerminalsArgs) {
  const [terminals, setTerminals] = useState<ThreadTerminal[]>(rowTerminals ?? EMPTY)
  const [seenRowTerminals, setSeenRowTerminals] = useState(rowTerminals)
  if (rowTerminals !== seenRowTerminals) {
    setSeenRowTerminals(rowTerminals)
    if (rowTerminals) {
      setTerminals(rowTerminals)
    }
  }
  const [preferredSessionId, setPreferredSessionId] = useState<string | null>(() =>
    initialTarget ? resolveToolTerminalSessionId(rowTerminals ?? EMPTY, initialTarget) : null,
  )
  const [opening, setOpening] = useState(false)
  const [closingSessionId, setClosingSessionId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const terminalsRef = useRef(terminals)
  terminalsRef.current = terminals
  const openingRef = useRef(false)
  // One key per user action: a retry after a lost response reuses it, so the
  // service returns the terminal it already opened instead of another one.
  const openRequestKeyRef = useRef<string | null>(null)

  const selectedSessionId = selectTerminalSessionId(terminals, preferredSessionId)

  const selectTerminal = useCallback((sessionId: string) => {
    setPreferredSessionId(sessionId)
  }, [])

  const noteTerminal = useCallback((terminal: ThreadTerminal) => {
    setTerminals((current) => upsertThreadTerminal(current, terminal))
  }, [])

  const forgetTerminal = useCallback((sessionId: string) => {
    setTerminals((current) =>
      current.some((terminal) => terminal.session_id === sessionId)
        ? removeThreadTerminal(current, sessionId)
        : current,
    )
  }, [])

  /** Adopts the list a `terminal.open` / `terminal.close` / `terminal.list` result reports. */
  const applyToolPayload = useCallback((payload: Record<string, unknown> | null | undefined) => {
    const next = terminalsFromToolPayload(payload)
    if (next) {
      setTerminals(next)
    }
  }, [])

  /** Shows the terminal a tool call names; an unknown one leaves the selection alone. */
  const followTool = useCallback((target: ToolTerminalTarget) => {
    const sessionId = resolveToolTerminalSessionId(terminalsRef.current, target)
    if (sessionId) {
      setPreferredSessionId(sessionId)
    }
  }, [])

  const openTerminal = useCallback(async () => {
    if (openingRef.current) {
      return
    }
    openingRef.current = true
    setOpening(true)
    setNotice(null)
    const requestKey = openRequestKeyRef.current ?? generateMessageClientId()
    openRequestKeyRef.current = requestKey
    try {
      const resp = await apiFetch(`/api/threads/${threadId}/terminals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_key: requestKey }),
      })
      if (shouldAbortForUnauthorized(resp)) {
        return
      }
      const body = (await resp.json().catch(() => null)) as
        | ApiOpenTerminalResponse
        | ApiTerminalLimitReached
        | { error?: string }
        | null
      if (resp.status >= 500) {
        // Outcome unknown: keep the key so the next attempt is a retry.
        setNotice('Could not open a terminal. Try again.')
        return
      }
      openRequestKeyRef.current = null
      if (resp.status === 409 && body && 'error' in body && body.error === 'terminal_limit_reached') {
        const limit = 'limit' in body && typeof body.limit === 'number' ? body.limit : null
        setNotice(
          limit !== null
            ? `This thread already has ${limit} terminals open. Close one to open another.`
            : 'This thread has reached its terminal limit. Close one to open another.',
        )
        return
      }
      if (resp.status === 409 && body && 'error' in body && body.error === 'no_machine') {
        setNotice('This Bud has no machine yet.')
        return
      }
      if (resp.status === 409 && body && 'error' in body && body.error === 'machine_not_granted') {
        setNotice('This Bud cannot use that machine.')
        return
      }
      if (!resp.ok || !body || !('session_id' in body) || typeof body.session_id !== 'string') {
        setNotice('Could not open a terminal.')
        return
      }
      setTerminals((current) => upsertThreadTerminal(current, body))
      setPreferredSessionId(body.session_id)
    } catch (error) {
      if (isAuthRedirectPending()) {
        return
      }
      console.error('Failed to open terminal', error)
      setNotice('Could not open a terminal. Try again.')
    } finally {
      openingRef.current = false
      setOpening(false)
    }
  }, [shouldAbortForUnauthorized, threadId])

  const closeTerminal = useCallback(async (sessionId: string): Promise<boolean> => {
    setClosingSessionId(sessionId)
    setNotice(null)
    try {
      const resp = await apiFetch(
        `/api/threads/${threadId}/terminals/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
      )
      if (shouldAbortForUnauthorized(resp)) {
        return false
      }
      // 404: it does not belong to the thread any more, which is closed enough.
      if (!resp.ok && resp.status !== 404) {
        setNotice('Could not close the terminal. Try again.')
        return false
      }
      setTerminals((current) => removeThreadTerminal(current, sessionId))
      return true
    } catch (error) {
      if (isAuthRedirectPending()) {
        return false
      }
      console.error('Failed to close terminal', error)
      setNotice('Could not close the terminal. Try again.')
      return false
    } finally {
      setClosingSessionId(null)
    }
  }, [shouldAbortForUnauthorized, threadId])

  const dismissNotice = useCallback(() => setNotice(null), [])

  return {
    terminals,
    selectedSessionId,
    selectTerminal,
    noteTerminal,
    forgetTerminal,
    applyToolPayload,
    followTool,
    openTerminal,
    closeTerminal,
    opening,
    closingSessionId,
    notice,
    dismissNotice,
  }
}
