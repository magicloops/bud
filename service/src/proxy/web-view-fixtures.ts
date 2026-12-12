import { registerActiveDataPlaneSessionTracker, type DataPlaneSessionTracker } from "../transport/data-plane-router.js";
import { LOCALHOST_PROXY_STREAM_TYPE } from "./proxy-session.js";

export function registerHttpDataPlaneForTest(machineId: DataPlaneSessionTracker["machineId"], sentFrames: Record<string, unknown>[] = []): DataPlaneSessionTracker {
  const tracker: DataPlaneSessionTracker = {
    machineId,
    deviceSessionId: "ds_test",
    controlTransportSessionId: "ts_control_data",
    transportSessionId: "ts_control_data",
    transportKind: "websocket",
    role: "control_data",
    drainState: "active",
    lastSeenAt: Date.now(),
    streams: new Set([LOCALHOST_PROXY_STREAM_TYPE]),
    framesReceived: 0,
    bytesReceived: 0,
    runtimeStreams: new Map(),
    maxChunkBytes: 16 * 1024,
    initialCreditBytes: 1024 * 1024,
    maxInFlightBytes: 1024 * 1024,
    sendFrame: async (frame) => {
      sentFrames.push(frame);
    },
    isActive: () => true,
  };
  registerActiveDataPlaneSessionTracker(tracker);
  return tracker;
}
