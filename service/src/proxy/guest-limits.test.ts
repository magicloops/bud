import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../config.js";
import { GuestLimits, guestClientIp, type ShareUsageStore } from "./guest-limits.js";

function memoryStore(initial: Record<string, number> = {}) {
  const rows = new Map(Object.entries(initial));
  const store: ShareUsageStore = {
    async load(shareId, day) { return rows.get(`${shareId}/${day}`) ?? 0; },
    async add(shareId, _owner, day, bytes) { rows.set(`${shareId}/${day}`, (rows.get(`${shareId}/${day}`) ?? 0) + bytes); },
  };
  return { store, rows };
}

test("request limits count per key per minute and say when to retry", () => {
  let now = Date.parse("2026-12-10T12:00:00Z");
  const limits = new GuestLimits(() => now, memoryStore().store);
  assert.deepEqual(limits.hit("guest:a", 2), { ok: true });
  assert.deepEqual(limits.hit("guest:a", 2), { ok: true });
  assert.deepEqual(limits.hit("guest:a", 2), { ok: false, retryAfterSeconds: 60 });
  assert.deepEqual(limits.hit("guest:b", 2), { ok: true });
  now += 45_000;
  assert.deepEqual(limits.hit("guest:a", 2), { ok: false, retryAfterSeconds: 15 });
  now += 15_000;
  assert.deepEqual(limits.hit("guest:a", 2), { ok: true });
});

test("concurrent streams per share are bounded and released once", () => {
  const limits = new GuestLimits(Date.now, memoryStore().store);
  const first = limits.acquireStream("s", 2);
  const second = limits.acquireStream("s", 2);
  assert.ok(first && second);
  assert.equal(limits.acquireStream("s", 2), null);
  first();
  first();
  const third = limits.acquireStream("s", 2);
  assert.ok(third);
  assert.equal(limits.acquireStream("s", 2), null);
  assert.ok(limits.acquireStream("other", 2));
});

test("daily bytes survive a restart and start over at UTC midnight", async () => {
  let now = Date.parse("2026-12-10T23:59:00Z");
  const { store, rows } = memoryStore({ "s/2026-12-10": 900 });
  const limits = new GuestLimits(() => now, store);
  assert.equal(await limits.overDailyBytes("s", "owner", 1000), false);
  // Counted as they are delivered: under the cap, then over it, when whatever is open ends.
  assert.equal(limits.countBytes("s", "owner", 50, 1000), true);
  assert.equal(limits.countBytes("s", "owner", 100, 1000), false);
  assert.equal(await limits.overDailyBytes("s", "owner", 1000), true);
  await limits.flush();
  assert.equal(rows.get("s/2026-12-10"), 1050);
  await limits.flush();
  assert.equal(rows.get("s/2026-12-10"), 1050);
  assert.equal(limits.secondsUntilReset(), 60);

  // A new process reads what was stored.
  const restarted = new GuestLimits(() => now, store);
  assert.equal(await restarted.overDailyBytes("s", "owner", 1000), true);

  now = Date.parse("2026-12-11T00:00:01Z");
  assert.equal(await limits.overDailyBytes("s", "owner", 1000), false);
});

test("bytes counted before the stored count is read are added to it, not lost", async () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const { store, rows } = memoryStore({ "s/2026-12-10": 500 });
  const limits = new GuestLimits(() => now, store);
  limits.countBytes("s", "owner", 100, 1000);
  await limits.flush();
  assert.equal(rows.get("s/2026-12-10"), 600);
  limits.countBytes("s", "owner", 50, 1000);
  assert.equal(await limits.overDailyBytes("s", "owner", 651), false);
  assert.equal(await limits.overDailyBytes("s", "owner", 650), true);
});

test("the client address comes from Cloudflare only with the edge secret", (t) => {
  const original = config.proxyEdgeSecret;
  t.after(() => { config.proxyEdgeSecret = original; });
  config.proxyEdgeSecret = "edge-secret";
  assert.equal(guestClientIp({ ip: "10.0.0.1", headers: { "cf-connecting-ip": "203.0.113.9" } }), "10.0.0.1");
  assert.equal(guestClientIp({ ip: "10.0.0.1", headers: { "cf-connecting-ip": "203.0.113.9", "x-bud-edge-secret": "wrong-secret" } }), "10.0.0.1");
  assert.equal(guestClientIp({ ip: "10.0.0.1", headers: { "cf-connecting-ip": "203.0.113.9", "x-bud-edge-secret": "edge-secret" } }), "203.0.113.9");
  assert.equal(guestClientIp({ ip: "10.0.0.1", headers: { "x-bud-edge-secret": "edge-secret" } }), "10.0.0.1");
});
