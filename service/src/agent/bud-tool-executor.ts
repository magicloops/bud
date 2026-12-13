import { paths } from "../bud-content/machine-paths.js";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { BlobStoreError } from "../blob/index.js";
import { BudContentChanges, BudPatchRejected, getBudContentChanges } from "../bud-content/accept.js";
import { BudContentError, getBudRepository, type BudRepository } from "../bud-content/index.js";
import { BudChangeError } from "../bud-content/limits.js";
import { db, type Database } from "../db/client.js";
import { agentInvocationTable as inv, budTable, threadTable, type BudId } from "../db/schema.js";
import { BUD_APPLY_PATCH_TOOL, BUD_READ_TOOL, SKILL_LOAD_TOOL, type BudToolName } from "./bud-tools.js";
import { BUILT_IN_SKILLS } from "./skills/index.js";
import { mergeSkills, SKILL_FILE } from "../bud-content/skill.js";
import { loadBudSkills } from "../bud-content/skills.js";

const optional = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().transform(value => value ?? undefined);
const readSchema = z.object({
  path: optional(z.string().trim().min(1).max(200)),
  commit: optional(z.string().trim().min(1).max(64)),
}).strict();
const skillSchema = z.object({ terminal: optional(z.string().regex(/^t[1-9][0-9]*$/)), name: z.string().trim().min(1).max(64) }).strict();
const patchSchema = z.object({
  patch: z.string().min(1).max(400_000),
  summary: z.string().trim().min(1).max(200),
}).strict();

/** A file returned to the model is cut at this length; the result says so. */
export const BUD_READ_MAX_CHARS = 100_000;

export type BudToolDirective = { type: "tool_call"; tool: BudToolName; args: Record<string, unknown>; callId: string };
export type ExecutedBudTool = {
  directive: BudToolDirective;
  args: Record<string, unknown>;
  summary: string;
  outputTruncationReason: null;
  result: { kind: "bud_content"; ok: boolean; error?: string; retryable?: boolean };
  payload: Record<string, unknown>;
};

export type BudToolContext = {
  threadId: string;
  ownerUserId: string;
  /** The invocation making the call. A change is attributed to it. */
  invocationId: string;
};

type Outcome = { data: Record<string, unknown>; summary: string } | { error: string; message: string; data?: Record<string, unknown> };

/** Build the result for a Bud tool from data or a refusal. */
export function budToolResult(directive: BudToolDirective, outcome: Outcome): ExecutedBudTool {
  const failed = "error" in outcome;
  const summary = failed ? outcome.message : outcome.summary;
  return { directive, args: directive.args, summary, outputTruncationReason: null,
    result: { kind: "bud_content", ok: !failed, ...(failed ? { error: outcome.error } : {}) },
    payload: { tool: directive.tool, call_id: directive.callId, args: directive.args, kind: "bud_content", ok: !failed,
      ...(failed ? { error: outcome.error, message: outcome.message, ...(outcome.data ?? {}) } : outcome.data), summary } };
}

/** A refusal reported to the model as a normal tool error. */
class BudToolError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/**
 * Runs `bud_read` and `bud_apply_patch` for the Bud the calling thread belongs
 * to. The Bud is never named by the model: it is resolved from the thread, for
 * the thread's owner, on every call.
 */
export class BudToolExecutor {
  constructor(private readonly database: Database = db,
    private readonly repository: () => BudRepository = getBudRepository,
    private readonly changes: () => BudContentChanges = getBudContentChanges) {}

  async execute(context: BudToolContext, directive: BudToolDirective): Promise<ExecutedBudTool> {
    try {
      const outcome = directive.tool === BUD_READ_TOOL ? await this.read(context, directive)
        : directive.tool === BUD_APPLY_PATCH_TOOL ? await this.applyPatch(context, directive)
        : directive.tool === SKILL_LOAD_TOOL ? await this.loadSkill(context, directive)
        : (() => { throw new BudToolError("unsupported_tool", "This tool is not handled here."); })();
      return budToolResult(directive, outcome);
    } catch (error) {
      if (error instanceof BudToolError || error instanceof BudChangeError) {
        return budToolResult(directive, { error: error.code, message: error.message });
      }
      if (error instanceof z.ZodError) {
        const issue = error.issues[0];
        return budToolResult(directive, { error: "invalid_arguments",
          message: `Invalid arguments: ${issue?.path.join(".") || "input"}: ${issue?.message ?? "invalid"}` });
      }
      if (error instanceof BudPatchRejected) {
        return budToolResult(directive, { error: error.code, message: error.message,
          data: { head: error.head, current_files: error.currentFiles,
            next: "Nothing was changed. Write a new patch against the current text in current_files." } });
      }
      if (error instanceof BudContentError) {
        const message = error.code === "stale_parent" ? "The Bud's content changed while this was being applied. Nothing was changed; read it again and retry."
          : error.code === "no_change" ? "The patch leaves the content exactly as it is. Nothing was changed."
          : error.code === "unknown_revision" ? "No such commit in this Bud's history."
          : error.message;
        return budToolResult(directive, { error: error.code, message });
      }
      if (error instanceof BlobStoreError) {
        return budToolResult(directive, { error: error.code, message: "The Bud's content storage is not available right now. Nothing was changed." });
      }
      throw error;
    }
  }

  /** The calling thread's Bud and the invocation making the call, both resolved for the owner. */
  private async caller(context: BudToolContext): Promise<{ budId: BudId; origin: string }> {
    const [row] = await this.database.select({ budId: budTable.budId }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, context.threadId), eq(threadTable.createdByUserId, context.ownerUserId),
        eq(budTable.createdByUserId, context.ownerUserId), isNull(threadTable.deletedAt), isNull(budTable.deletedAt))).limit(1);
    if (!row) throw new BudToolError("thread_not_found", "This thread is no longer available.");
    const [invocation] = await this.database.select({ origin: inv.origin }).from(inv)
      .where(and(eq(inv.id, context.invocationId), eq(inv.threadId, context.threadId),
        eq(inv.createdByUserId, context.ownerUserId))).limit(1);
    if (!invocation) throw new BudToolError("unavailable", "This Bud's own files are not available in this turn.");
    return { budId: row.budId, origin: invocation.origin };
  }

  private async read(context: BudToolContext, directive: BudToolDirective): Promise<Outcome> {
    const args = readSchema.parse(directive.args);
    const { budId } = await this.caller(context);
    const repository = this.repository();
    const commit = args.commit ?? await repository.head(budId);
    const files = commit ? await repository.listFiles(budId, commit) : [];
    const {machinePath, summary} = await paths(this.database, context, budId, commit, !!args.commit);
    const listing = files.map(file => ({ path: file.path, machine_path: machinePath(file.path), size: file.size, ...(file.mode === "100755" ? { executable: true } : {}) }));
    if (!args.path) {
      return { data: { bud_id: budId, commit, ...summary, files: listing },
        summary: files.length ? `${files.length} file${files.length === 1 ? "" : "s"}` : "This Bud has no files yet." };
    }
    const content = commit ? await repository.readFile(budId, args.path, commit) : null;
    if (content === null) {
      return { error: "file_not_found", message: `${args.path} does not exist${commit ? "" : ": this Bud has no files yet"}.`,
        data: { commit, files: listing } };
    }
    const truncated = content.length > BUD_READ_MAX_CHARS;
    return { data: { bud_id: budId, commit, ...summary, path: args.path, machine_path: machinePath(args.path), content: truncated ? content.slice(0, BUD_READ_MAX_CHARS) : content,
      ...(truncated ? { truncated: true, total_chars: content.length } : {}) }, summary: `Read ${args.path}` };
  }

  /**
   * A skill's instructions as they are now: the Bud's own skill of that name,
   * or else the built-in one. Read at the Bud's current commit, not the
   * thread's revision, so a skill written a moment ago can be loaded.
   */
  private async loadSkill(context: BudToolContext, directive: BudToolDirective): Promise<Outcome> {
    const { name, terminal } = skillSchema.parse(directive.args);
    const { budId } = await this.caller(context);
    const repository = this.repository();
    const commit = await repository.head(budId);
    const own = await loadBudSkills(repository, budId, commit);
    const broken = own.invalid.find(skill => skill.name === name);
    if (broken) {
      return { error: "invalid_skill", message: `The skill ${name} cannot be loaded. ${broken.problem} Fix skills/${name}/${SKILL_FILE} with bud_apply_patch.` };
    }
    const mine = own.skills.find(skill => skill.name === name);
    if (mine) {
      const prefix = `skills/${name}/`;
      const location = await paths(this.database, context, budId, commit, true, mine, terminal);
      const files = (await repository.listFiles(budId, commit)).map(file => file.path)
        .filter(path => path.startsWith(prefix) && path !== `${prefix}${SKILL_FILE}`);
      return { summary: `Loaded the ${name} skill`, data: { bud_id: budId, name, source: "bud", commit, description: mine.description,
        instructions: mine.body, files, ...location.summary } };
    }
    const builtIn = BUILT_IN_SKILLS.find(skill => skill.name === name);
    if (builtIn) {
      return { summary: `Loaded the ${name} skill`, data: { bud_id: budId, name, source: "built_in", description: builtIn.description,
        instructions: builtIn.body, files: [] } };
    }
    return { error: "skill_not_found", message: `There is no skill named ${name}.`,
      data: { available: mergeSkills(BUILT_IN_SKILLS, own.skills).map(skill => skill.name).sort() } };
  }

  private async applyPatch(context: BudToolContext, directive: BudToolDirective): Promise<Outcome> {
    const args = patchSchema.parse(directive.args);
    const { budId, origin } = await this.caller(context);
    // An automation run works on incoming data with nobody watching. It may
    // read the Bud's files; it does not change them (and is not offered this
    // tool). Lifting this is the removal of this check.
    if (origin === "automation") {
      throw new BudToolError("automation_origin_denied", "Automated runs cannot change this Bud's files.");
    }
    const accepted = await this.changes().patch({ budId, owner: context.ownerUserId, patch: args.patch, summary: args.summary,
      attribution: { actor: "agent", threadId: context.threadId, invocationId: context.invocationId, callId: directive.callId } });
    const location = await paths(this.database, context, budId, accepted.commit, false);
    return { data: { bud_id: budId, commit: accepted.commit, changed_paths: accepted.changedPaths,
      ...location.summary, machines: location.machines,
      files: accepted.changedPaths.map(path => ({path, machine_path: location.machinePath(path)})),
      note: "Saved. New threads on this Bud use it now. Threads already running, including this one, keep the earlier content until they compact. Reload a changed skill before running it." },
      summary: `Changed ${accepted.changedPaths.join(", ")}` };
  }
}
