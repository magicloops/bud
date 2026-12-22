import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { and, eq } from "drizzle-orm";
import { chmod, readFile, readdir, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";

// Mirror trees are read-only. Restore directory permissions only in the
// test's private base, after its daemon has exited, without following links.
export async function removeSmokeBase(dir: string) {
  async function unlock(root: string) {
    await chmod(root, 0o700);
    for (const entry of await readdir(root,{withFileTypes:true})) {
      if (entry.isDirectory()) await unlock(path.join(root,entry.name));
    }
  }
  if (process.env.SMOKE_SKILL === "1" || process.env.SMOKE_CONTENT === "1") await unlock(dir);
  await rm(dir, {recursive:true, force:true});
}

// Opt in so the transport smokes can still run against earlier daemon releases.
// A real redirected file and exit code cannot be satisfied by PTY input echo.
type SecondMachine = (context: {threadId: string; ownerUserId: string; invocationId: string}, budId: string, commit: string) => Promise<void>;

export async function verifyTerminalCli(
  manager: TerminalSessionManager, session: { sessionId: string; handle: string | null },
  dir: string, userId: string, machine: string, second?: SecondMachine,
): Promise<void> {
  if (process.env.SMOKE_CLI !== "1") return;
  const file = path.join(dir, session.sessionId + ".json");
  const quoted = "'" + file.replaceAll("'", "'\\''") + "'";
  const nextTurn = file + ".next";
  let advance: (() => Promise<void>) | undefined;
  async function run(commandLine: string) {
    const command = `(${commandLine}) >${quoted} 2>${quoted}.err; echo $? >${quoted}.done\n`;
    const sent = await manager.sendInput(session.sessionId, Buffer.from(command), { source: "system", userId });
    if (!sent.ok) throw new Error("CLI input failed");
    const deadline = Date.now() + (commandLine.includes("browser exec") || commandLine.includes("smoke-content-cli.py") ? 70_000 : 12_000);
    for (;;) {
      if (advance && commandLine.includes("smoke-content-cli.py") &&
          await readFile(nextTurn).then(() => true, () => false)) {
        await advance();
        await unlink(nextTurn);
      }
      const exit = (await readFile(file + ".done", "utf8").catch(() => "")).trim();
      if (exit === "0") break;
      if (exit) throw new Error(`CLI failed (${exit}): ${await readFile(file + ".err", "utf8")}`);
      if (Date.now() >= deadline) throw new Error("timed out waiting for CLI output");
      await sleep(50);
    }
    await unlink(file + ".done");
    return JSON.parse(await readFile(file, "utf8"));
  }
  // ensureSession can finish before a surviving holder has reattached.
  // Wait for the new service binding without resubmitting any command.
  const { db } = await import("../db/client.js");
  const { terminalCliBindingTable: bindings } = await import("../db/schema.js");
  const deadline = Date.now() + 10_000;
  while (!(await db.select().from(bindings).where(eq(bindings.sessionId, session.sessionId))).length) {
    if (Date.now() >= deadline) throw new Error("CLI attachment was never acknowledged");
    await sleep(25);
  }
  const idle = await run("bud context --json");
  if (idle.terminal !== session.handle) throw new Error("Incorrect idle terminal");
  await inTurn(session.sessionId, userId, async (threadId, rotate) => {
    advance = rotate;
    const context = await run(`bud context --json >${quoted}.parallel & p=$!; bud context --json && wait "$p"`);
    const sibling = JSON.parse(await readFile(file + ".parallel", "utf8"));
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(context.request_id) || sibling.request_id === context.request_id || sibling.terminal !== session.handle) {
      throw new Error("Parallel requests need distinct IDs on the same terminal");
    }
    const receipt = await run(`bud receipt ${context.request_id} --json`);
    if (receipt.request_id !== context.request_id || receipt.operation !== "context" || receipt.state !== "completed") {
      throw new Error("Incorrect CLI receipt");
    }
    if (context.machine !== machine || context.terminal !== session.handle || !context.available) {
      throw new Error("CLI returned the wrong terminal context");
    }
    const inventory = await run("bud thread list-buds --json");
    if (inventory.kind !== "thread" || inventory.operation !== "list-buds" ||
        inventory.buds.filter((bud: { this_bud: boolean }) => bud.this_bud).length !== 1) {
      throw new Error("Incorrect delegation inventory");
    }
    const helper = await verifyContent(threadId, userId, run, nextTurn, second);
    await verifyWebViews(threadId, userId, run, helper);
    if (process.env.SMOKE_CLI_BROWSER === "1") await verifyBrowser(threadId, userId, run, quoted);
    return context.request_id;
  });
}

// The transports import this helper before setting their dev enrollment
// variables. Load service configuration only after the gateway is running.
async function inTurn(sessionId: string, owner: string, probe: (threadId: string, advance: () => Promise<void>) => Promise<string>) {
  const { db } = await import("../db/client.js");
  const { config } = await import("../config.js");
  if (!owner.startsWith("smoke-user-") || !["localhost","127.0.0.1","[::1]"].includes(new URL(config.databaseUrl).hostname)) {
    throw new Error("Use an isolated local database and a synthetic smoke owner");
  }
  const { authUserTable, agentInvocationTable, messageTable, terminalCliActionTable, terminalCliBindingTable, proxiedSiteTable } =
    await import("../db/schema.js");
  const { TerminalCliRuntime } = await import("../agent/terminal-cli-runtime.js");
  const gateway = new TerminalCliRuntime(randomUUID(), () => { throw new Error("gateway runtime failed"); });
  const [binding] = await db.select().from(terminalCliBindingTable).where(eq(terminalCliBindingTable.sessionId, sessionId));
  if (binding?.createdByUserId !== owner) throw new Error("Unexpected CLI owner");
  const { threadId, budId } = binding;
  const id = randomUUID(), workerId = randomUUID(), inputMessageId = randomUUID();
  const nextId = randomUUID(), nextMessage = randomUUID();
  await gateway.start();
  try {
    await db.transaction(async tx => {
      await tx.insert(authUserTable).values({ id: owner, name: "Smoke", emailVerified: false, email: owner + "@example.invalid" });
      await tx.insert(messageTable).values({ threadId, messageId: inputMessageId, clientId: randomUUID(), role: "user",
        createdByUserId: owner, content: "CLI smoke" });
      await tx.insert(agentInvocationTable).values({ threadId, budId, id, inputMessageId, turnId: randomUUID(), workerId,
        origin: "human", idempotencyKey: id, model: process.env.SMOKE_CLI_BROWSER === "1" ? "gpt-5.6-luna" : "fixture", reasoningEffort: "low", status: "running",
        reservesThread: true, fence: 1, leaseExpiresAt: new Date(Date.now() + 60_000), createdByUserId: owner });
    });
    try {
      const child = fork(new URL(import.meta.url), ["--smoke-worker", workerId, id, owner], { execArgv: ["--import", "tsx"] });
      const exited = once(child, "exit");
      try {
        await once(child, "message", { signal: AbortSignal.timeout(10_000) });
        const requestId = await probe(threadId, async () => {
          await db.transaction(async tx => {
            await tx.update(agentInvocationTable).set({status: "succeeded", reservesThread: false,
              workerId: null, leaseExpiresAt: null}).where(eq(agentInvocationTable.id, id));
            await tx.insert(messageTable).values({threadId, messageId: nextMessage, clientId: randomUUID(), role: "user",
              createdByUserId: owner, content: "Continue CLI smoke"});
            await tx.insert(agentInvocationTable).values({threadId, budId, id: nextId, inputMessageId: nextMessage,
              turnId: randomUUID(), workerId, origin: "human", idempotencyKey: nextId, model: "fixture",
              reasoningEffort: "low", status: "running", reservesThread: true, fence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000), createdByUserId: owner});
          });
        });
        const [action] = await db.select().from(terminalCliActionTable).where(eq(terminalCliActionTable.requestId, requestId));
        if (action?.invocationId !== id || action.workerId !== workerId) throw new Error("CLI bypassed its worker");
      } finally {
        child.kill();
        await exited;
      }
    } finally {
      if (process.env.SMOKE_CLI_BROWSER === "1") {
        const { browserSessionTable, browserResourceTable } = await import("../db/schema.js");
        await db.delete(browserSessionTable).where(eq(browserSessionTable.createdByUserId, owner));
        await db.delete(browserResourceTable).where(eq(browserResourceTable.createdByUserId, owner));
      }
      await db.delete(agentInvocationTable).where(eq(agentInvocationTable.id, nextId));
      await db.delete(messageTable).where(eq(messageTable.messageId, nextMessage));
      await db.delete(agentInvocationTable).where(eq(agentInvocationTable.id, id));
      await db.delete(messageTable).where(eq(messageTable.messageId, inputMessageId));
      await db.delete(proxiedSiteTable).where(eq(proxiedSiteTable.createdByUserId, owner));
      await db.delete(authUserTable).where(eq(authUserTable.id, owner));
    }
  } finally {
    await gateway.stop();
    await db.delete(terminalCliActionTable).where(eq(terminalCliActionTable.sessionId, sessionId));
  }
}

if (process.send && process.argv[2] === "--smoke-worker") {
  const { TerminalCliRuntime } = await import("../agent/terminal-cli-runtime.js");
  const runtime = new TerminalCliRuntime(process.argv[3], () => { throw new Error("worker failed"); });
  await runtime.start();
  if (process.env.SMOKE_CLI_BROWSER === "1") {
    const { InvocationRepository } = await import("../agent/invocation-repository.js");
    const { duringTerminal } = await import("../agent/terminal-cli-runtime.js");
    const repo = new InvocationRepository();
    const lease = { id: process.argv[4], createdByUserId: process.argv[5], workerId: process.argv[3], fence: 1 };
    const boundary = { callId: randomUUID(), tool: "terminal.send", clientId: randomUUID() };
    await repo.recordAction(lease, boundary.callId, boundary.tool);
    void duringTerminal(lease.id, sent => new Promise<void>(resolve => sent(resolve)), () => repo.parkTerminalCliWait(lease, boundary));
  }
  process.on("disconnect", () => process.exit());
  process.send("ready");
}

// Reconnect can fetch an existing head before the terminal probe runs.
export async function startSmokeMirror() {
  if (process.env.SMOKE_CONTENT !== "1" && process.env.SMOKE_SKILL !== "1") return;
  const {registerMirrorRoutes} = await import("../bud-content/mirror.js");
  const {config} = await import("../config.js");
  const server = (await import("fastify")).default();
  registerMirrorRoutes(server);
  const url = new URL(config.betterAuthUrl);
  await server.listen({host: "127.0.0.1", port: Number(url.port)});
  return server;
}

async function verifyContent(threadId: string, owner: string, run: (line: string) => Promise<Record<string, unknown>>, nextTurn: string, second?: SecondMachine) {
  if (process.env.SMOKE_CONTENT === "1") {
    const script = fileURLToPath(new URL("./smoke-content-cli.py", import.meta.url));
    const result = await run("python3 '" + script.replaceAll("'", "'\\''") + "' '" + nextTurn.replaceAll("'", "'\\''") + "'");
    if (result.verified !== true) throw Error("Content publication failed");
  }
  if (process.env.SMOKE_SKILL === "1") return await verifySkill(threadId, owner, run, second);
}

async function verifySkill(threadId: string, owner: string, run: (line: string) => Promise<Record<string, unknown>>, second?: SecondMachine) {
  const {db} = await import("../db/client.js");
  const {agentInvocationTable,threadTable} = await import("../db/schema.js");
  const {BudToolExecutor} = await import("../agent/bud-tool-executor.js");
  const {InvocationRepository} = await import("../agent/invocation-repository.js");
  const [turn] = await db.select().from(agentInvocationTable).where(and(
    eq(agentInvocationTable.threadId,threadId), eq(agentInvocationTable.status,"running")));
  const tools = new BudToolExecutor();
  const load = async (name = "probe") => {
    const result = await tools.execute({threadId, ownerUserId:owner, invocationId:turn!.id},
      {type:"tool_call", tool:"skill_load",args:{name},callId:randomUUID()});
    if (!result.payload.ready) throw Error("Mirror unavailable " + JSON.stringify(result.payload));
    return result.payload;
  };
  const [other] = await db.insert(threadTable).values({budId:turn!.budId,createdByUserId:owner}).returning();
  try {
    const add = async (file:string) => {
      const source = await readFile(new URL("../../../plan/skills-and-cli/preview/"+file,import.meta.url),"utf8");
      return "*** Add File: skills/preview/"+file+"\n"+source.trimEnd().split("\n").map(line=>"+"+line).join("\n");
    };
    const result=await tools.execute({threadId,ownerUserId:owner,invocationId:turn!.id},
      {type:"tool_call",tool:"bud_apply_patch",args:{summary:"Preview",patch:["*** Begin Patch",await add("SKILL.md"),
        await add("preview.py"),
        "*** Add File: skills/probe/SKILL.md","+---","+name: probe","+description: Check this revision",
        "+metadata: { requires: sh, bud-cli: context }","+---","+Run version.sh",
        "*** Add File: skills/probe/version.sh","+echo '{\"version\":\"A\"}'","*** End Patch"].join("\n")},callId:randomUUID()});
    if (!result.result.ok) throw Error(result.summary);
    const a = await load();
    const edit = await new InvocationRepository().admit({ owner, threadId: other!.threadId, origin: "human", idempotencyKey: randomUUID(),
      clientId: randomUUID(), text: "Edit the skill", model: "fixture", reasoningEffort: "low" });
    const changed = await tools.execute({threadId:other!.threadId,ownerUserId:owner,invocationId:edit.invocation.id},
      {type:"tool_call",tool:"bud_apply_patch",callId:randomUUID(),args:{summary:"Revision B",
        patch:"*** Begin Patch\n*** Update File: skills/probe/version.sh\n-echo '{\"version\":\"A\"}'\n+echo '{\"version\":\"B\"}'\n*** End Patch"}});
    if (!changed.result.ok) throw Error(changed.summary);
    const b = await load();
    if(a.commit===b.commit || (await run("sh "+a.root_in_terminal+"/version.sh")).version!=="A" ||
        (await run("sh "+b.root_in_terminal+"/version.sh")).version!=="B") throw Error("Lost pinned revision");
    await second?.({threadId, ownerUserId: owner, invocationId: turn!.id}, turn!.budId, String(b.commit));
    return "python3 " + (await load("preview")).root_in_terminal + "/preview.py";
  } finally {
    await db.delete(agentInvocationTable).where(eq(agentInvocationTable.threadId,other!.threadId));
    await db.delete(threadTable).where(eq(threadTable.threadId,other!.threadId));
  }
}

async function verifyWebViews(threadId: string, owner: string, run: (line: string) => Promise<Record<string, unknown>>, helper?:string) {
  const { subscribeWebViews } = await import("../agent/terminal-cli-runtime.js");
  const { webViewNotice } = await import("../agent/web-view-cli.js");
  const notices = new Set<string>();
  const unsubscribe = subscribeWebViews(threadId, id => notices.add(id));
  const server = createServer((request, response) => response.end(request.url === "/dashboard" ? "dashboard" : "other"));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing app address");
    const { port } = address;
    const check = (candidate: number) => run(`python3 -c 'import json,subprocess
r=subprocess.run(["bud","web-view","list","--port","${candidate}","--json"],capture_output=True)
print(json.dumps({"safe":r.returncode==0 and json.loads(r.stdout)["proxied_sites"]==[], "code":json.loads(r.stderr)["code"] if r.returncode else None}))'`.replaceAll("\n", ";"));
    const empty = await check(port);
    if (process.env.SMOKE_GRPC_DATA_MODE === "control-fallback" && process.env.GRPC_CONTROL_ENABLED === "true") {
      const failed = await run(`bud web-view open ${port} --json 2>&1; test $? -eq 4`);
      if (empty.safe || empty.code !== "machine_offline" || failed.code !== "machine_offline" || notices.size > 0)
        throw new Error("Expected an unavailable HTTP carrier");
      return;
    }
    if (!empty.safe || (await check(0)).safe) throw new Error("Unsafe CLI port check");
    const url = `http://localhost:${port}/dashboard#today`;
    if (helper) {
      const ports = await run("printf '%s\\n' "+port+" "+(port-1)+" | "+helper+" check");
      if (!Array.isArray(ports) || ports.length!==2 || ports[0].saved.length) throw Error("Incomplete port check");
    }
    const opened = helper ? await run(helper+" show '"+url+"' --expect dashboard") : await run(`python3 -c 'import subprocess; subprocess.run(["bud","web-view","open","${url}","--title","Dashboard","--json"],check=True)'`);
    const id = String(opened.request_id);
    for (let i = 0; !notices.has(id) && i < 100; i++) await sleep(10);
    const notice = await webViewNotice(threadId, owner, id);
    if (!notices.has(id) || notice?.action !== "open" || opened.local_url !== url ||
        !(opened.web_view as { view_url: string }).view_url.endsWith("/dashboard#today")) throw new Error("Missing committed web view");
    if ((await check(port)).safe) throw new Error("Saved port was reported safe");
    const again = await run(`bud web-view open ${port} --json`);
    if (!again.reused || (again.proxied_site as { proxied_site_id: string }).proxied_site_id !== notice.proxied_site_id)
      throw new Error("Port-only open did not reuse the saved host");
    const closed = await run("bud web-view close --json");
    if (!closed.detached || closed.disabled) throw new Error("CLI detach changed the site");
    const closeId = String(closed.request_id);
    for (let i = 0; !notices.has(closeId) && i < 100; i++) await sleep(10);
    if (!notices.has(closeId) || (await webViewNotice(threadId, owner, closeId))?.action !== "detach")
      throw new Error("Missing committed detach");
    const disabled = await run(`bud web-view disable ${notice.proxied_site_id} --json`);
    if (!disabled.disabled || disabled.detached || disabled.proxied_site_id !== notice.proxied_site_id)
      throw new Error("Explicit disable returned the wrong site");
    const receipt = await run(`bud receipt ${disabled.request_id} --json`);
    if (receipt.operation !== "web_view.disable" || receipt.state !== "completed")
      throw new Error("Missing disable receipt");
    if ((await check(port)).safe) throw new Error("Disabled site was omitted from port history");
    if (await (await fetch(`http://127.0.0.1:${port}/dashboard`)).text() !== "dashboard") throw new Error("Server changed");
  } finally {
    unsubscribe();
    server.close();
  }
}

async function verifyBrowser(threadId: string, owner: string, run: (line: string) => Promise<Record<string, unknown>>, file: string) {
  const { config } = await import("../config.js");
  const { db } = await import("../db/client.js");
  const { agentInvocationTable } = await import("../db/schema.js");
  const { registerCliBrowser, takeBrowserCliImages } = await import("../agent/browser-cli.js");
  const { BrowserCellExecutor } = await import("../agent/browser-tool-executor.js");
  const { BrowserBroker } = await import("../browser/broker.js");
  const { registerAgentCaptures } = await import("../browser/agent-capture.js");
  const { hydrateBrowserImages } = await import("../browser/image-artifacts.js");
  const { hydratedImageIds } = await import("../browser/image-references.js");
  const { OpenAIProvider, providerRegistry } = await import("../llm/index.js");
  const { default: Fastify } = await import("fastify");
  const [lease] = await db.select().from(agentInvocationTable).where(eq(agentInvocationTable.threadId, threadId));
  if (!lease.workerId || lease.createdByUserId !== owner) throw Error("Missing fixture lease");
  const identity = { id: lease.id, workerId: lease.workerId, fence: lease.fence };
  const server = Fastify({ forceCloseConnections: true });
  const broker = new BrowserBroker();
  const unregister = registerCliBrowser(new BrowserCellExecutor(broker));
  try {
    // Local capability lookup only. No provider request.
    providerRegistry.register(new OpenAIProvider("fixture-key"));
    await registerAgentCaptures(server);
    server.get("/", (_req, reply) => reply.type("text/html").send("<title>Bud fixture</title><h1>CLI dashboard</h1>"));
    const base = new URL(config.betterAuthUrl);
    if (base.hostname !== "127.0.0.1" || !base.port) throw Error("Expected temporary capture server");
    await server.listen({host: base.hostname, port: Number(base.port)});
    const code = `var tab = await browser.tabs.open("${base.href}"); console.log(await tab.title());`;
    const opened = await run(`printf '%s' '${code}' | bud browser exec --file - --json`);
    if (!(opened.data as { text: string }).text.includes("Bud fixture")) throw Error("Missing browser title");
    const large = await run("printf '%s' '\"x\".repeat(6000)' | bud browser exec --file - --json");
    if ((large.data as { text: string }).text.length < 6000) throw Error("Large CLI response lost");
    const padded = await run(`python3 -c 'print(" " * 64000 + "42")' | bud browser exec --file - --json`);
    if (!(padded.data as { text: string }).text.includes("42")) throw Error("Large CLI source lost");
    const failed = await run(`printf '%s' 'throw Error("fixture failure")' | bud browser exec --file - --json 2>&1; test $? -eq 6`);
    if (!(failed.data as { error: string }).error.includes("fixture failure") || failed.outcome !== "unknown")
      throw Error("Missing partial cell failure diagnostic");
    const shot = await run(`printf '%s' 'await repl.emitImage(await tab.screenshot())' >${file}.js && bud browser exec --file ${file}.js --json`);
    const images = (shot.data as { images: { id: string }[] }).images;
    if (images.length !== 1 || JSON.stringify(shot).length > 2048) throw Error("Expected one screenshot reference");
    const take = () => db.transaction(tx => takeBrowserCliImages(tx, identity, threadId, owner));
    await db.transaction(async tx => {
      if ((await takeBrowserCliImages(tx, { ...identity, fence: identity.fence + 1 }, threadId, owner)).length)
        throw Error("Stale lease received an image");
      if ((await takeBrowserCliImages(tx, identity, threadId, "different-owner")).length)
        throw Error("Different owner received an image");
    });
    const refs = await take();
    if (refs[0]?.request_id !== shot.request_id || refs[0]?.id !== images[0].id || (await take()).length)
      throw Error("Expected a single attachment");
    const messages: import("../llm/types.js").CanonicalMessage[] = [{ role: "user", content: [{
      type: "tool_result", tool_use_id: "terminal", content: JSON.stringify({tool:"terminal.send",browser_cli_images:refs}),
    }] }];
    const hydrated = await hydrateBrowserImages(messages, { threadId, ownerUserId: owner, machineId: null }, true);
    if (hydratedImageIds(messages).length !== 1 || !Array.isArray(hydrated[0].content) ||
      hydrated[0].content.filter(block => block.type === "image").length !== 1) throw Error("Missing provider image");
    const receipt = await run(`bud receipt ${shot.request_id} --json`);
    if (receipt.state !== "completed" || receipt.operation !== "browser.exec") throw Error("Missing browser receipt");
    const partial = await run(`printf '%s' 'await repl.emitImage(await tab.screenshot()); throw Error("after capture")' | bud browser exec --file - --json 2>&1; test $? -eq 6`);
    const partialRefs = await take();
    if (partial.outcome !== "unknown" || partialRefs.length !== 1 || partialRefs[0].request_id !== partial.request_id)
      throw Error("Lost partial cell evidence");
    const pending = await run('bud browser handoff --reason "Please sign in" --json 2>&1; test $? -eq 5');
    const { InvocationRepository } = await import("../agent/invocation-repository.js");
    const wait = await new InvocationRepository().pendingBrowserHandoffForThread(owner, threadId);
    if (pending.code !== "PENDING" || !pending.request_id || pending.result || wait?.invocation_id !== lease.id ||
        wait.pending_tool.args.reason !== "Please sign in" || wait.pending_tool.name !== "browser_request_handoff")
      throw Error("Missing durable browser wait or incorrect receipt");
  } finally {
    unregister();
    providerRegistry.unregister("openai");
    await broker.stop();
    await server.close();
  }
}
