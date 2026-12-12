# Phase 4 · Give the user the right link

[Plan](implementation-spec.md) · [Previous phase](phase-3-agent-availability.md) · [Next phase](phase-5-preview-validation.md)

## Outcome

The agent checked the app at `http://localhost:4173/` and put that address
in its final message. A phone opening that URL would look for the server
on the phone. Give the user a clickable link to the page attached in Bud.
Keep the local address available for direct use on the machine.

## Address selection

| Purpose | Source | Behavior |
|---|---|---|
| Agent verification | `local_url` from the successful open | Use the exact returned host, port and path in the Bud browser or terminal. |
| User preview | `web_view.view_url` from that open | Include a descriptive Markdown link such as “Open the comparison in Bud”. Use the selected path even when the site has a different default. |
| Direct access requested on the machine | `local_url` | Label it as machine-local and keep it separate from the Bud link. |

Update [WEB_VIEW_NOTE](../../service/src/agent/web-view-tool-executor.ts),
the [tool descriptions](../../service/src/agent/tool-definitions.ts),
[system prompt](../../service/src/agent/default-system-prompt.md) and
[frontend](../../service/src/agent/skills/frontend/SKILL.md) and
[browser](../../service/src/agent/skills/browser/SKILL.md) skills together.

- Copy the returned URL. Preserve the configured scheme, hostname, public
  port and intended safe path, query and fragment. Use the requested project
  name as the link label when the saved site's title is older. Leave the
  saved title and slug intact.
- Keep credentials, one-time bootstrap grants, cookies and guest links out
  of messages. If the selected URL contains a secret, use a safe entry page
  or direct the user to the pane. The private preview requires owner access.
- If opening or attachment fails, explain the failure. Never construct a
  proxy URL from the title or fall back to a prior attachment. Separate a
  verified local page from an unverified end-to-end proxy result.

## Acceptance and rollout

- [ ] Exercise a reused site with default `/` and selected page
      `/reports?period=week#chart`. Check the final Markdown link, the
      local browser request and the attachment independently. Test a custom
      local proxy domain with port 3000, a hosted domain and IPv6 loopback.
- [ ] Cover failed attachment, a stale earlier open, unavailable transport
      and a sensitive query. Verify the agent never requests a viewer grant,
      publishes a share or tests the owner URL in its own browser.
- [ ] Open a hosted chat link from another signed-in client. Verify the existing
      [click-time resolver](../../web/src/components/message-renderers/roles/proxy-link-resolution.ts)
      obtains a fresh viewer grant for the selected page. A different owner
      receives no grant. Repeat after changing the thread's active view.
      Test a `*.localhost` development gateway on the machine hosting it.
      Its hostname still resolves locally on each device.

Ship service guidance and [agent spec](../../service/src/agent/agent.spec.md)
updates. Reuse the [existing link flow](../proxy-origin-links.md). No change
to browser authorization, URL format or the guest landing path.

## Implementation record

The built-in skills, tool note and system prompt carry the selected-page
rule. Local tests exercised custom and hosted domain configurations, safe
deep links, unavailable transport and an invalid open. Web resolver tests
passed. Cross-device clicks and live model responses remain to be checked.
