---
name: web-view
description: Load before starting, restarting, presenting or closing a local HTTP app. Check saved ports and show the user a direct private preview.
---

# Web views

Use a web view to show the user an app on the Bud's default machine. A browser session is for your own interactive checks or a task that needs user input.

## Start safely

- Show an existing service with `web_view_open`. Leave its process under its current manager. For a known restart, check the intended endpoint and reuse it. If the project is unclear, ask before replacing another app.
- **Before launching a new project**, call `web_view_list` with the candidate `target_port` on the thread's default machine. The unfiltered list only covers 50 recent views. Inspect `proxied_sites` independently of the current attachment. Avoid any saved port across all loopback names, even for stopped or expired views. An old link could reach the new app as soon as it starts. Never disable, rename or revoke another view to free a port.
- If a specific port is required and already saved, explain that risk and offer a fresh port or intentional reuse. Honor a choice already made. Retry a failed lookup once, then report the gap before launching on an unchecked port.
- Check local availability too. Start the server in the background on the checked port. A simple Python HTTP server works for static sites. Disable automatic port changes where possible (Vite `--strictPort`). On a bind conflict, try another checked port. If the launcher switched ports, stop only the process you just started. After three candidates, report the conflict.
- A background job ID only confirms dispatch. Check the process output, actual port and expected page at the local address before attaching with `web_view_open`. Retry connection refusal briefly while starting. Stop on startup error, cancellation, an error page or unexpected content. A successful GET can precede the next listener report. Never restart a working app solely because the last check said stopped.

## Choose the endpoint

- Preserve an explicit loopback host (`localhost`, `127.0.0.1` or `::1`) exactly. If given only a port, omit `target_host` to reuse a single active view or default to localhost. If ambiguous, ask which host.
- On `proxied_site_overlap`, offer the existing host or a separate view. Set `allow_distinct_host` only for an explicit choice to create a separate view.
- Use `web_view_close` to detach. Set `disable` only when the user explicitly wants the proxied site disabled.

## Verify and deliver

- Check the exact `local_url` with curl or browser_exec. The owner URL requires a signed-in Bud session. A 401 proxy_viewer_unauthorized there is expected.
- After a successful open, link the selected page in Markdown using the exact `web_view.view_url` from that call. Use the project name as the label. Preserve the scheme, hostname, public port and safe path, query and fragment. The site's default page may differ. A development gateway ending in .localhost resolves on each device locally.
- Keep credentials, grants and guest links out of chat. For a sensitive page direct the user to the pane. On failure explain the problem and avoid stale links. Give `local_url` only for requested direct access, labeled machine-local. Distinguish local verification from testing the signed-in preview.
