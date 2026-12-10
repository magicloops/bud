import { subscribeTurnTimings, subscribeInvocationChanges } from "./agent/invocation-timing.js";
import { invocationEvents } from "./agent/invocation-events.js";
import { registerAccessLog } from "./access-log.js";
import { fillHostFromAuthority, httpsListenerOptions } from "./http-listener.js";
import { registerGoogleRoutes } from "./google/routes.js";
import { googleConfigured } from "./google/config.js";
import { readGoogleEncryptionKey } from "./google/credentials.js";
import { messagingConfig } from "./messaging/config.js";
import { registerMessagingRoutes } from "./messaging/routes.js";
import { MessagingWorker } from "./messaging/worker.js";
import { InitiativeSourceWorker } from "./initiative/worker.js";
import { registerNotificationPreferenceRoutes } from "./initiative/preference-routes.js";
import { retrievalAvailable } from "./web-retrieval/config.js";
import { BrowserBroker } from "./browser/broker.js";
import { BrowserMedia } from "./browser/media.js";
import { registerBrowserRoutes } from "./browser/routes.js";
import { BrowserToolExecutor } from "./agent/browser-tool-executor.js";
import { RetrievalRepository } from "./web-retrieval/repository.js";
import Fastify, { FastifyInstance, FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";
import websocketPlugin from "@fastify/websocket";
import fastifySseV2 from "fastify-sse-v2";
import { authPool, registerAuthRoutes } from "./auth/auth.js";
import { registerBudRoutes } from "./routes/buds.js";
import { registerBudContentRoutes } from "./routes/bud-content.js";
import { registerMachineRoutes } from "./routes/machines.js";
import { db, pool } from "./db/client.js";
import { config } from "./config.js";
import { registerWsGateway } from "./ws/gateway.js";
import { TerminalEventBus } from "./runtime/event-bus.js";
import { registerThreadRoutes, registerThreadTerminalRoutes } from "./routes/threads.js";
import { registerModelsRoutes } from "./routes/models.js";
import { AgentService, ThreadTitleService } from "./agent/index.js";
import { repairDanglingToolCalls } from "./agent/restart-repair.js";
import { InvocationRepository } from "./agent/invocation-repository.js";
import { InvocationWorker } from "./agent/invocation-worker.js";
import { ServiceInvocationExecutor } from "./agent/invocation-executor.js";
import { acquireInvocationMode, readInvocationSettings, verifyAutomationProposalSchema, verifyBootstrapProposalSchema } from "./invocation-startup.js";
import { initializeProviders } from "./llm/index.js";
import { TerminalSessionManager } from "./runtime/terminal-session-manager.js";
import { registerDeviceAuthRoutes } from "./routes/device-auth.js";
import { registerDeviceInstallClaimRoutes } from "./routes/device-install-claims.js";
import { registerMeRoutes } from "./routes/me.js";
import { registerProxyRoutes } from "./routes/proxy.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerProxiedSiteRoutes } from "./routes/proxied-sites.js";
import { isProxyGatewayRequest, type ProxyGatewayRequestHeaders } from "./proxy/proxied-site.js";
import { AgentRuntimeStateManager } from "./runtime/agent-runtime-state.js";
import { PushNotificationWorker } from "./notifications/index.js";
import { startGrpcControlGateway } from "./grpc/control-gateway.js";
import { startGrpcDataGateway } from "./grpc/data-gateway.js";

import { AutomationWorker } from "./personal-data/automation-worker.js";
import { registerPersonalDataRoutes } from "./personal-data/routes.js";

const SERVICE_VERSION = "0.0.1";
const CORS_METHODS = "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS";
const DEFAULT_CORS_HEADERS = "Authorization, Content-Type, Last-Event-ID";
const SHUTDOWN_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
const WEBSOCKET_SUBPROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function applyCorsHeaders(request: FastifyRequest, reply: FastifyReply): boolean {
  const origin = request.headers.origin;
  if (!origin || !config.betterAuthTrustedOrigins.includes(origin)) {
    return false;
  }

  const requestedHeaders = request.headers["access-control-request-headers"];
  reply.header("Access-Control-Allow-Origin", origin);
  reply.header("Access-Control-Allow-Credentials", "true");
  reply.header("Access-Control-Expose-Headers", "Server-Timing");
  reply.header("Access-Control-Allow-Methods", CORS_METHODS);
  reply.header(
    "Access-Control-Allow-Headers",
    typeof requestedHeaders === "string" && requestedHeaders.trim().length > 0
      ? requestedHeaders
      : DEFAULT_CORS_HEADERS,
  );
  reply.header("Vary", "Origin, Access-Control-Request-Headers");
  return true;
}

function selectProxyWebSocketSubprotocol(
  protocols: Set<string>,
  request: { headers?: ProxyGatewayRequestHeaders },
): string | false {
  if (!request.headers || !isProxyGatewayRequest(request.headers)) {
    return protocols.values().next().value ?? false;
  }
  for (const protocol of protocols) {
    const value = protocol.trim();
    if (value.length > 0 && value.length <= 128 && WEBSOCKET_SUBPROTOCOL_TOKEN.test(value)) {
      return value;
    }
  }
  return false;
}

/** Plain HTTP, or HTTPS with HTTP/2 when a local development certificate is configured. */
function createFastify(options: FastifyServerOptions): FastifyInstance {
  if (!config.https) return Fastify(options);
  // The HTTP/2 instance type differs only in its raw request and response
  // classes, which Node keeps compatible with the HTTP/1.1 ones the routes use.
  return Fastify({ ...options, ...httpsListenerOptions(config.https) }) as unknown as FastifyInstance;
}

export async function buildServer(): Promise<FastifyInstance> {
  const invocationSettings = readInvocationSettings();
  const imessageConfig = messagingConfig();
  const server = createFastify({
    disableRequestLogging: true,
    bodyLimit: config.proxySessionMaxRequestBodyBytes,
    logger: {
      level: config.logLevel,
      serializers: { req: request => ({method: request.method}) },
      transport:
        process.env.NODE_ENV !== "production"
          ? {
              target: "pino-pretty",
              options: {
                colorize: true,
                singleLine: true
              }
            }
          : undefined
    }
  });
  if (config.https) {
    server.addHook("onRequest", async request => {
      fillHostFromAuthority(request.headers);
    });
  }
  registerAccessLog(server);

  // OAuth token and revoke requests arrive as form-encoded bodies.
  server.addContentTypeParser(
    /^application\/x-www-form-urlencoded(?:;.*)?$/i,
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, body);
    },
  );
  server.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  server.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    const isPreflight =
      request.method === "OPTIONS" &&
      (typeof origin === "string" || typeof request.headers["access-control-request-method"] === "string");

    const corsAllowed = applyCorsHeaders(request, reply);
    if (!isPreflight) {
      return;
    }

    if (typeof origin === "string" && !corsAllowed) {
      reply.code(403).send({
        error: "CORS_ORIGIN_DENIED",
        message: `Origin ${origin} is not allowed`,
      });
      return;
    }

    reply.code(204).send();
  });

  const terminalEvents = new TerminalEventBus();
  const agentRuntime = new AgentRuntimeStateManager();
  const unsubscribeTiming = subscribeTurnTimings(db, (threadId, timing) => {
    agentRuntime.emit(threadId, { event: "agent.turn_timing", data: timing });
  });
  const terminalSessionLogger = server.log.child({ component: "terminal_session_manager" });
  const terminalSessionManager = new TerminalSessionManager(terminalSessionLogger, terminalEvents);
  terminalSessionManager.startIdleChecks();

  // Initialize LLM providers
  initializeProviders();

  const agentLogger = server.log.child({ component: "agent" });
  const browserBroker = new BrowserBroker();
  const browserMediaUrl = new URL("/ws/browser-media",config.betterAuthUrl);
  browserMediaUrl.protocol = browserMediaUrl.protocol === "https:" ? "wss:" : "ws:";
  const browserMedia = new BrowserMedia(browserBroker.control,browserMediaUrl.toString());
  const invocations = invocationSettings.mode === "durable"
    ? new InvocationRepository(undefined, invocationSettings.automationConcurrencyPerBud)
    : undefined;
  const agentService = new AgentService(
    terminalSessionManager,
    agentRuntime,
    agentLogger,
    config.agentDebug,
    config.agentOpenaiDebug,
    invocations,
    invocationSettings.appKeysEnabled,
    invocationSettings.automationProposalsEnabled,
    invocationSettings.bootstrapProposalsEnabled,
    new BrowserToolExecutor(browserBroker),
  );
  const invocationWorker = invocations ? new InvocationWorker(
    new ServiceInvocationExecutor(agentService, undefined, undefined, undefined,
      threadId => terminalSessionManager.rejectPendingRequestsForThread(threadId, "invocation_interrupted")), invocations,
    code => server.log.error({ code, component: "invocation_worker" }, "Invocation worker error"),
  ) : undefined;
  const invocationPublisher = invocationEvents(agentRuntime, () => {
    agentRuntime.invalidateReplay();
    server.log.warn({ code: "invocation_publication_failed" }, "Invocation state recovery required");
  });
  const committedInvocations = (ids: string[]) => {
    invocationWorker?.wake();
    invocationPublisher.changed(ids);
  };
  const unsubscribeInvocationChanges = subscribeInvocationChanges(db, committedInvocations);
  const unsubscribeBrowserInvocations = subscribeInvocationChanges(pool, committedInvocations);
  const automationWorker = invocationSettings.automationsEnabled ? new AutomationWorker(undefined,
    code => server.log.error({ code, component: "automation_worker" }, "Automation worker error")) : undefined;
  const messagingWorker = imessageConfig ? new MessagingWorker(undefined, undefined,
    code => server.log.error({ code, component: "imessage" }, "Messaging worker error")) : undefined;
  const initiativeWorker = imessageConfig && invocationSettings.automationsEnabled ? new InitiativeSourceWorker(undefined,
    code => server.log.warn({ code, component: "initiative" }, "Initiative source unavailable")) : undefined;
  let retrievalCleanupTimer: NodeJS.Timeout | undefined;
  let retrievalCleanup: Promise<void> | undefined;
  const cleanRetrieval = () => {
    if (retrievalCleanup) return;
    retrievalCleanup = new RetrievalRepository().cleanup()
      .catch(() => server.log.warn({ component: "web_retrieval", code: "cleanup_failed" }, "Web retrieval cleanup failed"))
      .finally(() => { retrievalCleanup = undefined; });
  };
  let releaseInvocationMode: (() => Promise<void>) | undefined;
  server.addHook("onReady", async () => {
    await pool.query("select notification_preferences from data_owner_state limit 0");
    if (imessageConfig) {
      await pool.query("select id, thread_id, status, challenge_hash from messaging_connection limit 0");
      await pool.query("select id, source_key, status, callback_token_hash, provider_message_id from messaging_delivery limit 0");
    }
    if (initiativeWorker) {
      await pool.query("select id from initiative_source limit 0");
      await pool.query("select id from initiative_item limit 0");
      await pool.query("select initiative_item_id from automation_delivery limit 0");
      await pool.query("select execution_thread_id from automation limit 0");
    }
    if (googleConfigured()) {
      readGoogleEncryptionKey();
      await pool.query("select id, status, encrypted_credentials, oauth_state_hash, grant_epoch, refresh_lease_until from google_connection limit 0");
      await pool.query("select file_key, holder, created_by_user_id, expires_at from google_drive_write_lease limit 0");
      // An unmigrated owner-only constraint rejects a second Google account.
      await pool.query("select 'google_connection_owner_subject_key'::regclass");
    }
    releaseInvocationMode = await acquireInvocationMode(pool, invocationSettings.mode, () => {
      server.log.error("Invocation mode database session lost; stopping service");
      void server.close().catch(err => server.log.error({ err }, "Service shutdown failed"));
    });
    if (invocationSettings.appKeysEnabled) {
      await pool.query("select id, invocation_id, status, version from data_access_request limit 0");
      await pool.query("select id, verification_hash, encrypted_envelope from data_app_key limit 0");
    }
    if (invocations) {
      await invocations.invalidateInterruptedTiming();
      // Recovery reads these tables regardless of new-proposal issuance flags.
      await verifyAutomationProposalSchema(pool);
      await verifyBootstrapProposalSchema(pool);
    }
    if (automationWorker) {
      // Fail readiness before publishing capability if required schema is absent.
      await pool.query("select bootstrap_id, group_index from automation_bootstrap_group limit 0");
      automationWorker.start();
    }
    if (retrievalAvailable()) {
      await pool.query("select id, status from web_retrieval_request limit 0");
      await pool.query("select id, payload, expires_at from web_retrieval_artifact limit 0");
      cleanRetrieval();
      retrievalCleanupTimer = setInterval(cleanRetrieval, 60000);
      retrievalCleanupTimer.unref();
    }
    await pool.query("select id, browser_id, generation, control_epoch from browser_session limit 0");
    await pool.query("select id, control_epoch, control_state, revision, private_content, desired_state, lifecycle_request_id from browser_resource limit 0");
    await pool.query("select id, session_id, invocation_id, call_id, status from browser_handoff limit 0");
    await browserBroker.control.repository.recover();
    invocationWorker?.start();
    messagingWorker?.start();
    initiativeWorker?.start();
    browserBroker.start(() => server.log.warn({component:"browser",code:"cleanup_failed"},"Browser cleanup failed"));
    server.log.info({ admission_mode: invocationSettings.mode,
      automation_concurrency_per_bud: invocationSettings.automationConcurrencyPerBud,
      automations_enabled: invocationSettings.automationsEnabled,
      automation_proposals_enabled: invocationSettings.automationProposalsEnabled,
      existing_contact_reviews_enabled: invocationSettings.bootstrapProposalsEnabled,
      app_data_keys_enabled: invocationSettings.appKeysEnabled }, "Agent admission ready");
  });
  const threadTitleService = new ThreadTitleService(
    agentRuntime,
    server.log.child({ component: "thread_title" }),
  );
  const pushNotificationWorker = new PushNotificationWorker(
    server.log.child({ component: "push_worker" }),
  );
  pushNotificationWorker.start();

  // Register finalizers before plugin boot. Late onClose registration can run
  // before Fastify's internal preClose runner after an awaited register().
  let grpcControlGateway: Awaited<ReturnType<typeof startGrpcControlGateway>>;
  let grpcDataGateway: Awaited<ReturnType<typeof startGrpcDataGateway>>;
  let stopPersonalData = async () => {};
  server.addHook("preClose", async () => {
    browserMedia.stop();
    await browserBroker.stop();
    await initiativeWorker?.stop();
    await automationWorker?.stop();
    await invocationWorker?.stop();
    await messagingWorker?.stop();
  });
  server.addHook("onClose", async () => {
    await initiativeWorker?.stop();
    await automationWorker?.stop();
    await invocationWorker?.stop();
    await messagingWorker?.stop();
    clearInterval(retrievalCleanupTimer);
    await retrievalCleanup;
    await stopPersonalData();
    await grpcDataGateway?.close();
    await grpcControlGateway?.close();
    pushNotificationWorker.stop();
    terminalSessionManager.stopIdleChecks();
    unsubscribeTiming();
    unsubscribeInvocationChanges();
    unsubscribeBrowserInvocations();
    await invocationPublisher.flush();
    await releaseInvocationMode?.();
    await authPool.end();
    await pool.end();
  });

  await server.register(websocketPlugin, {
    options: {
      handleProtocols: selectProxyWebSocketSubprotocol,
      perMessageDeflate: {
        threshold: 1024,
        serverNoContextTakeover: true,
        clientNoContextTakeover: true
      }
    }
  });
  await server.register(fastifySseV2);
  await registerAuthRoutes(server);
  await registerBrowserRoutes(server,browserBroker.control,browserMedia);
  await registerDeviceInstallClaimRoutes(server);
  await registerDeviceAuthRoutes(server);
  await registerMeRoutes(server);
  await registerGoogleRoutes(server);
  await registerMessagingRoutes(server);
  await registerNotificationPreferenceRoutes(server);
  ({ stop: stopPersonalData } = await registerPersonalDataRoutes(server, {
    automationActivationEnabled: invocationSettings.automationsEnabled,
    appKeysEnabled: invocationSettings.appKeysEnabled,
    automationProposalsEnabled: invocationSettings.automationProposalsEnabled,
    bootstrapProposalsEnabled: invocationSettings.bootstrapProposalsEnabled,
  }));
  await registerBudRoutes(server, terminalSessionManager);
  await registerBudContentRoutes(server);
  await registerMachineRoutes(server, terminalSessionManager);
  await registerProxyRoutes(server);
  await registerFileRoutes(server);
  await registerProxiedSiteRoutes(server);
  await registerThreadRoutes(
    server,
    agentService,
    agentRuntime,
    threadTitleService,
    terminalSessionManager,
  );
  await registerThreadTerminalRoutes(server, terminalSessionManager, terminalEvents);
  await registerModelsRoutes(server);
  await registerWsGateway(server, terminalSessionManager);
  grpcControlGateway = await startGrpcControlGateway(
    terminalSessionManager,
    server.log.child({ component: "grpc_control_gateway" }),
  );
  grpcDataGateway = await startGrpcDataGateway(
    terminalSessionManager,
    server.log.child({ component: "grpc_data_gateway" }),
  );


  server.get("/healthz", async () => ({
    ok: true,
    version: SERVICE_VERSION,
    time: new Date().toISOString()
  }));

  server.get("/readyz", async (_request, reply) => {
    const checks: Record<string, "ok" | "error"> = {
      database: "ok",
      auth_schema: "ok",
    };

    try {
      await pool.query("select 1 from bud limit 1");
    } catch (err) {
      checks.database = "error";
      server.log.error({ err, component: "readyz", check: "database" }, "Readiness check failed");
    }

    try {
      await authPool.query('select 1 from "user" limit 1');
    } catch (err) {
      checks.auth_schema = "error";
      server.log.error({ err, component: "readyz", check: "auth_schema" }, "Readiness check failed");
    }

    const ok = Object.values(checks).every((status) => status === "ok");
    reply.code(ok ? 200 : 503).send({
      ok,
      version: SERVICE_VERSION,
      time: new Date().toISOString(),
      checks,
    });
  });

  return server;
}

async function start() {
  const server = await buildServer();
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.log.info({ signal }, "service shutdown requested");
    try {
      await server.close();
      server.log.info({ signal }, "service shutdown complete");
    } catch (err) {
      server.log.error({ err, signal }, "service shutdown failed");
      process.exitCode = 1;
    }
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }

  // A prior process may have died mid-tool (deploy/crash — most visibly
  // mid-terminal.wait). Close those holes durably before accepting traffic;
  // failures must never block boot (replay-time repair remains the net).
  try {
    const repairResult = await repairDanglingToolCalls(
      server.log.child({ component: "restart_repair" }),
    );
    if (repairResult.found > 0) {
      server.log.info(repairResult, "Dangling tool call repair completed");
    }
  } catch (err) {
    server.log.error({ err }, "Dangling tool call repair failed (continuing boot)");
  }

  try {
    await server.listen({ port: config.port, host: config.host });
    server.log.info({ port: config.port, tls: Boolean(config.https) }, "service listening");
  } catch (err) {
    server.log.error({ err }, "Failed to start service");
    await server.close();
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start();
}
