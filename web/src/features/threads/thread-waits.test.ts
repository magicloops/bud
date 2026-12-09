import assert from 'node:assert/strict'
import test from 'node:test'
import { isUnfinishedWaitTarget, unfinishedWaitTargetCount, threadWaitHeading, threadWaitTargetLabel } from './thread-waits.ts'

const target = (state: string) => ({ thread_id: 't', bud_id: null, title: null, invocation_id: 'i', state }) as never

test('wait headings say how many threads and the condition', () => {
  assert.equal(threadWaitHeading({ until: 'all', threads: [target('working')] }), 'Waiting for 1 thread')
  assert.equal(threadWaitHeading({ until: 'all', threads: [target('working'), target('finished')] }), 'Waiting for 2 threads')
  assert.equal(threadWaitHeading({ until: 'first', threads: [target('working'), target('working'), target('queued')] }), 'Waiting for the first of 3')
  assert.equal(threadWaitHeading({ until: 'first', threads: [target('working')] }), 'Waiting for 1 thread')
})

test('only threads still to finish can be stopped', () => {
  for (const state of ['queued', 'working', 'waiting_for_you']) assert.equal(isUnfinishedWaitTarget(state), true, state)
  for (const state of ['needs_review', 'finished', 'failed', 'stopped', 'deleted', 'something_new']) assert.equal(isUnfinishedWaitTarget(state), false, state)
  const named = (id: string, state: string) => ({ ...target(state), thread_id: id }) as never
  assert.equal(unfinishedWaitTargetCount([{ threads: [target('finished'), target('stopped')] }]), 0)
  assert.equal(unfinishedWaitTargetCount([{ threads: [named('a', 'finished')] }, { threads: [named('b', 'queued')] }]), 1)
  assert.equal(unfinishedWaitTargetCount([{ threads: [named('a', 'working'), named('b', 'queued')] }]), 2)
  // The same thread in two waits is one thread to stop.
  assert.equal(unfinishedWaitTargetCount([{ threads: [named('a', 'working')] }, { threads: [named('a', 'working')] }]), 1)
  assert.equal(threadWaitTargetLabel('deleted'), 'Deleted')
})
