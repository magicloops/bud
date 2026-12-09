import { useShowTerminalTags } from '@/features/threads/terminal-tag-context'
import { toolTerminalTarget } from '@/features/threads/thread-terminals'

const UNSCOPED_TOOLS = new Set(['terminal.open', 'terminal.close', 'terminal.list'])

/**
 * Which terminal a terminal tool row belongs to (`t2`): the handle the call
 * ran in, or the one a pending call asked for. Renders nothing while the
 * thread has only ever shown one terminal.
 */
export function TerminalHandleTag({ payload }: { payload: Record<string, unknown> | null | undefined }) {
  const show = useShowTerminalTags()
  // Only the tools that act in one terminal; open/close/list name theirs in the summary.
  const tool = typeof payload?.tool === 'string' ? payload.tool : ''
  const scoped = tool.startsWith('terminal.') && !UNSCOPED_TOOLS.has(tool)
  const handle = show && scoped ? toolTerminalTarget(payload).handle : null
  if (!handle) return null
  return (
    <span
      className="shrink-0 rounded-full border border-border bg-background/80 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
      title={`Terminal ${handle}`}
      data-terminal-handle={handle}
    >
      {handle}
    </span>
  )
}
