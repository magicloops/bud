/**
 * The patch format a Bud uses to edit its own content, in the style of Codex
 * `apply_patch`:
 *
 *     *** Begin Patch
 *     *** Add File: skills/deploy/SKILL.md
 *     +every line of the new file starts with a plus
 *     *** Update File: BUD.md
 *     @@ optional line to find first
 *      a context line (starts with a space)
 *     -a line to remove
 *     +a line to add
 *     *** Delete File: skills/old/SKILL.md
 *     *** End Patch
 *
 * Parsing and applying are pure: nothing here reads or writes storage.
 */
export type PatchHunk = {
  /** Text after `@@`: a line to find before matching, or null. */
  anchor: string | null;
  /** Context and removed lines, in order: what must be present. */
  before: string[];
  /** Context and added lines, in order: what replaces it. */
  after: string[];
};

export type PatchOperation =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo: string | null; hunks: PatchHunk[] };

export class PatchError extends Error {
  /** `path` is the file the problem is in, when it is in one. */
  constructor(readonly code: "invalid_patch" | "patch_does_not_apply", message: string, readonly path: string | null = null) {
    super(message);
    this.name = "PatchError";
  }
}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const FILE = /^\*\*\* (Add|Delete|Update) File: (.+)$/;
const MOVE = /^\*\*\* Move to: (.+)$/;
const END_OF_FILE = "*** End of File";

export const PATCH_FORMAT_HELP = "A patch starts with '*** Begin Patch' and ends with '*** End Patch'. Between them: "
  + "'*** Add File: <path>' followed by the file's lines, each starting with '+'; '*** Delete File: <path>'; or '*** Update File: <path>' "
  + "followed by hunks. A hunk may start with '@@' and lists lines starting with ' ' (unchanged), '-' (removed) or '+' (added).";

export function parsePatch(text: string): PatchOperation[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length && lines.at(-1)!.trim() === "") lines.pop();
  while (lines.length && lines[0]!.trim() === "") lines.shift();
  if (lines[0]?.trim() !== BEGIN || lines.at(-1)?.trim() !== END) throw new PatchError("invalid_patch", PATCH_FORMAT_HELP);
  const body = lines.slice(1, -1);
  const operations: PatchOperation[] = [];
  const seen = new Set<string>();
  let index = 0;
  while (index < body.length) {
    const header = FILE.exec(body[index]!);
    if (!header) {
      if (body[index]!.trim() === "") { index += 1; continue; }
      throw new PatchError("invalid_patch", `Expected a '*** Add File:', '*** Update File:' or '*** Delete File:' line, got: ${body[index]}`);
    }
    const [, action, rawPath] = header;
    const path = rawPath!.trim();
    if (seen.has(path)) throw new PatchError("invalid_patch", `${path} appears more than once in the patch`, path);
    seen.add(path);
    index += 1;
    const section: string[] = [];
    while (index < body.length && !FILE.test(body[index]!)) section.push(body[index++]!);

    if (action === "Delete") {
      if (section.some(line => line.trim() !== "")) throw new PatchError("invalid_patch", `'*** Delete File: ${path}' takes no lines`, path);
      operations.push({ kind: "delete", path });
    } else if (action === "Add") {
      while (section.length && section.at(-1) === "") section.pop();
      const bad = section.find(line => !line.startsWith("+"));
      if (bad !== undefined) throw new PatchError("invalid_patch", `Every line of a new file must start with '+'. In ${path}: ${bad}`, path);
      operations.push({ kind: "add", path, content: section.length ? `${section.map(line => line.slice(1)).join("\n")}\n` : "" });
    } else {
      let moveTo: string | null = null;
      const move = section.length ? MOVE.exec(section[0]!) : null;
      if (move) { moveTo = move[1]!.trim(); section.shift(); }
      const hunks: PatchHunk[] = [];
      let hunk: PatchHunk | null = null;
      for (const line of section) {
        if (line.startsWith("@@")) {
          hunk = { anchor: line.slice(2).trim() || null, before: [], after: [] };
          hunks.push(hunk);
          continue;
        }
        if (line === END_OF_FILE) continue;
        // A blank line inside a hunk is an unchanged empty line whose leading space was lost.
        const [marker, rest] = line === "" ? [" ", ""] : [line[0]!, line.slice(1)];
        if (marker !== " " && marker !== "-" && marker !== "+") {
          throw new PatchError("invalid_patch", `In ${path}, each hunk line must start with ' ', '-' or '+': ${line}`, path);
        }
        if (!hunk) { hunk = { anchor: null, before: [], after: [] }; hunks.push(hunk); }
        if (marker !== "+") hunk.before.push(rest);
        if (marker !== "-") hunk.after.push(rest);
      }
      // Trailing blank lines after the last hunk are separators, not content.
      const last = hunks.at(-1);
      while (last && last.before.at(-1) === "" && last.after.at(-1) === "" && section.at(-1) === "") {
        last.before.pop(); last.after.pop(); section.pop();
      }
      const real = hunks.filter(candidate => candidate.before.length || candidate.after.length);
      if (!real.length && !moveTo) throw new PatchError("invalid_patch", `'*** Update File: ${path}' has no changes`, path);
      operations.push({ kind: "update", path, moveTo, hunks: real });
    }
  }
  if (!operations.length) throw new PatchError("invalid_patch", "The patch changes no file.");
  return operations;
}

/** Where `needle` starts in `lines` at or after `from`, or -1. Tries an exact match, then one ignoring trailing spaces. */
function find(lines: string[], needle: string[], from: number): number {
  for (const same of [(a: string, b: string) => a === b, (a: string, b: string) => a.trimEnd() === b.trimEnd()]) {
    for (let start = from; start + needle.length <= lines.length; start += 1) {
      if (needle.every((line, offset) => same(lines[start + offset]!, line))) return start;
    }
  }
  return -1;
}

/** Apply an update's hunks to a file's text. Hunks apply in order, each after the one before. */
export function applyHunks(path: string, original: string, hunks: PatchHunk[]): string {
  const endsWithNewline = original.endsWith("\n") || original === "";
  const lines = original === "" ? [] : original.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  let cursor = 0;
  for (const hunk of hunks) {
    if (hunk.anchor) {
      const at = find(lines, [hunk.anchor], cursor);
      if (at < 0) throw new PatchError("patch_does_not_apply", `In ${path}, the line after '@@' was not found: ${hunk.anchor}`, path);
      cursor = at;
    }
    // A hunk with nothing to match adds at the anchor, or at the end of the file.
    const at = hunk.before.length ? find(lines, hunk.before, cursor) : hunk.anchor ? cursor + 1 : lines.length;
    if (at < 0) {
      throw new PatchError("patch_does_not_apply",
        `In ${path}, these lines were not found${cursor ? " after the previous change" : ""}:\n${hunk.before.join("\n")}`, path);
    }
    lines.splice(at, hunk.before.length, ...hunk.after);
    cursor = at + hunk.after.length;
  }
  return lines.length ? `${lines.join("\n")}${endsWithNewline ? "\n" : ""}` : "";
}

export type PatchFileChange = { path: string; content: string | null };

/**
 * Turn a parsed patch into file changes, given how to read a file's current
 * text (null when it does not exist). Every problem names the file it is in.
 */
export async function applyPatch(operations: PatchOperation[], read: (path: string) => Promise<string | null>): Promise<PatchFileChange[]> {
  const changes = new Map<string, string | null>();
  const set = (path: string, content: string | null) => {
    if (changes.has(path)) throw new PatchError("invalid_patch", `${path} is changed more than once in the patch`, path);
    changes.set(path, content);
  };
  for (const operation of operations) {
    const current = await read(operation.path);
    if (operation.kind === "add") {
      if (current !== null) throw new PatchError("patch_does_not_apply", `${operation.path} already exists. Use '*** Update File:' to change it.`, operation.path);
      set(operation.path, operation.content);
    } else if (operation.kind === "delete") {
      if (current === null) throw new PatchError("patch_does_not_apply", `${operation.path} does not exist.`, operation.path);
      set(operation.path, null);
    } else {
      if (current === null) throw new PatchError("patch_does_not_apply", `${operation.path} does not exist. Use '*** Add File:' to create it.`, operation.path);
      const next = applyHunks(operation.path, current, operation.hunks);
      if (operation.moveTo && operation.moveTo !== operation.path) {
        if ((await read(operation.moveTo)) !== null) throw new PatchError("patch_does_not_apply", `${operation.moveTo} already exists.`, operation.moveTo);
        set(operation.path, null);
        set(operation.moveTo, next);
      } else {
        set(operation.path, next);
      }
    }
  }
  return [...changes].map(([path, content]) => ({ path, content }));
}
