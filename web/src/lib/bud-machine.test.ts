import assert from 'node:assert/strict'
import test from 'node:test'
import type { ApiBud, ApiBudMachine } from './api-types.ts'
import { budStatus, budStatusesFromMachines, defaultMachine, machineStatus } from './bud-machine.ts'

const machine = (machine_id: string, status: string, is_default: boolean): ApiBudMachine => ({
  machine_id, name: machine_id, os: 'macos', arch: 'arm64', version: '1.0.0', tags: [], capabilities: {},
  status, last_seen_at: null, created_at: '2026-01-01T00:00:00.000Z', is_default,
})

const bud = (bud_id: string, machines: ApiBudMachine[]): ApiBud => ({
  bud_id, name: bud_id, accent_color: 'oklch(0.70 0.25 330)', default_model: null, default_reasoning_effort: null, created_at: '2026-01-01T00:00:00.000Z',
  default_machine_id: machines.find((entry) => entry.is_default)?.machine_id ?? null, machines,
})

test('device facts come from the default machine', () => {
  const two = bud('bud_1', [machine('m_1', 'offline', true), machine('m_2', 'online', false)])
  assert.equal(defaultMachine(two)?.machine_id, 'm_1')
  assert.equal(budStatus(two), 'offline')
  assert.equal(budStatus(bud('bud_2', [machine('m_2', 'online', true)])), 'online')
})

test('a Bud with no machine has no default machine and is offline', () => {
  const none = bud('bud_1', [])
  assert.equal(defaultMachine(none), null)
  assert.equal(budStatus(none), 'offline')
  // Granted machines without a default do not stand in for one.
  assert.equal(defaultMachine(bud('bud_2', [machine('m_1', 'online', false)])), null)
})

test('machine presence reaches every Bud whose default machine it is', () => {
  const buds = [
    bud('bud_1', [machine('m_1', 'offline', true)]),
    bud('bud_2', [machine('m_1', 'offline', true), machine('m_2', 'offline', false)]),
    bud('bud_3', [machine('m_2', 'offline', true), machine('m_1', 'offline', false)]),
    bud('bud_4', []),
  ]
  assert.deepEqual(budStatusesFromMachines(buds, { m_1: 'online' }), { bud_1: 'online', bud_2: 'online' })
  assert.deepEqual(budStatusesFromMachines(buds, { m_1: 'online', m_2: 'offline' }),
    { bud_1: 'online', bud_2: 'online', bud_3: 'offline' })
  assert.deepEqual(budStatusesFromMachines(buds, {}), {})
})

test('a machine shows live presence once seen, else its loaded status', () => {
  const row = machine('m_1', 'offline', true)
  assert.equal(machineStatus(row, {}), 'offline')
  assert.equal(machineStatus(row, { m_1: 'online' }), 'online')
  assert.equal(machineStatus(machine('m_2', 'online', false), { m_2: 'offline' }), 'offline')
  assert.equal(machineStatus(machine('m_3', 'online', false), { m_1: 'offline' }), 'online')
})
