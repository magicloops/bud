import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ThreadLink } from '@/components/workbench/thread-link'
import { startedThreadStateLabel, summarizeStartedThreads } from '@/features/threads/started-threads'
import type { ApiStartedThread } from '@/lib/api-types'

type StartedThreadsProps = {
  threads: ApiStartedThread[]
  /** In-app navigation for a plain click on a row. */
  onOpenThread?: (budId: string, threadId: string) => void
}

/**
 * The threads this thread's agent started: a collapsed line above the
 * transcript with a count per state, opening to one row per thread. Renders
 * nothing when there are none. Each row links to its thread on its own Bud.
 */
export function StartedThreads({ threads, onOpenThread }: StartedThreadsProps) {
  const [open, setOpen] = useState(false)
  if (threads.length === 0) return null
  const waiting = threads.some((thread) => thread.state === 'waiting_for_you')
  return (
    <section className="border-b text-xs text-muted-foreground" aria-label="Threads this thread started">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 px-4 py-2 text-left hover:text-foreground"
      >
        <ChevronRight aria-hidden className={cn('h-3 w-3 shrink-0', open && 'rotate-90')} />
        <span className="shrink-0">Started {threads.length} {threads.length === 1 ? 'thread' : 'threads'}</span>
        <span className={cn('min-w-0 flex-1 truncate text-right', waiting && 'font-semibold text-foreground')}>
          {summarizeStartedThreads(threads)}
        </span>
      </button>
      {open && (
        <ul className="max-h-48 overflow-y-auto pb-1.5">
          {threads.map((thread) => {
            const needsYou = thread.state === 'waiting_for_you'
            return (
              <li key={thread.thread_id}>
                <ThreadLink
                  budId={thread.bud_id}
                  threadId={thread.thread_id}
                  onOpenThread={onOpenThread}
                  className="flex min-w-0 items-baseline gap-2 py-1 pl-9 pr-4 hover:bg-secondary/40 hover:text-foreground"
                >
                  <span className={cn('min-w-0 flex-1 truncate', needsYou && 'text-foreground')}>
                    {thread.title?.trim() || 'Untitled thread'}
                  </span>
                  {thread.started_count > 0 && (
                    <span className="shrink-0">started {thread.started_count}</span>
                  )}
                  <span
                    data-state={thread.state}
                    className={cn(
                      'shrink-0',
                      needsYou && 'rounded-full border border-black bg-[var(--bud-accent-soft)] px-2 font-semibold text-black',
                      thread.state === 'failed' && 'text-destructive',
                    )}
                  >
                    {startedThreadStateLabel(thread.state)}
                  </span>
                </ThreadLink>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
