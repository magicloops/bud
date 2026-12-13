import test from 'node:test'
import assert from 'node:assert/strict'
import type { ApiMessage } from '../../lib/api-types'
import { WebViewEvents, matchesAttachment } from './web-view-events.ts'

const view = { thread_id: 't', machine_id: 'm', proxied_site_id: 's', selected_path: '/app', updated_at: 'a' }
const message = (id: string, fields = {}) => ({
  message_id: id, role: 'tool', tool_payload: { tool: 'web_view.open', action: 'open', web_view: view, ...fields },
}) as ApiMessage

test('only fresh successful opens can present the matching attachment', () => {
  const events = new WebViewEvents([message('old')])
  assert.equal(events.accept(message('old')), null)
  for (const fields of [{ tool: 'web_view.list' }, { error: 'machine_offline' }, { ok: false }, { web_view: null }]) {
    assert.equal(events.accept(message('new', fields)), null)
  }
  const event = events.accept(message('new'))!
  assert.equal(event.kind, 'open')
  assert.equal(matchesAttachment(event, view), true)
  assert.equal(matchesAttachment(event, null), false)
  for (const field of Object.keys(view)) {
    assert.equal(matchesAttachment(event, { ...view, [field]: 'changed' }), false)
  }
  assert.equal(events.accept(message('new')), null)
  const close = events.accept(message('close', { tool: 'web_view.close', detached: true }))!
  assert.equal(close.kind, 'detach')
  assert.equal(matchesAttachment(close, null), true)
  assert.equal(matchesAttachment(close, view), false)
})

test('a committed CLI notice needs the current thread, machine, site and revision and can reveal once', () => {
  const events = new WebViewEvents([])
  const notice = { request_id: 'r', action: 'open', thread_id: 't', machine_id: 'm', proxied_site_id: 's', updated_at: 'a' }
  assert.equal(events.acceptNotice('other', notice), null)
  assert.equal(events.acceptNotice('t', { ...notice, updated_at: undefined }), null)
  assert.equal(events.acceptNotice('t', { ...notice, action: 'list' }), null)
  assert.equal(events.accept({ message_id: 'echo', role: 'tool', tool_payload: { tool: 'terminal.send', output: JSON.stringify(notice) } } as ApiMessage), null)
  const change = events.acceptNotice('t', notice)!
  assert.equal(matchesAttachment(change, view), true)
  for (const field of ['thread_id', 'machine_id', 'proxied_site_id', 'updated_at']) {
    assert.equal(matchesAttachment(change, { ...view, [field]: 'other' }), false)
  }
  assert.equal(events.acceptNotice('t', notice), null)
  const detached = events.acceptNotice('t', { request_id: 'd', action: 'detach', thread_id: 't' })!
  assert.equal(matchesAttachment(detached, view), false)
  assert.equal(matchesAttachment(detached, null), true)
})
