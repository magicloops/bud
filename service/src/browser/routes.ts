import { BrowserMobileAuth, mobileCookie, scopedBrowserOperation, type MobileVisit } from "./mobile-auth.js";
import { BrowserLifecycle } from "./lifecycle.js";
import { BrowserResourceRepository } from "./resource-repository.js";
import { registerAgentCaptures } from "./agent-capture.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { and, eq, gt } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import { BrowserStateEvents, type BrowserStateHint } from "./state-events.js";
import { attachBrowserState } from "./state-stream.js";
import { subscribePresence } from "../transport/presence-events.js";
import { authSessionTable, authUserTable } from "../db/schema.js";
import { config } from "../config.js";
import {
  requireViewer,
  getOptionalViewer,
  getOptionalBearerViewer,
  getAuthorizedThread,
  getAuthorizedMachine,
  type Viewer,
} from "../auth/session.js";
import { BrowserControl } from "./control.js";
import { BrowserMedia } from "./media.js";
import { BrowserError } from "./repository.js";
import type { BrowserSession } from "./control-repository.js";
import { getDefaultMachineForThread } from "../machines/grants.js";

const id = z.string().min(1).max(128);
const bodyBase = { viewer_id: z.string().uuid() };
const point = {
  x: z.number().min(0).max(8192),
  y: z.number().min(0).max(8192),
};
const input = z
  .object({
    ...bodyBase,
    override_id: id,
    target_id: id,
    document_id: id,
    frame_token: id,
    input: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("back") }).strict(),
      z.object({ kind: z.literal("click"), ...point }).strict(),
      z
        .object({
          kind: z.literal("scroll"),
          ...point,
          delta_y: z.number().min(-2000).max(2000),
        })
        .strict(),
      z
        .object({
          kind: z.literal("text"),
          focus_token: id,
          text: z.string().min(1).max(8192),
        })
        .strict(),
      z
        .object({
          kind: z.literal("key"),
          focus_token: id,
          key: z.enum([
            "Tab",
            "Enter",
            "Backspace",
            "Delete",
            "ArrowLeft",
            "ArrowRight",
            "Home",
            "End",
          ]),
        })
        .strict(),
    ]),
  })
  .strict();
const publicSession = (s: BrowserSession, canResize = false, canCapture = false, canGoBack = false, canAgentResize = false, runtimeStatus = "available") => ({
  runtime_status: runtimeStatus,
  can_resize_agent_viewport: canAgentResize,
  can_navigate_history: canGoBack,
  can_capture_hidpi: canCapture,
  can_resize_viewport: canResize,
  session_id: s.id,
  thread_id: s.thread_id,
  bud_id: s.bud_id,
  machine_id: s.machine_id,
  generation: s.generation,
  state: s.desired_state === "closed" ? "closing" : s.state,
  control_state: s.override_id && s.override_expires_at && new Date(s.override_expires_at).getTime() > Date.now() ? "human_private" : "agent",
  execution_ready: s.control_state === "agent",
  control_epoch: s.browser_epoch,
  browser_id: s.browser_id,
  control_session_id: s.control_session_id,
  revision: s.revision,
  can_view:
    runtimeStatus === "available" &&
    s.desired_state === "open" &&
    !s.private_content &&
    ["agent", "paused"].includes(s.control_state),
});

const resultOverride = (s: BrowserSession, viewer: string) => s.override_viewer_id === viewer ? s.override_id : null;

type BrowserActor = Viewer & { mobile?: MobileVisit; mobileToken?: string };
const mobileAuth = new BrowserMobileAuth();

async function browserActor(request: FastifyRequest): Promise<BrowserActor | null> {
  const token = request.headers.cookie?.split(";").map(v => v.trim()).find(v => v.startsWith(`${mobileCookie}=`))?.slice(mobileCookie.length + 1);
  if (token !== undefined) {
    const mobile = await mobileAuth.resolve(token);
    return mobile ? { userId: mobile.created_by_user_id, sessionId: null, email: null, authType: "cookie", mobile, mobileToken: token } : null;
  }
  return getOptionalViewer(request);
}

async function alive(viewer: BrowserActor): Promise<boolean> {
  if (viewer.mobileToken) return !!(await mobileAuth.resolve(viewer.mobileToken));
  if (!viewer.sessionId) return false;
  const rows = await db
    .select({ id: authSessionTable.id })
    .from(authSessionTable)
    .where(
      and(
        eq(authSessionTable.id, viewer.sessionId),
        eq(authSessionTable.userId, viewer.userId),
        gt(authSessionTable.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return rows.length === 1;
}

/**
 * Reads the viewer hello, then runs `attach`, which registers the media
 * listener after authorization I/O. Messages sent behind the hello are held
 * until that listener exists instead of being dropped by the bare emitter.
 */
export function viewerHandshake(socket: WebSocket, attach: (hello: string) => Promise<void>) {
  const timer = setTimeout(() => socket.terminate(), 3000);
  socket.once("message", (raw) => {
    clearTimeout(timer);
    const held: RawData[] = [];
    const hold = (later: RawData) => {
      if (held.push(later) > 16) socket.terminate();
    };
    socket.on("message", hold);
    attach(raw.toString())
      .then(() => {
        socket.off("message", hold);
        for (const later of held) socket.emit("message", later, false);
      })
      .catch(() => socket.terminate());
  });
  socket.on("close", () => clearTimeout(timer));
  socket.on("error", () => {});
}

/** Browser session is owner/thread scoped and lives on one machine. No page content is persisted here. */
export async function registerBrowserRoutes(
  server: FastifyInstance,
  control: BrowserControl,
  media: BrowserMedia,
) {
  await registerAgentCaptures(server);
  const stateEvents = new BrowserStateEvents(pool);
  server.addHook("onReady", () => stateEvents.ready());
  const unsubscribePresence = subscribePresence(machine_id => stateEvents.publish({machine_id}));
  control.onStateChange = session => stateEvents.publish({machine_id: session.machine_id, thread_id: session.thread_id});
  server.addHook("preClose", async () => {
    unsubscribePresence();
    control.onStateChange = () => {};
    await stateEvents.close();
  });
  const diagnostic = (fields: Record<string, string | number | boolean>) =>
    server.log.info({ component: "browser_lifecycle", ...fields }, "Browser lifecycle");
  control.onDiagnostic = diagnostic;
  media.onDiagnostic = diagnostic;
  // @fastify/websocket exposes one upgrader, with no per-route receive limit.
  // Delegate just these routes to a bounded receiver, retaining Fastify's
  // authorization-before-upgrade flow and leaving other carriers unchanged.
  const bounded = new WebSocketServer({
    noServer: true,
    maxPayload: 1_420_000,
    perMessageDeflate: false,
  });
  const stateSockets = new WebSocketServer({noServer:true, maxPayload:256, perMessageDeflate:false});
  const upgrade = server.websocketServer.handleUpgrade.bind(
    server.websocketServer,
  );
  server.websocketServer.handleUpgrade = (request, socket, head, callback) => {
    const path = request.url?.split("?")[0] ?? "";
    if (/^\/api\/(threads\/[^/]+\/browser-state|browser\/sessions\/[^/]+\/state|machines\/[^/]+\/browser\/state)$/.test(path)) {
      stateSockets.handleUpgrade(request,socket,head,callback);
      return;
    }
    if (
      path === "/ws/browser-media" ||
      /^\/api\/browser\/sessions\/[^/]+\/media$/.test(path)
    ) {
      bounded.handleUpgrade(request, socket, head, callback);
    } else upgrade(request, socket, head, callback);
  };
  server.addHook("preClose", async () => {
    for (const socket of stateSockets.clients) socket.terminate();
    stateSockets.close();
    for (const socket of bounded.clients) socket.terminate();
    bounded.close();
  });
  const sessionId = (request: FastifyRequest) =>
    z.object({ session_id: id }).parse(request.params).session_id;
  const identity = (viewer: BrowserActor, client: string) => {
    if (viewer.mobile && viewer.mobile.viewer_id !== client) throw new BrowserError("browser_not_found");
    return `${viewer.mobile ? `mobile_${viewer.mobile.id}` : viewer.sessionId}:${client}`;
  };
  const viewer = async (request: FastifyRequest, reply: FastifyReply) => {
    reply
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer");
    const actor = await browserActor(request);
    if (!actor) { reply.code(401).send({error:"unauthorized"}); return null; }
    if (actor.mobile && (request.params as {session_id?:string}).session_id !== actor.mobile.session_id) {
      reply.code(404).send({error:"browser_not_found"}); return null;
    }
    if (!(await alive(actor))) {
      reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (request.method !== "GET" || request.headers.upgrade) {
      if (
        !request.headers.origin ||
        !config.betterAuthTrustedOrigins.includes(request.headers.origin)
      ) {
        reply.code(403).send({ error: "origin_denied" });
        return null;
      }
    }
    return actor;
  };
  await server.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      const code =
        error instanceof BrowserError
          ? error.code
          : error instanceof z.ZodError
            ? "browser_invalid_request"
            : "browser_unavailable";
      reply
        .code(
          code === "browser_not_found"
            ? 404
            : code === "browser_invalid_request"
              ? 400
              : 409,
        )
        .send({ error: code });
    });
    for (const scopeKind of ["thread", "session", "machine"] as const) {
      const path = scopeKind === "thread" ? "/api/threads/:thread_id/browser-state"
        : scopeKind === "session" ? "/api/browser/sessions/:session_id/state"
        : "/api/machines/:machine_id/browser/state";
      const authorized = new WeakMap<FastifyRequest, {scope: BrowserStateHint; check: () => Promise<boolean>}>();
      routes.get(path, {websocket: true, preValidation: async (request, reply) => {
        // Only native thread discovery accepts bearer credentials. A scoped visit
        // cannot become a thread principal, even if an Authorization header exists.
        const bearer = scopeKind === "thread" && !!request.headers.authorization &&
          !request.headers.cookie?.split(";").some(v => v.trim().startsWith(`${mobileCookie}=`));
        const nativeViewer = async () => {
          try { return await getOptionalBearerViewer(request); } catch { return null; }
        };
        const actor = bearer ? await nativeViewer() : await viewer(request, reply);
        if (!actor) {
          if (!reply.sent) reply.code(401).send({error:"unauthorized"});
          return;
        }
        if (bearer && request.headers.origin !== undefined && !config.betterAuthTrustedOrigins.includes(request.headers.origin)) {
          reply.code(403).send({error:"origin_denied"}); return;
        }
        reply.header("Cache-Control", "no-store");
        const authenticated = async () => {
          if (!bearer) return alive(actor);
          // Verify this connection's original token again, never switch principal.
          const current = await nativeViewer();
          return current?.userId === actor.userId && !!await db.query.authUserTable.findFirst({
            where: eq(authUserTable.id, actor.userId), columns: {id:true},
          });
        };
        if (!await authenticated()) { reply.code(401).send({error:"unauthorized"}); return; }
        const params = request.params as Record<string,string>;
        const resolve = async (): Promise<BrowserStateHint | null> => {
          if (!await authenticated()) return null;
          if (scopeKind === "session") {
            const session = await control.repository.get(actor.userId, sessionId(request));
            return {machine_id:session.machine_id, thread_id:session.thread_id};
          }
          if (scopeKind === "thread") {
            const thread = await getAuthorizedThread(actor, z.string().uuid().parse(params.thread_id));
            // The thread's browser is on its Bud's default machine. A Bud with
            // no machine still gets a stream, scoped to the thread alone.
            if (!thread) return null;
            return {machine_id:(await getDefaultMachineForThread(thread.threadId))?.machineId ?? null, thread_id:params.thread_id};
          }
          return await getAuthorizedMachine(actor,params.machine_id) ? {machine_id:params.machine_id} : null;
        };
        const scope = await resolve();
        if (!scope) throw new BrowserError("browser_not_found");
        authorized.set(request, {scope, check: async () => {
          try {
            const current = await resolve();
            return !!current && current.machine_id === scope.machine_id && current.thread_id === scope.thread_id;
          } catch (error) {
            if (error instanceof BrowserError && error.code === "browser_not_found") return false;
            throw error;
          }
        }});
      }}, (socket, request) => {
        const access = authorized.get(request);
        if (!access) { socket.close(4404); return; }
        void attachBrowserState(socket,stateEvents,access.scope,access.check);
      });
    }
    // Native owns grant lifecycle. The embedded page receives no OAuth token.
    routes.post("/api/browser/sessions/:session_id/return-from-chat", {bodyLimit:1024}, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      // Native owner intent only. Scoped viewer cookies cannot authorize this action.
      if (request.headers.cookie?.split(";").some(v => v.trim().startsWith(`${mobileCookie}=`)))
        return reply.code(403).send({error:"browser_scope_denied"});
      const actor = await getOptionalBearerViewer(request);
      if (!actor) return reply.code(401).send({error:"unauthorized"});
      if (request.headers.origin !== undefined && !config.betterAuthTrustedOrigins.includes(request.headers.origin))
        return reply.code(403).send({error:"origin_denied"});
      const body = z.object({handoff_id:id, revision:z.number().int().nonnegative()}).strict().parse(request.body);
      await control.returnFromChat(actor.userId, sessionId(request), body.handoff_id, body.revision);
      return {ok:true};
    });
    routes.post("/api/browser/sessions/:session_id/viewer-grants", {bodyLimit:1024}, async (request, reply) => {
      reply.header("Cache-Control","no-store");
      const actor = await getOptionalBearerViewer(request);
      if (!actor) return reply.code(401).send({error:"unauthorized"});
      const body = z.object(bodyBase).strict().parse(request.body);
      const session = await control.repository.get(actor.userId,sessionId(request));
      return {...await mobileAuth.mint(session,body.viewer_id), bootstrap_path:"/api/browser/viewer-bootstrap"};
    });
    routes.post("/api/browser/viewer-bootstrap", {bodyLimit:1024}, async (request, reply) => {
      reply.header("Cache-Control","no-store").header("Referrer-Policy","no-referrer");
      if (request.headers.origin !== undefined && !config.betterAuthTrustedOrigins.includes(request.headers.origin)) {
        return reply.code(403).send({error:"origin_denied"});
      }
      const {grant} = z.object({grant:z.string().regex(/^[\w-]{43}$/)}).strict().parse(request.body);
      const result = await mobileAuth.redeem(grant);
      if (!result) return reply.code(401).send({error:"browser_grant_expired"});
      await control.repository.get(result.visit.created_by_user_id,result.visit.session_id);
      reply.header("Set-Cookie",`${mobileCookie}=${result.token}; Path=/api/browser/sessions/${result.visit.session_id}; Secure; HttpOnly; SameSite=Strict; Max-Age=28800`);
      return reply.code(303).header("Location",`/browser-mobile/${result.visit.session_id}?viewer_id=${result.visit.viewer_id}&visit_id=${result.visit.id}`).send();
    });
    routes.post("/api/browser/viewer-visits/:visit_id", {bodyLimit:1024}, async (request,reply) => {
      reply.header("Cache-Control","no-store");
      const actor = await getOptionalBearerViewer(request);
      if (!actor) return reply.code(401).send({error:"unauthorized"});
      const visit = z.object({visit_id:id}).parse(request.params).visit_id;
      const body = z.discriminatedUnion("operation",[
        z.object({operation:z.literal("revoke")}).strict(),
        z.object({operation:z.literal("refresh"),grant:z.string().regex(/^[\w-]{43}$/)}).strict(),
      ]).parse(request.body);
      if (body.operation === "revoke") {
        const revoked = await mobileAuth.revoke(actor.userId,visit);
        if (revoked) await control.releaseVisit(actor.userId,revoked.session_id,revoked.id);
      }
      else if (!await mobileAuth.refresh(actor.userId,visit,body.grant)) return reply.code(410).send({error:"browser_visit_expired"});
      return {ok:true};
    });
    // The machine owns the shared profile; actor and owner are resolved before resource I/O.
    routes.get("/api/machines/:machine_id/browser", async (request, reply) => {
      const actor = await viewer(request, reply);
      if (!actor) return;
      const { machine_id } = z.object({ machine_id: id }).parse(request.params);
      if (!(await getAuthorizedMachine(actor, machine_id))) throw new BrowserError("browser_not_found");
      const resource = await new BrowserResourceRepository().get(actor.userId, machine_id);
      return { browser: resource && { browser_id: resource.id, revision: resource.revision,
        desired_state: resource.desired_state, control_state: resource.override_id && resource.override_expires_at && new Date(resource.override_expires_at).getTime()>Date.now() ? "human_private" : "agent", execution_ready: resource.control_state === "agent" } };
    });
    routes.post("/api/machines/:machine_id/browser/lifecycle", { bodyLimit: 1024 }, async (request, reply) => {
      const actor = await viewer(request, reply);
      if (!actor) return;
      const { machine_id } = z.object({ machine_id: id }).parse(request.params);
      if (!(await getAuthorizedMachine(actor, machine_id))) throw new BrowserError("browser_not_found");
      const body = z.object({ revision: z.number().int().nonnegative(), operation: z.enum(["stop", "reset"]),
        confirmed: z.boolean().default(false) }).strict().parse(request.body);
      const resource = await new BrowserLifecycle(control).request(actor.userId, machine_id, body.revision, body.operation, body.confirmed);
      return reply.code(202).send({ browser_id: resource.id, desired_state: resource.desired_state, revision: resource.revision });
    });
    routes.get(
      "/api/threads/:thread_id/browser-sessions",
      async (request, reply) => {
        const actor = await requireViewer(request, reply);
        if (!actor) return;
        reply.header("Cache-Control", "no-store");
        const threadId = z
          .object({ thread_id: z.string().uuid() })
          .parse(request.params).thread_id;
        if (!(await getAuthorizedThread(actor, threadId)))
          throw new BrowserError("browser_not_found");
        return {
          sessions: await Promise.all((await control.repository.list(actor.userId, threadId)).map(
            async (session) => ({
              ...publicSession(session, control.viewportAvailable(session), control.captureAvailable(session),
                control.historyAvailable(session), control.agentViewportAvailable(session), control.runtimeStatus(session)),
              handoff: await control.repository.pending(actor.userId, session.id),
            }),
          )),
        };
      },
    );
    routes.get("/api/browser/sessions/:session_id/shared-frame", async (request, reply) => {
      const actor = await viewer(request, reply);
      if (!actor) return;
      const snapshot = await media.sharedFrame(actor.userId, sessionId(request));
      // Revalidate the visit/login after artifact I/O as for live frame delivery.
      if (!await alive(actor)) return reply.code(401).send({error:"unauthorized"});
      await control.repository.get(actor.userId, sessionId(request));
      return {snapshot};
    });
    routes.get("/api/browser/sessions/:session_id", async (request, reply) => {
      const actor = await viewer(request, reply);
      if (!actor) return;
      const id = sessionId(request);
      const session = await control.repository.get(actor.userId, id);
      const { viewer_id } = z.object({ viewer_id: z.string().uuid().optional() }).parse(request.query);
      return {
        can_show_window: control.windowAvailable(session),
        ...publicSession(session, control.viewportAvailable(session), control.captureAvailable(session),
          control.historyAvailable(session), control.agentViewportAvailable(session), control.runtimeStatus(session)),
        ...(viewer_id ? { owns_control: control.ownsControl(actor.userId, id, identity(actor, viewer_id)),
          override_id: resultOverride(session, identity(actor, viewer_id)) } : {}),
        handoff: await control.repository.pending(actor.userId, id),
        can_take_control: control.canTakeControl(session),
      };
    });
    routes.post("/api/browser/sessions/:session_id/ensure", {bodyLimit:1024}, async (request,reply) => {
      const actor = await viewer(request,reply);
      if (!actor) return;
      const body = z.object(bodyBase).strict().parse(request.body);
      identity(actor,body.viewer_id);
      const result = await control.ensure(actor.userId,sessionId(request));
      const session = result.session;
      return {...publicSession(session,control.viewportAvailable(session),control.captureAvailable(session),
        control.historyAvailable(session),control.agentViewportAvailable(session),control.runtimeStatus(session)),
        runtime_replaced:result.runtime_replaced,recovery_status:result.recovery_status,
        private_progress_lost:result.private_progress_lost};
    });
    routes.post(
      "/api/browser/sessions/:session_id/control",
      { bodyLimit: 4096 },
      async (request, reply) => {
        const actor = await viewer(request, reply);
        if (!actor) return;
        const body = z
          .object({
            ...bodyBase,
            revision: z.number().int().nonnegative(),
            target_id: id.optional(),
            override_id: id.optional(),
            operation: z.enum([
              "acquire",
              "renew",
              "release",
              "return",
              "close",
              "show_window",
              "hide_window",
            ]),
          })
          .strict()
          .parse(request.body);
        if (actor.mobile && !scopedBrowserOperation(body.operation)) return reply.code(403).send({error:"browser_scope_denied"});
        const args = [
          actor.userId,
          sessionId(request),
          identity(actor, body.viewer_id),
        ] as const;
        const result =
          body.operation === "show_window" || body.operation === "hide_window"
            ? await control.nativeWindow(...args, body.revision, body.operation === "show_window", body.target_id, body.override_id)
            : body.operation === "close"
            ? await control.close(
                actor.userId,
                sessionId(request),
                body.revision,
              )
            : body.operation === "acquire"
              ? await control.acquire(...args, body.revision)
              : body.operation === "renew"
                ? await control.renew(...args, body.override_id ?? "")
                : body.operation === "release"
                  ? await control.release(...args, body.override_id ?? "")
                  : await control.returnToAgent(...args, body.revision, body.override_id ?? "");
        return {
          can_show_window: control.windowAvailable(result),
          ...publicSession(result, control.viewportAvailable(result), control.captureAvailable(result),
            control.historyAvailable(result), control.agentViewportAvailable(result), control.runtimeStatus(result)),
          override_id: result.override_viewer_id === identity(actor, body.viewer_id) ? result.override_id : null,
        };
      },
    );
    routes.post("/api/browser/sessions/:session_id/viewport", { bodyLimit: 2048 }, async (request, reply) => {
      const actor = await viewer(request, reply);
      if (!actor) return;
      const { viewer_id, override_id, ...viewport } = z.object({ ...bodyBase, override_id: id.optional(), target_id: id, document_id: id,
        width: z.number().int().min(240).max(2560), height: z.number().int().min(160).max(2560),
      }).strict().parse(request.body);
      return control.resizeViewport(actor.userId, sessionId(request), identity(actor, viewer_id), viewport, override_id);
    });
    routes.post(
      "/api/browser/sessions/:session_id/input",
      { bodyLimit: 24 * 1024 },
      async (request, reply) => {
        const actor = await viewer(request, reply);
        if (!actor) return;
        const { viewer_id, ...command } = input.parse(request.body);
        return control.input(
          actor.userId,
          sessionId(request),
          identity(actor, viewer_id),
          command,
        );
      },
    );
    routes.get(
      "/api/browser/sessions/:session_id/media",
      {
        websocket: true,
        preValidation: async (request, reply) => {
          const actor = await viewer(request, reply);
          if (!actor) return;
          await control.repository.get(actor.userId, sessionId(request));
        },
      },
      (socket, request) => viewerHandshake(socket, async (hello) => {
        if (Buffer.byteLength(hello) > 256) throw new Error("size");
        const body = z.object(bodyBase).strict().parse(JSON.parse(hello));
        const actor = await browserActor(request);
        if (!actor || (actor.mobile && actor.mobile.session_id !== sessionId(request)) || !(await alive(actor))) throw new Error("auth");
        await media.attachViewer(
          socket,
          actor.userId,
          sessionId(request),
          identity(actor, body.viewer_id),
          () => alive(actor),
        );
      }),
    );
    // A one-use ticket from the authenticated daemon control carrier authorizes
    // this subordinate connection. No ticket appears in its URL/access log.
    routes.get("/ws/browser-media", { websocket: true }, (socket) =>
      media.attachDaemon(socket),
    );
  });
}
