import assert from "node:assert/strict";
import test from "node:test";
import type { MachineId } from "../db/schema.js";
import { sessions, type SessionTracker } from "../ws/session-trackers.js";
import { disconnectMachine, MACHINE_REMOVED_CLOSE_CODE } from "./disconnect-machine.js";
import { grpcSessions, type GrpcSessionTracker } from "./grpc-daemon-router.js";

const machineId = "m_removed" as MachineId;

test("disconnectMachine closes a WebSocket control connection with the removal code", () => {
  const closed: Array<[number, string]> = [];
  const socket = { close(code: number, reason: string) { closed.push([code, reason]); } };
  sessions.set(machineId, { machineId, sessionId: "s", lastHeartbeat: 0, socket } as unknown as SessionTracker);
  try {
    assert.equal(disconnectMachine(machineId, "machine_deleted"), true);
    assert.deepEqual(closed, [[MACHINE_REMOVED_CLOSE_CODE, "machine_deleted"]]);
  } finally {
    sessions.delete(machineId);
  }
});

test("disconnectMachine ends a gRPC control call and unregisters it at once", () => {
  let ended = 0;
  const call = { destroyed: false, end() { ended++; } };
  grpcSessions.set(machineId, { machineId, sessionId: "s", lastHeartbeat: 0, call } as unknown as GrpcSessionTracker);
  try {
    assert.equal(disconnectMachine(machineId, "machine_deleted"), true);
    assert.equal(ended, 1);
    assert.equal(grpcSessions.has(machineId), false);
  } finally {
    grpcSessions.delete(machineId);
  }
});

test("disconnectMachine reports a machine with no connection", () => {
  assert.equal(disconnectMachine(machineId, "machine_deleted"), false);
});
