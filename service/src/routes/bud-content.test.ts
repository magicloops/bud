import { MirrorSync, registerMirrorRoutes } from "../bud-content/mirror.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import Fastify from "fastify";
import { Pool } from "pg";
import { BudToolExecutor, type BudToolDirective } from "../agent/bud-tool-executor.js";
import { InvocationRepository } from "../agent/invocation-repository.js";
import { auth } from "../auth/auth.js";
import { LocalBlobStore } from "../blob/index.js";
import { BudContentChanges } from "../bud-content/accept.js";
import { BudRepository, DatabaseBudContentPointer } from "../bud-content/index.js";
import { BudPromptContentLoader } from "../bud-content/prompt.js";
import { BUILT_IN_SKILLS } from "../agent/skills/index.js";
import { BUD_MD_MAX_BYTES } from "../bud-content/limits.js";
import { config } from "../config.js";
import { pool as servicePool } from "../db/client.js";
import * as schema from "../db/schema.js";
import { generateMessageClientId } from "../db/message-client-id.js";
import { registerBudContentRoutes } from "./bud-content.js";

test("Bud content: the Bud's tools and the owner's routes", { skip: process.env.BUD_DATA_DB_TEST !== "1" }, async t => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  const isolated = "bud_content_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: config.databaseUrl, max: 4, options: `-c search_path=${isolated},public` });
  servicePool.on("connect", client => { void client.query(`set search_path to "${isolated}", public`); });
  const database = drizzle(pool, { schema });
  const [owner, stranger] = ["bud-content-test-" + randomUUID(), "bud-content-test-" + randomUUID()];
  const blobDir = await mkdtemp(path.join(os.tmpdir(), "bud-content-routes-"));
  const server = Fastify();
  t.after(async () => {
    mock.restoreAll();
    try {
      await server.close();
      await rm(blobDir, { recursive: true, force: true });
      await pool.query(`drop schema if exists "${isolated}" cascade`);
      await pool.query(`delete from auth."user" where id = any($1)`, [[owner, stranger]]);
    } finally { await pool.end(); await servicePool.end(); }
  });
  await pool.query(`create schema "${isolated}"`);
  for (const { tablename } of (await pool.query("select tablename from pg_tables where schemaname='public'")).rows) {
    assert.match(tablename, /^[a-zA-Z0-9_]+$/);
    await pool.query(`create table "${isolated}"."${tablename}" (like public."${tablename}" including all)`);
  }
  await database.insert(schema.authUserTable).values([owner, stranger].map(id => ({ id, name: "Fixture", email: `${id}@example.invalid`, emailVerified: false })));
  const bud = schema.asBudId("bud-content-" + randomUUID());
  const otherBud = schema.asBudId("bud-content-" + randomUUID());
  const strangerBud = schema.asBudId("bud-content-" + randomUUID());
  await database.insert(schema.budTable).values([
    { budId: bud, name: "Alpha", createdByUserId: owner }, { budId: otherBud, name: "Beta", createdByUserId: owner },
    { budId: strangerBud, name: "Stranger", createdByUserId: stranger }]);

  const repository = new BudRepository(new LocalBlobStore(blobDir), new DatabaseBudContentPointer(database));
  const changes = new BudContentChanges(() => repository, database);
  const tools = new BudToolExecutor(database, () => repository, () => changes);
  const invocations = new InvocationRepository(database);
  const newThread = async (budId = bud, ownerId = owner, title = "Fixture") =>
    (await database.insert(schema.threadTable).values({ budId, createdByUserId: ownerId, title }).returning())[0]!.threadId;
  /** A running invocation on `threadId`. */
  const turn = async (threadId: string, origin: "human" | "automation" = "human", ownerId = owner) => {
    const admitted = await invocations.admit({ owner: ownerId, threadId, origin, idempotencyKey: origin + "-" + randomUUID(),
      ...(origin === "human" ? { clientId: generateMessageClientId() } : {}), text: "do the thing", model: "gpt-fixture", reasoningEffort: "low" });
    return { threadId, ownerUserId: ownerId, invocationId: admitted.invocation.id };
  };
  type Entry = { actor: string; summary: string; thread: { title: string | null } | null };
  let calls = 0;
  const call = (tool: BudToolDirective["tool"], args: Record<string, unknown>): BudToolDirective =>
    ({ type: "tool_call", tool, args, callId: `call_${tool}_${calls += 1}` });
  const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
  /** Patch lines that add a valid skill. */
  const skill = (name: string, description = `Does ${name}.`) =>
    [`*** Add File: skills/${name}/SKILL.md`, "+---", `+name: ${name}`, `+description: ${description}`, "+---", `+How to do ${name}.`];

  // ----- The Bud's tools -----
  const threadId = await newThread(bud, owner, "Setting up");
  const context = await turn(threadId);

  const empty = await tools.execute(context, call("bud_read", {}));
  assert.deepEqual([empty.result.ok, empty.payload.commit, empty.payload.files], [true, null, []]);
  assert.equal((await tools.execute(context, call("bud_read", { path: "BUD.md" }))).result.error, "file_not_found");

  const firstCall = call("bud_apply_patch", { summary: "Prefer pnpm", patch: patch("*** Add File: BUD.md", "+Use pnpm.", "+Be brief.") });
  const first = await tools.execute(context, firstCall);
  assert.equal(first.result.ok, true, JSON.stringify(first.payload));
  assert.deepEqual(first.payload.changed_paths, ["BUD.md"]);
  assert.equal(first.payload.bud_id, bud, "the row says which Bud changed, so a client can link to it");
  assert.match(String(first.payload.note), /until they compact/);
  const c1 = String(first.payload.commit);
  assert.equal(await repository.head(bud), c1);
  // The change is attributed to the thread, the invocation and the call, by the service.
  const [logged] = await repository.log(bud, { limit: 1 });
  assert.deepEqual(logged!.attribution, { actor: "agent", threadId, invocationId: context.invocationId, callId: firstCall.callId });
  assert.equal(logged!.summary, "Prefer pnpm");

  const read = await tools.execute(context, call("bud_read", { path: "BUD.md", commit: null }));
  assert.deepEqual([read.payload.content, read.payload.commit], ["Use pnpm.\nBe brief.\n", c1]);

  const second = await tools.execute(context, call("bud_apply_patch", { summary: "Add a deploy skill", patch: patch(
    "*** Update File: BUD.md", "@@", " Use pnpm.", "-Be brief.", "+Be brief and kind.",
    "*** Add File: skills/deploy/SKILL.md", "+---", "+name: deploy", "+description: Deploy the app.", "+---", "+Run the deploy script.") }));
  assert.deepEqual(second.payload.changed_paths, ["BUD.md", "skills/deploy/SKILL.md"]);
  const c2 = String(second.payload.commit);
  const listing = await tools.execute(context, call("bud_read", {}));
  assert.deepEqual((listing.payload.files as Array<{ path: string }>).map(file => file.path), ["BUD.md", "skills/deploy/SKILL.md"]);
  // An earlier commit can still be read.
  assert.equal((await tools.execute(context, call("bud_read", { path: "BUD.md", commit: c1 }))).payload.content, "Use pnpm.\nBe brief.\n");

  // A patch that no longer applies changes nothing and returns the current text to retry against.
  const stale = await tools.execute(context, call("bud_apply_patch", { summary: "Stale", patch: patch("*** Update File: BUD.md", "-Be brief.", "+Be terse.") }));
  assert.equal(stale.result.error, "patch_does_not_apply");
  assert.deepEqual(stale.payload.current_files, { "BUD.md": "Use pnpm.\nBe brief and kind.\n" });
  assert.equal(stale.payload.head, c2);
  assert.equal(await repository.head(bud), c2);

  // Refusals, each with nothing changed.
  const refused = async (args: Record<string, unknown>, from = context) => (await tools.execute(from, call("bud_apply_patch", args))).result.error;
  assert.equal(await refused({ summary: "x", patch: "not a patch" }), "invalid_patch");
  assert.equal(await refused({ summary: "x", patch: patch("*** Add File: notes.md", "+x") }), "invalid_path");
  assert.equal(await refused({ summary: "x", patch: patch("*** Add File: skills/loose.md", "+x") }), "invalid_path");
  assert.equal(await refused({ summary: "x", patch: patch("*** Add File: skills/Bad_Name/SKILL.md", "+x") }), "invalid_path");
  assert.equal(await refused({ summary: "x", patch: patch("*** Add File: ../BUD.md", "+x") }), "invalid_path");
  assert.equal(await refused({ summary: "x", patch: patch("*** Add File: skills/a/.git/config", "+x") }), "invalid_path");
  assert.equal(await refused({ summary: "x", patch: patch("*** Update File: BUD.md", "@@", " Use pnpm.", `+${"x".repeat(BUD_MD_MAX_BYTES)}`) }), "file_too_large");
  assert.equal(await refused({ summary: "x", patch: patch("*** Update File: BUD.md", "-Use pnpm.", "+Use pnpm.") }), "no_change");
  assert.equal(await refused({ patch: patch(...skill("a")) }), "invalid_arguments");
  assert.equal(await refused({ summary: "x", patch: patch(...skill("a")), bud: otherBud }), "invalid_arguments", "the Bud cannot be named");
  assert.equal((await tools.execute(context, call("bud_read", { path: "BUD.md", commit: "0".repeat(40) }))).result.error, "unknown_revision");
  assert.equal(await repository.head(bud), c2);

  // An automation run may read the Bud's files but not change them.
  const automated = await turn(await newThread(), "automation");
  assert.equal((await tools.execute(automated, call("bud_read", { path: "BUD.md" }))).result.ok, true);
  assert.equal(await refused({ summary: "x", patch: patch(...skill("a")) }, automated), "automation_origin_denied");
  // A call cannot borrow another thread's invocation, another owner's thread, or reach another Bud.
  assert.equal(await refused({ summary: "x", patch: patch(...skill("a")) }, { ...context, threadId: await newThread() }), "unavailable");
  assert.equal(await refused({ summary: "x", patch: patch(...skill("a")) }, { ...context, ownerUserId: stranger }), "thread_not_found");
  const elsewhere = await turn(await newThread(otherBud));
  assert.deepEqual((await tools.execute(elsewhere, call("bud_read", {}))).payload.files, [], "a thread sees only its own Bud's files");
  assert.equal(await repository.head(bud), c2);
  assert.equal(await repository.head(otherBud), null);

  // Two threads of one Bud patching at once: both changes land, neither overwrites the other.
  const sibling = await turn(await newThread());
  const both = await Promise.all([
    tools.execute(context, call("bud_apply_patch", { summary: "Left", patch: patch(...skill("left")) })),
    tools.execute(sibling, call("bud_apply_patch", { summary: "Right", patch: patch(...skill("right")) })),
  ]);
  assert.deepEqual(both.map(result => result.result.ok), [true, true], JSON.stringify(both.map(result => result.payload)));
  assert.deepEqual((await repository.listFiles(bud)).map(file => file.path),
    ["BUD.md", "skills/deploy/SKILL.md", "skills/left/SKILL.md", "skills/right/SKILL.md"]);
  assert.equal((await repository.log(bud, { limit: 10 })).length, 4);

  // ----- Skills -----
  const load = async (name: string, from = context) => tools.execute(from, call("skill_load", { name }));
  // A built-in skill: every Bud has it, and it is in no Bud's files.
  const builtIn = await load("frontend");
  assert.deepEqual([builtIn.result.ok, builtIn.payload.source, builtIn.payload.files], [true, "built_in", []]);
  assert.match(String(builtIn.payload.instructions), /^# Frontend guidance/);
  assert.equal(String(builtIn.payload.instructions).includes("name: frontend"), false, "the frontmatter is not part of the instructions");
  assert.equal((await load("frontend", automated)).result.ok, true, "an automation run can load skills");
  // The Bud's own skill, with its other files listed.
  const added = await tools.execute(context, call("bud_apply_patch", { summary: "Deploy script", patch: patch(
    "*** Add File: skills/deploy/scripts/run.sh", "+#!/bin/sh", "+echo deploy") }));
  assert.equal(added.result.ok, true, JSON.stringify(added.payload));
  const mine = await load("deploy");
  assert.deepEqual([mine.payload.source, mine.payload.description, mine.payload.instructions, mine.payload.files, mine.payload.commit],
    ["bud", "Deploy the app.", "Run the deploy script.", ["skills/deploy/scripts/run.sh"], added.payload.commit]);
  assert.equal(mine.payload.on_machine, false);
  assert.equal(mine.payload.mirror_state, "no_machine");
  assert.equal(mine.payload.root, "~/.bud/buds/" + bud + "/commits/" + added.payload.commit + "/skills/deploy");
  // A skill written a moment ago loads by name, and one of the same name replaces a built-in for this Bud only.
  const override = await tools.execute(context, call("bud_apply_patch", { summary: "Our own frontend rules",
    patch: patch(...skill("frontend", "House rules for user interfaces. Load before any UI work.")) }));
  assert.equal(override.result.ok, true, JSON.stringify(override.payload));
  assert.deepEqual([(await load("frontend")).payload.source, (await load("frontend")).payload.instructions], ["bud", "How to do frontend."]);
  assert.equal((await load("frontend", elsewhere)).payload.source, "built_in");
  const missing = await load("nope");
  assert.equal(missing.result.error, "skill_not_found");
  assert.deepEqual(missing.payload.available, ["app-data", "automations", "browser", "contacts", "delegation", "deploy", "frontend", "health", "left", "location", "places", "research", "right", "web-view"]);
  assert.equal((await tools.execute(context, call("skill_load", {}))).result.error, "invalid_arguments");

  // The catalog in the prompt: the Bud's skills and the built-ins it has not replaced, by name.
  const catalogLoader = new BudPromptContentLoader(() => repository);
  const catalogThread = (await database.insert(schema.threadTable).values({ budId: bud, createdByUserId: owner,
    budCommit: await repository.head(bud) }).returning())[0]!;
  const catalog = (await catalogLoader.forThread(catalogThread.threadId, null))!.text;
  assert.deepEqual(catalog.split("# Skills\n")[1]!.split("\n").slice(1), [
    `- app-data: ${BUILT_IN_SKILLS.find(entry => entry.name === "app-data")!.description}`,
    `- automations: ${BUILT_IN_SKILLS.find(entry => entry.name === "automations")!.description}`,
    `- browser: ${BUILT_IN_SKILLS.find(entry => entry.name === "browser")!.description}`,
    `- contacts: ${BUILT_IN_SKILLS.find(entry => entry.name === "contacts")!.description}`,
    `- delegation: ${BUILT_IN_SKILLS.find(entry => entry.name === "delegation")!.description}`,
    "- deploy: Deploy the app.",
    "- frontend: House rules for user interfaces. Load before any UI work.",
    `- health: ${BUILT_IN_SKILLS.find(entry => entry.name === "health")!.description}`,
    "- left: Does left.",
    `- location: ${BUILT_IN_SKILLS.find(entry => entry.name === "location")!.description}`,
    `- places: ${BUILT_IN_SKILLS.find(entry => entry.name === "places")!.description}`,
    `- research: ${BUILT_IN_SKILLS.find(entry => entry.name === "research")!.description}`,
    "- right: Does right.",
    `- web-view: ${BUILT_IN_SKILLS.find(entry => entry.name === "web-view")!.description}`,
  ]);
  assert.ok(catalog.startsWith("# This Bud's own instructions\n"));
  // A skill written after the thread started is not in its catalog, but loads.
  await tools.execute(context, call("bud_apply_patch", { summary: "Late skill", patch: patch(...skill("late")) }));
  assert.equal((await catalogLoader.forThread(catalogThread.threadId, null))!.text, catalog);
  assert.equal((await load("late")).result.ok, true);

  // A change must leave every skill it touches whole.
  const beforeBad = await repository.head(bud);
  const invalid = async (...lines: string[]) => {
    const result = await tools.execute(context, call("bud_apply_patch", { summary: "x", patch: patch(...lines) }));
    return [result.result.error, String(result.payload.message)];
  };
  assert.deepEqual((await invalid("*** Add File: skills/bare/notes.md", "+x"))[0], "invalid_skill");
  assert.match((await invalid("*** Add File: skills/bare/SKILL.md", "+no frontmatter"))[1]!, /must start with a frontmatter block/);
  assert.match((await invalid("*** Add File: skills/bare/SKILL.md", "+---", "+name: other", "+description: x", "+---"))[1]!, /directory is "bare"/);
  assert.match((await invalid("*** Add File: skills/bare/SKILL.md", "+---", "+name: bare", "+---"))[1]!, /needs a description/);
  assert.match((await invalid("*** Add File: skills/bare/SKILL.md", "+---", "+name: bare", `+description: ${"d".repeat(1025)}`, "+---"))[1]!, /limit is 1024/);
  assert.match((await invalid("*** Add File: skills/bare/SKILL.md", "+---", "+name: [bare", "+description: x", "+---"))[1]!, /not valid YAML/);
  // Removing a skill's SKILL.md while other files remain is refused; removing the whole skill is fine.
  assert.deepEqual((await invalid("*** Delete File: skills/deploy/SKILL.md"))[0], "invalid_skill");
  // The Bud's own catalog must still fit in every conversation.
  const wordy = Array.from({ length: 9 }, (_, i) => skill(`wordy-${i}`, "w".repeat(1000))).flat();
  assert.deepEqual((await invalid(...wordy))[0], "catalog_too_large");
  assert.equal(await repository.head(bud), beforeBad, "none of the refused changes wrote anything");
  const removed = await tools.execute(context, call("bud_apply_patch", { summary: "Tidy up", patch: patch(
    "*** Delete File: skills/frontend/SKILL.md", "*** Delete File: skills/late/SKILL.md", "*** Delete File: skills/deploy/scripts/run.sh") }));
  assert.equal(removed.result.ok, true, JSON.stringify(removed.payload));
  assert.equal((await load("frontend")).payload.source, "built_in", "deleting its own skill gives the Bud the built-in one back");

  // The machine uses only its authenticated control grant and download tickets.
  // The earlier loaded commit has fallen outside head + parent.
  const machineId = "m_" + randomUUID(), transport = randomUUID();
  await database.insert(schema.machineTable).values({machineId,name:"studio",createdByUserId:owner,os:"test",arch:"arm",
    capabilities:{bud_mirror:{version:1,base_dir:"/custom"}}});
  await database.insert(schema.budMachineTable).values({machineId,budId:bud,createdByUserId:owner,isDefault:true});
  assert.equal((await load("deploy")).payload.mirror_state, "offline");
  await database.insert(schema.transportSessionTable).values({machineId,transportSessionId:transport,transportKind:"websocket",createdByUserId:owner});
  const frames: Record<string,unknown>[] = [];
  const sync = new MirrorSync(machineId,transport,()=>true,async body=>{ frames.push(body); },database,()=>repository);
  await sync.refresh();
  const frame = frames[0]!;
  const [desired] = frame.buds as {current:string; keep:string[]; commits:{commit:string;ticket:string;manifest_url:string}[]}[];
  assert.ok(desired.keep.includes(String(mine.payload.commit)));
  assert.equal(desired.current,removed.payload.commit);
  const download = Fastify();
  registerMirrorRoutes(download,database,()=>repository);
  const ref = desired.commits[0]!;
  const url = new URL(ref.manifest_url).pathname;
  const get = (target = url, ticket = ref.ticket) => download.inject({method:"GET",url:target,headers:{authorization:"Bearer " + ticket}});
  const result = await get();
  assert.equal(result.statusCode,200);
  const manifest = JSON.parse(result.body);
  assert.equal(manifest.bud_id,bud);
  assert.equal((await get(url.replace("manifest","files/"+manifest.files[0].sha256))).statusCode,200);
  assert.equal((await get(url.replace("manifest","files/"+"0".repeat(64)))).statusCode,404);
  assert.equal((await get(url.replace(bud,strangerBud))).statusCode,404);
  assert.equal((await get(url.replace(ref.commit,String(mine.payload.commit)))).statusCode,404);
  assert.equal((await get(url,ref.ticket.replace(/\.\d+\./,".1000000000000."))).statusCode,404);
  assert.equal((await get(url,ref.ticket.slice(0,-2)+"!x")).statusCode,404);
  const ready = {state:"ready",bud_id:bud,current:desired.current,held:desired.keep,
    unmet:Object.fromEntries(desired.keep.map(sha=>[sha,{deploy:["jq"]}]))};
  await sync.receive({...ready,set_id:randomUUID()});
  assert.equal((await get()).statusCode,200,"stale report cannot finish a sync");
  await sync.receive({...ready,set_id:frame.set_id});
  assert.equal((await get()).statusCode,404,"acknowledgement invalidates downloads");
  const loaded = await load("deploy");
  assert.equal(loaded.payload.root,"/custom/buds/"+bud+"/commits/"+desired.current+"/skills/deploy");
  assert.equal(loaded.payload.on_machine,true);
  assert.equal(loaded.payload.ready,false);
  assert.deepEqual(loaded.payload.unmet_requirements,["jq"]);
  assert.equal((await tools.execute(context,call("skill_load",{name:"deploy",terminal:"t99"}))).payload.mirror_state,"terminal_unavailable");
  // Simulate an idle thread outliving retention. The repository is still
  // readable, but the next sync must release its old machine tree.
  await pool.query("update bud_commit_hold set last_used_at=now()-interval '25 hours' where bud_id=$1 and \"commit\"=$2",
    [bud, mine.payload.commit]);
  const again = new MirrorSync(machineId,transport,()=>true,async body=>{ frames.push(body); },database,()=>repository);
  await again.refresh();
  const [next] = frames.at(-1)!.buds as typeof desired[];
  assert.equal(next.keep.includes(String(mine.payload.commit)), false);
  assert.ok(next.keep.includes(desired.current));
  assert.equal((await get(url,next.commits[0]!.ticket)).statusCode,200);
  await database.delete(schema.budMachineTable).where(eq(schema.budMachineTable.machineId,machineId));
  assert.equal((await get(url,next.commits[0]!.ticket)).statusCode,404);
  await again.refresh();
  assert.deepEqual(frames.at(-1)!.buds,[]);
  await download.close();

  // ----- The owner's routes -----
  let signedIn: string | null = owner;
  mock.method(auth.api, "getSession", async () => signedIn
    ? { user: { id: signedIn, email: `${signedIn}@example.invalid`, emailVerified: true, name: "Fixture", image: null },
        session: { id: "session", expiresAt: new Date(Date.now() + 60_000) } } as never
    : null);
  await registerBudContentRoutes(server, { repository: () => repository, changes: () => changes });
  const api = async (method: "GET" | "PUT" | "POST", url: string, payload?: unknown) => {
    const response = await server.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are read loosely in assertions
    return { status: response.statusCode, body: response.json() as Record<string, any> };
  };
  const base = `/api/buds/${bud}/content`;

  const overview = await api("GET", base);
  const head = await repository.head(bud);
  assert.equal(overview.status, 200);
  assert.deepEqual([overview.body.commit, overview.body.bud_md], [head, "Use pnpm.\nBe brief and kind.\n"]);
  assert.deepEqual(overview.body.skills.map((skill: { name: string }) => skill.name), ["deploy", "left", "right"]);
  assert.deepEqual(overview.body.files[0], { path: "BUD.md", size: 29, executable: false });
  const untouched = (await api("GET", `/api/buds/${otherBud}/content`)).body;
  assert.deepEqual([untouched.commit, untouched.bud_md, untouched.files, untouched.skills], [null, "", [], []]);
  // Every Bud has the built-in skills, whatever it has written itself.
  assert.deepEqual(untouched.built_in_skills.map((entry: { name: string; replaced: boolean }) => [entry.name, entry.replaced]),
    [["app-data", false], ["automations", false], ["browser", false], ["contacts", false], ["delegation", false], ["frontend", false], ["health", false], ["location", false], ["places", false], ["research", false], ["web-view", false]]);
  assert.deepEqual(overview.body.skills.find((entry: { name: string }) => entry.name === "deploy"),
    { name: "deploy", description: "Deploy the app.", valid: true, problem: null, files: ["skills/deploy/SKILL.md"] });

  assert.equal((await api("GET", `${base}/file?path=skills/deploy/SKILL.md`)).body.content.split("\n")[1], "name: deploy");
  assert.equal((await api("GET", `${base}/file?path=BUD.md&commit=${c1}`)).body.content, "Use pnpm.\nBe brief.\n");
  assert.equal((await api("GET", `${base}/file?path=nope.md`)).status, 404);
  assert.equal((await api("GET", `${base}/file`)).status, 400);
  assert.equal((await api("GET", `${base}/file?path=BUD.md&commit=${"0".repeat(40)}`)).status, 404);

  // The owner edits against the commit they saw.
  const edit = await api("PUT", base, { expected_commit: head, changes: [
    { path: "BUD.md", content: "Use pnpm.\nBe brief and kind.\nAsk before deploying.\n" },
    { path: "skills/left/SKILL.md", content: null },
    { path: "skills/deploy/run.sh", content: "#!/bin/sh\necho deploy\n", executable: true }] });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.deepEqual(edit.body.changed_paths, ["BUD.md", "skills/deploy/run.sh", "skills/left/SKILL.md"]);
  assert.equal(edit.body.parent, head);
  assert.equal((await repository.listFiles(bud)).find(file => file.path === "skills/deploy/run.sh")!.mode, "100755");
  // Editing against content that has since changed is refused with the current commit, and writes nothing.
  const conflict = await api("PUT", base, { expected_commit: head, changes: [{ path: "BUD.md", content: "overwrite\n" }] });
  assert.deepEqual([conflict.status, conflict.body], [409, { error: "stale_commit", commit: edit.body.commit }]);
  assert.equal((await api("PUT", base, { expected_commit: null, changes: [{ path: "BUD.md", content: "overwrite\n" }] })).status, 409);
  assert.equal(await repository.head(bud), edit.body.commit);
  for (const bad of [
    { expected_commit: edit.body.commit, changes: [{ path: "README.md", content: "x" }] },
    { expected_commit: edit.body.commit, changes: [{ path: "BUD.md", content: "x".repeat(BUD_MD_MAX_BYTES + 1) }] },
    { expected_commit: edit.body.commit, changes: [{ path: "BUD.md", content: "Use pnpm.\nBe brief and kind.\nAsk before deploying.\n" }] },
    { expected_commit: edit.body.commit, changes: [{ path: "BUD.md", content: "x", executable: true }] },
    { expected_commit: edit.body.commit, changes: [] },
    { changes: [{ path: "BUD.md", content: "x" }] },
    { expected_commit: "main", changes: [{ path: "BUD.md", content: "x" }] },
  ]) assert.equal((await api("PUT", base, bad)).status, 400, JSON.stringify(bad).slice(0, 120));
  assert.equal(await repository.head(bud), edit.body.commit);

  // The changelog names who or what made each change. A thread is named only while it exists.
  const log = await api("GET", `${base}/log?limit=3`);
  assert.equal(log.status, 200);
  assert.deepEqual(log.body.commits.map((entry: Entry) => [entry.actor, entry.summary, entry.thread?.title ?? null]), [
    ["user", "Edit BUD.md, skills/left/SKILL.md, skills/deploy/run.sh", null],
    ["agent", "Tidy up", "Setting up"],
    ["agent", "Late skill", "Setting up"],
  ]);
  assert.equal(log.body.commits[0].commit, edit.body.commit);
  assert.ok(log.body.next_before);
  // Paging reaches the first change and then stops.
  const all = [...log.body.commits];
  for (let before = log.body.next_before; before;) {
    const page = await api("GET", `${base}/log?limit=4&before=${before}`);
    all.push(...page.body.commits);
    before = page.body.next_before;
  }
  assert.equal(all.length, (await repository.log(bud, { limit: 100 })).length);
  assert.deepEqual(all.slice(-2).map((entry: Entry) => [entry.actor, entry.summary, entry.thread?.title ?? null]),
    [["agent", "Add a deploy skill", "Setting up"], ["agent", "Prefer pnpm", "Setting up"]]);
  assert.deepEqual(all.at(-1).thread, { thread_id: threadId, title: "Setting up" });
  // The sibling thread's change names that thread.
  assert.equal(all.find((entry: Entry) => entry.summary === "Right").thread.title, "Fixture");
  await database.update(schema.threadTable).set({ deletedAt: new Date() }).where(eq(schema.threadTable.threadId, threadId));
  assert.equal((await api("GET", `${base}/commits/${c1}`)).body.thread, null);

  const diff = await api("GET", `${base}/commits/${c2}`);
  assert.equal(diff.status, 200);
  assert.deepEqual(diff.body.files.map((file: { path: string; status: string }) => [file.path, file.status]), [["BUD.md", "modified"], ["skills/deploy/SKILL.md", "added"]]);
  assert.match(diff.body.files[0].patch, /-Be brief\.\n\+Be brief and kind\./);
  assert.equal((await api("GET", `${base}/commits/${"0".repeat(40)}`)).status, 404);
  assert.equal((await api("GET", `${base}/commits/main`)).status, 404);

  // Restore an earlier version; it is a new commit and can itself be undone.
  const restore = await api("POST", `${base}/restore`, { commit: c1, expected_commit: edit.body.commit });
  assert.equal(restore.status, 200, JSON.stringify(restore.body));
  assert.equal((await api("GET", base)).body.bud_md, "Use pnpm.\nBe brief.\n");
  assert.deepEqual((await api("GET", base)).body.skills, []);
  const restored = (await api("GET", `${base}/log?limit=1`)).body.commits[0];
  assert.deepEqual([restored.actor, restored.restores, restored.commit], ["user", c1, restore.body.commit]);
  assert.equal((await api("POST", `${base}/restore`, { commit: c1, expected_commit: edit.body.commit })).status, 409);
  assert.equal((await api("POST", `${base}/restore`, { commit: c1, expected_commit: restore.body.commit })).status, 400, "already that version");
  assert.equal((await api("POST", `${base}/restore`, { commit: "0".repeat(40), expected_commit: restore.body.commit })).status, 404);
  assert.equal((await api("POST", `${base}/restore`, { commit: edit.body.commit, expected_commit: restore.body.commit })).status, 200);
  assert.equal((await api("GET", base)).body.skills.length, 2);

  // Another user's Bud is not found on every route, and nothing of it is read or written.
  const strangerContent = await changes.change({ budId: strangerBud, owner: stranger, attribution: { actor: "user", userId: stranger },
    expectedParent: null, changes: [{ path: "BUD.md", content: "private\n" }], summary: "Private" });
  const theirs = `/api/buds/${strangerBud}/content`;
  for (const [method, url, payload] of [
    ["GET", theirs], ["GET", `${theirs}/file?path=BUD.md`], ["GET", `${theirs}/log`], ["GET", `${theirs}/commits/${strangerContent.commit}`],
    ["PUT", theirs, { expected_commit: strangerContent.commit, changes: [{ path: "BUD.md", content: "taken\n" }] }],
    ["POST", `${theirs}/restore`, { commit: strangerContent.commit, expected_commit: strangerContent.commit }],
  ] as const) {
    const response = await api(method, url, payload);
    assert.deepEqual([response.status, response.body], [404, { error: "bud_not_found" }], `${method} ${url}`);
  }
  assert.equal(await repository.readFile(strangerBud, "BUD.md"), "private\n");
  // Nor can the owner reach the stranger's commit through their own Bud.
  assert.equal((await api("GET", `${base}/commits/${strangerContent.commit}`)).status, 404);
  assert.equal((await api("GET", `${base}/file?path=BUD.md&commit=${strangerContent.commit}`)).status, 404);
  assert.equal((await api("POST", `${base}/restore`, { commit: strangerContent.commit, expected_commit: await repository.head(bud) })).status, 404);
  // The acceptance function refuses on its own, whoever calls it.
  await assert.rejects(changes.change({ budId: strangerBud, owner, attribution: { actor: "user", userId: owner }, expectedParent: strangerContent.commit,
    changes: [{ path: "BUD.md", content: "taken\n" }], summary: "x" }), /No such Bud/);
  await assert.rejects(changes.patch({ budId: strangerBud, owner, attribution: { actor: "user", userId: owner },
    patch: patch("*** Delete File: BUD.md"), summary: "x" }), /No such Bud/);
  await assert.rejects(changes.restore({ budId: strangerBud, owner, attribution: { actor: "user", userId: owner },
    to: strangerContent.commit, expectedParent: strangerContent.commit }), /No such Bud/);

  // Signed out: nothing is read.
  signedIn = null;
  for (const [method, url] of [["GET", base], ["GET", `${base}/log`], ["PUT", base], ["POST", `${base}/restore`]] as const) {
    assert.equal((await api(method, url, method === "GET" ? undefined : {})).status, 401, `${method} ${url}`);
  }
});
