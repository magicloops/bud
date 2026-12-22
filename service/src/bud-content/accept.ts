import { and, eq, isNull } from "drizzle-orm";
import { db, type Database } from "../db/client.js";
import { budTable, type BudId } from "../db/schema.js";
import type { Attribution } from "./attribution.js";
import { getBudRepository } from "./index.js";
import { BudChangeError, skillOf, validateBudChange } from "./limits.js";
import { catalogBytes, CATALOG_MAX_BYTES, parseSkill, SKILL_FILE, SkillFormatError, type SkillSummary } from "./skill.js";
import { loadBudSkills } from "./skills.js";
import { applyPatch, parsePatch, PatchError } from "./patch.js";
import { BudContentError, type BudRepository, type Change, type Revision } from "./repository.js";

export type AcceptedBudChange = { commit: Revision; parent: Revision | null; changedPaths: string[] };

/** A patch that could not be applied, with the current text of the files it named so the caller can retry. */
export class BudPatchRejected extends Error {
  constructor(readonly code: PatchError["code"], message: string, readonly head: Revision | null,
    readonly currentFiles: Record<string, string | null>) {
    super(message);
    this.name = "BudPatchRejected";
  }
}

type Who = { budId: BudId; owner: string; attribution: Attribution };

/** How often a patch is re-applied when another change lands first. */
const PATCH_ATTEMPTS = 3;

/**
 * The one place a change enters a Bud's content. The Bud's own edits and the
 * owner's edits both pass through here, in this order: the Bud is resolved for
 * its owner, the change is validated, the approval check runs, and the change
 * is committed against the head it was made from.
 *
 * A CLI action can defer the pointer change to its settlement transaction.
 */
export class BudContentChanges {
  constructor(private readonly repository: () => BudRepository = getBudRepository,
    private readonly database: Pick<Database, "select"> = db) {}

  /**
   * Commit `changes` against `expectedParent`. A head that has moved is
   * `stale_parent` (a `BudContentError` carrying the current head): the caller
   * decides what to do, and nothing is overwritten.
   */
  async change(input: Who & { expectedParent: Revision | null; changes: Change[]; summary: string }): Promise<AcceptedBudChange> {
    const { publish, ...accepted } = await this.prepare(input);
    await publish();
    return accepted;
  }

  async prepare(input: Who & { expectedParent: Revision | null; changes: Change[]; summary: string }) {
    await this.resolveBud(input.budId, input.owner);
    const repository = this.repository();
    const head = await repository.head(input.budId);
    if (head !== input.expectedParent) throw new BudContentError("stale_parent", "The Bud's content has changed", head);
    const existing = await this.filesAt(input.budId, input.expectedParent);
    validateBudChange(existing, input.changes);
    await this.validateSkills(input.budId, input.expectedParent, existing.map(file => file.path), input.changes);
    this.approve(input);
    return repository.prepareCommit(input.budId, input);
  }

  /**
   * Apply a patch to the Bud's current content. If another change lands first
   * the patch is applied again to the new content; if it no longer applies it
   * is rejected with the current text of the files it named. A change is never
   * dropped and never overwrites another.
   */
  async patch(input: Who & { patch: string; summary: string }): Promise<AcceptedBudChange> {
    await this.resolveBud(input.budId, input.owner);
    const repository = this.repository();
    let operations;
    try {
      operations = parsePatch(input.patch);
    } catch (error) {
      if (error instanceof PatchError) throw new BudPatchRejected(error.code, error.message, await repository.head(input.budId), {});
      throw error;
    }
    for (let attempt = 1; ; attempt += 1) {
      const head = await repository.head(input.budId);
      const read = (path: string) => head ? repository.readFile(input.budId, path, head) : Promise.resolve(null);
      let changes: Change[];
      try {
        changes = await applyPatch(operations, read);
      } catch (error) {
        if (!(error instanceof PatchError)) throw error;
        const currentFiles: Record<string, string | null> = {};
        for (const operation of operations) {
          // Only what the patch tried to change, and never a path that could not be read.
          try { currentFiles[operation.path] = await read(operation.path); } catch { /* an invalid path has no content */ }
        }
        throw new BudPatchRejected(error.code, error.message, head, currentFiles);
      }
      try {
        return await this.change({ ...input, expectedParent: head, changes });
      } catch (error) {
        const stale = error instanceof BudContentError && error.code === "stale_parent";
        if (!stale || attempt >= PATCH_ATTEMPTS) throw error;
      }
    }
  }

  /** Make the content of the earlier commit `to` current again. */
  async restore(input: Who & { to: Revision; expectedParent: Revision | null }): Promise<AcceptedBudChange> {
    await this.resolveBud(input.budId, input.owner);
    this.approve(input);
    const commit = await this.repository().restore(input.budId, { to: input.to, expectedParent: input.expectedParent,
      attribution: input.attribution });
    return this.accepted(input.budId, commit, input.expectedParent);
  }

  /** Only the owner's own live Bud. Anyone else's reads as not found. */
  private async resolveBud(budId: BudId, owner: string): Promise<void> {
    const [bud] = await this.database.select({ budId: budTable.budId }).from(budTable)
      .where(and(eq(budTable.budId, budId), eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).limit(1);
    if (!bud) throw new BudChangeError("bud_not_found", "No such Bud.");
  }

  private async filesAt(budId: BudId, at: Revision | null) {
    if (!at) return [];
    try {
      return await this.repository().listFiles(budId, at);
    } catch (error) {
      // `at` is not this Bud's head (or not its commit at all): the head has moved.
      if (error instanceof BudContentError && error.code === "unknown_revision") {
        throw new BudContentError("stale_parent", "The Bud's content has changed", await this.repository().head(budId));
      }
      throw error;
    }
  }

  /**
   * Skills touched by a change must be whole afterwards: a `SKILL.md` with a
   * name matching its directory and a description. The Bud's own catalog must
   * also still fit in the prompt.
   */
  private async validateSkills(budId: BudId, parent: Revision | null, existingPaths: string[], changes: Change[]): Promise<void> {
    const touched = new Set(changes.map(change => skillOf(change.path)).filter(name => name !== null));
    if (!touched.size) return;
    const paths = new Set(existingPaths);
    for (const change of changes) {
      if (change.content === null) paths.delete(change.path); else paths.add(change.path);
    }
    const written = new Map<string, SkillSummary>();
    for (const name of touched) {
      const remaining = [...paths].some(path => skillOf(path) === name);
      if (!remaining) continue;
      if (!paths.has(`skills/${name}/${SKILL_FILE}`)) {
        throw new BudChangeError("invalid_skill", `skills/${name}/ needs a ${SKILL_FILE}.`);
      }
      const change = changes.find(candidate => candidate.path === `skills/${name}/${SKILL_FILE}`);
      if (!change || change.content === null) continue;
      try {
        const { description } = parseSkill(change.content, name);
        written.set(name, { name, description });
      } catch (error) {
        if (!(error instanceof SkillFormatError)) throw error;
        throw new BudChangeError("invalid_skill", `skills/${name}/${SKILL_FILE}: ${error.message}`);
      }
    }
    // Skills this change leaves alone keep the description they have now.
    const before = await loadBudSkills(this.repository(), budId, parent);
    for (const { name, problem } of before.invalid) {
      if (touched.has(name) && !written.has(name) && paths.has(`skills/${name}/${SKILL_FILE}`)) {
        throw new BudChangeError("invalid_skill", `skills/${name}/${SKILL_FILE}: ${problem}`);
      }
    }
    const after = [...before.skills.filter(skill => !touched.has(skill.name)), ...written.values(),
      ...before.skills.filter(skill => touched.has(skill.name) && !written.has(skill.name) && paths.has(`skills/${skill.name}/${SKILL_FILE}`))];
    const bytes = catalogBytes(after);
    if (bytes > CATALOG_MAX_BYTES) {
      throw new BudChangeError("catalog_too_large",
        `The skill names and descriptions would take ${bytes} bytes in every conversation; the limit is ${CATALOG_MAX_BYTES}. Shorten descriptions or remove a skill.`);
    }
  }

  /**
   * The approval check. Every change passes; a Bud edits its own content with
   * no per-change approval. A future per-user setting that holds executable
   * content for approval is decided here and nowhere else.
   */
  private approve(_input: Who): void {}

  private async accepted(budId: BudId, commit: Revision, parent: Revision | null): Promise<AcceptedBudChange> {
    // Read from the commit itself: the head may already have moved on.
    const { info } = await this.repository().diff(budId, commit);
    return { commit, parent, changedPaths: info.changedPaths };
  }
}

let shared: BudContentChanges | null = null;
export function getBudContentChanges(): BudContentChanges {
  shared ??= new BudContentChanges();
  return shared;
}
