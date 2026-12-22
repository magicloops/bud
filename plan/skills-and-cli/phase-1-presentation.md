# Phase 1 · Present views on purpose

[Parent plan](implementation-spec.md) · Independent of CLI work

## Outcome

A user looking at a preview should be able to keep using it while the Bud
opens a browser, tests the UI and takes screenshots. An explicit handoff
should bring the right session forward with a clear reason.

## Work

- In the [thread route](../../web/src/routes/$budId/$threadId.tsx), replace
  the broad `web_view.*` reveal with a successful live open for the active
  thread and current attachment. A successful payload may omit `ok`. Check
  the actual attachment and absence of an error. A list can carry the
  current view too. Distinguish attachment refresh from revealing a pane.
- In [browser state](../../web/src/features/browser/pane.tsx), retain session
  discovery and manual selection. Reveal once per new pending handoff ID.
  Deduplicate event and inventory paths. Seed historical IDs on load and
  reconcile pending work visibly without stealing focus on replay.
- Respect dismissals, manual pane choices, terminal focus, thread switches
  and out-of-order completions. Revealing a session does not give control.
  Keep private and paused browser behavior intact.
- Add a built-in web-view skill and align frontend and browser guidance.
  Use the existing tools until their CLI phases. Retain the global port
  check before a server starts, plus browser privacy and guest-link rules.
  Keep testing on the exact local URL and presentation on the returned
  owner URL. Avoid duplicating operational detail in the base prompt.
- Use one representation of a confirmed open or handoff for both current
  events and later CLI operations. Only authenticated service state may
  drive it. Update thread, browser, agent and event specs as applicable.

## Exit evidence

Automate the reveal rules with initial inventory, live events, polling,
failure, stale results, duplicate delivery and reconnect. Exercise a local
dashboard and a sign-in handoff manually on web and mobile. Confirm testing
never changes the selected pane and takeover remains explicit. No daemon
release is required for this phase.
