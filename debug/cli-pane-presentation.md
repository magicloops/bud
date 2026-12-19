# Unrequested pane switches during local testing

On macOS in the web client, thread 4194dcbe-8241-485f-9e95-fbce5f427987
opened a local app and then tested it with browser_exec. The user saw
Browser despite no handoff. Reproduce by presenting a local app, then
starting the first browser session after inventory loads. Also try a port
lookup while looking at another pane.

The inventory observer reveals any new session and the route reveals every
web view result. A list may include the current attachment. Repeated result
delivery can also navigate an existing preview again.

Keep discovery passive. Reveal once per pending handoff or successful
current attachment. Check identity after the owner-scoped attachment read,
respect intervening choices and test replay, lookup, failure and stale results.
Affected specs cover browser, threads, the thread route and agent skills.
