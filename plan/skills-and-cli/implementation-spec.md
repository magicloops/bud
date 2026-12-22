# Implementation plan for skills and the Bud CLI

[Phase index](skills-and-cli.spec.md) · [Design decisions](../../design/cli-execution-and-authorization.md) · [Validation](validation-checklist.md)

## Objective

A skill should be able to teach the following workflow without adding any
specialized model tools. The agent sends normal text to the shell. A nested
agent or a script can do the same work.

```sh
bud web-view list --port 5173 --json
# For this example the expected app is already running.
bud web-view open http://localhost:5173/dashboard
bud browser handoff --reason "Please sign in to continue"
```

Preserve Unix composition, existing Bud permissions and one coherent
user-visible record of what happened. Avoid a new command execution mode,
a model-specific tool discovery layer, service execution of user scripts or
a generic `bud_call` fallback. A missing machine calls for setup or recovery.

**Product decisions** · Software inside a Bud terminal acts for that Bud.
This includes installed dependencies, development servers, scripts and
other agents. The destination thread owns the terminals. An automation
reuses the selected thread's normal terminal state or starts in its own
new thread. Run completion leaves the thread's terminals intact.

Web view and browser commands require the Bud's default machine. Only a
small set of [terminal operations](../../design/cli-execution-and-authorization.md#permission-lifetime-for-bud-commands)
can run between turns.

**Personal data** · [Phase 6](phase-6-personal-data.md) requires a running
invocation for each personal data read made on behalf of a Bud. Include
its sole machine in the owner's decision. With several machines, preselect
the default and persist the owner's choices. Keep standing app access separate. Explain retained copies
and shared servers before approval.

**Integrations** · The [Phase 7a review](phase-7a-review.md) selects
Google-hosted MCP servers with the client in the Bud service.
[Google reads](phase-7b-google-reads.md) and [writes](phase-7c-google-writes.md)
need their own release and deletion checks before terminal delivery. [Public web research](phase-7d-web-research.md) has independent
eligibility and budgets. CLI v10 retires both public web tools. The Google CLI pilot
remains synthetic. Existing Google tools remain conditional. See [current status](phase-7-integrations.md).

**[Phase 8a](phase-8-agent-operations.md)** · CLI v11 adds automation
management during human turns and requires migration 0102. Automated
work waits for a granted online CLI. The destination thread still owns
the terminal. See [the protocol](../../docs/proto.md#automation-commands).

**[Phase 8b](phase-8-agent-operations.md#8b--delegation)** · CLI v12 and
migration 0103 move delegation into [five commands](../../docs/proto.md#delegation-commands).
Only human and agent turns can call them. A registered wait ends the
turn after the current step.

**[Phase 8c](phase-8-agent-operations.md#8c--bud-content)** ·
[8c.1](phase-8c1-content-publication.md) implements the service and daemon
contract in CLI v13 with migration 0104. [8c.2](phase-8c2-local-editing.md)
adds local editing and an execution context precondition on publication.
[8c.3](phase-8c3-agent-integration.md) adds the content skill and changes fork revision selection.
Edit ordinary files in a private working directory on the selected machine.
The service accepts a complete change against a known parent and returns
the Git commit. The [Phase 5 mirror](phase-5-scripts.md) distributes it
asynchronously. New chats and forks take the published revision at creation.
Existing threads refresh on compaction. Explicit `skill_load` reads the latest
publication. Historical file tools remain readable in transcripts.

**[Phase 9](phase-9-minimal-agent.md)** · [9a](phase-9a-prompt-and-tools.md)
reduces the connected fixture from 9,839 to 4,138 estimated tokens and
matches inspection to the reserving invocation. [9b](phase-9b-machine-recovery.md)
adds per-grant recovery and preserves local model choices on web and iOS.
[9c](phase-9c-validation.md) records [local results and the rollout hold](../../debug/phase-9-validation.md#validation-and-rollout).
Keep the Google exception until 7b and 7c complete. Retain CLI v13 and
migrations through 0104. Deploy gateway, worker, prompt and skills together,
then the clients. Online machine entries add optional `cli_available`.

## Shared command contract

- Extend the installed `bud` binary. Preserve install, lifecycle, diagnosis,
  upgrade and browser add-on commands. Ensure the correct binary is on PATH
  for managed, development and custom-base-directory terminals. Local help
  works offline. Support short help per command with examples and exit codes.
- Parse flags in Rust and send typed inputs with a versioned operation name.
  Validate again in the service. No raw shell evaluation by service or daemon,
  generic service URL forwarding or interpretation of terminal escape sequences.
- Human-readable by default. `--json` emits a single complete JSON value on
  stdout for success. Errors and pending receipts go to stderr in the
  selected format, leaving stdout empty. Include a machine-readable code,
  request ID when available and safe next action. No color, prompts or
  progress on data streams. Use stdin or `--file -` for structured input.
- Proposed exits are `0` completed, `1` known failure, `2` usage or invalid
  input, `3` denied, `4` unavailable before dispatch, `5` pending human
  action and `6` outcome unknown. Document pipeline failure handling.
  Reserve success for complete results or explicitly paginated responses.
  Bound input, output, page size, concurrency and wait time per operation.
- Produce a single model tool result for the existing terminal call.
  The CLI can run zero or many times within it. Publish domain outcomes
  separately for activity, approval cards, attachments and presentation.
  Never derive them from output text. A quiet pipeline must still be auditable.

## Owners and access

| Resource | Authority and attribution |
| --- | --- |
| Terminal and shell | The thread owns the terminal. The daemon proves the local association. The service checks the terminal row and live generation, owning thread, Bud and machine grant on every request. |
| Terminal CLI action | Record the thread, terminal, owner and tenant for each request. For turn-bound work also record the invocation and enforce its lease, fence and policy. Between turns permit only operations explicitly allowed in an idle thread. |
| Application API or explicit app CLI | Use the [installed credential](phase-6e-applications.md) and current installation policy. Attribute reads to the credential independently of terminal state. Never fall back between Bud and app permissions. |
| Site, browser, data or account | Reuse the owning domain's SQL-scoped lookups, feature flags, data grants and approval requirements. Never accept an acting user, thread, origin or permission set from CLI input. Validate explicitly named target resources separately. |
| Viewer, event stream and decision | Resolve the signed-in viewer and authorize the resource before listing, reading, subscribing or replaying. Stamp human decisions with the acting `user_id`. Unauthenticated requests get 401 and another owner's resources get 404. A guest link conveys no thread access. |

Never infer consent from command text, flags, return status or a loaded skill.
A pending request binds exact inputs and destination. Changing the target
after approval requires a new decision. Audit metadata references the action without
copying protected payloads. Add multi-user cases to the
[auth checklist](../init-auth/validation-checklist.md) with each new read path.

## Common migration steps

1. Record current operations, model eligibility, result shapes, approval and
   failure behavior. Identify which data the CLI would put on a machine.
2. Extract shared service behavior where needed. Keep the same validation,
   grants, auditing, cancellation and durability checks as the old tools.
3. Build the command and skill together. Test help, pipes, redirection, a
   nested process, unavailable transport and unsupported versions. Keep
   essential preconditions visible before skill load.
4. Compare real tasks against today's behavior and record results in the
   [checklist](validation-checklist.md). Remove that family's model tools,
   duplicated prompt text and unused dispatch code in the coordinated
   cutover. Retain historical transcript rendering and resume semantics, with
   placeholders for data that must be removed.
   Update prompt accounting, model context inspection, replay and compaction.
5. On a machine without the required capability, explain the upgrade or
   availability problem. Do not silently reroute work or expose a second
   privileged path. Support in-progress waits through completion or drain
   them before removing an old continuation handler.

## Contracts and rollout

Phase 1 can ship separately. For CLI phases, land service support first
with a negotiated CLI version and supported operation families on both
control transports. Upgrade and restart the daemon and installed CLI
together. Verify old holders can reattach, including their command lookup.
Coordinate web and mobile rendering before emitting new user-facing events.
Then switch skills and model catalogs. Record actual minimum builds, migration
names, deployment order and restart steps in each implementation PR.

On rollback stop new admissions first, reconcile pending effects and
preserve action and audit records. Restore a matching service, daemon and
skill catalog. A disconnect or rollback never implies a safe mutation retry.

| Changed area | Specifications to update with implementation |
| --- | --- |
| Overall model, tools and guidance | [Root](../../bud.spec.md), [agent](../../service/src/agent/agent.spec.md), [operating rules](../../AGENTS.md), [content](../../service/src/bud-content/bud-content.spec.md) |
| CLI, local socket and shell | [Daemon](../../bud/bud.spec.md), [source](../../bud/src/src.spec.md), [terminal](../../bud/src/terminal/terminal.spec.md), [stem if changed](../../bud/stem/stem.spec.md) |
| Wire, capabilities and events | [Protocol](../../docs/proto.md), [protobuf](../../proto/bud/v1/v1.spec.md), [service codec](../../service/src/proto/proto.spec.md), [transport](../../service/src/transport/transport.spec.md), [WS](../../service/src/ws/ws.spec.md), [gRPC](../../service/src/grpc/grpc.spec.md) |
| Access and persistence | [Machines](../../service/src/machines/machines.spec.md), [runtime terminal](../../service/src/runtime/terminal/terminal.spec.md), [DB](../../service/src/db/db.spec.md), [migrations](../../service/drizzle/migrations/migrations.spec.md) |
| Personal data and sharing | [Data and apps](../../service/src/personal-data/personal-data.spec.md), [proxy](../../service/src/proxy/proxy.spec.md), [components](../../web/src/components/components.spec.md), [client contracts](../../web/src/lib/lib.spec.md) and the mobile client in its own repository |
| Integrations | [Google](../../service/src/google/google.spec.md), [Google services](../../docs/google-services.md), [retrieval](../../service/src/web-retrieval/web-retrieval.spec.md), [web protocol](../../docs/web-retrieval.md) and [built-in skills](../../service/src/agent/skills/skills.spec.md) |
| UI | [Thread route](../../web/src/routes/$budId/budId.spec.md), [threads](../../web/src/features/threads/threads.spec.md), [browser](../../web/src/features/browser/browser.spec.md), [messages](../../web/src/components/message-renderers/message-renderers.spec.md) |

For DB changes update the Drizzle schema, review and apply `pnpm db:push`
locally, generate checked-in migrations with `pnpm db:generate` from
`service/` and verify on a clean and populated database. Add folder specs for
new modules. Document any SSE or daemon message changes in the protocol.
This plan itself changes no deployed contract.
