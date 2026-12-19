# CLI context on real control transports

On macOS arm64 with the local PostgreSQL service, run from service/

```sh
SMOKE_CLI=1 TMPDIR=/tmp pnpm exec tsx src/scripts/smoke-ws-terminal.ts
SMOKE_CLI=1 TMPDIR=/tmp pnpm exec tsx src/scripts/smoke-grpc-data-terminal.ts
```

Both carriers reached a real PTY. The first WebSocket run then failed with
`Error: timed out waiting for bud context --json`. The gRPC run created
an empty redirected file. The holder-only integration test passed with sh.

Record CLI diagnostics separately from stdout and check shell lookup,
handshake and frame delivery on both transports. Expect the managed
daemon binary and an authorized, redirected context result.

Capturing stderr and exit status on each carrier exposed the same error.

```
Error: CLI failed (2): error: unrecognized subcommand 'context'

Usage: bud [OPTIONS] [COMMAND]

For more information, try '--help'.
```

The shell startup file prioritizes an older installed CLI. Supply a private
directory containing only a link to this daemon's executable and restore
its PATH priority in the zsh and bash integration after sourcing user files.

Both carriers passed with the dedicated executable link and updated
shell startup integration. WebSocket offline-close also passed with a
surviving shell on daemon restart. gRPC passed in control-only mode too.

## Protocol fixtures

`pnpm --dir service test` failed two unknown-payload checks with the
following errors after tag 192 became CliBound.

```
The error is expected to be an instance of "UnsupportedBudEnvelopePayloadError". Received "Error"
Error message:
typed protobuf payload missing frame_json bytes

Expected values to be strictly equal:
+ actual - expected

+ 'PROTO_VERSION_MISMATCH'
- 'UNSUPPORTED_PAYLOAD'
```

Move both fixtures to tag 199, still unknown in the payload range 100–199,
and verify both the decoder and the socket's error response.

The complete service suite passed after updating both fixtures.

## Custom directories

A relative terminal base can resolve differently when the PTY changes
working directory. An embedded colon can introduce a second entry when
the private binary directory is prepended to PATH. Use absolute paths,
fail closed for unrepresentable PATH entries and bound the stale endpoint
probe so a full accept queue cannot stall daemon startup.

## Stale socket fixture

`cargo test --manifest-path bud/Cargo.toml` had one intermittent failure.

```
thread 'cli_rejects_unsafe_socket_paths_and_invalid_frames' (12816837) panicked at tests/terminal_stem.rs:3658:69:
called `Result::unwrap()` on an `Err` value: Condition failed: `matches!(probe, Err(ref err) if err.kind() ==
io::ErrorKind::ConnectionRefused)`
```

The test passed in isolation. Creating and immediately dropping the
fixture in a test process concurrently spawning many holder processes
can leave the listener temporarily referenced. Create the stale socket
in a separate child that exits before the probe. Maintain the strict
refused-connection requirement for the daemon.

## Full suite recheck

A later parallel `cargo test --manifest-path bud/Cargo.toml` run stopped
in an existing browser profile lock test.

```
thread 'browser::profile::tests::unsafe_permissions_and_surviving_chrome_are_rejected' (12829492) panicked at src/browser/profile.rs:397:85:
called `Result::unwrap()` on an `Err` value: browser_profile_in_use
```

The test passed immediately in isolation. It uses a nonblocking profile
lock in the same test process as parallel child launches. Recheck the
whole suite with bounded concurrency. Keep profile locking unchanged.

The final `cargo test --manifest-path bud/Cargo.toml -- --test-threads=6`
passed, including both the CLI stale socket and browser lock tests.
