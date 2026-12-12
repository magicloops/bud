import { useCallback, useEffect, useId, useState } from 'react'
import { Check, Copy, Loader2 } from 'lucide-react'
import { Dialog } from '@/components/ui/dialog'
import { ACTION_BUTTON, DESTRUCTIVE_BUTTON, FIELD_INPUT, FIELD_LABEL, PRIMARY_BUTTON } from '@/components/ui/dialog-styles'
import type {
  ApiCreateShareResponse,
  ApiProxiedSite,
  ApiProxiedSiteShare,
  ApiProxiedSiteSharesResponse,
  ApiShareDataAccess,
} from '@/lib/api-types'
import { apiFetchJson, isApiError } from '@/lib/transport'
import { cn } from '@/lib/utils'
import { acknowledgedKeyIds, hasQueryOrFragment, landingPathOf } from './share-web-view-state'

const HOUR = 60 * 60
const NEVER = 'never'
const DEFAULT_EXPIRY = String(24 * HOUR)
const EXPIRY_OPTIONS = [
  { value: String(HOUR), label: '1 hour' },
  { value: DEFAULT_EXPIRY, label: '24 hours' },
  { value: String(7 * 24 * HOUR), label: '7 days' },
  { value: String(30 * 24 * HOUR), label: '30 days' },
  { value: NEVER, label: 'Until revoked' },
]

type ShareWebViewDialogProps = {
  site: ApiProxiedSite
  /** The page the owner had open in the web view when the dialog was opened. */
  path?: string
  onClose: () => void
}

/**
 * Make and manage the share links for one web view (plan/web-view-sharing). A link
 * is shown once, when it is made.
 */
export function ShareWebViewDialog({ site, path, onClose }: ShareWebViewDialogProps) {
  const ids = { label: useId(), expiry: useId(), people: useId(), ack: useId(), landing: useId() }
  const base = `/api/proxied-sites/${site.proxied_site_id}/shares`
  const [data, setData] = useState<ApiProxiedSiteSharesResponse | null>(null)
  const [label, setLabel] = useState('')
  // Where the link opens: the path of the page the owner has open, shown and editable.
  const [landing, setLanding] = useState(() => landingPathOf(path))
  const [expiry, setExpiry] = useState(DEFAULT_EXPIRY)
  const [worksOnce, setWorksOnce] = useState(true)
  const [people, setPeople] = useState('5')
  const [noLimit, setNoLimit] = useState(false)
  // The exact keys the owner ticked the box for, on this site. Not a yes/no: if the
  // app is given another key while the dialog is open, the tick no longer covers it.
  const [ack, setAck] = useState<{ siteId: string; keyIds: string[] } | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const next = await apiFetchJson<ApiProxiedSiteSharesResponse>(base, { redirectOnUnauthorized: false })
      setData(next)
    } catch (err) {
      setError(describeError(err))
    }
  }, [base])

  useEffect(() => {
    void load()
  }, [load])

  const dataAccess = data?.data_access ?? []
  const hasData = dataAccess.length > 0
  const verified = site.app_identity?.state === 'verified'
  const blocked = hasData && !verified
  const address = `${site.target_host === '::1' ? '[::1]' : site.target_host}:${site.target_port}`
  const expectedTarget = {
    machine_id: site.machine_id,
    target_host: site.target_host,
    target_port: site.target_port,
    app_id: site.app_identity?.app_id ?? null,
    generation: site.app_identity?.generation ?? null,
  }
  const target = `${data?.machine_name || site.machine_id} · ${address}`
  const keyIds = dataAccess.map((item) => item.key_id)
  // What is sent is what was ticked, never what the list shows now.
  const acknowledgedKeys = acknowledgedKeyIds(ack, site.proxied_site_id, keyIds) ?? []
  const acknowledged = acknowledgedKeyIds(ack, site.proxied_site_id, keyIds) !== null
  const peopleCount = Number(people)
  const peopleValid = Number.isInteger(peopleCount) && peopleCount >= 1 && peopleCount <= 100
  const canCreate = Boolean(data) && !blocked && label.trim().length > 0 && (!hasData || acknowledged) &&
    (worksOnce || noLimit || peopleValid) && !busy

  /** The server refused because what the app can read changed: show it, and ask again. */
  const dataAccessChanged = (err: unknown) => {
    if (isApiError(err, 409) && isDataAccessBody(err.body)) {
      setData((current) => current && { ...current, data_access: (err.body as { data_access: ApiShareDataAccess[] }).data_access })
      setAck(null)
    }
  }

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const created = await apiFetchJson<ApiCreateShareResponse>(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirectOnUnauthorized: false,
        body: JSON.stringify({
          label: label.trim(),
          expected_target: expectedTarget,
          expires_in_seconds: expiry === NEVER ? null : Number(expiry),
          max_sessions: worksOnce ? 1 : noLimit ? null : peopleCount,
          data_access_ack: acknowledgedKeys,
          landing_path: landingPathOf(landing),
        }),
      })
      setLink(created.link)
      setCopied(false)
      setLabel('')
      await load()
    } catch (err) {
      dataAccessChanged(err)
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  const act = async (path: string, init: RequestInit) => {
    setBusy(true)
    setError(null)
    try {
      await apiFetchJson(path, { ...init, redirectOnUnauthorized: false })
      await load()
    } catch (err) {
      dataAccessChanged(err)
      setError(describeError(err))
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!link) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
    } catch {
      setError('Copy failed. Select the link and copy it.')
    }
  }

  const shares = data?.shares ?? []
  // The server's count of links that can still be revoked, not what this list happens to show.
  const liveCount = data?.live_count ?? 0
  const neverExpires = expiry === NEVER
  // Other web views of the same app with links that still work: revoking here leaves those.
  const otherWebViews = data?.other_web_views ?? []
  const otherLinks = otherWebViews.reduce((sum, view) => sum + view.live_count, 0)

  return (
    <Dialog title="Share this web view" onClose={onClose} className="max-w-lg">
      <div className="flex flex-col gap-4 text-sm">
        {/* Which web view: the one behind the dialog may have changed since it was opened. */}
        <div className="break-words">
          <p className="font-semibold">{target}</p>
          <p className="text-xs text-muted-foreground">{site.display_name} · {site.endpoint_host}</p>
        </div>
        {!data && !error && (
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading
          </p>
        )}

        {link && (
          <div className="rounded-lg border-2 border-black bg-[var(--bud-accent-muted)]/30 p-3">
            <p className={FIELD_LABEL}>Your link</p>
            <div className="mt-1.5 flex gap-2">
              <input readOnly value={link} onFocus={(event) => event.target.select()} className={cn(FIELD_INPUT, 'mt-0 font-mono text-xs')} />
              <button type="button" onClick={() => void copy()} className={cn(PRIMARY_BUTTON, 'flex items-center gap-1')}>
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">This is the only time the link is shown. Copy it now.</p>
          </div>
        )}

        {blocked && (
          <p className="rounded-lg border border-amber-500 p-3">
            An app on this port has access to your personal data. Open the verified app to share it.
          </p>
        )}
        {data && !blocked && (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (canCreate) void create()
            }}
          >
            <label htmlFor={ids.label} className={FIELD_LABEL}>
              Who it's for
              <input
                id={ids.label}
                value={label}
                maxLength={80}
                onChange={(event) => setLabel(event.target.value)}
                placeholder="Sam"
                className={FIELD_INPUT}
              />
            </label>

            <label htmlFor={ids.landing} className={FIELD_LABEL}>
              Opens at
              <input
                id={ids.landing}
                value={landing}
                maxLength={1024}
                onChange={(event) => setLanding(event.target.value)}
                onBlur={() => setLanding(landingPathOf(landing))}
                className={cn(FIELD_INPUT, 'font-mono text-xs')}
              />
            </label>
            {(hasQueryOrFragment(path) || hasQueryOrFragment(landing)) && (
              <p className="-mt-2 text-xs text-muted-foreground">
                Only the path is used. Anything after ? or # is left out of the link.
              </p>
            )}

            <label htmlFor={ids.expiry} className={FIELD_LABEL}>
              Link lifetime
              <select
                id={ids.expiry}
                value={expiry}
                onChange={(event) => setExpiry(event.target.value)}
                className={FIELD_INPUT}
              >
                {EXPIRY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.value === NEVER
                      ? option.label
                      : `${option.label} (${formatDateTime(new Date(Date.now() + Number(option.value) * 1000))})`}
                  </option>
                ))}
              </select>
            </label>
            {neverExpires && (
              <p className="rounded-lg border-2 border-black bg-amber-100 p-3 text-amber-950 dark:bg-amber-500/20 dark:text-amber-50">
                <span className="font-semibold">This link has no time limit.</span>{' '}
                {verified
                  ? 'Revoke it when guests no longer need access.'
                  : <>If another service takes {address}, guests may reach it too. Revoke the link before reusing the port.</>}
              </p>
            )}

            <label className="flex items-center gap-2">
              <input type="checkbox" checked={worksOnce} onChange={(event) => setWorksOnce(event.target.checked)} />
              Works once in one browser
            </label>
            {worksOnce && (
              <p className="-mt-2 text-xs text-muted-foreground">
                The first browser keeps access after using the link. Other browsers can’t use it.
              </p>
            )}
            {!worksOnce && (
              <div className="flex flex-col gap-2 rounded-lg border-2 border-dashed border-black/40 p-3">
                <div className="flex items-center gap-2">
                  <label htmlFor={ids.people}>Up to</label>
                  <input
                    id={ids.people}
                    type="number"
                    min={1}
                    max={100}
                    value={people}
                    disabled={noLimit}
                    onChange={(event) => setPeople(event.target.value)}
                    className={cn(FIELD_INPUT, 'mt-0 w-20')}
                  />
                  <span>people or devices</span>
                </div>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={noLimit} onChange={(event) => setNoLimit(event.target.checked)} />
                  No limit
                </label>
                <p className="text-xs text-muted-foreground">The link can be forwarded: anyone who has it can use it until it runs out.</p>
              </div>
            )}

            {hasData && (
              <div className="rounded-lg border-2 border-black bg-amber-100 p-3 text-amber-950 dark:bg-amber-500/20 dark:text-amber-50">
                <p className="font-semibold">This app can read your personal data</p>
                <ul className="mt-1.5 list-disc pl-5">
                  {dataAccess.map((item) => (
                    <li key={item.key_id}>{describeDataAccess(item)}</li>
                  ))}
                </ul>
                <label htmlFor={ids.ack} className="mt-2 flex items-start gap-2">
                  <input
                    id={ids.ack}
                    type="checkbox"
                    checked={acknowledged}
                    onChange={(event) => setAck(event.target.checked ? { siteId: site.proxied_site_id, keyIds } : null)}
                    className="mt-1"
                  />
                  <span>Anyone with this link can see this data through the app.</span>
                </label>
              </div>
            )}

            <p className="text-xs text-muted-foreground">
              Guests can use the whole service, including forms and actions. The opening path only sets the first page.
            </p>
            <p className="text-xs text-muted-foreground">
              {verified ? 'Bud checks this app’s registered certificate on every new connection.' :
                <>You’re sharing whatever is running on port {site.target_port} at {address}.
                A restart or proxy change can expose a different service.</>}
            </p>

            <div className="flex justify-end">
              <button type="submit" disabled={!canCreate} className={PRIMARY_BUTTON}>
                {busy ? 'Working…' : 'Make link'}
              </button>
            </div>
          </form>
        )}

        {error && <p className="rounded-md border-2 border-destructive bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>}

        {otherLinks > 0 && (
          <div className="flex flex-col gap-2 rounded-lg border-2 border-black bg-amber-100 p-3 text-amber-950 dark:bg-amber-500/20 dark:text-amber-50">
            <p>
              <span className="font-semibold">This app is also shared from another web view.</span>{' '}
              {otherLinks === 1 ? '1 link there still works' : `${otherLinks} links there still work`}, and revoking
              links here does not end {otherLinks === 1 ? 'it' : 'them'}:
            </p>
            <ul className="list-disc pl-5">
              {otherWebViews.map((view) => (
                <li key={view.proxied_site_id}>
                  {view.display_name} · {view.endpoint_host} ({view.live_count})
                </li>
              ))}
            </ul>
            <div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void act(`${base}?scope=app`, { method: 'DELETE' })}
                className={DESTRUCTIVE_BUTTON}
              >
                Revoke every link to this app
              </button>
            </div>
          </div>
        )}

        {shares.length > 0 && (
          <div className="flex flex-col gap-2 border-t-2 border-black pt-3">
            <div className="flex items-center justify-between">
              <p className={FIELD_LABEL}>Links</p>
              {liveCount > 1 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(base, { method: 'DELETE' })}
                  className={DESTRUCTIVE_BUTTON}
                >
                  {otherLinks > 0 ? 'Revoke all on this web view' : 'Revoke all'}
                </button>
              )}
            </div>
            <ul className="flex flex-col gap-2">
              {shares.map((share) => (
                <ShareRow
                  key={share.share_id}
                  share={share}
                  target={target}
                  busy={busy}
                  canConfirm={!blocked && (!hasData || acknowledged)}
                  onRevoke={() => void act(`${base}/${share.share_id}`, { method: 'DELETE' })}
                  onConfirm={() =>
                    void act(`${base}/${share.share_id}/confirm`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ expected_target: expectedTarget, data_access_ack: acknowledgedKeys }),
                    })}
                />
              ))}
            </ul>
          </div>
        )}
      </div>
    </Dialog>
  )
}

function ShareRow({
  share,
  target,
  busy,
  canConfirm,
  onRevoke,
  onConfirm,
}: {
  share: ApiProxiedSiteShare
  target: string
  busy: boolean
  canConfirm: boolean
  onRevoke: () => void
  onConfirm: () => void
}) {
  const ended = share.state === 'revoked' || share.state === 'expired'
  const usage = share.first_used_at
    ? `Opened ${formatDateTime(new Date(share.first_used_at))}${share.first_used_by ? ` · ${share.first_used_by}` : ''}`
    : 'Not opened yet'
  const uses = share.max_sessions === 1
    ? null
    : share.max_sessions === null
      ? `${share.session_count} used, no limit`
      : `${share.session_count} of ${share.max_sessions} used`
  return (
    <li className={cn('rounded-lg border-2 border-black px-3 py-2', ended && 'opacity-60')}>
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate font-semibold">{share.label}</p>
        <span className="shrink-0 rounded border border-black px-1.5 py-0.5 font-mono text-[10px] uppercase">{STATE_LABELS[share.state]}</span>
      </div>
      <p className="text-xs text-muted-foreground">
        {usage}
        {uses ? ` · ${uses}` : ''}
      </p>
      <p className="text-xs text-muted-foreground">
        {target} · {share.landing_path && share.landing_path !== '/' ? `Opens at ${share.landing_path} · ` : ''}
        {ended
          ? share.state === 'revoked' ? 'Revoked' : 'Expired'
          : share.expires_at ? `Works until ${formatDateTime(new Date(share.expires_at))}` : 'Until revoked'}
      </p>
      {share.state === 'suspended' && (
        <p className="mt-1 text-xs">
          Access is paused. Check the app and its data permissions before resuming.
        </p>
      )}
      {!ended && (
        <div className="mt-2 flex gap-2">
          {share.state === 'suspended' && (
            <button type="button" disabled={busy || !canConfirm} onClick={onConfirm} className={ACTION_BUTTON}>
              Resume
            </button>
          )}
          <button type="button" disabled={busy} onClick={onRevoke} className={ACTION_BUTTON}>
            Revoke
          </button>
        </div>
      )}
    </li>
  )
}

const STATE_LABELS: Record<ApiProxiedSiteShare['state'], string> = {
  active: 'Active',
  used_up: 'Used',
  suspended: 'Paused',
  expired: 'Expired',
  revoked: 'Revoked',
}

const CONTACT_FIELDS: Record<string, string> = {
  names: 'names',
  organization: 'organizations',
  phones: 'phone numbers',
  emails: 'email addresses',
  postal_addresses: 'addresses',
  urls: 'links',
}

/** "Health: workouts, last 90 days", in plain words. */
function describeDataAccess(item: ApiShareDataAccess): string {
  const parts: string[] = []
  if (item.scopes.includes('health.read')) {
    parts.push(`Health: ${item.health_types.join(' and ') || 'records'}`)
  }
  if (item.scopes.includes('location.read')) {
    parts.push(item.location_precision === 'rounded_2_decimals' ? 'Location, to about 1 km' : 'Precise location')
  }
  if (item.scopes.includes('contacts.read')) {
    parts.push(`Contacts: ${item.contact_fields.map((field) => CONTACT_FIELDS[field] ?? field).join(', ')}`)
  }
  const what = parts.join('; ') || 'Personal data'
  const app = item.app_label ? `${item.app_label}: ` : ''
  return `${app}${what}, last ${item.history_days} ${item.history_days === 1 ? 'day' : 'days'}`
}

function isDataAccessBody(body: unknown): boolean {
  return typeof body === 'object' && body !== null && Array.isArray((body as { data_access?: unknown }).data_access)
}

function describeError(error: unknown): string {
  if (isApiError(error)) {
    const body = error.body as { message?: unknown } | null
    if (body && typeof body.message === 'string') return body.message
    return error.status === 404 ? 'This web view can no longer be shared.' : 'Something went wrong. Try again.'
  }
  return 'Something went wrong. Try again.'
}

function formatDateTime(date: Date): string {
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}
