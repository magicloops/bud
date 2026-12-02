/**
 * Who made a change to a Bud's content. Written into the commit message as
 * trailers and read back for the changelog. No name or email of a person goes
 * into a commit: the history may later be pushed to an outside git host.
 */
export type Attribution =
  | { actor: "agent"; threadId: string; invocationId: string; callId?: string | null }
  | { actor: "user"; userId: string };

export type ParsedAttribution =
  | Attribution
  /** A commit whose trailers are missing or unreadable. */
  | { actor: "unknown" };

const IDENTITY = {
  agent: { name: "Bud", email: "bud@bud.invalid" },
  user: { name: "User", email: "user@bud.invalid" },
  service: { name: "Bud service", email: "service@bud.invalid" },
} as const;

export const authorFor = (attribution: Attribution): { name: string; email: string } => IDENTITY[attribution.actor];
export const COMMITTER = IDENTITY.service;

export const SUMMARY_MAX_LENGTH = 200;

/** One line, bounded, never empty: a commit summary cannot carry trailers of its own. */
export function normalizeSummary(summary: string, fallback: string): string {
  const line = summary.replace(/\s+/g, " ").trim().slice(0, SUMMARY_MAX_LENGTH).trim();
  return line || fallback;
}

/** Trailer values are ids; anything that could start a new line is dropped. */
const value = (text: string) => text.replace(/[\r\n]+/g, " ").trim();

export function formatCommitMessage(summary: string, attribution: Attribution, restores?: string | null): string {
  const trailers = attribution.actor === "agent"
    ? [
        "Bud-Actor: agent",
        `Bud-Thread: ${value(attribution.threadId)}`,
        `Bud-Invocation: ${value(attribution.invocationId)}`,
        ...(attribution.callId ? [`Bud-Call: ${value(attribution.callId)}`] : []),
      ]
    : ["Bud-Actor: user", `Bud-User: ${value(attribution.userId)}`];
  if (restores) trailers.push(`Bud-Restores: ${value(restores)}`);
  return `${normalizeSummary(summary, "Update Bud content")}\n\n${trailers.join("\n")}\n`;
}

export function parseCommitMessage(message: string): { summary: string; attribution: ParsedAttribution; restores: string | null } {
  const [summary = "", ...rest] = message.split("\n");
  // Trailers are the last paragraph. Only that block is read, so text in the
  // summary cannot pose as attribution.
  const paragraphs = rest.join("\n").trim().split(/\n\s*\n/);
  const trailers = new Map<string, string>();
  for (const line of (paragraphs.at(-1) ?? "").split("\n")) {
    const match = /^(Bud-[A-Za-z]+):\s*(.+)$/.exec(line.trim());
    if (match) trailers.set(match[1]!, match[2]!.trim());
  }
  const actor = trailers.get("Bud-Actor");
  const threadId = trailers.get("Bud-Thread");
  const invocationId = trailers.get("Bud-Invocation");
  const userId = trailers.get("Bud-User");
  const attribution: ParsedAttribution = actor === "agent" && threadId && invocationId
    ? { actor: "agent", threadId, invocationId, callId: trailers.get("Bud-Call") ?? null }
    : actor === "user" && userId ? { actor: "user", userId } : { actor: "unknown" };
  return { summary: summary.trim(), attribution, restores: trailers.get("Bud-Restores") ?? null };
}
