import { fork } from "node:child_process";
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
      if (Date.now() >= deadline) throw new Error("timed out waiting for bud context --json");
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
  await inTurn(session.sessionId, userId, async () => {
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
    return context.request_id;
  });
}

// The transports import this helper before setting their dev enrollment
// variables. Load service configuration only after the gateway is running.
async function inTurn(sessionId: string, owner: string, probe: () => Promise<string>) {
  const { db } = await import("../db/client.js");
  const { config } = await import("../config.js");
  if (!owner.startsWith("smoke-user-") || !["localhost","127.0.0.1","[::1]"].includes(new URL(config.databaseUrl).hostname)) {
    throw new Error("Use an isolated local database and a synthetic smoke owner");
  }
  const { authUserTable, agentInvocationTable, messageTable, terminalCliActionTable, terminalCliBindingTable } =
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
        const requestId = await probe();
        const [action] = await db.select().from(terminalCliActionTable).where(eq(terminalCliActionTable.requestId, requestId));
        if (action?.invocationId !== id || action.workerId !== workerId) throw new Error("CLI bypassed its worker");
      } finally {
        child.kill();
        await exited;
      }
    } finally {
      await db.delete(agentInvocationTable).where(eq(agentInvocationTable.id, id));
      await db.delete(messageTable).where(eq(messageTable.messageId, inputMessageId));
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
