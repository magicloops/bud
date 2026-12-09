import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiCurrentUser } from '@/lib/api-types'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { IMessageSettings } = await import('./imessage-settings')
const { AuthSessionContext } = await import('@/contexts/auth-session-context')

function authorized(owner: string | null = 'alice') {
  return createElement(AuthSessionContext.Provider, { value: {
    currentUser: owner ? { user: { id: owner } } as ApiCurrentUser : null,
    isAuthenticated: Boolean(owner), setCurrentUser() {},
  } }, createElement(IMessageSettings))
}
const empty = { configured: true, available: true, buds: [{ bud_id: 'bud-a', label: 'Home Bud' }], connection: null }
function pending() {
  return { connection_id: 'connection-a', status: 'pending', phone_number: '+14155550123',
    thread_id: 'text-thread', thread_deleted: false, bud_id: 'bud-a', verified_at: null, expires_at: new Date(Date.now() + 60_000).toISOString() }
}
function challenge(connection = pending()) {
  return { connection, number: '+14155550999', code: 'TEST-CODE', message: 'BUD TEST-CODE', expires_at: connection.expires_at }
}
function connected() { return { ...pending(), status: 'connected', expires_at: null, verified_at: new Date().toISOString() } }
function fixture() {
  const original = { window: globalThis.window, fetch: globalThis.fetch }
  const browser = Object.assign(new EventTarget(), { location: { pathname: '/settings', search: '' } })
  const requests: { path: string; init?: RequestInit; resolve: (response: Response) => void }[] = []
  Object.assign(globalThis, { window: browser, fetch: (path: string, init?: RequestInit) =>
    new Promise<Response>(resolve => requests.push({ path, init, resolve })) })
  return { browser, requests, restore: () => Object.assign(globalThis, original),
    async reply(index: number, data: unknown, status = 200) {
      await act(async () => { requests[index].resolve(status === 204 ? new Response(null, { status }) : Response.json(data, { status })) })
    } }
}
function button(view: ReactTestRenderer, label: string) {
  return view.root.findAllByType('button').find(node => node.children.join('') === label)!
}
function text(view: ReactTestRenderer) { return JSON.stringify(view.toJSON()) }
async function submit(view: ReactTestRenderer, phone = '+1 (415) 555-0123') {
  await act(async () => view.root.findByType('input').props.onChange({ target: { value: phone } }))
  await act(async () => view.root.findByType('form').props.onSubmit({ preventDefault() {} }))
}

test('anonymous viewers never load connections; setup and empty Bud states do not expose a connect action', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized(null)) })
    assert.equal(f.requests.length, 0)
    await act(async () => view.update(authorized()))
    assert.equal(f.requests[0].init?.credentials, 'include')
    await f.reply(0, { ...empty, available: false })
    assert.match(text(view), /setup is not available/)
    assert.equal(button(view, 'Connect iMessage'), undefined)
    await act(async () => f.browser.dispatchEvent(new Event('focus')))
    await f.reply(1, { ...empty, buds: [] })
    assert.match(text(view), /Create a Bud first/)
    assert.equal(view.root.findAllByType('form').length, 0)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('linking requires the chosen Bud and country code, sends one normalized request and displays the exact challenge', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    await f.reply(0, { ...empty, buds: [...empty.buds, { bud_id: 'bud-b', label: 'Work Bud' }] })
    assert.equal(view.root.findByType('select').props.value, '')
    await submit(view, '4155550123')
    assert.match(text(view), /country code/)
    assert.equal(f.requests.length, 1)
    await act(async () => view.root.findByType('select').props.onChange({ target: { value: 'bud-b' } }))
    await submit(view)
    await act(async () => view.root.findByType('form').props.onSubmit({ preventDefault() {} }))
    assert.equal(f.requests.length, 2)
    assert.equal(f.requests[1].path, '/api/imessage/connect')
    assert.equal(f.requests[1].init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(f.requests[1].init?.body)), { bud_id: 'bud-b', phone_number: '+14155550123' })
    const reply = challenge({ ...pending(), bud_id: 'bud-b' })
    await f.reply(1, reply)
    assert.match(text(view), /Waiting for your text/)
    assert.doesNotMatch(text(view), /Connected as/)
    assert.equal(view.root.findByType('code').children.join(''), reply.message)
    assert.equal(view.root.findByType('a').props.href, 'sms:+14155550999&body=BUD%20TEST-CODE')
    await act(async () => f.browser.dispatchEvent(new Event('focus')))
    await f.reply(2, { ...empty, connection: reply.connection })
    assert.equal(view.root.findByType('code').children.join(''), reply.message)
    assert.equal(f.requests.filter(r => r.init?.method === 'POST').length, 1)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('pending verification polls until confirmed, then shows the canonical thread and stops polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-08T12:00:00Z') })
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    await f.reply(0, empty)
    await submit(view)
    await f.reply(1, challenge())
    await act(async () => t.mock.timers.tick(3000))
    assert.equal(f.requests[2].path, '/api/imessage/connection')
    await f.reply(2, { ...empty, connection: connected() })
    assert.match(text(view), /Connected as/)
    assert.doesNotMatch(text(view), /TEST-CODE|Waiting for/)
    assert.equal(view.root.findByType('a').props.href, '/bud-a/text-thread')
    await act(async () => t.mock.timers.tick(30_000))
    assert.equal(f.requests.length, 3)
  } finally { await act(async () => view.unmount()); f.restore(); t.mock.timers.reset() }
})

test('expiry clears the secret and stops polling without silently regenerating a code', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-08T12:00:00Z') })
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    await f.reply(0, empty)
    await submit(view)
    await f.reply(1, challenge({ ...pending(), expires_at: new Date(Date.now() + 1000).toISOString() }))
    await act(async () => t.mock.timers.tick(1001))
    assert.match(text(view), /Verification expired/)
    assert.doesNotMatch(text(view), /TEST-CODE/)
    await act(async () => t.mock.timers.tick(60_000))
    assert.equal(f.requests.length, 2)
  } finally { await act(async () => view.unmount()); f.restore(); t.mock.timers.reset() }
})

test('a deleted Text Bud chat keeps the phone connected and links only to the new chat after the next text', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-08T12:00:00Z') })
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    const connection = { ...connected(), thread_deleted: true }
    await f.reply(0, { ...empty, connection })
    assert.match(text(view), /Connected as/)
    assert.match(text(view), /14155550123/)
    assert.match(text(view), /Your next text starts a new chat\./)
    assert.equal(view.root.findAllByType('a').length, 0, 'The deleted conversation cannot be opened')
    assert.equal(view.root.findAllByType('form').length, 0, 'Phone verification is still valid')
    assert.ok(button(view, 'Disconnect iMessage'))
    assert.equal(button(view, 'Connect iMessage'), undefined)
    await act(async () => t.mock.timers.tick(60_000))
    assert.equal(f.requests.length, 1, 'Settings does not poll or recreate the deleted conversation')

    await act(async () => f.browser.dispatchEvent(new Event('focus')))
    await f.reply(1, { ...empty, connection: { ...connection, thread_id: 'fresh-text-thread', thread_deleted: false } })
    assert.match(text(view), /Connected as/)
    assert.doesNotMatch(text(view), /Your next text starts a new chat|Waiting for verification/)
    assert.equal(view.root.findByType('a').props.href, '/bud-a/fresh-text-thread')
    assert.ok(f.requests.every(request => !request.init?.method || request.init.method === 'GET'),
      'Showing the replacement chat does not require another connection mutation')
  } finally { await act(async () => view.unmount()); f.restore(); t.mock.timers.reset() }
})

test('owner changes and sign-out discard secrets and fence late verification responses', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    await f.reply(0, empty)
    await submit(view)
    await act(async () => view.update(authorized('bob')))
    assert.equal(f.requests[1].init?.signal?.aborted, true)
    await f.reply(1, challenge())
    assert.doesNotMatch(text(view), /TEST-CODE|14155550123/)
    await f.reply(2, empty)
    await submit(view, '+14155550456')
    await f.reply(3, challenge({ ...pending(), phone_number: '+14155550456' }))
    assert.match(text(view), /TEST-CODE/)
    await act(async () => view.update(authorized(null)))
    assert.equal(view.toJSON(), null)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('cached-page restoration aborts mutation and hides prior identity and challenge until refreshed', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    await f.reply(0, empty)
    await submit(view)
    await act(async () => f.browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })))
    assert.equal(f.requests[1].init?.signal?.aborted, true)
    await f.reply(1, challenge())
    assert.doesNotMatch(text(view), /TEST-CODE|14155550123/)
    await f.reply(2, { ...empty, connection: pending() })
    assert.match(text(view), /no longer have the code/)
    assert.equal(view.root.findAllByType('code').length, 0)
    assert.equal(f.requests.filter(r => r.init?.method === 'POST').length, 1)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('uncertain connect requires refresh and never automatically posts a replacement challenge', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    await f.reply(0, empty)
    await submit(view)
    await f.reply(1, { error: 'unavailable' }, 503)
    assert.match(text(view), /Could not confirm/)
    assert.equal(view.root.findAllByType('form').length, 0)
    await act(async () => button(view, 'Refresh connection').props.onClick())
    await f.reply(2, { ...empty, connection: pending() })
    assert.match(text(view), /Waiting for verification/)
    assert.equal(f.requests.filter(r => r.init?.method === 'POST').length, 1)
    await act(async () => { button(view, 'Cancel verification').props.onClick(); button(view, 'Cancel verification').props.onClick() })
    assert.equal(f.requests.length, 4)
    assert.equal(f.requests[3].init?.method, 'DELETE')
    await f.reply(3, null, 204)
    assert.ok(button(view, 'Connect iMessage'))
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('disconnect remains available without setup and failure never claims disconnection', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    const saved = { ...empty, configured: false, available: false, connection: connected() }
    await f.reply(0, saved)
    await act(async () => button(view, 'Disconnect iMessage').props.onClick())
    assert.equal(f.requests[1].path, '/api/imessage/connection')
    assert.equal(f.requests[1].init?.method, 'DELETE')
    await f.reply(1, { error: 'unavailable' }, 503)
    assert.match(text(view), /Could not confirm/)
    assert.doesNotMatch(text(view), /Connected as/)
    await act(async () => button(view, 'Refresh connection').props.onClick())
    await f.reply(2, saved)
    await act(async () => button(view, 'Disconnect iMessage').props.onClick())
    await f.reply(3, null, 204)
    assert.doesNotMatch(text(view), /Connected as/)
    assert.equal(button(view, 'Disconnect iMessage'), undefined)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('an older inventory response cannot overwrite the new pending connection', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    await f.reply(0, empty)
    await act(async () => f.browser.dispatchEvent(new Event('focus')))
    await submit(view)
    assert.equal(f.requests[1].init?.signal?.aborted, true)
    await f.reply(2, challenge())
    await f.reply(1, { ...empty, connection: connected() })
    assert.match(text(view), /Waiting for your text/)
    assert.doesNotMatch(text(view), /Connected as/)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('delivery statuses distinguish queued and sent messages from delivered and read confirmations', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    const labels = [
      ['pending', 'Queued for sending.'], ['sending', 'Sending; delivery not confirmed.'],
      ['sent', 'Sent; delivery not confirmed.'], ['delivered', 'Delivered.'], ['read', 'Read.'],
      ['unknown', 'Delivery unknown.'], ['failed', 'Failed to send.'], ['canceled', 'Canceled.'],
      ['unrecognized', 'Status unavailable.'],
    ]
    for (let i = 0; i < labels.length; i++) {
      const [status, label] = labels[i]
      if (i) await act(async () => f.browser.dispatchEvent(new Event('focus')))
      await f.reply(i, { ...empty, connection: connected(), deliveries: [{ delivery_id: 'delivery-a', status,
        error_code: 'internal_error_detail', created_at: new Date().toISOString() }] })
      assert.ok(text(view).includes(`Latest message: ${label}`))
      if (status !== 'delivered') assert.doesNotMatch(text(view), /Latest message: Delivered\./)
      if (status !== 'read') assert.doesNotMatch(text(view), /Latest message: Read\./)
      assert.equal(view.root.findAllByProps({ role: 'alert' }).length, ['unknown', 'failed'].includes(status) ? 1 : 0)
      assert.doesNotMatch(text(view), /internal_error_detail/)
      assert.equal(button(view, 'Retry'), undefined)
    }
    assert.ok(f.requests.every(request => !request.init?.method || request.init.method === 'GET'))
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('recent uncertain and failed sends stay visible behind a newer success until a manual status refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-08T12:00:00Z') })
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(authorized()) })
    const delivery = (delivery_id: string, status: string) => ({ delivery_id, status, error_code: null, created_at: new Date().toISOString() })
    await f.reply(0, { ...empty, connection: connected(), deliveries: [delivery('newest', 'read'), delivery('older', 'failed'), delivery('oldest', 'unknown')] })
    assert.match(text(view), /Latest message: Read\./)
    assert.match(text(view), /A recent message failed to send/)
    assert.match(text(view), /may have been sent/)
    assert.match(text(view), /Check Messages before asking Bud to resend/)
    await act(async () => t.mock.timers.tick(60_000))
    assert.equal(f.requests.length, 1, 'Connected delivery status never starts an indefinite poll')
    await act(async () => button(view, 'Refresh delivery status').props.onClick())
    assert.equal(f.requests[1].path, '/api/imessage/connection')
    await f.reply(1, { ...empty, connection: connected(), deliveries: [delivery('newest', 'read'), delivery('older', 'canceled'), delivery('oldest', 'delivered')] })
    assert.equal(view.root.findAllByProps({ role: 'alert' }).length, 0)
    assert.match(text(view), /Latest message: Read\./)
    assert.ok(f.requests.every(request => !request.init?.method || request.init.method === 'GET'))
  } finally { await act(async () => view.unmount()); f.restore(); t.mock.timers.reset() }
})
