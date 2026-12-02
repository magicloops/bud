/**
 * Calls for Buds, machines, the grants between them, and install claims.
 * A Bud is the agent; a machine is a device running the daemon.
 */
import { apiFetchJson, isApiError, type ApiRequestInit } from '@/lib/transport'
import type { ApiBud, ApiInstallClaim, ApiInstallClaimCreated, ApiMachineInventoryEntry } from '@/lib/api-types'

const json = (method: string, body?: unknown): RequestInit => body === undefined
  ? { method }
  : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }

const id = encodeURIComponent

export type CreateBudInput = { name?: string; accent_color?: string; machine_id?: string }
export type UpdateBudInput = {
  name?: string
  accent_color?: string
  /** null clears the Bud's default, so new threads use the service default. */
  default_model?: string | null
  default_reasoning_effort?: string | null
  /** False keeps the Bud out of `GET /api/buds`; a Bud an agent created starts unlisted. */
  listed?: boolean
}

export const listBuds = (init?: ApiRequestInit) => apiFetchJson<ApiBud[]>('/api/buds', init)
/**
 * The Buds for the `/$budId` layout: the listed ones, plus the route's own Bud
 * when it is unlisted (a Bud an agent created), so a thread on it still opens.
 * The second read happens only when the Bud is missing from the listed ones.
 */
export async function loadBudsForRoute(budId: string, init?: ApiRequestInit): Promise<{ buds: ApiBud[]; bud: ApiBud }> {
  const buds = await listBuds(init)
  const listed = buds.find((entry) => entry.bud_id === budId)
  if (listed) return { buds, bud: listed }
  const unlisted = (await apiFetchJson<ApiBud[]>('/api/buds?include_unlisted=true', init))
    .find((entry) => entry.bud_id === budId)
  if (!unlisted) throw new Error('Bud not found')
  return { buds: [...buds, unlisted], bud: unlisted }
}
export const createBud = (input: CreateBudInput) => apiFetchJson<ApiBud>('/api/buds', json('POST', input))
export const updateBud = (budId: string, input: UpdateBudInput) =>
  apiFetchJson<ApiBud>(`/api/buds/${id(budId)}`, json('PATCH', input))
/** A new Bud with the source's name (plus " copy"), accent colour, default model and machines; no threads. */
export const cloneBud = (budId: string, creationKey: string) =>
  apiFetchJson<ApiBud>(`/api/buds/${id(budId)}/clone`, json('POST', { creation_key: creationKey }))
export const deleteBud = (budId: string) =>
  apiFetchJson<{ ok: true; bud_id: string; threads_deleted: number }>(`/api/buds/${id(budId)}`, json('DELETE'))

/** Adds a machine to a Bud (its first becomes the default), or with `is_default` moves the default. */
export const grantMachine = (budId: string, machineId: string, input: { is_default?: boolean } = {}) =>
  apiFetchJson<ApiBud>(`/api/buds/${id(budId)}/machines/${id(machineId)}`, json('PUT', input))
export const removeGrant = (budId: string, machineId: string) =>
  apiFetchJson<ApiBud>(`/api/buds/${id(budId)}/machines/${id(machineId)}`, json('DELETE'))

export const listMachines = (init?: ApiRequestInit) => apiFetchJson<ApiMachineInventoryEntry[]>('/api/machines', init)
export const deleteMachine = (machineId: string) =>
  apiFetchJson<{ ok: true; machine_id: string }>(`/api/machines/${id(machineId)}`, json('DELETE'))

export const createInstallClaim = (budId: string | null) =>
  apiFetchJson<ApiInstallClaimCreated>('/api/device-install-claims', json('POST', budId ? { bud_id: budId } : {}))
export const getInstallClaim = (installClaimId: string) =>
  apiFetchJson<ApiInstallClaim>(`/api/device-install-claims/${id(installClaimId)}`)

const ERROR_COPY: Record<string, string> = {
  bud_not_found: 'That Bud no longer exists.',
  thread_not_found: 'That thread no longer exists.',
  machine_not_found: 'That machine is no longer in your account.',
  grant_not_found: 'That Bud no longer uses that machine.',
  invalid_bud: 'The service did not accept those values.',
  invalid_bud_update: 'The service did not accept those values.',
}

/** What to show for a failed call: known service codes in plain words, else the message. */
export function describeApiError(error: unknown, fallback: string): string {
  if (isApiError(error)) {
    const body = error.body
    if (typeof body === 'object' && body !== null) {
      if ('message' in body && typeof body.message === 'string') return body.message
      if ('error' in body && typeof body.error === 'string') return ERROR_COPY[body.error] ?? `${fallback} (${body.error})`
    }
  }
  return fallback
}
