import assert from "node:assert/strict";
import test from "node:test";
import { HelloProofSchema, HelloSchema, ReconnectReportSchema, machineIdentity } from "./protocol.js";

const envelope = { proto: "0.1", id: "msg_1", ts: 1777132800000, ext: {} };
const hello = { ...envelope, type: "hello", name: "host", os: "macos", arch: "arm64",
  capabilities: { sessions: true, terminal: true, bud_envelope: { version: 1, websocket_binary: true } } };

/**
 * The machine's id was called `bud_id` on the wire before the Bud/machine
 * split. During the rollout the service must work with a daemon on either side
 * of the rename, on every frame that carries the id, not only `hello`: a
 * `reconnect_report` whose id does not match the connection is dropped, so a
 * missed rename there fails quietly.
 */
test("identity frames accept the machine id under its new and its previous name", () => {
  for (const [label, key] of [["upgraded daemon", "machine_id"], ["previous daemon", "bud_id"]] as const) {
    const parsedHello = HelloSchema.safeParse({ ...hello, [key]: "b_01" });
    assert.equal(parsedHello.success && parsedHello.data.machine_id, "b_01", `${label}: hello`);

    const proof = HelloProofSchema.safeParse({ ...envelope, type: "hello_proof", [key]: "b_01", hmac: "abc" });
    assert.equal(proof.success && proof.data.machine_id, "b_01", `${label}: hello_proof`);

    const report = ReconnectReportSchema.safeParse({ ...envelope, type: "reconnect_report", [key]: "b_01",
      device_session_id: "ds_1", terminal_sessions: ["sess_1"] });
    assert.equal(report.success && report.data.machine_id, "b_01", `${label}: reconnect_report`);
    assert.deepEqual(report.success && report.data.terminal_sessions, ["sess_1"]);
  }
  // When both are present the new name wins.
  const both = HelloProofSchema.safeParse({ ...envelope, type: "hello_proof", machine_id: "new", bud_id: "old", hmac: "abc" });
  assert.equal(both.success && both.data.machine_id, "new");
  // An enrolling hello carries neither; a proof or a report with neither is invalid.
  assert.equal(HelloSchema.safeParse({ ...hello, token: "t" }).success, true);
  assert.equal(HelloProofSchema.safeParse({ ...envelope, type: "hello_proof", hmac: "abc" }).success, false);
  assert.equal(ReconnectReportSchema.safeParse({ ...envelope, type: "reconnect_report" }).success, false);
});

test("frames sent to a daemon name the machine both ways", () => {
  assert.deepEqual(machineIdentity("b_01"), { machine_id: "b_01", bud_id: "b_01" });
});

test("an error-only terminal_observe_result parses (the daemon had no holder to observe)", async () => {
  const { TerminalObserveResultSchema } = await import("./protocol.js");
  const parsed = TerminalObserveResultSchema.parse({
    proto: "0.3", type: "terminal_observe_result", id: "msg_1", ts: 1, ext: {},
    session_id: "sess_1", request_id: "obs_1", error: "session_not_found",
  });
  assert.deepEqual([parsed.error, parsed.view, parsed.output, parsed.lines_captured], ["session_not_found", "screen", "", 0]);
});
