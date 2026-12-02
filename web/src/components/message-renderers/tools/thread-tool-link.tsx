import { ThreadLink } from '@/components/workbench/thread-link'
import { threadToolTarget } from '@/features/threads/started-threads'

/**
 * "Open thread" under a settled `thread_start` / `thread_send` / `thread_wait`
 * result that names another thread. Nothing for any other tool row. The row's
 * own rendering is left as it is.
 */
export function ThreadToolLink({ payload }: { payload: Record<string, unknown> | null | undefined }) {
  const target = threadToolTarget(payload)
  if (!target) return null
  return (
    <ThreadLink budId={target.budId} threadId={target.threadId}
      className="inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
      Open thread
    </ThreadLink>
  )
}
