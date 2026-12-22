import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { verifyTerminalCli, removeSmokeBase, startSmokeMirror } from "./smoke-terminal-cli.js";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import websocketPlugin from "@fastify/websocket";
import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";

const serviceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(serviceDir, "..");
// SMOKE_BUD_BINARY runs another daemon build, e.g. the previous release, to check a mixed-version pair.
const budBinary = process.env.SMOKE_BUD_BINARY ?? path.join(repoRoot, "bud/target/debug/bud");

const serverPort = await reservePort();
const smokeId = ulid();
const token = `smoke-token-${smokeId}`;
const userId = `smoke-user-${smokeId}`;
const deviceName = `bud-ws-terminal-smoke-${smokeId}`;
const marker = `bud-ws-terminal-smoke-${smokeId}`;
const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bud-ws-terminal-smoke-"));
if (process.env.SMOKE_SKILL === "1" || process.env.SMOKE_CONTENT === "1") {
  process.env.BLOB_STORE = "local";
  process.env.BLOB_DIR = path.join(tmpDir, "blobs");
}
if (process.env.SMOKE_CLI_BROWSER === "1" || process.env.SMOKE_SKILL === "1" || process.env.SMOKE_CONTENT === "1") {
  process.env.BETTER_AUTH_URL = `http://127.0.0.1:${await reservePort()}`;
  process.env.BUD_BROWSER_ARTIFACT_DIR = path.join(tmpDir, "captures");
}

process.env.GRPC_CONTROL_ENABLED = "false";
process.env.GRPC_DATA_ENABLED = "false";
delete process.env.BUD_GRPC_CONTROL_URL;
delete process.env.BUD_GRPC_DATA_URL;
process.env.DEV_BUD_TOKEN_BYPASS = token;
// The dev bypass enrolls the machine on behalf of this user; it must be set before config loads.
process.env.DEV_BUD_TOKEN_BYPASS_OWNER = userId;
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "warn";

const { db, pool } = await import("../db/client.js");
const { authPool } = await import("../auth/auth.js");
const {
  auditEventTable,
  budMachineTable,
  budTable,
  machineTable,
  terminalSessionOutputTable,
  threadTable,
  transportSessionTable,
} = await import("../db/schema.js");
const { TerminalEventBus } = await import("../runtime/event-bus.js");
const { TerminalSessionManager } = await import("../runtime/terminal-session-manager.js");
const {
  decodeBudEnvelopePayloadCase,
  decodeBudEnvelopePayloadEncoding,
} = await import("../proto/wire.js");
const { registerWsGateway } = await import("../ws/gateway.js");
const { sessions } = await import("../ws/session-trackers.js");

const logger = createLogger();
const events = new TerminalEventBus();
const terminalSessionManager = new TerminalSessionManager(logger as never, events);
const server = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "warn" } });
let daemon: ChildProcessWithoutNullStreams | null = null;
let machineId: string | null = null;
let budId: string | null = null;
let threadId: string | null = null;
let sessionId: string | null = null;
let stopEnvelopeCapture: (() => void) | null = null;
const daemonOutput: string[] = [];
const mirror = await startSmokeMirror();
const capturedFrames: CapturedEnvelopeFrame[] = [];

try {
  await server.register(websocketPlugin, {
    options: {
      perMessageDeflate: {
        threshold: 1024,
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
      },
    },
  });
  await registerWsGateway(server, terminalSessionManager);
  await server.listen({ port: serverPort, host: "127.0.0.1" });

  daemon = spawnBudDaemon();
  machineId = await waitForMachineId(deviceName);
  const bud = await waitForEnvelopeCapability(machineId);
  await waitForTransport(machineId, "websocket");
  await assertNoActiveTransport(machineId, "h2_grpc");
  await assertNoActiveTransport(machineId, "h2_data");
  await waitForBinarySessionTracker(machineId);
  stopEnvelopeCapture = installEnvelopeCapture(machineId, capturedFrames);
  const reconnectAudit = await waitForRegisteredReconnectAudit(machineId);

  // The bypass enrolled the machine for the smoke user and made a Bud with a
  // default grant on it. A thread talks to that Bud; its terminal opens on the
  // Bud's default machine.
  budId = await findEnrolledBudId(machineId);
  threadId = randomUUID();
  await db.insert(threadTable).values({
    threadId,
    budId,
    title: "WebSocket terminal smoke",
    createdByUserId: userId,
  });

  const ensured = await terminalSessionManager.openTerminal({ threadId, createdByUserId: userId, mode: "default" });
  if (ensured.session.machineId !== machineId) {
    throw new Error(`terminal opened on ${ensured.session.machineId}, expected the enrolled machine ${machineId}`);
  }
  sessionId = ensured.session.sessionId;
  const ensureResult = await terminalSessionManager.ensureSession(sessionId);
  if (!ensureResult.ok) {
    throw new Error(`terminal ensure failed: ${ensureResult.error ?? "unknown"}`);
  }

  await waitForSessionOutput(sessionId, {
    timeoutMs: 15_000,
    acceptAnyOutput: true,
  });
  await verifyTerminalCli(terminalSessionManager, ensured.session, tmpDir, userId, deviceName, verifySecondMachine);
  const inputResult = await terminalSessionManager.sendInput(
    sessionId,
    Buffer.from(buildMarkerCommand(marker), "utf8"),
    { source: "system", userId },
  );
  if (!inputResult.ok) {
    throw new Error(`terminal input failed: ${inputResult.error ?? "unknown"}`);
  }

  const output = await waitForSessionOutput(sessionId, {
    timeoutMs: 20_000,
    marker,
  });
  const capturedTerminalPayloads = assertCapturedTerminalBudEnvelopeTraffic(capturedFrames);
  const offlineClose = process.env.SMOKE_WS_TERMINAL_MODE === "offline-close"
    ? await runOfflineCloseCheck(machineId, threadId, sessionId)
    : null;

  console.log(JSON.stringify({
    ok: true,
    mode: "websocket",
    bud_id: machineId,
    session_id: sessionId,
    marker_found: output.includes(marker),
    output_bytes: Buffer.byteLength(output, "utf8"),
    websocket_port: serverPort,
    bud_envelope: bud.capabilities.bud_envelope,
    active_transport: "websocket",
    h2_grpc_active: false,
    h2_data_active: false,
    reconnect_audit_seen: true,
    reconnect_audit_device_session_id: reconnectAudit.deviceSessionId,
    reconnect_audit_transport_session_id: reconnectAudit.transportSessionId,
    captured_terminal_payload_cases: capturedTerminalPayloads,
    captured_terminal_binary_envelopes: true,
    ...(offlineClose ? { offline_close: offlineClose } : {}),
  }, null, 2));
} catch (err) {
  console.error("WebSocket terminal smoke failed");
  console.error(err);
  console.error("Recent daemon output:");
  console.error(daemonOutput.slice(-80).join("\n"));
  throw err;
} finally {
  if (stopEnvelopeCapture) {
    stopEnvelopeCapture();
    stopEnvelopeCapture = null;
  }
  if (sessionId) {
    await terminalSessionManager.closeSession(sessionId, "ws_terminal_smoke_complete").catch(() => undefined);
  }
  if (daemon && !daemon.killed) {
    daemon.kill("SIGTERM");
    await onceExit(daemon, 5_000).catch(() => {
      daemon?.kill("SIGKILL");
    });
  }
  await mirror?.close();
  await server.close().catch(() => undefined);
  if (machineId) {
    await db.delete(machineTable).where(eq(machineTable.machineId, machineId)).catch(() => undefined);
  }
  if (threadId) {
    await db.delete(threadTable).where(eq(threadTable.threadId, threadId)).catch(() => undefined);
  }
  if (budId) {
    await db.delete(budTable).where(eq(budTable.budId, budId)).catch(() => undefined);
  }
  await removeSmokeBase(tmpDir).catch(() => undefined);
  await pool.end().catch(() => undefined);
  await authPool.end().catch(() => undefined);
}

/**
 * The offline case, on a real daemon and real holders.
 *
 * A terminal is closed while its machine is disconnected. The daemon is then
 * started again as a fresh process, so it has no memory of the terminal. It
 * must still find the holder on disk and kill it before the service treats the
 * close as done. A second terminal on the same machine must be untouched.
 */
async function runOfflineCloseCheck(machine: string, thread: string, closing: string) {
  const { listPendingCloses } = await import("../runtime/terminal/pending-close.js");
  // Find a terminal's holder directory wherever the daemon keeps it under its base.
  const sessionDir = (session: string): string | null => {
    const walk = (dir: string, depth: number): string | null => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        if (entry.name === session && existsSync(path.join(full, "meta.json"))) return full;
        const nested = depth > 0 ? walk(full, depth - 1) : null;
        if (nested) return nested;
      }
      return null;
    };
    return walk(tmpDir, 3);
  };
  const holder = (session: string) => {
    const dir = sessionDir(session);
    if (!dir) throw new Error(`no holder directory for ${session} under ${tmpDir}`);
    const meta = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8")) as { pid: number; child_pid: number };
    return { holder: meta.pid, child: meta.child_pid, dir };
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  // A second terminal that must survive, with a marker of its own.
  const kept = await terminalSessionManager.openTerminal({ threadId: thread, createdByUserId: userId, mode: "explicit" });
  const keptEnsure = await terminalSessionManager.ensureSession(kept.session.sessionId);
  if (!keptEnsure.ok) throw new Error(`second terminal ensure failed: ${keptEnsure.error ?? "unknown"}`);
  await waitForSessionOutput(kept.session.sessionId, { timeoutMs: 15_000, acceptAnyOutput: true });
  const closingPids = holder(closing), keptPids = holder(kept.session.sessionId);
  if (!alive(closingPids.holder) || !alive(keptPids.holder)) throw new Error("holders are not running before the check");

  // Disconnect the machine abruptly: the daemon dies, its holders do not.
  daemon!.kill("SIGKILL");
  await onceExit(daemon!, 5_000);
  await waitFor(async () => (terminalSessionManager.isMachineOnline(machine as never) ? null : true),
    { timeoutMs: 15_000, label: "machine to go offline" });
  if (!alive(closingPids.holder)) throw new Error("the holder died with the daemon; nothing to check");

  // Close while offline: refused at once, owed to the machine.
  await terminalSessionManager.closeSession(closing, "grant_removed");
  const closedRow = await terminalSessionManager.getSession(closing);
  if (!closedRow?.closedAt) throw new Error("the terminal was not closed in the database");
  const owed = await listPendingCloses(machine as never);
  if (!owed.some((row) => row.sessionId === closing)) throw new Error("no pending close was recorded");
  if (!alive(closingPids.holder)) throw new Error("the holder cannot have been killed yet: the machine is offline");

  // A fresh daemon process: same identity and directories, no session memory.
  daemon = spawnBudDaemon();
  await waitForTransport(machine, "websocket");
  await waitFor(async () => ((await listPendingCloses(machine as never)).some((row) => row.sessionId === closing) ? null : true),
    { timeoutMs: 30_000, label: "the pending close to be confirmed" });

  // Inspect the machine itself.
  if (alive(closingPids.holder)) throw new Error(`holder ${closingPids.holder} is still running after the confirmed close`);
  await waitFor(async () => (alive(closingPids.child) ? null : true), { timeoutMs: 5_000, label: "the closed terminal's shell to exit" });
  if (existsSync(closingPids.dir)) throw new Error("the closed terminal's session directory was left behind");
  if (!alive(keptPids.holder)) throw new Error("the other terminal's holder was killed too");

  // The surviving terminal still works, continuing from where its output left off.
  const before = await storedOutputBytes(kept.session.sessionId);
  const reattach = await terminalSessionManager.ensureSession(kept.session.sessionId);
  if (!reattach.ok) throw new Error(`surviving terminal did not reattach: ${reattach.error ?? "unknown"}`);
  await verifyTerminalCli(terminalSessionManager, kept.session, tmpDir, userId, deviceName);
  const keptMarker = `${marker}-kept`;
  await terminalSessionManager.sendInput(kept.session.sessionId, Buffer.from(buildMarkerCommand(keptMarker), "utf8"), { source: "system", userId });
  await waitForSessionOutput(kept.session.sessionId, { timeoutMs: 20_000, marker: keptMarker });
  const after = await storedOutputBytes(kept.session.sessionId);
  if (after.duplicates > 0 || after.end <= before.end) throw new Error("the surviving terminal's byte offsets are not contiguous");
  await terminalSessionManager.closeSession(kept.session.sessionId, "ws_terminal_smoke_complete").catch(() => undefined);

  return { closed_session: closing, holder_killed: true, pending_close_cleared: true,
    surviving_session: kept.session.sessionId, surviving_output_end_before: before.end, surviving_output_end_after: after.end };
}

/** Where a terminal's stored output ends, and whether any chunk overlaps another. */
async function storedOutputBytes(session: string) {
  const rows = await db.select({ offset: terminalSessionOutputTable.byteOffset, data: terminalSessionOutputTable.data })
    .from(terminalSessionOutputTable).where(eq(terminalSessionOutputTable.sessionId, session))
    .orderBy(terminalSessionOutputTable.byteOffset);
  let end = 0, duplicates = 0;
  for (const row of rows) {
    const start = Number(row.offset);
    if (start < end) duplicates += 1;
    end = Math.max(end, start + Buffer.from(row.data).length);
  }
  return { end, duplicates };
}

async function verifySecondMachine(context: {threadId:string;ownerUserId:string;invocationId:string}, bud: string, commit:string) {
  const { BudToolExecutor } = await import("../agent/bud-tool-executor.js");
  const dir = await mkdtemp(path.join(os.tmpdir(),"b5-"));
  const name = "second-" + smokeId;
  let daemon = spawnBudDaemon(dir, name);
  let machine: string | undefined;
  let terminal: string | undefined;
  try {
    machine = await waitForMachineId(name);
    await waitForTransport(machine, "websocket");
    daemon.kill("SIGTERM");
    await onceExit(daemon,5000);
    await db.insert(budMachineTable).values({budId: bud, machineId:machine, createdByUserId:userId});
    // A grant made while disconnected must sync on hello.
    daemon = spawnBudDaemon(dir, name);
    await waitForBinarySessionTracker(machine);
    await waitForTransport(machine,"websocket");
    const {session} = await terminalSessionManager.openTerminal({threadId:context.threadId,mode:"explicit",machineId:machine,createdByUserId:userId});
    terminal = session.sessionId;
    if (!(await terminalSessionManager.ensureSession(terminal)).ok) throw Error("Second shell unavailable");
    await waitForSessionOutput(terminal,{timeoutMs:10000,acceptAnyOutput:true});
    const loaded = await new BudToolExecutor().execute(context,{type:"tool_call",tool:"skill_load",
      args:{name:"preview",terminal:session.handle},callId:randomUUID()});
    if (loaded.payload.machine!==name || loaded.payload.commit!==commit || !loaded.payload.on_machine ||
        loaded.payload.ready || !(loaded.payload.missing_cli_operations as string[]).includes("web_view.open")) {
      throw Error("Wrong readiness for the second machine");
    }
    const probe = await new BudToolExecutor().execute(context,{type:"tool_call",tool:"skill_load",
      args:{name:"probe",terminal:session.handle},callId:randomUUID()});
    if (!probe.payload.ready || probe.payload.commit!==commit) throw Error("Second machine missing script");
    const output = path.join(dir,"version");
    // The local file needs only sh. Web views must still be unavailable on this machine.
    const line = "sh " + probe.payload.root_in_terminal + "/version.sh > '" + output + "'\n";
    await terminalSessionManager.sendInput(terminal,Buffer.from(line),{source:"system",userId});
    await waitFor(async () => existsSync(output) && readFileSync(output,"utf8").includes('"B"') ? true : null,
      {timeoutMs:5000,label:"pinned second-machine script"});
    await terminalSessionManager.closeSession(terminal, "mirror_smoke");
    terminal = undefined;
    await db.delete(budMachineTable).where(and(eq(budMachineTable.machineId,machine),eq(budMachineTable.budId,bud)));
    await waitFor(async () => existsSync(path.join(dir,"buds",bud)) ? null : true,{timeoutMs:9000,label:"mirror revocation"});
  } finally {
    if (terminal) await terminalSessionManager.closeSession(terminal, "mirror_smoke").catch(()=>{});
    daemon.kill("SIGTERM");
    await onceExit(daemon,5000).catch(()=>daemon.kill("SIGKILL"));
    await removeSmokeBase(dir).catch(()=>{});
    if (machine) await db.delete(machineTable).where(eq(machineTable.machineId,machine));
  }
}

function spawnBudDaemon(base=tmpDir, name=deviceName): ChildProcessWithoutNullStreams {
  const child = spawn(budBinary, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      BUD_SERVER_URL: `ws://127.0.0.1:${serverPort}/ws`,
      BUD_ENROLLMENT_TOKEN: token,
      BUD_DEVICE_NAME: name,
      // A base of its own: the installed daemon holds the lock on the default one.
      BUD_BASE_DIR: base,
      BUD_IDENTITY_FILE: path.join(base, "identity.json"),
      BUD_TERMINAL_ENABLED: "true",
      BUD_TERMINAL_BASE_DIR: path.join(base, "terminal"),
      BUD_RECONNECT_BASE_SEC: "60",
      BUD_DEBUG: "true",
    },
  });

  child.stdout.on("data", (chunk) => daemonOutput.push(String(chunk).trimEnd()));
  child.stderr.on("data", (chunk) => daemonOutput.push(String(chunk).trimEnd()));
  return child;
}

async function waitForMachineId(name: string): Promise<string> {
  return waitFor(async () => {
    const rows = await db
      .select({ machineId: machineTable.machineId })
      .from(machineTable)
      .where(eq(machineTable.name, name))
      .orderBy(desc(machineTable.createdAt))
      .limit(1);
    return rows[0]?.machineId ?? null;
  }, { timeoutMs: 15_000, label: "bud enrollment" });
}

async function findEnrolledBudId(enrolledMachineId: string): Promise<string> {
  const [machine] = await db
    .select({ owner: machineTable.createdByUserId })
    .from(machineTable)
    .where(eq(machineTable.machineId, enrolledMachineId))
    .limit(1);
  if (machine?.owner !== userId) {
    throw new Error(`dev-enrolled machine is owned by ${machine?.owner ?? "nobody"}, expected ${userId}`);
  }
  const [grant] = await db
    .select({ budId: budMachineTable.budId, isDefault: budMachineTable.isDefault })
    .from(budMachineTable)
    .where(and(eq(budMachineTable.machineId, enrolledMachineId), eq(budMachineTable.createdByUserId, userId)))
    .limit(1);
  if (!grant?.isDefault) {
    throw new Error("dev enrollment did not create a Bud with a default grant on the machine");
  }
  return grant.budId;
}

async function waitForEnvelopeCapability(machineId: string): Promise<{ capabilities: Record<string, unknown> }> {
  return waitFor(async () => {
    const rows = await db
      .select({ capabilities: machineTable.capabilities })
      .from(machineTable)
      .where(eq(machineTable.machineId, machineId))
      .limit(1);
    const capabilities = rows[0]?.capabilities;
    if (!isRecord(capabilities)) {
      return null;
    }
    const envelope = capabilities.bud_envelope;
    if (isRecord(envelope) && envelope.version === 1 && envelope.websocket_binary === true) {
      return { capabilities };
    }
    return null;
  }, { timeoutMs: 10_000, label: "bud envelope websocket capability" });
}

async function waitForBinarySessionTracker(machineId: string): Promise<void> {
  await waitFor(async () => {
    const tracker = sessions.get(machineId);
    return tracker?.supportsEnvelopeBinary === true ? true : null;
  }, { timeoutMs: 10_000, label: "binary WebSocket session tracker" });
}

async function waitForRegisteredReconnectAudit(machineId: string): Promise<{
  auditEventId: string;
  deviceSessionId: string;
  transportSessionId: string;
}> {
  return waitFor(async () => {
    const rows = await db
      .select({
        auditEventId: auditEventTable.auditEventId,
        eventData: auditEventTable.eventData,
      })
      .from(auditEventTable)
      .where(and(
        eq(auditEventTable.machineId, machineId),
        eq(auditEventTable.eventType, "daemon.reconnect_report"),
      ))
      .orderBy(desc(auditEventTable.createdAt))
      .limit(5);
    for (const row of rows) {
      const eventData = row.eventData;
      if (!isRecord(eventData)) {
        continue;
      }
      const deviceSessionId = eventData.device_session_id;
      const transportSessionId = eventData.transport_session_id;
      if (typeof deviceSessionId === "string" && deviceSessionId.length > 0
        && typeof transportSessionId === "string" && transportSessionId.length > 0) {
        return {
          auditEventId: row.auditEventId,
          deviceSessionId,
          transportSessionId,
        };
      }
    }
    return null;
  }, { timeoutMs: 10_000, label: "reconnect report audit event with registered session ids" });
}

async function waitForTransport(machineId: string, transportKind: string): Promise<void> {
  await waitFor(async () => {
    const rows = await db
      .select({ transportSessionId: transportSessionTable.transportSessionId })
      .from(transportSessionTable)
      .where(and(
        eq(transportSessionTable.machineId, machineId),
        eq(transportSessionTable.transportKind, transportKind),
        eq(transportSessionTable.status, "active"),
      ))
      .limit(1);
    return rows.length > 0 ? true : null;
  }, { timeoutMs: 15_000, label: `${transportKind} transport` });
}

async function assertNoActiveTransport(machineId: string, transportKind: string): Promise<void> {
  const rows = await db
    .select({ transportSessionId: transportSessionTable.transportSessionId })
    .from(transportSessionTable)
    .where(and(
      eq(transportSessionTable.machineId, machineId),
      eq(transportSessionTable.transportKind, transportKind),
      eq(transportSessionTable.status, "active"),
    ))
    .limit(1);
  if (rows.length > 0) {
    throw new Error(`unexpected active ${transportKind} transport`);
  }
}

async function waitForSessionOutput(
  terminalSessionId: string,
  options: { timeoutMs: number; marker?: string; acceptAnyOutput?: boolean },
): Promise<string> {
  return waitFor(async () => {
    const rows = await db
      .select({ data: terminalSessionOutputTable.data })
      .from(terminalSessionOutputTable)
      .where(eq(terminalSessionOutputTable.sessionId, terminalSessionId))
      .orderBy(terminalSessionOutputTable.byteOffset);
    const output = Buffer.concat(rows.map((row) => Buffer.from(row.data))).toString("utf8");
    if (options.marker && output.includes(options.marker)) {
      return output;
    }
    if (options.acceptAnyOutput && output.length > 0) {
      return output;
    }
    return null;
  }, { timeoutMs: options.timeoutMs, label: options.marker ? `terminal output marker ${options.marker}` : "terminal output" });
}

async function waitFor<T>(
  fn: () => Promise<T | null>,
  options: { timeoutMs: number; label: string },
): Promise<T> {
  const started = Date.now();
  let lastErr: unknown = null;
  while (Date.now() - started < options.timeoutMs) {
    try {
      const value = await fn();
      if (value !== null) {
        return value;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${options.label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("failed to reserve TCP port"));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });
}

function buildMarkerCommand(value: string): string {
  return `printf '%s\\n' ${shellSingleQuote(value)}\n`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function onceExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("daemon did not exit after signal")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function createLogger() {
  const log = (_meta?: unknown, _message?: string) => undefined;
  return {
    info: log,
    warn: log,
    error: log,
    debug: log,
    child() {
      return this;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type CapturedEnvelopeFrame = {
  direction: "service_to_bud" | "bud_to_service";
  binary: boolean;
  payloadCase?: string;
  payloadEncoding?: "legacy_json" | "typed_fields" | "typed_frame_json";
  byteLength?: number;
  error?: string;
};

function installEnvelopeCapture(machineId: string, frames: CapturedEnvelopeFrame[]): () => void {
  const tracker = sessions.get(machineId);
  if (!tracker) {
    throw new Error(`cannot capture envelopes: no active tracker for ${machineId}`);
  }

  const socket = tracker.socket as unknown as {
    send: (...args: unknown[]) => unknown;
    on: (event: string, listener: (payload: unknown) => void) => unknown;
    off?: (event: string, listener: (payload: unknown) => void) => unknown;
    removeListener?: (event: string, listener: (payload: unknown) => void) => unknown;
  };
  const originalSend = socket.send.bind(socket);
  const capture = (direction: CapturedEnvelopeFrame["direction"], payload: unknown) => {
    const bytes = rawFrameToBuffer(payload);
    if (!bytes) {
      frames.push({ direction, binary: false });
      return;
    }
    try {
      frames.push({
        direction,
        binary: true,
        byteLength: bytes.byteLength,
        payloadCase: decodeBudEnvelopePayloadCase(bytes),
        payloadEncoding: decodeBudEnvelopePayloadEncoding(bytes),
      });
    } catch (err) {
      frames.push({
        direction,
        binary: true,
        byteLength: bytes.byteLength,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const onMessage = (payload: unknown) => capture("bud_to_service", payload);

  socket.send = (...args: unknown[]) => {
    capture("service_to_bud", args[0]);
    return originalSend(...args);
  };
  socket.on("message", onMessage);

  return () => {
    socket.send = originalSend;
    if (socket.off) {
      socket.off("message", onMessage);
      return;
    }
    socket.removeListener?.("message", onMessage);
  };
}

function assertCapturedTerminalBudEnvelopeTraffic(frames: CapturedEnvelopeFrame[]): string[] {
  const textFrames = frames.filter((frame) => !frame.binary);
  if (textFrames.length > 0) {
    throw new Error(`captured ${textFrames.length} non-binary WebSocket frames after BudEnvelope negotiation`);
  }

  const decodeFailures = frames.filter((frame) => frame.error);
  if (decodeFailures.length > 0) {
    throw new Error(`captured invalid BudEnvelope frames: ${decodeFailures.map((frame) => frame.error).join("; ")}`);
  }

  const terminalFrames = frames.filter((frame) => frame.payloadCase?.startsWith("terminal_"));
  // Terminal frames travel as `frame_json` inside their typed payload since terminal proto 0.3.
  const legacyTerminalFrames = terminalFrames.filter((frame) =>
    frame.payloadEncoding !== "typed_fields" && frame.payloadEncoding !== "typed_frame_json");
  if (legacyTerminalFrames.length > 0) {
    throw new Error(
      `captured terminal frames without typed BudEnvelope fields: ${
        legacyTerminalFrames.map((frame) => `${frame.direction}:${frame.payloadCase}:${frame.payloadEncoding}`).join(", ")
      }`,
    );
  }

  const hasTerminalEnsure = terminalFrames.some(
    (frame) => frame.direction === "service_to_bud" && frame.payloadCase === "terminal_ensure",
  );
  const hasTerminalInput = terminalFrames.some(
    (frame) => frame.direction === "service_to_bud" && frame.payloadCase === "terminal_input",
  );
  const hasTerminalOutput = terminalFrames.some(
    (frame) => frame.direction === "bud_to_service" && frame.payloadCase === "terminal_output",
  );
  if (!hasTerminalEnsure || !hasTerminalInput || !hasTerminalOutput) {
    throw new Error(
      `missing captured terminal envelope traffic: terminal_ensure=${hasTerminalEnsure}, terminal_input=${hasTerminalInput}, terminal_output=${hasTerminalOutput}`,
    );
  }

  return Array.from(
    new Set(terminalFrames.map((frame) => `${frame.direction}:${frame.payloadCase}:${frame.payloadEncoding}`)),
  ).sort();
}

function rawFrameToBuffer(payload: unknown): Buffer | null {
  if (Buffer.isBuffer(payload)) {
    return payload;
  }
  if (payload instanceof ArrayBuffer) {
    return Buffer.from(payload);
  }
  if (ArrayBuffer.isView(payload)) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (Array.isArray(payload) && payload.every(Buffer.isBuffer)) {
    return Buffer.concat(payload);
  }
  return null;
}
