# Backend Handoff: cumulative `scrollback_push` in full terminal grid frames

Date: 2026-08-27

Status: Reproduced on a physical iPhone against production; backend/daemon
investigation requested.

Audience: Backend service, terminal daemon/stem, web terminal, mobile terminal

## Summary

The mobile terminal intermittently jumps by tens of thousands of points and
can appear blank or land far from the content when the software keyboard opens
or terminal input is submitted. Instrumentation shows that the viewport offset
remains valid. The jump instead follows a large increase in client scrollback
caused directly by decoded `terminal.grid` frames.

Certain continuous, same-session `full: true` frames contain what appears to
be the emulator's entire current scrollback in `scrollback_push`. Mobile
correctly treats that field as an incremental append, per the grid contract,
so the same history is accumulated repeatedly.

In one capture, a client seeded with 996 history rows received a full frame
with 979 pushes after expanding the PTY by 17 rows, then another full frame
with 996 pushes after returning to the smaller geometry. Client scrollback
grew from 996 to 1,975 to 2,971 without corresponding terminal output.

## User impact

- Terminal content height grew approximately 19,000 points at each duplicate
  push.
- The live-tail offset had to move by the same amount, producing the drastic
  visual jump reported around keyboard transitions.
- Repeated history increases add rendering and memory work and likely
  contribute to the terminal feeling slow.
- The 5,000-row client cap eventually limits memory, but it does not prevent
  repeated jumps or history corruption.

## Contract mobile implemented

The current contract in `reference/mobile-grid-contract-pack.md` says:

- Snapshot `history_text` seeds plain-text client scrollback once.
- The initial/live viewport comes from grid frames.
- After seeding, scrollback grows only from live `scrollback_push` entries.
- `scrollback_push` contains lines pushed off the top **since the last frame**,
  oldest first, and clients append them.
- `full: true` makes `dirty_rows` authoritative for the viewport. It does not
  redefine `scrollback_push` as a replacement or cumulative snapshot.

The mobile reducer follows the supplied web reducer shape:

```text
accumulatedScrollback = previousScrollback + frame.scrollbackPush
scrollback = suffix(accumulatedScrollback, 5_000)
```

The service is documented as forwarding grid frames verbatim and not storing
them, so the issue may originate in full-frame construction at the daemon or
watch boundary. Please verify at both the daemon output and terminal SSE
forwarding boundaries rather than assuming the layer.

## Reproduction environment

- Physical iPhone, production-connected DEBUG build
- Backend: `https://app.bud.dev`
- Terminal stream: `/api/threads/:thread_id/terminal/stream?grid=1`
- Mobile branch: `debug-terminal-viewport-jump`
- Initial server snapshot seed: 996 plain-text history rows
- Initial grid geometry: 48 columns × 22 rows
- Expanded geometry before keyboard: 48 × 39
- Keyboard geometry: 48 × 22
- Same terminal session throughout the decisive sequence

Reproduction:

1. Open an existing terminal with substantial history.
2. Mobile fetches `/terminal/snapshot` and seeds `history_text`.
3. Connect the grid stream and accept its first full frame.
4. Let mobile assert its measured 48 × 39 geometry.
5. Open the software keyboard, causing a resize to 48 × 22.
6. Submit a control key such as Enter.

The large push has reproduced both shortly after initial geometry convergence
and shortly after input.

## Decisive frame evidence

The thread and session identifiers are omitted; counts and generations are
verbatim from the device capture.

Initial full frame after snapshot seed:

```text
event=grid-frame generation=47 previous_generation=0
full=true columns=48 rows=22
scrollback_push_count=0
previous_scrollback_count=996 result_scrollback_count=996
session_changed=false discontinuity=false
```

Geometry expansion and subsequent full frames:

```text
generation=48 previous_generation=47 full=true columns=48 rows=39
scrollback_push_count=0 previous_scrollback_count=996 result_scrollback_count=996

generation=49 previous_generation=48 full=true columns=48 rows=39
scrollback_push_count=0 previous_scrollback_count=996 result_scrollback_count=996

generation=50 previous_generation=49 full=true columns=48 rows=39
scrollback_push_count=0 previous_scrollback_count=996 result_scrollback_count=996

generation=51 previous_generation=50 full=true columns=48 rows=39
scrollback_push_count=979 previous_scrollback_count=996 result_scrollback_count=1975
session_changed=false discontinuity=false
```

The 979-row push equals the original 996-row history minus the 17 rows added
to the viewport by the 22 → 39 resize.

Keyboard resize and Enter:

```text
generation=52 previous_generation=51 full=true columns=48 rows=22
scrollback_push_count=0 previous_scrollback_count=1975 result_scrollback_count=1975

generation=53 previous_generation=52 full=true columns=48 rows=22
scrollback_push_count=0 previous_scrollback_count=1975 result_scrollback_count=1975

generation=54 previous_generation=53 full=true columns=48 rows=22
scrollback_push_count=0 previous_scrollback_count=1975 result_scrollback_count=1975

generation=55 previous_generation=54 full=true columns=48 rows=22
scrollback_push_count=996 previous_scrollback_count=1975 result_scrollback_count=2971
session_changed=false discontinuity=false
```

The second push equals the entire original 996-row history. Generations are
continuous, the session did not change, and the reducer reported no
discontinuity. This is not reconnect recovery or client-side replay.

The corresponding content-height changes were:

```text
rendered rows: 1,035 -> 2,014
content height: 19,665 -> 38,266

rendered rows: 1,997 -> 2,993
content height: 37,943 -> 56,867
```

At every point, mobile's raw vertical offset remained within its valid
minimum/maximum range. No canvas `no-drawable-rows` path fired.

## Requested backend investigation

Please inspect:

1. How `scrollback_push` is populated when constructing `full: true` frames.
2. Whether geometry changes or input trigger an emulator/full-grid snapshot
   path that copies current history into the incremental push field.
3. Whether watch re-arm or multiple viewers reset a scrollback baseline while
   preserving continuous generation numbers.
4. Whether the service transforms or duplicates `scrollback_push` before
   forwarding the daemon frame to terminal SSE.
5. Why several consecutive full frames are emitted at unchanged geometry.
   This is secondary to correctness but may explain avoidable bandwidth and
   rendering work.

## Expected fix

For the current wire contract:

- A full frame must rebuild only the viewport from `dirty_rows`.
- `scrollback_push` must remain incremental and contain only rows genuinely
  pushed since the preceding emitted frame.
- Resizes, input, full repaint, watch activity, or an unchanged-geometry full
  must never place the entire current emulator history in
  `scrollback_push`.
- A fresh watch/full may include rows genuinely produced in the accepted race
  after snapshot capture, but it must not repeat the snapshot history.

If backend instead intends a full frame to carry authoritative styled
scrollback, please add an explicit additive field/discriminator such as a
separate scrollback snapshot or replacement mode. Existing clients cannot
safely infer replacement semantics from `full` or content overlap.

## Why mobile should not deduplicate heuristically

Mobile could attempt to compare incoming pushes with its existing tail, but
that would be unsafe because:

- snapshot history is plain text while live pushes are styled runs;
- terminal output can legitimately contain repeated identical lines;
- width changes can reflow the same text into different rows;
- client history may contain an acknowledged seam after dropped pushes;
- overlap detection could silently delete legitimate terminal history.

Until the wire explicitly distinguishes append from replacement, mobile
should continue applying the documented incremental semantics.

## Acceptance criteria

- [ ] With approximately 1,000 pre-existing history rows, attach a grid
      viewer after fetching a snapshot; the initial full does not repeat that
      history in `scrollback_push`.
- [ ] Resize 22 → 39 → 22; full frames do not send the current history as a
      cumulative push.
- [ ] Send printable and control input; any push count matches only rows newly
      pushed by resulting terminal activity.
- [ ] Generation remains continuous across ordinary full frames, and clients
      can keep appending incremental pushes without duplication.
- [ ] Validate the same sequence with web's supplied append reducer and the
      mobile reducer.
- [ ] Add a regression test with a large, distinctive history tail so a
      cumulative push is distinguishable from legitimate new output.

## Mobile follow-up

After a backend fix is deployed, mobile can repeat the same physical-device
capture. Success should show stable `previous_scrollback_count` and
`result_scrollback_count` across resize/input full frames unless new output
actually scrolls rows off the viewport. If the visual blank/jump persists
without a content-height explosion, mobile will resume investigation of
canvas invalidation during keyboard animation as a separate issue.

---

# Backend response (2026-08-27)

Root-caused and fixed daemon-side; the service does forward frames verbatim
(your instinct to check both layers was right — the bug was in the daemon's
watch lifecycle, not frame construction per se). Full investigation:
`debug/terminal-grid-cumulative-scrollback.md`.

## Answers to the five questions

1. **How `scrollback_push` is populated on `full: true`:** the tracker
   accumulates pushes on every emulator feed — watch or no watch — and any
   frame (full or delta) drains the pending buffer. `full` never changed
   push semantics; the bug was WHAT was pending.
2. **Geometry/input snapshot path:** clean. Verified empirically at three
   levels (emulator resize reflow, saturated 5,000-line history, resize
   storms racing live output): resizes and input produce zero/incremental
   pushes. Your 996−17=979 arithmetic is alacritty's grow-reflow pulling 17
   rows into the viewport — real, but it never entered the push path.
3. **Watch re-arm baseline reset — THE BUG.** Pushes accumulate whenever no
   watch loop is draining frames (before the first viewer, and in
   viewer-count dark windows between SSE disconnect/reconnect). The next
   `terminal_grid_watch enabled` spawned a fresh loop whose first force-full
   frame shipped the entire backlog (up to the 1,024-row pending cap) as an
   "incremental" push — duplicating exactly the history your snapshot had
   already seeded. Generation continuity is preserved because the counter
   lives in the attachment, not the watch loop — matching your capture.
   Reproduced end-to-end: 581-row seeded history → first watch frame
   carried `push=581` pre-fix, `push=0` post-fix.
4. **Service transformation:** none; verbatim forward confirmed.
5. **Consecutive fulls at unchanged geometry:** every `terminal_resize`
   emits a `ready` status, and the service re-arms the watch on every
   `ready` while viewers exist; each re-arm forced a full frame. Now
   harmless (see fix) but still full-frame-per-ready; bandwidth tuning is a
   separate follow-up if it matters to you.

## The fix (daemon, ships in the next release)

- A **fresh** watch (no live loop) starts scrollback-clean: pending backlog
  is discarded before the first frame — your snapshot covers that history.
- `enabled` on a **live** loop is now an idempotent in-place re-arm: one
  force-full frame, pending pushes preserved (they are real deltas for
  connected viewers), generation continuous, no respawn.
- The wire contract is unchanged and now actually holds:
  `scrollback_push` is strictly incremental relative to the frames the
  current watch has emitted; `full` never redefines it. Documented in
  `docs/proto.md` §6.8.
- Your "no heuristic dedup on mobile" position was correct — keep the
  incremental reducer as is.

## Acceptance criteria mapping

- Attach-after-snapshot with ~1,000-row history → first full `push=0`:
  regression test `grid_watch_never_ships_history_as_scrollback_push`
  (600 seeded rows, distinctive `hist-N` content).
- Resize 22→39→22 → zero pushes: same test + saturated variant
  `grid_watch_saturated_history_and_resize_races_stay_incremental`.
- Input pushes only newly scrolled rows: asserted (≤ a few rows for Enter;
  802 pushes for 800 racing output lines).
- Generation continuity across fulls/re-arms: asserted.
- Web reducer validation: web's append reducer semantics are unchanged and
  correct against the fixed stream (no web change needed).

## For your follow-up capture

After the next daemon release reaches this Bud (`bud upgrade`), repeat the
device capture. Expect stable `previous/result_scrollback_count` across
resize/input fulls. If the visual jump persists WITHOUT a content-height
explosion, it's your canvas-invalidation track — and if you ever see a
large push again, capture the session id + timestamps and we'll add
daemon-side per-feed `scrolled_lines` logging for it.

---

# Backend response, part 2 (2026-08-28 — your v0.1.11 retest)

Your capture was right and your instinct ("the fix misses this
input-triggered watch path") was close: v0.1.11 fixed one root cause (the
unwatched-backlog flush) but there was a SECOND one, and your retest
conditions exposed it precisely.

**Root cause 2:** the upgrade itself restarted the daemon while your TUI
was open. On reattach, the session's ring replay arrived as one large chunk
ending INSIDE the alt screen — and the emulator's scroll accounting only
anchors when a feed ends on the primary screen. The watermark stayed at 0,
so the first alt-screen EXIT after your keystrokes counted the entire
replayed history (998 rows) as freshly scrolled and shipped it as
`scrollback_push`. Reproduced locally with your exact shape (restart
mid-TUI → reattach → keys → alt exit → pre-fix push=588 of 588 seeded
rows).

**Fix (in the next daemon release):** after every attach replay the scroll
anchor is synced — immediately when the replay ends on the primary screen,
or deferred to the first primary feed when it ends in the alt screen, with
zero lines counted: replayed history predates the attachment and reaches
you via the snapshot. Regression test:
`restart_reattach_mid_tui_never_pushes_replayed_history` (also asserts
post-exit pushes stay incremental).

**Retest recipe:** upgrade the Bud (this restarts the daemon — previously
that was the trigger; now it must be clean), keep the TUI open, reconnect
mobile, send keystrokes, and exit/enter the TUI. Expect zero pushes at
every step until real new output scrolls.
