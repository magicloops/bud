/**
 * What guests have open through a share right now: proxied HTTP responses and
 * WebSockets (plan/web-view-sharing). Revoking or pausing a share ends them.
 *
 * Whoever opens one tracks it here first and only then reads whether the share
 * still lets the guest in. A share ended before that read is seen by it; one
 * ended after is ended here. In memory: the gateway runs in one service process.
 */

export type GuestStreamEnd = "share_revoked" | "share_suspended";
type Cancel = (reason: GuestStreamEnd) => void;

const open = new Map<string, Set<Cancel>>();

/** Track one open stream of a share. Returns the way to forget it; call it once the stream is over. */
export function trackGuestStream(shareId: string, cancel: Cancel): () => void {
  let streams = open.get(shareId);
  if (!streams) {
    streams = new Set();
    open.set(shareId, streams);
  }
  streams.add(cancel);
  return () => {
    const current = open.get(shareId);
    if (!current) return;
    current.delete(cancel);
    if (current.size === 0) open.delete(shareId);
  };
}

/** End everything the shares' guests have open. Call after the change is committed. Returns how many it ended. */
export function endGuestStreams(shareIds: readonly string[], reason: GuestStreamEnd): number {
  let ended = 0;
  for (const shareId of shareIds) {
    for (const cancel of Array.from(open.get(shareId) ?? [])) {
      try {
        cancel(reason);
      } catch {
        // One stream failing to close must not keep the others open.
      }
      ended += 1;
    }
  }
  return ended;
}

export function openGuestStreamCount(shareId: string): number {
  return open.get(shareId)?.size ?? 0;
}
