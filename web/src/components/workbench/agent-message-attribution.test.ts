import assert from 'node:assert/strict'
import test from 'node:test'
import { agentMessageAttribution, threadWaitDelivery, threadWaitDeliverySummary } from './agent-message-attribution.ts'

test('only a system row the service marked as agent-sent is attributed to a Bud', () => {
  assert.equal(agentMessageAttribution({ role: 'user', display_role: 'Research', metadata: { origin: 'agent', source_bud_name: 'Research' } }), null)
  assert.equal(agentMessageAttribution({ role: 'system', display_role: 'Automation', metadata: { origin: 'automation' } }), null)
  assert.equal(agentMessageAttribution({ role: 'system', display_role: 'Research' }), null)
})

test('the sending Bud, its id and its thread come from metadata', () => {
  assert.deepEqual(agentMessageAttribution({ role: 'system', display_role: 'Research (old name)', metadata: {
    origin: 'agent', source_bud_name: 'Research', source_bud_id: 'bud_research', source_thread_id: 't_source', source_invocation_id: 'inv',
  } }), { name: 'Research', budId: 'bud_research', threadId: 't_source' })
})

test('the name falls back to the display role, then to a neutral one; missing ids are null', () => {
  assert.deepEqual(agentMessageAttribution({ role: 'system', display_role: 'Research', metadata: { origin: 'agent', source_bud_name: '  ' } }),
    { name: 'Research', budId: null, threadId: null })
  assert.deepEqual(agentMessageAttribution({ role: 'system', display_role: '', metadata: { origin: 'agent', source_thread_id: 7 } }),
    { name: 'Another Bud', budId: null, threadId: null })
})

test('a thread_wait delivery is recognized from service metadata, with each thread and how it ended', () => {
  const metadata = { origin: 'agent', kind: 'thread_wait_delivery', until: 'all', source_bud_name: 'Research', threads: [
    { thread_id: 't_one', bud_id: 'bud_r', title: 'Survey A', status: 'succeeded', reason: null },
    { thread_id: 't_two', bud_id: 'bud_r', title: null, status: 'failed', reason: 'execution_failed' },
    { bud_id: 'bud_r', status: 'succeeded' },
  ] }
  const delivery = threadWaitDelivery({ role: 'system', metadata })
  assert.deepEqual(delivery, { until: 'all', threads: [
    { threadId: 't_one', budId: 'bud_r', title: 'Survey A', status: 'succeeded', reason: null },
    { threadId: 't_two', budId: 'bud_r', title: null, status: 'failed', reason: 'execution_failed' },
  ] })
  assert.equal(threadWaitDeliverySummary(delivery!), '2 threads finished')
  const first = threadWaitDelivery({ role: 'system', metadata: { ...metadata, until: 'first', threads: [
    { thread_id: 't_one', status: 'succeeded' }, { thread_id: 't_two', status: 'running' }, { thread_id: 't_three', status: 'running' }] } })
  assert.equal(first?.until, 'first')
  assert.equal(threadWaitDeliverySummary(first!), '1 of 3 threads finished')
  assert.equal(threadWaitDeliverySummary({ threads: [{ threadId: 't', budId: null, title: null, status: 'canceled', reason: null }] }), '1 thread finished')
  // Only the service's own marker on an agent-origin system row counts.
  assert.equal(threadWaitDelivery({ role: 'system', metadata: { origin: 'agent', source_bud_name: 'Research' } }), null)
  assert.equal(threadWaitDelivery({ role: 'user', metadata }), null)
  assert.equal(threadWaitDelivery({ role: 'system', metadata: { ...metadata, origin: 'automation' } }), null)
})
