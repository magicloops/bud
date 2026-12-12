import { registerActiveDataPlaneSessionTracker, type DataPlaneSessionTracker } from "../transport/data-plane-router.js";
import { LOCALHOST_PROXY_STREAM_TYPE } from "./proxy-session.js";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { machineAppTable, proxiedSiteTable as sites } from "../db/schema.js";
import { ListenerState, publishListenerState } from "./listener-state.js";

/** Give a fresh test site a real database binding and a current daemon observation. */
export async function verifyFixtureSite(db: Database, owner: string, siteId: string, current = () => true) {
  const where = and(eq(sites.createdByUserId, owner), eq(sites.proxiedSiteId, siteId));
  const [{ machineId, targetHost, targetPort }] = await db.select().from(sites).where(where);
  const appId = `app_${randomUUID()}`;
  const registration = "a".repeat(64);
  await db.insert(machineAppTable).values({ appId, createdByUserId: owner, machineId, targetHost, targetPort, registration });
  await db.update(sites).set({ appId, appGeneration: 1, targetScheme: "https", registration }).where(where);
  const target = { target_host: targetHost, target_port: targetPort };
  const state = new ListenerState("test", [{ ...target, app_id: appId, generation: 1 }], true);
  state.accept({
    watch_id: state.id, sequence: 1, snapshot: true,
    listeners: [{ ...target, state: "running", ipv4: "running", ipv6: null, registration, verified: true }],
  }, Date.now());
  return publishListenerState(machineId, { owner, state, current });
}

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
