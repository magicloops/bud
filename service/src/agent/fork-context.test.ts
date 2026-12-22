import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pino from "pino";
import { Pool } from "pg";
import { config } from "../config.js";
import { pool as servicePool } from "../db/client.js";
import * as schema from "../db/schema.js";
import { recordLlmCall } from "../llm/index.js";
import { cloneName } from "../buds/repository.js";
import { ThreadCreationRepository, creationFingerprint } from "../routes/threads/creation-repository.js";
import { TerminalSessionStore } from "../runtime/terminal/session-store.js";
import { AgentConversationLoader } from "./conversation-loader.js";
import { getCompletedContextCheckpoint, getCurrentContextCheckpointBoundary, getLatestCompletedContextCheckpoint, recordCompletedContextCheckpoint } from "./context-checkpoint-repository.js";
import { forkPointNote, getForkLink } from "./fork-context.js";
import { applyRuntimeInstructions, applyRuntimeInstructionsWithSources, buildAgentEnvironmentSnapshot } from "./environment.js";
import { estimateCanonicalMessagesBreakdown } from "./context-budget.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalBlobStore } from "../blob/index.js";
import { BudContentError, BudRepository, DatabaseBudContentPointer, packKey } from "../bud-content/index.js";
import { BUD_CONTENT_HEADING, BudPromptContentLoader } from "../bud-content/prompt.js";

const textOf = (message: { content: unknown }) => typeof message.content === "string" ? message.content
  : (message.content as Array<{ type: string; text?: string; content?: string }>)
    .map(block => block.text ?? block.content ?? block.type).join("|");

test("cloneName suffixes and avoids names already taken", () => {
  assert.equal(cloneName("Bud", ["Bud"]), "Bud copy");
  assert.equal(cloneName("Bud", ["Bud", "Bud copy"]), "Bud copy 2");
  assert.equal(cloneName("x".repeat(120), []).length, 120);
  assert.ok(cloneName("x".repeat(120), []).endsWith(" copy"));
});

test("fork and clone: read-through, boundaries, compaction, ownership", { skip: process.env.BUD_DATA_DB_TEST !== "1" }, async t => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  const isolated = "fork_context_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: config.databaseUrl, max: 4, options: `-c search_path=${isolated},public` });
  servicePool.on("connect", client => { void client.query(`set search_path to "${isolated}", public`); });
  const database = drizzle(pool, { schema });
  const owners = ["fork-test-" + randomUUID(), "fork-test-" + randomUUID()];
  t.after(async () => {
    try {
      await pool.query(`drop schema if exists "${isolated}" cascade`);
      await pool.query(`delete from auth."user" where id = any($1)`, [owners]);
    } finally { await pool.end(); await servicePool.end(); }
  });
  await pool.query(`create schema "${isolated}"`);
  for (const { tablename } of (await pool.query("select tablename from pg_tables where schemaname='public'")).rows) {
    assert.match(tablename, /^[a-zA-Z0-9_]+$/);
    await pool.query(`create table "${isolated}"."${tablename}" (like public."${tablename}" including all)`);
  }
  await database.insert(schema.authUserTable).values(owners.map(id => ({ id, name: "Fork fixture", email: `${id}@example.invalid`, emailVerified: false })));
  const [owner, stranger] = owners;
  const machine = schema.asMachineId("machine-fork-" + randomUUID());
  const second = schema.asMachineId("machine-fork-" + randomUUID());
  const bud = schema.asBudId("bud-fork-" + randomUUID());
  const otherBud = schema.asBudId("bud-fork-" + randomUUID());
  const strangerBud = schema.asBudId("bud-fork-" + randomUUID());
  await database.insert(schema.machineTable).values([machine, second].map(machineId => ({ machineId, name: "Fixture", os: "test", arch: "test", createdByUserId: owner })));
  await database.insert(schema.budTable).values([
    { budId: bud, name: "Fixture", accentColor: "oklch(0.8 0.1 200)", defaultModelId: "gpt-fixture", defaultReasoningEffort: "low", createdByUserId: owner },
    { budId: otherBud, name: "Other", createdByUserId: owner },
    { budId: strangerBud, name: "Stranger", createdByUserId: stranger },
  ]);
  await database.insert(schema.budMachineTable).values([
    { budId: bud, machineId: machine, isDefault: false, createdByUserId: owner },
    { budId: bud, machineId: second, isDefault: true, createdByUserId: owner },
  ]);

  const creation = new ThreadCreationRepository(database);
  const loader = new AgentConversationLoader();
  const load = (threadId: string) => loader.loadWithDiagnostics(threadId, { provider: "openai" });
  // Rows keep the database's own microsecond timestamps: a fork boundary
  // rounded to milliseconds would fall before the row it names.
  const say = async (threadId: string, role: "user" | "assistant" | "tool", content: string, metadata: Record<string, unknown> = {}) => {
    const [row] = await database.insert(schema.messageTable).values({ threadId, clientId: randomUUID(), role, content,
      metadata, createdByUserId: owner }).returning();
    return row;
  };
  /** One model step: a provider call that answers with text and a terminal call, then the tool's result. */
  const step = async (threadId: string, label: string) => {
    const callId = `call_${label}`;
    const { llmCallId } = await recordLlmCall({ threadId, turnId: `turn_${label}`, stepIndex: 0, provider: "openai",
      model: "gpt-fixture", requestMode: "openai_responses", ownerUserId: owner,
      output: [{ type: "text", text: `thinking about ${label}` },
        { type: "tool_use", id: callId, name: "terminal_send", input: { text: `echo ${label}` } }] });
    await say(threadId, "tool", JSON.stringify({ tool: "terminal.send", call_id: callId, text: `echo ${label}`, output: label }),
      { llm_call_id: llmCallId });
    return llmCallId;
  };
  const newThread = async (budId = bud, ownerId = owner) => {
    const [row] = await database.insert(schema.threadTable).values({ budId, createdByUserId: ownerId, title: "Source" }).returning();
    return row.threadId;
  };
  const fork = async (sourceThreadId: string, key?: string) => (await creation.createWithoutMessage({ owner,
    bud: { kind: "existing", budId: bud }, context: { kind: "fork", sourceThreadId },
    key, fingerprint: creationFingerprint({ fork_of: sourceThreadId }) })).thread!;

  // --- A fork repeats its source's request prefix exactly, then diverges ---
  const source = await newThread();
  await database.update(schema.threadTable).set({ modelId: "gpt-source", reasoningEffort: "high", terminalHandleSeq: 3 })
    .where(eq(schema.threadTable.threadId, source));
  await say(source, "user", "first question");
  await step(source, "one");
  const beforeFork = await load(source);
  assert.ok(beforeFork.messages.length >= 4, "fixture loads a system prompt, a user message, a call and its result");

  const forked = await fork(source);
  assert.equal(forked.budId, bud);
  assert.equal(forked.forkedFromThreadId, source);
  assert.equal(forked.title, "Source (fork)");
  assert.equal(forked.modelId, "gpt-source", "a fork starts on its source's model, not the Bud default");
  assert.equal(forked.reasoningEffort, "high");
  assert.equal(forked.terminalHandleSeq, 3, "the handle counter continues from the source's");
  assert.equal(forked.listed, true);
  assert.equal(forked.forkTerminalMachineId, null, "the source had no terminal: nothing recorded");
  assert.equal(forked.messageCount, 0, "no rows are copied");

  // The source keeps going after the fork; none of this belongs to the fork.
  await say(source, "user", "source only question");
  await step(source, "source-later");

  const atCreation = await load(forked.threadId);
  assert.deepEqual(atCreation.messages.slice(0, beforeFork.messages.length), beforeFork.messages,
    "the fork's request begins with exactly what the source would have sent");
  assert.equal(atCreation.messages.length, beforeFork.messages.length + 1);
  assert.equal(textOf(atCreation.messages.at(-1)!), forkPointNote({ sourceHadTerminal: false }));
  assert.doesNotMatch(textOf(atCreation.messages.at(-1)!), /[Tt]erminal/, "a source with no terminal gets no word about terminals");
  assert.deepEqual(atCreation.sources.at(-1), { kind: "fork_note", source_thread_id: source });

  await say(forked.threadId, "user", "fork only question");
  await step(forked.threadId, "fork-own");
  const diverged = await load(forked.threadId);
  const divergedText = diverged.messages.map(textOf).join("\n");
  assert.match(divergedText, /fork only question/);
  assert.match(divergedText, /fork-own/);
  assert.doesNotMatch(divergedText, /source only question|source-later/, "rows the source wrote after the fork are not inherited");
  assert.deepEqual(diverged.messages.slice(0, atCreation.messages.length), atCreation.messages, "the inherited part never changes");
  assert.doesNotMatch((await load(source)).messages.map(textOf).join("\n"), /fork only question|fork-own|forked from/,
    "nothing done in the fork appears in the source");
  assert.equal(diverged.reconstruction.providerNativeCallCount, 2, "the source's call and the fork's own both replay natively");

  // --- A fork of a fork follows the chain, with a note at each fork point ---
  const grandchild = await fork(forked.threadId);
  await say(forked.threadId, "user", "middle only question");
  await say(grandchild.threadId, "user", "grandchild question");
  const chained = await load(grandchild.threadId);
  assert.deepEqual(chained.messages.slice(0, diverged.messages.length), diverged.messages,
    "the grandchild begins with what its source (itself a fork) would have sent");
  const chainedText = chained.messages.map(textOf).join("\n");
  assert.equal(chained.sources.filter(source => source.kind === "fork_note").length, 2);
  assert.match(chainedText, /grandchild question/);
  assert.doesNotMatch(chainedText, /middle only question|source only question/);

  // --- The source compacting later does not change what its forks read ---
  const boundary = await getCurrentContextCheckpointBoundary(source);
  const sourceCheckpoint = await recordCompletedContextCheckpoint({ threadId: source, trigger: "manual", reason: "user_requested",
    phase: "standalone_turn", sourceProvider: "openai", sourceModel: "gpt-source", summary: "source summary",
    replacementHistory: [{ role: "user", content: [{ type: "text", text: "SOURCE SUMMARY" }] }], boundaries: boundary, ownerUserId: owner });
  assert.match((await load(source)).messages.map(textOf).join("\n"), /SOURCE SUMMARY/);
  assert.deepEqual((await load(forked.threadId)).messages.slice(0, atCreation.messages.length), atCreation.messages,
    "a fork reads the source as it was at the fork point, not through a checkpoint written afterwards");

  // --- A fork made after the source compacted starts from that checkpoint ---
  await say(source, "user", "after compaction");
  const lateFork = await fork(source);
  assert.equal(lateFork.forkSourceCheckpointId, sourceCheckpoint.checkpointId);
  const late = await load(lateFork.threadId);
  const lateText = late.messages.map(textOf).join("\n");
  assert.match(lateText, /SOURCE SUMMARY/);
  assert.match(lateText, /after compaction/);
  assert.doesNotMatch(lateText, /first question/, "what the source compacted away is not replayed");
  const sourceNow = await load(source);
  assert.deepEqual(late.messages.slice(0, sourceNow.messages.length), sourceNow.messages);

  // --- A soft-deleted source is still read ---
  await database.update(schema.threadTable).set({ deletedAt: new Date() }).where(eq(schema.threadTable.threadId, source));
  assert.deepEqual((await load(forked.threadId)).messages.slice(0, atCreation.messages.length), atCreation.messages);
  await assert.rejects(fork(source), /thread_not_found/, "a deleted thread cannot be forked");
  await database.update(schema.threadTable).set({ deletedAt: null }).where(eq(schema.threadTable.threadId, source));

  // --- The fork's own checkpoint ends the read-through ---
  await recordCompletedContextCheckpoint({ threadId: forked.threadId, trigger: "manual", reason: "user_requested",
    phase: "standalone_turn", sourceProvider: "openai", sourceModel: "gpt-source", summary: "fork summary",
    replacementHistory: [{ role: "user", content: [{ type: "text", text: "FORK SUMMARY" }] }],
    boundaries: await getCurrentContextCheckpointBoundary(forked.threadId), ownerUserId: owner });
  await say(forked.threadId, "user", "after fork compaction");
  const compacted = await load(forked.threadId);
  const compactedText = compacted.messages.map(textOf).join("\n");
  assert.match(compactedText, /FORK SUMMARY/);
  assert.match(compactedText, /after fork compaction/);
  assert.doesNotMatch(compactedText, /first question|forked from/, "inherited history and the fork note are replaced by the checkpoint");
  assert.equal(compacted.sources.some(source => source.kind === "fork_note"), false);

  // --- A checkpoint covers the very rows its boundary names ---
  // The last message and provider call before a compaction carry microsecond
  // timestamps. Neither may be replayed after the summary.
  const plain = await newThread();
  await say(plain, "user", "covered question");
  await step(plain, "covered");
  await recordCompletedContextCheckpoint({ threadId: plain, trigger: "manual", reason: "user_requested",
    phase: "standalone_turn", sourceProvider: "openai", sourceModel: "gpt-fixture", summary: "PLAIN SUMMARY",
    replacementHistory: [{ role: "user", content: "PLAIN SUMMARY" }],
    boundaries: await getCurrentContextCheckpointBoundary(plain), ownerUserId: owner });
  await say(plain, "user", "after plain compaction");
  await step(plain, "later");
  const plainText = (await load(plain)).messages.map(textOf).join("\n");
  assert.match(plainText, /PLAIN SUMMARY/);
  assert.match(plainText, /after plain compaction/);
  assert.match(plainText, /thinking about later/);
  assert.doesNotMatch(plainText, /covered/, "the boundary message and provider call are not replayed");
  // The grandchild was forked before that checkpoint, so it still reads the chain.
  assert.deepEqual((await load(grandchild.threadId)).messages, chained.messages);

  // --- A source with no messages at all ---
  const empty = await newThread();
  const emptyFork = await fork(empty);
  assert.equal(emptyFork.forkMessageId, null);
  assert.equal((await load(emptyFork.threadId)).messages.length, 3, "system prompt, the built-in skill catalog and the fork note");

  // --- Terminal starting point: recorded, never opened at creation ---
  const withTerminal = await newThread();
  await database.insert(schema.terminalSessionTable).values({ sessionId: `sess_${randomUUID()}`, threadId: withTerminal,
    machineId: machine, state: "ready", handle: "t1", isDefault: true, cwd: "/work/project", createdByUserId: owner });
  await database.update(schema.threadTable).set({ terminalHandleSeq: 1 }).where(eq(schema.threadTable.threadId, withTerminal));
  const terminalFork = await fork(withTerminal);
  assert.equal(terminalFork.forkTerminalMachineId, machine);
  assert.equal(terminalFork.forkTerminalCwd, "/work/project");
  assert.equal((await database.select().from(schema.terminalSessionTable)
    .where(eq(schema.terminalSessionTable.threadId, terminalFork.threadId))).length, 0, "creating a fork opens no terminal");
  assert.match(textOf((await load(terminalFork.threadId)).messages.at(-1)!), /any terminal opened here is new/);
  const store = new TerminalSessionStore(pino({ level: "silent" }));
  const opened = await store.openTerminal({ threadId: terminalFork.threadId, mode: "default" });
  assert.equal(opened.session.machineId, machine, "the first terminal opens on the source terminal's machine, not the Bud default");
  assert.equal(opened.session.cwd, "/work/project");
  assert.equal(opened.session.handle, "t2", "a handle from the inherited history is never reissued");
  // Once the grant to that machine is gone, the fork falls back to the Bud's default.
  const ungranted = await fork(withTerminal);
  await database.delete(schema.budMachineTable).where(eq(schema.budMachineTable.machineId, machine));
  const fallback = await store.openTerminal({ threadId: ungranted.threadId, mode: "default" });
  assert.equal(fallback.session.machineId, second);
  assert.equal(fallback.session.cwd, null, "a directory from another machine is not carried over");

  // --- A fork needs no machine ---
  const bare = await newThread(otherBud);
  await say(bare, "user", "no machine here");
  const bareFork = (await creation.createWithoutMessage({ owner, bud: { kind: "existing", budId: otherBud },
    context: { kind: "fork", sourceThreadId: bare } })).thread!;
  assert.match((await load(bareFork.threadId)).messages.map(textOf).join("\n"), /no machine here/);

  // --- Ownership and scope ---
  await assert.rejects(creation.createWithoutMessage({ owner: stranger, bud: { kind: "existing", budId: strangerBud },
    context: { kind: "fork", sourceThreadId: source } }), /thread_not_found/, "another user's thread cannot be forked");
  await assert.rejects(creation.createWithoutMessage({ owner, bud: { kind: "existing", budId: otherBud },
    context: { kind: "fork", sourceThreadId: source } }), /fork_requires_same_bud/);
  await assert.rejects(creation.createWithoutMessage({ owner: stranger, bud: { kind: "clone", sourceBudId: bud }, context: null }),
    /bud_not_found/, "another user's Bud cannot be cloned");
  await assert.rejects(creation.createWithoutMessage({ owner: stranger, bud: { kind: "new", machineIds: [second] }, context: null }),
    /machine_not_found/, "a new Bud cannot be granted another user's machine");
  assert.equal((await database.select().from(schema.budTable).where(eq(schema.budTable.createdByUserId, stranger))).length, 1,
    "a refused creation leaves no Bud behind");

  // --- Idempotency by creation key ---
  const keyed = await fork(source, "fork-key-1");
  const again = await creation.createWithoutMessage({ owner, bud: { kind: "existing", budId: bud },
    context: { kind: "fork", sourceThreadId: source }, key: "fork-key-1", fingerprint: creationFingerprint({ fork_of: source }) });
  assert.equal(again.duplicate, true);
  assert.equal(again.thread!.threadId, keyed.threadId);
  await assert.rejects(creation.createWithoutMessage({ owner, bud: { kind: "existing", budId: bud },
    context: { kind: "fork", sourceThreadId: empty }, key: "fork-key-1", fingerprint: creationFingerprint({ fork_of: empty }) }),
    /creation_key_conflict/);

  // --- Bud content: the database pointer decides which commit is current ---
  const blobDir = await mkdtemp(path.join(os.tmpdir(), "bud-fork-blobs-"));
  t.after(() => rm(blobDir, { recursive: true, force: true }));
  const contentPointer = new DatabaseBudContentPointer(database);
  const content = new BudRepository(new LocalBlobStore(blobDir), contentPointer);
  const by = { actor: "user", userId: owner } as const;
  assert.equal(await content.head(bud), null);
  const firstCommit = await content.commit(bud, { expectedParent: null, summary: "First", attribution: by,
    changes: [{ path: "BUD.md", content: "Use pnpm.\n" }] });
  assert.equal(await content.head(bud), firstCommit);
  // Two changes made against the same head at once: one wins, the other is told, and neither is lost silently.
  const race = await Promise.allSettled(["left", "right"].map(side => content.commit(bud, { expectedParent: firstCommit,
    summary: side, attribution: by, changes: [{ path: `${side}.md`, content: side }] })));
  assert.deepEqual(race.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  const lost = race.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.ok(lost.reason instanceof BudContentError && lost.reason.code === "stale_parent");
  const contentHead = await content.head(bud);
  assert.equal(contentHead, (race.find(result => result.status === "fulfilled") as PromiseFulfilledResult<string>).value);
  assert.equal(lost.reason.head, contentHead);
  assert.equal((await content.log(bud, { limit: 10 })).length, 2);
  assert.equal(await contentPointer.advance(bud, firstCommit, "f".repeat(40)), false, "a stale expected commit does not move the pointer");
  assert.equal(await contentPointer.advance(otherBud, "f".repeat(40), firstCommit), false, "null is not equal to a commit");
  assert.equal(await content.head(otherBud), null);

  // --- Clone: what the Bud has now, then independent ---
  const cloned = await creation.createWithoutMessage({ owner, bud: { kind: "clone", sourceBudId: bud }, context: null,
    key: "clone-key-1", fingerprint: creationFingerprint({ clone_of: bud }) });
  assert.equal(cloned.thread, null);
  assert.equal(cloned.bud.name, "Fixture copy");
  assert.equal(cloned.bud.accentColor, "oklch(0.8 0.1 200)");
  assert.equal(cloned.bud.defaultModelId, "gpt-fixture");
  assert.equal(cloned.bud.defaultReasoningEffort, "low");
  assert.equal(cloned.bud.clonedFromBudId, bud);
  assert.equal(cloned.bud.listed, true);
  const grantsOf = async (budId: schema.BudId) => (await database.select().from(schema.budMachineTable)
    .where(eq(schema.budMachineTable.budId, budId))).map(grant => [grant.machineId, grant.isDefault]).sort();
  assert.deepEqual(await grantsOf(cloned.bud.budId), await grantsOf(bud), "grants are copied, default included");
  const clonedAgain = await creation.createWithoutMessage({ owner, bud: { kind: "clone", sourceBudId: bud }, context: null,
    key: "clone-key-1", fingerprint: creationFingerprint({ clone_of: bud }) });
  assert.equal(clonedAgain.duplicate, true);
  assert.equal(clonedAgain.bud.budId, cloned.bud.budId, "a retry returns the same clone");
  await database.update(schema.budTable).set({ name: "Renamed" }).where(eq(schema.budTable.budId, bud));
  await database.delete(schema.budMachineTable).where(eq(schema.budMachineTable.budId, bud));
  const [independent] = await database.select().from(schema.budTable).where(eq(schema.budTable.budId, cloned.bud.budId));
  assert.equal(independent.name, "Fixture copy");
  assert.equal((await grantsOf(cloned.bud.budId)).length, 1, "the clone keeps its grants when the source loses its own");
  // The clone shares the source's content and history, then diverges.
  assert.equal(cloned.bud.contentCommit, contentHead);
  assert.equal(await content.readFile(cloned.bud.budId, "BUD.md"), "Use pnpm.\n");
  await content.commit(cloned.bud.budId, { expectedParent: contentHead, summary: "Clone only", attribution: by,
    changes: [{ path: "BUD.md", content: "Use npm.\n" }] });
  assert.equal(await content.readFile(bud, "BUD.md"), "Use pnpm.\n");
  assert.equal(await content.head(bud), contentHead);
  assert.deepEqual((await content.log(cloned.bud.budId, { limit: 10 })).map(entry => entry.summary).slice(0, 1), ["Clone only"]);
  assert.equal((await content.log(cloned.bud.budId, { limit: 10 })).length, 3);
  // A deleted Bud's content no longer changes.
  const [doomed] = await database.insert(schema.budTable).values({ budId: schema.asBudId("bud-fork-" + randomUUID()), name: "Doomed",
    createdByUserId: owner, deletedAt: new Date() }).returning();
  await assert.rejects(content.commit(doomed.budId, { expectedParent: null, summary: "Late", attribution: by,
    changes: [{ path: "BUD.md", content: "late" }] }), (error: unknown) => error instanceof BudContentError && error.code === "stale_parent");
  const second_clone = await creation.createWithoutMessage({ owner, bud: { kind: "clone", sourceBudId: cloned.bud.budId }, context: null });
  assert.equal(second_clone.bud.name, "Fixture copy copy");

  // --- New Bud with a subset of machines, and a first thread, in one operation ---
  const made = await creation.createWithoutMessage({ owner, bud: { kind: "new", name: "Helper", machineIds: [second] },
    context: { kind: "fresh" }, createdByThreadId: source, listed: false });
  assert.equal(made.bud.name, "Helper");
  assert.equal(made.bud.listed, false);
  assert.equal(made.bud.createdByThreadId, source);
  assert.deepEqual(await grantsOf(made.bud.budId), [[second, true]]);
  assert.equal(made.thread!.budId, made.bud.budId);
  assert.equal(made.thread!.listed, false);
  assert.equal(made.thread!.createdByThreadId, source);

  // --- Bud content in the prompt: fixed per thread, reloaded only at compaction ---
  // No built-in skills here, to look at the Bud's own content alone; they are covered further down.
  const budLoader = new BudPromptContentLoader(() => content, []);
  const promptLoader = new AgentConversationLoader({ getLatestCompletedCheckpoint: getLatestCompletedContextCheckpoint,
    getForkLink, getCheckpoint: getCompletedContextCheckpoint,
    getBudContent: (threadId, checkpointCommit) => budLoader.forThread(threadId, checkpointCommit) });
  const prompt = async (threadId: string) => {
    const loaded = await promptLoader.loadWithDiagnostics(threadId, { provider: "openai" });
    const index = loaded.sources.findIndex(entry => entry.kind === "bud_content");
    return { loaded, index, source: loaded.sources[index] ?? null, text: index < 0 ? null : textOf(loaded.messages[index]!) };
  };
  const fresh = async (budId = bud) => (await creation.createWithoutMessage({ owner, bud: { kind: "existing", budId },
    context: { kind: "fresh" } })).thread!;
  const headOne = (await content.head(bud))!;
  const one = await fresh();
  assert.equal(one.budCommit, headOne, "a new thread starts on the Bud's current commit");
  await say(one.threadId, "user", "hello");
  const first = await prompt(one.threadId);
  assert.equal(first.index, 1, "Bud content follows the base prompt");
  assert.deepEqual(first.source, { kind: "bud_content", bud_id: bud, commit: headOne });
  assert.equal(first.loaded.messages[1]!.role, "system");
  assert.ok(first.text!.startsWith(BUD_CONTENT_HEADING + "\n"));
  assert.ok(first.text!.endsWith("\n\nUse pnpm."), "BUD.md follows the fixed framing, trimmed");
  assert.equal(first.loaded.sources[0]!.kind, "system_prompt");

  // The source's provider history stays fixed while its Bud publishes new revisions.
  const same = await fork(one.threadId);
  const samePrompt = await prompt(same.threadId);
  assert.deepEqual(samePrompt.loaded.messages.slice(0, first.loaded.messages.length), first.loaded.messages);
  const compact = async (threadId: string, summary: string) => recordCompletedContextCheckpoint({
    threadId, trigger: "manual", reason: "user_requested", phase: "standalone_turn", sourceProvider: "openai",
    sourceModel: "gpt-fixture", summary, replacementHistory: [{ role: "system", content: "stale system" }, { role: "user", content: summary }],
    boundaries: await getCurrentContextCheckpointBoundary(threadId), ownerUserId: owner,
  });
  const checkpointA = await compact(same.threadId, "SUMMARY A");
  assert.equal(checkpointA.budCommit, headOne);
  await say(same.threadId, "user", "after A");
  await step(same.threadId, "after-A");

  const headTwo = await content.commit(bud, { expectedParent: headOne, summary: "Tests rule", attribution: by,
    changes: [{ path: "BUD.md", content: "Use pnpm.\nRun the tests first.\n" },
      { path: "skills/check/SKILL.md", content: "---\nname: check\ndescription: Check a build.\n---\nRun tests." }] });
  const two = await fresh();
  const forkOfOne = await fork(one.threadId, "published-B");
  const inherited = await fork(same.threadId);
  assert.equal(inherited.forkSourceCheckpointId, checkpointA.checkpointId);
  for (const child of [two, forkOfOne, inherited]) assert.equal(child.budCommit, headTwo);

  // Advance again before any first model request. A retry must keep the original snapshot.
  const headThree = await content.commit(bud, { expectedParent: headTwo, summary: "Third", attribution: by,
    changes: [{ path: "BUD.md", content: "Third version.\n" }, { path: "skills/check/SKILL.md", content: null }] });
  const retried = await fork(one.threadId, "published-B");
  assert.equal(retried.threadId, forkOfOne.threadId);
  assert.equal(retried.budCommit, headTwo);
  assert.deepEqual((await prompt(one.threadId)).loaded.messages, first.loaded.messages);
  const forkPrompt = await prompt(forkOfOne.threadId);
  assert.deepEqual(forkPrompt.loaded.messages[0], first.loaded.messages[0]);
  assert.deepEqual(forkPrompt.loaded.messages.slice(2, -1), first.loaded.messages.slice(2));
  assert.equal(forkPrompt.text, (await prompt(two.threadId)).text);
  assert.match(forkPrompt.text!, /Run the tests first\.[\s\S]*- check: Check a build\./);
  const costA = estimateCanonicalMessagesBreakdown(first.loaded.messages).bud_content;
  const costB = estimateCanonicalMessagesBreakdown(forkPrompt.loaded.messages).bud_content;
  assert.ok(costB > costA);
  t.diagnostic(`Content tokens A=${costA}, B=${costB}. Shared messages unchanged=${first.loaded.messages.length}, changed=1.`);

  const oldHistory = await prompt(inherited.threadId);
  assert.deepEqual(oldHistory.source, { kind: "bud_content", bud_id: bud, commit: headTwo });
  assert.equal(oldHistory.text, forkPrompt.text);
  assert.equal(oldHistory.loaded.sources.filter(entry => entry.kind === "bud_content").length, 1);
  const replay = oldHistory.loaded.messages.map(textOf).join("\n");
  assert.match(replay, /SUMMARY A[\s\S]*after A[\s\S]*after-A/);
  assert.doesNotMatch(replay, /stale system|Third version/);
  const nested = await fork(inherited.threadId);
  const nestedPrompt = await prompt(nested.threadId);
  assert.equal(nested.budCommit, headThree);
  assert.equal(nestedPrompt.text, (await prompt((await fresh()).threadId)).text);
  assert.match(nestedPrompt.text!, /Third version\.$/);
  assert.doesNotMatch(nestedPrompt.text!, /Check a build/);
  assert.deepEqual(nestedPrompt.loaded.messages.slice(2, -1), oldHistory.loaded.messages.slice(2));
  assert.equal((await prompt(same.threadId)).text, first.text);

  // Only an own completed checkpoint refreshes the running thread's instructions.
  const reloaded = await compact(inherited.threadId, "OWN SUMMARY");
  assert.equal(reloaded.budCommit, headThree);
  const afterCompaction = await prompt(inherited.threadId);
  assert.deepEqual(afterCompaction.source, { kind: "bud_content", bud_id: bud, commit: headThree });
  assert.equal(afterCompaction.text, nestedPrompt.text);
  assert.equal(afterCompaction.loaded.messages.filter(message => message.role === "system").length, 2);
  assert.doesNotMatch(afterCompaction.loaded.messages.map(textOf).join("\n"), /SUMMARY A|stale system/);
  assert.equal((await prompt(forkOfOne.threadId)).text, forkPrompt.text);
  assert.equal((await prompt(one.threadId)).text, first.text);

  // Machine and tool notes go straight after the base prompt, before the Bud's content.
  const offline = buildAgentEnvironmentSnapshot({ budId: bud, machines: [] });
  for (const { loaded } of [first, samePrompt, forkPrompt, oldHistory, nestedPrompt, afterCompaction]) {
    const inspected = applyRuntimeInstructionsWithSources(loaded.messages, loaded.sources, offline);
    const sent = applyRuntimeInstructions(loaded.messages, offline);
    assert.deepEqual(inspected.messages, sent);
    assert.equal(inspected.sources.length, sent.length);
    assert.equal(inspected.sources.filter(source => source.kind === "bud_content").length, 1);
  }
  const withRuntime = applyRuntimeInstructionsWithSources(afterCompaction.loaded.messages, afterCompaction.loaded.sources, offline);
  const leading = withRuntime.sources.map(entry => entry.kind).filter((kind, i, all) => all.indexOf(kind) === i).slice(0, 3);
  assert.deepEqual(leading, ["system_prompt", "runtime_instruction", "bud_content"]);
  assert.ok(estimateCanonicalMessagesBreakdown(afterCompaction.loaded.messages).bud_content > 0, "the budget meter counts Bud content on its own");

  // No content, no message: a Bud that has written nothing sends the request it always did.
  const plainBud = await fresh(otherBud);
  assert.equal(plainBud.budCommit, null);
  await say(plainBud.threadId, "user", "hello");
  const barePrompt = await prompt(plainBud.threadId);
  assert.equal(barePrompt.index, -1);
  // With the built-in skills, that thread's message is their catalog alone, at no commit.
  const withBuiltIns = await load(plainBud.threadId);
  const catalogAt = withBuiltIns.sources.findIndex(entry => entry.kind === "bud_content");
  assert.deepEqual(withBuiltIns.sources[catalogAt], { kind: "bud_content", bud_id: otherBud, commit: null });
  assert.match(textOf(withBuiltIns.messages[catalogAt]!), /^# Skills\n[\s\S]*\n- app-data: [^\n]+\n- automations: [^\n]+\n- browser: [^\n]+\n- contacts: [^\n]+\n- content: [^\n]+\n- delegation: [^\n]+\n- frontend: [^\n]+\n- health: [^\n]+\n- location: [^\n]+\n- places: [^\n]+\n- research: [^\n]+\n- web-view: [^\n]+$/);
  assert.deepEqual(withBuiltIns.messages.filter((_, i) => i !== catalogAt), barePrompt.loaded.messages);
  assert.ok(estimateCanonicalMessagesBreakdown(withBuiltIns.messages).bud_content > 0);
  assert.equal(estimateCanonicalMessagesBreakdown(barePrompt.loaded.messages).bud_content, 0);
  // A BUD.md emptied later reads as no content too.
  const headFour = await content.commit(bud, { expectedParent: headThree, summary: "Empty", attribution: by,
    changes: [{ path: "BUD.md", content: "  \n" }] });
  const emptied = await fresh();
  assert.equal(emptied.budCommit, headFour);
  assert.equal((await prompt(emptied.threadId)).index, -1);
  // Threads from before the feature have no revision and stay as they were until they compact.
  assert.equal((await prompt(source)).index, -1);

  // Stored content that cannot be read fails the load. It is never treated as empty.
  await content.commit(otherBud, { expectedParent: null, summary: "Other", attribution: by, changes: [{ path: "BUD.md", content: "Other rule.\n" }] });
  const offlineFork = (await creation.createWithoutMessage({ owner, bud: { kind: "existing", budId: otherBud },
    context: { kind: "fork", sourceThreadId: bareFork.threadId } })).thread!;
  assert.match((await prompt(offlineFork.threadId)).text!, /Other rule/);
  assert.equal((await prompt(bareFork.threadId)).text, null);
  const orphan = await fresh(otherBud);
  await new LocalBlobStore(blobDir).delete(packKey(orphan.budCommit!));
  const cold = new AgentConversationLoader({ getLatestCompletedCheckpoint: getLatestCompletedContextCheckpoint,
    getBudContent: (threadId, checkpointCommit) =>
      new BudPromptContentLoader(() => new BudRepository(new LocalBlobStore(blobDir), contentPointer)).forThread(threadId, checkpointCommit) });
  await assert.rejects(cold.load(orphan.threadId), (error: unknown) => error instanceof BudContentError && error.code === "content_missing");
});
