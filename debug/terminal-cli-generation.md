# Terminal CLI generation and schema checks

On local macOS and PostgreSQL 17, the context pilot trusts the current
attachment until a terminal reattaches. Start and end a turn in that shell
while delaying a CLI frame. The attachment is unchanged. A parked browser
invocation can also have reserves_thread false. A policy check based solely
on that flag could mistake a wait for idle. Rotate a durable generation on
turn and wait transitions and require a matching snapshot throughout.

The first service `pnpm db:push` proposed unrelated changes to existing
data before showing the new CLI tables.

```
You're about to add thread_creation_receipt_owner_key unique constraint to the table, which contains 50 items. If this statement fails, you will receive an error from the database. Do you want to truncate thread_creation_receipt table?
^C
Error: drizzle-kit push exited with code 1
```

Canceled before applying changes. Rehearse the push in a fresh local
database, check generated migration 0091 against the existing populated
schema and apply only the additive CLI changes there.

After adding transport identity, the original pilot fixture failed in `pnpm --dir service build`. Exercise the real transport row and v2 frames in the replacement fixture.

```
src/agent/terminal-cli.test.ts(63,23): error TS2345: Argument of type '{ machineId: string; current: () => boolean; send: (type: string, body: Record<string, unknown>) => Promise<void>; }' is not assignable to parameter of type 'Channel'.
  Property 'transportId' is missing in type '{ machineId: string; current: () => boolean; send: (type: string, body: Record<string, unknown>) => Promise<void>; }' but required in type 'Channel'.
```

The first v2 test run (`cd service && BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/agent/terminal-cli.test.ts`) exposed two fixture errors. Include the action state in the expected audit and clear the worker lease on success per agent_invocation_lease_check. The build targets ES2022 so use reverse and find.

```
        Expected values to be strictly deep-equal:
        + actual - expected

          {
            binding_id: '01M9Q476RCAXB82MDNG08RPYQE',
            invocation_id: null,
            request_id: '01M9Q476S76VVWN1FMS8FQW3GY',
            session_id: 'sess_01M9Q476RCJD61TACJCMA0SRYD',
        +   state: 'completed',
            thread_id: '58bfbff3-03da-45cf-828d-3c35e26f5e43'
          }

      code: 'ERR_ASSERTION'
        Failed query: update "agent_invocation" set "status" = $1, "reserves_thread" = $2 where "agent_invocation"."id" = $3 returning "id", "turn_id", "thread_id", "bud_id", "input_message_id", "origin", "source_thread_id", "source_invocation_id", "idempotency_key", "model", "reasoning_effort", "status", "reserves_thread", "attempt", "fence", "worker_id", "lease_expires_at", "next_attempt_at", "latest_start_at", "work_duration_ms", "work_started_at", "outcome_code", "cancel_requested_at", "canceled_by_user_id", "created_by_user_id", "tenant_id", "created_at", "updated_at"
        params: succeeded,false,01M9Q476VV5EY8EQ34R7Z1V676
src/agent/terminal-cli.test.ts(87,27): error TS2550: Property 'findLast' does not exist on type 'Record<string, unknown>[]'. Do you need to change your target library? Try changing the 'lib' compiler option to 'es2023' or later.
src/agent/terminal-cli.test.ts(87,36): error TS7006: Parameter 'row' implicitly has an 'any' type.
src/agent/terminal-cli.test.ts(102,20): error TS2550: Property 'findLast' does not exist on type 'Record<string, unknown>[]'. Do you need to change your target library? Try changing the 'lib' compiler option to 'es2023' or later.
src/agent/terminal-cli.test.ts(102,29): error TS7006: Parameter 'row' implicitly has an 'any' type.
src/agent/terminal-cli.test.ts(172,82): error TS7006: Parameter 'r' implicitly has an 'any' type.
```

A fresh database created by Better Auth has no default for emailVerified.
The first separate worker smoke aborted during setup and WS cleanup raced a
remaining output write. Supply the fixture's verified flag explicitly.

```
cd service
TMPDIR=/tmp SMOKE_CLI=1 SMOKE_WS_TERMINAL_MODE=offline-close pnpm exec tsx src/scripts/smoke-ws-terminal.ts
TMPDIR=/tmp SMOKE_CLI=1 pnpm exec tsx src/scripts/smoke-grpc-data-terminal.ts
  cause: error: null value in column "emailVerified" of relation "user" violates not-null constraint
  cause: error: insert or update on table "terminal_session_output" violates foreign key constraint "terminal_session_output_session_fk"
```

Use --json for the negative receipt test as the assertion reads structured stderr.
Remove unused imports and explicitly name discarded cancel fields.

```
cargo test --manifest-path bud/Cargo.toml --test terminal_stem cli_
thread 'cli_rejects_unsafe_socket_paths_and_invalid_frames' (12881409) panicked at tests/terminal_stem.rs:3762:69:
called `Result::unwrap()` on an `Err` value: Error("expected value", line: 1, column: 1)
pnpm --dir service exec eslint src/agent/terminal-cli*.ts
    8:75  error    'MachineId' is defined but never used. Allowed unused vars must match /^_/u  @typescript-eslint/no-unused-vars
  143:31  error  'operation' is defined but never used. Allowed unused args must match /^_/u    @typescript-eslint/no-unused-vars
  143:42  error  'deadline_ms' is defined but never used. Allowed unused args must match /^_/u  @typescript-eslint/no-unused-vars
```

The first broad Rust run reported a prompt arriving between the two
observations in an existing shell timing test.

```
cargo test --manifest-path bud/Cargo.toml -- --test-threads=6
thread 'awaited_observe_resolves_on_the_open_commands_finish' (12889225) panicked at tests/terminal_stem.rs:1562:5:
idle re-wait resolves settled or stalled, got Some("prompt_ready")
```

Recheck that test alone and rerun the suite without changing its expectation.

The isolated observation test passed. The concurrent rerun also reproduced
the timing failure. The terminal spec and the PromptReady arm in manager.rs
explicitly resolve a settled wait on a returning prompt, including when
the shell finishes painting after the first command snapshot. Exercise all
three permitted outcomes and keep the promptness and exact command checks.

On WS reconnect, ensureSession can return as soon as the terminal ensure
is sent. The surviving holder is available before the CLI binding is
recorded. The daemon correctly refuses the call during this interval.
Wait for a recorded attachment in the smoke before starting the probe.

```
cd service
TMPDIR=/tmp SMOKE_CLI=1 SMOKE_WS_TERMINAL_MODE=offline-close pnpm exec tsx src/scripts/smoke-ws-terminal.ts
Error: CLI failed (4): {"code":"UNAVAILABLE","next":"Check the daemon connection and CLI version, or open a new Bud terminal.","request_id":null}
  cause: Error: Cannot use a pool after calling end on the pool
```

The corrected test passed with the full suite. Three consecutive WS
offline-close runs and gRPC with and without a data stream passed.
The populated database retained its original thread receipts. Only the
reviewed 0091 SQL was applied there. The clean local push and the migration
test both installed all four triggers.
