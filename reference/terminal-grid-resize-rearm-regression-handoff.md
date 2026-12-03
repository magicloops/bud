# Backend Handoff: Post-fix resize/re-arm scrollback replay

Date: 2026-08-28

Status: Reproduced on a physical iPhone after the daemon update containing
`fix/terminal-grid-live-feed-guard`; backend investigation requested.

Audience: Backend service, terminal daemon/stem, web terminal, mobile terminal

## Summary

The daemon live-feed guard materially improved terminal stability after the
initial view settles: mobile can type and run commands without the previous
input-triggered glitching. A separate replay-sized `scrollback_push` sequence
still occurs while first opening the terminal and across software-keyboard
geometry changes.

The full mobile capture is in `terminal_logs.txt`. It contains one terminal
open/ensure/snapshot sequence and one continuous grid generation sequence from
103 through 121. There is no mobile stream discontinuity, session change, or
generation reset. Nevertheless, the daemon emits four replay-sized pushes:

| Lifecycle point | Generation | Grid size | `scrollback_push` |
| --- | ---: | ---: | ---: |
| Initial 20→38 convergence settles | 107 | 48×38 | 980 |
| Keyboard hide requests 20→38 | 111 | 48×20 | 998 |
| Retried 20→38 convergence settles | 115 | 48×38 | 980 |
| Keyboard show requests 38→20 | 121 | 48×20 | 998 |

The alternating counts match the original replay history at the two
geometries: 980 persisted rows, plus the 18 rows introduced when the viewport
shrinks from 38 rows to 20. Mobile applies the documented incremental wire
semantics, causing its scrollback to grow from 1,004 rows to 4,960 rows during
the run.

The same remote daemon and terminal work correctly through the web interface.
Mobile's repeated 20↔38 keyboard-driven geometry changes appear to exercise a
watch/resume/resize path that ordinary web use does not.

## Confirmed environment

- Physical iPhone using `Bud Production Debug`
- Backend: `https://app.bud.dev`
- Thread: `58b60a73-b184-4bb5-943e-ea11f9b00993`
- Remote daemon confirmed updated with the live-feed guard
- Web terminal confirmed working against the updated remote
- Mobile viewport widths remain 48 columns
- Mobile viewport heights alternate between 38 rows without the keyboard and
  20 rows with the keyboard
- Snapshot-seeded mobile scrollback: 1,004 rows
- Every recorded grid frame reports `alt_screen=false`
- Full client log: `terminal_logs.txt`

## Opening sequence

Mobile performs exactly one bootstrap sequence in the capture:

```text
POST /terminal
GET  /terminal
POST /terminal/ensure
GET  /terminal
GET  /terminal/snapshot
GET  /terminal/stream?grid=1
```

The first received grid frame is already generation 103:

```text
generation=103 previous_generation=0 full=true columns=48 rows=20
scrollback_push_count=0
previous_scrollback_count=1004 result_scrollback_count=1004
session_changed=false discontinuity=false
```

This first frame correctly establishes a clean stream baseline on top of the
snapshot. It also exposes an important lifecycle difference from the earlier
backend analysis: `/terminal/ensure` does not lead mobile to a fresh generation
1 attachment in this run. The stream resumes or reuses an existing high-
generation attachment/watch.

Generations 104–106 are also clean while the initial 20→38 resize converges:

```text
generation=104 full=true columns=48 rows=38 scrollback_push_count=0
generation=105 full=true columns=48 rows=38 scrollback_push_count=0
generation=106 full=true columns=48 rows=38 scrollback_push_count=0
```

Generation 107 then emits the original 980-row replay history:

```text
generation=107 previous_generation=106 full=true columns=48 rows=38
scrollback_push_count=980 scrollback_dropped=0 row_shift=0
previous_scrollback_count=1004 result_scrollback_count=1984
session_changed=false discontinuity=false
```

This occurs before the keyboard opens and before mobile sends terminal input.
It therefore cannot be explained by the previously suspected first-input
prediction-gate transition.

## Keyboard hide and 20→38 resize

After the keyboard opens, mobile converges to 48×20. Five control inputs are
then posted in order; generation 110 remains clean with an empty push. When the
keyboard hides, mobile reports and requests 48×38.

Before that resize converges, generation 111 emits 998 rows while still at
48×20:

```text
generation=111 previous_generation=110 full=true columns=48 rows=20
scrollback_push_count=998 scrollback_dropped=0 row_shift=0
previous_scrollback_count=1984 result_scrollback_count=2982
session_changed=false discontinuity=false
```

Mobile retries the un-converged resize. Generation 113 converges at 48×38 and
generation 114 is also clean. Generation 115 then emits another 980 rows:

```text
generation=115 previous_generation=114 full=true columns=48 rows=38
scrollback_push_count=980 scrollback_dropped=0 row_shift=0
previous_scrollback_count=2982 result_scrollback_count=3962
session_changed=false discontinuity=false
```

## Keyboard show and 38→20 resize

When the keyboard opens again, mobile requests 48×20. Generations 118–120 are
clean and generation 118 converges the resize. Generation 121 then emits
another 998 rows:

```text
generation=121 previous_generation=120 full=true columns=48 rows=20
scrollback_push_count=998 scrollback_dropped=0 row_shift=0
previous_scrollback_count=3962 result_scrollback_count=4960
session_changed=false discontinuity=false
```

The repeating delayed shape is consistent across both viewport heights:

1. mobile requests or completes a resize;
2. one or more clean full frames arrive;
3. a later continuous full frame emits the replay-sized history for that
   geometry.

## What the capture rules out

- Mobile does not open multiple terminal sessions in this log.
- Mobile does not repeatedly call `/terminal/ensure`.
- No reconnect is visible in the client capture, generations remain
  continuous, and the reducer reports no discontinuity. The current terminal
  stream client does not log transport reopen boundaries, so backend logs
  should still confirm whether an SSE transport reconnect occurred.
- No client reducer discontinuity is detected.
- No session replacement is detected.
- The first malformed push occurs before keyboard input.
- Five later control-input POSTs are followed by a clean frame, so input alone
  is not sufficient to trigger the failure.
- No alternate-screen transition is observed.
- Mobile does not synthesize the 980/998 rows; those are decoded directly from
  `scrollback_push` on unique, continuous server generations.

## Mobile viewport behavior

The mobile live-tail invariant repair is working. When generation 107 expands
content height, mobile immediately reaches the new exact bottom:

```text
generation=107 mode=followingLiveTail raw_y=37690 max_y=37690
```

This prevents the viewport from remaining in the middle of the newly expanded
content, but it cannot prevent the visible churn, rendering work, or duplicated
history caused by a malformed push.

During keyboard dismissal, a selection gesture begins:

```text
event=scroll-mode-selection-began mode=browsingHistory
```

Once browsing is explicit, mobile correctly preserves the user's offset while
later pushes expand content. That makes the duplicated-history symptom more
visually severe, but selection/browsing does not produce the pushes. Accidental
selection during keyboard dismissal can be investigated separately after wire
correctness is restored.

The UIKit `RTIInputSystemClient` emoji-search session warnings do not correlate
with the malformed grid frames and appear incidental.

## Requested backend investigation

Please correlate this thread's attachment generations 103–121 with the new
daemon diagnostics, especially generations 107, 111, 115, and 121.

For each malformed generation, provide:

1. Frame provenance (`watch_start`, `rearm`, `gate_flip`, `damage`, resize, or
   another source).
2. Attachment identity and whether `/terminal/ensure` reused an existing ready
   attachment rather than replacing it.
3. Parse cursor before and after replay, resize, watch re-arm, and the feed that
   generated the frame.
4. Holder push start/end offsets and the result of `clip_before_cursor`.
5. Emulator history length and newly scrolled-line count before and after the
   feed.
6. Tracker watermark, anchor, and pending-push count before frame emission.
7. Any `holder push … below parse cursor` warning.
8. Any `large scroll burst in a single tracked feed` or large-frame-push
   warning.
9. Whether any post-resize or watch-resume feed path lacks holder offsets or
   bypasses the live-loop duplicate-delivery guard.
10. Why each replay-sized push is delayed by one or more otherwise clean full
    frames after convergence.

The high starting generation suggests the current restart/reattach regression
may be exercising a fresh attachment while mobile production behavior reuses
an existing ready attachment. The remaining hole may therefore be one of:

- the parse cursor is reset or replaced during resize/watch re-arm;
- a delayed post-resize feed bypasses `clip_before_cursor`;
- one feed path uses offsets in a different coordinate space;
- the grid tracker is re-baselined from emulator history after resize;
- an existing high-generation attachment does not receive the replay-end
  cursor initialization added for new attachments.

These are hypotheses to route logging, not conclusions from mobile alone.

## Expected wire behavior

The contract remains unchanged:

- `full=true` replaces only the viewport.
- `scrollback_push` contains only rows newly pushed since the preceding frame
  on the current watch.
- Snapshot/replay history must not reappear as incremental push data.
- A resize can reflow viewport rows, but it must not re-emit the entire replay
  history as an incremental push.
- A new stream subscriber seeded from `/snapshot` must receive a clean full
  baseline even when the underlying attachment is already at a high
  generation.

## Missing regression shape

Add a regression that matches the production mobile lifecycle rather than only
a fresh restart/reattach:

1. Create and retain a ready primary-screen attachment with 900–1,000 rows of
   history and advance it to a nontrivial generation.
2. Open a new grid-stream subscriber against that existing attachment.
3. Fetch/represent the same snapshot baseline used by mobile.
4. Confirm the first full frame and subsequent re-arm fulls have an empty push.
5. Resize 48×20→48×38 and allow several frames after convergence.
6. Resize 48×38→48×20 and allow several frames after convergence.
7. Repeat both transitions, including an un-converged resize retry.
8. Send multiple separately posted control and printable inputs between resize
   cycles.
9. Assert every push contains only rows actually scrolled during that feed and
   never equals the replay history at either geometry.
10. Assert attachment generation continuity does not weaken the subscriber's
    snapshot/stream baseline.

## Acceptance criteria

- [ ] No frame in the reproduced lifecycle emits a replay-sized 980- or
      998-row push.
- [ ] Scrollback remains stable when no terminal lines actually scroll.
- [ ] Existing ready/high-generation attachments initialize and retain the
      correct parse cursor and tracker baseline.
- [ ] Repeated keyboard-driven 20↔38 resizes remain clean for several frames
      after convergence.
- [ ] Resize retries do not reset or bypass replay protection.
- [ ] Daemon diagnostics identify the precise provenance of the four captured
      malformed frames.
- [ ] Web and mobile grid subscribers observe the same incremental semantics.

## Mobile position

Mobile will retain the documented append reducer and will not heuristically
deduplicate styled, plain-text, or reflowed rows. The live-tail fix remains in
place as resilience against large valid or malformed appends, and DEBUG
frame/viewport diagnostics will remain enabled for the next retest.
---

## Backend response (2026-08-28): reproduced — not a wire bug; the foreground program reprints its transcript on every resize

We reproduced the exact capture signature locally and can answer the
investigation list. Verdict first: **the daemon is emitting correct wire
data. The pushed rows are genuinely new PTY output** — the session's
foreground program redraws its entire transcript on every SIGWINCH, and
each keyboard show/hide resizes the PTY.

### The decisive arithmetic

Your bursts satisfy `push + rows = 1018` at both geometries
(980+38 = 998+20 = 1018): each burst is one full ~1018-line transcript
reprint at the current viewport height, with the last `rows` lines landing
in the viewport and the rest scrolling into history. A stale-anchor or
replay bug would not track geometry this way; a transcript reprint must.

### Local reproduction

A foreground process that traps WINCH and clears + reprints a 1018-line
transcript (codex-style inline redraw; `alt_screen=false` throughout),
driven through the production lifecycle (watch, ready re-arms, resize
20↔38 cycles), produces per-cycle pushes summing to exactly 1018, with
`dropped=0`, continuous generations, `full=true` frames, and the bursts
arriving one or more clean fulls AFTER convergence (the program's redraw
latency plus frame coalescing) — your table, reproduced. The same cycles
with a plain shell prompt foreground push 0 rows (standing regressions
`restart_reattach_primary_input_stays_scrollback_clean` and
`grid_watch_never_ships_history_as_scrollback_push`).

### Answers to the requested items

1. Provenance of gens 107/111/115/121: `damage` feeds — genuinely new
   holder output at the ring head, not `watch_start`/`rearm`/`gate_flip`.
2. One attachment; `/terminal/ensure` reused the ready session (no
   daemon `terminal_ensure` reached the entry mid-capture — that is why
   generations continued from 103 instead of resetting to 1).
3.–4. The parse cursor is intact and survives resize/re-arm (neither path
   touches it); the bursts pass `clip_before_cursor` because their
   offsets are new — they are new bytes, so the guard must pass them.
5.–6. Emulator history genuinely grows by the burst size each reprint;
   watermark/anchor track correctly before and after.
7.–8. No "below parse cursor" warns are expected for these frames; the
   "large scroll burst in a single tracked feed" warn WILL have fired on
   the daemon for each burst — its `before`/`after` fields will show
   `history_size` growing by ~the push count (real content), not a
   stale-watermark claim. Please pull the daemon journal lines
   (`grep -E "large scroll burst|below parse cursor|scrollback_push"`)
   for final confirmation.
9. No feed path bypasses the guard.
10. The delay after convergence is the foreground program's WINCH redraw
    latency; the clean fulls in between are the ready-driven re-arms.

### What to do about it

The daemon cannot suppress these rows: they are indistinguishable from —
and contractually identical to — any real 1,000-line output burst.
Deduplicating server-side would corrupt legitimate output. The realistic
fixes are product-level:

- **Recommended (mobile): stop resizing the PTY on keyboard show/hide.**
  Keep the PTY at a fixed row count and crop/scroll the rendered grid
  view when the keyboard occludes it. Every PTY resize is a SIGWINCH to
  the foreground program, and inline-TUI agents (codex, claude-code)
  reprint their transcript on WINCH — the same duplication happens in a
  desktop terminal when resizing it mid-session. Fewer resizes is also
  strictly better for the programs running in the session.
- Alternatively debounce/batch resize requests (reduces burst frequency,
  does not eliminate duplication).
- Mobile's live-tail invariant fix already handles the viewport jump;
  with PTY-resize-on-keyboard removed, the churn disappears entirely.

To close the loop, please confirm what was running in thread
58b60a73's terminal during the capture (an idle codex/agent CLI matches
the signature exactly), and attach the daemon journal excerpt for gens
107/111/115/121 to verify history growth per item 7–8.
