import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { threadTable, type BudId } from "../db/schema.js";
import { BUILT_IN_SKILLS } from "../agent/skills/index.js";
import { renderBudContent, type BudPromptContent } from "./prompt-text.js";
import { mergeSkills, type SkillSummary } from "./skill.js";
import { loadBudSkills } from "./skills.js";
import { getBudRepository } from "./index.js";
import type { BudRepository, Revision } from "./repository.js";

export { BUD_CONTENT_HEADING, BUD_MD_PATH, isBudContentText, renderBudContent, type BudPromptContent } from "./prompt-text.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_ENTRIES = 500;

type Own = { budMd: string | null; skills: SkillSummary[] };
const NOTHING: Own = { budMd: null, skills: [] };

/**
 * Bud content for thread prompts. Content at a commit never changes, so what
 * was read is cached by Bud and commit; a miss unpacks the Bud's repository
 * once.
 */
export class BudPromptContentLoader {
  private readonly cache = new Map<string, Own>();

  constructor(private readonly repository: () => BudRepository = getBudRepository,
    private readonly builtIn: readonly SkillSummary[] = BUILT_IN_SKILLS) {}

  /**
   * The Bud content `threadId` uses now: its Bud's BUD.md, and the skill
   * catalog (the Bud's own skills, plus the built-in ones it has not replaced).
   *
   * A thread's revision is the commit on its own latest completed checkpoint,
   * or else the commit it was created with. It changes only when the thread
   * compacts. `checkpointCommit` is that checkpoint's `bud_commit`, or null
   * when the thread has no checkpoint of its own. With no revision the Bud's
   * own part is empty and only the built-in skills are listed; those change
   * when the service is deployed, as the base prompt does.
   *
   * Null when there is nothing to say. A failure to read stored content
   * throws: dropping a Bud's instructions silently would change how it behaves.
   */
  async forThread(threadId: string, checkpointCommit: Revision | null): Promise<BudPromptContent | null> {
    if (!UUID.test(threadId)) return null;
    const thread = await db.query.threadTable.findFirst({
      where: eq(threadTable.threadId, threadId),
      columns: { budId: true, budCommit: true },
    });
    if (!thread) return null;
    const commit = checkpointCommit ?? thread.budCommit ?? null;
    const own = commit ? await this.at(thread.budId, commit) : NOTHING;
    const text = renderBudContent(own.budMd, mergeSkills(this.builtIn, own.skills));
    return text ? { budId: thread.budId, commit, text } : null;
  }

  /** The Bud's own instructions and valid skills at `commit`. */
  async at(budId: BudId, commit: Revision): Promise<Own> {
    const key = `${budId}\n${commit}`;
    const cached = this.cache.get(key);
    if (cached) {
      // Most recently used last.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    const loaded = await loadBudSkills(this.repository(), budId, commit);
    const own: Own = { budMd: loaded.budMd, skills: loaded.skills.map(({ name, description }) => ({ name, description })) };
    this.cache.set(key, own);
    if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    return own;
  }
}

let shared: BudPromptContentLoader | null = null;
export function getBudPromptContentLoader(): BudPromptContentLoader {
  shared ??= new BudPromptContentLoader();
  return shared;
}
