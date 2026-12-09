import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act } from 'react'
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiMessage } from '@/lib/api-types'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { ChatTimeline } = await import('./chat-timeline')
const { ForkMarker, StartedByMarker, FORK_EMPTY_NOTE } = await import('./fork-marker')
const { AuthSessionContext } = await import('@/contexts/auth-session-context')

const message: ApiMessage = { client_id: 'm1', message_id: 'm1', role: 'user', display_role: 'User',
  content: 'Carry on from here', created_at: '2026-11-01T10:00:00Z', metadata: {} }
const marker = createElement(ForkMarker, { source: { state: 'found', thread_id: 't_source', bud_id: 'bud_research', title: 'Deploy plan' } })
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('')

const startedBy = createElement(StartedByMarker, { source: { state: 'found', thread_id: 't_parent', bud_id: 'bud_other', title: 'Release notes' } })

async function timelineText(props: { messages: ApiMessage[]; forkMarker?: typeof marker; startedByMarker?: typeof marker; hasOlderMessages?: boolean }) {
  let view!: ReactTestRenderer
  await act(async () => {
    view = create(createElement(AuthSessionContext.Provider, {
      value: { currentUser: null, isAuthenticated: true, setCurrentUser: () => {} },
    }, createElement(ChatTimeline, props)))
  })
  const text = textOf(view.root)
  await act(async () => view.unmount())
  return text
}

test('an empty fork shows the marker and what carries over, not the plain empty state', async () => {
  const text = await timelineText({ messages: [], forkMarker: marker })
  assert.match(text, /Forked from Deploy plan/)
  assert.ok(text.includes(FORK_EMPTY_NOTE))
  assert.doesNotMatch(text, /No messages yet/)
})

test('a fork with messages keeps the marker above them and drops the empty note', async () => {
  const text = await timelineText({ messages: [message], forkMarker: marker })
  assert.ok(text.indexOf('Forked from Deploy plan') < text.indexOf('Carry on from here'))
  assert.ok(text.indexOf('Forked from Deploy plan') >= 0)
  assert.ok(!text.includes(FORK_EMPTY_NOTE))
})

test('the marker waits for the start of the transcript when older messages are not loaded', async () => {
  const text = await timelineText({ messages: [message], forkMarker: marker, hasOlderMessages: true })
  assert.doesNotMatch(text, /Forked from/)
})

test('a thread that is not a fork keeps the plain empty state', async () => {
  const text = await timelineText({ messages: [] })
  assert.match(text, /No messages yet/)
  assert.doesNotMatch(text, /Forked from/)
})

test('a thread an agent started shows "Started by" above the fork marker, at the start of the transcript only', async () => {
  const both = await timelineText({ messages: [message], forkMarker: marker, startedByMarker: startedBy })
  assert.ok(both.indexOf('Started by Release notes') >= 0)
  assert.ok(both.indexOf('Started by Release notes') < both.indexOf('Forked from Deploy plan'))
  assert.ok(both.indexOf('Forked from Deploy plan') < both.indexOf('Carry on from here'))
  const partial = await timelineText({ messages: [message], startedByMarker: startedBy, hasOlderMessages: true })
  assert.doesNotMatch(partial, /Started by/)
  // Not a fork: no fork note.
  const alone = await timelineText({ messages: [message], startedByMarker: startedBy })
  assert.match(alone, /Started by Release notes/)
  assert.ok(!alone.includes(FORK_EMPTY_NOTE))
})
