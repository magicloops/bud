export const CLI_VERSION = 13;
export const operations = ["web_view.open", "web_view.list", "web_view.close", "web_view.disable", "browser.exec", "browser.handoff", "source.request", "app.request",
  "contacts.search", "contacts.get", "contacts.history",
  "location.timeline", "location.recent", "location.visits", "location.context", "places.list", "places.nearby", "places.details", "places.save",
  "health.workouts", "health.sleep",
  "web.search", "web.read", "google.accounts", "google.calendars", "google.events", "google.event", "google.threads", "google.thread", "google.message", "google.drafts", "google.draft", "google.labels", "google.file", "google.create-draft", "google.star", "google.resume",
  "automation.list", "automation.get", "automation.history", "automation.create-draft", "automation.update-draft", "automation.pause", "automation.request-activation", "automation.request-existing-contacts",
  "thread.list-buds", "thread.start", "thread.send", "thread.wait", "thread.stop", "content.read", "content.publish"] as const;

export function supportsTerminalCli(value: unknown): boolean {
  const cli = value as { version?: unknown; operations?: unknown } | null;
  const advertised = cli?.operations;
  return cli?.version === CLI_VERSION && Array.isArray(advertised) && ["context", "receipt", ...operations].every(op => advertised.includes(op));
}
