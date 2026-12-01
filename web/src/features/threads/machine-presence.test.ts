import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMachinePresence } from './machine-presence.ts'

test('machine_presence payloads parse to a machine id and a status', () => {
  assert.deepEqual(parseMachinePresence('{"machine_id":"m_1","status":"online"}'), { machine_id: 'm_1', status: 'online' })
  assert.deepEqual(parseMachinePresence('{"machine_id":"m_1","status":"offline","extra":1}'), { machine_id: 'm_1', status: 'offline' })
})

test('anything else is ignored rather than recorded as a status', () => {
  for (const data of ['', '{}', 'null', '[]', '{"machine_id":"m_1"}', '{"machine_id":"","status":"online"}',
    '{"machine_id":"m_1","status":"busy"}', '{"bud_id":"bud_1","status":"online"}']) {
    assert.equal(parseMachinePresence(data), null, data)
  }
})
