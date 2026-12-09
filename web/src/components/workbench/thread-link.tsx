import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import { useThreadLinks } from '@/features/threads/thread-links-context'

type ThreadLinkProps = {
  /** The thread's Bud; null when the caller does not know it. */
  budId: string | null
  threadId: string
  /** In-app navigation for a plain click; defaults to the surrounding `ThreadLinksContext`. */
  onOpenThread?: (budId: string, threadId: string) => void
  className?: string
  style?: CSSProperties
  children: ReactNode
}

/**
 * A link to another thread. With a Bud it is a plain anchor to
 * `/<bud_id>/<thread_id>` (so it needs no router): a plain click navigates in
 * the app and modified clicks keep their browser meaning. Without a Bud it is
 * a button that asks the page to find the thread, and nothing when no page can.
 */
export function ThreadLink({ budId, threadId, onOpenThread, className, style, children }: ThreadLinkProps) {
  const links = useThreadLinks()
  const resolvedBudId = budId ?? links.budIdForThread?.(threadId) ?? null
  if (!resolvedBudId) {
    const open = links.openThread
    if (!open) return null
    return <button type="button" className={className} style={style} onClick={() => open(null, threadId)}>{children}</button>
  }
  const open = onOpenThread ?? links.openThread
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!open) return
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    open(resolvedBudId, threadId)
  }
  return (
    <a
      href={`/${encodeURIComponent(resolvedBudId)}/${encodeURIComponent(threadId)}`}
      onClick={handleClick}
      className={className}
      style={style}
    >
      {children}
    </a>
  )
}
