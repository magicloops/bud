import type { ApiStartedThread, ApiStartedThreadState } from '../../lib/api-types.ts'

/** Plain words for what a thread an agent started is doing. */
const STATE_LABELS: Record<ApiStartedThreadState, string> = {
  queued: 'Queued',
  working: 'Working',
  waiting_for_you: 'Waiting for you',
  waiting_on_thread: 'Waiting on another thread',
  needs_review: 'Needs review',
  finished: 'Finished',
  failed: 'Failed',
  stopped: 'Stopped',
  idle: 'Idle',
}

/** A state this build does not know reads as its name in words, never as a guess. */
export const startedThreadStateLabel = (state: string): string =>
  STATE_LABELS[state as ApiStartedThreadState] ?? (state ? `${state[0]!.toUpperCase()}${state.slice(1).replaceAll('_', ' ')}` : 'Unknown')

/** States that change only when something new is sent to the thread. */
const SETTLED_STATES: ReadonlySet<string> = new Set<ApiStartedThreadState>(['finished', 'failed', 'stopped', 'idle'])

export const isSettledStartedThreadState = (state: string): boolean => SETTLED_STATES.has(state)

/** True while any started thread can still change on its own, so the list is worth reading again. */
export const startedThreadsNeedRefresh = (threads: ReadonlyArray<Pick<ApiStartedThread, 'state'>>): boolean =>
  threads.some((thread) => !isSettledStartedThreadState(thread.state))

/** The states a person acts on first, then the ones still moving, then the rest. */
const SUMMARY_ORDER: string[] = ['waiting_for_you', 'needs_review', 'working', 'waiting_on_thread', 'queued', 'failed', 'stopped', 'finished', 'idle']

/** One line for the collapsed list: "1 waiting for you · 2 working · 3 finished". */
export function summarizeStartedThreads(threads: ReadonlyArray<Pick<ApiStartedThread, 'state'>>): string {
  const counts = new Map<string, number>()
  for (const thread of threads) counts.set(thread.state, (counts.get(thread.state) ?? 0) + 1)
  return [...counts.keys()]
    .sort((a, b) => {
      const rank = (state: string) => { const index = SUMMARY_ORDER.indexOf(state); return index === -1 ? SUMMARY_ORDER.length : index }
      return rank(a) - rank(b)
    })
    .map((state) => `${counts.get(state)} ${startedThreadStateLabel(state).toLowerCase()}`)
    .join(' · ')
}

const THREAD_LINK_TOOLS: ReadonlySet<string> = new Set(['thread_start', 'thread_send', 'thread_wait', 'thread_stop'])

/** `thread_start` / `thread_send` / `thread_wait` / `thread_stop` / `bud_list`: a change in what this thread started may follow. */
export const isThreadToolName = (tool: string | null | undefined): boolean =>
  typeof tool === 'string' && (THREAD_LINK_TOOLS.has(tool) || tool === 'bud_list')

export type ThreadToolTarget = { threadId: string; budId: string | null; title: string | null }

const targetOf = (value: Record<string, unknown>): ThreadToolTarget | null => {
  if (typeof value.thread_id !== 'string' || !value.thread_id || value.status === 'deleted') return null
  return {
    threadId: value.thread_id,
    budId: typeof value.bud_id === 'string' && value.bud_id ? value.bud_id : null,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim() : null,
  }
}

/**
 * The other threads a settled `thread_start` / `thread_send` / `thread_wait` /
 * `thread_stop` result names: one, or each thread of a wait. Empty for a call
 * still in flight, a refused call, and a thread the result reports deleted.
 */
export function threadToolTargets(payload: Record<string, unknown> | null | undefined): ThreadToolTarget[] {
  if (!payload || payload.kind !== 'thread' || payload.ok !== true) return []
  if (typeof payload.tool !== 'string' || !THREAD_LINK_TOOLS.has(payload.tool)) return []
  if (payload.tool === 'thread_wait') {
    const threads = Array.isArray(payload.threads) ? payload.threads : []
    return threads.flatMap((entry) => {
      const target = entry && typeof entry === 'object' ? targetOf(entry as Record<string, unknown>) : null
      return target ? [target] : []
    })
  }
  const target = targetOf(payload)
  return target ? [target] : []
}
