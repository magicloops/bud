# Bud-owned browser viewer

Temporary production `browser-media` console diagnostics in `media.ts` and
`stream-canvas.ts` report the first three frame receives/presentations, slow
decode/draw/ACK stages, payload lengths/formats and fixed close reasons. Each
canvas connection emits at most 24 events, reserving four slots for terminal
evidence. Connection UUIDs are diagnostic IDs, not viewer credentials. No page
data, URLs, target/document/frame/focus/control tokens or arbitrary exceptions
are printed. These records add no network requests and do not change pixels,
input, credit, authorization or reconnect behavior. Reload the deployed shared
web build on desktop/mobile to collect them; native rebuild is unnecessary.
See [production media investigation](../../../../debug/production-browser-media-delivery-stall.md).

Shared workbench/standalone authenticated viewer for an owner/thread/Bud browser session. Session
IDs identify resources, never grant access. Service routes reauthorize reads,
control, input and media; private input is not a transcript event.

- `media.ts`: bounded imperative canvas/socket lifecycle and frame acknowledgement;
  frame bodies stay outside React and conversation state.
- `controls.tsx`: takes the session's `budId` (conversation link) and `machineId` (browser settings and lifecycle; hidden without one). Persistent Take control/Return and More toolbar, contextual page/window options, keyboard-trapped desktop popover/mobile sheet and on-demand browser settings. It delegates authority to the mounted viewer.
- `controls.test.tsx`: capability hiding, passive menu navigation, exact target selection, management reader lifetime, tab-close confirmation and Escape/Tab/outside focus behavior.
- `viewer.tsx`: control status, explicit take/return/release, target selection and
  bounded serial input. Remounts by owner/session; uncertain input is not replayed.
  Known control failures display actionable text and the canonical code/operation;
  unknown response bodies are not displayed.
- `pane.tsx`: owner/thread-visit-local discovery and open context. One serial
  event-driven inventory observer on a shared visit-owned state feed
  plus canonical live handoff events; initial history/inventory
  seed a reveal baseline. Only new handoff IDs reveal once. Inventory changes keep the session available without opening the pane. Polls and replay respect dismissal,
  obsolete fetches cannot select a browser in another visit.
- `pane-state.ts` / `.test.ts`: strict first-party identities and reveal deduplication.
- `pane.test.tsx`: mounted hook coverage for initial inventory, duplicate handoffs,
  explicit reopen and late responses after thread switch.
- `viewer.test.tsx`: mounted regressions for ownership/input fencing, passive fit,
  service proof recovery, automatic runtime ensure, late responses and native
  window controls. Mobile fixtures cover foreground-only ensure and suspension.
- `viewport-fit.ts` / `.test.ts`: bounded CSS dimensions, 150ms coalescing, one resize
  in flight plus the latest desired size; no automatic retry after uncertainty.

Metadata reconciles on state hints, reconnect, visible resume and explicit recovery;
there is no healthy periodic metadata GET.
Agent-only epoch changes retain the same passive media socket/canvas by default.
Private/paused transitions, generation changes, permission loss and network failure
still clear/reconnect. Viewport-fit cancellation remains epoch-bound. Mounted tests
cover continuity, handoff/private fencing and unchanged polls. Private control is restored only with a signed proof from the same mounted viewer; a
private-content revocation closes passive viewing. New attachments clear stale
connection/input state and must display fresh frames before enabling interaction.
Image decode/draw and one-frame socket credit
stay imperative; React receives only changed target/control status. Input queues
at most 16 gestures, bound to the displayed document/viewport; typing is cleared
on navigation, control loss and uncertain acknowledgement. Local Unicode/paste
input never enters chat or initializes from remote password values. Controller
renewal runs every five seconds. Explicit Close browser workspace supports
interrupted-session recovery. Basic page interaction only; no OS dialogs/passkeys.

Phase 2 is implemented; signed-in UI acceptance remains pending. See the main
[plan](../../../../plan/bud-owned-browser/phase-2-private-handoff.md).

## Workbench and viewport fitting (Phase 3a)

The Browser tab is separate from proxied Web view. Normal handoff links reveal it;
modifier clicks and the explicit separate-tab action retain the standalone route.
Desktop shares chat's split divider; narrow layouts use the existing peer panes.
The route remounts by authenticated owner/thread. Viewer identity survives metadata
polling and divider changes. Dismissal/tab switching unmounts only this viewer,
stops media/queued input and best-effort releases the exact override, yielding
authority to the agent. A late acquisition acknowledgement after unmount also requests release.

Fit is an explicit one-shot action. The private path uses advertised
`can_resize_viewport`, and measures the control-free surface. Bounds: width
240–2560 and height 160–2560 CSS px. Legacy view-only scales locally. Private resize uses the
existing private controller; input waits for a drawn frame matching target,
document and the returned viewport_id. Resize clears queued input/focus, waits
for current input/renewal, and preserves the media connection and lease. Failure
requires explicit reconnect; no uncertain gesture replay. Return keeps page size.
Frames and raw geometry remain outside conversation state. No image diffing yet.

The post-fit input fence (`resizeBlocked`) is mirrored into React state so the
keyboard textarea is disabled and the canvas shows a wait cursor while it holds;
the fence clears on every non-renew control transition and whenever media reports
`unavailable`, so a fit aborted by a media drop cannot swallow input after the
viewer re-takes control on a Bud that cannot fit (Phase 3u P1, mounted test).
Phase 3u P5 (stale `session` closure delaying recovery by one poll) did not
reproduce: a recovery ticket only exists after a control response, which requires
a non-null session that never reverts to null, `latestControl` is refreshed
before any poll tick, and the service ignores `revision` for `recover`; the
mounted guard asserts recovery on the first available poll.

See [Phase 3a](../../../../plan/bud-owned-browser/phase-3a-web-pane.md) for remaining
visual, accessibility and hosted-network acceptance.

## Failure lifecycle

Private media loss stops input and heartbeat immediately, with best-effort release
of the exact override and passive recovery. Input/resize failures take precedence over secondary
media failures; late renewals cannot clear the error or restore ownership. Metadata
failures also preserve the original error. Explicit control actions reset recovery
state. Locally rejected stale input does not revoke control. Mounted tests cover
unknown input with a late successful heartbeat and verify renewal stops.

## Full-pane overlay controls

The measured surface is absolutely positioned to fill the viewer. The toolbar and contextual options remain separate from
the capture surface. Options open only on explicit activation, with Escape/outside
dismissal, bounded scrolling and keyboard focus cycling. Handoff/status messages
are inline rather than permanent options-panel paragraphs. Menu content never determines remote
viewport geometry. Control replies preserve omitted handoff metadata; polling can
explicitly clear it. No media remount or fit is caused by toggling the menu.

## Negotiated screenshot quality

`hidpi_capture` on the daemon enables `can_capture_hidpi` metadata. New viewers
request pixel_ratio 1–2 in ACKs; relay sends it only to capable daemons and only
when every group viewer opted in. Mixed viewers use legacy JPEG; an enhanced
frame already in flight is withheld from a newly joined legacy viewer. Enhanced
frames use PNG (image_format), capped at 2560 per axis, 4M pixels and the existing
1.4M base64-character budget, reducing resolution for oversized captures. CSS
viewport/focus are unchanged. Canvas samples display density on ACK without React
frame state. Old-service/new-daemon and new-service/old-daemon keep legacy captures.

Desktop page clicks focus a visually hidden textarea outside the controls menu, so committed
text, paste and IME use the existing private-input queue without opening the menu.
Focus is synchronous with preventScroll and only taken while input is enabled.
No global keyboard capture; the bridge is disabled on control/media loss.

The toolbar occupies only its own pointer-active bounds. Options use an explicit
backdrop while open; ordinary viewing has no hover-open menu or full-page dim layer.

## Remote history back

The optional `history_navigation` daemon capability enables metadata
`can_navigate_history` and typed human input `{kind:"back"}`. The existing private
controller and frame checks apply. Chrome resolves its previous navigation entry;
empty history rejects with browser_no_previous_page. The bottom-left hover/focus
button is visible on touch and never changes the host web app's history. Navigation
clears queued input/focus; old daemons receive no new input variant.

Returning control remains an intentional action through the authorized viewer.
The mounted viewer exposes an explicit return action to chat using the same viewer
identity. A recoverable paused/private workspace can return without a preexisting
local controller: the click acquires first, then returns with the acquired revision.
Confirmed closed/missing sessions and unmount clear the action.
Busy/resize states disable it and duplicate clicks are fenced synchronously.
Obsolete visit responses remain ignored.


Agent-state viewers with `can_resize_agent_viewport` may explicitly Fit without
acquiring control. Any authorized live viewer is eligible; active REPL cells reject
busy. Both public/private fitting wait for matching drawn pixels with bounded
request/frame deadlines. Failures offer explicit retry, never a resize loop.


## Browser availability presentation

Runtime metadata distinguishes temporary disconnect, restart and logical close.
Visible open workspaces use ensure before reconnecting media. A 404 or logical
close stops recovery and clears sensitive state. Capture failure alone cannot
recreate Chrome or release private protection.

## Primary browser controls

The compact toolbar sits at the lower right with a safe-area bottom inset. Its
parent is transparent and borderless; individual buttons share compact
dimensions, header-style two-pixel black borders and offset shadows, with neutral options and Bud-accent
take/return actions. Desktop
options open upward; mobile keeps its bottom sheet. Status/error notices sit above
the page at the upper right, and the mobile keyboard fallback sits above the lower
left Back control to avoid overlapping the toolbar. All remain absolute overlays.
Human-control status lives in the toolbar; it does not add a standing explanatory
overlay over the page. Status overlays appear only for actual help, recovery or errors.
Take control is always reachable from the compact toolbar, including touch and
keyboard. A smaller Return to agent button uses the send button's opaque Bud-accent
fill, black text and offset shadow. It replaces Take control while this
viewer owns control, without a duplicate You have control label. Eligibility
uses current service capability/authority and runtime status; a passive viewer
cannot displace another viewer. Pending transitions disable duplicate actions.
`controls.tsx` hides unsupported actions and the page chooser for a single page.
Fit remains explicit, target selection uses existing input fences, and native Show
has its own explanatory detail. The toolbar has no pane-close button; hosted mobile
uses native Browser/Close chrome without a second title or dismissal button.

Browser settings lazily mounts the owner-authorized `BrowserLifecycle` reader.
Closing a thread's tabs requires a separate explicit confirmation; Stop/Reset keep
their acknowledged all-thread scope and revision ordering. Closing options disposes
that reader; subsequent entry reads current state. No new endpoint or authority is
introduced. Menu navigation does not resize, acquire/release, ensure or remount media.

Transient private media/control loss becomes a dismissible resolved notice after
fresh passive media arrives. Priority-two uncertain-input/resize failures remain
visible through passive success and late renewals; dismissal changes presentation
only. Safe diagnostic codes appear under Details. Failed view and passive Fit have
separate explicit retry actions; no mutation is replayed. Initial opening and native
inactive-cover copy do not describe remote authority as paused.

Retry view sits beside the control action in the lower-right toolbar with matching
border/shadow styling, rather than inside a separate notice card. It appears only
after media becomes unavailable while viewing passively, and is disabled during
busy recovery. Successful frame or empty-page delivery hides it again.

See [controls design and implementation evidence](../../../../plan/browser-streaming/browser-controls-redesign.md).

- `input-queue.ts` / `.test.ts`: coalesces adjacent pending wheels within wire/queue bounds, preserving direction, pointer and non-wheel ordering barriers. Scroll alone may rebase to newer same-document, same-size displayed frames.



Canvas CSS dimensions use the remote viewport, independently of image pixel
dimensions, so adaptive JPEG/PNG density changes cannot resize the visible page.
The daemon can choose legacy JPEG during wheel motion and restore negotiated PNG
after 250ms; the existing decoder handles both without remounting media.

- `media.test.ts`: JPEG/PNG switching keeps proportionally fitted CSS coordinates
  and one ACK per decoded/drawn frame, independently of bitmap pixel dimensions.

## Service restart recovery

Session metadata accepts optional `viewer_id` and returns `owns_control` after
owner authorization, checking the current auth-session/viewer lease rather than
persisted private state. Old clients may omit it; new clients tolerate its absence.
The viewer drops lost private authority without returning to agent,
and rejects pre-transition ownership snapshots. Disconnected passive media retries
every three seconds while viewing remains authorized; private and ended sessions
stop retries. Recovery controls appear on the empty canvas.

## Private recovery proof

The mounted viewer retains the service's `recovery_ticket` in memory and refreshes
it on successful renewal. Media/lease loss clears input but retains this proof;
state-feed reconciliation requests `recover` once the same browser is available.
Restoration uses a fresh private lease and fresh media, never replays gestures or
returns the agent. A lost recovery response can be retried idempotently. Explicit
pause/return/close, input/resize uncertainty, ended sessions and unmount discard
the proof. A different tab or reload still requires explicit takeover. Older
services without tickets retain manual recovery. No ticket goes in URLs or chat.

## Inline waiting actions

`BrowserWaitActionsContext` shares the mounted viewer's return callback, error and
thread-scoped Stop action with waiting chat rows. It adds no controller, heartbeat,
media subscription or polling loop. Another session/viewer cannot use the callback.
Errors stay visible on matching pending cards; Return is available only from
the owning viewer. Automatic ensure reconciles extinct control separately. The redundant top-of-chat return banner is removed.


The wait-action context includes the currently visible pane session ID for presentation only; this hides redundant Open browser links without granting control.

## Operation-driven agent viewing (Phase 3h)

Updated service/daemon pairs retain the last canvas frame between successful agent
browser operations; human control remains continuous. Existing native WebSocket
pong support needs no app message or new client capability. Canvas frame/ACK shapes
and production web code stay unchanged. `media.test.ts` verifies retained idle
pixels and immediate clearing on revocation, in addition to density/credit behavior.

Temporary Vite development-only `browser-media` console diagnostics emit copyable JSON with connection-local IDs, UTC timestamps, first-frame arrival, frame counts/age, local cleanup/control-failure/revocation/error and socket close code/cleanliness. Failed frame processing includes the stage and elapsed time; rejected bitmaps include dimensions, format and encoded length. No per-frame logging, URLs, page content, credentials or raw exception/remote close text. See [ngrok scroll/recovery investigation](../../../../debug/mobile-scroll-media-recovery.md).

## Shared persistent browser (Phase 3k)

Threads own tabs while website sign-ins/storage belong to the Bud. The viewer
states that private control pauses browser work across this Bud. Automatic recovery releases obsolete private authority only after the daemon
confirms replacement of the managed process.
`lifecycle.tsx` supplies machine-level Stop/Reset controls (`/api/machines/:machineId/browser`
and `/lifecycle`; the machine owns the shared profile) in the viewer menu and ended
state, separately from closing a thread's tabs. Confirmation identifies all-thread
impact; reset explicitly deletes stored site data. Owner-authorized resource status
reconciles through the shared state feed while mounted. Pending intent remains visible until
acknowledged completion, and older revisions cannot overwrite a newer response.
`lifecycle.test.tsx` verifies explicit reset confirmation, pending-state revision
ordering and discarded responses after a machine switch. No screenshot or per-frame
state is added to React.

## Automatic browser recovery

The active mounted viewer calls owner-authorized POST `/:id/ensure` with its
stable viewer UUID before media attachment and after a recoverable runtime end.
Hidden/background viewers and inventory reads never launch Chrome. Suspension,
thread switch and disposal abort/fence late responses. Agent admission uses the
same service coordinator, avoiding duplicate restoration.

A healthy private runtime keeps its protection and proof-based lease recovery.
Confirmed replacement clears extinct input/media/control evidence and shows a
concise private-progress-loss notice when relevant. Restored/empty/partial states
use normal media. Real ensure failure offers Retry and Dismiss/Conversation.
There is no Reopen saved pages, Start blank workspace, or compound acquire/return
repair. Return requires actual current ownership; Take control remains the normal
explicit action for a live private workspace. Unknown input is never replayed.

The hosted mobile viewer shares this lifecycle and existing suspend/resume bridge;
no native browser renderer or recovery implementation is added. See
[design](../../../../design/browser-automatic-recovery.md) and the updated
[mobile contract](../../../../plan/bud-owned-browser/mobile-viewer-contract.md).

## Native window escape hatch (Phase 3m)

The existing overlay menu offers Show browser window on capable runtimes and Hide
while this viewer owns private control. Copy identifies the Bud's machine, which
may be remote. Show uses server-owned acquisition; Hide does not return the agent.
Window-only changes preserve an existing private canvas connection. Failed window
operations show a specific error and re-resolve ownership (Show may have acquired
it before failing); an existing private lease and Return action remain available.
No added metadata loop or inferred native visibility state. Return hides before
resuming on the service/daemon path, including inline chat Return. Mounted tests
cover canvas continuity and retained control following failed hide.

## Empty workspace behavior

An authorized `empty` media marker clears pixels, focus, queued input and target
selection while retaining the socket and current authority. Show No page open;
the agent may explicitly open a URL. No saved-page action or private takeover is
required to repair a runtime restart.

## Mobile host mode (Phase 3b)

- `mobile.tsx`: dedicated `/browser-mobile/:session_id` shell, bypassing full-user
  auth routing. Validates visit identity and exposes the bounded version-1 native
  lifecycle bridge. Command results acknowledge suspend/resume acceptance; native Return is removed.
- `touch.ts` / `.test.ts`: imperative remote swipe versus local pinch/pan, drag-click
  suppression and geometry/document cancellation. No per-frame React publication.
- `mobile-viewer.test.tsx`: suspension during pending takeover releases the late
  acquired lease; resume keeps stable identity without acquisition or Return.

Viewer host props supply stable viewer UUID, mobile mode and active lifecycle.
Mobile starts passive and scales the existing remote viewport locally. Explicit
Fit uses the authorized viewport path without acquiring private control;
suspended viewers do not fit. Scoped auth
failures clear media and stop retries without redirecting to full web sign-in.
Suspension clears input/proofs and closes media, stops reconciliation/renewal, and releases
private control without returning the agent. Late control replies are fenced by
lifecycle generation. Mobile hides host-window, close-tabs, Bud lifecycle and
new-tab UI. Software-keyboard beforeinput handles delete/line-break gestures;
composition/text still share the existing ordered queue. Remote content remains
canvas pixels, with native accessibility limited to the viewer controls.

## Inventory outage handling (Phase 7e)

Inventory reconciliation retains presentation across transient failures, resets backoff
on success, and stops for definitive HTTP/auth failures. Auth/resource loss clears
the selected session. Live handoff events still reveal immediately;
backoff does not reopen dismissed panes or delay event delivery. Visit disposal
aborts pending fetches and cancels the timer. Diagnostics use the thread feature's
small `recovery-diagnostics.ts` helper; they do not affect metadata, control renewal,
media, viewport fitting or the native mobile bridge. Mounted cross-feature coverage
is in `../threads/client-recovery.test.tsx`, alongside existing `pane.test.tsx`.

## Event-driven browser state (Phase 7f)

- `state-feed.ts`: `BrowserStateFeed` owns a visit-local authorized WebSocket and
  coalesced per-consumer readers. Thread pane, viewer and lifecycle share one feed;
  standalone/mobile use session feeds; independent lifecycle can use a machine feed
  (`/api/machines/:machineId/browser/state`).
  No global cross-user cache. Ready precedes initial reads; changes during reads
  retain one dirty follow-up. Obsolete requests abort on disconnect/disposal.
- `state-feed.fixture.ts`: fake state socket for mounted viewer/hook tests.
- `state-feed.test.tsx`: shared-consumer 60s passive/private request counts,
  hidden/resume media reattachment with unchanged metadata, page restoration,
  late detached callbacks, burst/in-flight reconciliation, revocation clearing,
  stalled channel watchdog/reconnect and cleanup.

Healthy unchanged views make no recurring inventory/metadata/resource GETs.
15s server liveness messages do not refresh metadata; missing messages for 45s
close/reconnect with bounded 1/2/4/8/16/30s delays. Failed reconciliation uses
2/4/8/16/30s backoff; definitive auth/resource loss stops that reader and clears
protected state. Resume reconciles dirty/current state once. Hidden passive
readers defer work; desktop private control retains its five-second renewals and
metadata/security handling. Mobile retains explicit host suspension semantics.

`viewer.tsx` fences private input on state-channel loss until readiness and an
accepted current metadata read. No event acquires control or replays an action.
Visible ensure and proof-based recovery retain existing rules; passive idle keeps
its frame. `lifecycle.tsx` uses the same scheduler and ignores aborted failures.
The route passes the pane's feed into the viewer; metadata hints do not remount
media. Historical polling descriptions above are superseded by this section.
Migration 0042 and updated service are required before reloading shared clients;
no native iOS bridge or daemon build change. Physical traffic acceptance is pending.

Initial state-feed socket construction is deferred one microtask and shared across
same-visit subscribers. React Strict Mode setup/cleanup/setup creates only the
surviving socket; disposal before startup creates none. Existing sockets still
close immediately on last unsubscribe. Mounted regression verifies effect replay
and early disposal; actual connection errors remain visible.

Phase 7g browser discovery uses current inventory and handoff identity. No old
browser_open result triggers reveal; historical observation cards are removed.
CLI browser output uses the terminal renderer. Only explicit selection or a fresh service handoff can reveal Browser. The `browser_request_handoff` event survives removal of the provider tool. Dismissal and owner/thread
visit fences remain unchanged.

## Workspace lifetime (REPL Phase 8)

Workspaces expire automatically in the daemon after 24 hours without use. The fixed
count cap and manual capacity-recovery message are removed; no new client polling
or native bridge is needed. Active viewing counts as use. On a later visit the
existing owner-authorized ensure restores eligible saved URLs automatically.
The optional desktop Close browser workspace action still discards this thread's
tabs/REPL memory and saved URL hints while preserving profile sign-ins and other
threads. Hosted mobile need not expose it for normal resource management.

## Mobile visit bridge — M2

`mobile.tsx` validates exact path, ULID/UUID and unique query IDs before installing
the bridge or publishing ready. Only suspend/resume are supported; unknown
commands reject. Superseded/unmounted lifecycle callbacks cannot publish successful
ACKs. Native Return is removed; the shared visible Return button stays authoritative.
`viewer.tsx` exposes authorization loss to the host; the shell emits the small
authorization_lost event so native reauthorizes promptly instead of waiting for
the five-minute credential timer. No page payload or control proof crosses the bridge.

`mobile-bridge.test.tsx` exercises mounted identity, unsupported-command,
deduplication and stale-ACK behavior. `mobile-viewer.test.tsx` covers authorization
loss as well as passive fit and late takeover after suspension. Deploy matching
service/hosted web before rebuilt M2 native; no daemon or database change.

## M3 input validation in progress

Touch wheels carry the gesture-start client point into the existing CSS-to-remote
mapping instead of always scrolling the viewport center. The fixed anchor keeps
nested-container targeting and adjacent wheel coalescing stable during a swipe.
The touch installation reads the latest dispatch callback without reinstallation
on busy/control updates. Document/viewport/input-epoch changes cancel obsolete
gestures; pinch, pointer cancellation and unexpected capture loss suppress clicks.
Normal capture release after a tap remains clickable. Ownership/frame/focus checks
and the bounded serialized input queue are unchanged.

`touch.test.ts` and mounted `mobile-viewer.test.tsx` cover targeting, cancellation
and zoom lifetime. `mobile-input.fixture.html` is a developer test page with an
off-center scroll box, link/tap counters, form fields and popup/query/fragment
markers; it stores/sends no input data. Serve on loopback on the daemon machine
for Chrome to open, then use the normal authenticated phone viewer. It is not a
production application route. Physical keyboard/privacy/performance acceptance
remains open; see `debug/mobile-browser-m3-input.md` at the repository root.


## Request-driven geometry — M4

- `request-viewport.ts` / `.test.ts`: snapshots intended CSS browser surface on
  new/existing message send, using current split geometry or derived hidden-pane
  dimensions. Keyboard-reduced/unavailable measurements omit the hint.
- `media.ts` locally rescales retained frames with ResizeObserver, without remote
  mutation, new capture demand, or per-frame React state; `media.test.ts` covers it.
- `viewer.tsx` replaces persistent auto-fit with **Fit browser to this device**.
  Open, reconnect, metadata, rotation and keyboard changes never remotely resize.
  Keyboard-reduced explicit Fit asks to dismiss the keyboard instead of guessing.
  Mobile uses a non-layout-removing cover while resize awaits matching drawn
  target/document/viewport evidence; decode/draw/ACK continues. Generation,
  privacy and lifecycle changes cancel obsolete waits. Uncertain private fitting
  retains input fences; public rejection keeps scaled viewing and explicit retry.

Mounted mobile tests cover no automatic sizing, covered ACK-before-frame, old
frame rejection, matching reveal, rotation/resume and rejected-Fit no-replay.
Physical device geometry/latency remains M3/M4 acceptance. See the protocol M4
section for coordinated daemon/service/web/native upgrade requirements.

## Mobile flick momentum

`touch.ts` estimates recent single-finger release velocity and generates a bounded
exponentially decaying wheel tail at the original gesture anchor. Slow dragging
keeps its existing distance mapping; pinch/pan stays local. Tail lifetime is at
most 3.5s, speed at most 4 displayed CSS pixels/ms and generated tail travel at
most three canvas heights, with 650ms exponential decay. Busy transport preserves
the bounded unsent distance; partial wheel admission preserves the remote wire-cap
remainder. Pointer-up displacement is forwarded, including short up-only flicks. `viewer.tsx` admits momentum only while input transport is
idle, preserving ordinary input ordering without queuing synthetic movement.
Current ownership/state-feed/frame/resize guards apply to every dispatch.
New touches, visibility/geometry/document/input-epoch changes, cancellation and
cleanup discard unsent inertia; already dispatched input is not replayed or
reversed. Tap-to-stop suppresses click. Deterministic gesture tests cover decay,
reversal, slow/held releases, short successive flicks, latency-independent distance,
partial admissions and cancellation/backpressure. Mounted tests verify rapid
gestures behind an in-flight wheel and cancellation without queued inertia. See
[scroll investigation](../../../../debug/mobile-browser-scroll-distance.md).
No wire, native bridge, daemon or database change; reload hosted web to adopt.

## Experimental private stream canvas

`stream-canvas.ts` handles version-1 resets and bounded BSC1 binary JPEG packets
selected by the service's private streaming experiment. One decode plus one latest
pending image; replaced images return exact discarded credit. Decoded dimensions
must match the header, and pixels/frame metadata publish together. Reset, target
selection, disposal and control loss fence late decoding and clear sensitive pixels.
`stream-canvas.test.ts` covers these races and malformed packet bounds.

`media.ts` chooses this decoder only after a valid reset; default/passive JPEG/PNG
behavior remains. A local optional `media_generation` in BrowserFrame lets the
input queue retain original displayed receipts across newer frames of the same
generation. `viewer.tsx` sends that original token for non-wheel input; the daemon
still checks three-second age, current document/layout/focus and live authority.
Wheels use current same-generation evidence. Generation/viewport changes reject
queued input; failures never replay it. `input-queue.test.ts` covers both modes.

Shared hosted WK uses this renderer directly; no native bridge change. Matching
service/web/daemon builds are required with the service experiment flag enabled.
Physical iPhone and latency/readability validation is pending; default remains
existing screenshot media. See `plan/browser-streaming/input-and-wss-integration.md`.

Input rejection UI distinguishes local page/focus guards from allowlisted daemon
focus/viewport errors and displays their fixed diagnostic codes. Unknown server
messages are never echoed. Focus/queue reset and no-replay behavior remain;
uncertain execution still pauses control. Mounted tests cover safe diagnostics,
local missing-focus rejection and continued uncertainty fencing. See
`debug/browser-streaming-text-entry.md` for the shadow-input investigation.

Unconfirmed input errors additionally identify the allowlisted failure category,
input kind, selected media mode and elapsed request milliseconds. They contain no
page/input payload or arbitrary exception text. Mounted desktop and mobile tests
cover screenshot/stream diagnostics and momentum cancellation without replay.

Mobile page taps send a remote click and dismiss the local keyboard; they never
infer editability from canvas pixels or an opaque focus token. Confirmed editable
clicks request keyboard presentation through the native shell. The explicit
Keyboard button also focuses the existing textarea synchronously in the user
gesture as a fallback. Normal focus-token checks protect committed text. The button
is disabled when input is fenced. `mobile-viewer.test.tsx` verifies click coordinates,
no keyboard before confirmation, editable-only requests, late callback fencing,
explicit typing and dismissal on another tap.
Coordinated daemon/service/web/mobile builds adopt the editable-focus hint and
native keyboard bridge; no database migration.
See [tap investigation](../../../../debug/browser-streaming-mobile-taps.md).


Confirmed mobile clicks with `focus_editable:true` request keyboard presentation through the native shell. Pending/rejected/noneditable clicks never request it. Callback checks tap/input generations, active owner, current document/target and a three-second deadline. The explicit Keyboard button remains a fallback. Matching native bridge build is required.

Temporary `browser-keyboard` console diagnostics distinguish click acknowledgement,
editable hint presence, native request/reply and guarded DOM focus. They record
only fixed stages and booleans, with no page data, tokens or identities. DOM focus
is not proof of software-keyboard presentation; physical device validation remains.

The hidden keyboard transport textarea disables automatic capitalization and
correction as well as autocomplete/spelling. Its buffer clears after committed
text and has no remote sentence context; manual Shift and composition remain
available. See `debug/browser-keyboard-capitalization.md`.

Mobile keyboard buffering retains one local space sentinel with the caret
after it, so software Backspace has deletion context even when all committed text
has been forwarded. Commit handlers strip only that leading sentinel and rearm
it; composition is preserved until commit. Remote values are never mirrored.
Mobile deletion updates the local buffer normally; its input event forwards one
Backspace/Delete and rearms the buffer. Mobile Backspace keydown/beforeinput do not also send that deletion.
Forward Delete on a hardware keyboard and Enter remain intercepted; desktop key
dispatch is unchanged.
See `debug/browser-keyboard-backspace.md`.

## Reopening a private workspace

The inactive-controller viewer fetches `shared-frame` once on entry/resume or
explicit reconnect and shows a separate read-only image labeled Last agent view
with its capture time. It never supplies canvas/input evidence, opens private
media, resizes, acquires or returns control. Existing live agent viewing resumes
when metadata permits it. Empty/unavailable snapshots show an honest saved-view
message; Take control stays in the controls menu. Suspension, auth loss, lifetime
change and takeover clear/fence image requests. No image polling or native bridge
change. See `debug/browser-reopen-shared-frame.md` and mounted mobile tests.

## Current authority UX — agent default (2026-09-28)

viewer.tsx retains an exact override_id only after explicit acquisition. Close,
unmount, inactive native bridge, document hidden/pagehide, media/status loss or
unknown input synchronously stop input/renewal, detach private media and send a
best-effort release. Late acquisition/window replies are lifetime-fenced and release
the returned ID. Missing delivery falls back to six-second daemon/service expiry.
Visible active control renews every two seconds; passive reconnect/foreground never
acquires. Pause and proof recovery are removed; explicit Return ends the override.
Saved shared frames are passive fallbacks while current agent viewing reconnects.
Document visibility gates live attachments and saved-frame requests. Detaching
explicitly clears connected/empty presentation, since old media callbacks are
identity-fenced. Foreground visibility and pageshow restore passive media even
when session generation and control state are unchanged; hidden views do not
reattach. See `debug/browser-view-background-resume.md` for the tab-switch regression.
Keyboard/menu focus alone is not a lifecycle exit. Service execution_ready is
separate from binary public authority; internal cleanup never asks for manual Return.

Help prompts offer Take control without a prior lock; normal chat can redirect the
waiting task. This supersedes historical private-pause/recovery descriptions above.
Mounted tests cover hidden release, passive closure, reconnect, native suspension,
input and handoff behavior. Physical phone/network acceptance remains in the plan.

Before acquiring control (including first native Show), the viewer synchronously
detaches its passive canvas. Old socket callbacks are identity-fenced and cannot
end the new override. Expected media revocation during a control transition does
not mark runtime ensure needed; successful acquisition opens one private socket
without an `ensuring` teardown. Failed acquisition restores passive attachment.
Unexpected private loss still releases promptly, and actual runtime loss still
uses ensure. Mounted desktop and hosted-mobile regressions cover delayed old
callbacks, failed acquisition, no redundant ensure and real private loss. This
is shared viewer code; no native app rebuild or server contract change is needed.
See [production reliability](../../../../plan/browser-streaming/production-capture-and-takeover-reliability.md).

Transcript browser reveal reads only structured `tool_payload` from tool rows.
Historical JSON normalization belongs to the service; plain display content never
triggers browser discovery or reveal. Existing reveal identities remain unchanged.
