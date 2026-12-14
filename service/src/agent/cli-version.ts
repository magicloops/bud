export const CLI_VERSION = 6;
export const operations = ["web_view.open", "web_view.list", "web_view.close", "web_view.disable", "browser.exec", "browser.handoff",
  "contacts.search", "contacts.get", "contacts.history"] as const;

export function supportsTerminalCli(value: unknown): boolean {
  const cli = value as { version?: unknown; operations?: unknown } | null;
  const advertised = cli?.operations;
  return cli?.version === CLI_VERSION && Array.isArray(advertised) && ["context", "receipt", ...operations].every(op => advertised.includes(op));
}
