import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import {
  deleteSessionTrackerIfCurrent,
  clearGatewayDrain,
  getActiveSessionTracker,
  registerActiveSessionTracker,
  sendFrameToMachine,
  startGatewayDrain,
  type SessionTracker,
} from "./gateway.js";
import {
  decodeBudEnvelopePayloadCase,
  decodeBudEnvelopePayloadEncoding,
  decodeLegacyJsonFrame,
} from "../proto/wire.js";
import { sessions } from "./session-trackers.js";

function makeSocket() {
  let readyState = 1;
  const sentFrames: Array<string | Buffer> = [];
  const socket = {
    OPEN: 1,
    get readyState() {
      return readyState;
    },
    close() {
      readyState = 3;
    },
    send(payload: string | Buffer) {
      sentFrames.push(payload);
    },
    sentFrames,
  };

  return socket as unknown as SessionTracker["socket"];
}

function makeTracker(machineId: string, sessionId: string): SessionTracker {
  return {
    machineId,
    sessionId,
    lastHeartbeat: Date.now(),
    socket: makeSocket(),
  };
}

test("registerActiveSessionTracker replaces the active tracker and clears the previous timeout", () => {
  const activeSessions = new Map<string, SessionTracker>();
  const previous = makeTracker("machine-1", "session-old");
  previous.timeout = setTimeout(() => undefined, 60_000);
  activeSessions.set(previous.machineId, previous);

  const next = makeTracker("machine-1", "session-new");
  const replaced = registerActiveSessionTracker(activeSessions, next);

  assert.equal(replaced, previous);
  assert.equal(activeSessions.get("machine-1"), next);
  assert.equal(previous.timeout, undefined);
});

test("deleteSessionTrackerIfCurrent ignores stale tracker cleanup after replacement", () => {
  const activeSessions = new Map<string, SessionTracker>();
  const stale = makeTracker("machine-1", "session-old");
  registerActiveSessionTracker(activeSessions, stale);

  const current = makeTracker("machine-1", "session-new");
  registerActiveSessionTracker(activeSessions, current);

  assert.equal(deleteSessionTrackerIfCurrent(activeSessions, stale), false);
  assert.equal(activeSessions.get("machine-1"), current);
  assert.equal(deleteSessionTrackerIfCurrent(activeSessions, current), true);
  assert.equal(activeSessions.has("machine-1"), false);
});

test("getActiveSessionTracker only returns the currently registered tracker", () => {
  const activeSessions = new Map<string, SessionTracker>();
  const stale = makeTracker("machine-1", "session-old");
  const current = makeTracker("machine-1", "session-new");

  registerActiveSessionTracker(activeSessions, stale);
  registerActiveSessionTracker(activeSessions, current);

  assert.equal(getActiveSessionTracker(activeSessions, "machine-1", stale), null);
  assert.equal(getActiveSessionTracker(activeSessions, "machine-1", current), current);
});

test("sendFrameToMachine refuses sessions without BudEnvelope binary support", () => {
  sessions.clear();
  const tracker = makeTracker("machine-1", "session-current");
  sessions.set("machine-1", tracker);

  const sent = sendFrameToMachine("machine-1", { type: "terminal_ensure", session_id: "sess-1" });

  assert.equal(sent, false);
  assert.deepEqual((tracker.socket as unknown as { sentFrames: string[] }).sentFrames, []);

  sessions.clear();
});

test("sendFrameToMachine uses protobuf envelope carrier for capable sessions", () => {
  sessions.clear();
  const tracker = makeTracker("machine-1", "session-current");
  tracker.supportsEnvelopeBinary = true;
  sessions.set("machine-1", tracker);

  const payload = { proto: "0.3", type: "terminal_ensure", id: "msg_test", ts: 1, ext: {}, session_id: "sess-1" };
  const sent = sendFrameToMachine("machine-1", payload);

  assert.equal(sent, true);
  const [encoded] = (tracker.socket as unknown as { sentFrames: Array<string | Buffer> }).sentFrames;
  assert.ok(Buffer.isBuffer(encoded));
  assert.equal(decodeBudEnvelopePayloadCase(encoded), "terminal_ensure");
  assert.equal(decodeBudEnvelopePayloadEncoding(encoded), "typed_fields");
  assert.deepEqual(decodeLegacyJsonFrame(encoded), payload);

  sessions.clear();
});

test("sendFrameToMachine refuses closed sockets and unknown machines", () => {
  sessions.clear();

  assert.equal(sendFrameToMachine("machine-missing", { type: "noop" }), false);

  const tracker = makeTracker("machine-1", "session-current");
  tracker.socket.close();
  sessions.set("machine-1", tracker);

  assert.equal(sendFrameToMachine("machine-1", { type: "noop" }), false);
  assert.deepEqual((tracker.socket as unknown as { sentFrames: string[] }).sentFrames, []);

  sessions.clear();
});

test("sendFrameToMachine refuses new long-lived work during gateway drain", () => {
  sessions.clear();
  clearGatewayDrain();
  const tracker = makeTracker("machine-1", "session-current");
  sessions.set("machine-1", tracker);

  startGatewayDrain({ reason: "deploy" });
  const sent = sendFrameToMachine("machine-1", { proto: "0.2", type: "terminal_ensure", id: "msg_test", ts: 1 });

  assert.equal(sent, false);
  assert.equal(tracker.drainState, "draining");
  assert.deepEqual((tracker.socket as unknown as { sentFrames: string[] }).sentFrames, []);

  clearGatewayDrain();
  sessions.clear();
});
