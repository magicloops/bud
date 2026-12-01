import { Link, createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { CreateBudDialog } from '@/components/create-bud-dialog'
import { useAuthSession } from '@/contexts/auth-session-context'
import {
  apiFetchJson,
  isApiError,
} from '@/lib/transport'
import type { ApiBud } from '@/lib/api-types'
import { toLoginRedirect } from '@/lib/route-auth'

export const Route = createFileRoute('/')({
  loader: async ({ location }) => {
    try {
      const buds = await apiFetchJson<ApiBud[]>('/api/buds', { redirectOnUnauthorized: false })
      if (buds.length > 0) {
        throw redirect({ to: '/$budId', params: { budId: buds[0].bud_id } })
      }
      return {}
    } catch (error) {
      if (isApiError(error, 401)) {
        throw toLoginRedirect(location.href)
      }
      throw error
    }
  },
  component: NoBudsView,
})

function NoBudsView() {
  const { currentUser } = useAuthSession()
  const navigate = useNavigate()
  const [creating, setCreating] = useState(false)

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-2xl rounded-[2rem] border-4 border-black bg-[var(--background)] p-8 shadow-[12px_12px_0px_rgba(0,0,0,1)]">
        <div className="space-y-2">
          <h1 className="text-4xl font-black tracking-tight">Create your first Bud</h1>
          <p className="max-w-xl text-sm text-muted-foreground">
            A Bud is an agent you talk to. Your account has none yet. A Bud can chat on its own; add a machine to it
            when you want it to run terminals, open files or show web views.
          </p>
          {currentUser && (
            <p className="text-xs text-muted-foreground">
              Signed in as @{currentUser.profile.username} ({currentUser.user.email}).
            </p>
          )}
        </div>

        <div className="mt-6 flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="inline-flex rounded-xl border-4 border-black bg-[var(--bud-accent-soft)] px-4 py-3 font-mono text-sm font-semibold uppercase tracking-wide text-black shadow-[4px_4px_0px_rgba(0,0,0,1)] transition hover:-translate-y-0.5"
          >
            Create your first Bud
          </button>
          <Link
            to="/machines"
            className="inline-flex rounded-xl border-4 border-black bg-card px-4 py-3 font-mono text-sm font-semibold uppercase tracking-wide shadow-[4px_4px_0px_rgba(0,0,0,1)] transition hover:-translate-y-0.5"
          >
            Machines
          </Link>
          <Link
            to="/settings"
            className="inline-flex rounded-xl border-4 border-black bg-card px-4 py-3 font-mono text-sm font-semibold uppercase tracking-wide shadow-[4px_4px_0px_rgba(0,0,0,1)] transition hover:-translate-y-0.5"
          >
            Account settings
          </Link>
        </div>
      </div>

      {creating && (
        <CreateBudDialog
          onClose={() => setCreating(false)}
          onCreated={(bud) => void navigate({ to: '/$budId', params: { budId: bud.bud_id } })}
        />
      )}
    </div>
  )
}
