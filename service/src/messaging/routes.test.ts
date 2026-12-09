import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ulid } from "ulid";
import type { Viewer } from "../auth/session.js";
import { config } from "../config.js";
import { MessagingError, type MessagingConfig } from "./config.js";
import { registerMessagingRoutes } from "./routes.js";
import { SendblueProvider } from "./sendblue.js";
import { MessagingService } from "./service.js";
import { MessagingWorker } from "./worker.js";

const cfg: MessagingConfig = { apiKey: "private-api-key", apiSecret: "private-api-secret", fromNumber: "+15550000000",
  webhookSecret: "test-signing-secret-".repeat(3), publicBaseUrl: "https://bud.example" };
const alice: Viewer = { userId: "alice", sessionId: "session-alice", email: "alice@example.test", authType: "cookie" };
const origin = config.betterAuthTrustedOrigins[0];
const pairing = { bud_id: "owned-bud", phone_number: "+15551234567" };
const webhook = { message_handle: "provider-handle", is_outbound: false, from_number: pairing.phone_number,
  to_number: cfg.fromNumber, content: "Where is dinner?", date_sent: new Date().toISOString(), service: "iMessage", status: "RECEIVED" };

async function fixture(t: TestContext, viewer: Viewer | null = alice, configured = true) {
  const server = Fastify();
  const manager = new MessagingService(undefined, () => configured ? cfg : null);
  const worker = new MessagingWorker(manager);
  const transport = new SendblueProvider(cfg);
  const connection = { connection_id: ulid(), status: "pending" as const, phone_number: pairing.phone_number,
    bud_id: pairing.bud_id, thread_id: "00000000-0000-4000-8000-000000000001", verified_at: null,
    expires_at: new Date(Date.now() + 600_000).toISOString() };
  const result = { connection, number: cfg.fromNumber, code: "a".repeat(32), expires_at: connection.expires_at, message: `BUD ${"a".repeat(32)}` };
  const inventory = t.mock.method(manager, "inventory", async () => ({ configured, available: configured,
    buds: [{ bud_id: pairing.bud_id, label: "My Bud" }], connection: null, deliveries: [] }));
  const begin = t.mock.method(manager, "begin", async () => result);
  const disconnect = t.mock.method(manager, "disconnect", async () => {});
  const receive = t.mock.method(manager, "receive", async () => ({ admitted: true }));
  const status = t.mock.method(worker, "recordStatus", async () => ({ accepted: true }));
  const parse = t.mock.method(transport, "parseWebhook");
  let viewerCalls = 0;
  await registerMessagingRoutes(server, manager, transport, async (_request, reply) => {
    viewerCalls += 1;
    if (!viewer) reply.code(401).send({ error: "unauthorized" });
    return viewer;
  }, worker);
  t.after(async () => { await server.close(); });
  return { server, manager, inventory, begin, disconnect, receive, status, parse, result, viewerCalls: () => viewerCalls };
}

test("connection routes require a viewer before reading or mutating state and disable caching", async t => {
  const f = await fixture(t, null);
  for (const method of ["GET", "POST", "DELETE"] as const) {
    const response = await f.server.inject({ method, url: method === "POST" ? "/api/imessage/connect" : "/api/imessage/connection",
      headers: { origin }, ...(method === "POST" ? { payload: pairing } : {}) });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["referrer-policy"], "no-referrer");
  }
  assert.equal(f.viewerCalls(), 3);
  assert.equal(f.inventory.mock.callCount(), 0);
  assert.equal(f.begin.mock.callCount(), 0);
  assert.equal(f.disconnect.mock.callCount(), 0);
});

test("cookie mutations require an exact trusted origin while bearer clients do not", async t => {
  const cookie = await fixture(t);
  for (const badOrigin of [undefined, "null", "https://evil.example", `${origin}.evil.example`]) {
    for (const method of ["POST", "DELETE"] as const) {
      const response = await cookie.server.inject({ method,
        url: method === "POST" ? "/api/imessage/connect" : "/api/imessage/connection",
        headers: badOrigin ? { origin: badOrigin } : {}, ...(method === "POST" ? { payload: pairing } : {}) });
      assert.equal(response.statusCode, 403);
      assert.deepEqual(response.json(), { error: "imessage_origin_denied" });
    }
  }
  assert.equal(cookie.begin.mock.callCount(), 0);
  assert.equal(cookie.disconnect.mock.callCount(), 0);
  assert.equal((await cookie.server.inject({ method: "POST", url: "/api/imessage/connect", headers: { origin }, payload: pairing })).statusCode, 200);
  assert.equal((await cookie.server.inject({ method: "DELETE", url: "/api/imessage/connection", headers: { origin } })).statusCode, 204);
  const bearer = await fixture(t, { ...alice, authType: "bearer", sessionId: null });
  assert.equal((await bearer.server.inject({ method: "POST", url: "/api/imessage/connect", payload: pairing })).statusCode, 200);
  assert.equal((await bearer.server.inject({ method: "DELETE", url: "/api/imessage/connection" })).statusCode, 204);
});

test("the server-derived owner is passed to every service call and body ownership overrides are rejected", async t => {
  const bob = { ...alice, userId: "bob" };
  const f = await fixture(t, bob);
  assert.equal((await f.server.inject({ method: "GET", url: "/api/imessage/connection?owner=alice" })).statusCode, 200);
  const connect = await f.server.inject({ method: "POST", url: "/api/imessage/connect", headers: { origin }, payload: pairing });
  assert.equal(connect.statusCode, 200);
  assert.deepEqual(connect.json(), f.result);
  assert.equal(connect.headers["cache-control"], "no-store");
  assert.equal((await f.server.inject({ method: "DELETE", url: "/api/imessage/connection?owner=alice", headers: { origin } })).statusCode, 204);
  assert.deepEqual(f.inventory.mock.calls[0].arguments, ["bob"]);
  assert.deepEqual(f.begin.mock.calls[0].arguments, ["bob", pairing.bud_id, pairing.phone_number]);
  assert.deepEqual(f.disconnect.mock.calls[0].arguments, ["bob"]);
  for (const payload of [{ ...pairing, owner: "alice" }, { ...pairing, thread_id: "foreign" }, {},
    { ...pairing, bud_id: "" }, { ...pairing, phone_number: 123 }]) {
    const response = await f.server.inject({ method: "POST", url: "/api/imessage/connect", headers: { origin }, payload });
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: "imessage_invalid_request" });
  }
  assert.equal(f.begin.mock.callCount(), 1);
  const tooLarge = await f.server.inject({ method: "POST", url: "/api/imessage/connect", headers: { origin }, payload: { ...pairing, padding: "a".repeat(2048) } });
  assert.equal(tooLarge.statusCode, 413);
  assert.equal(f.begin.mock.callCount(), 1);
});

test("route failures use stable status codes without exposing database or provider secrets", async t => {
  const f = await fixture(t);
  for (const [error, expected] of [[new MessagingError("imessage_not_found"), 404],
    [new MessagingError("imessage_invalid_phone"), 400], [new MessagingError("imessage_connection_exists"), 409],
    [new Error(`database connection contains ${cfg.apiSecret}`), 503]] as const) {
    f.begin.mock.mockImplementation(async () => { throw error; });
    const response = await f.server.inject({ method: "POST", url: "/api/imessage/connect", headers: { origin }, payload: pairing });
    assert.equal(response.statusCode, expected);
    assert.ok(!response.body.includes(cfg.apiSecret));
    if (expected === 503) assert.deepEqual(response.json(), { error: "imessage_temporarily_unavailable" });
  }
});

test("Sendblue webhooks authenticate the provider header before parsing or admission", async t => {
  const f = await fixture(t, null);
  for (const headers of [{}, { "sb-signing-secret": "wrong" }, { authorization: `Bearer ${cfg.webhookSecret}` }]) {
    const response = await f.server.inject({ method: "POST", url: "/api/imessage/sendblue/webhook", headers, payload: webhook });
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.json(), { error: "imessage_webhook_denied" });
  }
  assert.equal(f.parse.mock.callCount(), 0);
  assert.equal(f.receive.mock.callCount(), 0);
  const response = await f.server.inject({ method: "POST", url: "/api/imessage/sendblue/webhook",
    headers: { "sb-signing-secret": cfg.webhookSecret }, payload: webhook });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { admitted: true });
  assert.equal(f.receive.mock.calls[0].arguments[0]!.from, pairing.phone_number);
  assert.equal(f.receive.mock.calls[0].arguments[0]!.text, webhook.content);
  assert.equal(f.viewerCalls(), 0, "Provider authentication is independent from browser sessions");
});

test("webhooks reject malformed payloads, ignore wrong lines and route statuses separately", async t => {
  const f = await fixture(t);
  const post = (payload: unknown) => f.server.inject({ method: "POST", url: "/api/imessage/sendblue/webhook",
    headers: { "sb-signing-secret": cfg.webhookSecret }, payload: payload as Record<string, unknown> });
  assert.equal((await post({ message_handle: "missing-sender", content: "missing sender" })).statusCode, 400);
  assert.deepEqual((await post({ ...webhook, to_number: "+15558888888" })).json(), { ignored: true });
  assert.equal(f.receive.mock.callCount(), 0);
  const status = await post({ ...webhook, is_outbound: true, from_number: cfg.fromNumber, to_number: pairing.phone_number, status: "DELIVERED" });
  assert.deepEqual(status.json(), { accepted: true });
  assert.equal(f.status.mock.calls[0].arguments[0]!.status, "DELIVERED");
  assert.equal(f.receive.mock.callCount(), 0);
  f.receive.mock.mockImplementation(async () => { throw new MessagingError("imessage_not_found"); });
  assert.deepEqual((await post(webhook)).json(), { ignored: true });
  f.receive.mock.mockImplementation(async () => { throw new Error(cfg.apiSecret); });
  const failure = await post(webhook);
  assert.equal(failure.statusCode, 503);
  assert.deepEqual(failure.json(), { error: "imessage_temporarily_unavailable" });
});

test("delivery callback capabilities are validated and forwarded to status verification only", async t => {
  const f = await fixture(t, null);
  const id = ulid(), token = "f".repeat(64);
  const status = { ...webhook, is_outbound: true, from_number: cfg.fromNumber, to_number: pairing.phone_number, status: "READ" };
  for (const path of [`bad-id/${token}`, `${id}/short-token`]) {
    assert.equal((await f.server.inject({ method: "POST", url: `/api/imessage/sendblue/status/${path}`, payload: status })).statusCode, 400);
  }
  assert.equal(f.status.mock.callCount(), 0);
  const callback = await f.server.inject({ method: "POST", url: `/api/imessage/sendblue/status/${id}/${token}`, payload: status });
  assert.equal(callback.statusCode, 200);
  assert.deepEqual(f.status.mock.calls[0].arguments[1], { id, token });
  assert.equal(f.viewerCalls(), 0);
  assert.deepEqual((await f.server.inject({ method: "POST", url: `/api/imessage/sendblue/status/${id}/${token}`, payload: webhook })).json(), { ignored: true });
  assert.equal(f.receive.mock.callCount(), 0);
  assert.equal(f.status.mock.callCount(), 1);
});

test("unconfigured service refuses provider callbacks without parsing or admitting messages", async t => {
  const f = await fixture(t, null, false);
  for (const url of ["/api/imessage/sendblue/webhook", `/api/imessage/sendblue/status/${ulid()}/${"f".repeat(64)}`]) {
    const response = await f.server.inject({ method: "POST", url, headers: { "sb-signing-secret": cfg.webhookSecret }, payload: webhook });
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { error: "imessage_unavailable" });
  }
  assert.equal(f.parse.mock.callCount(), 0);
  assert.equal(f.receive.mock.callCount(), 0);
  assert.equal(f.status.mock.callCount(), 0);
});
