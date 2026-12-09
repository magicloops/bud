import { CornerDownRight, GitFork } from 'lucide-react'
import { ThreadLink } from '@/components/workbench/thread-link'
import { TRANSCRIPT_COLUMN_CLASSES } from '@/components/workbench/transcript-layout'
import type { ThreadSource } from '@/features/threads/use-fork-source'

/** Shown under the marker while the fork has no messages of its own. */
export const FORK_EMPTY_NOTE = 'This thread continues from that conversation. It starts with a new terminal.'

const MARKERS = {
  fork: { lead: 'Forked from', Icon: GitFork },
  started: { lead: 'Started by', Icon: CornerDownRight },
} as const

type ThreadSourceMarkerProps = {
  /** `fork`: the thread this one was forked from. `started`: the thread whose agent started this one. */
  kind: keyof typeof MARKERS
  source: ThreadSource
  /** In-app navigation for a plain click; without it the link is an ordinary one. */
  onOpenThread?: (budId: string, threadId: string) => void
}

/** A quiet line at the top of a transcript, naming the thread this one came from. */
export function ThreadSourceMarker({ kind, source, onOpenThread }: ThreadSourceMarkerProps) {
  const { lead, Icon } = MARKERS[kind]
  return (
    <div className={TRANSCRIPT_COLUMN_CLASSES}>
      <p className="flex items-center gap-1.5 px-4 py-2 text-xs text-muted-foreground">
        <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {lead}{' '}
          {source.state === 'found' ? (
            <ThreadLink
              budId={source.bud_id}
              threadId={source.thread_id}
              onOpenThread={onOpenThread}
              className="underline underline-offset-2 hover:text-foreground"
            >
              {source.title?.trim() || 'an untitled thread'}
            </ThreadLink>
          ) : source.state === 'deleted' ? 'a deleted thread' : 'another thread'}
        </span>
      </p>
    </div>
  )
}

type MarkerProps = Omit<ThreadSourceMarkerProps, 'kind'>

/** "Forked from <title>". */
export const ForkMarker = (props: MarkerProps) => <ThreadSourceMarker kind="fork" {...props} />

/** "Started by <title>": the thread whose agent started this one. */
export const StartedByMarker = (props: MarkerProps) => <ThreadSourceMarker kind="started" {...props} />
