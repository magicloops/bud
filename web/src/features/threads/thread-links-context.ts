import { createContext, useContext } from 'react'

/**
 * What transcript rows need to link to other threads and to colour another
 * Bud's name. All optional: without a provider, links are plain anchors and
 * names carry no colour.
 */
export type ThreadLinks = {
  /** In-app navigation for a plain click. `budId` is null when the row does not know the thread's Bud. */
  openThread?: (budId: string | null, threadId: string) => void
  /** The Bud of a thread this page already knows about (one this thread started), else null. */
  budIdForThread?: (threadId: string) => string | null
  /** A loaded Bud's accent colour, else null. */
  budAccentColor?: (budId: string) => string | null
  /** The Bud of the thread these rows belong to; a row about the Bud's own files links to its page. */
  budId?: string
  /** In-app navigation to a Bud's instructions and skills page, at one change when `commit` is given. */
  openBudContent?: (budId: string, commit: string | null) => void
}

const NO_LINKS: ThreadLinks = {}

export const ThreadLinksContext = createContext<ThreadLinks>(NO_LINKS)

export const useThreadLinks = (): ThreadLinks => useContext(ThreadLinksContext)
