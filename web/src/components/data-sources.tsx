import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { apiFetchJson } from '@/lib/transport'
import { accessActorName, accessGroupLine, accessOperation, accessOutcome, phoneNeedsAttention, phonePermission, readersSummary,
  SOURCE_COLLECTS, SOURCE_OFF_NOTE, sourceChangeLine, storedSummary,
  type AccessPage, type AccessThread, type DataSource, type DataSourcesDocument, type SourceChange } from '@/lib/data-sources'

const time = (value: string) => new Date(value).toLocaleString()
const BROWSE: Record<string, '/data/location' | '/data/health' | '/data/contacts'> = {
  location: '/data/location', health: '/data/health', contacts: '/data/contacts' }

/**
 * One card per data source: the account's switch, what Bud holds, each phone's iOS permission
 * as it last reported, and who can read. The switch is the account's; iOS permission is changed
 * on the phone.
 */
export function DataSources({ refresh, onChange }: { refresh: number; onChange?: () => void }) {
  const [document, setDocument] = useState<DataSourcesDocument | null>(null)
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState<string | null>(null)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    const controller = new AbortController()
    apiFetchJson<DataSourcesDocument>('/api/data/sources', { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setDocument(value); setMessage('') } })
      .catch(() => { if (!controller.signal.aborted) setMessage('Could not load data sources. Refresh to try again.') })
    return () => controller.abort()
  }, [refresh])
  const change = async (source: DataSource, enabled: boolean) => {
    if (saving) return
    setSaving(source.id); setMessage('')
    try {
      const next = await apiFetchJson<DataSource>(`/api/data/sources/${encodeURIComponent(source.id)}`, { method: 'PUT',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) })
      if (mounted.current) onChange?.()
      if (mounted.current) setDocument(current => current && { sources: current.sources.map(entry => entry.id === next.id ? next : entry) })
    } catch {
      if (mounted.current) setMessage(`Could not change ${source.label}. Showing the last confirmed setting.`)
    } finally { if (mounted.current) setSaving(null) }
  }
  if (!document) return <p role="status">{message || 'Loading data sources…'}</p>
  return <>
    {document.sources.map(source => <section key={source.id} aria-label={`${source.label} source`} className="rounded border p-4 text-sm space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">{source.label}</h2>
        <label className="flex items-center gap-2"><input type="checkbox" role="switch" checked={source.enabled} disabled={saving !== null}
          onChange={event => void change(source, event.target.checked)} />{source.enabled ? 'On' : 'Off'}</label>
      </div>
      <p>{SOURCE_COLLECTS[source.id] ?? ''}</p>
      {!source.enabled && <p className="text-muted-foreground">{SOURCE_OFF_NOTE}</p>}
      <p>{storedSummary(source)}{source.stored.last_received_at ? ` · Last received ${time(source.stored.last_received_at)}` : ''}
        {source.stored.first_at ? ` · Since ${new Date(source.stored.first_at).toLocaleDateString()}` : ''}</p>
      {source.enabled && (source.installations.length === 0
        ? <p className="text-muted-foreground">No phone has reported yet. Open Bud on your iPhone, then Data sources → {source.label}, to allow access there.</p>
        : source.installations.map((phone, index) => <p key={phone.installation_id} className={phoneNeedsAttention(phone) ? 'text-amber-600' : undefined}>
            Phone {index + 1}: {phonePermission(source.id, phone)} · reported {time(phone.reported_at)}</p>))}
      <p className="text-muted-foreground">{readersSummary(source)}</p>
      <RecentAccess source={source} />
      {BROWSE[source.id] && <Link to={BROWSE[source.id]} className="settings-action">Browse {source.label.toLowerCase()} →</Link>}
    </section>)}
    {message && <p role="alert">{message}</p>}
  </>
}

/** A link to the conversation a read happened in, when it still exists. */
function ThreadLink({ thread }: { thread: AccessThread | null }) {
  if (!thread?.exists || !thread.bud_id) return null
  return <Link to="/$budId/$threadId" params={{ budId: thread.bud_id, threadId: thread.id }} className="underline">{thread.title ?? 'Open conversation'}</Link>
}

/**
 * What read a source (the access log, plan phase 3): who read it in the last week, then on
 * request every read, newest first, and what changed about who may read it. Counts and times
 * only; the log holds no content.
 */
function RecentAccess({ source }: { source: DataSource }) {
  const [open, setOpen] = useState(false)
  const [changes, setChanges] = useState<SourceChange[] | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setError(false)
    apiFetchJson<{ changes: SourceChange[] }>(`/api/data/sources/${encodeURIComponent(source.id)}/changes`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setChanges(result.changes) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [source.id, open])
  const recent = source.recent_access ?? []
  return <div className="space-y-1">
    <h3 className="font-semibold">Read in the last week</h3>
    {recent.length === 0 ? <p className="text-muted-foreground">Nothing has read this in the last week.</p>
      : <ul className="space-y-1">{recent.map(group => <li key={`${group.actor.kind}:${group.actor.ref}:${group.thread?.id ?? ''}`}>
          {accessGroupLine(group)} · last {time(group.last_at)}{group.thread?.exists && <> · <ThreadLink thread={{ ...group.thread, title: 'Open' }} /></>}</li>)}</ul>}
    <button type="button" className="settings-action" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? 'Hide the full log' : 'Show every read and change'}</button>
    {open && <div className="space-y-2">
      <DataActivity source={source.id} />
      {error && <p role="alert">Could not load permission changes.</p>}
      {changes && changes.length > 0 && <>
        <h3 className="font-semibold">Permission changes</h3>
        <ul className="space-y-1">{changes.map((change, index) => <li key={index}>{time(change.at)} · {sourceChangeLine(change)}</li>)}</ul>
      </>}
    </div>}
  </div>
}

export function DataActivity({ source, appKey }: { source?: string; appKey?: string }) {
  const [expanded, setExpanded] = useState(!!source)
  const [caller, setCaller] = useState('')
  const [domain, setDomain] = useState('')
  const [outcome, setOutcome] = useState('')
  const [days, setDays] = useState('')
  const [refresh, setRefresh] = useState(0)
  const filters = new URLSearchParams()
  if (source || domain) filters.set('source', source || domain)
  if (appKey || caller) filters.set('actor_kind', appKey ? 'app' : caller)
  if (appKey) filters.set('actor_ref', appKey)
  if (outcome) filters.set('outcome', outcome)
  return <div className="space-y-3 text-sm">
    {!source && <button className="settings-action" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Hide activity' : appKey ? 'View app activity' : 'View data activity'}
    </button>}
    {expanded && <>
      <div className="flex flex-wrap items-center gap-3">
        {!source && <select aria-label="Source" value={domain} onChange={e => setDomain(e.target.value)}>
          <option value="">All sources</option><option value="contacts">Contacts</option><option value="location">Location</option><option value="health">Health</option>
        </select>}
        {!appKey && <select aria-label="Caller" value={caller} onChange={e => setCaller(e.target.value)}>
          <option value="">All callers</option><option value="agent">Buds</option><option value="automation">Automations</option>
          <option value="app">Apps</option><option value="processor">Outside services</option>
        </select>}
        <select aria-label="Outcome" value={outcome} onChange={e => setOutcome(e.target.value)}>
          <option value="">All outcomes</option><option value="ok">Successful</option><option value="failed">Denied or failed</option>
        </select>
        <select aria-label="Time" value={days} onChange={e => setDays(e.target.value)}>
          <option value="">All time</option><option value="1">Last day</option><option value="7">Last week</option><option value="30">Last 30 days</option>
        </select>
        <button className="underline" onClick={() => setRefresh(v => v + 1)}>Refresh</button>
      </div>
      <ActivityPage key={filters.toString() + ':' + days + ':' + refresh} query={filters.toString()} days={days} />
    </>}
  </div>
}

function ActivityPage({ query, days }: { query: string; days: string }) {
  const [from] = useState(() => days && new Date(Date.now() - Number(days) * 86400000).toISOString())
  const [page, setPage] = useState<AccessPage | null>(null)
  const [cursor, setCursor] = useState('')
  const [error, setError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams(query)
    if (from) params.set('from', from)
    if (cursor) params.set('cursor', cursor)
    apiFetchJson<AccessPage>(`/api/data/access?${params}`, { signal: controller.signal })
      .then(next => {
        if (!controller.signal.aborted) setPage(current => cursor && current
          ? { items: [...current.items, ...next.items], next_cursor: next.next_cursor } : next)
      }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [query, cursor, from])
  return <>
    {error ? <p role="alert">Could not load activity. Refresh to try again.</p>
      : !page ? <p role="status">Loading…</p> : !page.items.length && <p>No matching requests.</p>}
    {page?.items.map(entry => <details key={entry.id} className="border-t py-2">
      <summary className="cursor-pointer">{time(entry.at)} · {accessActorName(entry.actor)} · {accessOperation(entry.operation)} · {accessOutcome(entry)}</summary>
      <p>{(entry.sources ?? [entry.source]).join(' · ')} · {entry.actor.kind === 'app'
        ? 'App client reported ' + (entry.channel ?? 'unknown') : entry.channel ?? 'Unknown channel'}</p>
      {entry.thread?.exists && <ThreadLink thread={entry.thread} />}
      {entry.while_shared && <p>A share link was active. This does not show who saw the data.</p>}
      <dl className="break-all">{Object.entries({
        Request: entry.request_id ?? 'Unknown', Policy: entry.policy_version ?? 'Unknown', Caller: entry.actor.ref,
        Bud: entry.bud_id, [entry.actor.kind === 'app' ? 'Approved destination' : 'Machine']: entry.machine_id,
        Thread: entry.thread?.id, Invocation: entry.invocation_id, Terminal: entry.terminal_session_id,
        Automations: entry.automation_ids?.join(', '), From: entry.window?.from && time(entry.window.from),
        To: entry.window?.to && time(entry.window.to), Outcome: entry.outcome, Records: entry.record_count,
      }).map(([label, value]) => value != null && <div key={label} className="flex gap-2"><dt className="font-medium">{label}</dt><dd>{value}</dd></div>)}</dl>
    </details>)}
    {page?.next_cursor && <button type="button" className="settings-action" disabled={cursor === page.next_cursor}
      onClick={() => setCursor(page.next_cursor!)}>Show earlier</button>}
  </>
}
