import { SettingsNavigation } from '@/components/settings-layout'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuthSession } from '@/contexts/auth-session-context'
import { useRequireAuthenticatedUser } from '@/lib/route-auth'
import { apiFetchJson, isApiError } from '@/lib/transport'
import type { ModelInfo, ReasoningLevel } from '@/lib/models'
import type { ApiAutomationNotification, ApiAutomationProposal, ApiAutomationSchedule, ApiBootstrapProposal, ApiInitiativeSources, ApiPlace, ApiPlaceTrigger, ApiThreadListPage, ApiVisitFilter, ApiWorkoutFilter } from '@/lib/api-types'
import { usePlaces } from '@/lib/places'
import { WEEKDAYS, WORKOUT_ACTIVITIES, activityLabel, defaultSchedule, describeTrigger } from '@/lib/automation-schedule'
import { AutomationProposalReview } from '@/components/automation-proposal-review'
import { DEFAULT_INITIATIVE_GUIDANCE, InitiativeFields } from '@/features/connected-apps/initiative-fields'
import { InitiativeScopeSummary } from '@/features/connected-apps/initiative-summary'

export const Route = createFileRoute('/automations')({
  validateSearch: (search: Record<string, unknown>): { rule?: string; proposal?: string; bud_id?: string; thread_id?: string; state?: string; trigger?: 'initiative' } => ({
    trigger: search.trigger === 'initiative' ? 'initiative' : undefined,
    bud_id: typeof search.bud_id === 'string' && search.bud_id.length <= 128 ? search.bud_id : undefined,
    thread_id: typeof search.thread_id === 'string' && search.thread_id.length <= 128 ? search.thread_id : undefined,
    state: typeof search.state === 'string' && ['enabled', 'paused', 'draft'].includes(search.state) ? search.state : undefined,
    rule: typeof search.rule === 'string' && (search.rule === 'new' || /^auto_[A-Za-z0-9]{1,128}$/.test(search.rule)) ? search.rule : undefined,
    proposal: typeof search.proposal === 'string' && /^(ap|bp)_[0-9A-HJKMNP-TV-Z]{26}$/.test(search.proposal) ? search.proposal : undefined,
  }),
  component: AutomationsPage,
})
type TriggerType = 'contact.added' | 'schedule' | 'initiative' | 'workout.completed' | 'place.arrived' | 'place.departed' | 'visit.ended'
const LOCATION_TRIGGERS: TriggerType[] = ['place.arrived', 'place.departed', 'visit.ended']
// The server accepts only the active trigger's fields: sources (new contact), schedule
// (schedule), workout_filter (workout), place_trigger (arrive/leave) or visit_filter (visit
// ended), with max_event_age_seconds for workout and location triggers.
type Definition = {
  name: string; instruction: string; event_type: TriggerType; sources?: { source_ids: string[] }; schedule?: ApiAutomationSchedule
  workout_filter?: ApiWorkoutFilter; place_trigger?: ApiPlaceTrigger; visit_filter?: ApiVisitFilter; max_event_age_seconds?: number
  bud_id: string; model_mode?: 'inherit' | 'explicit'; origin_thread_id?: string | null; model: string; reasoning_effort: ReasoningLevel
  target: { mode: 'new_thread' } | { mode: 'existing_thread'; thread_id: string }
  data_access: { scopes: string[]; history_days: number }; latest_start_seconds: number; max_invocations_per_day: number
  initiative?: ApiInitiativeSources; notification?: ApiAutomationNotification
}
type ModelResolution = { model: string; reasoning_effort: string; warning: string | null; source: string }
type Rule = { model_resolution?: ModelResolution | null; draft_model_resolution?: ModelResolution | null; automation_id: string; version: number; state: string; draft: Definition; active_revision: number | null; next_run_at?: string | null }
type Detail = Rule & { active: { revision: number; definition: Definition } | null }
type Bud = { bud_id: string; name: string }
type Thread = { thread_id: string; title: string | null }
type Source = { source_id: string; installation_id: string; collection_epoch: string; revoked: boolean }
type Delivery = { notification_channel: 'imessage' | null; notification_thread_id: string | null; delivery_id: string; scheduled_for?: string | null; status: string; outcome_code: string | null; invocation_id: string | null; created_at: string; invocation: { thread_id: string; bud_id: string; status: string; outcome_code: string | null; model?: string; model_resolution?: ModelResolution | null } | null }
const field = 'block w-full rounded border bg-background p-2'
const button = 'rounded border px-3 py-2 disabled:opacity-50'
const scopeLabel = (scope: string) => scope === 'contacts.read' ? 'Contacts' : scope === 'location.read' ? 'Location' : scope === 'health.read' ? 'Health' : scope
const dataSummary = (access: Definition['data_access']) => access.scopes.length
  ? `${access.scopes.map(scopeLabel).join(', ')} · History: ${access.history_days} days` : 'No personal data'

/** Switch trigger type, keeping shared settings and dropping the other type's fields. */
function withTrigger(definition: Definition, type: TriggerType): Definition {
  const shared = { ...definition }
  delete shared.sources; delete shared.schedule; delete shared.workout_filter; delete shared.place_trigger; delete shared.visit_filter; delete shared.max_event_age_seconds
  delete shared.initiative
  if (type !== 'initiative' && type !== 'schedule') delete shared.notification
  const location = { ...definition.data_access, scopes: ['location.read'] }
  return type === 'initiative'
    ? { ...shared, event_type: 'initiative', initiative: definition.initiative ?? { google: [], conversation_history: true },
      name: definition.name || 'Bud initiative', instruction: definition.instruction || DEFAULT_INITIATIVE_GUIDANCE,
      max_invocations_per_day: definition.event_type === 'initiative' ? definition.max_invocations_per_day : 100,
      target: { mode: 'new_thread' }, data_access: { scopes: [], history_days: 30 } }
    : type === 'schedule'
    ? { ...shared, event_type: 'schedule', schedule: definition.schedule ?? defaultSchedule(), data_access: { ...definition.data_access, scopes: [] } }
    : type === 'place.arrived' || type === 'place.departed'
    ? { ...shared, event_type: type, place_trigger: definition.place_trigger ?? { place_ids: definition.visit_filter?.place_ids ?? [] },
      max_event_age_seconds: 3600, data_access: location }
    : type === 'visit.ended'
    ? { ...shared, event_type: 'visit.ended', visit_filter: { place_ids: definition.place_trigger?.place_ids ?? [], min_duration_minutes: 0 },
      max_event_age_seconds: 21600, data_access: location }
    : type === 'workout.completed'
    ? { ...shared, event_type: 'workout.completed', workout_filter: definition.workout_filter ?? { activity_types: [], min_duration_minutes: 0 },
      max_event_age_seconds: definition.max_event_age_seconds ?? 21600, data_access: { ...definition.data_access, scopes: ['health.read'] } }
    : { ...shared, event_type: 'contact.added', sources: definition.sources ?? { source_ids: [] }, data_access: { ...definition.data_access, scopes: ['contacts.read'] } }
}
const empty = (): Definition => ({ name: '', instruction: '', event_type: 'contact.added', sources: { source_ids: [] },
  bud_id: '', model_mode: 'inherit', model: '', reasoning_effort: 'none', target: { mode: 'new_thread' },
  data_access: { scopes: ['contacts.read'], history_days: 30 }, latest_start_seconds: 86400, max_invocations_per_day: 10 })

function useThreadOptions(budId: string | undefined, selectedId?: string) {
  const [cursor, setCursor] = useState<string | null>(null)
  const [page, setPage] = useState<ApiThreadListPage | null>(null)
  const [selected, setSelected] = useState<Thread | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => { setCursor(null) }, [budId])
  useEffect(() => {
    const controller = new AbortController()
    setPage(null); setSelected(null); setError(false)
    if (budId) void Promise.all([
      apiFetchJson<ApiThreadListPage>(`/api/threads?bud_id=${encodeURIComponent(budId)}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { signal: controller.signal }),
      selectedId ? apiFetchJson<Thread & { bud_id: string }>(`/api/threads/${encodeURIComponent(selectedId)}`, { signal: controller.signal }) : Promise.resolve(null),
    ]).then(([result, selection]) => {
      if (controller.signal.aborted) return
      setPage(result); setSelected(selection?.bud_id === budId ? selection : null)
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [budId, selectedId, cursor])
  const rows: Thread[] = page?.threads ?? []
  return { rows: selected && !rows.some(row => row.thread_id === selected.thread_id) ? [selected, ...rows] : rows,
    controls: <>{error && <span role="alert">Could not load conversations.</span>}
      {page?.page.next_cursor && <button type="button" className={button} onClick={() => setCursor(page.page.next_cursor)}>Older conversations</button>}
      {cursor && <button type="button" className={button} onClick={() => setCursor(null)}>Latest conversations</button>}</> }
}

function AutomationsPage() {
  const { currentUser } = useAuthSession()
  const user = useRequireAuthenticatedUser(currentUser)
  return user ? <AutomationList key={user.user.id} /> : null
}

function AutomationList() {
  const [rules, setRules] = useState<Rule[]>([])
  const { names: placeNames } = usePlaces()
  const search = Route.useSearch()
  const { rule: selected, proposal, bud_id, thread_id, state } = search
  const [buds, setBuds] = useState<Bud[]>([])
  const options = useThreadOptions(bud_id, thread_id)
  const threads = options.rows
  useEffect(() => {
    const controller = new AbortController()
    apiFetchJson<Bud[]>('/api/buds', { signal: controller.signal })
      .then(available => { if (!controller.signal.aborted) setBuds(available) })
      .catch(() => { if (!controller.signal.aborted) setError('Could not load context filters.') })
    return () => controller.abort()
  }, [bud_id])
  const navigate = useNavigate()
  const setSelected = (rule: string) => { void navigate({ to: '/automations', search: { ...search, rule } }) }
  const [refresh, setRefresh] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setError('')
    const params = new URLSearchParams()
    if (bud_id) params.set('bud_id', bud_id)
    if (thread_id) params.set('thread_id', thread_id)
    if (state) params.set('state', state)
    apiFetchJson<{ items: Rule[]; context_filter?: boolean }>(`/api/automations?${params}`, { signal: controller.signal })
      .then(result => { if (params.size && !result.context_filter) throw new Error('Context unavailable'); if (!controller.signal.aborted) setRules(result.items) })
      .catch(() => { if (!controller.signal.aborted) setError('Could not load automations.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [refresh, bud_id, thread_id, state])
  return <main className="settings-surface min-h-screen bg-background p-4 sm:p-6 text-foreground"><div className="mx-auto max-w-5xl space-y-6">
    <SettingsNavigation />
    <header><h1 className="text-2xl font-bold">Automations</h1><p className="mt-2 text-muted-foreground">Choose when Bud should help, what it can use, and whether to text you. Your drafts are shared across devices.</p></header>
    <div className="flex gap-2"><button className={button} onClick={() => setSelected('new')}>New automation</button><button className={button} onClick={() => setRefresh(value => value + 1)}>Refresh list</button></div>
    <div className="flex flex-wrap gap-3">
      <label>Bud<select className={field} value={bud_id ?? ''} onChange={e => void navigate({ to: '/automations', search: { ...search, bud_id: e.target.value || undefined, thread_id: undefined } })}><option value="">All Buds</option>{buds.map(bud => <option key={bud.bud_id} value={bud.bud_id}>{bud.name}</option>)}</select></label>
      <label>Execution target<select className={field} disabled={!bud_id} value={thread_id ?? ''} onChange={e => void navigate({ to: '/automations', search: { ...search, thread_id: e.target.value || undefined } })}><option value="">All conversations</option>{threads.map(thread => <option key={thread.thread_id} value={thread.thread_id}>{thread.title ?? 'Untitled conversation'}</option>)}</select></label>
      {options.controls}
      <label>State<select className={field} value={state ?? ''} onChange={e => void navigate({ to: '/automations', search: { ...search, state: e.target.value || undefined } })}><option value="">All states</option><option value="enabled">Enabled</option><option value="paused">Paused</option><option value="draft">Draft</option></select></label>
    </div>
    {thread_id && bud_id && <Link className="underline" to="/$budId/$threadId" params={{ budId: bud_id, threadId: thread_id }}>Back to conversation</Link>}
    {error && <p role="alert">{error}</p>}
    {proposal ? <><Link className="underline" to="/automations" search={{}}>All automations</Link>
      <AutomationProposalReview key={proposal} id={proposal} onResolved={() => setRefresh(value => value + 1)} /></>
      : <AutomationReviews refresh={refresh} />}
    <div className="grid gap-6 md:grid-cols-[240px_1fr]"><nav aria-label="Automations">
      {loading ? <p>Loading…</p> : error ? <p>Inventory unavailable.</p> : rules.length === 0 ? <p>No automations yet.</p> : rules.map(rule => <button className="block w-full border-b py-3 text-left" key={rule.automation_id} onClick={() => setSelected(rule.automation_id)}>
        <span className="block font-semibold">{rule.draft.name}</span><span className="text-sm text-muted-foreground">{rule.state} · Version {rule.version}</span><span className="block text-xs text-muted-foreground">{describeTrigger(rule.draft, placeNames)}</span>{rule.next_run_at && <span className="block text-xs text-muted-foreground">Next run {new Date(rule.next_run_at).toLocaleString()}</span>}{rule.model_resolution && <span className="block text-xs text-muted-foreground">{rule.model_resolution.model}</span>}{rule.model_resolution?.warning && <span className="block text-xs text-amber-700">{rule.model_resolution.warning}</span>}
      </button>)}
    </nav>{selected && <AutomationEditor key={selected} id={selected} onSaved={rule => { if (rule.state === 'deleted') { void navigate({ to: '/automations', search: {} }) } else { setSelected(rule.automation_id) }; setRefresh(value => value + 1) }} />}</div>
  </div></main>
}

function AutomationReviews({ refresh }: { refresh: number }) {
  const [items, setItems] = useState<Array<ApiAutomationProposal | ApiBootstrapProposal>>([])
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const pages = await Promise.all([
          apiFetchJson<{ items: ApiAutomationProposal[] }>('/api/automations/proposals?pending_only=true&limit=20', { signal: controller.signal }),
          apiFetchJson<{ items: ApiBootstrapProposal[] }>('/api/automations/existing-contact-proposals?pending_only=true&limit=20', { signal: controller.signal })
            .catch(failure => { if (isApiError(failure, 404)) return { items: [] }; throw failure }),
        ])
        if (!controller.signal.aborted) { setItems([...pages[0].items, ...pages[1].items]); setError('') }
      } catch (failure) {
        if (!controller.signal.aborted && !isApiError(failure, 404)) setError('Could not refresh pending reviews.')
      } finally { if (!controller.signal.aborted) timer = setTimeout(() => void load(), 5000) }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [refresh])
  return <section aria-label="Pending automation reviews" className="space-y-2">
    {error && <p role="alert">{error}</p>}
    {items.length > 0 && <h2 className="text-xl font-semibold">Needs your review</h2>}
    {items.map(item => <Link key={item.proposal_id} className="block rounded border p-3" to="/automations" search={{ proposal: item.proposal_id }}>
      {item.definition.name} · {'kind' in item ? `Review ${item.member_count} existing contacts` : 'Review automation'}
    </Link>)}
  </section>
}

function AutomationEditor({ id, onSaved }: { id: string; onSaved: (rule: Rule) => void }) {
  const context = Route.useSearch()
  const initialDraft = useCallback((): Definition => {
    const value: Definition = { ...empty(), bud_id: context.bud_id ?? '', origin_thread_id: context.thread_id ?? null, target: context.thread_id ? { mode: 'existing_thread', thread_id: context.thread_id } : { mode: 'new_thread' } }
    return context.trigger === 'initiative' ? withTrigger(value, 'initiative') : value
  }, [context.bud_id, context.thread_id, context.trigger])
  const [draft, setDraft] = useState<Definition>(initialDraft)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [buds, setBuds] = useState<Bud[]>([])
  const [sources, setSources] = useState<Source[]>([])
  const [models, setModels] = useState<ModelInfo[]>([])
  const options = useThreadOptions(draft.bud_id, draft.target.mode === 'existing_thread' ? draft.target.thread_id : undefined)
  const threads = options.rows
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [reload, setReload] = useState(0)
  const [cancelPending, setCancelPending] = useState(false)
  const [cancelActive, setCancelActive] = useState(false)
  const [sourceLimit, setSourceLimit] = useState(false)
  const [activationEnabled, setActivationEnabled] = useState(false)
  const [grantVersion, setGrantVersion] = useState(0)
  const [acknowledged, setAcknowledged] = useState(false)
  const [triggers, setTriggers] = useState<TriggerType[]>(['contact.added'])
  const { places, names: placeNames } = usePlaces()
  const alive = useRef(true)
  const inFlight = useRef(false)
  const createKey = useRef(crypto.randomUUID())
  const uncertainCreate = useRef<Definition | null>(null)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setMessage('')
    Promise.all([apiFetchJson<Bud[]>('/api/buds', { signal: controller.signal }),
      apiFetchJson<{ contact_sources: Source[]; contact_sources_truncated: boolean; features: { automation_activation?: boolean; automation_triggers?: TriggerType[] } }>('/api/data/status', { signal: controller.signal }),
      apiFetchJson<{ version: number }>('/api/data/agent-grant', { signal: controller.signal }),
      id === 'new' ? Promise.resolve(null) : apiFetchJson<Detail>(`/api/automations/${encodeURIComponent(id)}`, { signal: controller.signal })])
      .then(([available, status, grant, rule]) => { if (!controller.signal.aborted) { setBuds(available); setSources(status.contact_sources ?? []); setSourceLimit(status.contact_sources_truncated); setActivationEnabled(status.features.automation_activation ?? false); setTriggers(status.features.automation_triggers ?? ['contact.added']); setGrantVersion(grant.version); setAcknowledged(false); setDetail(rule); setDraft(rule?.draft ?? initialDraft()) } })
      .catch(() => { if (!controller.signal.aborted) setMessage('Could not load this draft. Reload to try again.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [id, reload, initialDraft])
  useEffect(() => {
    const controller = new AbortController()
    setModels([])
    if (!draft.bud_id) return () => controller.abort()
    apiFetchJson<{ models: ModelInfo[] }>(`/api/models?bud_id=${encodeURIComponent(draft.bud_id)}`, { signal: controller.signal })
      .then(catalog => { if (!controller.signal.aborted) setModels(catalog.models) })
      .catch(() => { if (!controller.signal.aborted) setMessage('Could not load models. Select the Bud again or reload.') })
    return () => controller.abort()
  }, [draft.bud_id])
  const patch = (value: Partial<Definition>) => setDraft(current => ({ ...current, ...value }))
  const mutate = async (pause: boolean, activate = false, remove = false) => {
    if (inFlight.current || loading || (id !== 'new' && !detail)) return
    if (remove && (!detail || !window.confirm(`Delete “${detail.draft.name}”? This cancels queued work and requests active runs to stop. Past conversations and history are kept; completed actions are not undone.`))) return
    if (activate && (!activationEnabled || !acknowledged || !detail || JSON.stringify(draft) !== JSON.stringify(detail.draft))) return
    inFlight.current = true; setSaving(true); setMessage('')
    try {
      if (id === 'new') uncertainCreate.current ??= structuredClone(draft)
      const result = await apiFetchJson<Rule>(id === 'new' ? '/api/automations' : `/api/automations/${encodeURIComponent(id)}${remove ? '/delete' : activate ? '/activate' : pause ? '/pause' : ''}`, {
        method: id === 'new' || pause || activate || remove ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(id === 'new' ? { definition: uncertainCreate.current, idempotency_key: createKey.current }
          : remove ? { expected_version: detail!.version }
          : activate ? { expected_version: detail!.version, expected_grant_version: grantVersion, acknowledge_standing_work: true }
          : pause ? { expected_version: detail!.version, cancel_pending: Boolean(detail!.active?.definition.notification) || cancelPending, cancel_active: Boolean(detail!.active?.definition.notification) || cancelActive }
            : { expected_version: detail!.version, definition: draft }),
      })
      if (!alive.current) return
      uncertainCreate.current = null; setAcknowledged(false); setMessage(activate ? 'Automation activated.' : pause ? 'Paused. Cancellation requests were recorded.' : 'Draft saved.')
      onSaved(result); setReload(value => value + 1)
    } catch (error) {
      if (!alive.current) return
      if (isApiError(error) && error.status < 500) uncertainCreate.current = null
      setMessage(isApiError(error, 409) ? 'This rule changed on another device. Reload its saved version before continuing.' : remove ? 'Could not confirm deletion. Retry or reload to check its status.' : 'Could not save. Retry sends the same creation request if its outcome is unknown.')
    } finally { inFlight.current = false; if (alive.current) setSaving(false) }
  }
  if (detail?.state === 'deleted') return <section className="space-y-4"><p>This automation was deleted. Past conversations and history are kept.</p><DeliveryHistory id={id} refresh={reload} /><BootstrapHistory id={id} refresh={reload} /></section>
  const selectedModel = models.find(model => model.id === draft.model)
  return <section className="space-y-4" aria-label="Automation editor">
    {message && <p role="status">{message}</p>}
    {detail?.draft_model_resolution?.warning && <p className="text-amber-700" role="note">{detail.draft_model_resolution.warning}</p>}
    <p className="text-sm text-muted-foreground">{draft.notification || draft.event_type === 'initiative' ? 'iMessage notifications use a cloud model and can run while your Bud is offline.' : 'Retired cloud models use the current default. Offline local models wait for their Bud.'}</p>
    <button className={button} disabled={saving || Boolean(uncertainCreate.current)} onClick={() => setReload(value => value + 1)}>Reload saved version</button>
    {uncertainCreate.current && !saving && <button className={button} onClick={() => void mutate(false)}>Retry original save</button>}
    <form onSubmit={event => { event.preventDefault(); void mutate(false) }}><fieldset disabled={loading || saving || Boolean(uncertainCreate.current)} className="space-y-4">
      <legend className="text-xl font-semibold">{id === 'new' ? 'New draft' : 'Edit draft'}</legend>
      <label className="block">Name<input className={field} required maxLength={120} value={draft.name} onChange={event => patch({ name: event.target.value })} /></label>
      <label className="block">Instructions<textarea className={field} rows={5} required maxLength={20000} value={draft.instruction} onChange={event => patch({ instruction: event.target.value })} /></label>
      <label className="block">Trigger<select className={field} value={draft.event_type} onChange={event => setDraft(current => withTrigger(current, event.target.value as TriggerType))}>
        <option value="contact.added">When a new contact is observed</option>
        {(triggers.includes('schedule') || draft.event_type === 'schedule') && <option value="schedule">On a schedule</option>}
        {(triggers.includes('initiative') || draft.event_type === 'initiative') && <option value="initiative">When Bud finds a useful opportunity</option>}
        {(triggers.includes('workout.completed') || draft.event_type === 'workout.completed') && <option value="workout.completed">When a workout is recorded</option>}
        {LOCATION_TRIGGERS.filter(type => triggers.includes(type) || draft.event_type === type).map(type => <option key={type} value={type}>
          {type === 'place.arrived' ? 'When I arrive at a place' : type === 'place.departed' ? 'When I leave a place' : 'When a visit ends'}</option>)}
      </select></label>
      {LOCATION_TRIGGERS.includes(draft.event_type) && <LocationFields draft={draft} places={places} onChange={patch} />}
      {draft.event_type === 'workout.completed' && draft.workout_filter ? <WorkoutFields filter={draft.workout_filter} maxAge={draft.max_event_age_seconds ?? 21600}
        onChange={(workout_filter, max_event_age_seconds) => patch({ workout_filter, max_event_age_seconds })} />
      : draft.event_type === 'schedule' && draft.schedule ? <ScheduleFields schedule={draft.schedule} onChange={schedule => patch({ schedule })} />
        : LOCATION_TRIGGERS.includes(draft.event_type) || draft.event_type === 'initiative' ? null : <p className="text-sm text-muted-foreground">Only newly observed contacts trigger live work. First imports and relinking do not trigger every contact.</p>}
      {(draft.event_type === 'initiative' || draft.event_type === 'schedule') && <InitiativeFields initiative={draft.initiative} notification={draft.notification}
        onChange={value => patch({ ...value, ...(value.notification ? { data_access: { ...draft.data_access, scopes: [] }, target: { mode: 'new_thread' as const }, origin_thread_id: draft.origin_thread_id ?? (draft.target.mode === 'existing_thread' ? draft.target.thread_id : null) } : {}) })} />}
      <label className="block">Bud<select className={field} required value={draft.bud_id} onChange={event => patch({ bud_id: event.target.value, origin_thread_id: null, model_mode: 'inherit', model: '', reasoning_effort: 'none', target: { mode: 'new_thread' } })}><option value="">Choose a Bud</option>{buds.map(bud => <option key={bud.bud_id} value={bud.bud_id}>{bud.name}</option>)}</select></label>
      <label className="block">Model<select className={field} value={draft.model_mode === 'explicit' ? draft.model : ''} onChange={event => patch({ model_mode: event.target.value ? 'explicit' : 'inherit', model: event.target.value, reasoning_effort: models.find(model => model.id === event.target.value)?.reasoning.default_level ?? 'none' })}><option value="">{draft.target.mode === 'existing_thread' || draft.origin_thread_id ? 'Use conversation model' : 'Use default model'}</option>{draft.model && !selectedModel && <option value={draft.model}>{draft.model} (currently unavailable)</option>}{models.map(model => <option key={model.id} value={model.id}>{model.display_name}</option>)}</select></label>
      {draft.model_mode === 'explicit' && <label className="block">Reasoning<select className={field} value={draft.reasoning_effort} onChange={event => patch({ reasoning_effort: event.target.value as ReasoningLevel })}>{!selectedModel?.reasoning.levels.some(level => level.value === draft.reasoning_effort) && <option value={draft.reasoning_effort}>{draft.reasoning_effort}</option>}{selectedModel?.reasoning.levels.map(level => <option key={level.value} value={level.value}>{level.label}</option>)}</select></label>}
      {draft.event_type !== 'initiative' && !draft.notification && <label className="block">Conversation<select className={field} value={draft.target.mode} onChange={event => patch({ target: event.target.value === 'new_thread' ? { mode: 'new_thread' } : { mode: 'existing_thread', thread_id: '' } })}><option value="new_thread">New conversation for each invocation</option><option value="existing_thread">Use an existing conversation</option></select></label>}
      {draft.target.mode === 'existing_thread' && !draft.notification && <label className="block">Existing conversation<select className={field} required value={draft.target.thread_id} onChange={event => patch({ target: { mode: 'existing_thread', thread_id: event.target.value } })}><option value="">Choose a conversation</option>{threads.map(thread => <option key={thread.thread_id} value={thread.thread_id}>{thread.title || 'Untitled conversation'}</option>)}</select></label>}
      {draft.target.mode === 'existing_thread' && !draft.notification && options.controls}
      <details className="space-y-3 rounded border p-3"><summary className="cursor-pointer">Advanced settings</summary>
      {draft.event_type === 'contact.added' && draft.sources && <fieldset className="space-y-2"><legend>Contact sources</legend><p className="text-sm">Leave all unchecked to include every source.</p>{sources.map(source => <label className="flex gap-2" key={source.source_id}><input type="checkbox" disabled={source.revoked} checked={draft.sources!.source_ids.includes(source.source_id)} onChange={event => patch({ sources: { source_ids: event.target.checked ? [...draft.sources!.source_ids, source.source_id] : draft.sources!.source_ids.filter(id => id !== source.source_id) } })} />Device {source.installation_id.slice(0, 8)} · Collection {source.collection_epoch.slice(0, 8)}{source.revoked ? ' (revoked)' : ''}</label>)}{sourceLimit && <p>Only the first 200 sources are shown.</p>}</fieldset>}
      <fieldset className="space-y-2"><legend>Requested data access</legend>{LOCATION_TRIGGERS.includes(draft.event_type)
        ? <p>Location: visits, addresses and saved places (required).</p>
        : draft.event_type === 'workout.completed'
        ? <><p>Health: the workouts you allow agents to read (required).</p><label className="flex gap-2"><input type="checkbox" checked={draft.data_access.scopes.includes('location.read')} onChange={event => patch({ data_access: { ...draft.data_access, scopes: event.target.checked ? ['health.read', 'location.read'] : ['health.read'] } })} />Include location samples recorded during the workout</label></>
        : draft.event_type === 'initiative' ? <p>Only the Google accounts and Bud conversation history selected above.</p>
        : draft.notification ? <p>Uses the saved reminder instructions. Sending a reminder does not grant computer tools or additional data access.</p>
        : draft.event_type === 'schedule'
        ? <>{(['contacts.read', 'location.read', 'health.read'] as const).map(scope => <label key={scope} className="flex gap-2"><input type="checkbox" checked={draft.data_access.scopes.includes(scope)} onChange={event => patch({ data_access: { ...draft.data_access, scopes: event.target.checked ? [...draft.data_access.scopes, scope] : draft.data_access.scopes.filter(value => value !== scope) } })} />{scope === 'contacts.read' ? 'Contacts' : scope === 'health.read' ? 'Health (workouts and sleep you allow agents to read)' : 'Location at collected precision'}</label>)}<p className="text-sm">Leave all unchecked if the instructions need no personal data.</p></>
        : <><p>Contact names, organizations, phone numbers and emails.</p><label className="flex gap-2"><input type="checkbox" checked={draft.data_access.scopes.includes('location.read')} onChange={event => patch({ data_access: { ...draft.data_access, scopes: event.target.checked ? ['contacts.read', 'location.read'] : ['contacts.read'] } })} />Include location at collected precision</label></>}<label className="block">History (days)<input className={field} type="number" required min={1} max={draft.event_type === 'initiative' ? 30 : 3650} value={draft.data_access.history_days} onChange={event => patch({ data_access: { ...draft.data_access, history_days: Number(event.target.value) } })} /></label></fieldset>
      <label className="block">Expire unstarted work after (seconds)<input className={field} type="number" required min={60} max={86400} value={draft.latest_start_seconds} onChange={event => patch({ latest_start_seconds: Number(event.target.value) })} /></label>
      <label className="block">{draft.event_type === 'initiative' ? 'Maximum opportunity checks per 24 hours' : 'Maximum invocations per 24 hours'}<input className={field} type="number" required min={1} max={100} value={draft.max_invocations_per_day} onChange={event => patch({ max_invocations_per_day: Number(event.target.value) })} /></label>
      <p className="text-sm text-muted-foreground">{draft.notification || draft.event_type === 'initiative' ? 'Messages use the selected cloud model. Saving a draft does not enable messages.' : 'Waits for the selected Bud and model; no automatic cloud fallback. Saving a draft does not authorize execution.'}</p>
      </details>
      <button className={button} type="submit">{saving ? 'Saving…' : 'Save draft'}</button>
    </fieldset></form>
    {detail && <section className="space-y-3 rounded border p-4" aria-label="Activation review">
      <h3 className="font-semibold">Activate saved draft</h3>
      <p className="whitespace-pre-wrap">{detail.draft.instruction}</p>
      <p>Bud: {buds.find(bud => bud.bud_id === detail.draft.bud_id)?.name ?? detail.draft.bud_id} · Model: {detail.draft.model_mode === 'explicit' ? detail.draft.model : 'Inherited'} · Currently {detail.draft_model_resolution?.model ?? 'unavailable'}</p>
      <p>{detail.draft.notification ? 'Messages appear in your Text Bud conversation, independently of pending chat approvals' : detail.draft.target.mode === 'new_thread' ? 'New conversation per invocation' : `Existing conversation: ${threads.find(thread => thread.thread_id === (detail.draft.target as { thread_id: string }).thread_id)?.title ?? (detail.draft.target as { thread_id: string }).thread_id}`}</p>
      <p>Trigger: {describeTrigger(detail.draft, placeNames)}</p>
      {detail.draft.sources && <p>{detail.draft.sources.source_ids.length ? `Selected contact sources: ${detail.draft.sources.source_ids.length} (shown above)` : 'All contact sources'}</p>}
      <p>Data: {detail.draft.event_type === 'initiative' ? 'Selected Google sources and optional Bud chat history below' : dataSummary(detail.draft.data_access)}</p>
      <InitiativeScopeSummary initiative={detail.draft.initiative} notification={detail.draft.notification} />
      <p>Maximum {detail.draft.max_invocations_per_day} invocations per 24 hours · Expire unstarted work after {detail.draft.latest_start_seconds} seconds</p>
      <p className="text-sm">{detail.draft.event_type === 'initiative' ? 'New updates and useful follow-ups after activation. Existing data establishes context without sending a backlog. Bud may stay quiet or defer until a helpful moment.'
        : detail.draft.event_type === 'schedule' ? 'Scheduled times after activation only. Missed runs are not caught up; only the latest one runs if it is still within the expiry.'
        : detail.draft.event_type === 'workout.completed' ? 'Workouts recorded after activation only, usually within an hour or two. The initial health import never triggers it.'
        : detail.draft.event_type === 'visit.ended' ? 'Visits that end after activation. iOS reports visits a few minutes after they end, and the phone may upload later still.'
        : LOCATION_TRIGGERS.includes(detail.draft.event_type) ? "Arrivals and departures after activation. With Allow all the time, Bud watches your 20 nearest places and usually reacts within a minute or two; departures wait 3 minutes in case you come straight back. Otherwise it relies on iOS visit reports, a few minutes late. Being at a place when it's saved doesn't trigger it."
        : 'New contact observations after activation only. Initial imports and existing contacts are not processed by this action.'}</p>
      <label className="flex items-start gap-2"><input type="checkbox" checked={acknowledged} disabled={saving} onChange={event => setAcknowledged(event.target.checked)} />{detail.draft.event_type === 'initiative'
        ? 'Allow Bud to check these sources and text useful updates to my verified conversation. This only enables notification decisions.'
        : detail.draft.notification ? 'Allow Bud to generate reminders from these saved instructions and text my verified conversation.'
        : 'Allow this Bud and selected model to run these saved instructions automatically with normal terminal access.'}</label>
      {JSON.stringify(draft) !== JSON.stringify(detail.draft) && <p>Save or reload your draft edits before activating.</p>}
      {!activationEnabled && <p>Activation is not available yet.</p>}
      <button className={button} disabled={saving || !activationEnabled || !acknowledged || JSON.stringify(draft) !== JSON.stringify(detail.draft)} onClick={() => void mutate(false, true)}>Activate automation</button>
    </section>}
    {detail?.active && <details className="rounded border p-3"><summary>Active revision {detail.active.revision}</summary><p className="whitespace-pre-wrap py-2">{detail.active.definition.instruction}</p><p>{detail.active.definition.model_mode === 'explicit' ? detail.active.definition.model : 'Inherited model'} · {detail.active.definition.target.mode.replaceAll('_', ' ')}</p><p>Draft edits do not change this revision.</p></details>}
    {detail && <section className="space-y-2 rounded border p-3"><h3 className="font-semibold">Pause automation</h3><label className="flex gap-2"><input type="checkbox" disabled={saving} checked={Boolean(detail.active?.definition.notification) || cancelPending} onChange={event => setCancelPending(event.target.checked)} />Also cancel queued work</label><label className="flex gap-2"><input type="checkbox" disabled={saving} checked={Boolean(detail.active?.definition.notification) || cancelActive} onChange={event => setCancelActive(event.target.checked)} />Request cancellation of active runs</label><p className="text-sm">{detail.active?.definition.notification ? 'Pausing stops queued messages. A message already handed to the provider may still arrive.' : 'Commands may already have run or still be running. Cancellation does not undo their effects.'}</p><button className={button} disabled={saving || loading} onClick={() => void mutate(true)}>Pause</button></section>}
    {detail && detail.draft.event_type === 'contact.added' && (detail.active?.definition.event_type ?? 'contact.added') === 'contact.added' && <BootstrapControls detail={detail} sources={sources} grantVersion={grantVersion} enabled={activationEnabled} busy={saving || loading} refreshRule={() => setReload(value => value + 1)} />}
    {id !== 'new' && <DeliveryHistory id={id} refresh={reload} />}
    {detail && <button className={`${button} text-destructive`} disabled={saving || loading} onClick={() => void mutate(false, false, true)}>Delete automation</button>}
  </section>
}

function DeliveryHistory({ id, refresh }: { id: string; refresh: number }) {
  const [page, setPage] = useState<{ items: Delivery[]; next_cursor: string | null } | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setPage(null); setError(false)
    apiFetchJson<{ items: Delivery[]; next_cursor: string | null }>(`/api/automations/${encodeURIComponent(id)}/deliveries?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setPage(result) }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [id, cursor, refresh])
  return <section className="space-y-2"><h3 className="font-semibold">Delivery history</h3>{error ? <p role="alert">Could not load history.</p> : !page ? <p>Loading…</p> : !page.items.length ? <p>No deliveries yet.</p> : page.items.map(delivery => <div className="border-b py-2" key={delivery.delivery_id}><p>{(delivery.invocation?.status ?? delivery.status).replaceAll('_', ' ')} · {delivery.scheduled_for ? `Scheduled for ${new Date(delivery.scheduled_for).toLocaleString()}` : new Date(delivery.created_at).toLocaleString()}</p>{(delivery.invocation?.outcome_code ?? delivery.outcome_code) && <p>{(delivery.invocation?.outcome_code ?? delivery.outcome_code)?.replaceAll('_', ' ')}</p>}{delivery.invocation?.model && <p className="text-sm">{delivery.invocation.model}</p>}{delivery.invocation?.model_resolution?.warning && <p className="text-amber-700">{delivery.invocation.model_resolution.warning}</p>}{delivery.invocation && (delivery.notification_channel !== 'imessage' || delivery.notification_thread_id) && <Link className="underline" to="/$budId/$threadId" params={{ budId: delivery.invocation.bud_id, threadId: delivery.notification_thread_id ?? delivery.invocation.thread_id }}>Open conversation</Link>}</div>)}{page?.next_cursor && <button className={button} onClick={() => setCursor(page.next_cursor)}>Next page</button>}{cursor && <button className={button} onClick={() => setCursor(null)}>First page</button>}</section>
}

type BootstrapReceipt = { bootstrap_id: string; revision: number; member_count: number; group_count: number; status: string; created_at: string }
type BootstrapPreview = { member_count: number; group_count: number; revision: number; snapshot_frozen: false }
function BootstrapControls({ detail, sources, grantVersion, enabled, busy, refreshRule }: {
  detail: Detail; sources: Source[]; grantVersion: number; enabled: boolean; busy: boolean; refreshRule: () => void
}) {
  const [useDraft, setUseDraft] = useState(!detail.active)
  const [search, setSearch] = useState('')
  const [sourceIds, setSourceIds] = useState<string[]>([])
  const [maximum, setMaximum] = useState(100)
  const [mode, setMode] = useState<'batched' | 'per_contact'>('batched')
  const [exclude, setExclude] = useState(true)
  const [ack, setAck] = useState(false)
  const [repeatAck, setRepeatAck] = useState(false)
  const [standingAck, setStandingAck] = useState(false)
  const [preview, setPreview] = useState<{ value: BootstrapPreview; identity: string } | null>(null)
  const [pending, setPending] = useState<{ url: string; body: string } | null>(null)
  const [working, setWorking] = useState(false)
  const [message, setMessage] = useState('')
  const [refresh, setRefresh] = useState(0)
  const alive = useRef(true)
  const flight = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const definition = useDraft ? detail.draft : detail.active?.definition
  const base = `/api/automations/${encodeURIComponent(detail.automation_id)}`
  const input = { expected_version: detail.version, expected_grant_version: grantVersion, use_draft: useDraft,
    sources: { source_ids: sourceIds }, search, max_contacts: maximum, mode, exclude_previously_delivered: exclude }
  const identity = JSON.stringify(input)
  useEffect(() => { setAck(false); setRepeatAck(false); setStandingAck(false) }, [identity])
  const ready = preview?.identity === identity && ack && (exclude || repeatAck) && (!useDraft || standingAck)
  const execute = async (capture: boolean) => {
    if (flight.current || busy || (!pending && capture && (!enabled || !ready))) return
    flight.current = true; setWorking(true); setMessage('')
    let request = pending
    if (!capture) { setAck(false); setRepeatAck(false); setStandingAck(false); request = { url: `${base}/bootstrap/preview`, body: identity } }
    else if (!request) {
      const bootstrap = { expected_version: detail.version, idempotency_key: crypto.randomUUID(), acknowledge_existing_contacts: true,
        sources: input.sources, search, max_contacts: maximum, mode, exclude_previously_delivered: exclude, acknowledge_repeated_actions: repeatAck }
      request = { url: `${base}/${useDraft ? 'activate-and-bootstrap' : 'bootstrap'}`, body: JSON.stringify(useDraft ? {
        activation: { expected_version: detail.version, expected_grant_version: grantVersion, acknowledge_standing_work: true }, bootstrap,
      } : bootstrap) }
      setPending(request)
    }
    try {
      if (!request) return
      if (capture) {
        const receipt = await apiFetchJson<BootstrapReceipt>(request.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: request.body })
        if (!alive.current) return
        setPending(null); setPreview(null); setAck(false); setStandingAck(false); setRepeatAck(false)
        setMessage(`Captured ${receipt.member_count} contacts in ${receipt.group_count} groups.`)
        setRefresh(value => value + 1); refreshRule()
      } else {
        const value = await apiFetchJson<BootstrapPreview>(request.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: request.body })
        if (alive.current) setPreview({ value, identity })
      }
    } catch (error) {
      if (!alive.current) return
      if (capture && isApiError(error) && error.status < 500) setPending(null)
      setMessage(isApiError(error, 409) ? 'Saved settings or permissions changed. Reload the rule before continuing.'
        : capture ? 'Could not confirm capture. Retry the original request or check request history before starting more work.' : 'Could not preview. Check data permissions and reload the rule.')
    } finally { flight.current = false; if (alive.current) setWorking(false) }
  }
  return <section className="space-y-4 rounded border p-4" aria-label="Existing contact processing">
    <h3 className="font-semibold">Process existing contacts</h3>
    <p>Explicitly run this automation for a bounded set of existing contacts. Previewing does not start work.</p>
    {message && <p role="status">{message}</p>}
    <fieldset disabled={working || busy || Boolean(pending)} className="space-y-3">
      <label className="block">Instructions to use<select className={field} value={useDraft ? 'draft' : 'active'} onChange={event => setUseDraft(event.target.value === 'draft')}>
        <option value="draft">Activate saved draft and process existing contacts</option>{detail.active && <option value="active">Use active revision {detail.active.revision}</option>}
      </select></label>
      <label className="block">Search contacts<input className={field} maxLength={200} value={search} onChange={event => setSearch(event.target.value)} /></label>
      <fieldset><legend>Sources (none selected means all permitted sources)</legend>{sources.map(source => <label key={source.source_id} className="flex gap-2">
        <input type="checkbox" disabled={source.revoked && !sourceIds.includes(source.source_id)} checked={sourceIds.includes(source.source_id)} onChange={event => setSourceIds(current => event.target.checked ? [...current, source.source_id] : current.filter(id => id !== source.source_id))} />Device {source.installation_id.slice(0, 8)} · {source.collection_epoch.slice(0, 8)}{source.revoked ? ' (revoked)' : ''}
      </label>)}</fieldset>
      <label className="block">Maximum contacts<input className={field} type="number" min={1} max={1000} value={maximum} onChange={event => setMaximum(Number(event.target.value))} /></label>
      <label className="block">Grouping<select className={field} value={mode} onChange={event => setMode(event.target.value as typeof mode)}><option value="batched">Up to 25 contacts per invocation</option><option value="per_contact">One invocation per contact</option></select></label>
      <label className="flex gap-2"><input type="checkbox" checked={exclude} onChange={event => setExclude(event.target.checked)} />Exclude contacts already scheduled for this revision</label>
      <button className={button} disabled={!definition || maximum < 1 || maximum > 1000 || sourceIds.length > 32} onClick={() => void execute(false)}>Preview contacts</button>
      {preview?.identity === identity && definition && <div className="space-y-2">
        <p>{preview.value.member_count} contacts · {preview.value.group_count} invocations · Revision {preview.value.revision}. Counts may change before capture.</p>
        <p className="whitespace-pre-wrap">{definition.instruction}</p>
        <p>Bud: {definition.bud_id} · Model: {definition.model_mode === 'explicit' ? definition.model : 'Inherited'}</p>
        <p>{definition.target.mode === 'new_thread' ? 'New conversation per invocation' : `Existing conversation: ${definition.target.thread_id}`}</p>
        <p>{dataSummary(definition.data_access)} · Maximum {definition.max_invocations_per_day} invocations per day · Unstarted work expires after {definition.latest_start_seconds} seconds</p>
        <label className="flex gap-2"><input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)} />Run these instructions for the selected existing contacts.</label>
        {!exclude && <label className="flex gap-2"><input type="checkbox" checked={repeatAck} onChange={event => setRepeatAck(event.target.checked)} />I understand this may repeat previous actions.</label>}
        {useDraft && <label className="flex gap-2"><input type="checkbox" checked={standingAck} onChange={event => setStandingAck(event.target.checked)} />Also activate this saved draft for future contact observations, with normal Bud terminal access.</label>}
      </div>}
      {!enabled && <p>Starting automated work is not available yet.</p>}
      <button className={button} disabled={!ready || !enabled} onClick={() => void execute(true)}>{useDraft ? 'Activate and process existing contacts' : 'Process existing contacts'}</button>
    </fieldset>
    {pending && <button className={button} disabled={working || busy} onClick={() => void execute(true)}>Retry original request</button>}
    <BootstrapHistory id={detail.automation_id} refresh={refresh} />
  </section>
}

function BootstrapHistory({ id, refresh }: { id: string; refresh: number }) {
  const [page, setPage] = useState<{ items: BootstrapReceipt[]; next_cursor: string | null } | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController(); setError(false); setPage(null)
    apiFetchJson<{ items: BootstrapReceipt[]; next_cursor: string | null }>(`/api/automations/${encodeURIComponent(id)}/bootstrap?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setPage(value) }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [id, cursor, refresh, reload])
  return <section className="space-y-2"><h4 className="font-semibold">Existing-contact requests</h4><button className={button} onClick={() => { setCursor(null); setReload(value => value + 1) }}>Refresh requests</button>
    {error ? <p role="alert">Could not load requests.</p> : !page ? <p>Loading…</p> : !page.items.length ? <p>No requests yet.</p> : page.items.map(item => <button className="block w-full border-b py-2 text-left" key={item.bootstrap_id} onClick={() => setSelected(item.bootstrap_id)}>{new Date(item.created_at).toLocaleString()} · {item.member_count} contacts · Revision {item.revision} · View progress</button>)}
    {page?.next_cursor && <button className={button} onClick={() => setCursor(page.next_cursor)}>Next requests</button>}
    {selected && <BootstrapProgress key={selected} id={id} requestId={selected} />}
  </section>
}

function BootstrapProgress({ id, requestId }: { id: string; requestId: string }) {
  type Progress = { request_status: string; settled: boolean; group_count: number; settled_group_count: number; counts: Record<string, number>; next_after: number | null;
    items: { group_index: number; status: string; outcome_code: string | null; thread_id: string | null; bud_id: string | null; cancel_requested_at: string | null }[] }
  const [progress, setProgress] = useState<Progress | null>(null)
  const [after, setAfter] = useState(-1)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState('')
  const [canceling, setCanceling] = useState(false)
  const alive = useRef(true); const flight = useRef(false)
  const base = `/api/automations/${encodeURIComponent(id)}/bootstrap/${encodeURIComponent(requestId)}`
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    const controller = new AbortController(); setError(''); setProgress(null)
    apiFetchJson<Progress>(`${base}/progress?limit=25&after=${after}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setProgress(value) }).catch(() => { if (!controller.signal.aborted) setError('Could not load progress.') })
    return () => controller.abort()
  }, [base, after, reload])
  const cancel = async () => {
    if (flight.current) return
    flight.current = true; setCanceling(true)
    try { await apiFetchJson(`${base}/cancel`, { method: 'POST' }); if (alive.current) setReload(value => value + 1) }
    catch { if (alive.current) setError('Could not confirm cancellation. Refresh or retry.') }
    finally { flight.current = false; if (alive.current) setCanceling(false) }
  }
  return <section className="space-y-2 rounded border p-3"><h4 className="font-semibold">Request progress</h4><button className={button} onClick={() => setReload(value => value + 1)}>Refresh progress</button>
    {error && <p role="alert">{error}</p>}{progress && <><p>{progress.settled_group_count} of {progress.group_count} groups settled{progress.request_status === 'canceled' ? ' · Cancellation requested' : ''}</p>
      <p>{Object.entries(progress.counts).map(([state, count]) => `${count} ${state.replaceAll('_', ' ')}`).join(' · ')}</p>
      {progress.items.map(item => <div className="border-b py-2" key={item.group_index}><p>Group {item.group_index + 1} · {item.status.replaceAll('_', ' ')}{item.cancel_requested_at ? ' · Cancellation requested' : ''}</p>{item.outcome_code && <p>{item.outcome_code.replaceAll('_', ' ')}</p>}{item.bud_id && item.thread_id && <Link className="underline" to="/$budId/$threadId" params={{ budId: item.bud_id, threadId: item.thread_id }}>Open conversation</Link>}</div>)}
      {progress.next_after !== null && <button className={button} onClick={() => setAfter(progress.next_after!)}>Next groups</button>}{after !== -1 && <button className={button} onClick={() => setAfter(-1)}>First groups</button>}
      {!progress.settled && <><p>Cancellation does not undo actions or prove terminal commands have stopped.</p><button className={button} disabled={canceling} onClick={() => void cancel()}>Cancel this request</button></>}
    </>}
  </section>
}

function ScheduleFields({ schedule, onChange }: { schedule: ApiAutomationSchedule; onChange: (schedule: ApiAutomationSchedule) => void }) {
  return <fieldset className="space-y-2"><legend>Schedule</legend>
    <label className="block">Time<input className={field} type="time" required value={schedule.local_time} onChange={event => onChange({ ...schedule, local_time: event.target.value.slice(0, 5) })} /></label>
    <div className="flex flex-wrap gap-3" role="group" aria-label="Days">{WEEKDAYS.map(day => <label key={day.value} className="flex gap-1"><input type="checkbox" checked={schedule.weekdays.includes(day.value)}
      onChange={event => onChange({ ...schedule, weekdays: event.target.checked ? [...schedule.weekdays, day.value].sort((a, b) => a - b) : schedule.weekdays.filter(value => value !== day.value) })} />{day.short}</label>)}</div>
    {!schedule.weekdays.length && <p role="alert">Choose at least one day.</p>}
    <label className="block">Timezone<input className={field} required maxLength={64} value={schedule.timezone} onChange={event => onChange({ ...schedule, timezone: event.target.value })} /></label>
    <p className="text-sm text-muted-foreground">Runs at this local time. If a run is missed, only the latest one runs, and only within the expiry below.</p>
  </fieldset>
}

function WorkoutFields({ filter, maxAge, onChange }: { filter: ApiWorkoutFilter; maxAge: number; onChange: (filter: ApiWorkoutFilter, maxAge: number) => void }) {
  return <fieldset className="space-y-2"><legend>Workout</legend>
    <p className="text-sm">Leave all types unchecked to run after any workout.</p>
    <div className="flex flex-wrap gap-3" role="group" aria-label="Workout types">{WORKOUT_ACTIVITIES.map(activity => <label key={activity} className="flex gap-1"><input type="checkbox" checked={filter.activity_types.includes(activity)}
      onChange={event => onChange({ ...filter, activity_types: event.target.checked ? [...filter.activity_types, activity] : filter.activity_types.filter(value => value !== activity) }, maxAge)} />{activityLabel(activity)}</label>)}</div>
    <label className="block">Minimum duration (minutes)<input className={field} type="number" min={0} max={1440} value={filter.min_duration_minutes} onChange={event => onChange({ ...filter, min_duration_minutes: Number(event.target.value) }, maxAge)} /></label>
    <label className="block">Skip workouts older than (hours)<input className={field} type="number" min={1} max={168} value={Math.round(maxAge / 3600)} onChange={event => onChange(filter, Math.max(300, Number(event.target.value) * 3600))} /></label>
    <p className="text-sm text-muted-foreground">iOS delivers new workouts to Bud about hourly, so runs usually start within an hour or two of finishing.</p>
  </fieldset>
}

/** Places and timing for arrive, leave and visit-ended triggers. */
function LocationFields({ draft, places, onChange }: { draft: Definition; places: ApiPlace[] | null; onChange: (patch: Partial<Definition>) => void }) {
  const ended = draft.event_type === 'visit.ended'
  const ids = (ended ? draft.visit_filter?.place_ids : draft.place_trigger?.place_ids) ?? []
  const maxAge = draft.max_event_age_seconds ?? (ended ? 21600 : 3600)
  const setIds = (next: string[]) => onChange(ended ? { visit_filter: { min_duration_minutes: 0, ...draft.visit_filter, place_ids: next } } : { place_trigger: { place_ids: next } })
  const known = new Set((places ?? []).map(place => place.id))
  return <fieldset className="space-y-2"><legend>Places</legend>
    <p className="text-sm">{ended ? 'Leave all unchecked to run after a visit anywhere.' : 'Choose at least one place.'} Manage places on the <Link to="/data/location">Location</Link> page.</p>
    {!places ? <p>Loading places…</p> : !places.length && <p>No saved places yet. Save one from a visit on the Location page.</p>}
    <div className="flex flex-wrap gap-3" role="group" aria-label="Places">
      {(places ?? []).map(place => <label key={place.id} className="flex gap-1"><input type="checkbox" checked={ids.includes(place.id)}
        onChange={event => setIds(event.target.checked ? [...ids, place.id] : ids.filter(id => id !== place.id))} />{place.name}</label>)}
      {places && ids.filter(id => !known.has(id)).map(id => <label key={id} className="flex gap-1"><input type="checkbox" checked onChange={() => setIds(ids.filter(value => value !== id))} />Deleted place</label>)}
    </div>
    {!ended && !ids.length && <p role="alert">Choose at least one place.</p>}
    {ended && draft.visit_filter && <label className="block">Minimum stay (minutes)<input className={field} type="number" min={0} max={1440} value={draft.visit_filter.min_duration_minutes}
      onChange={event => onChange({ visit_filter: { ...draft.visit_filter!, min_duration_minutes: Number(event.target.value) } })} /></label>}
    <label className="block">Skip events older than (minutes)<input className={field} type="number" min={5} max={10080} value={Math.round(maxAge / 60)}
      onChange={event => onChange({ max_event_age_seconds: Math.max(300, Number(event.target.value) * 60) })} /></label>
    <p className="text-sm text-muted-foreground">{ended ? 'iOS reports visits a few minutes after they end, and the phone may upload later still.' : "With Allow all the time, Bud watches your 20 nearest places and usually reacts within a minute or two; departures wait 3 minutes in case you come straight back. Otherwise it relies on iOS visit reports, a few minutes late. Being at a place when it's saved doesn't trigger it."}</p>
  </fieldset>
}
