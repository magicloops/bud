import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TerminalTagContext } from '@/features/threads/terminal-tag-context'
import type { ToolContentRenderer } from '../types'
import { TerminalManageContent } from './terminal-manage'
import { TerminalObserveContent, TerminalSendContent, TerminalWaitContent } from './terminal-run'

// The registry's entries for these tools (index.ts also pulls in CSS-importing renderers).
const toolContentRenderers: Record<string, ToolContentRenderer> = {
  'terminal.send': TerminalSendContent,
  'terminal.observe': TerminalObserveContent,
  'terminal.wait': TerminalWaitContent,
  'terminal.open': TerminalManageContent,
  'terminal.close': TerminalManageContent,
  'terminal.list': TerminalManageContent,
}

const render = (payload: Record<string, unknown>, several: boolean) => {
  const Renderer = toolContentRenderers[payload.tool as string]
  assert.ok(Renderer, `no renderer for ${String(payload.tool)}`)
  return renderToStaticMarkup(createElement(TerminalTagContext.Provider, { value: several },
    createElement(Renderer, { payload }) as ReactElement))
}

test('terminal results name their terminal only when the thread has shown several', () => {
  const results = [
    { tool: 'terminal.send', kind: 'command', text: 'pnpm dev', exit_code: 0, terminal_handle: 't2', terminal_session_id: 'sess_t2' },
    { tool: 'terminal.send', kind: 'interaction_ack', key: 'ctrl+c', terminal_handle: 't2' },
    { tool: 'terminal.observe', view: 'screen', terminal_handle: 't2' },
    { tool: 'terminal.wait', outcome: 'settled', waited_ms: 1200, terminal_handle: 't2' },
  ]
  for (const payload of results) {
    assert.match(render(payload, true), /data-terminal-handle="t2"/, String(payload.tool))
    assert.doesNotMatch(render(payload, false), /data-terminal-handle/, String(payload.tool))
  }
  // A pending call shows the handle it asked for; none asked means no tag.
  assert.match(render({ tool: 'terminal.wait', terminal: 't3' }, true), /data-terminal-handle="t3"/)
  assert.doesNotMatch(render({ tool: 'terminal.wait' }, true), /data-terminal-handle/)
  // The handle a result ran in wins over the one requested.
  assert.match(render({ tool: 'terminal.observe', terminal: 't1', terminal_handle: 't2' }, true), /data-terminal-handle="t2"/)
})

test('terminal.open / close / list render the summary and the terminals after the call', () => {
  const terminals = [
    { terminal: 't1', session_id: 'sess_t1', label: null, default: true, state: 'ready', cwd: '/home/me' },
    { terminal: 't2', session_id: 'sess_t2', label: 'dev server', default: false, state: 'pending', cwd: '/srv/app' },
  ]
  const opened = render({ tool: 'terminal.open', kind: 'terminals', ok: true, label: 'dev server',
    summary: 'Opened t2 (dev server)', terminals, opened: terminals[1] }, true)
  assert.match(opened, /Opened t2 \(dev server\)/)
  assert.match(opened, />t1<[\s\S]*default[\s\S]*\/home\/me/)
  assert.match(opened, />t2<[\s\S]*dev server[\s\S]*new[\s\S]*\/srv\/app/)
  assert.doesNotMatch(opened, /data-terminal-handle/)

  const closed = render({ tool: 'terminal.close', kind: 'terminals', ok: true, terminal: 't2',
    summary: 'Closed t2', terminals: [terminals[0]], closed: 't2' }, true)
  assert.match(closed, /Closed t2/)
  assert.doesNotMatch(closed, /dev server/)

  const failed = render({ tool: 'terminal.close', kind: 'terminals', ok: false, terminal: 't9',
    error: 'unknown_terminal', summary: 'No open terminal t9. Open terminals: t1', terminals: [terminals[0]] }, false)
  assert.match(failed, /text-destructive[^>]*>No open terminal t9/)

  assert.match(render({ tool: 'terminal.list', kind: 'terminals', ok: true, summary: '2 open terminals', terminals }, false),
    /2 open terminals/)
})

test('terminal management calls still in flight say what was asked', () => {
  assert.match(render({ tool: 'terminal.open', label: 'dev server', cwd: '/srv/app' }, false),
    /Opening a terminal \(dev server\) in \/srv\/app/)
  assert.match(render({ tool: 'terminal.close', terminal: 't2' }, false), /Closing t2/)
  assert.match(render({ tool: 'terminal.list' }, false), /Listing terminals/)
})
