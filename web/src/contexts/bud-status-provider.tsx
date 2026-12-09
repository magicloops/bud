import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { BudStatusContext, type BudStatus } from '@/contexts/bud-status-context'
import { budStatusesFromMachines, type BudMachines } from '@/lib/bud-machine'

export function BudStatusProvider({ children }: { children: ReactNode }) {
  // Presence is a machine fact; consumers read it per Bud, through the Bud's default machine.
  const [machineStatuses, setMachineStatuses] = useState<Record<string, BudStatus>>({})
  const [buds, setBuds] = useState<readonly BudMachines[]>([])

  const updateMachineStatus = useCallback((machineId: string, status: BudStatus) => {
    setMachineStatuses((prev) => {
      if (prev[machineId] === status) return prev
      return { ...prev, [machineId]: status }
    })
  }, [])

  const statuses = useMemo(() => budStatusesFromMachines(buds, machineStatuses), [buds, machineStatuses])

  return (
    <BudStatusContext.Provider value={{ statuses, machineStatuses, updateMachineStatus, setBuds }}>
      {children}
    </BudStatusContext.Provider>
  )
}
