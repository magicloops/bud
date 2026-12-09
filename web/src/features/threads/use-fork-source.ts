import { useEffect, useState } from 'react'
import { isApiError } from '../../lib/transport'
import { getThread } from '../../lib/threads-api'
import type { ApiThread } from '../../lib/api-types'

/** What a marker can say about the thread this one came from (forked from, or started by). */
export type ThreadSource =
  | { state: 'found'; thread_id: string; bud_id: string; title: string | null }
  /** The source no longer exists (or is not the viewer's). */
  | { state: 'deleted' }
  /** The source could not be read just now. */
  | { state: 'unavailable' }

export type ForkSource = ThreadSource

/**
 * The thread with this id, read for a provenance marker. Null while loading
 * and when there is no source id.
 */
export function useThreadSource(sourceThreadId: string | null): ThreadSource | null {
  const [source, setSource] = useState<ThreadSource | null>(null)
  useEffect(() => {
    setSource(null)
    if (!sourceThreadId) return
    const controller = new AbortController()
    const { signal } = controller
    getThread(sourceThreadId, { signal }).then(
      (row) => {
        if (!signal.aborted) setSource({ state: 'found', thread_id: row.thread_id, bud_id: row.bud_id, title: row.title })
      },
      (error) => {
        if (!signal.aborted) setSource({ state: isApiError(error, 404) ? 'deleted' : 'unavailable' })
      },
    )
    return () => controller.abort()
  }, [sourceThreadId])
  return source
}

/** The thread a fork was forked from; null for a thread that is not a fork. */
export const useForkSource = (thread: Pick<ApiThread, 'forked_from_thread_id'>) =>
  useThreadSource(thread.forked_from_thread_id)

/** The thread whose agent started this one; null when a person started it. */
export const useStartedBySource = (thread: Pick<ApiThread, 'created_by_thread_id'>) =>
  useThreadSource(thread.created_by_thread_id)
