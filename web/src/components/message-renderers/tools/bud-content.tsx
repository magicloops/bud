import type { MouseEvent } from 'react'
import { useThreadLinks } from '@/features/threads/thread-links-context'
import { budContentHref, budPatchResult } from '@/lib/bud-content'
import type { ToolContentRendererProps } from '../types'

const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null

/**
 * `bud_read`, `bud_apply_patch` and `skill_load`: the Bud reading or changing
 * its own instructions and skills, or loading a skill's instructions. A change shows the Bud's one-line reason, the files
 * it touched, and a link to that change on the Bud's page. A refusal shows the
 * service's reason. The patch itself stays behind "Show payload".
 */
export function BudContentToolContent({ payload }: ToolContentRendererProps) {
  const links = useThreadLinks()
  const pending = payload.ok === undefined
  if (payload.tool === 'bud_apply_patch') {
    const args = payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args as Record<string, unknown> : {}
    const reason = text(args.summary)
    const result = budPatchResult(payload)
    if (!result) {
      return (
        <div className="space-y-1">
          <p>{pending ? 'Changing its own instructions' : 'Did not change its own instructions'}{reason ? `: ${reason}` : ''}</p>
          {!pending && text(payload.message) && <p className="text-muted-foreground">{text(payload.message)}</p>}
        </div>
      )
    }
    const budId = links.budId ?? null
    const open = links.openBudContent
    const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
      if (!open || !budId) return
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      open(budId, result.commit)
    }
    return (
      <div className="space-y-1">
        <p>Changed its own instructions{result.summary ? `: ${result.summary}` : ''}</p>
        {result.paths.length > 0 && <p className="break-all font-mono text-muted-foreground">{result.paths.join(', ')}</p>}
        {budId && (
          <a href={budContentHref(budId, result.commit)} onClick={handleClick}
            className="inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
            View this change
          </a>
        )}
      </div>
    )
  }
  if (payload.tool === 'skill_load') {
    const args = payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args as Record<string, unknown> : {}
    const name = text(payload.name) ?? text(args.name) ?? 'a skill'
    if (payload.ok === false) return <p>Could not load the {name} skill{text(payload.message) ? `: ${text(payload.message)}` : ''}</p>
    return (
      <div className="space-y-1">
        <p>{pending ? `Loading the ${name} skill` : `Loaded the ${name} skill`}{payload.source === 'built_in' ? ' (built in)' : ''}</p>
        {text(payload.description) && <p className="text-muted-foreground">{text(payload.description)}</p>}
      </div>
    )
  }
  const path = text(payload.path) ?? (payload.args && typeof payload.args === 'object' ? text((payload.args as Record<string, unknown>).path) : null)
  if (payload.ok === false) {
    return <p>Could not read {path ?? 'its own files'}{text(payload.message) ? `: ${text(payload.message)}` : ''}</p>
  }
  const count = Array.isArray(payload.files) ? payload.files.length : null
  return (
    <p>
      {pending ? `Reading ${path ?? 'its own files'}`
        : path && typeof payload.content === 'string' ? `Read ${path}`
        : count !== null ? `Listed its own files (${count})` : 'Read its own files'}
    </p>
  )
}
