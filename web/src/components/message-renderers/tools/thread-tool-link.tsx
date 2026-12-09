import { ThreadLink } from '@/components/workbench/thread-link'
import { threadToolTargets } from '@/features/threads/started-threads'

const LINK_CLASSES = 'inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground'

/**
 * "Open thread" under a settled `thread_start` / `thread_send` / `thread_wait`
 * / `thread_stop` result that names another thread; one link per thread for a
 * wait on several. Nothing for any other tool row. The row's own rendering is
 * left as it is.
 */
export function ThreadToolLink({ payload }: { payload: Record<string, unknown> | null | undefined }) {
  const targets = threadToolTargets(payload)
  if (!targets.length) return null
  if (targets.length === 1) {
    return <ThreadLink budId={targets[0].budId} threadId={targets[0].threadId} className={LINK_CLASSES}>Open thread</ThreadLink>
  }
  return (
    <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
      {targets.map((target, index) => (
        <ThreadLink key={target.threadId} budId={target.budId} threadId={target.threadId} className={LINK_CLASSES}>
          {target.title ?? `Thread ${index + 1}`}
        </ThreadLink>
      ))}
    </span>
  )
}
