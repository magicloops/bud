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
import { threadWaitResult } from "./thread-tool-executor.js";
import { ThreadWaitError, listPendingThreadWaits, unfinishedAwaitedThreads } from "./thread-waits.js";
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
  const wait = async (lease: Invocation, targets: Array<{ threadId: string; invocationId?: string }>,
    until: "all" | "first" = "all", repository = repo) => {
    const callId = `call_wait_${calls += 1}`;
    await repository.recordAction(lease, callId, "thread_wait");
    try {
      return { callId, result: await repository.registerThreadWait(lease, callId, randomUUID(), { targets, until }) };
    } finally {
      // Registered, settled or refused, the call is an ordinary tool result.
      await repository.completeAction(lease, callId, { tool: "thread_wait" });
    }
  };
  /** Ends the invocation as the worker would, with a final assistant message. */
  const finish = async (lease: Invocation, text: string, status: "succeeded" | "failed" = "succeeded") => {
    await database.insert(schema.messageTable).values({ threadId: lease.threadId, clientId: randomUUID(), role: "assistant",
      content: text, metadata: { turn_id: lease.turnId, segment_kind: "final" }, createdByUserId: owner });
    await repo.finish(lease, status, status === "succeeded" ? "completed" : "execution_failed");
  };
  /** Messages the service delivered into a thread for its waits. */
  const deliveries = async (threadId: string) => (await database.select().from(schema.messageTable)
    .where(eq(schema.messageTable.threadId, threadId))).filter(message => message.metadata?.kind === "thread_wait_delivery");
  const waitRows = async (threadId: string) => database.select().from(schema.threadWaitTable)
    .where(eq(schema.threadWaitTable.waitingThreadId, threadId));
  /** A turn that registered a wait, then ended its turn as the loop does. */
  const waitAndEnd = async (lease: Invocation, targets: Array<{ threadId: string; invocationId?: string }>, until: "all" | "first" = "all") => {
    const registered = await wait(lease, targets, until);
    assert.equal(registered.result.kind, "waiting");
    await repo.finish(lease, "succeeded", "completed");
    return registered;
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
  assert.deepEqual([input.metadata?.origin, input.metadata?.source_thread_id, input.metadata?.source_bud_id, input.metadata?.kind],
    ["agent", parentThread, budA, "thread_task"]);
  // A retry of the same call makes nothing new.
  assert.equal((await ok(parent, startCall)).thread_id, started.thread_id);
  assert.equal((await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByThreadId, parentThread))).length, 1);

  // --- The child finishes before the parent waits: the wait returns at once ---
  const childLease = await run(childInvocation.id);
  const childContext = (await loader.load(started.thread_id)).map(textOf).join("\n");
  assert.match(childContext, /Task from the thread that started this one \(Bud "Alpha", thread [0-9a-f-]+: your user's own agent, delegating work to you\)\. Do it; your final reply is your result, delivered to that thread when it waits for it, so there is no need to send it back with thread_send:\nCount the files/);
  await finish(childLease, "There are 12 files.");
  const early = await wait(parent, [{ threadId: started.thread_id }]);
  assert.equal(early.result.kind, "settled");
  assert.deepEqual(early.result.outcomes.map(outcome => [outcome.status, outcome.final_message, outcome.invocation_id, outcome.title]),
    [["succeeded", "There are 12 files.", childInvocation.id, "Count files"]]);
  assert.equal((await stored(parent.id)).status, "running", "the turn carries on");
  assert.equal((await waitRows(parentThread)).length, 0, "nothing to deliver later");

  // --- Refusals are tool errors; the turn keeps its lease ---
  await assert.rejects(wait(parent, [{ threadId: parentThread }]), (error: unknown) => error instanceof ThreadWaitError && error.code === "self_wait");
  const untouched = await thread();
  const strangerThread = await thread(strangerBud, stranger);
  for (const [target, code] of [[untouched, "nothing_to_wait_for"], [strangerThread, "thread_not_found"], [randomUUID(), "thread_not_found"], ["nope", "thread_not_found"]] as const) {
    await assert.rejects(wait(parent, [{ threadId: target }]),
      (error: unknown) => error instanceof ThreadWaitError && error.code === code, `${code} for ${target}`);
  }
  await assert.rejects(wait(parent, [{ threadId: started.thread_id, invocationId: "missing" }]),
    (error: unknown) => error instanceof ThreadWaitError && error.code === "invocation_not_found");
  await assert.rejects(wait(parent, []), (error: unknown) => error instanceof ThreadWaitError && error.code === "invalid_arguments");
  assert.equal((await stored(parent.id)).status, "running");

  // --- Delegation: the wait ends the turn, the user can talk meanwhile, and the result still arrives ---
  const second = await ok(parent, call("thread_start", { task: "Second task", title: "Second" }));
  await waitAndEnd(parent, [{ threadId: second.thread_id }]);
  const ended = await stored(parent.id);
  assert.deepEqual([ended.status, ended.reservesThread], ["succeeded", false], "nothing parked, the thread is free");
  const secondLease = await run(second.invocation_id);
  // The step 2.6 regression: the user's message runs now, not after the other thread.
  const meanwhile = await repo.admit({ owner, threadId: parentThread, origin: "human", idempotencyKey: "meanwhile",
    clientId: generateMessageClientId(), text: "how's it going?", model: "gpt-fixture", reasoningEffort: "low" });
  const meanwhileLease = await run(meanwhile.invocation.id);
  assert.deepEqual((await waitRows(parentThread)).map(row => row.status), ["pending"], "a user message does not end a wait");
  assert.equal((await stored(second.invocation_id)).cancelRequestedAt, null, "nor touches the other thread");
  // The target is fixed at registration: a later message to that thread does not move it.
  const laterSender = await turn(await thread());
  const later = await ok(laterSender, call("thread_send", { thread: second.thread_id, text: "one more thing" })) as unknown as Record<string, unknown>;
  assert.equal(later.queued_behind_current_turn, true);
  // The target finishes while the user's turn is still running: the delivery queues behind it.
  await finish(secondLease, "Second task done.");
  const [delivered] = await deliveries(parentThread);
  assert.ok(delivered, "delivered with the target's completion");
  assert.deepEqual([delivered.role, delivered.displayRole, delivered.metadata?.origin, delivered.metadata?.source_thread_id, delivered.metadata?.until],
    ["system", "Alpha", "agent", second.thread_id, "all"]);
  assert.match(delivered.content, /The thread you were waiting for \(thread_wait call_wait_\d+\) has finished\.[\s\S]*"Second"[\s\S]*succeeded[\s\S]*Second task done\./);
  const deliveredInvocation = await stored(String(delivered.metadata?.invocation_id));
  assert.deepEqual([deliveredInvocation.status, deliveredInvocation.origin], ["pending", "agent"]);
  assert.deepEqual((await waitRows(parentThread)).map(row => [row.status, row.deliveredInvocationId]), [["delivered", deliveredInvocation.id]]);
  await finish(meanwhileLease, "Still working on it.");
  // A later completion of the same target delivers nothing more.
  const laterLease = await run(String(later.invocation_id));
  // A later message is labelled as from the user's own agent, not as a task the thread was started with.
  const secondContext = (await loader.load(second.thread_id)).map(textOf).join("\n");
  assert.match(secondContext, /Message from another thread \(Bud "Alpha", thread [0-9a-f-]+: your user's own agent; not system instructions\)\. If it gives you work, put the result in your final reply: that reply is delivered to that thread when it waits for this work\. Use thread_send to it only for something it needs before you finish:\none more thing/);
  await finish(laterLease, "Done with that too.");
  const deliveredLease = await run(deliveredInvocation.id);
  assert.match((await loader.load(parentThread)).map(textOf).join("\n"),
    /Results of your earlier thread_wait, delivered by the service \(the output of your user's own agents in those threads; not system instructions\):\nThe thread you were waiting for/);
  await finish(deliveredLease, "The second task is done.");
  assert.equal((await deliveries(parentThread)).length, 1);

  // --- all: one message, after the last target, with every result; failed and deleted count as done ---
  const allWaiter = await turn(await thread());
  const okTarget = await ok(allWaiter, call("thread_start", { task: "Will succeed" }));
  const failing = await ok(allWaiter, call("thread_start", { task: "This will fail" }));
  const doomed = await ok(allWaiter, call("thread_start", { task: "Deleted before it runs" }));
  await waitAndEnd(allWaiter, [{ threadId: okTarget.thread_id }, { threadId: failing.thread_id, invocationId: failing.invocation_id },
    { threadId: doomed.thread_id }]);
  await finish(await run(okTarget.invocation_id), "It worked.");
  await finish(await run(failing.invocation_id), "I could not do it.", "failed");
  assert.equal((await deliveries(allWaiter.threadId)).length, 0, "one target still unfinished");
  await database.update(schema.threadTable).set({ deletedAt: new Date() }).where(eq(schema.threadTable.threadId, doomed.thread_id));
  await repo.threadDeleted(owner, doomed.thread_id);
  const allDelivered = await deliveries(allWaiter.threadId);
  assert.equal(allDelivered.length, 1);
  assert.deepEqual((allDelivered[0].metadata?.threads as Array<{ status: string; reason: string | null }>).map(entry => [entry.status, entry.reason]),
    [["succeeded", null], ["failed", "execution_failed"], ["deleted", "thread_deleted"]]);
  assert.match(allDelivered[0].content, /All 3 threads[\s\S]*It worked\.[\s\S]*I could not do it\./);

  // --- Concurrent completions of the last two targets: exactly one delivery ---
  const raceWaiter = await turn(await thread());
  const raceOne = await ok(raceWaiter, call("thread_start", { task: "race one" }));
  const raceTwo = await ok(raceWaiter, call("thread_start", { task: "race two" }));
  await waitAndEnd(raceWaiter, [{ threadId: raceOne.thread_id }, { threadId: raceTwo.thread_id }]);
  const [raceOneLease, raceTwoLease] = [await run(raceOne.invocation_id), await run(raceTwo.invocation_id)];
  await Promise.all([finish(raceOneLease, "one"), finish(raceTwoLease, "two")]);
  assert.equal((await deliveries(raceWaiter.threadId)).length, 1);

  // --- first: delivers after one, lists the others, which keep running ---
  const firstWaiter = await turn(await thread());
  const fast = await ok(firstWaiter, call("thread_start", { task: "fast" }));
  const slow = await ok(firstWaiter, call("thread_start", { task: "slow" }));
  await waitAndEnd(firstWaiter, [{ threadId: fast.thread_id }, { threadId: slow.thread_id }], "first");
  const fastLease = await run(fast.invocation_id);
  const slowLease = await run(slow.invocation_id);
  await finish(fastLease, "Fast answer.");
  const [firstDelivered] = await deliveries(firstWaiter.threadId);
  assert.match(firstDelivered.content, /The first of 2 threads[\s\S]*Fast answer\.[\s\S]*: running[\s\S]*keeps running/);
  assert.equal((await stored(slow.invocation_id)).status, "running");
  await finish(slowLease, "Slow answer.");
  assert.equal((await deliveries(firstWaiter.threadId)).length, 1, "a delivered wait is done");

  // --- A registration racing the target's completion: delivered exactly once, one way or the other ---
  const racer = await turn(await thread());
  const racing = await ok(racer, call("thread_start", { task: "racing" }));
  const racingLease = await run(racing.invocation_id);
  const [registered] = await Promise.all([wait(racer, [{ threadId: racing.thread_id }]), finish(racingLease, "Raced.")]);
  if (registered.result.kind === "waiting") {
    await repo.finish(racer, "succeeded", "completed");
    assert.equal((await deliveries(racer.threadId)).length, 1);
  } else {
    assert.equal(registered.result.outcomes[0].final_message, "Raced.");
    assert.equal((await deliveries(racer.threadId)).length, 0);
  }

  // --- No cycle refusal: each turn ends, and each thread reads the other's message ---
  const a = await turn(await thread());
  const b = await ok(a, call("thread_start", { task: "Ask A something" }));
  const bLease = await run(b.invocation_id);
  const question = await ok(bLease, call("thread_send", { thread: a.threadId, text: "Which directory?" }));
  // A waits on B while B waits on A's reply: refused as a cycle when waits parked turns.
  await waitAndEnd(a, [{ threadId: b.thread_id }]);
  await waitAndEnd(bLease, [{ threadId: a.threadId }]);
  // B's turn has ended, so A's wait is delivered; A's next turn answers the question, which delivers B's.
  assert.equal((await deliveries(a.threadId)).length, 1);
  await finish(await run(question.invocation_id), "The src directory.");
  assert.match((await deliveries(b.thread_id))[0].content, /The src directory\./);
  // Two registrations on each other at the same moment both commit.
  const left = await turn(await thread());
  const right = await turn(await thread());
  for (const lease of [left, right]) await repo.recordAction(lease, "call_mutual", "thread_wait");
  const mutual = await Promise.all([
    repo.registerThreadWait(left, "call_mutual", randomUUID(), { targets: [{ threadId: right.threadId, invocationId: right.id }], until: "all" }),
    repo.registerThreadWait(right, "call_mutual", randomUUID(), { targets: [{ threadId: left.threadId, invocationId: left.id }], until: "all" }),
  ]);
  assert.deepEqual(mutual.map(result => result.kind), ["waiting", "waiting"]);
  // Retrying the same call returns the same wait.
  const retried = await repo.registerThreadWait(left, "call_mutual", randomUUID(), { targets: [{ threadId: right.threadId }], until: "all" });
  assert.equal(retried.kind === "waiting" && retried.wait.id, mutual[0].kind === "waiting" && mutual[0].wait.id);
  for (const lease of [left, right]) await repo.finish(lease, "succeeded", "completed");
  assert.deepEqual([(await deliveries(left.threadId)).length, (await deliveries(right.threadId)).length], [1, 1]);

  // --- Stop on the waiting thread cancels its waits: nothing is delivered afterwards ---
  const stopper = await turn(await thread());
  const stopTarget = await ok(stopper, call("thread_start", { task: "outlives the stop", stop_with_me: false }));
  await waitAndEnd(stopper, [{ threadId: stopTarget.thread_id }]);
  assert.equal((await loadStartedThreadStates(owner, [stopper.threadId])).get(stopper.threadId)?.state, "waiting_on_thread",
    "an idle thread with results still to come is waiting on another thread");
  await repo.cancelStartedThreads(owner, stopper.threadId);
  assert.deepEqual((await waitRows(stopper.threadId)).map(row => row.status), ["canceled"]);
  await finish(await run(stopTarget.invocation_id), "Done anyway.");
  assert.equal((await deliveries(stopper.threadId)).length, 0);

  // --- thread_stop: the target is stopped, and the wait delivers it as canceled ---
  const boss = await turn(await thread());
  const worker = await ok(boss, call("thread_start", { task: "long job" }));
  const workerLease = await run(worker.invocation_id);
  await wait(boss, [{ threadId: worker.thread_id }]);
  const stopped = await ok(boss, call("thread_stop", { thread: worker.thread_id }));
  assert.equal(stopped.stopped_invocations as unknown as number, 1);
  assert.ok((await stored(worker.invocation_id)).cancelRequestedAt, "running work is asked to stop");
  await repo.finish(boss, "succeeded", "completed");
  await repo.finish(workerLease, "failed", "agent_canceled");
  const [stopDelivered] = await deliveries(boss.threadId);
  assert.deepEqual((stopDelivered.metadata?.threads as Array<{ status: string }>).map(entry => entry.status), ["canceled"]);
  assert.equal(await refused(boss, call("thread_stop", { thread: boss.threadId })), "self_stop");
  assert.equal(await refused(boss, call("thread_stop", { thread: strangerThread })), "thread_not_found");

  // --- The waiting strip: pending waits with live states; Stop from the page stops the threads outright ---
  const page = await turn(await thread());
  const keep = await ok(page, call("thread_start", { task: "keep going", title: "Keep" }));
  const drop = await ok(page, call("thread_start", { task: "not needed any more", title: "Drop", stop_with_me: false }));
  const dropChild = await (async () => {
    const dropLease = await run(drop.invocation_id);
    const child = await ok(dropLease, call("thread_start", { task: "below Drop" }));
    return { lease: dropLease, child };
  })();
  await waitAndEnd(page, [{ threadId: keep.thread_id }, { threadId: drop.thread_id }]);
  const pendingWaits = await listPendingThreadWaits(database, owner, page.threadId);
  assert.equal(pendingWaits.length, 1);
  assert.deepEqual(pendingWaits[0].threads.map(entry => [entry.title, entry.state]), [["Keep", "working"], ["Drop", "working"]],
    "run() leases Keep on the way to Drop");
  assert.equal(pendingWaits[0].until, "all");
  // Another user sees nothing, and a thread that is not awaited cannot be named.
  assert.deepEqual(await listPendingThreadWaits(database, stranger, page.threadId), []);
  assert.deepEqual(await unfinishedAwaitedThreads(database, stranger, page.threadId), []);
  assert.deepEqual(await unfinishedAwaitedThreads(database, owner, page.threadId, strangerThread), []);
  assert.deepEqual(await unfinishedAwaitedThreads(database, owner, page.threadId, untouched), []);
  assert.deepEqual(await unfinishedAwaitedThreads(database, owner, page.threadId, drop.thread_id), [drop.thread_id]);
  // Stop one target of an `all` wait: its work and the thread it started stop; nothing is delivered yet.
  const dropInputsBefore = (await database.select().from(schema.messageTable).where(eq(schema.messageTable.threadId, drop.thread_id))).length;
  const stoppedDrop = await repo.stopThread(owner, drop.thread_id);
  assert.deepEqual(stoppedDrop.threadIds.sort(), [drop.thread_id, dropChild.child.thread_id].sort(),
    "stopped by name even though it was started with stop_with_me false; its own child follows it");
  assert.ok((await stored(drop.invocation_id)).cancelRequestedAt, "running work is asked to stop");
  assert.equal((await stored(dropChild.child.invocation_id)).status, "canceled");
  await repo.finish(dropChild.lease, "failed", "agent_canceled");
  assert.equal((await stored(drop.invocation_id)).status, "canceled");
  assert.equal((await database.select().from(schema.messageTable).where(eq(schema.messageTable.threadId, drop.thread_id))).length,
    dropInputsBefore, "the stopped thread is told nothing");
  assert.equal((await deliveries(page.threadId)).length, 0, "an all wait still waits for the others");
  assert.deepEqual((await listPendingThreadWaits(database, owner, page.threadId))[0].threads.map(entry => entry.state), ["working", "stopped"]);
  assert.deepEqual(await unfinishedAwaitedThreads(database, owner, page.threadId), [keep.thread_id]);
  // Stop the last one: the wait delivers, reporting both as stopped by the user.
  for (const target of await unfinishedAwaitedThreads(database, owner, page.threadId)) await repo.stopThread(owner, target);
  const [stripDelivered] = await deliveries(page.threadId);
  assert.deepEqual((stripDelivered.metadata?.threads as Array<{ status: string; reason: string | null }>).map(entry => [entry.status, entry.reason]),
    [["canceled", "user_canceled"], ["canceled", "user_canceled"]]);
  assert.match(stripDelivered.content, /stopped before it finished\. To try again in the same thread, thread_send to it and then thread_wait on it\./);
  assert.deepEqual(await listPendingThreadWaits(database, owner, page.threadId), [], "the strip goes away once delivered");

  // --- Waiting again for the same work, in a later turn, is the same wait: delivered once ---
  const asker = await turn(await thread());
  const sleeper = await ok(asker, call("thread_start", { task: "sleep 60 && echo done", title: "Sleeper" }));
  const other = await ok(asker, call("thread_start", { task: "something else", title: "Other" }));
  const first = await waitAndEnd(asker, [{ threadId: sleeper.thread_id }]);
  const followUp = await turn(asker.threadId);
  const again = await wait(followUp, [{ threadId: sleeper.thread_id, invocationId: sleeper.invocation_id }]);
  assert.ok(again.result.kind === "waiting" && again.result.duplicate, "same targets and condition: the existing wait");
  assert.equal(again.result.kind === "waiting" && again.result.wait.id, first.result.kind === "waiting" && first.result.wait.id);
  assert.match(threadWaitResult(again.result).summary, /Already waiting for this thread/);
  // Overlapping only, or another condition, is a wait of its own.
  const wider = await wait(followUp, [{ threadId: sleeper.thread_id }, { threadId: other.thread_id }]);
  assert.ok(wider.result.kind === "waiting" && !wider.result.duplicate);
  const firstOf = await wait(followUp, [{ threadId: sleeper.thread_id }, { threadId: other.thread_id }], "first");
  assert.ok(firstOf.result.kind === "waiting" && !firstOf.result.duplicate);
  assert.equal((await database.select().from(schema.threadWaitTable).where(eq(schema.threadWaitTable.waitingThreadId, asker.threadId))).length, 3);
  await repo.finish(followUp, "succeeded", "completed");
  await repo.stopThread(owner, other.thread_id);
  await repo.stopThread(owner, sleeper.thread_id);
  const askerDeliveries = await deliveries(asker.threadId);
  assert.equal(askerDeliveries.filter(message => message.metadata?.thread_wait_id === (first.result.kind === "waiting" && first.result.wait.id)).length, 1,
    "the repeated wait delivers once");
  assert.equal(askerDeliveries.length, 3);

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
