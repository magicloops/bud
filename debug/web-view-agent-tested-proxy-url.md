# Debug: the agent tested its site through the web view URL and got 401

## Environment

- Production, 2026-12-10 00:57–01:03 UTC. Thread `e604118b-150d-4535-add9-ab47688bbf02`
  (Bud "Buddy"): "make a custom birthday website in a 90s style".
- The owner's browser: Chrome 158 on macOS.
- Investigated with read-only queries against the production database.

## What happened

1. **01:00:27** The agent started `python3 -m http.server 4173 --bind 127.0.0.1`.
2. **01:00:31** It opened a web view for `127.0.0.1:4173`, which created
   `vassili-birthday-1ettfw.bud.show` (`access_policy` `private_owner`, state `ready`).
3. **01:00:32** The owner's web UI minted a viewer grant, consumed it, and got a viewer
   session, used at 01:00:33. The owner's web view authenticated.
4. **01:00:45** The agent ran `browser_exec`, opening `https://vassili-birthday-1ettfw.bud.show/`
   in the Bud browser on the machine.
   - Its own snapshot read `{"error":"proxy_viewer_unauthorized"}`. The agent did not mention it.
   - Its later smoke tests went to `http://127.0.0.1:4173` directly and passed.
5. **01:01:25** The agent reported the site done.
6. **01:02:03** The owner: "The proxy is showing unauthorized". This was most likely the browser
   panel, which still showed the 401 page.
7. **01:02–01:03** The agent misdiagnosed it.
   - It `curl`ed the public URL from the machine and got the same 401.
   - It concluded the "preview's access gate" was broken.
   - It closed and reopened the web view, and opened a second one for `localhost:4173`
     (`vassili-birthday-k0m2md`), which fails the same way for the same reason.
8. Asked to reload the proxy, the owner's web view worked as expected.

## Cause

A `*.bud.show` URL is an authenticated proxy from the machine's localhost to the owner's account.
- It opens only with a viewer grant, which only the owner's signed-in Bud client gets.
- The Bud browser and `curl` on the machine get no grant, so they always get 401. That is
  correct behaviour.
- To test a local app, the agent should use its local address.

Nothing told the agent this:

- **The web view result** gave it `view_url` and `access_policy: "private_owner"`, with no
  meaning attached and no local address.
- **The `frontend` skill** asked it to test in the browser but never said at which address.
  It also named a tool that no longer exists (`web_proxy`).
- **The `browser` skill** said "web_view remains the local app preview surface", which reads as
  "preview local apps through the web view".
- **The 401 body** was a bare code, so it read like a fault.

The agent also reported success over a snapshot that showed an error page.

The owner recalls the web view itself may also have failed at some point. The database cannot
confirm or rule that out:
- Denied gateway requests are not recorded.
- Each viewer session shows use only in the seconds after it was created.
- The first site was only detached, not disabled, so its link stayed valid.

If it happens again, check the service access log for 401s on the site's host. If the logs show
the owner's browser being denied, consider adding `Partitioned` to the viewer cookie. It is set
`SameSite=None; Secure` inside a cross-site iframe, which a browser blocking third-party cookies
refuses.

## Fix

- **Web view results** (`service/src/agent/web-view-tool-executor.ts`):
  - `open` adds `local_url`, the app's loopback address.
  - `open` and `list` add `note`: `view_url` is for the user, and it returns 401 to the agent's
    browser and curl, which is expected. Check the app at its local address.
  - `view_url` stays: the tool payload is also the stored tool message.
- **The `frontend` skill** has a "Running and previewing" section:
  - the web view is for the user;
  - test at the local address;
  - a check passes only when the page shows the site, and an error page is a failed check;
  - `web_proxy` is renamed to `web_view_open`.
- **The `browser` skill:** the browser is for the public web and for testing local apps at
  their local address. The web view is only for showing a local app to the user; never test
  through its URL.
- **The system prompt:** the same, in the web view guideline and the public-web note.
- **The gateway 401** now carries a fixed `message`: "This web view is private. Open it from
  Bud while signed in." It names no site, owner or machine.

Spec files: `service/src/agent/agent.spec.md`, `service/src/routes/routes.spec.md`.

## Not done

There is no agent eval for this yet. Its scenario: build a static site, open a web view and
verify it. It fails if the agent opens the `bud.show` URL, or reports success over an error page.
