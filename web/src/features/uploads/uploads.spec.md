# uploads

User-owned immutable originals, separate from the daemon file viewer.
`attachments.tsx` owns composer upload state, retry/removal and transcript download
cards. Authenticated requests to Bud reserve a file ID or request a download.
The client sends only the file-specific bearer ticket to the AWS upload endpoint
with cookies omitted and redirects disabled. Chat receives verified attachment
metadata after the upload succeeds. Failed sends preserve the selection.
Removing a chip detaches it, without deleting the saved original.

The reusable library UI is the second stacked PR; originals are durable already.
