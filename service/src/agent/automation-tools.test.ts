import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTOMATION_CANONICAL_TOOLS, EXISTING_CONTACTS_REVIEW_TOOL } from "./automation-tools.js";
import { AUTOMATION_TOOL_NAMES, isAutomationToolName, parseAutomationToolInput } from "../personal-data/automation-tool-contracts.js";
import { AgentModelRunner } from "./model-runner.js";
import { buildToolArgs, toolNameForConversation } from "./contracts.js";
import { resolveAgentToolsForEnvironment } from "./tool-definitions.js";
import { buildAgentEnvironmentSnapshot } from "./environment.js";
import { resolveSystemPrompt } from "./system-prompt.js";

test("automation tools expose bounded management without any agent approval primitive", () => {
  assert.deepEqual([...AUTOMATION_CANONICAL_TOOLS, EXISTING_CONTACTS_REVIEW_TOOL].map(tool => tool.name), AUTOMATION_TOOL_NAMES);
  assert.equal(isAutomationToolName("automations_request_activation"), true);
  for (const name of ["automations_activate", "automations_approve", "constructor", "toString", "__proto__"]) assert.equal(isAutomationToolName(name), false);
  for (const tool of [...AUTOMATION_CANONICAL_TOOLS, EXISTING_CONTACTS_REVIEW_TOOL]) {
    assert.equal(tool.parameters.additionalProperties, false);
    for (const key of ["owner", "created_by_user_id", "invocation_id", "grant_version", "acknowledge_standing_work", "decision"])
      assert.equal(Object.hasOwn(tool.parameters.properties ?? {}, key), false);
  }
});

test("draft defaults remain omitted for server resolution and provider nulls cannot supply authority", () => {
  assert.deepEqual(parseAutomationToolInput("automations_create_draft", { name: "Contacts", instruction: "Read evidence", model: null, reasoning_effort: null, target: null }),
    { name: "Contacts", instruction: "Read evidence" });
  for (const injected of ["owner", "created_by_user_id", "invocation_id", "acknowledge_standing_work", "decision", "grant_version"])
    assert.throws(() => parseAutomationToolInput("automations_create_draft", { name: "Contacts", instruction: "Read evidence", [injected]: null }));
  assert.throws(() => parseAutomationToolInput("automations_create_draft", { name: null, instruction: "Read evidence" }));
  assert.throws(() => parseAutomationToolInput("automations_create_draft", { name: "Contacts", instruction: "Read evidence", target: { mode: "new_thread", thread_id: "foreign" } }));
});

test("management requests preserve exact versions and explicit cancellation scope", () => {
  const review = { automation_id: "rule", expected_version: 4 };
  assert.deepEqual(parseAutomationToolInput("automations_request_activation", review), review);
  for (const extra of [{ definition: {} }, { expected_grant_version: 1 }, { decision: "approve" }, { process_existing: true }])
    assert.throws(() => parseAutomationToolInput("automations_request_activation", { ...review, ...extra }));
  assert.throws(() => parseAutomationToolInput("automations_update_draft", review), "updates require a complete definition");
  assert.throws(() => parseAutomationToolInput("automations_pause", review), "pause cancellation choices must be explicit");
  const pause = { ...review, cancel_pending: true, cancel_active: false };
  assert.deepEqual(parseAutomationToolInput("automations_pause", pause), pause);
  assert.throws(() => parseAutomationToolInput("automations_history", { automation_id: "rule", limit: 101 }));
  assert.deepEqual(parseAutomationToolInput("automations_history", { automation_id: "rule", limit: null, cursor: null }), { automation_id: "rule" });
});

test("model parsing preserves automation arguments and catalog exposure is opt-in", () => {
  const environment = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [{ machineId: "machine", name: "Fixture", os: "test", online: false, isDefault: true }] });
  assert.equal(resolveAgentToolsForEnvironment(environment).some(tool => isAutomationToolName(tool.name)), false);
  const tools = resolveAgentToolsForEnvironment(environment, { automations: true });
  assert.deepEqual(tools.filter(tool => isAutomationToolName(tool.name)).map(tool => tool.name), AUTOMATION_CANONICAL_TOOLS.map(tool => tool.name));
  assert.equal(resolveAgentToolsForEnvironment(environment, { existingContactReviews: true }).some(tool => tool.name === EXISTING_CONTACTS_REVIEW_TOOL.name), false);
  assert.deepEqual(resolveAgentToolsForEnvironment(environment, { automations: true, existingContactReviews: true }).filter(tool => isAutomationToolName(tool.name)).map(tool => tool.name), AUTOMATION_TOOL_NAMES);
  const runner = new AgentModelRunner({} as never, { info() {}, warn() {}, error() {} } as never, false, false);
  for (const [name, input] of [
    ["automations_request_existing_contacts", { automation_id: "rule", expected_version: 2, sources: { source_ids: [] }, search: "", max_contacts: 50, mode: "batched", exclude_previously_delivered: true }],
    ["automations_list", {}], ["automations_get", { automation_id: "rule" }],
    ["automations_create_draft", { name: "Contacts", instruction: "Read evidence" }],
    ["automations_request_activation", { automation_id: "rule", expected_version: 2 }],
    ["automations_pause", { automation_id: "rule", expected_version: 2, cancel_pending: true, cancel_active: false }],
  ] as const) {
    const [directive] = runner.extractToolCalls({ id: "response", content: [], stopReason: "tool_use", toolCalls: [{ id: "call", name, input }] });
    assert.equal(toolNameForConversation(directive.tool), name);
    assert.deepEqual(buildToolArgs(directive), input);
  }
  assert.throws(() => runner.extractToolCalls({ id: "response", content: [], stopReason: "tool_use", toolCalls: [{ id: "call",
    name: "automations_request_activation", input: { automation_id: "rule", expected_version: 0, decision: "approve" } }] }));
});

test("schedule drafts and replacements accept provider nulls for the other trigger's fields", () => {
  const schedule = { local_time: "18:00", weekdays: [1, 2, 3, 4, 5], timezone: "America/Chicago" };
  assert.deepEqual(parseAutomationToolInput("automations_create_draft", { name: "Evening", instruction: "Summarize my day",
    event_type: "schedule", schedule, sources: null, model: null }), { name: "Evening", instruction: "Summarize my day", event_type: "schedule", schedule });
  assert.deepEqual(parseAutomationToolInput("automations_create_draft", { name: "Contacts", instruction: "Read evidence", schedule: null }),
    { name: "Contacts", instruction: "Read evidence" });
  const definition = { event_type: "schedule", name: "Evening", instruction: "Summarize my day", schedule, sources: null, bud_id: "bud",
    model_mode: "inherit", model: null, reasoning_effort: null, origin_thread_id: null, target: { mode: "new_thread" },
    data_access: { scopes: [], history_days: 30 }, latest_start_seconds: 3600, max_invocations_per_day: 2 };
  const parsed = parseAutomationToolInput("automations_update_draft", { automation_id: "rule", expected_version: 1, definition });
  assert.equal(parsed.definition.event_type, "schedule");
  assert.equal(Object.hasOwn(parsed.definition, "sources"), false);
  assert.throws(() => parseAutomationToolInput("automations_update_draft", { automation_id: "rule", expected_version: 1,
    definition: { ...definition, schedule: null } }), "a schedule replacement still requires its schedule");
  const create = AUTOMATION_CANONICAL_TOOLS.find(tool => tool.name === "automations_create_draft")!;
  assert.deepEqual((create.parameters.properties!.event_type as { enum: string[] }).enum, ["contact.added", "schedule", "workout.completed",
    "place.arrived", "place.departed", "visit.ended", "initiative"]);
});

test("workout drafts accept provider nulls for other triggers and expose their own settings", () => {
  const parsed = parseAutomationToolInput("automations_create_draft", { name: "After runs", instruction: "Log the run",
    event_type: "workout.completed", workout_filter: { activity_types: ["running"], min_duration_minutes: 15 },
    max_event_age_seconds: null, schedule: null, sources: null });
  assert.deepEqual(parsed, { name: "After runs", instruction: "Log the run", event_type: "workout.completed",
    workout_filter: { activity_types: ["running"], min_duration_minutes: 15 } });
  const create = AUTOMATION_CANONICAL_TOOLS.find(tool => tool.name === "automations_create_draft")!;
  assert.ok((create.parameters.properties!.event_type as { enum: string[] }).enum.includes("workout.completed"));
  assert.ok(create.parameters.properties!.workout_filter);
});

test("place drafts require place IDs and accept provider nulls for other triggers", () => {
  const parsed = parseAutomationToolInput("automations_create_draft", { name: "Home", instruction: "Say welcome home",
    event_type: "place.arrived", place_trigger: { place_ids: ["home"] }, visit_filter: null, workout_filter: null, schedule: null, sources: null });
  assert.deepEqual(parsed, { name: "Home", instruction: "Say welcome home", event_type: "place.arrived", place_trigger: { place_ids: ["home"] } });
  assert.throws(() => parseAutomationToolInput("automations_create_draft", { name: "Home", instruction: "x", event_type: "place.departed" }));
  const ended = parseAutomationToolInput("automations_create_draft", { name: "Visits", instruction: "Log it", event_type: "visit.ended",
    visit_filter: { place_ids: [], min_duration_minutes: 30 }, place_trigger: null });
  assert.equal(ended.event_type, "visit.ended");
  const create = AUTOMATION_CANONICAL_TOOLS.find(tool => tool.name === "automations_create_draft")!;
  assert.ok(create.parameters.properties!.place_trigger && create.parameters.properties!.visit_filter);
});

test("phone reminder shorthand does not invent destination IDs or enable arbitrary trigger access", () => {
  const common = { name: "Reminder", instruction: "Remind me to stretch", notification: { channel: "imessage", connection_id: null, thread_id: null } };
  const schedule = { event_type: "schedule", schedule: { local_time: "12:00", weekdays: [1], timezone: "UTC" } };
  const parsed = parseAutomationToolInput("automations_create_draft", { ...common, ...schedule, initiative: null });
  assert.deepEqual("notification" in parsed && parsed.notification, { channel: "imessage" });
  assert.throws(() => parseAutomationToolInput("automations_create_draft", { ...common, ...schedule,
    notification: { channel: "imessage", connection_id: "guessed" } }));
  assert.throws(() => parseAutomationToolInput("automations_create_draft", { ...common, event_type: "contact.added" }));
  assert.throws(() => parseAutomationToolInput("automations_create_draft", { ...common, event_type: "initiative" }), "sources require explicit selection");
  const initiative = parseAutomationToolInput("automations_create_draft", { ...common, event_type: "initiative",
    initiative: { google: [], conversation_history: true }, schedule: null });
  assert.equal(initiative.event_type, "initiative");
});

test("ordinary prompt and management catalog route qualified notification style feedback without a review or BUD.md write", async () => {
  const { text: prompt } = await resolveSystemPrompt({ threadId: "chat", budId: "bud" });
  const environment = buildAgentEnvironmentSnapshot({ budId: "bud", machines: [] });
  const tools = resolveAgentToolsForEnvironment(environment, { automations: true, budContent: true, budContentEdit: true });
  assert.ok(tools.some(tool => tool.name === "bud_apply_patch"), "the exception must hold when file editing is available");
  assert.match(prompt, /answer the user's current question/);
  assert.match(prompt, /for these test notifications, keep proactive texts to one sentence.*applies to those notifications, not every message/);
  assert.match(prompt, /after a successful human reply when learning is enabled/);
  assert.match(prompt, /Do not list or edit automations, request review, or write BUD\.md solely for this feedback, including when learning is disabled or unavailable/);
  assert.match(prompt, /Do not claim the preference was saved without confirmation/);
  assert.match(prompt, /Notification style feedback is the exception described under NOTIFICATION FEEDBACK; do not copy it here/);
  for (const tool of tools.filter(tool => isAutomationToolName(tool.name))) {
    assert.match(tool.description, /Notification wording, length or tone feedback alone does not request a rule edit/);
    assert.match(tool.description, /answer the user's current question and honor their qualifications/);
    assert.match(tool.description, /after a successful human reply when learning is enabled/);
    assert.match(tool.description, /Do not list or edit rules, request review, or write BUD\.md solely for this feedback/);
    assert.match(tool.description, /Explicit requests to change a standing rule, schedule, sources, recipient or permissions still require review/);
    assert.match(tool.description, /turning notifications off uses pause with cancel_pending and cancel_active true/);
    assert.doesNotMatch(tool.description, /notification preference changes across Bud chats|More\/less guidance is a draft change requiring review/);
  }
  assert.match(tools.find(tool => tool.name === "automations_request_activation")!.description, /Pauses this turn for an explicit decision/);
});
