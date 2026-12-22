import {
  pgSchema,
  pgTable,
  text,
  timestamp,
  boolean,
  uuid,
  integer,
  bigint,
  jsonb,
  primaryKey,
  index,
  uniqueIndex,
  unique,
  foreignKey,
  customType,
  check,
  doublePrecision,
  smallint,
  type AnyPgColumn
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const authSchema = pgSchema("auth");

// "compaction": a browser-visible transcript row written when a context
// checkpoint completes (the summary the model now carries). Never replayed
// to the model, never previewed/counted — like "reasoning" rows.
const messageRoleValues = ["user", "assistant", "tool", "system", "reasoning", "compaction"] as const;
export const operationStateValues = [
  "offered",
  "accepted",
  "rejected",
  "running",
  "succeeded",
  "failed",
  "canceled",
  "unknown",
  "expired",
] as const;
export const streamStateValues = [
  "opening",
  "open",
  "half_closed_local",
  "half_closed_remote",
  "closed",
  "reset",
  "unknown",
  "expired",
] as const;
export const proxySessionStateValues = [
  "ready",
  "unavailable",
  "revoked",
  "expired",
] as const;
export const fileSessionStateValues = [
  "ready",
  "unavailable",
  "revoked",
  "expired",
] as const;
export const agentQuestionRequestStatusValues = [
  "pending",
  "answered",
  "expired",
  "canceled",
] as const;
export const agentContextCheckpointStatusValues = [
  "completed",
  "failed",
  "canceled",
] as const;

const byteaColumn = customType<{ data: Buffer }>({
  dataType() {
    return "bytea";
  }
});

/**
 * Two different ids that must never be mixed. A machine is a claimed daemon
 * install; a Bud is the agent a thread talks to. A Bud reaches machines only
 * through `bud_machine` grants.
 */
// Named, not branded: a brand would force a cast at every test fixture and wire
// boundary. To hunt for a mix-up, make them `string & { readonly __id: … }`
// for a moment and let the compiler list every site (that is how the split
// was done).
export type MachineId = string;
export type BudId = string;
export const asMachineId = (value: string) => value as MachineId;
export const asBudId = (value: string) => value as BudId;

// A claimed daemon install. Ids predate the Bud/machine split (`b_<ULID>` for
// machines claimed before it, `m_<ULID>` after) because installed daemons keep
// theirs in an identity file.
export const machineTable = pgTable(
  "machine",
  {
    machineId: text("machine_id").$type<MachineId>().primaryKey(),
    installationId: text("installation_id"),
    // Daemon-reported, made unique per owner on every hello (see machine-name.ts).
    name: text("name").notNull(),
    os: text("os").notNull(),
    arch: text("arch").notNull(),
    version: text("version"),
    tags: jsonb("tags")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    capabilities: jsonb("capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("offline"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    deviceSecret: text("device_secret"),
    devicePubkey: text("device_pubkey"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    // Removing a machine is a soft delete (revocation.ts `deleteMachine`): the row
    // stays so threads keep their terminal history, its secret and installation id
    // are cleared, and every lookup excludes it.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => ({
    installationIdx: uniqueIndex("machine_installation_id_idx").on(table.installationId),
    ownerKey: unique("machine_owner_key").on(table.machineId, table.createdByUserId),
    ownerIdx: index("machine_owner_idx").on(table.createdByUserId, table.createdAt),
    liveOwnerIdx: index("machine_live_owner_idx").on(table.createdByUserId, table.createdAt).where(sql`${table.deletedAt} is null`),
  }),
);

// The agent a thread talks to. Portable: it owns no machine and can exist with
// no grant at all.
export const budTable = pgTable(
  "bud",
  {
    budId: text("bud_id").$type<BudId>().primaryKey(),
    name: text("name").notNull(),
    accentColor: text("accent_color"),
    // The machine this Bud was made from when the tables were split. Messages
    // stamped before terminals recorded their machine resolve file links here.
    originMachineId: text("origin_machine_id")
      .$type<MachineId>()
      .references(() => machineTable.machineId, { onDelete: "set null" }),
    // What a new thread on this Bud starts with. Null means the service default.
    // A thread keeps its own override in `thread.model_id`.
    defaultModelId: text("default_model_id"),
    defaultReasoningEffort: text("default_reasoning_effort"),
    // A deleted Bud keeps its row, like a deleted thread: invocations, browser
    // workspaces and review records reference its threads without cascading.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // Where this Bud came from. A clone copies its source at that moment and
    // changes independently afterwards; nothing reads these to decide behaviour.
    clonedFromBudId: text("cloned_from_bud_id").$type<BudId>()
      .references((): AnyPgColumn => budTable.budId, { onDelete: "set null" }),
    // Set when a thread (an agent) created the Bud. No foreign key: `thread`
    // references `bud`, and this is provenance only.
    createdByThreadId: uuid("created_by_thread_id"),
    // False keeps the Bud out of lists, the feed, unseen counts and push.
    listed: boolean("listed").notNull().default(true),
    // The git commit that is this Bud's current content (BUD.md and skills).
    // The content itself is a packfile in the blob store, keyed by this id.
    // Null: nothing has been written yet, which reads as empty content. This
    // column is the only authority for which commit is current.
    contentCommit: text("content_commit"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    ownerKey: unique("bud_owner_key").on(table.budId, table.createdByUserId),
    ownerIdx: index("bud_owner_idx").on(table.createdByUserId, table.createdAt),
  }),
);

// A grant: this Bud's threads may use this machine. The composite foreign keys
// make "grant owner = Bud owner = machine owner" a database invariant.
export type MirrorReport = {
  transport: string;
  state: "syncing" | "ready" | "failed";
  current: string | null;
  held: string[];
  unmet: Record<string, Record<string, string[]>>;
  error?: string;
  reported_at: string;
};

export const budMachineTable = pgTable(
  "bud_machine",
  {
    budId: text("bud_id").$type<BudId>().notNull(),
    machineId: text("machine_id").$type<MachineId>().notNull(),
    // Stable for this grant only. Removing and re-adding a machine rotates it.
    grantId: uuid("grant_id").notNull().defaultRandom(),
    // Last authenticated report. Only valid for the transport that sent it.
    mirror: jsonb("mirror").$type<MirrorReport>(),
    // The machine tools use when a call names none. At most one per Bud.
    isDefault: boolean("is_default").notNull().default(false),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    pk: primaryKey({ name: "bud_machine_pk", columns: [table.budId, table.machineId] }),
    budFk: foreignKey({ name: "bud_machine_bud_owner_fk", columns: [table.budId, table.createdByUserId],
      foreignColumns: [budTable.budId, budTable.createdByUserId] }).onDelete("cascade"),
    machineFk: foreignKey({ name: "bud_machine_machine_owner_fk", columns: [table.machineId, table.createdByUserId],
      foreignColumns: [machineTable.machineId, machineTable.createdByUserId] }).onDelete("cascade"),
    defaultIdx: uniqueIndex("bud_machine_default_idx").on(table.budId).where(sql`${table.isDefault}`),
    machineIdx: index("bud_machine_machine_idx").on(table.machineId),
  }),
);

export const enrollmentTokenTable = pgTable("enrollment_token", {
  tokenHash: text("token_hash").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true })
});

export const authUserTable = authSchema.table(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("emailVerified").notNull().default(false),
    image: text("image"),
    createdAt: timestamp("createdAt", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    emailIdx: uniqueIndex("auth_user_email_idx").on(table.email),
  }),
);

export const authSessionTable = authSchema.table(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    createdAt: timestamp("createdAt", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true }).default(sql`now()`).notNull(),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    userId: text("userId")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
  },
  (table) => ({
    tokenIdx: uniqueIndex("auth_session_token_idx").on(table.token),
    userIdx: index("auth_session_user_idx").on(table.userId),
  }),
);

export const authAccountTable = authSchema.table(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("accountId").notNull(),
    providerId: text("providerId").notNull(),
    userId: text("userId")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    accessToken: text("accessToken"),
    refreshToken: text("refreshToken"),
    idToken: text("idToken"),
    accessTokenExpiresAt: timestamp("accessTokenExpiresAt", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refreshTokenExpiresAt", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("createdAt", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    userIdx: index("auth_account_user_idx").on(table.userId),
    providerAccountIdx: index("auth_account_provider_account_idx").on(table.providerId, table.accountId),
  }),
);

export const authVerificationTable = authSchema.table(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
    createdAt: timestamp("createdAt", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updatedAt", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    identifierIdx: index("auth_verification_identifier_idx").on(table.identifier),
  }),
);

export const authJwksTable = authSchema.table("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("publicKey").notNull(),
  privateKey: text("privateKey").notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expiresAt", { withTimezone: true }),
});

export const authOAuthClientTable = authSchema.table(
  "oauthClient",
  {
    id: text("id").primaryKey(),
    clientId: text("clientId").notNull().unique(),
    clientSecret: text("clientSecret"),
    disabled: boolean("disabled"),
    skipConsent: boolean("skipConsent"),
    enableEndSession: boolean("enableEndSession"),
    subjectType: text("subjectType"),
    scopes: jsonb("scopes").$type<string[]>(),
    userId: text("userId").references(() => authUserTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("createdAt", { withTimezone: true }),
    updatedAt: timestamp("updatedAt", { withTimezone: true }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: jsonb("contacts").$type<string[]>(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("softwareId"),
    softwareVersion: text("softwareVersion"),
    softwareStatement: text("softwareStatement"),
    redirectUris: jsonb("redirectUris").$type<string[]>().notNull(),
    postLogoutRedirectUris: jsonb("postLogoutRedirectUris").$type<string[]>(),
    tokenEndpointAuthMethod: text("tokenEndpointAuthMethod"),
    grantTypes: jsonb("grantTypes").$type<string[]>(),
    responseTypes: jsonb("responseTypes").$type<string[]>(),
    public: boolean("public"),
    type: text("type"),
    requirePKCE: boolean("requirePKCE"),
    referenceId: text("referenceId"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  },
);

export const authOAuthRefreshTokenTable = authSchema.table("oauthRefreshToken", {
  id: text("id").primaryKey(),
  token: text("token").notNull(),
  clientId: text("clientId")
    .notNull()
    .references(() => authOAuthClientTable.clientId, { onDelete: "cascade" }),
  sessionId: text("sessionId").references(() => authSessionTable.id, { onDelete: "set null" }),
  userId: text("userId")
    .notNull()
    .references(() => authUserTable.id, { onDelete: "cascade" }),
  referenceId: text("referenceId"),
  expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).notNull(),
  revoked: timestamp("revoked", { withTimezone: true }),
  authTime: timestamp("authTime", { withTimezone: true }),
  scopes: jsonb("scopes").$type<string[]>().notNull(),
});

export const authOAuthAccessTokenTable = authSchema.table(
  "oauthAccessToken",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("clientId")
      .notNull()
      .references(() => authOAuthClientTable.clientId, { onDelete: "cascade" }),
    sessionId: text("sessionId").references(() => authSessionTable.id, { onDelete: "set null" }),
    userId: text("userId").references(() => authUserTable.id, { onDelete: "cascade" }),
    referenceId: text("referenceId"),
    refreshId: text("refreshId").references(() => authOAuthRefreshTokenTable.id, {
      onDelete: "cascade",
    }),
    expiresAt: timestamp("expiresAt", { withTimezone: true }).notNull(),
    createdAt: timestamp("createdAt", { withTimezone: true }).notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
  },
);

export const authOAuthConsentTable = authSchema.table("oauthConsent", {
  id: text("id").primaryKey(),
  clientId: text("clientId")
    .notNull()
    .references(() => authOAuthClientTable.clientId, { onDelete: "cascade" }),
  userId: text("userId").references(() => authUserTable.id, { onDelete: "cascade" }),
  referenceId: text("referenceId"),
  scopes: jsonb("scopes").$type<string[]>().notNull(),
  createdAt: timestamp("createdAt", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updatedAt", { withTimezone: true }).notNull(),
});

export const userProfileTable = pgTable(
  "user_profile",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    username: text("username").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    usernameIdx: uniqueIndex("user_profile_username_idx").on(table.username),
  }),
);

// Direct Google grants belong to the Bud user, independently of login sessions.
// Agent OAuth lives separately from sign-in and the existing Workspace client.
// A pending chooser has no subject. Reconnect always targets the original subject.
export const googleAgentAccountTable = pgTable("google_agent_account", {
  id: text("id").primaryKey(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id, { onDelete: "cascade" }),
  tenantId: text("tenant_id"),
  subject: text("subject"),
  email: text("email"),
  clientId: text("client_id").notNull(),
  epoch: uuid("epoch").notNull().defaultRandom(),
  scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  credentials: text("credentials"),
  refreshLease: timestamp("refresh_lease", { withTimezone: true }),
  flow: text("flow"),
  stateHash: text("state_hash").unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
}, t => ({
  identity: unique("google_agent_identity").on(t.createdByUserId, t.subject),
  owned: unique("google_agent_owned").on(t.id, t.createdByUserId),
}));

export const googleAgentGrantTable = pgTable("google_agent_grant", {
  accountId: text("account_id").notNull(),
  budId: text("bud_id").$type<BudId>().notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
  service: text("service", { enum: ["calendar","gmail","drive"] }).notNull(),
  write: boolean("can_write").notNull(),
  grants: uuid("machine_grants").array().notNull(),
  epoch: uuid("epoch").notNull(),
  version: uuid("version").defaultRandom().notNull(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).defaultNow().notNull(),
}, t => ({
  pk: primaryKey({ columns: [t.accountId, t.budId, t.service] }),
  account: foreignKey({ name: "google_grant_account_fk", columns: [t.accountId, t.createdByUserId], foreignColumns: [googleAgentAccountTable.id, googleAgentAccountTable.createdByUserId] }).onDelete("cascade"),
  bud: foreignKey({ name: "google_grant_bud_fk", columns: [t.budId, t.createdByUserId], foreignColumns: [budTable.budId, budTable.createdByUserId] }).onDelete("cascade"),
  valid: check("google_agent_grant_valid", sql`cardinality(${t.grants}) > 0 and ${t.service} in ('calendar','gmail','drive') and (not ${t.write} or ${t.service} = 'gmail')`),
}));

// Content is encrypted only while awaiting an owner or a bounded continuation.
// The CLI receipt survives deletion and carries no account data.
export const googleAgentTaskTable = pgTable("google_agent_task", {
  id: text("id").primaryKey(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
  accountId: text("account_id").notNull(),
  budId: text("bud_id").$type<BudId>().notNull(),
  grantId: uuid("grant_id").notNull(),
  version: uuid("version").notNull(),
  invocationId: text("invocation_id").notNull(),
  sessionId: text("session_id").notNull(),
  generation: uuid("generation").notNull(),
  bindingId: text("binding_id").notNull(),
  requestId: text("request_id").notNull(),
  operation: text("operation").notNull(),
  status: text("status", { enum: ["review","approved","dispatching","denied","completed","unknown"] }).notNull(),
  proposal: text("proposal"),
  revision: uuid("revision").defaultRandom().notNull(),
  decidedBy: text("decided_by"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => ({
  account: foreignKey({ name: "google_task_account_fk", columns: [t.accountId, t.createdByUserId], foreignColumns: [googleAgentAccountTable.id, googleAgentAccountTable.createdByUserId] }).onDelete("cascade"),
  owner: index("google_agent_review_idx").on(t.createdByUserId, t.status, t.expiresAt),
  valid: check("google_agent_task_valid", sql`${t.status} in ('review','approved','dispatching','denied','completed','unknown')
    and (${t.status} in ('review','approved')) = (${t.proposal} is not null)
    and (${t.status} <> 'approved' or ${t.decidedBy} is not null)`),
  actor: check("google_agent_actor", sql`${t.decidedBy} is null or ${t.decidedBy} = ${t.createdByUserId}`),
}));

export const googleConnectionTable = pgTable("google_connection", {
  id: text("id").primaryKey(),
  oauthClientId: text("oauth_client_id").notNull(),
  accountSubject: text("account_subject"),
  accountEmail: text("account_email"),
  grantedScopes: text("granted_scopes").array().notNull().default(sql`'{}'::text[]`),
  status: text("status", { enum: ["connecting", "connected", "reconnect_required", "disconnected"] }).notNull(),
  encryptedCredentials: text("encrypted_credentials"),
  oauthStateHash: text("oauth_state_hash"),
  oauthSessionHash: text("oauth_session_hash"),
  oauthExpiresAt: timestamp("oauth_expires_at", { withTimezone: true }),
  // Raised when authorization changes (a grant, a revoke, a disconnect, reconnect required).
  // Work that talked to Google compares it before sending or saving anything.
  grantEpoch: integer("grant_epoch").notNull().default(0),
  // Set by the one service instance that is refreshing the tokens; the others wait for its result.
  refreshLeaseUntil: timestamp("refresh_lease_until", { withTimezone: true }),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id, { onDelete: "cascade" }),
  tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerSubjectKey: unique("google_connection_owner_subject_key").on(t.createdByUserId, t.accountSubject),
  stateKey: uniqueIndex("google_connection_oauth_state_idx").on(t.oauthStateHash),
  statusCheck: check("google_connection_status_check", sql`${t.status} in ('connecting','connected','reconnect_required','disconnected')`),
  credentialsCheck: check("google_connection_credentials_check", sql`${t.status} <> 'disconnected' or ${t.encryptedCredentials} is null`),
  flowCheck: check("google_connection_flow_check", sql`(${t.oauthStateHash} is null and ${t.oauthSessionHash} is null and ${t.oauthExpiresAt} is null) or (${t.oauthStateHash} is not null and ${t.oauthSessionHash} is not null and ${t.oauthExpiresAt} is not null and ${t.status} = 'connecting')`),
}));

export const googleDriveWriteLeaseTable = pgTable("google_drive_write_lease", {
  fileKey: text("file_key").primaryKey(),
  holder: text("holder").notNull(),
  // A provider write can still be running when the owner disconnects or deletes their account.
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => ({
  expiryIdx: index("google_drive_write_lease_expiry_idx").on(t.expiresAt),
}));

export const deviceAuthFlowTable = pgTable(
  "device_auth_flow",
  {
    flowId: text("flow_id").primaryKey(),
    installationId: text("installation_id").notNull(),
    pollSecretHash: text("poll_secret_hash").notNull(),
    requestedName: text("requested_name").notNull(),
    requestedOs: text("requested_os").notNull(),
    requestedArch: text("requested_arch").notNull(),
    requestedVersion: text("requested_version"),
    requestedCapabilities: jsonb("requested_capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text("status").notNull().default("pending"),
    approvedByUserId: text("approved_by_user_id").references(() => authUserTable.id, {
      onDelete: "set null",
    }),
    machineId: text("machine_id").$type<MachineId>().references(() => machineTable.machineId, { onDelete: "set null" }),
    issuedDeviceSecret: text("issued_device_secret"),
    errorCode: text("error_code"),
    lastPolledAt: timestamp("last_polled_at", { withTimezone: true }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    installationIdx: index("device_auth_flow_installation_idx").on(table.installationId, table.createdAt),
    statusIdx: index("device_auth_flow_status_idx").on(table.status, table.expiresAt),
    pollSecretIdx: index("device_auth_flow_poll_secret_idx").on(table.pollSecretHash),
  }),
);

export const deviceInstallClaimTable = pgTable(
  "device_install_claim",
  {
    installClaimId: text("install_claim_id").primaryKey(),
    claimTokenHash: text("claim_token_hash").notNull(),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    tenantId: text("tenant_id"),
    deviceNameHint: text("device_name_hint"),
    installScope: text("install_scope").notNull().default("machine"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    redeemedMachineId: text("redeemed_machine_id").$type<MachineId>().references(() => machineTable.machineId, {
      onDelete: "set null",
    }),
    redeemedInstallationId: text("redeemed_installation_id"),
    // The Bud to grant the machine to when the daemon redeems this claim.
    // Null: the machine joins the account with no grant.
    grantBudId: text("grant_bud_id").$type<BudId>().references(() => budTable.budId, { onDelete: "set null" }),
    redeemedUserAgent: text("redeemed_user_agent"),
    redeemedIp: text("redeemed_ip"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    tokenHashIdx: uniqueIndex("device_install_claim_token_hash_idx").on(table.claimTokenHash),
    ownerExpiresIdx: index("device_install_claim_owner_expires_idx").on(
      table.createdByUserId,
      table.expiresAt,
    ),
    redeemedMachineIdx: index("device_install_claim_redeemed_machine_idx").on(table.redeemedMachineId),
  }),
);

export const threadTable = pgTable(
  "thread",
  {
    threadId: uuid("thread_id").primaryKey().defaultRandom(),
    budId: text("bud_id").$type<BudId>()
      .notNull()
      .references(() => budTable.budId, { onDelete: "cascade" }),
    title: text("title"),
    lastMessagePreview: text("last_message_preview"),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).default(sql`now()`).notNull(),
    lastConversationAt: timestamp("last_conversation_at", { withTimezone: true }).default(sql`now()`).notNull(),
    messageCount: integer("message_count").notNull().default(0),
    pinned: boolean("pinned").notNull().default(false),
    archived: boolean("archived").notNull().default(false),
    modelId: text("model_id"),
    reasoningEffort: text("reasoning_effort"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    lastAttentionMessageId: uuid("last_attention_message_id"),
    lastAttentionMessageCreatedAt: timestamp("last_attention_message_created_at", {
      withTimezone: true,
    }),
    lastAttentionKind: text("last_attention_kind"),
    // Last terminal handle number issued in this thread (`t<n>`). Only ever
    // increases, so a closed terminal's handle is never given to another.
    terminalHandleSeq: integer("terminal_handle_seq").notNull().default(0),
    // The thread whose agent started this one. Provenance and the cancel
    // cascade; behaviour never branches on it.
    createdByThreadId: uuid("created_by_thread_id")
      .references((): AnyPgColumn => threadTable.threadId, { onDelete: "set null" }),
    // A forked thread reads its source's history in place, up to this
    // boundary, and copies no rows. The boundary is fixed at creation:
    // the last model-visible message, the last completed provider call, and
    // the source's checkpoint in effect at that moment (null: none, read the
    // source from its start, or through its own source if it is a fork).
    // The source is only ever soft-deleted, so the rows stay readable.
    forkedFromThreadId: uuid("forked_from_thread_id")
      .references((): AnyPgColumn => threadTable.threadId),
    forkMessageCreatedAt: timestamp("fork_message_created_at", { withTimezone: true }),
    forkMessageId: uuid("fork_message_id"),
    forkLlmCallCreatedAt: timestamp("fork_llm_call_created_at", { withTimezone: true }),
    forkLlmCallId: text("fork_llm_call_id"),
    forkSourceCheckpointId: text("fork_source_checkpoint_id"),
    // Where the source's default terminal was when this thread was forked:
    // the starting point for this thread's own first terminal.
    forkTerminalMachineId: text("fork_terminal_machine_id").$type<MachineId>()
      .references(() => machineTable.machineId, { onDelete: "set null" }),
    forkTerminalCwd: text("fork_terminal_cwd"),
    // Set when an agent forked its own thread: the `thread_start` call that
    // made this thread. The inherited history ends with that call, and this
    // thread's first input is replayed as the call's result.
    forkCallId: text("fork_call_id"),
    // The Bud's content commit this thread started on: the Bud's current one
    // for a new thread, the source's for a fork. The thread's prompt uses
    // BUD.md and skills at this commit until its first checkpoint, which then
    // carries the commit (`agent_context_checkpoint.bud_commit`). Null: no
    // Bud content.
    budCommit: text("bud_commit"),
    // Stop on the thread that started this one also stops this one, unless
    // the creating call opted out.
    cancelWithCreator: boolean("cancel_with_creator").notNull().default(true),
    // False keeps the thread out of lists, the feed, unseen counts and push.
    listed: boolean("listed").notNull().default(true),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull()
  },
  (table) => ({
    budIdx: index("thread_bud_idx").on(table.budId),
    invocationOwnerKey: unique("thread_invocation_owner_key").on(table.threadId, table.budId, table.createdByUserId),
    deletedIdx: index("thread_deleted_idx").on(table.deletedAt),
    forkedFromIdx: index("thread_forked_from_idx").on(table.forkedFromThreadId),
    createdByThreadIdx: index("thread_created_by_thread_idx").on(table.createdByThreadId),
  })
);

export const budCommitHoldTable = pgTable("bud_commit_hold", {
  threadId: uuid("thread_id").notNull(),
  commit: text("commit").notNull(),
  budId: text("bud_id").$type<BudId>().notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
}, table => ({
  pk: primaryKey({ columns: [table.threadId, table.commit] }),
  owner: foreignKey({ name: "bud_hold_thread_owner_fk", columns: [table.threadId, table.budId, table.createdByUserId],
    foreignColumns: [threadTable.threadId, threadTable.budId, threadTable.createdByUserId] }).onDelete("cascade"),
  byBud: index("bud_commit_hold_bud_idx").on(table.budId, table.lastUsedAt),
}));

export const threadReadStateTable = pgTable(
  "thread_read_state",
  {
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threadTable.threadId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    lastSeenMessageId: uuid("last_seen_message_id"),
    lastSeenMessageCreatedAt: timestamp("last_seen_message_created_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).default(sql`now()`).notNull(),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.threadId, table.userId], name: "thread_read_state_pkey" }),
    userIdx: index("thread_read_state_user_idx").on(table.userId, table.lastSeenAt),
  }),
);

export const pushEndpointTable = pgTable(
  "push_endpoint",
  {
    endpointId: uuid("endpoint_id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    installationId: text("installation_id").notNull(),
    platform: text("platform").notNull(),
    provider: text("provider").notNull(),
    providerEnvironment: text("provider_environment"),
    appId: text("app_id").notNull(),
    token: text("token").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    alertsAgentCompleted: boolean("alerts_agent_completed").notNull().default(true),
    alertsHumanInputRequested: boolean("alerts_human_input_requested").notNull().default(true),
    includeMessagePreview: boolean("include_message_preview").notNull().default(true),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    lastRegisteredAt: timestamp("last_registered_at", { withTimezone: true }).default(sql`now()`).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).default(sql`now()`).notNull(),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    userInstallationIdx: uniqueIndex("push_endpoint_user_installation_idx").on(
      table.userId,
      table.installationId,
    ),
    userIdx: index("push_endpoint_user_idx").on(table.userId, table.updatedAt),
    providerTokenIdx: uniqueIndex("push_endpoint_provider_token_idx").on(table.provider, table.token),
  }),
);

export const messageTable = pgTable(
  "message",
  {
    messageId: uuid("message_id").primaryKey().defaultRandom(),
    clientId: uuid("client_id").notNull(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threadTable.threadId, { onDelete: "cascade" }),
    role: text("role", { enum: messageRoleValues }).notNull(),
    displayRole: text("display_role"),
    content: text("content").notNull(),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull()
  },
  (table) => ({
    threadIdx: index("message_thread_idx").on(table.threadId),
    invocationOwnerKey: unique("message_invocation_owner_key").on(table.messageId, table.threadId, table.createdByUserId),
    clientIdUniqueIdx: uniqueIndex("message_client_id_idx").on(table.clientId)
  })
);

export const llmCallTable = pgTable(
  "llm_call",
  {
    llmCallId: text("llm_call_id").primaryKey(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threadTable.threadId, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    stepIndex: integer("step_index").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    requestMode: text("request_mode").notNull(),
    providerResponseId: text("provider_response_id"),
    status: text("status").notNull().default("completed"),
    inputFingerprint: text("input_fingerprint"),
    toolConfigFingerprint: text("tool_config_fingerprint"),
    promptCacheKey: text("prompt_cache_key"),
    usage: jsonb("usage").$type<Record<string, unknown>>(),
    cacheMetadata: jsonb("cache_metadata").$type<Record<string, unknown>>(),
    error: jsonb("error").$type<Record<string, unknown>>(),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    threadStepIdx: index("llm_call_thread_step_idx").on(
      table.threadId,
      table.turnId,
      table.stepIndex,
    ),
    providerIdx: index("llm_call_provider_idx").on(table.provider, table.createdAt),
    statusIdx: index("llm_call_status_idx").on(table.status, table.createdAt),
  }),
);

export const llmCallItemTable = pgTable(
  "llm_call_item",
  {
    llmCallItemId: text("llm_call_item_id").primaryKey(),
    llmCallId: text("llm_call_id")
      .notNull()
      .references(() => llmCallTable.llmCallId, { onDelete: "cascade" }),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threadTable.threadId, { onDelete: "cascade" }),
    direction: text("direction").notNull(),
    role: text("role"),
    kind: text("kind").notNull(),
    sequence: integer("sequence").notNull(),
    providerOutputIndex: integer("provider_output_index"),
    providerContentIndex: integer("provider_content_index"),
    providerItemId: text("provider_item_id"),
    toolCallId: text("tool_call_id"),
    text: text("text"),
    canonicalPayload: jsonb("canonical_payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    providerPayload: jsonb("provider_payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    visibility: text("visibility").notNull().default("provider_only"),
    messageId: uuid("message_id").references(() => messageTable.messageId, {
      onDelete: "set null",
    }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    callSequenceIdx: uniqueIndex("llm_call_item_call_sequence_idx").on(
      table.llmCallId,
      table.direction,
      table.sequence,
    ),
    threadCreatedIdx: index("llm_call_item_thread_created_idx").on(
      table.threadId,
      table.createdAt,
    ),
    toolCallIdx: index("llm_call_item_tool_call_idx").on(table.toolCallId),
    messageIdx: index("llm_call_item_message_idx").on(table.messageId),
  }),
);

export const agentContextCheckpointTable = pgTable(
  "agent_context_checkpoint",
  {
    checkpointId: text("checkpoint_id").primaryKey(),
    threadId: uuid("thread_id").notNull(),
    trigger: text("trigger").notNull(),
    reason: text("reason").notNull(),
    phase: text("phase").notNull(),
    implementation: text("implementation").notNull().default("local_summary"),
    status: text("status", { enum: agentContextCheckpointStatusValues }).notNull(),
    sourceProvider: text("source_provider"),
    sourceModel: text("source_model"),
    sourceReasoningEffort: text("source_reasoning_effort"),
    summary: text("summary"),
    replacementHistory: jsonb("replacement_history")
      .$type<Record<string, unknown>[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    // Boundary timestamps are read and written as PostgreSQL text. Rows carry
    // microseconds; a `Date` keeps milliseconds, which would place the boundary
    // before the row it names and replay that row after the summary.
    compactedThroughMessageCreatedAt: timestamp("compacted_through_message_created_at", {
      withTimezone: true,
      mode: "string",
    }),
    compactedThroughMessageId: uuid("compacted_through_message_id"),
    compactedThroughLlmCallCreatedAt: timestamp("compacted_through_llm_call_created_at", {
      withTimezone: true,
      mode: "string",
    }),
    compactedThroughLlmCallId: text("compacted_through_llm_call_id"),
    // The Bud's content commit when this checkpoint was recorded. From here on
    // the thread's prompt uses BUD.md and skills at this commit, until its
    // next checkpoint. Null: the Bud had no content.
    budCommit: text("bud_commit"),
    inputTokensBefore: integer("input_tokens_before"),
    estimatedTokensAfter: integer("estimated_tokens_after"),
    error: jsonb("error").$type<Record<string, unknown>>(),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    threadStatusCreatedIdx: index("agent_context_checkpoint_thread_status_created_idx").on(
      table.threadId,
      table.status,
      table.createdAt,
    ),
    messageBoundaryIdx: index("agent_context_checkpoint_message_boundary_idx").on(
      table.threadId,
      table.compactedThroughMessageCreatedAt,
      table.compactedThroughMessageId,
    ),
    llmBoundaryIdx: index("agent_context_checkpoint_llm_boundary_idx").on(
      table.threadId,
      table.compactedThroughLlmCallCreatedAt,
      table.compactedThroughLlmCallId,
    ),
    threadFk: foreignKey({
      columns: [table.threadId],
      foreignColumns: [threadTable.threadId],
      name: "agent_context_checkpoint_thread_fk",
    }).onDelete("cascade"),
  }),
);

export const agentQuestionRequestTable = pgTable(
  "agent_question_request",
  {
    questionRequestId: text("question_request_id").primaryKey(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threadTable.threadId, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    callId: text("call_id").notNull(),
    clientId: uuid("client_id").notNull(),
    status: text("status", { enum: agentQuestionRequestStatusValues })
      .notNull()
      .default("pending"),
    request: jsonb("request")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    clientResponse: jsonb("client_response").$type<Record<string, unknown>>(),
    toolResult: jsonb("tool_result").$type<Record<string, unknown>>(),
    clientResponseId: uuid("client_response_id"),
    answeredByUserId: text("answered_by_user_id").references(() => authUserTable.id, {
      onDelete: "set null",
    }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    threadCallIdx: uniqueIndex("agent_question_request_thread_call_idx").on(
      table.threadId,
      table.callId,
    ),
    clientResponseIdx: uniqueIndex("agent_question_request_client_response_idx").on(
      table.clientResponseId,
    ),
    threadStatusIdx: index("agent_question_request_thread_status_idx").on(
      table.threadId,
      table.status,
      table.createdAt,
    ),
    ownerStatusIdx: index("agent_question_request_owner_status_idx").on(
      table.createdByUserId,
      table.status,
      table.createdAt,
    ),
  }),
);

export const pushNotificationOutboxTable = pgTable(
  "push_notification_outbox",
  {
    notificationId: text("notification_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threadTable.threadId, { onDelete: "cascade" }),
    messageId: uuid("message_id").references(() => messageTable.messageId, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    dedupeKey: text("dedupe_key").notNull(),
    collapseKey: text("collapse_key").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).default(sql`now()`).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    suppressedReason: text("suppressed_reason"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    dedupeIdx: uniqueIndex("push_notification_outbox_dedupe_idx").on(table.dedupeKey),
    statusIdx: index("push_notification_outbox_status_idx").on(table.status, table.nextAttemptAt),
    userIdx: index("push_notification_outbox_user_idx").on(table.userId, table.createdAt),
    threadIdx: index("push_notification_outbox_thread_idx").on(table.threadId, table.createdAt),
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Terminal Sessions (thread-scoped)
// ─────────────────────────────────────────────────────────────────────────────

export const terminalSessionTable = pgTable(
  "terminal_session",
  {
    sessionId: text("session_id").primaryKey(),
    threadId: uuid("thread_id")
      .references(() => threadTable.threadId, { onDelete: "set null" }),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    instanceId: text("instance_id"),
    // `t1`, `t2`, …: how the agent and clients name this terminal within its
    // thread. Null only on rows closed before handles existed.
    handle: text("handle"),
    // The terminal used when a tool call names none. At most one live per thread.
    isDefault: boolean("is_default").notNull().default(false),
    label: text("label"),
    // Idempotency key of the explicit open that created this row.
    openRequestKey: text("open_request_key"),
    state: text("state").notNull().default("pending"),
    shell: text("shell"),
    cwd: text("cwd"),
    cols: integer("cols").notNull().default(200),
    rows: integer("rows").notNull().default(50),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    lastInputAt: timestamp("last_input_at", { withTimezone: true }),
    lastOutputAt: timestamp("last_output_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    // Set while `state` is `lost`: the terminal is open but its holder process
    // on the machine is gone. Cleared by a restart. `lost_reason` is
    // `machine_restarted` or `holder_gone`.
    lostAt: timestamp("lost_at", { withTimezone: true }),
    lostReason: text("lost_reason"),
    totalInputBytes: bigint("total_input_bytes", { mode: "number" }).notNull().default(0),
    totalOutputBytes: bigint("total_output_bytes", { mode: "number" }).notNull().default(0),
    outputLogBytes: bigint("output_log_bytes", { mode: "number" }).notNull().default(0),
    // State snapshot for context sync - tracks terminal state changes
    stateSnapshot: jsonb("state_snapshot").$type<{
      screenHash: string;
      lastLine: string;
      detectedMode: "shell" | "repl" | "tui" | "unknown";
      detectedProgram: string | null;
      capturedAt: string;  // ISO timestamp
    } | null>(),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id")
  },
  (table) => ({
    machineStateIdx: index("terminal_session_machine_state_idx").on(table.machineId, table.state),
    instanceIdx: index("terminal_session_instance_idx").on(table.instanceId),
    threadIdx: index("terminal_session_thread_idx").on(table.threadId),
    // A thread may hold several live terminals; each has its own handle.
    threadHandleUniqueIdx: uniqueIndex("terminal_session_thread_handle_unique_idx")
      .on(table.threadId, table.handle)
      .where(sql`${table.threadId} is not null and ${table.handle} is not null`),
    threadDefaultUniqueIdx: uniqueIndex("terminal_session_thread_default_unique_idx")
      .on(table.threadId)
      .where(sql`${table.threadId} is not null and ${table.isDefault} and ${table.closedAt} is null`),
    threadOpenRequestUniqueIdx: uniqueIndex("terminal_session_thread_open_request_unique_idx")
      .on(table.threadId, table.openRequestKey)
      .where(sql`${table.threadId} is not null and ${table.openRequestKey} is not null`),
  })
);

export const terminalSessionOutputTable = pgTable(
  "terminal_session_output",
  {
    sessionId: text("session_id").notNull(),
    byteOffset: bigint("byte_offset", { mode: "number" }).notNull(),
    data: byteaColumn("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull()
  },
  (table) => ({
    pk: primaryKey({ columns: [table.sessionId, table.byteOffset], name: "terminal_session_output_pkey" }),
    sessionFk: foreignKey({
      columns: [table.sessionId],
      foreignColumns: [terminalSessionTable.sessionId],
      name: "terminal_session_output_session_fk",
    }).onDelete("cascade"),
  })
);

// Command lifecycle rows minted from proto 0.3 terminal_event frames
// (command_started / command_finished). command_id is a daemon-minted ULID;
// output byte ranges slice transcript output from terminal_session_output.
// Owner stamping (created_by_user_id / tenant_id) inherits from the owning
// terminal session's thread per AGENTS.md §4.6.
// A terminal the service has closed but whose holder process is not yet known
// to be gone. Written in the same transaction that withdraws access, resent on
// every reconnect of the machine, and removed only when the daemon confirms
// the holder exited. Keyed by machine, with no reference to the session,
// thread or Bud, so it outlives all three.
export const terminalPendingCloseTable = pgTable(
  "terminal_pending_close",
  {
    machineId: text("machine_id")
      .$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    reason: text("reason"),
    attempts: integer("attempts").notNull().default(0),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    pk: primaryKey({ name: "terminal_pending_close_pk", columns: [table.machineId, table.sessionId] }),
  }),
);

export const terminalCommandTable = pgTable(
  "terminal_command",
  {
    commandId: text("command_id").primaryKey(),
    terminalSessionId: text("terminal_session_id").notNull(),
    threadId: uuid("thread_id"),
    machineId: text("machine_id").$type<MachineId>().notNull(),
    createdByUserId: text("created_by_user_id"),
    tenantId: text("tenant_id"),
    commandStartedAt: timestamp("command_started_at", { withTimezone: true }).notNull(),
    commandFinishedAt: timestamp("command_finished_at", { withTimezone: true }),
    exitCode: integer("exit_code"),
    outputByteStart: bigint("output_byte_start", { mode: "number" }).notNull().default(0),
    outputByteEnd: bigint("output_byte_end", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull()
  },
  (table) => ({
    sessionIdx: index("terminal_command_session_idx").on(table.terminalSessionId, table.commandStartedAt),
    threadIdx: index("terminal_command_thread_idx").on(table.threadId, table.commandStartedAt),
    machineIdx: index("terminal_command_machine_idx").on(table.machineId),
    sessionFk: foreignKey({
      columns: [table.terminalSessionId],
      foreignColumns: [terminalSessionTable.sessionId],
      name: "terminal_command_session_fk",
    }).onDelete("cascade"),
    // History outlives a hard-deleted thread; the session FK above owns the row's lifetime.
    threadFk: foreignKey({
      columns: [table.threadId],
      foreignColumns: [threadTable.threadId],
      name: "terminal_command_thread_fk",
    }).onDelete("set null"),
  })
);

export const terminalSessionInputLogTable = pgTable(
  "terminal_session_input_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: text("session_id").notNull(),
    data: byteaColumn("data").notNull(),
    source: text("source").notNull(),
    userId: text("user_id"),
    tenantId: text("tenant_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull()
  },
  (table) => ({
    sessionIdx: index("terminal_session_input_log_idx").on(table.sessionId, table.createdAt),
    sessionFk: foreignKey({
      columns: [table.sessionId],
      foreignColumns: [terminalSessionTable.sessionId],
      name: "terminal_session_input_log_session_fk",
    }).onDelete("cascade"),
  })
);

// ─────────────────────────────────────────────────────────────────────────────
// Daemon transport durability (network-upgrade Phase 1)
// ─────────────────────────────────────────────────────────────────────────────

export const deviceSessionTable = pgTable(
  "device_session",
  {
    deviceSessionId: text("device_session_id").primaryKey(),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    status: text("status").notNull().default("active"),
    gatewayInstanceId: text("gateway_instance_id"),
    capabilities: jsonb("capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    connectedAt: timestamp("connected_at", { withTimezone: true }).default(sql`now()`).notNull(),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }),
    drainStartedAt: timestamp("drain_started_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closeReason: text("close_reason"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    machineStatusIdx: index("device_session_machine_status_idx").on(table.machineId, table.status),
    heartbeatIdx: index("device_session_heartbeat_idx").on(table.lastHeartbeatAt),
  }),
);

export const transportSessionTable = pgTable(
  "transport_session",
  {
    transportSessionId: text("transport_session_id").primaryKey(),
    deviceSessionId: text("device_session_id"),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    transportKind: text("transport_kind").notNull(),
    status: text("status").notNull().default("active"),
    remoteAddr: text("remote_addr"),
    userAgent: text("user_agent"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).default(sql`now()`).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    drainStartedAt: timestamp("drain_started_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closeReason: text("close_reason"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    deviceIdx: index("transport_session_device_idx").on(table.deviceSessionId),
    machineKindStatusIdx: index("transport_session_machine_kind_status_idx").on(
      table.machineId,
      table.transportKind,
      table.status,
    ),
    deviceSessionFk: foreignKey({
      columns: [table.deviceSessionId],
      foreignColumns: [deviceSessionTable.deviceSessionId],
      name: "transport_session_device_session_fk",
    }).onDelete("set null"),
  }),
);

export const budOperationTable = pgTable(
  "bud_operation",
  {
    operationId: text("operation_id").primaryKey(),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => threadTable.threadId, { onDelete: "set null" }),
    terminalSessionId: text("terminal_session_id"),
    deviceSessionId: text("device_session_id"),
    transportSessionId: text("transport_session_id"),
    idempotencyKey: text("idempotency_key"),
    operationType: text("operation_type").notNull(),
    trafficClass: text("traffic_class").notNull().default("control"),
    state: text("state", { enum: operationStateValues }).notNull().default("offered"),
    request: jsonb("request")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    result: jsonb("result").$type<Record<string, unknown>>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    errorRetryable: boolean("error_retryable"),
    errorDetails: jsonb("error_details").$type<Record<string, unknown>>(),
    offeredAt: timestamp("offered_at", { withTimezone: true }).default(sql`now()`).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    machineStateIdx: index("bud_operation_machine_state_idx").on(table.machineId, table.state),
    threadIdx: index("bud_operation_thread_idx").on(table.threadId, table.createdAt),
    idempotencyIdx: uniqueIndex("bud_operation_idempotency_idx").on(table.machineId, table.idempotencyKey),
    terminalSessionFk: foreignKey({
      columns: [table.terminalSessionId],
      foreignColumns: [terminalSessionTable.sessionId],
      name: "bud_operation_terminal_session_fk",
    }).onDelete("set null"),
    deviceSessionFk: foreignKey({
      columns: [table.deviceSessionId],
      foreignColumns: [deviceSessionTable.deviceSessionId],
      name: "bud_operation_device_session_fk",
    }).onDelete("set null"),
    transportSessionFk: foreignKey({
      columns: [table.transportSessionId],
      foreignColumns: [transportSessionTable.transportSessionId],
      name: "bud_operation_transport_session_fk",
    }).onDelete("set null"),
  }),
);

export const budStreamTable = pgTable(
  "bud_stream",
  {
    streamId: text("stream_id").primaryKey(),
    operationId: text("operation_id").references(() => budOperationTable.operationId, {
      onDelete: "cascade",
    }),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    deviceSessionId: text("device_session_id"),
    transportSessionId: text("transport_session_id"),
    streamType: text("stream_type").notNull(),
    trafficClass: text("traffic_class").notNull().default("interactive"),
    state: text("state", { enum: streamStateValues }).notNull().default("opening"),
    sendOffset: bigint("send_offset", { mode: "number" }).notNull().default(0),
    receiveOffset: bigint("receive_offset", { mode: "number" }).notNull().default(0),
    creditWindowBytes: bigint("credit_window_bytes", { mode: "number" }),
    resetReason: text("reset_reason"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    errorRetryable: boolean("error_retryable"),
    errorDetails: jsonb("error_details").$type<Record<string, unknown>>(),
    openedAt: timestamp("opened_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    operationIdx: index("bud_stream_operation_idx").on(table.operationId),
    machineStateIdx: index("bud_stream_machine_state_idx").on(table.machineId, table.state),
    transportIdx: index("bud_stream_transport_idx").on(table.transportSessionId, table.state),
    deviceSessionFk: foreignKey({
      columns: [table.deviceSessionId],
      foreignColumns: [deviceSessionTable.deviceSessionId],
      name: "bud_stream_device_session_fk",
    }).onDelete("set null"),
    transportSessionFk: foreignKey({
      columns: [table.transportSessionId],
      foreignColumns: [transportSessionTable.transportSessionId],
      name: "bud_stream_transport_session_fk",
    }).onDelete("set null"),
  }),
);

export const proxySessionTable = pgTable(
  "proxy_session",
  {
    proxySessionId: text("proxy_session_id").primaryKey(),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => threadTable.threadId, { onDelete: "set null" }),
    operationId: text("operation_id").references(() => budOperationTable.operationId, {
      onDelete: "set null",
    }),
    activeStreamId: text("active_stream_id").references(() => budStreamTable.streamId, {
      onDelete: "set null",
    }),
    targetHost: text("target_host").notNull(),
    targetPort: integer("target_port").notNull(),
    allowedMethods: jsonb("allowed_methods")
      .$type<string[]>()
      .notNull()
      .default(sql`'["GET","HEAD"]'::jsonb`),
    state: text("state", { enum: proxySessionStateValues }).notNull().default("ready"),
    displayMetadata: jsonb("display_metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    auditCorrelationId: text("audit_correlation_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: text("revoked_by_user_id").references(() => authUserTable.id, {
      onDelete: "set null",
    }),
    revokeReason: text("revoke_reason"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    ownerStateIdx: index("proxy_session_owner_state_idx").on(
      table.createdByUserId,
      table.state,
      table.expiresAt,
    ),
    machineStateIdx: index("proxy_session_machine_state_idx").on(table.machineId, table.state, table.expiresAt),
    threadIdx: index("proxy_session_thread_idx").on(table.threadId, table.createdAt),
    auditCorrelationIdx: index("proxy_session_audit_correlation_idx").on(table.auditCorrelationId),
  }),
);

export const proxiedSiteTable = pgTable(
  "proxied_site",
  {
    proxiedSiteId: text("proxied_site_id").primaryKey(),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    operationId: text("operation_id").references(() => budOperationTable.operationId, {
      onDelete: "set null",
    }),
    activeStreamId: text("active_stream_id").references(() => budStreamTable.streamId, {
      onDelete: "set null",
    }),
    displayName: text("display_name").notNull(),
    slug: text("slug").notNull(),
    endpointHost: text("endpoint_host").notNull(),
    targetScheme: text("target_scheme").notNull().default("http"),
    targetHost: text("target_host").notNull(),
    targetPort: integer("target_port").notNull(),
    defaultPath: text("default_path").notNull().default("/"),
    accessPolicy: text("access_policy").notNull().default("private_owner"),
    enabled: boolean("enabled").notNull().default(true),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    disabledByUserId: text("disabled_by_user_id").references(() => authUserTable.id, {
      onDelete: "set null",
    }),
    disableReason: text("disable_reason"),
    displayMetadata: jsonb("display_metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    auditCorrelationId: text("audit_correlation_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }),
    lastRenewedAt: timestamp("last_renewed_at", { withTimezone: true }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    endpointHostIdx: uniqueIndex("proxied_site_endpoint_host_idx").on(table.endpointHost),
    appDataOwnerKey: unique("proxied_site_app_data_owner_key").on(table.proxiedSiteId, table.machineId, table.createdByUserId),
    ownerIdx: index("proxied_site_owner_idx").on(table.createdByUserId, table.machineId),
    machineEnabledIdx: index("proxied_site_machine_enabled_idx").on(
      table.machineId,
      table.enabled,
      table.expiresAt,
    ),
    reuseIdx: index("proxied_site_reuse_idx").on(
      table.machineId,
      table.createdByUserId,
      table.targetHost,
      table.targetPort,
      table.defaultPath,
    ),
    auditCorrelationIdx: index("proxied_site_audit_correlation_idx").on(table.auditCorrelationId),
  }),
);

// Watcher history survives a reconnect. Only the current in-memory watch
// authorizes use of an observation, never a persisted "running" value.
export const webViewListenerTable = pgTable(
  "web_view_listener",
  {
    machineId: text("machine_id").$type<MachineId>().notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    tenantId: text("tenant_id"),
    targetHost: text("target_host").notNull(),
    targetPort: integer("target_port").notNull(),
    state: text("state").$type<"running" | "stopped" | "unknown">().notNull(),
    watchId: text("watch_id").notNull(),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
    stateChangedAt: timestamp("state_changed_at", { withTimezone: true }).notNull(),
    lastListeningAt: timestamp("last_listening_at", { withTimezone: true }),
    stoppedMs: bigint("stopped_ms", { mode: "number" }).notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ name: "web_view_listener_pk", columns: [t.machineId, t.createdByUserId, t.targetHost, t.targetPort] }),
    machine: foreignKey({
      name: "web_view_listener_owner_fk",
      columns: [t.machineId, t.createdByUserId],
      foreignColumns: [machineTable.machineId, machineTable.createdByUserId],
    }).onDelete("cascade"),
    stateCheck: check("web_view_listener_state", sql`${t.state} in ('running','stopped','unknown')`),
    targetCheck: check("web_view_listener_target", sql`${t.targetHost} in ('127.0.0.1','::1','localhost') and ${t.targetPort} between 1 and 65535`),
  }),
);

export const threadWebViewTable = pgTable(
  "thread_web_view",
  {
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threadTable.threadId, { onDelete: "cascade" }),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    proxiedSiteId: text("proxied_site_id")
      .notNull()
      .references(() => proxiedSiteTable.proxiedSiteId, { onDelete: "cascade" }),
    selectedPath: text("selected_path"),
    attachedByUserId: text("attached_by_user_id").references(() => authUserTable.id, {
      onDelete: "set null",
    }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    // One row per thread and site: a thread whose Bud uses several machines
    // can have attached a site on each. The most recently updated is current.
    pk: primaryKey({ name: "thread_web_view_pk", columns: [table.threadId, table.proxiedSiteId] }),
    siteIdx: index("thread_web_view_site_idx").on(table.proxiedSiteId, table.updatedAt),
    ownerIdx: index("thread_web_view_owner_idx").on(table.createdByUserId, table.updatedAt),
  }),
);

export const proxiedSiteViewerGrantTable = pgTable(
  "proxied_site_viewer_grant",
  {
    viewerGrantId: text("viewer_grant_id").primaryKey(),
    proxiedSiteId: text("proxied_site_id").notNull(),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    authSessionId: text("auth_session_id").references(() => authSessionTable.id, {
      onDelete: "set null",
    }),
    grantHash: text("grant_hash").notNull(),
    redirectPath: text("redirect_path").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    hashIdx: uniqueIndex("proxied_site_viewer_grant_hash_idx").on(table.grantHash),
    siteIdx: index("proxied_site_viewer_grant_site_idx").on(
      table.proxiedSiteId,
      table.expiresAt,
    ),
    userIdx: index("proxied_site_viewer_grant_user_idx").on(table.userId, table.createdAt),
    proxiedSiteFk: foreignKey({
      columns: [table.proxiedSiteId],
      foreignColumns: [proxiedSiteTable.proxiedSiteId],
      name: "proxied_site_viewer_grant_site_fk",
    }).onDelete("cascade"),
  }),
);

export const proxiedSiteViewerSessionTable = pgTable(
  "proxied_site_viewer_session",
  {
    viewerSessionId: text("viewer_session_id").primaryKey(),
    proxiedSiteId: text("proxied_site_id").notNull(),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => authUserTable.id, { onDelete: "cascade" }),
    authSessionId: text("auth_session_id").references(() => authSessionTable.id, {
      onDelete: "set null",
    }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastRefreshedAt: timestamp("last_refreshed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    tokenIdx: uniqueIndex("proxied_site_viewer_session_token_idx").on(table.tokenHash),
    siteUserIdx: index("proxied_site_viewer_session_site_user_idx").on(
      table.proxiedSiteId,
      table.userId,
      table.expiresAt,
    ),
    authSessionIdx: index("proxied_site_viewer_session_auth_session_idx").on(
      table.authSessionId,
    ),
    proxiedSiteFk: foreignKey({
      columns: [table.proxiedSiteId],
      foreignColumns: [proxiedSiteTable.proxiedSiteId],
      name: "proxied_site_viewer_session_site_fk",
    }).onDelete("cascade"),
  }),
);

// A link the owner made so someone without an account can use one web view
// (plan/web-view-sharing). The site stays private_owner; a share is an extra
// credential on it. The token is stored only as its hash. The composite key
// ties the share's owner and machine to the site's.
export const proxiedSiteShareTable = pgTable(
  "proxied_site_share",
  {
    shareId: text("share_id").primaryKey(),
    proxiedSiteId: text("proxied_site_id").notNull(),
    machineId: text("machine_id").$type<MachineId>().notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    tenantId: text("tenant_id"),
    tokenHash: text("token_hash").notNull(),
    label: text("label").notNull(),
    // Where the link takes a guest: a path the owner saw when making it, with no
    // query or fragment. Not the site's default path, which can change later.
    landingPath: text("landing_path").notNull().default("/"),
    // Null: the link does not expire; it works until revoked.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Null means no limit, by the owner's choice.
    maxSessions: integer("max_sessions").default(1),
    sessionCount: integer("session_count").notNull().default(0),
    // The app keys the owner confirmed the guest could read through: key ids.
    dataAccessAck: jsonb("data_access_ack").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    // Set when a key is approved for the site after the owner confirmed; cleared by confirming again.
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: text("revoked_reason"),
    firstUsedAt: timestamp("first_used_at", { withTimezone: true }),
    // A browser and OS family ("Safari on iPhone"), never the user agent itself.
    firstUsedBy: text("first_used_by"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    tokenIdx: uniqueIndex("proxied_site_share_token_idx").on(table.tokenHash),
    siteIdx: index("proxied_site_share_site_idx").on(table.proxiedSiteId, table.revokedAt),
    ownerIdx: index("proxied_site_share_owner_idx").on(table.createdByUserId, table.createdAt),
    siteFk: foreignKey({
      columns: [table.proxiedSiteId, table.machineId, table.createdByUserId],
      foreignColumns: [proxiedSiteTable.proxiedSiteId, proxiedSiteTable.machineId, proxiedSiteTable.createdByUserId],
      name: "proxied_site_share_site_fk",
    }).onDelete("cascade"),
    maxCheck: check("proxied_site_share_max_check", sql`${table.maxSessions} is null or ${table.maxSessions} between 1 and 100`),
    countCheck: check("proxied_site_share_count_check", sql`${table.sessionCount} >= 0`),
    labelCheck: check("proxied_site_share_label_check", sql`char_length(${table.label}) between 1 and 80`),
  }),
);

// One browser let in by a share. Separate from the owner's viewer session: a
// guest has no user, and nothing that resolves a viewer can mistake one for an owner.
export const proxiedSiteGuestSessionTable = pgTable(
  "proxied_site_guest_session",
  {
    guestSessionId: text("guest_session_id").primaryKey(),
    shareId: text("share_id").notNull(),
    // Copied from the share in the insert, for the gateway's single query.
    proxiedSiteId: text("proxied_site_id").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    tenantId: text("tenant_id"),
    tokenHash: text("token_hash").notNull(),
    // The share's expiry, copied; null when the share has none.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    userAgentFamily: text("user_agent_family"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    tokenIdx: uniqueIndex("proxied_site_guest_session_token_idx").on(table.tokenHash),
    shareIdx: index("proxied_site_guest_session_share_idx").on(table.shareId),
    shareFk: foreignKey({
      columns: [table.shareId],
      foreignColumns: [proxiedSiteShareTable.shareId],
      name: "proxied_site_guest_session_share_fk",
    }).onDelete("cascade"),
  }),
);

// Response bytes a share's guests used per UTC day, for the daily cap.
export const proxiedSiteShareUsageTable = pgTable(
  "proxied_site_share_usage",
  {
    shareId: text("share_id").notNull(),
    day: text("day").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    createdByUserId: text("created_by_user_id").notNull(),
  },
  (table) => ({
    pk: primaryKey({ name: "proxied_site_share_usage_pk", columns: [table.shareId, table.day] }),
    shareFk: foreignKey({
      columns: [table.shareId],
      foreignColumns: [proxiedSiteShareTable.shareId],
      name: "proxied_site_share_usage_share_fk",
    }).onDelete("cascade"),
  }),
);

export const fileSessionTable = pgTable(
  "file_session",
  {
    fileSessionId: text("file_session_id").primaryKey(),
    machineId: text("machine_id").$type<MachineId>()
      .notNull()
      .references(() => machineTable.machineId, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => threadTable.threadId, { onDelete: "set null" }),
    operationId: text("operation_id").references(() => budOperationTable.operationId, {
      onDelete: "set null",
    }),
    activeStreamId: text("active_stream_id").references(() => budStreamTable.streamId, {
      onDelete: "set null",
    }),
    rootKey: text("root_key").notNull(),
    relativePath: text("relative_path").notNull(),
    permissions: jsonb("permissions")
      .$type<string[]>()
      .notNull()
      .default(sql`'["stat","read","range"]'::jsonb`),
    maxBytes: bigint("max_bytes", { mode: "number" }).notNull(),
    state: text("state", { enum: fileSessionStateValues }).notNull().default("ready"),
    contentIdentity: jsonb("content_identity").$type<Record<string, unknown>>(),
    displayMetadata: jsonb("display_metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    auditCorrelationId: text("audit_correlation_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: text("revoked_by_user_id").references(() => authUserTable.id, {
      onDelete: "set null",
    }),
    revokeReason: text("revoke_reason"),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    ownerStateIdx: index("file_session_owner_state_idx").on(
      table.createdByUserId,
      table.state,
      table.expiresAt,
    ),
    machineStateIdx: index("file_session_machine_state_idx").on(table.machineId, table.state, table.expiresAt),
    threadIdx: index("file_session_thread_idx").on(table.threadId, table.createdAt),
    auditCorrelationIdx: index("file_session_audit_correlation_idx").on(table.auditCorrelationId),
  }),
);

export const auditEventTable = pgTable(
  "audit_event",
  {
    auditEventId: text("audit_event_id").primaryKey(),
    machineId: text("machine_id").$type<MachineId>().references(() => machineTable.machineId, { onDelete: "set null" }),
    userId: text("user_id").references(() => authUserTable.id, { onDelete: "set null" }),
    operationId: text("operation_id").references(() => budOperationTable.operationId, {
      onDelete: "set null",
    }),
    streamId: text("stream_id").references(() => budStreamTable.streamId, { onDelete: "set null" }),
    eventType: text("event_type").notNull(),
    eventData: jsonb("event_data")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    tenantId: text("tenant_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (table) => ({
    machineIdx: index("audit_event_machine_idx").on(table.machineId, table.createdAt),
    userIdx: index("audit_event_user_idx").on(table.userId, table.createdAt),
    operationIdx: index("audit_event_operation_idx").on(table.operationId),
    streamIdx: index("audit_event_stream_idx").on(table.streamId),
  }),
);

// Personal data belongs to the authenticated user, not a Bud or thread.
export const dataOwnerStateTable = pgTable("data_owner_state", {
  createdByUserId: text("created_by_user_id").primaryKey().references(() => authUserTable.id),
  tenantId: text("tenant_id"),
  publicationSequence: bigint("publication_sequence", { mode: "number" }).notNull().default(0),
  storedBytes: bigint("stored_bytes", { mode: "number" }).notNull().default(0),
  requestWindowAt: timestamp("request_window_at", { withTimezone: true }).notNull().defaultNow(),
  requestCount: integer("request_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const dataInstallationTable = pgTable("data_installation", {
  id: text("id").primaryKey(),
  installationId: text("installation_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id),
  tenantId: text("tenant_id"),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  lastReceivedAt: timestamp("last_received_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  ownerSourceIdx: uniqueIndex("data_installation_owner_source_idx").on(table.createdByUserId, table.installationId),
  idOwnerIdx: unique("data_installation_id_owner_key").on(table.id, table.createdByUserId),
}));

export const dataCollectionEpochTable = pgTable("data_collection_epoch", {
  id: text("id").primaryKey(),
  installationId: text("installation_id").notNull(),
  collectionEpoch: text("collection_epoch").notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  sourceIdx: uniqueIndex("data_epoch_source_idx").on(table.installationId, table.collectionEpoch),
  idOwnerIdx: unique("data_epoch_id_owner_key").on(table.id, table.createdByUserId),
  installationFk: foreignKey({ name: "data_epoch_installation_owner_fk", columns: [table.installationId, table.createdByUserId], foreignColumns: [dataInstallationTable.id, dataInstallationTable.createdByUserId] }),
}));

export const dataEventTable = pgTable("data_event", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull(),
  epochId: text("epoch_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
  eventType: text("event_type").notNull(),
  schemaVersion: integer("schema_version").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  batchId: text("batch_id").notNull(),
  payloadHash: text("payload_hash").notNull(),
  byteLength: integer("byte_length").notNull(),
  rawEnvelope: jsonb("raw_envelope").$type<Record<string, unknown>>().notNull(),
}, (table) => ({
  dedupeIdx: uniqueIndex("data_event_owner_event_idx").on(table.createdByUserId, table.eventId),
  idOwnerIdx: unique("data_event_id_owner_key").on(table.id, table.createdByUserId),
  occurrenceIdx: index("data_event_owner_type_time_idx").on(table.createdByUserId, table.eventType, table.occurredAt, table.id),
  receiptIdx: index("data_event_owner_receipt_idx").on(table.createdByUserId, table.receivedAt, table.id),
  epochFk: foreignKey({ name: "data_event_epoch_owner_fk", columns: [table.epochId, table.createdByUserId], foreignColumns: [dataCollectionEpochTable.id, dataCollectionEpochTable.createdByUserId] }),
}));

export const dataProcessingJobTable = pgTable("data_processing_job", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
  processorVersion: integer("processor_version").notNull().default(1),
  status: text("status").notNull().default("pending"),
  attemptCount: integer("attempt_count").notNull().default(0),
  leaseVersion: integer("lease_version").notNull().default(0),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  errorCode: text("error_code"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  eventVersionIdx: uniqueIndex("data_job_event_version_idx").on(table.eventId, table.processorVersion),
  dueIdx: index("data_job_due_idx").on(table.status, table.nextAttemptAt),
  ownerIdx: index("data_job_owner_status_idx").on(table.createdByUserId, table.status),
  eventFk: foreignKey({ name: "data_job_event_owner_fk", columns: [table.eventId, table.createdByUserId], foreignColumns: [dataEventTable.id, dataEventTable.createdByUserId] }),
}));

// Projection source identity includes the owner-bound installation/epoch.
export const contactSourceTable = pgTable("contact_source", {
  id: text("id").primaryKey(),
  epochId: text("epoch_id").notNull(),
  storeId: text("store_id").notNull(),
  generation: integer("generation").notNull().default(0),
  observedAt: timestamp("observed_at", { withTimezone: true }),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, (t) => ({
  sourceKey: unique("contact_source_identity_key").on(t.epochId, t.storeId),
  ownerKey: unique("contact_source_owner_key").on(t.id, t.createdByUserId),
  epochFk: foreignKey({ name: "contact_source_epoch_fk", columns: [t.epochId, t.createdByUserId], foreignColumns: [dataCollectionEpochTable.id, dataCollectionEpochTable.createdByUserId] }),
}));

export const contactScanTable = pgTable("contact_scan", {
  id: text("id").primaryKey(), sourceId: text("source_id").notNull(),
  scanId: text("scan_id").notNull(), generation: integer("generation").notNull(),
  manifest: jsonb("manifest").$type<Record<string, unknown>>(),
  status: text("status").notNull().default("pending"), errorCode: text("error_code"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, (t) => ({
  scanKey: unique("contact_scan_identity_key").on(t.sourceId, t.scanId),
  generationKey: unique("contact_scan_generation_key").on(t.sourceId, t.generation),
  ownerKey: unique("contact_scan_owner_key").on(t.id, t.createdByUserId),
  dueIdx: index("contact_scan_due_idx").on(t.status, t.createdAt),
  sourceFk: foreignKey({ name: "contact_scan_source_fk", columns: [t.sourceId, t.createdByUserId], foreignColumns: [contactSourceTable.id, contactSourceTable.createdByUserId] }),
}));

export const contactScanRecordTable = pgTable("contact_scan_record", {
  id: text("id").primaryKey(), scanId: text("scan_id").notNull(),
  rawEventId: text("raw_event_id").notNull(), clientEventId: text("client_event_id").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, (t) => ({
  eventKey: unique("contact_scan_record_event_key").on(t.rawEventId),
  scanIdx: index("contact_scan_record_scan_idx").on(t.scanId),
  scanFk: foreignKey({ name: "contact_record_scan_fk", columns: [t.scanId, t.createdByUserId], foreignColumns: [contactScanTable.id, contactScanTable.createdByUserId] }),
  eventFk: foreignKey({ name: "contact_record_event_fk", columns: [t.rawEventId, t.createdByUserId], foreignColumns: [dataEventTable.id, dataEventTable.createdByUserId] }),
}));

export const contactTable = pgTable("contact", {
  id: text("id").primaryKey(), sourceId: text("source_id").notNull(), sourceContactId: text("source_contact_id").notNull(),
  fields: jsonb("fields").$type<Record<string, unknown>>().notNull(),
  visible: boolean("visible").notNull().default(true), generation: integer("generation").notNull(),
  firstObservedAt: timestamp("first_observed_at", { withTimezone: true }).notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, (t) => ({
  sourceKey: unique("contact_identity_key").on(t.sourceId, t.sourceContactId),
  ownerKey: unique("contact_owner_key").on(t.id, t.createdByUserId),
  ownerIdx: index("contact_owner_list_idx").on(t.createdByUserId, t.id),
  sourceFk: foreignKey({ name: "contact_source_owner_fk", columns: [t.sourceId, t.createdByUserId], foreignColumns: [contactSourceTable.id, contactSourceTable.createdByUserId] }),
}));

export const contactRevisionTable = pgTable("contact_revision", {
  id: text("id").primaryKey(), contactId: text("contact_id").notNull(), scanId: text("scan_id").notNull(),
  fields: jsonb("fields").$type<Record<string, unknown>>().notNull(),
  visible: boolean("visible").notNull(), observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, (t) => ({
  revisionKey: unique("contact_revision_identity_key").on(t.contactId, t.scanId),
  ownerKey: unique("contact_revision_owner_key").on(t.id, t.createdByUserId),
  contactFk: foreignKey({ name: "contact_revision_contact_fk", columns: [t.contactId, t.createdByUserId], foreignColumns: [contactTable.id, contactTable.createdByUserId] }),
  scanFk: foreignKey({ name: "contact_revision_scan_fk", columns: [t.scanId, t.createdByUserId], foreignColumns: [contactScanTable.id, contactScanTable.createdByUserId] }),
}));

// HealthKit samples, one row per owner and HealthKit UUID across devices/epochs.
// Re-imports update the row; deletions live in health_sample_deletion so arrival
// order cannot resurrect a deleted sample.
export const healthWorkoutTable = pgTable("health_workout", {
  id: text("id").primaryKey(), hkUuid: text("hk_uuid").notNull(),
  rawEventId: text("raw_event_id").notNull(), epochId: text("epoch_id").notNull(),
  startAt: timestamp("start_at", { withTimezone: true }).notNull(), endAt: timestamp("end_at", { withTimezone: true }).notNull(),
  durationS: doublePrecision("duration_s").notNull(), activityType: text("activity_type").notNull(),
  activityTypeRaw: integer("activity_type_raw"), totalEnergyKcal: doublePrecision("total_energy_kcal"),
  totalDistanceM: doublePrecision("total_distance_m"), indoor: boolean("indoor"),
  sourceName: text("source_name").notNull(), sourceBundleId: text("source_bundle_id").notNull(),
  deviceName: text("device_name"), deviceModel: text("device_model"), importMode: text("import_mode").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  sampleKey: unique("health_workout_sample_key").on(t.createdByUserId, t.hkUuid),
  ownerKey: unique("health_workout_owner_key").on(t.id, t.createdByUserId),
  ownerTimeIdx: index("health_workout_owner_time_idx").on(t.createdByUserId, t.startAt, t.id),
  eventFk: foreignKey({ name: "health_workout_event_fk", columns: [t.rawEventId, t.createdByUserId], foreignColumns: [dataEventTable.id, dataEventTable.createdByUserId] }),
  epochFk: foreignKey({ name: "health_workout_epoch_fk", columns: [t.epochId, t.createdByUserId], foreignColumns: [dataCollectionEpochTable.id, dataCollectionEpochTable.createdByUserId] }),
}));

export const healthSleepSegmentTable = pgTable("health_sleep_segment", {
  id: text("id").primaryKey(), hkUuid: text("hk_uuid").notNull(),
  rawEventId: text("raw_event_id").notNull(), epochId: text("epoch_id").notNull(),
  startAt: timestamp("start_at", { withTimezone: true }).notNull(), endAt: timestamp("end_at", { withTimezone: true }).notNull(),
  stage: text("stage").notNull(), value: integer("value").notNull(),
  sourceName: text("source_name").notNull(), sourceBundleId: text("source_bundle_id").notNull(),
  deviceName: text("device_name"), deviceModel: text("device_model"), importMode: text("import_mode").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  sampleKey: unique("health_sleep_segment_sample_key").on(t.createdByUserId, t.hkUuid),
  ownerTimeIdx: index("health_sleep_segment_owner_time_idx").on(t.createdByUserId, t.startAt, t.id),
  eventFk: foreignKey({ name: "health_sleep_segment_event_fk", columns: [t.rawEventId, t.createdByUserId], foreignColumns: [dataEventTable.id, dataEventTable.createdByUserId] }),
  epochFk: foreignKey({ name: "health_sleep_segment_epoch_fk", columns: [t.epochId, t.createdByUserId], foreignColumns: [dataCollectionEpochTable.id, dataCollectionEpochTable.createdByUserId] }),
}));

export const healthSampleDeletionTable = pgTable("health_sample_deletion", {
  id: text("id").primaryKey(), hkUuid: text("hk_uuid").notNull(), sampleKind: text("sample_kind").notNull(),
  rawEventId: text("raw_event_id").notNull(), deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  sampleKey: unique("health_sample_deletion_sample_key").on(t.createdByUserId, t.hkUuid),
  eventFk: foreignKey({ name: "health_sample_deletion_event_fk", columns: [t.rawEventId, t.createdByUserId], foreignColumns: [dataEventTable.id, dataEventTable.createdByUserId] }),
  kindCheck: check("health_sample_deletion_kind_check", sql`${t.sampleKind} in ('workout','sleep_segment')`),
}));

// One row per visit: iOS's arrival and completed reports merge by visit key (v2);
// a v1 visit, which has no key, is its own visit keyed by its raw event.
export const locationVisitTable = pgTable("location_visit", {
  id: text("id").primaryKey(), visitKey: text("visit_key").notNull(),
  arrivalAt: timestamp("arrival_at", { withTimezone: true }), departureAt: timestamp("departure_at", { withTimezone: true }),
  latitude: doublePrecision("latitude").notNull(), longitude: doublePrecision("longitude").notNull(),
  horizontalAccuracyM: doublePrecision("horizontal_accuracy_m").notNull(),
  // Start time used for ordering and windows: arrival, else departure.
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  firstEventId: text("first_event_id").notNull(), lastEventId: text("last_event_id").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  visitKey: unique("location_visit_visit_key").on(t.createdByUserId, t.visitKey),
  ownerKey: unique("location_visit_owner_key").on(t.id, t.createdByUserId),
  ownerStartIdx: index("location_visit_owner_start_idx").on(t.createdByUserId, t.startedAt, t.id),
}));

// A user's named place (a label, not a permission): centre and radius. `geometryChangedAt`
// is the baseline for presence: visits that started before it never trigger for it.
export const placeTable = pgTable("place", {
  id: text("id").primaryKey(), name: text("name").notNull(), note: text("note"),
  latitude: doublePrecision("latitude").notNull(), longitude: doublePrecision("longitude").notNull(),
  radiusM: doublePrecision("radius_m").notNull(),
  // The address the user gave or picked (Phase 10): a label, preferred over reverse geocoding.
  address: text("address"),
  createdBy: text("created_by").notNull(),
  geometryChangedAt: timestamp("geometry_changed_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("place_owner_key").on(t.id, t.createdByUserId),
  ownerIdx: index("place_owner_idx").on(t.createdByUserId, t.id),
  radiusCheck: check("place_radius_check", sql`${t.radiusM} between 50 and 2000`),
  addressCheck: check("place_address_check", sql`${t.address} is null or char_length(${t.address}) between 1 and 300`),
  createdByCheck: check("place_created_by_check", sql`${t.createdBy} in ('user', 'agent')`),
}));

// Whether the owner is at each place, fed by geofence transitions and visits. A region exit
// waits in `leaving_at` until the flap window passes; re-entry cancels it.
export const placePresenceTable = pgTable("place_presence", {
  placeId: text("place_id").notNull(), state: text("state").notNull(),
  since: timestamp("since", { withTimezone: true }).notNull(),
  leavingAt: timestamp("leaving_at", { withTimezone: true }),
  // The newest evidence of being inside during this stay (an arrival, a re-entry or a
  // definitely-inside reading), so an exit or reading processed out of order can tell whether
  // newer evidence followed it.
  lastEnteredAt: timestamp("last_entered_at", { withTimezone: true }),
  // The visit that last confirmed the owner is inside, when one did.
  visitId: text("visit_id"),
  // The region exit waiting in `leaving_at`, so the settled departure keeps its evidence.
  leavingEventId: text("leaving_event_id"),
  // Whether the departure wait can settle: started by a geofence exit, or a second outside
  // reading confirmed one started by a reading (`DEPARTURE_CONFIRM_MS`).
  leavingConfirmed: boolean("leaving_confirmed").notNull().default(false),
  // A geofence entry whose precise reading was still short of the place: the owner is near it
  // but not yet there. Cleared by an arrival or a departure.
  approachingAt: timestamp("approaching_at", { withTimezone: true }),
  // The first definitely-inside reading of an arrival not yet confirmed (`ARRIVAL_CONFIRM_MS`),
  // and its event: walking past a place can put one reading inside it.
  arrivingAt: timestamp("arriving_at", { withTimezone: true }),
  arrivingEventId: text("arriving_event_id"),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ name: "place_presence_pk", columns: [t.createdByUserId, t.placeId] }),
  leavingIdx: index("place_presence_leaving_idx").on(t.leavingAt).where(sql`${t.leavingAt} is not null`),
  placeFk: foreignKey({ name: "place_presence_place_fk", columns: [t.placeId, t.createdByUserId], foreignColumns: [placeTable.id, placeTable.createdByUserId] }),
  stateCheck: check("place_presence_state_check", sql`${t.state} in ('inside', 'outside')`),
}));

// Each published arrival or departure, from a region transition or a visit.
export const placePresenceEventTable = pgTable("place_presence_event", {
  id: text("id").primaryKey(), placeId: text("place_id").notNull(), transition: text("transition").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  source: text("source").notNull(), visitId: text("visit_id"), rawEventId: text("raw_event_id"),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("place_presence_event_owner_key").on(t.id, t.createdByUserId),
  placeFk: foreignKey({ name: "place_presence_event_place_fk", columns: [t.placeId, t.createdByUserId], foreignColumns: [placeTable.id, placeTable.createdByUserId] }),
  visitFk: foreignKey({ name: "place_presence_event_visit_fk", columns: [t.visitId, t.createdByUserId], foreignColumns: [locationVisitTable.id, locationVisitTable.createdByUserId] }),
  transitionCheck: check("place_presence_event_transition_check", sql`${t.transition} in ('arrived', 'departed')`),
  sourceCheck: check("place_presence_event_source_check", sql`${t.source} in ('region', 'visit', 'reading')`),
}));

// Exactly one subject: a contact revision (contact.added), a workout (workout.completed), a
// visit (visit.ended) or a presence change (place.arrived/place.departed, with their place).
export const dataDomainEventTable = pgTable("data_domain_event", {
  id: text("id").primaryKey(), revisionId: text("revision_id"), workoutId: text("workout_id"),
  visitId: text("visit_id"), placeId: text("place_id"), presenceEventId: text("presence_event_id"),
  eventType: text("event_type").notNull(), status: text("status").notNull().default("pending"),
  publicationSequence: bigint("publication_sequence", { mode: "number" }),
  publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, (t) => ({
  ownerKey: unique("data_domain_owner_key").on(t.id, t.createdByUserId),
  sequenceKey: unique("data_domain_sequence_key").on(t.createdByUserId, t.publicationSequence),
  revisionKey: unique("data_domain_revision_key").on(t.revisionId, t.eventType),
  ownerIdx: index("data_domain_owner_idx").on(t.createdByUserId, t.status, t.id),
  revisionFk: foreignKey({ name: "data_domain_revision_fk", columns: [t.revisionId, t.createdByUserId], foreignColumns: [contactRevisionTable.id, contactRevisionTable.createdByUserId] }),
  workoutKey: unique("data_domain_workout_key").on(t.workoutId, t.eventType),
  workoutFk: foreignKey({ name: "data_domain_workout_fk", columns: [t.workoutId, t.createdByUserId], foreignColumns: [healthWorkoutTable.id, healthWorkoutTable.createdByUserId] }),
  subjectCheck: check("data_domain_subject_check", sql`num_nonnulls(${t.revisionId}, ${t.workoutId}, ${t.visitId}, ${t.presenceEventId}) = 1`),
  visitFk: foreignKey({ name: "data_domain_visit_fk", columns: [t.visitId, t.createdByUserId], foreignColumns: [locationVisitTable.id, locationVisitTable.createdByUserId] }),
  placeFk: foreignKey({ name: "data_domain_place_fk", columns: [t.placeId, t.createdByUserId], foreignColumns: [placeTable.id, placeTable.createdByUserId] }),
  presenceFk: foreignKey({ name: "data_domain_presence_fk", columns: [t.presenceEventId, t.createdByUserId], foreignColumns: [placePresenceEventTable.id, placePresenceEventTable.createdByUserId] }),
  // One event per presence change; one visit.ended per visit.
  presenceKey: unique("data_domain_presence_key").on(t.presenceEventId, t.eventType),
  visitEndedKey: uniqueIndex("data_domain_visit_ended_key").on(t.visitId, t.eventType).where(sql`${t.visitId} is not null`),
}));


export const locationObservationTable = pgTable("location_observation", {
  id: text("id").primaryKey(), rawEventId: text("raw_event_id").notNull(), epochId: text("epoch_id").notNull(),
  kind: text("kind").notNull(), latitude: doublePrecision("latitude").notNull(), longitude: doublePrecision("longitude").notNull(),
  horizontalAccuracyM: doublePrecision("horizontal_accuracy_m").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  arrivalAt: timestamp("arrival_at", { withTimezone: true }), departureAt: timestamp("departure_at", { withTimezone: true }),
  // v2 visits only: shared by iOS's arrival and completed reports of one visit.
  visitKey: text("visit_key"),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  eventKey: unique("location_observation_event_key").on(t.rawEventId),
  visitIdx: index("location_observation_visit_idx").on(t.createdByUserId, t.visitKey),
  ownerTimeIdx: index("location_observation_owner_time_idx").on(t.createdByUserId, t.occurredAt, t.id),
  eventFk: foreignKey({ name: "location_observation_event_fk", columns: [t.rawEventId, t.createdByUserId], foreignColumns: [dataEventTable.id, dataEventTable.createdByUserId] }),
  epochFk: foreignKey({ name: "location_observation_epoch_fk", columns: [t.epochId, t.createdByUserId], foreignColumns: [dataCollectionEpochTable.id, dataCollectionEpochTable.createdByUserId] }),
}));

// Names for a visit or fix (address and likely place). One row per owner and visit key; a later
// lookup (by named_at) replaces an earlier one. `source`: `geoapify`, looked up by the service
// (Phase 11, no raw event), or `apple`, the phone's older MapKit lookups, to be replaced and deleted.
export const locationVisitNameTable = pgTable("location_visit_name", {
  id: text("id").primaryKey(), visitKey: text("visit_key").notNull(), rawEventId: text("raw_event_id"),
  source: text("source").notNull().default("apple"),
  address: jsonb("address").$type<Record<string, string | null> | null>(),
  place: jsonb("place").$type<Record<string, unknown> | null>(),
  // Up to 5 named places nearby, nearest first (Phase 12): candidates for a visit not at a saved place.
  nearby: jsonb("nearby").$type<Array<Record<string, unknown>> | null>(),
  namedAt: timestamp("named_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  visitKey: unique("location_visit_name_visit_key").on(t.createdByUserId, t.visitKey),
  eventFk: foreignKey({ name: "location_visit_name_event_fk", columns: [t.rawEventId, t.createdByUserId], foreignColumns: [dataEventTable.id, dataEventTable.createdByUserId] }),
  sourceCheck: check("location_visit_name_source_check", sql`${t.source} in ('apple', 'geoapify')`),
}));

// One explicit owner-wide agent grant. App grants remain separate consumers.
export const agentDataGrantTable = pgTable("agent_data_grant", {
  createdByUserId: text("created_by_user_id").primaryKey().references(() => authUserTable.id), tenantId: text("tenant_id"),
  scopes: jsonb("scopes").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  contactFields: jsonb("contact_fields").$type<string[]>().notNull().default(sql`'["names","organization","phones","emails"]'::jsonb`),
  healthTypes: jsonb("health_types").$type<string[]>().notNull().default(sql`'["workouts","sleep"]'::jsonb`),
  version: integer("version").notNull().default(0), historyDays: integer("history_days").notNull().default(90),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedByUserId: text("updated_by_user_id").notNull().references(() => authUserTable.id),
});

// Version zero preserves a pre-6a service grant only until its family migrates.
export const budDataGrantTable = pgTable("bud_data_grant", {
  budId: text("bud_id").notNull(), source: text("source").notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  version: integer("version").notNull(), allowed: boolean("allowed").notNull(),
  canSavePlaces: boolean("can_save_places").notNull().default(false),
}, t => ({
  pk: primaryKey({ name: "bud_data_grant_pk", columns: [t.budId, t.source, t.createdByUserId] }),
  save: check("bud_data_grant_save", sql`not ${t.canSavePlaces} or (${t.allowed} and ${t.version} > 0 and ${t.source} = 'location')`),
  bud: foreignKey({ name: "bud_data_grant_bud_fk", columns: [t.budId, t.createdByUserId],
    foreignColumns: [budTable.budId, budTable.createdByUserId] }).onDelete("cascade"),
  valid: check("bud_data_grant_valid", sql`${t.version} >= 0 and ${t.source} in ('contacts','location','health')`),
}));

export const budDataMachineTable = pgTable("bud_data_machine", {
  budId: text("bud_id").notNull(), source: text("source").notNull(), machineId: text("machine_id").notNull(), grantId: uuid("grant_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  pk: primaryKey({ name: "bud_data_machine_pk", columns: [t.budId, t.machineId, t.source] }),
  policy: foreignKey({ name: "bud_data_machine_policy_fk", columns: [t.budId, t.source, t.createdByUserId],
    foreignColumns: [budDataGrantTable.budId, budDataGrantTable.source, budDataGrantTable.createdByUserId] }).onDelete("cascade"),
  grant: foreignKey({ name: "bud_data_machine_grant_fk", columns: [t.budId, t.machineId],
    foreignColumns: [budMachineTable.budId, budMachineTable.machineId] }).onDelete("cascade"),
}));

export const budDataDecisionTable = pgTable("bud_data_decision", {
  id: text("id").primaryKey(), budId: text("bud_id").notNull(), source: text("source").notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  decidedByUserId: text("decided_by_user_id").notNull(), decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  version: integer("version").notNull(), allowed: boolean("allowed").notNull(),
  canSavePlaces: boolean("can_save_places").notNull().default(false),
  grantIds: jsonb("grant_ids").$type<string[]>().notNull(),
}, t => ({
  save: check("bud_data_decision_save", sql`not ${t.canSavePlaces} or (${t.allowed} and ${t.version} > 0 and ${t.source} = 'location')`),
  actor: check("bud_data_decision_actor", sql`${t.decidedByUserId} = ${t.createdByUserId}`),
  history: index("bud_data_decision_history").on(t.createdByUserId, t.source, t.decidedAt),
}));

// Data sources (bud-mobile `plan/data-sources-ux`). The account-level switch per source: off stops
// collection on the owner's phones, rejects that source's events at ingest and blocks agent and
// app reads; what was already stored is kept. No row means off.
export const dataSourceSettingTable = pgTable("data_source_setting", {
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  source: text("source").notNull(), enabled: boolean("enabled").notNull(),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  // Which client changed it: `ios`, `web`, or `migration`.
  changedBy: text("changed_by").notNull(),
}, t => ({
  pk: primaryKey({ name: "data_source_setting_pk", columns: [t.createdByUserId, t.source] }),
  sourceCheck: check("data_source_setting_source_check", sql`${t.source} in ('location', 'health', 'contacts')`),
}));

// Every change to a switch, appended.
export const dataSourceSettingHistoryTable = pgTable("data_source_setting_history", {
  id: text("id").primaryKey(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  source: text("source").notNull(), enabled: boolean("enabled").notNull(),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  changedBy: text("changed_by").notNull(),
}, t => ({
  ownerIdx: index("data_source_setting_history_owner_idx").on(t.createdByUserId, t.source, t.changedAt),
}));

// The access log (bud-mobile `plan/data-sources-ux`, Phase 3): one row per read of a source, kept
// so the user can see what read their data, when, and on whose behalf. Append-only and
// content-free: counts and time windows, never coordinates, names or field values. Thread and
// actor references aren't foreign keys: the log outlives what it refers to.
export const dataAccessLogTable = pgTable("data_access_log", {
  id: text("id").primaryKey(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  // `agent`, `automation`, `app`, `processor` (a third party the service sends data to).
  actorKind: text("actor_kind").notNull(),
  requestId: text("request_id"), channel: text("channel"), budId: text("bud_id"), machineId: text("machine_id"),
  invocationId: text("invocation_id"), terminalSessionId: text("terminal_session_id"),
  automationIds: jsonb("automation_ids").$type<string[]>(),
  // The thread for an agent, the automation, the app key, or the processor's name.
  actorRef: text("actor_ref").notNull(),
  // The conversation and turn the read happened in, when there is one (agent, automation runs,
  // and lookups made for them).
  threadId: text("thread_id"), turnId: text("turn_id"),
  source: text("source").notNull(), operation: text("operation").notNull(),
  windowFrom: timestamp("window_from", { withTimezone: true }), windowTo: timestamp("window_to", { withTimezone: true }),
  recordCount: integer("record_count"), policyVersion: integer("policy_version"),
  // `ok`, or the code the read was refused with.
  outcome: text("outcome").notNull().default("ok"),
  // An app read while the app's web view had an active share link (plan/web-view-sharing).
  whileShared: boolean("while_shared").notNull().default(false),
}, t => ({
  sourceIdx: index("data_access_log_source_idx").on(t.createdByUserId, t.source, t.at),
  actorIdx: index("data_access_log_actor_idx").on(t.createdByUserId, t.actorKind, t.actorRef, t.at),
  actorCheck: check("data_access_log_actor_check", sql`${t.actorKind} in ('agent', 'automation', 'app', 'processor')`),
  sourceCheck: check("data_access_log_source_check", sql`${t.source} in ('location', 'health', 'contacts')`),
}));

// Every version of the agent's data permission, appended when it changes.
export const agentDataGrantHistoryTable = pgTable("agent_data_grant_history", {
  id: text("id").primaryKey(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  version: integer("version").notNull(),
  scopes: jsonb("scopes").$type<string[]>().notNull(), contactFields: jsonb("contact_fields").$type<string[]>().notNull(),
  healthTypes: jsonb("health_types").$type<string[]>().notNull(), historyDays: integer("history_days").notNull(),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerIdx: index("agent_data_grant_history_owner_idx").on(t.createdByUserId, t.changedAt),
  versionKey: unique("agent_data_grant_history_version_key").on(t.createdByUserId, t.version),
}));

// What each phone last reported about a source: its iOS permission, never content. Keyed by the
// phone's own installation ID, which may not have uploaded anything yet (a denied source sends
// nothing, which is why the phone reports this).
export const dataInstallationSourceStateTable = pgTable("data_installation_source_state", {
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  installationId: text("installation_id").notNull(), source: text("source").notNull(),
  permission: text("permission").notNull(), level: text("level"),
  caveats: jsonb("caveats").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  askedAt: timestamp("asked_at", { withTimezone: true }),
  reportedAt: timestamp("reported_at", { withTimezone: true }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ name: "data_installation_source_state_pk", columns: [t.createdByUserId, t.installationId, t.source] }),
  sourceCheck: check("data_installation_source_state_source_check", sql`${t.source} in ('location', 'health', 'contacts')`),
  permissionCheck: check("data_installation_source_state_permission_check",
    sql`${t.permission} in ('not_asked', 'granted', 'denied', 'restricted', 'unknowable')`),
}));

export const agentInvocationStatusValues = [
  "pending", "retry_wait", "leased", "waiting_for_machine", "waiting_for_model",
  "running", "waiting_for_user", "succeeded", "failed", "canceled", "expired", "needs_review",
] as const;

// Admission is staged separately from the existing detached agent runner.
export const agentInvocationTable = pgTable("agent_invocation", {
  id: text("id").primaryKey(), turnId: text("turn_id").notNull(),
  threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(),
  inputMessageId: uuid("input_message_id").notNull(),
  // `agent`: another thread's agent sent the input (`thread_start`, `thread_send`).
  origin: text("origin", { enum: ["human", "automation", "agent"] }).notNull(),
  // For `agent` origin: the thread and invocation that sent the input. A wait
  // with no invocation named resolves to the latest one a thread admitted here.
  sourceThreadId: uuid("source_thread_id"),
  sourceInvocationId: text("source_invocation_id"),
  idempotencyKey: text("idempotency_key").notNull(),
  model: text("model").notNull(), reasoningEffort: text("reasoning_effort").notNull(),
  status: text("status", { enum: agentInvocationStatusValues }).notNull().default("pending"),
  reservesThread: boolean("reserves_thread").notNull().default(false),
  attempt: integer("attempt").notNull().default(0), fence: integer("fence").notNull().default(0),
  workerId: text("worker_id"), leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  latestStartAt: timestamp("latest_start_at", { withTimezone: true }),
  workDurationMs: bigint("work_duration_ms", { mode: "number" }),
  workStartedAt: timestamp("work_started_at", { withTimezone: true }),
  outcomeCode: text("outcome_code"),
  cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
  canceledByUserId: text("canceled_by_user_id").references(() => authUserTable.id),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id),
  tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("agent_invocation_owner_key").on(t.id, t.createdByUserId),
  appDataContextKey: unique("agent_invocation_app_data_context_key").on(t.id, t.threadId, t.budId, t.createdByUserId),
  dedupeKey: unique("agent_invocation_dedupe_key").on(t.createdByUserId, t.idempotencyKey),
  inputKey: unique("agent_invocation_input_key").on(t.inputMessageId),
  turnKey: unique("agent_invocation_turn_key").on(t.turnId),
  activeThread: uniqueIndex("agent_invocation_active_thread_idx").on(t.threadId)
    .where(sql`${t.reservesThread}`),
  dueIdx: index("agent_invocation_due_idx").on(t.status, t.nextAttemptAt),
  ownerIdx: index("agent_invocation_owner_idx").on(t.createdByUserId, t.createdAt),
  threadFk: foreignKey({ name: "agent_invocation_thread_owner_fk", columns: [t.threadId, t.budId, t.createdByUserId], foreignColumns: [threadTable.threadId, threadTable.budId, threadTable.createdByUserId] }).onDelete("cascade"),
  inputFk: foreignKey({ name: "agent_invocation_input_owner_fk", columns: [t.inputMessageId, t.threadId, t.createdByUserId], foreignColumns: [messageTable.messageId, messageTable.threadId, messageTable.createdByUserId] }),
  statusCheck: check("agent_invocation_status_check", sql`${t.status} in ('pending','retry_wait','leased','waiting_for_machine','waiting_for_model','running','waiting_for_user','succeeded','failed','canceled','expired','needs_review')`),
  originCheck: check("agent_invocation_origin_check", sql`${t.origin} in ('human','automation','agent')`),
  sourceThreadIdx: index("agent_invocation_source_thread_idx").on(t.sourceThreadId, t.threadId, t.createdAt),
  leaseCheck: check("agent_invocation_lease_check", sql`(${t.status} in ('leased','running')) = (${t.workerId} is not null and ${t.leaseExpiresAt} is not null)`),
}));

// Retry reservations survive thread/message deletion. Nullable references are
// tombstones, never permission to reuse the owner's creation key.
export const threadCreationReceiptTable = pgTable("thread_creation_receipt", {
  id: text("id").primaryKey(),
  creationKey: text("creation_key").notNull(),
  fingerprint: text("fingerprint").notNull(),
  threadId: uuid("thread_id").references(() => threadTable.threadId, { onDelete: "set null" }),
  messageId: uuid("message_id").references(() => messageTable.messageId, { onDelete: "set null" }),
  invocationId: text("invocation_id").references(() => agentInvocationTable.id, { onDelete: "set null" }),
  // Set when the creation made a Bud (new or cloned), with or without a thread.
  budId: text("bud_id").$type<BudId>().references(() => budTable.budId, { onDelete: "set null" }),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id),
  tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  retryKey: unique("thread_creation_receipt_owner_key").on(t.createdByUserId, t.creationKey),
  fingerprintCheck: check("thread_creation_receipt_fingerprint_check", sql`${t.fingerprint} ~ '^[a-f0-9]{64}$'`),
  keyCheck: check("thread_creation_receipt_key_check", sql`length(${t.creationKey}) between 1 and 128`),
}));

// A delegated wait (`thread_wait`): a request that the outcomes of one or more
// invocations on other threads be delivered to the waiting thread as one
// message. It never parks a turn. Delivery is written in the transaction that
// makes the wait's condition true (`all` targets finished, or the `first`), so
// it happens once and survives restarts.
export const threadWaitTable = pgTable("thread_wait", {
  id: text("id").primaryKey(),
  waitingThreadId: uuid("waiting_thread_id").notNull(),
  // The turn that called `thread_wait`. Its deletion takes the wait with it.
  waitingInvocationId: text("waiting_invocation_id").notNull()
    .references(() => agentInvocationTable.id, { onDelete: "cascade" }),
  callId: text("call_id").notNull(),
  toolClientId: uuid("tool_client_id").notNull(),
  until: text("until", { enum: ["all", "first"] }).notNull().default("all"),
  // `pending` until delivered; `canceled` by Stop on the waiting thread or its deletion.
  status: text("status", { enum: ["pending", "delivered", "canceled"] }).notNull().default("pending"),
  // The invocation the delivered message started on the waiting thread.
  deliveredInvocationId: text("delivered_invocation_id"),
  deliveredMessageId: uuid("delivered_message_id"),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id),
  tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
}, t => ({
  callKey: unique("thread_wait_call_key").on(t.waitingInvocationId, t.callId),
  ownerKey: unique("thread_wait_owner_key").on(t.id, t.createdByUserId),
  waitingIdx: index("thread_wait_waiting_idx").on(t.createdByUserId, t.waitingThreadId, t.status),
  statusCheck: check("thread_wait_status_check", sql`${t.status} in ('pending','delivered','canceled')`),
  untilCheck: check("thread_wait_until_check", sql`${t.until} in ('all','first')`),
}));

// One invocation a delegated wait is for. No foreign key to the target: a
// deleted thread counts as finished, it does not remove the target.
export const threadWaitTargetTable = pgTable("thread_wait_target", {
  waitId: text("wait_id").notNull(),
  position: integer("position").notNull(),
  targetInvocationId: text("target_invocation_id").notNull(),
  targetThreadId: uuid("target_thread_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
}, t => ({
  pk: primaryKey({ columns: [t.waitId, t.position] }),
  targetKey: unique("thread_wait_target_key").on(t.waitId, t.targetInvocationId),
  invocationIdx: index("thread_wait_target_invocation_idx").on(t.targetInvocationId),
  threadIdx: index("thread_wait_target_thread_idx").on(t.targetThreadId),
  waitFk: foreignKey({ name: "thread_wait_target_wait_owner_fk", columns: [t.waitId, t.createdByUserId],
    foreignColumns: [threadWaitTable.id, threadWaitTable.createdByUserId] }).onDelete("cascade"),
}));

export const agentInvocationActionTable = pgTable("agent_invocation_action", {
  id: text("id").primaryKey(), invocationId: text("invocation_id").notNull(),
  callId: text("call_id").notNull(), fence: integer("fence").notNull(),
  kind: text("kind").notNull(), status: text("status").notNull().default("intent"),
  evidence: jsonb("evidence").$type<Record<string, unknown>>(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
}, t => ({
  callKey: unique("agent_invocation_action_call_key").on(t.invocationId, t.callId),
  invocationFk: foreignKey({ name: "agent_action_invocation_owner_fk", columns: [t.invocationId, t.createdByUserId], foreignColumns: [agentInvocationTable.id, agentInvocationTable.createdByUserId] }).onDelete("cascade"),
}));

// Mutable draft/control state; published definitions live in immutable revisions.
export const automationTable = pgTable("automation", {
  id: text("id").primaryKey(),
  version: integer("version").notNull().default(0),
  draft: jsonb("draft").$type<Record<string, unknown>>().notNull(),
  state: text("state").notNull().default("draft"),
  activeRevision: integer("active_revision"),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id),
  updatedByUserId: text("updated_by_user_id").notNull().references(() => authUserTable.id),
  tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("automation_owner_key").on(t.id, t.createdByUserId),
  ownerIdx: index("automation_owner_idx").on(t.createdByUserId, t.createdAt, t.id),
  stateCheck: check("automation_state_check", sql`${t.state} in ('draft','enabled','paused','deleted')`),
  versionCheck: check("automation_version_check", sql`${t.version} >= 0 and (${t.activeRevision} is null or ${t.activeRevision} > 0)`),
}));

export const automationRevisionTable = pgTable("automation_revision", {
  automationId: text("automation_id").notNull(), revision: integer("revision").notNull(),
  definition: jsonb("definition").$type<Record<string, unknown>>().notNull(),
  publicationBoundary: bigint("publication_boundary", { mode: "number" }).notNull(),
  grantVersion: integer("grant_version").notNull(),
  activatedByUserId: text("activated_by_user_id").notNull().references(() => authUserTable.id),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ columns: [t.automationId, t.revision] }),
  ownerKey: unique("automation_revision_owner_key").on(t.automationId, t.revision, t.createdByUserId),
  automationFk: foreignKey({ name: "automation_revision_owner_fk", columns: [t.automationId, t.createdByUserId], foreignColumns: [automationTable.id, automationTable.createdByUserId] }),
  revisionCheck: check("automation_revision_number_check", sql`${t.revision} > 0 and ${t.publicationBoundary} >= 0 and ${t.grantVersion} >= 0`),
}));

export const automationDeliveryTable = pgTable("automation_delivery", {
  id: text("id").primaryKey(), automationId: text("automation_id").notNull(), revision: integer("revision").notNull(),
  // Exactly one trigger reference: a published domain event or a schedule window.
  domainEventId: text("domain_event_id"), scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
  invocationId: text("invocation_id"),
  // A straggler (an event older than one already told to its conversation) becomes a quiet
  // timeline entry instead of a run: status `folded`, and this is that message (Phase 7.3).
  timelineMessageId: uuid("timeline_message_id"),
  status: text("status").notNull().default("pending"), outcomeCode: text("outcome_code"),
  latestStartAt: timestamp("latest_start_at", { withTimezone: true }).notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  eventKey: unique("automation_delivery_event_key").on(t.automationId, t.revision, t.domainEventId),
  // Across revisions: editing a schedule never runs the same window twice.
  scheduleKey: unique("automation_delivery_schedule_key").on(t.automationId, t.scheduledFor),
  triggerCheck: check("automation_delivery_trigger_check", sql`(${t.domainEventId} is null) <> (${t.scheduledFor} is null)`),
  // Several location deliveries for one conversation can share a run (Phase 7.3).
  invocationIdx: index("automation_delivery_invocation_idx").on(t.invocationId),
  ownerIdx: index("automation_delivery_owner_idx").on(t.createdByUserId, t.createdAt, t.id),
  dueIdx: index("automation_delivery_due_idx").on(t.status, t.nextAttemptAt),
  revisionFk: foreignKey({ name: "automation_delivery_revision_fk", columns: [t.automationId, t.revision, t.createdByUserId], foreignColumns: [automationRevisionTable.automationId, automationRevisionTable.revision, automationRevisionTable.createdByUserId] }),
  eventFk: foreignKey({ name: "automation_delivery_event_fk", columns: [t.domainEventId, t.createdByUserId], foreignColumns: [dataDomainEventTable.id, dataDomainEventTable.createdByUserId] }),
  invocationFk: foreignKey({ name: "automation_delivery_invocation_fk", columns: [t.invocationId, t.createdByUserId], foreignColumns: [agentInvocationTable.id, agentInvocationTable.createdByUserId] }),
  stateCheck: check("automation_delivery_state_check", sql`${t.status} in ('pending','admitted','suppressed','expired','canceled','failed','folded')`),
  foldedCheck: check("automation_delivery_folded_check", sql`(${t.status} = 'folded') = (${t.timelineMessageId} is not null)`),
  admissionCheck: check("automation_delivery_admission_check", sql`(${t.status} = 'admitted') = (${t.invocationId} is not null)`),
}));

export const automationBootstrapTable = pgTable("automation_bootstrap", {
  id: text("id").primaryKey(), automationId: text("automation_id").notNull(), revision: integer("revision").notNull(),
  idempotencyKey: text("idempotency_key").notNull(), request: jsonb("request").$type<Record<string, unknown>>().notNull(),
  publicationBoundary: bigint("publication_boundary", { mode: "number" }).notNull(),
  memberCount: integer("member_count").notNull(), groupSize: integer("group_size").notNull(),
  status: text("status").notNull().default("pending"),
  latestStartAt: timestamp("latest_start_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("automation_bootstrap_owner_key").on(t.id, t.createdByUserId),
  retryKey: unique("automation_bootstrap_retry_key").on(t.createdByUserId, t.idempotencyKey),
  ownerIdx: index("automation_bootstrap_owner_idx").on(t.createdByUserId, t.automationId, t.id),
  revisionFk: foreignKey({ name: "automation_bootstrap_revision_fk", columns: [t.automationId, t.revision, t.createdByUserId], foreignColumns: [automationRevisionTable.automationId, automationRevisionTable.revision, automationRevisionTable.createdByUserId] }),
  boundsCheck: check("automation_bootstrap_bounds_check", sql`${t.memberCount} between 0 and 1000 and ${t.groupSize} between 1 and 25 and ${t.publicationBoundary} >= 0`),
  stateCheck: check("automation_bootstrap_state_check", sql`${t.status} in ('pending','completed','canceled','failed')`),
}));

export const automationBootstrapMemberTable = pgTable("automation_bootstrap_member", {
  bootstrapId: text("bootstrap_id").notNull(), ordinal: integer("ordinal").notNull(),
  contactRevisionId: text("contact_revision_id").notNull(), groupIndex: integer("group_index").notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  pk: primaryKey({ columns: [t.bootstrapId, t.ordinal] }),
  revisionKey: unique("automation_bootstrap_member_revision_key").on(t.bootstrapId, t.contactRevisionId),
  groupIdx: index("automation_bootstrap_member_group_idx").on(t.bootstrapId, t.groupIndex, t.ordinal),
  bootstrapFk: foreignKey({ name: "automation_bootstrap_member_owner_fk", columns: [t.bootstrapId, t.createdByUserId], foreignColumns: [automationBootstrapTable.id, automationBootstrapTable.createdByUserId] }),
  revisionFk: foreignKey({ name: "automation_bootstrap_member_revision_fk", columns: [t.contactRevisionId, t.createdByUserId], foreignColumns: [contactRevisionTable.id, contactRevisionTable.createdByUserId] }),
  boundsCheck: check("automation_bootstrap_member_bounds_check", sql`${t.ordinal} between 0 and 999 and ${t.groupIndex} between 0 and 999`),
}));

export const automationBootstrapGroupTable = pgTable("automation_bootstrap_group", {
  bootstrapId: text("bootstrap_id").notNull(), groupIndex: integer("group_index").notNull(),
  invocationId: text("invocation_id"), status: text("status").notNull().default("pending"),
  outcomeCode: text("outcome_code"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ columns: [t.bootstrapId, t.groupIndex] }),
  invocationKey: unique("automation_bootstrap_group_invocation_key").on(t.invocationId),
  dueIdx: index("automation_bootstrap_group_due_idx").on(t.status, t.nextAttemptAt),
  ownerIdx: index("automation_bootstrap_group_owner_idx").on(t.createdByUserId, t.bootstrapId, t.groupIndex),
  bootstrapFk: foreignKey({ name: "automation_bootstrap_group_owner_fk", columns: [t.bootstrapId, t.createdByUserId], foreignColumns: [automationBootstrapTable.id, automationBootstrapTable.createdByUserId] }),
  invocationFk: foreignKey({ name: "automation_bootstrap_group_invocation_fk", columns: [t.invocationId, t.createdByUserId], foreignColumns: [agentInvocationTable.id, agentInvocationTable.createdByUserId] }),
  boundsCheck: check("automation_bootstrap_group_bounds_check", sql`${t.groupIndex} between 0 and 999`),
  stateCheck: check("automation_bootstrap_group_state_check", sql`${t.status} in ('pending','admitted','expired','canceled','failed')`),
  admissionCheck: check("automation_bootstrap_group_admission_check", sql`(${t.status} = 'admitted') = (${t.invocationId} is not null)`),
}));

// Immutable app permission proposal. Approval is a separate human decision;
// generic question answers and model output cannot create a query credential.
export const dataAccessRequestTable = pgTable("data_access_request", {
  id: text("id").primaryKey(), invocationId: text("invocation_id").notNull(),
  threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(), callId: text("call_id").notNull(),
  // Approved installation destination. Only scripts omit the site. `bud_id` is the asking thread's Bud.
  machineId: text("machine_id").$type<MachineId>().notNull(),
  proxiedSiteId: text("proxied_site_id"),
  definition: jsonb("definition").$type<Record<string, unknown>>().notNull(),
  definitionHash: text("definition_hash").notNull(),
  status: text("status", { enum: ["pending", "approved", "declined", "canceled", "expired"] }).notNull().default("pending"),
  version: integer("version").notNull().default(0),
  decisionRequest: jsonb("decision_request").$type<Record<string, unknown>>(),
  decisionIdempotencyKey: text("decision_idempotency_key"),
  decidedByUserId: text("decided_by_user_id").references(() => authUserTable.id),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("data_access_request_owner_key").on(t.id, t.createdByUserId),
  callKey: unique("data_access_request_call_key").on(t.invocationId, t.callId),
  decisionKey: unique("data_access_request_decision_key").on(t.createdByUserId, t.decisionIdempotencyKey),
  ownerIdx: index("data_access_request_owner_idx").on(t.createdByUserId, t.status, t.id),
  expiryIdx: index("data_access_request_expiry_idx").on(t.status, t.expiresAt),
  invocationFk: foreignKey({ name: "data_access_request_invocation_fk", columns: [t.invocationId, t.threadId, t.budId, t.createdByUserId], foreignColumns: [agentInvocationTable.id, agentInvocationTable.threadId, agentInvocationTable.budId, agentInvocationTable.createdByUserId] }),
  actionFk: foreignKey({ name: "data_access_request_action_fk", columns: [t.invocationId, t.callId], foreignColumns: [agentInvocationActionTable.invocationId, agentInvocationActionTable.callId] }),
  siteFk: foreignKey({ name: "data_access_request_site_fk", columns: [t.proxiedSiteId, t.machineId, t.createdByUserId], foreignColumns: [proxiedSiteTable.proxiedSiteId, proxiedSiteTable.machineId, proxiedSiteTable.createdByUserId] }),
  destination: check("data_access_destination", sql`case when ${t.proxiedSiteId} is null then
    coalesce(${t.definition}->'destination'->>'installation','') <> '' and not (${t.definition}->'destination' ? 'proxied_site_id')
    else coalesce(${t.definition}->'destination'->>'proxied_site_id','') = ${t.proxiedSiteId} end`),
  stateCheck: check("data_access_request_state_check", sql`${t.status} in ('pending','approved','declined','canceled','expired') and ${t.version} >= 0`),
  decisionCheck: check("data_access_request_decision_check", sql`(${t.status} in ('approved','declined')) = (${t.decisionRequest} is not null and ${t.decisionIdempotencyKey} is not null and ${t.decidedByUserId} is not null and ${t.decidedAt} is not null)`),
  actorCheck: check("data_access_request_actor_check", sql`${t.decidedByUserId} is null or ${t.decidedByUserId} = ${t.createdByUserId}`),
}));

// The agent asked the user for a data source it can't use (bud-mobile
// `plan/data-sources-ux`, Phase 2b), bound to the durable tool action that waits on it. The
// agent supplies only the source, a purpose and (location) the level; what the answer means is
// read from the service's own state when the user responds and stored here.
export const dataSourceRequestTable = pgTable("data_source_request", {
  id: text("id").primaryKey(), invocationId: text("invocation_id").notNull(),
  threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(), turnId: text("turn_id").notNull(),
  callId: text("call_id").notNull(),
  source: text("source").notNull(), purpose: text("purpose").notNull(),
  // `always` when the task needs background location; otherwise null.
  level: text("level"),
  status: text("status", { enum: ["pending", "granted", "declined", "unavailable", "superseded", "canceled"] }).notNull().default("pending"),
  // What the service found when it settled the answer: the tool result's content.
  settled: jsonb("settled").$type<Record<string, unknown>>(),
  readingEventId: text("reading_event_id"),
  machineId: text("machine_id").$type<MachineId>(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  answeredByUserId: text("answered_by_user_id").references(() => authUserTable.id),
  // Which client answered: `ios` or `web`.
  answeredFrom: text("answered_from"),
  answeredAt: timestamp("answered_at", { withTimezone: true }),
  // When a client first showed the card. A request that was seen sends no push.
  seenAt: timestamp("seen_at", { withTimezone: true }),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  callKey: unique("data_source_request_call_key").on(t.invocationId, t.callId),
  ownerIdx: index("data_source_request_owner_idx").on(t.createdByUserId, t.source, t.createdAt),
  threadIdx: index("data_source_request_thread_idx").on(t.threadId, t.status),
  invocationFk: foreignKey({ name: "data_source_request_invocation_fk", columns: [t.invocationId, t.threadId, t.budId, t.createdByUserId], foreignColumns: [agentInvocationTable.id, agentInvocationTable.threadId, agentInvocationTable.budId, agentInvocationTable.createdByUserId] }),
  actionFk: foreignKey({ name: "data_source_request_action_fk", columns: [t.invocationId, t.callId], foreignColumns: [agentInvocationActionTable.invocationId, agentInvocationActionTable.callId] }),
  sourceCheck: check("data_source_request_source_check", sql`${t.source} in ('location', 'health', 'contacts')`),
  stateCheck: check("data_source_request_state_check", sql`${t.status} in ('pending','granted','declined','unavailable','superseded','canceled') and (${t.level} is null or ${t.level} = 'always')`),
  answerCheck: check("data_source_request_answer_check", sql`(${t.status} in ('granted','declined','unavailable')) = (${t.settled} is not null and ${t.answeredAt} is not null)`),
}));

// Frozen automation review, bound to the originating durable tool action.
// Only an explicit owner decision may publish the captured draft revision.
export const automationProposalTable = pgTable("automation_proposal", {
  id: text("id").primaryKey(), automationId: text("automation_id").notNull(),
  invocationId: text("invocation_id").notNull(), threadId: uuid("thread_id").notNull(),
  budId: text("bud_id").$type<BudId>().notNull(), callId: text("call_id").notNull(),
  definition: jsonb("definition").$type<Record<string, unknown>>().notNull(),
  draftVersion: integer("draft_version").notNull(), grantVersion: integer("grant_version").notNull(),
  version: integer("version").notNull().default(0),
  status: text("status", { enum: ["pending", "approved", "declined", "canceled", "expired", "stale"] }).notNull().default("pending"),
  activatedRevision: integer("activated_revision"),
  decisionRequest: jsonb("decision_request").$type<Record<string, unknown>>(),
  decisionIdempotencyKey: text("decision_idempotency_key"),
  decidedByUserId: text("decided_by_user_id").references(() => authUserTable.id),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id),
  tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("automation_proposal_owner_key").on(t.id, t.createdByUserId),
  callKey: unique("automation_proposal_call_key").on(t.invocationId, t.callId),
  decisionKey: unique("automation_proposal_decision_key").on(t.createdByUserId, t.decisionIdempotencyKey),
  ownerIdx: index("automation_proposal_owner_idx").on(t.createdByUserId, t.status, t.id),
  expiryIdx: index("automation_proposal_expiry_idx").on(t.status, t.expiresAt),
  automationFk: foreignKey({ name: "automation_proposal_automation_fk", columns: [t.automationId, t.createdByUserId], foreignColumns: [automationTable.id, automationTable.createdByUserId] }),
  invocationFk: foreignKey({ name: "automation_proposal_invocation_fk", columns: [t.invocationId, t.threadId, t.budId, t.createdByUserId], foreignColumns: [agentInvocationTable.id, agentInvocationTable.threadId, agentInvocationTable.budId, agentInvocationTable.createdByUserId] }),
  actionFk: foreignKey({ name: "automation_proposal_action_fk", columns: [t.invocationId, t.callId], foreignColumns: [agentInvocationActionTable.invocationId, agentInvocationActionTable.callId] }),
  revisionFk: foreignKey({ name: "automation_proposal_revision_fk", columns: [t.automationId, t.activatedRevision, t.createdByUserId], foreignColumns: [automationRevisionTable.automationId, automationRevisionTable.revision, automationRevisionTable.createdByUserId] }),
  stateCheck: check("automation_proposal_state_check", sql`${t.status} in ('pending','approved','declined','canceled','expired','stale')`),
  versionCheck: check("automation_proposal_version_check", sql`${t.version} >= 0 and ${t.draftVersion} >= 0 and ${t.grantVersion} >= 0`),
  revisionCheck: check("automation_proposal_revision_check", sql`(${t.status} = 'approved') = (${t.activatedRevision} is not null) and (${t.activatedRevision} is null or ${t.activatedRevision} > 0)`),
  decisionCheck: check("automation_proposal_decision_check", sql`(${t.decisionRequest} is null and ${t.decisionIdempotencyKey} is null and ${t.decidedByUserId} is null and ${t.decidedAt} is null and ${t.status} not in ('approved','declined')) or (${t.decisionRequest} is not null and ${t.decisionIdempotencyKey} is not null and ${t.decidedByUserId} is not null and ${t.decidedAt} is not null and ${t.status} in ('approved','declined','canceled'))`),
  actorCheck: check("automation_proposal_actor_check", sql`${t.decidedByUserId} is null or ${t.decidedByUserId} = ${t.createdByUserId}`),
  expiryCheck: check("automation_proposal_expiry_check", sql`${t.expiresAt} > ${t.createdAt}`),
}));

// Separate storage prevents older activation-only code from approving bootstrap work.
export const automationBootstrapProposalTable = pgTable("automation_bootstrap_proposal", {
  id: text("id").primaryKey(), automationId: text("automation_id").notNull(),
  revision: integer("revision").notNull(),
  invocationId: text("invocation_id").notNull(), threadId: uuid("thread_id").notNull(),
  budId: text("bud_id").$type<BudId>().notNull(), callId: text("call_id").notNull(),
  frozen: jsonb("frozen").$type<Record<string, unknown>>().notNull(),
  fingerprint: text("fingerprint").notNull(), memberCount: integer("member_count").notNull(),
  version: integer("version").notNull().default(0),
  status: text("status", { enum: ["pending", "approved", "declined", "canceled", "expired", "stale"] }).notNull().default("pending"),
  bootstrapId: text("bootstrap_id"),
  decisionRequest: jsonb("decision_request").$type<Record<string, unknown>>(),
  decisionIdempotencyKey: text("decision_idempotency_key"),
  decidedByUserId: text("decided_by_user_id").references(() => authUserTable.id),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("bootstrap_proposal_owner_key").on(t.id, t.createdByUserId),
  callKey: unique("bootstrap_proposal_call_key").on(t.invocationId, t.callId),
  decisionKey: unique("bootstrap_proposal_decision_key").on(t.createdByUserId, t.decisionIdempotencyKey),
  ownerIdx: index("bootstrap_proposal_owner_idx").on(t.createdByUserId, t.status, t.id),
  expiryIdx: index("bootstrap_proposal_expiry_idx").on(t.status, t.expiresAt),
  revisionFk: foreignKey({ name: "bootstrap_proposal_revision_fk", columns: [t.automationId, t.revision, t.createdByUserId], foreignColumns: [automationRevisionTable.automationId, automationRevisionTable.revision, automationRevisionTable.createdByUserId] }),
  invocationFk: foreignKey({ name: "bootstrap_proposal_invocation_fk", columns: [t.invocationId, t.threadId, t.budId, t.createdByUserId], foreignColumns: [agentInvocationTable.id, agentInvocationTable.threadId, agentInvocationTable.budId, agentInvocationTable.createdByUserId] }),
  actionFk: foreignKey({ name: "bootstrap_proposal_action_fk", columns: [t.invocationId, t.callId], foreignColumns: [agentInvocationActionTable.invocationId, agentInvocationActionTable.callId] }),
  bootstrapFk: foreignKey({ name: "bootstrap_proposal_receipt_fk", columns: [t.bootstrapId, t.createdByUserId], foreignColumns: [automationBootstrapTable.id, automationBootstrapTable.createdByUserId] }),
  stateCheck: check("bootstrap_proposal_state_check", sql`${t.status} in ('pending','approved','declined','canceled','expired','stale') and ${t.version} >= 0 and ${t.revision} > 0`),
  memberCheck: check("bootstrap_proposal_member_check", sql`${t.memberCount} between 1 and 1000 and ${t.fingerprint} ~ '^[a-f0-9]{64}$'`),
  receiptCheck: check("bootstrap_proposal_receipt_check", sql`(${t.status} = 'approved') = (${t.bootstrapId} is not null)`),
  decisionCheck: check("bootstrap_proposal_decision_check", sql`(${t.decisionRequest} is null and ${t.decisionIdempotencyKey} is null and ${t.decidedByUserId} is null and ${t.decidedAt} is null and ${t.status} not in ('approved','declined')) or (${t.decisionRequest} is not null and ${t.decisionIdempotencyKey} is not null and ${t.decidedByUserId} is not null and ${t.decidedAt} is not null and ${t.status} in ('approved','declined','canceled'))`),
  actorCheck: check("bootstrap_proposal_actor_check", sql`${t.decidedByUserId} is null or ${t.decidedByUserId} = ${t.createdByUserId}`),
  expiryCheck: check("bootstrap_proposal_expiry_check", sql`${t.expiresAt} > ${t.createdAt}`),
}));

export const automationBootstrapProposalMemberTable = pgTable("automation_bootstrap_proposal_member", {
  proposalId: text("proposal_id").notNull(), ordinal: integer("ordinal").notNull(),
  contactRevisionId: text("contact_revision_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
}, t => ({
  pk: primaryKey({ columns: [t.proposalId, t.ordinal] }),
  revisionKey: unique("bootstrap_proposal_member_revision_key").on(t.proposalId, t.contactRevisionId),
  proposalFk: foreignKey({ name: "bootstrap_proposal_member_proposal_fk", columns: [t.proposalId, t.createdByUserId], foreignColumns: [automationBootstrapProposalTable.id, automationBootstrapProposalTable.createdByUserId] }),
  revisionFk: foreignKey({ name: "bootstrap_proposal_member_contact_fk", columns: [t.contactRevisionId, t.createdByUserId], foreignColumns: [contactRevisionTable.id, contactRevisionTable.createdByUserId] }),
  ordinalCheck: check("bootstrap_proposal_member_ordinal_check", sql`${t.ordinal} between 0 and 999`),
}));

// One app grant/credential per approved request. No plaintext secret column.
export const dataAppKeyTable = pgTable("data_app_key", {
  id: text("id").primaryKey(), requestId: text("request_id").notNull(),
  verificationHash: text("verification_hash").notNull(),
  status: text("status", { enum: ["handoff_pending", "installed", "revoked", "setup_failed"] }).notNull().default("handoff_pending"),
  version: integer("version").notNull().default(0),
  encryptedEnvelope: jsonb("encrypted_envelope").$type<Record<string, unknown>>(),
  ciphertextDigest: text("ciphertext_digest").notNull(),
  setupExpiresAt: timestamp("setup_expires_at", { withTimezone: true }).notNull(),
  installedAt: timestamp("installed_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedByUserId: text("revoked_by_user_id").references(() => authUserTable.id),
  revokeRequest: jsonb("revoke_request").$type<Record<string, unknown>>(),
  outcomeCode: text("outcome_code"),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  requestKey: unique("data_app_key_request_key").on(t.requestId),
  ownerIdx: index("data_app_key_owner_idx").on(t.createdByUserId, t.status, t.id),
  expiryIdx: index("data_app_key_expiry_idx").on(t.status, t.setupExpiresAt),
  requestFk: foreignKey({ name: "data_app_key_request_owner_fk", columns: [t.requestId, t.createdByUserId], foreignColumns: [dataAccessRequestTable.id, dataAccessRequestTable.createdByUserId] }),
  stateCheck: check("data_app_key_state_check", sql`${t.status} in ('handoff_pending','installed','revoked','setup_failed') and ${t.version} >= 0`),
  envelopeCheck: check("data_app_key_envelope_check", sql`(${t.status} = 'handoff_pending') = (${t.encryptedEnvelope} is not null)`),
  installedCheck: check("data_app_key_installed_check", sql`${t.status} <> 'installed' or ${t.installedAt} is not null`),
  revokedCheck: check("data_app_key_revoked_check", sql`(${t.status} in ('revoked','setup_failed')) = (${t.revokedAt} is not null)`),
  actorCheck: check("data_app_key_actor_check", sql`${t.revokedByUserId} is null or ${t.revokedByUserId} = ${t.createdByUserId}`),
}));

// Request receipts outlive expiring content so TTL cannot reset a turn's budget.
export const webRetrievalRequestTable = pgTable("web_retrieval_request", {
  id: text("id").primaryKey(), threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(),
  turnId: text("turn_id").notNull(), callId: text("call_id").notNull(),
  fingerprint: text("fingerprint").notNull(), backend: text("backend").notNull(),
  status: text("status").notNull().default("started"),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  callKey: unique("web_retrieval_request_call_key").on(t.threadId, t.turnId, t.callId),
  budgetIdx: index("web_retrieval_request_budget_idx").on(t.createdByUserId, t.threadId, t.turnId),
  threadFk: foreignKey({ name: "web_retrieval_request_thread_fk", columns: [t.threadId, t.budId, t.createdByUserId], foreignColumns: [threadTable.threadId, threadTable.budId, threadTable.createdByUserId] }).onDelete("cascade"),
  stateCheck: check("web_retrieval_request_state_check", sql`${t.status} in ('started','completed','failed')`),
}));

export const webRetrievalArtifactTable = pgTable("web_retrieval_artifact", {
  id: text("id").primaryKey(), threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(),
  requestId: text("request_id").notNull().references(() => webRetrievalRequestTable.id, { onDelete: "cascade" }),
  operation: text("operation").notNull(), backend: text("backend").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(), byteLength: integer("byte_length").notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, t => ({
  requestKey: unique("web_retrieval_artifact_request_key").on(t.requestId),
  ownerIdx: index("web_retrieval_artifact_owner_idx").on(t.createdByUserId, t.threadId),
  expiryIdx: index("web_retrieval_artifact_expiry_idx").on(t.expiresAt),
  threadFk: foreignKey({ name: "web_retrieval_artifact_thread_fk", columns: [t.threadId, t.budId, t.createdByUserId], foreignColumns: [threadTable.threadId, threadTable.budId, threadTable.createdByUserId] }).onDelete("cascade"),
  sizeCheck: check("web_retrieval_artifact_size_check", sql`${t.byteLength} between 0 and 524288`),
}));

// One managed profile and authority per currently owning Bud. The resource is
// independent of thread workspaces; control intent survives service/daemon loss.
export const browserResourceTable = pgTable("browser_resource", {
  id: text("id").primaryKey(),
  machineId: text("machine_id").$type<MachineId>().notNull().references(() => machineTable.machineId),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  profileGeneration: integer("profile_generation").notNull().default(1),
  controlState: text("control_state").notNull().default("agent"),
  privateContent: boolean("private_content").notNull().default(false),
  controlEpoch: integer("control_epoch").notNull().default(1),
  controlSessionId: text("control_session_id"),
  overrideId: text("override_id"),
  overrideViewerId: text("override_viewer_id"),
  overrideCarrierId: text("override_carrier_id"),
  overrideExpiresAt: timestamp("override_expires_at", {withTimezone:true}),
  endedOverrideId: text("ended_override_id"),
  overrideEndReason: text("override_end_reason"),
  revision: integer("revision").notNull().default(0),
  controlRequestId: text("control_request_id"),
  controlOperation: text("control_operation"),
  desiredState: text("desired_state").notNull().default("open"),
  lifecycleRequestId: text("lifecycle_request_id"),
  requestedByUserId: text("requested_by_user_id"),
  retiredAt: timestamp("retired_at", {withTimezone:true}),
  createdAt: timestamp("created_at", {withTimezone:true}).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", {withTimezone:true}).notNull().defaultNow(),
}, t => ({
  ownerKey: unique("browser_resource_owner_key").on(t.id,t.machineId,t.createdByUserId),
  activeMachine: uniqueIndex("browser_resource_active_machine_idx").on(t.machineId).where(sql`${t.retiredAt} is null`),
  ownerIdx: index("browser_resource_owner_idx").on(t.createdByUserId,t.machineId),
  pendingIdx: index("browser_resource_pending_idx").on(t.desiredState,t.updatedAt),
  overrideExpiryIdx: index("browser_resource_override_expiry_idx").on(t.overrideExpiresAt).where(sql`${t.overrideId} is not null`),
  overrideCheck: check("browser_resource_override_check", sql`(${t.overrideId} is null and ${t.overrideViewerId} is null and ${t.overrideCarrierId} is null and ${t.overrideExpiresAt} is null) or (${t.overrideId} is not null and ${t.overrideViewerId} is not null and ${t.overrideCarrierId} is not null and ${t.overrideExpiresAt} is not null and ${t.controlSessionId} is not null)`),
  controlCheck: check("browser_resource_control_check",sql`${t.controlState} in ('agent','paused','human_private','resume_pending') and (${t.controlState} <> 'agent' or not ${t.privateContent}) and (${t.controlState} <> 'human_private' or (${t.privateContent} and ${t.controlSessionId} is not null))`),
  operationCheck: check("browser_resource_operation_check",sql`${t.controlOperation} is null or ${t.controlOperation} in ('pause','acquire','end')`),
  stateCheck: check("browser_resource_state_check",sql`${t.desiredState} in ('open','stop_pending','stopped','reset_pending') and (${t.desiredState} not in ('stop_pending','reset_pending') or ${t.lifecycleRequestId} is not null)`),
  countersCheck: check("browser_resource_counters_check",sql`${t.controlEpoch} > 0 and ${t.revision} >= 0 and ${t.profileGeneration} > 0`),
  actorCheck: check("browser_resource_actor_check",sql`${t.requestedByUserId} is null or ${t.requestedByUserId} = ${t.createdByUserId}`),
}));

// Browser lifecycle is independent of terminals and app-preview proxies. Keep
// cleanup intent until the daemon confirms close (including offline deletion).
export const browserSessionTable = pgTable("browser_session", {
  id: text("id").primaryKey(), threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(),
  // The machine whose browser this workspace lives in. `bud_id` is the thread's Bud.
  machineId: text("machine_id").$type<MachineId>().notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  browserId: text("browser_id"),
  generation: text("generation").notNull(), bootId: text("boot_id").notNull(),
  state: text("state").notNull().default("opening"),
  desiredState: text("desired_state").notNull().default("open"),
  controlEpoch: integer("control_epoch").notNull().default(1),
  sequence: integer("sequence").notNull().default(0),
  invocationId: text("invocation_id"), invocationFence: integer("invocation_fence"),
  pendingUntil: timestamp("pending_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
}, t => ({
  browserFk: foreignKey({name:"browser_session_resource_owner_fk", columns:[t.browserId,t.machineId,t.createdByUserId], foreignColumns:[browserResourceTable.id,browserResourceTable.machineId,browserResourceTable.createdByUserId]}),
  linkedCheck: check("browser_session_linked_check", sql`${t.closedAt} is not null or ${t.browserId} is not null`),
  resourceIdx: index("browser_session_resource_idx").on(t.browserId,t.closedAt),
  ownerKey: unique("browser_session_context_key").on(t.id, t.threadId, t.budId, t.createdByUserId),
  activeThread: uniqueIndex("browser_session_active_thread_idx").on(t.threadId).where(sql`${t.closedAt} is null`),
  ownerIdx: index("browser_session_owner_idx").on(t.createdByUserId, t.budId),
  cleanupIdx: index("browser_session_cleanup_idx").on(t.machineId, t.desiredState, t.closedAt),
  threadFk: foreignKey({ name: "browser_session_thread_owner_fk", columns: [t.threadId, t.budId, t.createdByUserId],
    foreignColumns: [threadTable.threadId, threadTable.budId, threadTable.createdByUserId] }),
  stateCheck: check("browser_session_state_check", sql`${t.state} in ('opening','ready','interrupted','closed') and ${t.desiredState} in ('open','closed')`),
  countersCheck: check("browser_session_counters_check", sql`${t.controlEpoch} > 0 and ${t.sequence} >= 0`),
}));

// No input, frames or credentials are stored in durable handoff records.
export const browserHandoffTable = pgTable("browser_handoff", {
  id: text("id").primaryKey(), sessionId: text("session_id").notNull(),
  threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(),
  invocationId: text("invocation_id"), callId: text("call_id"), clientId: uuid("client_id"),
  reason: text("reason").notNull(), kind: text("kind").notNull(),
  status: text("status").notNull().default("pending"),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  returnedByUserId: text("returned_by_user_id"),
  overrideId: text("override_id"),
  resolutionReason: text("resolution_reason"),
  createdAt: timestamp("created_at", {withTimezone:true}).notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at", {withTimezone:true}),
}, t => ({
  pendingInvocation: uniqueIndex("browser_handoff_pending_invocation_idx").on(t.invocationId).where(sql`${t.status} = 'pending'`),
  sessionStatus: index("browser_handoff_session_status_idx").on(t.sessionId,t.status),
  callKey: unique("browser_handoff_call_key").on(t.invocationId,t.callId),
  ownerIdx: index("browser_handoff_owner_idx").on(t.createdByUserId,t.threadId,t.status),
  sessionFk: foreignKey({name:"browser_handoff_session_owner_fk", columns:[t.sessionId,t.threadId,t.budId,t.createdByUserId],
    foreignColumns:[browserSessionTable.id,browserSessionTable.threadId,browserSessionTable.budId,browserSessionTable.createdByUserId]}).onDelete("cascade"),
  invocationFk: foreignKey({name:"browser_handoff_invocation_owner_fk",columns:[t.invocationId,t.threadId,t.budId,t.createdByUserId],
    foreignColumns:[agentInvocationTable.id,agentInvocationTable.threadId,agentInvocationTable.budId,agentInvocationTable.createdByUserId]}),
  statusCheck: check("browser_handoff_status_check",sql`${t.status} in ('pending','returned','canceled') and ${t.kind} in ('agent','user','return_control')`),
  actorCheck: check("browser_handoff_actor_check",sql`${t.returnedByUserId} is null or ${t.returnedByUserId} = ${t.createdByUserId}`),
}));

// Native WKWebView credentials are scoped to one workspace and visit, not a web login.
export const browserViewerVisitTable = pgTable("browser_viewer_visit", {
  id: text("id").primaryKey(), sessionId: text("session_id").notNull(),
  threadId: uuid("thread_id").notNull(), budId: text("bud_id").$type<BudId>().notNull(),
  viewerId: uuid("viewer_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull(), tenantId: text("tenant_id"),
  grantHash: text("grant_hash").notNull(), tokenHash: text("token_hash"),
  grantExpiresAt: timestamp("grant_expires_at", {withTimezone:true}).notNull(),
  expiresAt: timestamp("expires_at", {withTimezone:true}).notNull(),
  absoluteExpiresAt: timestamp("absolute_expires_at", {withTimezone:true}).notNull(),
  consumedAt: timestamp("consumed_at", {withTimezone:true}),
  createdAt: timestamp("created_at", {withTimezone:true}).notNull().defaultNow(),
}, t => ({
  grantKey: uniqueIndex("browser_viewer_visit_grant_idx").on(t.grantHash),
  tokenKey: uniqueIndex("browser_viewer_visit_token_idx").on(t.tokenHash),
  ownerIdx: index("browser_viewer_visit_owner_idx").on(t.createdByUserId,t.expiresAt),
  sessionFk: foreignKey({name:"browser_viewer_visit_session_fk",columns:[t.sessionId,t.threadId,t.budId,t.createdByUserId],
    foreignColumns:[browserSessionTable.id,browserSessionTable.threadId,browserSessionTable.budId,browserSessionTable.createdByUserId]}).onDelete("cascade"),
}));

// Device diagnostics (bud-mobile `design/diagnostics-upload.md`): the phone's diagnostics journal,
// uploaded when sharing is on. Content-free by construction (typed fields, validated again on
// ingest). Not personal data for agents or app keys; read with SQL or `pnpm db:diagnostics`.
// Kept indefinitely for now (TODO.md: set a limit before public launch).
export const deviceDiagnosticLaunchTable = pgTable("device_diagnostic_launch", {
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id, { onDelete: "cascade" }),
  installationId: text("installation_id").notNull(),
  id: text("id").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  reason: text("reason").notNull(),
  appVersion: text("app_version"), build: text("build"), os: text("os"), device: text("device"),
  bundleId: text("bundle_id"), environment: text("environment"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  pk: primaryKey({ name: "device_diagnostic_launch_pk", columns: [t.createdByUserId, t.installationId, t.id] }),
  ownerAt: index("device_diagnostic_launch_owner_at_idx").on(t.createdByUserId, t.at),
}));

export const deviceDiagnosticEntryTable = pgTable("device_diagnostic_entry", {
  id: text("id").primaryKey(),
  createdByUserId: text("created_by_user_id").notNull().references(() => authUserTable.id, { onDelete: "cascade" }),
  installationId: text("installation_id").notNull(),
  // The phone journal's ID and sequence: a sequence is never reused within a journal (a reinstall
  // starts a new journal), so (owner, installation, journal, seq) makes retries idempotent.
  journalId: text("journal_id").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  launchId: text("launch_id").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull(),
  uptime: doublePrecision("uptime"),
  appState: text("app_state").notNull(),
  area: text("area").notNull(),
  // 0 debug, 1 info, 2 notice, 3 error, 4 fault.
  level: smallint("level").notNull(),
  event: text("event").notNull(),
  fields: jsonb("fields").$type<Record<string, string | number | boolean>>().notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  seqKey: unique("device_diagnostic_entry_seq_key").on(t.createdByUserId, t.installationId, t.journalId, t.seq),
  ownerAt: index("device_diagnostic_entry_owner_at_idx").on(t.createdByUserId, t.at),
  ownerAreaAt: index("device_diagnostic_entry_owner_area_at_idx").on(t.createdByUserId, t.area, t.at),
  fieldsIdx: index("device_diagnostic_entry_fields_idx").using("gin", t.fields.op("jsonb_path_ops")),
  levelCheck: check("device_diagnostic_entry_level_check", sql`${t.level} between 0 and 4`),
}));

// A generation survives idle periods and changes even when a gateway misses
// an entire turn. Migration 0091 rotates it in the invocation transaction.
export const terminalCliEpochTable = pgTable("terminal_cli_epoch", {
  threadId: uuid("thread_id").primaryKey(),
  generation: uuid("generation").defaultRandom().notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
}, t => ({
  threadFk: foreignKey({ name: "cli_epoch_thread_fk", columns: [t.threadId],
    foreignColumns: [threadTable.threadId] }).onDelete("cascade"),
}));

export const terminalCliBindingTable = pgTable("terminal_cli_binding", {
  sessionId: text("session_id").primaryKey(),
  bindingId: text("binding_id").notNull(),
  shellGeneration: text("shell_generation").notNull(),
  transportId: text("transport_id").notNull(),
  threadId: uuid("thread_id").notNull(),
  budId: text("bud_id").$type<BudId>().notNull(),
  machineId: text("machine_id").$type<MachineId>().notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
}, t => ({
  terminalFk: foreignKey({ name: "cli_binding_terminal_fk", columns: [t.sessionId],
    foreignColumns: [terminalSessionTable.sessionId] }).onDelete("cascade"),
  transportFk: foreignKey({ name: "cli_binding_transport_fk", columns: [t.transportId],
    foreignColumns: [transportSessionTable.transportSessionId] }).onDelete("cascade"),
  grantFk: foreignKey({ name: "cli_binding_grant_fk", columns: [t.budId, t.machineId],
    foreignColumns: [budMachineTable.budId, budMachineTable.machineId] }).onDelete("cascade"),
  threadFk: foreignKey({ name: "cli_binding_thread_fk", columns: [t.threadId,t.budId,t.createdByUserId],
    foreignColumns: [threadTable.threadId,threadTable.budId,threadTable.createdByUserId] }).onDelete("cascade"),
  connection: index("cli_binding_transport_idx").on(t.transportId),
  thread: index("cli_binding_thread_idx").on(t.threadId),
}));

// Receipts outlive the attachment. Only safe references are retained.
// An invocation can own many independent actions inside a single terminal send.
export const terminalCliActionTable = pgTable("terminal_cli_action", {
  machineId: text("machine_id").$type<MachineId>().notNull(),
  requestId: text("request_id").notNull(),
  sessionId: text("session_id").notNull(),
  bindingId: text("binding_id").notNull(),
  shellGeneration: text("shell_generation").notNull(),
  transportId: text("transport_id").notNull(),
  threadId: uuid("thread_id").notNull(),
  budId: text("bud_id").$type<BudId>().notNull(),
  generation: uuid("generation").notNull(),
  invocationId: text("invocation_id"),
  workerId: text("worker_id"),
  fence: integer("fence"),
  operation: text("operation", { enum: ["context", "receipt", "web_view.list", "web_view.open", "web_view.close", "web_view.disable", "browser.exec", "browser.handoff", "app.request", "source.request", "contacts.search", "contacts.get", "contacts.history", "location.timeline", "location.recent", "location.visits", "location.context", "places.list", "places.nearby", "places.details", "places.save", "health.workouts", "health.sleep", "web.search", "web.read", "google.accounts", "google.calendars", "google.events", "google.event", "google.threads", "google.thread", "google.message", "google.drafts", "google.draft", "google.labels", "google.file", "google.create-draft", "google.star", "google.resume", "automation.list", "automation.get", "automation.history", "automation.create-draft", "automation.update-draft", "automation.pause", "automation.request-activation", "automation.request-existing-contacts", "thread.list-buds", "thread.start", "thread.send", "thread.wait", "thread.stop", "content.read", "content.publish"] }).notNull(),
  readRows: integer("read_rows"),
  readBytes: integer("read_bytes"),
  // Exact arguments and target snapshot live only while a web view request is queued.
  webViewInput: jsonb("web_view_input").$type<Record<string, unknown>>(),
  permissionInput: jsonb("permission_input").$type<Record<string, unknown>>(),
  // Bound by the gateway, erased on settlement. Never supplied by the shell.
  handoffInput: jsonb("handoff_input").$type<{ reason: string; boot: string; session: string; generation: string;
    control: number; browser: string; epoch: number }>(),
  // Consumed in the same transaction that persists the terminal tool result.
  browserImages: jsonb("browser_images").$type<string[]>(),
  targetRequestId: text("target_request_id"),
  fingerprint: text("fingerprint").notNull(),
  state: text("state", { enum: ["queued","ready","completed","denied","canceled","expired","pending","unknown"] }).notNull(),
  outcomeRef: text("outcome_ref"),
  deadline: timestamp("deadline", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
  createdByUserId: text("created_by_user_id").notNull(),
  tenantId: text("tenant_id"),
}, t => ({
  pk: primaryKey({ name: "cli_action_pk", columns: [t.machineId,t.requestId] }),
  jobs: index("cli_worker_queue_idx").on(t.workerId, t.createdAt).where(sql`${t.state} = 'queued'`),
  expiry: index("cli_expiry_idx").on(t.deadline).where(sql`${t.state} = 'queued'`),
  invocation: index("cli_invocation_idx").on(t.invocationId, t.createdAt),
  terminal: index("cli_terminal_idx").on(t.sessionId, t.createdAt),
  machine: index("cli_machine_idx").on(t.machineId, t.createdAt),
  lease: check("cli_action_lease", sql`num_nonnulls(${t.invocationId},${t.fence},${t.workerId}) in (0,3)`),
  stateCheck: check("cli_action_state", sql`${t.state} in ('queued','ready','completed','denied','canceled','expired','pending','unknown')
    and (${t.state} in ('queued','ready')) = (${t.settledAt} is null)
    and (${t.state} <> 'ready' or ${t.operation} in ('browser.exec','web.search','web.read','google.accounts','google.calendars','google.events','google.event','google.threads','google.thread','google.message','google.drafts','google.draft','google.labels','google.file','google.create-draft','google.star','google.resume','automation.list','automation.get','automation.history','automation.create-draft','automation.update-draft','automation.pause','thread.list-buds','thread.start','thread.send','thread.wait','thread.stop','content.read','content.publish','contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save','health.workouts','health.sleep'))
    and (${t.browserImages} is null or (${t.operation} = 'browser.exec' and ${t.state} in ('completed','unknown')
      and jsonb_array_length(${t.browserImages}) between 1 and 2))`),
  readBudget: check("cli_action_read_budget", sql`case when ${t.operation} in ('contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save','health.workouts','health.sleep')
    and ${t.state} = 'completed' then ${t.readRows} is not null and ${t.readRows} >= 0 and ${t.readBytes} is not null and ${t.readBytes} > 0
    else ${t.readRows} is null and ${t.readBytes} is null end`),
  operationCheck: check("cli_action_operation", sql`case when ${t.operation} in ('source.request','app.request','automation.request-activation','automation.request-existing-contacts') then
    ${t.invocationId} is not null and ${t.targetRequestId} is null and ${t.webViewInput} is null and ${t.handoffInput} is null
    and (${t.state} = 'queued') = (${t.permissionInput} is not null)
    else ${t.permissionInput} is null and ((${t.operation} = 'browser.handoff' and ${t.invocationId} is not null
      and ${t.targetRequestId} is null and ${t.webViewInput} is null and (${t.state} = 'queued') = (${t.handoffInput} is not null))
    or (${t.handoffInput} is null and ((${t.operation} = 'context' and ${t.targetRequestId} is null and ${t.webViewInput} is null)
    or (${t.operation} = 'receipt' and ${t.targetRequestId} is not null and ${t.webViewInput} is null)
    or (${t.operation} in ('browser.exec','web.search','web.read','google.accounts','google.calendars','google.events','google.event','google.threads','google.thread','google.message','google.drafts','google.draft','google.labels','google.file','google.create-draft','google.star','google.resume','automation.list','automation.get','automation.history','automation.create-draft','automation.update-draft','automation.pause','thread.list-buds','thread.start','thread.send','thread.wait','thread.stop','content.read','content.publish','contacts.search','contacts.get','contacts.history','location.timeline','location.recent','location.visits','location.context','places.list','places.nearby','places.details','places.save','health.workouts','health.sleep') and ${t.invocationId} is not null and ${t.targetRequestId} is null and ${t.webViewInput} is null)
    or (${t.operation} in ('web_view.list','web_view.open','web_view.close','web_view.disable')
      and ${t.targetRequestId} is null and (${t.state} = 'queued') = (${t.webViewInput} is not null))))) end`),
}));
