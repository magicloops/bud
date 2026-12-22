import { createContext, useContext } from 'react'
import type { ThreadSummary } from '@/components/workbench/thread-panel'
import type { ApiBud, ApiThread } from '@/lib/api-types'

export type BudRouteContextValue = {
  /** Active Bud's name; null before resolution. */
  budLabel: string | null
  /** Active Bud's default machine, where its device features run; null when it has none. */
  defaultMachineId: string | null
  /** The loaded Buds, each with an accent colour: the listed ones, plus the active Bud when it is unlisted. */
  buds: ApiBud[]
  /** Opens the add-machine flow with the active Bud preselected. */
  openAddMachine: () => void
  openMachineSettings: () => void
  machineRevision: number
  refreshMachines: () => void
  threads: ThreadSummary[]
  /** Merges a row into the thread list; a row with `listed: false` is removed instead. */
  upsertThreadSummary: (thread: ApiThread | ThreadSummary) => void
  patchThreadSummary: (threadId: string, patch: Partial<ThreadSummary>) => void
  removeThreadSummary: (threadId: string) => void
  /** Forks a thread of the active Bud and opens the fork; a failure shows in the route's status banner. */
  forkThread: (threadId: string) => void
  /** The thread whose fork is in flight; only one runs at a time. */
  forkingThreadId: string | null
}

export const BudRouteContext = createContext<BudRouteContextValue | null>(null)

export function useBudRouteContext(): BudRouteContextValue {
  const context = useContext(BudRouteContext)
  if (!context) {
    throw new Error('useBudRouteContext must be used within /$budId')
  }
  return context
}
