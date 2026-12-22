import assert from "node:assert/strict";
import { test } from "node:test";
import { googleCommand, prepare, project } from "./mcp-commands.js";
import { GoogleMcp } from "./mcp.js";
import { agentScopes } from "./mcp-accounts.js";

const cases: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
  ["calendars", {}, "list_calendars", { calendars: [{ id: "c", timeZone: "Pacific/Auckland" }] }],
  ["events", { calendar_id: "c", start: "2026-03-08T00:00:00-08:00", end: "2026-03-09T00:00:00-07:00" },
    "list_events", { events: [{ id: "e", recurringEventId: "series", start: { date: "2026-03-08" } }] }],
  ["event", { calendar_id: "c", event_id: "e" }, "get_event", { id: "e" }],
  ["threads", { query: "in:inbox" }, "search_threads", { threads: [{ id: "t" }] }],
  ["thread", { thread_id: "t" }, "get_thread", { id: "t", messages: [{ id: "m", raw: "secret" }] }],
  ["message", { message_id: "m" }, "get_message", { id: "m", htmlBody: "secret", attachments: [{ filename: "photo", content: "secret" }] }],
  ["drafts", {}, "list_drafts", { drafts: [{ id: "d", plaintextBody: "secret" }] }],
  ["draft", { draft_id: "d" }, "get_draft", { id: "d", plaintextBody: "hello" }],
  ["labels", {}, "list_labels", { labels: [{ labelId: "l", name: "Inbox" }] }],
  ["file", { file_id: "f" }, "get_file_metadata", { id: "f", contentSnippet: "secret" }],
  ["star", { message_id: "m", starred: false }, "update_message_labels", { messageId: "m" }],
  ["create-draft", { to: ["person@example.com"], subject: "subject", body: "body" }, "create_draft", { id: "d" }],
];
for (const [operation, args, name, fixture] of cases) test("pinned Google command " + operation, async () => {
  const command = googleCommand.parse({ operation: "google." + operation, args });
  if (command.operation === "google.accounts" || command.operation === "google.resume") assert.fail();
  const op = prepare(command);
  assert.equal(op.name, name);
  assert.equal(op.write, operation === "star" || operation === "create-draft");
  if (operation === "star") assert.deepEqual(op.args, { messageId: "m", removeLabelIds: ["STARRED"] });
  if (operation === "file") assert.deepEqual(op.args, { fileId: "f", excludeContentSnippets: true });
  assert.equal(googleCommand.safeParse({ operation: command.operation, args: { ...args, endpoint: "https://elsewhere.invalid" } }).success, false);
  const mcp = new GoogleMcp(async (url, init) => {
    assert.equal(url, "https://" + op.service + "mcp.googleapis.com/mcp/v1");
    assert.equal(init?.redirect, "error");
    const { id, method, params } = JSON.parse(String(init?.body));
    assert.equal(method, "tools/call");
    assert.equal(params.name, name);
    assert.deepEqual(params._meta["io.modelcontextprotocol/clientCapabilities"], { elicitation: { form: {} } });
    return new Response("data: " + JSON.stringify({ id, jsonrpc: "2.0", result: {
      resultType: "complete", structuredContent: fixture } }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const result = await mcp.invoke(op, "fixture", AbortSignal.timeout(5000));
  assert.ok("data" in result);
  const projected = project(command, result.data);
  assert.doesNotMatch(JSON.stringify(projected), /secret/);
});

test("unsupported operations and broadened arguments never produce a provider call", () => {
  for (const operation of ["send", "send-draft", "delete-draft", "reply", "trash", "create-event", "delete-event",
    "update-event", "folder", "upload", "free-busy", "update-file", "read-file", "search-files", "create-label", "tools/call"]) {
    assert.equal(googleCommand.safeParse({ operation: "google." + operation, args: {} }).success, false);
  }
  for (const more of [{ htmlBody: "x" }, { attachments: [] }, { includeSignature: true }, { to: ["me@example.com\nbcc:b@example.com"] }]) {
    assert.equal(googleCommand.safeParse({ operation: "google.create-draft", args: { ...cases.at(-1)![1], ...more } }).success, false);
  }
  assert.deepEqual(agentScopes("drive", false), ["https://www.googleapis.com/auth/drive.file"]);
  assert.throws(() => agentScopes("calendar", true));
});

test("provider changes, mismatched IDs, unsupported challenges and excess bytes fail closed without retries", async () => {
  const op = prepare({ operation: "google.labels", args: {} });
  let calls = 0;
  for (const reply of [
    () => Response.json({ id: "wrong", result: { resultType: "complete", structuredContent: {} } }),
    (id: string) => Response.json({ id, jsonrpc: "2.0", error: { code: -32021 } }),
    (id: string) => Response.json({ id, jsonrpc: "2.0", result: { resultType: "input_required", inputRequests: { payment: {} } } }),
    (id: string) => Response.json({ id, jsonrpc: "2.0", result: { resultType: "complete", structuredContent: { text: "a".repeat(1048576) } } }),
  ]) {
    const client = new GoogleMcp(async (_url, init) => { calls++; return reply(JSON.parse(String(init?.body)).id); });
    await assert.rejects(client.invoke(op, "fixture", AbortSignal.timeout(2000)));
  }
  assert.equal(calls, 4);
});

test("bound large records, keep recent thread messages and surface omissions", () => {
  const command = { operation: "google.thread", args: { thread_id: "t" } } as const;
  const result = project(command, { id: "t", messages: Array.from({ length: 12 }, (_, i) => ({ id: "m" + i })) });
  assert.equal(result.truncated, true);
  assert.match(JSON.stringify(result), /"m11"/);
  assert.doesNotMatch(JSON.stringify(result), /"m0"/);
  const large = project(command, { id: "t", messages: [{ id: "m", plaintextBody: "🙂".repeat(30000) }] });
  assert.ok(large.truncated && Buffer.byteLength(JSON.stringify(large)) < 32000);
  assert.throws(() => project(command, { id: "other" }));
});
