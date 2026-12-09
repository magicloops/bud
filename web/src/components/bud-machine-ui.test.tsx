import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act, type ReactElement } from 'react'
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
// The dialogs listen for Escape on `window`.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: globalThis, addEventListener: () => {}, removeEventListener: () => {} })
const { BudStatusProvider } = await import('@/contexts/bud-status-provider')
const { CreateBudDialog } = await import('./create-bud-dialog')
const { AddMachineDialog } = await import('./add-machine-dialog')
const { MachinesScreen } = await import('./machines-screen')
const { BudMachinesTab } = await import('./bud-machines-tab')
const { BudDelete } = await import('./bud-delete')
const { BudClone } = await import('./bud-clone')
const { BudDefaultModel } = await import('./bud-default-model')
import type { ApiBud, ApiBudMachine, ApiMachineInventoryEntry } from '@/lib/api-types'

const machine = (id: string, name: string, status = 'offline'): ApiBudMachine => ({
  machine_id: id, name, os: 'macos', arch: 'arm64', version: '0.1.30', tags: [], capabilities: {},
  status, last_seen_at: null, created_at: '2026-01-01T00:00:00.000Z', is_default: false,
})
const inventory = (entry: ApiBudMachine, bud_ids: string[]): ApiMachineInventoryEntry => ({ ...entry, bud_ids })
const bud = (id: string, name: string, machines: ApiBudMachine[] = []): ApiBud => ({
  bud_id: id, name, accent_color: 'oklch(0.70 0.25 330)', default_model: null, default_reasoning_effort: null,
  created_at: '2026-01-01T00:00:00.000Z',
  default_machine_id: machines.find((entry) => entry.is_default)?.machine_id ?? null, machines,
  cloned_from_bud_id: null, listed: true,
})
const laptop = machine('m_laptop', 'laptop', 'online')
const server = machine('m_server', 'build-server')
const research = bud('bud_research', 'Research', [{ ...laptop, is_default: true }, server])
const writer = bud('bud_writer', 'Writer')

type Request = { url: string; method: string; body: Record<string, unknown> | null }
type Respond = (request: Request) => Response | undefined

async function fixture(body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup()
  try { await body(f) } finally { await f.dispose() }
}
async function setup() {
  const originals = { fetch: globalThis.fetch, error: console.error }
  const requests: Request[] = []
  let respond: Respond = () => undefined
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const request = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    requests.push(request)
    return Promise.resolve().then(() => respond(request) ?? Response.json({ error: 'unexpected_request' }, { status: 500 }))
  }) as typeof fetch
  console.error = () => {}
  let view: ReactTestRenderer | null = null
  const textOf = (node: ReactTestInstance | string): string =>
    typeof node === 'string' ? node : node.children.map(textOf).join('')
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
  return {
    requests,
    writes: () => requests.filter((request) => request.method !== 'GET'),
    setResponse(fn: Respond) { respond = fn },
    async render(node: ReactElement) {
      await act(async () => { view = create(createElement(BudStatusProvider, null, node)) })
      await settle()
    },
    settle,
    text: () => textOf(view!.root),
    button(label: string | RegExp) {
      const found = view!.root.findAll((node) => node.type === 'button' && (typeof label === 'string'
        ? textOf(node) === label || node.props['aria-label'] === label : label.test(textOf(node))))
      assert.ok(found[0], `button ${label}`)
      return found[0]
    },
    hasButton: (label: string) => view!.root.findAll((node) => node.type === 'button' && textOf(node) === label).length > 0,
    field: (id: string) => view!.root.findByProps({ id }),
    dialogs: () => view!.root.findAllByProps({ role: 'dialog' }),
    async click(label: string | RegExp) { await act(async () => this.button(label).props.onClick()); await settle() },
    async submit() {
      await act(async () => view!.root.findByType('form').props.onSubmit({ preventDefault: () => {} }))
      await settle()
    },
    async change(id: string, value: string) { await act(async () => this.field(id).props.onChange({ target: { value } })) },
    async dispose() {
      await act(async () => view?.unmount())
      globalThis.fetch = originals.fetch
      console.error = originals.error
    },
  }
}
const get = (routes: Record<string, unknown>): Respond => (request) =>
  request.method === 'GET' && request.url in routes ? Response.json(routes[request.url]) : undefined

test('create Bud: the account\'s machines are offered, and nothing chosen sends an empty body', async () => fixture(async f => {
  const created: ApiBud[] = []
  f.setResponse((request) => get({ '/api/machines': [inventory(laptop, []), inventory(server, [])] })(request)
    ?? (request.method === 'POST' && request.url === '/api/buds' ? Response.json(bud('bud_new', 'Bud'), { status: 201 }) : undefined))
  await f.render(createElement(CreateBudDialog, { onClose: () => {}, onCreated: (row) => created.push(row) }))
  const options = f.field('new-bud-machine').findAllByType('option').map((option) => option.children.join(''))
  assert.deepEqual(options, ['No machine', 'laptop', 'build-server'])
  await f.submit()
  assert.deepEqual(f.writes(), [{ url: '/api/buds', method: 'POST', body: {} }])
  assert.equal(created[0]?.bud_id, 'bud_new')
}))

test('create Bud: chosen values are sent, and a refusal is shown without closing', async () => fixture(async f => {
  const created: ApiBud[] = []
  f.setResponse((request) => get({ '/api/machines': [inventory(laptop, [])] })(request)
    ?? (request.method === 'POST' ? Response.json({ error: 'machine_not_found' }, { status: 404 }) : undefined))
  await f.render(createElement(CreateBudDialog, { onClose: () => {}, onCreated: (row) => created.push(row) }))
  await f.change('new-bud-name', '  Research  ')
  await f.change('new-bud-machine', 'm_laptop')
  await f.submit()
  assert.deepEqual(f.writes()[0].body, { name: 'Research', machine_id: 'm_laptop' })
  assert.match(f.text(), /That machine is no longer in your account\./)
  assert.equal(created.length, 0)
  assert.equal(f.dialogs().length, 1)
}))

const claimRoutes = (statuses: string[], grantBudId: string | null, budsAfter: ApiBud[]): Respond => {
  let polls = 0
  return (request) => {
    if (request.method === 'POST' && request.url === '/api/device-install-claims') {
      return Response.json({ install_claim_id: 'dic_1', expires_at: '2026-01-01T00:10:00.000Z',
        install_command: "curl -fsSL https://example.test/install.sh | env BUD_CLAIM_ID='bic_x' sh" }, { status: 201 })
    }
    if (request.url === '/api/device-install-claims/dic_1') {
      const status = statuses[Math.min(polls++, statuses.length - 1)]
      return Response.json({ install_claim_id: 'dic_1', status, expires_at: '2026-01-01T00:10:00.000Z',
        redeemed_machine_id: status === 'redeemed' ? 'm_server' : null, grant_bud_id: grantBudId })
    }
    return get({ '/api/buds': budsAfter, '/api/machines': [inventory(server, [])] })(request)
  }
}

test('add machine: the preselected Bud is sent, the command is shown, and redemption names the Bud', async () => fixture(async f => {
  let added = 0
  f.setResponse(claimRoutes(['pending', 'redeemed'], 'bud_writer', [research, bud('bud_writer', 'Writer', [{ ...server, is_default: true }])]))
  await f.render(createElement(AddMachineDialog, { buds: [research, writer], initialBudId: 'bud_writer',
    onClose: () => {}, onAdded: () => { added++ }, pollIntervalMs: 1 }))
  assert.equal(f.field('add-machine-bud').props.value, 'bud_writer')
  assert.equal(f.requests.length, 0)
  await f.click('Get install command')
  assert.deepEqual(f.writes(), [{ url: '/api/device-install-claims', method: 'POST', body: { bud_id: 'bud_writer' } }])
  await f.settle()
  await f.settle()
  assert.match(f.text(), /build-server connected and was added to Writer\./)
  assert.doesNotMatch(f.text(), /BUD_CLAIM_ID/)
  assert.equal(added, 1)
}))

test('add machine: the command is shown while waiting, with a copy control', async () => fixture(async f => {
  f.setResponse(claimRoutes(['pending'], null, []))
  await f.render(createElement(AddMachineDialog, { buds: [research], initialBudId: null,
    onClose: () => {}, onAdded: () => {}, pollIntervalMs: 5 }))
  assert.equal(f.field('add-machine-bud').props.value, '')
  await f.click('Get install command')
  assert.deepEqual(f.writes()[0].body, {})
  assert.match(f.text(), /BUD_CLAIM_ID='bic_x'/)
  assert.match(f.text(), /in your account with no Bud until you add it to one/)
  assert.match(f.text(), /Waiting for the machine to connect/)
  assert.ok(f.button('Copy install command'))
}))

test('add machine: with no Bud chosen, redemption says the machine has no Bud yet', async () => fixture(async f => {
  f.setResponse(claimRoutes(['redeemed'], null, [research]))
  await f.render(createElement(AddMachineDialog, { buds: [research], initialBudId: null,
    onClose: () => {}, onAdded: () => {}, pollIntervalMs: 1 }))
  await f.click('Get install command')
  await f.settle()
  assert.match(f.text(), /build-server connected and is in your account\. No Bud uses it yet\./)
}))

test('add machine: a Bud that did not get the machine is not reported as having it', async () => fixture(async f => {
  // The claim still names the Bud, but the Bud's machines do not include the new one.
  f.setResponse(claimRoutes(['redeemed'], 'bud_writer', [writer]))
  await f.render(createElement(AddMachineDialog, { buds: [writer], initialBudId: 'bud_writer',
    onClose: () => {}, onAdded: () => {}, pollIntervalMs: 1 }))
  await f.click('Get install command')
  await f.settle()
  assert.match(f.text(), /build-server connected and is in your account, but it was not added to Writer\./)
}))

test('add machine: an expired command says nothing was added and offers a new one', async () => fixture(async f => {
  let added = 0
  f.setResponse(claimRoutes(['expired'], null, []))
  await f.render(createElement(AddMachineDialog, { buds: [], initialBudId: null,
    onClose: () => {}, onAdded: () => { added++ }, pollIntervalMs: 1 }))
  await f.click('Get install command')
  await f.settle()
  assert.match(f.text(), /expired before a machine used it\. Nothing was added\./)
  assert.equal(added, 0)
  await f.click('Get a new command')
  assert.equal(f.writes().length, 2)
}))

const machinesRoutes = (extra: Respond = () => undefined): Respond => (request) => extra(request) ?? get({
  '/api/machines': [inventory(laptop, ['bud_research']), inventory(server, [])],
  '/api/buds': [research, writer],
})(request)

test('machines page: each machine shows its facts and the Buds that use it', async () => fixture(async f => {
  f.setResponse(machinesRoutes())
  await f.render(createElement(MachinesScreen, {}))
  const text = f.text()
  for (const expected of ['laptop', 'Online', 'macos / arm64', '0.1.30', 'Connected now', 'Used by Research',
    'build-server', 'Offline', 'Never', 'No Bud uses this machine.']) assert.ok(text.includes(expected), expected)
  assert.ok(f.button('Add machine'))
}))

test('machines page: with no machines it says so and still offers Add machine', async () => fixture(async f => {
  f.setResponse(get({ '/api/machines': [], '/api/buds': [writer] }))
  await f.render(createElement(MachinesScreen, {}))
  assert.match(f.text(), /No machines yet\./)
  await f.click('Add machine')
  assert.equal(f.dialogs().length, 1)
  assert.equal(f.field('add-machine-bud').props.value, '')
}))

test('machines page: removing a machine waits for the confirm, which says what is kept', async () => fixture(async f => {
  f.setResponse(machinesRoutes((request) => request.method === 'DELETE' ? Response.json({ ok: true, machine_id: 'm_laptop' }) : undefined))
  await f.render(createElement(MachinesScreen, {}))
  await act(async () => f.button(/^Remove from account$/).props.onClick())
  assert.equal(f.writes().length, 0)
  const text = f.text()
  assert.match(text, /Every Bud that uses it loses it \(Research\)\./)
  assert.match(text, /Closed: the terminals and file and web views open on it\./)
  assert.match(text, /Not deleted: any Bud, and any conversation or its history\./)
  await f.click('Cancel')
  assert.equal(f.dialogs().length, 0)
  assert.equal(f.writes().length, 0)
  await act(async () => f.button(/^Remove from account$/).props.onClick())
  await f.click('Remove machine')
  assert.deepEqual(f.writes(), [{ url: '/api/machines/m_laptop', method: 'DELETE', body: null }])
  assert.match(f.text(), /laptop removed from your account\./)
}))

test('machines page: Add to Bud offers only Buds that do not use the machine', async () => fixture(async f => {
  f.setResponse(machinesRoutes((request) => request.method === 'PUT' ? Response.json(writer) : undefined))
  await f.render(createElement(MachinesScreen, {}))
  // laptop is used by Research, so Writer is the only candidate and is preselected.
  await act(async () => f.button(/^Add to Bud…$/).props.onClick())
  const select = f.dialogs().length === 0 ? f.button('Add').parent!.findByType('select') : null
  assert.deepEqual(select!.findAllByType('option').map((option) => option.children.join('')), ['Choose a Bud…', 'Writer'])
  assert.equal(select!.props.value, 'bud_writer')
  await f.click('Add')
  assert.deepEqual(f.writes(), [{ url: '/api/buds/bud_writer/machines/m_laptop', method: 'PUT', body: {} }])
  assert.match(f.text(), /laptop added to Writer\./)
}))

test('Bud machines: the default is marked, another can be made default, and account machines can be added', async () => fixture(async f => {
  const updated: ApiBud[] = []
  const spare = machine('m_spare', 'spare')
  f.setResponse((request) => get({ '/api/machines': [inventory(laptop, ['bud_research']), inventory(server, ['bud_research']), inventory(spare, [])] })(request)
    ?? (request.method === 'PUT' ? Response.json(research) : undefined))
  await f.render(createElement(BudMachinesTab, { bud: research, onBudUpdated: (row) => updated.push(row), onAddMachine: () => {} }))
  assert.equal(f.text().match(/Default/g)?.length, 1)
  assert.match(f.text(), /laptopDefault.*Online/)
  assert.deepEqual(f.field('bud-add-machine').findAllByType('option').map((option) => option.children.join('')),
    ['Choose a machine from your account…', 'spare'])
  await f.click('Make default')
  assert.deepEqual(f.writes(), [{ url: '/api/buds/bud_research/machines/m_server', method: 'PUT', body: { is_default: true } }])
  await f.change('bud-add-machine', 'm_spare')
  await f.click('Add')
  assert.deepEqual(f.writes()[1], { url: '/api/buds/bud_research/machines/m_spare', method: 'PUT', body: {} })
  assert.equal(updated.length, 2)
  assert.ok(f.button('Set up a new machine…'))
}))

test('Bud machines: removing one waits for the confirm, which says what closes and what is kept', async () => fixture(async f => {
  f.setResponse((request) => get({ '/api/machines': [] })(request)
    ?? (request.method === 'DELETE' ? Response.json(bud('bud_research', 'Research', [{ ...server, is_default: true }])) : undefined))
  await f.render(createElement(BudMachinesTab, { bud: research, onBudUpdated: () => {} }))
  await f.click('Remove laptop from Research')
  assert.equal(f.writes().length, 0)
  const text = f.text()
  assert.match(text, /Closed: the terminals and file and web views that Research's conversations have open on laptop\./)
  assert.match(text, /Not deleted: Research's conversations and their history\./)
  assert.match(text, /laptop stays in your account/)
  assert.match(text, /Another of Research's machines becomes the default\./)
  await f.click('Remove machine')
  assert.deepEqual(f.writes(), [{ url: '/api/buds/bud_research/machines/m_laptop', method: 'DELETE', body: null }])
}))

test('Bud machines: a Bud with none says what it cannot do', async () => fixture(async f => {
  f.setResponse(get({ '/api/machines': [] }))
  await f.render(createElement(BudMachinesTab, { bud: writer }))
  assert.match(f.text(), /Writer has no machine yet\..*cannot open terminals, files or web views/)
  assert.match(f.text(), /Your account has no machines yet\./)
}))

test('delete Bud: needs the name typed, and says conversations go and machines stay', async () => fixture(async f => {
  const deleted: string[] = []
  f.setResponse((request) => request.method === 'DELETE' ? Response.json({ ok: true, bud_id: 'bud_research', threads_deleted: 3 }) : undefined)
  await f.render(createElement(BudDelete, { bud: research, onBudDeleted: (id) => deleted.push(id) }))
  await f.click('Delete Bud…')
  const text = f.text()
  assert.match(text, /Deleted: Research and every conversation in it\./)
  assert.match(text, /Not deleted: the 2 machines it uses\. They stay in your account/)
  const confirm = () => f.dialogs()[0].findAll((node) => node.type === 'button' && node.children.join('') === 'Delete Bud')[0]
  assert.equal(confirm().props.disabled, true)
  const input = f.dialogs()[0].findByType('input')
  await act(async () => input.props.onChange({ target: { value: 'research' } }))
  assert.equal(confirm().props.disabled, true)
  await act(async () => input.props.onChange({ target: { value: 'Research' } }))
  assert.equal(confirm().props.disabled, false)
  assert.equal(f.writes().length, 0)
  await act(async () => confirm().props.onClick())
  await f.settle()
  assert.deepEqual(f.writes(), [{ url: '/api/buds/bud_research', method: 'DELETE', body: null }])
  assert.deepEqual(deleted, ['bud_research'])
}))

const models = { models: [
  { id: 'model-a', provider: 'openai', provider_model: 'a', display_name: 'Model A', is_default: true,
    reasoning: { kind: 'openai_reasoning_effort', levels: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }], default_level: 'low' } },
  { id: 'model-b', provider: 'anthropic', provider_model: 'b', display_name: 'Model B', is_default: false,
    reasoning: { kind: 'none', levels: [{ value: 'none', label: 'Fast' }], default_level: 'none' } },
] }

test('clone Bud: one click posts a creation key and hands back the clone, with no confirm', async () => fixture(async f => {
  const cloned: ApiBud[] = []
  const copy = { ...bud('bud_copy', 'Research copy', research.machines), cloned_from_bud_id: research.bud_id }
  f.setResponse((request) => request.method === 'POST' && request.url === '/api/buds/bud_research/clone'
    ? Response.json(copy, { status: 201 }) : undefined)
  await f.render(createElement(BudClone, { bud: research, onBudCloned: (row) => cloned.push(row) }))
  assert.match(f.text(), /Conversations are not copied/)
  await f.click('Clone Bud')
  assert.equal(f.dialogs().length, 0)
  assert.equal(f.writes().length, 1)
  assert.equal(f.writes()[0]!.url, '/api/buds/bud_research/clone')
  assert.deepEqual(Object.keys(f.writes()[0]!.body!), ['creation_key'])
  assert.match(String(f.writes()[0]!.body!.creation_key), /^[\w-]{1,128}$/)
  assert.deepEqual(cloned.map((row) => row.bud_id), ['bud_copy'])
}))

test('clone Bud: a refusal is shown, and the retry reuses the creation key', async () => fixture(async f => {
  const cloned: ApiBud[] = []
  let attempts = 0
  f.setResponse((request) => request.method !== 'POST' ? undefined
    : ++attempts === 1 ? Response.json({ error: 'internal_error' }, { status: 500 })
      : Response.json(bud('bud_copy', 'Research copy'), { status: 200 }))
  await f.render(createElement(BudClone, { bud: research, onBudCloned: (row) => cloned.push(row) }))
  await f.click('Clone Bud')
  assert.match(f.text(), /Could not clone the Bud/)
  assert.equal(cloned.length, 0)
  await f.click('Clone Bud')
  assert.equal(f.writes()[1]!.body!.creation_key, f.writes()[0]!.body!.creation_key)
  assert.equal(cloned[0]?.bud_id, 'bud_copy')
}))

test('default model: choosing one saves it with its reasoning; Service default clears it', async () => fixture(async f => {
  const saved: ApiBud[] = []
  f.setResponse((request) => get({ '/api/models?bud_id=bud_research': models })(request)
    ?? (request.method === 'PATCH' ? Response.json({ ...research, default_model: request.body?.default_model ?? null,
      default_reasoning_effort: request.body?.default_reasoning_effort ?? null }) : undefined))
  await f.render(createElement(BudDefaultModel, { bud: research, onBudUpdated: (row) => saved.push(row) }))
  assert.equal(f.field('bud-default-model').props.value, '')
  assert.equal(f.button('Save default model').props.disabled, true)
  await f.change('bud-default-model', 'model-a')
  assert.equal(f.field('bud-default-reasoning').props.value, 'low')
  await f.change('bud-default-reasoning', 'high')
  await f.click('Save default model')
  assert.deepEqual(f.writes(), [{ url: '/api/buds/bud_research', method: 'PATCH', body: { default_model: 'model-a', default_reasoning_effort: 'high' } }])

  await f.render(createElement(BudDefaultModel, { bud: saved[0], onBudUpdated: (row) => saved.push(row) }))
  assert.equal(f.field('bud-default-model').props.value, 'model-a')
  await f.change('bud-default-model', '')
  await f.click('Save default model')
  assert.deepEqual(f.writes()[1].body, { default_model: null })
}))

test('default model: a saved model the catalog no longer lists stays visible as unavailable', async () => fixture(async f => {
  f.setResponse(get({ '/api/models?bud_id=bud_research': models }))
  await f.render(createElement(BudDefaultModel, { bud: { ...research, default_model: 'machine-local:m_gone:llama' } }))
  assert.match(f.text(), /machine-local:m_gone:llama \(currently unavailable\)/)
}))
