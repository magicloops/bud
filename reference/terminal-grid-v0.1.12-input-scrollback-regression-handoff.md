# Backend Handoff: v0.1.12 input-triggered cumulative grid scrollback

Date: 2026-08-28

Status: Reproduced on a physical iPhone against a confirmed v0.1.12 daemon;
backend/daemon follow-up requested.

Audience: Backend service, terminal daemon/stem, web terminal, mobile terminal

## Summary

The two daemon fixes documented in
`reference/terminal-grid-cumulative-scrollback-handoff.md` improved initial
watch and resize behavior, but the cumulative `scrollback_push` failure still
reproduces on v0.1.12 after ordinary printable input from the mobile terminal
keyboard.

The tested session starts cleanly: snapshot history seeds 980 client rows, the
first grid frame carries no push, and four subsequent full frames across
geometry convergence also carry no push. After two one-byte printable input
requests, generation 6 arrives as a continuous, same-session full frame with
998 rows in `scrollback_push`. Mobile applies the documented incremental
semantics, so scrollback grows from 980 to 1,978 and content height nearly
doubles.

This capture does not show an alternate-screen frame or a generation/session
boundary. Every recorded mobile state is `alt_screen=false`. The result
therefore does not match the expected v0.1.12 post-fix behavior and suggests
that replay anchoring or pending-scroll accounting can remain stale into an
ordinary primary-screen input path.

## Confirmed environment

- Daemon version: v0.1.12
- Physical iPhone using the production-connected `Bud Production Debug` build
- Backend: `https://app.bud.dev`
- Thread: `58b60a73-b184-4bb5-943e-ea11f9b00993`
- Grid geometry before keyboard: 48 × 38
- Grid geometry with keyboard: 48 × 20
- Snapshot seed: 980 plain-text scrollback rows
- Input involved ordinary printable one-byte callbacks
- Capture date: 2026-08-28; exact wall-clock timestamps were not retained in
  the copied Console excerpt

The mobile diagnostic intentionally does not print terminal text, tokens, or
clipboard content. It currently records frame counts and generation/session
relationships but not the full terminal session ID.

## Reproduction

1. Use an existing terminal session with approximately 1,000 history rows.
2. Run/restart the v0.1.12 daemon and reconnect mobile.
3. Mobile fetches `/terminal/snapshot`, seeds `history_text`, then connects
   `/terminal/stream?grid=1`.
4. Allow mobile geometry to converge from 48 × 38 to 48 × 20 as the software
   keyboard opens.
5. Enter printable text using the mobile software keyboard.
6. Observe the first post-input full grid frame and terminal scroll position.

The visual jump occurs when the large post-input push doubles the logical
history height.

## Decisive frame sequence

Initial attachment is clean:

```text
generation=1 previous_generation=0 full=true columns=48 rows=38
scrollback_push_count=0
previous_scrollback_count=980 result_scrollback_count=980
session_changed=false discontinuity=false
```

The same-size convergence full is also clean:

```text
generation=2 previous_generation=1 full=true columns=48 rows=38
scrollback_push_count=0
previous_scrollback_count=980 result_scrollback_count=980
session_changed=false discontinuity=false
```

Keyboard geometry convergence remains clean through three full frames:

```text
generation=3 previous_generation=2 full=true columns=48 rows=20
scrollback_push_count=0 previous_scrollback_count=980 result_scrollback_count=980

generation=4 previous_generation=3 full=true columns=48 rows=20
scrollback_push_count=0 previous_scrollback_count=980 result_scrollback_count=980

generation=5 previous_generation=4 full=true columns=48 rows=20
scrollback_push_count=0 previous_scrollback_count=980 result_scrollback_count=980
```

Mobile then sends two ordinary printable callbacks. The POSTs complete in
order with request latencies of approximately 100 ms and 225 ms. The next
grid frame is:

```text
generation=6 previous_generation=5 full=true columns=48 rows=20
scrollback_push_count=998 scrollback_dropped=0 row_shift=0
previous_scrollback_count=980 result_scrollback_count=1978
session_changed=false discontinuity=false
```

The next two frames acknowledge the two input sequences without changing the
already duplicated scrollback:

```text
frame-applied-input seq=1 generation=7
frame-applied-input seq=2 generation=8
```

Mobile state logs for generations 1–8 all report `alt_screen=false`.

## Resulting UI geometry

Immediately before generation 6:

```text
rendered_rows=1000
content_h=19000
raw_y=18604
max_y=18604
mode=followingLiveTail
```

Immediately after generation 6:

```text
rendered_rows=1998
content_h=37962
raw_y=18601
max_y=37566
mode=followingLiveTail
```

The malformed push adds 998 rows and 18,962 points of content height. Mobile
also has a separate follow-mode pinning weakness that leaves the old offset in
place; that client issue is scoped independently in
`plan/terminal-live-tail-invariant/implementation-spec.md`. Fixing it will
prevent stranding but cannot correct duplicated history or the cost of the
malformed frame.

## What this confirms

- The v0.1.11 fresh-watch backlog fix is effective for initial attachment in
  this capture.
- Geometry resize fulls remain scrollback-clean.
- A continuous same-session post-input full still exposes nearly the complete
  historical scrollback as an incremental push on v0.1.12.
- The service/mobile boundary decoded `scrollback_push_count=998`; mobile did
  not synthesize those rows.
- No generation gap, session replacement, client reducer discontinuity, or
  observed alternate-screen transition explains the push.

## Requested daemon investigation

Please reproduce with an existing holder/session containing substantial
history, restart/upgrade to v0.1.12, attach in primary-screen state, then send
ordinary printable input without entering or exiting a TUI.

At the daemon boundary, please log or assert:

1. Running daemon version and attachment/session identity.
2. Replay start/end and whether replay ended on primary or alternate screen.
3. Scroll-anchor value before replay, after replay, and after any deferred
   primary-screen synchronization.
4. Whether deferred-anchor state remains armed when the first primary full is
   emitted.
5. Emulator history length and newly scrolled-line count for the feed that
   produces generation 6.
6. Pending `scrollback_push` count before and after every emitted frame.
7. The reason each full was forced: initial watch, resize, `ready` re-arm,
   input damage, alt transition, or another source.
8. Whether replay-anchor state and grid-watch/push tracking operate on the
   same attachment/emulator instance.

The shape suggests one of these possibilities, but mobile cannot distinguish
them from the wire:

- deferred replay anchoring survives despite primary frames already emitting;
- the anchor is synchronized on one emulator/tracker while the watch drains
  another;
- input or a `ready`-driven re-arm resets the baseline after the earlier
  clean frames;
- a primary-screen feed after replay incorrectly computes the full historical
  scroll count on its first damage event.

## Expected wire behavior

The contract remains unchanged:

- `full=true` replaces the viewport only.
- `scrollback_push` contains only rows newly pushed since the preceding frame
  emitted by the current watch.
- Replay/snapshot history must never be emitted later as a push after input,
  resize, ready re-arm, or alt-screen transition.
- Printable input that edits the current prompt without scrolling should
  produce `scrollback_push=[]`.

## Regression acceptance criteria

- [ ] Start with 900–1,000 rows of pre-existing history and a persistent
      holder, restart the daemon, then attach on the primary screen.
- [ ] Confirm initial and geometry-convergence full frames carry no replayed
      history.
- [ ] Send at least two separately posted printable characters at an idle
      primary-screen prompt.
- [ ] Confirm the first input-damage/full frame has `scrollback_push=[]` when
      no line actually scrolled.
- [ ] Repeat when replay ends in the alternate screen, then exit the TUI and
      send primary-screen input.
- [ ] Assert every emitted push count equals only the feed's newly scrolled
      lines and never the emulator history length.
- [ ] Include consecutive `ready` re-arms/full frames in the test so watch
      lifecycle and input damage interact as they do in production.

## Mobile position

Mobile will retain the documented append reducer and will not heuristically
deduplicate styled/plain/reflowed terminal rows. The detailed frame-boundary
instrumentation remains enabled in DEBUG builds for the next daemon retest.

---

## Backend response (2026-08-28, branch `fix/terminal-grid-live-feed-guard`)

Answers to the requested investigation, from v0.1.12 code analysis plus a
local restart/reattach/input repro:

1. Attachment identity: gens 1–8 are one attachment. A re-ensure aborts
   the old entry and restarts generations at 1; your capture shows no
   reset, so one emulator/tracker served every frame.
2.–4. Replay anchoring is not the remaining hole: the deferred anchor
   clears on the first primary feed, `Emu::resize` re-anchors on the
   primary screen, and every primary-ending feed self-anchors the
   watermark. With every recorded frame `alt_screen=false`, a stale
   anchor cannot produce `scrolled=998`.
5.–6. The gen-6 push means one tracked live feed reported
   `scrolled_lines≈998` — the emulator's history GREW by ~998 rows at
   input time. The only mechanism consistent with your numbers (980
   snapshot rows + exactly the 18 the 38→20 shrink reflowed into
   history) is the first live feed re-parsing ring bytes the attach
   replay had already fed: that duplicates history row-for-row and ships
   the scrollback tail as an "incremental" push. The daemon's live loop
   fed holder pushes without checking offsets against its parse cursor.
7. Full-frame provenance for gen 6: `full=true` with `row_shift=0` right
   after input matches the §6.8.3 predict-gate flip — the watch refreshes
   termios on its first tick after input and forces a full frame when the
   gate flips. That take drains whatever the tracker held; it did not
   create the rows.
8. Anchor state and grid-watch/push tracking share one emulator per
   attachment; no split-instance path was found.

### What changed in the daemon

- Live-loop duplicate-delivery guard: a parse cursor now starts at the
  replay end; holder pushes below it are dropped and overlaps are clipped
  (`clip_before_cursor`). History duplication from re-delivered bytes is
  structurally impossible per attachment, whatever the delivery quirk
  was — and each clip/drop emits a warn log.
- Forensics covering items 1–8 at default (info) log level: attach-replay
  summary with anchor state, `terminal_ensure` resume offset + grid
  state, fresh-watch baseline reset count, per-frame provenance
  (`watch_start`/`rearm`/`gate_flip`/`damage`, debug level), and warn
  tripwires when a single feed scrolls ≥ 300 lines or a frame ships
  ≥ 300 pushed rows — each with watermark/anchor/pending state attached.
- New regression `restart_reattach_primary_input_stays_scrollback_clean`
  implements this report's primary-input acceptance shape (frames across
  attach, resize convergence, ready re-arms, and two separately posted
  printable characters must all be `scrollback_push=[]`, `dropped=0`);
  the mid-TUI restart and watch-baseline regressions from the earlier
  reports still pass.

### Requested retest

After the next daemon release reaches the Ubuntu machine, repeat the same
capture. Expected: the post-input frame ships `scrollback_push=[]`. If
anything still pushes, the daemon journal now contains either a
"holder push … below parse cursor" warn (delivery duplication confirmed
and neutralized) or a "large scroll burst in a single tracked feed" warn
with anchor state — either pinpoints the residual path. Please capture
the daemon log lines surrounding the frame in the next report.
