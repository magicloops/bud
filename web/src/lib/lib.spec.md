# lib

Utility functions and shared helpers.

## Purpose

Provides common utilities for API communication, browser auth, route auth
redirects, model loading, terminal input/data handling, proxied web-view
contracts, theming, and class name management.

## Files

### `api.ts`

Compatibility re-export surface for older imports.

**Purpose**:
- Re-exports auth redirect helpers, transport helpers, auth API helpers, API types, terminal decoding, and message-id generation from the new split modules below
- Lets existing routes continue importing from `@/lib/api` while the web refactor migrates call sites toward narrower modules

### `transport.ts`

Low-level auth-aware browser transport helpers.

**Responsibilities**:
- `buildApiUrl()` / `buildAbsoluteApiUrl()` for same-origin and cross-origin API calls
- `apiFetch()` with `credentials: 'include'`
- `apiFetchJson()` with structured `ApiError`
- `readResponseErrorMessage()` for consistent browser mutation/load error extraction from JSON or text responses
- `createAuthEventSource()` for SSE plus post-close unauthorized checks
- Redirect-on-`401` behavior unless callers explicitly pass `redirectOnUnauthorized: false`

**Types**:
- `ApiRequestInit`
- `ApiError`

### `auth-redirect.ts`

Browser login redirect helpers.

**Responsibilities**:
- Normalize safe same-origin in-app redirect targets
- Preserve current pathname/search/hash when bouncing to `/login`
- Deduplicate browser redirects so reconnect loops can detect an in-flight auth redirect
- Accept either app-relative paths or same-origin absolute URLs and collapse everything else to `/`

### `auth-redirect.test.ts`

Node-runner coverage for the lowest-risk browser auth redirect helpers.

**Coverage**:
- internal relative path preservation
- protocol-relative and cross-origin redirect rejection
- same-origin absolute redirect normalization
- login URL construction with encoded redirect targets

### `auth-api.ts`

Authenticated browser session/profile calls.

**Exports**:
- `fetchCurrentUser()` - normalized `/api/me` loader helper returning `ApiCurrentUser | null`
- `updateCurrentUserProfile()` - `PATCH /api/me/profile`

### `api-types.ts`

Shared browser API types plus narrow response normalization helpers.

**Types**:

| Type | Description |
|------|-------------|
| `ApiInstallClaimCreated` / `ApiInstallClaim` | `POST /api/device-install-claims` (`install_claim_id`, `expires_at`, `install_command`) and its poll (`status: pending \| redeemed \| expired`, `redeemed_machine_id`, `grant_bud_id`) |
| `ApiBud` | The agent Bud: `bud_id`, `name`, `accent_color`, `default_model` / `default_reasoning_effort` (null = service default), `created_at`, `default_machine_id` (null with no machine) and `machines` (its grants, default first, each `ApiBudMachine` = `ApiMachine` + `is_default`). No device facts of its own |
| `ApiProxiedSiteShare` / `ApiShareDataAccess` / `ApiProxiedSiteSharesResponse` / `ApiCreateShareResponse` | Share links for a web view: a share (no token; `landing_path`; `state`: `active`, `used_up`, `suspended`, `expired`, `revoked`; `expires_at` null when it never expires), the app keys a guest could read through, the list response (owner-visible `machine_name`, every link that can still be revoked, then recent ended ones, with `live_count`, and `other_web_views`: `ApiSharedWebView`, other web views of the same app with live links), and the create response, the only one with the `link` |
| `ApiMachine` / `ApiMachineInventoryEntry` | A device running the daemon: `machine_id`, `name`, `os`, `arch`, `version`, `tags`, `capabilities`, `status`, `last_seen_at`, `created_at`; the `GET /api/machines` inventory adds `bud_ids` |
| `ApiThread` | Thread response (id, title, `terminals`, stored/effective model selection). `terminals` is present on list, `/open` and owner-feed rows and absent on mutation responses; `has_terminal_session` / `session_state` / `session_id` are gone |
| `ApiThreadTerminal` | One live terminal on a thread row: `session_id`, `handle` (`t1`, `t2`, …), `label`, `state`, `is_default`, `machine_id` (where it runs) |
| `ApiTerminal` / `ApiOpenTerminalResponse` | `GET/POST /api/threads/:threadId/terminals[/:sessionId]` bodies (`ApiThreadTerminal` plus thread, cwd, size and timestamps; open adds `created`) |
| `ApiTerminalLimitReached` | The `409` body from opening a terminal at the per-thread cap (`limit`, `open_terminals`) |
| `ApiMessage` | Message response (`message_id`, `client_id`, role, content) |
| `ApiMessagePage` | Cursor-paged thread transcript window with `{ messages, page }` |
| `ApiAgentEnvironment` | Optional `machines[].cli_available` reports compatibility on a connected machine. Client-safe Bud environment snapshot: `mode` (`normal`, `machine_offline` or `no_machine`, following the default machine), `machine_id`, `machine_status`, `reason`, the granted `machines`, plus terminal, web-view, and user-question tool availability |
| `ApiCreateMessageResponse` | Message-create response with canonical message fields plus optional `agent` startup metadata such as mode, machine status, and stream cursor |
| `ApiAgentState` | Current in-flight agent snapshot with `stream_cursor`, environment, `pending_tool.client_id`, `pending_tool.started_at`, model-facing `pending_tool.args` for terminal tools (`terminal.wait` carries `until?`), `waiting_for_user` and `waiting_for_terminal` phase support, `draft_assistant.client_id`, `draft_assistant.started_at`, `draft_reasoning`, optional `context_budget`, and optional runtime-only `last_error` |
| `ApiDraftReasoning` | Visible in-flight provider reasoning segment from `/agent/state.draft_reasoning`, keyed by `client_id` for reconciliation with persisted `role: "reasoning"` rows |
| `ApiAgentLastError` | Runtime-only non-cancel agent failure snapshot from `/agent/state` with stable code, sanitized message, retryability, and timestamp |
| `ApiContextBudget` | Browser-visible context budget snapshot for the current conversation since the latest compaction checkpoint, including hard model window, Bud usable context window, output reserve, usable input window, compaction-threshold usage, authoritative estimate basis, message/tool-schema token split, an additive per-category `breakdown` (`ApiContextBudgetBreakdownEntry[]`, summing to heuristic message + tool-schema composition, independently of the provider-anchored primary total) and `compaction_count`, provenance (`source`, `phase`, `turn_id`, `checked_at`), optional provider usage diagnostics, confidence, and unknown/failure states |
| `ApiModelContext` (+ `ApiModelContextMessage`, `ApiModelContextBlock`, `ApiModelContextSource`) | `GET /api/threads/:id/model-context`: the exact canonical conversation the next request carries, with per-message provenance and token estimates, tools, compaction boundary, prompt scope/version, and the budget snapshot |
| `ApiAgentCompactionStartEvent` / `ApiAgentCompactionDoneEvent` / `ApiAgentCompactionFailedEvent` | Agent SSE activity markers for automatic context compaction, including token counts, phase/reason, checkpoint id on success, optional post-compaction `context_budget`, the optional persisted `role: "compaction"` `message` row on success, and sanitized failure metadata |
| `ApiCurrentUser` | Authenticated user/session/profile payload from `/api/me` |
| `ApiUpdateProfileInput` | Username update payload for `/api/me/profile` |
| `ApiDeviceAuthFlow` / `ApiDeviceAuthApproval` | Device-claim browser contracts: the public flow has `approved_machine_id`; approval returns `{ machine_id, bud_id \| null }` |
| `ApiFileSession` / `ApiOpenThreadFileResponse` | File-viewer session (`machine_id`) and thread-open response contracts |
| `ApiProxyTransport` | Browser-visible proxy data-plane availability and health summary |
| `ApiProxiedSite` / `ApiProxiedSiteListResponse` | Durable machine-owned proxied-site contracts (`machine_id`), including separate HTTP proxy and WebSocket/HMR transport readiness |
| `ApiThreadWebView` / `ApiThreadWebViewResponse` | Current thread web-view attachment contract (`machine_id`) |
| `ApiViewerGrantResponse` | One-time hosted-auth bootstrap URL for private proxied sites |
| `ApiAskUserQuestionsRequest` / `ApiAskUserQuestionsResponseInput` / `ApiAskUserQuestionsToolResult` | `ask_user_questions` prompt, response, and completed tool-result contracts, including the `place` kind (`ApiAskUserQuestionPlace`; answer `{ kind: "place", name, latitude, longitude, radius_m, address? }`, plus `place_id`/`operation` once saved) |

**Capability Normalization**:
```typescript
export function normalizeCapabilities(caps: unknown): {
  sessions: boolean
  terminal: boolean
} | null
```

Safely extracts the behavior-oriented capability fields the browser actually cares about from the API response. tmux identity/version details are no longer surfaced in the normal browser contract.

Tool transcript note:
- transcript rows still expose generic `metadata: Record<string, unknown>`, and completed canonical tool, reasoning, and assistant work rows may now include additive work metadata such as `turn_id`, `started_at`, `finished_at`, `duration_ms`, and `duration_source` inside that metadata object
- terminal tool rows and live pending-tool snapshots expose the effective `wait_for` value so clients can detect settled waits without elapsed-time heuristics
- web-view tool rows may expose a `web_view` runtime payload instead of
  terminal `output`/`readiness` fields
- message-create responses may expose `agent.mode: "machine_offline"` (or `"no_machine"`) and `agent.stream_cursor` so routes can treat a send to a Bud whose machine is offline as a successful assistant turn rather than a failed submit
- user-question pending tool rows expose normalized `ask_user_questions_request_v1` payloads, and completed rows may expose `ask_user_questions_tool_result_v1` Q/A summaries
- provider reasoning can arrive as live `agent.reasoning_*` events and persisted `role: "reasoning"` messages; reasoning rows are display-only and should not be treated as assistant final answers or notification previews
- `/agent/state.last_error` is UI/runtime status only; it is not a transcript row and should be rendered through route-owned error state rather than the timeline

### `bud-machine.ts`

"This Bud's default machine": the one place the UI turns a Bud into device facts.

- `defaultMachine(bud)`: the machine named by `default_machine_id`, or null
- `budStatus(bud)`: `online` when the default machine is; a Bud with no machine is `offline`
- `budStatusesFromMachines(buds, machineStatuses)`: live status per Bud id from
  live status per machine id (each Bud takes its default machine's); used by
  `BudStatusProvider`. Buds with no live presence are left out
- `machineStatus(machine, live)`: one machine's status, live presence when seen, else the loaded row's
- `MachineStatus`, `BudMachines` types

`bud-machine.test.ts` covers default-machine facts, the no-machine case, and
one machine's presence reaching every Bud whose default it is, and live
presence taking precedence over a loaded row.

### `threads-api.ts`

Calls for one thread: `getThread(threadId, init?)` (`GET /api/threads/:thread_id`),
`forkThread(threadId, creationKey)`
(`POST /api/threads/:thread_id/fork` with `{ creation_key }`, returning
`ApiForkThreadResponse`: `{ thread_id, thread }`),
`listStartedThreads(threadId, init?)` (`GET /api/threads/:thread_id/started`,
returning `ApiStartedThreadsResponse`: the threads this thread's agent started,
listed or not, each an `ApiStartedThread` = thread row + `state`
(`ApiStartedThreadState`) + `started_count`) and
`setThreadListed(threadId, listed)` (`PATCH /api/threads/:thread_id/listed`
with `{ listed }`, returning the thread).

Every `ApiThread` (list, detail, `/open`, owner feed, mutation responses)
carries `forked_from_thread_id`, `created_by_thread_id` and `listed`; they are
required fields. `ApiBud` carries `cloned_from_bud_id` and `listed`.

### `bud-content-api.ts`

Calls for a Bud's own content (`/api/buds/:bud_id/content…`): `getBudContent`,
`getBudContentFile(budId, path, commit?)`, `saveBudContent(budId,
expectedCommit, changes, summary?)`, `getBudContentLog(budId, { before?,
limit? })`, `getBudContentCommit`, `restoreBudContent(budId, commit,
expectedCommit)`. `isStaleContentError` recognises `409 stale_commit` (the
content changed; nothing was written). `describeBudContentError` gives plain
words for these routes' codes and otherwise defers to `describeApiError`, so a
refusal's own `message` is shown as sent. Types (`ApiBudContent`,
`ApiBudContentCommit`, …) are in `api-types.ts`.

### `bud-content.ts` / `bud-content.test.ts`

Pure helpers for the content page: `skillNameProblem` (lowercase letters,
digits and single hyphens, at most 64, not already used) and
`skillFileProblem`, `skillFilePath` / `pathInSkill`, `skillTemplate` (the
`name` and `description` frontmatter every skill needs), `changeActorLabel`,
`diffLines` (a unified diff from its first `@@`, each line tagged),
`budContentHref(budId, commit?)`, and `budPatchResult(payload)` (what a
settled `bud_apply_patch` tool row changed, else null).

### `buds-api.ts`

The calls for Buds, machines, grants and install claims, in one place:
`listBuds`, `loadBudsForRoute(budId, init?)`, `createBud`, `updateBud` (`UpdateBudInput` includes `listed`), `cloneBud(budId, creationKey)`, `deleteBud`, `grantMachine(budId, machineId, { is_default? })`,
`removeGrant`, `listMachines`, `deleteMachine`, `createInstallClaim(budId | null)`,
`getInstallClaim`. `describeApiError(error, fallback)` turns a failed call into
copy: the service's `message` when it sends one, plain words for the known
codes (`bud_not_found`, `thread_not_found`, `machine_not_found`, `grant_not_found`, `invalid_bud*`),
else the fallback with the code.

`loadBudsForRoute` is the `/$budId` loader's read: `GET /api/buds`, and only
when the route's Bud is not among them, `GET /api/buds?include_unlisted=true`
to find it (a Bud an agent created is unlisted). It returns the listed Buds
plus that one Bud, never the other unlisted ones, and throws "Bud not found"
when the Bud is in neither. `buds-api.test.tsx` (render runner, for the `@/`
alias) covers the three cases and the request count.

### `agent-message-metadata.ts`

Typed accessors over `ApiMessage.metadata` for service-stamped agent fields
(design/web-agent-work-collapse.md): `getTurnId`, `getSegmentKind` (absence ⇒
`final`, the wire-compat default shared with mobile),
`isIntermediateAssistantMessage`, `getMessageTiming` (non-null only for
`duration_source: "service_wall_clock"` with parseable bounds — never
estimates for legacy rows), `getToolName` (structured `tool_payload.tool` only). Tested in `agent-message-metadata.test.ts`.

### `agent-work-duration.ts`

`formatWorkDuration` formats service-owned totals (`42s`, `1m 28s`).
Artifact interval aggregation and legacy tool-duration fallback are removed from
the top-level label. Individual message timing accessors remain available.
`ApiTurnTiming` and optional message-page/state fields carry settled turn totals;
validation/merging live in `features/threads/turn-timing.ts`.

### `relative-time.ts`

`formatRelativeTimestamp(iso, nowMs?)` — coarse "3 hours ago" labels for
transcript timestamps (minute/hour/day/month/year steps, "just now" under
a minute, empty string for unparseable input, clock-skew safe). Not
live-ticking; rendered on demand (hover). Tested in
`relative-time.test.ts`.

### `route-auth.ts`

Route-level auth helpers shared across loaders and authenticated screens.

**Exports**:
- `toLoginRedirect(pathname, search?, hash?)` - TanStack Router redirect object targeting `/login`
- `useRequireAuthenticatedUser(currentUser)` - runtime browser redirect helper for routes like `/settings`

### `models.ts`

Shared model-list loading for workbench routes.

**Exports**:
- `ModelInfo`
- `ReasoningLevel`
- `ReasoningOption`
- `getSelectedModelInfo(models, selectedModel)`
- `getReasoningOptionsForModel(models, selectedModel)`
- `getDefaultReasoningForModel(models, selectedModel)`
- `normalizeReasoningForModel(models, selectedModel, currentReasoning)`
- `useAvailableModels(budId?, refreshKey?, preferredModel?)`
- `isLocalModel(id)` recognizes machine-local and DS4 selections. A missing local selection survives catalog refreshes so recovery requires explicit replacement. A catalog from another Bud is never shown.

**Behavior**:
- Loads `/api/models` globally or `/api/models?bud_id=...` for Bud-scoped
  workbench routes
- Starts the selection on the response's `default_model` (for a Bud, its
  default model). `refreshKey` (the new-thread page passes the Bud's saved
  default) refetches when it changes; the selection then follows the new
  default unless a different model was chosen. Covered by `models.test.tsx`
- Consumes catalog-backed product models directly
- Consumes machine-local model metadata (`request_mode`, `compatibility`, and
  `source: { kind: 'bud_local', machine_id }`; ids are `machine-local:<machine_id>:<served id>`) without exposing endpoint or compatibility-mode selectors
- Consumes ds4's catalog-backed `ds4_responses_reasoning_effort` metadata so
  the normal reasoning selector can show `Fast` and `Thinking` without a
  provider-specific browser request field
- Consumes usable-context policy fields (`usable_context_window_tokens`,
  `reserved_output_tokens`, and `usable_input_window_tokens`) without
  recomputing budget thresholds client-side
- Preserves an existing selection when possible
- Tracks `service_default_model`, falls back to `default_model` or the first available model, and exposes `default_reasoning_effort`
- Exposes per-model reasoning options and defaults so routes do not hardcode provider behavior
- Normalizes stale reasoning selections to the selected model's default level

### `messages.ts`

Small message helper module.

**Exports**:
- `generateMessageClientId()` - browser UUIDv7 generator for optimistic/new-thread sends

### `file-paths.ts`

Conservative parser for user-clickable file references in rendered assistant
Markdown and Markdown file previews.

**Exports**:
- `parseFilePathCandidate(input, sourceSurface)` - returns a relative or absolute POSIX path candidate with optional line/column metadata or `null`
- `FilePathCandidate` - parsed path union plus source surface (`markdown_link`, `inline_code`, or future `plain_text`)
- `OpenFileCandidate` / `OpenFileSource` - click payload sent to the thread file-open route
- `filePathCandidateDisplayPath(...)` and `toOpenFileCandidate(...)` - helpers for renderer labels and source-stamped open payloads

**Behavior**:
- accepts relative file-like paths, leading `./`, known file names such as `README`, and known source/doc extensions
- accepts high-confidence absolute POSIX paths such as `/Users/adam/bud/README.md` when they have file-like signals
- parses `:line`, `:line:column`, and `#Lline` / `#Lline-Lend`
- rejects app-like slash paths, home, parent traversal, Windows/backslash, URL, email, NUL, directory, and low-confidence non-file forms

### `file-paths.test.ts`

Node-runner coverage for accepted relative and absolute POSIX paths,
line/column extraction, and unsafe/false-positive rejection.

### `terminal-data.ts`

Terminal-history/output decode helpers.

**Exports**:
- `createTerminalStreamDecoder()` - stateful UTF-8 decoder for streamed
  `terminal.output` chunks. Uses one `TextDecoder` in `{stream: true}` mode per
  SSE connection so a multi-byte code point split across chunk boundaries
  (service chunks output at ≤16 KiB byte boundaries) decodes correctly. Reports
  raw decoded byte length per chunk for offset tracking. Callers must `reset()`
  on `term.reset()` and when a new SSE connection opens.
- `decodeTerminalData(data)` - one-shot base64 → binary → UTF-8 text for
  self-contained payloads (byte-tail history fallback only; never for streamed
  chunks)

### `terminal-data.test.ts`

Node-runner coverage for one-shot decode, split-code-point reassembly across
streamed chunks, byte-length reporting for withheld partial code points, reset
semantics, and invalid-base64 tolerance.

### `terminal-input.ts`

Browser-terminal input translation helpers.

**Responsibilities**:
- Detect whether the browser is on a Mac-like platform for shortcut precedence
- Translate supported keydown events into explicit terminal byte/text intents
- Preserve browser-native copy/paste shortcuts instead of pretending to support full terminal modifier forwarding
- Build explicit paste intents from clipboard text
- Log unsupported modifier/composition cases in development so phase-1 omissions are visible

**Supported terminal actions**:
- Printable text
- `Enter`, `Tab`, `Backspace`, `Escape`
- Arrows, `Home`, `End`, `PageUp`, `PageDown`
- Raw `Ctrl+A` through `Ctrl+Z`
- Multiline paste text

**Exports**:
- `detectTerminalInputPlatform()` - `mac` vs `non-mac` shortcut precedence
- `translateTerminalKeydown()` - keydown to terminal/browser/unsupported intent translation
- `createTerminalPasteIntent()` - clipboard text to explicit paste intent
- `logUnsupportedTerminalKeydown()` - dev-only unsupported key logging
- `logUnsupportedTerminalComposition()` - dev-only IME/composition logging

### `claim-mobile-handoff.ts`

Hosted-claim callback helpers for native/mobile app handoff.

**Responsibilities**:
- Parse `/devices/claim/$flowId` search params for `source=ios`, `mobile_callback_url`, and `mobile_error_callback_url`
- Validate candidate callback URLs against the allowlisted prefixes from `VITE_MOBILE_CLAIM_CALLBACK_ALLOWED_PREFIXES`
- Normalize whether mobile callback mode is active for the hosted claim route
- Build final success and error callback URLs while preserving any existing callback query params

**Exports**:
- `parseClaimMobileHandoff(search)` - normalized mobile-callback state for the claim route
- `buildClaimSuccessCallbackUrl(baseUrl, payload)` - appends `flow_id`, and `bud_id` when a Bud can use the claimed machine
- `buildClaimErrorCallbackUrl(baseUrl, payload)` - appends `flow_id`, `error`, and optional `error_description`

### `auth-client.ts`

Better Auth React client configuration.

**Responsibilities**:
- Creates the Better Auth client for the web app
- Points auth actions at an absolute `/api/auth` URL
- In proxy-mode local dev, derives that absolute URL from `window.location.origin`
- In cross-origin mode, uses `VITE_API_BASE_URL`
- Installs the OAuth Provider client plugin so hosted auth pages automatically include Better Auth's signed `oauth_query` when starting social sign-in or consent/continue requests
- Powers OAuth entrypoints for `/login` and `/auth/mobile`

### `oauth-provider.ts`

Hosted OAuth Provider helpers for app-served mobile auth pages.

**Responsibilities**:
- Detect Better Auth signed OAuth queries from `window.location.search`
- Parse mobile-OAuth request details such as `client_id`, `redirect_uri`, requested scopes, and `prompt`
- Build a safe authorize-resume URL that drops the consumed `login` prompt before sending an already-authenticated browser back to `/api/auth/oauth2/authorize`
- Format first-party scope labels for the hosted login and consent UIs

**Exports**:
- `getSignedOAuthQuery(search)` - returns the raw Better Auth signed query string when present
- `getOAuthRequestDetails(search)` - normalized request details for hosted mobile login/consent pages
- `hasOAuthPrompt(prompt, value)` - prompt inspection helper
- `formatOAuthScopeLabel(scope)` - user-facing scope label helper

### `theme-colors.ts`

Color manipulation for bud-specific theming.

**OKLCH Parsing**:
```typescript
function parseOklch(color: string): { l, c, h } | null
```

Parses `oklch(0.70 0.25 330)` format.

**Color Utilities**:

| Function | Purpose |
|----------|---------|
| `getMutedColor(color, factor)` | Reduce chroma (saturation); non-oklch input passes through unchanged |
| `resolveCssVar(variable)` | Resolve CSS variable to computed value |
| `deriveBudPalette(color)` | Generate vibrant/muted/soft variants |
| `pickNextAccentColor(taken)` | First palette color (palette order) with the fewest uses |
| `withFallbackAccentColors(buds)` | Assign missing `accent_color`s positionally by creation order (`created_at`, `bud_id` tiebreak), skipping persisted colors; input order preserved |
| `BUD_ACCENT_GRAY` / `BUD_ACCENT_PRESETS` | Preset-only neutral (`oklch(0.72 0.02 270)`) and the picker's preset list (`DEFAULT_AVATAR_COLORS` + gray); gray is never auto-assigned |
| `accentColorForHue(hue)` | Custom accent at the palette's fixed L/C (`BUD_ACCENT_LIGHTNESS` 0.70, `BUD_ACCENT_CHROMA` 0.23): `oklch(0.70 0.23 <hue>)`, hue wrapped to 0–359 |
| `getOklchHue(color)` | Hue of an oklch string, or `null` |

**Default Avatar Colors** (`DEFAULT_AVATAR_COLORS`): 5 oklch swatches — pink,
orange, cyan, purple, green. MUST stay identical (colors and order) to
`BUD_ACCENT_PALETTE` in `service/src/bud-accent.ts`, which applies the same
first-free-in-creation-order rule: the service persists a palette color at
claim time and resolves legacy NULL rows the same way, so client and server
always agree on a Bud's color. `GET /api/buds` never returns a NULL accent; the
web copy covers the `PATCH /api/buds/:budId` response, which returns the stored
value.

Accent fallbacks are positional by **creation** order (first Bud pink, second
orange, …), keyed on the Bud (`bud_id`, `created_at`), never by index in the
bud list: the list was once ordered by `last_seen_at`, which moved with every
heartbeat, so list-index colors reshuffled between navigations
(`debug/bud-accent-color-flips-between-chats.md`).

**Palette Generation**:
```typescript
deriveBudPalette(color) → {
  vibrant: color,                      // Full saturation
  muted: getMutedColor(color, 0.85),   // 85% chroma
  soft: getMutedColor(color, 0.7)      // 70% chroma
}
```

### `theme-colors.test.ts`

Node tests: `pickNextAccentColor` palette walk, `withFallbackAccentColors`
creation-order assignment (list-order independent, persisted colors kept), and
`accentColorForHue`/`getOklchHue` formatting + round trip.

### `build-info.ts`

Build identity: `buildDescribe()` returns the `__BUD_WEB_BUILD__` constant
(git `describe --tags --long --always --dirty`, baked by Vite `define` in
`vite.config.ts`; "unknown" outside a Vite build, e.g. node-run tests), and
`shortBuildVersion()` reduces it to the release-tag prefix (`v0.1.13`) or
passes non-tag strings through. Rendered by the command composer's build tag
(left of the model selector) and logged at boot in `main.tsx`.

### `build-info.test.ts`

Node tests: tag extraction (plain/dirty/zero-distance), non-tag passthrough
(bare SHA, "unknown"), and the no-Vite fallback guard.

### `utils.ts`

General utilities.

**Class Name Utility**:
```typescript
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
```

Combines:
- `clsx` - Conditional class names
- `twMerge` - Deduplicates Tailwind classes

**Usage**:
```typescript
cn('text-red-500', isActive && 'font-bold', className)
// Properly merges Tailwind utilities
```

## Dependencies

| Import | Purpose |
|--------|---------|
| `better-auth/react` | Better Auth browser client |
| `@better-auth/oauth-provider/client` | Signed OAuth Provider query propagation for hosted auth pages |
| `uuid` | UUIDv7 message `client_id` generation |
| `clsx` | Conditional class names |
| `tailwind-merge` | Tailwind class deduplication |

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `VITE_API_BASE_URL` | Optional API server URL for cross-origin |
| `VITE_API_PROXY_TARGET` | Vite dev proxy target for `/api/*` and `/.well-known/*` |
| `VITE_MOBILE_CLAIM_CALLBACK_ALLOWED_PREFIXES` | Comma-separated allowlist of hosted mobile-claim callback prefixes |

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Durable invocation additions

`ApiAgentInvocation` and `ApiPendingQuestion` describe optional owner-scoped `/agent/state` database snapshots. A `needs_review` invocation carries optional `review: { action_count, used_terminal }`. `ApiCreateMessageResponse` accepts queued admission and an optional stream cursor; absence of durable fields preserves older-service behavior.

`ApiAgentState.pending_data_requests` describes durable app-permission prompts,
including stable request/turn/call/client identity and public proposal summary.
An explicit empty array means no pending app permission remains.

`ApiAutomationDefinition`, `ApiAutomationProposal` and
`ApiPendingAutomationRequest` describe immutable activation reviews and their
durable invocation identity. `ApiAgentState.pending_automation_requests` is
optional for older services; an explicit empty array clears pending reviews.

`ApiBootstrapSelection`, `ApiBootstrapProposal` and `ApiPendingBootstrapRequest`
describe the separate existing-contact review, including frozen member/group
counts, selection and resulting bootstrap receipt. They omit activation-only
fields. Optional `ApiAgentState.pending_bootstrap_requests` supports cold recovery;
an explicit empty array clears that review kind independently of activation.

`ApiAutomationProposal` accepts additive optional `review_operation` (create/update)
and nullable `destination_thread_title` for explicit replacement/destination review.
Older service/snapshot payloads remain valid.

Automation definitions add `model_mode` and nullable `origin_thread_id`.
`ApiAutomationModelResolution` describes current model/reasoning/source/warning;
proposal details optionally include it. `ApiThread.model_warning` carries the
server's saved-model fallback explanation. These are owner-facing projections,
not persisted warning flags or permission changes.

## Agent activity DTO

`api-types.ts` exports `ApiOutputActivity` and exposes `ApiAgentState.output_activity`
for runtime spinner suppression. Its optional `tool` (`ApiToolWriting`: `name`,
`bytes`, `started_at`) names the tool call being written during `working`. The activity is independent of draft lifecycle;
see [contract](../../../design/assistant-output-activity.md).

## Browser waiting metadata

`ApiAgentState.pending_browser_waits` is an optional collection of turn/invocation
identity plus the original pending-tool envelope. Older services may omit it.

### `thread-order.ts` / `thread-order.test.ts`

Shared thread comparator uses persisted `last_conversation_at`, creation and ID
(descending), never intermediate activity. Partial local summaries fall back to
creation. `latestConversationAt` preserves newer timestamps across stale snapshots
and partial patches. Tests cover activity noise, completion, ties and stale merges.
`ApiThread` carries the ordering timestamp through canonical API responses.

`ApiMessage` accepts structured `tool_payload` and `presentation`. Tool-name lookup
uses only the structured payload. Locally synthesized pending rows share that
shape; historical normalization belongs to the service. Null payloads and missing
names remain unknown without client-side JSON-content or metadata fallbacks.

### `automation-schedule.ts`

Weekday labels, device-timezone default schedule and `describeSchedule` /
`describeTrigger` text ("Weekdays at 08:30 (America/Los_Angeles)") shared by the
automations page and review summary. `describeLocationTrigger` names places
from an ID-to-name map ("When you arrive at Home", "a deleted place" for unknown
IDs). Types live in `api-types.ts` (`ApiAutomationSchedule`,
`ApiAutomationTrigger`, `ApiPlace`). Tested in `automation-schedule.test.ts`.

### `places.ts`

`usePlaces(enabled, refresh)` loads `/api/data/places` and returns the places
and an ID-to-name map.

### `data-sources.ts`

Types for `GET /api/data/sources` and the text for a source card: stored counts in a fixed
order, a phone's reported iOS permission and whether it needs attention, who can read, and
the off note. `webAccessSteps` lists what is left for a source request as far as
the web can tell (`turn_on`, covering the switch and the agent's permission, then
`continue_on_phone`); `sourceRequestPurpose` and `sourceRequestClosedLine` are the card's
two sentences. For the access log (plan
phase 3) it has the types for `recent_access`, `GET /api/data/access` and source changes, and
their wording: who read (`accessActorName`), one actor's week (`accessGroupLine`), what was
read (`accessOperation`), what came of it (`accessOutcome`) and a change as a sentence
(`sourceChangeLine`). Tested in `data-sources.test.ts`.

### `location-format.ts`

Visit labels shared by the location screen:
- `visitTitle` (saved places first; then a likely place only within the
  visit's accuracy, with a 50 m floor; else street, city or coordinates);
- `visitNearby`, `visitDuration`, and `dayWindow` (local-midnight bounds).

Tested in `location-format.test.ts`.

### `mapkit.ts`

MapKit JS for the pin editor and visit map (Phase 9). `loadMapKit()` first
requests `/api/maps/token?origin=<page origin>`; a 503 resolves null ("maps
aren't set up on this server", cached for the page), otherwise it loads
`mapkit.core.js` (`map`, `annotations`, `overlays`; MapKit only draws maps,
search is `place-search.ts`) from Apple's CDN once and initialises it
with an `authorizationCallback` that fetches a fresh token when MapKit asks.
`useMapKit()` exposes `loading | ready | unavailable | error`. Declares the small
part of the MapKit API used (no published types installed).

### `place-search.ts`

Pin-editor search through the service (Phase 11, Geoapify, whose results may
be stored): `PlaceSearchResult` / `PlaceSearchResponse` for
`GET /api/places/search`, `placeSearchPath` (2–200 characters, `near` = map
centre), `placeSearchLabel` (a named place over its address, or the address
alone) and `placeSearchErrorMessage` (429 rate limit, 503 unavailable or
failed, 400 short query). Tested in `place-search.test.ts`.

### `place-pin.ts`

Map-free pin-editor logic: radius limits, `pinCenter` (an unmoved pin keeps
the exact starting coordinate), `placeCreateBody`, `placeUpdateBody` (only
changed fields; a coordinate within ~0.1 m isn't a move), `restartsPresence`,
the place question's `placeAnswer`, `placeQuestionStart` and
`placeQuestionTitle`, `placeErrorMessage`, and `regionSpan`. Addresses (Phase
10): `AddressState` keeps the field's value, its anchor and a dropped value;
`startAddress`, `addressAtPin` (anchors an unanchored address, clears it past
`ADDRESS_DROP_M` = 50 m), `addressAtResult` (a picked result fills and
anchors; the seed search only anchors), `typeAddress` (re-anchors at the pin)
and `keepAddress`. Create bodies and answers carry a non-empty address; update
bodies send it when it changed and always with a move (kept, or null), because
the service clears an address omitted from a move of more than 50 m. Tested in
`place-pin.test.ts`.

## Web view listener availability

`ApiProxiedSite.listener_state` carries running, stopped or unknown availability independently of site authorization. Missing reports render as unknown.

## Bud grant state

`api-types.ts` includes optional `ApiBudMachine.mirror` with state and a
nullable commit. This is the public projection of the grant report.

## Per-Bud permissions

`data-sources.ts` models source readers, Bud decisions, grant selections and
request attribution. `defaultSelection` honors saved choices even if the last
selected grant was removed. `budDecision` binds the selected grant IDs to the
review shown by the client. `data-sources.test.ts` covers the selection rules.

`data-sources.ts` carries `can_save_places` in the owner review and serializes
it only for Location settings. `data-sources.test.ts` covers the default
and explicit opt-in.

The access DTOs in `data-sources.ts` include grouped sources, optional
policy version and the requesting machine for phone source reviews.
