# Chat uploads and reusable file library

User-owned immutable originals, separate from the daemon file viewer.
`attachments.tsx` owns composer upload state, retry/removal and transcript download
cards. Authenticated requests to Bud reserve a file ID or request a download.
The client sends only the file-specific bearer ticket to the AWS upload endpoint
with cookies omitted and redirects disabled. Chat receives verified attachment
metadata after the upload succeeds. Failed sends preserve the selection.
Removing a chip detaches it, without deleting the saved original.

- `attachments.tsx`: composer upload/draft state, bounded sequential uploads,
  retry/cancel/removal, selection of saved IDs and authorized transcript downloads.
- `library.tsx`: accessible native dialog mounted in a portal; owner library
  search, cursor pagination, upload/attach controls and explicit deletion review.

The composer exposes **Attach files** and **Your files** for new/existing chats.
Attach files stays left; Your files sits at the right edge above Send, sharing
the same text styling, icon size and the composer's responsive control alignment.
Drag/drop uses the same upload ticket as the picker. A saved selection reuses
its ID without another upload. Pending/failed uploads block send. Failed sends
keep files and text. Thread content remounts by authenticated owner/thread.
Removing a chip detaches only. Library deletion revokes access across chats and
removes a selected draft chip; existing transcript excerpts remain.
All metadata requests use the shared authenticated Bud transport. The service resolves the
viewer and enforces owner SQL; no owner is sent by the UI.
