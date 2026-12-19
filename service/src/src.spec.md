# src

Main source code for the Bud service - a Node.js backend handling API requests, WebSocket connections, and AI agent orchestration.

## Purpose

The service acts as the central hub:
- Accepts WebSocket connections from bud daemons
- Optionally accepts HTTP/2 gRPC control streams from bud daemons
- Optionally accepts subordinate HTTP/2 gRPC data streams from bud daemons
- Serves REST API and SSE streams to web clients
- Orchestrates AI agent loops via LLM provider abstraction (OpenAI, Anthropic, direct local ds4, and Bud-local ds4)
- Persists all data to PostgreSQL

## Files

### `server.ts`

Boot verifies migration 0091 and starts the [terminal CLI runtime](agent/agent.spec.md#terminal-cli)
with the invocation worker's ID. Shutdown stops both. Each service instance
can receive gateway requests and process its own leased CLI actions.

Application entry point and thin Fastify composition root.

**Key Responsibilities**:
- Initialize Fastify with WebSocket and SSE plugins; when `config.https` is set
  (local `pnpm dev:https`), create it with HTTP/2 over TLS through
  `http-listener.ts` and fill `host` from `:authority` on every request
- Configure Fastify's body limit from `PROXY_SESSION_MAX_REQUEST_BODY_BYTES`
  so proxy mutation requests can be buffered before daemon forwarding
- Configure the WebSocket plugin to select a safe browser-requested subprotocol for proxy endpoint hosts, including trusted Cloudflare-forwarded `*.bud.show` hosts, enabling Vite-style `Sec-WebSocket-Protocol` handshakes without changing the daemon `/ws` route
- Register the raw form-urlencoded parser needed for OAuth token/revoke requests before auth routes mount
- Register a fallback buffer parser for otherwise-unknown content types so
  proxied binary/form/multipart request bodies can reach the proxy edge
- Apply service-level CORS for direct browser-to-service local development, using the trusted-origin allowlist from `config.betterAuthTrustedOrigins`
- Advertise the current direct-browser method set (`GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`) during trusted-origin preflight handling so local web workbench and mobile registration calls can use profile updates, push-endpoint upserts, thread deletion, and session closure against `http://localhost:3000`
- Mount Better Auth routes, OAuth metadata surfaces, current-user session surface, and device-auth claim bootstrap endpoints
- Mount owner-scoped Google connection/OAuth routes. When configured, readiness
  checks the encryption key, the connection and Drive lease tables, and the
  owner/subject unique constraint added by migration 0072.
- Mount the encapsulated personal-data `/v1/events/batches` and `/api/data/status` routes
- Mount authenticated device-install-claim issuance/read endpoints used by one-command Bud setup
- Create manager instances for terminal sessions, agent runtime state, and thread-title generation
- Always start durable invocation mode; retired rollout environment variables are ignored. Durable mode shares one InvocationRepository between routes and the worker, with `AGENT_AUTOMATION_CONCURRENCY_PER_BUD` (1–32, default 1).
- Acquire the schema-scoped database admission-mode guard on readiness before starting the durable worker. Stop/await the worker before gateway/pool shutdown; lease interruption rejects pending terminal waits without claiming terminal commands were stopped.
- Explicitly await the personal-data processor's stop handle before database shutdown. Background drains also run at `preClose`; composition-owned ordering protects against Fastify plugin boot/close-hook ordering.
- Start the push-notification outbox worker when APNs credentials are configured
- Register the split thread-route modules through the `routes/threads.ts` composition entrypoint
- Register the proxy, product proxied-site, and file session route families used by Phase 4 daemon-network and web-view features
- Compose the current thread-scoped streaming/runtime surface without the removed standalone run manager
- Optionally start the grpc-js daemon control gateway when `GRPC_CONTROL_ENABLED=true`
- Optionally start the grpc-js daemon data gateway when `GRPC_DATA_ENABLED=true`
- Expose `/healthz` as lightweight liveness and `/readyz` as deploy/readiness verification for the primary DB plus auth schema
- Configure `SIGINT` / `SIGTERM` graceful shutdown so `server.close()` runs the gRPC data/control gateway finalizers, push worker stop, idle-check stop, and both app and auth pool shutdown

**Manager Instantiation**:
```typescript
const terminalSessionManager = new TerminalSessionManager(terminalSessionLogger, terminalEvents);
const agentRuntime = new AgentRuntimeStateManager();
const pushNotificationWorker = new PushNotificationWorker(logger.child({ component: "push_worker" }));

// Initialize configured LLM providers; provider-less startup is valid
initializeProviders();

const agentService = new AgentService(terminalSessionManager, agentRuntime, ...);
const threadTitleService = new ThreadTitleService(agentRuntime, ...);
pushNotificationWorker.start();
```

Thread-scoped SSE is mounted in route modules (`/api/threads/:thread_id/agent/stream` and `/api/threads/:thread_id/terminal/stream`). `server.ts` no longer exposes the removed run stream or the legacy bud-scoped terminal stream inline. Before `listen`, boot awaits `repairDanglingToolCalls` (`agent/restart-repair.ts`): tool calls a prior process died on get a durable interrupted result (tool row + provider-ledger item) so transcripts never dangle after a restart; repair failures log and never block boot.

**Exports**:
- `buildServer()` - Create configured Fastify instance
- `start()` - Entry point when run directly; installs the SIGINT/SIGTERM shutdown and the process handlers below

### `process-handlers.ts` / `process-handlers.test.ts`

`installProcessHandlers({ log, shutdown })`, the safety net for failures nothing else caught.
Before 2026-12-09 the service had none, so any unhandled rejection or uncaught exception
ended the process; with one instance, that is an outage for every user until Render restarts
it ([debug note](../../debug/sse-write-after-end-crash.md)).

- `unhandledRejection`: logged at error level (`Unhandled promise rejection`), and the
  service keeps running. One operation failed; the rest of the process is sound.
- `uncaughtException`: logged at fatal level, then the server is closed and the process
  exits with status 1 for Render to restart it. After a synchronous throw, in-memory state
  may be half-updated, so it is not resumed. If the close takes longer than 10 seconds, the
  process exits anyway. A second exception during that shutdown is logged and does not start
  another.

A failure these handlers log is still a bug: fix it where it happens. The open gaps are in
`TODO.md` ("Unhandled failures that reach the process handlers").

### `http-listener.ts` / `http-listener.test.ts`

Serving HTTPS directly, for local development only. `httpsListenerOptions(files)`
returns Fastify's `http2: true` with `https: { allowHTTP1: true, cert, key }`:
browsers use HTTP/2, so a tab's requests and event streams share one connection
instead of exhausting HTTP/1.1's six per host, while WebSocket upgrades (the
daemon's `/ws`, the browser viewer) and HTTP/1.1 clients use the same port.
`fillHostFromAuthority(headers)` copies HTTP/2's `:authority` into a missing
`host`, which the preview gateway (`proxy/proxied-site.ts`) and auth URL
building read. `webHeadersFromRequest(headers)` builds web `Headers` for Better
Auth (session lookup, account linking, the auth handler) without the HTTP/2
pseudo-headers (`:authority`, `:path`, …), which are invalid header names and
made every authenticated route fail with 500 under HTTP/2; use it, not Better
Auth's `fromNodeHeaders`. The proxy and file edges copy only allowlisted
headers in both directions, so neither pseudo-headers nor HTTP/1-only
connection headers cross them. Tests cover the setting pair, the host fallback,
the header conversion, and one real port serving an HTTP/2 event stream that
converts its headers and a WebSocket upgrade (certificate from `openssl`;
skipped without it).

### `server.test.ts`

Focused regression coverage for service composition behavior that is easiest to validate end-to-end through Fastify injection.

**Current Coverage**:
- trusted-origin `OPTIONS` preflight responses include the full direct-browser API method set needed by the current web app and push-registration clients, including `PUT`, `PATCH`, and `DELETE`
- the service composition test binds any enabled gRPC control gateway on an
  ephemeral port so it does not collide with a running local dev server
- gRPC control shutdown finalization is covered in [grpc/control-gateway.test.ts](./grpc/control-gateway.test.ts)

### `invocation-startup.ts` / `invocation-startup.test.ts`

Validate admission settings and hold a dedicated PostgreSQL session with shared
mode locks. Same-schema replicas can share a mode; opposite modes cannot coexist.
Legacy startup refuses unresolved durable invocations; durable startup requires
the invocation migration and drained legacy pending questions. A lost mode session
closes the service. Uses one pool connection for the service lifetime (configure
`PG_POOL_MAX` above one); requires session-preserving PostgreSQL connectivity, not
transaction pooling. All replicas must use the same automation concurrency cap.
Older binaries do not participate: drain/stop them before cutover. Tests cover
settings and real PostgreSQL replica/cutover boundaries in an isolated schema.
A subprocess test acquires the production guard, verifies opposite-mode refusal,
kills that test process and acquires the released lock. A second child verifies
that terminating its dedicated PostgreSQL backend invokes the loss callback and
closes the child. Only fixture-owned processes/schema/backend sessions are touched;
this does not replace a complete service/daemon dispatch recovery demonstration.

### `machine-name.ts`

Machine name resolution (dynamic install names): pure `pickMachineName`
(owner-scoped numeric-suffix dedupe — `host`, `host-2`, … — with a
reconnect stability rule so a suffixed name survives hellos that re-send
the raw hostname) plus db-backed `resolveConnectedMachineName` shared by the
WebSocket and gRPC gateways. Node-tested in `machine-name.test.ts`.

### `bud-accent.ts`

Bud accent-color assignment. `BUD_ACCENT_PALETTE` (5 oklch colors, order
matters) plus `pickNextAccentColor(taken)` (first palette color with the
fewest uses), `withFallbackAccentColors(rows)` (resolves NULL `accent_color`
rows positionally by creation order — `created_at`, `bud_id` tiebreak —
skipping persisted colors; used by `GET /api/buds`), and
`assignBudAccentColor(otherBuds)` (claim-time: the next free color after
resolving the owner's other Buds). First Bud pink, second orange, … — the
original positional scheme, keyed on creation order instead of the
`last_seen_at` list order. Also `isValidBudAccentColor` (strict `oklch(L C H)` with L 0.55–0.85,
C 0–0.35, H 0–<360 — the shape user-chosen accents must have so the web can
derive muted/soft variants and black text stays legible). Mirrored in
`web/src/lib/theme-colors.ts`; palette order and the first-free rule MUST
stay in sync. Background:
`debug/bud-accent-color-flips-between-chats.md`. Node-tested in
`bud-accent.test.ts`. Browser launch admission reuses the same owner-scoped
fallback through `browser/color.ts`, which converts validated OKLCH to clipped,
rounded sRGB for the daemon's launch-only Chrome theme seed.

### `config.ts`

Environment-based configuration with defaults.

**Configuration Values**:

| Key | Env Variable | Default | Description |
|-----|--------------|---------|-------------|
| `port` | `PORT` | 3000 | HTTP server port |
| `https` | `HTTPS_CERT_FILE`, `HTTPS_KEY_FILE` | unset | Local development only: serve HTTPS with HTTP/2 (see `http-listener.ts`). Both or neither (`resolveHttpsListenerFiles` throws otherwise); deployments leave them unset because TLS ends at the edge |
| `host` | `HOST` | 0.0.0.0 | Bind address |
| `logLevel` | `LOG_LEVEL` | info | Pino log level |
| `databaseUrl` | `DATABASE_URL` | postgres://postgres:postgres@localhost:5432/bud | PostgreSQL connection string |
| `pgPoolMax` | `PG_POOL_MAX` | 10 | Max Postgres pool size |
| `heartbeatSec` | `WS_HEARTBEAT_SEC` | 30 | Expected heartbeat interval |
| `offlineGraceSec` | `WS_OFFLINE_GRACE_SEC` | 90 | Offline detection grace period |
| `grpcControlEnabled` | `GRPC_CONTROL_ENABLED` | false | Start the grpc-js daemon control listener |
| `grpcControlHost` | `GRPC_CONTROL_HOST` | 127.0.0.1 | gRPC control bind host |
| `grpcControlPort` | `GRPC_CONTROL_PORT` | 50051 | gRPC control bind port |
| `grpcControlMaxMessageBytes` | `GRPC_CONTROL_MAX_MESSAGE_BYTES` | 4MB | Max inbound/outbound gRPC control envelope size |
| `grpcControlMaxConcurrentStreams` | `GRPC_CONTROL_MAX_CONCURRENT_STREAMS` | - | Optional grpc-js max concurrent HTTP/2 streams setting |
| `grpcControlMaxSessionMemory` | `GRPC_CONTROL_MAX_SESSION_MEMORY` | - | Optional grpc-js HTTP/2 session memory setting |
| `grpcControlEnableChannelz` | `GRPC_CONTROL_ENABLE_CHANNELZ` | - | Optional grpc-js channelz toggle |
| `grpcDataEnabled` | `GRPC_DATA_ENABLED` | false | Start the grpc-js daemon data listener |
| `grpcDataHost` | `GRPC_DATA_HOST` | 127.0.0.1 | gRPC data bind host |
| `grpcDataPort` | `GRPC_DATA_PORT` | 50052 | gRPC data bind port |
| `grpcDataMaxMessageBytes` | `GRPC_DATA_MAX_MESSAGE_BYTES` | 4MB | Max inbound/outbound gRPC data envelope size |
| `grpcDataMaxChunkBytes` | `GRPC_DATA_MAX_CHUNK_BYTES` | 16KB | Max decoded terminal-output chunk accepted on the data stream |
| `grpcDataInitialCreditBytes` | `GRPC_DATA_INITIAL_CREDIT_BYTES` | 1MB | Advertised initial data credit window for Phase 3 stream clients |
| `grpcDataMaxConcurrentStreams` | `GRPC_DATA_MAX_CONCURRENT_STREAMS` | - | Optional grpc-js max concurrent HTTP/2 streams setting for data |
| `grpcDataMaxSessionMemory` | `GRPC_DATA_MAX_SESSION_MEMORY` | - | Optional grpc-js HTTP/2 session memory setting for data |
| `grpcDataEnableChannelz` | `GRPC_DATA_ENABLE_CHANNELZ` | - | Optional grpc-js channelz toggle for data |
| `daemonTransportPolicy` | `DAEMON_TRANSPORT_POLICY` | websocket_baseline | Carrier preference order for daemon control and data-plane selection (`websocket_baseline`, `h2_preferred`, `quic_preferred`) |
| `daemonInstallerBaseUrl` | `DAEMON_INSTALLER_BASE_URL` | https://get.bud.dev | Installer/artifact origin used when generating service-owned Bud install commands |
| `dataPlaneMaxChunkBytes` | `DATA_PLANE_MAX_CHUNK_BYTES` or `GRPC_DATA_MAX_CHUNK_BYTES` | 16KB | Carrier-neutral max decoded generic stream chunk size for file/proxy/local-LLM streams |
| `dataPlaneInitialCreditBytes` | `DATA_PLANE_INITIAL_CREDIT_BYTES` or `GRPC_DATA_INITIAL_CREDIT_BYTES` | 1MB | Initial receive credit advertised for generic file/proxy/local-LLM streams |
| `dataPlaneMaxInFlightBytes` | `DATA_PLANE_MAX_IN_FLIGHT_BYTES` | 1MB | Cap on accumulated outbound stream credit per runtime stream |
| `dataPlaneMaxConcurrentFileStreamsPerMachine` | `DATA_PLANE_MAX_CONCURRENT_FILE_STREAMS_PER_BUD` | 8 | Max active file streams per machine across carriers |
| `dataPlaneMaxConcurrentProxyStreamsPerMachine` | `DATA_PLANE_MAX_CONCURRENT_PROXY_STREAMS_PER_BUD` | 16 | Max active proxy streams per machine across carriers |
| `dataPlaneStreamIdleTimeoutMs` | `DATA_PLANE_STREAM_IDLE_TIMEOUT_MS` | 60s | Idle timeout before the service resets a file/proxy runtime stream |
| `dataPlaneStreamTtlMs` | `DATA_PLANE_STREAM_TTL_MS` | 5m | Absolute service TTL for one file/proxy runtime stream |
| `fileSessionDefaultMaxBytes` | `FILE_SESSION_DEFAULT_MAX_BYTES` | 64MB | Default file-session byte ceiling when the browser omits `max_bytes` |
| `proxySessionMaxResponseBytes` | `PROXY_SESSION_MAX_RESPONSE_BYTES` | 16MB | Service-side max proxied response bytes per proxy request |
| `proxySessionMaxRequestBodyBytes` | `PROXY_SESSION_MAX_REQUEST_BODY_BYTES` | 10MB | Service-side max buffered request body bytes per proxy request |
| `proxyLocalAppCookieMaxCount` | `PROXY_LOCAL_APP_COOKIE_MAX_COUNT` | 50 | Max endpoint-host local-app cookies forwarded or emitted per proxied-site request |
| `proxyLocalAppCookieMaxBytes` | `PROXY_LOCAL_APP_COOKIE_MAX_BYTES` | 16KB | Max total endpoint-host local-app cookie bytes forwarded or emitted per proxied-site request |
| `proxyWebSocketMaxMessageBytes` | `PROXY_WEBSOCKET_MAX_MESSAGE_BYTES` | 1MB | Service-side max text/binary message size for proxied WebSocket sessions |
| `proxyWebSocketOpenTimeoutMs` | `PROXY_WEBSOCKET_OPEN_TIMEOUT_MS` | 10s | Time to wait for Bud to accept a local WebSocket proxy open |
| `proxyWebSocketIdleTimeoutMs` | `PROXY_WEBSOCKET_IDLE_TIMEOUT_MS` | 10m | Idle timeout for active proxied WebSocket sessions |
| `proxyWebSocketMaxConnectionsPerSite` | `PROXY_WEBSOCKET_MAX_CONNECTIONS_PER_SITE` | 16 | Max active WebSocket sessions per proxied site |
| `proxyWebSocketMaxConnectionsPerMachine` | `PROXY_WEBSOCKET_MAX_CONNECTIONS_PER_BUD` | 64 | Max active proxied WebSocket sessions per machine |
| `proxyGatewayEnabled` | `PROXY_GATEWAY_ENABLED` | true | Enable the host-routed product web-proxy gateway |
| `proxyBaseDomain` | `PROXY_BASE_DOMAIN` | `proxy.localhost` locally, `bud.show` in production | Base domain for generated proxied-site endpoint hosts |
| `proxyPublicScheme` | `PROXY_PUBLIC_SCHEME` | `http` locally, `https` in production | Public scheme used when building proxied-site URLs and cookies |
| `proxyPublicPort` | `PROXY_PUBLIC_PORT` | service port for local HTTP proxy.localhost | Optional public port appended to generated proxied-site URLs |
| `proxyViewerCookieName` | `PROXY_VIEWER_COOKIE_NAME` | scheme-aware reserved cookie name | Host-only private-owner viewer cookie name |
| `proxyEdgeSecret` | `PROXY_EDGE_SECRET` | - | Shared secret required before trusting edge-forwarded proxy gateway hosts such as Cloudflare Worker `x-forwarded-host` |
| `proxyViewerCookieMaxAgeSeconds` | `PROXY_VIEWER_COOKIE_MAX_AGE_SECONDS` | 7 days | Viewer cookie/session lifetime aligned with Better Auth defaults |
| `proxyViewerCookieRefreshSeconds` | `PROXY_VIEWER_COOKIE_REFRESH_SECONDS` | 1 day | Minimum interval before refreshing viewer sessions against Better Auth |
| `proxyBootstrapGrantTtlSeconds` | `PROXY_BOOTSTRAP_GRANT_TTL_SECONDS` | 5 minutes | One-time proxy-domain bootstrap grant lifetime |
| `proxiedSiteTtlSeconds` | `PROXIED_SITE_TTL_SECONDS` | 90 days | Long soft TTL renewed while a Bud/proxied site remains active |
| `proxySharingEnabled` | `PROXY_SHARING_ENABLED` | off | Share links for web views (plan/web-view-sharing). Off also refuses existing guest sessions. On in production through `render.yaml` while only test users can sign in; `bud.show` must be on the Public Suffix List before sign-ups open |
| `proxyGuestCookieName` | (derived) | `__Host-bud_proxy_guest` on https, else `bud_proxy_guest` | A share guest's cookie |
| `proxyShareMaxActivePerOwner` | `PROXY_SHARE_MAX_ACTIVE_PER_OWNER` | 50 | Live share links per owner |
| `proxyGuestRequestsPerMinute` | `PROXY_GUEST_REQUESTS_PER_MINUTE` | 600 | Requests per guest session per minute |
| `proxyShareRequestsPerMinute` | `PROXY_SHARE_REQUESTS_PER_MINUTE` | 1200 | Requests per share (all its guests) per minute |
| `proxyShareMaxConcurrentStreams` | `PROXY_SHARE_MAX_CONCURRENT_STREAMS` | 16 | Concurrent proxied HTTP streams per share |
| `proxyShareMaxWebSockets` | `PROXY_SHARE_MAX_WEBSOCKETS` | 8 | Concurrent proxied WebSockets per share |
| `proxyShareMaxBytesPerDay` | `PROXY_SHARE_MAX_BYTES_PER_DAY` | 1 GiB | Guest response bytes per share per UTC day |
| `proxyShareLinkAttemptsPerMinute` | `PROXY_SHARE_LINK_ATTEMPTS_PER_MINUTE` | 30 | `peek`/`accept` calls per client address per minute |
| `betterAuthUrl` | `BETTER_AUTH_URL` | http://localhost:3000 | Public auth base URL |
| `appBaseUrl` | `APP_BASE_URL` | `BETTER_AUTH_URL` or http://localhost:3000 | Browser origin used when generating Bud claim URLs |
| `betterAuthBasePath` | fixed | `/api/auth` | Better Auth mount path and OAuth issuer path |
| `betterAuthSecret` | `BETTER_AUTH_SECRET` | dev-better-auth-secret-change-me | Better Auth signing/encryption secret |
| `apiAudience` | `API_AUDIENCE` | `APP_BASE_URL` + `/api` | Audience/resource for JWT access tokens |
| `oauthTrustedClientIds` | `OAUTH_TRUSTED_CLIENT_IDS` | - | Trusted OAuth client ids cached by Better Auth |
| `betterAuthTrustedOrigins` | `BETTER_AUTH_TRUSTED_ORIGINS` | http://localhost:5173 | Allowed browser origins for Better Auth and direct service CORS |
| `githubClientId` | `GITHUB_CLIENT_ID` | - | GitHub OAuth client id |
| `githubClientSecret` | `GITHUB_CLIENT_SECRET` | - | GitHub OAuth client secret |
| `googleClientId` | `GOOGLE_CLIENT_ID` | - | Google OAuth client id |
| `googleClientSecret` | `GOOGLE_CLIENT_SECRET` | - | Google OAuth client secret |
| `openaiApiKey` | `OPENAI_API_KEY` | - | OpenAI API key |
| `ds4DirectBaseUrl` | `DS4_DIRECT_BASE_URL` | - | Optional direct local-dev ds4 OpenAI-compatible Responses base URL; enables ds4 provider registration when set |
| `ds4DirectModel` | `DS4_DIRECT_MODEL` | deepseek-v4-flash | Model string sent to the local ds4 Responses endpoint |
| `ds4DirectContextTokens` | `DS4_DIRECT_CONTEXT_TOKENS` | 100000 | Context-window metadata advertised for direct ds4 fallback models |
| `ds4DirectMaxOutputTokens` | `DS4_DIRECT_MAX_OUTPUT_TOKENS` | 384000 | Max-output metadata and default output-token cap for direct ds4 requests |
| `defaultModel` | `DEFAULT_MODEL` or `OPENAI_MODEL` | gpt-6-luna | Product model for agent requests that omit `model` |
| `agentMaxSteps` | `AGENT_MAX_STEPS` | 1000 | Max tool calls per request |
| `agentMaxOutputTokens` | `AGENT_MAX_OUTPUT_TOKENS` | 128000 | Global upper bound for response tokens before selected-model capability caps are applied |
| `agentReasoningEffortDefault` | `AGENT_REASONING_EFFORT` | low | Compatibility fallback for non-catalog model overrides |
| `agentAutoCompactionRatio` | `AGENT_AUTO_COMPACTION_RATIO` | 0.9 | Usable-input threshold ratio for automatic compaction, clamped to at most 0.9 (Codex parity) |
| `agentContextDriftDebug` | `AGENT_CONTEXT_DRIFT_DEBUG` | false | Enable local-only model context drift snapshots and diffs under `.bud-debug/` |
| `runLogMaxBytes` | `RUN_LOG_MAX_BYTES` | 100MB | Max stored run logs |
| `terminalIdleTimeoutMinutes` | `TERMINAL_IDLE_TIMEOUT_MINUTES` | 30 | Mark session idle |
| `terminalIdleCleanupHours` | `TERMINAL_IDLE_CLEANUP_HOURS` | 0 | Close idle sessions (`0` disables destructive cleanup) |
| `pushWorkerPollMs` | `PUSH_WORKER_POLL_MS` | 5000 | Polling interval for pending push-outbox rows |
| `pushWorkerBatchSize` | `PUSH_WORKER_BATCH_SIZE` | 10 | Max outbox rows to claim per worker batch |
| `apnsKeyId` | `APNS_KEY_ID` | - | APNs signing key id |
| `apnsTeamId` | `APNS_TEAM_ID` | - | Apple developer team id |
| `apnsKeyFile` | `APNS_KEY_FILE` | - | Optional path to the APNs `.p8` private key secret file; read only when `APNS_KEY_ID` and `APNS_TEAM_ID` are both set and takes precedence over `APNS_PRIVATE_KEY` |
| `apnsPrivateKey` | `APNS_KEY_FILE` or `APNS_PRIVATE_KEY` | - | Resolved APNs private key contents from a secret file or multiline inline env value |
| `apnsDefaultTopic` | `APNS_DEFAULT_TOPIC` | - | Optional fallback APNs topic when an endpoint omits `app_id` |
| `apnsAllowedTopics` | `APNS_ALLOWED_TOPICS` | chat.bud.app,chat.bud.app.staging | Comma-separated APNs topic allowlist accepted by push endpoint registration |

**Protocol Constants**:
- `PROTO_VERSION = "0.1"` - Base WebSocket protocol
- `TERMINAL_PROTO_VERSION = "0.2"` - Terminal extensions

**Type Exports**:
- `ReasoningEffortSetting` - catalog `ReasoningLevel` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)

`config.blob` selects the blob store used for Bud content: `kind` from
`BLOB_STORE` through `resolveBlobStoreKind` (`local` outside production by
default, `unconfigured` in production when unset, and `local` refused in
production), `dir` from `BLOB_DIR`, and the `BLOB_S3_*` settings. See
[`blob/blob.spec.md`](./blob/blob.spec.md).

## Subfolders

### `google/` → [google.spec.md](./google/google.spec.md)

Direct Google OAuth with owner-scoped encrypted credentials and Calendar, Gmail
and Drive tools in durable human chats. Service-specific incremental consent is
separate from Google login; canceled extra consent preserves existing grants.
No external MCP service is required. See the Google spec for transfer limits.

### `web-retrieval/` → [web-retrieval.spec.md](./web-retrieval/web-retrieval.spec.md)

Provider-neutral public search/read backed by Firecrawl and owner/thread-scoped
durable evidence. Enabled by `WEB_RETRIEVAL_ENABLED=1` plus `FIRECRAWL_API_KEY`.
Server readiness checks its schema before advertising enabled tools; bounded
minute cleanup is drained before database shutdown. No daemon upgrade required.

### `machines/` → [machines.spec.md](./machines/machines.spec.md)

The grant check: whether a thread's Bud may use a machine, and which machine is its default.

### `buds/` → [buds.spec.md](./buds/buds.spec.md)

Creating agent Buds, with or without a default machine.

### `bud-content/` → [bud-content.spec.md](./bud-content/bud-content.spec.md)

A Bud's own content (`BUD.md` and skills) as a service-managed git repository: one packfile per commit in the blob store, with `bud.content_commit` as the pointer.

### `blob/` → [blob.spec.md](./blob/blob.spec.md)

Immutable blob storage behind one interface, on local files or S3.

### `personal-data/` → [personal-data.spec.md](./personal-data/personal-data.spec.md)

Authenticated, bounded mobile batch ingestion and owner-scoped status, with atomic raw-event/processing-job persistence. Projections and automations remain future phases.

### `auth/` → [auth.spec.md](./auth/auth.spec.md)

Better Auth runtime integration plus session/profile/ownership helpers used by authenticated API routes, now including OAuth Provider/JWT foundations for native mobile auth.

### `agent/` → [agent.spec.md](./agent/agent.spec.md)

Agent orchestration for tool-calling loops using the LLM provider abstraction, now split into conversation-loading, model-running, terminal-tool execution, terminal CLI web view commands, transcript-writing, cached cwd path-context stamping, and cancellation ownership units.

### `llm/` → [llm.spec.md](./llm/llm.spec.md)

Provider-agnostic LLM abstraction layer with canonical types and provider implementations (OpenAI, Anthropic, direct local ds4, and Bud-local ds4).

### `db/` → [db.spec.md](./db/db.spec.md)

Database layer with Drizzle ORM - connection, schema definitions, and helper functions.

### `notifications/` → [notifications/notifications.spec.md](./notifications/notifications.spec.md)

Push notification helpers covering unread attention math, APNs delivery, and outbox processing.

### `routes/` → [routes.spec.md](./routes/routes.spec.md)

REST API route handlers for buds, current-user auth surfaces, device claims, proxy/file sessions, product proxied sites, and split thread/message/agent/terminal/file-viewer modules, all enforcing per-user ownership across browser-facing resources.

### `runtime/` → [runtime.spec.md](./runtime/runtime.spec.md)

Runtime managers for terminal sessions, cached daemon cwd path context, extracted terminal-runtime ownership units, generic event buses, the dedicated agent runtime snapshot/resume store, and Phase 1 daemon operation/stream persistence helpers.

### `terminal/` → [terminal.spec.md](./terminal/terminal.spec.md)

Terminal proto 0.3 wire types plus the freshness helper (the 0.2 REPL program registry and the legacy `ContextSyncService` were deleted in the stem cutover / Phase 3 cleanup).

### `proto/` → [proto/proto.spec.md](./proto/proto.spec.md)

Phase 0 daemon-network upgrade helpers and compatibility protobuf wire codec for the transport-independent Bud envelope.

### `proxy/` → [proxy/proxy.spec.md](./proxy/proxy.spec.md)

Phase 4 localhost proxy helpers plus product proxied-site helpers for strict target/method validation, carrier-neutral data-plane readiness checks, owned `proxy_session` / durable `proxied_site` persistence, private viewer grants/cookies, endpoint-host local-app cookie filtering, daemon `proxy_open` dispatch, bounded request-body forwarding plus response streaming over the selected WebSocket/HTTP2 carrier, and Phase 5 endpoint-host WebSocket upgrades over the `proxy_ws_*` daemon frame family.

### `files/` → [files/files.spec.md](./files/files.spec.md)

Phase 4.4/Phase 7 file-session helpers and HTTP edge runtime for strict relative path validation, daemon-preflighted absolute POSIX path normalization, file permission normalization, carrier-neutral data-plane readiness checks, owned `file_session` persistence, thread terminal-session context and message-time cwd hints on daemon `file_open` dispatch, metadata-only daemon `file_resolve` dispatch, and bounded stat/read/range response streaming over the selected WebSocket/HTTP2 carrier.

### `grpc/` → [grpc.spec.md](./grpc/grpc.spec.md)

HTTP/2 gRPC daemon control and data gateways using grpc-js/proto-loader, isolated behind the transport router and bounded `BudEnvelope.frame_json` compatibility adapter.

### `transport/` → [transport/transport.spec.md](./transport/transport.spec.md)

Daemon-facing transport router boundary. Runtime code should depend on this interface instead of importing WebSocket gateway send helpers directly. The composite implementation follows `DAEMON_TRANSPORT_POLICY`, keeps WebSocket as the default baseline carrier while optional gRPC control/data adapters remain available, and owns process-local gateway drain state for refusing new long-lived daemon work during shutdown/deploy windows. The folder tracks carrier-neutral runtime stream state, carrier health and selection observability, credit caps, per-Bud stream concurrency, final-offset validation, and generic stream dispatch used by localhost proxy, file, and Bud-local LLM responses.

### `ws/` → [ws.spec.md](./ws/ws.spec.md)

WebSocket gateway composition plus extracted Bud connection, tracker, protocol, and debug helpers.

### `scripts/` → [scripts.spec.md](./scripts/scripts.spec.md)

Database utility scripts for development and auth/bootstrap operations (seeding, migrations, inspection, local iOS client provisioning, staging iOS client provisioning, production iOS client provisioning).

## Architecture

```
                              ┌─────────────────────────────────────┐
                              │              server.ts              │
                              │         (Fastify instance)          │
                              └───────────────┬─────────────────────┘
                                              │
        ┌───────────────┬───────────────┬─────┴─────┬───────────────┬───────────────┬───────────────┐
        │               │               │           │               │               │               │
        ▼               ▼               ▼           ▼               ▼               ▼               ▼
  ┌──────────┐   ┌──────────┐   ┌──────────┐ ┌──────────┐   ┌──────────┐   ┌──────────┐   ┌──────────────┐
  │  routes/ │   │    ws/   │   │  agent/  │ │   llm/   │   │ runtime/ │   │   db/    │   │notifications/│
  │          │   │          │   │          │ │          │   │          │   │          │   │              │
  │ REST API │   │ WS gates │   │ Agent    │ │ Provider │   │ Managers │   │ Drizzle  │   │ APNs/Outbox  │
  │          │   │          │   │ Service  │ │ Registry │   │          │   │          │   │              │
  └──────────┘   └──────────┘   └────┬─────┘ └────┬─────┘   └──────────┘   └──────────┘   └──────────────┘
                                     │            │
                                     └─────┬──────┘
                                           ▼
                                   ┌──────────────┐
                                   │  providers/  │
                                   │OpenAI/ds4/etc│
                                   └──────────────┘
```

## Request Flow Examples

### User Sends Chat Message

```
POST /api/threads/:id/messages
         │
         ▼
    routes/threads/messages.ts
         │
         ├─► Insert message to DB
         │
         └─► agentService.startUserMessage()
                  │
                  ├─► threadTitleService.maybeGenerateFromFirstUserMessage() [fire-and-forget on first durable user row]
                  │
                  ▼
             agent/agent-service.ts
                  │
                  ├─► conversation-loader.ts
                  │
                  ├─► model-runner.ts
                  │         │
                  │         ▼
                  ├─► provider.invoke() ───────────────► llm/providers/*
                  │                                    │
                  │                                    ▼
                  │                            OpenAI Responses API
                  │
                  ├─► Extract tool_call or final
                  │
                  ├─► terminal-tool-executor.ts / terminal-cli.ts → web-view-cli.ts
                  │
                  └─► transcript-writer.ts / agent runtime / notifications outbox
```

### Bud Daemon Connects

```
WS /ws
   │
   ▼
ws/bud-connection.ts
   │
   ├─► Parse hello frame
   │
   ├─► Enrollment token OR challenge-response
   │
   ├─► Create/update bud record
   │
   └─► Register in sessions map

### Device Claim Bootstrap

```
POST /api/device-auth/start
         │
         ▼
   routes/device-auth.ts
         │
         ├─► Persist pending claim + poll secret hash
         ├─► Return claim URL for /devices/claim/$flowId
         │
Browser approves claim after OAuth login
         │
         ▼
POST /api/device-auth/flows/:flowId/approve
         │
         ├─► Reuse or create bud by installation_id
         ├─► Issue fresh device_secret
         └─► Mark flow approved for Bud polling
```
```

## Dependencies

| Package | Purpose |
|---------|---------|
| `fastify` | HTTP framework |
| `google-auth-library` | Direct Google OAuth code exchange and refresh |
| `@fastify/websocket` | WebSocket support |
| `@grpc/grpc-js` | Native gRPC over HTTP/2 daemon control gateway |
| `@grpc/proto-loader` | Dynamic protobuf loading for the isolated daemon gateway adapter |
| `fastify-sse-v2` | Server-Sent Events |
| `better-auth` | Browser authentication and OAuth |
| `openai` | OpenAI SDK |
| `@anthropic-ai/sdk` | Anthropic SDK |
| `drizzle-orm` | Database ORM |
| `pg` | PostgreSQL client |
| `zod` | Request validation |
| `ulid` | ID generation |
| `pino` | Logging (via Fastify) |
| `dotenv` | Environment config |
| `isomorphic-git` | Git object format and packfiles for Bud content |
| `diff` | Unified text diffs for the Bud content changelog |
| `@aws-sdk/client-s3` | S3 blob store |

---

*Referenced by: [../service.spec.md](../service.spec.md)*

## Standard automation capabilities

Durable invocations, automation scheduling, app-key requests, agent automation
proposals and existing-contact reviews are always enabled by readInvocationSettings.
The five former rollout variables (AGENT_INVOCATION_MODE, AUTOMATIONS_ENABLED,
APP_DATA_KEYS_ENABLED, AUTOMATION_PROPOSALS_ENABLED and
AUTOMATION_EXISTING_CONTACT_REVIEWS_ENABLED) are no longer read. Stale overrides
cannot hide tools. AGENT_AUTOMATION_CONCURRENCY_PER_BUD remains configurable.

Composition passes the same enabled capabilities to tools, routes and status.
Readiness verifies invocation, app-key and proposal schemas, including migrations
0033/0034, before starting workers. Shutdown drains admission before execution
and database pools. Human review and ownership checks remain enforced.
Database admission locks still reject overlapping legacy processes and unresolved
legacy questions on cutover; removing feature flags does not bypass data integrity.
See [rollout plan](../../plan/rolled-out-capability-defaults.md).

## Browser runtime composition

`browser/` ([spec](./browser/browser.spec.md)) provides the production broker,
fenced repository, bounded transport correlation and owned cleanup. `server.ts`
checks workspace identity/order on `browser_session` and shared authority/lifecycle
on `browser_resource` before starting the invocation worker, supplies
both CLI transports with a `BrowserCellExecutor` backed by that broker, starts cleanup and stops it during close.
No prototype host/relay is involved. Phase 2 also composes control recovery,
authorized viewer routes and a separate bounded media WebSocket relay before
worker startup. Shutdown stops media/capture eligibility before pool disposal.
The daemon media URL derives from the configured public Better Auth origin.
Browser handoffs reuse normal agent transcript/SSE and durable invocation waits;
private images and input never enter those channels.

## Turn timing composition

`server.ts` subscribes the shared DB's post-commit invocation timing publisher to
`agentRuntime.emit(... agent.turn_timing ...)` and unsubscribes on close. Readiness
invalidates inconsistent leftover intervals and expired running intervals; valid
running leases survive overlapping startup. Migration 0043 is required first.
Existing lease recovery remains responsible for invocation lifecycle recovery.

## Browser state and access logging (Phase 7f)

`access-log.ts` supplies `registerAccessLog` and the tested `accessLogLevel` policy;
`access-log.test.ts` validates severity and template-only output. `server.ts`
disables Fastify's paired request logs and registers one completion summary with
method, route template, status, duration and request correlation. Routine successful
status reads/streams are DEBUG; other successes INFO; 4xx and slow finite requests
(>=1000ms) WARN; all 5xx ERROR. Stream duration is not a slow-request warning.
Query strings/bodies are absent; development pretty output uses single lines.

Browser routes now initialize one PostgreSQL LISTEN connection onReady, verify
migration 0042 and stop it on shutdown. Their dedicated state WebSockets replace
healthy browser HTTP polling; see `browser/browser.spec.md`. Coordinate migration,
service/shared web deployment and client reload. No daemon/native bridge changes.

## Mobile performance instrumentation and worker wakeups

`access-log.ts` adds finite-response `Server-Timing: total` through `onSend`,
serialized UTF-8 response bytes, returned row count, and raw SSE headers/first-frame
timing. These exclude transfer/decode and do not expose payloads or query strings.
Serialization/send measurements use synchronous callback hooks so instrumentation
does not defer explicit replies from existing async handlers. Tests cover that
lifecycle alongside timing, privacy, severity and SSE frame boundaries.
Every response also gets an `'error'` listener that logs `Response stream error` with the
route and error code. Without it, an error emitted on one response (such as a write after
end on an SSE stream) is an uncaught exception that ends the process
([debug note](../../debug/sse-write-after-end-crash.md)).
`server.ts` exposes Server-Timing through allowed-origin CORS, connects committed
invocation hints to the worker and ordered public lifecycle publisher, and drains
publication before database shutdown. See the backend-mobile-performance plan.

## Route latency histograms

`request-metrics.ts` / `.test.ts` implement bounded route-template histograms and
aggregation/quantile checks. `access-log.ts` observes finite HTTP completions
independent of log severity, exporting INFO intervals every 60s and on close.
Counts, duration buckets and measured response bytes exclude identities/content.
SSE first-frame timing remains separate. See the client-state-performance runbook.

## Terminal browser execution

`server.ts` registers the same browser executor for CLI and provider calls
during durable service startup. The [agent CLI](agent/agent.spec.md#browser-cli)
and [browser broker](browser/browser.spec.md) share the live control manager.
Shutdown unregisters CLI access before stopping browser control.

## Machine mirror

`server.ts` registers the [Bud content](bud-content/bud-content.spec.md)
manifest and file endpoints. Each request needs a scoped daemon sync ticket
and a live grant on the current authenticated transport.

[Delegation](agent/agent.spec.md#delegation-commands) uses `server.ts` to
register and remove the post-commit thread interruption callback alongside
the invocation runtime.
