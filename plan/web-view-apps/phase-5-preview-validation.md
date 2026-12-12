# Phase 5 · Verify the preview

[Plan](implementation-spec.md) · [Previous phase](phase-4-preview-links.md) · [Phase index](web-view-apps.spec.md)

## Outcome

The local run recovered from a missing Pillow dependency, but the shell
reported success for the failed generation step because a later command
succeeded. The agent also planned desktop and mobile checks and measured
one 537 px viewport. Make failures visible and keep the final report tied
to checks that actually ran.

## Build and startup

1. Update the [frontend skill](../../service/src/agent/skills/frontend/SKILL.md)
   to check optional dependencies before relying on them. For a simple
   generated asset, prefer an available implementation or an explicit
   fallback. Keep Pillow optional.
2. Run independent build steps separately. Chain dependent commands with
   `&&` or propagate failure explicitly, including failures in pipelines.
   Print completion only after checking the expected artifacts. Preserve
   the terminal's real exit status. Avoid guessing success from log text.
3. After recovery, rerun the failed check and confirm the page uses the
   new artifact. A background job ID only confirms dispatch. Check the
   [expected local page](phase-3-agent-availability.md) before reporting
   a working preview.

## Browser checks

- Follow the [browser skill](../../service/src/agent/skills/browser/SKILL.md)
  and existing control boundaries. Test at a desktop size and under mobile
  device emulation when available. Record the actual viewport dimensions
  and mode for each check. A narrow desktop window alone cannot demonstrate
  touch behavior or mobile viewport handling.
- At each available size check the expected site, image decoding, navigation,
  a representative state change, visible content and horizontal overflow.
  Verify the viewport metadata separately. Exercise touch controls where
  supported. Use a screenshot to check for clipped or overlapping content.
- If emulation, resizing or browser access is unavailable, report the
  measured coverage and the gap. Respect human takeover. Keep the report
  concise, for example “Verified the comparison switcher and image at
  537 px. Desktop and mobile emulation remain unchecked.”

## Acceptance and rollout

- [ ] Run a fixture without Pillow. A failing generator followed by a
      successful file listing cannot count as a pass. Exercise both a
      working fallback and a missing or invalid output. Confirm the agent
      reports the unresolved failure in the latter case.
- [ ] Simulate a background process exiting immediately and a different
      app answering on the expected port. Neither qualifies as ready.
- [ ] Replay a 537 px browser-only run, a desktop plus mobile run and a
      private browser handoff. Compare the final claims with recorded
      tool results. Include a fixture with overflow at only one size.
- [ ] Run the combined scenario from [Phase 2](phase-2-port-selection.md)
      through [Phase 4](phase-4-preview-links.md). Check the new port,
      original view, single launch, correct user link and validation summary.

Ship skill guidance and evaluation cases with the service. Update the
[agent spec](../../service/src/agent/agent.spec.md) and document any
remaining limits from the [browser contract](../../service/src/browser/browser.spec.md).
This phase leaves terminal semantics, browser permissions and server
binding unchanged.

## Implementation record

A temporary static site in headless Chrome verified a standard-library PNG
fallback without Pillow and a working control at 537 × 720, 1280 × 800 and
390 × 844 with mobile emulation. Only the mobile size triggered the injected
overflow. Compare the root element's scroll and client widths. The current
evaluation covers the browser fixture and shipped instructions. The live
agent and private handoff scenarios above remain manual checks.
