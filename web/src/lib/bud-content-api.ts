/**
 * Calls for a Bud's own content: its instructions (`BUD.md`), its skills, and
 * the history of changes to them. Owner only; the service resolves the Bud for
 * the signed-in user on every call.
 */
import { apiFetchJson, isApiError, type ApiRequestInit } from '@/lib/transport'
import { describeApiError } from '@/lib/buds-api'
import type {
  ApiBudContent,
  ApiBudContentChange,
  ApiBudContentCommitDetail,
  ApiBudContentFile,
  ApiBudContentLog,
  ApiBudContentWrite,
} from '@/lib/api-types'

const json = (method: string, body: unknown): RequestInit =>
  ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const id = encodeURIComponent
const base = (budId: string) => `/api/buds/${id(budId)}/content`

export const getBudContent = (budId: string, init?: ApiRequestInit) => apiFetchJson<ApiBudContent>(base(budId), init)

export const getBudContentFile = (budId: string, path: string, commit?: string | null, init?: ApiRequestInit) =>
  apiFetchJson<ApiBudContentFile>(`${base(budId)}/file?path=${id(path)}${commit ? `&commit=${id(commit)}` : ''}`, init)

/**
 * Save changes made against `expectedCommit` (null when the Bud had no content).
 * Rejects with `409 stale_commit` when the content has changed since; nothing is written.
 */
export const saveBudContent = (budId: string, expectedCommit: string | null, changes: ApiBudContentChange[], summary?: string) =>
  apiFetchJson<ApiBudContentWrite>(base(budId), json('PUT', { expected_commit: expectedCommit, changes, ...(summary ? { summary } : {}) }))

export const getBudContentLog = (budId: string, options: { before?: string | null; limit?: number } = {}, init?: ApiRequestInit) => {
  const query = [options.before ? `before=${id(options.before)}` : '', options.limit ? `limit=${options.limit}` : ''].filter(Boolean).join('&')
  return apiFetchJson<ApiBudContentLog>(`${base(budId)}/log${query ? `?${query}` : ''}`, init)
}

export const getBudContentCommit = (budId: string, commit: string, init?: ApiRequestInit) =>
  apiFetchJson<ApiBudContentCommitDetail>(`${base(budId)}/commits/${id(commit)}`, init)

/** Make an earlier version current again, as a new change. `expectedCommit` is the version current now. */
export const restoreBudContent = (budId: string, commit: string, expectedCommit: string) =>
  apiFetchJson<ApiBudContentWrite>(`${base(budId)}/restore`, json('POST', { commit, expected_commit: expectedCommit }))

const errorCode = (error: unknown): string | null => {
  if (!isApiError(error)) return null
  const body = error.body
  return typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string' ? body.error : null
}

/** The content changed after the version this write was made against; nothing was written. */
export const isStaleContentError = (error: unknown): boolean => isApiError(error, 409) && errorCode(error) === 'stale_commit'

const CONTENT_ERROR_COPY: Record<string, string> = {
  stale_commit: 'This Bud’s content has changed since you opened it. Nothing was saved.',
  no_change: 'Nothing would change.',
  content_unavailable: 'The Bud’s content could not be reached. Try again in a moment.',
  commit_not_found: 'That version is not in this Bud’s history.',
  file_not_found: 'That file no longer exists.',
  invalid_request: 'The service did not accept that change.',
}

/** What to show for a failed content call: these routes' codes in plain words, else the service's own message. */
export function describeBudContentError(error: unknown, fallback: string): string {
  const code = errorCode(error)
  if (code && CONTENT_ERROR_COPY[code]) return CONTENT_ERROR_COPY[code]
  return describeApiError(error, fallback)
}
