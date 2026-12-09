import type { MachineId } from "../db/schema.js";
import { sessions } from "../ws/session-trackers.js";
import { deleteGrpcSessionTrackerIfCurrent, grpcSessions } from "./grpc-daemon-router.js";

/** WebSocket close code for a connection the service ends because the machine was removed. */
export const MACHINE_REMOVED_CLOSE_CODE = 4003;

/**
 * Drop a machine's live control connection, on whichever transport it uses.
 * Used when a machine is removed from its owner's account: the deleted row no
 * longer authenticates, but a connection opened before the delete would
 * otherwise stay up.
 *
 * - WebSocket: the socket is closed, and the connection's own close path
 *   unregisters the session, marks the machine offline and notifies presence.
 * - gRPC: the call is ended and its tracker unregistered at once (presence is
 *   notified), so nothing is routed to it while the daemon ends its side.
 *
 * Returns whether a connection was found.
 */
export function disconnectMachine(machineId: MachineId, reason: string): boolean {
  let found = false;
  const websocket = sessions.get(machineId);
  if (websocket) {
    found = true;
    try {
      websocket.socket.close(MACHINE_REMOVED_CLOSE_CODE, reason);
    } catch {
      websocket.socket.terminate();
    }
  }
  const grpc = grpcSessions.get(machineId);
  if (grpc) {
    found = true;
    deleteGrpcSessionTrackerIfCurrent(grpc);
    if (!grpc.call.destroyed) {
      try {
        grpc.call.end();
      } catch {
        // Already ending; the tracker is unregistered either way.
      }
    }
  }
  return found;
}
