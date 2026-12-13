import type { CanonicalTool } from "../llm/index.js";

/**
 * Tools a Bud uses on its own content: its BUD.md and its skills, kept in a
 * repository the service manages (design/bud-content-and-skills.md). They need
 * no machine.
 *
 * Optional parameters accept null: a provider with strict schemas makes every
 * property required, so "not set" has to be a permitted value.
 */
export const BUD_READ_TOOL = "bud_read";
export const BUD_APPLY_PATCH_TOOL = "bud_apply_patch";
export const SKILL_LOAD_TOOL = "skill_load";
export const BUD_TOOL_NAMES = [BUD_READ_TOOL, BUD_APPLY_PATCH_TOOL, SKILL_LOAD_TOOL] as const;
export type BudToolName = (typeof BUD_TOOL_NAMES)[number];
export const isBudToolName = (name: string): name is BudToolName =>
  (BUD_TOOL_NAMES as readonly string[]).includes(name);

const optionalString = (description: string, extra: { maxLength?: number } = {}) =>
  ({ type: ["string", "null"] as Array<"string" | "null">, description, ...extra });

export const BUD_READ_CANONICAL_TOOL: CanonicalTool = {
  name: BUD_READ_TOOL,
  description: "Read this Bud's own files: BUD.md (its standing instructions) and the files of its skills under skills/<name>/. "
    + "With no path it lists the files. With a path it returns that file as it is now. "
    + "The BUD.md shown at the top of this conversation may be older than the current one, so read before you edit.",
  parameters: {
    type: "object", additionalProperties: false,
    properties: {
      path: optionalString("The file to read, such as BUD.md or skills/deploy/SKILL.md. Omit to list the files.", { maxLength: 200 }),
      commit: optionalString("An earlier commit id to read at. Omit for the current content.", { maxLength: 64 }),
    },
    required: [],
  },
};

export const BUD_APPLY_PATCH_CANONICAL_TOOL: CanonicalTool = {
  name: BUD_APPLY_PATCH_TOOL,
  description: "Change this Bud's own files with a patch: BUD.md and files under skills/<name>/. The change is saved as a commit the user can see and undo. "
    + "New threads on this Bud use the new content at once; threads already running, including this one, keep what they started with until they compact. "
    + "Patch format: '*** Begin Patch', then one or more of '*** Add File: <path>' (every following line starts with '+'), "
    + "'*** Update File: <path>' (hunks of lines starting with ' ' for unchanged, '-' for removed, '+' for added; a hunk may start with '@@'), "
    + "'*** Delete File: <path>', then '*** End Patch'. If the patch does not apply, the result includes the current text of the files so you can try again.",
  parameters: {
    type: "object", additionalProperties: false,
    properties: {
      patch: { type: "string", minLength: 1, maxLength: 400_000, description: "The patch." },
      summary: { type: "string", minLength: 1, maxLength: 200, description: "One line saying what changed and why, shown to the user in the Bud's history." },
    },
    required: ["patch", "summary"],
  },
};

export const SKILL_LOAD_CANONICAL_TOOL: CanonicalTool = {
  name: SKILL_LOAD_TOOL,
  description: "Load a skill's instructions by name. The skills you have are listed under \"# Skills\" with a one-line description each; "
    + "that list does not contain their instructions. Call this before doing work a skill covers, then follow what it returns. "
    + "It returns the skill as it is now, so a skill you just wrote can be loaded even though it is not in the list yet. For scripts, use the returned commit-specific root only when ready is true.",
  parameters: {
    type: "object", additionalProperties: false,
    properties: { terminal: optionalString("Handle of the terminal that will run scripts. Omit for the default."), name: { type: "string", minLength: 1, maxLength: 64, description: "The skill's name, as listed." } },
    required: ["name"],
  },
};
