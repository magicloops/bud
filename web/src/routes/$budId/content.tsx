import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { BudContentScreen } from '@/components/bud-content-screen'
import { useBudRouteContext } from '@/contexts/bud-route-context'

const VERSION_ID = /^[0-9a-f]{40}$/

export const Route = createFileRoute('/$budId/content')({
  // `?commit=<id>` opens the history at one change (the link on a `bud_apply_patch` tool row).
  validateSearch: (search: Record<string, unknown>): { commit?: string; path?: string } => ({
    path: typeof search.path === 'string' && /^(BUD\.md|skills\/[^/]+\/.+)$/.test(search.path) ? search.path : undefined,
    commit: typeof search.commit === 'string' && VERSION_ID.test(search.commit) ? search.commit : undefined,
  }),
  component: BudContentRoute,
})

/** The active Bud's own instructions, skills and their history. The Bud layout has already resolved the Bud for the viewer. */
function BudContentRoute() {
  const { budId } = Route.useParams()
  const { commit, path } = Route.useSearch()
  const navigate = useNavigate()
  const { budLabel } = useBudRouteContext()
  return (
    <BudContentScreen
      key={JSON.stringify([budId, path, commit])}
      initialPath={path}
      budId={budId}
      budName={budLabel ?? 'This Bud'}
      initialCommit={commit ?? null}
      navigation={(
        <nav aria-label="Bud navigation" className="flex flex-wrap gap-2">
          <Link to="/$budId" params={{ budId }} className="settings-action">← Threads</Link>
        </nav>
      )}
      onOpenThread={(threadBudId, threadId) => void navigate({ to: '/$budId/$threadId', params: { budId: threadBudId, threadId } })}
    />
  )
}
