# Phase 0 · What can the daemon verify?

[Plan](implementation-spec.md) · [Next phase](phase-1-availability.md)

## Decision to make

Can the daemon establish which app will receive a request **before sending any
application data over that connection**? Record the answer separately for HTTP
and WebSocket on macOS and Linux. This investigation ships no product behaviour.

## Work

1. Trace [HTTP and WebSocket opens](../../bud/src/proxy/mod.rs) and
   [HTTP client construction](../../bud/src/app.rs). Include request-body
   buffering, local address selection, redirects, connection reuse, cancellation
   and the WebSocket upgrade. Identify the point before headers, cookies, body
   or upgrade data leave the daemon.
2. Compare Linux socket ownership and process information from `/proc` with
   macOS process and socket information from `libproc`. Evaluate permissions,
   process exit, PID reuse, multiple workers and local forwarders. Use process
   start time to distinguish instances. Treat executable, entry point and
   working directory as diagnostic hints. Keep raw paths, arguments and
   environment variables out of reports and logs.
3. Prototype verification against the **connected peer** using controlled local
   fixtures. Observe whether the checked connection is the one used, including
   when the HTTP client reuses a connection. Test a dedicated connection if
   necessary. A lookup of a listening port before a separate connect leaves a
   race. No application bytes may reach an unverified replacement.
4. Decide what the daemon can attest for a single instance and what, if
   anything, proves the same app after a restart. Document the assumptions
   about local process trust, cooperating apps and forwarding layers. A process
   that forwards to an unknown backend establishes only the forwarder's identity.

## Evidence required

For each platform and transport, record the fixture, observed result, privilege
requirements, latency, cancellation behaviour and evidence that reached the
service. Use synthetic markers for request data.

- [ ] Plain dev server, runtime version manager, two entry points in the same
      directory, a restart, a different user and a multi-worker server.
- [ ] IPv4 and IPv6 serving different apps on the same port, and a single app
      listening on both. Include `localhost` address selection.
- [ ] Replacement between observation and connection, while buffering a body
      and during connection reuse. Verify which fixture received the markers.
- [ ] Docker forwarding, insufficient permissions, daemon restart and loss of
      the local identity record.
- [ ] Watcher cost at 32 endpoints, including idle load and any side effects
      of repeated loopback connections. Prefer passive observation where reliable.

## Exit

Publish the results in this folder and link them from the [index](web-view-apps.spec.md).
For each case record whether Bud can report availability, verify one instance,
and prove continuity across restarts. Define the opaque evidence, its lifetime,
its binding to a connection and the exact failure cases for Phase 2. A service
generation counter alone cannot supply local evidence.

Unsupported cases remain unverifiable. Phase 1 can proceed with availability
alone. If a supported platform needs cooperation from the app to establish
identity, bring the relevant [registration work](phase-4-registration.md)
forward before enabling protected sharing there.

## Results

[Local measurements and remaining platform checks](phase-0-findings.md).
The current evidence supports availability only.
