import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireViewer } from "../auth/session.js";
import { config } from "../config.js";
import { NotificationPreferencesService, notificationPreferencesService, preferenceMutationSchema, PreferenceError } from "./preferences.js";

/** Owner is always the authenticated viewer; no owner/source IDs are accepted as authority. */
export async function registerNotificationPreferenceRoutes(server: FastifyInstance,
  service: Pick<NotificationPreferencesService, "inventory" | "mutate"> = notificationPreferencesService,
  resolveViewer = requireViewer): Promise<void> {
  const viewer = async (request: FastifyRequest, reply: FastifyReply, mutation: boolean) => {
    reply.header("Cache-Control", "no-store");
    const actor = await resolveViewer(request, reply);
    if (actor && mutation && actor.authType === "cookie" &&
      (!request.headers.origin || !config.betterAuthTrustedOrigins.includes(request.headers.origin))) {
      reply.code(403).send({ error: "preferences_origin_denied" }); return null;
    }
    return actor;
  };
  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "preferences_invalid_request" });
    if (error instanceof PreferenceError) return reply.code(error.code === "preference_not_found" ? 404 : 409).send({ error: error.code });
    return reply.code(503).send({ error: "preferences_temporarily_unavailable" });
  };
  server.get("/api/initiative/preferences", async (request, reply) => {
    const actor = await viewer(request, reply, false); if (!actor) return;
    try { return await service.inventory(actor.userId); } catch (error) { return fail(reply, error); }
  });
  server.patch("/api/initiative/preferences", { bodyLimit: 4096 }, async (request, reply) => {
    const actor = await viewer(request, reply, true); if (!actor) return;
    try { return await service.mutate(actor.userId, preferenceMutationSchema.parse(request.body)); }
    catch (error) { return fail(reply, error); }
  });
}
