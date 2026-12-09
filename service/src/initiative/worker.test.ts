import assert from "node:assert/strict";
import test from "node:test";
import { InitiativeSourceWorker } from "./worker.js";
import type { InitiativePage, InitiativeSourceLease } from "./contracts.js";
import type { GoogleSourcePage } from "./google-source.js";

const source: InitiativeSourceLease = { id: "source", automationId: "rule", revision: 1,
  kind: "gmail", connectionId: "google", calendarId: null, grantEpoch: 3, accountEmail: "test@example.test",
  cursor: { historyId: "10" }, createdByUserId: "owner", tenantId: null, leaseOwner: "worker", leaseFence: 1, generation: 0 };
const page: GoogleSourcePage = { cursor: { version: 1, grantEpoch: 3, connectionId: "google", service: "gmail",
  historyId: "11", establishedAt: "2026-12-09T00:00:00.000Z" }, grantEpoch: 3, accountEmail: "test@example.test", ready: true, reset: false, observations: [] };

function setup(options: { kind?: "gmail" | "calendar" | "conversation"; ready?: boolean; failCheckpoint?: number; failCollect?: boolean } = {}) {
  const calls: string[] = [];
  const lease = { ...source, kind: options.kind ?? source.kind, calendarId: options.kind === "calendar" ? "primary" : null };
  let checkpoints = 0;
  const repository = {
    claimNext: async () => { calls.push("claim"); return lease; },
    assertSourceCurrent: async () => { calls.push("authorize"); if (++checkpoints === options.failCheckpoint) throw new Error("revoked"); },
    getSnapshot: async () => ({ id: "prior" }),
    persistPage: async (_lease: InitiativeSourceLease, value: InitiativePage, delay?: number) => {
      assert.equal(_lease, lease); assert.equal(value.ready, options.ready ?? true); calls.push(`persist:${delay}`);
    },
    failSource: async (_lease: InitiativeSourceLease, code: string) => { assert.equal(_lease, lease); calls.push(`fail:${code}`); },
  };
  const collectors = {
    google: async (input: Parameters<NonNullable<ConstructorParameters<typeof InitiativeSourceWorker>[2]>["google"]>[0],
      settings: Parameters<NonNullable<ConstructorParameters<typeof InitiativeSourceWorker>[2]>["google"]>[1]) => {
      calls.push("google"); assert.equal(input.owner, "owner"); assert.equal(input.connectionId, "google");
      assert.equal(input.service, lease.kind); assert.equal(input.calendarId, lease.calendarId ?? undefined);
      assert.equal(input.grantEpoch, 3); assert.deepEqual(await input.getSnapshot("item"), { id: "prior" });
      await settings?.checkpoint?.();
      if (options.failCollect) throw new Error("provider contained private content");
      return { ...page, ready: options.ready ?? true };
    },
    conversation: async (input: InitiativeSourceLease, signal: AbortSignal) => {
      calls.push("conversation"); assert.equal(input, lease); signal.throwIfAborted(); return page;
    },
  };
  const worker = new InitiativeSourceWorker(repository, code => calls.push(`report:${code}`), collectors);
  return { worker, repository, calls, collectors, lease };
}

test("source worker preserves account/calendar selection and commits only after reauthorization", async () => {
  for (const kind of ["gmail", "calendar"] as const) {
    const { worker, calls } = setup({ kind }); await worker.runOnce();
    assert.deepEqual(calls, ["claim", "authorize", "google", "authorize", "authorize", "persist:60000"]);
  }
});

test("unfinished source pagination is committed for prompt continuation", async () => {
  const { worker, calls } = setup({ ready: false }); await worker.runOnce(); assert.equal(calls.at(-1), "persist:0");
});

test("conversation discovery never uses the Google collector", async () => {
  const { worker, calls } = setup({ kind: "conversation" }); await worker.runOnce();
  assert.deepEqual(calls, ["claim", "authorize", "conversation", "authorize", "persist:60000"]);
});

test("revocation before collection or commit never advances the cursor", async () => {
  for (const failCheckpoint of [1, 3]) {
    const { worker, calls } = setup({ failCheckpoint }); await worker.runOnce();
    assert.equal(calls.some(call => call.startsWith("persist")), false);
    assert.equal(calls.includes("google"), failCheckpoint !== 1);
    assert.equal(calls.at(-1), "report:initiative_source_failed");
  }
});

test("provider failure releases the lease with no content in diagnostics", async () => {
  const { worker, calls } = setup({ failCollect: true }); await worker.runOnce();
  assert.deepEqual(calls.slice(-2), ["fail:initiative_source_failed", "report:initiative_source_failed"]);
  assert.equal(calls.some(call => call.startsWith("persist")), false);
});

test("empty claim does not poll a provider", async () => {
  const { repository, collectors, calls } = setup();
  const worker = new InitiativeSourceWorker({ ...repository, claimNext: async () => null }, () => {}, collectors);
  assert.equal(await worker.runOnce(), false); assert.deepEqual(calls, []);
});

test("stop aborts a running collection and prevents its cursor commit", async () => {
  const { repository, calls } = setup();
  let started!: () => void;
  const collecting = new Promise<void>(resolve => { started = resolve; });
  const worker = new InitiativeSourceWorker(repository, () => {}, {
    google: async (_input, options) => {
      started(); await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
      return page;
    }, conversation: async () => page,
  });
  const work = worker.runOnce(); await collecting; await worker.stop(); await work;
  assert.equal(calls.some(call => call.startsWith("persist")), false);
  assert.equal(calls.at(-1), "fail:initiative_source_stopped");
});

test("stop while a claim is pending fences the eventual collection", async () => {
  const { repository, calls, collectors, lease } = setup();
  let release!: (value: InitiativeSourceLease) => void;
  const worker = new InitiativeSourceWorker({ ...repository,
    claimNext: () => new Promise(resolve => { release = resolve; }) }, () => {}, collectors);
  const work = worker.runOnce(); await worker.stop(); release(lease); await work;
  assert.deepEqual(calls, ["fail:initiative_source_stopped"]);
});
