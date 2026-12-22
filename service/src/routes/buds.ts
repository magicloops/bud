import type { FastifyInstance } from "fastify";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { asMachineId, budMachineTable, budTable, machineTable } from "../db/schema.js";
import { isValidBudAccentColor, withFallbackAccentColors } from "../bud-accent.js";
import { BUD_NAME_MAX_LENGTH, FIRST_BUD_NAME, createBud } from "../buds/repository.js";
import { getAuthorizedBud, getAuthorizedMachine, requireViewer, type Viewer } from "../auth/session.js";
import { config } from "../config.js";
import { resolveEffectiveModelSelection } from "../llm/index.js";
import { deleteBud, removeGrant, resetRevokedStreams, type RevocationEffects } from "../machines/revocation.js";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";
import { sendLocalModelAvailabilityError, sendModelSelectionError } from "./threads/shared.js";
import { serializeMachine } from "./machines.js";
import { InvocationError } from "../agent/invocation-repository.js";
import { ThreadCreationRepository, creationFingerprint } from "./threads/creation-repository.js";

type BudRow = typeof budTable.$inferSelect;
type MachineRow = typeof machineTable.$inferSelect;
type BudMachine = MachineRow & { isDefault: boolean; mirror?: {state: string; current: string | null} };

// A Bud's presentation. The accent must be an in-range `oklch(L C H)` string
// (palette entries or the web's hue picker): the web derives muted/soft
// variants by scaling chroma, so arbitrary CSS colors would flatten the theme,
// and the lightness range keeps black text legible on the tinted chips.
const accentColor = z.string().refine(isValidBudAccentColor, "accent_color must be an in-range oklch(L C H) color");
// `default_model: null` clears the Bud's default, so new threads use the service default.
const defaultModel = { default_model: z.string().min(1).max(256).nullable().optional(), default_reasoning_effort: z.string().min(1).max(32).nullable().optional() };

const UpdateBudBodySchema = z
  .object({
    name: z.string().trim().min(1).max(BUD_NAME_MAX_LENGTH).optional(),
    accent_color: accentColor.optional(),
    // List or unlist the Bud. A Bud an agent created starts unlisted.
    listed: z.boolean().optional(),
    ...defaultModel,
  })
  .strict();

const CreateBudBodySchema = z
  .object({
    name: z.string().trim().min(1).max(BUD_NAME_MAX_LENGTH).optional(),
    accent_color: accentColor.optional(),
    // A machine to grant at creation, as the Bud's default. Omitted: a Bud with no machine.
    machine_id: z.string().min(1).optional(),
    ...defaultModel,
  })
  .strict();

const CloneBudBodySchema = z.object({ creation_key: z.string().min(1).max(128).optional() }).strict();

const GrantBodySchema = z.object({ is_default: z.boolean().optional() }).strict();

/**
 * A Bud is the agent. Device facts (OS, status, capabilities) belong to the
 * machines it has been granted; `default_machine_id` names the one its tools
 * use when a call names none, and is null for a Bud with no machine.
 */
function serializeBud(bud: BudRow, machines: BudMachine[]) {
  return {
    bud_id: bud.budId,
    name: bud.name,
    accent_color: bud.accentColor,
    // What a new thread on this Bud starts with; null means the service default.
    default_model: bud.defaultModelId,
    default_reasoning_effort: bud.defaultReasoningEffort,
    created_at: bud.createdAt,
    // The Bud this one was cloned from, if any. Provenance only.
    cloned_from_bud_id: bud.clonedFromBudId ?? null,
    // False keeps the Bud out of lists and the feed.
    listed: bud.listed ?? true,
    default_machine_id: machines.find((machine) => machine.isDefault)?.machineId ?? null,
    machines: machines.map((machine) => ({ ...serializeMachine(machine), is_default: machine.isDefault,
      ...(machine.mirror ? { mirror: { state: machine.mirror.state === "ready" && machine.mirror.current !== bud.contentCommit ? "syncing" : machine.mirror.state,
        commit: machine.mirror.current } } : {}) })),
  };
}

/** Granted machines for a set of the owner's Buds, default first. Owner-filtered in SQL. */
async function loadBudMachines(owner: string, budIds: BudRow["budId"][]): Promise<Map<string, BudMachine[]>> {
  const byBud = new Map<string, BudMachine[]>();
  if (budIds.length === 0) {
    return byBud;
  }
  const rows = await db
    .select({ budId: budMachineTable.budId, isDefault: budMachineTable.isDefault, mirror: budMachineTable.mirror, machine: machineTable })
    .from(budMachineTable)
    .innerJoin(machineTable, and(eq(machineTable.machineId, budMachineTable.machineId), eq(machineTable.createdByUserId, owner),
      isNull(machineTable.deletedAt)))
    .where(and(eq(budMachineTable.createdByUserId, owner), inArray(budMachineTable.budId, budIds)))
    .orderBy(asc(budMachineTable.createdAt), asc(budMachineTable.machineId));
  for (const row of rows) {
    const list = byBud.get(row.budId) ?? [];
    list.push({ ...row.machine, isDefault: row.isDefault,
      ...(row.mirror ? { mirror: {state: row.mirror.state, current: row.mirror.current} } : {}) });
    byBud.set(row.budId, list);
  }
  for (const list of byBud.values()) {
    list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }
  return byBud;
}

/** One Bud in the API shape, with the same accent resolution as the list. */
async function loadSerializedBud(viewer: Viewer, budId: BudRow["budId"]) {
  const owned = await db
    .select()
    .from(budTable)
    .where(and(eq(budTable.createdByUserId, viewer.userId), isNull(budTable.deletedAt)))
    .orderBy(asc(budTable.createdAt), asc(budTable.budId));
  const bud = withFallbackAccentColors(owned).find((candidate) => candidate.budId === budId);
  if (!bud) {
    return null;
  }
  const machines = await loadBudMachines(viewer.userId, [budId]);
  return serializeBud(bud, machines.get(budId) ?? []);
}

export async function registerBudRoutes(
  server: FastifyInstance,
  terminalSessionManager: Pick<TerminalSessionManager, "afterSessionsClosed">,
): Promise<void> {
  /** The half of a revocation that is not database state. Runs after commit. */
  const finishRevocation = async (effects: RevocationEffects, reason: string) => {
    resetRevokedStreams(effects, reason);
    await terminalSessionManager.afterSessionsClosed(effects.terminals, reason);
  };

  /**
   * Validate a default model the way a thread's model preference is validated.
   * Returns the columns to write, or null after replying with the error.
   */
  const resolveDefaultModel = async (
    reply: Parameters<typeof sendModelSelectionError>[0],
    body: { default_model?: string | null; default_reasoning_effort?: string | null },
    budId: BudRow["budId"] | null,
    invalid: "invalid_bud" | "invalid_bud_update" = "invalid_bud_update",
  ): Promise<{ defaultModelId?: string | null; defaultReasoningEffort?: string | null } | null> => {
    if (body.default_model === undefined && body.default_reasoning_effort === undefined) {
      return {};
    }
    if (body.default_model === null) {
      return { defaultModelId: null, defaultReasoningEffort: null };
    }
    if (body.default_model === undefined) {
      reply.code(400).send({ error: invalid, message: "default_reasoning_effort needs default_model" });
      return null;
    }
    try {
      const selection = resolveEffectiveModelSelection({
        requestedModel: body.default_model,
        requestedReasoning: body.default_reasoning_effort ?? null,
        serviceDefaultModel: config.defaultModel,
      });
      // A machine-local model must be served by a machine this Bud can use.
      if (budId && await sendLocalModelAvailabilityError(reply, { budId, model: selection.model })) {
        return null;
      }
      return { defaultModelId: selection.model, defaultReasoningEffort: selection.reasoningEffort };
    } catch (error) {
      if (sendModelSelectionError(reply, error)) {
        return null;
      }
      throw error;
    }
  };

  server.get("/api/buds", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const includeUnlisted = (request.query as { include_unlisted?: string } | undefined)?.include_unlisted === "true";
    const buds = await db
      .select()
      .from(budTable)
      .where(and(eq(budTable.createdByUserId, viewer.userId), isNull(budTable.deletedAt),
        // Listed Buds only, filtered in SQL. `include_unlisted=true` adds the ones agents created.
        includeUnlisted ? undefined : eq(budTable.listed, true)))
      // Creation order, which never changes, so the rail does not reshuffle.
      // It also lines rail position up with the positional accent fallback.
      .orderBy(asc(budTable.createdAt), asc(budTable.budId));
    const machines = await loadBudMachines(viewer.userId, buds.map((bud) => bud.budId));

    // Rows created before colors were persisted are NULL; resolve them
    // positionally by creation order so the wire value is never NULL.
    return withFallbackAccentColors(buds).map((bud) => serializeBud(bud, machines.get(bud.budId) ?? []));
  });

  // PATCH /api/buds/:budId - Update the Bud's presentation (name, accent)
  server.patch("/api/buds/:budId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const { budId } = request.params as { budId: string };
    const parsed = UpdateBudBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_bud_update" });
    }

    const patch: { name?: string; accentColor?: string; defaultModelId?: string | null; defaultReasoningEffort?: string | null; listed?: boolean } = {};
    if (parsed.data.name !== undefined) {
      patch.name = parsed.data.name;
    }
    if (parsed.data.accent_color !== undefined) {
      patch.accentColor = parsed.data.accent_color;
    }
    if (parsed.data.listed !== undefined) {
      patch.listed = parsed.data.listed;
    }
    const wantsModel = parsed.data.default_model !== undefined || parsed.data.default_reasoning_effort !== undefined;
    if (Object.keys(patch).length === 0 && !wantsModel) {
      return reply.status(400).send({ error: "invalid_bud_update" });
    }

    const bud = await getAuthorizedBud(viewer, budId);
    if (!bud) {
      return reply.status(404).send({ error: "bud_not_found" });
    }
    const model = await resolveDefaultModel(reply, parsed.data, bud.budId);
    if (!model) {
      return;
    }
    Object.assign(patch, model);

    const [updated] = await db
      .update(budTable)
      .set(patch)
      .where(and(eq(budTable.budId, bud.budId), eq(budTable.createdByUserId, viewer.userId)))
      .returning();
    if (!updated) {
      return reply.status(404).send({ error: "bud_not_found" });
    }

    return loadSerializedBud(viewer, updated.budId);
  });

  // POST /api/buds - Create a Bud, optionally with one machine as its default
  server.post("/api/buds", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }
    const parsed = CreateBudBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_bud" });
    }
    const machineId = parsed.data.machine_id ? asMachineId(parsed.data.machine_id) : null;
    if (machineId && !(await getAuthorizedMachine(viewer, machineId))) {
      return reply.status(404).send({ error: "machine_not_found" });
    }
    // The Bud does not exist yet, so a machine-local default cannot be checked
    // against its grants here; preflight checks it when a turn runs.
    const model = await resolveDefaultModel(reply, parsed.data, null, "invalid_bud");
    if (!model) {
      return;
    }

    const created = await db.transaction(async (tx) => {
      const bud = await createBud(tx, {
        owner: viewer.userId,
        name: parsed.data.name ?? FIRST_BUD_NAME,
        accentColor: parsed.data.accent_color,
        machineId,
      });
      if (model.defaultModelId !== undefined) {
        await tx.update(budTable).set(model).where(eq(budTable.budId, bud.budId));
      }
      return bud;
    });
    return reply.status(201).send(await loadSerializedBud(viewer, created.budId));
  });

  // POST /api/buds/:budId/clone - A new Bud with the source's colour, default model and grants
  server.post("/api/buds/:budId/clone", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }
    const { budId } = request.params as { budId: BudRow["budId"] };
    const parsed = CloneBudBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_clone_request" });
    }
    if (!(await getAuthorizedBud(viewer, budId))) {
      return reply.status(404).send({ error: "bud_not_found" });
    }
    try {
      // The same creation operation as a thread, with the Bud choice "clone"
      // and no thread: the clone's first thread starts with its first message.
      const result = await new ThreadCreationRepository().createWithoutMessage({ owner: viewer.userId,
        bud: { kind: "clone", sourceBudId: budId }, context: null,
        key: parsed.data.creation_key ?? null, fingerprint: creationFingerprint({ clone_of: budId }) });
      return reply.status(result.duplicate ? 200 : 201).send(await loadSerializedBud(viewer, result.bud.budId));
    } catch (error) {
      if (error instanceof InvocationError) {
        return reply.status(error.code.endsWith("not_found") ? 404 : error.code.endsWith("conflict") ? 409 : 400)
          .send({ error: error.code });
      }
      throw error;
    }
  });

  // DELETE /api/buds/:budId - Delete a Bud and its threads; machines are untouched
  server.delete("/api/buds/:budId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }
    const bud = await getAuthorizedBud(viewer, (request.params as { budId: string }).budId);
    if (!bud) {
      return reply.status(404).send({ error: "bud_not_found" });
    }
    const effects = await db.transaction((tx) => deleteBud(tx, { owner: viewer.userId, budId: bud.budId }));
    if (!effects) {
      return reply.status(404).send({ error: "bud_not_found" });
    }
    await finishRevocation(effects, "bud_deleted");
    return { ok: true, bud_id: bud.budId, threads_deleted: effects.threads.length };
  });

  // PUT /api/buds/:budId/machines/:machineId - Grant a machine to a Bud, or change which is its default
  server.put("/api/buds/:budId/machines/:machineId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }
    const params = request.params as { budId: string; machineId: string };
    const parsed = GrantBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "invalid_grant" });
    }
    // Both must be the viewer's own. The grant's foreign keys enforce the same.
    const bud = await getAuthorizedBud(viewer, params.budId);
    if (!bud) {
      return reply.status(404).send({ error: "bud_not_found" });
    }
    const machine = await getAuthorizedMachine(viewer, params.machineId);
    if (!machine) {
      return reply.status(404).send({ error: "machine_not_found" });
    }

    await db.transaction(async (tx) => {
      // Lock the Bud: its default is decided from its other grants.
      await tx.select({ budId: budTable.budId }).from(budTable).where(eq(budTable.budId, bud.budId)).for("update");
      const grants = await tx.select({ machineId: budMachineTable.machineId, isDefault: budMachineTable.isDefault })
        .from(budMachineTable).where(eq(budMachineTable.budId, bud.budId));
      const existing = grants.find((grant) => grant.machineId === machine.machineId);
      // A Bud's first machine is its default. After that, only when asked.
      const makeDefault = parsed.data.is_default ?? (existing?.isDefault ?? !grants.some((grant) => grant.isDefault));
      if (makeDefault) {
        await tx.update(budMachineTable).set({ isDefault: false })
          .where(and(eq(budMachineTable.budId, bud.budId), eq(budMachineTable.isDefault, true)));
      } else if (existing?.isDefault) {
        // The default is changed by naming a new one, not by unsetting it.
        return;
      }
      if (existing) {
        await tx.update(budMachineTable).set({ isDefault: makeDefault })
          .where(and(eq(budMachineTable.budId, bud.budId), eq(budMachineTable.machineId, machine.machineId)));
      } else {
        await tx.insert(budMachineTable).values({ budId: bud.budId, machineId: machine.machineId, isDefault: makeDefault,
          tenantId: bud.tenantId, createdByUserId: viewer.userId });
      }
    });
    return loadSerializedBud(viewer, bud.budId);
  });

  // DELETE /api/buds/:budId/machines/:machineId - Remove a grant and everything the Bud's threads hold on the machine
  server.delete("/api/buds/:budId/machines/:machineId", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }
    const params = request.params as { budId: string; machineId: string };
    const bud = await getAuthorizedBud(viewer, params.budId);
    if (!bud) {
      return reply.status(404).send({ error: "bud_not_found" });
    }
    const effects = await db.transaction((tx) => removeGrant(tx, {
      owner: viewer.userId, budId: bud.budId, machineId: asMachineId(params.machineId) }));
    if (!effects) {
      return reply.status(404).send({ error: "grant_not_found" });
    }
    await finishRevocation(effects, "grant_removed");
    return loadSerializedBud(viewer, bud.budId);
  });
}
