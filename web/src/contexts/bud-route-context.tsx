import { createContext, useContext } from 'react'
import type { ThreadSummary } from '@/components/workbench/thread-panel'
import type { ApiThread } from '@/lib/api-types'

export type BudRouteContextValue = {
  /** Active Bud's name; null before resolution. */
  budLabel: string | null
  /** Active Bud's default machine, where its device features run; null when it has none. */
  defaultMachineId: string | null
  /** Opens the add-machine flow with the active Bud preselected. */
  openAddMachine: () => void
  threads: ThreadSummary[]
  upsertThreadSummary: (thread: ApiThread | ThreadSummary) => void
  patchThreadSummary: (threadId: string, patch: Partial<ThreadSummary>) => void
  removeThreadSummary: (threadId: string) => void
}

export const BudRouteContext = createContext<BudRouteContextValue | null>(null)

export function useBudRouteContext(): BudRouteContextValue {
  const context = useContext(BudRouteContext)
  if (!context) {
    throw new Error('useBudRouteContext must be used within /$budId')
  }
  return context
}
