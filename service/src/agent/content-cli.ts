import { createHash } from "node:crypto";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { BudContentChanges } from "../bud-content/accept.js";
import { BudChangeError, MAX_FILES, FILE_MAX_BYTES } from "../bud-content/limits.js";
import { contentDir } from "../bud-content/machine-paths.js";
import { snapshot } from "../bud-content/mirror.js";
import { assertContentPath, BudContentError, MAX_PATH_LENGTH, type BudRepository, type Change } from "../bud-content/repository.js";
import { SUMMARY_MAX_LENGTH } from "../bud-content/attribution.js";
import { budCommitHoldTable as holds, budMachineTable as grants, machineTable as machines } from "../db/schema.js";
import type { Database } from "../db/client.js";
import type { CliAction } from "./terminal-cli-store.js";

const revision = z.string().regex(/^[0-9a-f]{40}$/);
const path = z.string().min(1).max(MAX_PATH_LENGTH).refine(s => Buffer.from(s).toString() === s);
const read = z.object({
  commit: revision.optional(), path: path.optional(), offset: z.number().int().min(0).max(FILE_MAX_BYTES).optional(),
  hold: z.boolean().optional(),
}).strict().refine(args => (!args.offset || args.commit) && (!args.hold || (!args.path && !args.commit)));
const publish = z.object({
  expected_parent: revision.nullable(), expected_context: z.string().regex(/^[0-9a-f]{64}$/),
  summary: z.string().max(SUMMARY_MAX_LENGTH).refine(s => !!s.trim() && !s.includes("\0") && Buffer.from(s).toString() === s),
  changes: z.array(z.union([
    z.object({ path, content_base64: z.null() }).strict(),
    z.object({ path, content_base64: z.string().max(4 * Math.ceil(FILE_MAX_BYTES / 3)), executable: z.boolean() }).strict(),
  ])).min(1).max(MAX_FILES * 2),
}).strict();

export const CONTENT_REQUEST_BYTES = 3 * 1024 * 1024;
const BATCH_BYTES = 1024 * 1024;
const PAGE_FILES = 128;
const CHUNK_BYTES = 128 * 1024;

export type ContentCommand =
  | { operation: "content.read"; args: z.infer<typeof read> }
  | { operation: "content.publish"; args: { expected_context: string; expected_parent: string | null; summary: string; changes: Change[] } };

export function isContent(operation: string): operation is ContentCommand["operation"] {
  return operation === "content.read" || operation === "content.publish";
}

// A precondition on a fresh authorized request, never an access credential.
// Reattach, regrant, lease change and execution transitions invalidate it.
export function contentContext(input: Pick<CliAction, "machineId" | "sessionId" | "bindingId" | "shellGeneration" |
  "transportId" | "generation">, grant: string) {
  return createHash("sha256").update(JSON.stringify([input.machineId, input.sessionId, input.bindingId,
    input.shellGeneration, input.transportId, input.generation, grant])).digest("hex");
}

// Base64 bounds wire expansion even for source with many JSON escapes.
// Reject lossy decoding before hashing, checking limits or writing Git blobs.
export function parseContent(operation: ContentCommand["operation"], raw: unknown): ContentCommand | null {
  if (operation === "content.read") {
    const parsed = read.safeParse(raw);
    return parsed.success ? { operation, args: parsed.data } : null;
  }
  // Reject huge arrays before the schema allocates per-entry errors.
  if (!raw || typeof raw !== "object" || !("changes" in raw) ||
      !Array.isArray(raw.changes) || raw.changes.length > MAX_FILES * 2) return null;
  const parsed = publish.safeParse(raw);
  if (!parsed.success) return null;
  const seen = new Set<string>();
  const changes: Change[] = [];
  let total = 0;
  for (const change of parsed.data.changes) {
    const { path, content_base64 } = change;
    if (seen.has(path)) return null;
    seen.add(path);
    if (content_base64 === null) {
      changes.push({ path, content: null });
      continue;
    }
    const bytes = Buffer.from(content_base64, "base64");
    total += bytes.length;
    if (total > BATCH_BYTES || bytes.length > FILE_MAX_BYTES || bytes.toString("base64") !== content_base64) return null;
    const content = bytes.toString("utf8");
    if (!Buffer.from(content).equals(bytes)) return null;
    changes.push({ path, content, mode: change.executable ? "100755" : "100644" });
  }
  // A rename can replace a directory with a file or vice versa.
  changes.sort((a, b) => Number(a.content !== null) - Number(b.content !== null));
  return { operation, args: { ...parsed.data, changes } };
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Prepared = { commit: string | null; result: Record<string, unknown>;
  publish?: Awaited<ReturnType<BudContentChanges["prepare"]>>["publish"] };

export async function prepareContent(database: Database, repo: BudRepository, action: CliAction,
  command: ContentCommand): Promise<Prepared> {
  const { budId, createdByUserId: owner, threadId, invocationId, requestId: callId } = action;
  if (!invocationId) throw new Error("missing_content_invocation");
  if (command.operation === "content.publish") {
    const { expected_parent, changes, summary } = command.args;
    const prepared = await new BudContentChanges(() => repo, database).prepare({
      budId, owner, expectedParent: expected_parent, changes, summary,
      attribution: { actor: "agent", threadId, invocationId, callId },
    });
    const { commit, parent, changedPaths, publish } = prepared;
    return { commit, publish, result: { commit, parent, change_count: changedPaths.length } };
  }

  const { path, offset = 0 } = command.args;
  const commit = command.args.commit ?? await repo.head(budId);
  if (path) assertContentPath(path);
  const tree = commit ? await snapshot(repo, budId, commit) : null;
  if (path) {
    const file = tree?.files.find(item => item.path === path);
    if (!file || !tree) throw new ContentError("file_not_found");
    const bytes = tree.objects.get(file.sha256)!;
    if (offset > bytes.length) throw new ContentError("invalid_offset");
    const end = Math.min(bytes.length, offset + CHUNK_BYTES);
    return { commit, result: { commit, ...file, offset, next_offset: end < bytes.length ? end : null,
      content_base64: bytes.subarray(offset, end).toString("base64") } };
  }
  const entries = tree?.files ?? [];
  if (offset > entries.length) throw new ContentError("invalid_offset");
  const files = entries.slice(offset, offset + PAGE_FILES);
  const next = offset + files.length;
  return { commit, result: { commit, files, offset, next_offset: next < entries.length ? next : null } };
}

// A checkout pins the revision selected by its initial read. Check the
// calling machine only. Polling this state never waits inside a transaction.
export async function contentMirror(tx: Tx, action: CliAction, commit: string | null, hold: boolean) {
  if (!commit) return { mirror_state: "empty" };
  if (hold) {
    await tx.insert(holds).values({ threadId: action.threadId, budId: action.budId, commit,
      createdByUserId: action.createdByUserId, tenantId: action.tenantId })
      .onConflictDoUpdate({ target: [holds.threadId, holds.commit], set: { lastUsedAt: sql`clock_timestamp()` } });
  }
  const [machine] = await tx.select({ mirror: grants.mirror, capabilities: machines.capabilities })
    .from(grants).innerJoin(machines, eq(grants.machineId, machines.machineId))
    .where(and(eq(grants.machineId, action.machineId), eq(grants.budId, action.budId),
      eq(grants.createdByUserId, action.createdByUserId)));
  const dir = machine && contentDir(machine.capabilities, action.budId);
  if (!dir) return { mirror_state: "unsupported" };
  const report = machine.mirror;
  if (report?.transport === action.transportId) {
    if (report.state === "failed") return { mirror_state: "failed" };
    if (report.state === "ready" && report.held.includes(commit)) {
      return { mirror_state: "ready", root: dir + "/commits/" + commit };
    }
  }
  return { mirror_state: "syncing" };
}

class ContentError extends Error {
  constructor(readonly code: string) { super(code); }
}

export function contentFailure(error: unknown) {
  if (error instanceof BudContentError && error.code === "stale_parent") return { code: error.code, head: error.head };
  if (error instanceof BudChangeError || error instanceof BudContentError || error instanceof ContentError) return { code: error.code };
  throw error;
}
