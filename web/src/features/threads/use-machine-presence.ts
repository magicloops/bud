import { useEffect, useRef } from 'react'
import { createAuthEventSource } from '../../lib/transport'
import { parseMachinePresence, type MachinePresenceHandler } from './machine-presence'

/**
 * Machine presence from the owner feed, for a screen that shows machines but
 * no thread list (the thread list hook delivers the same events where it is
 * mounted). `onReconnect` fires when the feed comes back after a gap, during
 * which presence changes were missed: reload the machines then.
 */
export function useMachinePresence(onPresence: MachinePresenceHandler, onReconnect?: () => void) {
  const presenceRef = useRef(onPresence)
  presenceRef.current = onPresence
  const reconnectRef = useRef(onReconnect)
  reconnectRef.current = onReconnect
  useEffect(() => {
    let connected = false
    const { source, checkUnauthorized } = createAuthEventSource('/api/me/thread-list/stream')
    source.addEventListener('ready', () => {
      if (connected) reconnectRef.current?.()
      connected = true
    })
    source.addEventListener('machine_presence', (message) => {
      const presence = parseMachinePresence(message.data)
      if (presence) presenceRef.current(presence.machine_id, presence.status)
    })
    source.onerror = () => { void checkUnauthorized() }
    return () => source.close()
  }, [])
}
