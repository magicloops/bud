import { useCallback, useEffect, useRef, useState } from 'react'
import { describeApiError } from '../../lib/buds-api'
import { setThreadListed } from '../../lib/threads-api'
import type { ApiThread } from '../../lib/api-types'

/**
 * Whether the open thread is in the thread list, and the call that changes it
 * (`PATCH /api/threads/:threadId/listed`, authorized by the service through
 * the owned thread). `onChanged` receives the service's row after a change.
 */
export function useThreadListed(thread: Pick<ApiThread, 'thread_id' | 'listed'>, onChanged: (thread: ApiThread) => void) {
  const [listed, setListed] = useState(thread.listed)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  // A reloaded row (changed elsewhere) replaces the local value.
  useEffect(() => { setListed(thread.listed) }, [thread.listed])
  const threadId = thread.thread_id
  const change = useCallback(async (next: boolean) => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(null)
    try {
      const updated = await setThreadListed(threadId, next)
      setListed(updated.listed)
      onChanged(updated)
    } catch (failure) {
      setError(describeApiError(failure, next ? 'Could not add the thread to your list.' : 'Could not remove the thread from your list.'))
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }, [onChanged, threadId])
  return { listed, pending, error, setListed: change }
}
