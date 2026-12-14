import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getOptionalBearerViewer, getOptionalViewer } from "../auth/session.js";
import { DataRequestError, INGEST_LIMITS, validIdentifier, type IngestContext, type ValidEvent } from "./contracts.js";
import { FOLLOW_UP_PROCESSING_MS, followUpRequests, settleFollowUps } from "./follow-ups.js";
import { ContactProcessor } from "./contact-processor.js";
import { ContactQueries } from "./contact-queries.js";
import { LocationQueries, type LocationQuery } from "./location.js";
import { BudAccess } from "./bud-access.js";
import { DataGrants } from "./grants.js";
import { Places } from "./places.js";
import { mapKitToken, type MapKitKey } from "./maps.js";
import { Geoapify, GEOAPIFY_ATTRIBUTION } from "./geoapify.js";
import { VisitNaming } from "./visit-naming.js";

/** Each search is one Geoapify credit; autocomplete is debounced on the clients. */
const PLACE_SEARCHES_PER_MINUTE = 60;
import { config } from "../config.js";
import { HealthQueries, type SleepQuery, type WorkoutQuery } from "./health.js";
import { Automations } from "./automations.js";
import { AutomationBootstrap } from "./automation-bootstrap.js";
import { AUTOMATION_EVENT_TYPES, automationCreateSchema, automationActivateBootstrapSchema, parseAutomationInput } from "./automation-contracts.js";
import { parseBatch } from "./parser.js";
import { DailyDiagnosticsBudget, DeviceDiagnostics, DIAGNOSTICS_LIMITS, parseDiagnostics } from "./diagnostics.js";
import { PostgresIngestRepository, type IngestRepository } from "./repository.js";
import { registerAppKeyRoutes } from "./app-key-routes.js";
import { AccessLog, GEOAPIFY } from "./access-log.js";
import { DataSources } from "./sources.js";
import { SourceRequests } from "./source-requests.js";
import { AutomationProposals } from "./automation-proposals.js";
import { registerAutomationProposalRoutes } from "./automation-proposal-routes.js";
import { AutomationProposalMaintenance } from "./automation-proposal-maintenance.js";
import { AutomationBootstrapProposals } from "./automation-bootstrap-proposals.js";
import { registerAutomationBootstrapProposalRoutes } from "./automation-bootstrap-proposal-routes.js";
import { asBudId } from "../db/schema.js";

type Dependencies = {
  repository?: IngestRepository;
  verifyExpandedContactsSchema?: () => Promise<void>;
  queries?: ContactQueries;
  locationQueries?: LocationQueries;
  healthQueries?: Pick<HealthQueries, "workouts" | "sleep">;
  places?: Pick<Places, "list" | "create" | "update" | "delete">;
  grants?: DataGrants;
  budAccess?: Pick<BudAccess, "list" | "save">;
  /** Data source switches and phone state; injectable for route tests. */
  sources?: Pick<DataSources, "document" | "set" | "report" | "enabled">;
  automations?: Pick<Automations, "list" | "get" | "history" | "create" | "update" | "pause" | "activate" | "delete">;
  automationActivationEnabled?: boolean;
  appKeysEnabled?: boolean;
  automationProposalsEnabled?: boolean;
  bootstrapProposalsEnabled?: boolean;
  bootstrapProposals?: Pick<AutomationBootstrapProposals, "get" | "list" | "decide" | "cancel" | "expireNext">;
  automationProposals?: Pick<AutomationProposals, "get" | "list" | "decide" | "cancel" | "expireNext">;
  bootstrap?: Pick<AutomationBootstrap, "list" | "get" | "page" | "capture" | "activateAndCapture" | "cancel" | "progress" | "preview">;
  processor?: Pick<ContactProcessor, "requeueSupportedLocations" | "processNext" | "publishNext">;
  /** Follow-up answers from processed presence; injectable for route tests. */
  settleFollowUps?: typeof settleFollowUps;
  /** The inline processing budget (default `FOLLOW_UP_PROCESSING_MS`); injectable for tests. */
  followUpProcessingMs?: number;
  authenticate?: (request: FastifyRequest) => Promise<{ userId: string } | null>;
  /** The Maps key for MapKit JS tokens (default from config); injectable for route tests. */
  mapsKey?: MapKitKey;
  /** Place search (default Geoapify from config); injectable for route tests. */
  placeSearch?: Pick<Geoapify, "search">;
  sourceRequests?: Pick<SourceRequests, "get" | "allow" | "respond">;
  accessLog?: Pick<AccessLog, "list" | "changes" | "recordQuietly" | "recent" | "appReads">;
  /** Device diagnostics storage and the daily budget; injectable for route tests. */
  deviceDiagnostics?: Pick<DeviceDiagnostics, "store" | "delete">;
  diagnosticsBudget?: DailyDiagnosticsBudget;
};

export async function registerPersonalDataRoutes(server: FastifyInstance, dependencies: Dependencies = {}) {
  const accessLog = dependencies.accessLog ?? new AccessLog();
  const sources = dependencies.sources ?? new DataSources(undefined, undefined, accessLog);
  const repository = dependencies.repository ?? new PostgresIngestRepository(undefined, undefined, sources);
  const queries = dependencies.queries ?? new ContactQueries();
  const locationQueries = dependencies.locationQueries ?? new LocationQueries();
  const healthQueries = dependencies.healthQueries ?? new HealthQueries();
  const places = dependencies.places ?? new Places();
  const budAccess = dependencies.budAccess ?? new BudAccess();
  const grants = dependencies.grants ?? new DataGrants();
  const sourceRequests = dependencies.sourceRequests ?? new SourceRequests();
  const automations = dependencies.automations ?? new Automations();
  const bootstrap = dependencies.bootstrap ?? new AutomationBootstrap();
  const mapsKey = dependencies.mapsKey ?? { teamId: config.appleMapsTeamId, keyId: config.appleMapsKeyId, privateKey: config.appleMapsPrivateKey };
  let contactsV2Ready = false;
  // Normal composition must verify migration 0035 before workers or HTTP readiness.
  // Injected repositories do not imply compatible capture; fixtures opt in explicitly.
  const verifyExpandedContactsSchema = dependencies.verifyExpandedContactsSchema
    ?? (!dependencies.repository ? () => grants.verifyFieldSchema() : undefined);
  if (verifyExpandedContactsSchema) {
    server.addHook("onReady", async () => {
      await verifyExpandedContactsSchema();
      contactsV2Ready = true;
    });
  }
  let stop = async () => {};
  const placeSearch = dependencies.placeSearch ?? new Geoapify();
  // The service names visits itself (Phase 11), when it has a Geoapify key. Not in injection tests.
  const naming = !dependencies.repository ? new VisitNaming() : null;
  let stopNaming = async () => {};
  if (naming?.available) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let active: Promise<void> | undefined;
    const run = async () => {
      try { for (let round = 0; round < 10 && !stopped && await naming.nameNext(); round++) { /* drain a few */ } }
      catch { server.log.warn("Visit naming failed; it retries"); }
      finally { if (!stopped) { timer = setTimeout(() => { active = run(); }, 2000); timer.unref(); } }
    };
    server.addHook("onReady", async () => { active = run(); });
    stopNaming = async () => { stopped = true; clearTimeout(timer); await active; };
    server.addHook("preClose", stopNaming);
  }
  // Uploads that carry follow-up readings answer from processed presence (Phase 7.2).
  const inlineProcessor = dependencies.processor ?? (dependencies.repository ? undefined : new ContactProcessor());
  // Injection tests do not start a background worker against a real database.
  if (!dependencies.repository || dependencies.processor) {
    const processor = dependencies.processor ?? new ContactProcessor();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let active: Promise<void> | undefined;
    const run = async () => {
      try {
        for (let count = 0; count < 100 && !stopped; count++) {
          const recovered = await processor.requeueSupportedLocations();
          const staged = await processor.processNext();
          const published = await processor.publishNext();
          if (!recovered && !staged && !published) break;
        }
      } catch { server.log.warn("Contact processing failed; durable work retained for retry"); }
      finally { if (!stopped) { timer = setTimeout(() => { active = run(); }, 1000); timer.unref(); } }
    };
    server.addHook("onReady", async () => { active = run(); });
    // onClose hooks run in reverse order; the later composition-root hook
    // closes the DB pool. Drain here before any resource finalizers run.
    stop = async () => { stopped = true; clearTimeout(timer); await active; };
    server.addHook("preClose", stop);
  }
  // If a bearer was supplied, it is authoritative; don't accidentally accept a
  // different account's cookie when that upload token is expired or invalid.
  const authenticate = dependencies.authenticate ?? ((request) => request.headers.authorization
    ? getOptionalBearerViewer(request) : getOptionalViewer(request));
  await server.register(async (app) => {
    const viewers = new WeakMap<FastifyRequest, { userId: string }>();
    let activeUploads = 0;
    const owners = new Set<string>();
    const admitted = new WeakSet<FastifyRequest>();
    const release = (request: FastifyRequest) => {
      if (!admitted.delete(request)) return;
      activeUploads--;
      owners.delete(viewers.get(request)!.userId);
    };
    app.addHook("onRequest", async (request, reply) => {
      const viewer = await authenticate(request);
      if (!viewer) return reply.code(401).send({ error: "unauthorized" });
      viewers.set(request, viewer);
      if (request.method === "POST" && request.routeOptions.url === "/v1/events/batches") {
        if (activeUploads >= 4 || owners.has(viewer.userId))
          return reply.code(429).header("Retry-After", "2").send({ error: "upload_busy", retryable: true, retry_after_s: 2 });
        activeUploads++;
        owners.add(viewer.userId);
        admitted.add(request);
      }
    });
    app.addHook("onResponse", async (request) => release(request));
    app.addHook("onRequestAbort", async (request) => release(request));
    app.addHook("onTimeout", async (request) => release(request));
    app.setErrorHandler((error, request, reply) => {
      if (error instanceof DataRequestError) {
        if (error.retryAfterSeconds) reply.header("Retry-After", String(error.retryAfterSeconds));
        return reply.code(error.statusCode).send({ error: error.code, message: error.message, retryable: error.retryable, retry_after_s: error.retryAfterSeconds, ...error.details });
      }
      // Do not log Drizzle/PG error objects: their query parameters may contain
      // raw personal-data payloads. The request ID is sufficient for correlation.
      const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 503;
      request.log.warn({ request_id: request.id, status_code: status }, "Personal-data request failed");
      return reply.code(status).send({ error: status === 413 ? "payload_too_large" : "ingestion_failed", retryable: status >= 500 });
    });
    app.get("/api/automations", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const filter = parseAutomationInput(z.object({ bud_id: z.string().min(1).max(128).transform(asBudId).optional(),
        thread_id: z.string().min(1).max(128).optional(), state: z.enum(["enabled", "paused", "draft"]).optional() }).strict(), request.query);
      return automations.list(viewers.get(request)!.userId, filter);
    });
    app.post("/api/automations", async request => {
      const input = parseAutomationInput(automationCreateSchema, request.body);
      return automations.create(viewers.get(request)!.userId, input.definition, input.idempotency_key);
    });
    app.put<{ Params: { id: string } }>("/api/automations/:id", async request =>
      automations.update(viewers.get(request)!.userId, request.params.id, request.body));
    app.post<{ Params: { id: string } }>("/api/automations/:id/pause", async request =>
      automations.pause(viewers.get(request)!.userId, request.params.id, request.body));
    app.post<{ Params: { id: string } }>("/api/automations/:id/delete", { bodyLimit: 1024 }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return automations.delete(viewers.get(request)!.userId, request.params.id, request.body);
    });
    app.post<{ Params: { id: string } }>("/api/automations/:id/activate", async request => {
      const owner = viewers.get(request)!.userId;
      await automations.get(owner, request.params.id);
      if (!dependencies.automationActivationEnabled)
        throw new DataRequestError(503, "automation_activation_unavailable", "Automation activation is not available yet");
      return automations.activate(owner, request.params.id, request.body);
    });
    app.get<{ Params: { id: string } }>("/api/automations/:id", async request =>
      automations.get(viewers.get(request)!.userId, request.params.id));
    // Bootstrap resources belong to the authenticated account. Repositories
    // filter every lookup by owner and stamp new requests/members with that owner.
    app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string } }>("/api/automations/:id/bootstrap", async request =>
      bootstrap.list(viewers.get(request)!.userId, request.params.id, {
        limit: request.query.limit === undefined ? undefined : Number(request.query.limit), cursor: request.query.cursor,
      }));
    app.post<{ Params: { id: string } }>("/api/automations/:id/bootstrap/preview", async request =>
      bootstrap.preview(viewers.get(request)!.userId, request.params.id, request.body));
    app.post<{ Params: { id: string } }>("/api/automations/:id/bootstrap", async request => {
      const owner = viewers.get(request)!.userId;
      await automations.get(owner, request.params.id);
      if (!dependencies.automationActivationEnabled)
        throw new DataRequestError(503, "automation_activation_unavailable", "Automation activation is not available yet");
      return bootstrap.capture(owner, request.params.id, request.body);
    });
    app.post<{ Params: { id: string } }>("/api/automations/:id/activate-and-bootstrap", async request => {
      const owner = viewers.get(request)!.userId;
      await automations.get(owner, request.params.id);
      if (!dependencies.automationActivationEnabled)
        throw new DataRequestError(503, "automation_activation_unavailable", "Automation activation is not available yet");
      const input = parseAutomationInput(automationActivateBootstrapSchema, request.body);
      return bootstrap.activateAndCapture(owner, request.params.id, input.activation, input.bootstrap);
    });
    app.get<{ Params: { id: string; bootstrapId: string }; Querystring: { limit?: string; after?: string } }>(
      "/api/automations/:id/bootstrap/:bootstrapId/progress", async request =>
        bootstrap.progress(viewers.get(request)!.userId, request.params.id, request.params.bootstrapId, {
          limit: request.query.limit === undefined ? undefined : Number(request.query.limit),
          after: request.query.after === undefined ? undefined : Number(request.query.after),
        }));
    app.post<{ Params: { id: string; bootstrapId: string } }>("/api/automations/:id/bootstrap/:bootstrapId/cancel", async request =>
      bootstrap.cancel(viewers.get(request)!.userId, request.params.id, request.params.bootstrapId));
    app.get<{ Params: { id: string; bootstrapId: string } }>("/api/automations/:id/bootstrap/:bootstrapId", async request =>
      bootstrap.get(viewers.get(request)!.userId, request.params.id, request.params.bootstrapId));
    app.get<{ Params: { id: string; bootstrapId: string }; Querystring: { limit?: string; cursor?: string } }>(
      "/api/automations/:id/bootstrap/:bootstrapId/members", async request =>
        bootstrap.page(viewers.get(request)!.userId, request.params.id, request.params.bootstrapId,
          { limit: request.query.limit === undefined ? undefined : Number(request.query.limit), cursor: request.query.cursor }));
    app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string } }>("/api/automations/:id/deliveries", async request =>
      automations.history(viewers.get(request)!.userId, request.params.id,
        { ...request.query, limit: request.query.limit === undefined ? undefined : Number(request.query.limit) }));
    app.get<{ Querystring: { search?: string; limit?: string; cursor?: string; visibility?: string } }>("/api/data/contacts", async request =>
      queries.list(viewers.get(request)!.userId, { ...request.query, limit: request.query.limit === undefined ? undefined : Number(request.query.limit) }));
    app.get<{ Params: { id: string } }>("/api/data/contacts/:id", async request => queries.get(viewers.get(request)!.userId, request.params.id));
    app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string } }>("/api/data/contacts/:id/history", async request =>
      queries.history(viewers.get(request)!.userId, request.params.id, { ...request.query, limit: request.query.limit === undefined ? undefined : Number(request.query.limit) }));
    app.get<{ Querystring: Omit<LocationQuery, "limit"> & { limit?: string } }>("/api/data/location", async request =>
      locationQueries.list(viewers.get(request)!.userId, { ...request.query, limit: request.query.limit === undefined ? undefined : Number(request.query.limit) }));
    app.get<{ Querystring: { from: string; to: string; order?: string; limit?: string; cursor?: string } }>("/api/data/location/visits", async request =>
      locationQueries.visits(viewers.get(request)!.userId, { ...request.query, limit: request.query.limit === undefined ? undefined : Number(request.query.limit) }));
    app.get("/api/data/location/recent", async request => locationQueries.recent(viewers.get(request)!.userId));
    // Places are labels for presence and triggers; the owner manages them.
    app.get("/api/data/places", async request => places.list(viewers.get(request)!.userId));
    app.post("/api/data/places", async request => places.create(viewers.get(request)!.userId, request.body, "user"));
    app.put<{ Params: { id: string } }>("/api/data/places/:id", async request => places.update(viewers.get(request)!.userId, request.params.id, request.body));
    app.delete<{ Params: { id: string } }>("/api/data/places/:id", async request => places.delete(viewers.get(request)!.userId, request.params.id));
    // Place search for the pin editors (Geoapify, Phase 11). Results can be stored, unlike Apple's.
    const searches = new Map<string, number[]>();
    app.get<{ Querystring: { q?: string; near?: string } }>("/api/places/search", async request => {
      const owner = viewers.get(request)!.userId, text = request.query.q?.trim() ?? "";
      if (text.length < 2 || text.length > 200) throw new DataRequestError(400, "invalid_query", "Search with 2–200 characters");
      const [lat, lon] = (request.query.near ?? "").split(",").map(Number);
      const near = request.query.near && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : undefined;
      const now = Date.now(), recent = (searches.get(owner) ?? []).filter(at => at > now - 60_000);
      if (recent.length >= PLACE_SEARCHES_PER_MINUTE)
        throw new DataRequestError(429, "place_search_rate_limited", "Too many searches; try again shortly", true, 10);
      searches.set(owner, [...recent, now]);
      const results = await placeSearch.search(text, near);
      // A search biased towards a coordinate sends that coordinate to Geoapify (access log, plan phase 3).
      if (near) await accessLog.recordQuietly({ owner, actor: { kind: "processor", ref: GEOAPIFY }, sources: ["location"],
        operation: "place_search", recordCount: 1 });
      return { results, attribution: GEOAPIFY_ATTRIBUTION };
    });
    // The web map (MapKit JS); the page passes its own origin.
    app.get<{ Querystring: { origin?: string } }>("/api/maps/token", async request =>
      mapKitToken(mapsKey, request.query.origin, config.betterAuthTrustedOrigins));
    app.get<{ Params: { id: string }; Querystring: Pick<LocationQuery, "from" | "to"> }>("/api/data/contacts/:id/location-context", async request =>
      locationQueries.contactContext(viewers.get(request)!.userId, request.params.id, request.query));
    // First-party owner reads; agents and apps go through their grant-aware adapters.
    app.get<{ Querystring: Omit<WorkoutQuery, "limit"> & { limit?: string } }>("/api/data/health/workouts", async request =>
      healthQueries.workouts(viewers.get(request)!.userId, { ...request.query, limit: request.query.limit === undefined ? undefined : Number(request.query.limit) }));
    app.get<{ Querystring: SleepQuery }>("/api/data/health/sleep", async request =>
      healthQueries.sleep(viewers.get(request)!.userId, request.query));
    app.get<{ Querystring: { bud_id?: string } }>("/api/data/bud-access", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return budAccess.list(viewers.get(request)!.userId, request.query.bud_id);
    });
    app.put("/api/data/bud-access", async request => budAccess.save(viewers.get(request)!.userId, request.body));
    app.get("/api/data/agent-grant", async request => grants.get(viewers.get(request)!.userId));
    app.put("/api/data/agent-grant", async request => grants.update(viewers.get(request)!.userId, request.body));
    // Data sources (bud-mobile `plan/data-sources-ux`): the account's switch per source, what is
    // stored, each phone's permission state and who can read. A bearer is a phone; a cookie is web.
    app.get("/api/data/sources", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return sources.document(viewers.get(request)!.userId);
    });
    app.put<{ Params: { source: string } }>("/api/data/sources/:source", { bodyLimit: 1024 }, async request =>
      sources.set(viewers.get(request)!.userId, request.params.source, request.body, request.headers.authorization ? "ios" : "web"));
    app.put<{ Params: { installationId: string } }>("/api/data/installations/:installationId/source-state", { bodyLimit: 4096 }, async request =>
      sources.report(viewers.get(request)!.userId, request.params.installationId, request.body));
    // The access log (plan phase 3): what read each source, and what changed about who may.
    app.get<{ Querystring: Record<string, unknown> }>("/api/data/access", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return accessLog.list(viewers.get(request)!.userId, request.query);
    });
    app.get<{ Params: { source: string } }>("/api/data/sources/:source/changes", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return accessLog.changes(viewers.get(request)!.userId, request.params.source);
    });
    // The agent's request for a data source (plan phase 2b). Its card reads the request, turns
    // the source on for the account and the agent with one tap, then answers. Owner only; the
    // agent has no route here.
    app.get<{ Params: { id: string } }>("/api/data/source-requests/:id", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return sourceRequests.get(viewers.get(request)!.userId, request.params.id);
    });
    app.post<{ Params: { id: string } }>("/api/data/source-requests/:id/allow", { bodyLimit: 16384 }, async request =>
      sourceRequests.allow(viewers.get(request)!.userId, request.params.id, request.headers.authorization ? "ios" : "web", request.body));
    app.post<{ Params: { id: string } }>("/api/data/source-requests/:id/response", { bodyLimit: 1024 }, async request =>
      sourceRequests.respond(viewers.get(request)!.userId, request.params.id, request.body, request.headers.authorization ? "ios" : "web"));
    app.get("/api/data/status", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return {
      ingest: { envelope_versions: [1], unknown_envelopes_stored: true, limits: INGEST_LIMITS, collection_epochs: true },
      features: { contacts: true, contacts_payload_v2: contactsV2Ready, contact_source_repair: true, location_queries: true, health_queries: true, automations: dependencies.automationActivationEnabled ?? false,
        automation_activation: dependencies.automationActivationEnabled ?? false, app_keys: dependencies.appKeysEnabled ?? false,
        automation_triggers: AUTOMATION_EVENT_TYPES,
        automation_proposals: Boolean(dependencies.automationActivationEnabled && dependencies.automationProposalsEnabled),
        existing_contact_reviews: Boolean(dependencies.automationActivationEnabled && dependencies.automationProposalsEnabled && dependencies.bootstrapProposalsEnabled) },
      ...await repository.status(viewers.get(request)!.userId) as object,
      };
    });
    // A child parser prevents the main server's JSON/proxy parsers from consuming
    // or interpreting upload data. All bodies are byte-bounded by Fastify first.
    await app.register(async (uploads) => {
      uploads.removeAllContentTypeParsers();
      uploads.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: INGEST_LIMITS.compressed_bytes }, (_request, body, done) => done(null, body));
      /**
       * For a batch with follow-up readings or region reports, processes this owner's pending
       * jobs inline, as the background worker would, so the phone learns which follow-ups are
       * settled from this response. The whole step is bounded: if processing and answering
       * don't finish within the budget (a long job, or a wait for the owner lock), the ACK goes
       * without `follow_ups` (the phone keeps sampling) and the work carries on in the
       * background. The batch is already persisted, so its ACK never waits beyond that.
       */
      const answerFollowUps = async (request: FastifyRequest, owner: string, events: ValidEvent[]) => {
        const requests = followUpRequests(events);
        if (requests.size === 0 || !inlineProcessor) return null;
        const budget = dependencies.followUpProcessingMs ?? FOLLOW_UP_PROCESSING_MS;
        const deadline = Date.now() + budget;
        const work = (async () => {
          while (Date.now() < deadline && await inlineProcessor.processNext(owner)) { /* drain this owner */ }
          if (Date.now() >= deadline) return null;
          return (dependencies.settleFollowUps ?? settleFollowUps)(owner, requests);
        })();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), budget); });
        try {
          return await Promise.race([work, late]);
        } catch {
          request.log.warn("Inline follow-up processing failed; work stays queued");
          return null;
        } finally {
          clearTimeout(timer);
          // A job still running past the budget finishes (or fails) on its own; never unhandled.
          work.catch(() => request.log.warn("Inline follow-up processing failed; work stays queued"));
        }
      };
      const handler = async (request: FastifyRequest, reply: FastifyReply) => {
        const installationId = request.headers["x-installation-id"];
        const batchId = request.headers["x-batch-id"];
        const collectionEpoch = request.headers["x-collection-epoch"] ?? "legacy";
        if (!validIdentifier(installationId) || !validIdentifier(batchId) || !validIdentifier(collectionEpoch))
          throw new DataRequestError(400, "invalid_headers", "Valid installation, batch and collection epoch identifiers are required");
        const context: IngestContext = { userId: viewers.get(request)!.userId, installationId, batchId, collectionEpoch };
        if (!Buffer.isBuffer(request.body)) throw new DataRequestError(400, "invalid_body", "NDJSON body is required");
        const batch = await parseBatch(request.body, String(request.headers["content-encoding"] ?? "").toLowerCase(), context);
        const result = await repository.persist(context, batch);
        const followUps = await answerFollowUps(request, context.userId, batch.events);
        return reply.code(200).send({ request_id: request.id, batch_id: batchId, server_time: new Date().toISOString(), ...result,
          rejected_count: result.rejected.length, retry_after_s: 0, ...(followUps ? { follow_ups: followUps } : {}) });
      };
      uploads.post("/v1/events/batches", { bodyLimit: INGEST_LIMITS.compressed_bytes }, handler);

      /**
       * Device diagnostics (bud-mobile `design/diagnostics-upload.md`): the phone's journal, sent
       * on its own direct uploads when its sharing setting is on. Always accepted from a
       * signed-in installation. `acked_through_seq` covers every entry line in the request (stored,
       * already stored, or rejected), so the phone advances past them.
       */
      const diagnostics = dependencies.deviceDiagnostics ?? new DeviceDiagnostics();
      const diagnosticsBudget = dependencies.diagnosticsBudget ?? new DailyDiagnosticsBudget();
      const diagnosticsUploading = new Set<string>();
      uploads.post("/v1/diagnostics/batches", { bodyLimit: DIAGNOSTICS_LIMITS.compressed_bytes }, async (request, reply) => {
        const owner = viewers.get(request)!.userId;
        const installationId = request.headers["x-installation-id"];
        if (!validIdentifier(installationId)) throw new DataRequestError(400, "invalid_headers", "A valid installation identifier is required");
        if (!Buffer.isBuffer(request.body)) throw new DataRequestError(400, "invalid_body", "NDJSON body is required");
        if (diagnosticsUploading.has(owner))
          return reply.code(429).header("Retry-After", "5").send({ error: "upload_busy", retryable: true, retry_after_s: 5 });
        diagnosticsUploading.add(owner);
        try {
          const batch = await parseDiagnostics(request.body, String(request.headers["content-encoding"] ?? "").toLowerCase());
          if (!diagnosticsBudget.take(`${owner}:${installationId}`, batch.entries.length)) {
            const midnight = new Date(); midnight.setUTCHours(24, 0, 0, 0);
            const wait = Math.max(60, Math.ceil((midnight.getTime() - Date.now()) / 1000));
            return reply.code(429).header("Retry-After", String(wait)).send({ error: "daily_limit", retryable: true, retry_after_s: wait });
          }
          const accepted = await diagnostics.store(owner, installationId, batch);
          return reply.code(200).send({ request_id: request.id, acked_through_seq: batch.maxSeq, accepted,
            duplicates: batch.entries.length - accepted, rejected: batch.rejected, retry_after_s: 0 });
        } finally {
          diagnosticsUploading.delete(owner);
        }
      });
      uploads.delete("/v1/diagnostics", async request => {
        const installationId = request.headers["x-installation-id"];
        if (!validIdentifier(installationId)) throw new DataRequestError(400, "invalid_headers", "A valid installation identifier is required");
        return { deleted: await diagnostics.delete(viewers.get(request)!.userId, installationId) };
      });
    });
  });
  const appKeys = await registerAppKeyRoutes(server, {
    authenticate, startMaintenance: !dependencies.repository, issuanceEnabled: dependencies.appKeysEnabled,
  });
  const proposals = dependencies.automationProposals ?? new AutomationProposals();
  await registerAutomationProposalRoutes(server, { authenticate, proposals,
    approvalEnabled: Boolean(dependencies.automationActivationEnabled && dependencies.automationProposalsEnabled) });
  const proposalMaintenance = !dependencies.repository ? new AutomationProposalMaintenance(proposals,
    () => server.log.warn("Automation review expiry failed; durable work retained")) : undefined;
  if (proposalMaintenance) {
    server.addHook("onReady", async () => { proposalMaintenance.start(); });
    server.addHook("preClose", async () => { await proposalMaintenance.stop(); });
  }
  const bootstrapProposals = dependencies.bootstrapProposals ?? new AutomationBootstrapProposals();
  await registerAutomationBootstrapProposalRoutes(server, { authenticate, proposals: bootstrapProposals,
    approvalEnabled: Boolean(dependencies.automationActivationEnabled && dependencies.automationProposalsEnabled && dependencies.bootstrapProposalsEnabled) });
  const bootstrapMaintenance = !dependencies.repository ? new AutomationProposalMaintenance(bootstrapProposals,
    () => server.log.warn("Existing-contact review expiry failed; durable work retained")) : undefined;
  if (bootstrapMaintenance) {
    server.addHook("onReady", async () => { bootstrapMaintenance.start(); });
    server.addHook("preClose", async () => { await bootstrapMaintenance.stop(); });
  }
  return { stop: async () => { await Promise.all([stop(), stopNaming(), appKeys.stop(), proposalMaintenance?.stop(), bootstrapMaintenance?.stop()]); } };
}
