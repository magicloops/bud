import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http, { type IncomingHttpHeaders, type Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import websocketPlugin from "@fastify/websocket";
import Fastify from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";

import type { Viewer } from "../auth/session.js";

const PROXY_STREAM_TYPE = "localhost_http_proxy";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const budBinary = path.join(repoRoot, "bud", "target", "debug", "bud");

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function reservePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to reserve TCP port")));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve(port);
        }
      });
    });
  });
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined> | T | null | undefined,
  options: { label: string; timeoutMs?: number; intervalMs?: number },
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  const suffix =
    lastError instanceof Error ? ` Last error: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${options.label}.${suffix}`);
}

type TargetRequest = {
  headers: IncomingHttpHeaders;
  method: string;
  url: string;
};

async function startTargetServer(marker: string): Promise<{
  port: number;
  requests: TargetRequest[];
  server: Server;
}> {
  const requests: TargetRequest[] = [];
  const server = http.createServer((request, response) => {
    requests.push({
      headers: request.headers,
      method: request.method ?? "GET",
      url: request.url ?? "/",
    });

    response.setHeader("content-type", "text/plain; charset=utf-8");
    response.setHeader("cache-control", "no-store");

    if (request.method === "HEAD") {
      response.statusCode = 200;
      response.end();
      return;
    }

    if (!request.url?.startsWith("/hello")) {
      response.statusCode = 404;
      response.end("not found\n");
      return;
    }

    response.statusCode = 200;
    response.write(`websocket proxy smoke ${marker}\n`);
    setTimeout(() => {
      response.end(`target path ${request.url}\n`);
    }, 25);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  assert(address && typeof address !== "string", "Target server did not bind");

  return { port: address.port, requests, server };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

function spawnBud(options: {
  deviceName: string;
  identityFile: string;
  serverPort: number;
  terminalBaseDir: string;
  token: string;
}): ChildProcessWithoutNullStreams {
  const child = spawn(budBinary, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      BUD_DEBUG: "true",
      BUD_DEVICE_NAME: options.deviceName,
      BUD_ENROLLMENT_TOKEN: options.token,
      BUD_BASE_DIR: path.dirname(options.identityFile),
      BUD_IDENTITY_FILE: options.identityFile,
      BUD_RECONNECT_BASE_SEC: "60",
      BUD_SERVER_URL: `ws://127.0.0.1:${options.serverPort}/ws`,
      BUD_TERMINAL_BASE_DIR: options.terminalBaseDir,
      BUD_TERMINAL_ENABLED: "false",
      RUST_LOG: "warn",
    },
  });

  child.stdout.on("data", (chunk) => {
    process.stdout.write(`[bud stdout] ${chunk.toString()}`);
  });
  child.stderr.on("data", (chunk) => {
    process.stderr.write(`[bud stderr] ${chunk.toString()}`);
  });

  return child;
}

async function stopBud(child: ChildProcessWithoutNullStreams | null) {
  if (!child || child.killed) {
    return;
  }

  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolve) => child.once("exit", () => resolve())),
    new Promise<void>((resolve) =>
      setTimeout(() => {
        if (!child.killed) {
          child.kill("SIGKILL");
        }
        resolve();
      }, 3_000),
    ),
  ]);
}

const serverPort = await reservePort();
const smokeId = ulid();
const token = `smoke-ws-proxy-${smokeId}`;
const smokeUserId = `smoke-ws-proxy-user-${ulid()}`;
const deviceName = `bud-ws-proxy-smoke-${smokeId}`;

process.env.GRPC_CONTROL_ENABLED = "false";
process.env.GRPC_DATA_ENABLED = "false";
delete process.env.BUD_GRPC_CONTROL_URL;
delete process.env.BUD_GRPC_DATA_URL;
process.env.PROXY_GATEWAY_ENABLED = "true";
process.env.DEV_BUD_TOKEN_BYPASS = token;
// The dev bypass enrolls the machine on behalf of this user; it must be set before config loads.
process.env.DEV_BUD_TOKEN_BYPASS_OWNER = smokeUserId;
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "warn";

const [
  { db, pool },
  { authPool },
  schema,
  { TerminalEventBus },
  { TerminalSessionManager },
  { registerWsGateway },
  { dataPlaneSessions },
] = await Promise.all([
  import("../db/client.js"),
  import("../auth/auth.js"),
  import("../db/schema.js"),
  import("../runtime/event-bus.js"),
  import("../runtime/terminal-session-manager.js"),
  import("../ws/gateway.js"),
  import("../transport/data-plane-router.js"),
]);

const {
  createProxySession,
  effectiveProxySessionState,
  getAuthorizedProxySession,
  methodAllowedForProxySession,
  resolveProxyTransportStatus,
  serializeProxyTransportStatus,
} = await import("../proxy/proxy-session.js");
const { openProxyEdgeStream } = await import("../proxy/proxy-edge.js");

const {
  auditEventTable,
  authUserTable,
  budOperationTable,
  budStreamTable,
  budMachineTable,
  budTable,
  machineTable,
  proxySessionTable,
  transportSessionTable,
} = schema;
const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bud-smoke-ws-proxy-"));
const identityFile = path.join(tmpDir, "identity.json");
const terminalBaseDir = path.join(tmpDir, "terminal");
const targetMarker = ulid();
const target = await startTargetServer(targetMarker);
const eventBus = new TerminalEventBus();
const logger = createLogger();
const terminalManager = new TerminalSessionManager(logger as never, eventBus);
const viewer: Viewer = {
  authType: "bearer",
  email: "smoke-ws-proxy@example.local",
  sessionId: null,
  userId: smokeUserId,
};

let bud: ChildProcessWithoutNullStreams | null = null;
let machineId: string | null = null;
let budId: string | null = null;
let proxySessionId: string | null = null;

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "warn" } });
app.route({
  method: ["GET", "HEAD"],
  url: "/api/proxy/:proxySessionId/*",
  async handler(request, reply) {
    const params = request.params as { proxySessionId?: string };
    const requestedProxySessionId = params.proxySessionId;
    if (!requestedProxySessionId) {
      return reply.status(400).send({ error: "missing_proxy_session" });
    }

    const session = await getAuthorizedProxySession(viewer, requestedProxySessionId);
    if (!session) {
      return reply.status(404).send({ error: "proxy_session_not_found" });
    }

    const state = effectiveProxySessionState(session);
    if (state !== "ready") {
      return reply.status(410).send({
        error: "proxy_session_not_ready",
        state,
      });
    }

    if (!methodAllowedForProxySession(session, request.method)) {
      return reply.status(405).send({ error: "method_not_allowed" });
    }

    const transportStatus = resolveProxyTransportStatus(session.machineId);
    if (!transportStatus.available) {
      return reply.status(424).send({
        error: "proxy_transport_unavailable",
        transport: serializeProxyTransportStatus(transportStatus),
      });
    }

    return openProxyEdgeStream({
      reply,
      request,
      session,
      transportStatus,
      viewer,
    });
  },
});

try {
  await app.register(websocketPlugin, {
    options: {
      perMessageDeflate: {
        threshold: 1024,
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
      },
    },
  });
  await registerWsGateway(app, terminalManager);
  await app.listen({ host: "127.0.0.1", port: serverPort });

  bud = spawnBud({
    deviceName,
    identityFile,
    serverPort,
    terminalBaseDir,
    token,
  });

  const machineRow = await waitFor(
    async () => {
      const rows = await db
        .select()
        .from(machineTable)
        .where(eq(machineTable.name, deviceName))
        .orderBy(desc(machineTable.createdAt))
        .limit(1);
      return rows[0] ?? null;
    },
    { label: "Bud enrollment" },
  );
  machineId = machineRow.machineId;

  // The bypass enrolled the machine for the smoke user and made a Bud with a default grant on it.
  assert(machineRow.createdByUserId === viewer.userId, "dev-enrolled machine is not owned by the smoke user");
  const [grant] = await db
    .select({ budId: budMachineTable.budId, isDefault: budMachineTable.isDefault })
    .from(budMachineTable)
    .where(and(eq(budMachineTable.machineId, machineId), eq(budMachineTable.createdByUserId, viewer.userId)))
    .limit(1);
  assert(grant?.isDefault, "dev enrollment did not create a Bud with a default grant on the machine");
  budId = grant.budId;

  await waitFor(
    async () => {
      const rows = await db
        .select()
        .from(transportSessionTable)
        .where(
          and(
            eq(transportSessionTable.machineId, machineId!),
            eq(transportSessionTable.transportKind, "websocket"),
            eq(transportSessionTable.status, "active"),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
    { label: "active WebSocket transport" },
  );

  await assertNoActiveTransport(machineId, "h2_grpc");
  await assertNoActiveTransport(machineId, "h2_data");

  const dataTracker = await waitFor(
    () => {
      for (const tracker of dataPlaneSessions.values()) {
        if (
          tracker.machineId === machineId &&
          tracker.transportKind === "websocket" &&
          tracker.streams.has(PROXY_STREAM_TYPE)
        ) {
          return tracker;
        }
      }
      return null;
    },
    { label: "proxy WebSocket data stream registration" },
  );

  const framesBefore = dataTracker.framesReceived;
  const bytesBefore = dataTracker.bytesReceived;

  await db.insert(authUserTable).values({
    id: viewer.userId,
    email: viewer.email ?? "smoke-ws-proxy@example.local",
    emailVerified: true,
    name: "WebSocket Proxy Smoke",
  });

  const { createOrReuseProxiedSite, CreateProxiedSiteBodySchema } = await import("../proxy/proxied-site.js");
  const { listenerState } = await import("../proxy/listener-state.js");
  const { site } = await createOrReuseProxiedSite({
    viewer, machineId, body: CreateProxiedSiteBodySchema.parse({ target_host: "127.0.0.1", target_port: target.port }),
  });
  const proxySession = await createProxySession({
    body: {
      allowed_methods: ["GET", "HEAD"],
      display_metadata: { smoke: true, transport: "websocket" },
      target_host: "127.0.0.1",
      target_port: target.port,
      ttl_seconds: 900,
    },
    machineId,
    viewer,
  });
  proxySessionId = proxySession.session.proxySessionId;

  assert(
    proxySession.transportStatus.transportKind === "websocket",
    `Expected WebSocket proxy transport, got ${proxySession.transportStatus.transportKind}`,
  );
  assert(
    proxySession.session.state === "ready",
    `Expected ready proxy session, got ${proxySession.session.state}`,
  );

  const response = await app.inject({
    headers: {
      accept: "text/plain",
      authorization: "Bearer should-not-forward",
      cookie: "session=should-not-forward",
    },
    method: "GET",
    url: `/api/proxy/${proxySessionId}/hello?marker=${targetMarker}`,
  });

  assert(
    response.statusCode === 200,
    `Expected proxy response status 200, got ${response.statusCode}: ${response.body}`,
  );
  assert(
    response.body.includes(`websocket proxy smoke ${targetMarker}`),
    "Proxy response body did not include target marker",
  );
  assert(
    response.body.includes(`/hello?marker=${targetMarker}`),
    "Proxy response body did not include target path",
  );

  const targetRequest = target.requests.find(
    (request) => request.method === "GET" && request.url.startsWith("/hello"),
  );
  assert(targetRequest, "Target HTTP server did not receive proxied GET");
  assert(
    targetRequest.headers.accept === "text/plain",
    "Proxy did not forward safe Accept header",
  );
  assert(
    targetRequest.headers.authorization === undefined,
    "Proxy forwarded Authorization header to target",
  );
  assert(
    targetRequest.headers.cookie === undefined,
    "Proxy forwarded Cookie header to target",
  );

  const headResponse = await app.inject({
    method: "HEAD",
    url: `/api/proxy/${proxySessionId}/hello?marker=${targetMarker}`,
  });
  assert(
    headResponse.statusCode === 200,
    `Expected proxy HEAD status 200, got ${headResponse.statusCode}: ${headResponse.body}`,
  );
  const headTargetRequest = await waitFor(
    () => target.requests.find(
      (request) => request.method === "HEAD" && request.url.startsWith("/hello"),
    ) ?? null,
    { label: "target proxied HEAD" },
  );
  assert(headTargetRequest, "Target HTTP server did not receive proxied HEAD");

  const durableResult = await waitFor(
    async () => {
      const operations = await db
        .select()
        .from(budOperationTable)
        .where(
          and(
            eq(budOperationTable.machineId, machineId!),
            eq(budOperationTable.operationType, PROXY_STREAM_TYPE),
          ),
        )
        .orderBy(desc(budOperationTable.createdAt))
        .limit(10);
      const succeeded = operations.filter((operation) => operation.state === "succeeded");
      if (succeeded.length < 2) {
        return null;
      }

      const streams = await db
        .select()
        .from(budStreamTable)
        .where(eq(budStreamTable.machineId, machineId!));
      const closed = streams.filter((stream) => stream.streamType === PROXY_STREAM_TYPE && stream.state === "closed");
      if (closed.length < 2) {
        return null;
      }

      return { closed, succeeded };
    },
    { label: "durable proxy operation and stream close" },
  );

  await waitFor(
    async () => {
      const [session] = await db
        .select()
        .from(proxySessionTable)
        .where(eq(proxySessionTable.proxySessionId, proxySessionId!))
        .limit(1);
      return session?.activeStreamId === null ? session : null;
    },
    { label: "proxy session active stream cleanup" },
  );

  await waitFor(
    async () => {
      const rows = await db
        .select()
        .from(auditEventTable)
        .where(
          and(
            eq(auditEventTable.machineId, machineId!),
            eq(auditEventTable.eventType, "proxy.stream_open"),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },
    { label: "proxy audit event" },
  );

  assert(
    dataTracker.framesReceived > framesBefore,
    "Proxy stream did not record inbound WebSocket data frames",
  );
  assert(
    dataTracker.bytesReceived > bytesBefore,
    "Proxy stream did not record inbound WebSocket data bytes",
  );

  const { refreshListeners } = await import("../proxy/listener-watch.js");
  const { smokePortShare, smokeVerifiedApp } = await import("./smoke-verified-app.js");
  await refreshListeners(site.machineId);
  await waitFor(() => listenerState(site) === "running", { label: "daemon listener snapshot" });
  await smokePortShare(viewer, site, targetMarker);
  await closeServer(target.server);
  await waitFor(() => listenerState(site) === "stopped", { label: "daemon listener stopped delta" });
  await smokeVerifiedApp(tmpDir, viewer, site);

  console.log(
    JSON.stringify(
      {
        active_transport: "websocket",
        body_bytes: Buffer.byteLength(response.body),
        bud_id: machineId,
        data_bytes_delta: dataTracker.bytesReceived - bytesBefore,
        data_frames_delta: dataTracker.framesReceived - framesBefore,
        h2_data_active: false,
        h2_grpc_active: false,
        mode: "websocket",
        operation_ids: durableResult.succeeded.map((operation) => operation.operationId),
        proxy_session_id: proxySessionId,
        status_codes: {
          get: response.statusCode,
          head: headResponse.statusCode,
        },
        stream_ids: durableResult.closed.map((stream) => stream.streamId),
        stream_receive_offsets: durableResult.closed.map((stream) => stream.receiveOffset).sort((a, b) => a - b),
        listener_transition: "running -> stopped",
        target_port: target.port,
        transport_kind: dataTracker.transportKind,
      },
      null,
      2,
    ),
  );
} finally {
  await stopBud(bud);
  await app.close().catch(() => undefined);
  if (target.server.listening) await closeServer(target.server).catch(() => undefined);

  if (machineId) {
    await db
      .delete(auditEventTable)
      .where(eq(auditEventTable.machineId, machineId));
    await db
      .delete(proxySessionTable)
      .where(eq(proxySessionTable.machineId, machineId));
    await db
      .delete(budStreamTable)
      .where(eq(budStreamTable.machineId, machineId));
    await db
      .delete(budOperationTable)
      .where(eq(budOperationTable.machineId, machineId));
    await db.delete(schema.proxiedSiteTable).where(eq(schema.proxiedSiteTable.machineId, machineId));
    await db.delete(machineTable).where(eq(machineTable.machineId, machineId));
  }
  if (budId) {
    await db.delete(budTable).where(eq(budTable.budId, budId));
  }
  await db.delete(schema.dataOwnerStateTable).where(eq(schema.dataOwnerStateTable.createdByUserId, viewer.userId));
  await db.delete(authUserTable).where(eq(authUserTable.id, viewer.userId));

  await rm(tmpDir, { force: true, recursive: true });
  await pool.end();
  await authPool.end();
}

async function assertNoActiveTransport(machineId: string, transportKind: string): Promise<void> {
  const rows = await db
    .select({ transportSessionId: transportSessionTable.transportSessionId })
    .from(transportSessionTable)
    .where(
      and(
        eq(transportSessionTable.machineId, machineId),
        eq(transportSessionTable.transportKind, transportKind),
        eq(transportSessionTable.status, "active"),
      ),
    )
    .limit(1);
  if (rows.length > 0) {
    throw new Error(`unexpected active ${transportKind} transport`);
  }
}

function createLogger() {
  const log = (_meta?: unknown, _message?: string) => undefined;
  return {
    child() {
      return this;
    },
    debug: log,
    error: log,
    info: log,
    warn: log,
  };
}
