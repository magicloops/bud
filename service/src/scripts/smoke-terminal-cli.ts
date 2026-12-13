import { readFile } from "node:fs/promises";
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
  const command = `bud context --json >${quoted} 2>${quoted}.err; echo $? >${quoted}.done\n`;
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
  const context = JSON.parse(await readFile(file, "utf8"));
  if (context.machine !== machine || context.terminal !== session.handle || !context.available) {
    throw new Error("CLI returned the wrong terminal context");
  }
}
