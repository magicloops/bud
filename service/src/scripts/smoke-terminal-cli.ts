import { fork } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { eq } from "drizzle-orm";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";

// Opt in so the transport smokes can still run against earlier daemon releases.
// A real redirected file and exit code cannot be satisfied by PTY input echo.
export async function verifyTerminalCli(
  manager: TerminalSessionManager, session: { sessionId: string; handle: string | null },
  dir: string, userId: string, machine: string,
): Promise<void> {
  if (process.env.SMOKE_CLI !== "1") return;
  const file = path.join(dir, session.sessionId + ".json");
  const quoted = "'" + file.replaceAll("'", "'\\''") + "'";
  async function run(commandLine: string) {
    const command = `(${commandLine}) >${quoted} 2>${quoted}.err; echo $? >${quoted}.done\n`;
    const sent = await manager.sendInput(session.sessionId, Buffer.from(command), { source: "system", userId });
    if (!sent.ok) throw new Error("CLI input failed");
    const deadline = Date.now() + 12_000;
    for (;;) {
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
  await inTurn(session.sessionId, userId, async threadId => {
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
    await verifyWebViews(threadId, userId, run);
    return context.request_id;
  });
}

// The transports import this helper before setting their dev enrollment
// variables. Load service configuration only after the gateway is running.
async function inTurn(sessionId: string, owner: string, probe: (threadId: string) => Promise<string>) {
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
  await gateway.start();
  try {
    await db.transaction(async tx => {
      await tx.insert(authUserTable).values({ id: owner, name: "Smoke", emailVerified: false, email: owner + "@example.invalid" });
      await tx.insert(messageTable).values({ threadId, messageId: inputMessageId, clientId: randomUUID(), role: "user",
        createdByUserId: owner, content: "CLI smoke" });
      await tx.insert(agentInvocationTable).values({ threadId, budId, id, inputMessageId, turnId: randomUUID(), workerId,
        origin: "human", idempotencyKey: id, model: "fixture", reasoningEffort: "low", status: "running",
        reservesThread: true, fence: 1, leaseExpiresAt: new Date(Date.now() + 60_000), createdByUserId: owner });
    });
    try {
      const child = fork(new URL(import.meta.url), ["--smoke-worker", workerId], { execArgv: ["--import", "tsx"] });
      const exited = once(child, "exit");
      try {
        await once(child, "message", { signal: AbortSignal.timeout(10_000) });
        const requestId = await probe(threadId);
        const [action] = await db.select().from(terminalCliActionTable).where(eq(terminalCliActionTable.requestId, requestId));
        if (action?.invocationId !== id || action.workerId !== workerId) throw new Error("CLI bypassed its worker");
      } finally {
        child.kill();
        await exited;
      }
    } finally {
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
  process.on("disconnect", () => process.exit());
  process.send("ready");
}

// Start a real local app outside the terminal. The CLI only presents it.
// The gateway receives a committed notice independently of redirected stdout.
async function verifyWebViews(threadId: string, owner: string, run: (line: string) => Promise<Record<string, unknown>>) {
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
    const opened = await run(`python3 -c 'import subprocess; subprocess.run(["bud","web-view","open","${url}","--title","Dashboard","--json"],check=True)'`);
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
