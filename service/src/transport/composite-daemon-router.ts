import type {
  DaemonTransportPayload,
  DaemonTransportRouter,
  DaemonTransportStatus,
} from "./daemon-router.js";
import { orderedControlTransportKinds, type ControlTransportKind } from "./carrier-policy.js";
import { grpcDaemonTransportRouter } from "./grpc-daemon-router.js";
import { websocketDaemonTransportRouter } from "./websocket-daemon-router.js";
import type { MachineId } from "../db/schema.js";

const defaultRouters: Record<ControlTransportKind, DaemonTransportRouter> = {
  websocket: websocketDaemonTransportRouter,
  h2_grpc: grpcDaemonTransportRouter,
};

export function createCompositeDaemonRouter(args: {
  routers?: Record<ControlTransportKind, DaemonTransportRouter>;
  orderedKinds?: () => readonly ControlTransportKind[];
} = {}): DaemonTransportRouter {
  const routers = args.routers ?? defaultRouters;
  const getOrderedKinds = args.orderedKinds ?? orderedControlTransportKinds;
  return {
    getActiveMachineIds(): MachineId[] {
      return Array.from(
        new Set(Object.values(routers).flatMap((router) => router.getActiveMachineIds())),
      );
    },

    isMachineOnline(machineId: MachineId): boolean {
      return Object.values(routers).some((router) => router.isMachineOnline(machineId));
    },

    sendFrameToMachine(machineId: MachineId, payload: DaemonTransportPayload): boolean {
      for (const kind of getOrderedKinds()) {
        const router = routers[kind];
        if (!router.isMachineOnline(machineId)) {
          continue;
        }
        try {
          if (router.sendFrameToMachine(machineId, payload)) {
            return true;
          }
        } catch {
          continue;
        }
      }
      return false;
    },

    getTransportStatus(machineId: MachineId): DaemonTransportStatus {
      for (const kind of getOrderedKinds()) {
        const status = routers[kind].getTransportStatus(machineId);
        if (status.online) {
          return status;
        }
      }
      return routers.websocket.getTransportStatus(machineId);
    },
  };
}

export const daemonTransportRouter: DaemonTransportRouter = createCompositeDaemonRouter();
