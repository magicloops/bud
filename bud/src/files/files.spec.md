# files

Daemon-side read-only file adapter (Phase 4.4 of the network upgrade; widened beyond the workspace root by decision D14 of the agent architecture).

## Purpose

This folder owns the daemon's local adapter for service-requested file stat/read/range streams and metadata-only file resolution. It revalidates service `file_open` requests against daemon-side policy before touching the filesystem, tries a service-provided message-time cwd hint before live terminal cwd, reads regular files anywhere the daemon's user can read except the daemon's own state directories, resolves accepted absolute POSIX paths through `file_resolve`, and streams accepted bytes over the active data-plane carrier with runtime credits.

## Files

### `mod.rs`

Phase 4.4 file implementation.

- accepts `file_open` frames from the app dispatcher
- accepts metadata-only `file_resolve` frames for absolute POSIX path preflight
- accepts optional `terminal_session_id` context resolved by the app dispatcher into one fresh terminal-session cwd query (stem OSC 7 / process introspection)
- accepts optional `resolution_hint.kind = "host_cwd"` and tries that message-time cwd first, wherever it is
- only permits `stream_type = "file_read"`
- permits `root_key = "workspace"` (the daemon's default cwd) and `root_key = "fs"` (the filesystem root; the path is relative to `/` and no cwd candidates are tried)
- validates relative POSIX paths and rejects absolute, parent-directory, backslash, empty, and root/prefix paths
- validates absolute POSIX resolve requests and rejects URL-like, Windows, backslash, NUL, home-relative, directory-syntax, and non-absolute forms
- for hinted requests, skips live terminal cwd and falls back directly to `workspace_root + relative_path` when the hint is invalid or missing the file
- for unhinted requests, tries `pane_current_path + relative_path` first, then falls back to `workspace_root + relative_path` only when the cwd candidate is missing
- rejects symlinks and non-regular files
- rejects, with `POLICY_DENIED`, any canonical path inside a denied root. The app passes the daemon's base directory, terminal state directory, identity file and installation id file: they hold the device secret and every thread's terminal output, and a machine can serve several Buds. The check runs under both roots and for cwd candidates, and each denied root is canonicalized at check time (`canonicalize_existing_prefix`), because the identity file does not exist before enrollment and `/tmp` must match `/private/tmp`
- returns `file_resolve_result` metadata for accepted absolute paths, including `resolved_against: "absolute_path"`, the `root_key` the file belongs to (`workspace` when inside the workspace, otherwise `fs`), the matching root-relative `resolved_relative_path`, size, and content identity
- supports `stat`, `read`, and single `range` modes
- enforces daemon-side `max_bytes`
- computes a content identity from file size and modified time
- rejects reads when the expected content identity is stale
- rejects a read if the file content identity changes while bytes are being read
- returns `file_open_result` accept/reject metadata on control, including optional `resolved_against` and `resolved_relative_path` metadata for accepted opens
- sends read/range body chunks as generic `stream_data` frames over the active data-plane carrier
- waits for service `stream_credit` before sending more response bytes
- stops active streams when service sends `stream_reset`
- exposes transport-disconnect cleanup that resets active file streams, clears
  the manager map, and returns canceled counts for app-level logging

## Dependencies

- [../app.rs](../app.rs) - dispatches `file_open`, owns the workspace root derived from the resolved daemon default cwd and the denied roots, routes WebSocket/HTTP2 data-stream credit/reset frames into the manager, and cancels file tasks on daemon transport shutdown
- [../transport.rs](../transport.rs) - routes generic stream frames over WebSocket or attached gRPC data according to the active transport
- [../protocol.rs](../protocol.rs) - `FileOpenFrame`, `FileResolveFrame`, `StreamCreditFrame`, and `StreamResetFrame` definitions
- [../../src.spec.md](../src.spec.md) - daemon source overview
- [../../../plan/network-upgrade/phase-4-localhost-proxy-and-file-reads.md](../../../plan/network-upgrade/phase-4-localhost-proxy-and-file-reads.md) - Phase 4 sequencing

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- Later file work needs a setting to restrict what the viewer can open (design D14 future work), parent-file-relative Markdown links, richer MIME/content-disposition handling, true large-file streaming without prebuffering, and stream outcome audit coverage beyond the service's current durable operation/stream rows.

---

*Referenced by: [../src.spec.md](../src.spec.md)*
