import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement, Profiler } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { NotificationPreferences } = await import('./notification-preferences')
const entry = { id: 'pref-a', text: 'Keep notifications short.', quote: 'Please keep proactive texts short.',
  created_at: '2026-12-08T20:00:00Z', updated_at: '2026-12-08T20:00:00Z', edited: false,
  source: { thread_id: 'phone-chat', message_id: 'message-a', invocation_id: 'turn-a', channel: 'imessage' } }
const inventory = { version: 4, learning_enabled: true, limit: 20, entries: [entry] }
function fixture() {
  const original = { window: globalThis.window, fetch: globalThis.fetch }
  const browser = new EventTarget()
  const requests: { path: string; init?: RequestInit; resolve: (value: Response) => void }[] = []
  Object.assign(globalThis, { window: browser, fetch: (path: string, init?: RequestInit) => new Promise<Response>(resolve => requests.push({ path, init, resolve })) })
  return { requests, browser, restore: () => Object.assign(globalThis, original),
    reply: async (index: number, value: unknown, status = 200) => { await act(async () => requests[index].resolve(Response.json(value, { status }))) } }
}
const text = (view: ReactTestRenderer) => JSON.stringify(view.toJSON())
const button = (view: ReactTestRenderer, label: string) => view.root.findAllByType('button').find(node => node.children.includes(label))!

test('preferences show attributed feedback and edit only the exact entry at its current version', async () => {
  const f = fixture(); let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(NotificationPreferences)) })
    assert.equal(f.requests[0].path, '/api/initiative/preferences'); assert.equal(f.requests[0].init?.credentials, 'include')
    await f.reply(0, inventory)
    assert.match(text(view), /Please keep proactive texts short/)
    await act(async () => view.root.findByType('textarea').props.onChange({ target: { value: 'Use one short sentence.' } }))
    await act(async () => button(view, 'Save preference').props.onClick())
    assert.deepEqual(JSON.parse(String(f.requests[1].init?.body)), { expected_version: 4, action: 'edit', entry_id: 'pref-a', text: 'Use one short sentence.' })
    assert.equal(f.requests[1].init?.method, 'PATCH')
    await f.reply(1, { ...inventory, version: 5, entries: [{ ...entry, text: 'Use one short sentence.', updated_at: '2026-12-08T21:00:00Z', edited: true }] })
    assert.equal(view.root.findByType('textarea').props.value, 'Use one short sentence.')
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('learning toggle prevents duplicate writes and does not imply pausing messages or deleting saved preferences', async () => {
  const f = fixture(); let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(NotificationPreferences)) }); await f.reply(0, inventory)
    const toggle = view.root.findByType('input')
    await act(async () => { toggle.props.onChange({ target: { checked: false } }); toggle.props.onChange({ target: { checked: false } }) })
    assert.equal(f.requests.length, 2)
    assert.deepEqual(JSON.parse(String(f.requests[1].init?.body)), { expected_version: 4, action: 'set_learning', learning_enabled: false })
    await f.reply(1, { ...inventory, version: 5, learning_enabled: false })
    assert.match(text(view), /Saved preferences still apply/); assert.match(text(view), /does not pause messages/)
    assert.equal(view.root.findByType('textarea').props.value, entry.text)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('forget and reset use server versions and have no automatic retries', async () => {
  const f = fixture(); let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(NotificationPreferences)) }); await f.reply(0, inventory)
    await act(async () => button(view, 'Forget preference').props.onClick())
    assert.deepEqual(JSON.parse(String(f.requests[1].init?.body)), { expected_version: 4, action: 'remove', entry_id: 'pref-a' })
    await f.reply(1, { ...inventory, version: 5, entries: [] }); assert.match(text(view), /No learned preferences yet/)
    await act(async () => button(view, 'Refresh preferences').props.onClick()); await f.reply(2, { ...inventory, version: 6 })
    await act(async () => button(view, 'Forget all learned preferences').props.onClick())
    assert.deepEqual(JSON.parse(String(f.requests[3].init?.body)), { expected_version: 6, action: 'reset' })
    await f.reply(3, { error: 'unavailable' }, 503)
    assert.match(text(view), /Could not confirm this change/); assert.equal(view.root.findAllByType('textarea').length, 0)
    assert.equal(f.requests.length, 4)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('conflicting edits require a fresh inventory before another mutation', async () => {
  const f = fixture(); let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(NotificationPreferences)) }); await f.reply(0, inventory)
    await act(async () => button(view, 'Forget preference').props.onClick()); await f.reply(1, { error: 'preferences_changed' }, 409)
    assert.match(text(view), /changed elsewhere/); assert.doesNotMatch(text(view), /Please keep proactive texts short/)
    await act(async () => button(view, 'Refresh preferences').props.onClick()); await f.reply(2, { ...inventory, version: 8 })
    await act(async () => button(view, 'Forget preference').props.onClick())
    assert.equal(JSON.parse(String(f.requests[3].init?.body)).expected_version, 8)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('owner changes abort old reads and writes and hide late old-owner feedback', async () => {
  const f = fixture(); let view!: ReactTestRenderer
  try {
    const render = (key: string) => createElement(NotificationPreferences, { key })
    await act(async () => { view = create(render('alice')) }); await f.reply(0, inventory)
    await act(async () => button(view, 'Forget preference').props.onClick())
    await act(async () => view.update(render('bob')))
    assert.ok(f.requests[1].init?.signal?.aborted)
    await f.reply(1, inventory); assert.doesNotMatch(text(view), /Please keep proactive texts short/)
    await f.reply(2, { ...inventory, version: 0, entries: [] }); assert.match(text(view), /No learned preferences yet/)
  } finally { await act(async () => view.unmount()); f.restore() }
})

test('cached-page restoration hides feedback until a fresh authorized read returns', async () => {
  const f = fixture(); let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(NotificationPreferences)) }); await f.reply(0, inventory)
    await act(async () => f.browser.dispatchEvent(new Event('pageshow')))
    assert.doesNotMatch(text(view), /Please keep proactive texts short/)
    await f.reply(1, { ...inventory, entries: [] }); assert.match(text(view), /No learned preferences yet/)
  } finally { await act(async () => view.unmount()); f.restore() }
})

for (const event of ['focus', 'pageshow']) test(`${event} during a write never renders its stale response before the authorized refresh`, async () => {
  const f = fixture(); let view!: ReactTestRenderer
  let recording = false
  const renders: string[] = []
  try {
    await act(async () => {
      view = create(createElement(Profiler, { id: 'preferences', onRender: () => { if (recording) renders.push(text(view)) } },
        createElement(NotificationPreferences)))
    })
    await f.reply(0, inventory)
    await act(async () => button(view, 'Forget preference').props.onClick())
    await act(async () => f.browser.dispatchEvent(new Event(event)))
    assert.equal(f.requests.length, 2, 'the refresh waits for the pending write to settle')
    assert.doesNotMatch(text(view), /Please keep proactive texts short/)
    recording = true
    await f.reply(1, { ...inventory, version: 5 })
    assert.equal(f.requests.length, 3)
    assert.ok(renders.length > 0)
    assert.ok(renders.every(render => !render.includes(entry.quote)), 'no committed render may resurrect feedback from the invalidated write')
    assert.doesNotMatch(text(view), /Notification preferences updated/)
    await f.reply(2, { ...inventory, version: 0, entries: [] })
    assert.match(text(view), /No learned preferences yet/)
  } finally { recording = false; await act(async () => view.unmount()); f.restore() }
})
