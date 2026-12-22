import assert from 'node:assert/strict'
import test from 'node:test'
import type { ApiAgentEnvironment } from '../../lib/api-types.ts'
import { applyTerminalMachinePresence, machineRecovery, newChatRecoveryState } from './agent-environment.ts'

const environment = (patch: Partial<ApiAgentEnvironment> = {}): ApiAgentEnvironment => ({
  mode: 'normal', bud_id: 'bud_1', machine_id: 'm_1', machine_status: 'online', reason: null, last_seen_at: null,
  machines: [
    { machine_id: 'm_1', name: 'laptop', os: 'macos', status: 'online', is_default: true, last_seen_at: null },
    { machine_id: 'm_2', name: 'server', os: 'linux', status: 'online', is_default: false, last_seen_at: null },
  ],
  tools: { terminal: 'available', web_view: 'available', ask_user_questions: 'available' },
  ...patch,
})

test('a terminal on the default machine going offline preserves a secondary terminal', () => {
  const next = applyTerminalMachinePresence(environment(), { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_1', online: false })
  assert.equal(next?.mode, 'machine_offline')
  assert.equal(next?.machine_status, 'offline')
  assert.equal(next?.reason, 'machine_disconnected')
  assert.deepEqual(next?.tools, { terminal: 'available', web_view: 'unavailable', ask_user_questions: 'available' })
  assert.deepEqual(next?.machines.map((machine) => machine.status), ['offline', 'online'])

  assert.match(machineRecovery(next)!, /laptop.*bud status.*server/)
  const bothDown = applyTerminalMachinePresence(next, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_2', online: false })
  assert.equal(bothDown?.tools.terminal, 'unavailable')
  assert.doesNotMatch(machineRecovery(bothDown)!, /server/)
  const back = applyTerminalMachinePresence(next, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_1', online: true })
  assert.deepEqual(back, environment())
})

test('a terminal on another machine cannot change the default or grant access', () => {
  const current = environment()
  const other = applyTerminalMachinePresence(current, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_2', online: false })
  assert.equal(other?.mode, 'normal')
  assert.equal(other?.machines[1].status, 'offline')
  assert.equal(applyTerminalMachinePresence(current, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_3', online: true }), current)
  assert.equal(applyTerminalMachinePresence(current, { budId: 'other', defaultMachineId: 'm_1', terminalMachineId: 'm_1', online: false }), current)
  const none = environment({ mode: 'no_machine', machine_id: null, machine_status: 'none', reason: 'no_machine', machines: [] })
  assert.match(machineRecovery(none)!, /Grant or connect/)
  current.machines[0].cli_available = false
  assert.match(machineRecovery(current)!, /online.*Update.*fresh terminal/)
  assert.equal(applyTerminalMachinePresence(none, { budId: 'bud_1', defaultMachineId: null, terminalMachineId: 'm_2', online: true }), none)
})

test('with no environment yet, the default machine of the Bud is used', () => {
  const next = applyTerminalMachinePresence(null, { budId: 'bud_1', defaultMachineId: 'm_1', terminalMachineId: 'm_1', online: true })
  assert.equal(next?.mode, 'normal')
  assert.equal(next?.machine_id, 'm_1')
  assert.equal(applyTerminalMachinePresence(null, { budId: 'bud_1', defaultMachineId: null, terminalMachineId: 'm_1', online: true }), null)
})

test('new chat only reports granted machines and follows live default status', () => {
  const machines = environment().machines.map(machine => ({
    ...machine, arch: 'arm64', version: null, tags: [], capabilities: {}, created_at: '2026-12-01T00:00:00Z',
  }))
  const bud = { bud_id: 'bud_1', default_machine_id: 'm_1', machines }
  assert.match(machineRecovery(newChatRecoveryState(bud, { m_1: 'offline' }))!, /laptop.*server/)
  assert.equal(machineRecovery(newChatRecoveryState(bud, { m_1: 'online' })), null)
  const empty = { ...bud, default_machine_id: null, machines: [] }
  assert.match(machineRecovery(newChatRecoveryState(empty, { m_2: 'online' }))!, /Grant or connect/)
})
