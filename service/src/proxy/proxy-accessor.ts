import type { Viewer } from "../auth/session.js";

/**
 * Who a proxied request is for (plan/web-view-sharing). The site's owner, signed in
 * through a viewer session, or a guest let in by one of the owner's share links.
 *
 * Rows are stamped with the site's owner either way: a guest has no user. Audit
 * events name the user only for the owner; a guest's say which share and guest
 * session made the request.
 */
export type ProxyAccessor =
  | { kind: "owner"; ownerUserId: string; viewer: Viewer }
  | { kind: "guest"; ownerUserId: string; shareId: string; guestSessionId: string; guard: GuestStreamGuard };

/**
 * What ends a guest's open response or WebSocket before the guest closes it: the
 * share is revoked or paused, it expires, or it has used its bytes for the day.
 * Part of the guest accessor, so nothing can proxy for a guest without it. The
 * owner's streams have none.
 */
export type GuestStreamGuard = {
  /** When the share expires. Null: it does not. */
  expiresAt: Date | null;
  /** Register the way to end this stream. Returns the way to forget it. */
  track(cancel: (reason: string) => void): () => void;
  /** Whether the share still lets the guest in. Read after `track`, before any work on the machine. */
  stillAllowed(): Promise<boolean>;
  /** Count bytes on their way to the guest. False once the share is over its daily cap. */
  countBytes(bytes: number): boolean;
};

export function ownerAccessor(viewer: Viewer): ProxyAccessor {
  return { kind: "owner", ownerUserId: viewer.userId, viewer };
}

/** The user id, owner stamp and audit fields for rows and events made for a request. */
export function accessorStamp(accessor: ProxyAccessor): {
  userId: string | null;
  createdByUserId: string;
  auditData: Record<string, string>;
} {
  if (accessor.kind === "owner") {
    return { userId: accessor.ownerUserId, createdByUserId: accessor.ownerUserId, auditData: {} };
  }
  return {
    userId: null,
    createdByUserId: accessor.ownerUserId,
    auditData: { actor: "guest", share_id: accessor.shareId, guest_session_id: accessor.guestSessionId },
  };
}
