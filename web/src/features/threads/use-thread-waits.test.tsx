import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiThreadWait } from '../../lib/api-types'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { useThreadWaits } = await import('./use-thread-waits')

const pending = (state: string): ApiThreadWait => ({ wait_id: 'w1', call_id: 'call_1', until: 'all', created_at: '2026-12-07T00:00:00.000Z',
  threads: [{ thread_id: 't_child', bud_id: 'bud_r', title: 'Child', invocation_id: 'inv', state: state as ApiThreadWait['threads'][number]['state'] }] })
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

test('thread waits: read on open, polled while one is pending, and no more once delivered', async () => {
  const answers = [[pending('working')], [pending('working')], []]
  await withFetch((_request, index) => Response.json({ waits: answers[Math.min(index, answers.length - 1)] }), async (requests) => {
    let seen = -1
    function Harness() {
      seen = useThreadWaits('t_parent', false, 20).waits.length
      return null
    }
    let view!: ReactTestRenderer
    await act(async () => { view = create(createElement(Harness)) })
    await wait(5)
    assert.deepEqual(requests.map((request) => request.url), ['/api/threads/t_parent/waits'])
    assert.equal(seen, 1)
    for (let step = 0; step < 20 && seen !== 0; step += 1) await wait(10)
    assert.equal(seen, 0)
    const settledAt = requests.length
    await wait(60)
    assert.equal(requests.length, settledAt, 'nothing pending: no polling')
    await act(async () => view.unmount())
  })
})

test('thread waits: stop one or all posts to the stop route and takes the waits it returns; a refusal is shown', async () => {
  let posts = 0
  await withFetch((request) => {
    if (request.method === 'GET') return Response.json({ waits: [pending('working')] })
    posts += 1
    return posts === 1 ? Response.json({ error: 'internal_error' }, { status: 500 }) : Response.json({ waits: [pending('stopped')] })
  }, async (requests) => {
    let hook!: ReturnType<typeof useThreadWaits>
    function Harness() {
      hook = useThreadWaits('t_parent', false, 10_000)
      return null
    }
    let view!: ReactTestRenderer
    await act(async () => { view = create(createElement(Harness)) })
    await wait(5)
    await act(async () => { await hook.stop('t_child') })
    assert.equal(hook.error, 'Could not stop that thread.')
    assert.equal(hook.stopping, null)
    await act(async () => { await hook.stop() })
    assert.equal(hook.error, null)
    assert.equal(hook.waits[0]!.threads[0]!.state, 'stopped')
    assert.deepEqual(requests.filter((request) => request.method === 'POST').map((request) => [request.url, request.body]), [
      ['/api/threads/t_parent/waits/stop', { thread_id: 't_child' }],
      ['/api/threads/t_parent/waits/stop', {}],
    ])
    await act(async () => view.unmount())
  })
})
