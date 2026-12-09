import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiThread } from '../../lib/api-types'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { useForkSource, useStartedBySource } = await import('./use-fork-source')
const { ForkMarker, StartedByMarker } = await import('../../components/workbench/fork-marker')

const thread = (id: string, extra: Partial<ApiThread> = {}): ApiThread => ({
  thread_id: id, bud_id: 'bud_research', title: null, created_at: '2026-11-01T00:00:00.000Z',
  forked_from_thread_id: null, created_by_thread_id: null, listed: true, ...extra,
})
type Responses = Record<string, { status: number; body: unknown }>

/** Mounts the hook as the thread route does: the marker renders once the source is known. */
async function mount(opened: ApiThread, responses: Responses, body: (view: {
  text: () => string; links: () => ReactTestInstance[]; requests: string[]; opened: string[][] }) => void | Promise<void>) {
  const original = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = ((url: string) => {
    requests.push(String(url))
    const response = responses[String(url)] ?? { status: 500, body: { error: 'unexpected_request' } }
    return Promise.resolve(Response.json(response.body, { status: response.status }))
  }) as typeof fetch
  const openedThreads: string[][] = []
  function Harness() {
    const source = useForkSource(opened)
    return createElement('div', null, source
      ? createElement(ForkMarker, { source, onOpenThread: (budId: string, threadId: string) => openedThreads.push([budId, threadId]) })
      : 'no marker')
  }
  const textOf = (node: ReactTestInstance | string): string =>
    typeof node === 'string' ? node : node.children.map(textOf).join('')
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(Harness)) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    await body({ text: () => textOf(view.root), links: () => view.root.findAllByType('a'), requests, opened: openedThreads })
  } finally {
    await act(async () => view?.unmount())
    globalThis.fetch = original
  }
}
const ok = (body: unknown) => ({ status: 200, body })

test('fork marker: names the source thread and links to it', async () => {
  await mount(thread('t_fork', { forked_from_thread_id: 't_source' }),
    { '/api/threads/t_source': ok(thread('t_source', { title: 'Deploy plan' })) }, async (view) => {
      assert.equal(view.text(), 'Forked from Deploy plan')
      assert.deepEqual(view.requests, ['/api/threads/t_source'])
      const [link] = view.links()
      assert.equal(link!.props.href, '/bud_research/t_source')
      let prevented = false
      await act(async () => link!.props.onClick({ button: 0, preventDefault: () => { prevented = true } }))
      assert.equal(prevented, true)
      assert.deepEqual(view.opened, [['bud_research', 't_source']])
      // A modified click is left to the browser.
      await act(async () => link!.props.onClick({ button: 0, metaKey: true, preventDefault: () => assert.fail('prevented') }))
      assert.equal(view.opened.length, 1)
    })
})

test('fork marker: an untitled source is linked as an untitled thread', async () => {
  await mount(thread('t_fork', { forked_from_thread_id: 't_source' }),
    { '/api/threads/t_source': ok(thread('t_source')) }, (view) => {
      assert.equal(view.text(), 'Forked from an untitled thread')
      assert.equal(view.links().length, 1)
    })
})

test('fork marker: a deleted source is named without a link', async () => {
  await mount(thread('t_fork', { forked_from_thread_id: 't_source' }),
    { '/api/threads/t_source': { status: 404, body: { error: 'thread_not_found' } } }, (view) => {
      assert.equal(view.text(), 'Forked from a deleted thread')
      assert.equal(view.links().length, 0)
    })
})

test('fork marker: a source that cannot be read is not called deleted', async () => {
  await mount(thread('t_fork', { forked_from_thread_id: 't_source' }), {}, (view) => {
    assert.equal(view.text(), 'Forked from another thread')
    assert.equal(view.links().length, 0)
  })
})

test('fork marker: a thread that is not a fork shows none and reads nothing', async () => {
  await mount(thread('t_plain', { forked_from_thread_id: null }), {}, (view) => {
    assert.equal(view.text(), 'no marker')
    assert.deepEqual(view.requests, [])
  })
})

test('started-by marker: names the thread whose agent started this one, with the same handling', async () => {
  function Both() {
    const fork = useForkSource(opened)
    const startedBy = useStartedBySource(opened)
    return createElement('div', null,
      startedBy ? createElement(StartedByMarker, { source: startedBy }) : null,
      fork ? createElement(ForkMarker, { source: fork }) : null)
  }
  const opened = thread('t_child', { created_by_thread_id: 't_parent', forked_from_thread_id: 't_gone' })
  const original = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = ((url: string) => {
    requests.push(String(url))
    return Promise.resolve(String(url) === '/api/threads/t_parent'
      ? Response.json(thread('t_parent', { bud_id: 'bud_other', title: 'Release notes' }))
      : Response.json({ error: 'thread_not_found' }, { status: 404 }))
  }) as typeof fetch
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(Both)) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    const textOf = (node: ReactTestInstance | string): string =>
      typeof node === 'string' ? node : node.children.map(textOf).join('')
    // A thread can carry both markers; "Started by" comes first.
    assert.equal(textOf(view.root), 'Started by Release notesForked from a deleted thread')
    assert.deepEqual(view.root.findAllByType('a').map((link) => link.props.href), ['/bud_other/t_parent'])
    assert.deepEqual(requests.sort(), ['/api/threads/t_gone', '/api/threads/t_parent'])
  } finally {
    await act(async () => view?.unmount())
    globalThis.fetch = original
  }
})

test('a thread a person started, not forked, shows neither marker and reads nothing', async () => {
  const original = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = ((url: string) => { requests.push(String(url)); return Promise.resolve(Response.json({})) }) as typeof fetch
  function Harness() {
    return createElement('div', null, useStartedBySource(thread('t_plain')) ? 'marker' : 'no marker')
  }
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(Harness)) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    assert.deepEqual(view.toJSON(), { type: 'div', props: {}, children: ['no marker'] })
    assert.deepEqual(requests, [])
  } finally {
    await act(async () => view?.unmount())
    globalThis.fetch = original
  }
})
