import { logGatewayDebug } from "../ws/debug.js";
import {
  getActiveMachineIds as getTrackedMachineIds,
  isMachineOnline as getMachineOnlineState,
  sessions,
} from "../ws/session-trackers.js";
import { encodeBudFrame } from "../proto/wire.js";
import { getGatewayDrainState, shouldBlockNewDaemonWork } from "./gateway-drain.js";
import type {
  DaemonTransportPayload,
  DaemonTransportRouter,
  DaemonTransportStatus,
} from "./daemon-router.js";
import type { MachineId } from "../db/schema.js";

export const websocketDaemonTransportRouter: DaemonTransportRouter = {
  getActiveMachineIds(): MachineId[] {
    return getTrackedMachineIds();
  },

  isMachineOnline(machineId: MachineId): boolean {
    return getMachineOnlineState(machineId);
  },

  sendFrameToMachine(machineId: MachineId, payload: DaemonTransportPayload): boolean {
    const session = sessions.get(machineId);
    if (!session) {
      logGatewayDebug(
        { machineId, activeMachines: getTrackedMachineIds() },
        "No active session for bud; dropping frame ",
      );
      return false;
    }
    if (session.socket.readyState !== session.socket.OPEN) {
      logGatewayDebug(
        {
          machineId,
          readyState: session.socket.readyState,
        },
        "WS socket not open; dropping frame",
      );
      return false;
    }
    if (shouldBlockNewDaemonWork(payload)) {
      session.drainState = "draining";
      logGatewayDebug(
        {
          machineId,
          type: frameType(payload),
          drain: getGatewayDrainState(),
        },
        "Gateway drain active; refusing new daemon work",
      );
      return false;
    }
    if (!session.supportsEnvelopeBinary) {
      logGatewayDebug(
        {
          machineId,
          type: frameType(payload),
        },
        "WS session lacks BudEnvelope binary support; dropping frame",
      );
      return false;
    }
    session.socket.send(encodeBudFrame(payload));
    logGatewayDebug({ machineId, type: frameType(payload) }, "Frame sent to Bud");
    return true;
  },

  getTransportStatus(machineId: MachineId): DaemonTransportStatus {
    return {
      online: getMachineOnlineState(machineId),
      transport_kind: getMachineOnlineState(machineId) ? "websocket" : "none",
    };
  },
};

function frameType(payload: DaemonTransportPayload): string | undefined {
  if ("payload" in payload) {
    const nested = payload.payload;
    return isRecord(nested) && typeof nested.type === "string" ? nested.type : undefined;
  }
  return typeof payload.type === "string" ? payload.type : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
