# routes

TanStack Router file-based routing for the Bud web application.

## Purpose

Defines the application's route structure using TanStack Router's file-based routing convention. Routes handle data loading, navigation, and layout composition.

## Files

### `browser.$sessionId.tsx`

Standalone `/browser/$sessionId` viewer for the Bud-owned browser. Root auth
session gates mounting; owner/session identity keys all viewer state and cleanup.
`features/browser/viewer.tsx` owns metadata, control and media. Session IDs confer
no access; the service authorizes each route and media connection against owner,
thread, Bud and live auth session. No browser page contents enter route loaders.

### `__root.tsx`

Root layout component wrapping all routes.

**Route**: `createRootRoute()`

**Provider Hierarchy**:
```tsx
<ThemeProvider>
  <AuthSessionProvider>
    <LayoutProvider>
      <BudStatusProvider>
        <Outlet />
        {/* Optional DevTools */}
      </BudStatusProvider>
    </LayoutProvider>
  </AuthSessionProvider>
</ThemeProvider>
```

**Features**:
- Loads `/api/me` before rendering the app shell
- Wraps app in context providers (theme, auth session, layout, bud status)
- Seeds `AuthSessionProvider` from `fetchCurrentUser()` in the root loader so child routes can rely on a single browser-session source of truth
- Conditional router devtools via `VITE_ROUTER_DEVTOOLS=true`
- `<Outlet />` renders child routes
- Installs a branded root `errorComponent` so uncaught loader errors render a Bud-styled recovery page with a home action instead of TanStack Router's generic fallback

### `index.tsx`

**Route**: `/`

Authenticated root index with auto-redirect to first bud.

**Behavior**:
```typescript
loader: async () => {
  const buds = await apiFetchJson('/api/buds')
  if (buds.length > 0) {
    throw redirect({ to: '/$budId', params: { budId: buds[0].bud_id } })
  }
}
```

**Fallback**: An account with no Bud (older accounts; new ones start with one) sees "Create your first Bud", which opens `CreateBudDialog` and navigates to the new Bud, plus links to Machines and Account settings.
**Auth Handling**: Uses `redirectOnUnauthorized: false` plus a shared `toLoginRedirect(...)` helper so loader redirects stay explicit.

### `login.tsx`

**Route**: `/login`

Public browser login route for OAuth entry.

**Features**:
- Supports GitHub and Google sign-in through Better Auth
- Accepts `?redirect=` return targets
- Bounces already-authenticated users back into the app shell
- Reuses the same route shape for device-claim resume after OAuth login
- Now renders through the shared hosted-auth shell used by the mobile OAuth pages

### `auth.mobile.tsx`

**Route**: `/auth/mobile`

Hosted mobile OAuth login route used as Better Auth `loginPage`.

**Features**:
- Reuses the same GitHub/Google entry surface as `/login`
- Detects Better Auth's signed `oauth_query` from the browser URL
- Preserves OAuth resume state through social sign-in via the Better Auth OAuth Provider client plugin
- If the browser already has a Bud session, resumes the authorization request by sending the browser back to `/api/auth/oauth2/authorize` without the consumed `login` prompt
- Shows request metadata such as client ID, scopes, and redirect URI so forced/manual tests are easier to inspect

### `auth.mobile.consent.tsx`

**Route**: `/auth/mobile/consent`

Hosted mobile consent route used as Better Auth `consentPage`.

**Features**:
- Parses the same signed OAuth request metadata as `/auth/mobile`
- Redirects anonymous browsers back through `/auth/mobile` while preserving the signed query string
- Posts approve/deny actions to `/api/auth/oauth2/consent`
- Handles Better Auth redirect responses and returns control to the native client/app callback
- Exists even when trusted first-party clients usually skip consent, so `prompt=consent` remains testable

### `data.tsx`

Authenticated `/data` Data sources route delegates management/import status to DataScreen, linked from Settings. Contact records live separately at `/data/contacts`. Uses the shared credential-aware transport and root viewer gate. State remounts per owner and requests abort on view/query changes. Uses canonical first-party data APIs, bounded pages, and observed-time/source-visibility labels. Owner-wide agent read permission controls save optimistic versions with explicit reload/conflict handling. Contact detail fetches nearest location evidence within ±24 hours of first detection and labels uncertainty/accuracy; OpenStreetMap loads only after the user selects Show pin.

Agent permission toggles save immediately; history saves on blur/Enter. Requests
are serialized, owner-remounted, and guarded after unmount. Failed/uncertain
saves restore the last confirmed values and require reload before further edits.

Contact field toggles use `supported_contact_fields` from the owner's grant
response and save explicit `fields` immediately. Older services show their
legacy coverage without offering unsupported controls. Requests carry only
version, scopes, history and supported field choices. The existing authenticated
viewer, owner-keyed remount, server owner lookup and updater stamp govern these
changes; no client-supplied owner or new endpoint is introduced.

Contact detail and expandable historical revisions share structured address and
labeled website display. Absent fields report uncollected; empty arrays report
observed empty. URLs render as selectable plain text without navigation/fetching,
and postal addresses are explicitly separate from sensor location evidence.
Source guidance points to the mobile expanded-collection toggle and excludes
pictures/notes; search is described in terms of collected fields.

The Data sources page presents bounded app permission/key inventory,
refreshing serially every five seconds. Cards show the immutable purpose,
scopes/fields/history/precision, private destination and installation fingerprint,
with requesting-conversation links. Allow is the explicit decision and requires the server app-key capability; decline/revoke remain independently available.
Mutations use expected versions and retain the identical retry body after an
uncertain response. Cards retain request identity across version changes, and owner-page remount plus
unmount guards prevent late responses from updating another view. Inline transcript controls are implemented; browser interaction validation remains open.

The `/data` route accepts a validated `request` search parameter to review one
exact permission through the owner-scoped detail endpoint, independent of list
pagination. Changing the request remounts its review state; View all returns to
inventory. Legacy exact-request links remain supported; canonical chat requests use inline Allow/Deny and optional details.

Import status displays owner-wide failed-record/reconciliation counts and up to
ten recent unfinished scan reasons, with guidance to retry retained original
uploads on the source phone. New optional fields tolerate older services. Refresh
withholds stale import status until the current request succeeds. A reconciliation
scan is not represented as repairing missing predecessors.

Unfinished diagnostics include only pending, repair-pending and invalid scans;
closed superseded scans stay in API history without appearing as failures. When
original uploads are unavailable, guidance points to the explicit phone Repair
control, distinct from ordinary reconciliation.

Source presentation separates received-data status from current phone connectivity.
Refresh received data only refetches existing APIs; mobile owns collection and OS
permissions. Scan IDs/reasons and repair guidance are collapsed under Troubleshooting.
Agent and app permission panels are independently expandable; an exact request link
opens app permissions for review. No authorization, owner scoping or wire changes.

### `data_.contacts.tsx`

Independent `/data/contacts` route using DataScreen in browse mode. The trailing
underscore makes it a sibling rather than requiring an Outlet in management.
Contacts search/detail/history/location remain owner-scoped; type navigation
reserves clearly unavailable Location, Health and Photos browsers.

### `automations.tsx`

Authenticated `/automations`, linked directly from Settings. Validated `rule` search selects an exact rule (or new draft) and preserves selection across reload/back navigation. Trigger attribution links open its editor and activity. Detail reads still resolve through the existing owner-authorized API; no new management authority is introduced. The screen is titled Automations, with source/access/execution limits grouped under Advanced settings while activation review retains all effective values. Lists owner-scoped rules and edits shared drafts with owned Bud/model/thread/source selectors, requested scopes/history and work limits. Preserves unavailable stored model choices; never substitutes on save. New drafts retain one creation key and freeze uncertain request bodies for explicit retry. Editor remounts on owner/rule changes and guards responses after unmount. Optimistic conflicts require reloading saved state. Shows active definition separately, pause with separate queued/active cancellation choices, and bounded delivery history with canonical invocation state and conversation links. Activation review displays the saved instruction, target, scope/history and limits, requires acknowledgement and matching saved draft, and follows the server activation capability. Existing-contact controls preview the saved draft or active revision, require explicit processing/rerun/standing-work consent, and preserve uncertain capture bodies for retry. Bounded request history and progress recover cross-device receipts, show canonical group states and conversation links, and support cancellation without implying remote commands stopped. Browser interaction and mobile parity remain in progress. Builds verified; browser interaction validation remains open.

Rules choose a trigger (new contact or, when `features.automation_triggers`
includes it, a schedule with local time, weekdays and IANA timezone defaulting to
the browser's). Switching type drops the other type's fields so the strict server
schema accepts the draft. Schedule rules request any subset of data scopes, show
`next_run_at` in the list and `scheduled_for` in delivery history, and hide
existing-contact processing. `lib/automation-schedule.ts` formats schedules.

Automation reviews also appear in the shared inventory under Needs your review.
Validated `proposal` search selects the exact owner-authorized immutable review,
independent of rule pagination. Pending inventory refreshes serially; the shared
review component handles single-action enable/decline and uncertain retries.
The owner-keyed page prevents requests and decision state surviving account switches.

### `settings.tsx`

**Route**: `/settings`

Authenticated account settings route.

**Features**:
- Loads through the same `/api/me` auth gating as the rest of the app shell
- Uses `useRequireAuthenticatedUser(...)` against root-seeded auth-session state instead of duplicating a route loader auth fetch
- Edits the Bud-owned `profile.username` via `PATCH /api/me/profile`
- Shows provider-backed avatar with initials fallback
- Shows linked-account state for GitHub and Google
- Composes owner-keyed `ConnectedAppsSettings` for Calendar, Gmail and Drive. The viewer can
  add Google accounts, grant or revoke individual services and remove saved accounts
  independently of sign-in. OAuth credentials stay on the service.
- Composes owner-keyed `IMessageSettings` alongside connected Google services for
  optional phone verification, cancel/disconnect and the persistent Text Bud
  conversation link. Provider credentials stay on the service; its API authorizes
  the selected Bud and owns connection/thread stamping.
- Composes owner-keyed `NotificationPreferences` for inspecting, editing and
  forgetting explicit notification feedback and disabling further learning.
  The service resolves the viewer and source attribution; the browser never
  submits an owner ID or alters notification grants through these controls.
- Settings cards use one compact section heading, without a repeated title below it.
- The page background matches the thread panel's secondary tint; account identity has no pill, and the borderless username input retains a screen-reader label and keyboard focus ring.
- Starts explicit provider linking through Better Auth client actions
- Uses the shared mutation-status component for username save feedback, provider-link redirect/error state, and sign-out failure display
- Provides separate Data sources and Automations navigation entries; destination APIs retain their existing viewer authorization and owner-scoped reads, with no new writes or row stamping.
- Signs the browser session out through Better Auth and returns to `/login`

### `$budId/content.tsx`

**Route**: `/$budId/content` (optional search `?commit=<40-character id>`)

The active Bud's own content: its instructions (`BUD.md`), its skills, and the
history of changes to both (agent architecture phase 4d). A static segment
beside `/new`, inside the Bud layout, so the rail and thread list stay. Renders
`BudContentScreen` (`components/bud-content-screen.tsx`) with the Bud's name
from `BudRouteContext` and a "← Threads" link to `/$budId`. `?commit=` opens
the history at one change; it is what the link on a `bud_apply_patch` tool row
points to. Reached from Bud settings → General → "Open instructions and
skills". Details in [`$budId/budId.spec.md`](./$budId/budId.spec.md).

**Ownership**: the Bud layout's loader resolves the Bud for the viewer, and
every content call (`/api/buds/:bud_id/content…`) is owner-scoped by the
service. The page holds no ids it did not get from those responses, apart from
the `commit` in the URL, which the service looks up only in that Bud's history.

### `machines.tsx`

**Route**: `/machines`

The account's machines. Requires a signed-in user (`useRequireAuthenticatedUser`).
Renders `MachinesScreen` (`components/machines-screen.tsx`) with
`SettingsNavigation`, which links here as "Machines". Subscribes to machine
presence with `useMachinePresence` (the thread list hook is not mounted on this
route) and reloads the rows when the feed reconnects. Bud names on a machine
link to `/$budId`.

**Ownership**: every call is owner-scoped by the service (`GET /api/machines`,
`GET /api/buds`, the grant `PUT`, `DELETE /api/machines/:machine_id`,
install claims); the page holds no ids it did not get from those responses.

### `devices.claim.$flowId.tsx`

**Route**: `/devices/claim/$flowId`

Public machine-claim landing page for QR/link onboarding.

**Behavior**:
- Loads safe claim metadata from `/api/device-auth/flows/:flowId`
- If the browser is anonymous and the claim is pending, redirects into `/login` using the full current claim URL so callback params survive login resume
- If the browser is authenticated and the claim is pending, the page loads the viewer's Buds (`GET /api/buds`) and shows an "Add to Bud" select ("No Bud (account only)" plus each Bud; preselected to the only Bud when there is exactly one, to none otherwise) and an "Approve machine" button. Approval is an explicit click, not automatic: it posts `/api/device-auth/flows/:flowId/approve` with `{ bud_id }` when a Bud is chosen. If the Buds cannot be loaded the machine can still be approved into the account
- If the claim is already approved or completed (a reloaded page), it posts approval once with no `bud_id` to learn where to go; approval is idempotent for the approving user, and another user gets the claim-conflict error
- The Bud opened afterwards is the one chosen here, else the response's `bud_id` (a Bud that already uses a machine claimed again). The response's `bud_id` is the machine's oldest grant, so it is not used when the viewer chose a Bud
- After approval starts, revalidates the flow until the service reports the canonical `approved` or `completed` state so the page stays in sync with Bud reconnects
- If allowlisted `source=ios` + `mobile_callback_url` params are present, successful approval/completion redirects back into the app with `flow_id`, and `bud_id` when a Bud can use the machine. The hand-off also waits for the "Approve machine" click
- If an allowlisted `mobile_error_callback_url` is present, terminal claim failures such as `expired` or `rejected` can redirect back into the app with Bud-owned error fields
- Otherwise auto-navigates to `/$budId` (that Bud), or to `/machines` when no Bud uses the machine, after successful approval/completion, but keeps the success UI and manual Bud link as a fallback if the user returns to the page or the redirect is interrupted
- Never displays `device_secret`; it only shows claim status and a Bud deep-link after approval

**Mobile UX**:
- Optimized for phone QR scans
- Renders immediate device summary/status without requiring the authenticated app shell
- Supports hosted-to-native app handoff without changing the underlying device-auth approval API

### `$budId.tsx`

**Route**: `/$budId`

Main bud layout with sidebar navigation.

**Loader**:
```typescript
loader: async ({ params }) => {
  return loadBudsForRoute(params.budId) // { buds, bud }; thread windows load through useThreadList after feed readiness.
}
```

`loadBudsForRoute` (`lib/buds-api.ts`) reads `GET /api/buds`. A Bud an agent
created is unlisted and not in that response, so when the route's Bud is
missing it reads `GET /api/buds?include_unlisted=true` and adds that one Bud
to the loaded Buds. A thread on an unlisted Bud therefore opens like any
other: the Bud is in the rail while its route is open, its thread list is
empty (the service lists no threads of an unlisted Bud), and it is gone from
the rail on any other Bud's route. Other unlisted Buds are never loaded. The
service owner-scopes both reads.

**Features**:
- Explicit loader-level auth redirect handling via `toLoginRedirect(...)`
- Fetches Bud inventory; `useThreadList` owns bounded thread snapshots and the owner feed
- Converts API responses to UI types (`BudProfile`, `ThreadSummary`); rows pass through `withFallbackAccentColors` first, so a missing `accent_color` (a saved row's `PATCH` response) is assigned positionally by creation order, never by list index
- A Bud is the agent; `BudProfile.status`, `tags` and `capabilities` come from its default machine (`lib/bud-machine.ts`), and a Bud with no machine shows as offline
- Registers the loaded Buds with `BudStatusContext` (`setBuds`) so machine presence maps to the Buds whose default machine it is
- Provides the active Bud's `defaultMachineId` through `BudRouteContext` for the machine-scoped features of child routes, and the loaded Buds (`buds`) so a thread can colour a message from another Bud
- Owns mutable thread-summary state so child routes can upsert canonical thread detail, apply streamed `thread.title` updates, optimistically patch thread model preferences, and remove deleted rows without waiting for a parent-loader refresh
- Applies bud accent color theming via CSS custom properties
- Owns the Bud settings modal state (`{ open, tab }`; `BudSettingsModal` with general/machines/sessions/device tabs) and applies a saved row instantly via a `budOverrides` map merged over loader data, then `router.invalidate()` so the loader catches up (overrides clear on every reload)
- Routes the Bud rail account-settings button into `/settings`
- Passes `updateMachineStatus` to `useThreadList`, so the owner feed's `machine_presence` events update status dots with no terminal open
- Owns `CreateBudDialog` (the rail's "+"; on create it invalidates the router and navigates to the new Bud) and `AddMachineDialog` with the active Bud preselected (opened by `openAddMachine` on `BudRouteContext` and by the settings modal; when a machine is added it invalidates the router)
- After the settings modal deletes the Bud, navigates to `/`, which picks another Bud or shows "Create your first Bud"
- Terminal sessions are a tab of the Bud settings modal (Layers button opens it directly on that tab)
- Surfaces thread-panel delete success/failure as a visible shared mutation-status banner above the Bud outlet
- Renders `BudRail`, `ThreadPanel`, and child routes via `<Outlet />` wrapped in a Bud-route React context provider for thread-summary mutations

**State**:
- `budSettings` - `{ open, tab }` for the Bud settings modal
- `budOverrides` - `bud_id → ApiBud` rows saved from the modal, merged over `rawBuds`
- `threads` - Mutable thread summaries supplied by `useThreadList`
- `threadPanelStatus` - Shared delete-thread success/error banner state
- Derived: `activeThreadId` from child route match

**Navigation Handlers**:
| Handler | Action |
|---------|--------|
| `handleSelectBud(id)` | Navigate to `/$budId` |
| `handleSelectThread(threadId)` | Navigate to `/$budId/$threadId` or `/$budId` |
| `handleThreadDeleted()` | Navigate back to `/$budId` |
| `handleNavigateToThread(budId, threadId)` | Navigate to a thread of the named Bud (a machine's sessions can belong to another Bud) |
| `handleOpenBudSettings(tab)` / `handleCloseBudSettings()` | Open the settings modal on a tab / close it |
| `handleBudUpdated(bud)` | Apply a saved bud row locally and invalidate the router |
| `handleBudCreated(bud)` / `handleBudDeleted()` | Invalidate and navigate to the new Bud / navigate to `/` |
| `handleBudCloned(bud)` | Close Bud settings, invalidate the router (reloads `GET /api/buds`) and navigate to the clone |
| `handleForkThread(threadId)` | `POST /api/threads/:thread_id/fork` with a `creation_key` kept per source until it succeeds; upsert the returned thread, navigate to it; a failure goes to the mutation-status banner. One fork at a time (`forkingThreadId`), offered to the thread panel and, through the route context, to the open thread's top bar |
| `openAddMachine()` / `handleMachineAdded()` | Open the add-machine flow for the active Bud / invalidate the router |
| `upsertThreadSummary(thread)` | Merge canonical thread detail or stream-driven title updates into local Bud state. A row with `listed: false` is removed from the list instead of merged, so an unlisted thread that is open never appears in the panel |
| `patchThreadSummary(threadId, patch)` | Apply targeted local mutations such as model-preference changes to an existing summary |
| `removeThreadSummary(threadId)` | Remove a thread row immediately after delete |

**Theming**:
```typescript
useEffect(() => {
  document.documentElement.style.setProperty('--bud-accent-vibrant', palette.vibrant)
  document.documentElement.style.setProperty('--bud-accent-muted', palette.muted)
  document.documentElement.style.setProperty('--bud-accent-soft', palette.soft)
}, [palette])
```

## Subfolders

### `$budId/` → [budId.spec.md](./$budId/budId.spec.md)

Nested routes for thread views:
- `/$budId/` (index) - Redirect to most recent thread or `/new`
- `/$budId/new` - New thread creation view using shared `WorkspaceShell`, catalog-backed model/reasoning loading, initial thread preference persistence, and browser-generated UUIDv7 `client_id` on first send
- `/$budId/$threadId` - Existing thread conversation using the same shared shell plus `/open` bootstrap with an independent optional context-budget read, Bud environment status, context budget meter refresh, bounded-resume agent SSE, persisted selector changes, `client_id`-first message reconciliation, a user-clicked file viewer pane, and an owned proxied web-view pane

## Route Tree

```
/                    → index.tsx (auth-aware redirect to first bud)
/auth/mobile         → auth.mobile.tsx (hosted mobile OAuth login)
/auth/mobile/consent → auth.mobile.consent.tsx (hosted mobile OAuth consent)
/login               → login.tsx (OAuth entry)
/settings            → settings.tsx (profile, linked accounts, sign-out)
/machines            → machines.tsx (the account's machines)
/devices/claim/$flowId → devices.claim.$flowId.tsx (public claim route with login resume)
/$budId              → $budId.tsx (bud layout)
  ├── /             → $budId/index.tsx (redirect to most recent thread or /new)
  ├── /new          → $budId/new.tsx (new thread creation)
  ├── /content      → $budId/content.tsx (the Bud's instructions, skills and their history)
  └── /$threadId    → $budId/$threadId.tsx (thread view)
```

**Auto-Selection Behavior**: When navigating to `/$budId/`, users are automatically redirected to either:
- The most recent thread (sorted by `last_conversation_at`, creation and ID descending) if threads exist
- `/$budId/new` if no threads exist

This ensures users always land on meaningful content rather than an empty view.

## Generated Files

### `routeTree.gen.ts`

Auto-generated by TanStack Router plugin. Contains:
- Type-safe route tree
- Route path inference
- Parameter type definitions

**Note**: Do not edit manually in normal operation - regenerated on build. During Node-version mismatches in this repo, it may be temporarily updated in-place to match newly added routes until the router plugin can run again.

## Dependencies

| Import | Purpose |
|--------|---------|
| `@tanstack/react-router` | Routing primitives |
| `@/components/auth-page-shell` | Shared hosted auth chrome and social provider buttons |
| `@/components/workbench/*` | Layout components |
| `@/components/bud-settings-modal` | Bud settings modal (general / sessions / device tabs) |
| `@/contexts/*` | App context hooks |
| `@/lib/theme-colors` | Palette generation |
| `@/lib/transport` / `@/lib/auth-api` / `@/lib/api-types` / `@/lib/route-auth` | Split API/auth helpers |
| `@/lib/file-paths` | Conservative transcript file-reference parsing payloads |
| `@/lib/terminal-input` | Browser terminal key/paste translation and unsupported-input logging |
| `@/lib/oauth-provider` | Hosted mobile OAuth query parsing and authorize-resume helpers |

---

*Referenced by: [../src.spec.md](../src.spec.md)*
# Existing-contact review integration

`automations.tsx` accepts validated `bp_` proposal links alongside activation IDs.
Its owner-keyed pending-review inventory includes both independent endpoints;
older servers returning 404 for existing-contact inventory preserve activation
review support. The shared review component selects the dedicated endpoint and
capability and displays Process reviewed contacts rather than activation.

## Automation deletion

The saved automation editor places Delete automation at the bottom, after delivery
history, with a named confirmation
explaining queued/active cancellation and retained history. The authenticated
owner-bound POST includes the observed version, shares mutation/unmount guards,
and returns to refreshed inventory only after success. Conflicts require reload;
uncertain deletion can be retried. Deleted detail links render historical delivery
and bootstrap activity with no editing/activation controls.


## Phases 15–16

Settings, Data sources, Contacts and Automations share SettingsNavigation and
restrained theme-aware controls. Automation inventory accepts `bud_id`,
`thread_id` and `state` search filters, applies them on the server before the
100-rule owner cap, and preserves them while selecting a rule. Context links
provide a return conversation. Older servers lacking `context_filter` show an
unavailable state instead of an incorrectly unfiltered list. See phase 15 for the
additive REST contract. No daemon, SSE or database schema change.

Automation model editors now default to Use conversation model / Use default
model, with explicit picker overrides. Origin is carried from authorized chat
context. List rows show active resolution and amber warnings; editing/review uses
the separate draft resolution. History shows the frozen invocation model/warning.
Changing unrelated settings preserves selection mode; changing Bud clears origin.

## Streaming presentation update — September 9, 2026

The existing thread route ignores empty assistant deltas for progress suppression
while still reconciling them into message state. Dispatching a new send can show
progress despite the prior invocation's terminal status. Existing owner-scoped
loader, stream authorization and reset/timer cleanup paths remain the boundary;
no new route, persistence or authorization behavior is introduced.

## Activity snapshot reconciliation

The thread route drives spinner suppression from service output activity, not
message start/done handlers. Working transitions can begin an automated live turn
without a local send. An activity revision invalidates snapshot/bootstrap fetches
started before a newer live transition or final, preventing older phase and
activity values from overwriting the stream. Existing thread ownership and SSE
authorization are unchanged. See [design](../../../design/assistant-output-activity.md).

## Thread list invalidation

The Bud layout uses `useThreadList` and the single owner feed. Its loader fetches
Bud inventory only. Ready/reconnect creates a bounded list snapshot; ordinary
full-row patches update directly. Checkpoints discard covered patches; generations
fence navigation and resync. The panel exposes loading/error and older/latest page
controls. The default Bud route reads one latest row. Automation filter/editor
selectors page 50 rows and separately resolve the selected owned thread, retaining
selection outside the current page. No automatic full-inventory pagination loop.

### `data_.health.tsx`

Authenticated `/data/health`, rendering `HealthScreen`.

Automations also offer "When a workout is recorded" (when `features.automation_triggers`
includes it). It has activity checkboxes (none = any), a minimum duration, a
maximum age in hours, and data access that requires Health, with optional
location during the workout. `lib/automation-schedule.ts` describes workout
filters for the list, editor and review summary.

Location triggers ("When I arrive at a place", "When I leave a place", "When a
visit ends") offer the saved places as checkboxes (deleted IDs stay listed until
unchecked), a minimum stay for visit-ended, a maximum age in minutes, and
Location as required access. The list, activation review and proposal review
name the places.

### `data_.location.tsx`

Authenticated `/data/location`, rendering `LocationScreen`. The Contacts, Health
and Data sources pages link to it.

## Initiative and phone reminders

`settings.tsx` links to a new initiative draft and the existing Automations manager.
`automations.tsx` edits the initiative trigger using connected-apps scope fields,
requires the ordinary saved-revision activation review, and supports optional
verified iMessage delivery for schedule reminders. All notification-only execution
uses an internal chat, so the editor hides execution-chat selection and explains
that pending Text Bud approvals do not block reminders. History links use the
server-authorized phone destination from the exact delivery revision, never an
internal chat fallback if that destination is unavailable. The UI explains cloud-only message
judgment, contextual pacing and owner-selected source/history access. Pausing
notification rules requests cancellation of queued and active work; dispatch also
checks the rule independently. Ordinary contact/location/health/schedule tool
permissions retain their existing controls. `trigger=initiative` only pre-fills a
new draft; it cannot save or activate it.
