# db

## Connected Google account

`googleConnectionTable` / `google_connection` (0070) stores direct Google OAuth
connections. Migration 0072 changes uniqueness to (Bud owner, verified Google subject).
Pending Add attempts have a null subject and remain hidden from inventory. Owner is required with cascading auth-user FK;
tenant is nullable. AES-GCM credentials bind owner/row/OAuth client. Google subject,
email and granted scopes describe the connected account. OAuth state/session are
hashed and expire in 10 minutes; PKCE and tokens remain encrypted. Row locks are
held only for local edits, never across a request to Google; `grant_epoch` rises
when authorization changes, and refresh, API use and the OAuth callback compare
it before sending or saving. `refresh_lease_until` is set by the one service
instance refreshing the tokens (see the Google spec, Concurrency). Encrypted per-service
access (`none|read_only|read_write`) intersects actual scopes before dispatch;
revocation clears pending OAuth state. Inventory filters by owner in SQL.
Migration 0072 changes only the unique constraint. `google-accounts-migration.test.ts`
checks existing encrypted grants, pending consent, refresh leases, and account uniqueness.
See [validation](../../../debug/multiple-google-accounts-validation.md).

`googleDriveWriteLeaseTable` / `google_drive_write_lease` (0071) coordinates
Bud writes to a shared Drive file across service instances. Its primary key
is the SHA-256 hash of the Drive file ID. Each claim stores the holder,
acting Bud user, nullable tenant and database expiry. Keeping the owner stamp
independent of the auth user row lets an in-flight reservation survive account
deletion. Access to file contents still requires the caller's own Google grant.

## Atomic opening-message receipt

`thread_creation_receipt` reserves `(created_by_user_id, creation_key)` durably.
It stores a SHA-256 semantic fingerprint, ULID, owner/tenant and nullable foreign
keys to thread, message and invocation. Deletion nulls references without freeing
the key; there is no TTL or stored request body. Retry queries recheck all owner
and context associations. Creation and invocation admission share one transaction;
new message/invocation rows inherit the thread tenant. Migration: `0048_lush_timeslip.sql`.

Database layer using Drizzle ORM with PostgreSQL.

## Purpose

Web retrieval adds `webRetrievalRequestTable` and `webRetrievalArtifactTable`
(migration `0037_huge_wendigo.sql`): owner/thread/Bud composite foreign keys,
required owner stamps and nullable tenant ids, unique turn/call receipts,
request status checks, artifact size/expiry and owner/budget indexes. Durable
receipts preserve the ten-request budget after artifact expiry; artifacts expire
after seven days. Reviewed SQL was applied locally in a transaction after
aborting unrelated db:push constraint changes; see
[debug note](../../../debug/web-retrieval-db-push.md). No deployment performed.

Provides type-safe database access for all persistent data: buds, threads, messages, terminal sessions/output, browser-auth user/profile records, device-claim bootstrap state, push notification state, and daemon transport/operation durability.

## Files

### `client.ts`

Database connection setup:

```typescript
export const pool = new Pool({
  connectionString,
  max: Number(process.env.PG_POOL_MAX ?? 10)
});

export const db = drizzle(pool, { schema });
```

**Exports**:
- `pool` - Raw `pg.Pool` for direct SQL or shutdown
- `db` - Drizzle ORM instance with schema
- `Database` - Type of `db`
- `Schema` - Type of schema module

**Environment**:
- `DATABASE_URL` - Connection string (default: `postgres://postgres:postgres@localhost:5432/bud`)
- `PG_POOL_MAX` - Max connections (default: 10)

### `schema.ts`

Drizzle schema definitions. Defines all tables:

#### Core Tables

| Table | Purpose | Key Columns |
|-------|---------|-------------|
| `machineTable` | Claimed daemon installs. Ids predate the Bud/machine split (`b_<ULID>` before it, `m_<ULID>` after) because installed daemons keep theirs. `createdByUserId` is NOT NULL; unique `(machineId, createdByUserId)`. Removing a machine is a soft delete (`deletedAt`, `0086`): the row stays so references keep their history, and every lookup excludes it | `machineId`, `installationId` (cleared on delete), `name`, `os`, `arch`, `capabilities`, `status`, `deviceSecret` (cleared on delete), `createdByUserId`, `deletedAt` |
| `budTable` | The agent a thread talks to. Owns no machine and can exist with no grant. `createdByUserId` is NOT NULL; unique `(budId, createdByUserId)` | `budId` (`bud_<ULID>`), `name`, `accentColor`, `originMachineId`, `createdByUserId` |
| `budMachineTable` | Grants: this Bud's threads may use this machine. Composite foreign keys to `bud` and `machine` on the owner make "grant owner = Bud owner = machine owner" a database invariant; a partial unique index allows one default per Bud | `budId`, `machineId`, `isDefault`, `createdByUserId` |
| `enrollmentTokenTable` | Legacy one-time registration tokens retained for migration/debug compatibility; gateways no longer accept these for production enrollment | `tokenHash`, `expiresAt`, `consumedAt` |
| `deviceAuthFlowTable` | Browser-mediated device claim state | `flowId`, `installationId`, `pollSecretHash`, `status`, `approvedByUserId`, `machineId` |
| `deviceInstallClaimTable` | Authenticated one-command daemon install claim state | `installClaimId`, `claimTokenHash`, `createdByUserId`, `expiresAt`, `redeemedAt`, `redeemedMachineId` |
| `threadTable` | Conversations | `threadId`, `budId`, `title`, `modelId`, `reasoningEffort`, `lastActivityAt`, `messageCount`, `lastAttentionMessageId`, `lastAttentionMessageCreatedAt`, `lastAttentionKind`, `deletedAt`, `createdByUserId` |
| `messageTable` | Chat messages plus browser-visible artifacts (reasoning rows, compaction marker rows) | `messageId`, `clientId`, `threadId`, `role`, `content`, `metadata`, `createdByUserId` |
| `llmCallTable` | Provider invocation ledger for same-provider replay, cache diagnostics, and reconstruction-mode metadata | `llmCallId`, `threadId`, `turnId`, `stepIndex`, `provider`, `model`, `requestMode`, `providerResponseId`, `usage`, `cacheMetadata`, `createdByUserId` |
| `llmCallItemTable` | Ordered provider input/output items attached to an LLM call | `llmCallItemId`, `llmCallId`, `threadId`, `direction`, `role`, `kind`, `sequence`, `toolCallId`, `canonicalPayload`, `providerPayload`, `visibility`, `messageId` |
| `agentContextCheckpointTable` | Durable service-owned model-context compaction checkpoints | `checkpointId`, `threadId`, `trigger`, `reason`, `phase`, `status`, `summary`, `replacementHistory`, compacted-through message/LLM boundaries, token counts, owner stamps |
| `agentQuestionRequestTable` | Durable `ask_user_questions` request/response rows | `questionRequestId`, `threadId`, `turnId`, `callId`, `clientId`, `status`, `request`, `clientResponse`, `toolResult`, `clientResponseId`, `answeredByUserId` |
| `threadReadStateTable` | Per-user thread read watermarks for unread/badge math | `threadId`, `userId`, `lastSeenMessageId`, `lastSeenMessageCreatedAt`, `lastSeenAt` |
| `pushEndpointTable` | Owned mobile push endpoint registrations | `endpointId`, `userId`, `installationId`, `platform`, `provider`, `appId`, `token`, `enabled`, `invalidatedAt` |
| `pushNotificationOutboxTable` | Durable push delivery queue | `notificationId`, `userId`, `threadId`, `messageId`, `kind`, `status`, `dedupeKey`, `collapseKey`, `attemptCount`, `nextAttemptAt` |
| `deviceSessionTable` | Durable daemon control-session epoch | `deviceSessionId`, `budId`, `status`, `gatewayInstanceId`, `capabilities`, `lastHeartbeatAt`, `drainStartedAt` |
| `transportSessionTable` | Durable transport connection/session record | `transportSessionId`, `deviceSessionId`, `budId`, `transportKind`, `status`, `lastSeenAt`, `drainStartedAt` |
| `budOperationTable` | Durable daemon-directed operation lifecycle | `operationId`, `budId`, `threadId`, `terminalSessionId`, `operationType`, `trafficClass`, `state`, `idempotencyKey`, typed error columns |
| `budStreamTable` | Durable daemon stream lifecycle and checkpoints | `streamId`, `operationId`, `budId`, `streamType`, `state`, `sendOffset`, `receiveOffset`, `creditWindowBytes`, `resetReason` |
| `proxySessionTable` | Phase 4 localhost proxy session contract | `proxySessionId`, `budId`, optional `threadId`, optional `operationId` / `activeStreamId`, target host/port, allowed methods, state, expiry, revocation, audit correlation |
| `proxiedSiteTable` | Durable product web-proxy resource | `proxiedSiteId`, `budId`, `displayName`, `slug`, `endpointHost`, loopback target host/port/path, access policy, enabled/expiry/renewal fields, audit correlation |
| `threadWebViewTable` | Current thread attachment to a durable proxied site | `threadId`, `budId`, `proxiedSiteId`, optional `selectedPath`, owner stamps |
| `proxiedSiteViewerGrantTable` | Short-lived one-time viewer bootstrap grants for proxy-domain auth | `viewerGrantId`, `proxiedSiteId`, `grantHash`, `redirectPath`, `expiresAt`, `consumedAt`, `authSessionId` |
| `proxiedSiteViewerSessionTable` | Cookie-backed private-owner viewer sessions on proxy endpoint hosts | `viewerSessionId`, `proxiedSiteId`, `tokenHash`, `expiresAt`, `lastSeenAt`, `lastRefreshedAt`, `revokedAt`, `authSessionId` |
| `fileSessionTable` | Phase 4 file session contract | `fileSessionId`, `budId`, optional `threadId`, optional `operationId` / `activeStreamId`, root key, relative path, permissions, max bytes, state, content identity, expiry, revocation, audit correlation |
| `auditEventTable` | Append-only audit foundation for daemon/network events | `auditEventId`, `budId`, `userId`, `operationId`, `streamId`, `eventType`, `eventData` |

#### Personal Data Ingestion

`data_owner_state` serializes owner quota accounting. `data_installation` and `data_collection_epoch` bind producer partitions to authenticated owners with revocation state. `data_event` stores immutable canonical-hashed raw envelopes, unique by owner/client event ID. `data_processing_job` is inserted atomically with each new event and unique by event/processor version; future workers own projection processing. Composite owner foreign keys prevent cross-account associations. New rows require `created_by_user_id` and carry nullable `tenant_id`. Receipt indexes are not a commit-safe publication cursor.

Migration `0024_true_luminals.sql` was generated and reviewed; equivalent schema was applied locally with `pnpm db:push`. PostgreSQL integration validation passed after correcting the synthetic auth-user fixture (see [debug note](../../../debug/personal-data-ingestion-db-test-failure.md)); staging migration verification remains pending. The ingestion phase is incomplete.

#### Auth Tables (`auth` schema)

| Table | Purpose | Key Columns |
|-------|---------|-------------|
| `authUserTable` | Better Auth user records | `id`, `name`, `email`, `emailVerified`, `image` |
| `authSessionTable` | Better Auth browser sessions | `id`, `token`, `expiresAt`, `userId` |
| `authAccountTable` | Linked OAuth accounts | `id`, `providerId`, `accountId`, `userId` |
| `authVerificationTable` | Better Auth verification tokens | `id`, `identifier`, `value`, `expiresAt` |
| `authJwksTable` | Better Auth JWT signing keys | `id`, `publicKey`, `privateKey`, `createdAt`, `expiresAt` |
| `authOAuthClientTable` | OAuth client registrations | `clientId`, `clientSecret`, `redirectUris`, `grantTypes`, `metadata` |
| `authOAuthRefreshTokenTable` | OAuth refresh-token storage | `token`, `clientId`, `sessionId`, `userId`, `expiresAt`, `scopes` |
| `authOAuthAccessTokenTable` | OAuth access-token storage / JWT references | `token`, `clientId`, `sessionId`, `userId`, `refreshId`, `expiresAt`, `scopes` |
| `authOAuthConsentTable` | Remembered OAuth consent state | `clientId`, `userId`, `referenceId`, `scopes`, `updatedAt` |

#### Profile Table

| Table | Purpose | Key Columns |
|-------|---------|-------------|
| `userProfileTable` | Bud-owned profile metadata layered on auth users | `userId`, `username`, `createdAt`, `updatedAt` |

#### Terminal Session Tables (Thread-Scoped)

| Table | Purpose | Key Columns |
|-------|---------|-------------|
| `terminalSessionTable` | Thread-scoped terminal sessions. A thread can hold several live rows (cap 8, enforced in `openTerminal`); historical closed rows are kept | `sessionId`, `threadId`, `budId`, `handle` (`t1`, `t2`, …; unique per thread; null only on rows closed before handles existed), `isDefault` (at most one live per thread), `label`, `openRequestKey` (idempotency key of an explicit open; unique per thread), `state` (`lost`: open, but the holder process on the machine is gone), `lostAt` / `lostReason` (`machine_restarted` \| `holder_gone`; set only while `state` is `lost`, added in `0083`), `stateSnapshot`, `createdByUserId`, `closedAt` |
| `terminalSessionOutputTable` | Terminal output chunks keyed by `(sessionId, byteOffset)` (proto 0.3 dropped `seq`) | `sessionId`, `byteOffset`, `data` (bytea) |
| `terminalSessionInputLogTable` | Input audit log | `sessionId`, `source`, `userId`, `createdAt` |
| `terminalCommandTable` | Command lifecycle rows minted from proto 0.3 `terminal_event` frames (`command_started`/`command_finished`); daemon-minted ULID PK; output sliced from `terminal_session_output` by byte range; owner stamping inherited from the owning terminal session (AGENTS.md §4.6) | `commandId`, `terminalSessionId` (FK cascade), `threadId` (FK to `thread`, set null; added in `0073`), `budId` (no FK; renamed in the machine/Bud split), `createdByUserId`, `tenantId`, `commandStartedAt`, `commandFinishedAt`, `exitCode`, `outputByteStart`, `outputByteEnd` |

**stateSnapshot Column** (JSONB): Legacy — populated by the deleted 0.2-era `ContextSyncService`; nothing writes or reads it anymore (dropping the column is a separate migration decision). Historical shape:
```typescript
{
  screenHash: string;      // SHA256 hash of capture (first 16 chars)
  lastLine: string;        // Last non-empty line
  detectedMode: "shell" | "repl" | "tui" | "unknown";
  detectedProgram: string | null;
  capturedAt: string;      // ISO timestamp
}
```

#### Enums

| Enum | Values |
|------|--------|
| `messageRoleValues` | `user`, `assistant`, `tool`, `system`, `reasoning`, `compaction` (TypeScript-side enum on a `text` column — adding `compaction` was verified as a `db:generate` no-op) |
| `operationStateValues` | `offered`, `accepted`, `rejected`, `running`, `succeeded`, `failed`, `canceled`, `unknown`, `expired` |
| `streamStateValues` | `opening`, `open`, `half_closed_local`, `half_closed_remote`, `closed`, `reset`, `unknown`, `expired` |
| `proxySessionStateValues` | `ready`, `unavailable`, `revoked`, `expired` |
| `fileSessionStateValues` | `ready`, `unavailable`, `revoked`, `expired` |
| `agentQuestionRequestStatusValues` | `pending`, `answered`, `expired`, `canceled` |
| `agentContextCheckpointStatusValues` | `completed`, `failed`, `canceled` |

**Notes**:
- The `system` role is used for context sync messages injected before user messages to inform the agent about terminal state changes.
- The `reasoning` role is a browser-visible display artifact for sanitized provider reasoning or reasoning summaries. Reasoning rows carry `metadata.model_visible: false`, do not update thread previews/attention/push state, and are skipped during canonical model-context reconstruction. Provider-native replay still uses `llm_call_item` instead of the generic message row.

#### Custom Types

```typescript
const byteaColumn = customType<{ data: Buffer }>({
  dataType() { return "bytea"; }
});
```

#### Device Claim Bootstrap

`deviceAuthFlowTable` backs the Bud QR/link onboarding path:

- Bud starts a pending claim with `installation_id` + requested device metadata
- the browser approves that flow after OAuth login
- the service stores a fresh long-lived `issuedDeviceSecret` until the daemon reconnects
- successful `/ws` auth marks approved flows as `completed` and clears the pending issued secret

`machineTable.installationId` is unique when present so the same physical install can re-claim the same `machine_id` if only the device secret is lost.

`deviceInstallClaimTable` backs the authenticated one-command install path:

- browser users create 10 minute install claims through `/api/device-install-claims`
- the copyable shell command carries a high-entropy `BUD_CLAIM_ID` bearer value
- only the SHA-256 claim-token hash is stored at rest
- daemon redemption is single-use and records `redeemed_at`, `redeemed_machine_id`, `redeemed_installation_id`, user agent, and IP when available
- the redeemed Bud inherits `created_by_user_id` from the issuing claim owner

#### Indexes

- `thread_bud_idx` - Threads by bud
- `thread_deleted_idx` - Soft delete filtering
- `message_thread_idx` - Messages by thread
- `message_client_id_idx` - Final unique index on `message.client_id`
- `llm_call_thread_step_idx` - Provider calls by thread/turn/step
- `llm_call_provider_idx` - Provider-ledger diagnostics by provider/time
- `llm_call_item_call_sequence_idx` - Unique ordered item sequence per call and direction
- `llm_call_item_thread_created_idx` - Provider items by thread/time
- `llm_call_item_tool_call_idx` / `llm_call_item_message_idx` - Tool/message joins for diagnostics
- `agent_context_checkpoint_thread_status_created_idx` - Latest completed checkpoint lookup by thread
- `agent_context_checkpoint_message_boundary_idx` / `agent_context_checkpoint_llm_boundary_idx` - Compacted-through transcript and provider-ledger replay boundaries
- The two boundary timestamps (`compacted_through_message_created_at`, `compacted_through_llm_call_created_at`) are declared with `mode: "string"`: they are read and written as PostgreSQL timestamp text so they keep microseconds. A `Date` keeps milliseconds and would place the boundary before the row it names
- `agent_question_request_thread_call_idx` - One durable question request per provider tool call in a thread
- `agent_question_request_client_response_idx` - Idempotent response retry lookup by client response id
- `agent_question_request_thread_status_idx` / `agent_question_request_owner_status_idx` - Pending/answered prompt lookup by thread or owner
- `bud_installation_id_idx` - Device continuity lookup by stable installation identity
- `device_auth_flow_installation_idx` / `device_auth_flow_status_idx` - Claim lookup, expiry, and polling
- `device_install_claim_token_hash_idx` / `device_install_claim_owner_expires_idx` - Install-claim bearer lookup and owner-scoped status reads
- `terminal_session_thread_handle_unique_idx` (`thread_id`, `handle`), `terminal_session_thread_default_unique_idx` (one live default per thread) and `terminal_session_thread_open_request_unique_idx` (`thread_id`, `open_request_key`) - partial unique indexes behind many terminals per thread. The earlier `terminal_session_thread_active_unique_idx` (one live row per thread) was dropped in `0074`. `thread.terminal_handle_seq` is the per-thread handle counter
- Various terminal session indexes for efficient queries

`message.client_id` is now required and uniquely constrained in the schema. The historical backfill remains in the repo for staged environments that still need the Stage A -> backfill -> Stage B rollout order.

### `message-client-id.ts`

Service-owned UUIDv7 helper for message public identities:

```typescript
export function generateMessageClientId(): string
```

Used by the current user/assistant/tool/system/reasoning message insert paths and the historical backfill script so all persisted message rows share one generator.

### `message-client-id.test.ts`

Unit test that verifies `generateMessageClientId()` returns a valid UUIDv7.

### `thread-metadata.ts`

Updates thread activity metadata after messages:

```typescript
export async function recordThreadMessageMetadata(
  threadId: string,
  preview?: string | null
): Promise<void>
```

Updates:
- `last_activity_at` - Current timestamp
- `last_message_preview` - Truncated preview (360 chars max)
- `message_count` - Increment

Also exposes:

```typescript
export async function recordThreadAttentionMetadata(
  args: {
    threadId: string;
    messageId: string;
    messageCreatedAt: Date;
    kind: string;
  }
): Promise<void>
```

Used to stamp the latest attention-worthy transcript boundary on the owning thread row.

## Schema Relationships

```
authUserTable
    │
    ├── 1:N ──► authSessionTable
    ├── 1:N ──► authAccountTable
    ├── 1:N ──► pushEndpointTable (owned by `user_id`, not by a Bud)
    └── 1:1 ──► userProfileTable

budTable (the agent)
    │
    ├── N:M ──► machineTable through budMachineTable (grants; at most one default per Bud)
    ├── N:1 ──► machineTable (originMachineId, set null on machine delete)
    └── 1:N ──► threadTable (cascade: deleting a Bud deletes its threads)
                   │
                   ├── 1:N ──► messageTable
                   ├── 1:N ──► llmCallTable ──► llmCallItemTable
                   │                                  │
                   │                                  └── N:1 ──► messageTable (optional visible-row link)
                   ├── 1:N ──► agentContextCheckpointTable
                   ├── 1:N ──► agentQuestionRequestTable
                   ├── 1:N ──► threadReadStateTable
                   ├── 1:N ──► pushNotificationOutboxTable
                   │
                   ├── 1:N ──► terminalCommandTable (thread FK, set null on thread delete)
                   │
                   └── 1:N ──► terminalSessionTable ──► terminalSessionOutputTable
                                                        terminalSessionInputLogTable
                                                        terminalCommandTable (session FK, cascade)

machineTable (the device; deleting one never deletes a Bud or a thread)
    │
    ├── 1:N ──► terminalSessionTable (machineId: where the terminal runs)
    ├── 1:N ──► deviceSessionTable ──► transportSessionTable
    ├── 1:N ──► budOperationTable ──► budStreamTable
    ├── 1:N ──► proxySessionTable
    ├── 1:N ──► proxiedSiteTable ──► threadWebViewTable
    │             │
    │             ├── 1:N ──► proxiedSiteViewerGrantTable
    │             └── 1:N ──► proxiedSiteViewerSessionTable
    ├── 1:N ──► fileSessionTable
    ├── 1:N ──► browserResourceTable
    ├── 1:N ──► auditEventTable
    ├── enrollmentTokenTable (no FK)
    └── deviceAuthFlowTable
            ├── N:1 ──► authUserTable (approvedByUserId)
            └── N:1 ──► machineTable (machineId)
    └── deviceInstallClaimTable
            ├── N:1 ──► authUserTable (createdByUserId)
            └── N:1 ──► machineTable (redeemedMachineId)
```

### `bud_id` and `machine_id`

`bud_id` always means the agent Bud; `machine_id` always means a device. The
two are never the same value. `MachineId` and `BudId` are named types in
`schema.ts` (`asMachineId`, `asBudId` mark a plain string as one).

- `machine_id`: `terminal_session`, `terminal_command`, `device_session`,
  `transport_session`, `bud_operation`, `bud_stream`, `proxy_session`,
  `proxied_site` and its viewer tables, `thread_web_view`, `file_session`,
  `audit_event`, `browser_resource`, `device_auth_flow`,
  `device_install_claim.redeemed_machine_id`.
- `bud_id` as part of thread identity (the composite key
  `(thread_id, bud_id, created_by_user_id)` and the foreign keys that target
  it): `thread`, `agent_invocation`, `data_source_request`,
  `automation_proposal`, `automation_bootstrap_proposal`,
  `web_retrieval_request`, `web_retrieval_artifact`, `browser_handoff`,
  `browser_viewer_visit`.
- Both: `data_access_request` (asking thread's Bud; the site's machine) and
  `browser_session` (thread's Bud; the machine whose browser holds the
  workspace).

A thread reaches a machine only through a `bud_machine` grant. The check lives
in `../machines/grants.ts`.

## Auth Bootstrap Note

`drizzle-kit push` still needs help with the non-`public` Better Auth schema in this project. [`db-push.ts`](/Users/adam/bud/service/src/scripts/db-push.ts) now creates the `auth` schema and then runs Better Auth's own migration generator against the runtime auth config before delegating back to Drizzle for schema diffs such as `user_profile` and any checked-in auth-schema tables.

Checked-in migrations now run cleanly through `0022`, including the catch-up migrations that add `message.client_id`, backfill existing rows, drop the removed `terminal_session.tmux_session_name` column, remove the dead standalone-run tables plus `terminal_session_input_log.run_id`, add the push-notification read-state, endpoint, outbox, and thread-attention schema, add the network-upgrade daemon session/operation/stream/audit schema, add the Phase 4.1 `proxy_session` schema, add the Phase 4.3 `file_session` schema, add nullable thread model-preference columns, add the append-only `llm_call` / `llm_call_item` ledger used to persist provider output items, reasoning payloads, tool calls, and tool results without exposing provider-only payloads through browser transcript routes, add durable web-proxy `proxied_site`, thread attachment, viewer grant, and viewer session tables, add `agent_question_request` for durable `ask_user_questions` prompts, normalize Drizzle/PostgreSQL constraint metadata so repeated local `db:push` runs converge, add `agent_context_checkpoint` for durable automatic context compaction replay boundaries, add `device_install_claim` for authenticated one-command Bud installs, and (`0023_superb_alex_wilder.sql`, terminal proto 0.3 cutover) add the `terminal_command` table plus drop the retired `terminal_session_output.seq` column and its index (`byte_offset` is the sole ordering/dedup/resume coordinate). The reasoning-message Phase 5 audit confirmed that adding `reasoning` to the TypeScript message role vocabulary is a SQL no-op: `message.role` is plain PostgreSQL `text` in the latest snapshot and local database, no `message_role` enum or role check constraint exists, and `pnpm db:generate` emitted no migration.

## Ownership And Multi-Tenancy Support

Browser-facing ownership is now enforced through `createdByUserId` across the Bud/thread/message/terminal-session surfaces, with human terminal input additionally recorded in `terminalSessionInputLog.userId`.

LLM provider-ledger rows follow thread ownership:
- `llm_call.created_by_user_id` inherits the owning thread/user for the provider invocation
- `llm_call_item.created_by_user_id` inherits the same owner for ordered provider items
- visible text items may link to product `message` rows
- sanitized reasoning display artifacts are separate `message.role = "reasoning"` rows returned by browser message routes, while provider-only reasoning payloads remain service-only in `llm_call_item`
- the initial `llm_call` row and output `llm_call_item` rows are written in one transaction so completed provider calls are not left without replay items
- provider-ledger diagnostics count completed call rows even when no item rows are present, surfacing itemless/outputless call states instead of hiding them behind item joins

Agent context-checkpoint rows follow thread ownership:
- `agent_context_checkpoint.created_by_user_id` inherits the owning thread/user for automatic compaction
- `agent_context_checkpoint.replacement_history` and `summary` are service-owned model replay data, not browser transcript rows
- completed checkpoints define the replay boundary for future conversation loading; failed/canceled rows are diagnostics only
- checkpoint summaries may contain user and terminal data and are not exposed by normal browser message routes

Agent question-request rows follow thread ownership:
- `agent_question_request.created_by_user_id` inherits the owning thread/user for the prompt
- `agent_question_request.answered_by_user_id` stamps the authenticated submitter
- response routes resolve the owning thread before loading request rows
- `client_response_id` provides idempotent browser retry semantics for accepted answers

Push-specific ownership follows the same rule:
- `thread_read_state.user_id` is the viewer whose badge/read state is being tracked
- `push_endpoint.user_id` owns the registration and prevents cross-user token mutation
- `push_notification_outbox.user_id` scopes queued deliveries to the intended viewer

Install-claim ownership is rooted in the authenticated browser user:
- `device_install_claim.created_by_user_id` scopes browser reads and is the source of truth for redeemed Bud ownership
- `claim_token_hash` is the daemon bearer lookup key and is unique; raw claim tokens are returned only during issuance
- `redeemed_machine_id` and `redeemed_installation_id` audit which daemon install consumed the claim

Network-upgrade durable rows follow the same ownership direction:
- `device_session`, `transport_session`, `bud_operation`, `bud_stream`, and `audit_event` include nullable `tenant_id` and `created_by_user_id`
- browser-originated operations/streams should stamp the authenticated owner before daemon work is offered
- file/proxy edge streams append audit rows for session create/revoke, stream open, service/daemon open denial, and generic data-plane stream reset/close outcomes; these are event-data-only additions and do not change the schema
- daemon-originated reconciliation rows may temporarily have no user stamp until tied back to an owning thread, proxy session, or file session
- `proxy_session.created_by_user_id` scopes browser-visible proxy session reads, lists, revokes, and edge attaches
- `file_session.created_by_user_id` scopes browser-visible file session reads, lists, revokes, and edge attaches
- `proxied_site.created_by_user_id` scopes browser-visible product web-proxy inventory, lifecycle mutations, viewer-grant creation, and gateway host resolution before daemon streams open
- `thread_web_view.created_by_user_id` scopes thread web-view attachment reads/detaches and points at an owned `proxied_site`
- `proxied_site_viewer_grant` and `proxied_site_viewer_session` are stamped with the owner user and only bootstrap private-owner access for the matching endpoint host
- `proxied_site_share` and `proxied_site_guest_session` are stamped with the site's owner; a share's owner is tied to its site's by a composite foreign key, and a guest session reaches only its share's site

`tenantId` columns remain nullable and unused in this tranche.

<!-- SPEC:TODO -->
Tenant-level isolation is not implemented yet even though the schema remains prepared for it.

### `schema-metadata.test.ts`

Drizzle metadata guardrail test. Reads the latest checked-in snapshot from `service/drizzle/migrations/meta/_journal.json` and verifies:

- PostgreSQL-facing table, column, index, FK, unique, check, and primary-key names do not exceed the 63-byte identifier limit
- one-column primary keys are represented as column-level `.primaryKey()` metadata, not one-column `compositePrimaryKeys`

This prevents `drizzle-kit push` from reintroducing non-converging live diffs caused by PostgreSQL identifier truncation or one-column table-level primary-key metadata.

## Drizzle Push Convergence Notes

Drizzle schema declarations should avoid PostgreSQL live-introspection shapes that cannot round-trip cleanly:

- Use explicit `foreignKey({ name: "..." })` declarations for FKs whose auto-generated names would exceed PostgreSQL's 63-byte identifier limit.
- Use column-level `.primaryKey()` for single-column primary keys.
- Use table-level `primaryKey({ columns: [...] })` only for real multi-column primary keys.

Migration `0020` normalizes the known affected FK names and keeps `thread_web_view.thread_id` as a physical `PRIMARY KEY(thread_id)` while aligning Drizzle metadata with PostgreSQL introspection.

## Dependencies

| Import | Purpose |
|--------|---------|
| `drizzle-orm/node-postgres` | Drizzle PostgreSQL adapter |
| `pg` | PostgreSQL client |
| `drizzle-orm/pg-core` | Table definition helpers |
| `uuid` | UUIDv7 generation for `message.client_id` |

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Contact projection schema

`contact_source` scopes store identity to the owner-bound epoch and tracks the last published generation. `contact_scan` enforces one scan identity per source/generation and stores manifest/publication state. `contact_scan_record` stages immutable raw-backed records across batches. `contact` and `contact_revision` preserve current visibility and scan history. `data_domain_event` stores one pending matcher item per qualifying revision. Composite owner foreign keys apply throughout. Migration `0025_careful_trauma.sql` was generated/reviewed and schema applied locally; deployment verification remains pending.

## Location and agent grants

Migration `0035_flippant_killmonger.sql` adds non-null JSONB
`agent_data_grant.contact_fields` with the four legacy categories as its default.
It preserves existing consent versions and never grants addresses/URLs by
migration. Explicit owner updates save field choices with the usual version and
updater stamp; omitted choices preserve the saved list. Reviewed SQL was applied
locally after canceling the unrelated constraint recreation in `db:push`.
Client consent controls and deployment remain pending.

Migration `0026_supreme_human_cannonball.sql` adds `location_observation` (one normalized row per raw event, composite owner event/epoch FKs, occurrence-time index, coordinates/accuracy/source and receipt timestamps) and `agent_data_grant` (one owner-wide agent consent row with scopes, optimistic version, history days and authenticated updater). Both require owner stamps and retain nullable tenant columns. Updates serialize through `data_owner_state`; no row means no agent scopes. SQL generated/reviewed and equivalent schema applied locally through `db:push`; staging verification remains pending.

## Durable invocation foundation

Migration `0027_aspiring_triton.sql` adds `agent_invocation` and `agent_invocation_action`. Invocations carry owner/tenant, immutable message reference, stable turn/model selection, idempotency, attempt/fence/lease, deadline, cancellation actor and outcome. Composite owner FKs reference newly added unique constraints on existing message/thread rows; the thread reference includes Bud identity. A partial unique index reserves a thread in leased/running/waiting-user/needs-review states. Action intents are unique per invocation/call and retain execution evidence. The schema enforces status, origin and leased-state consistency.

The generated migration was reordered so referenced constraints exist before FK creation; see [migration-order debug note](../../../debug/personal-data-invocation-fk-order.md). Existing rows were preserved. Equivalent schema was applied locally via `db:push`; isolated-schema SQL execution and PostgreSQL repository tests pass. This is an inactive foundation: the legacy manual runner and message route do not yet use it. Deployment/cutover remains pending.

Migration `0028_blue_risque.sql` adds `agent_invocation.reserves_thread` and changes the partial unique thread index to use that reservation independently of worker status. It backfills active/review/question reservations before index creation. This permits a continuation to retain ownership during availability waits while unstarted availability waits release ownership. `db:push` applied the column; its diff omitted the changed index predicate, so the reviewed backfill/index replacement was also applied locally in a transaction. PostgreSQL tests directly verify the unique reservation during a model wait, and both invocation migrations execute in an isolated schema. Runtime cutover is still pending.

## Automation storage foundation

Migration `0029_absent_white_queen.sql` adds mutable `automation` drafts/control,
`automation_revision` snapshots with activation actor/grant version/publication
boundary, and `automation_delivery` with unique rule/revision/event and invocation
associations. Owner-composite FKs connect revisions, events and invocations; state
and admission checks reject invalid storage combinations. Repository code must
keep revisions immutable and resolve current targets/grants before activation or
dispatch; those operations are not implemented yet.

`data_owner_state.publication_sequence` advances inside the owner-locked contact
publication transaction; qualifying domain events carry that sequence. Existing
unsequenced events are historical and must not enter live matching. Activation
must capture the counter under the same lock, not use transaction timestamps.
Generated migration reviewed/reordered and applied locally; no deployment.

## Automation proposal storage

Migration `0033_natural_avengers.sql` adds `automation_proposal`: a frozen draft
and grant version, originating invocation/thread/Bud/tool-call identity, expiry,
optimistic version, decision receipt and activated revision. Composite foreign
keys bind the owner to the rule and invocation context; invocation/call binds
the existing action intent and uniquely deduplicates proposals. An approved row
requires both a complete owner-attributed decision and a real same-owner rule
revision. Automatic expiry/staleness/cancellation needs no fabricated human actor;
explicit cancellation may carry a complete decision receipt. Owner inventory and
expiry indexes support bounded queries. Repository code must enforce immutable
snapshots, terminal-state transitions, live authority and atomic activation.

Generated SQL passes isolated-schema PostgreSQL ownership, intent, dedupe and
decision/revision tests and metadata checks. Applied locally transactionally after
canceling `db:push`'s unrelated invocation-constraint recreation prompt. No
deployment or proposal API/runtime activation yet. `AutomationProposals` now
implements owner-locked capture and atomic decisions through the activation
repository. PostgreSQL integration tests cover immutable version checks, decision
races/retries and rollback; continuation and API/runtime integration remain pending.

## App permission and key storage

Migration `0032_flat_wilson_fisk.sql` adds `data_access_request` and `data_app_key`.
Requests bind an immutable definition to an owned invocation/thread/Bud, its
action intent and a same-owner/same-Bud private-site destination. Composite FKs
use new invocation-context and site-owner unique constraints; retries dedupe by
invocation/call and owner decision key. Human decisions carry explicit actor,
payload and timestamp. One key/grant row per request stores a verification hash,
encrypted delivery envelope, digest, setup deadline and installation/revocation
state. No plaintext credential column exists. State checks require ciphertext
only while handoff is pending, an installation timestamp for installed state and
revocation time for revoked/failed setup. Application authorization still must
validate approval and current invocation/site state before issuing or serving keys.

Generated SQL was reordered before execution to put referenced uniqueness first;
see [debug note](../../../debug/app-key-migration-order.md). Applied locally in one
transaction after reviewing `db:push`, excluding unrelated constraint recreation.
The app-key repository now implements fenced request creation, atomic decisions,
signed encrypted handoff, installation, revocation and expiry; PostgreSQL tests
cover those transitions. API/runtime adoption and deployment remain pending.

## Existing-contact snapshots

Migration `0034_bored_butterfly.sql` adds `automation_bootstrap_proposal` and
`automation_bootstrap_proposal_member` separately from activation proposals.
Frozen JSON plus fingerprint/count records reviewed selection; ordered relational
membership binds every revision to the owner. Composite FKs bind active revision,
invocation context/action and resulting bootstrap receipt. Bounds, expiry, state,
decision actor/completeness and approval-receipt checks are enforced in SQL.
Repositories must additionally enforce fingerprint/content consistency, exact
member count, immutable decisions and same-rule receipt capture. Generated SQL
passes isolated PostgreSQL tests and was applied locally after canceling the
unrelated invocation-constraint prompt in db:push. Runtime integration is pending.

Migration `0030_stormy_prima.sql` adds `automation_bootstrap` and `automation_bootstrap_member`. Requests freeze the rule revision, normalized human request, owner retry key, publication boundary, count, group size and receipt deadline. Membership freezes contact revision IDs and ordinal/group ordering with composite owner foreign keys. Capture shares the publication owner lock; retries return the original receipt and never refresh membership. Generated SQL reviewed and applied locally in one transaction after reviewing `db:push`; unrelated invocation constraint recreation was excluded. Execution and deployment remain pending.

Migration `0031_next_veda.sql` adds `automation_bootstrap_group`: stable request/group identity, pending/admitted/expired/canceled/failed admission state, due timestamp, outcome and unique owner-bound invocation association. Composite request/invocation owner FKs prevent cross-account associations. Generated SQL includes a reviewed backfill from existing frozen membership. Locally applied transactionally after reviewing db:push; unrelated constraint recreation was excluded. Groups are inserted atomically with new snapshots. Bootstrap execution policy and aggregate outcome reconciliation remain pending.

## Deleted automations

Migration `0036_magical_ken_ellis.sql` expands `automation_state_check` with
terminal `deleted`. Rows/revisions/history remain; `updated_by_user_id`,
`updated_at` and advanced `version` record deletion. Repository owner locking
serializes deletion with admission and review decisions. Applied reviewed SQL
locally after canceling db:push's unrelated invocation constraint prompt.
Deploy migration and all deletion-aware service workers before using Delete;
older services are not safe rollback targets for deleted-rule mutations.

## Automation model policy migration

Migration `0038_automation_model_inheritance.sql` is a data-only JSON migration:
adds inherited mode and owner/Bud-verified authoring origin to prior draft/revision
definitions, advances draft versions, and stales pending legacy reviews. Original
model/effort values and all admitted invocation/message attribution remain intact.
No new columns or schema.ts change; db:push cannot apply this data migration.
Generated custom migration metadata remains Drizzle-owned. Reviewed SQL applied
locally in a transaction and validated with replay/provenance tests.
New admission snapshots live in the input message's `metadata.model_resolution`
and existing agent_invocation model/effort columns, avoiding duplicate storage.

## Browser sessions

Phase 3k uses `browserResourceTable` / `browser_resource` as the durable owner/Bud
root: global privacy/authority, profile generation, revision and exact lifecycle
receipts. `browserSessionTable` is a thread workspace with invocation sequence,
boot/generation and desired lifecycle. Its composite resource/Bud/owner FK rejects
foreign bindings; open workspaces must have a resource. The squashed
`0039_bud_browser.sql` creates all three browser tables in this final shape;
the superseded per-session profile/control/privacy columns from the earlier
per-thread model never ship. No cookies or credentials enter the database.
A migration-owned trigger (`0040_browser_claim_retirement.sql`, a custom Drizzle
migration) retires the active resource when Bud ownership or device secret
changes, including same-owner reclaims. `db:push` neither creates nor drops this
trigger; edit it only through another custom migration. Browser admission must
use the new resource after reclaim; the old on-disk profile stays quarantined.
See [Phase 3q](../../../plan/bud-owned-browser/phase-3q-migration-squash.md).

Controller leases remain process-local; durable browser private intent survives
restart and can only clear after explicit acknowledged return or reset.
`browserHandoffTable` / `browser_handoff` binds session/thread/Bud/owner/tenant to
an optional invocation and call/client ID, reason, agent/user kind and pending/
returned/canceled decision. Owner-context FKs, invocation/call uniqueness and one
pending handoff per session initially prevented cross-scope or duplicate continuations
(the latter is replaced by per-invocation uniqueness in Phase 3e below).
`returned_by_user_id` stamps the explicit returning actor. No input, screenshots,
cookies or media tickets are stored. The table ships in `0039_bud_browser.sql`;
the original Phase 2 validation is in the
[validation note](../../../debug/bud-browser-phase-2.md).

## Multiple browser waits

`browser_handoff` uses pending-invocation uniqueness
(`browser_handoff_pending_invocation_idx`) rather than pending-session
uniqueness, has a session/status lookup index, and permits `kind=return_control`.
Ownership FKs and explicit-return actor stamps are unchanged. All of this is in
`0039_bud_browser.sql`; no private browser content is stored.

## Invocation running duration

`agent_invocation.work_duration_ms` is nullable bigint (JS number, safe-integer
validation at serialization); `work_started_at` is nullable timestamptz. Neither
has a DB default. New admissions explicitly initialize duration to zero; historical
and older-writer rows remain null. DB-clock lifecycle transitions settle running
intervals atomically with status. Unknown execution ends invalidate the whole total.
Migration: the two `agent_invocation` columns ride in `0039_bud_browser.sql`. No
historical backfill or new timing table.

## Scoped mobile browser visits

`browserViewerVisitTable` stores one-use grant and cookie hashes, workspace/thread/
Bud/viewer binding, owner/tenant and grant/idle/absolute expiries. Composite owner
FK cascades from `browser_session`; no page content or input is stored.
Migration `0041_demonic_stephen_strange.sql` is generated and tested in an isolated
schema. Reviewed SQL was applied locally after db:push proposed unrelated invocation
constraint recreation; see [debug note](../../../debug/mobile-browser-integration.md).

## Browser invalidation triggers (migration 0042)

`0042_browser_state_notifications.sql` is a generated custom trigger-only
migration; schema.ts tables/columns are unchanged. Filtered AFTER triggers on
browser_resource, browser_session, browser_handoff, bud and thread publish
`bud_browser_state` hints after commit. Payloads identify database schema and Bud/
thread scope, including old/new scopes on reparenting. No URLs, private content or
new stored rows. Heartbeat/dispatch/timestamp-only writes do not publish.

Install before the updated browser gateway starts; it verifies the five triggers
and reserves one session-preserving LISTEN connection. Drizzle push cannot create
these triggers: deployed environments use the checked-in migration. Local push
was canceled because it proposed an unrelated constraint/data change; the custom
SQL was applied transactionally. See `debug/browser-event-driven-state.md`.

## Stable thread ordering (0043)

`thread.lastConversationAt` is separate from generic `lastActivityAt`. Migration
`0043_tired_mauler.sql` backfills from user and explicitly final assistant messages
with creation fallback. Its message INSERT trigger advances the timestamp
monotonically in the same transaction; conflict retries, rollback, tools and
commentary do not promote a thread. A filtered thread trigger publishes scope-only
`bud_thread_list` hints after commit for ordering/title/deletion/ownership changes.
These triggers require the migration; `db:push` alone cannot install them.
`thread-order.test.ts` exercises the exact SQL in an isolated PostgreSQL schema.

## Browser override authority (2026-09-28)

browser_resource now stores nullable override_id, override_viewer_id,
override_carrier_id and override_expires_at as an all-or-none group, plus
ended_override_id and override_end_reason. An expiry index supports internal
reconciliation. Existing owner/tenant/FK constraints remain. Resource execution
receipts accept pause/acquire/end only. Internal paused/resume_pending and
private_content fence unfinished cleanup, not ownership; public authority derives
from the unexpired override. Renewal does not bump revision or emit inventory hints.

browser_handoff adds override_id and resolution_reason. Asking for help alone
stores no override. Automatic endings preserve a system reason and null
returned_by_user_id; continuation never asserts that the human completed the task.
A new user message supersedes a pending help task through invocation cancellation.

Migrations 0044–0047 add these columns/checks, replace the resource notification
trigger, backfill old holds as automatic reconciliation candidates, and remove
old return-operation receipts. Profile/sign-in data and unanswered tasks survive.
Reviewed SQL was applied locally after db:push proposed unrelated constraint
recreation; deployment uses the checked-in migrations with a quiesced matching stack.

## Read state queries

`thread-read-state.ts` performs a conditional PostgreSQL upsert that only advances
the viewer watermark by `(millisecond created_at, message_id)`, returning the
committed winner for stale requests. `loadNotificationSummary` counts unseen
owned, undeleted threads in SQL, including current Bud ownership.
`thread-read-state.test.ts` exercises concurrent equal-time requests, idempotency,
two-user counts and deletion against local PostgreSQL.

Migration 0049 owns post-commit summary/transcript triggers on thread, message,
thread_read_state, terminal_session and Bud ownership. One identity-only channel
serves list/transcript publication. Pure terminal heartbeat changes are ignored.
The previous list hint trigger is removed; conversation-order maintenance stays.
`thread-read-state.test.ts` also exercises 206-row bounded pagination with tied
timestamps, archived rows and foreign Bud exclusion against PostgreSQL.

## Pending inventory notification triggers

Migration `0050_pending_request_notifications.sql` adds filtered AFTER triggers on
the five request tables plus invocation/action joins, using the existing
`bud_thread_changes` channel. Commit-only routing contains owner/thread identity,
not content. No table/column changes, backfill or ownership stamping changes;
Drizzle cannot represent this trigger DDL in schema.ts. Local exact SQL applied
transactionally after canceling unrelated db:push constraint churn. See the
client-state-performance implementation debug note. Deploy via db:migrate.

Migration `0051_schedule_automation_deliveries.sql` lets `automation_delivery`
reference either a published domain event or a schedule window (`scheduled_for`),
never both. `unique(automation_id, scheduled_for)` spans revisions, so editing a
schedule cannot run the same window twice. Contact deliveries are unchanged.

Migration `0052_health_samples.sql` adds `health_workout`,
`health_sleep_segment` (unique owner + HealthKit UUID, owner/start index,
composite owner FKs to `data_event` and `data_collection_epoch`) and
`health_sample_deletion` (unique owner + UUID). `agent_data_grant.health_types`
defaults to both workouts and sleep; agents still need the `health.read` scope.

Migration `0053_workout_domain_events.sql` makes `data_domain_event.revision_id`
nullable and adds `workout_id` (owner-composite FK to `health_workout`, which
gains `unique(id, created_by_user_id)`). A check requires exactly one subject;
`unique(workout_id, event_type)` publishes each workout once.

Migration `0054_location_visit_names.sql` adds `location_observation.visit_key`
(indexed with owner) and `location_visit_name` (unique owner + visit key,
owner-composite FK to `data_event`). It ends with a hand-written backfill that
copies `visit_key` from stored `location.visit.v2` raw events.

Migration `0055_location_visits.sql` adds `location_visit` (unique owner + visit
key, owner/start index). It ends with a hand-written backfill from
`location_observation` visits.

Migration `0057_place_presence.sql` adds:
- `place_presence` (primary key owner + place, with a partial index on
  `leaving_at`, and `last_entered_at` for exits processed out of order);
- `place_presence_event` (owner-composite FKs to place and visit);
- `data_domain_event.presence_event_id`.

The subject check becomes exactly one of revision, workout, visit or presence
event. A unique key on (presence event, type) replaces the per-(visit, place)
index, and `data_domain_visit_ended_key` now covers every visit subject.

Migration `0056_places_and_visit_events.sql` adds `place` (owner-composite
unique key, radius check 50–2,000) and `location_visit_owner_key`. It also adds
`data_domain_event.visit_id` and `place_id` with owner-composite FKs. The subject
check becomes exactly one of revision, workout or visit. Partial unique indexes
publish each (visit, type, place) and each `visit.ended` once.

Migration `0067_fast_ikaris.sql` (data sources, bud-mobile `plan/data-sources-ux` Phase 1)
adds `data_source_setting` (primary key owner + source; `enabled`, `changed_at`,
`changed_by`; no row means the source is off), `data_source_setting_history` (one row per
change) and `data_installation_source_state` (primary key owner + phone installation ID +
source; the phone's reported iOS `permission`, `level`, `caveats`, `asked_at`, `reported_at`;
no foreign key to `data_installation`, because a phone that was denied has uploaded nothing).
Source and permission values are constrained by checks. The migration also turns a source on
for every owner who already has stored data for it.

Migration `0068_chief_starbolt.sql` (the access log, bud-mobile `plan/data-sources-ux` Phase 3)
adds `data_access_log`: append-only, one row per read of a source (`actor_kind`: `agent`,
`automation`, `app`, `processor`; `actor_ref`: the thread, automation, app key or processor
name; optional `thread_id` and `turn_id`; `source`; `operation`; `window_from`/`window_to`;
`record_count`; `policy_version`; `outcome`: `ok` or a refusal code). It holds no content and
no foreign keys to threads or actors, because a row outlives what it refers to. Indexed by
owner + source + time and owner + actor + time. It also adds `agent_data_grant_history`: one
row per version of the agent's permission (unique on owner + version), seeded with each
owner's current permission.

Migration `0069_motionless_reaper.sql` (bud-mobile `plan/data-sources-ux` Phase 2b) adds
`data_source_request`: the agent's request for a data source, bound to its invocation and
tool action (unique on invocation + call). It holds `source`, the agent's `purpose`, `level`
(`always` or null), `status` (`pending`, `granted`, `declined`, `unavailable`, `superseded`,
`canceled`), `settled` (what the service found when the user answered: the tool result),
`reading_event_id`, `answered_from` (`ios`, `web`), `answered_at` and `seen_at` (when a client
first showed the card; a seen request sends no push). An answered status requires `settled`
and `answered_at`. A trigger publishes pending-request hints for the thread.

## Phase 2b schema (migrations `0076`, `0077`)

- `terminal_pending_close (machine_id, session_id, reason, attempts, last_sent_at, last_error,
  created_at)`, primary key `(machine_id, session_id)`, cascade from `machine`. No reference
  to the session, thread or Bud.
- `bud.default_model_id`, `bud.default_reasoning_effort`, `bud.deleted_at` (soft delete).
- `thread_web_view` primary key is `(thread_id, proxied_site_id)`.
- `device_install_claim.grant_bud_id` (set null on Bud delete).

## Machine soft delete (migration `0086`)

- `machine.deleted_at` (nullable) and `machine_live_owner_idx` on `(created_by_user_id,
  created_at)` where `deleted_at is null`.
- The machine row is never deleted any more, so the foreign keys that reference it (and the
  `set null` / `cascade` actions noted above as "on machine delete") no longer fire from
  the product. `browser_resource` and `data_access_request` keep their `NO ACTION` keys;
  they blocked the old hard delete (`debug/machine-delete-foreign-keys.md`).

## Phase 3a schema (migration `0078`)

- `thread.forked_from_thread_id` (no cascade: a source is only ever
  soft-deleted) with the fork boundary: `fork_message_created_at` and
  `fork_message_id` (last model-visible message of the source),
  `fork_llm_call_created_at` and `fork_llm_call_id` (last completed provider
  call), `fork_source_checkpoint_id` (the source's checkpoint in effect at that
  moment). All nullable and written once, at creation. A forked thread reads
  its source's rows in place up to this boundary; nothing is copied.
- `thread.fork_terminal_machine_id` (set null on machine delete) and
  `thread.fork_terminal_cwd`: where the source's default terminal was, used for
  the fork's own first terminal.
- `thread.created_by_thread_id` (set null on delete) and `thread.listed`
  (default true). `bud.cloned_from_bud_id` (set null), `bud.created_by_thread_id`
  (no foreign key; provenance only) and `bud.listed`. These are attributes: no
  behaviour branches on how a thread or Bud was made.
- `thread_creation_receipt.bud_id`: the Bud a keyed creation made, so a retry
  of a clone returns the same Bud.
- `bud.content_commit` (text, nullable; agent architecture phase 4a): the git
  commit that is the Bud's current content (`BUD.md` and skills). The content
  is a packfile in the blob store keyed by this id; this column is the only
  authority for which commit is current, and is advanced with a compare on its
  previous value. Null means nothing has been written yet. See
  `../bud-content/bud-content.spec.md`.
- `thread.bud_commit` and `agent_context_checkpoint.bud_commit` (text,
  nullable; phase 4b): the Bud content commit a thread's prompt uses. The
  thread's is set at creation (the Bud's current commit, or the source's
  revision for a fork); the checkpoint's is the Bud's commit when the
  checkpoint was recorded. A thread uses its own latest completed checkpoint's
  value, or else its own. Null means no Bud content.

## Phase 3b schema (migration `0079`)

- `agent_invocation.origin` is `human`, `automation` or `agent`. An `agent`
  invocation was admitted by another thread's agent and records it in
  `source_thread_id` and `source_invocation_id` (indexed with `thread_id` and
  `created_at`: a wait with no invocation named resolves to the latest one a
  thread admitted on the target).
- `thread_wait`: replaced in migrations `0084`/`0085`; see "Delegated waits" below.
- `thread.fork_call_id`: the historical `thread_start` model call. CLI forks leave this null.
  `thread.cancel_with_creator`: whether Stop on the creating thread stops this
  one.

## Delegated waits (migrations `0084`, `0085`)

- `thread_wait (id, waiting_thread_id, waiting_invocation_id, call_id,
  tool_client_id, until, status, delivered_invocation_id, delivered_message_id,
  created_by_user_id, tenant_id, created_at, resolved_at)`: a request that the
  outcomes of some invocations on other threads be delivered to the waiting
  thread as one message. `until` is `all` or `first`; `status` is `pending`,
  `delivered` or `canceled` (Stop on the waiting thread, or its deletion).
  Unique per `(waiting_invocation_id, call_id)`; `(id, created_by_user_id)` is
  the owner key its targets reference. Cascades from the registering
  invocation. Indexed by owner, waiting thread and status.
- `thread_wait_target (wait_id, position, target_invocation_id,
  target_thread_id, created_by_user_id, tenant_id)`: one invocation a wait is
  for, in the order the model named them. Composite foreign key
  `(wait_id, created_by_user_id)` to the wait, cascading. No foreign key to the
  target: a deleted thread counts its work as finished. Indexed by target
  invocation (completion looks waits up by it) and target thread (deletion).
- Delivery is written in the transaction that makes the wait's condition true
  (a target's completion or its thread's deletion): the wait row is locked,
  the message and its invocation are admitted, and the wait is marked
  `delivered` with their ids.

## Web view share links (migration `0087_web_view_share_links`)

[Plan](../../../plan/web-view-sharing/implementation-spec.md). Behind `PROXY_SHARING_ENABLED`.

- `proxied_site_share (share_id, proxied_site_id, machine_id, created_by_user_id, tenant_id,
  token_hash, label, landing_path, expires_at, max_sessions, session_count, data_access_ack, suspended_at,
  revoked_at, revoked_reason, first_used_at, first_used_by, last_used_at, created_at,
  updated_at)`: a link the owner made for one web view. Composite foreign key
  `(proxied_site_id, machine_id, created_by_user_id)` to `proxied_site_app_data_owner_key`,
  cascading, so a share's owner and machine are always its site's. `token_hash` is unique (the
  token itself is never stored). `max_sessions` defaults to 1 (a link works once); null means
  no limit; checked 1–100. `expires_at` null means the link never expires (`0088`).
  `landing_path` (`0089`, default `/`) is where the link takes a guest: a path with no query
  or fragment, fixed when the link is made.
  `data_access_ack` is the app key ids the owner acknowledged.
  `revoked_reason`: `owner_revoked`, `site_disabled`, `machine_deleted`. `first_used_by` is a
  browser family, never a user agent. Indexed by site + revoked and owner + created.
- `proxied_site_guest_session (guest_session_id, share_id, proxied_site_id, created_by_user_id,
  tenant_id, token_hash, expires_at, revoked_at, user_agent_family, last_seen_at, created_at)`:
  one browser a share let in; `expires_at` is the share's, null when it has none. Not a viewer session: a guest has no user. `proxied_site_id` and
  `created_by_user_id` are copied from the share for the gateway's single query. Foreign key
  `proxied_site_guest_session_share_fk`, cascading; unique `token_hash`.
- `proxied_site_share_usage (share_id, day, bytes, created_by_user_id)`: guest response bytes
  per share per UTC day, for the daily cap. Primary key `(share_id, day)`; foreign key
  `proxied_site_share_usage_share_fk`, cascading.
- `data_access_log.while_shared` (boolean, default false): an app's read while its web view had
  a live share link.
- Ownership: share rows are stamped with the site's owner; guest sessions and guest-made
  operation, stream and audit rows with the owner too (a guest's audit events have
  `user_id` null and name the share).

## Web view listener availability

`web_view_listener` stores observations by owner, machine, target host and port. A composite machine/owner foreign key cascades on deletion. Rows include tenant, watch ID, state, receipt and transition times, last listening time and confirmed stopped milliseconds. Live state always requires a current control connection. The composite primary key has the explicit name `web_view_listener_pk` to fit the PostgreSQL identifier limit. Migration [0090](../../drizzle/migrations/0090_web_view_listener.sql) follows 0089.

## Terminal CLI authorization and recovery

Migration 0091 adds `terminal_cli_epoch` (one execution generation per thread),
`terminal_cli_binding` (current authenticated transport, shell and session)
and `terminal_cli_action` (machine and request ID, immutable scope, lease,
fingerprint, deadline, state and safe reference). The binding depends on
the terminal, transport, thread and machine grant. The action survives
binding retirement for authorized receipt lookup and duplicate prevention.
`audit_event` records identifiers and outcome, never command text, output
or credentials. PostgreSQL triggers rotate generations on invocation and
delegated wait changes and retire stale bindings. Local pushes must use
`pnpm db:push` to install those triggers. See [migration details](../../drizzle/migrations/migrations.spec.md#0091_terminal_clisql).

[0092](../../drizzle/migrations/0092_terminal_web_views.sql) extends
`terminal_cli_action` with web view operations. Only queued web view
commands carry `web_view_input`, which contains validated arguments and
the intended target and attachment. Settlement, cancellation and expiry
clear the input. The outcome reference holds identifiers, revision and
result flags or an error code. Receipts never return saved paths.

[0093](../../drizzle/migrations/0093_terminal_browser_exec.sql) adds
`browser.exec`, its worker-authorized `ready` state and nullable
`browser_images` on `terminal_cli_action`. Browser cells require a live
invocation. The queue contains a fingerprint, never script source or
browser output. A committed dispatch is uncertain until settled. The
temporary outcome reference binds it to the browser command and epochs.
Up to two image IDs from a completed or partially failed cell are consumed
atomically with the terminal result.

[0094](../../drizzle/migrations/0094_terminal_browser_handoff.sql) adds
`browser.handoff` with a transient `handoff_input` reason and workspace
snapshot. A park writes the handoff ID to `outcome_ref`, clears the snapshot
and links the invocation action to the CLI request in one transaction.
Subsequent receipt reads derive completion or cancellation from the
owner-scoped browser handoff. The original acknowledgement stays pending.

## Machine mirror storage

Migration 0095 adds `bud_machine.mirror` (JSONB report scoped to one grant,
including a private key only while syncing) and `bud_commit_hold` keyed by
thread and commit. A composite foreign key binds the thread, Bud and
creator. Holds inherit tenant and owner from the thread. The Bud and
last-use index supports retention queries. Browser data projects only
state and current commit.

## Bud data access · 0096

`bud_machine.grant_id` identifies a particular grant. `bud_data_grant` stores the
versioned decision per Bud, owner and source. `bud_data_machine` cascades on removal
of the grant or policy. Reads also compare the grant UUID. `bud_data_decision` records
the acting owner and selected grants. Decision and selection rows copy the Bud tenant.
`data_access_log` adds nullable request, channel, Bud, machine, invocation, terminal
and automation attribution. Historical entries keep unknown values.

## Contacts CLI actions · 0097

`terminal_cli_action` supports queued and worker-approved Contacts reads.
Only completed reads set `read_rows` and `read_bytes`. Sum them using the
invocation index under the owner lock to enforce shared limits. The stored
fingerprint binds effective permission. No contact IDs, filters, cursor or
response data are needed in the action. See [migration 0097](../../drizzle/migrations/0097_cli_contacts.sql).

Migration [0098](../../drizzle/migrations/0098_cli_location_places.sql)
extends the CLI operation and read accounting constraints to Location and
Places. The existing machine and request key identifies a save. The place,
access event, action outcome and place ID reference commit together.
`bud_data_grant` and `bud_data_decision` add `can_save_places`, default false
and constrained to reviewed, allowed Location decisions.

Migration [0099](../../drizzle/migrations/0099_cli_health.sql) applies the
same live invocation, queue and completion counter constraints to Health.
Neither the date filters nor the resulting records go into CLI action rows.

## Installation review and CLI v9

Migration 0100 makes the app request site nullable for explicitly named
jobs and checks the stored destination. The existing site foreign key and
required machine remain. Source reviews carry machine, expiry and answering
viewer. Older reviews can have nulls. The CLI operation constraint requires
permission_input only on queued app.request or source.request actions.

## CLI v10 and staged Google accounts

0101 adds the web and Google operation checks on terminal_cli_action.
google_agent_account stores separately encrypted agent credentials and
short-lived PKCE state, with owner/subject uniqueness. google_agent_grant
ties a Bud and account to the same owner, account epoch, service, ceiling
and selected grant UUIDs. google_agent_task holds a five-minute encrypted
proposal, session and invocation binding and one-use owner decision.
Disconnect cascades to the staged permissions and tasks. No existing
credential or transcript rows migrate. See [agent accounts](../google/google.spec.md#staged-agent-accounts).

## CLI v11 automation commands

Migration [0102](../../drizzle/migrations/0102_cli_automations.sql) extends
the operation and state checks on terminal_cli_action. Six management
operations can enter ready under a running invocation. Two owner review
operations keep permission_input only while queued. Their outcome_ref
identifies the existing activation or bootstrap proposal. No new tables.

## CLI v12 delegation

[0103](../../drizzle/migrations/0103_cli_delegation.sql) extends both
`terminal_cli_action` checks with five invocation-bound thread operations.
A completed wait records the registered wait ID in `outcome_ref`. An immediate
wait leaves it null. Use the indexed invocation and fence to end the current
step. `thread_wait.call_id` is the CLI request ID and `tool_client_id` is a
service-generated UUID. Start, send and stop reference their target thread.
The action ledger holds no delegation payloads.

## CLI v13 content publication

[0104](../../drizzle/migrations/0104_cli_content.sql) extends the action
checks for two worker-released commands. The gateway holds the source.
Successful publication updates `bud.content_commit`, records the commit
in `terminal_cli_action.outcome_ref` and writes a metadata-only audit event
in one transaction. Checkout listings reuse `bud_commit_hold` for the
selected revision. Scoped receipts return state only.
