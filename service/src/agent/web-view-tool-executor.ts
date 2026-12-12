import type { FastifyBaseLogger } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { threadTable } from "../db/schema.js";
import type { Viewer } from "../auth/session.js";
import {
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
  serializeProxiedSite,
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
      where: and(
        eq(threadTable.threadId, threadId),
        isNull(threadTable.deletedAt),
        ownerUserId == null ? undefined : eq(threadTable.createdByUserId, ownerUserId),
      ),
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

    const userId = thread.createdByUserId;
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
    const targetPort = checkedPort(args.directive.targetPort);
    const path = normalizeProxiedSitePath(args.directive.path);
    const result = await createOrReuseProxiedSite({
      viewer: args.viewer,
      machineId: args.machineId,
      body: {
        target_host: args.directive.targetHost,
        allow_distinct_host: args.directive.allowDistinctHost,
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
          error: "web_view_attach_failed",
        },
        "Could not attach this web view to the thread",
      );
    }

    const websocketTransportStatus = resolveWebSocketProxyTransportStatus(result.site.machineId);
    const serializedSite = serializeProxiedSite(result.site, result.transportStatus, websocketTransportStatus);
    const summary = [
      `${result.reused ? "Reused" : "Opened"} web view on ${result.site.targetHost} port ${targetPort}.`,
      describeTransports(result.transportStatus, websocketTransportStatus),
      listenerDescriptions[serializedSite.listener_state],
    ].join(" ");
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
    const targetPort = args.directive.targetPort === undefined ? undefined : checkedPort(args.directive.targetPort);
    const sites = await listAuthorizedProxiedSitesForMachine({
      viewer: args.viewer,
      machineId: args.machineId,
      targetPort,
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
        note: targetPort === undefined ? WEB_VIEW_NOTE : PORT_CHECK_NOTE,
        ...buildWebViewTransportFailure(transportStatus),
      },
      `Listed ${sites.length} saved web view${sites.length === 1 ? "" : "s"}`
        + (targetPort === undefined ? "" : ` on port ${targetPort}`)
        + `. ${describeTransports(transportStatus, websocketTransportStatus)}`,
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

export const WEB_VIEW_NOTE =
  "After a successful open, give the user a Markdown link to web_view.view_url for the selected page. " +
  "Keep secrets out of links. Test only the exact local_url in browser_exec or curl. " +
  "The private view URL requires the user's Bud session and can return 401 proxy_viewer_unauthorized to you.";

const PORT_CHECK_NOTE =
  "Use proxied_sites for this port check. The current attachment is separate. For a new project choose another port on any match. " +
  "An existing link can reach a new server immediately. An empty result does not reserve the port or prove it is free.";

/** The app's address on the machine: `http://<loopback host>:<port><path>`. */
export function loopbackUrl(host: string, port: number, path: string): string {
  const authority = host.includes(":") ? `[${host}]` : host;
  return `http://${authority}:${port}${path.startsWith("/") ? path : `/${path}`}`;
}

function checkedPort(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ProxiedSiteValidationError("invalid_proxy_port", "Web view target port must be between 1 and 65535");
  }
  return value;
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

const listenerDescriptions = {
  running: "The last check found a listener. Verify the app at local_url.",
  stopped: "The last check found no listener. If the app just started, check local_url before restarting.",
  unknown: "Listener state is unknown. Check the app at local_url.",
};

function describeTransports(http: ProxyTransportStatus, ws: ProxyTransportStatus): string {
  if (http.available && ws.available) {
    return "HTTP and WebSocket proxy transports are ready.";
  }
  if (!http.available && !ws.available && http.message === ws.message && http.code === ws.code) {
    return `HTTP and WebSocket proxy transports unavailable (${http.message || http.code}).`;
  }
  const status = (transport: ProxyTransportStatus) =>
    transport.available ? "ready" : `unavailable (${transport.message || transport.code})`;
  return `HTTP proxy transport ${status(http)}. WebSocket proxy transport ${status(ws)}.`;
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
