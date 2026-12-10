# Connected apps

Owner-scoped Google Calendar, Gmail and Drive consent in Settings and chat,
plus optional verified iMessage linking in Settings.
One Bud viewer can connect multiple Google identities, independently of Bud
sign-in. The service resolves the viewer, authorizes the target connection and
originating thread, and retains OAuth credentials. Dependencies include React,
lucide-react, the shared Button and credential-aware transport.

- `google-services.ts` defines service labels, account labels and read/full
  access. Readiness requires the server's effective access for the selected
  connection and service. A reconnect-required account must renew consent.
- `google-consent.ts` posts the exact selection, optional target connection ID
  and optional originating thread ID, and returns Google's authorization URL
  to the initiating view, which navigates only while its visit is active. Omitting the ID opens Google's account chooser.
  A 10-minute tab-local receipt binds the redirect to the owner, thread, transcript
  message, service, access and selected target. The first callback fixes its outcome.
  Conflicting callback parameters or a later return for another account cannot
  select an account. The callback notice reports a failed
  grant, missing permission or an existing account that needs targeted consent.
- `settings.tsx` lists enabled accounts and access levels under each service,
  offers full-access consent for a saved account or Add Google account, and
  targets upgrades and reconnects by ID. Each access row has an independent
  Revoke access action. Removing an account disconnects all its services.
  Unreadable credentials can be cleared even when Google setup is unavailable.
  Mutations serialize, fence earlier reads, reconcile the affected inventory
  after deletion, and abort on owner changes. Inventory refreshes on mount,
  on focus, and after Back restores a cached page. A cached restore hides prior
  accounts and fences pending requests until fresh inventory arrives.
- `google-connect-request.ts` parses consent only from structured Google tool
  evidence with an originating thread and explicit read/full access. An optional
  `connection_id` restricts the card to an existing account. Alternatively
  `add_account: true` requests the Google account chooser.
- `google-connect-card.tsx` requests the service and level needed for the
  current task. Targeted cards check only their named identity. Removed
  targets are unavailable. An explicit Add opens Google's chooser even when
  other accounts have access. If the chosen account is already saved but needs
  additional access, the card offers a targeted upgrade or reconnect for that email.
  Unbound cards with multiple identities let users choose an account or add
  another. A matching receipt allows the returned `google_connection_id` to
  preselect the account on the originating card. Inventory must still confirm
  the exact required grant before the card shows ready. Without a matching tab
  receipt, the user can choose an email manually. The user continues by messaging the chat with their
  chosen account. Restoring a cached chat with Back releases an abandoned receipt and
  reloads inventory before showing actions. Consent does not initiate a Google
  tool call.
- `google-connect-card.test.tsx` mounts the timeline, chat cards and Settings.
  It covers exact consent requests, new/existing identity selection, wrong or
  removed targets, duplicate clicks, owner/thread/account changes, recovery,
  revocation, confirmed deletion, callback inventory checks and browser Back.
- `imessage-settings.tsx` composes the optional Text Bud connection. The owner
  chooses an owned agent Bud and a phone number with country code; a connected
  computer is not required. An empty inventory asks the user to create a Bud.
  A single POST issues
  a temporary challenge to text to Bud. The browser holds that challenge only in
  memory and offers a Messages compose link and copy action. A server-confirmed
  connection links directly to the persistent ordinary thread. Deleting that chat
  preserves the verified phone connection; `thread_deleted` hides its link and
  explains that the next text starts a new chat. Reading Settings does not recreate
  the chat. Pending checks
  poll serially every three seconds until expiry or verification; focus also
  refreshes. Connected cards show the latest outbound delivery status, distinguish
  sending/sent from delivered/read, and retain warnings for any recent failed or
  uncertain delivery. Uncertain sends advise checking Messages before requesting
  a resend. Delivery refresh is manual or on focus, with no automatic retries or
  indefinite polling. Cancel/disconnect remain available when provider setup is unavailable.
  Owner-keyed remounts, aborts and generations fence stale responses; cached-page
  restoration clears identity/challenge state. Uncertain mutations require a
  fresh inventory before another action. The service resolves viewer, Bud and
  thread ownership and stamps rows; browser code never chooses an owner or
  handles provider credentials. This feature does not enable proactive alerts.
- `imessage-settings.test.tsx` verifies exact linking input, duplicate-submit
  prevention, pending polling/expiry, canonical thread navigation, deleted-chat
  connection continuity and fresh-chat navigation without re-verification, owner changes,
  sign-out, cached-page restoration, uncertain mutations, disconnect recovery,
  precise delivery statuses and recent failure/uncertainty visibility.

- `initiative-fields.tsx` edits draft-only initiative scopes and iMessage delivery
  using the existing owner-scoped Google/phone inventories. It offers each allowed
  account's Gmail and primary Calendar, explicit cross-chat context, restrained
  default instructions and an exact verified connection/thread destination.
  Refresh, owner remount and cached-page restoration abort and hide stale reads.
  Removed accounts remain removable; replacement phone/chat bindings are never
  silently selected. No selection activates work.
- `initiative-summary.tsx` is a transport-free immutable scope/delivery review
  shared by saved automation and agent-proposal approval. `initiative-fields.test.tsx`
  covers account separation, exact selection, stale destinations, owner changes,
  cached restores and pure consent rendering. Review discloses learning from explicit
  notification feedback and points to Settings controls without expanding grants.
- `notification-preferences.tsx` shows the authenticated owner's bounded learned
  feedback inventory, source quotes, edit/forget/reset controls and learning toggle.
  Mutations carry the observed version; conflicts or uncertain responses require a
  fresh read. Owner remounts and focus/cached-page restoration fence stale responses.
  A restore during a write invalidates its response immediately and waits for it
  to settle before refreshing, so old feedback cannot reappear between renders.
  Disabling learning preserves saved entries; pausing delivery remains in Automations.
  `notification-preferences.test.tsx` covers these controls, exact request bodies,
  duplicate prevention, ownership changes and cache restoration, including every
  committed render while a mutation settles after focus or restoration.

[Google services setup and operation](../../../../docs/google-services.md)
