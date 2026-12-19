# Phase 2 · From an ordinary Unix process to an authorized service action

[Parent plan](implementation-spec.md) · [Decision record](../../design/cli-execution-and-authorization.md)

Prove the difficult parts before moving a tool family. Use a harmless
`bud context --json` command that reports the current machine name, local
terminal handle and availability without listing other Buds or credentials.
Use fixtures for mutations and approvals.

## Implementation status

The original v2 protocol (now [v10](../../docs/proto.md#terminal-cli-v10)) supports `bud context`
and `bud receipt REQUEST_ID`. Verification uses the live Unix session and
holder child birth time. A separate PTY session fails closed. A process
that survives a turn can issue a fresh command under the new policy.
The daemon snapshots that policy's generation before reading local input.

The [service](../../service/src/agent/agent.spec.md#terminal-cli) checks
the destination thread's normal terminals, worker lease and automation
policy. PostgreSQL notifications wake the gateway and worker. Missed hints
recover through scans. Mutations and approvals use test fixtures only.
Web view commands move in Phase 3. Existing model tools remain available.

Apply [0091](../../service/drizzle/migrations/0091_terminal_cli.sql) before
starting the service. Upgrade the daemon and CLI together and restart the
daemon. The holder needs no restart. See [local evidence and outstanding
checks](validation-checklist.md#phase-2-local-evidence) and
[implementation notes](../../debug/terminal-cli-generation.md).

## 2a. Identify callers in real terminals

- Extend the existing CLI parser and daemon startup. Serve a dedicated
  Unix socket per daemon installation, separate from the holder socket.
  Protect its directory and permissions, handle stale sockets safely and
  bound framing, concurrency, input and deadlines. Keep service commands
  noninteractive. Validate the local protocol version in both directions.
- Map OS-provided peer identity and live Unix session to the PTY shell
  behind one holder. Check UID, process lifetime, session membership and
  terminal liveness. Use the daemon's trusted holder mapping. Treat a
  socket path or environment hint as discovery only. Resolve collisions
  across installations, shells, machines and threads without guessing.
- Test macOS and Linux with pipes, command substitution, redirected input,
  Python, shell scripts, background jobs and a real nested coding agent.
  Test a child in a new PTY. If needed, verify intact ancestry to the
  nearest registered shell. Reject ambiguous ancestry, unrelated local
  shells, detached processes, stale peers and recycled IDs.
- Document the viable OS checks, gaps and same-account trust assumptions.
  A change to [holder IPC](../../bud/stem/stem.spec.md) needs additive
  version negotiation. Preserve existing holder and terminal contracts.
  Prefer a stable socket lookup independent of shell startup. For an old
  shell unable to find it, suggest opening another terminal and leave the
  running one intact.

**Exit** · Two Buds sharing one OS account and two terminals named `t1`
route correctly. A copied environment or guessed socket alone grants no
access. Verify the CLI works without `terminal_send` argument changes or
shell command inspection. Resolve uncertain platform support before 2b.

## 2b. Reuse thread terminals and scope each request

Use the [normal terminal store](../../service/src/runtime/terminal/terminal.spec.md)
after automation admission selects a destination. Keep handle lookup,
default selection, lazy creation, machine grants, terminal limits and lost
shell recovery unchanged.

- `existing_thread` reuses its default or a named terminal. If no terminal
  exists, open the default on first use. Inspect an occupied terminal
  before sending input. Wait or use another terminal in the same thread
  for independent work. Never interrupt a running program just to get a
  shell prompt.
- `new_thread` gets its own terminals on demand. Reuse the admitted thread
  on retry. Never resolve a handle against the thread that created the rule.
- Finishing or canceling a run ends its authority. Preserve the thread's
  terminals and normal interrupt behavior. A later human turn can continue
  in the same shell in either mode.

### Keep terminal identity separate from turn permissions

1. Bind the authenticated connection, machine, terminal session and shell
   generation to the owning thread. Revalidate on reattach. Retire stale
   bindings on disconnect, shell replacement, terminal close or grant loss.
2. Track a service-issued generation for the thread's execution state.
   Rotate it on entry to a run, park, cancellation, lease change, resume
   and return to idle. Communicate it to every attached terminal's daemon
   before accepting requests under the new state. Refuse stale or uncertain
   state while synchronizing. Snapshot the generation at local request
   receipt. Never reassign delayed requests to a newer turn.
3. During an automation, enforce [its policy](../../service/src/personal-data/automation-policy.ts)
   on every request across all thread terminals. Include the data ceiling,
   history window, grant version, evidence and origin restrictions. Check
   again at dispatch and delivery. Never route around a denial via the idle
   path or a second terminal.
4. Between turns, allow only explicitly listed terminal operations. Pilot
   `context`, web view listing and private open. Keep handoffs, human-only
   integrations and approvals unavailable without their required context.
   Missing policy, a lost lease or a pending wait is never proof of idle.
5. Document that a fresh call from a surviving process is subject to the
   new context. Test this separately from transport replay. A shared shell
   cannot prove which turn started that caller. Keep sensitive operations
   behind their current checks until their CLI design addresses this risk.

## 2c. Carry requests and enforce permissions

- Advertise CLI protocol version and operation families in `hello`. Specify
  binding metadata, typed request, reply and cancellation messages on both
  authenticated control transports under the existing envelope rules. Keep terminal
  proto 0.3, PTY bytes, offsets and command events intact.
- CLI input names an operation and typed arguments. The daemon supplies
  the verified terminal, shell generation, binding ID, execution generation,
  request ID and deadline.
  Resolve the machine from the carrier. Check the binding and ownership in
  SQL. Reject unsupported, expired, malformed and oversized requests early.
  Bound queues and rates by terminal, machine and invocation.
- Dispatch allowed idle operations through the service with a terminal
  action record. Do not manufacture an invocation. Route turn-bound requests
  to the owning worker across service instances using durable pending
  records and wakeups with recovery scans. Keep the daemon receive loop
  and worker responsive during an awaited terminal call. Never hold a
  terminal lock, transaction or provider stream waiting for a human.
  Send replies only to the originating live connection and local caller.
- Reuse domain validators and executors. Apply current access, policy and
  cancellation before dispatch and protected delivery. Serialize decisions
  with revocation at the domain write. Validate request targets independently
  of the acting context. Do not expose a generic HTTP or SQL relay.

## 2d. Persist outcomes and recover safely

Propose a binding record per terminal generation and an action record per
CLI request. Reuse existing storage where possible. Store owner, tenant,
thread, terminal, machine, binding, execution generation, request ID,
operation, input fingerprint, state, timestamps and safe outcome reference.
Require a parent invocation for turn-bound work only.
Keep exact pending inputs in protected domain storage with expiry and
cleanup. Preserve any parent terminal tool record. A pipeline can produce
several actions from one send and no output.

Claim each request atomically before an effect. Scope uniqueness to the
originating machine and stable request ID. Reject a changed binding or
payload on redelivery. A second intentional CLI execution gets a new ID.
Use request IDs as downstream idempotency keys where available. Commit a
local change with its outcome where possible. Otherwise reconcile ambiguous
dispatch or mark it unknown. No blind retry across carriers or worker fences.

Handle cancellation and a broken pipe without reporting an already committed
effect as undone. Allow a scoped receipt lookup for authorized recovery.
A receipt is a reference, never a bearer credential. Emit safe activity
after commit. Keep raw inputs, stdout and tokens out of operational logs.

**Exit** · Exercise the complete path with a real PTY, both carriers,
separate worker and gateway, parallel subprocesses, ingress saturation,
disconnect on either side of commit, a duplicate, revocation and a worker
restart. Verify no deadlock, duplicate mutation or late protected result.
Apply the shared schema, protocol, auth and rollout checklist before
enabling the first real command family.
