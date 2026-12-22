# Skills and the Bud CLI

**Status** · Phases 1–6 are implemented. Phase 5 has [manual checks pending](validation-checklist.md#phase-5-evidence).
[Phase 8a](phase-8-agent-operations.md) adds automation management. [Phase 8b](phase-8-agent-operations.md#8b--delegation) adds `bud thread` and the delegation skill. [Phase 8c](phase-8-agent-operations.md#8c--bud-content) implements [publication](phase-8c1-content-publication.md), [local editing](phase-8c2-local-editing.md) and [agent integration](phase-8c3-agent-integration.md) in CLI v13.
CLI v13 covers context, receipts, web views, browser scripts, durable
browser handoffs, Contacts, Location, Places and Health. Phase 4c retires the browser tools. Phase 5 adds the
repository mirror and an installable [preview skill](preview/preview.spec.md).
[Phase 6a](phase-6a-authorization.md) implements consent and authorization. [6b](phase-6b-contacts.md) implements Contacts. [6c](phase-6c-location.md) implements Location and Places. [6d](phase-6d-health.md) implements Health. [6e](phase-6e-applications.md) adds standing app access, owner reviews and activity. [Phase 6 rollout checks](validation-checklist.md#personal-data--phase-6) remain open. [7a review](phase-7a-review.md) is complete. [7d](phase-7d-web-research.md) runs on CLI v13. [7b and 7c](phase-7-integrations.md) have a [synthetic pilot skill](google/google.spec.md) outside the live catalog.

[Implementation spec](implementation-spec.md) ·
[Execution and authorization](../../design/cli-execution-and-authorization.md) ·
[Validation checklist](validation-checklist.md)

Most Buds should have a computer. Give the agent terminal tools and a short
skill catalog. A skill teaches the Bud to use ordinary software, including
the `bud` executable. When a workflow repeats, the Bud can turn it into a
script. Software in its terminal can exercise the Bud's permitted actions.
The service owns credentials, permissions, approvals and durable state.

Automations use the target thread's normal terminals. An existing thread
keeps its shell state. A new thread gets its own default terminal on first
use. The service checks the run's permissions in either case.

The first useful workflow is a Bud checking a port, presenting a local app
and testing it without stealing the user's view. A nested coding agent can
use the same CLI. If the user needs to sign in, a browser handoff requests
their attention.

## Phases

| Phase | Outcome | Depends on |
| --- | --- | --- |
| [1. Presentation](phase-1-presentation.md) | Reveal a private preview or a requested browser handoff once. | Independent |
| [2. CLI foundation](phase-2-cli-foundation.md) | Prove ordinary Unix execution, terminal attribution, authorization and recovery. | Independent |
| [3. Web views](phase-3-web-views.md) | First replacement of a specialized tool family, including port checks and existing services. | 1, 2 |
| [4. Browser](phase-4-browser.md) | Run browser tests and request a durable handoff through the CLI. | 3 |
| [5. Skills with scripts](phase-5-scripts.md) | Run revision-pinned workflows across machines using the existing mirror design. | 3 and the mirror |
| [6. Personal data](phase-6-personal-data.md) | Authorize Buds and applications separately and show how each uses data. | 4, 5 |
| [7. Integrations](phase-7-integrations.md) | Move Google and public web research behind skills with account and source checks. | 6 |
| [8. Agent operations](phase-8-agent-operations.md) | Migrate automations, delegation and Bud content editing. | 4, 5, 6 |
| [9. Minimal agent](phase-9-minimal-agent.md) | Simplify the initial context, guide recovery and compare task outcomes. | 8c.3 with Google tracked separately |

The phase files describe work to do. The implementation spec covers shared
contracts, owners, rollout and measures. The checklist tracks evidence across
phases. Phase 3 replaces the three web view tools with `bud web-view`. Phase 4 moves interactive browsing and handoffs to the browser skill and CLI.

## Phase 6 · Personal data

The [authorization review](phase-6-authorization-review.md) records the
pre-migration behavior and reproduced issues. The [phase overview](phase-6-personal-data.md)
sets the delivery order, retention and rollout rules.

- [6a · Authorization and consent](phase-6a-authorization.md) repairs automation reads and scopes permissions to a Bud and selected machines.
- [6b · Contacts](phase-6b-contacts.md) establishes protected CLI delivery, pagination and audit checks.
- [6c · Location and places](phase-6c-location.md) separates reads, external lookups and saving places.
- [6d · Health](phase-6d-health.md) covers workouts, sleep and local aggregation.
- [6e · Applications and activity](phase-6e-applications.md) covers standing API and CLI access, approvals and the owner dashboard.

## Phase 7 · Integrations

The [overview](phase-7-integrations.md) covers sequencing and cutover.
Record results in the [Phase 7 checklist](validation-checklist.md#integrations--phase-7).

- [7a · Google authorization review](phase-7a-google-authorization.md) traces current consent and decides account, machine and write policy.
  [Decisions](phase-7a-review.md) select the service MCP client. The
  [operation inventory](phase-7a-operations.md) maps current capabilities to
  Google MCP. [Synthetic tests](../../debug/phase-7a-google.md) verify the release race fix.
- [7b · Google reads](phase-7b-google-reads.md) adds account selection and read-only Calendar, Gmail and Drive commands.
- [7c · Google writes](phase-7c-google-writes.md) covers mutations, owner decisions, uncertain outcomes and Google tool retirement.
- [7d · Public web research](phase-7d-web-research.md) moves public search and reading to a skill while retaining evidence and citations.

## Phase 8c · Bud content

See [macOS results](../../debug/phase-8c3-cli.md) and the [Phase 8 checklist](validation-checklist.md#agent-operations--phase-8).

- [8c.1 · Publication](phase-8c1-content-publication.md) authorizes reads and commits one batch of changes to the Bud's service repository.
- [8c.2 · Local editing](phase-8c2-local-editing.md) adds writable checkouts, review, explicit publication and automatic publication after a successful command.
- [8c.3 · Agent integration](phase-8c3-agent-integration.md) teaches the workflow, refreshes content for new forks and retires the two dedicated content tools.

## Phase 9 · Minimal agent

9a and 9b are implemented. [Local measurements and validation](../../debug/phase-9-validation.md#comparison-results)
passed. Hold rollout for live agent, device and upgrade checks.

[Overview](phase-9-minimal-agent.md) · [Checklist](validation-checklist.md#completion--phase-9-and-each-rollout)

- [9a · Prompt and tools](phase-9a-prompt-and-tools.md) reviews the base prompt, skill discovery, catalog eligibility and context accounting.
- [9b · Machine and model recovery](phase-9b-machine-recovery.md) aligns agent and client behavior during setup, machine loss and reconnect.
- [9c · End-to-end validation](phase-9c-validation.md) pins the baseline and tracks paired tasks, provider usage and rollout evidence.

## Related plans

- [Machines, threads and skill mirrors](../bud-agent-architecture/bud-agent-architecture.spec.md)
- [Existing local apps](../web-view-apps/web-view-apps.spec.md) and [guest sharing](../web-view-sharing/implementation-spec.md)
- [Offline recovery](../bud-offline-mode/bud-offline-mode.spec.md)
