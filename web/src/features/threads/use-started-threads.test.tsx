import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiThread } from '../../lib/api-types'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { useStartedThreads } = await import('./use-started-threads')
const { useThreadListed } = await import('./use-thread-listed')

const row = (state: string) => ({ thread_id: 't_child', bud_id: 'bud_research', title: 'Child', created_at: '2026-11-01T00:00:00.000Z',
  forked_from_thread_id: null, created_by_thread_id: 't_parent', listed: false, state, started_count: 0 })
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })

type Request = { url: string; method: string; body: unknown }
async function withFetch(respond: (request: Request, index: number) => Response, body: (requests: Request[]) => Promise<void>) {
  const original = globalThis.fetch
  const requests: Request[] = []
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const request = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(request)
    return Promise.resolve(respond(request, requests.length - 1))
  }) as typeof fetch
  try { await body(requests) } finally { globalThis.fetch = original }
}

test('started threads: read on open, read again while one is moving, and no more once all are settled', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const states = ['working', 'working', 'finished']
  await withFetch((_request, index) => Response.json({ threads: [row(states[Math.min(index, states.length - 1)]!)] }), async (requests) => {
    let seen: string[] = []
    function Harness() {
      seen = useStartedThreads('t_parent', false, 20).threads.map((thread) => thread.state)
      return null
    }
    let view!: ReactTestRenderer
    await act(async () => { view = create(createElement(Harness)) })
    t.after(async () => { await act(async () => view.unmount()) })
    assert.deepEqual(requests.map((request) => request.url), ['/api/threads/t_parent/started'])
    assert.deepEqual(seen, ['working'])
    for (let step = 0; step < 2; step += 1) {
      await act(async () => { t.mock.timers.tick(20) })
    }
    assert.deepEqual(seen, ['finished'])
    assert.ok(requests.length >= 3)
    const settledAt = requests.length
    await act(async () => { t.mock.timers.tick(100) })
    assert.equal(requests.length, settledAt)
  })
})

test('started threads: an active parent discovers its first CLI child without a tool result', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  await withFetch((_request, index) => Response.json({ threads: index ? [row('finished')] : [] }), async (requests) => {
    let hook!: ReturnType<typeof useStartedThreads>
    function Harness({ active }: { active: boolean }) {
      hook = useStartedThreads('t_parent', active, 5000)
      return null
    }
    let view!: ReactTestRenderer
    await act(async () => { view = create(createElement(Harness, { active: true })) })
    t.after(async () => { await act(async () => view.unmount()) })
    assert.equal(hook.threads.length, 0)
    await act(async () => { t.mock.timers.tick(5000) })
    assert.equal(hook.threads[0]?.thread_id, 't_child')
    await act(async () => view.update(createElement(Harness, { active: false })))
    const settled = requests.length
    await act(async () => { t.mock.timers.tick(10000) })
    assert.equal(requests.length, settled)
  })
})

test('started threads: a turn starting or ending, and refresh(), read the list again; a failed read keeps the last list', async () => {
  await withFetch((_request, index) => index === 0 ? Response.json({ threads: [row('finished')] })
    : index === 1 ? Response.json({ error: 'internal_error' }, { status: 500 }) : Response.json({ threads: [] }), async (requests) => {
    let hook!: ReturnType<typeof useStartedThreads>
    function Harness({ active }: { active: boolean }) {
      hook = useStartedThreads('t_parent', active, 10_000)
      return null
    }
    let view!: ReactTestRenderer
    await act(async () => { view = create(createElement(Harness, { active: false })) })
    await wait(5)
    assert.equal(hook.threads.length, 1)
    await act(async () => view.update(createElement(Harness, { active: true })))
    await wait(5)
    assert.equal(requests.length, 2)
    assert.equal(hook.threads.length, 1)
    await act(async () => hook.refresh())
    await wait(5)
    assert.equal(requests.length, 3)
    assert.equal(hook.threads.length, 0)
    await act(async () => view.unmount())
  })
})

const thread = (extra: Partial<ApiThread> = {}): ApiThread => ({ thread_id: 't_child', bud_id: 'bud_research', title: 'Child',
  created_at: '2026-11-01T00:00:00.000Z', forked_from_thread_id: null, created_by_thread_id: 't_parent', listed: false, ...extra })

test('listing a thread: PATCH listed, the returned row goes to the caller, and a refusal is shown', async () => {
  let attempts = 0
  await withFetch((request) => ++attempts === 1 ? Response.json({ error: 'internal_error' }, { status: 500 })
    : Response.json(thread({ listed: (request.body as { listed: boolean }).listed })), async (requests) => {
    const changed: ApiThread[] = []
    const onChanged = (row: ApiThread) => { changed.push(row) }
    let hook!: ReturnType<typeof useThreadListed>
    function Harness() {
      hook = useThreadListed(thread(), onChanged)
      return null
    }
    let view!: ReactTestRenderer
    await act(async () => { view = create(createElement(Harness)) })
    assert.equal(hook.listed, false)
    await act(async () => { await hook.setListed(true) })
    assert.match(hook.error ?? '', /Could not add the thread to your list/)
    assert.equal(hook.listed, false)
    assert.equal(changed.length, 0)
    await act(async () => { await hook.setListed(true) })
    assert.equal(hook.error, null)
    assert.equal(hook.listed, true)
    assert.deepEqual(changed.map((row) => row.listed), [true])
    await act(async () => { await hook.setListed(false) })
    assert.equal(hook.listed, false)
    assert.deepEqual(requests.map((request) => [request.method, request.url, request.body]), [
      ['PATCH', '/api/threads/t_child/listed', { listed: true }],
      ['PATCH', '/api/threads/t_child/listed', { listed: true }],
      ['PATCH', '/api/threads/t_child/listed', { listed: false }],
    ])
    await act(async () => view.unmount())
  })
})
