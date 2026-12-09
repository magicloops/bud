# Debug: production crash, `write after end` on an SSE stream

## Environment

- Production `bud-service` on Render, Node 22.12.0, 2026-12-09, shortly after PR #190 deployed.
- Logs: `service-logs-12-8-26.txt` (excerpt from Render; not checked in).

## Observed

- The user deleted a Bud (`DELETE /api/buds/bud_01M4FS26AB0DTR78N2G0JFCC15`, 200).
- Two open agent streams then received about eight `agent.resync_required` events each, in the
  same millisecond, and detached. The thread-list stream closed.
- The process then died:

```
Error [ERR_STREAM_WRITE_AFTER_END]: write after end
    at ServerResponse.write
    at reply.raw.write (dist/access-log.js:50:36)
    at Readable.ondata
    at Readable.read [as _read] (it-to-stream/src/duplex.js:36:23)
Emitted 'error' event on ServerResponse instance
 ELIFECYCLE  Command failed with exit code 1.
```

- Every request got 502 until Render restarted the instance. The web showed "nothing loading".

## Cause

`fastify-sse-v2`'s `reply.sse(event)` pushes the event into a queue (`reply.sseContext.source`,
an `it-pushable`). `it-to-stream` pipes that queue into the response **asynchronously**. Three
places queue a final event and then call `reply.raw.end()` synchronously:

| Where | When |
|---|---|
| `runtime/agent-runtime-state.ts`, the attach listener | `agent.resync_required` from `invalidateReplay` |
| `routes/threads/agent.ts` | Attaching with a cursor that can no longer be replayed |
| `routes/threads/list-stream.ts` (`stop()` after `resync_required`) | A thread-list membership change, such as deleting a Bud |

The queued event is then written after the end. Node emits `ERR_STREAM_WRITE_AFTER_END` as an
`'error'` event on the `ServerResponse`. Nothing listens for it, so it becomes an uncaught
exception and the process exits.

Two things make the agent stream case worse:

- Its listener stays registered after `end()`, until the socket's `close` fires, so the later
  events in the burst are also written after the end.
- `InvocationEvents` calls `failed()` (and so `invalidateReplay`, which resyncs **every** open
  agent stream) once for each invocation whose reload throws. The eight resyncs are eight
  failed reloads. Their error is not logged (`invocation_publication_failed` is logged without
  it). Why the reloads failed after the Bud delete is still open. It does not matter for the
  crash: a single resync is enough.

## Fix

- `runtime/sse-stream.ts`, `endSseStream(reply)`: ends the plugin's queue
  (`reply.sseContext.source.end()`), so the pipe writes what is queued and then ends the
  response itself. With no stream started, it ends the response directly. The three call sites
  use it.
- The agent listener removes itself and ignores further events once it has sent a resync.
- `access-log.ts` adds an `'error'` listener on every response that logs the error (code only).
  An error on one response then ends that response, not the process.
- `invocation-events.ts` logs the reload error, so the next `invocation_publication_failed`
  says why.
- `process-handlers.ts`: the service had no process-level handlers. An unhandled rejection is
  now logged and the service keeps running. An uncaught exception is logged, then the server
  closes and the process exits for Render to restart it (within 10 seconds). The review behind
  this found more gaps, listed in `TODO.md` ("Unhandled failures that reach the process
  handlers").

Tests (`sse-stream.test.ts`, `access-log.test.ts`, against a real server):

- `endSseStream` delivers the queued events, then ends the response with no error.
- A burst of eight `invalidateReplay` calls, followed by another event, ends the agent stream
  with exactly one `agent.resync_required` and no response error.
- An `'error'` emitted on a response is logged as `Response stream error`, and the request
  completes.

The write after end itself did not reproduce in-process. It depends on the response not having
finished when the pipe reads the queued event, which a remote client's socket allows and
loopback does not. Ending the queue, rather than the response, removes the race.

## Still open

- Why eight invocation reloads failed right after the Bud delete. The next occurrence logs the
  error with `invocation_publication_failed`.
