import type { FastifyInstance, FastifyReply } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getAuthorizedBud, requireViewer } from "../auth/session.js";
import { BlobStoreError } from "../blob/index.js";
import { BudContentChanges, getBudContentChanges } from "../bud-content/accept.js";
import { BudContentError, getBudRepository, MAX_PATH_LENGTH, type BudRepository, type CommitInfo } from "../bud-content/index.js";
import { BudChangeError, skillOf } from "../bud-content/limits.js";
import { loadBudSkills } from "../bud-content/skills.js";
import { BUILT_IN_SKILLS } from "../agent/skills/index.js";
import { db } from "../db/client.js";
import { threadTable } from "../db/schema.js";

/**
 * A Bud's own content for its owner: read, edit, history and restore.
 *
 * Ownership: content belongs to the Bud. Every route resolves the Bud for the
 * signed-in viewer with `getAuthorizedBud` before the pointer or the blob store
 * is read; another user's Bud is 404. A commit id from the request is only
 * looked up inside that Bud's own history. Writes go through the one
 * acceptance function, attributed to the viewer.
 */
const COMMIT = z.string().regex(/^[0-9a-f]{40}$/);
const PATH = z.string().min(1).max(MAX_PATH_LENGTH);
const fileQuery = z.object({ path: PATH, commit: COMMIT.optional() });
const logQuery = z.object({ before: COMMIT.optional(), limit: z.coerce.number().int().min(1).max(100).default(30) });
const putBody = z.object({
  /** The commit the edit was made against; null when the Bud had no content. */
  expected_commit: COMMIT.nullable(),
  changes: z.array(z.object({
    path: PATH,
    /** Null deletes the file. */
    content: z.string().max(400_000).nullable(),
    executable: z.boolean().optional(),
  }).strict()).min(1).max(100),
  summary: z.string().trim().max(200).optional(),
}).strict();
const restoreBody = z.object({ commit: COMMIT, expected_commit: COMMIT }).strict();

type Deps = { repository?: () => BudRepository; changes?: () => BudContentChanges };

export async function registerBudContentRoutes(server: FastifyInstance, deps: Deps = {}): Promise<void> {
  const repository = deps.repository ?? getBudRepository;
  const changes = deps.changes ?? getBudContentChanges;

  /** Errors from content code, as responses. Returns false for an error that is not one of them. */
  const sendError = async (reply: FastifyReply, error: unknown, budId: string): Promise<boolean> => {
    if (error instanceof BudChangeError) {
      await reply.status(error.code === "bud_not_found" ? 404 : 400).send({ error: error.code, message: error.message });
    } else if (error instanceof BudContentError) {
      if (error.code === "stale_parent") {
        // The edit was made against content that has since changed. Nothing was written.
        await reply.status(409).send({ error: "stale_commit", commit: error.head });
      } else if (error.code === "unknown_revision") {
        await reply.status(404).send({ error: "commit_not_found" });
      } else if (error.code === "content_missing") {
        server.log.error({ budId, err: error }, "Bud content pack is missing");
        await reply.status(503).send({ error: "content_unavailable" });
      } else {
        await reply.status(400).send({ error: error.code, message: error.message });
      }
    } else if (error instanceof BlobStoreError) {
      server.log.error({ budId, err: error }, "Bud content storage failed");
      await reply.status(503).send({ error: "content_unavailable" });
    } else {
      return false;
    }
    return true;
  };

  /** Commits as the changelog shows them. Threads are resolved for this owner only. */
  const present = async (owner: string, commits: CommitInfo[]) => {
    const threadIds = [...new Set(commits.flatMap(info => info.attribution.actor === "agent" ? [info.attribution.threadId] : []))]
      .filter(id => /^[0-9a-f-]{36}$/i.test(id));
    const threads = threadIds.length ? await db.select({ threadId: threadTable.threadId, title: threadTable.title, deletedAt: threadTable.deletedAt })
      .from(threadTable).where(and(inArray(threadTable.threadId, threadIds), eq(threadTable.createdByUserId, owner))) : [];
    const byId = new Map(threads.map(thread => [thread.threadId, thread]));
    return commits.map(info => {
      const thread = info.attribution.actor === "agent" ? byId.get(info.attribution.threadId) : undefined;
      return {
        commit: info.commit,
        parent: info.parent,
        summary: info.summary,
        actor: info.attribution.actor,
        // A thread that is gone, or was never this owner's, is not named.
        thread: thread && !thread.deletedAt ? { thread_id: thread.threadId, title: thread.title } : null,
        restores: info.restores,
        committed_at: info.committedAt.toISOString(),
        changed_paths: info.changedPaths,
      };
    });
  };

  server.get<{ Params: { budId: string } }>("/api/buds/:budId/content", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) return;
    const bud = await getAuthorizedBud(viewer, request.params.budId);
    if (!bud) return reply.status(404).send({ error: "bud_not_found" });
    try {
      const repo = repository();
      const commit = await repo.head(bud.budId);
      const files = commit ? await repo.listFiles(bud.budId, commit) : [];
      const loaded = await loadBudSkills(repo, bud.budId, commit);
      const described = new Map(loaded.skills.map(skill => [skill.name, skill.description]));
      const problems = new Map(loaded.invalid.map(skill => [skill.name, skill.problem]));
      const skills = new Map<string, { name: string; description: string | null; valid: boolean; problem: string | null; files: string[] }>();
      for (const file of files) {
        const name = skillOf(file.path);
        if (!name) continue;
        const skill = skills.get(name) ?? { name, description: described.get(name) ?? null, valid: described.has(name),
          problem: problems.get(name) ?? null, files: [] };
        skill.files.push(file.path);
        skills.set(name, skill);
      }
      return {
        commit,
        bud_md: loaded.budMd ?? "",
        files: files.map(file => ({ path: file.path, size: file.size, executable: file.mode === "100755" })),
        skills: [...skills.values()].sort((a, b) => a.name < b.name ? -1 : 1),
        // Skills every Bud has. `replaced` when this Bud has its own skill of that name.
        built_in_skills: BUILT_IN_SKILLS.map(skill => ({ name: skill.name, description: skill.description, replaced: skills.has(skill.name) })),
      };
    } catch (error) {
      if (await sendError(reply, error, bud.budId)) return;
      throw error;
    }
  });

  server.get<{ Params: { budId: string } }>("/api/buds/:budId/content/file", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) return;
    const query = fileQuery.safeParse(request.query);
    if (!query.success) return reply.status(400).send({ error: "invalid_request" });
    const bud = await getAuthorizedBud(viewer, request.params.budId);
    if (!bud) return reply.status(404).send({ error: "bud_not_found" });
    try {
      const repo = repository();
      const commit = query.data.commit ?? await repo.head(bud.budId);
      const content = commit ? await repo.readFile(bud.budId, query.data.path, commit) : null;
      if (content === null) return reply.status(404).send({ error: "file_not_found" });
      return { commit, path: query.data.path, content };
    } catch (error) {
      if (await sendError(reply, error, bud.budId)) return;
      throw error;
    }
  });

  server.put<{ Params: { budId: string } }>("/api/buds/:budId/content", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) return;
    const body = putBody.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "invalid_request" });
    const bud = await getAuthorizedBud(viewer, request.params.budId);
    if (!bud) return reply.status(404).send({ error: "bud_not_found" });
    try {
      const accepted = await changes().change({
        budId: bud.budId, owner: viewer.userId, attribution: { actor: "user", userId: viewer.userId },
        expectedParent: body.data.expected_commit,
        changes: body.data.changes.map(change => ({ path: change.path, content: change.content,
          ...(change.executable === undefined ? {} : { mode: change.executable ? "100755" as const : "100644" as const }) })),
        summary: body.data.summary || `Edit ${body.data.changes.map(change => change.path).join(", ")}`,
      });
      return { commit: accepted.commit, parent: accepted.parent, changed_paths: accepted.changedPaths };
    } catch (error) {
      if (await sendError(reply, error, bud.budId)) return;
      throw error;
    }
  });

  server.get<{ Params: { budId: string } }>("/api/buds/:budId/content/log", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) return;
    const query = logQuery.safeParse(request.query);
    if (!query.success) return reply.status(400).send({ error: "invalid_request" });
    const bud = await getAuthorizedBud(viewer, request.params.budId);
    if (!bud) return reply.status(404).send({ error: "bud_not_found" });
    try {
      // One more than asked for, to know whether there is a next page.
      const commits = await repository().log(bud.budId, { before: query.data.before, limit: query.data.limit + 1 });
      const page = commits.slice(0, query.data.limit);
      return { commits: await present(viewer.userId, page),
        next_before: commits.length > query.data.limit ? page.at(-1)!.commit : null };
    } catch (error) {
      if (await sendError(reply, error, bud.budId)) return;
      throw error;
    }
  });

  server.get<{ Params: { budId: string; commit: string } }>("/api/buds/:budId/content/commits/:commit", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) return;
    if (!COMMIT.safeParse(request.params.commit).success) return reply.status(404).send({ error: "commit_not_found" });
    const bud = await getAuthorizedBud(viewer, request.params.budId);
    if (!bud) return reply.status(404).send({ error: "bud_not_found" });
    try {
      const { info, files } = await repository().diff(bud.budId, request.params.commit);
      const [commit] = await present(viewer.userId, [info]);
      return { ...commit, files };
    } catch (error) {
      if (await sendError(reply, error, bud.budId)) return;
      throw error;
    }
  });

  server.post<{ Params: { budId: string } }>("/api/buds/:budId/content/restore", async (request, reply) => {
    const viewer = await requireViewer(request, reply);
    if (!viewer) return;
    const body = restoreBody.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "invalid_request" });
    const bud = await getAuthorizedBud(viewer, request.params.budId);
    if (!bud) return reply.status(404).send({ error: "bud_not_found" });
    try {
      const accepted = await changes().restore({ budId: bud.budId, owner: viewer.userId,
        attribution: { actor: "user", userId: viewer.userId }, to: body.data.commit, expectedParent: body.data.expected_commit });
      return { commit: accepted.commit, parent: accepted.parent, changed_paths: accepted.changedPaths };
    } catch (error) {
      if (await sendError(reply, error, bud.budId)) return;
      throw error;
    }
  });
}
