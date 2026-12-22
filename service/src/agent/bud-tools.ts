import type { CanonicalTool } from "../llm/index.js";

// This is the only live model tool for Bud content. File access goes through the CLI.
export const SKILL_LOAD_TOOL = "skill_load";
export type BudToolName = typeof SKILL_LOAD_TOOL;
export const isBudToolName = (name: string): name is BudToolName => name === SKILL_LOAD_TOOL;

export const SKILL_LOAD_CANONICAL_TOOL: CanonicalTool = {
  name: SKILL_LOAD_TOOL,
  description: "Load a skill's instructions by name. The skills you have are listed under \"# Skills\" with a one-line description each; "
    + "that list does not contain their instructions. Call this before doing work a skill covers, then follow what it returns. "
    + "It returns the skill as it is now, so a skill you just wrote can be loaded even though it is not in the list yet. For scripts, use the returned commit-specific root only when ready is true.",
  parameters: {
    type: "object", additionalProperties: false,
    properties: { terminal: { type: ["string", "null"], description: "Handle of the terminal that will run scripts. Omit for the default." }, name: { type: "string", minLength: 1, maxLength: 64, description: "Skill name, including a newly published skill." } },
    required: ["name"],
  },
};
