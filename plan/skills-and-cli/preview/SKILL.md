---
name: preview
description: Check candidate web view ports or show an existing loopback page with a known marker.
compatibility: Run on the Bud's default machine with the terminal CLI.
metadata:
  requires: python3
  bud-cli: web_view.list web_view.open
---

Load web-view first for the port safety rules. Use the pinned root from this load when ready. Set ROOT to that absolute directory, quoted. Write generated files elsewhere.

```sh
printf '%s\n' 5173 5174 | python3 "$ROOT/preview.py" check
python3 "$ROOT/preview.py" show http://localhost:5173/dashboard --expect Dashboard
```

Check all candidates before starting a server. Only a successful check with no saved endpoints on that port clears the saved-link check. Verify local availability separately. Never replace a service on a saved port without the user's explicit agreement. Show verifies the existing service and opens the requested page. Preserve the exact returned web_view.view_url.

Use pipefail when available. Stop on any error. Exit 5 is pending human input. Exit 6 means an effect may have happened. Keep the original request_id, check bud receipt REQUEST_ID --json and inspect the attachment before deciding whether to make another request. A restart creates new requests. Earlier commands can succeed independently.
