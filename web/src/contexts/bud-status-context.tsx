import { createContext, useContext } from 'react'
import type { BudMachines, MachineStatus } from '@/lib/bud-machine'

export type BudStatus = MachineStatus

export type BudStatusContextValue = {
  /** Live status per Bud id: that of the Bud's default machine. Absent until presence is seen. */
  statuses: Record<string, BudStatus>
  /** Live status per machine id. Absent until presence is seen; fall back to the loaded row. */
  machineStatuses: Record<string, BudStatus>
  /** Record live presence for a machine; it reaches every Bud whose default machine it is. */
  updateMachineStatus: (machineId: string, status: BudStatus) => void
  /** The loaded Buds, so machine presence can be mapped to them. */
  setBuds: (buds: readonly BudMachines[]) => void
}

export const BudStatusContext = createContext<BudStatusContextValue | null>(null)

export function useBudStatus() {
  const context = useContext(BudStatusContext)
  if (!context) {
    throw new Error('useBudStatus must be used within a BudStatusProvider')
  }
  return context
}
