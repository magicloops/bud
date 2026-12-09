import { readdirSync, readFileSync } from "node:fs";
import { parseSkill, SKILL_FILE, type ParsedSkill } from "../../bud-content/skill.js";

/**
 * Skills that ship with the service: every Bud has them, and no Bud can edit
 * them, because they are not in any Bud's repository. A Bud replaces one for
 * itself by writing a skill of the same name. Like the base prompt, they
 * change when the service is deployed.
 *
 * Each is a directory beside this file holding a `SKILL.md`. A built-in skill
 * that does not parse stops the service from starting.
 */
const ROOT = new URL("./", import.meta.url);

function load(): ParsedSkill[] {
  const skills: ParsedSkill[] = [];
  for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = new URL(`./${entry.name}/${SKILL_FILE}`, ROOT);
    try {
      skills.push(parseSkill(readFileSync(file, "utf8"), entry.name));
    } catch (error) {
      throw new Error(`Built-in skill ${entry.name} could not be loaded from ${file.pathname}`, { cause: error });
    }
  }
  return skills.sort((a, b) => a.name < b.name ? -1 : 1);
}

export const BUILT_IN_SKILLS: readonly ParsedSkill[] = load();
export const builtInSkill = (name: string): ParsedSkill | null => BUILT_IN_SKILLS.find(skill => skill.name === name) ?? null;
