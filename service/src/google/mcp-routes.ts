import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Viewer } from "../auth/session.js";
import { config } from "../config.js";
import { budMachineTable, budTable, machineTable, googleAgentAccountTable as accounts,
  googleAgentGrantTable as grants } from "../db/schema.js";
import { GoogleError, GOOGLE_SERVICES } from "./config.js";
import type { GoogleTasks } from "./mcp-tasks.js";

const id = z.string().min(1).max(128);
const service = z.enum(GOOGLE_SERVICES);
const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("connect"), id: id.optional(), service, write: z.boolean() }).strict(),
  z.object({ action: z.literal("disconnect"), id }).strict(),
  z.object({ action: z.literal("decide"), id, revision: z.string().uuid(), choice: id }).strict(),
  z.object({ action: z.literal("grant"), id, epoch: z.string().uuid(), bud_id: id, service,
    write: z.boolean(), grants: z.array(z.string().uuid()).max(100) }).strict(),
]);

// Registered only in an isolated MCP host. None of these routes accept machine credentials.
export function registerAgentAccounts(server: FastifyInstance, tasks: GoogleTasks,
  viewer: (request: FastifyRequest, reply: FastifyReply, mutation?: boolean) => Promise<Viewer | null | undefined>): void {
  const manager = tasks.accounts;
  const db = manager.db;
  async function session(request: FastifyRequest, reply: FastifyReply) {
    const actor = await viewer(request, reply, request.method === "POST");
    if (!actor) return;
    if (!actor.sessionId || actor.authType !== "cookie") {
      reply.code(403).send({ error: "google_browser_session_required" });
      return;
    }
    return { owner: actor.userId, session: actor.sessionId };
  }
  server.get("/api/google/agent", async (request, reply) => {
    const actor = await session(request, reply);
    if (!actor) return;
    const owner = actor.owner;
    const connections = await db.select({ id: accounts.id, email: accounts.email, epoch: accounts.epoch })
      .from(accounts).where(and(eq(accounts.createdByUserId, owner), isNotNull(accounts.subject)));
    const choices = await db.select({ bud_id: budTable.budId, bud_name: budTable.name, id: budMachineTable.grantId,
      name: machineTable.name, is_default: budMachineTable.isDefault }).from(budMachineTable)
      .innerJoin(budTable, eq(budTable.budId, budMachineTable.budId))
      .innerJoin(machineTable, eq(machineTable.machineId, budMachineTable.machineId))
      .where(and(eq(budMachineTable.createdByUserId, owner), eq(budTable.createdByUserId, owner),
        eq(machineTable.createdByUserId, owner), isNull(budTable.deletedAt), isNull(machineTable.deletedAt)));
    const selected = await db.select({ id: grants.accountId, service: grants.service, bud_id: grants.budId,
      grants: grants.grants, write: grants.write }).from(grants).where(eq(grants.createdByUserId, owner));
    return { connections, choices, selected, reviews: await tasks.reviews(owner) };
  });

  server.post("/api/google/agent", { bodyLimit: 8192 }, async (request, reply) => {
    const actor = await session(request, reply);
    if (!actor) return;
    const input = action.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "google_invalid_request" });
    const body = input.data;
    try {
      switch (body.action) {
        case "connect": return { authorization_url: await manager.begin(actor.owner, actor.session, body.service, body.write, body.id) };
        case "disconnect": await manager.disconnect(actor.owner, body.id); break;
        case "grant": await manager.select(actor.owner, body.bud_id, body.id, body.epoch, body.service, body.write, body.grants); break;
        case "decide":
          if (!await tasks.decide(actor.owner, body.id, body.revision, body.choice)) throw new GoogleError("google_not_found");
      }
      return { saved: true };
    } catch (error) {
      return reply.code(error instanceof GoogleError && error.code === "google_not_found" ? 404 : 409)
        .send({ error: "google_review_unavailable" });
    }
  });
  server.get("/api/google/agent/callback", async (request, reply) => {
    const actor = await session(request, reply);
    if (!actor) return;
    const target = new URL("/settings", config.appBaseUrl);
    try {
      const { state, code } = z.object({ state: id, code: z.string().min(1).max(4096) }).parse(request.query);
      await manager.finish(actor.owner, actor.session, state, code);
      target.searchParams.set("google_agent", "connected");
    } catch { target.searchParams.set("google_agent", "failed"); }
    return reply.redirect(303, target.href);
  });
}
