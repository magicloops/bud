import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { config } from "../config.js";
import type { Viewer } from "../auth/session.js";
import { GoogleError } from "./config.js";
import type { GoogleConnections } from "./connections.js";
import type { GoogleImportanceInput, GoogleImportanceResult } from "./importance-classifier.js";
import { GoogleImportanceEvaluator } from "./importance.js";
import { registerGoogleRoutes } from "./routes.js";

const now = new Date("2026-11-20T12:00:00Z");
const signal = () => new AbortController().signal;
const mailRequest = { service: "gmail", connection_id: "personal", message_id: "message1" };
const eventRequest = { service: "calendar", connection_id: "personal", calendar_id: "primary", event_id: "event1" };
const verdict: GoogleImportanceResult = { status: "classified", importance: "high", directly_relevant: true,
  attention: "action_required", notify: true, summary: "The submission needs your signature today.", reason: "A concrete deadline requires action." };
function message(email = "personal@example.com"): Record<string, unknown> {
  const body = "Please sign the project submission by 5 PM today so we can submit it on time.";
  return { id: "message1", threadId: "thread1", internalDate: String(now.getTime() - 60_000), labelIds: ["INBOX", "UNREAD"],
    payload: { mimeType: "text/plain", headers: [{ name: "From", value: "person@example.com" },
      { name: "To", value: email }, { name: "Subject", value: "Signature needed today" }],
      body: { data: Buffer.from(body).toString("base64url"), size: Buffer.byteLength(body) } } };
}
function event(): Record<string, unknown> {
  return { id: "event1", status: "confirmed", summary: "Project review", updated: now.toISOString(),
    start: { dateTime: "2026-11-20T14:00:00Z" }, end: { dateTime: "2026-11-20T14:30:00Z" },
    organizer: { email: "person@example.com" }, attendees: [{ email: "personal@example.com", responseStatus: "accepted" }] };
}
function gate() {
  let open!: () => void, enter!: () => void;
  return { held: new Promise<void>(resolve => { open = resolve; }), entered: new Promise<void>(resolve => { enter = resolve; }),
    open: () => open(), enter: () => enter() };
}
function harness() {
  const accounts = new Map([
    ["personal", { owner: "alice", email: "personal@example.com", epoch: 1, read: true }],
    ["work", { owner: "alice", email: "work@example.com", epoch: 4, read: true }],
    ["other", { owner: "bob", email: "other@example.com", epoch: 2, read: true }],
  ]);
  const reads: { owner: string; id: string; path: string; service: string | undefined }[] = [];
  const classifications: GoogleImportanceInput[] = [];
  const checks: { owner: string; id: string; epoch?: number }[] = [];
  let afterRead = async () => {}, classify = async (_input: GoogleImportanceInput): Promise<GoogleImportanceResult> => verdict;
  let source: Record<string, unknown> | undefined;
  const manager: Pick<GoogleConnections, "readAuthorization" | "call"> = {
    async readAuthorization(owner, id, service, epoch) {
      checks.push({ owner, id, epoch });
      const account = accounts.get(id);
      if (!account || account.owner !== owner) throw new GoogleError("google_not_found");
      if (!account.read) throw new GoogleError(`google_${service}_permissions_required`);
      if (epoch !== undefined && account.epoch !== epoch) throw new GoogleError("google_connection_changed", true);
      return { connection_id: id, email: account.email, grant_epoch: account.epoch };
    },
    async call(owner, id, request, callerSignal, checkpoint, service, authorization) {
      assert.equal(request.method, "GET"); assert.deepEqual(authorization, { access: "read" });
      assert.equal(request.body, undefined); callerSignal.throwIfAborted();
      await checkpoint("dispatch", { connection_id: id, email: accounts.get(id)!.email });
      reads.push({ owner, id, path: request.path, service });
      await afterRead();
      return source ?? (service === "gmail" ? message(accounts.get(id)!.email) : event());
    },
  };
  const evaluator = new GoogleImportanceEvaluator(manager, async (input, options) => {
    assert.equal(options?.signal?.aborted, false);
    classifications.push(input); return classify(input);
  }, () => now);
  return { accounts, reads, classifications, checks, evaluator, manager,
    afterRead(fn: typeof afterRead) { afterRead = fn; }, classify(fn: typeof classify) { classify = fn; },
    source(value: Record<string, unknown>) { source = value; } };
}

test("importance preview uses only the selected owned Google account and read requests", async () => {
  const h = harness();
  for (const [owner, id] of [["alice", "personal"], ["alice", "work"], ["bob", "other"]]) {
    const result = await h.evaluator.evaluate(owner, { ...mailRequest, connection_id: id }, signal());
    assert.equal(result.preview, true); assert.equal(result.notify, true); assert.equal(result.threshold, "high");
    assert.deepEqual(result.account, { connection_id: id, email: h.accounts.get(id)!.email });
    assert.equal(h.classifications.at(-1)!.account_email, result.account.email);
    assert.equal(h.classifications.at(-1)!.observed_at, now.toISOString());
    assert.equal(h.classifications.at(-1)!.change, "received");
  }
  assert.deepEqual(h.reads.map(read => [read.owner, read.id, read.path]), [
    ["alice", "personal", "/messages/message1"], ["alice", "work", "/messages/message1"], ["bob", "other", "/messages/message1"],
  ]);
  assert.ok(h.checks.filter(check => check.epoch !== undefined).every(check => check.epoch === h.accounts.get(check.id)!.epoch));
});

test("foreign account and a revoked read grant fail before provider or model work", async () => {
  const h = harness();
  await assert.rejects(h.evaluator.evaluate("bob", mailRequest, signal()), /google_not_found/);
  h.accounts.get("personal")!.read = false;
  await assert.rejects(h.evaluator.evaluate("alice", mailRequest, signal()), /google_gmail_permissions_required/);
  assert.equal(h.reads.length, 0); assert.equal(h.classifications.length, 0);
  h.accounts.get("personal")!.read = true;
  assert.equal((await h.evaluator.evaluate("alice", mailRequest, signal())).status, "classified");
});

test("revocation after Google returns prevents classification and frees the owner's budget", async () => {
  const h = harness();
  h.afterRead(async () => { h.accounts.get("personal")!.read = false; });
  await assert.rejects(h.evaluator.evaluate("alice", mailRequest, signal()), /google_gmail_permissions_required/);
  assert.equal(h.reads.length, 1); assert.equal(h.classifications.length, 0);
  h.accounts.get("personal")!.read = true; h.afterRead(async () => {});
  assert.equal((await h.evaluator.evaluate("alice", mailRequest, signal())).status, "classified");
});

for (const change of ["revoke", "regrant", "remove"] as const) {
  test(`importance decision is withheld when the account changes during classification: ${change}`, async () => {
    const h = harness(), pause = gate();
    h.classify(async () => { pause.enter(); await pause.held; return verdict; });
    const pending = h.evaluator.evaluate("alice", mailRequest, signal());
    await pause.entered;
    if (change === "remove") h.accounts.delete("personal");
    else if (change === "regrant") h.accounts.get("personal")!.epoch++;
    else h.accounts.get("personal")!.read = false;
    pause.open();
    await assert.rejects(pending, /google_(?:not_found|connection_changed|gmail_permissions_required)/);
    assert.equal(h.classifications.length, 1);
  });
}

test("classification concurrency is bounded per owner and releases admission after an error", async () => {
  const h = harness(), pause = gate();
  h.classify(async input => { if (input.account_email === "personal@example.com") { pause.enter(); await pause.held; } return verdict; });
  const pending = h.evaluator.evaluate("alice", mailRequest, signal());
  await pause.entered;
  await assert.rejects(h.evaluator.evaluate("alice", { ...mailRequest, connection_id: "work" }, signal()), /google_busy/);
  assert.equal((await h.evaluator.evaluate("bob", { ...mailRequest, connection_id: "other" }, signal())).status, "classified");
  pause.open(); await pending;
  h.classify(async () => { throw new Error("fixture provider failure"); });
  await assert.rejects(h.evaluator.evaluate("alice", mailRequest, signal()), /fixture provider failure/);
  h.classify(async () => verdict);
  assert.equal((await h.evaluator.evaluate("alice", mailRequest, signal())).status, "classified");
});

test("deferred classification is not a notify decision and no provider details are synthesized", async () => {
  const h = harness();
  h.classify(async () => ({ status: "deferred", reason: "provider_failed", notify: false }));
  const result = await h.evaluator.evaluate("alice", mailRequest, signal());
  assert.equal(result.notify, false); assert.equal(result.status, "deferred");
  assert.equal("summary" in result, false);
});

test("cancellation suppresses late decisions and releases the owner's next preview", async () => {
  const h = harness(), controller = new AbortController(), pause = gate();
  controller.abort(new Error("fixture cancelled"));
  await assert.rejects(h.evaluator.evaluate("alice", mailRequest, controller.signal), /fixture cancelled/);
  assert.equal(h.reads.length, 0);
  const active = new AbortController();
  h.classify(async () => { pause.enter(); await pause.held; return verdict; });
  const pending = h.evaluator.evaluate("alice", mailRequest, active.signal);
  await pause.entered; active.abort(new Error("fixture cancelled")); pause.open();
  await assert.rejects(pending, /fixture cancelled/);
  h.classify(async () => verdict);
  assert.equal((await h.evaluator.evaluate("alice", mailRequest, signal())).status, "classified");
});

test("wrong provider item identity is rejected before classification", async () => {
  const h = harness(); h.source({ ...message(), id: "different" });
  await assert.rejects(h.evaluator.evaluate("alice", mailRequest, signal()), /google_resource_changed/);
  assert.equal(h.classifications.length, 0);
});

test("Calendar previews read the requested calendar and require an internal baseline for changes", async () => {
  const h = harness();
  assert.equal((await h.evaluator.evaluate("alice", eventRequest, signal())).status, "classified");
  assert.equal(h.reads[0].path, "/calendars/primary/events/event1");
  assert.equal(h.classifications[0].service, "calendar");
  assert.equal((await h.evaluator.evaluate("alice", { ...eventRequest, change: "updated" }, signal())).status, "deferred");
  assert.equal(h.classifications.length, 1);
  const previous = event(); previous.start = { dateTime: "2026-11-20T15:00:00Z" }; previous.end = { dateTime: "2026-11-20T15:30:00Z" };
  assert.equal((await h.evaluator.evaluate("alice", { ...eventRequest, change: "updated" }, signal(), previous)).status, "classified");
  assert.equal(h.classifications.at(-1)!.previous?.id, "event1");
});

test("Google importance HTTP preview protects viewer, Origin, account and strict source-only body", async t => {
  const h = harness(), server = Fastify();
  const trustedOrigin = config.betterAuthTrustedOrigins[0]; assert.ok(trustedOrigin);
  await registerGoogleRoutes(server, h.manager as GoogleConnections, async (request, reply) => {
    const owner = request.headers["x-test-owner"];
    if (typeof owner !== "string") { reply.code(401).send({ error: "unauthorized" }); return null; }
    return { userId: owner, sessionId: "fixture-session", email: `${owner}@example.com`, authType: "cookie" } satisfies Viewer;
  }, () => true, async () => null, h.evaluator);
  t.after(() => server.close());
  const inject = (body: unknown = mailRequest, owner: string | null = "alice", origin: string | null = trustedOrigin) =>
    server.inject({ method: "POST", url: "/api/google/importance/preview", headers: {
      ...(owner ? { "x-test-owner": owner } : {}), ...(origin ? { origin } : {}),
    }, payload: body as object });
  assert.equal((await inject(mailRequest, null)).statusCode, 401);
  assert.equal((await inject(mailRequest, "alice", "https://hostile.example")).statusCode, 403);
  assert.equal((await inject(mailRequest, "alice", null)).statusCode, 403);
  assert.equal((await inject(mailRequest, "bob")).statusCode, 404);
  for (const extra of [{ owner: "bob" }, { account_email: "other@example.com" }, { content: "Injected text" },
    { previous: event() }, { model: "external" }, { recipient: "+15555550123" }, { notify: true },
    { attention: "action_required" }, { threshold: "low" }]) {
    const response = await inject({ ...mailRequest, ...extra });
    assert.equal(response.statusCode, 400); assert.deepEqual(response.json(), { error: "google_invalid_request" });
  }
  assert.equal((await inject({ ...eventRequest, calendar_id: ".." })).statusCode, 400);
  assert.equal((await inject({ ...mailRequest, message_id: "../profile" })).statusCode, 400);
  assert.equal((await inject({ ...mailRequest, connection_id: "a".repeat(3000) })).statusCode, 413);
  assert.equal(h.reads.length, 0); assert.equal(h.classifications.length, 0);
  const response = await inject();
  assert.equal(response.statusCode, 200); assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.json().preview, true); assert.equal(response.json().threshold, "high");
  assert.equal(response.json().attention, "action_required");
  assert.deepEqual(response.json().account, { connection_id: "personal", email: "personal@example.com" });
  assert.equal((await inject({ ...mailRequest, threshold: "urgent" })).json().threshold, "urgent");
});
