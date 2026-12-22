import type { ApiAgentInvocation, ApiAgentState } from '../../lib/api-types.ts'

const finished = new Set(['succeeded', 'failed', 'canceled', 'expired'])

const lifecycleOrder: Record<string, number> = {
  pending: 0, leased: 1, running: 2, waiting_for_user: 3,
  waiting_for_machine: 3, waiting_for_model: 3, retry_wait: 3,
  succeeded: 4, failed: 4, expired: 4, needs_review: 4, canceled: 5,
}

export function isInvocationEvent(value: unknown): value is ApiAgentInvocation {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return ['invocation_id', 'turn_id', 'input_message_id', 'model', 'reasoning_effort', 'created_at', 'updated_at', 'next_attempt_at']
    .every(key => typeof row[key] === 'string') &&
    typeof row.status === 'string' && Object.hasOwn(lifecycleOrder, row.status) &&
    // `agent`: a turn started by another thread's input or a thread_wait delivery.
    ['human', 'automation', 'agent'].includes(String(row.origin)) && typeof row.reserves_thread === 'boolean' &&
    Number.isSafeInteger(row.attempt) && Number(row.attempt) >= 0 &&
    ['cancel_requested_at', 'latest_start_at', 'outcome_code'].every(key => row[key] === null || typeof row[key] === 'string')
}

/** Attempt increments on every claim; within an attempt lifecycle only advances. */
export function mergeInvocationEvent(state: ApiAgentState, row: ApiAgentInvocation): ApiAgentState {
  const previous = state.invocations?.find(item => item.invocation_id === row.invocation_id)
  if (previous && (previous.attempt > row.attempt ||
      (previous.attempt === row.attempt && lifecycleOrder[previous.status] > lifecycleOrder[row.status]) ||
      previous.updated_at > row.updated_at)) return state
  const invocations = [...(state.invocations ?? []).filter(item => item.invocation_id !== row.invocation_id), row]
    .sort((a, b) => Number(b.reserves_thread) - Number(a.reserves_thread) ||
      b.created_at.localeCompare(a.created_at) || b.invocation_id.localeCompare(a.invocation_id)).slice(0, 50)
  return { ...state, invocations }
}

export function invocationSummary(state: Pick<ApiAgentState, 'invocations'>) {
  const rows = state.invocations ?? []
  const current = rows.find((row) => row.reserves_thread)
    ?? rows.find((row) => !finished.has(row.status))
    ?? rows[0]
  if (!current) return null
  const queued = rows.filter((row) => !row.reserves_thread && !finished.has(row.status)).length
  return {
    invocation: current,
    label: invocationLabel(current),
    queuedBehind: Math.max(0, queued - (current.reserves_thread || finished.has(current.status) ? 0 : 1)),
    canCancel: !finished.has(current.status) && current.status !== 'needs_review' && !current.cancel_requested_at,
  }
}

function invocationLabel(row: ApiAgentInvocation): string {
  if (row.cancel_requested_at && !finished.has(row.status) && row.status !== 'needs_review') return 'Stopping…'
  switch (row.status) {
    case 'pending': return 'Queued'
    case 'leased': return 'Preparing'
    case 'running': return 'Running'
    case 'retry_wait': return 'Waiting to retry'
    case 'waiting_for_machine':
    case 'waiting_for_model': {
      const target = row.status === 'waiting_for_machine' ? 'a connected machine with the Bud CLI' : 'the selected model'
      const deadline = row.latest_start_at ? `. Must start by ${new Date(row.latest_start_at).toLocaleString()}.` : ''
      return `Waiting for ${target}${deadline}`
    }
    case 'waiting_for_user': return 'Waiting for your answer'
    case 'needs_review': return 'Needs review. This thread is paused.'
    case 'expired': return row.origin === 'automation'
      ? 'An automated run expired before it could start.'
      : 'A message expired before it could start.'
    case 'failed': return row.outcome_code === 'invalid_model'
      ? 'Model unavailable. Select a supported model; update and review any affected automation.'
      : 'Failed'
    case 'canceled': return 'Canceled'
    case 'succeeded': return 'Completed'
    default: return 'Status unavailable'
  }
}

/** Database state overrides stale process-local activity after recovery. */
export function invocationAllowsLiveActivity(state: ApiAgentState): boolean {
  if (!state.active) return false
  const invocation = state.invocations?.find((row) => row.turn_id === state.turn_id)
  return !invocation || invocation.status === 'running' || invocation.status === 'leased'
}

/** A reserving or waiting run is shown until it changes; a finished one is a note the viewer can dismiss. */
export function invocationNotice(summary: ReturnType<typeof invocationSummary>, dismissed: ReadonlySet<string>) {
  if (!summary) return null
  const { invocation, label } = summary
  if (['retry_wait', 'waiting_for_machine', 'waiting_for_model', 'needs_review'].includes(invocation.status)) {
    return { label, dismissKey: null }
  }
  if (!['failed', 'expired'].includes(invocation.status) || dismissed.has(invocation.invocation_id)) return null
  return { label, dismissKey: invocation.invocation_id }
}

/** What the owner is told before stopping a run that needs review, from what the run recorded. */
export function invocationReviewPrompt(row: ApiAgentInvocation): { text: string; offerTerminal: boolean } {
  const stop = 'Stop run keeps its history and lets queued work proceed.'
  const review = row.review
  if (!review) {
    return { text: `This run was interrupted and an action may have run. ${stop} Stopping the run does not undo anything it did.`, offerTerminal: false }
  }
  if (review.action_count === 0) {
    return { text: `This run was interrupted before it used any tools, so nothing it started is still running. ${stop}`, offerTerminal: false }
  }
  const tools = review.action_count === 1 ? 'using 1 tool' : `using ${review.action_count} tools`
  return review.used_terminal
    ? { text: `This run was interrupted after ${tools}, and the last one may not have finished. Terminal commands may still be running. ${stop} Stopping the run does not undo their effects.`, offerTerminal: true }
    : { text: `This run was interrupted after ${tools}, and the last one may not have finished. ${stop} Stopping the run does not undo anything it did.`, offerTerminal: false }
}

const dismissedNoticesKey = 'bud.dismissed-invocation-notices'

export function readDismissedInvocationNotices(): Set<string> {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(dismissedNoticesKey) ?? '[]')
    return new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [])
  } catch { return new Set() }
}

/** Returns the new set. Keeps the most recent 50 so the stored list stays small. */
export function dismissInvocationNotice(dismissed: ReadonlySet<string>, invocationId: string): Set<string> {
  const next = new Set([...dismissed, invocationId].slice(-50))
  try { globalThis.localStorage?.setItem(dismissedNoticesKey, JSON.stringify([...next])) } catch { /* storage unavailable: dismissed for this visit only */ }
  return next
}
