import { skillPaths } from "../bud-content/machine-paths.js";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { BlobStoreError } from "../blob/index.js";
import { BudContentError, getBudRepository, type BudRepository } from "../bud-content/index.js";
import { db, type Database } from "../db/client.js";
import { agentInvocationTable as inv, budTable, threadTable, type BudId } from "../db/schema.js";
import { SKILL_LOAD_TOOL, type BudToolName } from "./bud-tools.js";
import { BUILT_IN_SKILLS } from "./skills/index.js";
import { mergeSkills, SKILL_FILE } from "../bud-content/skill.js";
import { loadBudSkills } from "../bud-content/skills.js";

const optional = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().transform(value => value ?? undefined);
const skillSchema = z.object({ terminal: optional(z.string().regex(/^t[1-9][0-9]*$/)), name: z.string().trim().min(1).max(64) }).strict();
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

/** Live skill loads always resolve the Bud through the caller's thread. */
export class BudToolExecutor {
  constructor(private readonly database: Database = db,
    private readonly repository: () => BudRepository = getBudRepository) {}

  async execute(context: BudToolContext, directive: BudToolDirective): Promise<ExecutedBudTool> {
    if (directive.tool !== SKILL_LOAD_TOOL) {
      return budToolResult(directive, { error: "unsupported_tool", message: "This tool is not handled here." });
    }
    try {
      return budToolResult(directive, await this.loadSkill(context, directive));
    } catch (error) {
      if (error instanceof BudToolError || error instanceof BudContentError) {
        return budToolResult(directive, { error: error.code, message: error.message });
      }
      if (error instanceof z.ZodError) {
        const issue = error.issues[0];
        return budToolResult(directive, { error: "invalid_arguments",
          message: `Invalid arguments: ${issue?.path.join(".") || "input"}: ${issue?.message ?? "invalid"}` });
      }
      if (error instanceof BlobStoreError) {
        return budToolResult(directive, { error: error.code, message: "The Bud's content storage is not available right now. Nothing was changed." });
      }
      throw error;
    }
  }

  /** The calling thread's Bud and the invocation making the call, both resolved for the owner. */
  private async caller(context: BudToolContext): Promise<BudId> {
    const [row] = await this.database.select({ budId: budTable.budId }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, context.threadId), eq(threadTable.createdByUserId, context.ownerUserId),
        eq(budTable.createdByUserId, context.ownerUserId), isNull(threadTable.deletedAt), isNull(budTable.deletedAt))).limit(1);
    if (!row) throw new BudToolError("thread_not_found", "This thread is no longer available.");
    const [invocation] = await this.database.select({ id: inv.id }).from(inv)
      .where(and(eq(inv.id, context.invocationId), eq(inv.budId, row.budId), eq(inv.threadId, context.threadId),
        eq(inv.createdByUserId, context.ownerUserId))).limit(1);
    if (!invocation) throw new BudToolError("unavailable", "This Bud's own files are not available in this turn.");
    return row.budId;
  }

  /**
   * A skill's instructions as they are now: the Bud's own skill of that name,
   * or else the built-in one. Read at the Bud's current commit, not the
   * thread's revision, so a skill written a moment ago can be loaded.
   */
  private async loadSkill(context: BudToolContext, directive: BudToolDirective): Promise<Outcome> {
    const { name, terminal } = skillSchema.parse(directive.args);
    const budId = await this.caller(context);
    const repository = this.repository();
    const commit = await repository.head(budId);
    const own = await loadBudSkills(repository, budId, commit);
    const broken = own.invalid.find(skill => skill.name === name);
    if (broken) {
      return { error: "invalid_skill", message: `The skill ${name} cannot be loaded. ${broken.problem} Repair skills/${name}/${SKILL_FILE} with bud content on a connected machine, or ask the owner to edit it in Bud.` };
    }
    const mine = own.skills.find(skill => skill.name === name);
    if (mine && commit) {
      const prefix = `skills/${name}/`;
      const location = await skillPaths(this.database, context, budId, commit, mine, terminal);
      const files = (await repository.listFiles(budId, commit)).map(file => file.path)
        .filter(path => path.startsWith(prefix) && path !== `${prefix}${SKILL_FILE}`);
      return { summary: `Loaded the ${name} skill`, data: { bud_id: budId, name, source: "bud", commit, description: mine.description,
        instructions: mine.body, files, ...location } };
    }
    const builtIn = BUILT_IN_SKILLS.find(skill => skill.name === name);
    if (builtIn) {
      return { summary: `Loaded the ${name} skill`, data: { bud_id: budId, name, source: "built_in", description: builtIn.description,
        instructions: builtIn.body, files: [] } };
    }
    return { error: "skill_not_found", message: `There is no skill named ${name}.`,
      data: { available: mergeSkills(BUILT_IN_SKILLS, own.skills).map(skill => skill.name).sort() } };
  }
}
