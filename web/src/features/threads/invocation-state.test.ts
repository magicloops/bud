import test from 'node:test'
import assert from 'node:assert/strict'
import type { ApiAgentInvocation, ApiAgentState, ApiPendingQuestion } from '../../lib/api-types.ts'
import { dismissInvocationNotice, invocationAllowsLiveActivity, invocationNotice, invocationReviewPrompt, invocationSummary, isInvocationEvent, mergeInvocationEvent } from './invocation-state.ts'
import { applyAgentStateOverlay, buildPendingToolMessageFromToolCall } from './thread-message-state.ts'

const invocation = (overrides: Partial<ApiAgentInvocation> = {}): ApiAgentInvocation => ({
  invocation_id: 'inv-1', turn_id: 'turn-1', input_message_id: 'input-1', origin: 'human',
  status: 'pending', model: 'selected-model', reasoning_effort: 'high', reserves_thread: false,
  attempt: 0, outcome_code: null, latest_start_at: null, next_attempt_at: '2026-09-04T00:00:00Z',
  cancel_requested_at: null, created_at: '2026-09-04T00:00:00Z', updated_at: '2026-09-04T00:00:00Z', ...overrides,
})
const state = (overrides: Partial<ApiAgentState> = {}): ApiAgentState => ({
  active: false, turn_id: null, phase: 'idle', can_cancel: false, stream_cursor: 'cursor',
  pending_tool: null, draft_assistant: null, updated_at: '2026-09-04T00:00:00Z', ...overrides,
})
const question: ApiPendingQuestion = {
  request_id: 'q-1', client_id: 'question-client', call_id: 'call-1', turn_id: 'turn-1',
  created_at: '2026-09-04T00:00:00Z',
  request: { schema: 'ask_user_questions_request_v1', request_id: 'q-1',
    questions: [{ question_id: 'choice', kind: 'boolean', label: 'Continue?' }] },
}

test('reserved review state wins over newer queued work and disables cancellation', () => {
  const summary = invocationSummary(state({ invocations: [invocation(), invocation({ invocation_id: 'older', status: 'needs_review', reserves_thread: true })] }))
  assert.equal(summary?.invocation.invocation_id, 'older')
  assert.match(summary!.label, /Needs review/)
  assert.equal(summary?.queuedBehind, 1)
  assert.equal(summary?.canCancel, false)
})

test('offline, expired and unknown statuses have honest labels without fallback', () => {
  assert.equal(invocationSummary(state({ invocations: [invocation({ status: 'waiting_for_model' })] }))?.label, 'Waiting for the selected model')
  assert.equal(invocationSummary(state({ invocations: [invocation({ status: 'expired' })] }))?.canCancel, false)
  assert.equal(invocationSummary(state({ invocations: [invocation({ status: 'future_status' })] }))?.label, 'Status unavailable')
  const waiting = invocationSummary(state({ invocations: [invocation({
    origin: 'automation', status: 'waiting_for_machine', latest_start_at: '2026-09-04T01:00:00Z',
  })] }))
  assert.match(waiting!.label, /Waiting for .*Bud CLI.*Must start by/)
  assert.equal(waiting!.canCancel, true)
  assert.equal(invocationSummary(state()), null)
})

test('durable recovery suppresses stale activity but preserves legacy runtime behavior', () => {
  const active = state({ active: true, turn_id: 'turn-1' })
  assert.equal(invocationAllowsLiveActivity(active), true)
  assert.equal(invocationAllowsLiveActivity({ ...active, invocations: [invocation({ status: 'needs_review' })] }), false)
  assert.equal(invocationAllowsLiveActivity({ ...active, invocations: [invocation({ status: 'running' })] }), true)
})

test('cold bootstrap restores a question once, then removes it after answer', () => {
  const snapshot = state({ pending_questions: [question] })
  const rows = applyAgentStateOverlay([], snapshot)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].client_id, question.client_id)
  assert.equal(rows[0].created_at, question.created_at)
  assert.equal(rows[0].tool_payload?.request_id, 'q-1')
  assert.equal(applyAgentStateOverlay(rows, snapshot).length, 1)
  assert.deepEqual(applyAgentStateOverlay(rows, state({ pending_questions: [] })), [])
})

test('canonical question result wins over stale durable and runtime pending snapshots', () => {
  const result = { message_id: 'result', client_id: question.client_id, role: 'tool', display_role: 'Tool',
    content: 'accepted answers', created_at: '2026-09-04T00:01:00Z' }
  const snapshot = state({ active: true, turn_id: question.turn_id, pending_questions: [question],
    pending_tool: { client_id: question.client_id, call_id: question.call_id, name: 'ask_user_questions', args: question.request } })
  assert.deepEqual(applyAgentStateOverlay([result], snapshot), [result])
})

test('automation reviews recover once and completed decisions beat stale pending state', () => {
  const pending: NonNullable<ApiAgentState['pending_automation_requests']>[number] = {
    proposal_id: 'ap_pending', turn_id: 'turn-1', client_id: 'review-client', call_id: 'review-call',
    created_at: '2026-09-06T00:00:00Z',
    proposal: {
      proposal_id: 'ap_pending', automation_id: 'auto_test', invocation_id: 'inv-1',
      thread_id: 'thread-1', bud_id: 'bud-1', call_id: 'review-call',
      definition: { event_type: 'contact.added', name: 'Contact note', instruction: 'Write a note',
        sources: { source_ids: [] }, bud_id: 'bud-1', model: 'selected-model', reasoning_effort: 'high',
        target: { mode: 'new_thread' }, data_access: { scopes: ['contacts.read'], history_days: 30 },
        latest_start_seconds: 86400, max_invocations_per_day: 5 },
      draft_version: 0, grant_version: 1, version: 0, status: 'pending', activated_revision: null,
      expires_at: '2026-09-07T00:00:00Z', decided_at: null,
      created_at: '2026-09-06T00:00:00Z', updated_at: '2026-09-06T00:00:00Z',
    },
  }
  const snapshot = state({ pending_automation_requests: [pending] })
  const rows = applyAgentStateOverlay([], snapshot)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].client_id, pending.client_id)
  assert.equal(rows[0].created_at, pending.created_at)
  assert.equal(rows[0].tool_payload?.proposal_id, pending.proposal_id)
  const terminal = buildPendingToolMessageFromToolCall({ turnId: pending.turn_id, callId: pending.call_id,
    clientId: pending.client_id!, name: 'terminal.send', args: { text: 'bud automation' } })
  assert.deepEqual(applyAgentStateOverlay([terminal], snapshot), rows)
  assert.deepEqual(applyAgentStateOverlay(rows, snapshot), rows)
  const runtime = { client_id: 'review-client', call_id: pending.call_id,
    name: 'automations_request_activation', args: pending.proposal }
  const cleared = state({ active: true, turn_id: 'turn-1', pending_tool: runtime, pending_automation_requests: [] })
  assert.deepEqual(applyAgentStateOverlay(rows, cleared), [])
  assert.equal(applyAgentStateOverlay([], { ...cleared, pending_automation_requests: undefined }).length, 1)
  const canonical = { ...rows[0], content: 'approved', metadata: { turn_id: 'turn-1' } }
  assert.deepEqual(applyAgentStateOverlay([canonical], snapshot), [canonical])
  assert.deepEqual(applyAgentStateOverlay([], { ...snapshot,
    pending_automation_requests: [{ ...pending, client_id: null }] }), [])
})

test('existing-contact reviews recover once and completed decisions beat stale pending state', () => {
  const pending: NonNullable<ApiAgentState['pending_bootstrap_requests']>[number] = {
    proposal_id: 'bp_pending', turn_id: 'turn-1', client_id: 'review-client', call_id: 'review-call',
    created_at: '2026-09-06T00:00:00Z',
    proposal: {
      proposal_id: 'bp_pending', automation_id: 'auto_test', invocation_id: 'inv-1',
      thread_id: 'thread-1', bud_id: 'bud-1', call_id: 'review-call',
      definition: { event_type: 'contact.added', name: 'Contact note', instruction: 'Write a note',
        sources: { source_ids: [] }, bud_id: 'bud-1', model: 'selected-model', reasoning_effort: 'high',
        target: { mode: 'new_thread' }, data_access: { scopes: ['contacts.read'], history_days: 30 },
        latest_start_seconds: 86400, max_invocations_per_day: 5 },
      kind: 'existing_contacts', revision: 1, grant_version: 1, version: 0, status: 'pending', bootstrap_id: null,
      selection: { automation_id: 'auto_test', expected_version: 0, sources: { source_ids: [] }, search: '', max_contacts: 50, mode: 'batched', exclude_previously_delivered: true },
      member_count: 3, group_size: 25, group_count: 1,
      expires_at: '2026-09-07T00:00:00Z', decided_at: null,
      created_at: '2026-09-06T00:00:00Z', updated_at: '2026-09-06T00:00:00Z',
    },
  }
  const snapshot = state({ pending_bootstrap_requests: [pending] })
  const rows = applyAgentStateOverlay([], snapshot)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].client_id, pending.client_id)
  assert.equal(rows[0].created_at, pending.created_at)
  assert.equal(rows[0].tool_payload?.proposal_id, pending.proposal_id)
  const terminal = buildPendingToolMessageFromToolCall({ turnId: pending.turn_id, callId: pending.call_id,
    clientId: pending.client_id!, name: 'terminal.send', args: { text: 'bud automation' } })
  assert.deepEqual(applyAgentStateOverlay([terminal], snapshot), rows)
  assert.deepEqual(applyAgentStateOverlay(rows, snapshot), rows)
  const runtime = { client_id: 'review-client', call_id: pending.call_id,
    name: 'automations_request_existing_contacts', args: pending.proposal }
  const cleared = state({ active: true, turn_id: 'turn-1', pending_tool: runtime, pending_bootstrap_requests: [] })
  assert.deepEqual(applyAgentStateOverlay(rows, cleared), [])
  assert.equal(applyAgentStateOverlay([], { ...cleared, pending_bootstrap_requests: undefined }).length, 1)
  const canonical = { ...rows[0], content: 'approved', metadata: { turn_id: 'turn-1' } }
  assert.deepEqual(applyAgentStateOverlay([canonical], snapshot), [canonical])
  assert.deepEqual(applyAgentStateOverlay([], { ...snapshot,
    pending_bootstrap_requests: [{ ...pending, client_id: null }] }), [])
})


test('unavailable model failures explain how to recover', () => {
  assert.match(invocationSummary(state({ invocations: [invocation({ status: 'failed', outcome_code: 'invalid_model' })] }))!.label, /Select a supported model/)
})

test('lifecycle replay cannot rewind a newer snapshot even within one millisecond', () => {
  const done = state({invocations: [invocation({status: 'succeeded', attempt: 1})]})
  for (const status of ['pending', 'leased', 'running', 'waiting_for_user']) {
    assert.equal(mergeInvocationEvent(done, invocation({status, attempt: 1})), done)
  }
  const waiting = state({invocations: [invocation({status: 'waiting_for_user', attempt: 1})]})
  const resumed = mergeInvocationEvent(waiting, invocation({status: 'leased', attempt: 2, reserves_thread: true}))
  assert.equal(resumed.invocations?.[0].status, 'leased')
  assert.equal(mergeInvocationEvent(resumed, waiting.invocations![0]), resumed)
})

test('invocation events validate their public identity and preserve reservation priority', () => {
  assert.equal(isInvocationEvent(invocation()), true)
  assert.equal(isInvocationEvent(invocation({ origin: 'agent' })), true)
  // An agent turn read as running, then finished on the stream: the composer's Stop goes away.
  const agentRunning = invocation({ origin: 'agent', status: 'running', attempt: 1, reserves_thread: true })
  const agentDone = invocation({ origin: 'agent', status: 'succeeded', attempt: 1, reserves_thread: false, updated_at: '2026-09-04T00:01:00Z' })
  assert.equal(invocationSummary(state({ invocations: [agentRunning] }))?.canCancel, true)
  assert.equal(invocationSummary(mergeInvocationEvent(state({ invocations: [agentRunning] }), agentDone))?.canCancel, false)
  for (const row of [null, {}, invocation({status: 'unknown'}), {...invocation(), origin: 'robot'}, invocation({attempt: -1}), {...invocation(), reserves_thread: 'yes'}]) {
    assert.equal(isInvocationEvent(row), false)
  }
  const running = invocation({status: 'running', attempt: 1, reserves_thread: true})
  const next = mergeInvocationEvent(state({invocations: [running]}), invocation({invocation_id: 'queued'}))
  assert.equal(invocationSummary(next)?.invocation.invocation_id, running.invocation_id)
  assert.equal(invocationSummary(next)?.queuedBehind, 1)
})

test('review prompt reports what the run recorded and offers the terminal only when one was used', () => {
  const reviewed = (review?: ApiAgentInvocation['review']) => invocationReviewPrompt(invocation({ status: 'needs_review', reserves_thread: true, review }))
  const untouched = reviewed({ action_count: 0, used_terminal: false })
  assert.match(untouched.text, /before it used any tools/)
  assert.doesNotMatch(untouched.text, /[Tt]erminal/)
  assert.equal(untouched.offerTerminal, false)
  const browsing = reviewed({ action_count: 2, used_terminal: false })
  assert.match(browsing.text, /after using 2 tools/)
  assert.doesNotMatch(browsing.text, /[Tt]erminal/)
  assert.equal(browsing.offerTerminal, false)
  const shell = reviewed({ action_count: 1, used_terminal: true })
  assert.match(shell.text, /after using 1 tool,.*Terminal commands may still be running/)
  assert.equal(shell.offerTerminal, true)
  // A row without review facts (an older service, a route that does not load them) stays cautious.
  assert.match(reviewed().text, /an action may have run/)
  assert.equal(reviewed().offerTerminal, false)
})

test('finished runs are a dismissible note; reserving and waiting runs are not', () => {
  const notice = (row: ApiAgentInvocation, dismissed = new Set<string>()) => invocationNotice(invocationSummary(state({ invocations: [row] })), dismissed)
  const expired = invocation({ status: 'expired', origin: 'automation' })
  assert.deepEqual(notice(expired), { label: 'An automated run expired before it could start.', dismissKey: 'inv-1' })
  assert.equal(notice(invocation({ status: 'failed' }))?.dismissKey, 'inv-1')
  assert.equal(notice(expired, dismissInvocationNotice(new Set(), 'inv-1')), null)
  // A newer run that expires is a different note.
  assert.ok(notice(invocation({ status: 'expired', invocation_id: 'inv-2' }), new Set(['inv-1'])))
  for (const status of ['needs_review', 'waiting_for_machine', 'waiting_for_model', 'retry_wait']) {
    assert.equal(notice(invocation({ status }), new Set(['inv-1']))?.dismissKey, null, status)
  }
  for (const status of ['succeeded', 'canceled', 'running', 'pending']) assert.equal(notice(invocation({ status })), null, status)
  assert.equal(invocationNotice(null, new Set()), null)
})
