import type { ApiThreadWait, ApiThreadWaitTargetState } from '../../lib/api-types'
import { startedThreadStateLabel } from './started-threads.ts'

/** States an awaited thread can still leave on its own: only these can be stopped. */
const UNFINISHED: ReadonlySet<string> = new Set<ApiThreadWaitTargetState>(['queued', 'working', 'waiting_for_you'])

export const isUnfinishedWaitTarget = (state: string): boolean => UNFINISHED.has(state)

/** "Waiting for 2 threads", "Waiting for 1 thread", "Waiting for the first of 3". */
export function threadWaitHeading(wait: Pick<ApiThreadWait, 'until' | 'threads'>): string {
  const count = wait.threads.length
  if (wait.until === 'first' && count > 1) return `Waiting for the first of ${count}`
  return `Waiting for ${count} ${count === 1 ? 'thread' : 'threads'}`
}

/** A target's state in words, as the started-threads list says it. */
export const threadWaitTargetLabel = (state: string): string => startedThreadStateLabel(state)

/** How many distinct awaited threads can still be stopped, across all pending waits. */
export const unfinishedWaitTargetCount = (waits: ReadonlyArray<Pick<ApiThreadWait, 'threads'>>): number =>
  new Set(waits.flatMap((wait) => wait.threads.filter((thread) => isUnfinishedWaitTarget(thread.state)).map((thread) => thread.thread_id))).size
