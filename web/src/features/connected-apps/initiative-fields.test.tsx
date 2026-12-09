import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { renderToStaticMarkup } from 'react-dom/server'
import { register } from 'node:module'
import type { ApiAutomationNotification, ApiInitiativeSources } from '@/lib/api-types'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { InitiativeFields } = await import('./initiative-fields')
const { InitiativeScopeSummary } = await import('./initiative-summary')

const sources: ApiInitiativeSources = { google: [], conversation_history: true }
const phone = { available: true, connection: { connection_id: 'phone-a', thread_id: 'thread-a', status: 'connected',
  thread_deleted: false, phone_number: '+15550001001' } }
const google = { configured: true, connections: [
  { connection_id: 'google-a', email: 'alice@example.test', status: 'connected', access: { gmail: 'read_only', calendar: 'read_only', drive: 'none' } },
  { connection_id: 'google-b', email: 'work@example.test', status: 'connected', access: { gmail: 'read_only', calendar: 'none', drive: 'none' } },
] }
function fixture() {
  const original = { window: globalThis.window, fetch: globalThis.fetch }
  const browser = new EventTarget()
  const requests: { path: string; init?: RequestInit; resolve: (response: Response) => void }[] = []
  Object.assign(globalThis, { window: browser, fetch: (path: string, init?: RequestInit) =>
    new Promise<Response>(resolve => requests.push({ path, init, resolve })) })
  return { requests, browser, restore: () => Object.assign(globalThis, original),
    async reply(index: number, value: unknown, status = 200) { await act(async () => requests[index].resolve(Response.json(value, { status }))) } }
}
function checkbox(view: ReactTestRenderer, label: string) {
  return view.root.findAllByType('label').find(node => JSON.stringify(node.children.filter(child => typeof child === 'string')).includes(label))!.findByType('input')
}
const text = (view: ReactTestRenderer) => JSON.stringify(view.toJSON())

test('source and destination choices only edit a draft, preserving exact account and chat identities', async () => {
  const f = fixture(), changes: unknown[] = []
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(InitiativeFields, { initiative: sources, onChange: patch => changes.push(patch) })) })
    assert.deepEqual(f.requests.map(request => request.path), ['/api/google/connection', '/api/imessage/connection'])
    await f.reply(0, google); await f.reply(1, phone)
    assert.equal(changes.length, 0, 'loading does not opt into anything')
    await act(async () => checkbox(view, 'Send useful messages').props.onChange({ target: { checked: true } }))
    assert.deepEqual(changes[0], { notification: { channel: 'imessage', connection_id: 'phone-a', thread_id: 'thread-a' } })
    const labels = view.root.findAllByType('label')
    const calendar = labels.find(node => node.children.includes('Primary calendar'))!
    await act(async () => calendar.findByType('input').props.onChange({ target: { checked: true } }))
    assert.deepEqual(changes[1], { initiative: { ...sources, google: [{ connection_id: 'google-a', service: 'calendar', calendar_ids: ['primary'] }] } })
    const workMail = labels.find(node => node.children.includes('work@example.test'))!
    await act(async () => workMail.findByType('input').props.onChange({ target: { checked: true } }))
    assert.deepEqual(changes[2], { initiative: { ...sources, google: [{ connection_id: 'google-b', service: 'gmail' }] } })
    assert.ok(f.requests.every(request => !request.init?.method && request.init?.credentials === 'include'))
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('changed or deleted phone chats never silently replace the approved destination', async () => {
  const f = fixture(), changes: unknown[] = []
  let view!: ReactTestRenderer
  const notification: ApiAutomationNotification = { channel: 'imessage', connection_id: 'phone-a', thread_id: 'old-thread' }
  try {
    await act(async () => { view = create(createElement(InitiativeFields, { notification, onChange: patch => changes.push(patch) })) })
    assert.equal(f.requests.length, 1, 'a scheduled reminder does not read Google inventory')
    await f.reply(0, phone)
    assert.match(text(view), /saved destination is unavailable or has changed/)
    assert.equal(changes.length, 0)
    await act(async () => f.browser.dispatchEvent(new Event('focus')))
    await f.reply(1, { ...phone, connection: { ...phone.connection, thread_deleted: true } })
    assert.match(text(view), /text Bud once to start a new chat/)
    await act(async () => checkbox(view, 'Send useful messages').props.onChange({ target: { checked: false } }))
    assert.deepEqual(changes, [{ notification: undefined }])
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('owner remounts abort old inventories and ignore late phone/account results', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    const render = (key: string) => createElement(InitiativeFields, { key, initiative: sources, onChange() {} })
    await act(async () => { view = create(render('alice')) })
    await act(async () => view.update(render('bob')))
    assert.ok(f.requests[0].init?.signal?.aborted && f.requests[1].init?.signal?.aborted)
    await f.reply(0, google); await f.reply(1, phone)
    assert.doesNotMatch(text(view), /alice@example|15550001001/)
    await f.reply(2, { configured: true, connections: [] }); await f.reply(3, { available: true, connection: null })
    assert.match(text(view), /Connect your phone/)
    assert.equal(checkbox(view, 'Send useful messages').props.disabled, true)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('cached restore hides old inventories while refreshing and failures do not grant a destination', async () => {
  const f = fixture()
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(InitiativeFields, { onChange() {} })) })
    await f.reply(0, phone)
    assert.match(text(view), /15550001001/)
    await act(async () => f.browser.dispatchEvent(new Event('pageshow')))
    assert.doesNotMatch(text(view), /15550001001/)
    await f.reply(1, { error: 'unavailable' }, 503)
    assert.match(text(view), /Could not load connected accounts/)
    assert.equal(checkbox(view, 'Send useful messages').props.disabled, true)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('missing Google selections stay visible until explicitly removed', async () => {
  const f = fixture(), changes: unknown[] = []
  let view!: ReactTestRenderer
  const selected: ApiInitiativeSources = { ...sources, google: [{ connection_id: 'removed', service: 'gmail' }] }
  try {
    await act(async () => { view = create(createElement(InitiativeFields, { initiative: selected, onChange: patch => changes.push(patch) })) })
    await f.reply(0, google); await f.reply(1, phone)
    assert.match(text(view), /remove before activating/)
    assert.deepEqual(changes, [])
    await act(async () => checkbox(view, 'Unavailable').props.onChange())
    assert.deepEqual(changes, [{ initiative: sources }])
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('review summary states history and destination permission without starting work', () => {
  const markup = renderToStaticMarkup(createElement(InitiativeScopeSummary, { initiative: sources,
    notification: { channel: 'imessage', connection_id: 'phone-a', thread_id: 'thread-a' } }))
  assert.match(markup, /conversation history across your visible chats/)
  assert.match(markup, /Pausing stops unsent proactive messages/)
  assert.doesNotMatch(markup, /<button|<input/)
})
