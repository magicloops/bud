# Debug: Bring the iMessage test Bud online

## Environment

- December 8, 2026; macOS arm64, local service on `http://localhost:3000`, web on `http://localhost:5173`.
- Isolated PostgreSQL database `bud_imessage_live_test_20261208_01`.
- The test Bud was legitimately browser-approved through the device-claim API. Issued credentials are stored only in ignored private files.
- Related specs: [daemon](../bud/bud.spec.md), [source](../bud/src/src.spec.md), [isolation plan](../plan/daemon-dev-production-isolation.md), [messaging](../service/src/messaging/messaging.spec.md).

## Repro Steps

1. Sign in, approve the local test-device claim, and pair its thread to the verified iMessage phone.
2. Send and receive cloud-backed conversations successfully.
3. Open the test Bud in the website: its device status remains offline.

## Observed

The claim created an owned Bud and valid credentials, but the initial cloud-only test did not launch a daemon. No built daemon exists in this checkout's normal Cargo target locations. The current shell has no inherited `BUD_*` overrides. Rust/Cargo and `protoc` are available.

## Expected

The same already-owned test Bud connects through a real daemon, advertises terminal capability, and becomes available for website and iMessage testing. Existing default/production daemon state remains untouched.

## Proposed Fix

- Build this checkout's Rust daemon without application source changes.
- Materialize its existing legitimate identity and installation ID into an isolated, private state directory; never put credentials in command arguments or logs.
- Set explicit local service, working directory, name, and terminal support in that directory's `bud.env`.
- Launch the real daemon with the isolated base directory and a clean environment. Do not install or restart a system service.
- Verify an authenticated connection, online owner-scoped Bud row, and real terminal capability. Record process and validation evidence below.

## Validation

- `cargo build --manifest-path bud/Cargo.toml --bin bud` passed in 40.58 seconds.
- Built binary: `bud/target/debug/bud`; version `v0.1.29-17-gc42ba7f-dirty`, commit `c42ba7f441d3`, target `aarch64-apple-darwin`, debug profile.
- Private base: `/Users/sp/.bud-imessage-live-test` (0700). Its `identity.json`, `installation-id`, and `bud.env` are 0600. The short base avoids macOS Unix-socket pathname limits.
- Before launch, a read-only local DB comparison confirmed the issued Bud ID, installation ID, and device secret match the existing owned test Bud. No ownership or credential rows were manufactured or reassigned.
- `bud/target/debug/bud --base-dir /Users/sp/.bud-imessage-live-test doctor --format json` exited 0. Identity, terminal registry, shell, and real holder spawn/probe/kill checks passed. Local non-TLS transport and the unprepared optional browser are expected warnings.
- Started the actual daemon with explicit base/identity/terminal paths, `ws://localhost:3000/ws`, name `iMessage Test Bud`, repository working directory, and `--terminal-enabled run`. The child received an allowlist of ordinary OS variables plus `RUST_LOG=info`; no inherited `BUD_*` variables, enrollment bypass, or claim token.
- At `2026-12-09T03:21:33.833Z`, daemon logs confirmed successful WebSocket authentication and `Handshake established` for the already-owned test Bud. The database then reported `status=online`, `os=macos`, `arch=aarch64`, and `capabilities.terminal=true`.
- PID `11126`, execution session `98832`, remains running for user testing. Log: `/Users/sp/.bud-imessage-live-test/logs/daemon.log`. Private launch metadata and doctor results are in ignored `.bud-debug/imessage-live/`.
- No application source changes, production/default daemon changes, or system-service installation were needed.
- End-to-end acceptance passed at `2026-12-09T03:22:30Z`: a native iMessage requested `terminal.run` to print `BUD_LOCAL_DAEMON_OK`; the existing website conversation displayed the real terminal command, exact marker, and exit code 0; its offline banner disappeared; native Messages received the reply. Root observed all three surfaces. The daemon remains running for user testing.

A first read-only verification query referenced an absent `last_heartbeat` column and returned PostgreSQL `42703`; the corrected query used existing status, platform, version, ownership, and capability columns and passed. This was a diagnostic-query error, not a daemon or service failure.
