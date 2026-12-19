# Phase 4 · Browser work and durable handoffs

[Parent plan](implementation-spec.md) · Requires phase 3

## Browser commands

Keep `bud browser prepare`, `status` and `remove` for add-on management.
Add runtime commands for the current browser skill's operations, including
`bud browser exec --file -` for scripts and a way to request screenshots.
Preserve the current runtime, session ownership, budgets and result
semantics. Route all operations through the browser service and its
control checks. Do not offer a direct local browser control bypass.

Keep screenshots as bounded, authorized attachments associated with the
CLI action. Ensure the agent can actually see the image on its next model
step without embedding binary output in terminal history. Count and replay
the attachment once. Run automated tests and navigation in the background.
Show Browser on manual selection or a new handoff.

## First durable wait

```sh
bud browser handoff --reason "Please sign in to continue"
```

1. Resolve the exact thread, workspace, browser session, invocation, CLI
   request and control state. Reject unavailable sessions, unsupported
   origins and conflicting handoffs before any visible effect.
2. Use the existing [handoff lifecycle](../../service/src/agent/invocation-repository.ts).
   The worker must accept this request while awaiting a terminal response.
   A background caller can also arrive after the terminal call has already
   returned. In that case reserve a continuation at the next safe step
   boundary without rewriting the completed tool result. If the turn has
   already ended, reject the request. Serialize this decision with stop,
   completion and other waits. Atomically store the decision and continuation,
   park the invocation and expire its execution generation. Keep the
   terminal intact and release the lease.
   Only the winning park emits the handoff.
3. Return a pending receipt with nonzero status to the current CLI caller.
   The receipt is a final acknowledgement to that caller only. It contains
   no protected result and authorizes no further actions.
   Teach scripts to stop on pending. The shell can keep running local code.
   Later input or an exit code cannot settle the parked action. Suppress
   duplicate model results and trailing calls after the park.
4. Reveal the session once with the reason. The user takes control explicitly.
   Respect private mode, user-initiated takeover and cleanup. Resume from a
   verified return of control with one durable result, even if the original
   terminal has disappeared. Recheck ownership and current grant. Inspect
   browser state before acting again.

Make the wait handling reusable for later consent requests. Preserve domain
differences between a grant, an approved effect and a browser return.
Never let a command approve its own request.

## Exit evidence

Test ordinary scripted browsing and image delivery, user takeover mid-call,
two concurrent requests for help, denial, stop, worker failover, CLI exit,
terminal loss, machine deletion and return after service restart. Check that
a second browser session, viewer or thread cannot resolve the wait and that
no terminal output changes pane selection. Prove a single continuation for
the request, including when its originating terminal call already ended.

Migrate the browser skill and retire `browser_exec` and
`browser_request_handoff` from the live catalog. Update service and
[daemon browser](../../bud/src/browser/browser.spec.md) specs, the
[service browser contract](../../service/src/browser/browser.spec.md)
and shared UI, invocation, attachment and protocol docs.

## Phase 4a implementation

[CLI v11](../../docs/proto.md#terminal-cli-v11) now supports
`bud browser exec --file PATH` and stdin, with an optional summary and
JSON output. Scripts share the existing REPL, browser controls and capture
limits. Run screenshot cells in the foreground. The next terminal result
in the live invocation collects committed image references. A script
finishing after the invocation cannot start a new turn.

Apply `0093_terminal_browser_exec.sql` after 0092, deploy the service,
then restart the upgraded daemon with its matching CLI. Keep the migrations
on rollback. There is no new UI event. [Evidence](validation-checklist.md#phase-4a-evidence)
includes real headless Chrome and separate gateway and worker processes.

## Phase 4b implementation

[CLI v5](../../docs/proto.md#browser-handoff) adds the handoff command
for human-origin turns. The gateway captures the ready browser and the
worker checks it again during a dispatched terminal send or wait, before
a tool call, between steps or before committing a final answer. A committed
park returns exit 5 and releases the lease. Only verified browser return
can resume this work. The original terminal can disappear.

Apply `0094_terminal_browser_handoff.sql` after 0093 before service startup.
Restart the daemon with its matching CLI. Keep the additive migration on
rollback. Existing browser controls and the Phase 3 web client suffice.
See [evidence](validation-checklist.md#phase-4b-evidence) and
[workspace return checks](../../debug/browser-cli-handoff.md).

## Phase 4c implementation

The [browser skill](../../service/src/agent/skills/browser/SKILL.md) teaches
script execution, the REPL API, output limits, screenshot delivery and human
handoffs. The system prompt retains the private-control rule. Both provider
schemas and their model dispatch paths are gone. Historical tool results,
images and parked waits keep their original identities. The UI still uses
the service's handoff event to reveal Browser. Ordinary script output cannot
select a pane.

Drain active provider calls before switching service workers. Machines need
the Phase 4b daemon, v5 CLI and prepared browser add-on for these workflows.
Check any Bud-specific overrides of the browser skill for old tool names.
The Phase 3 web client and migrations through 0094 suffice. Phase 4c adds
no migration or wire changes. See [evidence](validation-checklist.md#phase-4c-evidence)
and the [benchmark and prompt notes](../../debug/browser-cli-retirement.md).
