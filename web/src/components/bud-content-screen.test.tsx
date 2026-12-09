import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act, type ReactElement } from 'react'
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { ApiBudContent, ApiBudContentCommit } from '@/lib/api-types'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
// The page listens for `focus` and the dialogs for Escape, both on `window`.
const listeners = new Map<string, Set<() => void>>()
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: globalThis,
  addEventListener: (type: string, handler: () => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(handler)) },
  removeEventListener: (type: string, handler: () => void) => { listeners.get(type)?.delete(handler) },
})
const { BudContentScreen } = await import('./bud-content-screen')
const { BudContentToolContent } = await import('./message-renderers/tools/bud-content')
const { ThreadLinksContext } = await import('@/features/threads/thread-links-context')

const C1 = '1'.repeat(40)
const C2 = '2'.repeat(40)
const C3 = '3'.repeat(40)
const content = (extra: Partial<ApiBudContent> = {}): ApiBudContent => ({
  commit: C2, bud_md: 'Use pnpm.\n',
  files: [{ path: 'BUD.md', size: 10, executable: false }, { path: 'skills/deploy/SKILL.md', size: 40, executable: false }, { path: 'skills/deploy/run.sh', size: 20, executable: true }],
  skills: [{ name: 'deploy', files: ['skills/deploy/SKILL.md', 'skills/deploy/run.sh'] }],
  ...extra,
})
const EMPTY: ApiBudContent = { commit: null, bud_md: '', files: [], skills: [] }
const change = (commit: string, extra: Partial<ApiBudContentCommit> = {}): ApiBudContentCommit => ({
  commit, parent: null, summary: 'Prefer pnpm', actor: 'agent', thread: null, restores: null,
  committed_at: '2026-11-30T10:00:00.000Z', changed_paths: ['BUD.md'], ...extra,
})

type Request = { url: string; method: string; body: Record<string, unknown> | null }
type Respond = (request: Request) => Response | undefined

async function fixture(element: ReactElement, respond: Respond, body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup(element, respond)
  try { await body(f) } finally { await f.dispose() }
}
async function setup(element: ReactElement, initial: Respond) {
  const originals = { fetch: globalThis.fetch, error: console.error }
  const requests: Request[] = []
  let respond = initial
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const request = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(request)
    return Promise.resolve().then(() => respond(request) ?? Response.json({ error: 'unexpected_request' }, { status: 500 }))
  }) as typeof fetch
  console.error = () => {}
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
  let view!: ReactTestRenderer
  await act(async () => { view = create(element) })
  await settle()
  const textOf = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(textOf).join('')
  const button = (label: string) => {
    const found = view.root.findAllByType('button').find((node) => textOf(node) === label)
    assert.ok(found, `no button "${label}"; have: ${view.root.findAllByType('button').map(textOf).join(' | ')}`)
    return found
  }
  return {
    view, requests, textOf, button, settle,
    text: () => textOf(view.root),
    has: (label: string) => view.root.findAllByType('button').some((node) => textOf(node) === label),
    press: async (label: string) => { await act(async () => { button(label).props.onClick() }); await settle() },
    box: () => view.root.findByType('textarea'),
    type: async (value: string) => { await act(async () => { view.root.findByType('textarea').props.onChange({ target: { value } }) }) },
    alerts: () => view.root.findAllByProps({ role: 'alert' }).filter((node) => typeof node.type === 'string').map(textOf),
    respondWith: (next: Respond) => { respond = next },
    writes: () => requests.filter((request) => request.method !== 'GET'),
    dispose: async () => { await act(async () => view.unmount()); globalThis.fetch = originals.fetch; console.error = originals.error },
  }
}
const screen = (props: Record<string, unknown> = {}) => createElement(BudContentScreen, { budId: 'bud_1', budName: 'Scout', ...props })
const BASE = '/api/buds/bud_1/content'
/** A service that holds one content snapshot and one history. */
const service = (state: { content: ApiBudContent; log?: ApiBudContentCommit[] }, extra: Respond = () => undefined): Respond => (request) => {
  const custom = extra(request)
  if (custom) return custom
  if (request.method === 'GET' && request.url === BASE) return Response.json(state.content)
  if (request.method === 'GET' && request.url.startsWith(`${BASE}/log`)) return Response.json({ commits: state.log ?? [], next_before: null })
  return undefined
}

test('a Bud with no content: says what instructions are, and the first save is made against no version', async () => {
  const state = { content: EMPTY }
  await fixture(screen(), service(state, (request) => {
    if (request.method !== 'PUT') return undefined
    state.content = { ...EMPTY, commit: C1, bud_md: 'Use pnpm.\n' }
    return Response.json({ commit: C1, parent: null, changed_paths: ['BUD.md'] })
  }), async (f) => {
    assert.match(f.text(), /This Bud has no instructions of its own yet\./)
    assert.match(f.text(), /The Bud also adds to them itself/)
    assert.equal(f.box().props.value, '')
    assert.equal(f.button('Save').props.disabled, true)
    await f.type('Use pnpm.\n')
    assert.match(f.text(), /Unsaved changes/)
    assert.equal(f.button('Save').props.disabled, false)
    await f.press('Save')
    assert.deepEqual(f.writes().map((request) => [request.method, request.url, request.body]),
      [['PUT', BASE, { expected_commit: null, changes: [{ path: 'BUD.md', content: 'Use pnpm.\n' }] }]])
    assert.match(f.text(), /Instructions saved\./)
    // Read again after the write; the empty-state note is gone and nothing is unsaved.
    assert.doesNotMatch(f.text(), /no instructions of its own yet/)
    assert.equal(f.button('Save').props.disabled, true)
    assert.equal(f.box().props.value, 'Use pnpm.\n')
  })
})

test('loaded instructions: shown as they are, Save only when something changed, and Discard changes puts the text back', async () => {
  await fixture(screen(), service({ content: content() }), async (f) => {
    assert.match(f.text(), /Scout: instructions and skills/)
    assert.equal(f.box().props.value, 'Use pnpm.\n')
    assert.equal(f.box().props['aria-label'], 'This Bud’s instructions')
    assert.match(f.text(), /No unsaved changes/)
    assert.equal(f.button('Save').props.disabled, true)
    assert.equal(f.has('Discard changes'), false)
    await f.type('Use pnpm.\nBe brief.\n')
    assert.equal(f.button('Save').props.disabled, false)
    await f.press('Discard changes')
    assert.equal(f.box().props.value, 'Use pnpm.\n')
    assert.equal(f.button('Save').props.disabled, true)
    assert.equal(f.writes().length, 0)
  })
})

test('a save refused because the content changed: the text is kept, nothing is overwritten, and the current version is offered', async () => {
  const state = { content: content() }
  await fixture(screen(), service(state, (request) => {
    if (request.method !== 'PUT') return undefined
    // The Bud edited its instructions in the meantime.
    state.content = content({ commit: C3, bud_md: 'Use pnpm.\nAsk before deploying.\n' })
    return Response.json({ error: 'stale_commit', commit: C3 }, { status: 409 })
  }), async (f) => {
    await f.type('Use pnpm.\nBe brief.\n')
    await f.press('Save')
    assert.deepEqual(f.writes().map((request) => request.body?.expected_commit), [C2])
    assert.match(f.alerts().join(' '), /This Bud’s content has changed since you opened it\./)
    assert.match(f.alerts().join(' '), /Your text is still here and has not been saved\./)
    assert.equal(f.box().props.value, 'Use pnpm.\nBe brief.\n', 'the person’s text stays')
    assert.equal(f.button('Save').props.disabled, true, 'saving again would overwrite the newer content')
    assert.equal(f.writes().length, 1)
    await f.press('Discard my text and load the current version')
    assert.equal(f.box().props.value, 'Use pnpm.\nAsk before deploying.\n')
    assert.deepEqual(f.alerts(), [])
    // An edit made now is saved against the version just loaded.
    f.respondWith(service(state, (request) => request.method === 'PUT' ? Response.json({ commit: C1, parent: C3, changed_paths: ['BUD.md'] }) : undefined))
    await f.type('Use pnpm.\nAsk before deploying.\nBe brief.\n')
    await f.press('Save')
    assert.equal(f.writes().at(-1)!.body?.expected_commit, C3)
  })
})

test('content that changes in the background: clean text follows it, unsaved text is left alone and flagged', async () => {
  const state = { content: content() }
  await fixture(screen(), service(state), async (f) => {
    state.content = content({ commit: C3, bud_md: 'Changed by the Bud.\n' })
    await act(async () => { for (const handler of listeners.get('focus') ?? []) handler() })
    await f.settle()
    assert.equal(f.box().props.value, 'Changed by the Bud.\n', 'the window regaining focus reads the content again')
    await f.type('My edit.\n')
    state.content = content({ commit: C1, bud_md: 'Changed again.\n' })
    await act(async () => { for (const handler of listeners.get('focus') ?? []) handler() })
    await f.settle()
    assert.equal(f.box().props.value, 'My edit.\n')
    assert.match(f.alerts().join(' '), /has changed since you opened it/)
    assert.equal(f.button('Save').props.disabled, true)
  })
})

test('a change the service refuses shows its reason; a failed load offers another try', async () => {
  const state = { content: content() }
  await fixture(screen(), service(state, (request) => request.method === 'PUT'
    ? Response.json({ error: 'file_too_large', message: 'BUD.md would be 30000 bytes; the limit is 24576.' }, { status: 400 })
    : undefined), async (f) => {
    await f.type('x'.repeat(50))
    await f.press('Save')
    assert.deepEqual(f.alerts(), ['BUD.md would be 30000 bytes; the limit is 24576.'])
    assert.equal(f.box().props.value, 'x'.repeat(50))
    assert.equal(f.button('Save').props.disabled, false)
  })
  let fail = true
  await fixture(screen(), (request) => fail ? Response.json({ error: 'content_unavailable' }, { status: 503 }) : service({ content: content() })(request), async (f) => {
    assert.match(f.alerts().join(' '), /Could not load this Bud’s content\./)
    assert.equal(f.view.root.findAllByType('textarea').length, 0)
    fail = false
    await f.press('Try again')
    assert.equal(f.box().props.value, 'Use pnpm.\n')
  })
})

test('skills: open one to edit its files, add one from a template, and delete one after confirming', async () => {
  const state = { content: content() }
  const files: Record<string, string> = { 'skills/deploy/SKILL.md': '---\nname: deploy\n---\nSteps.\n', 'skills/deploy/run.sh': '#!/bin/sh\n' }
  await fixture(screen(), service(state, (request) => {
    if (request.method === 'GET' && request.url.startsWith(`${BASE}/file?path=`)) {
      const path = decodeURIComponent(request.url.split('path=')[1]!)
      return path in files ? Response.json({ commit: state.content.commit, path, content: files[path] }) : Response.json({ error: 'file_not_found' }, { status: 404 })
    }
    if (request.method === 'PUT') return Response.json({ commit: C3, parent: C2, changed_paths: [] })
    return undefined
  }), async (f) => {
    await f.press('Skills')
    assert.equal(f.has('deploy'), true)
    assert.equal(f.view.root.findAllByType('textarea').length, 0)
    await f.press('deploy')
    // A skill opens on its SKILL.md.
    assert.equal(f.box().props['aria-label'], 'skills/deploy/SKILL.md')
    assert.equal(f.box().props.value, files['skills/deploy/SKILL.md'])
    await f.press('run.sh')
    assert.equal(f.box().props.value, '#!/bin/sh\n')
    await f.type('#!/bin/sh\necho hi\n')
    await f.press('Save')
    assert.deepEqual(f.writes().at(-1)!.body, { expected_commit: C2, changes: [{ path: 'skills/deploy/run.sh', content: '#!/bin/sh\necho hi\n' }] })

    // A bad name is refused before anything is sent.
    const name = () => f.view.root.findByProps({ placeholder: 'deploy-site' })
    const submit = async (form: number) => { await act(async () => { f.view.root.findAllByType('form')[form]!.props.onSubmit({ preventDefault: () => {} }) }); await f.settle() }
    const before = f.writes().length
    for (const bad of ['Deploy Site', 'deploy']) {
      await act(async () => name().props.onChange({ target: { value: bad } }))
      await submit(0)
      assert.equal(f.writes().length, before, bad)
    }
    assert.match(f.alerts().join(' '), /already has a skill with that name/)
    await act(async () => name().props.onChange({ target: { value: 'review-code' } }))
    await submit(0)
    assert.deepEqual(f.writes().at(-1)!.body, { expected_commit: C2, changes: [{ path: 'skills/review-code/SKILL.md',
      content: '---\nname: review-code\ndescription: Say what this skill does and when to use it.\n---\n\nWrite the instructions for this skill here.\n' }] })
    assert.match(f.text(), /Skill review-code added\./)

    // Deleting a skill removes all its files in one write, after a confirmation.
    await f.press('deploy')
    const writes = f.writes().length
    await f.press('Delete skill')
    assert.equal(f.writes().length, writes, 'nothing is deleted before confirming')
    assert.match(f.text(), /The skill and its 2 files are removed from this Bud\./)
    await f.press('Cancel')
    assert.equal(f.writes().length, writes)
    await f.press('Delete skill')
    await act(async () => { f.view.root.findAllByType('button').filter((node) => f.textOf(node) === 'Delete skill').at(-1)!.props.onClick() })
    await f.settle()
    assert.deepEqual(f.writes().at(-1)!.body, { expected_commit: C2, changes: [
      { path: 'skills/deploy/SKILL.md', content: null }, { path: 'skills/deploy/run.sh', content: null }] })
  })
})

test('history: who made each change, a link to the thread, the changes themselves, and restoring a version after confirming', async () => {
  const state = { content: content(), log: [
    change(C2, { summary: 'Edit BUD.md', actor: 'user' }),
    change(C1, { thread: { thread_id: 't_setup', title: 'Setting up' }, changed_paths: ['BUD.md', 'skills/deploy/SKILL.md'] }),
  ] }
  const opened: string[][] = []
  let restoreStatus = 200
  await fixture(screen({ onOpenThread: (budId: string, threadId: string) => opened.push([budId, threadId]) }), service(state, (request) => {
    if (request.method === 'GET' && request.url === `${BASE}/commits/${C1}`) {
      return Response.json({ ...state.log[1], files: [
        { path: 'BUD.md', status: 'added', patch: '--- /dev/null\n+++ b/BUD.md\n@@ -0,0 +1,1 @@\n+Use pnpm.\n' },
        { path: 'skills/deploy/SKILL.md', status: 'added', patch: '--- /dev/null\n+++ b/skills/deploy/SKILL.md\n' }] })
    }
    if (request.method === 'GET' && request.url === `${BASE}/commits/${C2}`) return Response.json({ ...state.log[0], files: [] })
    if (request.method === 'POST' && request.url === `${BASE}/restore`) {
      return restoreStatus === 200 ? Response.json({ commit: C3, parent: C2, changed_paths: ['BUD.md'] })
        : restoreStatus === 409 ? Response.json({ error: 'stale_commit', commit: C3 }, { status: 409 })
        : Response.json({ error: 'no_change', message: 'The change leaves the content as it is' }, { status: 400 })
    }
    return undefined
  }), async (f) => {
    await f.press('History')
    const entries = f.view.root.findAllByType('li')
    assert.equal(entries.length, 2)
    assert.match(f.textOf(entries[0]!), /^Edit BUD\.mdCurrent versionYou · /)
    assert.match(f.textOf(entries[1]!), /^Prefer pnpmScout in Setting up · /)
    assert.match(f.textOf(entries[1]!), /BUD\.md, skills\/deploy\/SKILL\.md/)
    const link = f.view.root.findByType('a')
    assert.equal(link.props.href, '/bud_1/t_setup')
    await act(async () => link.props.onClick({ button: 0, preventDefault: () => {} }))
    assert.deepEqual(opened, [['bud_1', 't_setup']])
    // The page never says "commit".
    assert.doesNotMatch(f.text(), /commit/i)

    // The current version cannot be restored to itself.
    await act(async () => { entries[0]!.findByType('button').props.onClick() })
    await f.settle()
    assert.equal(f.has('Restore this version'), false)

    await act(async () => { entries[1]!.findByType('button').props.onClick() })
    await f.settle()
    assert.deepEqual(f.view.root.findAllByProps({ 'data-diff': 'added' }).map(f.textOf), ['+Use pnpm.'])
    assert.match(f.text(), /Added BUD\.md/)
    assert.match(f.text(), /Added skills\/deploy\/SKILL\.md/)

    await f.press('Restore this version')
    assert.equal(f.writes().length, 0, 'nothing is restored before confirming')
    assert.match(f.text(), /Restore this version\?/)
    assert.match(f.text(), /Nothing is lost/)
    // Refused because the content changed: said plainly, nothing restored, dialog stays.
    restoreStatus = 409
    await f.press('Restore')
    assert.match(f.alerts().join(' '), /changed just now, so nothing was restored/)
    restoreStatus = 400
    await f.press('Restore')
    assert.deepEqual(f.alerts(), ['That version is already the current one.'])
    restoreStatus = 200
    await f.press('Restore')
    assert.deepEqual(f.writes().at(-1), { url: `${BASE}/restore`, method: 'POST', body: { commit: C1, expected_commit: C2 } })
    assert.match(f.text(), /That version is current again\./)
    assert.doesNotMatch(f.text(), /Restore this version\?/)
  })
})

test('history: earlier changes load on request, and a link to one change opens it', async () => {
  const pages: Record<string, { commits: ApiBudContentCommit[]; next_before: string | null }> = {
    '': { commits: [change(C3, { summary: 'Newest' })], next_before: C3 },
    [C3]: { commits: [change(C2, { summary: 'Older' })], next_before: null },
  }
  await fixture(screen({ initialCommit: C1 }), (request) => {
    if (request.url === BASE) return Response.json(content({ commit: C3 }))
    if (request.url.startsWith(`${BASE}/log`)) return Response.json(pages[request.url.includes('before=') ? request.url.split('before=')[1]! : '']!)
    if (request.url === `${BASE}/commits/${C1}`) {
      return Response.json({ ...change(C1, { summary: 'Linked change' }), files: [{ path: 'BUD.md', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b\n' }] })
    }
    return undefined
  }, async (f) => {
    // Opened on the history, with the linked change shown although it is older than the first page.
    assert.match(f.text(), /Linked change/)
    assert.deepEqual(f.view.root.findAllByProps({ 'data-diff': 'removed' }).map(f.textOf), ['-a'])
    assert.equal(f.has('Restore this version'), true)
    assert.doesNotMatch(f.text(), /Older/)
    await f.press('Show earlier changes')
    assert.match(f.text(), /Older/)
    assert.equal(f.has('Show earlier changes'), false)
    assert.ok(f.requests.some((request) => request.url === `${BASE}/log?before=${C3}`))
  })
})

test('tool rows: a change the Bud made links to it on the Bud’s page; a refusal shows the reason; a read says what was read', async () => {
  const opened: Array<[string, string | null]> = []
  const row = (payload: Record<string, unknown>, links: Record<string, unknown> = { budId: 'bud_1', openBudContent: (budId: string, commit: string | null) => opened.push([budId, commit]) }) =>
    createElement(ThreadLinksContext.Provider, { value: links }, createElement(BudContentToolContent, { payload }))
  const patch = { tool: 'bud_apply_patch', kind: 'bud_content', ok: true, commit: C1, changed_paths: ['BUD.md'], args: { summary: 'Prefer pnpm', patch: '…' } }
  const none: Respond = () => undefined
  await fixture(row(patch), none, async (f) => {
    assert.equal(f.text(), 'Changed its own instructions: Prefer pnpmBUD.mdView this change')
    const link = f.view.root.findByType('a')
    assert.equal(link.props.href, `/bud_1/content?commit=${C1}`)
    await act(async () => link.props.onClick({ button: 0, preventDefault: () => {} }))
    assert.deepEqual(opened, [['bud_1', C1]])
    // A modified click keeps its browser meaning.
    await act(async () => link.props.onClick({ button: 0, metaKey: true, preventDefault: () => { throw new Error('must not prevent') } }))
    assert.equal(opened.length, 1)
  })
  // Without a known Bud there is no link, and nothing breaks.
  await fixture(row(patch, {}), none, async (f) => assert.equal(f.view.root.findAllByType('a').length, 0))
  await fixture(row({ ...patch, ok: false, commit: undefined, error: 'patch_does_not_apply', message: 'In BUD.md, these lines were not found' }), none, async (f) => {
    assert.equal(f.text(), 'Did not change its own instructions: Prefer pnpmIn BUD.md, these lines were not found')
    assert.equal(f.view.root.findAllByType('a').length, 0)
  })
  await fixture(row({ tool: 'bud_apply_patch', args: { summary: 'Prefer pnpm' } }), none, async (f) => assert.equal(f.text(), 'Changing its own instructions: Prefer pnpm'))
  await fixture(row({ tool: 'bud_read', kind: 'bud_content', ok: true, path: 'BUD.md', content: 'x' }), none, async (f) => assert.equal(f.text(), 'Read BUD.md'))
  await fixture(row({ tool: 'bud_read', kind: 'bud_content', ok: true, files: [{}, {}] }), none, async (f) => assert.equal(f.text(), 'Listed its own files (2)'))
  await fixture(row({ tool: 'bud_read', kind: 'bud_content', ok: false, args: { path: 'nope.md' }, message: 'nope.md does not exist.' }), none, async (f) =>
    assert.equal(f.text(), 'Could not read nope.md: nope.md does not exist.'))
})

test('skills: descriptions, a skill that needs fixing, built-in skills, and SKILL.md cannot be deleted on its own', async () => {
  const state = { content: content({
    skills: [
      { name: 'deploy', description: 'Deploy the app.', valid: true, problem: null, files: ['skills/deploy/SKILL.md', 'skills/deploy/run.sh'] },
      { name: 'broken', description: null, valid: false, problem: 'The frontmatter needs a description.', files: ['skills/broken/SKILL.md'] },
    ],
    built_in_skills: [
      { name: 'browser', description: 'Using the Bud browser.', replaced: false },
      { name: 'frontend', description: 'Building a user interface.', replaced: true },
    ],
  }) }
  await fixture(screen(), service(state, (request) => request.method === 'GET' && request.url.startsWith(`${BASE}/file?path=`)
    ? Response.json({ commit: C2, path: decodeURIComponent(request.url.split('path=')[1]!), content: 'x\n' }) : undefined), async (f) => {
    await f.press('Skills')
    // Built-in skills are listed with what they are for; a replaced one says so.
    assert.match(f.text(), /browser: Using the Bud browser\./)
    assert.match(f.text(), /frontend \(replaced by this Bud’s own skill\)/)
    await f.press('deploy')
    assert.match(f.text(), /Deploy the app\./)
    // SKILL.md has no delete of its own; another file in the skill does.
    assert.equal(f.has('Delete this file'), false)
    await f.press('run.sh')
    assert.equal(f.has('Delete this file'), true)
    // A skill the Bud cannot use is marked, with the reason.
    await f.press('broken (needs fixing)')
    assert.deepEqual(f.alerts(), ['The Bud cannot use this skill yet. The frontmatter needs a description.'])
  })
})
