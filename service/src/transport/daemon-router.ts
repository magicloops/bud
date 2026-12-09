import type { BudEnvelope, TransportKind } from "../proto/envelope.js";
import type { MachineId } from "../db/schema.js";

export type DaemonTransportPayload = Record<string, unknown> | BudEnvelope;

export type DaemonTransportStatus = {
  online: boolean;
  transport_kind: TransportKind | "none";
};

export interface DaemonTransportRouter {
  getActiveMachineIds(): MachineId[];
  isMachineOnline(machineId: MachineId): boolean;
  sendFrameToMachine(machineId: MachineId, payload: DaemonTransportPayload): boolean;
  getTransportStatus(machineId: MachineId): DaemonTransportStatus;
}
