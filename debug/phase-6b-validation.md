# Phase 6b validation

macOS, managed local shell, Node 22 and disposable local PostgreSQL 17 databases.
The service test commands use BUD_DATA_DB_TEST=1. All records are synthetic.

- First `pnpm build` in service reported `TS2345: Argument of type 'Authority' is not assignable to parameter of type 'ReadScope'.`
  The denied automation branch returned null, but TypeScript kept null in the
  successful scope's type. Normalize the optional ceiling after the denial check.
  `TS2339: Property 'dataAuthority' does not exist on type 'TerminalCliStore'.`
  Exercise real admission and delivery in the 6a fixture now that these exist.
  The initial zsh wrapper reported `read-only variable: status` after the
  command. Use a different variable for the exit code.
- `pnpm exec node --import tsx --test --test-concurrency=4 src/agent/{terminal-cli,web-view-cli,personal-data-tools,automation-agent-loop,app-permission-tool}.test.ts src/personal-data/*.test.ts`
  exposed `+ 'data_permission_required' - 'DENIED'` after revocation.
  Assert the specific denial and no result. The interrupted test left
  `Failed query: insert into "agent_data_grant"` in the next fixture.
  Two policy assertions showed `+ pageBytes: undefined`. Only add the
  transport limit to CLI reads.
- `pnpm exec node --import tsx --test --test-concurrency=4 src/agent/terminal-cli.test.ts` reported `1 CANCELLED: Call cancelled` when the loopback client closed before gRPC stream end, `1 !== 0` counting earlier responses, and `Failed query: insert into "agent_data_grant"` from interrupted cleanup. Await stream end and scope the response assertion to its request.
- `cargo fmt --check` reported `Diff in /Users/adam/bud/bud/src/main.rs:29:`. Apply rustfmt to the command dispatch.
- `cargo test --lib` reported `src/browser/profile.rs:421:79: called Result::unwrap() on an Err value: browser_profile_in_use` in the parallel browser ownership test. Check the profile lock release in isolation and rerun serially.
- `cargo test --test terminal_stem cli` panicked at `tests/terminal_stem.rs:3649:13` with empty output. The send result carries command facts. Inspect retained history and screen via terminal observe.
- `pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')` failed two skill inventory assertions with `Expected values to be strictly deep-equal: + 'contacts'`. Update both the built-in catalog and the merged list, including prompt and owner route results.
- `cargo clippy --lib --bins -- -D warnings` flagged `error: useless use of format!` at `src/doctor.rs:220:26`. The literal predates the Contacts work. Run standard Clippy and check the changed paths for new diagnostics.

## Local evidence

- PostgreSQL 17 accepted `pnpm db:push` in a fresh database. In a second
  database `pnpm db:migrate` upgraded 0096 to the generated
  `0097_cli_contacts.sql`. Verified both counters in each database. The
  CLI migration test also retains a previously completed action with null
  counters.
- Service tests use two real loopback transports and a separate Node worker.
  The authenticated channel is a fixture. On both carriers a synthetic
  hidden contact returns through the permitted projection. Revoking after
  the query returns prevents the record reaching the client. Tests also
  cover filtered search, revisions, history, cursors, quota races on sibling
  terminals, an automation with a seven-day ceiling, waiting for a selected
  machine, cancellation, receipt replay and access log failure.
- The macOS holder test runs the real CLI and a local Python HTTP server
  with synthetic service replies. The server handles a denial and a fresh
  read. It prints only status and count. Inspecting history and screen shows
  the fixture name only after a direct print. Offline help, malformed stdin,
  null, duplicate and unknown fields, invalid IDs and unavailable sockets
  were also checked against the built binary.
- Rust formatting and build passed. All 258 enabled library tests passed
  serially and at four threads, with 16 ignored. Both CLI holder tests
  passed. The browser profile test passed in isolation. The default
  parallel run reproduced the lock failure on retry at immediate reopen
  after dropping the previous profile. No browser lock behavior was changed.
  Standard Clippy completed with the existing doctor warning.
- Web build and both test suites passed, 334 unit tests and 234 render tests.
  No physical phone, paired daemon, public guest or Linux rollout was tested.
- Final service build and all 1,213 tests passed, including a separate owner's contact and incomplete CLI capabilities. `git diff --check` passed.
