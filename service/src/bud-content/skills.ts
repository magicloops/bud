import type { BudId } from "../db/schema.js";
import { BUD_MD_PATH } from "./prompt-text.js";
import type { BudRepository, Revision } from "./repository.js";
import { parseSkill, SKILL_FILE, SkillFormatError, type ParsedSkill } from "./skill.js";

export type BudSkills = {
  /** The Bud's BUD.md, or null when it has none. */
  budMd: string | null;
  /** The Bud's own skills that parse, sorted by name. */
  skills: ParsedSkill[];
  /** Skills whose SKILL.md is missing or does not parse, with the reason. They are left out of the catalog. */
  invalid: Array<{ name: string; problem: string }>;
};

const SKILL_MD = /^skills\/([^/]+)\/SKILL\.md$/;

/**
 * A Bud's instructions and own skills at `commit`, in one read. Null commit:
 * the Bud has written nothing.
 *
 * Changes are validated when they are accepted, so an invalid skill is rare
 * (a restore of an older version, or a rule that has tightened since). It is
 * reported here, never thrown: one bad skill must not take the rest away.
 */
export async function loadBudSkills(repository: BudRepository, budId: BudId, commit: Revision | null): Promise<BudSkills> {
  if (!commit) return { budMd: null, skills: [], invalid: [] };
  const files = await repository.readFiles(budId, path => path === BUD_MD_PATH || path.startsWith("skills/"), commit);
  const skills: ParsedSkill[] = [];
  const invalid: BudSkills["invalid"] = [];
  const directories = new Set([...files.keys()].flatMap(path => path.startsWith("skills/") ? [path.split("/")[1]!] : []));
  for (const name of [...directories].sort()) {
    const text = files.get(`skills/${name}/${SKILL_FILE}`);
    if (text === undefined) { invalid.push({ name, problem: `It has no ${SKILL_FILE}.` }); continue; }
    try {
      skills.push(parseSkill(text, name));
    } catch (error) {
      if (!(error instanceof SkillFormatError)) throw error;
      invalid.push({ name, problem: error.message });
    }
  }
  return { budMd: files.get(BUD_MD_PATH) ?? null, skills, invalid };
}

/** The skill a `SKILL.md` path belongs to, or null for any other path. */
export const skillOfSkillFile = (path: string): string | null => SKILL_MD.exec(path)?.[1] ?? null;
