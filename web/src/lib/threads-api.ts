/** Calls for a single thread: its row, forking it, what it started, what it waits for, and listing it. */
import { apiFetchJson, type ApiRequestInit } from '@/lib/transport'
import type { ApiForkThreadResponse, ApiStartedThreadsResponse, ApiThread, ApiThreadWaitsResponse } from '@/lib/api-types'

const id = encodeURIComponent

export const getThread = (threadId: string, init?: ApiRequestInit) =>
  apiFetchJson<ApiThread>(`/api/threads/${id(threadId)}`, init)

/**
 * A new thread on the same Bud that keeps the conversation so far as model
 * context and has no terminal yet. Retrying with the same key returns the
 * thread the first call made.
 */
export const forkThread = (threadId: string, creationKey: string) =>
  apiFetchJson<ApiForkThreadResponse>(`/api/threads/${id(threadId)}/fork`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ creation_key: creationKey }),
  })

/** The threads this thread's agent started, listed or not, each with its state. */
export const listStartedThreads = (threadId: string, init?: ApiRequestInit) =>
  apiFetchJson<ApiStartedThreadsResponse>(`/api/threads/${id(threadId)}/started`, init)

/** Put a thread in the thread list, or take it out. It stays reachable by id either way. */
export const setThreadListed = (threadId: string, listed: boolean) =>
  apiFetchJson<ApiThread>(`/api/threads/${id(threadId)}/listed`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listed }),
  })

/** The thread's pending `thread_wait`s, with each awaited thread's state. */
export const getThreadWaits = (threadId: string, init?: ApiRequestInit) =>
  apiFetchJson<ApiThreadWaitsResponse>(`/api/threads/${id(threadId)}/waits`, init)

/**
 * Stop threads this thread is waiting on, outright: the one named, or every
 * unfinished one. Returns the waits as they are afterwards.
 */
export const stopAwaitedThreads = (threadId: string, awaitedThreadId?: string) =>
  apiFetchJson<ApiThreadWaitsResponse>(`/api/threads/${id(threadId)}/waits/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(awaitedThreadId ? { thread_id: awaitedThreadId } : {}),
  })
