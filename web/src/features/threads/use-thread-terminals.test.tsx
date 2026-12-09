import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { useThreadTerminals } = await import('./use-thread-terminals')
import type { ThreadTerminal } from './thread-terminals'

const terminal = (handle: string, extra: Partial<ThreadTerminal> = {}): ThreadTerminal => ({
  session_id: `sess_${handle}`, handle, label: null, state: 'ready', is_default: false, machine_id: 'machine', ...extra,
})
const t1 = terminal('t1', { is_default: true })
const t2 = terminal('t2')
const t3 = terminal('t3')

async function fixture(body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup()
  try { await body(f) } finally { await f.dispose() }
}
async function setup() {
  const originals = { fetch: globalThis.fetch, error: console.error }
  const requests: { url: string; method: string; body: Record<string, unknown> | null }[] = []
  let respond: (url: string, init?: RequestInit) => Response | Promise<Response> = () => Response.json({})
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null })
    return Promise.resolve().then(() => respond(String(url), init))
  }) as typeof fetch
  console.error = () => {}
  let view: ReactTestRenderer | null = null
  let hook!: ReturnType<typeof useThreadTerminals>
  function Host({ row, target }: { row: ThreadTerminal[] | undefined; target?: { sessionId: string | null; handle: string | null } }) {
    hook = useThreadTerminals({ threadId: 'thread', rowTerminals: row, initialTarget: target,
      shouldAbortForUnauthorized: response => response?.status === 401 })
    return null
  }
  return {
    requests,
    get hook() { return hook },
    setResponse(fn: typeof respond) { respond = fn },
    async render(row: ThreadTerminal[] | undefined, target?: { sessionId: string | null; handle: string | null }) {
      await act(async () => {
        const node = createElement(Host, { row, target })
        if (view) view.update(node); else view = create(node)
      })
    },
    async dispose() {
      await act(async () => view?.unmount())
      globalThis.fetch = originals.fetch
      console.error = originals.error
    },
  }
}

test('selection follows the row: default first, a closed selection falls back, an empty thread selects none', async () => fixture(async f => {
  const row = [t1, t2, t3]
  await f.render(row)
  assert.equal(f.hook.selectedSessionId, 'sess_t1')
  await act(async () => f.hook.selectTerminal('sess_t3'))
  assert.equal(f.hook.selectedSessionId, 'sess_t3')
  // The owner feed drops t3 (the agent closed it): back to the default.
  await f.render([t1, t2])
  assert.equal(f.hook.selectedSessionId, 'sess_t1')
  await act(async () => f.hook.selectTerminal('sess_t2'))
  await f.render([t2])
  assert.equal(f.hook.selectedSessionId, 'sess_t2')
  await f.render([])
  assert.equal(f.hook.selectedSessionId, null)
  // The pane resolves a default for the empty thread and reports it.
  await act(async () => f.hook.noteTerminal({ ...t1, session_id: 'sess_new' }))
  assert.equal(f.hook.selectedSessionId, 'sess_new')
}))

test('a tool pending at open selects the terminal it names; tool calls follow by handle or session', async () => fixture(async f => {
  await f.render([t1, t2, t3], { sessionId: null, handle: 't2' })
  assert.equal(f.hook.selectedSessionId, 'sess_t2')
  await act(async () => f.hook.followTool({ sessionId: 'sess_t3', handle: 't3' }))
  assert.equal(f.hook.selectedSessionId, 'sess_t3')
  await act(async () => f.hook.followTool({ sessionId: null, handle: 't9' }))
  assert.equal(f.hook.selectedSessionId, 'sess_t3')
  await act(async () => f.hook.followTool({ sessionId: null, handle: null }))
  assert.equal(f.hook.selectedSessionId, 'sess_t1')
}))

test('terminal.open results extend the list before the feed does, so a following call can be shown', async () => fixture(async f => {
  await f.render([t1])
  await act(async () => f.hook.applyToolPayload({ tool: 'terminal.open', kind: 'terminals', ok: true, terminals: [
    { terminal: 't1', session_id: 'sess_t1', label: null, default: true, state: 'ready', cwd: null, machine_id: 'machine' },
    { terminal: 't2', session_id: 'sess_t2', label: 'dev', default: false, state: 'pending', cwd: null, machine_id: 'other' },
  ] }))
  assert.deepEqual(f.hook.terminals.map(entry => entry.handle), ['t1', 't2'])
  assert.deepEqual(f.hook.terminals.map(entry => entry.machine_id), ['machine', 'other'])
  await act(async () => f.hook.followTool({ sessionId: null, handle: 't2' }))
  assert.equal(f.hook.selectedSessionId, 'sess_t2')
}))

test('opening posts a fresh request key, selects the new terminal, and reuses the key only for a retry', async () => fixture(async f => {
  await f.render([t1])
  let fail = true
  f.setResponse(() => {
    if (fail) throw new TypeError('network down')
    return Response.json({ ...t2, thread_id: 'thread', cwd: null, cols: 80, rows: 24, created: true }, { status: 201 })
  })
  await act(async () => { await f.hook.openTerminal() })
  assert.match(f.hook.notice ?? '', /Could not open a terminal/)
  assert.equal(f.hook.terminals.length, 1)
  fail = false
  await act(async () => { await f.hook.openTerminal() })
  assert.equal(f.hook.notice, null)
  assert.deepEqual(f.hook.terminals.map(entry => entry.session_id), ['sess_t1', 'sess_t2'])
  assert.equal(f.hook.selectedSessionId, 'sess_t2')
  await act(async () => { await f.hook.openTerminal() })
  const keys = f.requests.map(request => request.body?.request_key)
  assert.deepEqual(f.requests.map(request => `${request.method} ${request.url}`), Array(3).fill('POST /api/threads/thread/terminals'))
  assert.equal(typeof keys[0], 'string')
  assert.equal(keys[1], keys[0]) // retry of the failed action
  assert.notEqual(keys[2], keys[0]) // a new action
  assert.deepEqual(Object.keys(f.requests[0].body!), ['request_key'])
}))

test('the terminal limit is reported and changes nothing', async () => fixture(async f => {
  await f.render([t1])
  f.setResponse(() => Response.json({ error: 'terminal_limit_reached', limit: 8, open_terminals: ['t1'] }, { status: 409 }))
  await act(async () => { await f.hook.openTerminal() })
  assert.equal(f.hook.notice, 'This thread already has 8 terminals open. Close one to open another.')
  assert.equal(f.hook.terminals.length, 1)
  assert.equal(f.hook.selectedSessionId, 'sess_t1')
  assert.equal(f.hook.opening, false)
  await act(async () => f.hook.dismissNotice())
  assert.equal(f.hook.notice, null)
}))

test('a Bud with no machine cannot open a terminal', async () => fixture(async f => {
  await f.render([])
  f.setResponse(() => Response.json({ error: 'no_machine' }, { status: 409 }))
  await act(async () => { await f.hook.openTerminal() })
  assert.equal(f.hook.notice, 'This Bud has no machine yet.')
  assert.equal(f.hook.terminals.length, 0)
  f.setResponse(() => Response.json({ error: 'machine_not_granted' }, { status: 409 }))
  await act(async () => { await f.hook.openTerminal() })
  assert.equal(f.hook.notice, 'This Bud cannot use that machine.')
}))

test('closing deletes that session and falls back; a failed close keeps it', async () => fixture(async f => {
  await f.render([t1, t2])
  await act(async () => f.hook.selectTerminal('sess_t2'))
  f.setResponse(() => Response.json({ error: 'terminal_unavailable' }, { status: 503 }))
  await act(async () => { assert.equal(await f.hook.closeTerminal('sess_t2'), false) })
  assert.equal(f.hook.selectedSessionId, 'sess_t2')
  assert.match(f.hook.notice ?? '', /Could not close the terminal/)
  f.setResponse(() => Response.json({ ok: true, session_id: 'sess_t2' }))
  await act(async () => { assert.equal(await f.hook.closeTerminal('sess_t2'), true) })
  assert.deepEqual(f.requests.at(-1), { url: '/api/threads/thread/terminals/sess_t2', method: 'DELETE', body: null })
  assert.deepEqual(f.hook.terminals, [t1])
  assert.equal(f.hook.selectedSessionId, 'sess_t1')
  assert.equal(f.hook.closingSessionId, null)
}))
