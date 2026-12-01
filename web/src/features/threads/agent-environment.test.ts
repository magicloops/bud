import assert from 'node:assert/strict'
import test from 'node:test'
import type { ApiAgentEnvironment } from '../../lib/api-types.ts'
import { applyTerminalMachinePresence } from './agent-environment.ts'

const environment = (patch: Partial<ApiAgentEnvironment> = {}): ApiAgentEnvironment => ({
  mode: 'normal', bud_id: 'bud_1', machine_id: 'm_1', machine_status: 'online', reason: null, last_seen_at: null,
  machines: [
    { machine_id: 'm_1', name: 'laptop', os: 'macos', status: 'online', is_default: true, last_seen_at: null },
    { machine_id: 'm_2', name: 'server', os: 'linux', status: 'online', is_default: false, last_seen_at: null },
  ],
  tools: { terminal: 'available', web_view: 'available', ask_user_questions: 'available' },
  ...patch,
})

test('a terminal on the default machine going offline makes machine tools unavailable', () => {
  const next = applyTerminalMachinePresence(environment(), { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_1', online: false })
  assert.equal(next?.mode, 'machine_offline')
  assert.equal(next?.machine_status, 'offline')
  assert.equal(next?.reason, 'machine_disconnected')
  assert.deepEqual(next?.tools, { terminal: 'unavailable', web_view: 'unavailable', ask_user_questions: 'available' })
  assert.deepEqual(next?.machines.map((machine) => machine.status), ['offline', 'online'])

  const back = applyTerminalMachinePresence(next, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_1', online: true })
  assert.deepEqual(back, environment())
})

test('a terminal on another machine does not change the environment', () => {
  const current = environment()
  assert.equal(applyTerminalMachinePresence(current, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_2', online: false }), current)
  const none = environment({ mode: 'no_machine', machine_id: null, machine_status: 'none', reason: 'no_machine', machines: [] })
  assert.equal(applyTerminalMachinePresence(none, { budId: 'bud_1', defaultMachineId: null, terminalMachineId: 'm_2', online: true }), none)
})

test('with no environment yet, the default machine of the Bud is used', () => {
  const next = applyTerminalMachinePresence(null, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_1', online: true })
  assert.equal(next?.mode, 'normal')
  assert.equal(next?.machine_id, 'm_1')
  assert.equal(applyTerminalMachinePresence(null, { budId: 'bud_1', defaultMachineId: null, terminalMachineId: 'm_1', online: true }), null)
})
