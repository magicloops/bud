# Phase 2 · Choose a port for a new project

[Plan](implementation-spec.md) · [Previous phase](phase-1-availability.md) · [Next phase](phase-3-agent-availability.md)

## Outcome

When the agent starts a new project, prefer a port with no saved web view
and no running server. An idle port can still have an owner URL, browser
sessions and guest links. Starting a server on that port can expose the
new project through an old link **before** the agent calls `web_view_open`.

## Decide before starting the process

| User intent | Agent action |
|---|---|
| Show an existing service, including one run by another agent | Open it directly. Leave its process alone. Keep the existing [host and port rules](../proxy-origin-links.md#loopback-overlap). |
| Restart a known project | Reuse its intended endpoint. Check the running service before launching another process. |
| Create an unrelated project with no required port | Check the proposed port against the owner's saved views and local availability. Pick another candidate on a match or bind conflict. |
| Create an unrelated project on a specific saved port | Before launch, explain that existing URLs and any active links may reach the new project. Offer a fresh port or intentional reuse. Respect an explicit choice already made. |

When the intent is unclear and reuse would replace another project, ask
which project or port the user intended. A matching title, directory name
or listener state alone cannot establish continuity.

## Implementation scope

1. Extend `web_view_list` with an optional integer `target_port` from 1 to
   65535. The [current lookup](../../service/src/proxy/proxied-site.ts)
   returns at most 50 recent rows. Apply the port predicate in SQL **before**
   the limit. Include all loopback names and saved states, even stopped,
   unknown, disabled and expired entries. For an automatic choice any match
   is enough to skip the candidate. Only active links can grant guest access.
2. Keep the unfiltered list and current thread attachment intact. Resolve
   the acting owner and current thread's granted default machine on every
   call. Filter by owner and machine in SQL. Return existing site metadata
   only. Never expose sharing status, guest identities, keys or tokens.
   If the lookup fails, retry within the startup budget. If it still fails,
   report the gap before starting a new server on an unchecked port.
3. Carry the optional argument through the tool schema, parsing, execution
   and transcript replay. Update the [system prompt](../../service/src/agent/default-system-prompt.md)
   and [frontend skill](../../service/src/agent/skills/frontend/SKILL.md).
   Choose a checked port explicitly. Disable automatic port hopping where
   supported and retry a bind failure with another checked candidate.
   Before attaching, verify the actual port and expected project content
   at the server's local address. If the launcher switched ports, stop
   only the process the agent just launched and retry on a checked port.
   Bound retries and report a conflict if no candidate works.
4. Keep the existing [creation lock and overlap choices](../proxy-origin-links.md#loopback-overlap).
   Creating a second URL on a port cannot isolate traffic to the old one.
   Never silently rename, disable or revoke the original view to clear a port.

This is a best-effort check. The list cannot reserve a socket or prevent a
concurrent or externally launched process from taking a port. Preserve the
owner's port-reuse warning. Leave server binding policy unchanged.

## Acceptance and rollout

- [ ] Seed a stopped view on 4173 behind 50 newer rows, with a synthetic
      active guest link. Start an unrelated project. Verify the check happens
      before launch, a different port is used and the old link never serves
      the new project's marker. The old view and link remain unchanged.
- [ ] Cover all loopback names, an occupied port with no view, an unavailable
      lookup, a bind race and a launcher that selects an unexpected port.
- [ ] Verify a known restart keeps its URL and an existing external service
      needs no launch. Exercise both responses to an explicit port conflict.
- [x] Test tool argument replay, invalid ports, another owner, a second
      machine and grant removal between calls. Add the cases to the
      [ownership checklist](../init-auth/validation-checklist.md).

Ship the service tool and guidance together. Update the [agent spec](../../service/src/agent/agent.spec.md),
[proxy spec](../../service/src/proxy/proxy.spec.md) and [tool documentation](../../docs/proto.md),
including the older omitted-host description. No new browser route or writes.

## Implementation record

The service filters the agent's saved views by port before the 50-row limit.
The executor test seeds a shared view behind 50 newer rows, checks all three
host names, owner and grant boundaries, and opens a different port. It
checks the old link is unchanged. Live model choices and bind races remain
manual checks.
