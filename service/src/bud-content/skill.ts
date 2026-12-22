import { parse as parseYaml } from "yaml";

/**
 * A skill is a directory with a `SKILL.md`: a frontmatter block, then the
 * instructions (the Agent Skills format, unchanged). Only `name` and
 * `description` are required and acted on. Pure: no storage here.
 */
export const SKILL_FILE = "SKILL.md";
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
/** The most a Bud's own skills may add to the prompt, as rendered into the catalog. */
export const CATALOG_MAX_BYTES = 8 * 1024;

export type SkillSummary = { name: string; description: string };
export type ParsedSkill = SkillSummary & { /** The instructions: everything after the frontmatter. */ body: string; requires?: string[]; cli?: string[]; compatibility?: string };

/** Why a `SKILL.md` is not a valid skill, in words a person or a model can act on. */
export class SkillFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillFormatError";
  }
}

const FRONTMATTER = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;

/** Parse and check a `SKILL.md` that lives in the directory `directory`. */
export function parseSkill(text: string, directory: string): ParsedSkill {
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, "\n");
  const match = FRONTMATTER.exec(normalized);
  if (!match) {
    throw new SkillFormatError(`${SKILL_FILE} must start with a frontmatter block: a line of ---, then name: and description:, then a line of ---.`);
  }
  let data: unknown;
  try {
    data = parseYaml(match[1]!);
  } catch (error) {
    throw new SkillFormatError(`The frontmatter is not valid YAML: ${(error as Error).message.split("\n")[0]}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SkillFormatError("The frontmatter must have name: and description:.");
  const { name, description } = data as Record<string, unknown>;
  if (typeof name !== "string" || !name) throw new SkillFormatError("The frontmatter needs a name.");
  if (name !== directory) throw new SkillFormatError(`The frontmatter name is "${name}" but the skill's directory is "${directory}". They must match.`);
  if (name.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME.test(name)) {
    throw new SkillFormatError(`A skill name is at most ${SKILL_NAME_MAX_LENGTH} lowercase letters, digits and single hyphens.`);
  }
  if (typeof description !== "string" || !description.trim()) throw new SkillFormatError("The frontmatter needs a description saying what the skill does and when to use it.");
  // One line in the catalog, whatever the YAML style it was written in.
  const line = description.replace(/\s+/g, " ").trim();
  if (line.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    throw new SkillFormatError(`The description is ${line.length} characters; the limit is ${SKILL_DESCRIPTION_MAX_LENGTH}.`);
  }
  const { metadata, compatibility } = data as { metadata?: Record<string, unknown>; compatibility?: unknown };
  function commands(field: string): string[] {
    const value = metadata?.[field];
    if (value === undefined) return [];
    if (typeof value !== "string") throw new SkillFormatError("metadata." + field + " must be a space-separated string.");
    const words = [...new Set(value.trim().split(/\s+/).filter(Boolean))];
    if (words.length > 32 || words.some(word => !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}$/.test(word))) {
      throw new SkillFormatError("metadata." + field + " needs up to 32 simple command names.");
    }
    return words;
  }
  const requires = commands("requires"), cli = commands("bud-cli");
  return { name, description: line, body: normalized.slice(match[0].length).trim(),
    ...(requires.length ? { requires } : {}), ...(cli.length ? { cli } : {}),
    ...(typeof compatibility === "string" ? { compatibility } : {}) };
}

export const SKILLS_HEADING = "# Skills";
const CATALOG_INTRO = "Instructions for particular kinds of work. Only the names and descriptions are here. Before doing work a skill covers, load it with skill_load and follow it.";

/** The catalog as it appears in the prompt, sorted by name; null when there are no skills. */
export function renderSkillCatalog(skills: readonly SkillSummary[]): string | null {
  if (!skills.length) return null;
  const sorted = [...skills].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return `${SKILLS_HEADING}\n${CATALOG_INTRO}\n${sorted.map(skill => `- ${skill.name}: ${skill.description}`).join("\n")}`;
}

/** Bytes the given skills' catalog lines take in the prompt. */
export function catalogBytes(skills: readonly SkillSummary[]): number {
  return skills.reduce((total, skill) => total + Buffer.byteLength(`- ${skill.name}: ${skill.description}\n`, "utf8"), 0);
}

/** A Bud's own skill replaces a built-in one of the same name. */
export function mergeSkills<T extends SkillSummary>(builtIn: readonly T[], own: readonly T[]): T[] {
  const names = new Set(own.map(skill => skill.name));
  return [...builtIn.filter(skill => !names.has(skill.name)), ...own];
}
