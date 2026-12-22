# Phase 7a · Google access decisions

Reviewed **18 December 2026** against `04ffa11`. [Brief](phase-7a-google-authorization.md) · [34 operations](phase-7a-operations.md) · [Reproduction](../../debug/phase-7a-google.md)

**Decision.** Build the agent integration against Google's hosted MCP
servers first. Run the MCP client and enforce the command list in the Bud
service. Keep future [calendar and inbox views](../../design/google-user-views.md)
outside the CLI scope.

## Baseline at 04ffa11

1. [Invocation execution](../../service/src/agent/invocation-executor.ts)
   enables Google only for human-origin turns. [AgentService](../../service/src/agent/agent-service.ts)
   also checks configuration and durable execution. Cloud chat can call
   Google with zero machines. Automation and agent-origin calls are denied.
2. [Discovery](../../service/src/google/agent-executor.ts) resolves the owner
   and live thread and Bud. It lists verified identities across that owner,
   with no separate Bud or destination selection. Read-only discovery can
   advertise writes. Actual dispatch refuses an insufficient grant.
3. [Web chat and Settings](../../web/src/features/connected-apps/connected-apps.spec.md)
   consume structured consent requests and owner-scoped inventory. Chat
   requests a specific service and level. Settings offers full access.
   [Routes](../../service/src/google/routes.ts) check the viewer and cookie
   mutation Origin. OAuth starts and returns in the same browser session.
   The [agent instructions](../../service/src/google/agent-tools.ts) supply
   the signed-in web chat link for clients without a consent card. The iOS
   source review found no native Google task card. A fresh message continues
   work after OAuth. This is account consent, without per-action review.
4. [Connection management](../../service/src/google/connections.ts)
   binds targeted consent to the Google subject and verifies one-time state.
   The [refresh lease](../../design/google-connection-concurrency.md)
   coordinates token replacement across replicas. Refresh can narrow scopes
   without changing the grant epoch. The service checks both before fetch.
5. On return the executor checks the turn and owner again. It can still
   release an in-flight read after the owner removes the account or revokes
   that service. The [probe](../../debug/phase-7a-google.md) reproduced both.
   The next call correctly fails. This is a current issue independent of MCP.

## What Google has published

- Google's [rollout guide](https://developers.google.com/workspace/guides/quota-usage-tiers)
  gives **February 1, 2027** for external agents to use Google Workspace
  MCP servers or Google's `gwscli`, which uses MCP. It describes an
  internal-use exception and separately mentions quota limits on direct
  REST calls. A quota ceiling does not establish permission to use REST.
  Plan for Bud as an external product even on a machine the user owns.
- The [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools/)
  covers supervised agents and orchestration. Routing agent requests through
  our own API, CLI or proxy does not settle the upstream requirement. It
  limits processing to active authorized work, prohibits training and
  evaluation datasets, and restricts retention on disconnect or revocation.
  Its **30-day** limit is specifically for Google Technical Information,
  a category excluding user data. It supplies no general mailbox cache TTL.
- The [Workspace developer policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)
  recognizes email clients, some productivity features and specific Drive
  sync uses. It requires appropriate use, minimal permissions, disclosure,
  consent, controls and limited transfers. The [API terms §§5 and 8](https://developers.google.com/terms)
  address content-owner permission, cache headers, portability and deletion.
  Do not assume the account holder owns every message or shared document.
- Verify the actual Cloud projects, user population, reviewed use cases,
  restricted-scope verification, security assessment and model-provider
  handling before release. These are publication-based engineering decisions,
  not confirmation that Google has approved Bud's particular integration.

## Choosing the agent connection

| Option | Benefit | Decision |
| --- | --- | --- |
| Existing REST | Best match for today's search, draft and concurrency semantics | Baseline only for external agent work. Reconsider on specific published permission or written clarification. |
| Google's CLI | Google handles MCP details | Interactive input and credentials in a model-controlled shell conflict with independent approval. A service subprocess still needs isolation and durable review. |
| Service MCP client | Bud keeps policy, credentials, review and cancellation. Google applies its own controls. | Chosen. Accept a smaller initial feature set. Verify each schema and account type. |

Use fixed Google server endpoints and the primary `/mcp/v1` toolset.
The service acts as the client. A Bud receives no arbitrary MCP tool name,
OAuth token, server URL or approval capability. Pin reviewed operations,
reject unexpected fields and test schema changes. The narrower self-mode
endpoint can omit items. Never silently change endpoints to avoid a review.
See [toolsets](https://developers.google.com/workspace/guides/mcp-server-tools)
and [approval guidance](https://developers.google.com/workspace/guides/mcp-elicitation).

### OAuth and ownership

Today [sign-in](../../service/src/auth/auth.ts) and [Workspace](../../service/src/google/config.ts)
share client settings. The [Calendar](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server),
[Gmail](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server)
and [Drive](https://developers.google.com/workspace/drive/api/guides/configure-mcp-server)
setups require a client designated for AI agents for delegated user OAuth.
Create a dedicated agent client. Keep sign-in independent.
[Google revocation](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)
can invalidate the user's grants across clients in one project. Evaluate
separate projects for independently revocable products with Google. Otherwise
show the shared impact and require reconnect for each affected purpose.
Follow [OAuth policy](https://developers.google.com/identity/protocols/oauth2/policies)
for unused tokens and scope changes. Never revoke a shared sign-in grant
implicitly as part of a local toggle.

- Preserve logical account IDs and verified subjects. The existing
  `google_connection` is unique per owner and subject. Model separate
  agent credentials, epoch, pending flow and refresh lease per account.
  Bind ciphertext to owner, account and OAuth client. Reject
  callbacks for another session, purpose, subject or stale epoch. Require
  fresh consent for a different client. Never transplant refresh tokens.
- Store a versioned Bud permission per owner, Bud, account, service and
  access ceiling plus the selected `bud_machine` grants. Include the sole
  machine in one owner decision, preselect the default among several and
  allow changes. No selection means no machine delivery. A changed default,
  new grant, clone or regrant cannot inherit approval. Same-account token
  refresh cannot expand access. A disconnect, lost service or replacement
  credential invalidates affected decisions. Fresh review restores access.
- Only the owner sees full inventory. Show a Bud only permitted accounts.
  Resolve one unambiguous choice or ask for a selection. Pin the connection
  on every call and page. Keep Add, targeted reconnect and explicit per-account
  reads. Ask for consent in the signed-in UI when no account is available.
  Never reveal the existence of another owner's or unapproved account.
- Resolve the viewer at admission and replay. Scope SQL to owner, recheck
  Bud, thread and machine through authorized helpers, and stamp tenant,
  `created_by_user_id` and actual decision actor. Use 401 signed out and
  404 for foreign resources. Keep downstream Google authentication errors
  distinct. Require Origin checks on cookie mutations and a trusted UI
  outside the agent session. Keep the signed-in web link on iOS.

## What one task can do

**Reads.** A reusable Bud permission sets the ceiling. Bind the requested
service, account, scope of work and destination to an explicit owner task
for this invocation. A standing watcher, including one serving guest
requests, can issue fresh commands during a later human turn. An invocation
alone cannot prove relevance. Start with reviewed read parameters and allow
continuation pages for the same query. Widening the request requires a new
decision. No idle, automation, delegated, app-key or offline fallback.
The current service-only human flow without a machine will lose direct
Google tools at cutover.

**Writes.** Require one explicit owner decision per mutation, including
draft and label changes. A standing low-impact grant would save prompts
but would let any surviving process make unrelated changes. Bind the
decision to immutable inputs, provider operation, recipient or destination,
account, machine grant version, invocation, preconditions and expiry.
A change invalidates the review. Approve locally before the first call
because Google may execute immediately. Google may also ask about a read.

**Google prompts.** Handle `input_required` as a separate pending state.
Store opaque `requestState` and the original arguments encrypted on the
service. Park once and issue a safe exit-5 receipt. Show the server prompt
and offered choices in trusted UI with their true scope. The model cannot
answer. Recheck the binding and current permissions, then submit only the
owner's choice with the identical tool and arguments per the
[elicitation protocol](https://developers.google.com/workspace/guides/mcp-elicitation).
A saved Google choice cannot bypass Bud policy. A block or an unsupported
challenge stops the call. Distinguish this continuation from retrying an
uncertain write. On lost dispatch evidence keep the action unresolved.
Resume only the original work. Do not replay a pipeline.

**Release.** Recheck terminal and invocation authority, policy version,
selected grant, live scopes and account epoch before dispatch and again
at publication. Serialize that final decision against revocation. If a
write completed, preserve a minimal outcome even when its contents must
be withheld. Record owner-visible activity for quiet pipelines with no
content or raw arguments.

## Retention and cutover

Bud currently retains Google tool evidence with chat. A persistent PTY
adds the holder ring, service history, subprocesses, local files and
viewers. The personal-data assumption that old exports can stay forever
cannot simply be carried over. Trace source and purpose through tool
inputs, replies, derived text, compaction, forks, model providers and
backups. Keep sensitive data out of logs, skill mirrors and test corpora.
Use ephemeral data and removable references where feasible. A placeholder
can preserve transcript structure after a purge. Do not assume deleting
the OAuth row or using a quiet pipe removes copies.

Before raw output reaches a terminal, settle retention and deletion for
copies the service cannot recall. Until then prototype with synthetic
records. Do not introduce a separate client UI to work around this gate.

1. The [late release fix](../../debug/phase-7a-google.md#fix-and-verification)
   covers future publication. Scope historical transcript cleanup
   independently of CLI delivery. Inventory existing exposure without
   exporting real payloads. Decide treatment of historical data with
   Google and privacy counsel.
2. In [7b](phase-7b-google-reads.md), add the reviewed schema, migration,
   owner controls and mock MCP tests. Test clean and populated upgrades.
   Keep the CLI unavailable to real accounts while staging. Do not expose
   parallel grants through the old tool pair.
3. In [7c](phase-7c-google-writes.md), validate the selected writes and
   recovery. Before the published deadline, move eligible external agent
   operations together or disable affected calls. Explain unavailable
   operations explicitly. No automatic REST fallback. Preserve recovery
   for outstanding work without resending it.
4. Coordinate service, workers, web, mobile and daemon versions per the
   [rollout plan](implementation-spec.md#contracts-and-rollout). Roll back
   by stopping admission, keeping revocations effective and settling
   pending decisions. Keep sign-in independent. [7d](phase-7d-web-research.md) can proceed independently.
