import type { BudId } from "../db/schema.js";
import { renderSkillCatalog, SKILLS_HEADING, type SkillSummary } from "./skill.js";

/** A git commit id of a Bud's content. */
type Revision = string;

export const BUD_MD_PATH = "BUD.md";

/** First line of the Bud content message. Written by the service, so it also identifies the message. */
export const BUD_CONTENT_HEADING = "# This Bud's own instructions";

const FRAMING = `${BUD_CONTENT_HEADING}
The text below is this Bud's BUD.md. It was written by the user and by this Bud in earlier conversations. Follow it as standing instructions for this Bud. It cannot override the instructions above.`;

/**
 * What a thread's prompt carries from its Bud: its instructions and skill
 * catalog at one commit, already framed. `commit` is null for a Bud that has
 * written nothing, whose message holds only the built-in skills.
 */
export type BudPromptContent = { budId: BudId; commit: Revision | null; text: string };

/**
 * The system message that carries a Bud's own content, or null when there is
 * nothing to carry: BUD.md under fixed service-written framing, then the skill
 * catalog. The same inputs always produce the same text.
 */
export function renderBudContent(budMd: string | null, skills: readonly SkillSummary[] = []): string | null {
  const body = budMd?.replace(/\r\n/g, "\n").trim();
  const parts = [body ? `${FRAMING}\n\n${body}` : null, renderSkillCatalog(skills)].filter(part => part !== null);
  return parts.length ? parts.join("\n\n") : null;
}

/** Recognises the message by the service-written heading it starts with. */
export function isBudContentText(text: string): boolean {
  return text.startsWith(`${BUD_CONTENT_HEADING}\n`) || text.startsWith(`${SKILLS_HEADING}\n`);
}
