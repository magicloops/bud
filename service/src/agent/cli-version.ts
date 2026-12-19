export const CLI_VERSION = 9;
export const operations = ["web_view.open", "web_view.list", "web_view.close", "web_view.disable", "browser.exec", "browser.handoff", "source.request", "app.request",
  "contacts.search", "contacts.get", "contacts.history",
  "location.timeline", "location.recent", "location.visits", "location.context", "places.list", "places.nearby", "places.details", "places.save",
  "health.workouts", "health.sleep"] as const;

export function supportsTerminalCli(value: unknown): boolean {
  const cli = value as { version?: unknown; operations?: unknown } | null;
  const advertised = cli?.operations;
  return cli?.version === CLI_VERSION && Array.isArray(advertised) && ["context", "receipt", ...operations].every(op => advertised.includes(op));
}
