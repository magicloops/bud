# Execution and authorization for the Bud CLI

[Implementation plan](../plan/skills-and-cli/implementation-spec.md) · [Phases](../plan/skills-and-cli/skills-and-cli.spec.md)

**Decided** · The CLI behaves like an ordinary Unix command. Software
running inside a Bud terminal can act as an extension of that Bud.
The agent uses the existing terminal tools. There is no special launch
syntax, command predeclaration or model-facing dispatcher.

**Proposed** · How to identify a terminal, limit the lifetime of access and
coordinate nested actions with the service. These details need validation
with real shells before we move sensitive operations.

## What this enables

```sh
bud web-view list --port 5173 --json | jq '.proxied_sites | length'
bud web-view open "http://localhost:${PORT}/dashboard"
bud browser handoff --reason "Please sign in to continue"
```

A shell function, Python subprocess, installed package or nested coding
agent can invoke the same executable. Shell expansion, stdin, stdout,
redirection and exit status work as usual. The port example only counts
matches. A failed lookup or incomplete pipeline leaves the port unchecked.

```text
Bud → terminal_send(text) → existing shell → script or pipeline → bud CLI
                                                                    │
                                                          Unix domain socket
                                                                    ↓
Client ← committed state ← service operation ← authenticated link ← daemon
                                   │                                  ↑
                                   └── result or pending receipt ─────┘
```

The CLI returns results to its caller. The service owns approvals, durable
state and UI events. A script may consume a result without printing it or
sending it to the model.

## D1. Trust software in the terminal

The service attributes a CLI request to the Bud and thread through the
terminal. It cannot tell whether the model, a person typing in the pane, a
package installer or a background server meant to run it. None of those
callers can supply human approval. Skills can be edited, and even a pinned
[skill revision](bud-repository-mirror.md) carries no permissions.

| Alternative considered | Benefit | Decision |
| --- | --- | --- |
| Trust the entire machine account | Works in any local shell | Too broad for a machine shared by several Buds. |
| Trust programs in a verified Bud terminal | Real scripts and pipelines, including commands chosen at runtime | Chosen. Every program in that context shares the permitted scope. |
| Authorize a separate launch with explicit arguments | Narrower authority per command | Would require an additional execution path and exclude ordinary nested CLI calls. |

**Consequence for shared apps.** A guest gets no CLI authority from a web
view link. A server started inside a Bud terminal can itself call the CLI,
including in response to guest input. Treat that server and its dependencies
as trusted with whatever the terminal can do. Do not give a public endpoint a
generic bridge to the CLI. Separate untrusted workloads from sensitive data
on an isolated machine or OS account. Removing a grant cannot recall prior
exports.

## D2. Establish the terminal locally

Use a daemon-owned Unix domain socket with an owner-only directory and
restricted socket permissions. The CLI may inherit a non-secret path to
choose the correct daemon installation. Treat all request fields as input.
No owner token, service credential or permanent grant belongs in the shell,
holder arguments, skill mirror or terminal history.

[Stem starts the shell in a new Unix session](../bud/stem/src/pty.rs).
Test resolving the local socket peer's OS identity and live session against
the shell behind exactly one current holder. This works conceptually for a
pipe with no TTY on stdin. Establish the mapping from the daemon's own
holder records. Verify process lifetime and shell generation, including
PID reuse and reconnection. Recheck on each connection. A UID, environment
variable, terminal handle or claimed session ID alone is insufficient.

A nested agent may start a new PTY. Evaluate live ancestry to the original
holder for that case, including competing Bud terminals. Refuse detached,
ambiguous and unverified callers. If platform behavior makes this unreliable,
resolve the association design in phase 2 before enabling operations.
An ordinary shell outside Bud keeps local administration and help.

This assumes a trusted OS account, installation and daemon. Terminal
association prevents accidental routing across Buds. It cannot isolate
mutually hostile programs able to alter the daemon, its files or sibling
processes under the same account.

## D3. Select the machine and the period of authority

The daemon identifies the source machine through its authenticated
connection. Bind local resources to it. Initially [web views](../service/src/agent/web-view-tool-executor.ts)
and [browser sessions](../service/src/agent/browser-tool-executor.ts) require
the Bud's default machine. Reject a mismatch with actionable guidance.
Never retry localhost on a different machine, even if the default changes.

### Thread selection is already part of automation admission

[Regular deliveries](../service/src/personal-data/automation-admission.ts)
and [existing-contact runs](../service/src/personal-data/bootstrap-admission.ts)
resolve the destination before admitting an invocation. Use normal thread
terminal selection from there.

| Target | Terminal behavior |
| --- | --- |
| `existing_thread` | Reuse that thread's default terminal or a named terminal within it. Preserve the working directory, environment, running programs and history. |
| `new_thread` | Each admitted run gets a new thread. Open its default terminal on first use. It has no access to the originating thread's terminal handles. |

Both modes follow normal first-open, busy, lost, restart and close behavior.
No dedicated automation shell or end-of-run teardown. New threads separate
terminal sessions, while files and other OS resources can still be shared.

### Proposed permission lifetime

The terminal identifies the thread throughout the shell's lifetime. The
service decides what that context can do for **each request**.

- **Between turns** allow only explicitly designated operations. Start by
  evaluating web view list and private open so a nested agent can present
  its work after Bud finishes. Retain ownership and grant checks. An idle
  terminal cannot stand in for a human-origin turn.
- **During a run** apply the invocation's policy to all CLI calls from
  the thread, including background calls. A restricted automation limits
  even a pre-existing watcher while it runs. A missing, stale or parked
  run never falls back to idle permissions.
- **For actions requiring a continuation** such as browser handoff, require
  an eligible live invocation. A persisted decision resumes only that work.

**Limit of a shared shell** · The service can reject requests delayed from
a prior turn. It cannot infer who originally started a process making a
fresh request. A watcher left by an automation can attempt a new call during
a later human turn, and the automation can see shell state left by the user.
A turn's policy limits new service actions. It cannot isolate existing files,
history or processes. Where a command requires stronger evidence of intent,
use an independent approval bound to that action or retain the existing
service tool until the CLI can preserve its checks.

## D4. Authorize each operation on the service

Resolve the live terminal, [machine grant](../service/src/machines/grants.ts),
owning thread, Bud, owner and current execution state from service records.
Check grant and terminal validity on every request. For turn-bound work
also check the invocation, lease, worker fence and cancellation. A daemon
assertion establishes the local caller's terminal, never the user's consent.
Apply the underlying domain's permissions, account selection, resource
ownership, browser state and [automation policy](../service/src/personal-data/automation-policy.ts).
Recheck authority at the effect, protected result delivery and resumption.
A command can only narrow that scope.

The CLI parses shell arguments into a typed operation. The service validates
it independently and calls the existing domain logic. One terminal input
may produce zero or many operations. Record each operation separately with
its terminal and thread. Link a turn-bound action to the invocation.
Preserve provider call IDs for conversation history without attributing a
background call to a specific line of input.

## D5. Handle interruption and decisions

Give every CLI invocation a stable request ID for delivery retries. Record
the request before dispatch. The [worker](../service/src/agent/invocation-worker.ts)
owns the right to advance the invocation. A gateway can receive a CLI
request while the worker is waiting for terminal output. The worker must
service the request concurrently without giving the gateway its lease.

A handoff or consent request stores the exact action and parks the invocation
durably. The CLI exits with a distinct pending result. The owner responds
through the authorized product UI. Resume once from the stored outcome.
A script that needs the decision can query its receipt on a subsequent
authorized run. Neither the process nor its pipeline resumes automatically.
A CLI exit or broken pipe cannot prove a remote effect failed.

For a lost reply, look up the action or reconcile provider state. Where an
effect is uncertain, report that outcome and avoid automatic repetition.
[Phase 2](../plan/skills-and-cli/phase-2-cli-foundation.md) covers races and
delivery. [Phase 4](../plan/skills-and-cli/phase-4-browser.md) exercises the
first durable handoff.

## D6. Return useful results without leaking credentials

Use clean stdout for data, stderr for diagnostics and an explicit exit
status. Support bounded JSON, pagination and stdin. The service publishes
confirmed activity independently of terminal text. Keep screenshots and
other binary attachments out of PTY replay.

Data printed to a terminal can reach the machine's ring, the service's
retained output, viewers and model history. A pipe or file can keep the
payload off the screen while making it available to local programs.
[Phase 6](../plan/skills-and-cli/phase-6-personal-data.md) defines the
additional decision to permit that export. Provider credentials remain in
the service.
