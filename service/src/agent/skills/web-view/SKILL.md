---
name: web-view
description: Load before starting, restarting, presenting or closing a local HTTP app. Check saved ports and show the user a direct private preview.
---

# Web views

Use a web view to show the user an app on the Bud's default machine. A browser session is for your own interactive checks or a task that needs user input.

Run `bud web-view` from a normal terminal on that machine. Use `--json` for scripts. Read the exit status before parsing stdout. An unknown outcome (exit 6) means you should check `bud receipt REQUEST_ID --json` and the current attachment before retrying. If the CLI is unavailable, check the daemon connection, version and terminal. Keep an old shell open and try a fresh terminal if needed.

## Start safely

- Show an existing service with `bud web-view open URL --json`. Leave its process under its current manager. For a known restart, check the intended endpoint and reuse it. If the project is unclear, ask before replacing another app.
- **Before launching a new project**, run `bud web-view list --port PORT --json` with the candidate port on the thread's default machine. Unfiltered inventory pages use `next_after` with `bud web-view list --after ID --json`. Port checks never paginate. An oversized port check fails. A failed or incomplete check never clears a port. Inspect `proxied_sites` independently of the current attachment. Avoid any saved port across all loopback names, even for stopped or expired views. An old link could reach the new app as soon as it starts. Never disable, rename or revoke another view to free a port.
- If a specific port is required and already saved, explain that risk and offer a fresh port or intentional reuse. Honor a choice already made. Retry a failed lookup once, then stop and report the gap.
- Check local availability too. Start the server in the background on the checked port. A simple Python HTTP server works for static sites. Disable automatic port changes where possible (Vite `--strictPort`). On a bind conflict, try another checked port. If the launcher switched ports, stop only the process you just started. After three candidates, report the conflict.
- A background job ID only confirms dispatch. Check the process output, actual port and expected page at the local address before attaching with `bud web-view open URL --json`. Retry connection refusal briefly while starting. Stop on startup error, cancellation, an error page or unexpected content. A successful GET can precede the next listener report. Never restart a working app solely because the last check said stopped.

A script can check a proposed port with Python. Proceed only when the script succeeds.

```python
import json, subprocess
check = subprocess.run(["bud", "web-view", "list", "--port", "5173", "--json"],
                       check=True, capture_output=True, text=True)
if json.loads(check.stdout)["proxied_sites"] != []:
    raise SystemExit("Choose a different checked port")
```

## Choose the endpoint

For example, run `bud web-view open 'http://localhost:5173/dashboard?tab=active#today' --title Dashboard --json`. The optional title names a new site. Use brackets for IPv6, as in `http://[::1]:5173/`. Avoid secrets in URLs.

- Preserve an explicit loopback host (`localhost`, `127.0.0.1` or `::1`) exactly. If given only a port, use `bud web-view open 5173 --json` (replace 5173 with that port) to reuse a single active view or default to localhost. If ambiguous, ask which host.
- On `proxied_site_overlap`, offer the existing host or a separate view. Use `--allow-distinct-host` with a full URL only for an explicit choice to create a separate view.
- Use `bud web-view close` to detach. It leaves the server and links intact. Only when the user explicitly wants to disable the identified site, use `bud web-view disable SITE_ID` during an active turn. This revokes its guest links.

## Verify and deliver

- Check the exact `local_url` with curl or load the browser skill for interactive checks with `bud browser exec`. The owner URL requires a signed-in Bud session. A 401 proxy_viewer_unauthorized there is expected.
- After a successful open, link the selected page in Markdown using the exact `web_view.view_url` from that call. Use the project name as the label. Preserve the scheme, hostname, public port and safe path, query and fragment. The site's default page may differ. A development gateway ending in .localhost resolves on each device locally.
- Keep credentials, grants and guest links out of chat. For a sensitive page direct the user to the pane. On failure explain the problem and avoid stale links. Give `local_url` only for requested direct access, labeled machine-local. Distinguish local verification from testing the signed-in preview.
