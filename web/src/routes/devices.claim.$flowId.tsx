import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuthSession } from '@/contexts/auth-session-context'
import {
  apiFetchJson,
  buildLoginUrl,
  getCurrentAppPath,
  isApiError,
} from '@/lib/api'
import type { ApiBud, ApiDeviceAuthApproval, ApiDeviceAuthFlow } from '@/lib/api-types'
import { listBuds } from '@/lib/buds-api'
import {
  buildClaimErrorCallbackUrl,
  buildClaimSuccessCallbackUrl,
  parseClaimMobileHandoff,
} from '@/lib/claim-mobile-handoff'

export const Route = createFileRoute('/devices/claim/$flowId')({
  component: DeviceClaimView,
})

const FLOW_REFRESH_INTERVAL_MS = 1500
const AUTO_REDIRECT_DELAY_MS = 800

// The page's main action: a bright green that reads as active on the light and dark
// backgrounds alike (the shared accent token is a dark gray in dark mode).
const PRIMARY_ACTION_CLASS =
  'inline-flex rounded-2xl border-4 border-black bg-green-400 px-5 py-3 font-semibold text-black shadow-[6px_6px_0px_rgba(0,0,0,1)] transition hover:-translate-y-0.5 hover:bg-green-300 disabled:translate-y-0 disabled:cursor-wait disabled:opacity-60'

type ClaimErrorDetails = {
  code: string | null
  description: string
}

function getClaimBrowserRedirectStorageKey(flowId: string) {
  return `device-claim:auto-redirected:${flowId}`
}

function getClaimMobileSuccessRedirectStorageKey(flowId: string) {
  return `device-claim:mobile-success-redirected:${flowId}`
}

function getClaimMobileErrorRedirectStorageKey(flowId: string, errorCode: string) {
  return `device-claim:mobile-error-redirected:${flowId}:${errorCode}`
}

async function fetchClaimFlow(flowId: string) {
  return apiFetchJson<ApiDeviceAuthFlow>(`/api/device-auth/flows/${flowId}`, {
    redirectOnUnauthorized: false,
  })
}

function getClaimErrorDetails(error: unknown): ClaimErrorDetails {
  if (isApiError(error)) {
    const body = error.body
    const code =
      typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
        ? body.error
        : error.message

    if (code === 'device_auth_flow_not_found') {
      return {
        code,
        description: 'This claim link is invalid or no longer exists.',
      }
    }

    if (code === 'device_auth_flow_expired') {
      return {
        code,
        description: 'This claim link has expired.',
      }
    }

    if (
      code === 'device_claim_rejected'
      || code === 'device_claim_conflict'
      || code === 'installation_claim_conflict'
    ) {
      return {
        code,
        description: 'This claim could not be approved.',
      }
    }

    return {
      code: code || null,
      description: error.message,
    }
  }

  return {
    code: null,
    description: error instanceof Error ? error.message : 'Could not load this claim.',
  }
}

function DeviceClaimView() {
  const { flowId } = Route.useParams()
  const navigate = useNavigate()
  const { currentUser } = useAuthSession()
  const [flow, setFlow] = useState<ApiDeviceAuthFlow | null>(null)
  // The flow names the claimed machine. `bud_id` is the Bud to open afterwards:
  // the one chosen here, else one that already uses the machine.
  const [approval, setApproval] = useState<ApiDeviceAuthApproval | null>(null)
  // The viewer's Buds, for choosing one to add the machine to. null while loading.
  const [buds, setBuds] = useState<ApiBud[] | null>(null)
  const [budsError, setBudsError] = useState(false)
  // '' is "no Bud": the machine is added to the account only.
  const [selectedBudId, setSelectedBudId] = useState('')
  const [pending, setPending] = useState(true)
  const [approving, setApproving] = useState(false)
  const [routeError, setRouteError] = useState<ClaimErrorDetails | null>(null)
  // Kept apart from load errors, which every successful poll clears.
  const [approvalError, setApprovalError] = useState<ClaimErrorDetails | null>(null)

  const currentClaimPath = getCurrentAppPath()
  const loginHref =
    typeof window === 'undefined'
      ? `/login?redirect=${encodeURIComponent(`/devices/claim/${flowId}`)}`
      : buildLoginUrl(currentClaimPath)
  const callbackSearch = typeof window === 'undefined' ? '' : window.location.search
  const mobileHandoff = useMemo(() => parseClaimMobileHandoff(callbackSearch), [callbackSearch])
  const flowStatusError = useMemo<ClaimErrorDetails | null>(() => {
    if (!flow) {
      return null
    }

    if (flow.status === 'expired') {
      return {
        code: 'device_auth_flow_expired',
        description: 'This claim link has expired.',
      }
    }

    if (flow.status === 'rejected') {
      return {
        code: flow.error_code ?? 'device_claim_rejected',
        description: 'This claim could not be approved.',
      }
    }

    return null
  }, [flow])
  const error = routeError ?? approvalError ?? flowStatusError

  useEffect(() => {
    let cancelled = false

    const loadFlow = async () => {
      setPending(true)
      setApproval(null)
      setApprovalError(null)
      setApproving(false)
      setRouteError(null)
      try {
        const nextFlow = await fetchClaimFlow(flowId)
        if (!cancelled) {
          setFlow(nextFlow)
        }
      } catch (err) {
        if (!cancelled) {
          setRouteError(getClaimErrorDetails(err))
        }
      } finally {
        if (!cancelled) {
          setPending(false)
        }
      }
    }

    void loadFlow()

    return () => {
      cancelled = true
    }
  }, [flowId])

  const signedIn = Boolean(currentUser)
  useEffect(() => {
    if (!signedIn) {
      return
    }
    let cancelled = false
    listBuds({ redirectOnUnauthorized: false })
      .then((rows) => {
        if (cancelled) return
        setBuds(rows)
        // With one Bud it is the obvious choice; with several, none is assumed.
        setSelectedBudId(rows.length === 1 ? rows[0].bud_id : '')
      })
      .catch(() => {
        if (!cancelled) {
          setBuds([])
          setBudsError(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [signedIn])

  useEffect(() => {
    if (!currentUser || !flow || (flow.status !== 'pending' && flow.status !== 'approved')) {
      return
    }

    let cancelled = false
    let timeoutId: number | null = null

    const refreshFlow = async () => {
      let shouldContinuePolling = true

      try {
        const nextFlow = await fetchClaimFlow(flowId)
        if (!cancelled) {
          setFlow(nextFlow)
          setRouteError(null)
          if (nextFlow.status !== 'pending') {
            setApproving(false)
          }
        }

        shouldContinuePolling =
          nextFlow.status === 'pending' || nextFlow.status === 'approved'
      } catch (err) {
        if (!cancelled) {
          setRouteError(getClaimErrorDetails(err))
        }
      } finally {
        if (!cancelled && shouldContinuePolling) {
          timeoutId = window.setTimeout(refreshFlow, FLOW_REFRESH_INTERVAL_MS)
        }
      }
    }

    timeoutId = window.setTimeout(refreshFlow, FLOW_REFRESH_INTERVAL_MS)

    return () => {
      cancelled = true
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId)
      }
    }
  }, [currentUser, flow, flowId])

  useEffect(() => {
    if (!flow || flow.status !== 'pending' || currentUser || pending) {
      return
    }

    const timeout = window.setTimeout(() => {
      window.location.replace(loginHref)
    }, 600)

    return () => {
      window.clearTimeout(timeout)
    }
  }, [currentUser, flow, loginHref, pending])

  const flowStatus = flow?.status
  const flowIdRef = useRef(flowId)
  flowIdRef.current = flowId
  const approvalRequestedForRef = useRef<string | null>(null)

  /** Approves the flow, adding the machine to `grantBudId` when one is given. */
  const approve = useCallback(async (grantBudId: string | null) => {
    approvalRequestedForRef.current = flowId
    const current = () => flowIdRef.current === flowId
    setApproving(true)
    setApprovalError(null)
    try {
      const result = await apiFetchJson<ApiDeviceAuthApproval>(
        `/api/device-auth/flows/${flowId}/approve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(grantBudId ? { bud_id: grantBudId } : {}),
        },
      )
      if (current()) {
        // The response names a Bud that uses the machine, which for a machine
        // claimed again can be an older one than the Bud just chosen.
        setApproval({ ...result, bud_id: grantBudId ?? result.bud_id })
        setFlow((currentFlow) =>
          currentFlow
            && currentFlow.status !== 'completed'
            && currentFlow.status !== 'rejected'
            && currentFlow.status !== 'expired'
            ? {
                ...currentFlow,
                status: 'approved',
                approved_at: currentFlow.approved_at ?? new Date().toISOString(),
                approved_machine_id: result.machine_id,
                error_code: null,
              }
            : currentFlow,
        )
      }
    } catch (err) {
      if (current()) {
        approvalRequestedForRef.current = null
        setApprovalError(getClaimErrorDetails(err))
      }
    } finally {
      if (current()) {
        setApproving(false)
      }
    }
  }, [flowId])

  // A pending flow waits for the viewer to choose a Bud and approve. A page
  // opened on a flow that is already approved asks again (approval is
  // idempotent for the approving user) to learn where to go; one request per flow.
  const alreadyApproved = signedIn && (flowStatus === 'approved' || flowStatus === 'completed')
  useEffect(() => {
    if (!alreadyApproved || approvalRequestedForRef.current === flowId) {
      return
    }
    void approve(null)
  }, [alreadyApproved, approve, flowId])

  const approvedBudId = approval?.bud_id ?? null
  useEffect(() => {
    if (
      !approval
      || (flowStatus !== 'approved' && flowStatus !== 'completed')
      || typeof window === 'undefined'
    ) {
      return
    }

    if (mobileHandoff.isActive && mobileHandoff.successCallbackUrl) {
      const successCallbackUrl = mobileHandoff.successCallbackUrl
      const storageKey = getClaimMobileSuccessRedirectStorageKey(flowId)
      if (window.sessionStorage.getItem(storageKey) === '1') {
        return
      }

      const timeoutId = window.setTimeout(() => {
        window.sessionStorage.setItem(storageKey, '1')
        window.location.replace(
          buildClaimSuccessCallbackUrl(successCallbackUrl, {
            flowId,
            budId: approvedBudId,
          }),
        )
      }, AUTO_REDIRECT_DELAY_MS)

      return () => {
        window.clearTimeout(timeoutId)
      }
    }

    const storageKey = getClaimBrowserRedirectStorageKey(flowId)
    if (window.sessionStorage.getItem(storageKey) === '1') {
      return
    }

    const timeoutId = window.setTimeout(() => {
      window.sessionStorage.setItem(storageKey, '1')
      // No Bud uses the machine yet: show it among the account's machines.
      void (approvedBudId
        ? navigate({ to: '/$budId', params: { budId: approvedBudId } })
        : navigate({ to: '/machines' }))
    }, AUTO_REDIRECT_DELAY_MS)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [approval, approvedBudId, flowId, flowStatus, mobileHandoff.isActive, mobileHandoff.successCallbackUrl, navigate])

  useEffect(() => {
    if (
      !mobileHandoff.isActive
      || !mobileHandoff.errorCallbackUrl
      || !error?.code
      || typeof window === 'undefined'
    ) {
      return
    }

    const errorCallbackUrl = mobileHandoff.errorCallbackUrl
    const errorCode = error.code
    const storageKey = getClaimMobileErrorRedirectStorageKey(flowId, errorCode)
    if (window.sessionStorage.getItem(storageKey) === '1') {
      return
    }

    const timeoutId = window.setTimeout(() => {
      window.sessionStorage.setItem(storageKey, '1')
      window.location.replace(
        buildClaimErrorCallbackUrl(errorCallbackUrl, {
          flowId,
          error: errorCode,
          errorDescription: error.description,
        }),
      )
    }, AUTO_REDIRECT_DELAY_MS)

    return () => {
      window.clearTimeout(timeoutId)
    }
  }, [error, flowId, mobileHandoff.errorCallbackUrl, mobileHandoff.isActive])

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 py-8 text-foreground">
      <div className="w-full max-w-xl rounded-[2rem] border-4 border-black bg-[var(--background)] p-8 shadow-[12px_12px_0px_rgba(0,0,0,1)]">
        <div className="space-y-3">
          <p className="inline-flex rounded-full border-2 border-black bg-[var(--bud-accent-soft)] px-3 py-1 font-mono text-xs uppercase tracking-[0.25em] text-black">
            Machine Claim
          </p>
          <h1 className="text-4xl font-black tracking-tight">Add this machine to your account</h1>
          <p className="max-w-lg text-sm text-muted-foreground">
            {currentUser
              ? mobileHandoff.isActive
                ? 'Approving adds this machine to your account and lets its daemon connect. You return to the app afterwards.'
                : 'Approving adds this machine to your account and lets its daemon connect. Only approve a machine you started setting up yourself.'
              : mobileHandoff.isActive
                ? 'Sign in to approve this machine. You will return here after signing in, then back to the app after approval.'
                : 'Sign in to approve this machine. You will return here after signing in.'}
          </p>
        </div>

        <div className="mt-8 rounded-2xl border-4 border-black bg-card p-5 shadow-[6px_6px_0px_rgba(0,0,0,1)]">
          {pending && <p className="text-sm font-semibold">Loading claim details...</p>}

          {!pending && flow && (
            <div className="space-y-4">
              <div>
                <p className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">Machine</p>
                <p className="mt-2 text-2xl font-black">{flow.device.name}</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {flow.device.os} / {flow.device.arch}
                  {flow.device.version ? ` / ${flow.device.version}` : ''}
                </p>
              </div>

              <div className="rounded-2xl border-3 border-dashed border-black/70 bg-background/70 p-4">
                <p className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">Status</p>
                <p className="mt-2 text-sm font-semibold">
                  {flow.status === 'pending' && (currentUser ? (approving ? 'Approving machine...' : 'Waiting for your approval.') : 'Redirecting to sign-in...')}
                  {flow.status === 'approved' && (!approval ? 'Machine approved.' : approvedBudId ? 'Machine approved. Opening its Bud...' : 'Machine approved. No Bud uses it yet. Opening your machines...')}
                  {flow.status === 'completed' && (!approval ? 'Machine is connected.' : approvedBudId ? 'Machine is connected. Opening its Bud...' : 'Machine is connected. No Bud uses it yet. Opening your machines...')}
                  {flow.status === 'expired' && 'This claim link has expired.'}
                  {flow.status === 'rejected' && 'This claim could not be approved.'}
                </p>
                <p className="mt-2 text-xs text-muted-foreground">Expires at {flow.expires_at}</p>
              </div>

              {currentUser && flow.status === 'pending' && (
                <div className="space-y-3">
                  <label className="block">
                    <span className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">Add to Bud</span>
                    <select
                      value={selectedBudId}
                      onChange={(event) => setSelectedBudId(event.target.value)}
                      disabled={buds === null || approving}
                      className="mt-2 w-full rounded-xl border-3 border-black bg-background px-3 py-2 text-sm"
                    >
                      <option value="">No Bud (account only)</option>
                      {buds?.map((bud) => <option key={bud.bud_id} value={bud.bud_id}>{bud.name}</option>)}
                    </select>
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {budsError
                      ? 'Could not load your Buds. You can approve the machine now and add it to a Bud from the Machines page.'
                      : selectedBudId
                        ? 'That Bud will be able to open terminals, files and web views on this machine.'
                        : 'The machine joins your account. No Bud can use it until you add it to one from the Machines page.'}
                  </p>
                  <button
                    type="button"
                    onClick={() => void approve(selectedBudId || null)}
                    disabled={buds === null || approving}
                    className={PRIMARY_ACTION_CLASS}
                  >
                    {approving ? 'Approving…' : 'Approve machine'}
                  </button>
                </div>
              )}

              {!currentUser && flow.status === 'pending' && (
                <a
                  href={loginHref}
                  className={PRIMARY_ACTION_CLASS}
                >
                  Continue to sign in
                </a>
              )}

              {(flow.status === 'approved' || flow.status === 'completed') && approval && (
                <div className="flex flex-wrap gap-3">
                  {approvedBudId && (
                    <Link
                      to="/$budId"
                      params={{ budId: approvedBudId }}
                      className={PRIMARY_ACTION_CLASS}
                    >
                      Open Bud
                    </Link>
                  )}
                  <Link
                    to="/machines"
                    className="inline-flex rounded-2xl border-4 border-black bg-background px-5 py-3 font-semibold shadow-[6px_6px_0px_rgba(0,0,0,1)]"
                  >
                    Machines
                  </Link>
                </div>
              )}
            </div>
          )}
        </div>

        {error && (
          <div className="mt-4 rounded-xl border-3 border-black bg-destructive px-4 py-3 text-sm font-semibold text-destructive-foreground shadow-[4px_4px_0px_rgba(0,0,0,1)]">
            {error.description}
          </div>
        )}
      </div>
    </div>
  )
}
