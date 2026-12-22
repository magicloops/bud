import { useThreadList } from '@/features/threads/use-thread-list'
import { compareThreads } from '@/lib/thread-order'
import { latestConversationAt } from '@/lib/thread-order'
import { createFileRoute, Outlet, useNavigate, useMatches, useRouter } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { MutationStatus, type MutationStatusTone } from '@/components/ui/mutation-status'
import { BudRail, type BudProfile, type BudCapabilities } from '@/components/workbench/bud-rail'
import { ThreadPanel, type ThreadSummary } from '@/components/workbench/thread-panel'
import { BudSettingsModal, type BudSettingsTab } from '@/components/bud-settings-modal'
import { CreateBudDialog } from '@/components/create-bud-dialog'
import { AddMachineDialog } from '@/components/add-machine-dialog'
import { deriveBudPalette, withFallbackAccentColors } from '@/lib/theme-colors'
import { BudRouteContext, type BudRouteContextValue } from '@/contexts/bud-route-context'
import { isApiError } from '@/lib/transport'
import { normalizeCapabilities, type ApiBud, type ApiThread } from '@/lib/api-types'
import { budStatus, defaultMachine } from '@/lib/bud-machine'
import { describeApiError, loadBudsForRoute } from '@/lib/buds-api'
import { forkThread } from '@/lib/threads-api'
import { useBudStatus } from '@/contexts/bud-status-context'
import { toLoginRedirect } from '@/lib/route-auth'
import { useLayout } from '@/contexts/layout-context'
import { useAppHeightVar, useIsCompact, useIsMobile } from '@/lib/use-viewport'

const toThreadSummary = (thread: ApiThread | ThreadSummary): ThreadSummary => ({
  thread_id: thread.thread_id,
  bud_id: thread.bud_id,
  title: thread.title,
  created_at: thread.created_at,
  last_activity_at: thread.last_activity_at,
  last_conversation_at: thread.last_conversation_at,
  last_message_preview: thread.last_message_preview,
  message_count: thread.message_count,
  pinned: thread.pinned,
  archived: thread.archived,
  terminals: thread.terminals,
  model: thread.model,
  reasoning_effort: thread.reasoning_effort,
  effective_model: thread.effective_model,
  effective_reasoning_effort: thread.effective_reasoning_effort,
  model_selection_source: thread.model_selection_source,
})

const mergeOptional = <T,>(incoming: T | undefined, existing: T | undefined) =>
  incoming === undefined ? existing : incoming

/** Provenance of a list row: the incoming row's when it carries it, else the row already held. */
const threadProvenance = (existing: ApiThread | undefined, incoming: ApiThread | ThreadSummary) => {
  const source = 'listed' in incoming ? incoming : existing
  return {
    forked_from_thread_id: source?.forked_from_thread_id ?? null,
    created_by_thread_id: source?.created_by_thread_id ?? null,
    // Only listed threads are kept in the list (see `upsertThreadSummary`).
    listed: true,
  }
}

const mergeThreadSummary = (
  existing: ApiThread | undefined,
  incoming: ApiThread | ThreadSummary,
): ApiThread => {
  const next = { ...toThreadSummary(incoming), ...threadProvenance(existing, incoming) }
  if (!existing) {
    return next
  }

  return {
    ...existing,
    ...next,
    last_conversation_at: latestConversationAt(existing.last_conversation_at, next.last_conversation_at),
    // Mutation responses return the bare thread without `terminals`.
    terminals: mergeOptional(next.terminals, existing.terminals),
    model: mergeOptional(next.model, existing.model),
    reasoning_effort: mergeOptional(next.reasoning_effort, existing.reasoning_effort),
    effective_model: mergeOptional(next.effective_model, existing.effective_model),
    effective_reasoning_effort: mergeOptional(
      next.effective_reasoning_effort,
      existing.effective_reasoning_effort,
    ),
    model_selection_source: mergeOptional(next.model_selection_source, existing.model_selection_source),
  }
}

export const Route = createFileRoute('/$budId')({
  loader: async ({ params, location }) => {
    try {
      return await loadBudsForRoute(params.budId, { redirectOnUnauthorized: false })
    } catch (error) {
      if (isApiError(error, 401)) {
        throw toLoginRedirect(location.href)
      }
      throw error
    }
  },
  component: BudLayout,
})

function BudLayout() {
  const { buds: rawBuds } = Route.useLoaderData()
  const { budId } = Route.useParams()
  const navigate = useNavigate()
  const router = useRouter()

  // Thread panel visibility - from global context (shared across all buds/threads)
  const { threadPanelOpen, setThreadPanelOpen } = useLayout()
  const isMobile = useIsMobile()
  const isCompact = useIsCompact()
  useAppHeightVar()
  // Crossing into the compact range must not leave the persisted-open
  // panel covering the whole screen as a drawer.
  useEffect(() => {
    if (isCompact) {
      setThreadPanelOpen(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCompact])

  // Bud settings modal (general / sessions / device tabs)
  const [budSettings, setBudSettings] = useState<{ open: boolean; tab: BudSettingsTab }>({
    open: false,
    tab: 'general',
  })
  // Rows saved from the settings modal, applied instantly over loader data
  // until the invalidated loader catches up (cleared on every reload).
  const [budOverrides, setBudOverrides] = useState<Record<string, ApiBud>>({})
  useEffect(() => {
    setBudOverrides({})
  }, [rawBuds])
  // Every row downstream carries an accent: the service resolves legacy NULL
  // colors positionally by creation order, and withFallbackAccentColors does
  // the same here for a saved row, whose response carries the stored value.
  const apiBuds = useMemo(
    () => withFallbackAccentColors(rawBuds.map((apiBud) => budOverrides[apiBud.bud_id] ?? apiBud)),
    [rawBuds, budOverrides],
  )
  // Presence arrives per machine; the status context maps it to these Buds.
  const { setBuds: setStatusBuds, updateMachineStatus } = useBudStatus()
  useEffect(() => {
    setStatusBuds(apiBuds)
  }, [apiBuds, setStatusBuds])
  const [threadPanelStatus, setThreadPanelStatus] = useState<{ tone: MutationStatusTone; message: string } | null>(null)
  const { threads, setThreads, canLoadMore, loadMore, showLatest, machineRevision, refreshMachines, error: listError } = useThreadList(budId, updateMachineStatus)
  const [creatingBud, setCreatingBud] = useState(false)
  const [addingMachine, setAddingMachine] = useState(false)

  // Get threadId from child route match (if we're on /$budId/$threadId)
  const matches = useMatches()
  const activeThreadId = useMemo(() => {
    const threadMatch = matches.find(m => m.routeId === '/$budId/$threadId')
    return (threadMatch?.params as { threadId?: string })?.threadId ?? null
  }, [matches])

  // Convert API buds to BudProfile format. Device facts are the default machine's.
  const buds: BudProfile[] = useMemo(() => {
    return apiBuds.map((apiBud) => {
      const machine = defaultMachine(apiBud)
      return {
        id: apiBud.bud_id,
        label: apiBud.name,
        accentColor: apiBud.accent_color ?? 'var(--accent)',
        status: budStatus(apiBud),
        tags: machine?.tags,
        capabilities: normalizeCapabilities(machine?.capabilities) as BudCapabilities | null,
      }
    })
  }, [apiBuds])


  const activeBudProfile = useMemo(() => {
    return buds.find((b) => b.id === budId)
  }, [budId, buds])
  const activeApiBud = useMemo(() => apiBuds.find((b) => b.bud_id === budId), [apiBuds, budId])

  // Compute palette for theming
  const palette = useMemo(() => {
    return deriveBudPalette(activeBudProfile?.accentColor ?? 'var(--accent)')
  }, [activeBudProfile])

  // Apply CSS custom properties for theming
  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--bud-accent-vibrant', palette.vibrant)
    root.style.setProperty('--bud-accent-muted', palette.muted)
    root.style.setProperty('--bud-accent-soft', palette.soft)
  }, [palette])

  const handleSelectBud = useCallback((id: string) => {
    navigate({ to: '/$budId', params: { budId: id } })
  }, [navigate])

  const handleOpenSettings = useCallback(() => {
    navigate({ to: '/settings' })
  }, [navigate])

  const handleSelectThread = useCallback((threadId: string | null) => {
    setThreadPanelStatus(null)
    if (threadId) {
      navigate({ to: '/$budId/$threadId', params: { budId, threadId } })
    } else {
      navigate({ to: '/$budId/new', params: { budId } })
    }
  }, [navigate, budId])

  const removeThreadSummary = useCallback((threadId: string) => {
    setThreads((prev) => prev.filter((thread) => thread.thread_id !== threadId))
  }, [])

  const upsertThreadSummary = useCallback((thread: ApiThread | ThreadSummary) => {
    // An unlisted thread is opened by id and never joins the list.
    if ('listed' in thread && thread.listed === false) {
      setThreads((prev) => prev.some((entry) => entry.thread_id === thread.thread_id)
        ? prev.filter((entry) => entry.thread_id !== thread.thread_id) : prev)
      return
    }
    setThreads((prev) => {
      const index = prev.findIndex((entry) => entry.thread_id === thread.thread_id)
      if (index === -1) {
        return [mergeThreadSummary(undefined, thread), ...prev].sort(compareThreads).slice(0, 200)
      }

      const next = [...prev]
      next[index] = mergeThreadSummary(next[index], thread)
      return next
    })
  }, [])

  const patchThreadSummary = useCallback((threadId: string, patch: Partial<ThreadSummary>) => {
    setThreads((prev) =>
      prev.map((thread) => (thread.thread_id === threadId ? { ...thread, ...patch, last_conversation_at: latestConversationAt(thread.last_conversation_at, patch.last_conversation_at) } : thread)),
    )
  }, [])

  const handleThreadDeleted = useCallback((deletedThreadId: string) => {
    removeThreadSummary(deletedThreadId)
    navigate({ to: '/$budId', params: { budId } })
  }, [budId, navigate, removeThreadSummary])

  // One fork at a time. The key is kept per source until the fork succeeds, so
  // retrying after a lost response returns the same thread instead of a second fork.
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null)
  const forkAttemptRef = useRef<{ threadId: string; creationKey: string; inFlight: boolean } | null>(null)
  const handleForkThread = useCallback(async (sourceThreadId: string) => {
    if (forkAttemptRef.current?.inFlight) return
    if (forkAttemptRef.current?.threadId !== sourceThreadId) {
      forkAttemptRef.current = { threadId: sourceThreadId, creationKey: uuidv4(), inFlight: false }
    }
    const attempt = forkAttemptRef.current
    attempt.inFlight = true
    setForkingThreadId(sourceThreadId)
    setThreadPanelStatus(null)
    try {
      const { thread } = await forkThread(sourceThreadId, attempt.creationKey)
      forkAttemptRef.current = null
      // Shown at once; the owner feed and the fork's own loader deliver the same row.
      upsertThreadSummary(thread)
      await navigate({ to: '/$budId/$threadId', params: { budId: thread.bud_id, threadId: thread.thread_id } })
    } catch (error) {
      attempt.inFlight = false
      setThreadPanelStatus({ tone: 'error', message: describeApiError(error, 'Could not fork the thread.') })
    } finally {
      setForkingThreadId(null)
    }
  }, [navigate, upsertThreadSummary])
  const forkThreadFromUi = useCallback((sourceThreadId: string) => {
    void handleForkThread(sourceThreadId)
  }, [handleForkThread])

  const handleOpenBudSettings = useCallback((tab: BudSettingsTab) => {
    setBudSettings({ open: true, tab })
  }, [])

  const handleCloseBudSettings = useCallback(() => {
    setBudSettings((prev) => ({ ...prev, open: false }))
  }, [])

  const handleBudUpdated = useCallback((bud: ApiBud) => {
    setBudOverrides((prev) => ({ ...prev, [bud.bud_id]: bud }))
    void router.invalidate()
  }, [router])

  const handleBudCreated = useCallback((bud: ApiBud) => {
    setCreatingBud(false)
    void router.invalidate()
    void navigate({ to: '/$budId', params: { budId: bud.bud_id } })
  }, [navigate, router])

  // Same refresh as a created Bud: reload the Buds list, then go to the clone.
  const handleOpenBudContent = useCallback(() => {
    setBudSettings((prev) => ({ ...prev, open: false }))
    void navigate({ to: '/$budId/content', params: { budId }, search: {} })
  }, [budId, navigate])

  const handleBudCloned = useCallback((bud: ApiBud) => {
    setBudSettings((prev) => ({ ...prev, open: false }))
    void router.invalidate()
    void navigate({ to: '/$budId', params: { budId: bud.bud_id } })
  }, [navigate, router])

  // The index route picks another Bud, or shows "Create your first Bud".
  const handleBudDeleted = useCallback(() => {
    setBudSettings((prev) => ({ ...prev, open: false }))
    void navigate({ to: '/' })
  }, [navigate])

  const openAddMachine = useCallback(() => setAddingMachine(true), [])
  const handleMachineAdded = useCallback(() => {
    void router.invalidate()
  }, [router])

  // A machine's sessions can belong to another Bud's threads; the row names the Bud.
  const handleNavigateToThread = useCallback((threadBudId: string, threadId: string) => {
    navigate({ to: '/$budId/$threadId', params: { budId: threadBudId, threadId } })
  }, [navigate])

  const threadPanel = activeBudProfile ? (
    <ThreadPanel
      threads={threads}
      onLoadMore={canLoadMore ? loadMore : undefined}
      onShowLatest={showLatest}
      loadError={listError}
      activeThreadId={activeThreadId}
      onSelectThread={(threadId) => {
        handleSelectThread(threadId)
        if (isCompact) {
          setThreadPanelOpen(false)
        }
      }}
      onThreadDeleted={handleThreadDeleted}
      onForkThread={forkThreadFromUi}
      forkingThreadId={forkingThreadId}
      onOpenBudSettings={handleOpenBudSettings}
      onToggleOpen={() => setThreadPanelOpen(false)}
      onStatusChange={setThreadPanelStatus}
      accentColor={palette.vibrant}
      budLabel={activeBudProfile.label}
      budId={budId}
    />
  ) : null

  return (
    <div
      className="flex bg-background text-foreground"
      style={{ height: 'var(--app-height, 100dvh)' }}
    >
      {/* Below md the rail lives inside the thread drawer instead. */}
      <div className="flex max-md:hidden">
        <BudRail
          buds={buds}
          activeBudId={budId}
          onSelectBud={handleSelectBud}
          onCreateBud={() => setCreatingBud(true)}
          onOpenSettings={handleOpenSettings}
        />
      </div>
      {threadPanelOpen && !isCompact && threadPanel}
      {threadPanelOpen && isCompact && (
        <div className="fixed inset-0 z-40 flex">
          <button
            type="button"
            aria-label="Close thread list"
            className="absolute inset-0 bg-black/40"
            onClick={() => setThreadPanelOpen(false)}
          />
          {/* Opaque base: the panel's translucent bg-secondary/40 (and the
              rail's bg-less aside) are composited over the app background
              in-flow, but as an overlay they showed the chat through. */}
          <div className="relative flex h-full max-w-[92vw] bg-background pb-[env(safe-area-inset-bottom)]">
            {isMobile && (
              <BudRail
                buds={buds}
                activeBudId={budId}
                onSelectBud={(id) => {
                  handleSelectBud(id)
                  setThreadPanelOpen(false)
                }}
                onCreateBud={() => {
                  setCreatingBud(true)
                  setThreadPanelOpen(false)
                }}
                onOpenSettings={handleOpenSettings}
              />
            )}
            {threadPanel}
          </div>
        </div>
      )}

      {/* Bud settings modal (sessions live in a tab) */}
      {activeApiBud && (
        <BudSettingsModal
          bud={activeApiBud}
          isOpen={budSettings.open}
          initialTab={budSettings.tab}
          onClose={handleCloseBudSettings}
          onNavigateToThread={handleNavigateToThread}
          onBudUpdated={handleBudUpdated}
          onBudCloned={handleBudCloned}
          onBudDeleted={handleBudDeleted}
          onAddMachine={openAddMachine}
          onOpenContent={handleOpenBudContent}
        />
      )}
      {creatingBud && <CreateBudDialog onClose={() => setCreatingBud(false)} onCreated={handleBudCreated} />}
      {addingMachine && (
        <AddMachineDialog
          key={budId}
          buds={apiBuds}
          initialBudId={budId}
          onClose={() => setAddingMachine(false)}
          onAdded={handleMachineAdded}
        />
      )}
      <div className="flex flex-1 flex-col overflow-hidden">
        {threadPanelStatus && (
          <MutationStatus
            tone={threadPanelStatus.tone}
            message={threadPanelStatus.message}
            className="rounded-none border-x-0 border-t-0 shadow-none"
            onDismiss={() => setThreadPanelStatus(null)}
          />
        )}
        <BudRouteContext.Provider
          value={{
            budLabel: activeBudProfile?.label ?? null,
            defaultMachineId: activeApiBud?.default_machine_id ?? null,
            buds: apiBuds,
            openAddMachine,
            openMachineSettings: () => handleOpenBudSettings('machines'),
            machineRevision,
            refreshMachines: () => {
              refreshMachines()
              if (!activeThreadId) void router.invalidate()
            },
            threads,
            upsertThreadSummary,
            patchThreadSummary,
            removeThreadSummary,
            forkThread: forkThreadFromUi,
            forkingThreadId,
          } satisfies BudRouteContextValue}
        >
          <Outlet />
        </BudRouteContext.Provider>
      </div>
    </div>
  )
}
