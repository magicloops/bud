# Listener and connection evidence

[Phase 0](phase-0-connection-verification.md) · [Phase index](web-view-apps.spec.md)

## Decision

Ship availability independently. Keep `app_identity` unadvertised. A process
and endpoint match is insufficient even for a perfect process lookup. The
fixture changes the handler behind one address within one process while a
previously accepted connection remains open. The next connection and the old
one have the same peer address and reach different handlers. The executable,
PID, process start time and working directory all match.

The next experiment for protected apps is explicit enrollment of a cooperating
app that authenticates the connection itself. Move the relevant
[registration work](phase-4-registration.md) ahead of protected forwarding.
No implicit trust on first use. A TLS terminator or a shared development
certificate by itself cannot distinguish the apps behind it. Keep the cohort
restriction and the port warning in place. Verification and automatic
consolidation remain blocked.

## What ran

Run `python3 spikes/web-view-connection.py` from the repository root with
Python 3 and OpenSSL. The script binds private fixtures on ephemeral loopback
ports, uses temporary keys and synthetic request bytes, and requires no
elevated privileges. It sends no identity evidence to a service.

| Environment | Availability | HTTP | WebSocket | Continuity |
|---|---|---|---|---|
| macOS arm64, plaintext | Both loopback families tested | Same address can select a new handler | Same ambiguity before upgrade | Unproven |
| macOS arm64, isolated TLS fixture | Local only | Approved credential received POST marker | Approved credential received upgrade marker | Credential continuity only |
| Linux | No local runtime available | Pending | Pending | Unproven |
| Container or forwarding process | Backend attribution untested | Unverified | Unverified | Unproven |

- Ten rounds of 32 sequential IPv4 connections took about 2 ms per round
  at the median. Each round caused 32 empty accepts. An application can see
  and log these connections. This measures the fixture, not idle CPU in the
  deployed watcher. The daemon bounds observation to eight concurrent endpoints
  every five seconds and sends no request bytes.
- On macOS, `lsof` scoped to the fixture's own PID and listening descriptor
  confirmed the same endpoint and process before and after replacement.
  This is a controlled counterexample to treating process matches as proof.
- The fixture checks address-family separation, fresh and retained connections
  across listener replacement, and a connection cancelled before any payload.
  On a fresh TLS connection using a fixture-specific trust root, the replacement
  credential failed before the client released either marker. These are
  synthetic upgrade bytes. The experiment does not implement a WebSocket
  conversation or production certificate enrollment.
- The live Rust daemon and service passed both proxy smoke scripts on macOS.
  Each creates an owned web view, observes running, closes the fixture and
  receives a stopped delta over its own control carrier.

## Where to enforce proof

In [the Rust adapter](../../bud/src/proxy/mod.rs), HTTP builds the request,
buffers the body and calls `request.send()` through a shared client from
[app.rs](../../bud/src/app.rs). The connection may already exist. The WebSocket
path builds a request and calls `connect_async`, combining connection and
upgrade. A separate probe ahead of either call cannot vouch for the peer.
A future authenticated connector needs to bind proof to the very connection
used for application data, forbid cross-binding pooling and cancel pending
opens on invalidation. Keep proof material local and send only an opaque
reference scoped to machine, registration, endpoint, generation and current
control session. Expire the reference on disconnect, replacement or loss
of evidence. Refuse uncertain bindings before sending the request.

Before enabling identity, run the platform matrix on Linux and macOS,
including process visibility under different users, version-managed runtimes,
multiple workers, container forwarding, lost local state, and cancellation
during a buffered upload. Evaluate passive observation cost and permissions.
Exercise a real Rust authenticated connector and WebSocket upgrade with the
same positive and negative cases. The Python fixture alone cannot qualify a
platform for protected opens.

## Subsequent implementation

The earlier gate applies to inference from processes. The [enrollment
implementation](implementation-spec.md#enrollment-and-cutover) now supports
explicitly pinned TLS connections and advertises the independent capability.
The service smoke scripts exercise the Rust connection itself on macOS.
