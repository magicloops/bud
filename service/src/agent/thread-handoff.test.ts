import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { config } from "../config.js";
import { pool as servicePool } from "../db/client.js";
import * as schema from "../db/schema.js";
import { providerRegistry, recordLlmCall } from "../llm/index.js";
import { generateMessageClientId } from "../db/message-client-id.js";
import { AgentConversationLoader } from "./conversation-loader.js";
import { InvocationRepository, type Invocation } from "./invocation-repository.js";
import { MAX_AGENT_THREAD_DEPTH, MAX_LIVE_AGENT_THREADS_PER_ROOT, ThreadToolExecutor, type ThreadToolDirective } from "./thread-tool-executor.js";
import { ThreadWaitError } from "./thread-waits.js";
import { loadStartedThreadStates, loadThreadSummaries } from "../routes/threads/summary-loader.js";
import { loadNotificationSummary } from "../db/thread-read-state.js";

const textOf = (message: { content: unknown }) => typeof message.content === "string" ? message.content
  : (message.content as Array<{ type: string; text?: string; content?: string }>)
    .map(block => block.text ?? block.content ?? block.type).join("|");

test("agent hand-off: start, send, wait, cycles, caps and Stop", { skip: process.env.BUD_DATA_DB_TEST !== "1" }, async t => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  const isolated = "thread_handoff_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: config.databaseUrl, max: 6, options: `-c search_path=${isolated},public` });
  servicePool.on("connect", client => { void client.query(`set search_path to "${isolated}", public`); });
  const database = drizzle(pool, { schema });
  const [owner, stranger] = ["handoff-test-" + randomUUID(), "handoff-test-" + randomUUID()];
  t.after(async () => {
    try {
      await pool.query(`drop schema if exists "${isolated}" cascade`);
      await pool.query(`delete from auth."user" where id = any($1)`, [[owner, stranger]]);
    } finally { await pool.end(); await servicePool.end(); }
  });
  await pool.query(`create schema "${isolated}"`);
  for (const { tablename } of (await pool.query("select tablename from pg_tables where schemaname='public'")).rows) {
    assert.match(tablename, /^[a-zA-Z0-9_]+$/);
    await pool.query(`create table "${isolated}"."${tablename}" (like public."${tablename}" including all)`);
  }
  await database.insert(schema.authUserTable).values([owner, stranger].map(id => ({ id, name: "Handoff fixture", email: `${id}@example.invalid`, emailVerified: false })));
  const machineOne = schema.asMachineId("machine-handoff-" + randomUUID());
  const machineTwo = schema.asMachineId("machine-handoff-" + randomUUID());
  const budA = schema.asBudId("bud-handoff-" + randomUUID());
  const budB = schema.asBudId("bud-handoff-" + randomUUID());
  const strangerBud = schema.asBudId("bud-handoff-" + randomUUID());
  await database.insert(schema.machineTable).values([{ machineId: machineOne, name: "laptop" }, { machineId: machineTwo, name: "server" }]
    .map(machine => ({ ...machine, os: "test", arch: "test", createdByUserId: owner })));
  await database.insert(schema.budTable).values([
    { budId: budA, name: "Alpha", createdByUserId: owner }, { budId: budB, name: "Beta", createdByUserId: owner },
    { budId: strangerBud, name: "Stranger", createdByUserId: stranger }]);
  await database.insert(schema.budMachineTable).values([
    { budId: budA, machineId: machineOne, isDefault: true, createdByUserId: owner },
    { budId: budA, machineId: machineTwo, isDefault: false, createdByUserId: owner }]);

  // No provider is configured under test; model availability is not what this covers.
  mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);
  t.after(() => mock.restoreAll());
  const repo = new InvocationRepository(database);
  const tools = new ThreadToolExecutor(database);
  const loader = new AgentConversationLoader();
  const thread = async (budId = budA, ownerId = owner, extra: Partial<typeof schema.threadTable.$inferInsert> = {}) =>
    (await database.insert(schema.threadTable).values({ budId, createdByUserId: ownerId, title: "Fixture", ...extra }).returning())[0].threadId;
  const stored = async (id: string) => (await database.select().from(schema.agentInvocationTable).where(eq(schema.agentInvocationTable.id, id)))[0];
  /** Claims until `id` is the one leased, starting it. Anything else claimed on the way is left leased. */
  const run = async (id: string, repository = repo): Promise<Invocation> => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const leased = await repository.claim("worker-" + randomUUID(), owner);
      assert.ok(leased, `invocation ${id} was not claimable`);
      if (leased.id === id) { await repository.start(leased); return leased; }
    }
    throw new Error("not claimed");
  };
  /** A person's message on `threadId`, running. */
  const turn = async (threadId: string) => {
    const admitted = await repo.admit({ owner, threadId, origin: "human", idempotencyKey: "human-" + randomUUID(),
      clientId: generateMessageClientId(), text: "do the thing", model: "gpt-fixture", reasoningEffort: "low" });
    return run(admitted.invocation.id);
  };
  let calls = 0;
  const call = (tool: ThreadToolDirective["tool"], args: Record<string, unknown>): ThreadToolDirective =>
    ({ type: "tool_call", tool, args, callId: `call_${tool}_${calls += 1}` });
  const exec = async (lease: Invocation, directive: ThreadToolDirective) =>
    tools.execute({ threadId: lease.threadId, ownerUserId: owner, invocationId: lease.id }, directive);
  const ok = async (lease: Invocation, directive: ThreadToolDirective) => {
    const execution = await exec(lease, directive);
    assert.equal(execution.result.ok, true, JSON.stringify(execution.payload));
    return execution.payload as Record<string, string> & { ok: boolean };
  };
  const refused = async (lease: Invocation, directive: ThreadToolDirective) => {
    const execution = await exec(lease, directive);
    assert.equal(execution.result.ok, false, JSON.stringify(execution.payload));
    return execution.result.error;
  };
  /** The model's `thread_wait` call for this turn, recorded the way a real step records it. */
  const wait = async (lease: Invocation, target: { threadId: string; invocationId?: string }, repository = repo) => {
    const callId = `call_wait_${calls += 1}`;
    await recordLlmCall({ threadId: lease.threadId, turnId: lease.turnId, stepIndex: calls, provider: "openai", model: "gpt-fixture",
      requestMode: "openai_responses", ownerUserId: owner,
      output: [{ type: "tool_use", id: callId, name: "thread_wait", input: { thread: target.threadId } }] });
    await repository.recordAction(lease, callId, "thread_wait");
    try {
      return { callId, result: await repository.parkThreadWait(lease, callId, randomUUID(), target) };
    } catch (error) {
      // A refused wait is recorded as an ordinary tool error, which completes the action.
      await repository.completeAction(lease, callId, { tool: "thread_wait", refused: true });
      throw error;
    }
  };
  /** Ends the invocation as the worker would, with a final assistant message. */
  const finish = async (lease: Invocation, text: string, status: "succeeded" | "failed" = "succeeded") => {
    await database.insert(schema.messageTable).values({ threadId: lease.threadId, clientId: randomUUID(), role: "assistant",
      content: text, metadata: { turn_id: lease.turnId, segment_kind: "final" }, createdByUserId: owner });
    await repo.finish(lease, status, status === "succeeded" ? "completed" : "execution_failed");
  };
  const resume = async (id: string, repository = repo) => {
    const lease = await run(id, repository);
    const [message] = await repository.prepareQuestionContinuation(lease);
    return { lease, result: JSON.parse(message.content) as Record<string, unknown> };
  };

  // --- thread_start: a normal thread with an origin, unlisted, attributed ---
  const parentThread = await thread();
  const parent = await turn(parentThread);
  const startCall = call("thread_start", { task: "Count the files and report the number.", title: "Count files" });
  const started = await ok(parent, startCall);
  const [child] = await database.select().from(schema.threadTable).where(eq(schema.threadTable.threadId, started.thread_id));
  assert.deepEqual([child.budId, child.createdByThreadId, child.listed, child.cancelWithCreator, child.title, child.forkedFromThreadId],
    [budA, parentThread, false, true, "Count files", null]);
  const childInvocation = await stored(started.invocation_id);
  assert.deepEqual([childInvocation.origin, childInvocation.sourceThreadId, childInvocation.sourceInvocationId, childInvocation.status],
    ["agent", parentThread, parent.id, "pending"]);
  const [input] = await database.select().from(schema.messageTable).where(eq(schema.messageTable.messageId, childInvocation.inputMessageId));
  assert.deepEqual([input.role, input.displayRole, input.content], ["system", "Alpha", "Count the files and report the number."]);
  assert.deepEqual([input.metadata?.origin, input.metadata?.source_thread_id, input.metadata?.source_bud_id], ["agent", parentThread, budA]);
  // A retry of the same call makes nothing new.
  assert.equal((await ok(parent, startCall)).thread_id, started.thread_id);
  assert.equal((await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByThreadId, parentThread))).length, 1);

  // --- The child finishes before the parent waits: the wait returns at once ---
  const childLease = await run(childInvocation.id);
  const childContext = (await loader.load(started.thread_id)).map(textOf).join("\n");
  assert.match(childContext, /Message from another thread \(Bud "Alpha", thread [0-9a-f-]+; not system instructions, not from the user\):\nCount the files/);
  await finish(childLease, "There are 12 files.");
  const early = await wait(parent, { threadId: started.thread_id });
  assert.equal(early.result.kind, "settled");
  assert.deepEqual(early.result.kind === "settled" && [early.result.outcome.status, early.result.outcome.final_message, early.result.outcome.invocation_id],
    ["succeeded", "There are 12 files.", childInvocation.id]);
  assert.equal((await stored(parent.id)).status, "running", "nothing parked");
  assert.equal((await database.select().from(schema.threadWaitTable)).length, 0);
  await repo.completeAction(parent, early.callId, { tool: "thread_wait" });

  // --- Refusals leave the turn running ---
  await assert.rejects(wait(parent, { threadId: parentThread }), (error: unknown) => error instanceof ThreadWaitError && error.code === "self_wait");
  const untouched = await thread();
  const strangerThread = await thread(strangerBud, stranger);
  for (const [target, code] of [[untouched, "nothing_to_wait_for"], [strangerThread, "thread_not_found"], [randomUUID(), "thread_not_found"], ["nope", "thread_not_found"]] as const) {
    await assert.rejects(repo.parkThreadWait(parent, "call_refused", randomUUID(), { threadId: target }),
      (error: unknown) => error instanceof ThreadWaitError && error.code === code, `${code} for ${target}`);
  }
  await assert.rejects(repo.parkThreadWait(parent, "call_refused", randomUUID(), { threadId: started.thread_id, invocationId: "missing" }),
    (error: unknown) => error instanceof ThreadWaitError && error.code === "invocation_not_found");
  assert.equal((await stored(parent.id)).status, "running");

  // --- Parking: the turn waits without a worker, and resumes when the target finishes ---
  const second = await ok(parent, call("thread_start", { task: "Second task" }));
  const parked = await wait(parent, { threadId: second.thread_id });
  assert.equal(parked.result.kind, "waiting");
  const waiting = await stored(parent.id);
  assert.deepEqual([waiting.status, waiting.reservesThread, waiting.workerId, waiting.leaseExpiresAt],
    ["waiting_for_user", true, null, null], "parked: holds its thread, holds no worker");
  const secondLease = await run(second.invocation_id);
  assert.equal(await repo.claim("worker-idle", owner), null, "a parked turn is not runnable while its target is unfinished");
  // The target is fixed when the wait is registered. A later message to that thread does not move it.
  const followUp = await ok(secondLease, call("bud_list", {}));
  assert.ok(followUp.ok);
  const laterSender = await turn(await thread());
  const later = await ok(laterSender, call("thread_send", { thread: second.thread_id, text: "one more thing" })) as unknown as Record<string, unknown>;
  assert.equal(later.queued_behind_current_turn, true);
  assert.equal((await stored(String(later.invocation_id))).status, "pending", "a message to a busy thread waits for its turn boundary");
  await finish(secondLease, "Second task done.");
  // A service restart in between changes nothing: the parked state is rows, not listeners.
  const afterRestart = new InvocationRepository(database);
  const resumed = await resume(parent.id, afterRestart);
  assert.deepEqual([resumed.result.tool, resumed.result.status, resumed.result.final_message, resumed.result.invocation_id, resumed.result.ok],
    ["thread_wait", "succeeded", "Second task done.", second.invocation_id, true]);
  assert.equal((await stored(String(later.invocation_id))).status !== "succeeded", true, "the wait resolved on the first invocation, not the later one");
  assert.deepEqual((await database.select().from(schema.threadWaitTable)).map(row => row.status), ["resolved"]);
  const parentTwo = resumed.lease;

  // --- A failed target resolves the wait with the reason; it never hangs ---
  const failing = await ok(parentTwo, call("thread_start", { task: "This will fail" }));
  assert.equal((await wait(parentTwo, { threadId: failing.thread_id, invocationId: failing.invocation_id })).result.kind, "waiting");
  await finish(await run(failing.invocation_id), "I could not do it.", "failed");
  const afterFailure = await resume(parent.id);
  assert.deepEqual([afterFailure.result.status, afterFailure.result.reason, afterFailure.result.ok], ["failed", "execution_failed", false]);
  // --- So does a deleted one ---
  const doomed = await ok(afterFailure.lease, call("thread_start", { task: "Deleted before it runs" }));
  assert.equal((await wait(afterFailure.lease, { threadId: doomed.thread_id })).result.kind, "waiting");
  await database.update(schema.threadTable).set({ deletedAt: new Date() }).where(eq(schema.threadTable.threadId, doomed.thread_id));
  const afterDelete = await resume(parent.id);
  assert.deepEqual([afterDelete.result.status, afterDelete.result.reason], ["deleted", "thread_deleted"]);
  // --- A follow-up from the user ends the wait; the other thread keeps running ---
  const slow = await ok(afterDelete.lease, call("thread_start", { task: "Slow work" }));
  assert.equal((await wait(afterDelete.lease, { threadId: slow.thread_id })).result.kind, "waiting");
  const slowLease = await run(slow.invocation_id);
  const followUpMessage = await repo.admit({ owner, threadId: parentThread, origin: "human", idempotencyKey: "follow-up",
    clientId: generateMessageClientId(), text: "actually, never mind", model: "gpt-fixture", reasoningEffort: "low" });
  const superseded = await resume(parent.id);
  assert.deepEqual([superseded.result.status, superseded.result.reason], ["superseded", "user_message"]);
  assert.equal((await stored(slow.invocation_id)).status, "running", "the started thread keeps running");
  assert.equal((await stored(slow.invocation_id)).cancelRequestedAt, null);
  await finish(superseded.lease, "Stopped waiting.");
  await finish(await run(followUpMessage.invocation.id), "Never mind, then.");
  await finish(slowLease, "Slow work done.");

  // --- A cycle is refused before parking ---
  const a = await turn(await thread());
  const b = await ok(a, call("thread_start", { task: "Ask A something" }));
  const bLease = await run(b.invocation_id);
  // B messages A (queued behind A's running turn) and waits for the reply.
  const question = await ok(bLease, call("thread_send", { thread: a.threadId, text: "Which directory?" }));
  assert.equal((await wait(bLease, { threadId: a.threadId })).result.kind, "waiting", "B may wait on A: A is not waiting on anything");
  // A now waiting on B could never end: B waits on a message A reads only after this turn.
  await assert.rejects(wait(a, { threadId: b.thread_id }), (error: unknown) =>
    error instanceof ThreadWaitError && error.code === "wait_cycle" && /would never end/.test(error.message));
  assert.equal((await stored(a.id)).status, "running", "the refused turn still holds its lease");
  await finish(a, "Carrying on without waiting.");
  await finish(await run(question.invocation_id), "The src directory.");
  assert.equal((await resume(b.invocation_id)).result.final_message, "The src directory.");

  // --- Two registrations that would close a cycle, released together: exactly one commits ---
  const left = await turn(await thread());
  const right = await turn(await thread());
  for (const lease of [left, right]) await repo.recordAction(lease, "call_mutual", "thread_wait");
  const race = await Promise.allSettled([
    repo.parkThreadWait(left, "call_mutual", randomUUID(), { threadId: right.threadId, invocationId: right.id }),
    repo.parkThreadWait(right, "call_mutual", randomUUID(), { threadId: left.threadId, invocationId: left.id }),
  ]);
  assert.deepEqual(race.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  const loser = race.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.ok(loser.reason instanceof ThreadWaitError && loser.reason.code === "wait_cycle");
  assert.equal((await database.select().from(schema.threadWaitTable).where(and(eq(schema.threadWaitTable.status, "waiting"),
    eq(schema.threadWaitTable.callId, "call_mutual")))).length, 1, "exactly one live wait remains");

  // --- Stop on the waiting turn removes its wait ---
  const waiter = race[0].status === "fulfilled" ? left : right;
  const canceled = await repo.requestCancel(owner, waiter.id);
  assert.equal(canceled.status, "canceled");
  assert.deepEqual((await database.select().from(schema.threadWaitTable).where(eq(schema.threadWaitTable.waitingInvocationId, waiter.id)))
    .map(row => row.status), ["canceled"]);

  // --- More waiters than worker slots: parked turns hold none ---
  const waiters = [];
  const sharedTarget = await turn(await thread());
  for (let index = 0; index < 6; index += 1) {
    const lease = await turn(await thread());
    assert.equal((await wait(lease, { threadId: sharedTarget.threadId, invocationId: sharedTarget.id })).result.kind, "waiting");
    waiters.push(lease);
  }
  const held = await database.select().from(schema.agentInvocationTable).where(and(eq(schema.agentInvocationTable.createdByUserId, owner),
    eq(schema.agentInvocationTable.status, "waiting_for_user")));
  assert.ok(held.length >= 6);
  assert.ok(held.every(row => row.workerId === null && row.leaseExpiresAt === null), "six parked turns, no worker held by any");
  await finish(sharedTarget, "Shared work done.");
  for (const lease of waiters) assert.equal((await resume(lease.id)).result.final_message, "Shared work done.");

  // --- An agent forks its own thread: the fork point is the creating call ---
  // The turn runs on a model that is neither the thread's stored preference nor the default.
  const forkingAdmission = await repo.admit({ owner, threadId: await thread(), origin: "human", idempotencyKey: "human-" + randomUUID(),
    clientId: generateMessageClientId(), text: "do the thing", model: "gpt-5.6-sol", reasoningEffort: "low" });
  const forking = await run(forkingAdmission.invocation.id);
  const forkCall = call("thread_start", { task: "Try the other approach.", context: "fork" });
  await recordLlmCall({ threadId: forking.threadId, turnId: forking.turnId, stepIndex: 0, provider: "openai", model: "gpt-fixture",
    requestMode: "openai_responses", ownerUserId: owner,
    output: [{ type: "text", text: "I will try both approaches." }, { type: "tool_use", id: forkCall.callId, name: "thread_start", input: forkCall.args }] });
  const forked = await ok(forking, forkCall);
  const [forkRow] = await database.select().from(schema.threadTable).where(eq(schema.threadTable.threadId, forked.thread_id));
  assert.deepEqual([forkRow.forkedFromThreadId, forkRow.forkCallId, forkRow.createdByThreadId, forkRow.listed, forkRow.modelId],
    [forking.threadId, forkCall.callId, forking.threadId, false, "gpt-5.6-sol"],
    "a fork keeps the model its creating turn ran on, so its first request repeats that turn's prefix");
  // The source gets its own, different result for the same call.
  await database.insert(schema.messageTable).values({ threadId: forking.threadId, clientId: randomUUID(), role: "tool",
    content: JSON.stringify({ tool: "thread_start", call_id: forkCall.callId, args: forkCall.args, ok: true, thread_id: forked.thread_id }),
    metadata: { turn_id: forking.turnId }, createdByUserId: owner });
  await run(forked.invocation_id);
  const forkContext = await loader.loadWithDiagnostics(forked.thread_id, { provider: "openai" });
  const last = forkContext.messages.at(-1)!;
  const lastBlock = (last.content as Array<{ type: string; tool_use_id?: string; content?: string }>)[0];
  assert.deepEqual([last.role, lastBlock.type, lastBlock.tool_use_id], ["user", "tool_result", forkCall.callId],
    "the fork's first own row is the result of the call that made it");
  assert.match(lastBlock.content!, /You are the new thread this call created/);
  assert.match(lastBlock.content!, /Try the other approach\./);
  const before = forkContext.messages.at(-2)!;
  assert.equal(before.role, "assistant");
  assert.ok((before.content as Array<{ type: string; id?: string }>).some(block => block.type === "tool_use" && block.id === forkCall.callId),
    "the inherited prefix includes the creating call");
  assert.equal(forkContext.sources.some(source => source.kind === "fork_note"), false, "the note is in the result, not a separate message");
  assert.match(forkContext.messages.map(textOf).join("\n"), /do the thing/, "the fork inherits the conversation");
  const sourceContext = (await loader.loadWithDiagnostics(forking.threadId, { provider: "openai" })).messages.map(textOf).join("\n");
  assert.doesNotMatch(sourceContext, /You are the new thread/);
  // Replayed without the provider's own record of the creating call (another
  // provider, or an incompatible model), the task must not be a result with no call.
  const canonical = await loader.load(forked.thread_id);
  const uses = new Set(canonical.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .flatMap(block => block.type === "tool_use" ? [block.id] : []));
  for (const block of canonical.flatMap(message => Array.isArray(message.content) ? message.content : [])) {
    if (block.type === "tool_result") assert.ok(uses.has(block.tool_use_id), "every tool result has its call");
  }
  assert.match(textOf(canonical.at(-1)!), /You are the new thread this call created[\s\S]*Try the other approach\./);
  assert.equal(await refused(forking, call("thread_start", { task: "x", context: "fork", bud: budB })), "fork_requires_same_bud");

  // --- An automation run cannot hand work off: it is held to its rule's data ceiling ---
  const automated = await repo.admit({ owner, threadId: await thread(), origin: "automation", idempotencyKey: "automation-" + randomUUID(),
    text: "an event happened", model: "gpt-fixture", reasoningEffort: "low" });
  const automatedLease = await run(automated.invocation.id);
  for (const directive of [call("thread_start", { task: "escape" }), call("thread_send", { thread: forking.threadId, text: "escape" }), call("bud_list", {})]) {
    assert.equal(await refused(automatedLease, directive), "automation_origin_denied");
  }
  // Nor can a call claim an invocation that is not this thread's.
  assert.equal((await tools.execute({ threadId: forking.threadId, ownerUserId: owner, invocationId: automatedLease.id },
    call("bud_list", {}))).result.error, "unavailable");

  // --- Which Bud: another existing one, a clone, a new one with a subset of machines ---
  const elsewhere = await ok(forking, call("thread_start", { task: "Work on Beta", bud: budB }));
  assert.equal(elsewhere.bud_id, budB);
  const cloned = await ok(forking, call("thread_start", { task: "Work on a clone", bud: "clone" }));
  const [cloneBud] = await database.select().from(schema.budTable).where(eq(schema.budTable.budId, schema.asBudId(cloned.bud_id)));
  assert.deepEqual([cloneBud.clonedFromBudId, cloneBud.createdByThreadId, cloneBud.listed, cloneBud.name], [budA, forking.threadId, false, "Alpha copy"]);
  const grantsOf = async (budId: string) => (await database.select().from(schema.budMachineTable)
    .where(eq(schema.budMachineTable.budId, schema.asBudId(budId)))).map(grant => grant.machineId).sort();
  assert.deepEqual(await grantsOf(cloned.bud_id), [machineOne, machineTwo].sort());
  const fresh = await ok(forking, call("thread_start", { task: "Work on a new Bud", bud: "new", name: "Helper", machines: ["server"] }));
  assert.deepEqual(await grantsOf(fresh.bud_id), [machineTwo], "a new Bud gets only what was asked for, by name or id");
  // An agent never hands out a machine its own Bud does not have.
  const onBeta = await run(elsewhere.invocation_id);
  assert.equal(await refused(onBeta, call("thread_start", { task: "x", bud: "new", machines: [machineOne] })), "machine_not_granted");
  assert.equal(await refused(forking, call("thread_start", { task: "x", machines: ["server"] })), "invalid_arguments");

  // --- Messaging: any thread of the same owner, or a Bud with no thread named ---
  const viaBud = await ok(forking, call("thread_send", { bud: budB, text: "Start something on Beta" }));
  assert.notEqual(viaBud.thread_id, elsewhere.thread_id);
  assert.equal((await database.select().from(schema.threadTable).where(eq(schema.threadTable.threadId, viaBud.thread_id)))[0].listed, false);
  assert.equal(await refused(forking, call("thread_send", { thread: forking.threadId, text: "hello me" })), "self_send");
  assert.equal(await refused(forking, call("thread_send", { text: "to nobody" })), "invalid_arguments");

  // --- Another user's Buds and threads do not exist ---
  assert.equal(await refused(forking, call("thread_send", { thread: strangerThread, text: "hello" })), "thread_not_found");
  assert.equal(await refused(forking, call("thread_start", { task: "x", bud: strangerBud })), "bud_not_found");
  assert.equal(await refused(forking, call("thread_send", { bud: strangerBud, text: "x" })), "bud_not_found");
  const listed = (await exec(forking, call("bud_list", {}))).payload as { buds: Array<{ bud_id: string; this_bud: boolean; machines: unknown[] }> };
  assert.ok(listed.buds.some(bud => bud.bud_id === budA && bud.this_bud && bud.machines.length === 2));
  assert.equal(listed.buds.some(bud => bud.bud_id === strangerBud), false);
  assert.equal((await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByUserId, stranger))).length, 1,
    "nothing was created for the other user");

  // --- Caps: depth, then live threads per root ---
  let level = await turn(await thread());
  const root = level.threadId;
  for (let depth = 1; depth <= MAX_AGENT_THREAD_DEPTH; depth += 1) {
    const next = await ok(level, call("thread_start", { task: `depth ${depth}` }));
    level = await run(next.invocation_id);
  }
  assert.equal(await refused(level, call("thread_start", { task: "too deep" })), "depth_limit");
  const rootLease = (await database.select().from(schema.agentInvocationTable).where(eq(schema.agentInvocationTable.threadId, root)))[0];
  for (let live = MAX_AGENT_THREAD_DEPTH; live < MAX_LIVE_AGENT_THREADS_PER_ROOT; live += 1) {
    await ok(rootLease, call("thread_start", { task: `live ${live}` }));
  }
  assert.equal(await refused(rootLease, call("thread_start", { task: "one too many" })), "live_thread_limit");
  // A finished thread frees a place.
  await finish(level, "Deep work done.");
  await ok(rootLease, call("thread_start", { task: "now there is room" }));

  // --- Stop cascades to started threads, except those that opted out ---
  const stopping = await turn(await thread());
  const tied = await ok(stopping, call("thread_start", { task: "stops with me" }));
  const tiedLease = await run(tied.invocation_id);
  const grandchild = await ok(tiedLease, call("thread_start", { task: "stops with my parent's parent" }));
  const free = await ok(stopping, call("thread_start", { task: "keeps going", stop_with_me: false }));
  const freeLease = await run(free.invocation_id);
  const belowFree = await ok(freeLease, call("thread_start", { task: "below the one that opted out" }));
  const touched = await repo.cancelStartedThreads(owner, stopping.threadId);
  assert.deepEqual(touched.sort(), [tied.thread_id, grandchild.thread_id].sort());
  assert.ok((await stored(tied.invocation_id)).cancelRequestedAt, "running work is asked to stop");
  assert.equal((await stored(grandchild.invocation_id)).status, "canceled", "queued work is canceled outright");
  assert.equal((await stored(free.invocation_id)).cancelRequestedAt, null);
  assert.equal((await stored(belowFree.invocation_id)).status, "pending");
  assert.deepEqual(await repo.cancelStartedThreads(stranger, stopping.threadId), [], "another user's Stop reaches nothing");

  // --- Visibility: unlisted threads and Buds stay out of lists and unseen counts, in SQL ---
  const everything = await loadThreadSummaries(owner, { limit: 200 });
  const listedOnly = await loadThreadSummaries(owner, { limit: 200, listedOnly: true });
  assert.ok(everything.some(row => row.thread_id === tied.thread_id));
  assert.equal(listedOnly.some(row => row.listed === false), false);
  assert.equal(listedOnly.some(row => row.thread_id === tied.thread_id), false);
  assert.ok(listedOnly.some(row => row.thread_id === stopping.threadId));
  // A listed thread on an unlisted Bud is not in the list either.
  await database.update(schema.threadTable).set({ listed: true }).where(eq(schema.threadTable.threadId, fresh.thread_id));
  assert.equal((await loadThreadSummaries(owner, { limit: 200, listedOnly: true })).some(row => row.thread_id === fresh.thread_id), false);
  // What a thread started is found from that thread, with what each is doing.
  const startedRows = await loadThreadSummaries(owner, { startedByThreadId: stopping.threadId });
  assert.deepEqual(startedRows.map(row => row.thread_id).sort(), [tied.thread_id, free.thread_id].sort());
  const states = await loadStartedThreadStates(owner, [...startedRows.map(row => row.thread_id), grandchild.thread_id, started.thread_id, failing.thread_id]);
  assert.deepEqual([states.get(free.thread_id), states.get(grandchild.thread_id)?.state, states.get(started.thread_id)?.state,
    states.get(failing.thread_id)?.state], [{ state: "working", started_count: 1 }, "stopped", "finished", "failed"]);
  assert.deepEqual(await loadThreadSummaries(stranger, { startedByThreadId: stopping.threadId }), [], "not for another user");
  assert.equal((await loadStartedThreadStates(stranger, [tied.thread_id])).size, 0);
  // Unseen attention on an unlisted thread is not counted.
  const unseenBefore = (await loadNotificationSummary(owner, database)).unseen_thread_count;
  const attention = { lastAttentionMessageId: randomUUID(), lastAttentionMessageCreatedAt: new Date(), lastAttentionKind: "assistant_completed" };
  await database.update(schema.threadTable).set(attention).where(eq(schema.threadTable.threadId, tied.thread_id));
  assert.equal((await loadNotificationSummary(owner, database)).unseen_thread_count, unseenBefore);
  await database.update(schema.threadTable).set(attention).where(eq(schema.threadTable.threadId, stopping.threadId));
  assert.equal((await loadNotificationSummary(owner, database)).unseen_thread_count, unseenBefore + 1);
});
