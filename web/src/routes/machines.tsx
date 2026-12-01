import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { MachinesScreen } from '@/components/machines-screen'
import { SettingsNavigation } from '@/components/settings-layout'
import { useAuthSession } from '@/contexts/auth-session-context'
import { useBudStatus } from '@/contexts/bud-status-context'
import { useMachinePresence } from '@/features/threads/use-machine-presence'
import { useRequireAuthenticatedUser } from '@/lib/route-auth'

export const Route = createFileRoute('/machines')({
  component: MachinesRoute,
})

function MachinesRoute() {
  const { currentUser } = useAuthSession()
  const user = useRequireAuthenticatedUser(currentUser)
  return user ? <MachinesView key={user.user.id} /> : null
}

function MachinesView() {
  const navigate = useNavigate()
  const { updateMachineStatus } = useBudStatus()
  // Presence missed while the feed was down is recovered by reloading the rows.
  const [reconnects, setReconnects] = useState(0)
  useMachinePresence(updateMachineStatus, () => setReconnects((value) => value + 1))
  return (
    <MachinesScreen
      navigation={<SettingsNavigation />}
      reloadKey={reconnects}
      onOpenBud={(budId) => void navigate({ to: '/$budId', params: { budId } })}
    />
  )
}
