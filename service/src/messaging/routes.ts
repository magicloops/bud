import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireViewer } from "../auth/session.js";
import { config } from "../config.js";
import { asBudId } from "../db/schema.js";
import { MessagingError } from "./config.js";
import { MessagingService, messagingService } from "./service.js";
import { SendblueError, SendblueProvider } from "./sendblue.js";
import { MessagingWorker } from "./worker.js";

export async function registerMessagingRoutes(server: FastifyInstance, manager: MessagingService = messagingService,
  provider?: Pick<SendblueProvider, "verifyWebhook" | "parseWebhook">, resolveViewer = requireViewer,
  worker = new MessagingWorker(manager)) {
  async function viewer(request: FastifyRequest, reply: FastifyReply, mutation = false) {
    reply.header("Cache-Control", "no-store"); reply.header("Referrer-Policy", "no-referrer");
    const actor = await resolveViewer(request, reply);
    if (actor && mutation && actor.authType === "cookie" && (!request.headers.origin || !config.betterAuthTrustedOrigins.includes(request.headers.origin))) {
      reply.code(403).send({ error: "imessage_origin_denied" }); return null;
    }
    return actor;
  }
  function failure(reply: FastifyReply, error: unknown) {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "imessage_invalid_request" });
    if (error instanceof MessagingError) return reply.code(error.code === "imessage_not_found" ? 404
      : error.code === "imessage_invalid_phone" ? 400 : 409).send({ error: error.code });
    return reply.code(503).send({ error: "imessage_temporarily_unavailable" });
  }
  server.get("/api/imessage/connection", async (request, reply) => {
    const actor = await viewer(request, reply); if (!actor) return;
    try { return await manager.inventory(actor.userId); } catch (error) { return failure(reply, error); }
  });
  server.post("/api/imessage/connect", { bodyLimit: 1024 }, async (request, reply) => {
    const actor = await viewer(request, reply, true); if (!actor) return;
    try {
      const input = z.object({ bud_id: z.string().min(1).max(128), phone_number: z.string().min(1).max(20) }).strict().parse(request.body);
      return await manager.begin(actor.userId, asBudId(input.bud_id), input.phone_number);
    } catch (error) { return failure(reply, error); }
  });
  server.delete("/api/imessage/connection", async (request, reply) => {
    const actor = await viewer(request, reply, true); if (!actor) return;
    try { await manager.disconnect(actor.userId); return reply.code(204).send(); } catch (error) { return failure(reply, error); }
  });
  server.post("/api/imessage/sendblue/webhook", { bodyLimit: 96 * 1024 }, async (request, reply) => {
    const cfg = manager.getConfig(); if (!cfg) return reply.code(503).send({ error: "imessage_unavailable" });
    const transport = provider ?? new SendblueProvider(cfg);
    if (!transport.verifyWebhook(request.headers)) return reply.code(403).send({ error: "imessage_webhook_denied" });
    try {
      const event = transport.parseWebhook(request.body);
      if (event.kind === "message") return await manager.receive(event);
      if (event.kind === "status") return await worker.recordStatus(event);
      return { ignored: true };
    } catch (error) {
      if (error instanceof SendblueError) return reply.code(400).send({ error: "imessage_invalid_webhook" });
      if (error instanceof MessagingError && error.code === "imessage_not_found") return { ignored: true };
      return reply.code(503).send({ error: "imessage_temporarily_unavailable" });
    }
  });
  // This unguessable, per-delivery capability authenticates callbacks even when
  // Sendblue does not attach the account subscription's shared-secret header.
  server.post("/api/imessage/sendblue/status/:delivery_id/:token", { bodyLimit: 96 * 1024 }, async (request, reply) => {
    const cfg = manager.getConfig(); if (!cfg) return reply.code(503).send({ error: "imessage_unavailable" });
    try {
      const input = z.object({ delivery_id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/), token: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.params);
      const event = (provider ?? new SendblueProvider(cfg)).parseWebhook(request.body);
      if (event.kind !== "status") return { ignored: true };
      return await worker.recordStatus(event, { id: input.delivery_id, token: input.token });
    } catch (error) {
      if (error instanceof SendblueError || error instanceof z.ZodError) return reply.code(400).send({ error: "imessage_invalid_webhook" });
      return reply.code(503).send({ error: "imessage_temporarily_unavailable" });
    }
  });
}
