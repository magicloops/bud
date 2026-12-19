import { useCallback, useEffect, useRef, useState } from 'react'
import { listStartedThreads } from '../../lib/threads-api'
import type { ApiStartedThread } from '../../lib/api-types'
import { startedThreadsNeedRefresh } from './started-threads'

/** How often the list is read again while a started thread is still moving. */
export const STARTED_THREADS_POLL_MS = 5000

/**
 * The threads this thread's agent started (`GET /api/threads/:threadId/started`,
 * which the service authorizes through the owned thread). Read when the thread
 * opens, whenever `parentActive` flips (a turn started or ended), on
 * `refresh()` (a thread tool result arrived), and every `pollMs` while any
 * started thread is not settled or the parent can start new work. A
 * failed read keeps the last list. Mount it per thread.
 */
export function useStartedThreads(threadId: string, parentActive: boolean, pollMs = STARTED_THREADS_POLL_MS) {
  const [threads, setThreads] = useState<ApiStartedThread[]>([])
  const sequence = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const refresh = useCallback(() => {
    const current = ++sequence.current
    listStartedThreads(threadId).then(
      (response) => {
        if (mounted.current && current === sequence.current && Array.isArray(response.threads)) setThreads(response.threads)
      },
      () => {},
    )
  }, [threadId])

  useEffect(() => { refresh() }, [refresh, parentActive])

  // A script can start the first child without a thread tool event.
  const polling = parentActive || startedThreadsNeedRefresh(threads)
  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => {
      // A hidden tab reads again when it is shown.
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') refresh()
    }, pollMs)
    return () => clearInterval(timer)
  }, [polling, pollMs, refresh])

  return { threads, refresh }
}
