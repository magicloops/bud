import assert from 'node:assert/strict'
import test from 'node:test'
import { agentMessageAttribution } from './agent-message-attribution.ts'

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
