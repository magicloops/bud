# Phase 8c.2 · Local editing validation

[Plan](../plan/skills-and-cli/phase-8c2-local-editing.md) · macOS, Rust 1.100,
Node 22 and isolated local PostgreSQL 17 through 0104. Synthetic owners
and separate gateway and worker processes. No model calls.

## Daemon restart with an existing head

From `service/` with the debug daemon built and the disposable database selected,
run `SMOKE_CLI=1 SMOKE_CONTENT=1 SMOKE_WS_TERMINAL_MODE=offline-close pnpm exec tsx src/scripts/smoke-ws-terminal.ts`.
The initial real-terminal run passed. The restart run reported

```
2026-12-19T22:46:52.635307Z  WARN mirror update failed error=None code="download_failed"
2026-12-19T22:46:53.305943Z  WARN mirror update failed error=None code="download_failed"
AssertionError: (('checkout',), 4, '{"code":"UNAVAILABLE","draft":null,"head":null,"next":"mirror is failed","request_id":"01MA87S7RG5XEDKFNA5CRYBPJH"}\n')
```

The fixture started the HTTP mirror only inside the terminal probe. The
restarted daemon needed that endpoint during reconnect, before the probe.
Keep the fixture available for the full lifetime of both transports and
check the retained draft after the restart. Continue to reject a failed
mirror in the CLI. See the [scripts spec](../service/src/scripts/scripts.spec.md).

The restart test passed with the HTTP fixture available throughout.
It retained unpublished text, kept the previous head, and denied an
attempt to publish another session's draft.

## Literal editor arguments

`bud/target/debug/bud content edit -m test -- echo --version` exited
successfully outside a terminal and printed

```
bud v0.1.30-17-gadd686b-dirty (commit add686b3019c, target aarch64-apple-darwin, profile debug)
```

The early version scanner looked beyond the argv separator. Stop checking
Bud flags at `--` and exercise the child's flags in the real-terminal probe.

## Results

- `pnpm --dir service build` passed. From `service/` the PostgreSQL suite
  with `BUD_DATA_DB_TEST=1` passed all 1,223 tests using
  `pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`.
- From `bud/`, `cargo build` and `cargo fmt --check` passed.
  `cargo test --lib -- --test-threads=1` passed 266 tests with 16 ignored.
  `cargo test --test content_cli` passed three tests and
  `cargo test --test terminal_stem cli_` passed two.
  `cargo clippy --lib` reported the existing `useless_format` warning
  at `src/doctor.rs:220`.
- The local socket tests held a publication after acknowledgement,
  verified the request ID on disk, attempted a concurrent publication,
  changed the file and returned a confirmation or dropped the connection.
  The confirmed draft showed only the later edit. The interrupted draft
  showed its pending ID offline and blocked replay. Corrupt reads emitted
  no partial output. Denied editors never ran and extra files prevented
  temporary cleanup.
- With `SMOKE_CLI=1 SMOKE_CONTENT=1`, the WebSocket restart run above,
  `pnpm exec tsx src/scripts/smoke-grpc-data-terminal.ts` and the same
  command with `SMOKE_GRPC_DATA_MODE=control-fallback` passed. A Python
  editor wrote and ran a new skill script inside a real holder. The next
  checkout retained its executable bit. An earlier turn's child could finish
  successfully after a new turn began. The service refused automatic
  publication, then permitted a fresh explicit publish of the reviewed
  draft in the original terminal.

Linux remains untested. No additional database migration for this step.
Upgrade the service, worker and daemon with the matching v13 contract.
