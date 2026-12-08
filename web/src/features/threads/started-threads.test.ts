import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isSettledStartedThreadState, isThreadToolName, startedThreadStateLabel, startedThreadsNeedRefresh,
  summarizeStartedThreads, threadToolTargets,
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

test('a settled thread tool result names the other threads; anything else does not', () => {
  const result = { kind: 'thread', ok: true, tool: 'thread_start', thread_id: 't_other', bud_id: 'bud_b', invocation_id: 'inv' }
  const other = { threadId: 't_other', budId: 'bud_b', title: null }
  assert.deepEqual(threadToolTargets(result), [other])
  assert.deepEqual(threadToolTargets({ ...result, tool: 'thread_send' }), [other])
  assert.deepEqual(threadToolTargets({ ...result, tool: 'thread_stop' }), [other])
  // A wait names each of its threads; a deleted one is not linked.
  assert.deepEqual(threadToolTargets({ kind: 'thread', ok: true, tool: 'thread_wait', status: 'waiting', threads: [
    { thread_id: 't_one', bud_id: 'bud_b', title: 'Research A', status: 'running' },
    { thread_id: 't_two', bud_id: null, title: null, status: 'succeeded' },
    { thread_id: 't_gone', bud_id: 'bud_b', status: 'deleted' },
  ] }), [{ threadId: 't_one', budId: 'bud_b', title: 'Research A' }, { threadId: 't_two', budId: null, title: null }])
  assert.deepEqual(threadToolTargets({ kind: 'thread', ok: true, tool: 'thread_wait', threads: 'nope' }), [])
  assert.deepEqual(threadToolTargets({ ...result, ok: false, error: 'thread_not_found' }), [])
  assert.deepEqual(threadToolTargets({ ...result, tool: 'bud_list' }), [])
  assert.deepEqual(threadToolTargets({ ...result, thread_id: undefined }), [])
  // A call still in flight has arguments only.
  assert.deepEqual(threadToolTargets({ tool: 'thread_send', args: { thread: 't_other', text: 'hi' } }), [])
  assert.deepEqual(threadToolTargets({ ...result, kind: 'terminals' }), [])
  assert.deepEqual(threadToolTargets(null), [])
})

test('thread tool names', () => {
  for (const tool of ['thread_start', 'thread_send', 'thread_wait', 'thread_stop', 'bud_list']) assert.equal(isThreadToolName(tool), true)
  assert.equal(isThreadToolName('terminal.send'), false)
  assert.equal(isThreadToolName(null), false)
})
