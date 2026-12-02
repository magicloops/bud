import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isSettledStartedThreadState, isThreadToolName, startedThreadStateLabel, startedThreadsNeedRefresh,
  summarizeStartedThreads, threadToolTarget,
} from './started-threads.ts'

test('every service state has a plain label, and an unknown one reads as its own words', () => {
  assert.deepEqual(
    ['queued', 'working', 'waiting_for_you', 'waiting_on_thread', 'needs_review', 'finished', 'failed', 'stopped', 'idle']
      .map(startedThreadStateLabel),
    ['Queued', 'Working', 'Waiting for you', 'Waiting on another thread', 'Needs review', 'Finished', 'Failed', 'Stopped', 'Idle'],
  )
  assert.equal(startedThreadStateLabel('paused_by_owner'), 'Paused by owner')
  assert.equal(startedThreadStateLabel(''), 'Unknown')
})

test('the list is read again only while a thread can still change on its own', () => {
  for (const state of ['finished', 'failed', 'stopped', 'idle']) assert.equal(isSettledStartedThreadState(state), true, state)
  for (const state of ['queued', 'working', 'waiting_for_you', 'waiting_on_thread', 'needs_review', 'something_new']) {
    assert.equal(isSettledStartedThreadState(state), false, state)
  }
  assert.equal(startedThreadsNeedRefresh([]), false)
  assert.equal(startedThreadsNeedRefresh([{ state: 'finished' }, { state: 'stopped' }]), false)
  assert.equal(startedThreadsNeedRefresh([{ state: 'finished' }, { state: 'working' }]), true)
})

test('the summary counts by state, with what needs the person first', () => {
  assert.equal(summarizeStartedThreads([
    { state: 'finished' }, { state: 'working' }, { state: 'finished' }, { state: 'waiting_for_you' },
  ]), '1 waiting for you · 1 working · 2 finished')
  assert.equal(summarizeStartedThreads([]), '')
})

test('a settled thread tool result names the other thread; anything else does not', () => {
  const result = { kind: 'thread', ok: true, tool: 'thread_start', thread_id: 't_other', bud_id: 'bud_b', invocation_id: 'inv' }
  assert.deepEqual(threadToolTarget(result), { threadId: 't_other', budId: 'bud_b' })
  assert.deepEqual(threadToolTarget({ ...result, tool: 'thread_send' }), { threadId: 't_other', budId: 'bud_b' })
  // `thread_wait` results carry no Bud.
  assert.deepEqual(threadToolTarget({ kind: 'thread', ok: true, tool: 'thread_wait', thread_id: 't_other', status: 'succeeded', final_message: 'Done' }),
    { threadId: 't_other', budId: null })
  assert.equal(threadToolTarget({ kind: 'thread', ok: true, tool: 'thread_wait', thread_id: 't_other', status: 'deleted' }), null)
  assert.equal(threadToolTarget({ ...result, ok: false, error: 'thread_not_found' }), null)
  assert.equal(threadToolTarget({ ...result, tool: 'bud_list' }), null)
  assert.equal(threadToolTarget({ ...result, thread_id: undefined }), null)
  // A call still in flight has arguments only.
  assert.equal(threadToolTarget({ tool: 'thread_send', args: { thread: 't_other', text: 'hi' } }), null)
  assert.equal(threadToolTarget({ ...result, kind: 'terminals' }), null)
  assert.equal(threadToolTarget(null), null)
})

test('thread tool names', () => {
  for (const tool of ['thread_start', 'thread_send', 'thread_wait', 'bud_list']) assert.equal(isThreadToolName(tool), true)
  assert.equal(isThreadToolName('terminal.send'), false)
  assert.equal(isThreadToolName(null), false)
})
