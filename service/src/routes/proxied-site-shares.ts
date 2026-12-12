import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { getAuthorizedMachine, requireViewer } from "../auth/session.js";
import { getAuthorizedProxiedSite } from "../proxy/proxied-site.js";
import {
  ConfirmShareBodySchema,
  CreateShareBodySchema,
  ShareError,
  checkShareTarget,
  confirmShare,
  createShare,
  getShare,
  listShares,
  otherSharedWebViews,
  revokeShares,
  serializeShare,
  sharingAllowed,
  siteDataAccess,
} from "../proxy/proxied-site-share.js";
import { db } from "../db/client.js";

/**
 * The owner's share links for a web view (plan/web-view-sharing). Every route
 * resolves the signed-in viewer and the site for that viewer; anyone else's site
 * is a 404. While sharing is off they are all 404s.
 */

const SiteParamsSchema = z.object({ proxiedSiteId: z.string().min(1).max(64) });
const ShareParamsSchema = SiteParamsSchema.extend({ shareId: z.string().min(1).max(64) });

const RevokeAllQuerySchema = z.object({ scope: z.enum(["site", "app"]).optional() });

function sendShareError(reply: FastifyReply, error: unknown) {
  if (error instanceof ShareError) {
    return reply.status(error.status).send({ error: error.code, message: error.message, ...error.details });
  }
  throw error;
}

export async function registerProxiedSiteShareRoutes(server: FastifyInstance): Promise<void> {
  const resolve = async (request: Parameters<typeof requireViewer>[0], reply: FastifyReply) => {
    if (!config.proxySharingEnabled) {
      reply.status(404).send({ error: "not_found" });
      return null;
    }
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return null;
    }
    const params = SiteParamsSchema.safeParse(request.params);
    const site = params.success ? await getAuthorizedProxiedSite(viewer, params.data.proxiedSiteId) : null;
    if (!site || (!sharingAllowed(site) && request.method !== "DELETE")) {
      reply.status(404).send({ error: "proxied_site_not_found" });
      return null;
    }
    reply.header("Cache-Control", "no-store");
    return { viewer, site };
  };

  server.get("/api/proxied-sites/:proxiedSiteId/shares", async (request, reply) => {
    const access = await resolve(request, reply);
    if (!access) {
      return reply;
    }
    const now = new Date();
    const [listed, dataAccess, otherWebViews, machine] = await Promise.all([
      listShares(access.viewer.userId, access.site, now),
      siteDataAccess(db, access.viewer.userId, access.site.proxiedSiteId, now),
      otherSharedWebViews(access.viewer.userId, access.site, now),
      getAuthorizedMachine(access.viewer, access.site.machineId),
    ]);
    return {
      machine_name: machine?.name ?? null,
      // Every share that can still be revoked, then the newest that have ended.
      shares: listed.shares.map((share) => serializeShare(share, access.site, now)),
      live_count: listed.liveCount,
      data_access: dataAccess,
      // The owner's other web views of the same app with links that still work:
      // revoking here does not end those.
      other_web_views: otherWebViews,
    };
  });

  server.post("/api/proxied-sites/:proxiedSiteId/shares", async (request, reply) => {
    const access = await resolve(request, reply);
    if (!access) {
      return reply;
    }
    const body = CreateShareBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      return reply.status(400).send({ error: "invalid_share_request", message: body.error.issues[0]?.message ?? "Invalid share request" });
    }
    try {
      checkShareTarget(access.site, body.data.expected_target);
      const created = await createShare({ owner: access.viewer.userId, site: access.site, body: body.data });
      return reply.status(201).send({ share: serializeShare(created.share, access.site), link: created.link });
    } catch (error) {
      return sendShareError(reply, error);
    }
  });

  server.post("/api/proxied-sites/:proxiedSiteId/shares/:shareId/confirm", async (request, reply) => {
    const access = await resolve(request, reply);
    if (!access) {
      return reply;
    }
    const params = ShareParamsSchema.parse(request.params);
    const body = ConfirmShareBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      return reply.status(400).send({ error: "invalid_share_request" });
    }
    try {
      checkShareTarget(access.site, body.data.expected_target);
      const share = await confirmShare({
        owner: access.viewer.userId,
        site: access.site,
        shareId: params.shareId,
        dataAccessAck: body.data.data_access_ack,
      });
      if (!share) {
        return reply.status(404).send({ error: "share_not_found" });
      }
      return { share: serializeShare(share, access.site) };
    } catch (error) {
      return sendShareError(reply, error);
    }
  });

  server.delete("/api/proxied-sites/:proxiedSiteId/shares/:shareId", async (request, reply) => {
    const access = await resolve(request, reply);
    if (!access) {
      return reply;
    }
    const params = ShareParamsSchema.parse(request.params);
    if (!(await getShare(access.viewer.userId, access.site, params.shareId))) {
      return reply.status(404).send({ error: "share_not_found" });
    }
    await revokeShares({ owner: access.viewer.userId, site: access.site, shareId: params.shareId });
    const share = await getShare(access.viewer.userId, access.site, params.shareId);
    return { share: share ? serializeShare(share, access.site) : null };
  });

  server.delete("/api/proxied-sites/:proxiedSiteId/shares", async (request, reply) => {
    const access = await resolve(request, reply);
    if (!access) {
      return reply;
    }
    // `?scope=app`: every web view of the same app, not this one alone.
    const query = RevokeAllQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      return reply.status(400).send({ error: "invalid_share_request" });
    }
    const revoked = await revokeShares({
      owner: access.viewer.userId,
      site: access.site,
      everyWebView: query.data.scope === "app",
    });
    return { revoked: revoked.length };
  });
}
