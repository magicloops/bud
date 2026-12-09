import {beforeEach, afterEach} from 'node:test'
import {StateSocket} from './state-feed.fixture'
const realSocket = globalThis.WebSocket
beforeEach(() => { StateSocket.all = []; globalThis.WebSocket = StateSocket as unknown as typeof WebSocket })
afterEach(() => { globalThis.WebSocket = realSocket })
import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement, act } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'
import type { BrowserFrame } from './media'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  if (url.endsWith('/features/browser/media.ts')) return { format: 'module', source: 'export class BrowserCanvas { constructor(...args) { return new globalThis.__testBrowserCanvas(...args) } }', shortCircuit: true };
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

for (const mobile of [false, true]) test(`takeover keeps one private socket without redundant ensure (${mobile ? 'mobile' : 'web'})`, async () => {
  const originalFetch = globalThis.fetch;
  const originalAnimationFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame;
  const clients: FakeCanvas[] = [];
  class FakeCanvas {
    frame = null;
    closed = false;
    constructor(_canvas: unknown, _url: string, _viewer: string, readonly status: (state: string) => void) { clients.push(this); }
    close() { this.closed = true; this.status('unavailable'); }
  }
  Object.assign(globalThis, { __testBrowserCanvas: FakeCanvas });
  let privateControl = false;
  let rejectAcquire = true;
  let ensures = 0;
  let acquireReply!: (reply: Response) => void;
  const operations: string[] = [];
  const snapshot = () => ({ session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen',
    state: 'ready', runtime_status: 'available', revision: privateControl ? 2 : operations.includes('release') ? 3 : 1,
    control_state: privateControl ? 'human_private' : 'agent', can_view: !privateControl,
    owns_control: privateControl, override_id: privateControl ? 'override' : null });
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/ensure')) { ensures++; return Response.json(snapshot()); }
    if (String(url).endsWith('/control')) {
      const operation = JSON.parse(String(init?.body)).operation;
      operations.push(operation);
      if (operation === 'acquire') {
        if (rejectAcquire) return Response.json({ error: 'browser_busy' }, { status: 409 });
        return new Promise(resolve => { acquireReply = resolve; });
      }
      if (operation === 'release') privateControl = false;
    }
    return Response.json(snapshot());
  };
  const { BrowserViewer } = await import('./viewer');
  let view!: ReactTestRenderer;
  const take = () => view.root.findAllByType('button').find(b => b.children.includes('Take control'))!.props.onClick();
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser', mobile }),
      { createNodeMock: element => element.type === 'canvas'
        ? Object.assign(new EventTarget(), { style: {}, clientWidth: 640, clientHeight: 480 })
        : ({ value: '' }) }); });
    assert.equal(ensures, 1);
    await act(async () => take());
    assert.equal(clients.length, 2, 'failed acquisition restores passive viewing');
    assert.equal(ensures, 1);
    const passive = clients.at(-1)!;
    rejectAcquire = false;
    await act(async () => { void take(); });
    assert.equal(passive.closed, true);
    await act(async () => { passive.status('unavailable'); StateSocket.change(); });
    assert.equal(ensures, 1, 'expected passive fence must not request recovery');
    await act(async () => { privateControl = true; acquireReply(Response.json(snapshot())); });
    assert.equal(clients.length, 3);
    const privateClient = clients.at(-1)!;
    await act(async () => { passive.status('unavailable'); StateSocket.change(); });
    assert.equal(privateClient.closed, false);
    assert.equal(clients.length, 3);
    assert.equal(ensures, 1);
    assert.deepEqual(operations, ['acquire', 'acquire']);
    // An actual failure of the new private socket still releases immediately.
    await act(async () => privateClient.status('unavailable'));
    assert.deepEqual(operations, ['acquire', 'acquire', 'release']);
    assert.match(view.root.findByProps({ role: 'alert' }).children.join(''), /Browser view was lost/);
    await act(async () => StateSocket.change());
    assert.notEqual(clients.at(-1), privateClient, 'recovery creates an authorized passive connection');
    await act(async () => clients.at(-1)!.status('connected'));
    assert.equal(view.root.findAllByProps({role:'alert'}).length, 0, 'a fresh passive view resolves its control-loss error');
    assert.match(JSON.stringify(view.toJSON()), /Control ended/);
    assert.deepEqual(operations, ['acquire', 'acquire', 'release'], 'recovery must remain passive');
    await act(async () => { void take(); });
    assert.equal(JSON.stringify(view.toJSON()).includes('Control ended.'), false, 'new takeover clears the resolved notice before its response');
    await act(async () => { privateControl = true; acquireReply(Response.json({...snapshot(), revision:4})); });
    await act(async () => clients.at(-1)!.status('connected'));
    assert.equal(JSON.stringify(view.toJSON()).includes('You have control'), false);
    assert.ok(view.root.findAllByType('button').some(b => b.children.includes('Return to agent')));
    assert.equal(JSON.stringify(view.toJSON()).includes('Control ended.'), false, 'private control must not show a passive recovery notice');

  } finally {
    if (view) await act(async () => view.unmount());
    globalThis.fetch = originalFetch;
    globalThis.requestAnimationFrame = originalAnimationFrame;
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas');
  }
});

test('private fit fences input; input failure survives a late renewal and releases without return', async () => {
  const originalAnimationFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  const originalFetch = globalThis.fetch
  const originalObserver = globalThis.ResizeObserver
  const originalInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  let heartbeat: (() => void) | undefined
  globalThis.setInterval = ((callback: () => void) => { heartbeat = callback; return 12345 }) as typeof setInterval
  globalThis.clearInterval = (() => { heartbeat = undefined }) as typeof clearInterval
  const clients: FakeCanvas[] = []
  class FakeCanvas {
    frame: BrowserFrame | null = null
    closed = false
    status: (state: string, targets?: BrowserFrame['targets']) => void
    constructor(_canvas: unknown, _url: string, _viewer: string, status: FakeCanvas['status']) { this.status = status; clients.push(this) }
    show(viewport?: string) {
      this.frame = { target_id: 'page', document_id: 'doc', frame_token: 'frame', viewport_id: viewport, width: 640, height: 480, targets: [{ target_id: 'page', origin: 'https://example.test' }] }
      this.status('connected', this.frame.targets)
    }
    close() { this.closed = true; this.frame = null; this.status('unavailable') }
  }
  Object.assign(globalThis, { __testBrowserCanvas: FakeCanvas })
  globalThis.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver
  const metadata = { session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: 'agent', revision: 1, can_view: true, can_resize_viewport: true, handoff: { reason: 'Sign in and return control.' } }
  const operations: string[] = []
  const sizes: unknown[] = []
  let resizeReply!: (reply: Response) => void
  let renewReply!: (reply: Response) => void
  let rejectInput = false
  let rejectionCode = "browser_input_uncertain"
  const inputs: Record<string, unknown>[] = []
  let keyboardFocus = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/input')) {
      inputs.push(JSON.parse(String(init?.body)).input)
      return rejectInput ? Response.json({ error: rejectionCode }, { status: 409 }) : Response.json({ focus_token: 'focus' })
    }
    if (String(url).endsWith('/viewport')) {
      sizes.push(JSON.parse(String(init?.body)))
      return new Promise(resolve => { resizeReply = resolve })
    }
    if (String(url).endsWith('/control')) {
      const operation = JSON.parse(String(init?.body)).operation
      operations.push(operation)
      if (operation === 'renew') return new Promise(resolve => { renewReply = resolve })
      return Response.json({ ...metadata, handoff: undefined, override_id: 'override', control_state: operation === 'acquire' ? 'human_private' : 'paused', revision: 2, can_view: false })
    }
    return Response.json(metadata)
  }
  const { BrowserViewer } = await import('./viewer')
  let view!: ReactTestRenderer
  const canvas = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }) })
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser', embedded: true }), { createNodeMock: element => {
      if (element.type === 'canvas') return canvas
      if (element.type === 'textarea') return { value: '', focus(options: unknown) { assert.deepEqual(options, { preventScroll: true }); keyboardFocus++ } }
      if (element.type === 'div') return { getBoundingClientRect: () => ({ width: 640, height: 480 }) }
      return null
    } }) })
    await act(async () => clients.at(-1)!.show())
    assert.equal(sizes.length, 0) // Passive viewing never changes remote geometry.
    const take = view.root.findAllByType('button').find(button => button.children.includes('Take control'))!
    await act(async () => take.props.onClick())
    assert.equal(view.root.findAllByType('p').some(p => p.children.includes('Sign in and return control.')), true)
    await act(async () => clients.at(-1)!.show())
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Fit to this device'))!.props.onClick())
    await act(async () => new Promise(resolve => setTimeout(resolve, 180)))
    assert.equal(sizes.length, 1)
    const connections = clients.length
    const controls = view.root.findByProps({ 'aria-label': 'More browser options' })
    await act(async () => controls.props.onClick())
    assert.equal(view.root.findByProps({ 'aria-label': 'Browser options' }).props.hidden, false)
    await act(async () => controls.props.onClick())
    assert.equal(view.root.findByProps({ 'aria-label': 'Browser options' }).props.hidden, true)
    assert.equal(sizes.length, 1)
    assert.equal(clients.length, connections)
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    await act(async () => resizeReply(Response.json({ viewport_applied: true, viewport_id: 'new-size' })))
    await act(async () => clients.at(-1)!.show('old-size'))
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    await act(async () => clients.at(-1)!.show('new-size'))
    assert.equal(view.root.findByType('textarea').props.disabled, false)
    assert.equal(clients.length, connections) // Fit does not remount media.
    await act(async () => view.root.findByType('canvas').props.onClick({ clientX: 10, clientY: 10 }))
    assert.equal(keyboardFocus, 1)
    assert.equal(view.root.findByProps({ 'aria-label': 'Browser options' }).props.hidden, true)
    const textEvent = { nativeEvent: { isComposing: false }, target: { value: 'Hello' } }
    await act(async () => view.root.findByType('textarea').props.onChange(textEvent))
    assert.deepEqual(inputs.at(-1), { kind: 'text', text: 'Hello', focus_token: 'focus' })
    assert.equal(textEvent.target.value, '')
    assert.equal(view.root.findByProps({ 'aria-label': 'Browser options' }).props.hidden, true)
    // Known field rejections remain recoverable and expose only safe diagnostics.
    for (const code of ['browser_stale_or_unsupported_focus', 'untrusted response with private text']) {
      rejectionCode = code
      rejectInput = true
      const count = inputs.length
      await act(async () => view.root.findByType('textarea').props.onChange({ nativeEvent: { isComposing: false }, target: { value: 'x' } }))
      assert.equal(inputs.length, count + 1) // No replay.
      const message = JSON.stringify(view.toJSON())
      if (code.startsWith('browser_')) assert.match(message, /browser_stale_or_unsupported_focus/)
      else assert.equal(message.includes(code), false)
      assert.equal(view.root.findByType('textarea').props.disabled, false)
      await act(async () => view.root.findByType('textarea').props.onChange({ nativeEvent: { isComposing: false }, target: { value: 'y' } }))
      assert.equal(inputs.length, count + 1) // Cleared focus: rejected locally.
      assert.match(JSON.stringify(view.toJSON()), /viewer_focus_required/)
      rejectInput = false
      await act(async () => view.root.findByType('canvas').props.onClick({ clientX: 10, clientY: 10 }))
    }
    rejectionCode = 'browser_input_uncertain'
    rejectInput = true
    await act(async () => heartbeat!())
    await act(async () => view.root.findByType('canvas').props.onClick({ clientX: 10, clientY: 10 }))
    const failure = view.root.findByProps({ role: 'alert' }).children.join('')
    assert.match(failure, /input was not confirmed/)
    assert.match(JSON.stringify(view.toJSON()), /browser_input_uncertain; click; screenshots; \d+ ms/)
    assert.equal(heartbeat, undefined)
    await act(async () => renewReply(Response.json({ ...metadata, override_id: 'override', control_state: 'human_private', revision: 2, can_view: false })))
    assert.equal(view.root.findByProps({ role: 'alert' }).children.join(''), failure)
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    await act(async () => { StateSocket.change(); clients.at(-1)!.show() })
    assert.equal(view.root.findByProps({ role: 'alert' }).children.join(''), failure, 'passive frame must not erase unconfirmed input')
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Dismiss message'))!.props.onClick())
    assert.equal(view.root.findByType('textarea').props.disabled, true, 'dismissing presentation must not restore input')
    await act(async () => view.unmount())
    assert.deepEqual(operations, ['acquire', 'renew', 'release'])
    assert.equal(clients.every(client => client.closed), true)
  } finally {
    if (view) await act(async () => view.unmount())
    globalThis.requestAnimationFrame = originalAnimationFrame
    globalThis.fetch = originalFetch
    globalThis.ResizeObserver = originalObserver
    globalThis.setInterval = originalInterval
    globalThis.clearInterval = originalClearInterval
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas')
  }
})

test(`passive media preserves agent epochs and fences handoffs`, async () => {
  const originalAnimationFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  const originalFetch = globalThis.fetch
  const originalTimeout = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const polls = new Map<number, () => void>()
  let timer = 0
  globalThis.setTimeout = ((callback: () => void, delay: number, ...args: unknown[]) => {
    if (delay !== 3000) return originalTimeout(callback, delay, ...args)
    polls.set(++timer, callback)
    return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: number) => {
    if (!polls.delete(handle)) originalClear(handle)
  }) as typeof clearTimeout
  const clients: FakeCanvas[] = []
  class FakeCanvas {
    frame: BrowserFrame | null = null
    closed = false
    constructor(_canvas: unknown, _url: string, _viewer: string, private status: (state: string) => void) { clients.push(this) }
    show() { this.status('connected') }
    close() { this.closed = true; this.status('unavailable') }
  }
  Object.assign(globalThis, { __testBrowserCanvas: FakeCanvas })
  let metadata = { session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: 'agent', control_epoch: 2, revision: 1, can_view: true, runtime_status: 'available' }
  let absent = false
  let statusFailed = false
  const requests: string[] = []
  globalThis.fetch = async (url, init) => {
    requests.push(init?.method ?? 'GET')
    if (String(url).endsWith('/ensure')) return Response.json(metadata)
    assert.equal(String(url).split('?')[0].endsWith('/browser'), true)
    if (statusFailed) throw new TypeError('Network interrupted')
    return absent ? Response.json({ error: 'browser_not_found' }, { status: 404 }) : Response.json(metadata)
  }
  const { BrowserViewer } = await import('./viewer')
  let view!: ReactTestRenderer
  const poll = async () => { await act(async () => { StateSocket.change(); const callbacks = [...polls.values()]; polls.clear(); callbacks.forEach(callback => callback()) }) }
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser' }), { createNodeMock: () => ({ value: '' }) }) })
    assert.equal(clients.length, 1)
    await act(async () => clients[0].show())
    statusFailed = true
    await poll()
    assert.match(view.root.findByProps({ role: 'alert' }).children.join(''), /refresh browser status/)
    statusFailed = false
    await poll()
    assert.equal(view.root.findAllByProps({ role: 'alert' }).length, 0)
    metadata = { ...metadata, control_epoch: 3 }
    await poll()
    assert.equal(clients.length, 1)
    assert.equal(clients[0].closed, false)
    metadata = { ...metadata, control_epoch: 4 }
    await poll()
    assert.equal(clients.length, 1)
    // Service fences old media as the agent parks its handoff.
    await act(async () => clients.at(-1)!.close())
    metadata = { ...metadata, control_state: 'paused', control_epoch: 3, revision: 2 }
    await poll()
    assert.ok(clients.length >= 2) // Retry and epoch refresh may overlap.
    const recovered = clients.length
    await act(async () => clients.at(-1)!.show())
    await poll()
    assert.equal(clients.length, recovered)
    // A later agent invocation advances epoch without changing UI revision.
    metadata = { ...metadata, control_state: 'agent', control_epoch: 4 }
    await poll()
    assert.equal(clients[recovered - 1].closed, true)
    assert.equal(clients.length, recovered + 1)
    // Another viewer takes private control: do not reconnect or acquire it.
    metadata = { ...metadata, override_id: 'override', control_state: 'human_private', control_epoch: 5, revision: 3, can_view: false }
    await poll()
    assert.equal(clients.at(-1)!.closed, true)
    await poll()
    assert.equal(clients.length, recovered + 1)
    metadata = { ...metadata, runtime_status: 'daemon_restarted' }
    await poll()
    assert.equal(view.root.findByType('h1').children.join(''), 'Browser unavailable')
    assert.equal(view.root.findAllByType('select').length, 0)
    assert.equal(view.root.findAllByType('button').some(b => b.children.includes('Reconnect view') || b.children.includes('Take control')), false)
    assert.ok(requests.includes('POST'))
    assert.equal(clients.length, recovered + 1)
    absent = true
    await poll()
    assert.equal(view.root.findAllByType('p').some(p => p.children.join('').includes('Bud restarted')), false)
    assert.equal(view.root.findAllByType('button').some(b => b.children.includes('Close browser workspace')), false)
    assert.ok(requests.includes('POST'))
  } finally {
    if (view) await act(async () => view.unmount())
    globalThis.requestAnimationFrame = originalAnimationFrame
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalTimeout
    globalThis.clearTimeout = originalClear
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas')
  }
})


test('passive pane fits without acquisition; failed fitting preserves media and agent ownership', async () => {
  const originalFetch = globalThis.fetch;
  const originalObserver = globalThis.ResizeObserver;
  const originalAnimationFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame;

  globalThis.ResizeObserver = class { constructor(_callback: () => void) {} observe() {} disconnect() {} } as unknown as typeof ResizeObserver;
  const clients: FakeCanvas[] = [];
  class FakeCanvas {
    frame: BrowserFrame | null = null;
    closed = false;
    constructor(_canvas: unknown, _url: string, _viewer: string, private status: (state: string, targets?: BrowserFrame['targets']) => void) { clients.push(this) }
    show() {
      this.frame = { target_id: 'page', document_id: 'doc', frame_token: 'frame', width: 640, height: 480, targets: [{ target_id: 'page', origin: 'https://example.test' }] };
      this.status('connected', this.frame.targets);
    }
    close() { this.closed = true; this.status('unavailable') }
  }
  Object.assign(globalThis, { __testBrowserCanvas: FakeCanvas });
  const writes: string[] = [];
  let fail = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/ensure')) return Response.json({});
    if (init?.method === 'POST') {
      writes.push(String(url));
      return fail ? Response.json({ error: 'browser_viewport_unconfirmed' }, { status: 409 }) : Response.json({ viewport_applied: true, viewport_id: 'size' });
    }
    return Response.json({ session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: 'agent', control_epoch: 1, revision: 1, can_view: true, can_resize_viewport: true, can_resize_agent_viewport: true });
  };
  const { BrowserViewer } = await import('./viewer');
  let view!: ReactTestRenderer;
  let width = 640;
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser' }), { createNodeMock: () => ({ value: '', getBoundingClientRect: () => ({ width, height: 480 }) }) }) });
    await act(async () => clients[0].show());
    await act(async () => new Promise(resolve => setTimeout(resolve, 180)));
    assert.equal(writes.length, 0);
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Fit to this device'))!.props.onClick());
    await act(async () => new Promise(resolve => setTimeout(resolve, 180)));
    await act(async () => { clients[0].frame!.viewport_id = 'size'; clients[0]['status']('connected', clients[0].frame!.targets); });
    assert.equal(writes.length, 1);
    assert.equal(clients[0].closed, false);
    assert.equal(view.root.findByType('textarea').props.disabled, true);
    fail = true; width = 700;
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Fit to this device'))!.props.onClick());
    await act(async () => new Promise(resolve => setTimeout(resolve, 180)));
    assert.equal(writes.length, 2);
    assert.equal(writes.every(url => url.endsWith('/viewport')), true);
    assert.equal(clients[0].closed, false);
    assert.match(view.root.findByProps({ role: 'alert' }).children.join(''), /try Fit again/);
    await act(async () => view.unmount());
    assert.equal(writes.length, 2); // No private acquire/release, including on dismissal.
  } finally {
    if (view) await act(async () => view.unmount());
    globalThis.fetch = originalFetch;
    globalThis.ResizeObserver = originalObserver;
    globalThis.requestAnimationFrame = originalAnimationFrame;
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas');
  }
});

test('chat return action uses the owning viewer and clears after return or dismissal', async () => {
  const originalFetch = globalThis.fetch
  const originalAnimationFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  let mediaStatus!: (state: string, targets?: BrowserFrame['targets']) => void
  Object.assign(globalThis, { __testBrowserCanvas: class {
    frame = null
    constructor(_canvas: unknown, _url: string, _viewer: string, status: typeof mediaStatus) { mediaStatus = status }
    close() {}
  } })
  const writes: { operation: string; viewer_id: string }[] = []
  let finishReturn!: (value: Response) => void
  let action: import('./viewer').BrowserReturnAction | null = null
  const publish = (next: typeof action) => { action = next }
  const metadata = { session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: 'agent', revision: 1, can_view: true }
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/control')) {
      const body = JSON.parse(String(init?.body))
      writes.push(body)
      if (body.operation === 'return') return new Promise(resolve => { finishReturn = resolve })
      return Response.json({ ...metadata, override_id: 'override', control_state: 'human_private', revision: 2 })
    }
    return Response.json(metadata)
  }
  const { BrowserViewer } = await import('./viewer')
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser', onReturnActionChange: publish }), { createNodeMock: () => ({ value: '' }) }) })
    assert.equal(action, null)
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Take control'))!.props.onClick())
    await act(async () => mediaStatus('empty', []))
    assert.match(JSON.stringify(view.toJSON()), /No page is open/)
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    assert.deepEqual(writes.map(w => w.operation), ['acquire'])
    const acquired = action as unknown as import('./viewer').BrowserReturnAction
    assert.equal(acquired.sessionId, 'browser')
    assert.equal(acquired.disabled, false)
    await act(async () => { acquired.run(); acquired.run() })
    assert.deepEqual(writes.map(w => w.operation), ['acquire', 'return'])
    assert.equal(writes[0].viewer_id, writes[1].viewer_id)
    assert.equal((action as unknown as import('./viewer').BrowserReturnAction).returning, true)
    await act(async () => finishReturn(Response.json({ ...metadata, revision: 3 })))
    assert.equal(action, null)
    await act(async () => acquired.run())
    assert.equal(writes.length, 2)
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Take control'))!.props.onClick())
    assert.ok(action)
    await act(async () => view.unmount())
    assert.equal(action, null)
    assert.deepEqual(writes.map(w => w.operation), ['acquire', 'return', 'acquire', 'release'])
  } finally {
    if (view) await act(async () => view.unmount())
    globalThis.fetch = originalFetch
    globalThis.requestAnimationFrame = originalAnimationFrame
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas')
  }
})

test('service restart reconnects passive media and invalidates private ownership without reacquiring', async () => {
  const originalFetch = globalThis.fetch
  const originalTimeout = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const originalAnimationFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  const timers = new Map<number, () => void>()
  let timer = 0
  globalThis.setTimeout = ((callback: () => void, delay: number, ...args: unknown[]) => {
    if (delay !== 3000) return originalTimeout(callback, delay, ...args)
    timers.set(++timer, callback); return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: number) => { if (!timers.delete(handle)) originalClear(handle) }) as typeof clearTimeout
  const clients: FakeCanvas[] = []
  class FakeCanvas {
    frame = null
    constructor(_canvas: unknown, _url: string, _viewer: string, readonly status: (state: string) => void) { clients.push(this) }
    close() {}
  }
  Object.assign(globalThis, { __testBrowserCanvas: FakeCanvas })
  let ownsControl = false
  let privateState = false
  const writes: string[] = []
  const snapshot = () => ({ session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: privateState ? 'human_private' : 'agent', override_id: privateState ? 'override' : null, revision: privateState ? 2 : 1, can_view: !privateState, owns_control: ownsControl, runtime_status: 'available' })
  globalThis.fetch = async (_url, init) => {
    if (String(_url).endsWith('/ensure')) return Response.json({});
    if (init?.method === 'POST') {
      const operation = JSON.parse(String(init.body)).operation
      writes.push(operation)
      if (operation === 'acquire') { privateState = true; ownsControl = true }
    }
    return Response.json(snapshot())
  }
  const { BrowserViewer } = await import('./viewer')
  let view!: ReactTestRenderer
  let action: import('./viewer').BrowserReturnAction | null = null
  const publish = (next: typeof action) => { action = next }
  const tick = async () => act(async () => { StateSocket.change(); const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()) })
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser', onReturnActionChange: publish }), { createNodeMock: () => ({ value: '' }) }) })
    assert.equal(clients.length, 1)
    await act(async () => clients[0].status('unavailable'))
    await tick()
    assert.equal(clients.length, 2) // Same revision and epoch: still reconnect.
    assert.deepEqual(writes, [])
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Take control'))!.props.onClick())
    assert.ok(action)
    ownsControl = false // New coordinator; persisted private state is unchanged.
    await tick()
    assert.equal(action, null)
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    assert.match(view.root.findByProps({ role: 'alert' }).children.join(''), /control was lost/)
    const count = clients.length
    await tick()
    assert.equal(clients.length, count) // Private media must not be retried as passive.
    assert.equal(writes.filter(op => op === 'acquire').length, 1)
    assert.equal(writes.includes('return'), false)
    await act(async () => view.unmount())
    assert.equal(timers.size, 0)
  } finally {
    if (view) await act(async () => view.unmount())
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalTimeout
    globalThis.clearTimeout = originalClear
    globalThis.requestAnimationFrame = originalAnimationFrame
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas')
  }
})

test('previously authorized viewer releases on media loss and never restores private control', async () => {
  const originalFetch = globalThis.fetch
  const originalTimeout = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const originalAnimationFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  const timers = new Map<number, () => void>()
  let timer = 0
  globalThis.setTimeout = ((callback: () => void, delay: number, ...args: unknown[]) => {
    if (delay !== 3000) return originalTimeout(callback, delay, ...args)
    timers.set(++timer, callback); return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: number) => { if (!timers.delete(handle)) originalClear(handle) }) as typeof clearTimeout
  const clients: FakeCanvas[] = []
  class FakeCanvas {
    frame = null
    constructor(_canvas: unknown, _url: string, _viewer: string, readonly status: (state: string) => void) { clients.push(this) }
    close() {}
  }
  Object.assign(globalThis, { __testBrowserCanvas: FakeCanvas })
  let ownsControl = false
  let privateState = false
  let lostReply = true
  const writes: { operation: string; viewer_id: string; recovery_ticket?: string }[] = []
  const snapshot = () => ({ session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: privateState ? 'human_private' : 'agent', override_id: privateState ? 'override' : null, revision: privateState ? 2 : 1, can_view: !privateState, owns_control: ownsControl, runtime_status: 'available' })
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/ensure')) return Response.json({});
    if (init?.method === 'POST') {
      assert.ok(String(url).endsWith('/control')) // No page input is replayed.
      const body = JSON.parse(String(init.body))
      writes.push(body)
      if (body.operation === 'acquire') {
        privateState = true; ownsControl = true
        return Response.json({ ...snapshot(), recovery_ticket: 'proof-before-restart' })
      }
      if (body.operation === 'recover') {
        ownsControl = true
        if (lostReply) { lostReply = false; throw new TypeError('Lost response') }
        return Response.json({ ...snapshot(), recovery_ticket: 'rotated-proof' })
      }
    }
    return Response.json(snapshot())
  }
  const { BrowserViewer } = await import('./viewer')
  let view!: ReactTestRenderer
  let action: import('./viewer').BrowserReturnAction | null = null
  const publish = (next: typeof action) => { action = next }
  const tick = async () => act(async () => { StateSocket.change(); const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()) })
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser', onReturnActionChange: publish }), { createNodeMock: () => ({ value: '' }) }) })
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Take control'))!.props.onClick())
    assert.ok(action)
    ownsControl = false // Coordinator restarts; this viewer retains proof in memory.
    await act(async () => clients.at(-1)!.status('unavailable'))
    assert.equal(action, null)
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    // Media loss now triggers the first read immediately; its recovery reply was lost.
    await tick() // A subsequent notification retries idempotently with the original proof.
    assert.equal(action, null)
    assert.deepEqual(writes.map(w => w.operation), ['acquire', 'release'])
    assert.equal(writes.every(w => w.viewer_id === writes[0].viewer_id), true)
    assert.equal(writes[1].recovery_ticket, undefined)
    const count = clients.length
    await tick()
    assert.equal(clients.length, count)
    await act(async () => view.unmount())
    assert.equal(writes.at(-1)?.operation, 'release')
    assert.equal(timers.size, 0)
  } finally {
    if (view) await act(async () => view.unmount())
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalTimeout
    globalThis.clearTimeout = originalClear
    globalThis.requestAnimationFrame = originalAnimationFrame
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas')
  }
})


test('active viewer automatically restores after restart without acquiring or returning control', async () => {
  const originalFetch=globalThis.fetch;
  Object.assign(globalThis,{__testBrowserCanvas:class {close(){}}});
  let metadata={session_id:'browser',thread_id:'thread',bud_id:'bud',machine_id:'machine',generation:'old',state:'ready',control_state:'paused',revision:1,can_view:false,runtime_status:'daemon_restarted'};
  const writes:string[]=[];
  globalThis.fetch=async(url,init)=>{
    if(init?.method==='POST') {
      writes.push(String(url));
      assert.ok(String(url).endsWith('/ensure'));
      metadata={...metadata,generation:'new',control_state:'agent',revision:2,can_view:true,runtime_status:'available'};
      return Response.json({...metadata,private_progress_lost:true,recovery_status:'restored'});
    }
    return Response.json(metadata);
  };
  const {BrowserViewer}=await import('./viewer');
  let view!:ReactTestRenderer;
  try {
    await act(async()=>{view=create(createElement(BrowserViewer,{sessionId:'browser'}),{createNodeMock:()=>({value:''})})});
    assert.equal(writes.length,1);
    assert.match(JSON.stringify(view.toJSON()),/Unfinished private browsing was not recovered/);
    assert.equal(view.root.findAllByType('button').some(b=>b.children.includes('Return to agent') || b.children.includes('Reopen saved pages') || b.children.includes('Start blank workspace')),false);
    await act(async()=>view.unmount());
    assert.equal(writes.length,1);
  } finally {if(view)await act(async()=>view.unmount());globalThis.fetch=originalFetch;Reflect.deleteProperty(globalThis,'__testBrowserCanvas');}
});

test('native window controls retain private media and a failed hide preserves Return to agent', async () => {
  const originalFetch = globalThis.fetch;
  const originalAnimationFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (()=>0) as typeof requestAnimationFrame;
  let clients = 0;
  Object.assign(globalThis,{__testBrowserCanvas:class { constructor() { clients++; } close() {} }});
  const writes: string[] = [];
  let privateControl = false;
  let failHide = false;
  const snapshot = () => ({session_id:'browser',thread_id:'thread',bud_id:'bud',machine_id:'machine',generation:'gen',state:'ready',control_state:privateControl?'human_private':'agent',override_id:privateControl?'override':null,revision:privateControl?3:1,can_view:!privateControl,can_show_window:true,owns_control:privateControl});
  globalThis.fetch = async (_url,init) => {
    if (String(_url).endsWith('/ensure')) return Response.json({});
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)); writes.push(body.operation);
      if (body.operation === 'show_window') privateControl = true;
      if (failHide && body.operation === 'return') return Response.json({error:'browser_window_unconfirmed'},{status:409});
      if (body.operation === 'return') privateControl = false;
    }
    return Response.json(snapshot());
  };
  const {BrowserViewer} = await import('./viewer');
  let view!: ReactTestRenderer;
  const click = async (label: string) => act(async()=>view.root.findAllByType('button').find(b=>b.children.includes(label))!.props.onClick());
  try {
    await act(async()=>{view=create(createElement(BrowserViewer,{sessionId:'browser'}),{createNodeMock:()=>({value:''})})});
    assert.deepEqual(writes,[]);
    await act(async()=>view.root.findByProps({'aria-label':'More browser options'}).props.onClick());
    await click('Show on Bud’s machine…');
    await click('Show browser window');
    assert.deepEqual(writes,['show_window']);
    const connected = clients;
    await act(async()=>view.root.findByProps({'aria-label':'More browser options'}).props.onClick());
    await click('Show on Bud’s machine…');
    await click('Hide browser window');
    assert.equal(clients,connected);
    assert.ok(view.root.findAllByType('button').some(b=>b.children.includes('Return to agent')));
    failHide = true;
    await click('Return to agent');
    assert.match(view.root.findByProps({role:'alert'}).children.join(''),/window change was not confirmed/);
    assert.ok(view.root.findAllByType('button').some(b=>b.children.includes('Return to agent')));
    assert.equal(clients,connected);
    failHide = false;
    await click('Return to agent');
    assert.equal(view.root.findAllByType('button').some(b=>b.children.includes('Return to agent')),false);
  } finally {
    if(view) await act(async()=>view.unmount());
    globalThis.fetch=originalFetch; globalThis.requestAnimationFrame=originalAnimationFrame;
    Reflect.deleteProperty(globalThis,'__testBrowserCanvas');
  }
});

test('aborted private fit cannot leave input silently blocked after re-taking control without fitting', async () => {
  const originalAnimationFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  const originalFetch = globalThis.fetch
  const originalObserver = globalThis.ResizeObserver
  const originalInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  globalThis.setInterval = (() => 12345) as unknown as typeof setInterval
  globalThis.clearInterval = (() => {}) as typeof clearInterval
  const clients: FakeCanvas[] = []
  class FakeCanvas {
    frame: BrowserFrame | null = null
    closed = false
    status: (state: string, targets?: BrowserFrame['targets']) => void
    constructor(_canvas: unknown, _url: string, _viewer: string, status: FakeCanvas['status']) { this.status = status; clients.push(this) }
    show(viewport?: string) {
      this.frame = { target_id: 'page', document_id: 'doc', frame_token: 'frame', viewport_id: viewport, width: 640, height: 480, targets: [{ target_id: 'page', origin: 'https://example.test' }] }
      this.status('connected', this.frame.targets)
    }
    close() { this.closed = true; this.frame = null; this.status('unavailable') }
  }
  Object.assign(globalThis, { __testBrowserCanvas: FakeCanvas })
  globalThis.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver
  let resizable = true
  const metadata = () => ({ session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: 'agent', revision: 1, can_view: true, can_resize_viewport: resizable })
  const operations: string[] = []
  const sizes: unknown[] = []
  const inputs: Record<string, unknown>[] = []
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/input')) { inputs.push(JSON.parse(String(init?.body)).input); return Response.json({ focus_token: 'focus' }) }
    if (String(url).endsWith('/viewport')) { sizes.push(JSON.parse(String(init?.body))); return Response.json({ viewport_applied: true, viewport_id: 'new-size' }) }
    if (String(url).endsWith('/control')) {
      const operation = JSON.parse(String(init?.body)).operation
      operations.push(operation)
      return Response.json({ ...metadata(), override_id: 'override', control_state: operation === 'acquire' ? 'human_private' : 'paused', revision: operations.length + 1, can_view: false })
    }
    return Response.json(metadata())
  }
  const { BrowserViewer } = await import('./viewer')
  let view!: ReactTestRenderer
  const canvas = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }) })
  const take = async () => act(async () => view.root.findAllByType('button').find(button => button.children.includes('Take control'))!.props.onClick())
  const click = async () => act(async () => view.root.findByType('canvas').props.onClick({ clientX: 10, clientY: 10 }))
  try {
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser', embedded: true }), { createNodeMock: element => {
      if (element.type === 'canvas') return canvas
      if (element.type === 'textarea') return { value: '', focus() {} }
      if (element.type === 'div') return { getBoundingClientRect: () => ({ width: 640, height: 480 }) }
      return null
    } }) })
    await act(async () => clients.at(-1)!.show())
    await take()
    await act(async () => clients.at(-1)!.show())
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Fit to this device'))!.props.onClick())
    await act(async () => new Promise(resolve => setTimeout(resolve, 180)))
    assert.equal(sizes.length, 1) // Private fit acknowledged; waiting for the matching frame.
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    await click()
    assert.equal(inputs.length, 0)
    // Media drops before the resized frame arrives: the fit is aborted and control is released.
    await act(async () => clients.at(-1)!.close())
    assert.deepEqual(operations, ['acquire', 'release'])
    assert.equal(view.root.findByType('textarea').props.disabled, true)
    // Re-take control on a Bud that cannot fit: no fitter runs, so nothing else may unblock input.
    resizable = false
    await take()
    assert.deepEqual(operations, ['acquire', 'release', 'acquire'])
    await act(async () => clients.at(-1)!.show())
    assert.equal(view.root.findAllByType('button').some(b => b.children.includes('Fit to this device')), false)
    assert.equal(sizes.length, 1)
    assert.equal(view.root.findByType('textarea').props.disabled, false)
    await click()
    assert.deepEqual(inputs, [{ kind: 'click', x: 10, y: 10 }]) // Enabled input must dispatch.
    await act(async () => view.root.findByType('textarea').props.onChange({ nativeEvent: { isComposing: false }, target: { value: 'Hi' } }))
    assert.deepEqual(inputs.at(-1), { kind: 'text', text: 'Hi', focus_token: 'focus' })
  } finally {
    if (view) await act(async () => view.unmount())
    globalThis.requestAnimationFrame = originalAnimationFrame
    globalThis.fetch = originalFetch
    globalThis.ResizeObserver = originalObserver
    globalThis.setInterval = originalInterval
    globalThis.clearInterval = originalClearInterval
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas')
  }
})

test('reconnect remains passive after the browser becomes available', async () => {
  const originalFetch = globalThis.fetch
  const originalTimeout = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const originalAnimationFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  const timers = new Map<number, () => void>()
  let timer = 0
  globalThis.setTimeout = ((callback: () => void, delay: number, ...args: unknown[]) => {
    if (delay !== 3000) return originalTimeout(callback, delay, ...args)
    timers.set(++timer, callback); return timer
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: number) => { if (!timers.delete(handle)) originalClear(handle) }) as typeof clearTimeout
  const clients: { status: (state: string) => void }[] = []
  Object.assign(globalThis, { __testBrowserCanvas: class {
    frame = null
    constructor(_canvas: unknown, _url: string, _viewer: string, readonly status: (state: string) => void) { clients.push(this) }
    close() {}
  } })
  let revision = 1
  let runtime = 'available'
  let privateState = false
  let ownsControl = false
  const writes: { operation: string; recovery_ticket?: string }[] = []
  const snapshot = () => ({ session_id: 'browser', thread_id: 'thread', bud_id: 'bud', machine_id: 'machine', generation: 'gen', state: 'ready', control_state: privateState ? 'human_private' : 'agent', revision, override_id: privateState ? 'override' : null, can_view: !privateState, owns_control: ownsControl, runtime_status: runtime })
  globalThis.fetch = async (_url, init) => {
    if (String(_url).endsWith('/ensure')) return Response.json({});
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      writes.push(body)
      if (body.operation === 'acquire') { privateState = true; ownsControl = true; revision = 2; return Response.json({ ...snapshot(), recovery_ticket: 'proof' }) }
      if (body.operation === 'recover') { ownsControl = true; return Response.json({ ...snapshot(), recovery_ticket: 'rotated' }) }
    }
    return Response.json(snapshot())
  }
  const { BrowserViewer } = await import('./viewer')
  let view!: ReactTestRenderer
  const tick = async () => act(async () => { StateSocket.change(); const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()) })
  try {
    // Mount without a session: the first poll delivers it and must not write control.
    await act(async () => { view = create(createElement(BrowserViewer, { sessionId: 'browser' }), { createNodeMock: () => ({ value: '' }) }) })
    assert.deepEqual(writes, [])
    await act(async () => view.root.findAllByType('button').find(b => b.children.includes('Take control'))!.props.onClick())
    assert.deepEqual(writes.map(w => w.operation), ['acquire'])
    ownsControl = false; runtime = 'disconnected'
    await act(async () => clients.at(-1)!.status('unavailable'))
    await tick() // Still disconnected: nothing to recover yet.
    assert.deepEqual(writes.map(w => w.operation), ['acquire', 'release'])
    runtime = 'available'; revision = 3
    await tick() // The first available poll recovers on the same tick.
    assert.deepEqual(writes.map(w => w.operation), ['acquire', 'release'])
    assert.equal(writes[1].recovery_ticket, undefined)
    assert.equal(view.root.findAllByType('button').some(b => b.children.includes('Return to agent')), false)
  } finally {
    if (view) await act(async () => view.unmount())
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalTimeout
    globalThis.clearTimeout = originalClear
    globalThis.requestAnimationFrame = originalAnimationFrame
    Reflect.deleteProperty(globalThis, '__testBrowserCanvas')
  }
})
