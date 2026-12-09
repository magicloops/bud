import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act, type ReactElement } from 'react'
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiMessage, ApiStartedThread } from '@/lib/api-types'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { StartedThreads } = await import('./started-threads')
const { ThreadListedNotice } = await import('./thread-listed-notice')
const { ThreadLink } = await import('./thread-link')
const { ChatTimeline } = await import('./chat-timeline')
const { ThreadToolLink } = await import('@/components/message-renderers/tools/thread-tool-link')
const { ThreadLinksContext } = await import('@/features/threads/thread-links-context')
const { AuthSessionContext } = await import('@/contexts/auth-session-context')

const started = (id: string, extra: Partial<ApiStartedThread> = {}): ApiStartedThread => ({
  thread_id: id, bud_id: 'bud_research', title: null, created_at: '2026-11-01T00:00:00.000Z',
  forked_from_thread_id: null, created_by_thread_id: 't_parent', listed: false, state: 'working', started_count: 0, ...extra,
})
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('')

async function render(element: ReactElement, body: (view: ReactTestRenderer) => void | Promise<void>) {
  let view!: ReactTestRenderer
  await act(async () => { view = create(element) })
  try { await body(view) } finally { await act(async () => view.unmount()) }
}
const buttons = (view: ReactTestRenderer) => view.root.findAllByType('button')

test('started threads: nothing when the thread started none', async () => {
  await render(createElement(StartedThreads, { threads: [] }), (view) => assert.equal(view.toJSON(), null))
})

test('started threads: a collapsed count per state opens to one row per thread, each linking to its own Bud', async () => {
  const opened: string[][] = []
  const threads = [
    started('t_a', { title: 'Check the logs', state: 'working' }),
    started('t_b', { bud_id: 'bud_other', state: 'waiting_for_you', started_count: 2 }),
    started('t_c', { title: 'Old run', state: 'failed' }),
  ]
  await render(createElement(StartedThreads, { threads, onOpenThread: (budId: string, threadId: string) => opened.push([budId, threadId]) }), async (view) => {
    assert.equal(textOf(view.root), 'Started 3 threads1 waiting for you · 1 working · 1 failed')
    assert.equal(view.root.findAllByType('a').length, 0)
    await act(async () => buttons(view)[0]!.props.onClick())
    const links = view.root.findAllByType('a')
    assert.deepEqual(links.map((link) => link.props.href), ['/bud_research/t_a', '/bud_other/t_b', '/bud_research/t_c'])
    assert.deepEqual(links.map(textOf), ['Check the logsWorking', 'Untitled threadstarted 2Waiting for you', 'Old runFailed'])
    // The thread that needs the person is marked apart from the rest.
    const label = (state: string) => view.root.findByProps({ 'data-state': state }).props.className as string
    assert.match(label('waiting_for_you'), /font-semibold/)
    assert.doesNotMatch(label('working'), /font-semibold/)
    await act(async () => links[1]!.props.onClick({ button: 0, preventDefault: () => {} }))
    assert.deepEqual(opened, [['bud_other', 't_b']])
  })
})

test('listed notice: an unlisted thread offers "Add to list"; a listed agent-started one "Remove from list"; others nothing', async () => {
  const calls: boolean[] = []
  const props = { pending: false, error: null, onSetListed: (listed: boolean) => { calls.push(listed) } }
  await render(createElement(ThreadListedNotice, { ...props, listed: false, startedByThread: true }), async (view) => {
    assert.equal(textOf(view.root), 'This thread is not in your thread list.Add to list')
    await act(async () => buttons(view)[0]!.props.onClick())
  })
  await render(createElement(ThreadListedNotice, { ...props, listed: true, startedByThread: true }), async (view) => {
    assert.equal(textOf(view.root), 'This thread is in your thread list.Remove from list')
    await act(async () => buttons(view)[0]!.props.onClick())
  })
  assert.deepEqual(calls, [true, false])
  await render(createElement(ThreadListedNotice, { ...props, listed: true, startedByThread: false }), (view) => assert.equal(view.toJSON(), null))
  // A person's own unlisted thread still says so.
  await render(createElement(ThreadListedNotice, { ...props, listed: false, startedByThread: false, pending: true, error: 'Could not add the thread to your list.' }), (view) => {
    assert.match(textOf(view.root), /not in your thread list\.Add to listCould not add the thread to your list\./)
    assert.equal(buttons(view)[0]!.props.disabled, true)
  })
})

test('tool rows: a settled thread tool result gets "Open thread"; other rows get nothing', async () => {
  const result = { tool: 'thread_start', kind: 'thread', ok: true, summary: 'Started a new thread on the task.', thread_id: 't_new', bud_id: 'bud_other', invocation_id: 'inv' }
  await render(createElement(ThreadToolLink, { payload: result }), (view) => {
    const [link] = view.root.findAllByType('a')
    assert.equal(link!.props.href, '/bud_other/t_new')
    assert.equal(textOf(link!), 'Open thread')
  })
  await render(createElement(ThreadToolLink, { payload: { ...result, ok: false } }), (view) => assert.equal(view.toJSON(), null))
  await render(createElement(ThreadToolLink, { payload: { tool: 'terminal.send', kind: 'terminal', ok: true } }), (view) => assert.equal(view.toJSON(), null))
})

test('tool rows: a thread_wait target without a Bud, so the link uses a known one or asks the page', async () => {
  const wait = { tool: 'thread_wait', kind: 'thread', ok: true, status: 'finished', until: 'all',
    threads: [{ thread_id: 't_new', bud_id: null, invocation_id: 'inv', status: 'succeeded', final_message: 'Done' }] }
  // No page to ask: no link.
  await render(createElement(ThreadToolLink, { payload: wait }), (view) => assert.equal(view.toJSON(), null))
  // The page knows the thread (it is in the started list): an ordinary link.
  await render(createElement(ThreadLinksContext.Provider, { value: { budIdForThread: () => 'bud_other', openThread: () => {} } },
    createElement(ThreadToolLink, { payload: wait })), (view) => {
    assert.equal(view.root.findByType('a').props.href, '/bud_other/t_new')
  })
  // Otherwise the page is asked to find it.
  const asked: Array<[string | null, string]> = []
  await render(createElement(ThreadLinksContext.Provider, { value: { openThread: (budId: string | null, threadId: string) => { asked.push([budId, threadId]) } } },
    createElement(ThreadToolLink, { payload: wait })), async (view) => {
    assert.equal(view.root.findAllByType('a').length, 0)
    await act(async () => buttons(view)[0]!.props.onClick())
  })
  assert.deepEqual(asked, [[null, 't_new']])
})

test('thread link: a plain click navigates in the app; a modified click is left to the browser', async () => {
  const opened: string[][] = []
  await render(createElement(ThreadLink, { budId: 'bud a', threadId: 't/1', onOpenThread: (budId: string, threadId: string) => opened.push([budId, threadId]) }, 'Go'), async (view) => {
    const link = view.root.findByType('a')
    assert.equal(link.props.href, '/bud%20a/t%2F1')
    let prevented = 0
    await act(async () => link.props.onClick({ button: 0, preventDefault: () => { prevented += 1 } }))
    await act(async () => link.props.onClick({ button: 0, ctrlKey: true, preventDefault: () => { prevented += 1 } }))
    assert.equal(prevented, 1)
    assert.deepEqual(opened, [['bud a', 't/1']])
  })
})

const agentMessage = (metadata: Record<string, unknown>): ApiMessage => ({
  client_id: 'm_agent', message_id: 'm_agent', role: 'system', display_role: 'Research',
  content: 'Please review the draft.', created_at: '2026-11-01T10:00:00Z', metadata,
})

async function timeline(messages: ApiMessage[], links: Record<string, unknown>, body: (view: ReactTestRenderer) => void | Promise<void>) {
  await render(createElement(AuthSessionContext.Provider, { value: { currentUser: null, isAuthenticated: true, setCurrentUser: () => {} } },
    createElement(ThreadLinksContext.Provider, { value: links }, createElement(ChatTimeline, { messages }))), body)
}

test('a message from another Bud is shown under that Bud, with its accent and a link to the sending thread', async () => {
  const message = agentMessage({ origin: 'agent', source_bud_name: 'Research', source_bud_id: 'bud_research', source_thread_id: 't_source' })
  await timeline([message], { budAccentColor: (budId: string) => budId === 'bud_research' ? 'oklch(0.7 0.23 30)' : null }, (view) => {
    const article = view.root.findByProps({ 'aria-label': 'Message from Research' })
    assert.match(textOf(article), /^Research · from another thread/)
    assert.match(textOf(article), /Please review the draft\./)
    const link = article.findByType('a')
    assert.equal(link.props.href, '/bud_research/t_source')
    assert.equal(textOf(link), 'Research')
    assert.equal(article.findByProps({ 'data-bud-accent': 'oklch(0.7 0.23 30)' }).props.style.backgroundColor, 'oklch(0.7 0.23 30)')
    // Not a user row (no accent rail), not system or automation chrome.
    assert.doesNotMatch(article.props.className, /italic|bg-muted/)
    assert.equal(view.root.findAllByProps({ 'aria-label': 'Automation trigger' }).length, 0)
    assert.equal(article.findAll((node) => node.props.style?.borderLeftColor !== undefined).length, 0)
  })
})

test('a message from a Bud that is not loaded keeps the name, without colour; no source thread means no link', async () => {
  await timeline([agentMessage({ origin: 'agent' })], {}, (view) => {
    const article = view.root.findByProps({ 'aria-label': 'Message from Research' })
    assert.equal(article.findAllByType('a').length, 0)
    assert.equal(article.findAll((node) => node.props['data-bud-accent'] !== undefined).length, 0)
  })
})

test('an ordinary system row stays hidden', async () => {
  await timeline([agentMessage({})], {}, (view) => {
    assert.doesNotMatch(textOf(view.root), /Please review the draft/)
  })
})

test('tool rows: a wait on several threads links each one by title', async () => {
  const wait = { tool: 'thread_wait', kind: 'thread', ok: true, status: 'waiting', until: 'all', threads: [
    { thread_id: 't_a', bud_id: 'bud_r', title: 'Survey A', status: 'running' },
    { thread_id: 't_b', bud_id: 'bud_r', title: null, status: 'running' },
  ] }
  await render(createElement(ThreadToolLink, { payload: wait }), (view) => {
    assert.deepEqual(view.root.findAllByType('a').map((link) => [link.props.href, textOf(link)]),
      [['/bud_r/t_a', 'Survey A'], ['/bud_r/t_b', 'Thread 2']])
  })
})

test('a thread_wait delivery is a quiet collapsed row listing each thread, with the results inside', async () => {
  const message = agentMessage({ origin: 'agent', kind: 'thread_wait_delivery', until: 'all', source_bud_name: 'Research',
    source_bud_id: 'bud_research', source_thread_id: 't_a', threads: [
      { thread_id: 't_a', bud_id: 'bud_research', title: 'Survey A', status: 'succeeded', reason: null },
      { thread_id: 't_b', bud_id: 'bud_research', title: null, status: 'failed', reason: 'execution_failed' },
    ] })
  await timeline([message], {}, (view) => {
    const article = view.root.findByProps({ 'aria-label': 'Results from other threads' })
    assert.equal(textOf(article.findByType('summary')).startsWith('2 threads finished'), true)
    assert.deepEqual(article.findAllByType('li').map((item) => textOf(item)), ['Survey Asucceeded', 'Thread 2failed'])
    assert.deepEqual(article.findAllByType('a').map((link) => link.props.href), ['/bud_research/t_a', '/bud_research/t_b'])
    assert.match(textOf(article), /Please review the draft\./)
    assert.equal(view.root.findAllByProps({ 'aria-label': 'Message from Research' }).length, 0, "not shown as a message from a Bud")
  })
})

const { ThreadWaitsStrip } = await import('./thread-waits-strip')

const waitFixture = (until: 'all' | 'first', states: string[], id = 'w1') => ({
  wait_id: id, call_id: 'call_1', until, created_at: '2026-12-07T00:00:00.000Z',
  threads: states.map((state, index) => ({ thread_id: `t_${id}_${index}`, bud_id: 'bud_r', title: index === 0 ? 'Survey A' : null,
    invocation_id: `inv_${index}`, state: state as never })),
})

test('waits strip: hidden with nothing pending; otherwise the heading, each thread with its state, and Stop only where it can help', async () => {
  await render(createElement(ThreadWaitsStrip, { waits: [], stopping: null, error: null, onStop: () => {} }), (view) => {
    // An empty, hidden wrapper stays mounted so the column alignment can measure it.
    const json = view.toJSON() as { type: string; props: { hidden?: boolean }; children: unknown } | null
    assert.equal(json?.type, 'div')
    assert.equal(json?.props.hidden, true)
    assert.equal(json?.children, null)
  })
  const stopped: Array<string | undefined> = []
  // One thread left to stop: its own Stop, and no "Stop all".
  await render(createElement(ThreadWaitsStrip, { waits: [waitFixture('all', ['working', 'finished'])], stopping: null, error: null,
    onStop: (threadId?: string) => { stopped.push(threadId) } }), async (view) => {
    assert.match(textOf(view.root), /Waiting for 2 threads/)
    const rows = view.root.findAllByType('li')
    assert.deepEqual(rows.map((row) => textOf(row)), ['Survey AWorkingStop', 'Untitled threadFinished'])
    assert.equal(rows[0]!.findByType('a').props.href, '/bud_r/t_w1_0')
    const stops = buttons(view).filter((button) => /Stop/.test(textOf(button)))
    assert.deepEqual(stops.map((button) => textOf(button)), ['Stop'])
    await act(async () => stops[0]!.props.onClick())
  })
  // Two or more: "Stop all" too.
  await render(createElement(ThreadWaitsStrip, { waits: [waitFixture('all', ['working', 'queued'])], stopping: null, error: null,
    onStop: (threadId?: string) => { stopped.push(threadId) } }), async (view) => {
    const stopAll = buttons(view).find((button) => textOf(button) === 'Stop all')
    assert.ok(stopAll)
    await act(async () => stopAll.props.onClick())
  })
  assert.deepEqual(stopped, ['t_w1_0', undefined])
})

test('waits strip: several waits are grouped, Stop is disabled while one runs, and nothing to stop hides Stop all', async () => {
  await render(createElement(ThreadWaitsStrip, { waits: [waitFixture('all', ['working']), waitFixture('first', ['queued', 'working'], 'w2')],
    stopping: 't_w2_0', error: 'Could not stop that thread.', onStop: () => {} }), (view) => {
    assert.match(textOf(view.root), /^Waiting for 3 threads/)
    assert.match(textOf(view.root), /Waiting for 1 thread.*Waiting for the first of 2/)
    assert.ok(buttons(view).filter((button) => /Stop/.test(textOf(button))).every((button) => button.props.disabled === true))
    assert.match(textOf(view.root), /Stopping…/)
    assert.match(textOf(view.root), /Could not stop that thread\./)
  })
  await render(createElement(ThreadWaitsStrip, { waits: [waitFixture('all', ['finished', 'stopped'])], stopping: null, error: null, onStop: () => {} }), (view) => {
    assert.equal(buttons(view).some((button) => /Stop/.test(textOf(button))), false)
  })
})
