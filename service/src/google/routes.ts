import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getAuthorizedBud, getAuthorizedThread, requireViewer, type Viewer } from "../auth/session.js";
import { config } from "../config.js";
import { GoogleCallbackError, googleConnections, type GoogleConnections } from "./connections.js";
import { googleConfigured, validateGoogleRedirectUri, GoogleError, GOOGLE_SERVICES } from "./config.js";
import { GoogleImportanceEvaluator } from "./importance.js";

function failure(reply: FastifyReply, error: unknown) {
  const code = error instanceof GoogleError ? error.code : error instanceof z.ZodError ? "google_invalid_request" : "google_connection_failed";
  return reply.code(code === "google_not_found" ? 404 : code === "google_invalid_request" ? 400 : 409).send({ error: code });
}
async function returnThread(actor: Viewer, threadId: string) {
  const thread = await getAuthorizedThread(actor, threadId);
  if (!thread || !await getAuthorizedBud(actor, thread.budId)) return null;
  return { threadId: thread.threadId, budId: thread.budId };
}
export async function registerGoogleRoutes(server: FastifyInstance, manager: GoogleConnections = googleConnections,
  resolveViewer = requireViewer, configured = googleConfigured, resolveReturnThread = returnThread,
  importance = new GoogleImportanceEvaluator(manager)): Promise<void> {
  async function viewer(request: FastifyRequest, reply: FastifyReply, mutation = false) {
    reply.header("Cache-Control", "no-store"); reply.header("Referrer-Policy", "no-referrer");
    const actor = await resolveViewer(request, reply);
    if (actor && mutation && actor.authType === "cookie" &&
      (!request.headers.origin || !config.betterAuthTrustedOrigins.includes(request.headers.origin))) {
      reply.code(403).send({ error: "google_origin_denied" }); return null;
    }
    return actor;
  }
  server.get("/api/google/connection", async (request, reply) => {
    const actor = await viewer(request, reply); if (!actor) return;
    try { return { configured: configured(), connections: await manager.list(actor.userId) }; }
    catch (error) { return failure(reply, error); }
  });
  server.post("/api/google/importance/preview", { bodyLimit: 2048 }, async (request, reply) => {
    const actor = await viewer(request, reply, true); if (!actor) return;
    const controller = new AbortController();
    const cancel = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", cancel);
    try { return await importance.evaluate(actor.userId, request.body, AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])); }
    catch (error) { return failure(reply, error); }
    finally { reply.raw.removeListener("close", cancel); }
  });
  server.post("/api/google/connect", { bodyLimit: 1024 }, async (request, reply) => {
    const actor = await viewer(request, reply, true); if (!actor) return;
    if (!actor.sessionId || actor.authType !== "cookie") return reply.code(400).send({ error: "google_browser_session_required" });
    try {
      const body = z.object({ connection_id: z.string().min(1).max(80).optional(), thread_id: z.string().min(1).max(80).optional(),
        selections: z.array(z.object({ service: z.enum(GOOGLE_SERVICES), access: z.enum(["read_only", "read_write"]) }).strict())
          .min(1).max(GOOGLE_SERVICES.length).refine(items => new Set(items.map(item => item.service)).size === items.length)
          .default([{ service: "calendar", access: "read_write" }]),
      }).strict().parse(request.body ?? {});
      if (body.thread_id && !await resolveReturnThread(actor, body.thread_id)) throw new GoogleError("google_not_found");
      return { authorization_url: await manager.begin(actor.userId, actor.sessionId, body.thread_id, body.selections, body.connection_id) };
    }
    catch (error) { return failure(reply, error); }
  });
  server.delete("/api/google/connection/:connection_id/services/:service", async (request, reply) => {
    const actor = await viewer(request, reply, true); if (!actor) return;
    try {
      const { connection_id, service } = z.object({ connection_id: z.string().min(1).max(80), service: z.enum(GOOGLE_SERVICES) }).parse(request.params);
      await manager.revokeService(actor.userId, connection_id, service);
      return reply.code(204).send();
    } catch (error) { return failure(reply, error); }
  });
  server.get("/api/google/callback", async (request, reply) => {
    const actor = await viewer(request, reply); if (!actor) return;
    let target: URL;
    try {
      validateGoogleRedirectUri(manager.config);
      target = new URL("/settings", manager.config.redirectUri);
    } catch (error) { return failure(reply, error); }
    let returnThreadId: string | undefined;
    try {
      if (!actor.sessionId || actor.authType !== "cookie") throw new GoogleError("google_browser_session_required");
      const values = z.object({ state: z.string().min(1).max(128), code: z.string().max(4096).optional(), error: z.string().max(128).optional() }).parse(request.query);
      const params = new URLSearchParams();
      for (const [name, value] of Object.entries(values)) if (value !== undefined) params.set(name, value);
      const connected = await manager.finish(actor.userId, actor.sessionId, params);
      returnThreadId = connected.returnThreadId;
      target.searchParams.set("google", "connected");
      target.searchParams.set("google_connection_id", connected.connectionId);
    } catch (error) {
      if (error instanceof GoogleCallbackError) {
        returnThreadId = error.returnThreadId;
        if (error.code === "google_account_already_connected" && error.connectionId) {
          target.searchParams.set("google_connection_id", error.connectionId);
        }
      }
      target.searchParams.set("google", error instanceof GoogleError && error.code.endsWith("_permissions_required") ? "permissions_required"
        : error instanceof GoogleError && error.code === "google_account_mismatch" ? "account_mismatch"
        : error instanceof GoogleError && error.code === "google_account_already_connected" ? "account_already_connected" : "failed");
    }
    if (returnThreadId) {
      const thread = await resolveReturnThread(actor, returnThreadId);
      if (thread) target.pathname = `/${encodeURIComponent(thread.budId)}/${encodeURIComponent(thread.threadId)}`;
    }
    return reply.redirect(303, target.href);
  });
  server.delete("/api/google/connection/:connection_id", async (request, reply) => {
    const actor = await viewer(request, reply, true); if (!actor) return;
    try {
      const { connection_id } = z.object({ connection_id: z.string().max(80) }).parse(request.params);
      await manager.disconnect(actor.userId, connection_id); return reply.code(204).send();
    } catch (error) { return failure(reply, error); }
  });
}
