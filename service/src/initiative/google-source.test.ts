import assert from "node:assert/strict";
import test from "node:test";
import { GoogleError, GoogleHttpError } from "../google/config.js";
import { prepareGoogleImportanceInput } from "../google/importance-input.js";
import { collectGoogleSourcePage, type GoogleSourceInput, type GoogleSourceOptions, type GoogleSourcePage } from "./google-source.js";

type Json = Record<string, unknown>;
const now = new Date("2030-06-01T12:00:00Z"), email = "alice@example.com";
const baseCursor = { version: 1, connectionId: "google_personal", grantEpoch: 1, establishedAt: "2030-06-01T11:00:00.000Z" };
const gmail = { ...baseCursor, service: "gmail", historyId: "100" };
const calendar = { ...baseCursor, service: "calendar", calendarId: "primary", syncToken: "sync-1",
  windowStart: "2030-05-31T12:00:00.000Z", windowEnd: "2030-07-01T12:00:00.000Z" };
const event = (extra: Json = {}): Json => ({ id: "event1", status: "confirmed", etag: '"v1"', summary: "Launch review",
  created: "2030-06-01T11:30:00Z", updated: "2030-06-01T11:45:00Z",
  start: { dateTime: "2030-06-01T13:00:00Z" }, end: { dateTime: "2030-06-01T14:00:00Z" },
  attendees: [{ email, self: true, responseStatus: "accepted" }], ...extra });
const message = (id: string, extra: Json = {}): Json => ({ id, threadId: "thread1", labelIds: ["INBOX"], internalDate: String(now.getTime()),
  payload: { mimeType: "text/plain", headers: [{ name: "From", value: "sam@example.com" }],
    body: { data: Buffer.from("Please approve the launch budget before today's meeting.").toString("base64url") } }, ...extra });
type Step = { path: string; result?: Json; error?: Error; check?: (query: Json) => void; after?: () => void };
function fixture(service: "gmail" | "calendar", steps: Step[], cursor: Json | null = service === "gmail" ? gmail : calendar) {
  const state = { epoch: 1, email, allowed: true, authCalls: 0, calls: 0, snapshotReads: 0 };
  const snapshots = new Map<string, Json>();
  const input: GoogleSourceInput = { owner: "alice", connectionId: "google_personal", service, grantEpoch: cursor ? 1 : null, cursor,
    ...(service === "calendar" ? { calendarId: "primary" } : {}), getSnapshot: async id => {
      state.snapshotReads++; return snapshots.get(id) ?? null;
    } };
  const connections: NonNullable<GoogleSourceOptions["connections"]> = {
    async readAuthorization(owner, connection, selectedService, expectedEpoch) {
      state.authCalls++;
      assert.equal(owner, input.owner); assert.equal(connection, input.connectionId); assert.equal(selectedService, service);
      if (!state.allowed) throw new GoogleError(`google_${service}_permissions_required`);
      if (expectedEpoch !== undefined && expectedEpoch !== state.epoch) throw new GoogleError("google_connection_changed");
      return { connection_id: connection, email: state.email, grant_epoch: state.epoch };
    },
    async call(owner, connection, request, signal, beforeDispatch, selectedService, authorization) {
      assert.equal(owner, input.owner); assert.equal(connection, input.connectionId); assert.equal(selectedService, service);
      assert.equal(request.method, "GET"); assert.equal(request.body, undefined); assert.deepEqual(authorization, { access: "read" });
      await beforeDispatch("dispatch", { connection_id: connection, email: state.email }); signal.throwIfAborted();
      const step = steps.shift(); assert.ok(step, `Unexpected request ${request.path}`);
      state.calls++; assert.equal(request.path, step.path); step.check?.(request.query ?? {}); step.after?.();
      if (step.error) throw step.error;
      return structuredClone(step.result ?? {});
    },
  };
  const options: GoogleSourceOptions = { connections, now: () => now };
  const collect = () => collectGoogleSourcePage(input, options);
  const persist = (page: GoogleSourcePage) => {
    if (page.reset) snapshots.clear();
    for (const observation of page.observations) snapshots.set(observation.itemId, observation.resource);
    input.cursor = page.cursor; input.grantEpoch = page.grantEpoch;
  };
  return { input, options, state, snapshots, collect, persist, done: () => assert.equal(steps.length, 0) };
}
const profile: Step = { path: "/profile", result: { emailAddress: email, historyId: "500" } };

test("Gmail cold start establishes a profile history baseline without reading or alerting on old mail", async () => {
  const f = fixture("gmail", [profile], null), result = await f.collect();
  assert.equal(result.reset, true); assert.equal(result.ready, true); assert.equal(result.accountEmail, email);
  assert.deepEqual(result.observations, []); assert.equal(result.cursor.service, "gmail");
  if (result.cursor.service === "gmail") assert.equal(result.cursor.historyId, "500");
  assert.equal(f.state.snapshotReads, 0); f.done();
});

test("Gmail batches detail reads and retains the original history cursor until every page is drained", async () => {
  const ids = Array.from({ length: 12 }, (_, index) => `m${String(index + 1).padStart(2, "0")}`);
  const historyPage: Step = { path: "/history", check: query => {
    assert.equal(query.startHistoryId, "100"); assert.equal(query.historyTypes, "messageAdded"); assert.equal(query.maxResults, 25);
  }, result: { historyId: "800", nextPageToken: "page-2", history: [
    { id: "200", messagesAdded: ids.map(id => ({ message: { id } })) },
    { id: "201", messagesAdded: [{ message: { id: "m01" } }] },
  ] } };
  const f = fixture("gmail", [historyPage, ...ids.slice(0, 10).map(id => ({ path: `/messages/${id}`, result: message(id) })),
    historyPage, ...ids.slice(10).map(id => ({ path: `/messages/${id}`, result: message(id) })),
  { path: "/history", check: query => { assert.equal(query.startHistoryId, "100"); assert.equal(query.pageToken, "page-2"); },
    result: { historyId: "900", history: [{ id: "202", messagesAdded: [{ message: { id: "m12" } }] }] } },
  { path: "/messages/m12", result: message("m12") }]);
  const first = await f.collect(); assert.equal(first.observations.length, 10); assert.equal(first.ready, false);
  assert.ok(first.cursor.service === "gmail" && first.cursor.historyId === "100" && first.cursor.pending?.offset === 10);
  assert.ok(Buffer.byteLength(JSON.stringify(first.cursor)) < 1024, "batched message IDs do not bloat durable cursors");
  f.persist(first);
  const second = await f.collect(); assert.equal(second.observations.length, 2); assert.equal(second.ready, false);
  assert.ok(second.cursor.service === "gmail" && second.cursor.historyId === "100" && second.cursor.pageToken === "page-2" && !second.cursor.pending);
  f.persist(second);
  const last = await f.collect(); assert.equal(last.ready, true);
  assert.ok(last.cursor.service === "gmail" && last.cursor.historyId === "900" && !last.cursor.pageToken);
  assert.equal(last.observations[0].revision, second.observations[1].revision, "replayed additions retain durable dedup identity");
  assert.equal(last.observations[0].change, "received"); f.done();
});

test("expired Gmail history silently starts a new generation at the current profile", async () => {
  const f = fixture("gmail", [{ path: "/history", error: new GoogleHttpError(404) }, profile]);
  const result = await f.collect(); assert.equal(result.reset, true); assert.equal(result.ready, true);
  assert.deepEqual(result.observations, []); assert.equal(f.state.snapshotReads, 0); f.done();
});

test("Gmail messages deleted before detail retrieval do not wedge the history page", async () => {
  const f = fixture("gmail", [{ path: "/history", result: { historyId: "300", history: [{ id: "200", messagesAdded: [{ message: { id: "gone" } }] }] } },
    { path: "/messages/gone", error: new GoogleHttpError(404) }]);
  const result = await f.collect(); assert.equal(result.ready, true); assert.deepEqual(result.observations, []);
  assert.ok(result.cursor.service === "gmail" && result.cursor.historyId === "300"); f.done();
});

test("an imported old Gmail message is baseline evidence rather than an old-mail backfill alert", async () => {
  const f = fixture("gmail", [{ path: "/history", result: { historyId: "300", history: [{ id: "200", messagesAdded: [{ message: { id: "old" } }] }] } },
    { path: "/messages/old", result: message("old", { internalDate: String(now.getTime() - 2 * 86_400_000) }) }]);
  assert.equal((await f.collect()).observations[0].baseline, true); f.done();
});

test("a changed grant, mismatched account cursor or invalid stored cursor only establishes a fresh baseline", async () => {
  for (const cursor of [gmail, { ...gmail, connectionId: "google_work" }, { unexpected: "old cursor" }]) {
    const f = fixture("gmail", [profile], cursor);
    if (cursor === gmail) f.state.epoch = 2;
    const result = await f.collect(); assert.equal(result.reset, true); assert.equal(result.grantEpoch, f.state.epoch);
    assert.deepEqual(result.observations, []); f.done();
  }
});

test("profile identity must match the authorized selected account", async () => {
  const f = fixture("gmail", [{ path: "/profile", result: { emailAddress: "other@example.com", historyId: "500" } }], null);
  await assert.rejects(f.collect(), (error: unknown) => error instanceof GoogleError && error.code === "google_source_account_changed");
});

test("two selected Google accounts keep independent history and verified email attribution", async () => {
  const personal = fixture("gmail", [profile], null);
  const work = fixture("gmail", [{ path: "/profile", result: { emailAddress: "alice@work.example", historyId: "900" } }], null);
  work.input.connectionId = "google_work"; work.state.email = "alice@work.example";
  const [a, b] = await Promise.all([personal.collect(), work.collect()]);
  assert.equal(a.accountEmail, email); assert.equal(b.accountEmail, "alice@work.example");
  assert.equal(a.cursor.connectionId, "google_personal"); assert.equal(b.cursor.connectionId, "google_work");
  assert.ok(a.cursor.service === "gmail" && a.cursor.historyId === "500");
  assert.ok(b.cursor.service === "gmail" && b.cursor.historyId === "900");
  personal.done(); work.done();
});

test("revocation or a replacement grant during the final provider read withholds the entire page", async () => {
  for (const revoke of [false, true]) {
    const f = fixture("gmail", [{ ...profile, after: () => { if (revoke) f.state.allowed = false; else f.state.epoch++; } }], null);
    await assert.rejects(f.collect(), GoogleError); assert.equal(f.input.cursor, null);
  }
});

test("rule checkpoints and cancellation stop collection before provider dispatch", async () => {
  const f = fixture("gmail", [], null); f.options.checkpoint = async () => { throw new Error("source stopped"); };
  await assert.rejects(f.collect(), /source stopped/); assert.equal(f.state.calls, 0); assert.equal(f.state.authCalls, 0);
  delete f.options.checkpoint;
  const controller = new AbortController(); controller.abort(); f.options.signal = controller.signal;
  await assert.rejects(f.collect(), { name: "AbortError" }); assert.equal(f.state.authCalls, 0);
});

test("Calendar baseline pages keep a fixed bounded expansion query and annotate all-day timezone", async () => {
  const queries: Json[] = [];
  const f = fixture("calendar", [{ path: "/calendars/primary/events", check: query => queries.push(query),
    result: { timeZone: "Pacific/Honolulu", nextPageToken: "next", items: [event({ start: { date: "2030-06-01" }, end: { date: "2030-06-02" } })] } },
  { path: "/calendars/primary/events", check: query => queries.push(query),
    result: { timeZone: "Pacific/Honolulu", nextSyncToken: "fresh-sync", items: [event({ id: "event2" })] } }], null);
  const first = await f.collect(); assert.equal(first.reset, true); assert.equal(first.ready, false);
  assert.equal(first.observations[0].baseline, true); assert.deepEqual(first.observations[0].resource.start, { date: "2030-06-01", timeZone: "Pacific/Honolulu" });
  assert.equal(f.state.snapshotReads, 0); f.persist(first);
  const second = await f.collect(); assert.equal(second.reset, false); assert.equal(second.ready, true);
  assert.equal(second.observations[0].baseline, true);
  assert.equal(queries[0].singleEvents, true); assert.equal(queries[0].showDeleted, true);
  assert.equal(queries[0].timeMin, "2030-05-31T12:00:00.000Z"); assert.equal(queries[0].timeMax, "2030-07-01T12:00:00.000Z");
  assert.equal(queries[1].timeMin, queries[0].timeMin); assert.equal(queries[1].timeMax, queries[0].timeMax);
  assert.equal(queries[1].pageToken, "next"); assert.equal(queries[1].syncToken, undefined); f.done();
});

test("Calendar incremental pagination uses the original sync token and never forbidden time filters", async () => {
  const queries: Json[] = [];
  const f = fixture("calendar", [{ path: "/calendars/primary/events", check: q => queries.push(q),
    result: { timeZone: "UTC", nextPageToken: "next", items: [event()] } },
  { path: "/calendars/primary/events", check: q => queries.push(q),
    result: { timeZone: "UTC", nextSyncToken: "sync-2", items: [] } }]);
  const first = await f.collect(); assert.equal(first.observations[0].baseline, false); assert.equal(first.observations[0].change, "created");
  assert.equal(first.ready, false); f.persist(first);
  const last = await f.collect(); assert.equal(last.ready, true);
  assert.ok(last.cursor.service === "calendar" && last.cursor.syncToken === "sync-2" && !last.cursor.pageToken);
  for (const query of queries) {
    assert.equal(query.syncToken, "sync-1"); assert.equal(query.timeMin, undefined); assert.equal(query.timeMax, undefined); assert.equal(query.orderBy, undefined);
  }
  assert.equal(queries[1].pageToken, "next"); f.done();
});

test("Calendar tombstones use saved prior snapshots without GET and preserve exact recurring instance identity", async () => {
  const previous = event({ id: "series_20300601T130000Z", recurringEventId: "series", originalStartTime: { dateTime: "2030-06-01T13:00:00Z" } });
  const tombstone = { id: previous.id, status: "cancelled", recurringEventId: "series", originalStartTime: previous.originalStartTime };
  const f = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextSyncToken: "sync-2", items: [tombstone] } }]);
  f.snapshots.set(previous.id as string, previous);
  const result = await f.collect(), item = result.observations[0];
  assert.equal(item.change, "cancelled"); assert.equal(item.baseline, false); assert.deepEqual(item.previous, previous); assert.deepEqual(item.resource, tombstone);
  const prepared = prepareGoogleImportanceInput({ service: "calendar", accountEmail: email, observedAt: now, change: item.change,
    current: item.resource, previous: item.previous ?? undefined });
  assert.equal(prepared.status, "ready"); assert.equal(f.state.calls, 1); f.done();
});

test("Calendar 410 invalidates the generation before another silent baseline", async () => {
  const f = fixture("calendar", [{ path: "/calendars/primary/events", error: new GoogleHttpError(410) },
    { path: "/calendars/primary/events", check: q => { assert.equal(q.syncToken, undefined); assert.equal(q.timeMax, "2030-07-01T12:00:00.000Z"); },
      result: { timeZone: "UTC", nextSyncToken: "fresh", items: [event()] } }]);
  f.snapshots.set("event1", event({ summary: "Old snapshot" }));
  const reset = await f.collect(); assert.equal(reset.reset, true); assert.equal(reset.ready, false); assert.deepEqual(reset.observations, []);
  assert.equal(f.state.snapshotReads, 0); f.persist(reset);
  const baseline = await f.collect(); assert.equal(baseline.observations[0].baseline, true); assert.equal(baseline.observations[0].previous, null); f.done();
});

test("definitive Calendar access loss is distinct from expired sync and transient or configuration failures", async () => {
  for (const status of [403, 404]) {
    const f = fixture("calendar", [{ path: "/calendars/primary/events", error: new GoogleHttpError(status) }]);
    await assert.rejects(f.collect(), (error: unknown) => error instanceof GoogleError && error.code === "initiative_source_access_lost");
    assert.deepEqual(f.input.cursor, calendar); assert.equal(f.state.snapshotReads, 0); f.done();
  }
  for (const error of [new GoogleHttpError(429), new GoogleHttpError(503), new GoogleHttpError(403, "service_disabled")]) {
    const f = fixture("calendar", [{ path: "/calendars/primary/events", error }]);
    await assert.rejects(f.collect(), candidate => candidate === error);
    assert.notEqual(error.code, "initiative_source_access_lost"); f.done();
  }
});

test("Calendar horizon renewal drains deltas and preserves the generation while discovering new IDs silently", async () => {
  const f = fixture("calendar", [{ path: "/calendars/primary/events", check: q => assert.equal(q.syncToken, "sync-1"),
    result: { timeZone: "UTC", nextSyncToken: "drained", items: [] } },
  { path: "/calendars/primary/events", check: q => { assert.equal(q.syncToken, undefined); assert.equal(q.timeMax, "2030-07-01T12:00:00.000Z"); },
    result: { timeZone: "UTC", nextSyncToken: "new", items: [event(), event({ id: "event2", summary: "Changed during maintenance" }), event({ id: "event3" })] } }],
  { ...calendar, windowEnd: "2030-06-07T12:00:00.000Z" });
  f.snapshots.set("event1", event()); f.snapshots.set("event2", event({ id: "event2" }));
  const drained = await f.collect(); assert.equal(drained.reset, false); assert.equal(drained.ready, false);
  assert.ok(drained.cursor.service === "calendar" && drained.cursor.refreshing && !drained.cursor.syncToken);
  assert.equal(drained.cursor.establishedAt, calendar.establishedAt); f.persist(drained);
  const refreshed = await f.collect(); assert.equal(refreshed.reset, false); assert.equal(refreshed.ready, true);
  assert.deepEqual(refreshed.observations.map(item => item.baseline), [true, false, true]);
  assert.deepEqual(refreshed.observations[1].previous, event({ id: "event2" }));
  assert.ok(refreshed.cursor.service === "calendar" && refreshed.cursor.syncToken === "new" && !refreshed.cursor.refreshing);
  f.done();
});

test("events outside the expansion horizon are baseline-only, but moving a known near-term event away remains assessable", async () => {
  const far = event({ start: { dateTime: "2030-09-01T13:00:00Z" }, end: { dateTime: "2030-09-01T14:00:00Z" } });
  for (const known of [false, true]) {
    const f = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextSyncToken: "new", items: [far] } }]);
    if (known) f.snapshots.set("event1", event());
    assert.equal((await f.collect()).observations[0].baseline, !known);
  }
});

test("a preexisting Calendar event without a baseline stays an update requiring missing context", async () => {
  const f = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextSyncToken: "new",
    items: [event({ created: "2029-01-01T12:00:00Z" })] } }]);
  const item = (await f.collect()).observations[0]; assert.equal(item.change, "updated");
  assert.deepEqual(prepareGoogleImportanceInput({ service: "calendar", accountEmail: email, current: item.resource, observedAt: now, change: item.change }),
    { status: "deferred", reason: "calendar_previous_event_required", notify: false });
});

test("bounded snapshots preserve a visible incompleteness marker instead of silently clipping meaningful content", async () => {
  const f = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextSyncToken: "new", items: [event({ description: "x".repeat(40_000) })] } }]);
  const item = (await f.collect()).observations[0]; assert.deepEqual(item.resource, { id: "event1", status: "confirmed", initiative_content_omitted: true });
  assert.equal(Buffer.byteLength(JSON.stringify(item.resource)) < 32_768, true);
  assert.equal(prepareGoogleImportanceInput({ service: "calendar", accountEmail: email, current: item.resource, observedAt: now, change: item.change }).status, "deferred");
});

test("malformed provider pagination, timezone or wrong Gmail identity cannot advance a cursor", async () => {
  for (const response of [
    { timeZone: "UTC", items: [] }, { timeZone: "UTC", nextPageToken: "next", nextSyncToken: "sync", items: [] },
    { timeZone: "Mars/Olympus", nextSyncToken: "sync", items: [] }, { timeZone: "UTC", nextSyncToken: "sync", items: [event({ id: ".." })] },
  ]) {
    const f = fixture("calendar", [{ path: "/calendars/primary/events", result: response }]);
    await assert.rejects(f.collect(), GoogleError); assert.deepEqual(f.input.cursor, calendar);
  }
  const f = fixture("gmail", [{ path: "/history", result: { historyId: "300", history: [{ id: "200", messagesAdded: [{ message: { id: "m1" } }] }] } },
    { path: "/messages/m1", result: message("different") }]);
  await assert.rejects(f.collect(), (error: unknown) => error instanceof GoogleError && error.code === "google_resource_changed");
});

test("Calendar revisions are stable across provider object key ordering for durable replay deduplication", async () => {
  const resource = event(), reversed = Object.fromEntries(Object.entries(resource).reverse());
  const a = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextSyncToken: "new", items: [resource] } }]);
  const b = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextSyncToken: "new", items: [reversed] } }]);
  assert.equal((await a.collect()).observations[0].revision, (await b.collect()).observations[0].revision);
});

test("regressing history IDs or a provider page token that makes no progress cannot replay old evidence indefinitely", async () => {
  for (const response of [
    { historyId: "50", history: [] },
    { historyId: "300", history: [{ id: "90", messagesAdded: [{ message: { id: "old" } }] }] },
    { historyId: "300", nextPageToken: "same", history: [] },
  ]) {
    const f = fixture("gmail", [{ path: "/history", result: response }], { ...gmail, pageToken: "same" });
    await assert.rejects(f.collect(), GoogleError); assert.equal(f.state.calls, 1);
  }
  const f = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextPageToken: "same", items: [] } }],
    { ...calendar, pageToken: "same" });
  await assert.rejects(f.collect(), GoogleError);
});

test("an interrupted Gmail batch advances nothing and replays the same additions safely", async () => {
  const history: Step = { path: "/history", result: { historyId: "300", history: [{ id: "200",
    messagesAdded: [{ message: { id: "m1" } }, { message: { id: "m2" } }] }] } };
  const f = fixture("gmail", [history, { path: "/messages/m1", result: message("m1") },
    { path: "/messages/m2", error: new GoogleHttpError(429) }, history,
    { path: "/messages/m1", result: message("m1") }, { path: "/messages/m2", result: message("m2") }]);
  await assert.rejects(f.collect(), (error: unknown) => error instanceof GoogleHttpError && error.status === 429);
  assert.deepEqual(f.input.cursor, gmail);
  const retried = await f.collect(); assert.equal(retried.ready, true);
  assert.deepEqual(retried.observations.map(item => item.revision), ["received:m1", "received:m2"]); f.done();
});

test("revocation while prior Calendar evidence loads prevents a completed page from escaping", async () => {
  const f = fixture("calendar", [{ path: "/calendars/primary/events", result: { timeZone: "UTC", nextSyncToken: "new", items: [event()] } }]);
  f.input.getSnapshot = async () => { f.state.allowed = false; return event(); };
  await assert.rejects(f.collect(), (error: unknown) => error instanceof GoogleError && error.code === "google_calendar_permissions_required");
  assert.deepEqual(f.input.cursor, calendar);
});

test("large history pages keep compact durable cursors and changed prefixes replay with stable dedup identities", async () => {
  const ids = Array.from({ length: 1000 }, (_, index) => `m${String(index + 1).padStart(4, "0")}${"x".repeat(190)}`);
  const page = (values: string[]): Step => ({ path: "/history", result: { historyId: "300", history: [{ id: "200",
    messagesAdded: values.map(id => ({ message: { id } })) }] } });
  const reads = (values: string[]): Step[] => values.map(id => ({ path: `/messages/${id}`, result: message(id) }));
  const steps: Step[] = [page(ids), ...reads(ids.slice(0, 10))];
  const f = fixture("gmail", steps), first = await f.collect();
  assert.ok(Buffer.byteLength(JSON.stringify(first.cursor)) < 1024);
  assert.equal(first.observations.length, 10); assert.equal(first.ready, false); f.persist(first);
  const changed = ["m0000", ...ids]; steps.push(page(changed), ...reads(changed.slice(0, 10)));
  const replayed = await f.collect(); assert.equal(replayed.reset, false); assert.equal(replayed.ready, false);
  assert.equal(replayed.observations[0].itemId, "m0000");
  assert.equal(replayed.observations[1].revision, first.observations[0].revision);
  assert.ok(replayed.cursor.service === "gmail" && replayed.cursor.historyId === "100" && replayed.cursor.pending?.offset === 10);
  f.done();
});
