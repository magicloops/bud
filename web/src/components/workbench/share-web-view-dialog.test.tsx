import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act } from 'react'
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiProxiedSite } from '@/lib/api-types'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
// The dialog listens for Escape on `window`.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: globalThis, addEventListener: () => {}, removeEventListener: () => {} })
const { WebViewPane } = await import('./web-view-pane')

const site = (id: string, name: string, port: number): ApiProxiedSite => ({
  proxied_site_id: id, machine_id: 'm1', display_name: name, slug: id, endpoint_host: `${id}.proxy.test`,
  view_url: `https://${id}.proxy.test/`, target_host: 'localhost', target_port: port, path: '/', access_policy: 'private_owner',
  enabled: true, state: 'ready', expires_at: '2027-01-01T00:00:00Z', disabled_at: null, last_accessed_at: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
})
const share = (id: string, siteId: string, label: string) => ({
  share_id: id, proxied_site_id: siteId, label, landing_path: '/', state: 'active', expires_at: null, max_sessions: null,
  session_count: 0, data_access_ack: [], suspended_at: null, revoked_at: null, revoked_reason: null, first_used_at: null,
  first_used_by: null, last_used_at: null, created_at: '2026-12-01T00:00:00Z',
})
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('')

/**
 * The share dialog belongs to the web view it was opened on. An agent can change
 * the thread's active web view while it is open; the dialog's link, list and
 * revoke actions must stay with the first.
 */
test('the share dialog stays with the web view it was opened on when the active one changes', async () => {
  const originals = { fetch: globalThis.fetch, error: console.error }
  const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = []
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const request = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(request)
    const siteId = /proxied-sites\/(site_[a-z])\/shares/.exec(request.url)?.[1] ?? ''
    if (request.method === 'POST') {
      return Promise.resolve(Response.json({ share: share('pss_new', siteId, 'Sam'), link: `https://${siteId}.proxy.test/__bud/share#token-of-${siteId}` }, { status: 201 }))
    }
    if (request.method === 'DELETE') return Promise.resolve(Response.json({ revoked: 2 }))
    return Promise.resolve(Response.json({
      shares: [share(`pss_1_${siteId}`, siteId, `First of ${siteId}`), share(`pss_2_${siteId}`, siteId, `Second of ${siteId}`)],
      machine_name: 'Studio Mac', live_count: 2, data_access: [], other_web_views: [],
    }))
  }) as typeof fetch
  console.error = () => {}
  const a = site('site_a', 'Dashboard', 3000)
  const b = site('site_b', 'Admin', 4000)
  const pane = (activeSite: ApiProxiedSite, activePath: string) => createElement(WebViewPane, {
    activePath, activeSite, errorMessage: null, iframeSrc: null, onDetach: () => {}, onOpenLocalApp: () => {},
    onOpenStandalone: () => {}, onReload: () => {}, onSelectSite: () => {}, sites: [a, b], status: 'ready' as never,
    transport: null, websocketTransport: null,
  })
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(pane(a, '/reports?invite=secret-code')) })
    await settle()
    const button = (label: string) => view.root.findAll((node) => node.type === 'button' && textOf(node).trim() === label)[0]
    const dialog = () => view.root.findAll((node) => node.props.role === 'dialog')[0]

    await act(async () => { view.root.findByProps({ 'aria-label': 'Share with someone' }).props.onClick() })
    await settle()
    assert.match(textOf(dialog()), /Dashboard · site_a\.proxy\.test/)
    // Opens at the page's path: its query is not offered, and is not sent.
    const landing = dialog().findAll((node) => node.type === 'input' && node.props.value === '/reports')
    assert.equal(landing.length, 1)
    assert.match(textOf(dialog()), /Anything after \? or # is left out/)
    assert.match(textOf(dialog()), /whatever is running on port 3000/)
    assert.match(textOf(dialog()), /Studio Mac · localhost:3000/)
    const expiry = dialog().findByType('select')
    assert.equal(expiry.props.value, '86400')
    await act(async () => { expiry.props.onChange({ target: { value: 'never' } }) })
    assert.match(textOf(dialog()), /If another service takes localhost:3000/)

    await act(async () => { dialog().findByProps({ placeholder: 'Sam' }).props.onChange({ target: { value: 'Sam' } }) })
    await act(async () => { button('Make link').props.onClick?.(); dialog().findByType('form').props.onSubmit({ preventDefault: () => {} }) })
    await settle()
    const made = requests.find((request) => request.method === 'POST')
    assert.match(made?.url ?? '', /proxied-sites\/site_a\/shares$/)
    assert.equal(made?.body?.landing_path, '/reports')
    assert.equal(made?.body?.expires_in_seconds, null)
    assert.equal(made?.body?.max_sessions, 1)
    assert.deepEqual(made?.body?.expected_target, {
      machine_id: 'm1', target_host: 'localhost', target_port: 3000,
    })
    assert.equal(JSON.stringify(made?.body).includes('secret-code'), false)

    // The agent opens another web view in the thread: the pane now shows B.
    await act(async () => { view.update(pane(b, '/')) })
    await settle()
    const text = textOf(dialog())
    assert.match(text, /Dashboard · site_a\.proxy\.test/)
    assert.equal(text.includes('Admin'), false)
    assert.match(text, /First of site_a/)
    assert.equal(text.includes('of site_b'), false)
    assert.equal(dialog().findAll((node) => node.type === 'input' && String(node.props.value).includes('token-of-site_a')).length, 1)
    assert.match(text, /port 3000/)

    // Revoke all, and one link's Revoke, go to A.
    requests.length = 0
    await act(async () => { button('Revoke all').props.onClick() })
    await settle()
    await act(async () => { button('Revoke').props.onClick() })
    await settle()
    const changes = requests.filter((request) => request.method !== 'GET')
    assert.equal(changes.length, 2)
    assert.equal(changes.every((request) => request.url.includes('/proxied-sites/site_a/')), true, JSON.stringify(changes))
    assert.equal(requests.some((request) => request.method !== 'GET' && request.url.includes('site_b')), false)
  } finally {
    await act(async () => { view?.unmount() })
    globalThis.fetch = originals.fetch
    console.error = originals.error
  }
})

test('links on another web view of the same app are shown, with a revoke for the whole app', async () => {
  const originals = { fetch: globalThis.fetch, error: console.error }
  const requests: Array<{ url: string; method: string }> = []
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET' })
    if (init?.method === 'DELETE') return Promise.resolve(Response.json({ revoked: 3 }))
    return Promise.resolve(Response.json({
      shares: [share('pss_1', 'site_a', 'Sam'), share('pss_2', 'site_a', 'Lee')], live_count: 2, data_access: [],
      other_web_views: [{ proxied_site_id: 'site_b', display_name: 'Same app', endpoint_host: 'site_b.proxy.test', live_count: 1 }],
    }))
  }) as typeof fetch
  console.error = () => {}
  const { ShareWebViewDialog } = await import('./share-web-view-dialog')
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(ShareWebViewDialog, { site: site('site_a', 'Dashboard', 3000), onClose: () => {} })) })
    await settle()
    const text = textOf(view.root)
    assert.match(text, /also shared from another web view/)
    assert.match(text, /1 link there still works/)
    assert.match(text, /Same app · site_b\.proxy\.test \(1\)/)
    const button = (label: string) => view.root.findAll((node) => node.type === 'button' && textOf(node).trim() === label)[0]
    // The per-web-view action says what it covers.
    assert.ok(button('Revoke all on this web view'))
    await act(async () => { button('Revoke every link to this app').props.onClick() })
    await settle()
    assert.deepEqual(requests.filter((request) => request.method === 'DELETE').map((request) => request.url.replace(/^.*\/api/, '/api')),
      ['/api/proxied-sites/site_a/shares?scope=app'])
  } finally {
    await act(async () => { view?.unmount() })
    globalThis.fetch = originals.fetch
    console.error = originals.error
  }
})

test('sharing an HTTP service until revoked requires acknowledging its exact data keys', async () => {
  const { ShareWebViewDialog } = await import('./share-web-view-dialog')
  const original = globalThis.fetch
  let submitted: Record<string, unknown> | undefined
  globalThis.fetch = async (_, init) => {
    if (init?.method === 'POST') {
      submitted = JSON.parse(String(init.body))
      return Response.json({ link: 'https://app.proxy.test/__bud/share#fixture' })
    }
    return Response.json({
      machine_name: 'Laptop', shares: [share('one', 'port', 'Sam')], live_count: 1,
      data_access: [{ key_id: 'key', scopes: ['contacts.read'], contact_fields: ['names'], history_days: 7 }],
      other_web_views: [],
    })
  }
  const plain = { ...site('port', 'Preview', 3000), target_host: '::1' }
  let view!: ReactTestRenderer
  const dialog = (item: ApiProxiedSite) =>
    createElement(ShareWebViewDialog, { key: item.proxied_site_id, site: item, onClose: () => {} })
  try {
    await act(async () => { view = create(dialog(plain)) })
    assert.match(textOf(view.root), /Laptop · \[::1\]:3000/)
    assert.match(textOf(view.root), /This app can read your personal data/)
    assert.match(textOf(view.root), /whatever is running on port 3000/)
    await act(async () => {
      view.root.findByProps({ placeholder: 'Sam' }).props.onChange({ target: { value: 'Sam' } })
      view.root.findByType('select').props.onChange({ target: { value: 'never' } })
    })
    assert.equal(view.root.findByProps({ type: 'submit' }).props.disabled, true)
    await act(async () => {
      view.root.findAllByProps({ type: 'checkbox' }).find((n) => !n.props.checked)!.props.onChange({ target: { checked: true } })
    })
    await act(async () => { view.root.findByType('form').props.onSubmit({ preventDefault: () => {} }) })
    assert.equal(submitted?.expires_in_seconds, null)
    assert.deepEqual(submitted?.data_access_ack, ['key'])
    assert.deepEqual(submitted?.expected_target, {
      machine_id: 'm1', target_host: '::1', target_port: 3000,
    })
  } finally {
    await act(async () => { view?.unmount() })
    globalThis.fetch = original
  }
})

test('stopped sites are collapsed except the selection, and Retry is explicit', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => Response.json({ shares: [] })
  const a = { ...site('a', 'Stopped', 3000), listener_state: 'stopped' as const }
  const b = { ...site('b', 'Active', 3001), listener_state: 'running' as const }
  const c = { ...site('c', 'Hidden', 3002), listener_state: 'stopped' as const }
  const d = { ...site('d', 'Pending', 3003), listener_state: 'unknown' as const }
  let retries = 0
  let view!: ReactTestRenderer
  try {
    await act(async () => {
      view = create(createElement(WebViewPane, {
        activePath: '/', activeSite: a, errorMessage: null, iframeSrc: null, onDetach: () => {},
        onOpenLocalApp: () => {}, onOpenStandalone: () => {}, onReload: () => { retries++ },
        onSelectSite: () => {}, sites: [a, c, d, b], status: 'ready', transport: null, websocketTransport: null,
      }))
    })
    assert.match(textOf(view.root), /Nothing is listening on localhost:3000/)
    await act(async () => { view.root.findByProps({ 'aria-label': 'Web view settings' }).props.onClick() })
    const options = () => view.root.findAllByType('select')[0].findAllByType('option').map((o) => o.props.value)
    assert.deepEqual(options(), ['', 'b', 'd', 'a'])
    const button = (label: string) => view.root.findAllByType('button').find((node) => textOf(node) === label)!
    await act(async () => { button('Show stopped (2)').props.onClick() })
    assert.deepEqual(options(), ['', 'b', 'd', 'a', 'c'])
    assert.equal(retries, 0)
    await act(async () => { button('Retry').props.onClick() })
    assert.equal(retries, 1)
  } finally {
    await act(async () => { view?.unmount() })
    globalThis.fetch = original
  }
})

test('a conflicting open offers reuse and only requests a separate host on explicit choice', async () => {
  const { useWebView } = await import('@/features/threads/use-web-view')
  const original = globalThis.fetch
  const requests: Record<string, unknown>[] = []
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      requests.push(body)
      if (String(url).endsWith('/proxied-sites')) {
        if (!body.target_host) return Response.json({ error: 'proxied_site_host_required' }, { status: 400 })
        if (body.target_host === 'localhost' && !body.allow_distinct_host) {
          return Response.json({ error: 'proxied_site_overlap', existing_host: '127.0.0.1' }, { status: 409 })
        }
        return Response.json({ ...site(body.target_host, 'App', 5173), target_host: body.target_host })
      }
      if (String(url).endsWith('/attach')) return Response.json({ ...body, selected_path: body.path })
      return Response.json({ bootstrap_url: 'https://example.test/bootstrap' })
    }
    return Response.json(String(url).includes('proxied-sites') ? { proxied_sites: [] } : { web_view: null })
  }
  function Pane() {
    const view = useWebView({
      visible: false, machineId: 'm1', threadId: 't1',
      onError: (message) => assert.match(message, /Multiple web views/), shouldAbortForUnauthorized: () => false,
    })
    return createElement(WebViewPane, {
      ...view, onOpenLocalApp: view.openLocalApp, onDetach: view.detachWebView,
      onOpenStandalone: view.openStandaloneWebView, onReload: view.reloadWebView, onSelectSite: view.selectSite,
    })
  }
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(Pane)) })
    await act(async () => { view.root.findByProps({ 'aria-label': 'Web view settings' }).props.onClick() })
    const chooseHost = (value: string) => view.root.findByType('form').findByType('select').props.onChange({ target: { value } })
    const submit = () => view.root.findByType('form').props.onSubmit({ preventDefault() {} })
    const button = (label: string) => view.root.findAllByType('button').find((node) => textOf(node) === label)!
    await act(async () => { submit() })
    assert.equal('target_host' in requests[0], false)
    assert.match(textOf(view.root), /Multiple web views/)
    await act(async () => { chooseHost('localhost') })
    await act(async () => { view.root.findAllByType('input')[1].props.onChange({ target: { value: '/settings' } }) })
    await act(async () => { submit() })
    assert.equal(requests[1].target_host, 'localhost')
    assert.equal('allow_distinct_host' in requests[1], false)
    await act(async () => { button('Reuse 127.0.0.1').props.onClick() })
    assert.equal(requests[2].target_host, '127.0.0.1')
    assert.equal(requests[2].path, '/settings')
    assert.equal('allow_distinct_host' in requests[2], false)
    assert.equal(requests[3].proxied_site_id, '127.0.0.1')
    assert.equal(requests[4].path, '/settings')
    await act(async () => { chooseHost('localhost') })
    await act(async () => { submit() })
    await act(async () => { chooseHost('::1') })
    assert.doesNotMatch(textOf(view.root), /Open .* separately/)
    await act(async () => { chooseHost('localhost') })
    await act(async () => { submit() })
    await act(async () => { button('Open localhost separately').props.onClick() })
    assert.equal(requests[7].target_host, 'localhost')
    assert.equal(requests[7].allow_distinct_host, true)
    assert.equal(requests[8].proxied_site_id, 'localhost')
    assert.equal(requests[9].path, '/settings')
  } finally {
    await act(async () => { view?.unmount() })
    globalThis.fetch = original
  }
})
