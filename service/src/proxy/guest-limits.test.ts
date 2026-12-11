import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../config.js";
import { GuestLimits, guestClientIp, type ShareUsageStore } from "./guest-limits.js";

function memoryStore(initial: Record<string, number> = {}) {
  const rows = new Map(Object.entries(initial));
  const store: ShareUsageStore = {
    async load(shareId, day) { return rows.get(`${shareId}/${day}`) ?? 0; },
    async add(shareId, _owner, day, bytes) {
      const total = (rows.get(`${shareId}/${day}`) ?? 0) + bytes;
      rows.set(`${shareId}/${day}`, total);
      return total;
    },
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

test("processes serving one share agree on its daily bytes within a flush", async () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const { store, rows } = memoryStore();
  const one = new GuestLimits(() => now, store);
  const two = new GuestLimits(() => now, store);
  assert.equal(await one.overDailyBytes("s", "owner", 1000), false);
  assert.equal(await two.overDailyBytes("s", "owner", 1000), false);
  one.countBytes("s", "owner", 600, 1000);
  two.countBytes("s", "owner", 300, 1000);
  await one.flush();
  await two.flush(); // Adds its 300 and learns of the other's 600.
  assert.equal(rows.get("s/2026-12-10"), 900);
  assert.equal(two.countBytes("s", "owner", 50, 1000), true);
  assert.equal(two.countBytes("s", "owner", 50, 1000), false);
  // One delivered nothing since its flush; it still learns the total on its next.
  assert.equal(await one.overDailyBytes("s", "owner", 1000), false);
  await two.flush();
  await one.flush();
  assert.equal(rows.get("s/2026-12-10"), 1000);
  assert.equal(await one.overDailyBytes("s", "owner", 1000), true);
});

test("overlapping flushes store each byte once, and midnight loses none", async () => {
  let now = Date.parse("2026-12-10T23:59:59Z");
  const rows = new Map<string, number>();
  let writes = 0;
  // A store slow enough for a timer's flush and the one at shutdown to overlap.
  const store: ShareUsageStore = {
    async load(shareId, day) { return rows.get(`${shareId}/${day}`) ?? 0; },
    async add(shareId, _owner, day, bytes) {
      writes += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      const total = (rows.get(`${shareId}/${day}`) ?? 0) + bytes;
      rows.set(`${shareId}/${day}`, total);
      return total;
    },
  };
  const limits = new GuestLimits(() => now, store);
  limits.countBytes("s", "owner", 600, 10_000);
  await Promise.all([limits.flush(), limits.flush()]);
  assert.equal(rows.get("s/2026-12-10"), 600);
  assert.equal(writes, 1);

  // A stream open across midnight: each day keeps what was delivered on it.
  limits.countBytes("s", "owner", 10, 10_000);
  now = Date.parse("2026-12-11T00:00:01Z");
  limits.countBytes("s", "owner", 15, 10_000);
  await limits.flush();
  assert.equal(rows.get("s/2026-12-10"), 610);
  assert.equal(rows.get("s/2026-12-11"), 15);

  // A write that fails keeps its bytes for the next flush.
  limits.countBytes("s", "owner", 5, 10_000);
  const add = store.add;
  store.add = async () => { throw new Error("database unavailable"); };
  await limits.flush();
  store.add = add;
  await limits.flush();
  assert.equal(rows.get("s/2026-12-11"), 20);
});

test("a share at its cap stays capped while its bytes are being written", async () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const rows = new Map<string, number>();
  let release: () => void = () => undefined;
  let fail = false;
  const store: ShareUsageStore = {
    async load(shareId, day) { return rows.get(`${shareId}/${day}`) ?? 0; },
    async add(shareId, _owner, day, bytes) {
      await new Promise<void>((resolve) => { release = resolve; });
      if (fail) throw new Error("database unavailable");
      const total = (rows.get(`${shareId}/${day}`) ?? 0) + bytes;
      rows.set(`${shareId}/${day}`, total);
      return total;
    },
  };
  const limits = new GuestLimits(() => now, store);
  assert.equal(await limits.overDailyBytes("s", "owner", 1000), false);
  assert.equal(limits.countBytes("s", "owner", 1000, 1000), false);
  for (const failing of [true, false]) {
    fail = failing;
    const flushing = limits.flush();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The write is held open: neither a new request nor an open stream gets through.
    assert.equal(await limits.overDailyBytes("s", "owner", 1000), true);
    assert.equal(limits.countBytes("s", "owner", 1, 1001), false);
    release();
    await flushing;
    assert.equal(await limits.overDailyBytes("s", "owner", 1000), true);
  }
  // The failed write's bytes and the one counted during it were stored by the next: once each.
  await Promise.all([limits.flush(), new Promise((resolve) => setTimeout(resolve, 10)).then(() => release())]);
  assert.equal(rows.get("s/2026-12-10"), 1002);
});

test("the first check of a day, made while a flush writes that day's bytes, counts them once", async () => {
  let now = Date.parse("2026-12-10T23:59:59Z");
  const rows = new Map<string, number>();
  let committed: () => void = () => undefined;
  let release: () => void = () => undefined;
  const store: ShareUsageStore = {
    async load(shareId, day) { return rows.get(`${shareId}/${day}`) ?? 0; },
    // Commits, then answers late: a read in between sees the bytes in the store.
    async add(shareId, _owner, day, bytes) {
      const total = (rows.get(`${shareId}/${day}`) ?? 0) + bytes;
      rows.set(`${shareId}/${day}`, total);
      committed();
      await new Promise<void>((resolve) => { release = resolve; });
      return total;
    },
  };
  const limits = new GuestLimits(() => now, store);
  assert.equal(await limits.overDailyBytes("s", "owner", 1000), false);
  // A stream open across midnight delivers before the new day is read from the store.
  now = Date.parse("2026-12-11T00:00:01Z");
  limits.countBytes("s", "owner", 600, 1000);
  const written = new Promise<void>((resolve) => { committed = resolve; });
  const flushing = limits.flush();
  await written;
  const during = limits.overDailyBytes("s", "owner", 1000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  await flushing;
  assert.equal(await during, false);
  assert.equal(await limits.overDailyBytes("s", "owner", 1000), false);
  assert.equal(limits.countBytes("s", "owner", 399, 1000), true);
  assert.equal(limits.countBytes("s", "owner", 1, 1000), false);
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
