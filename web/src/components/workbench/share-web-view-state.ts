/**
 * Where a share link takes a guest, from the page the owner has open: its path,
 * without the query or fragment. Those can carry a token or an invitation code,
 * and the owner approves only what the dialog shows. The service does the same.
 */
export function landingPathOf(path: string | null | undefined): string {
  const value = (path ?? '').trim()
  if (!value.startsWith('/') || value.startsWith('//')) return '/'
  const cut = value.search(/[?#]/)
  return (cut === -1 ? value : value.slice(0, cut)) || '/'
}

/** Whether the page the owner has open has more than a path: the part a link leaves out. */
export function hasQueryOrFragment(path: string | null | undefined): boolean {
  return /[?#]/.test(path ?? '')
}

/**
 * The keys the owner's tick covers: those shown when it was ticked, for this
 * site, and only while the app holds exactly those. Empty when it covers nothing.
 */
export function acknowledgedKeyIds(
  ack: { siteId: string; keyIds: string[] } | null,
  siteId: string,
  currentKeyIds: string[],
): string[] | null {
  if (!ack || ack.siteId !== siteId) return null
  if (ack.keyIds.length !== currentKeyIds.length || !currentKeyIds.every((id) => ack.keyIds.includes(id))) return null
  return ack.keyIds
}
