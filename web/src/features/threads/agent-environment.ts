import type { ApiAgentEnvironment } from '../../lib/api-types.ts'
import { defaultMachine, machineStatus, type BudMachines, type MachineStatus } from '../../lib/bud-machine.ts'

/** Terminal evidence can update a known grant, never add a grant or change the default. */
export function applyTerminalMachinePresence(
  current: ApiAgentEnvironment | null,
  args: { budId: string; defaultMachineId: string | null; terminalMachineId: string; online: boolean },
): ApiAgentEnvironment | null {
  if (current && current.bud_id !== args.budId) return current
  const machineId = current ? current.machine_id : args.defaultMachineId
  if (!machineId) return current
  const isDefault = machineId === args.terminalMachineId
  if (!isDefault && !current?.machines.some(m => m.machine_id === args.terminalMachineId)) return current
  const status: 'online' | 'offline' = args.online ? 'online' : 'offline'
  const machines = (current?.machines ?? []).map(machine => machine.machine_id === args.terminalMachineId
    ? { ...machine, status } : machine)
  const online = isDefault ? args.online : current?.machine_status === 'online'
  return {
    mode: online ? 'normal' : 'machine_offline',
    bud_id: args.budId,
    machine_id: machineId,
    machine_status: online ? 'online' : 'offline',
    reason: online ? null : 'machine_disconnected',
    last_seen_at: current?.last_seen_at ?? null,
    machines,
    tools: {
      terminal: online || machines.some(m => m.status === 'online') ? 'available' : 'unavailable',
      web_view: online ? 'available' : 'unavailable',
      ask_user_questions: 'available',
    },
  }
}

export type RecoveryState = Pick<ApiAgentEnvironment, 'mode' | 'machines' | 'last_seen_at'>

/** A new conversation has no thread state yet. Use only the active Bud's grants. */
export function newChatRecoveryState(bud: BudMachines, live: Record<string, MachineStatus>): RecoveryState {
  const primary = defaultMachine(bud)
  if (!primary) return { mode: 'no_machine', machines: [], last_seen_at: null }
  return {
    mode: machineStatus(primary, live) === 'online' ? 'normal' : 'machine_offline',
    last_seen_at: primary.last_seen_at,
    machines: bud.machines.map(({ machine_id, name, os, status, is_default, last_seen_at }) => ({
      machine_id, name, os, status: machineStatus({ machine_id, status }, live), is_default, last_seen_at,
    })),
  }
}

export function machineRecovery(environment: RecoveryState | null): string | null {
  if (!environment) return null
  if (environment.mode === 'no_machine') return 'Grant or connect a machine to run commands and open local apps.'
  if (environment.mode === 'machine_offline') {
    const machine = environment.machines.find(m => m.is_default)
    const label = machine ? `${machine.name} (${machine.os})` : 'The default machine'
    const other = environment.machines.find(m => !m.is_default && m.status === 'online')
    const seen = environment.last_seen_at && Date.parse(environment.last_seen_at)
    const time = seen ? ` Last seen ${new Date(seen).toLocaleString()}.` : ''
    const alternate = other ? ` Terminal work can continue on ${other.name}. Local previews and browser sessions need the default machine.` : ''
    return `${label} is offline.${time} Run bud status there, then bud start if stopped.${alternate}`
  }
  const missing = environment.machines.find(m => m.status === 'online' && m.cli_available === false)
  return missing ? `${missing.name} is online. Update the Bud CLI, restart the daemon and try a fresh terminal. Existing shells can stay open.` : null
}
