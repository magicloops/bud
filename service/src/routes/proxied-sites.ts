import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import WebSocket from "ws";
import { z } from "zod";
import { config } from "../config.js";
import { listenerState } from "../proxy/listener-state.js";
import { threadMayUseMachine } from "../machines/grants.js";
import { getAuthorizedMachine, getAuthorizedThread, requireViewer } from "../auth/session.js";
import {
  resolveProxyTransportStatus,
  resolveWebSocketProxyTransportStatus,
  serializeProxyTransportStatus,
} from "../proxy/proxy-session.js";
import { browserGone, openProxiedSiteEdgeStream } from "../proxy/proxy-edge.js";
import { openProxiedSiteWebSocketEdge } from "../proxy/proxy-ws-edge.js";
import { countActiveProxyWebSocketRuntimeSessionsForShare } from "../proxy/proxy-ws-runtime.js";
import { ownerAccessor, type GuestStreamGuard, type ProxyAccessor } from "../proxy/proxy-accessor.js";
import { trackGuestStream, type GuestStreamEnd } from "../proxy/guest-streams.js";
import { guestClientIp, guestLimits } from "../proxy/guest-limits.js";
import { sendGuestPage, sendShareLandingPage, wantsHtml } from "../proxy/guest-pages.js";
import {
  ShareTokenBodySchema,
  acceptShare,
  buildGuestCookie,
  guestSessionLive,
  peekShare,
  resolveGuestSession,
} from "../proxy/proxied-site-share.js";
import {
  AttachThreadWebViewBodySchema,
  CreateProxiedSiteBodySchema,
  AppReviewSchema,
  confirmAppSite,
  CreateViewerGrantBodySchema,
  ProxiedSiteValidationError,
  UpdateProxiedSiteBodySchema,
  attachThreadWebView,
  buildViewerCookie,
  consumeViewerGrant,
  createOrReuseProxiedSite,
  createViewerGrant,
  detachThreadWebView,
  effectiveProxiedSiteState,
  gatewayOrigin,
  getAuthorizedProxiedSite,
  resolveAuthorizedProxiedSiteHost,
  getProxiedSiteByEndpointHost,
  getThreadWebViewForThread,
  isProxiedSiteOpenable,
  listAuthorizedProxiedSitesForMachine,
  proxiedSiteViewUrl,
  readCookie,
  resolveProxyGatewayHost,
  resolveViewerSession,
  serializeProxiedSite,
  updateAuthorizedProxiedSite,
  disableAuthorizedProxiedSite,
  type ProxiedSiteRow,
} from "../proxy/proxied-site.js";
import { retiredAccess } from "../proxy/app-identity.js";
import { refreshListeners } from "../proxy/listener-watch.js";
import { ThreadParamsSchema, requireAuthorizedThreadAccess } from "./threads/shared.js";
import { registerProxiedSiteShareRoutes } from "./proxied-site-shares.js";
import { asMachineId } from "../db/schema.js";

const MachineProxiedSitesParamsSchema = z.object({
  machineId: z.string().min(1).transform(asMachineId),
});

const ProxiedSiteParamsSchema = z.object({
  proxiedSiteId: z.string().min(1),
});

const ResolveProxiedSiteQuerySchema = z.object({
  endpoint_host: z.string().min(1).max(253).regex(/^[a-zA-Z0-9.:[\]-]+$/),
});

const BootstrapQuerySchema = z.object({
  grant: z.string().min(1),
  to: z.string().optional(),
});

export async function registerProxiedSiteRoutes(server: FastifyInstance): Promise<void> {
  await registerProxiedSiteShareRoutes(server);

  server.post("/api/machines/:machineId/proxied-sites", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = MachineProxiedSitesParamsSchema.parse(request.params);
    if (!(await getAuthorizedMachine(viewer, params.machineId))) {
      return reply.status(404).send({ error: "machine_not_found" });
    }

    const bodyResult = CreateProxiedSiteBodySchema.safeParse(request.body ?? {});
    if (!bodyResult.success) {
      return reply.status(400).send({
        error: "invalid_proxied_site_request",
        message: bodyResult.error.issues[0]?.message ?? "Invalid proxied site request",
      });
    }

    try {
      const result = await createOrReuseProxiedSite({
        viewer,
        machineId: params.machineId,
        body: bodyResult.data,
      });
      const websocketTransportStatus = resolveWebSocketProxyTransportStatus(result.site.machineId);
      return reply
        .status(result.reused ? 200 : 201)
        .send(serializeProxiedSite(result.site, result.transportStatus, websocketTransportStatus));
    } catch (err) {
      if (err instanceof ProxiedSiteValidationError) {
        return reply.status(400).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  server.get("/api/machines/:machineId/proxied-sites", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = MachineProxiedSitesParamsSchema.parse(request.params);
    if (!(await getAuthorizedMachine(viewer, params.machineId))) {
      return reply.status(404).send({ error: "machine_not_found" });
    }

    const { thread_id } = (request.query ?? {}) as { thread_id?: unknown };
    if (thread_id !== undefined) {
      const thread = ThreadParamsSchema.safeParse({ threadId: thread_id });
      if (!thread.success) return reply.status(400).send({ error: "invalid_thread" });
      const owned = await getAuthorizedThread(viewer, thread.data.threadId);
      if (!owned || !await threadMayUseMachine(owned.threadId, params.machineId)) {
        return reply.status(404).send({ error: "machine_not_found" });
      }
    }
    const transportStatus = resolveProxyTransportStatus(params.machineId);
    const websocketTransportStatus = resolveWebSocketProxyTransportStatus(params.machineId);
    const sites = await listAuthorizedProxiedSitesForMachine({
      viewer,
      machineId: params.machineId,
    });

    const retired = await retiredAccess(viewer.userId, params.machineId, sites);
    return {
      proxied_sites: sites.map((site) => ({
        ...serializeProxiedSite(site, transportStatus, websocketTransportStatus),
        retired_access: retired.get(site.proxiedSiteId),
      })),
      transport: serializeProxyTransportStatus(transportStatus),
      websocket_transport: serializeProxyTransportStatus(websocketTransportStatus),
    };
  });

  server.get("/api/proxied-sites/resolve", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }
    const query = ResolveProxiedSiteQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.status(400).send({ error: "invalid_proxy_host" });
    }
    const site = await resolveAuthorizedProxiedSiteHost(viewer, query.data.endpoint_host);
    if (!site) {
      return reply.status(404).send({ error: "proxied_site_not_found" });
    }
    reply.header("Cache-Control", "no-store");
    return serializeProxiedSite(site, resolveProxyTransportStatus(site.machineId));
  });

  server.get("/api/proxied-sites/:proxiedSiteId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = ProxiedSiteParamsSchema.parse(request.params);
    const site = await getAuthorizedProxiedSite(viewer, params.proxiedSiteId);
    if (!site) {
      return reply.status(404).send({ error: "proxied_site_not_found" });
    }

    const transportStatus = resolveProxyTransportStatus(site.machineId);
    const websocketTransportStatus = resolveWebSocketProxyTransportStatus(site.machineId);
    return serializeProxiedSite(site, transportStatus, websocketTransportStatus);
  });

  server.patch("/api/proxied-sites/:proxiedSiteId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = ProxiedSiteParamsSchema.parse(request.params);
    const bodyResult = UpdateProxiedSiteBodySchema.safeParse(request.body ?? {});
    if (!bodyResult.success) {
      return reply.status(400).send({ error: "invalid_proxied_site_update" });
    }

    try {
      const site = await updateAuthorizedProxiedSite({
        viewer,
        proxiedSiteId: params.proxiedSiteId,
        body: bodyResult.data,
      });
      if (!site) {
        return reply.status(404).send({ error: "proxied_site_not_found" });
      }
      const transportStatus = resolveProxyTransportStatus(site.machineId);
      const websocketTransportStatus = resolveWebSocketProxyTransportStatus(site.machineId);
      return serializeProxiedSite(site, transportStatus, websocketTransportStatus);
    } catch (err) {
      if (err instanceof ProxiedSiteValidationError) {
        return reply.status(400).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  server.delete("/api/proxied-sites/:proxiedSiteId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = ProxiedSiteParamsSchema.parse(request.params);
    const site = await disableAuthorizedProxiedSite({
      viewer,
      proxiedSiteId: params.proxiedSiteId,
    });
    if (!site) {
      return reply.status(404).send({ error: "proxied_site_not_found" });
    }

    const transportStatus = resolveProxyTransportStatus(site.machineId);
    const websocketTransportStatus = resolveWebSocketProxyTransportStatus(site.machineId);
    return serializeProxiedSite(site, transportStatus, websocketTransportStatus);
  });

  server.post("/api/threads/:threadId/web-view/attach", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }

    const bodyResult = AttachThreadWebViewBodySchema.safeParse(request.body ?? {});
    if (!bodyResult.success) {
      return reply.status(400).send({ error: "invalid_web_view_attach" });
    }

    try {
      const attachment = await attachThreadWebView({
        viewer: access.viewer,
        thread: access.thread,
        proxiedSiteId: bodyResult.data.proxied_site_id,
        selectedPath: bodyResult.data.path,
      });
      if (!attachment) {
        return reply.status(404).send({ error: "proxied_site_not_found" });
      }
      return {
        thread_id: attachment.threadId,
        machine_id: attachment.machineId,
        proxied_site_id: attachment.proxiedSiteId,
        selected_path: attachment.selectedPath,
        created_at: attachment.createdAt.toISOString(),
        updated_at: attachment.updatedAt.toISOString(),
      };
    } catch (err) {
      if (err instanceof ProxiedSiteValidationError) {
        return reply.status(400).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  server.delete("/api/threads/:threadId/web-view", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }

    const detached = await detachThreadWebView({
      viewer: access.viewer,
      threadId: params.threadId,
    });
    return { ok: true, detached };
  });

  server.get("/api/threads/:threadId/web-view", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }

    const webView = await getThreadWebViewForThread({
      viewer: access.viewer,
      threadId: params.threadId,
    });
    if (!webView) {
      return { web_view: null };
    }

    const transportStatus = resolveProxyTransportStatus(webView.site.machineId);
    const websocketTransportStatus = resolveWebSocketProxyTransportStatus(webView.site.machineId);
    return {
      web_view: {
        thread_id: webView.attachment.threadId,
        machine_id: webView.attachment.machineId,
        proxied_site_id: webView.attachment.proxiedSiteId,
        selected_path: webView.attachment.selectedPath,
        created_at: webView.attachment.createdAt.toISOString(),
        updated_at: webView.attachment.updatedAt.toISOString(),
        proxied_site: serializeProxiedSite(webView.site, transportStatus, websocketTransportStatus),
      },
    };
  });

  server.post("/api/proxied-sites/:proxiedSiteId/confirm-app", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) return;
    const { proxiedSiteId } = ProxiedSiteParamsSchema.parse(request.params);
    const input = AppReviewSchema.safeParse(request.body);
    if (!input.success) return reply.status(400).send({ error: "invalid_app_review" });
    const site = await getAuthorizedProxiedSite(viewer, proxiedSiteId);
    const thread = input.data.thread_id;
    if (
      !site ||
      (thread && (!(await getAuthorizedThread(viewer, thread)) || !(await threadMayUseMachine(thread, site.machineId))))
    )
      return reply.status(404).send({ error: "proxied_site_not_found" });
    try {
      const next = await confirmAppSite(viewer, proxiedSiteId, input.data);
      if (!next) return reply.status(404).send({ error: "proxied_site_not_found" });
      await refreshListeners(next.machineId);
      return serializeProxiedSite(next, resolveProxyTransportStatus(next.machineId));
    } catch (error) {
      if (error instanceof ProxiedSiteValidationError)
        return reply.status(409).send({ error: error.code, message: error.message });
      throw error;
    }
  });

  server.post("/api/proxied-sites/:proxiedSiteId/viewer-grants", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const params = ProxiedSiteParamsSchema.parse(request.params);
    const bodyResult = CreateViewerGrantBodySchema.safeParse(request.body ?? {});
    if (!bodyResult.success) {
      return reply.status(400).send({ error: "invalid_viewer_grant_request" });
    }

    const site = await getAuthorizedProxiedSite(viewer, params.proxiedSiteId);
    if (!site) {
      return reply.status(404).send({ error: "proxied_site_not_found" });
    }

    try {
      const grant = await createViewerGrant({
        viewer,
        site,
        path: bodyResult.data.path,
      });
      return {
        bootstrap_url: grant.bootstrapUrl,
        view_url: grant.viewUrl,
        expires_at: grant.expiresAt.toISOString(),
      };
    } catch (err) {
      if (err instanceof ProxiedSiteValidationError) {
        return reply.status(410).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  server.route({
    method: "GET",
    url: "/*",
    async handler(request, reply) {
      return handleProxyGatewayHttpRoute(request, reply);
    },
    async wsHandler(socket: WebSocket, request: FastifyRequest) {
      await handleProxiedSiteGatewayWebSocketRequest({ socket, request });
    },
  });

  server.route({
    method: "HEAD",
    url: "/*",
    async handler(request, reply) {
      return handleProxyGatewayHttpRoute(request, reply);
    },
  });
  server.route({
    method: ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    url: "/*",
    async handler(request, reply) {
      return handleProxyGatewayHttpRoute(request, reply);
    },
  });
}

async function handleProxyGatewayHttpRoute(request: FastifyRequest, reply: FastifyReply) {
  const endpointHost = resolveProxyGatewayHost(request.headers);
  if (!config.proxyGatewayEnabled || !endpointHost) {
    return reply.status(404).send(request.method === "HEAD" ? undefined : { error: "not_found" });
  }

  const url = new URL(request.url, `http://${endpointHost}`);
  if (isReservedGatewayPath(url.pathname)) {
    return handleReservedGatewayPath({ endpointHost, pathname: url.pathname, request, reply });
  }

  return handleProxiedSiteGatewayRequest({ endpointHost, request, reply });
}

/**
 * Bud keeps every path under `/__bud/` on an endpoint host for itself: none of
 * them reaches the app (plan/web-view-sharing).
 */
export function isReservedGatewayPath(pathname: string): boolean {
  return pathname === "/__bud" || pathname.startsWith("/__bud/");
}

async function handleReservedGatewayPath(args: {
  endpointHost: string;
  pathname: string;
  request: FastifyRequest;
  reply: FastifyReply;
}) {
  const { request, reply } = args;
  if (args.pathname === "/__bud/bootstrap") {
    if (request.method === "HEAD") {
      return reply.status(405).send();
    }
    const queryResult = BootstrapQuerySchema.safeParse(request.query ?? {});
    if (!queryResult.success) {
      return reply.status(400).send({ error: "invalid_viewer_grant" });
    }
    const consumed = await consumeViewerGrant({
      endpointHost: args.endpointHost,
      grantToken: queryResult.data.grant,
    });
    if (!consumed.ok) {
      return reply.status(401).send({ error: consumed.code });
    }
    reply.header("Set-Cookie", buildViewerCookie(consumed.sessionToken));
    return reply.redirect(proxiedSiteViewUrl(consumed.site, consumed.redirectPath));
  }

  if (config.proxySharingEnabled) {
    if (args.pathname === "/__bud/share" && (request.method === "GET" || request.method === "HEAD")) {
      const site = await getProxiedSiteByEndpointHost(args.endpointHost);
      if (!site) {
        return sendGuestPage(reply, 404, "unavailable");
      }
      return sendShareLandingPage(reply);
    }
    if (args.pathname === "/__bud/share/peek" && request.method === "POST") {
      return handleSharePeek(args.endpointHost, request, reply);
    }
    if (args.pathname === "/__bud/share/accept" && request.method === "POST") {
      return handleShareAccept(args.endpointHost, request, reply);
    }
  }

  return reply.status(404).send(request.method === "HEAD" ? undefined : { error: "not_found" });
}

/** The token body of `peek` and `accept`, rate-limited per client address first. */
async function readShareTokenRequest(endpointHost: string, request: FastifyRequest, reply: FastifyReply) {
  for (const [name, value] of Object.entries(GUEST_JSON_HEADERS)) reply.header(name, value);
  const limited = guestLimits.hit(`ip:${guestClientIp(request)}`, config.proxyShareLinkAttemptsPerMinute);
  if (!limited.ok) {
    reply.header("Retry-After", String(limited.retryAfterSeconds));
    reply.status(429).send({ state: "slow_down" });
    return null;
  }
  const parsed = ShareTokenBodySchema.safeParse(parseJsonBody(request.body));
  const site = await getProxiedSiteByEndpointHost(endpointHost);
  if (!parsed.success || !site) {
    reply.status(200).send({ state: "unavailable" });
    return null;
  }
  return { site, token: parsed.data.token };
}

async function handleSharePeek(endpointHost: string, request: FastifyRequest, reply: FastifyReply) {
  const input = await readShareTokenRequest(endpointHost, request, reply);
  if (!input) {
    return reply;
  }
  return reply.send(await peekShare(input));
}

async function handleShareAccept(endpointHost: string, request: FastifyRequest, reply: FastifyReply) {
  // Only the landing page on this host may use a link up.
  const origin = firstHeader(request.headers.origin);
  if (!origin || origin !== gatewayOrigin(endpointHost)) {
    for (const [name, value] of Object.entries(GUEST_JSON_HEADERS)) reply.header(name, value);
    return reply.status(403).send({ state: "unavailable" });
  }
  const input = await readShareTokenRequest(endpointHost, request, reply);
  if (!input) {
    return reply;
  }
  // The owner opening their own link: say so instead of using it up.
  const owner = await resolveViewerSession({
    site: input.site,
    sessionToken: readCookie(request.headers.cookie, config.proxyViewerCookieName),
  });
  if (owner) {
    return reply.send({ state: "owner_link" });
  }
  const accepted = await acceptShare({
    site: input.site,
    token: input.token,
    userAgent: firstHeader(request.headers["user-agent"]),
  });
  if (!accepted.ok) {
    return reply.send({ state: accepted.offline ? "not_available_now" : "unavailable" });
  }
  reply.header("Set-Cookie", buildGuestCookie(accepted.guestToken, accepted.expiresAt));
  return reply.send({ state: "accepted", redirect: accepted.redirectPath });
}

const GUEST_JSON_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};

function parseJsonBody(body: unknown): unknown {
  if (Buffer.isBuffer(body) || typeof body === "string") {
    const text = body.toString();
    if (text.length > 4096) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return body;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Says what the 401 means to whoever meets it: a browser or curl with no viewer
 * grant, including an agent testing through the view URL instead of the app's
 * local address. It names no site, owner or machine.
 */
export const PROXY_VIEWER_UNAUTHORIZED_MESSAGE = "This web view is private. Open it from Bud while signed in.";

/**
 * Who a gateway request is for: the owner's viewer session first, then a guest's
 * session from a share link. Null when neither lets it in.
 */
async function resolveGatewayAccessor(site: ProxiedSiteRow, cookieHeader: string | string[] | undefined): Promise<
  | { accessor: ProxyAccessor; refreshedViewerToken: string | null }
  | null
> {
  const viewerSession = await resolveViewerSession({
    site,
    sessionToken: readCookie(cookieHeader, config.proxyViewerCookieName),
  });
  if (viewerSession) {
    return {
      accessor: ownerAccessor(viewerSession.viewer),
      refreshedViewerToken: viewerSession.refreshed ? viewerSession.sessionToken : null,
    };
  }
  if (!config.proxySharingEnabled) {
    return null;
  }
  const guest = await resolveGuestSession({
    site,
    token: readCookie(cookieHeader, config.proxyGuestCookieName),
  });
  if (!guest) {
    return null;
  }
  return {
    accessor: {
      kind: "guest",
      ownerUserId: guest.ownerUserId,
      shareId: guest.shareId,
      guestSessionId: guest.guestSessionId,
      guard: guestStreamGuard(site, guest),
    },
    refreshedViewerToken: null,
  };
}

/** What ends this guest's open response or WebSocket early: see GuestStreamGuard. */
function guestStreamGuard(
  site: ProxiedSiteRow,
  guest: { shareId: string; guestSessionId: string; ownerUserId: string; expiresAt: Date | null },
): GuestStreamGuard {
  return {
    expiresAt: guest.expiresAt,
    track: (cancel) => trackGuestStream(guest.shareId, cancel as (reason: GuestStreamEnd) => void),
    stillAllowed: () => guestSessionLive({ siteId: site.proxiedSiteId, guestSessionId: guest.guestSessionId }),
    countBytes: (bytes) => guestLimits.countBytes(guest.shareId, guest.ownerUserId, bytes, config.proxyShareMaxBytesPerDay),
  };
}

/**
 * Whether a browser sent this request from a page on another origin. Web views
 * are sibling hosts, which a browser treats as one site, and the owner's cookie is
 * sent cross-site in the workbench frame: so a cookie alone does not show the
 * request came from this web view's own pages. A request with no Origin is not
 * from a page (curl, a server); it has only the cookie it was given.
 */
function fromAnotherOrigin(request: FastifyRequest, endpointHost: string): boolean {
  const origin = firstHeader(request.headers.origin);
  return origin !== undefined && origin !== gatewayOrigin(endpointHost);
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function hasGuestCookie(cookieHeader: string | string[] | undefined): boolean {
  return config.proxySharingEnabled && readCookie(cookieHeader, config.proxyGuestCookieName) !== null;
}

/** A guest over a limit: why, and when to try again. Checked before any daemon work. */
async function checkGuestLimits(guest: Extract<ProxyAccessor, { kind: "guest" }>): Promise<
  { ok: true } | { ok: false; reason: string; retryAfterSeconds: number }
> {
  const perSession = guestLimits.hit(`guest:${guest.guestSessionId}`, config.proxyGuestRequestsPerMinute);
  if (!perSession.ok) {
    return { ok: false, reason: "guest_rate_limit", retryAfterSeconds: perSession.retryAfterSeconds };
  }
  const perShare = guestLimits.hit(`share:${guest.shareId}`, config.proxyShareRequestsPerMinute);
  if (!perShare.ok) {
    return { ok: false, reason: "share_rate_limit", retryAfterSeconds: perShare.retryAfterSeconds };
  }
  if (await guestLimits.overDailyBytes(guest.shareId, guest.ownerUserId, config.proxyShareMaxBytesPerDay)) {
    return { ok: false, reason: "share_daily_bytes", retryAfterSeconds: guestLimits.secondsUntilReset() };
  }
  return { ok: true };
}

/**
 * One of a share's concurrent stream slots for this request, given back when the
 * browser's connection closes. Called after the asynchronous admission checks,
 * during which the browser may have left: its close is emitted once, so a slot
 * taken for a connection already closed would never be given back. `gone` takes
 * none. The check, the slot and the listener are one tick: no close falls between.
 */
export function holdGuestStreamSlot(
  shareId: string,
  request: FastifyRequest,
  reply: FastifyReply,
  limits: Pick<typeof guestLimits, "acquireStream"> = guestLimits,
): "gone" | "full" | (() => void) {
  if (browserGone(request, reply)) {
    return "gone";
  }
  const release = limits.acquireStream(shareId, config.proxyShareMaxConcurrentStreams);
  if (!release) {
    return "full";
  }
  reply.raw.once("close", release);
  return release;
}

async function handleProxiedSiteGatewayRequest(args: {
  endpointHost: string;
  request: FastifyRequest;
  reply: FastifyReply;
}) {
  const cookieHeader = args.request.headers.cookie;
  // Another origin's page may read nothing here (no CORS), and may not change anything either.
  if (!READ_METHODS.has(args.request.method) && fromAnotherOrigin(args.request, args.endpointHost)) {
    return args.reply.status(403).send({ error: "cross_origin_request" });
  }
  // A guest's browser navigating gets Bud's own pages instead of JSON errors.
  const guestPage = hasGuestCookie(cookieHeader) && wantsHtml(args.request.headers);
  const site = await getProxiedSiteByEndpointHost(args.endpointHost);
  if (!site) {
    return guestPage
      ? sendGuestPage(args.reply, 404, "unavailable")
      : args.reply.status(404).send({ error: "proxied_site_not_found" });
  }
  const state = effectiveProxiedSiteState(site);
  if (state !== "ready" || !isProxiedSiteOpenable(site)) {
    if (guestPage) {
      return sendGuestPage(args.reply, 410, "unavailable");
    }
    return args.reply.status(state === "disabled" ? 403 : 410).send({
      error: state === "disabled" ? "proxied_site_disabled" : "proxied_site_expired",
    });
  }

  const resolved = await resolveGatewayAccessor(site, cookieHeader);
  if (!resolved) {
    if (guestPage) {
      return sendGuestPage(args.reply, 401, "unavailable");
    }
    return args.reply.status(401).send({ error: "proxy_viewer_unauthorized", message: PROXY_VIEWER_UNAUTHORIZED_MESSAGE });
  }
  const { accessor } = resolved;
  if (resolved.refreshedViewerToken) {
    args.reply.header("Set-Cookie", buildViewerCookie(resolved.refreshedViewerToken));
  }

  const asGuestPage = accessor.kind === "guest" && wantsHtml(args.request.headers);
  let release: (() => void) | null = null;
  if (accessor.kind === "guest") {
    args.reply.header("X-Robots-Tag", "noindex, nofollow");
    if (listenerState(site) === "stopped") {
      return asGuestPage ? sendGuestPage(args.reply, 424, "not_available_now")
        : args.reply.status(424).send({ error: "not_available" });
    }
    // A guest's browser installs no service worker from a web view. One would
    // stay after the visit and run on every later page of this host, Bud's own
    // share page (/__bud/share) included, where it could read the next link's
    // token. Browsers mark the script request with this header; pages cannot.
    if (firstHeader(args.request.headers["service-worker"]) === "script") {
      return args.reply.status(403).send({ error: "service_worker_not_available" });
    }
    const limited = await checkGuestLimits(accessor);
    if (!limited.ok) {
      args.reply.header("Retry-After", String(limited.retryAfterSeconds));
      return asGuestPage
        ? sendGuestPage(args.reply, 429, "slow_down", limited.retryAfterSeconds)
        : args.reply.status(429).send({ error: limited.reason });
    }
    const slot = holdGuestStreamSlot(accessor.shareId, args.request, args.reply);
    if (slot === "gone") {
      return args.reply;
    }
    if (slot === "full") {
      args.reply.header("Retry-After", "1");
      return asGuestPage
        ? sendGuestPage(args.reply, 429, "slow_down", 1)
        : args.reply.status(429).send({ error: "share_concurrent_streams" });
    }
    release = slot;
  }

  const transportStatus = resolveProxyTransportStatus(site.machineId);
  if (!transportStatus.available) {
    release?.();
    if (accessor.kind === "guest") {
      return asGuestPage
        ? sendGuestPage(args.reply, 424, "not_available_now")
        : args.reply.status(424).send({ error: "not_available" });
    }
    return args.reply.status(424).send({
      error: transportStatus.code ?? "PROXY_TRANSPORT_UNAVAILABLE",
      message: transportStatus.message ?? "Proxied site is not currently usable",
      transport: serializeProxyTransportStatus(transportStatus),
    });
  }

  const guest = accessor.kind === "guest" ? accessor : null;
  return openProxiedSiteEdgeStream({
    accessor,
    site,
    transportStatus,
    request: args.request,
    reply: args.reply,
    // A guest's errors say nothing about the owner's machine.
    sendError: guest
      ? (status, payload) => asGuestPage
        ? sendGuestPage(args.reply, status, status === 429 ? "slow_down" : status === 401 ? "unavailable" : "not_available_now")
        : args.reply.status(status).send(status >= 500 || status === 424 ? { error: "not_available" } : payload)
      : undefined,
  });
}

async function handleProxiedSiteGatewayWebSocketRequest(args: {
  endpointHost?: string;
  request: FastifyRequest;
  socket: WebSocket;
}) {
  const endpointHost = args.endpointHost ?? resolveProxyGatewayHost(args.request.headers);
  if (!config.proxyGatewayEnabled || !endpointHost) {
    closeSocket(args.socket, 1008, "proxy host not found");
    return;
  }

  const url = new URL(args.request.url, `http://${endpointHost}`);
  if (isReservedGatewayPath(url.pathname)) {
    closeSocket(args.socket, 1008, "not a WebSocket endpoint");
    return;
  }
  // A WebSocket is not held to the same-origin policy: without this, any page
  // could open one here with the viewer's or guest's cookie. Before any other work.
  if (fromAnotherOrigin(args.request, endpointHost)) {
    closeSocket(args.socket, 1008, "origin not allowed");
    return;
  }

  const site = await getProxiedSiteByEndpointHost(endpointHost);
  if (!site) {
    closeSocket(args.socket, 1008, "proxied site not found");
    return;
  }
  const state = effectiveProxiedSiteState(site);
  if (state !== "ready" || !isProxiedSiteOpenable(site)) {
    closeSocket(args.socket, 1008, state === "expired" ? "proxied site expired" : "proxied site disabled");
    return;
  }

  const resolved = await resolveGatewayAccessor(site, args.request.headers.cookie);
  if (!resolved) {
    closeSocket(args.socket, 1008, "proxy viewer unauthorized");
    return;
  }
  const { accessor } = resolved;
  if (accessor.kind === "guest") {
    if (listenerState(site) === "stopped") {
      closeSocket(args.socket, 1013, "not available");
      return;
    }
    const limited = await checkGuestLimits(accessor);
    if (!limited.ok) {
      closeSocket(args.socket, 1013, "try again later");
      return;
    }
    if (countActiveProxyWebSocketRuntimeSessionsForShare(accessor.shareId) >= config.proxyShareMaxWebSockets) {
      closeSocket(args.socket, 1013, "try again later");
      return;
    }
  }

  const transportStatus = resolveWebSocketProxyTransportStatus(site.machineId);
  if (!transportStatus.available) {
    closeSocket(args.socket, 1013, accessor.kind === "guest" ? "not available" : transportStatus.code ?? "proxy WebSocket unavailable");
    return;
  }
  // The browser may have left during the checks above: nothing is registered or
  // opened for a socket whose close will not be heard again.
  if (args.socket.readyState !== WebSocket.OPEN) {
    return;
  }

  await openProxiedSiteWebSocketEdge({
    accessor,
    site,
    transportStatus,
    request: args.request,
    socket: args.socket,
  });
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close(code, reason.slice(0, 120));
  }
}
