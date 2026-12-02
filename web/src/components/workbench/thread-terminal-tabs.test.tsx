import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { ThreadTerminalTabs } from './thread-terminal-tabs'
import type { ThreadTerminal } from '@/features/threads/thread-terminals'

const terminal = (handle: string, extra: Partial<ThreadTerminal> = {}): ThreadTerminal => ({
  session_id: `sess_${handle}`, handle, label: null, state: 'ready', is_default: false, machine_id: 'machine', ...extra,
})
const t1 = terminal('t1', { is_default: true })
const t2 = terminal('t2', { label: 'dev server' })
const props = { onSelect: () => {}, onOpen: () => {}, onClose: async () => true }

test('one terminal: a single unmarked tab plus the open control', () => {
  const html = renderToStaticMarkup(createElement(ThreadTerminalTabs, { ...props, terminals: [t1], selectedSessionId: 'sess_t1' }))
  assert.equal(html.match(/role="tab"/g)?.length, 1)
  assert.match(html, /aria-selected="true"[^>]*>.*t1/)
  assert.doesNotMatch(html, />default</)
  assert.match(html, /aria-label="Open another terminal"/)
  assert.match(html, /aria-label="Close terminal t1"/)
})

test('several terminals: handle and label per tab, the default marked, close only on the selected one', () => {
  const html = renderToStaticMarkup(createElement(ThreadTerminalTabs, { ...props, terminals: [t1, t2], selectedSessionId: 'sess_t2' }))
  assert.equal(html.match(/role="tab"/g)?.length, 2)
  assert.match(html, /t2 · dev server/)
  assert.equal(html.match(/>default</g)?.length, 1)
  assert.match(html, /aria-label="Close terminal t2 · dev server"/)
  assert.doesNotMatch(html, /aria-label="Close terminal t1"/)
})

test('selecting, opening, and closing only after the confirm', async () => {
  const actGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = actGlobal.IS_REACT_ACT_ENVIRONMENT
  actGlobal.IS_REACT_ACT_ENVIRONMENT = true
  const calls: string[] = []
  let view: ReactTestRenderer | undefined
  try {
    await act(async () => { view = create(createElement(ThreadTerminalTabs, {
      terminals: [t1, t2], selectedSessionId: 'sess_t2',
      onSelect: id => calls.push(`select ${id}`), onOpen: () => calls.push('open'),
      onClose: async id => { calls.push(`close ${id}`); return true },
    })) })
    const button = (label: string | RegExp) => view!.root.findAll(node => node.type === 'button' &&
      (typeof label === 'string' ? node.props['aria-label'] === label : label.test(node.children.join(''))))[0]
    await act(async () => view!.root.findAllByProps({ role: 'tab' })[0].props.onClick())
    await act(async () => button('Open another terminal').props.onClick())
    await act(async () => button('Close terminal t2 · dev server').props.onClick())
    assert.deepEqual(calls, ['select sess_t1', 'open'])
    assert.equal(view!.root.findAllByProps({ role: 'dialog' }).length, 1)
    await act(async () => button(/^Cancel$/).props.onClick())
    assert.equal(view!.root.findAllByProps({ role: 'dialog' }).length, 0)
    assert.deepEqual(calls, ['select sess_t1', 'open'])
    await act(async () => button('Close terminal t2 · dev server').props.onClick())
    await act(async () => button(/^Close terminal$/).props.onClick())
    assert.deepEqual(calls, ['select sess_t1', 'open', 'close sess_t2'])
    assert.equal(view!.root.findAllByProps({ role: 'dialog' }).length, 0)
  } finally {
    await act(async () => view?.unmount())
    actGlobal.IS_REACT_ACT_ENVIRONMENT = previous
  }
})

test('a lost terminal is marked as ended on its tab', () => {
  const lost = terminal('t2', { state: 'lost' })
  const html = renderToStaticMarkup(createElement(ThreadTerminalTabs, { ...props, terminals: [t1, lost], selectedSessionId: 'sess_t1' }))
  assert.equal(html.match(/>ended</g)?.length, 1)
  assert.match(html, /title="t2 · ended: its shell is gone"/)
})
