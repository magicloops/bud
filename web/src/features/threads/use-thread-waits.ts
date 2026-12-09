import { useCallback, useEffect, useRef, useState } from 'react'
import { getThreadWaits, stopAwaitedThreads } from '../../lib/threads-api'
import type { ApiThreadWait } from '../../lib/api-types'

/** How often the waits are read again while one is pending. */
export const THREAD_WAITS_POLL_MS = 5000

/**
 * The thread's pending `thread_wait`s (`GET /api/threads/:threadId/waits`).
 * Read when the thread opens, whenever `parentActive` flips (a turn started
 * or ended, which includes a delivery starting one), on `refresh()` (a thread
 * tool result arrived), right after a stop, and every `pollMs` while any wait
 * is pending. A failed read keeps the last value. Mount it per thread.
 *
 * `stop(threadId?)` stops one awaited thread, or every unfinished one
 * (`POST …/waits/stop`); `stopping` holds the thread id being stopped, or
 * `'all'`, while the request runs.
 */
export function useThreadWaits(threadId: string, parentActive: boolean, pollMs = THREAD_WAITS_POLL_MS) {
  const [waits, setWaits] = useState<ApiThreadWait[]>([])
  const [stopping, setStopping] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sequence = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const accept = useCallback((current: number, next: unknown) => {
    if (mounted.current && current === sequence.current && Array.isArray(next)) setWaits(next as ApiThreadWait[])
  }, [])
  const refresh = useCallback(() => {
    const current = ++sequence.current
    getThreadWaits(threadId).then((response) => accept(current, response.waits), () => {})
  }, [accept, threadId])

  useEffect(() => {
    setWaits([])
    setError(null)
  }, [threadId])
  useEffect(() => { refresh() }, [refresh, parentActive])

  const polling = waits.length > 0
  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') refresh()
    }, pollMs)
    return () => clearInterval(timer)
  }, [polling, pollMs, refresh])

  const stop = useCallback(async (awaitedThreadId?: string) => {
    setStopping(awaitedThreadId ?? 'all')
    setError(null)
    const current = ++sequence.current
    try {
      const response = await stopAwaitedThreads(threadId, awaitedThreadId)
      accept(current, response.waits)
    } catch {
      if (mounted.current) setError(awaitedThreadId ? 'Could not stop that thread.' : 'Could not stop the threads.')
      refresh()
    } finally {
      if (mounted.current) setStopping(null)
    }
  }, [accept, refresh, threadId])

  return { waits, refresh, stop, stopping, error }
}
