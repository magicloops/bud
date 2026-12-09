import test from 'node:test'
import assert from 'node:assert/strict'
import {
  removeThreadTerminal,
  resolveToolTerminalSessionId,
  selectTerminalSessionId,
  summarizeThreadTerminals,
  terminalDisplayName,
  terminalsFromToolPayload,
  toolTerminalTarget,
  transcriptUsesSeveralTerminals,
  upsertThreadTerminal,
  type ThreadTerminal,
} from './thread-terminals.ts'

const terminal = (handle: string, extra: Partial<ThreadTerminal> = {}): ThreadTerminal => ({
  session_id: `sess_${handle}`, handle, label: null, state: 'ready', is_default: false, machine_id: 'machine', ...extra,
})
const t1 = terminal('t1', { is_default: true })
const t2 = terminal('t2', { label: 'dev server' })
const t3 = terminal('t3')

test('selection keeps a live preference, else falls back to the default, then the oldest', () => {
  assert.equal(selectTerminalSessionId([t1, t2], 'sess_t2'), 'sess_t2')
  assert.equal(selectTerminalSessionId([t1, t2], null), 'sess_t1')
  // The selected terminal closed: default first.
  assert.equal(selectTerminalSessionId([t2, { ...t3, is_default: true }], 'sess_t1'), 'sess_t3')
  // No default among the remaining ones: the oldest.
  assert.equal(selectTerminalSessionId([t2, t3], 'sess_t1'), 'sess_t2')
  assert.equal(selectTerminalSessionId([], 'sess_t1'), null)
})

test('tool targets read result ids, requested handles and pending-tool args', () => {
  assert.deepEqual(toolTerminalTarget({ tool: 'terminal.send', terminal: 't1', terminal_handle: 't2', terminal_session_id: 'sess_t2' }),
    { sessionId: 'sess_t2', handle: 't2' })
  assert.deepEqual(toolTerminalTarget({ tool: 'terminal.send', terminal: 't2' }), { sessionId: null, handle: 't2' })
  assert.deepEqual(toolTerminalTarget({ name: 'terminal.wait', args: { terminal: 't3' } }), { sessionId: null, handle: 't3' })
  assert.deepEqual(toolTerminalTarget({ name: 'terminal.send', args: { text: 'ls' } }), { sessionId: null, handle: null })
  assert.deepEqual(toolTerminalTarget(null), { sessionId: null, handle: null })
})

test('a tool terminal resolves by session, then handle, and the default when unnamed', () => {
  const live = [t1, t2]
  assert.equal(resolveToolTerminalSessionId(live, { sessionId: 'sess_t2', handle: 't1' }), 'sess_t2')
  assert.equal(resolveToolTerminalSessionId(live, { sessionId: null, handle: 't2' }), 'sess_t2')
  assert.equal(resolveToolTerminalSessionId(live, { sessionId: 'sess_gone', handle: 't2' }), 'sess_t2')
  assert.equal(resolveToolTerminalSessionId(live, { sessionId: null, handle: null }), 'sess_t1')
  // A named terminal that is not live must not silently become the default.
  assert.equal(resolveToolTerminalSessionId(live, { sessionId: null, handle: 't9' }), null)
  assert.equal(resolveToolTerminalSessionId(live, { sessionId: 'sess_gone', handle: null }), null)
  assert.equal(resolveToolTerminalSessionId([], { sessionId: null, handle: null }), null)
})

test('thread cards show one state: running if any terminal is, else the default terminal', () => {
  assert.deepEqual(summarizeThreadTerminals(undefined), { count: 0, state: null })
  assert.deepEqual(summarizeThreadTerminals([]), { count: 0, state: null })
  assert.deepEqual(summarizeThreadTerminals([{ ...t1, state: 'idle' }]), { count: 1, state: 'idle' })
  assert.deepEqual(summarizeThreadTerminals([{ ...t1, state: 'idle' }, { ...t2, state: 'active' }]), { count: 2, state: 'active' })
  assert.deepEqual(summarizeThreadTerminals([{ ...t2, state: 'creating' }, { ...t1, state: 'idle' }]), { count: 2, state: 'idle' })
})

test('display names combine handle and label', () => {
  assert.equal(terminalDisplayName(t1), 't1')
  assert.equal(terminalDisplayName(t2), 't2 · dev server')
  assert.equal(terminalDisplayName({ handle: null, label: 'legacy' }), 'legacy')
  assert.equal(terminalDisplayName({ handle: null, label: null }), 'terminal')
})

test('local list edits append new terminals, replace known ones and remove closed ones', () => {
  const opened = { ...t2, thread_id: 'thread', cwd: '/srv', created: true }
  assert.deepEqual(upsertThreadTerminal([t1], opened), [t1, t2])
  assert.deepEqual(upsertThreadTerminal([t1, t2], { ...t2, state: 'active' }), [t1, { ...t2, state: 'active' }])
  assert.deepEqual(removeThreadTerminal([t1, t2], 'sess_t1'), [t2])
})

test('terminal.open/close/list results yield the live list; failures and other tools do not', () => {
  const payload = { tool: 'terminal.open', kind: 'terminals', ok: true, summary: 'Opened t2',
    terminals: [
      { terminal: 't1', session_id: 'sess_t1', label: null, default: true, state: 'ready', cwd: '/home', machine_id: 'machine' },
      { terminal: 't2', session_id: 'sess_t2', label: 'dev server', default: false, state: 'pending', cwd: null, machine_id: 'other' },
    ] }
  // Each entry names its machine.
  assert.deepEqual(terminalsFromToolPayload(payload), [t1, { ...t2, state: 'pending', machine_id: 'other' }])
  // An entry with no machine is not a usable list: the thread row stays the source.
  assert.equal(terminalsFromToolPayload({ ...payload, terminals: [{ terminal: 't1', session_id: 'sess_t1', state: 'ready' }] }), null)
  assert.equal(terminalsFromToolPayload({ ...payload, ok: false }), null)
  assert.equal(terminalsFromToolPayload({ tool: 'terminal.send', kind: 'command', ok: true }), null)
  assert.equal(terminalsFromToolPayload({ ...payload, terminals: [{ terminal: 't1' }] }), null)
  assert.deepEqual(terminalsFromToolPayload({ ...payload, terminals: [] }), [])
})

test('terminal tags appear only once a transcript shows more than one terminal', () => {
  const row = (payload: Record<string, unknown>) => ({ role: 'tool', tool_payload: payload })
  assert.equal(transcriptUsesSeveralTerminals([
    row({ tool: 'terminal.send', terminal_handle: 't1' }), row({ tool: 'terminal.wait', terminal_handle: 't1' }),
    { role: 'assistant' }, row({ tool: 'web_search' }),
  ]), false)
  assert.equal(transcriptUsesSeveralTerminals([
    row({ tool: 'terminal.send', terminal_handle: 't1' }), row({ tool: 'terminal.send', terminal_handle: 't2' }),
  ]), true)
  assert.equal(transcriptUsesSeveralTerminals([row({ tool: 'terminal.open' })]), true)
})
