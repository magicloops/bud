import type { FastifyInstance } from "fastify";
import type WebSocket from "ws";
import { BudConnection } from "./bud-connection.js";
import { setGatewayLogger } from "./debug.js";
import { daemonTransportRouter } from "../transport/composite-daemon-router.js";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";
import type { MachineId } from "../db/schema.js";

export {
  deleteSessionTrackerIfCurrent,
  getActiveSessionTracker,
  registerActiveSessionTracker,
  type SessionTracker,
} from "./session-trackers.js";
export {
  clearGatewayDrain,
  getGatewayDrainState,
  startGatewayDrain,
} from "../transport/gateway-drain.js";

export function getActiveMachineIds(): MachineId[] {
  return daemonTransportRouter.getActiveMachineIds();
}

export function isMachineOnline(machineId: MachineId): boolean {
  return daemonTransportRouter.isMachineOnline(machineId);
}

export function sendFrameToMachine(machineId: MachineId, payload: Record<string, unknown>): boolean {
  return daemonTransportRouter.sendFrameToMachine(machineId, payload);
}

export async function registerWsGateway(
  server: FastifyInstance,
  terminalSessionManager: TerminalSessionManager
): Promise<void> {
  setGatewayLogger(server.log.child({ component: "ws_gateway" }));
  server.get("/ws", { websocket: true }, (socket: WebSocket) => {
    const connection = new BudConnection(server, socket, terminalSessionManager);
    connection.start().catch((err) => {
      server.log.error({ err }, "WS connection failed");
      try {
        socket.close();
      } catch {
        /* noop */
      }
    });
  });
}
