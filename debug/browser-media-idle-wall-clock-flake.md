# Debug: Browser media idle test wall-clock flake

## Environment
macOS, Node 22, package-local tsx, real loopback WebSocket clients/server and
synthetic BrowserControl authority. No live browser, account or provider action.

## Reproduction and observations
The final serial backend suite repeatedly failed only
`src/browser/media-idle.test.ts:83`: `idle first viewer retains sizing authority`
(`false !== true`), with 1,391 other tests passing and one optional certificate
test skipped. The unchanged test also passed twice in isolation. It sleeps for
11 real seconds and assumes the one-second sweeper and three-second native
heartbeats ran promptly throughout that interval.

The private diagnostic captured the failing check at 17,073 ms: the viewer was
ready, its authorization had another 10,000 ms, but its native-pong deadline was
already 3,064 ms past. The server socket was closing and the client was still
open; `viewer_timeout` was emitted one millisecond earlier. This proves a host
or event-loop scheduling gap crossed the actual ten-second lease. Production
correctly removed sizing authority; extending its timeout would hide the issue.

## Test-only correction
Mock Date and setInterval in this one test, leaving socket I/O and its bounded
waits real. Advance through individual three-second heartbeat windows and wait
for actual native pong events on both server sockets before advancing again.
After twelve logical seconds, the idle viewer must still have sizing authority
with no extra capture. Drive idle auth/ownership revocation through the same
controlled sweep. Finally withhold frame ACK, verify a healthy heartbeat while
the five-second ACK lease is live, then advance beyond it and require closure.

No production lease, authorization, frame-credit, protocol or database changes.
The test still exercises real WebSocket ping/pong and frame/ACK handling.
The final timeout also waits for actual receipt of the unacknowledged frame,
which proves its service ACK deadline was installed before advancing logical
time. Merely observing the daemon capture request would race delayed frame I/O.

## Validation
`DOTENV_CONFIG_PATH=/dev/null pnpm exec node --import tsx --test src/browser/media-idle.test.ts`
passed once, then passed five additional simultaneous isolated processes using
independent loopback ports. All six runs retained every original assertion plus
the explicit healthy-heartbeat-before-ACK-expiry assertion; each test completed
in approximately 0.62 seconds without waiting for real heartbeat windows.

`pnpm exec tsc --noEmit` and scoped `git diff --check` passed. The diff contains
only the test, its spec description and this note; `media.ts` is unchanged.
The coordinating agent will record the final serial-suite result separately.

An independent review identified the final capture-request/frame-receipt race.
After adding the actual-frame receipt barrier described above, three additional
simultaneous focused runs passed (about 0.62 seconds each), with every original
assertion retained.
