# Phase 3 · Present local web views from the shell

[Parent plan](implementation-spec.md) · Requires phases 1 and 2

## Deliver one complete replacement

| Command | Contract |
| --- | --- |
| `bud web-view list [--port PORT] --json` | Report saved sites across hosts and states, even stopped ones. Return the current attachment separately. |
| `bud web-view open PORT` | Preserve port-only reuse and ambiguity handling. Surface the chosen host. |
| `bud web-view open URL` | Preserve the supported loopback host, port and selected path. Support title and explicit distinct-host intent under existing policy. |
| `bud web-view close` | Detach this thread's current view. Keep disabling an explicitly identified site a separate explicit action. |

Match the [existing port model](../web-view-apps/implementation-spec.md).
Extract shared operations from the [executor](../../service/src/agent/web-view-tool-executor.ts).
Check the source machine against the current default, including on close.
Bind the intended site and attachment when admitting a change. A late
completion must never detach, disable or reveal a different site. Preserve
owner checks, audit reasons, private access, existing URLs, guest revocation
and app data behavior. Provide no CLI operation that mints a guest link.

## Skill and UI

- Teach checking the proposed port before starting a new server. A saved
  site can route to its replacement through an old share. Choose a different
  checked port or confirm intentional reuse. A failed or partial lookup
  leaves it unchecked. An empty list does not reserve the port.
- For an existing server, keep its process and host intact. Verify the
  actual local page. Distinguish listener evidence, transport availability
  and application identity. Give the owner the returned, safe `view_url`
  for the selected page. Never substitute a guest URL or stale link.
- Publish a successful current attachment independently of shell output.
  Use phase 1 presentation even if the command ran in a nested agent or
  redirected stdout. Preserve explicit dismissal and existing live links.

## Exit evidence

Run a port check from a script using a JSON parser and checking process
status. Verify it refuses to start on a saved port or lookup failure.
Open the existing localhost dashboard from a second terminal, from a nested
agent and with redirected output. Exercise IPv4, IPv6, explicit host,
port-only ambiguity, old shares, another owner's site, identical ports on
two machines, grant loss, attach failure and replay after a lost reply.

After parity, retire `web_view_list`, `web_view_open` and `web_view_close`
from model requests. Preserve transcript rendering. Update the
[proxy spec](../../service/src/proxy/proxy.spec.md) and the shared agent,
daemon, UI and protocol specs.
