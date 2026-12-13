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
