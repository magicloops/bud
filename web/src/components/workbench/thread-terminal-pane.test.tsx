import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, createRef, act, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { ThreadTerminalPane } from './thread-terminal-pane'

type Props = ComponentProps<typeof ThreadTerminalPane>

const base = (extra: Partial<Props> = {}): Props => ({
  error: null,
  status: 'idle' as Props['status'],
  terminalCommand: null,
  terminalConnection: 'disconnected',
  terminalHasOutput: false,
  terminalInputQueued: false,
  terminalOutputTruncated: false,
  terminalPaneRef: createRef<HTMLDivElement>(),
  terminalFacts: null,
  terminalScrolledToTop: false,
  terminalState: 'lost',
  terminalLostReason: 'machine_restarted',
  showInterrupt: false,
  viewMode: 'terminal',
  showDisconnectOverlay: false,
  onCancelAgentTurn: () => {},
  onFocusTerminal: () => {},
  onInterruptTerminal: () => {},
  selectedSessionId: 'sess_t1',
  onRestartTerminal: async () => ({ ok: true }),
  onCloseTerminal: async () => true,
  ...extra,
})

test('a lost terminal shows why it ended with Restart and Close, and nothing of the old shell', () => {
  const html = renderToStaticMarkup(createElement(ThreadTerminalPane, base()))
  assert.match(html, /data-terminal-lost/)
  assert.match(html, /This terminal ended when the machine restarted/)
  assert.match(html, /Programs that were running in it are gone/)
  assert.match(html, />Restart</)
  assert.match(html, />Close</)
  assert.match(html, /invisible/, 'the old terminal body is hidden')
  assert.doesNotMatch(html, /Reconnecting to terminal/)
  assert.doesNotMatch(html, /Terminal awaiting activity/)

  const gone = renderToStaticMarkup(createElement(ThreadTerminalPane, base({ terminalLostReason: 'holder_gone' })))
  assert.match(gone, /This terminal ended: its shell is gone/)
})

test('a lost terminal is not shown as reconnecting even when the disconnect overlay is due', () => {
  const html = renderToStaticMarkup(createElement(ThreadTerminalPane, base({ showDisconnectOverlay: true, terminalConnection: 'reconnecting' })))
  assert.match(html, /data-terminal-lost/)
  assert.doesNotMatch(html, /Reconnecting to terminal/)
})

test('a terminal with a shell shows no lost view', () => {
  const html = renderToStaticMarkup(createElement(ThreadTerminalPane, base({ terminalState: 'ready', terminalLostReason: null })))
  assert.doesNotMatch(html, /data-terminal-lost/)
  assert.doesNotMatch(html, /invisible/)
})

test('Restart and Close act on the selected terminal; a failed restart says why', async () => {
  const actGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = actGlobal.IS_REACT_ACT_ENVIRONMENT
  actGlobal.IS_REACT_ACT_ENVIRONMENT = true
  const calls: string[] = []
  let outcome: { ok: boolean; error?: string } = { ok: false, error: 'machine_offline' }
  let view: ReactTestRenderer | undefined
  try {
    await act(async () => { view = create(createElement(ThreadTerminalPane, base({
      onRestartTerminal: async () => { calls.push('restart'); return outcome },
      onCloseTerminal: async id => { calls.push(`close ${id}`); return true },
    }))) })
    const button = (label: string) => view!.root.findAll(node => node.type === 'button' && node.children.join('') === label)[0]
    await act(async () => button('Restart').props.onClick())
    assert.equal(view!.root.findByProps({ role: 'alert' }).children.join(''), 'The machine is offline. Try again when it is back.')
    outcome = { ok: true }
    await act(async () => button('Restart').props.onClick())
    assert.equal(view!.root.findAllByProps({ role: 'alert' }).length, 0)
    await act(async () => button('Close').props.onClick())
    assert.deepEqual(calls, ['restart', 'restart', 'close sess_t1'])
  } finally {
    await act(async () => view?.unmount())
    actGlobal.IS_REACT_ACT_ENVIRONMENT = previous
  }
})
