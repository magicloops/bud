# components

React components for the Bud web interface.

## Purpose

Provides all UI components: base primitives, workbench layouts, message renderers, modals, and utilities.

## Files

### `auth-page-shell.tsx`

Shared hosted-auth layout and provider actions used by `/login`, `/auth/mobile`, and `/auth/mobile/consent`.

**Exports**:
- `AuthPageShell` - common neobrutalist auth card chrome with badge/title/description/error treatment
- `AuthDetailPanel` - dashed metadata panel used for return targets, client IDs, scopes, and redirect URIs
- `SocialSignInActions` - shared GitHub/Google OAuth buttons with pending-state handling
- `SocialAuthProvider` - provider union (`github | google`)

**Purpose**:
- keeps the browser login and mobile OAuth pages visually aligned
- centralizes the provider button styling instead of duplicating it across routes
- gives the consent screen the same auth-shell treatment without coupling it to sign-in behavior

### `theme-provider.tsx`

Theme context provider for light/dark/system mode.

**Type**: `Theme = 'dark' | 'light' | 'system'`

**Features**:
- Persists to localStorage (`bud-ui-theme`)
- Applies CSS class to `<html>` element
- Respects `prefers-color-scheme` for system mode
- While `theme === 'system'`, listens for `prefers-color-scheme` changes so the UI updates live when the OS theme flips

**Hook**: `useTheme()` - Returns `{ theme, setTheme }`

### `bud-settings-modal.tsx`

Per-Bud settings dialog (`BudSettingsModal`) with four tabs (General, Machines, Sessions, Device). General has an
"Instructions and skills" row whose button calls `onOpenContent` (the Bud layout closes the modal and goes to
`/$budId/content`). Opened from the
thread panel header (gear or Bud name) on **General**; `initialTab` still
allows opening on any tab. Escape and the backdrop close it;
`role="dialog"` + `aria-labelledby`.

**Props**:
- `bud: ApiBud` - full API row (name, accent_color, `default_machine_id`, `machines`). Device facts
  (status, platform, sessions) are read from the Bud's default machine (`defaultMachine` in `lib/bud-machine.ts`);
  a Bud with none shows "No machine" in the header. The header and Device status use live presence
  (`machineStatus` over `useBudStatus().machineStatuses`), so the modal needs `BudStatusProvider` above it
- `isOpen`, `initialTab: 'general' | 'machines' | 'sessions' | 'device'`, `onClose`
- `onNavigateToThread(budId, threadId)` - Sessions tab thread links; `budId` is the session row's `bud_id`,
  since a machine's sessions can belong to another Bud's threads
- `onBudUpdated(bud)` - fired with the server row after a successful save or grant change
- `onBudCloned(bud)` - fired with the new Bud after a clone (omitted: no clone section)
- `onBudDeleted(budId)` - fired after the Bud is deleted (omitted: no delete section)
- `onAddMachine()` - starts the add-machine flow with this Bud preselected (omitted: no action)

**General tab**:
- Name input (a Bud always has a name; there is no reset to a default) and the shared `AccentPicker`
- Save sends one `PATCH /api/buds/:budId` with only the changed fields
  (`name`, `accent_color`); the button is disabled until dirty and while the
  name is empty (the service rejects an empty name); Enter in the input saves;
  success/error via the shared mutation-status banner
- Below it, each with its own save: `BudDefaultModel`, (with `onBudCloned`) `BudClone` and (with `onBudDeleted`) `BudDelete`

**Machines tab**: `BudMachinesTab` (below).

**Sessions tab** (`SessionsTab`): the open terminals on the Bud's default machine.
With no machine it says so and offers "Add a machine" (`onAddMachine`).
- Fetches `/api/machines/:machineId/sessions` on mount, shows state, thread link, output stats
- One row per session; a thread can own several rows. Each row shows the
  terminal's `handle` (`t2`) and `label`, and marks the default when its thread
  has more than one session listed. The close confirm names the handle and says
  whether the thread's other terminals stay open or a new session is created on return
- Close session (`DELETE /api/machines/:machineId/sessions/:sessionId`) with confirmation;
  `machine_online` gates the close button
- Mutation-status banner for close success/failure and retryable load failures

**Device tab**: Bud ID (copy button), then the default machine's read-only
facts: name, machine ID, platform, daemon version, status, last seen. With no
machine: the same line and "Add a machine" action as the Sessions tab.

### `accent-picker.tsx`

`AccentPicker({ value, onChange })`: a swatch row of the `BUD_ACCENT_PRESETS`
(`DEFAULT_AVATAR_COLORS` + `BUD_ACCENT_GRAY`, a preset-only neutral that
auto-assignment never hands out) plus a "custom" swatch, and a hue slider
(`accentColorForHue`: the palette's fixed lightness/chroma, free hue, so every
result is an in-range `oklch(L C H)` string the server accepts; the track is an
oklch gradient of the reachable colors). `value: null` means nothing chosen
(create dialog, where the service picks). Used by the settings modal and the
create dialog.

### `model-options.tsx`

`ModelOptions({ models })`: the `<option>`s of a model `<select>`, grouped by
provider, with the "Local machine" and "experimental" suffixes. Shared by the
composer's model selector and `BudDefaultModel`.

### `bud-default-model.tsx`

`BudDefaultModel({ bud, onBudUpdated })`: what a new conversation on the Bud
starts with. Loads the Bud's catalog with `useAvailableModels(bud.bud_id)`
(`GET /api/models?bud_id=…`); a model select whose first option is "Service
default", and a reasoning select when the chosen model has levels (reset to the
model's default level when the model changes). Saves with
`PATCH /api/buds/:bud_id`: `{ default_model, default_reasoning_effort }`, or
`{ default_model: null }` to clear both. A saved model the catalog no longer
lists (e.g. a machine-local model whose machine is offline) stays selectable as
"(currently unavailable)". Existing conversations keep their model; the copy says so.

### `bud-machines-tab.tsx`

`BudMachinesTab({ bud, onBudUpdated, onAddMachine })`: the Bud's granted
machines (`bud.machines`, default first) with live status, a "Default" marker,
and per machine "Make default" (`PUT /api/buds/:bud_id/machines/:machine_id`
`{ is_default: true }`) and "Remove" (`DELETE` on the same path) behind a
confirm that says the Bud's open terminals and file/web views on that machine
close, its conversations are kept, and the machine stays in the account (and,
for the default, that another machine becomes the default, which is what the
service does). "Add machine" is a select of account machines not yet granted
(`GET /api/machines`, `PUT` with `{}`), plus "Set up a new machine…"
(`onAddMachine`). Every mutation hands the returned Bud to `onBudUpdated`.

### `bud-content-screen.tsx`

`BudContentScreen({ budId, budName, navigation?, initialCommit?, onOpenThread? })`:
a Bud's own content, in three tabs (agent architecture phase 4d).

- **Instructions**: `BUD.md` in a `BudContentEditor`. A Bud with no content
  (`commit: null`) gets a short note saying what instructions are and that the
  Bud also adds to them itself.
- **Skills**: the skills from the content response. Selecting one shows its
  files and opens `SKILL.md` (each file is read with `GET …/content/file` and
  edited in a `BudContentEditor`). "Add skill" validates the name
  (`skillNameProblem`) before sending and creates `skills/<name>/SKILL.md` from
  `skillTemplate`. "Add file" creates an empty file in the skill. Deleting a
  file or a skill (all its files in one write) asks first with `ConfirmDialog`.
- **History**: `BudContentHistory`. `initialCommit` opens the page on it.

All writes are made against the version on the page (`expected_commit`). A
refused write (`409 stale_commit`) changes nothing: the page says so and reads
the content again. Content and history are read again after every write and
when the window regains focus. The UI says "version" and "change", never
"commit". Uses the `settings-surface` styles.

### `bud-content-editor.tsx`

`BudContentEditor`: a plain text box for one file, saved with
`PUT /api/buds/:bud_id/content` against the version it was opened at. Save is
enabled only when the text differs; the status line reads "Unsaved changes",
"Saved" or "No unsaved changes"; "Discard changes" puts the loaded text back.
A newer version read in the background replaces the box only when nothing is
unsaved. When a save is refused as stale, or the content moves on under
unsaved text, the text stays in the box, Save is disabled, and the only way
forward offered is "Discard my text and load the current version". The page
never overwrites newer content on the person's behalf. Other refusals show the
service's `message`.

### `bud-content-history.tsx`

`BudContentHistory`: the changelog from `GET …/content/log`, newest first,
with "Show earlier changes" paging on `next_before`. Each entry shows the
summary, who made it ("You", or the Bud's name with a `ThreadLink` to the
thread by title when the entry carries one), a relative time, and the changed
paths; the current version is marked. "Show changes" reads
`GET …/content/commits/:commit` once and renders each file's unified diff
(`diffLines`). "Restore this version" (not offered on the current version)
confirms, then posts restore with the current version as `expected_commit`;
`stale_commit` and `no_change` are explained in the dialog. A change opened
from a link that is older than the loaded page is shown above the list.

### `bud-content-screen.test.tsx`

Render tests with a stubbed `fetch`: the empty state and first save, loaded
instructions and dirty state, a save refused as stale (text kept, nothing
overwritten, current version loaded on request), background changes, a
refusal's message and a failed load, skills (open, edit a file, add with name
validation, delete after confirming), the history (actors, thread link, diff,
restore confirmation, stale and no-change refusals), paging and a linked
change, and the `bud_read` / `bud_apply_patch` tool rows. The Skills tab shows each skill's description, marks a skill whose `SKILL.md` is invalid with the service's reason, lists the built-in skills (and which this Bud has replaced), and offers no single-file delete for `SKILL.md`.

### `bud-clone.tsx`

`BudClone({ bud, onBudCloned })`: one button, no confirm (nothing is lost).
`POST /api/buds/:bud_id/clone` with a fresh `creation_key`; the key is kept
until the call succeeds, so a retry after a failure returns the same clone.
The copy says what is copied (name, colour, default model, machines, instructions and skills) and that
conversations are not. A failure shows inline through `describeApiError`; on
success the new Bud goes to `onBudCloned`, and the caller refreshes the Buds
list and navigates. "Clone" always means a Bud; "fork" always means a thread.

### `bud-delete.tsx`

`BudDelete({ bud, onBudDeleted })`: `DELETE /api/buds/:bud_id` behind a
`ConfirmDialog` that needs the Bud's name typed and states that the Bud and its
conversations are deleted, their open terminals and views close, and its
machines stay in the account.

### `create-bud-dialog.tsx`

`CreateBudDialog({ onClose, onCreated })`: name (optional; the service calls it
"Bud"), `AccentPicker` (optional; the service picks the next palette colour),
and a machine select ("No machine" plus `GET /api/machines`). `POST /api/buds`
with only what was chosen; `onCreated(bud)` lets the caller navigate. Opened
from the rail's "+" and from the "Create your first Bud" screen.

### `add-machine-dialog.tsx`

`AddMachineDialog({ buds, initialBudId, onClose, onAdded, pollIntervalMs? })`:
the add-machine flow.
1. Choose a Bud to add the machine to ("No Bud (account only)" or one of
   `buds`; `initialBudId` preselects) and press "Get install command":
   `POST /api/device-install-claims` with `{ bud_id }` or `{}`. Nothing is
   requested until the button is pressed.
2. The `install_command` is shown with a copy button; the dialog polls
   `GET /api/device-install-claims/:id` every `pollIntervalMs` (2 s).
3. `redeemed`: it reloads `/api/buds` and `/api/machines`, reports the machine
   by name and either the Bud it was added to or that no Bud uses it yet, and
   calls `onAdded()`. The Bud is reported only if its machines really include
   the redeemed machine: the claim keeps `grant_bud_id` even when the grant was
   skipped (Bud deleted meanwhile), which gets its own message.
   `expired`: says nothing was added and offers a new command. A `404` drops
   the command and asks for a new one; other poll failures retry.

### `machines-screen.tsx`

`MachinesScreen({ navigation?, reloadKey?, onOpenBud? })`: the `/machines` page
body. Loads `GET /api/machines` and `GET /api/buds`; one card per machine with
name, live status, OS/arch, daemon version, last seen, and the Buds that use it
(`bud_ids` mapped to names; `onOpenBud` makes them links). Per machine:
"Add to Bud…" (a select of Buds that do not use it, then `PUT` the grant) and
"Remove from account" (`DELETE /api/machines/:machine_id`) behind a confirm
that says every Bud loses it, terminals and views on it close, no Bud or
conversation is deleted, and the daemon is not uninstalled. "Add machine" opens
`AddMachineDialog` with no Bud preselected. Rows just loaded seed the status
context (`updateMachineStatus`), so presence seen before a reload does not
override fresher rows. The page sits in `.settings-surface`; its dialogs render
outside it so the settings button styles do not apply to them. Router-free, so
it renders in tests; the route supplies `SettingsNavigation` and navigation.

### `bud-machine-ui.test.tsx`

Render tests (`pnpm test:render`) for `CreateBudDialog`, `AddMachineDialog`,
`MachinesScreen`, `BudMachinesTab`, `BudDelete`, `BudClone` and `BudDefaultModel` with a
stubbed `fetch`: request bodies, the clone's `creation_key` (sent, and reused on a retry), the poll outcomes (added to a Bud, no Bud,
grant skipped, expired), that destructive calls wait for their confirm, and the
confirm copy.

### `debug-panel.tsx`

Development-only debug overlay.

**Shows**:
- budId, threadId, sessionId (the terminal selected in the pane, not "the thread's session")
- Terminal state and connection status
- Copy JSON / Log buttons

**Visibility**: Only in `import.meta.env.DEV`

### `route-error-screen.tsx`

Branded full-page recovery screen for uncaught route errors.

**Features**:
- Replaces TanStack Router's default generic crash UI for root-level route errors
- Translates owned-route `404` failures such as `bud_not_found` into user-facing copy
- Offers a primary "Return Home" action back to `/`
- Preserves Bud's existing neobrutalist card treatment so permission failures feel intentional rather than accidental

### `automation-proposal-review.tsx`

Shared immutable automation activation review and summary. Owner-keyed parents
mount by proposal ID; the component fetches the human-authorized detail and
capability, polls serially, and aborts reads/ignores writes after unmount.
One Enable automation action approves the saved proposal; decline remains
available independently. Unknown mutation outcomes retain the exact version and
idempotency key for retry. Terminal server state replaces pending decisions.
The card shows the operation, name, instruction and trigger (or contact count and
repeat warning), with a quiet Deny on the left and Review on the right. Review opens
the shared native dialog with full instructions, target, sources, scopes/history and
limits; Enable/Update/Process contacts is at its end, so approval follows the detail
(bud-mobile `plan/chat-card-simplification.md`, Phase 4W). The dialog closes once the
decision is saved. Uncertain outcomes retain the original retry, on the card and in
the dialog.

The same component also handles validated `bp_` existing-contact review IDs through
the separate existing-contact endpoint and capability. It rejects a mismatched
returned identity/kind before enabling approval. The action is Process reviewed
contacts, preserves the frozen decision on uncertain retries, and displays the
captured bootstrap receipt after approval. Existing-contact summaries include
frozen contact/group counts, active revision, selection/search/limit, batching,
source filter and explicit repeat consequences. Render tests cover both grouping
modes and exclusion policies. No activation endpoint is used for these reviews.

### `automation-proposal-summary.tsx` / `automation-proposal-summary.test.tsx`

Pure saved-definition review presentation, shared with the interactive review.
Schedule reviews show the local schedule, no-catch-up behavior and "No personal data"
when no scopes are requested; contact sources appear only for new-contact rules.
Server-rendered tests verify full instruction, target, scope/history and limit
visibility without an approval checkbox or automatic actions.
Run the JSX render tests from web with `pnpm exec tsx --tsconfig tsconfig.app.json
--test src/components/automation-proposal-summary.test.tsx`.

### `settings-layout.tsx` / `settings-layout.css`

Shared SettingsNavigation and scoped, theme-token-based management controls.
Account settings, Machines, Data sources, Browse data and Automations share modest borders,
small shadows, responsive spacing and focus states. Full-page settings surfaces
share the thread panel's secondary background tint; inline reviews and dialogs
retain their own surface background.

### `data-screen.tsx`

Owner-remounted source/access management and the separate Contacts browser.
Management loads status without fetching contact inventory; browsing uses existing
owner-scoped search/detail/history/location APIs. Agent grants retain immediate
versioned saves. Future data types are explicitly unavailable. The per-source
sections are `data-sources.tsx`; this file keeps the Contacts import status and
troubleshooting.

### `data-sources.tsx`

One card per data source from `GET /api/data/sources` (bud-mobile
`plan/data-sources-ux`): the account's switch (`PUT /api/data/sources/:source`, kept at
the last confirmed value on failure), what is stored, each phone's iOS permission as it
last reported (read-only: permission is changed on the phone), who can read, and a browse
link. Text comes from `lib/data-sources.ts`.

Each card also has "Read in the last week" (plan phase 3): the document's `recent_access`
groups, with a link to the conversation an agent's reads happened in. "Show every read and
change" loads `GET /api/data/access?source=` a page at a time into a table (when, who, what,
result) and `GET /api/data/sources/:source/changes` into a list. The log holds no content,
so neither does the table.

`message-renderers/tools/source-request.tsx` renders the agent's request for a data source
(tool `data_source_request`) as a card with purpose, Bud, limits, current machines and
existing permissions. Allow posts the reviewed selection to `POST /api/data/source-requests/:id/allow`.
“Not now” declines. When no phone has reported that it can
collect, it says to continue on the iPhone, shows each phone's reported state and polls until
that changes. After a click, nothing left means `granted`; the service settles the answer. A
closed request is one line with a link to Data sources. `SourceUnavailableContent` adds a
"Turn on" link under a personal-data read refused for a setting (`unavailable_source`),
chosen by `getToolContentRenderer(toolName, payload)`. The question form has no source kind.

### `app-data-permissions.tsx`

Owner-keyed callers use one exact-request or paged inventory loader and shared
AppPermissionCard. Allow/Deny requires no checkbox. Inventory rows expand in
place; chat details open a dialog. Status derives from both request and key,
separating pending, allowed/setup, active and revoked. Pending/active rows sort
ahead of history within each server page without changing pagination cursors.
Expected versions and identical uncertain retry bodies remain bound to the
original action; confirmed failures expose refresh. Card identity stays request
stable across polling and settlement.
Pending rows say what is asked in one sentence (`appAccessSummary` in
`lib/data-sources.ts`: "Wants to read Contacts and Location, last 90 days");
fields, precision and health types are in the details. In a conversation the
card also shows up to two lines of the agent's stated purpose. Deny is a quiet link on
the left (`review-quiet`), details in the middle, Allow the standard outlined
button on the right (bud-mobile `plan/chat-card-simplification.md`, Phase 3W),
preserving decision and retry guards.

### `review-details.tsx`

Read-only native HTML dialog with accessible title, focus trapping, Escape/Close
and inert background. Opening/dismissing never submits a decision.

### `chat-data-context.tsx`

Owner/thread-remounted Automations and Data access modal, opened by a Workflow icon beside the
transcript toggle, labeled “Automations & data access.” Native dialog supplies focus trapping, Escape/Close and inert
background; Automations and Data access load only while open, with reads aborted
on close. Authorizes
thread context before reading active-target automation filters or the owner's
Bud permissions and source receipts. Explicitly labels approved machines, account limits, unknown
states and server receipts. Links preserve filters and the return conversation.
The section switcher forms the header without a duplicate title; an icon closes
the dialog, automation rows separate names from status, and the footer holds
management and refresh actions. The dialog retains an accessible name.

Browser discovery now belongs to `features/browser/pane.tsx` and the workbench
Browser tab, separate from this data/automation modal. Remote frames never enter
chat state.

## Subfolders

### `ui/` → [ui/ui.spec.md](./ui/ui.spec.md)

Base UI primitives (Button) using shadcn/ui patterns.

### `workbench/` → [workbench/workbench.spec.md](./workbench/workbench.spec.md)

Main application components: bud rail, thread panel, chat timeline, command
composer, terminal views, file viewer pane, and proxied web-view pane.

### `message-renderers/` → [message-renderers/message-renderers.spec.md](./message-renderers/message-renderers.spec.md)

Registry-based rendering for chat messages by role and tool type.

## Component Patterns

### Neobrutalist Design

Components follow neobrutalist UI patterns:
- Thick black borders (`border-3`, `border-4`)
- Hard shadows (`shadow-[4px_4px_0px_0px_rgba(0,0,0,1)]`)
- Hover lift effects (`hover:-translate-y-0.5`)
- Bold typography (monospace fonts, uppercase labels)
- High contrast colors

### State Colors

Consistent color scheme for states:
| State | Color |
|-------|-------|
| Online/Active | Green (`#16a34a`) |
| Ready/Idle | Blue (`#60a5fa`) |
| Pending/Creating | Yellow (pulsing) |
| Offline/Closed | Orange/Gray |
| Error | Red |

### CSS Custom Properties

Components use bud-specific CSS variables:
- `--bud-accent-vibrant` - Primary accent
- `--bud-accent-muted` - Subdued accent
- `--bud-accent-soft` - Background accent
- `--chat-bg` - Chat area background
- `--sidebar` - Sidebar background

## Dependencies

| Import | Purpose |
|--------|---------|
| `react` | Core React |
| `lucide-react` | Icon library |
| `@radix-ui/react-slot` | Polymorphic components |
| `class-variance-authority` | Variant styling |
| `@/lib/utils` | Utilities (cn) |
| `@/lib/api` | API helpers |

---

*Referenced by: [../src.spec.md](../src.spec.md)*

Automation review cards/details now distinguish Create automation from Update
existing automation using server review_operation metadata, with neutral fallback.
Replacement approval uses Update. Destination labels say This conversation,
New conversation each time, or Another conversation with its title (ID fallback).
Shared presentation helpers live in automation-proposal-summary.tsx; render tests
cover operation/destination labels and older-service fallback.

Automation proposal summaries additionally distinguish inherited policy from
explicit overrides and show server-computed current model/reasoning and fallback
warnings. They explain retirement fallback separately from offline local waits.
Render tests cover inherited presentation without stale explicit reasoning.

### `health-screen.tsx`

Owner view at `/data/health`: last 14 nights of sleep (browser timezone; asleep
and stage minutes, the chosen source and other recording sources) and 30 days of
workouts (newest first, Load more), each with last-received coverage. Each load
is a generation: Refresh aborts an in-flight Load more, and stale pages never
change rows, cursor, error or loading state. States that HealthKit hides denied
access. `data-screen.tsx` adds a Health source summary, a Browse health link and
agent Health toggles (per type, shown only when the service advertises
`supported_health_types`). App access requests and agent summaries show health
types.

`data-screen.tsx` Data sources also shows a Location summary (last received and
latest visit) from `/api/data/status`, pointing to the mobile Location section
for permission.

### `location-screen.tsx`

Owner view at `/data/location`:
- a last-known line from `/api/data/location/recent` (a fix reads "Here:
  <address>", a point is marked approximate);
- a day picker and the day's visits (`/api/data/location/visits`, local-day
  window, oldest first);
- a MapKit JS map of the selected visit (`VisitMap`, with its accuracy circle;
  the OpenStreetMap embed when maps are unavailable), with "Save as place" when
  the visit isn't at a saved place; the last-known fix or visit has it too;
- a Places section listing saved places (address under the name, radius,
  "saved by an agent") with "View on map / Move" and delete;
- the Geoapify / OpenStreetMap attribution (`PlaceDataAttribution`), since
  visit names and addresses come from the service's Geoapify lookups.

"Save as place" and "View on map / Move" open the pin editor
(`place-pin-editor.tsx`): create is a `POST`, edit a `PUT` with only the changed
fields (`placeUpdateBody`), since moving or resizing restarts the place's
presence. Labels come from `lib/location-format.ts`; places load through
`lib/places.ts`.

### `place-pin-editor.tsx`

The place pin editor (Phase 9), used by the location screen and by place
questions (`workbench/question-request-card.tsx`):
- `PlacePinEditor`: MapKit JS map with a fixed pin at the visual centre (the
  user moves the map under it), the radius as a circle that follows the centre,
  an optional dashed accuracy circle for the starting reading, a search box
  (Phase 11: `GET /api/places/search` near the map centre, on Enter or the
  button; results show the linked Geoapify / OpenStreetMap attribution, and a
  429 or 503 shows a message while the map and pin keep working), a
  name field, an optional address field and a 50–2000 m radius slider (step 25).
  The address (Phase 10) is filled by a picked result's `address`,
  seeded from a question's `query` or a saved place's address, and editable;
  when the pin moves more than `ADDRESS_DROP_M` (50 m) from where it was set,
  the field clears with "Keep it" to restore it (anchor rules in
  `lib/place-pin.ts`). A start with `query` and no
  centre searches and centres on the first result, listing the others. Editing a
  saved place says that moving or resizing restarts its arrivals and departures.
  When maps are unavailable (`/api/maps/token` 503, or MapKit fails to load) it
  says so and still saves the starting coordinate with the chosen name and
  radius; with no starting coordinate there's nothing to save.
- `PlacePinDialog`: the editor in a native modal, portalled to `document.body`
  so its form never nests in the question form.
- `VisitMap`: a read-only MapKit map with a marker and accuracy circle, or the
  OpenStreetMap embed when maps are unavailable.
- `PlaceDataAttribution`: "Powered by Geoapify · © OpenStreetMap contributors",
  linked.

MapKit loading lives in `lib/mapkit.ts`; search helpers in
`lib/place-search.ts`; seeding, changed fields and answers in
`lib/place-pin.ts`. `place-pin-editor.test.tsx` mounts the editor with maps
unavailable; `place-pin-search.test.tsx` mounts it on a fake MapKit to cover
the seed search, filling the address from a pick, the `near` bias, and the
rate-limited and unavailable messages.

## Bud repository views

`bud-machines-tab.tsx` polls the owner's inventory every five seconds
while visible to show each grant's mirror state and revision. Offline
states are labeled as last reported. `bud-content-screen.tsx` opens a
requested path from the service, including read-only historical versions,
and identifies missing paths in the selected version.

## Personal data consent

`bud-data-access.tsx` supplies shared machine choices, disclosure and batch review
for `data-screen.tsx` and the chat request card. The owner sees saved choices, pending
requests, affected automations and share counts. `data-sources.tsx` shows who can
resume reading and expands log rows with request and execution details.
`chat-data-context.tsx` loads the current Bud's access.

`bud-data-access.tsx` displays the Contacts review requirement in Bud
permissions. Owners can explicitly keep unreviewed access off without
selecting a machine. Remaining unreviewed Location and Health decisions
are service-only. The existing owner-scoped decision API is unchanged.

`bud-data-access.tsx` offers a separate save-places choice for each Bud's
selected Location machines. It clears the choice when access is removed.

`bud-data-access.tsx` explains that unreviewed Health, Location and
Contacts permissions need owner approval before reads resume.

## Application access and activity

`app-data-permissions.tsx` presents installation type, effective limits,
disabled sources, share impact, status, last use, revocation and scoped
history. `app-data-permissions.test.tsx` verifies the decision hash, warnings
and app activity filter. `data-screen.tsx` and `data-sources.tsx` share a
filtered request list. The owner can inspect counts, outcomes, timing,
policy, source and attribution independently of permission changes.
