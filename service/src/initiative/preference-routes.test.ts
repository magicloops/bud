import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Fastify from "fastify";
import type { Viewer } from "../auth/session.js";
import { config } from "../config.js";
import { PreferenceError } from "./preferences.js";
import { registerNotificationPreferenceRoutes } from "./preference-routes.js";
const origin = config.betterAuthTrustedOrigins[0];
const owner: Viewer = { userId: "owner", sessionId: "session", email: "owner@example.test", authType: "cookie" };
const saved = { version: 0, learning_enabled: true, entries: [], limit: 20 as const };
async function fixture(t: TestContext, actor: Viewer | null = owner) {
  const server = Fastify(), reads: string[] = [], writes: string[] = [];
  let failure: Error | null = null;
  await registerNotificationPreferenceRoutes(server, {
    inventory: async id => { reads.push(id); return saved; },
    mutate: async id => { writes.push(id); if (failure) throw failure; return saved; },
  }, async (_request, reply) => { if (!actor) reply.code(401).send({ error: "unauthorized" }); return actor; });
  t.after(() => server.close());
  return { server, reads, writes, fail: (error: Error) => { failure = error; } };
}
const body = { expected_version: 0, action: "reset" };
test("preference routes authenticate first, ignore query owner and deny cookie writes without exact Origin", async t => {
  const anonymous = await fixture(t, null);
  assert.equal((await anonymous.server.inject({ method: "GET", url: "/api/initiative/preferences" })).statusCode, 401);
  assert.equal((await anonymous.server.inject({ method: "PATCH", url: "/api/initiative/preferences", payload: body })).statusCode, 401);
  assert.deepEqual(anonymous.reads, []); assert.deepEqual(anonymous.writes, []);
  const f = await fixture(t);
  const read = await f.server.inject({ method: "GET", url: "/api/initiative/preferences?owner=foreign" });
  assert.equal(read.headers["cache-control"], "no-store"); assert.deepEqual(f.reads, ["owner"]);
  for (const badOrigin of [undefined, "null", "https://evil.example", `${origin}.evil.example`]) {
    assert.equal((await f.server.inject({ method: "PATCH", url: "/api/initiative/preferences", payload: body,
      headers: badOrigin ? { origin: badOrigin } : {} })).statusCode, 403);
  }
  assert.deepEqual(f.writes, []);
  assert.equal((await f.server.inject({ method: "PATCH", url: "/api/initiative/preferences?owner=foreign", payload: body, headers: { origin } })).statusCode, 200);
  assert.deepEqual(f.writes, ["owner"]);
  const bearer = await fixture(t, { ...owner, authType: "bearer", sessionId: null });
  assert.equal((await bearer.server.inject({ method: "PATCH", url: "/api/initiative/preferences", payload: body })).statusCode, 200);
});
test("strict mutation bounds and sanitized errors preserve not-found/conflict semantics", async t => {
  const f = await fixture(t), patch = (payload: object) => f.server.inject({ method: "PATCH", url: "/api/initiative/preferences", headers: { origin }, payload });
  for (const payload of [{ ...body, owner: "foreign" }, { ...body, expected_version: -1 },
    { expected_version: 0, action: "edit", entry_id: "entry", text: "x".repeat(301) },
    { expected_version: 0, action: "set_learning", learning_enabled: "true" }]) assert.equal((await patch(payload)).statusCode, 400);
  assert.deepEqual(f.writes, []);
  for (const [error, status] of [[new PreferenceError("preference_not_found"), 404], [new PreferenceError("preferences_changed"), 409],
    [new Error("private-db-details"), 503]] as const) {
    f.fail(error); const response = await patch(body); assert.equal(response.statusCode, status); assert.ok(!response.body.includes("private-db-details"));
  }
});
