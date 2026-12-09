import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { loadStartedThreadStates, loadThreadSummaries } from "./summary-loader.js";
import { config } from "../../config.js";
import { db } from "../../db/client.js";
import { budTable, threadTable } from "../../db/schema.js";
import { getAuthorizedBud, requireViewer } from "../../auth/session.js";
import type { TerminalSessionManager } from "../../runtime/terminal-session-manager.js";
import {
  CreateThreadSchema,
  ForkThreadSchema,
  ThreadListQuerySchema,
  ThreadParamsSchema,
  UpdateThreadModelPreferenceSchema,
  requireAuthorizedThreadAccess,
  sendLocalModelAvailabilityError,
  sendModelSelectionError,
  serializeThread,
} from "./shared.js";
import { resolveEffectiveModelSelection } from "../../llm/index.js";
import type { AgentService, ThreadTitleService } from "../../agent/index.js";
import { InvocationError } from "../../agent/invocation-repository.js";
import { serializeInvocation } from "../../agent/invocation-view.js";
import { ThreadCreationRepository, creationFingerprint, insertThread } from "./creation-repository.js";
import { serializeMessage, toModelSelectionMetadata, isUniqueViolation } from "./shared.js";
import { decodeThreadListCursor, encodeThreadListCursor } from "./list-cursor.js";
import { ThreadListFeed } from "./list-feed.js";

export async function registerThreadCoreRoutes(
  server: FastifyInstance,
  terminalSessionManager: TerminalSessionManager,
  agentService?: AgentService,
  threadTitleService?: ThreadTitleService,
  listFeed: ThreadListFeed = new ThreadListFeed(),
  ready: () => Promise<void> = async () => {},
): Promise<void> {
  server.get("/api/threads", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const parsed = ThreadListQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_query" });
    const query = parsed.data;
    if (query.bud_id) {
      if (!(await getAuthorizedBud(viewer, query.bud_id))) {
        reply.code(404).send({ error: "bud_not_found" });
        return;
      }
    }

    const cursor = query.cursor ? decodeThreadListCursor(query.cursor, viewer.userId, query.bud_id) : null;
    if (query.cursor && !cursor) return reply.code(400).send({ error: "invalid_cursor" });
    await ready();
    reply.header("Cache-Control", "no-store");
    return listFeed.snapshot(viewer.userId, async () => {
      const rows = await loadThreadSummaries(viewer.userId, { budId: query.bud_id, limit: query.limit + 1, cursor, listedOnly: true });
      const threads = rows.slice(0, query.limit);
      const hasMore = rows.length > query.limit;
      return { threads, page: { has_more: hasMore,
        next_cursor: hasMore ? encodeThreadListCursor(viewer.userId, query.bud_id, threads.at(-1)!) : null } };
    });
  });

  server.post("/api/threads", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) {
      return;
    }

    const body = CreateThreadSchema.parse(request.body ?? {});
    if (!(await getAuthorizedBud(viewer, body.bud_id))) {
      reply.code(404).send({ error: "bud_not_found" });
      return;
    }

    if (body.opening_message) {
      if (!agentService?.durableInvocations) return reply.code(503).send({ error: "durable_admission_required" });
      const opening = body.opening_message;
      try {
        const result = await new ThreadCreationRepository().create({ owner: viewer.userId,
          budId: body.bud_id, key: body.creation_key!, fingerprint: creationFingerprint(body) }, async (bud) => {
          const initial = resolveEffectiveModelSelection({
            requestedModel: Object.hasOwn(body, "model") ? body.model : undefined,
            requestedReasoning: body.reasoning_effort ?? null, serviceDefaultModel: config.defaultModel,
          });
          const selection = resolveEffectiveModelSelection({
            requestedModel: Object.hasOwn(opening, "model") ? opening.model : undefined,
            requestedReasoning: opening.reasoning_effort ?? null,
            // With no model named for the thread, its first turn uses the Bud's default.
            threadModel: initial.source === "explicit_request" ? initial.model : bud.defaultModelId,
            threadReasoning: initial.source === "explicit_request" ? initial.reasoningEffort : bud.defaultReasoningEffort,
            serviceDefaultModel: config.defaultModel, allowRetiredFallback: true,
          });
          if (await sendLocalModelAvailabilityError(reply, { budId: body.bud_id, model: selection.model })) return null;
          return { title: body.title,
            modelId: initial.source === "explicit_request" ? initial.model : null,
            reasoningEffort: initial.source === "explicit_request" ? initial.reasoningEffort : null,
            admission: { text: opening.text, clientId: opening.client_id,
              model: selection.model, reasoningEffort: selection.reasoningEffort,
              persistModelSelection: selection.source === "explicit_request",
              metadata: { ...toModelSelectionMetadata(selection),
                ...(opening.browser_viewport ? { browser_viewport: opening.browser_viewport } : {}),
                ...(opening.cwd ? { preferred_cwd: opening.cwd } : {}) },
            } };
        });
        if (!result) return;
        if (!result.duplicate && threadTitleService) {
          void threadTitleService.maybeGenerateFromFirstUserMessage({ threadId: result.thread.threadId,
            userMessageId: result.message.messageId, userMessageText: opening.text }).catch(() => {
            server.log.warn({ threadId: result.thread.threadId, component: "thread_title" }, "Thread title generation failed");
          });
        }
        const environment = await agentService.getEnvironmentForBud(body.bud_id);
        return reply.code(result.duplicate ? 200 : 201).send({ thread_id: result.thread.threadId,
          thread: serializeThread(result.thread), message: serializeMessage(result.message),
          invocation: serializeInvocation(result.invocation),
          agent: { started: false, queued: ["pending", "retry_wait", "waiting_for_machine", "waiting_for_model"].includes(result.invocation.status),
            mode: environment.mode, machine_status: environment.machine_status } });
      } catch (error) {
        if (sendModelSelectionError(reply, error)) return;
        if (error instanceof InvocationError) return reply.code(
          error.code.endsWith("not_found") ? 404 : error.code.endsWith("conflict") ? 409 : 400,
        ).send({ error: error.code });
        if (isUniqueViolation(error) || (error as { cause?: { code?: string } })?.cause?.code === "23505") {
          return reply.code(409).send({ error: "client_id_conflict" });
        }
        throw error;
      }
    }

    let initialSelection: ReturnType<typeof resolveEffectiveModelSelection>;
    try {
      initialSelection = resolveEffectiveModelSelection({
        requestedModel:
          Object.prototype.hasOwnProperty.call(body, "model") ? body.model : undefined,
        requestedReasoning: body.reasoning_effort ?? null,
        serviceDefaultModel: config.defaultModel,
      });
    } catch (err) {
      if (sendModelSelectionError(reply, err)) {
        return;
      }
      throw err;
    }
    if (await sendLocalModelAvailabilityError(reply, {
      budId: body.bud_id,
      model: initialSelection.model,
    })) {
      return;
    }

    // An empty thread (no opening message): mobile can still create one.
    const explicit = initialSelection.source === "explicit_request";
    let thread: { threadId: string };
    try {
      thread = await db.transaction(tx => insertThread(tx, { owner: viewer.userId, budId: body.bud_id,
        title: body.title, modelId: explicit ? initialSelection.model : null,
        reasoningEffort: explicit ? initialSelection.reasoningEffort : null }));
    } catch (error) {
      if (error instanceof InvocationError && error.code === "bud_not_found") return reply.code(404).send({ error: error.code });
      throw error;
    }

    reply.code(201).send({ thread_id: thread.threadId });
  });

  server.get("/api/threads/:threadId", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }
    const { thread } = access;
    reply.send(serializeThread(thread));
  });

  /**
   * Fork a thread: a new thread on the same Bud that keeps the conversation
   * up to now and starts with no terminal. Owner-only on the source, and it
   * needs nothing from a machine. With `creation_key`, a retry returns the
   * thread the first call made.
   */
  server.post("/api/threads/:threadId/fork", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const body = ForkThreadSchema.safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "invalid_fork_request" });
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }
    try {
      const result = await new ThreadCreationRepository().createWithoutMessage({ owner: access.viewer.userId,
        bud: { kind: "existing", budId: access.thread.budId },
        context: { kind: "fork", sourceThreadId: access.thread.threadId },
        key: body.data.creation_key ?? null,
        fingerprint: creationFingerprint({ fork_of: access.thread.threadId }) });
      const thread = result.thread!;
      return reply.code(result.duplicate ? 200 : 201).send({ thread_id: thread.threadId, thread: serializeThread(thread) });
    } catch (error) {
      if (error instanceof InvocationError) return reply.code(
        error.code.endsWith("not_found") ? 404 : error.code.endsWith("conflict") ? 409 : 400,
      ).send({ error: error.code });
      throw error;
    }
  });

  /**
   * The threads this thread's agent started, with what each is doing. They are
   * unlisted, so this is how a person finds them. Owner-only on the parent, and
   * every row repeats the owner filter in SQL.
   */
  server.get("/api/threads/:threadId/started", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }
    const owner = access.viewer.userId;
    const threads = await loadThreadSummaries(owner, { startedByThreadId: access.thread.threadId, limit: 100 });
    const states = await loadStartedThreadStates(owner, threads.map(thread => thread.thread_id));
    reply.header("Cache-Control", "no-store");
    return { threads: threads.map(thread => ({ ...thread, ...(states.get(thread.thread_id) ?? { state: "idle", started_count: 0 }) })) };
  });

  /** List or unlist a thread. An unlisted thread stays reachable by id and from the thread that started it. */
  server.patch("/api/threads/:threadId/listed", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const body = z.object({ listed: z.boolean() }).strict().safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "invalid_listed_update" });
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }
    const updated = await db.transaction(async tx => {
      const [row] = await tx.update(threadTable).set({ listed: body.data.listed })
        .where(and(eq(threadTable.threadId, params.threadId), eq(threadTable.createdByUserId, access.viewer.userId))).returning();
      // A listed thread on an unlisted Bud would be in no list. Listing the
      // thread lists its Bud; unlisting the thread leaves the Bud alone.
      if (row && body.data.listed) {
        await tx.update(budTable).set({ listed: true })
          .where(and(eq(budTable.budId, row.budId), eq(budTable.createdByUserId, access.viewer.userId)));
      }
      return row;
    });
    reply.send(serializeThread(updated));
  });

  server.patch("/api/threads/:threadId/model-preference", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const body = UpdateThreadModelPreferenceSchema.parse(request.body ?? {});
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }

    let selection: ReturnType<typeof resolveEffectiveModelSelection>;
    try {
      selection = resolveEffectiveModelSelection({
        requestedModel:
          Object.prototype.hasOwnProperty.call(body, "model") ? body.model : null,
        requestedReasoning: body.reasoning_effort ?? null,
        serviceDefaultModel: config.defaultModel,
      });
    } catch (err) {
      if (sendModelSelectionError(reply, err)) {
        return;
      }
      throw err;
    }
    if (await sendLocalModelAvailabilityError(reply, {
      budId: access.thread.budId,
      model: selection.model,
    })) {
      return;
    }

    const [updated] = await db
      .update(threadTable)
      .set({
        modelId: selection.model,
        reasoningEffort: selection.reasoningEffort,
      })
      .where(eq(threadTable.threadId, params.threadId))
      .returning();

    reply.send(serializeThread(updated));
  });

  server.delete("/api/threads/:threadId", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }

    // Closing withdraws access now and queues the close for each terminal's
    // machine. One that is offline receives it when it reconnects, so a
    // thread can always be deleted.
    await terminalSessionManager.closeSessionsForThread(params.threadId, "thread_deleted");

    await db
      .update(threadTable)
      .set({ deletedAt: new Date() })
      .where(eq(threadTable.threadId, params.threadId));
    // Its own pending waits are canceled, and a wait for work on it counts that
    // work as finished and is delivered now.
    await agentService?.durableInvocations?.threadDeleted(access.viewer.userId, params.threadId);

    return { ok: true, deleted_at: new Date().toISOString() };
  });
}
