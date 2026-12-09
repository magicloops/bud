/**
 * A Bud is the agent; device facts (status, OS, capabilities, last seen)
 * belong to the machines it has been granted. The UI shows the facts of the
 * Bud's default machine, and treats a Bud with none as unavailable.
 */
import type { ApiBud, ApiBudMachine } from './api-types.ts'

export type MachineStatus = 'online' | 'offline'

/** What presence needs to know about a Bud: which machine is its default. */
export type BudMachines = Pick<ApiBud, 'bud_id' | 'default_machine_id' | 'machines'>

/** The machine the Bud's tools use when a call names none; null when it has none. */
export function defaultMachine(bud: Pick<ApiBud, 'default_machine_id' | 'machines'>): ApiBudMachine | null {
  if (!bud.default_machine_id) return null
  return bud.machines.find((machine) => machine.machine_id === bud.default_machine_id) ?? null
}

/** A Bud is online when its default machine is; a Bud with no machine is offline. */
export function budStatus(bud: Pick<ApiBud, 'default_machine_id' | 'machines'>): MachineStatus {
  return defaultMachine(bud)?.status === 'online' ? 'online' : 'offline'
}

/** A machine's status: live presence when it has been seen, else the loaded row's. */
export function machineStatus(
  machine: Pick<ApiBudMachine, 'machine_id' | 'status'>,
  live: Readonly<Record<string, MachineStatus>>,
): MachineStatus {
  return (live[machine.machine_id] ?? machine.status) === 'online' ? 'online' : 'offline'
}

/**
 * Status per Bud id, from live machine presence: each Bud takes the live
 * status of its default machine. Buds whose default machine has no live
 * status (or that have no machine) are left out, so callers fall back to the
 * loaded row.
 */
export function budStatusesFromMachines(
  buds: readonly BudMachines[],
  machineStatuses: Readonly<Record<string, MachineStatus>>,
): Record<string, MachineStatus> {
  const statuses: Record<string, MachineStatus> = {}
  for (const bud of buds) {
    const status = bud.default_machine_id ? machineStatuses[bud.default_machine_id] : undefined
    if (status) statuses[bud.bud_id] = status
  }
  return statuses
}
