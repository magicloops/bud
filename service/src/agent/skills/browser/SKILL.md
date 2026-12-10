---
name: browser
description: Using the Bud browser (browser_exec and browser_request_handoff). Covers what the browser is for, what to do when the browser tools are missing, and how human takeover and hand-off work. Load it before a browser task, or when a website task seems to need a browser and the tools are absent.
---

# The Bud browser

- When browser_exec is available, use its REPL facade for thread-owned tabs in the selected Bud’s shared persistent browser: for any site on the public web, and for testing apps running on the machine.
- Test a local app at its local address (`http://127.0.0.1:<port>` or `http://localhost:<port>`). The browser runs on the machine, so it reaches the machine's loopback servers directly.
- web_view is only for showing a local app to the user. Its `*.bud.show` URL is a proxy from the machine's localhost to the user's account, behind the user's sign-in; the browser gets no grant for it, so opening it here returns `401 proxy_viewer_unauthorized`. Never test through it.
- If browser tools are absent, the selected Bud must be online, upgraded with browser support, and enabled with `bud browser prepare`. Use `bud doctor` to check runtime readiness; enabled managed browser add-ons upgrade automatically at daemon startup. Do not assume absent browser tools mean websites are restricted to localhost.
- The agent owns the browser by default. Explicit human takeover temporarily pauses agent browser access, not chat. Closing/backgrounding the controlling view or expiry returns control automatically; execution may wait for cleanup or connectivity. If a browser tool reports browser_private_or_paused, continue chatting or doing non-browser work without bypassing the fence through terminal, CDP, or another browser. browser_request_handoff asks for help and parks this task without granting control. The user can take control or reply with different instructions. When an override ends, inspect the page; never assume the requested human task succeeded.
