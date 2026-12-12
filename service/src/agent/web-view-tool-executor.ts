import type { FastifyBaseLogger } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { threadTable } from "../db/schema.js";
import type { Viewer } from "../auth/session.js";
import {
  DEFAULT_PROXIED_SITE_TARGET_HOST,
  ProxiedSiteValidationError,
  attachThreadWebView,
  createOrReuseProxiedSite,
  detachThreadWebView,
  disableAuthorizedProxiedSite,
  getAuthorizedProxiedSite,
  getThreadWebViewForThread,
  listAuthorizedProxiedSitesForMachine,
  normalizeProxiedSitePath,
  proxiedSiteViewUrl,
  serializeProxiedSite as serializeOwnerSite,
  type ProxiedSiteRow,
  type ThreadWebViewRow,
} from "../proxy/proxied-site.js";
import {
  resolveProxyTransportStatus,
  resolveWebSocketProxyTransportStatus,
  serializeProxyTransportStatus,
  type ProxyTransportStatus,
} from "../proxy/proxy-session.js";
import {
  buildToolArgs,
  type ExecutedWebViewTool,
  type WebViewCallResult,
  type WebViewToolCallDirective,
} from "./contracts.js";
import type { MachineId } from "../db/schema.js";
import { getDefaultMachineForThread } from "../machines/grants.js";

export class WebViewToolExecutor {
  private readonly logger: FastifyBaseLogger;
  private readonly debugEnabled: boolean;

  constructor(logger: FastifyBaseLogger, debugEnabled: boolean) {
    this.logger = logger;
    this.debugEnabled = debugEnabled;
  }

  async execute(
    threadId: string,
    directive: WebViewToolCallDirective,
    ownerUserId?: string | null,
  ): Promise<ExecutedWebViewTool> {
    const args = buildToolArgs(directive);
    const thread = await db.query.threadTable.findFirst({
      where: eq(threadTable.threadId, threadId),
    });
    if (!thread) {
      return this.buildExecution(
        directive,
        args,
        {
          kind: "web_view",
          action: actionForDirective(directive),
          error: "thread_not_found",
        },
        "Thread was not found",
      );
    }

    const userId = ownerUserId ?? thread.createdByUserId;
    if (!userId) {
      return this.buildExecution(
        directive,
        args,
        {
          kind: "web_view",
          action: actionForDirective(directive),
          error: "thread_owner_required",
        },
        "Thread owner is required before web views can be changed",
      );
    }

    const viewer = {
      userId,
      sessionId: null,
      email: null,
      authType: "cookie",
    } satisfies Viewer;

    // Web views run on the default machine of the thread's Bud.
    const machineId = (await getDefaultMachineForThread(threadId))?.machineId ?? null;
    if (!machineId && directive.tool !== "web_view.close") {
      return this.buildExecution(
        directive,
        args,
        {
          kind: "web_view",
          action: actionForDirective(directive),
          error: "no_machine",
        },
        "This Bud has no machine to open a web view on",
      );
    }

    try {
      switch (directive.tool) {
        case "web_view.open":
          return await this.openWebView({ directive, args, thread, viewer, machineId: machineId! });
        case "web_view.close":
          return await this.closeWebView({ directive, args, threadId, viewer });
        case "web_view.list":
          return await this.listWebViews({ directive, args, thread, viewer, machineId: machineId! });
      }
    } catch (err) {
      if (err instanceof ProxiedSiteValidationError) {
        return this.buildExecution(
          directive,
          args,
          {
            kind: "web_view",
            action: actionForDirective(directive),
            error: err.code,
          },
          err.message,
        );
      }
      throw err;
    }
  }

  private async openWebView(args: {
    directive: Extract<WebViewToolCallDirective, { tool: "web_view.open" }>;
    args: Record<string, unknown>;
    thread: typeof threadTable.$inferSelect;
    viewer: Viewer;
    machineId: MachineId;
  }): Promise<ExecutedWebViewTool> {
    const targetPort = args.directive.targetPort;
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      return this.buildExecution(
        args.directive,
        args.args,
        {
          kind: "web_view",
          action: "open",
          error: "invalid_proxy_port",
        },
        "Web view target port must be between 1 and 65535",
      );
    }

    const path = normalizeProxiedSitePath(args.directive.path);
    const result = await createOrReuseProxiedSite({
      viewer: args.viewer,
      machineId: args.machineId,
      body: {
        target_host: args.directive.targetHost ?? DEFAULT_PROXIED_SITE_TARGET_HOST,
        target_port: targetPort,
        path,
        title: args.directive.title,
        reuse_existing: true,
        source: "agent",
        access_policy: "private_owner",
        display_metadata: {},
      },
    });
    const attachment = await attachThreadWebView({
      viewer: args.viewer,
      thread: args.thread,
      proxiedSiteId: result.site.proxiedSiteId,
      selectedPath: path,
    });
    if (!attachment) {
      return this.buildExecution(
        args.directive,
        args.args,
        {
          kind: "web_view",
          action: "open",
          proxiedSite: serializeProxiedSite(result.site, result.transportStatus),
          transport: serializeProxyTransportStatus(result.transportStatus),
          error: !result.site.enabled || result.site.appId ? "web_view_owner_review_required" : "web_view_attach_failed",
        },
        !result.site.enabled || result.site.appId ? "App unavailable. The owner can review it in Web views." : "Could not attach the web view",
      );
    }

    const websocketTransportStatus = resolveWebSocketProxyTransportStatus(result.site.machineId);
    const serializedSite = serializeProxiedSite(result.site, result.transportStatus, websocketTransportStatus);
    const summary = summarizeOpenWebView({
      reused: result.reused,
      targetHost: result.site.targetHost,
      targetPort: result.site.targetPort,
      path,
      httpTransport: serializeProxyTransportStatus(result.transportStatus),
      websocketTransport: serializeProxyTransportStatus(websocketTransportStatus),
    });
    this.debug(summary, {
      threadId: args.thread.threadId,
      proxiedSiteId: result.site.proxiedSiteId,
      endpointHost: result.site.endpointHost,
    });

    return this.buildExecution(
      args.directive,
      args.args,
      {
        kind: "web_view",
        action: "open",
        proxiedSite: serializedSite,
        webView: serializeThreadWebView(attachment, result.site),
        transport: serializeProxyTransportStatus(result.transportStatus),
        websocketTransport: serializeProxyTransportStatus(websocketTransportStatus),
        localUrl: loopbackUrl(result.site.targetHost, result.site.targetPort, path),
        note: WEB_VIEW_NOTE,
        ...buildWebViewTransportFailure(result.transportStatus),
      },
      summary,
    );
  }

  private async closeWebView(args: {
    directive: Extract<WebViewToolCallDirective, { tool: "web_view.close" }>;
    args: Record<string, unknown>;
    threadId: string;
    viewer: Viewer;
  }): Promise<ExecutedWebViewTool> {
    const current = await getThreadWebViewForThread({
      viewer: args.viewer,
      threadId: args.threadId,
    });
    const targetProxiedSiteId = args.directive.proxiedSiteId ?? current?.site.proxiedSiteId ?? null;
    let detached = false;
    if (!args.directive.proxiedSiteId || current?.site.proxiedSiteId === args.directive.proxiedSiteId) {
      detached = await detachThreadWebView({
        viewer: args.viewer,
        threadId: args.threadId,
      });
    }

    let disabledSite: ProxiedSiteRow | null = null;
    if (args.directive.disable === true && targetProxiedSiteId) {
      disabledSite = await disableAuthorizedProxiedSite({
        viewer: args.viewer,
        proxiedSiteId: targetProxiedSiteId,
        reason: "agent_requested",
      });
    }

    const site = disabledSite ?? current?.site ?? (
      targetProxiedSiteId ? await getAuthorizedProxiedSite(args.viewer, targetProxiedSiteId) : null
    );
    const transportStatus = site ? resolveProxyTransportStatus(site.machineId) : null;
    const websocketTransportStatus = site ? resolveWebSocketProxyTransportStatus(site.machineId) : null;
    const result: WebViewCallResult = {
      kind: "web_view",
      action: "close",
      detached,
      disabled: Boolean(disabledSite),
      proxiedSite: site && transportStatus
        ? serializeProxiedSite(site, transportStatus, websocketTransportStatus ?? undefined)
        : null,
      transport: transportStatus ? serializeProxyTransportStatus(transportStatus) : null,
      websocketTransport: websocketTransportStatus ? serializeProxyTransportStatus(websocketTransportStatus) : null,
      ...(!targetProxiedSiteId
        ? { error: "web_view_not_attached" }
        : !site
          ? { error: "proxied_site_not_found" }
          : {}),
    };
    const summary = targetProxiedSiteId
      ? `${detached ? "Detached" : "No matching thread attachment for"} web view${disabledSite ? " and disabled proxied site" : ""}`
      : "No web view is attached to this thread";

    return this.buildExecution(args.directive, args.args, result, summary);
  }

  private async listWebViews(args: {
    directive: Extract<WebViewToolCallDirective, { tool: "web_view.list" }>;
    args: Record<string, unknown>;
    thread: typeof threadTable.$inferSelect;
    viewer: Viewer;
    machineId: MachineId;
  }): Promise<ExecutedWebViewTool> {
    const transportStatus = resolveProxyTransportStatus(args.machineId);
    const websocketTransportStatus = resolveWebSocketProxyTransportStatus(args.machineId);
    const sites = await listAuthorizedProxiedSitesForMachine({
      viewer: args.viewer,
      machineId: args.machineId,
    });
    const current = await getThreadWebViewForThread({
      viewer: args.viewer,
      threadId: args.thread.threadId,
    });

    return this.buildExecution(
      args.directive,
      args.args,
      {
        kind: "web_view",
        action: "list",
        proxiedSites: sites.map((site) => serializeProxiedSite(site, transportStatus, websocketTransportStatus)),
        webView: current ? serializeThreadWebView(current.attachment, current.site) : null,
        transport: serializeProxyTransportStatus(transportStatus),
        websocketTransport: serializeProxyTransportStatus(websocketTransportStatus),
        note: WEB_VIEW_NOTE,
        ...buildWebViewTransportFailure(transportStatus),
      },
      summarizeListedWebViews({
        count: sites.length,
        httpTransport: serializeProxyTransportStatus(transportStatus),
        websocketTransport: serializeProxyTransportStatus(websocketTransportStatus),
      }),
    );
  }

  private buildExecution(
    directive: WebViewToolCallDirective,
    args: Record<string, unknown>,
    result: WebViewCallResult,
    summary: string,
  ): ExecutedWebViewTool {
    return {
      directive,
      args,
      summary,
      outputTruncationReason: null,
      result,
      payload: {
        tool: directive.tool,
        call_id: directive.callId,
        ...args,
        summary,
        kind: result.kind,
        action: result.action,
        proxied_site: result.proxiedSite,
        proxied_sites: result.proxiedSites,
        web_view: result.webView,
        transport: result.transport,
        websocket_transport: result.websocketTransport,
        local_url: result.localUrl,
        note: result.note,
        capabilities: {
          websocket: result.websocketTransport?.available === true,
        },
        detached: result.detached,
        disabled: result.disabled,
        error: result.error,
        code: result.errorCode,
        retryable: result.retryable,
        ok: result.error ? false : undefined,
      },
    };
  }

  private debug(message: string, meta?: Record<string, unknown>): void {
    if (!this.debugEnabled) {
      return;
    }
    this.logger.info({ ...meta, component: "agent_web_view" }, message);
  }
}

/**
 * The view URL (`*.bud.show`) proxies the machine's loopback server to the
 * user's account, behind the user's sign-in: it opens only in the user's Bud
 * client, which gets a viewer grant. The agent's browser and the machine's own
 * curl get no grant, so through it they always see `401
 * proxy_viewer_unauthorized`. The agent checks the app at its local address.
 */
export const WEB_VIEW_NOTE =
  "view_url is a proxy from the machine's localhost to the user's account, behind the user's sign-in: " +
  "it is for the user to open in Bud. Anything else, including browser_exec and curl, gets " +
  "401 proxy_viewer_unauthorized from it, which is expected and not a fault. To check the app yourself, " +
  "use its local address (local_url, or http://127.0.0.1:<target_port>) in browser_exec or the terminal.";

/** The app's address on the machine: `http://<loopback host>:<port><path>`. */
export function loopbackUrl(host: string, port: number, path: string): string {
  const authority = host.includes(":") ? `[${host}]` : host;
  return `http://${authority}:${port}${path.startsWith("/") ? path : `/${path}`}`;
}

function buildWebViewTransportFailure(
  transportStatus: ProxyTransportStatus,
): Pick<WebViewCallResult, "error" | "errorCode" | "retryable"> {
  if (transportStatus.available) {
    return {};
  }

  return {
    error: "machine_offline",
    errorCode: "MACHINE_DISCONNECTED",
    retryable: true,
  };
}

function summarizeOpenWebView(args: {
  reused: boolean;
  targetHost: string;
  targetPort: number;
  path: string;
  httpTransport: Record<string, unknown>;
  websocketTransport: Record<string, unknown>;
}): string {
  const prefix = `${args.reused ? "Reused" : "Opened"} web view for ${args.targetHost}:${args.targetPort}${args.path}`;
  const httpAvailable = args.httpTransport.available === true;
  const websocketAvailable = args.websocketTransport.available === true;
  if (!httpAvailable) {
    return `${prefix}; HTTP proxy transport is unavailable: ${transportStatusText(args.httpTransport)}`;
  }
  if (!websocketAvailable) {
    return `${prefix}; static HTTP preview is available, but WebSocket/HMR is unavailable: ${transportStatusText(args.websocketTransport)}`;
  }
  return `${prefix}; static HTTP and WebSocket/HMR are available`;
}

function summarizeListedWebViews(args: {
  count: number;
  httpTransport: Record<string, unknown>;
  websocketTransport: Record<string, unknown>;
}): string {
  const prefix = `Listed ${args.count} web view${args.count === 1 ? "" : "s"}`;
  if (args.httpTransport.available !== true) {
    return `${prefix}; HTTP proxy transport is unavailable: ${transportStatusText(args.httpTransport)}`;
  }
  if (args.websocketTransport.available !== true) {
    return `${prefix}; WebSocket/HMR is unavailable: ${transportStatusText(args.websocketTransport)}`;
  }
  return `${prefix}; static HTTP and WebSocket/HMR are available`;
}

function transportStatusText(transport: Record<string, unknown>): string {
  const message = typeof transport.message === "string" && transport.message.trim()
    ? transport.message
    : null;
  const code = typeof transport.code === "string" && transport.code.trim()
    ? transport.code
    : null;
  return message ?? code ?? "unknown transport status";
}

function actionForDirective(directive: WebViewToolCallDirective): WebViewCallResult["action"] {
  switch (directive.tool) {
    case "web_view.open":
      return "open";
    case "web_view.close":
      return "close";
    case "web_view.list":
      return "list";
  }
}

function serializeThreadWebView(
  attachment: ThreadWebViewRow,
  site: ProxiedSiteRow,
): Record<string, unknown> {
  return {
    thread_id: attachment.threadId,
    machine_id: attachment.machineId,
    proxied_site_id: attachment.proxiedSiteId,
    selected_path: attachment.selectedPath,
    view_url: proxiedSiteViewUrl(site, attachment.selectedPath ?? site.defaultPath),
    created_at: attachment.createdAt.toISOString(),
    updated_at: attachment.updatedAt.toISOString(),
  };
}

// Review metadata belongs only in the owner's first-party app.
function serializeProxiedSite(...args:Parameters<typeof serializeOwnerSite>) {
  const row=serializeOwnerSite(...args);
  return {...row,app_identity:{state:(row.app_identity as {state:string}).state}};
}
