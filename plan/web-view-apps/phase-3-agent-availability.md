# Phase 3 · Describe availability accurately

[Plan](implementation-spec.md) · [Previous phase](phase-2-port-selection.md) · [Next phase](phase-4-preview-links.md)

## Outcome

In the local run the first proxied page loaded about 260 ms before the
listener changed to running. The tool reported a stopped listener alongside
a summary promising HTTP and WebSocket availability. Give the agent enough
context to verify startup without launching a second server.

## Changes

Update the [web view executor](../../service/src/agent/web-view-tool-executor.ts)
and [agent guidance](../../service/src/agent/default-system-prompt.md).
Use the same serialized observation in the open summary and the structured
result. Preserve the existing error codes, retry hints and listener values.

| Evidence | What the agent can conclude |
|---|---|
| HTTP or WebSocket transport available | Bud can carry that protocol to the machine. Application support remains untested. |
| Transport unavailable | State which transport is affected and its reported reason. A local check can still succeed when the proxy is unavailable. |
| Listener running | The last probe found a listener. Verify the expected page locally. |
| Listener stopped | The last probe found no listener. A recent start may take time to appear. |
| Listener unknown | There is no current observation. Keep stale, missing and unwatched endpoints unknown. |

For example, “Reused localhost:4173. HTTP and WebSocket transports are
ready. The last check found no listener. If you just started the app,
verify its local URL.” List summaries describe the transport once and
leave individual observations on each row.

Check startup output and expected content at the server's local address.
Once attached, use the returned `local_url` for further checks. On connection
refusal, retry briefly within a bounded startup
budget while the process is starting. Stop on an explicit startup error,
unexpected content or cancellation. A successful local check can precede
the next observation. Never restart a working app solely because of a
stopped sample. Do not infer WebSocket or hot reload support from HTTP.

## Acceptance and rollout

- [x] In [executor tests](../../service/src/agent/web-view-tool-executor.test.ts),
      cover running, stopped and unknown with HTTP available, WebSocket
      unavailable, and a disconnected machine. Check open and list summaries.
- [ ] Replay stopped → successful local GET → running. Verify one launch,
      one attachment and no wait for the next daemon sample on success.
      Exercise a permanent startup failure and a running listener serving
      the wrong project.
- [ ] Preserve [Phase 1](phase-1-availability.md) freshness and guest
      admission behavior. No synthetic running state, new network probe in
      the tool executor, automatic iframe reload or change to link usage.

Deploy with the service and update the [agent spec](../../service/src/agent/agent.spec.md).
No daemon timing, protocol or database change.

## Implementation record

Executor tests cover the stopped to running transition, a missing watch,
HTTP-only transport, both transports and a disconnected machine. The tool
does no extra probing. Agent behavior during real startup is a separate
evaluation.
