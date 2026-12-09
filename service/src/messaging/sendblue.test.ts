import test from "node:test";
import assert from "node:assert/strict";
import { MAX_IMESSAGE_TEXT_LENGTH, SendblueError, SendblueProvider, parseSendblueWebhook, verifySendblueWebhook,
  type SendblueConfig } from "./sendblue.js";

const config: SendblueConfig = { apiKey: "fixture-key", apiSecret: "fixture-api-secret",
  fromNumber: "+15555550100", webhookSecret: "fixture-webhook-secret-32-characters" };
const contact = "+15555550123";
const payload = (extra: Record<string, unknown> = {}) => ({
  message_handle: "99DCC379-DD76-4712-BA65-11EFB33B8CD6", is_outbound: false, from_number: contact,
  to_number: config.fromNumber, number: contact, sendblue_number: config.fromNumber, content: "Dinner location?",
  status: "RECEIVED", service: "iMessage", date_sent: "2026-12-08T10:00:00.000Z", date_updated: "2026-12-08T10:00:01.000Z",
  message_type: "message", group_id: "", participants: [contact, config.fromNumber], media_url: "", ...extra,
});
const parse = (extra: Record<string, unknown> = {}) => parseSendblueWebhook(payload(extra), config.fromNumber);
const accepted = (extra: Record<string, unknown> = {}) => Response.json({ message_handle: "sent-handle",
  status: "QUEUED", from_number: config.fromNumber, to_number: contact, number: contact, service: "iMessage", ...extra });
const failedWith = (outcome: "not_sent" | "unknown", code?: string) => (error: unknown) => {
  assert.ok(error instanceof SendblueError);
  assert.equal(error.outcome, outcome);
  if (code) assert.equal(error.code, code);
  assert.equal(error.message, error.code);
  return true;
};

test("webhook static-secret authentication fails closed and rejects duplicate headers", () => {
  const secret = config.webhookSecret;
  assert.equal(verifySendblueWebhook({ "sb-signing-secret": secret }, secret), true);
  for (const headers of [{}, { "sb-signing-secret": "wrong" }, { "sb-signing-secret": "x".repeat(secret.length) },
    { "sb-signing-secret": [secret, secret] }, { "sb-signing-secret": `${secret}, ${secret}` },
    { "sb-signing-secret": "x".repeat(1025) }, { authorization: `Bearer ${secret}` }]) {
    assert.equal(verifySendblueWebhook(headers, secret), false);
  }
  assert.equal(verifySendblueWebhook({ "sb-signing-secret": "" }, ""), false);
});

test("normalizes real direct-message payload including both participants without trusting extra identity fields", () => {
  assert.deepEqual(parse({ created_by_user_id: "another-user", thread_id: "another-thread", reply_to: { message_handle: "previous-message" } }), {
    kind: "message", messageId: "99DCC379-DD76-4712-BA65-11EFB33B8CD6", from: contact, to: config.fromNumber,
    text: "Dinner location?", sentAt: "2026-12-08T10:00:00.000Z", service: "imessage", hasMedia: false,
    replyToMessageId: "previous-message",
  });
  assert.equal(parse({ service: "SMS" }).kind, "message");
  const rcs = parse({ service: "RCS", content: "  Where?  " });
  assert.ok(rcs.kind === "message"); assert.equal(rcs.service, "rcs"); assert.equal(rcs.text, "  Where?  ");
});

test("wrong line, outgoing loop and unsupported non-phone addresses cannot become user messages", () => {
  for (const override of [{ to_number: "+15555550999" }, { sendblue_number: "+15555550999" },
    { from_number: config.fromNumber, number: config.fromNumber }]) {
    assert.deepEqual(parse(override), { kind: "ignored", reason: "wrong_line" });
  }
  assert.deepEqual(parse({ from_number: "person@example.com" }), { kind: "ignored", reason: "unsupported_address" });
  assert.throws(() => parse({ number: "+15555550999" }), failedWith("not_sent", "invalid_webhook"));
});

test("groups, reactions, typing and attachment-only events cannot start normal text turns", () => {
  assert.deepEqual(parse({ group_id: "group-one" }), { kind: "ignored", reason: "group_message" });
  assert.deepEqual(parse({ participants: [contact, config.fromNumber, "+15555550999"] }), { kind: "ignored", reason: "group_message" });
  assert.deepEqual(parse({ message_type: "reaction" }), { kind: "ignored", reason: "unsupported_event" });
  assert.deepEqual(parseSendblueWebhook({ event_type: "typing_indicator" }, config.fromNumber), { kind: "ignored", reason: "unsupported_event" });
  assert.deepEqual(parse({ content: "", media_url: "https://provider.example/file.jpg" }), { kind: "ignored", reason: "media_only" });
  assert.deepEqual(parse({ content: " \n " }), { kind: "ignored", reason: "empty_message" });
  const caption = parse({ media_url: "https://provider.example/file.jpg" });
  assert.ok(caption.kind === "message"); assert.equal(caption.hasMedia, true);
});

test("malformed webhook bodies, oversized text and invalid provider timestamps fail without exposing content", () => {
  for (const value of [null, "secret private content", [], payload({ is_outbound: "false" }),
    payload({ message_handle: "bad\nhandle" }), payload({ date_sent: "yesterday" }), payload({ date_sent: null }),
    payload({ content: "x".repeat(18997) }), payload({ participants: Array(101).fill(contact) })]) {
    assert.throws(() => parseSendblueWebhook(value, config.fromNumber), failedWith("not_sent", "invalid_webhook"));
  }
});

test("outbound echoes become status updates only and preserve sender/recipient binding", () => {
  const outgoing = { is_outbound: true, from_number: config.fromNumber, to_number: contact, status: "DELIVERED" };
  assert.deepEqual(parse(outgoing), { kind: "status", messageId: "99DCC379-DD76-4712-BA65-11EFB33B8CD6",
    from: config.fromNumber, to: contact, status: "DELIVERED", service: "imessage", updatedAt: "2026-12-08T10:00:01.000Z" });
  for (const status of ["REGISTERED", "PENDING", "QUEUED", "ACCEPTED", "SENT", "DELIVERED", "READ", "ERROR", "DECLINED"]) {
    const result = parse({ ...outgoing, status, service: null });
    assert.ok(result.kind === "status"); assert.equal(result.status, status); assert.equal(result.service, null);
  }
  assert.deepEqual(parse({ ...outgoing, status: "FUTURE" }), { kind: "ignored", reason: "unknown_status" });
  assert.deepEqual(parse({ ...outgoing, from_number: "+15555550999" }), { kind: "ignored", reason: "wrong_line" });
});

test("sends exactly once to the server-selected recipient and stable configured line", async () => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const provider = new SendblueProvider(config, { fetch: async (url, init) => { requests.push({ url: String(url), init }); return accepted(); } });
  assert.equal(provider.fromNumber, config.fromNumber);
  assert.equal(provider.verifyWebhook({ "sb-signing-secret": config.webhookSecret }), true);
  assert.equal(provider.parseWebhook(payload()).kind, "message");
  const result = await provider.sendText({ to: contact, text: "Dinner is at 7.",
    statusCallbackUrl: "https://bud.example/api/messaging/status/delivery-token", idempotencyKey: "delivery_123" });
  assert.deepEqual(result, { messageId: "sent-handle", status: "QUEUED", service: "imessage" });
  assert.equal(requests.length, 1); assert.equal(requests[0].url, "https://api.sendblue.com/api/send-message");
  assert.equal(requests[0].init?.redirect, "error");
  assert.deepEqual(requests[0].init?.headers, { "content-type": "application/json", "sb-api-key-id": config.apiKey,
    "sb-api-secret-key": config.apiSecret, "Idempotency-Key": "delivery_123" });
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), { number: contact, from_number: config.fromNumber,
    content: "Dinner is at 7.", status_callback: "https://bud.example/api/messaging/status/delivery-token" });
});

test("validates all outgoing fields and cancellation before any provider call", async () => {
  let calls = 0;
  const provider = new SendblueProvider(config, { fetch: async () => { calls++; return accepted(); } });
  for (const extra of [{ to: "person@example.com" }, { to: config.fromNumber }, { text: "  " },
    { text: "x".repeat(MAX_IMESSAGE_TEXT_LENGTH + 1) }, { statusCallbackUrl: "http://bud.example/status" },
    { statusCallbackUrl: "https://user:password@bud.example/status" }, { statusCallbackUrl: "https://bud.example/status#secret" },
    { idempotencyKey: "header\ninjection" }]) {
    await assert.rejects(provider.sendText({ to: contact, text: "hello", ...extra }), failedWith("not_sent", "invalid_message"));
  }
  await assert.rejects(provider.sendText({ to: contact, text: "hello", signal: AbortSignal.abort("private reason") }), failedWith("not_sent", "send_cancelled"));
  assert.equal(calls, 0);
});

for (const status of [400, 401, 403, 404, 413, 422, 429]) {
  test(`HTTP ${status} is a definitive rejection; no internal retries or provider error leakage`, async () => {
    let calls = 0;
    const provider = new SendblueProvider(config, { fetch: async () => {
      calls++; return new Response("private provider credentials and body", { status });
    } });
    await assert.rejects(provider.sendText({ to: contact, text: "hello" }), error => {
      failedWith("not_sent", "provider_rejected")(error);
      assert.equal((error as SendblueError).retryable, status === 429);
      return true;
    });
    assert.equal(calls, 1);
  });
}

test("5xx, conflicting idempotency, malformed success and lost send responses stay uncertain without resending", async () => {
  for (const response of [() => new Response("private", { status: 500 }), () => new Response("private", { status: 409 }),
    () => new Response("not JSON"), () => Response.json({ status: "QUEUED" }),
    () => accepted({ from_number: "+15555550999" }), () => accepted({ number: "+15555550999" }),
    () => accepted({ to_number: "+15555550999" }), () => new Response("x".repeat(65537)),
    () => { throw new Error("network failed with private provider details"); }]) {
    let calls = 0;
    const provider = new SendblueProvider(config, { fetch: async () => { calls++; return response(); } });
    await assert.rejects(provider.sendText({ to: contact, text: "hello", idempotencyKey: "same-delivery" }), failedWith("unknown", "send_outcome_unknown"));
    assert.equal(calls, 1);
  }
});

test("timeout after dispatch is unknown; a provider may already have sent the message", async () => {
  let calls = 0;
  const provider = new SendblueProvider(config, { timeoutMs: 5, fetch: async (_url, init) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  } });
  await assert.rejects(provider.sendText({ to: contact, text: "hello" }), failedWith("unknown"));
  assert.equal(calls, 1);
});

test("provider's observed transport and final failure states are reported honestly", async () => {
  for (const [status, transport] of [["SENT", "SMS"], ["DELIVERED", "RCS"], ["ERROR", null], ["DECLINED", null]]) {
    const provider = new SendblueProvider(config, { fetch: async () => accepted({ status, service: transport }) });
    assert.deepEqual(await provider.sendText({ to: contact, text: "hello" }), {
      messageId: "sent-handle", status, service: transport?.toLowerCase() ?? null,
    });
  }
});

test("configured credentials, sender identity and bounded timeout must be present before enabling transport", () => {
  for (const extra of [{ apiKey: "" }, { apiSecret: "" }, { fromNumber: "not-a-phone" }, { webhookSecret: "short" }]) {
    assert.throws(() => new SendblueProvider({ ...config, ...extra }), failedWith("not_sent", "invalid_config"));
  }
  assert.throws(() => new SendblueProvider(config, { timeoutMs: 0 }), failedWith("not_sent", "invalid_config"));
  assert.throws(() => new SendblueProvider(config, { timeoutMs: 20001 }), failedWith("not_sent", "invalid_config"));
});
