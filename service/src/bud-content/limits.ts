import { BUD_MD_PATH } from "./prompt-text.js";
import { assertContentPath, type Change, type FileEntry } from "./repository.js";
import { SKILL_NAME, SKILL_NAME_MAX_LENGTH } from "./skill.js";

/** Starting points, to be adjusted from real use (design, section 4). */
export const BUD_MD_MAX_BYTES = 24 * 1024;
export const FILE_MAX_BYTES = 256 * 1024;
export const MAX_FILES = 500;
export const MAX_SKILLS = 50;

export type BudChangeErrorCode =
  | "bud_not_found"
  | "invalid_path"
  | "file_too_large"
  | "not_text"
  | "too_many_files"
  | "too_many_skills"
  /** A skill with no SKILL.md, or a SKILL.md whose frontmatter is wrong. */
  | "invalid_skill"
  | "catalog_too_large";

/** A change that was refused, with a reason a person or a model can act on. */
export class BudChangeError extends Error {
  constructor(readonly code: BudChangeErrorCode, message: string) {
    super(message);
    this.name = "BudChangeError";
  }
}

/** The skill a path belongs to, or null for a path outside `skills/`. */
export function skillOf(path: string): string | null {
  const [top, name, ...rest] = path.split("/");
  return top === "skills" && name && rest.length ? name : null;
}

/**
 * What a Bud's repository may contain. A change that breaks a rule is refused
 * whole, with the reason; nothing is trimmed to fit.
 *
 * `existing` is the content the change applies to.
 */
export function validateBudChange(existing: readonly FileEntry[], changes: readonly Change[]): void {
  const paths = new Set(existing.map(file => file.path));
  for (const change of changes) {
    assertContentPath(change.path);
    const skill = skillOf(change.path);
    if (change.path !== BUD_MD_PATH && skill === null) {
      throw new BudChangeError("invalid_path", `${change.path}: only ${BUD_MD_PATH} and files under skills/<name>/ are allowed.`);
    }
    if (change.content === null) { paths.delete(change.path); continue; }
    if (skill !== null && (skill.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME.test(skill))) {
      throw new BudChangeError("invalid_path",
        `${change.path}: a skill name is at most ${SKILL_NAME_MAX_LENGTH} lowercase letters, digits and single hyphens.`);
    }
    if (change.mode === "100755" && skill === null) {
      throw new BudChangeError("invalid_path", `${change.path} cannot be executable.`);
    }
    if (change.content.includes("\0")) throw new BudChangeError("not_text", `${change.path} is not text.`);
    const bytes = Buffer.byteLength(change.content, "utf8");
    const limit = change.path === BUD_MD_PATH ? BUD_MD_MAX_BYTES : FILE_MAX_BYTES;
    if (bytes > limit) {
      throw new BudChangeError("file_too_large", `${change.path} would be ${bytes} bytes; the limit is ${limit}.`);
    }
    paths.add(change.path);
  }
  if (paths.size > MAX_FILES) throw new BudChangeError("too_many_files", `The Bud would have ${paths.size} files; the limit is ${MAX_FILES}.`);
  const skills = new Set([...paths].map(skillOf).filter(skill => skill !== null));
  if (skills.size > MAX_SKILLS) throw new BudChangeError("too_many_skills", `The Bud would have ${skills.size} skills; the limit is ${MAX_SKILLS}.`);
}
