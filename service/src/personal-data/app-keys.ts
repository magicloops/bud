import { invocationTimingTransaction, recordInvocationChange } from "../agent/invocation-timing.js";
import { and, desc, eq, gt, inArray, isNull, isNotNull, lt, or, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import { dataSourceRequestTable as sourceRequests, dataAccessRequestTable as requests, dataAppKeyTable as keys, dataOwnerStateTable as owners,
  agentInvocationTable as invocations, agentInvocationActionTable as actions,
  threadTable as threads, budTable as buds, proxiedSiteTable as sites, machineTable as machines,
  budMachineTable as budMachines, type BudId, type MachineId } from "../db/schema.js";
import { APP_KEY_LIMITS, appKeyDecisionSchema, appKeyRequestSchema, appKeyRevokeSchema, appKeyProofSchema,
  parseAppKeyInput, type AppKeyRequestDefinition, type AppDataPolicy } from "./app-key-contracts.js";
import { createAppQueryCredential, sealAppQueryCredential, verifyAppKeyProof, verifyAppQueryCredential,
  type AppKeyContext, type AppKeyEnvelope } from "./app-key-crypto.js";
import { canonicalJson, DataRequestError } from "./contracts.js";
import { DataSources, sourcesOfScopes } from "./sources.js";
import { sharesForApproval, siteHasLiveShare, suspendSiteShares } from "../proxy/proxied-site-share.js";
import { endGuestStreams } from "../proxy/guest-streams.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Request = typeof requests.$inferSelect;
type Key = typeof keys.$inferSelect;
export type AppKeyAuthority = { owner: string; keyId: string; version: number; policy: AppDataPolicy; siteId?: string; machineId?: MachineId; budId?: BudId; tenantId?: string | null };
export type AppKeyRequestContext = { owner: string; invocationId: string; workerId: string; fence: number; callId: string; machineId?: MachineId };
export const APP_KEY_REQUEST_TOOL = "data_request_api_key";
const notFound = () => new DataRequestError(404, "app_data_not_found", "App data permission not found");
const conflict = () => new DataRequestError(409, "app_data_conflict", "App data permission changed; reload before continuing");
const denied = () => new DataRequestError(403, "app_data_key_invalid", "App data key is unavailable");
const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

function definition(row: Request): AppKeyRequestDefinition {
  const value = row.definition as unknown as AppKeyRequestDefinition;
  return parseAppKeyInput(appKeyRequestSchema, { ...value, destination: {
    ...value.destination, public_key: value.destination?.public_key?.public_key,
  } });
}

/** Ordinary serializers explicitly select public metadata, never key/envelope/proof fields. */
export function serializeAppKey(row: Key) {
  return { key_id: row.id, request_id: row.requestId, status: row.status, version: row.version,
    setup_expires_at: row.setupExpiresAt, installed_at: row.installedAt, revoked_at: row.revokedAt,
    outcome_code: row.outcomeCode, last_used_at: row.lastUsedAt, created_at: row.createdAt, updated_at: row.updatedAt };
}
export function serializeAppDataRequest(row: Request) {
  const value = definition(row);
  return { request_id: row.id, invocation_id: row.invocationId, thread_id: row.threadId, bud_id: row.budId,
    call_id: row.callId, app_label: value.app_label, purpose: value.purpose, data_access: value.data_access,
    machine_id: row.machineId, decided_by_user_id: row.decidedByUserId,
    destination: { proxied_site_id: row.proxiedSiteId, installation: value.destination.installation, recipient_fingerprint: value.destination.public_key.fingerprint },
    status: row.status, version: row.version, expires_at: row.expiresAt,
    decided_at: row.decidedAt, created_at: row.createdAt, updated_at: row.updatedAt };
}

export class AppKeys {
  constructor(private readonly database: Database = db, private readonly now = () => new Date()) {}

  private async lockOwner(tx: Transaction, owner: string) {
    await tx.insert(owners).values({ createdByUserId: owner }).onConflictDoNothing();
    await tx.select().from(owners).where(eq(owners.createdByUserId, owner)).for("update");
  }
  private async load(tx: Transaction, owner: string, id: string) {
    const [row] = await tx.select().from(requests).where(and(eq(requests.id, id), eq(requests.createdByUserId, owner)));
    if (!row) throw notFound();
    return row;
  }
  /** The site's machine, when the site is open and that machine is granted to `budId`; null otherwise. */
  private async siteMachine(tx: Transaction | Database, owner: string, siteId: string, budId: BudId): Promise<MachineId | null> {
    const [site] = await tx.select({ machineId: sites.machineId }).from(sites)
      .innerJoin(buds, and(eq(buds.budId, budId), eq(buds.createdByUserId, owner), isNull(buds.deletedAt)))
      .innerJoin(machines, and(eq(machines.machineId, sites.machineId), eq(machines.createdByUserId, owner), isNull(machines.deletedAt)))
      .innerJoin(budMachines, and(eq(budMachines.machineId, sites.machineId), eq(budMachines.budId, budId),
        eq(budMachines.createdByUserId, owner)))
      .where(and(eq(sites.proxiedSiteId, siteId), eq(sites.createdByUserId, owner),
        eq(sites.enabled, true), eq(sites.accessPolicy, "private_owner"), gt(sites.expiresAt, this.now())));
    return site?.machineId ?? null;
  }
  private async granted(tx: Transaction | Database, owner: string, machineId: MachineId, budId: BudId) {
    const [row] = await tx.select({ id: budMachines.machineId }).from(budMachines)
      .innerJoin(machines, and(eq(machines.machineId, budMachines.machineId), eq(machines.createdByUserId, owner), isNull(machines.deletedAt)))
      .innerJoin(buds, and(eq(buds.budId, budMachines.budId), eq(buds.createdByUserId, owner), isNull(buds.deletedAt)))
      .where(and(eq(budMachines.budId, budId), eq(budMachines.createdByUserId, owner), eq(budMachines.machineId, machineId)));
    return !!row;
  }

  /** One policy for the inventory and every live use. The grant link may
   * have been restored, but the destination and asking Bud cannot change. */
  private bindings(tx: Transaction | Database, owner: string, ids: string[]) {
    return tx.select({ id: requests.id, host: sites.targetHost, port: sites.targetPort, machine: machines.name })
      .from(requests)
      .innerJoin(budMachines, and(eq(budMachines.createdByUserId, owner), eq(budMachines.budId, requests.budId),
        eq(budMachines.machineId, requests.machineId)))
      .innerJoin(machines, and(eq(machines.machineId, requests.machineId), eq(machines.createdByUserId, owner), isNull(machines.deletedAt)))
      .innerJoin(buds, and(eq(buds.budId, requests.budId), eq(buds.createdByUserId, owner), isNull(buds.deletedAt)))
      .leftJoin(sites, and(eq(sites.proxiedSiteId, requests.proxiedSiteId), eq(sites.createdByUserId, owner),
        eq(sites.machineId, requests.machineId), eq(sites.enabled, true), eq(sites.accessPolicy, "private_owner"),
        gt(sites.expiresAt, this.now())))
      .where(and(eq(requests.createdByUserId, owner), inArray(requests.id, ids),
        or(isNull(requests.proxiedSiteId), isNotNull(sites.proxiedSiteId))));
  }

  private async bound(tx: Transaction | Database, row: Request) {
    if ((definition(row).destination.proxied_site_id ?? null) !== row.proxiedSiteId) return false;
    return (await this.bindings(tx, row.createdByUserId, [row.id])).length === 1;
  }

  private async review(tx: Transaction | Database, row: Request) {
    const affected_shares = row.proxiedSiteId ? await sharesForApproval(tx, row.createdByUserId, row.proxiedSiteId) : [];
    return { affected_shares, review_hash: hash([row.id, row.version, row.budId, row.machineId, row.definition, affected_shares]) };
  }

  private async describe(owner: string, page: { request: Request; key: Key | null }[]) {
    const [enabled, destinations] = await Promise.all([
      new DataSources(this.database).enabled(owner), this.bindings(this.database, owner, page.map(item => item.request.id)),
    ]);
    const byId = new Map(destinations.map(({ id, ...destination }) => [id, destination]));
    return Promise.all(page.map(async ({ request, key }) => {
      const info = serializeAppDataRequest(request);
      const live = request.status === "pending" || key?.status === "installed" || key?.status === "handoff_pending";
      return { ...info, key: key ? serializeAppKey(key) : null,
        binding: byId.get(request.id) ?? null, binding_blocked: live && !byId.has(request.id),
        disabled_sources: sourcesOfScopes(info.data_access.scopes).filter(source => !enabled.has(source)),
        ...(request.status === "pending" ? await this.review(this.database, request) : {}) };
    }));
  }
  private async activeInvocation(tx: Transaction, owner: string, id: string) {
    const [row] = await tx.select({ invocation: invocations }).from(invocations)
      .innerJoin(threads, and(eq(threads.threadId, invocations.threadId), eq(threads.createdByUserId, owner), isNull(threads.deletedAt)))
      .innerJoin(buds, and(eq(buds.budId, invocations.budId), eq(buds.createdByUserId, owner), isNull(buds.deletedAt)))
      .where(and(eq(invocations.id, id), eq(invocations.createdByUserId, owner))).for("update", { of: invocations });
    return row?.invocation;
  }

  async get(owner: string, id: string) {
    const [row] = await this.database.select({ request: requests, key: keys }).from(requests)
      .leftJoin(keys, and(eq(keys.requestId, requests.id), eq(keys.createdByUserId, owner)))
      .where(and(eq(requests.id, id), eq(requests.createdByUserId, owner)));
    if (!row) throw notFound();
    return (await this.describe(owner, [row]))[0];
  }

  async list(owner: string, query: { limit?: number; cursor?: string; pending_only?: boolean } = {}) {
    const limit = query.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > APP_KEY_LIMITS.page_size ||
      (query.pending_only !== undefined && typeof query.pending_only !== "boolean")) throw new DataRequestError(400, "invalid_app_data_query", "Invalid app data page");
    const binding = hash([owner, query.pending_only ?? false]);
    let before: string | undefined;
    if (query.cursor !== undefined) {
      try {
        if (typeof query.cursor !== "string" || query.cursor.length > 512) throw new Error();
        const value = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
        if (value.binding !== binding || !/^dar_[0-9A-HJKMNP-TV-Z]{26}$/.test(value.before)) throw new Error();
        before = value.before;
      } catch { throw new DataRequestError(400, "invalid_app_data_cursor", "Invalid app data cursor"); }
    }
    const rows = await this.database.select({ request: requests, key: keys }).from(requests)
      .leftJoin(keys, and(eq(keys.requestId, requests.id), eq(keys.createdByUserId, owner)))
      .where(and(eq(requests.createdByUserId, owner), before ? lt(requests.id, before) : undefined,
        query.pending_only ? eq(requests.status, "pending") : undefined))
      .orderBy(desc(requests.id)).limit(limit + 1);
    const page = rows.slice(0, limit);
    return { items: await this.describe(owner, page),
      next_cursor: rows.length > limit ? Buffer.from(JSON.stringify({ binding, before: page[page.length - 1].request.id })).toString("base64url") : null };
  }

  /** Context comes from the fenced runner, never the model or browser body. */
  async request(context: AppKeyRequestContext, input: unknown) {
    return this.database.transaction(tx => this.requestInTransaction(tx, context, input));
  }

  /** The runner also parks its action/invocation inside this same transaction. */
  async requestInTransaction(tx: Transaction, context: AppKeyRequestContext, input: unknown) {
    const value = parseAppKeyInput(appKeyRequestSchema, input);
    const definitionHash = hash(value);
      await this.lockOwner(tx, context.owner);
      const invocation = await this.activeInvocation(tx, context.owner, context.invocationId);
      if (!invocation) throw notFound();
      if (invocation.origin !== "human" || invocation.status !== "running" || invocation.workerId !== context.workerId || invocation.fence !== context.fence ||
        !invocation.leaseExpiresAt || invocation.leaseExpiresAt <= this.now() || invocation.cancelRequestedAt)
        throw new DataRequestError(409, "invocation_unavailable", "Invocation is no longer executing this request");
      const [action] = await tx.select().from(actions).where(and(eq(actions.invocationId, invocation.id),
        eq(actions.createdByUserId, context.owner), eq(actions.callId, context.callId), eq(actions.fence, context.fence),
        eq(actions.kind, APP_KEY_REQUEST_TOOL), eq(actions.status, "intent")));
      if (!action) throw new DataRequestError(409, "app_data_intent_required", "A current data permission tool intent is required");
      const [existing] = await tx.select().from(requests).where(and(eq(requests.invocationId, invocation.id),
        eq(requests.callId, context.callId), eq(requests.createdByUserId, context.owner)));
      if (existing) {
        if (existing.definitionHash !== definitionHash) throw conflict();
        return serializeAppDataRequest(existing);
      }
      const machineId = value.destination.proxied_site_id
        ? await this.siteMachine(tx, context.owner, value.destination.proxied_site_id, invocation.budId)
        : context.machineId;
      if (!machineId || (context.machineId && machineId !== context.machineId) ||
        !await this.granted(tx, context.owner, machineId, invocation.budId)) throw notFound();
      const [count] = await tx.select({ n: sql<number>`count(*)::integer` }).from(requests)
        .where(and(eq(requests.createdByUserId, context.owner), eq(requests.status, "pending"), gt(requests.expiresAt, this.now())));
      if (count.n >= APP_KEY_LIMITS.pending_requests_per_owner) throw new DataRequestError(409, "app_data_request_limit", "Resolve pending app data requests before creating more");
      const [row] = await tx.insert(requests).values({ id: `dar_${ulid()}`, invocationId: invocation.id,
        threadId: invocation.threadId, budId: invocation.budId, machineId, callId: context.callId,
        proxiedSiteId: value.destination.proxied_site_id ?? null, definition: value, definitionHash,
        createdByUserId: context.owner, tenantId: invocation.tenantId,
        expiresAt: new Date(this.now().getTime() + APP_KEY_LIMITS.setup_seconds * 1000) }).returning();
      return serializeAppDataRequest(row);
  }

  async decide(owner: string, id: string, input: unknown) {
    const value = parseAppKeyInput(appKeyDecisionSchema, input);
    let suspended: string[] = [];
    await invocationTimingTransaction(this.database, async tx => {
      await this.lockOwner(tx, owner);
      const prior = await this.load(tx, owner, id);
      recordInvocationChange(tx, prior.invocationId);
      if (prior.decisionIdempotencyKey === value.idempotency_key) {
        if (hash(prior.decisionRequest) !== hash(value)) throw conflict();
        return;
      }
      if (prior.status !== "pending" || prior.version !== value.expected_version) throw conflict();
      const [used] = await tx.select({ id: requests.id }).from(requests).where(and(eq(requests.createdByUserId, owner),
        eq(requests.decisionIdempotencyKey, value.idempotency_key)));
      if (used) throw conflict();
      const invocation = await this.activeInvocation(tx, owner, prior.invocationId);
      if (prior.expiresAt <= this.now() || !invocation || invocation.cancelRequestedAt ||
        !["running", "waiting_for_user"].includes(invocation.status)) {
        await tx.update(requests).set({ status: prior.expiresAt <= this.now() ? "expired" : "canceled",
          version: prior.version + 1, updatedAt: this.now() }).where(eq(requests.id, id));
        return;
      }
      if (value.decision === "approve") {
        if (invocation.origin !== "human" || invocation.budId !== prior.budId || !await this.bound(tx, prior)) throw notFound();
        const review = await this.review(tx, prior);
        // Existing reviews without links can finish on the older client.
        if ((value.review_hash || review.affected_shares.length || definition(prior).destination.installation) &&
          value.review_hash !== review.review_hash) throw conflict();
        const [count] = await tx.select({ n: sql<number>`count(*)::integer` }).from(keys).where(and(eq(keys.createdByUserId, owner),
          sql`(${keys.status} = 'installed' or (${keys.status} = 'handoff_pending' and ${keys.setupExpiresAt} > ${this.now()}))`));
        if (count.n >= APP_KEY_LIMITS.active_keys_per_owner) throw new DataRequestError(409, "app_data_key_limit", "Revoke an unused app key before approving more");
        const recipient = definition(prior).destination.public_key;
        const issued = createAppQueryCredential();
        const expiry = new Date(this.now().getTime() + APP_KEY_LIMITS.setup_seconds * 1000);
        const envelope = sealAppQueryCredential(issued.credential, recipient, { request_id: id,
          key_id: issued.key_id, recipient_fingerprint: recipient.fingerprint, expires_at: expiry.toISOString() });
        await tx.insert(keys).values({ id: issued.key_id, requestId: id, verificationHash: issued.verification_hash,
          encryptedEnvelope: envelope, ciphertextDigest: envelope.ciphertext_sha256, setupExpiresAt: expiry,
          createdByUserId: owner, tenantId: prior.tenantId });
        // The app's share links were made before it could read this: pause them, on
        // every web view of the app, until the owner has seen what a guest could now
        // read (plan/web-view-sharing). Making a share takes the owner's lock held
        // here, so one made at this moment either names this key or is paused.
        if (prior.proxiedSiteId) {
          suspended = await suspendSiteShares(tx, { owner, siteId: prior.proxiedSiteId, reason: "app_key_approved" });
          if (hash(suspended.sort()) !== hash(review.affected_shares.map(item => item.share_id).sort())) throw conflict();
        }
      }
      await tx.update(requests).set({ status: value.decision === "approve" ? "approved" : "declined",
        version: prior.version + 1, decisionRequest: value, decisionIdempotencyKey: value.idempotency_key,
        decidedByUserId: owner, decidedAt: this.now(), updatedAt: this.now() }).where(eq(requests.id, id));
      // The durable continuation polls this committed decision. No detached turn
      // is started here; integration must resume the original invocation/call.
    });
    endGuestStreams(suspended, "share_suspended");
    return this.get(owner, id);
  }

  async revoke(owner: string, keyId: string, input: unknown) {
    const value = parseAppKeyInput(appKeyRevokeSchema, input);
    return this.database.transaction(async tx => {
      await this.lockOwner(tx, owner);
      const [key] = await tx.select().from(keys).where(and(eq(keys.id, keyId), eq(keys.createdByUserId, owner)));
      if (!key) throw notFound();
      if (key.revokeRequest && hash(key.revokeRequest) === hash(value)) return serializeAppKey(key);
      if (key.version !== value.expected_version || !["handoff_pending", "installed"].includes(key.status)) throw conflict();
      const [row] = await tx.update(keys).set({ status: "revoked", encryptedEnvelope: null,
        revokedAt: this.now(), revokedByUserId: owner, revokeRequest: value, version: key.version + 1,
        outcomeCode: "owner_revoked", updatedAt: this.now() }).where(eq(keys.id, keyId)).returning();
      return serializeAppKey(row);
    });
  }

  /** App-backend-only signed delivery. Never feed this result to the agent. */
  async handoff(keyId: string, action: "retrieve" | "installed", input: unknown) {
    const proof = parseAppKeyInput(appKeyProofSchema, input);
    // Lookup supplies the candidate owner; possession is proved before returning
    // any state. This is separate from cookie/bearer first-party authorization.
    const [candidate] = await this.database.select({ owner: keys.createdByUserId }).from(keys).where(eq(keys.id, keyId));
    if (!candidate) throw notFound();
    return this.database.transaction(async tx => {
      await this.lockOwner(tx, candidate.owner);
      const [key] = await tx.select().from(keys).where(and(eq(keys.id, keyId), eq(keys.createdByUserId, candidate.owner)));
      if (!key) throw notFound();
      const request = await this.load(tx, candidate.owner, key.requestId);
      const recipient = definition(request).destination.public_key;
      const context: AppKeyContext = { key_id: key.id, request_id: request.id,
        recipient_fingerprint: recipient.fingerprint, expires_at: key.setupExpiresAt.toISOString() };
      if (!verifyAppKeyProof(recipient, action, context, proof.signature, action === "installed" ? key.ciphertextDigest : undefined)) throw notFound();
      if (key.status !== "handoff_pending") return { status: key.status, key_id: key.id };
      const expired = key.setupExpiresAt <= this.now();
      const invalid = request.status !== "approved" || !await this.bound(tx, request);
      if (invalid && !expired) throw denied();
      if (expired) {
        await tx.update(keys).set({ status: "setup_failed", encryptedEnvelope: null, revokedAt: this.now(),
          version: key.version + 1, outcomeCode: "setup_expired", updatedAt: this.now() }).where(eq(keys.id, key.id));
        return { status: "setup_failed", key_id: key.id };
      }
      if (action === "retrieve") return { status: "handoff_pending", key_id: key.id,
        envelope: key.encryptedEnvelope as unknown as AppKeyEnvelope };
      await tx.update(keys).set({ status: "installed", encryptedEnvelope: null, installedAt: this.now(),
        version: key.version + 1, updatedAt: this.now() }).where(eq(keys.id, key.id));
      return { status: "installed", key_id: key.id };
    });
  }

  async authenticate(credential: unknown, verified?: (identity: AppKeyAuthority) => void): Promise<AppKeyAuthority> {
    if (typeof credential !== "string" || !/^dak_[0-9A-HJKMNP-TV-Z]{26}\.[A-Za-z0-9_-]{43}$/.test(credential)) throw denied();
    const keyId = credential.slice(0, credential.indexOf("."));
    const [row] = await this.database.select({ key: keys, request: requests }).from(keys)
      .innerJoin(requests, and(eq(requests.id, keys.requestId), eq(requests.createdByUserId, keys.createdByUserId)))
      .where(eq(keys.id, keyId));
    if (!row || !verifyAppQueryCredential(credential, keyId, row.key.verificationHash)) throw denied();
    const identity = { owner: row.key.createdByUserId, keyId, version: row.key.version,
      policy: definition(row.request).data_access, siteId: row.request.proxiedSiteId ?? undefined,
      machineId: row.request.machineId, budId: row.request.budId, tenantId: row.request.tenantId };
    verified?.(identity);
    if (row.key.status !== "installed" || row.request.status !== "approved" || !await this.bound(this.database, row.request)) throw denied();
    return identity;
  }

  /** Whether the key's app has a share link a guest could use now, on any of its web views: its reads are logged "while shared". */
  async whileShared(authority: AppKeyAuthority, database: Transaction | Database = this.database): Promise<boolean> {
    return authority.siteId ? siteHasLiveShare(database, authority.owner, authority.siteId) : false;
  }

  /** Call after each query, immediately before release; no positive auth cache. */
  async confirmCurrent(authority: AppKeyAuthority, release?: (tx: Transaction) => Promise<void>) {
    await this.database.transaction(async tx => {
      await this.lockOwner(tx, authority.owner);
      const [row] = await tx.select({ key: keys, request: requests }).from(keys)
        .innerJoin(requests, and(eq(requests.id, keys.requestId), eq(requests.createdByUserId, authority.owner)))
        .where(and(eq(keys.id, authority.keyId), eq(keys.createdByUserId, authority.owner),
          eq(keys.version, authority.version), eq(keys.status, "installed"), eq(requests.status, "approved")));
      if (!row || row.request.machineId !== authority.machineId || row.request.budId !== authority.budId ||
        (row.request.proxiedSiteId ?? undefined) !== authority.siteId || !await this.bound(tx, row.request) ||
        hash(definition(row.request).data_access) !== hash(authority.policy)) throw denied();
      // Source switches, owner revocations and new shares take the same
      // owner lock. Commit the successful read and last use together.
      await release?.(tx);
      await tx.update(keys).set({ lastUsedAt: this.now() }).where(eq(keys.id, authority.keyId));
    });
  }

  /** Bounded persisted expiry; composition must schedule it even with closed clients. */
  async expireNext(owner?: string): Promise<boolean> {
    const now = this.now();
    const [candidate] = await this.database.select({ owner: requests.createdByUserId }).from(requests)
      .where(and(owner ? eq(requests.createdByUserId, owner) : undefined, eq(requests.status, "pending"), lt(requests.expiresAt, now)))
      .orderBy(requests.expiresAt).limit(1);
    const [keyCandidate] = candidate ? [] : await this.database.select({ owner: keys.createdByUserId }).from(keys)
      .where(and(owner ? eq(keys.createdByUserId, owner) : undefined, eq(keys.status, "handoff_pending"), lt(keys.setupExpiresAt, now)))
      .orderBy(keys.setupExpiresAt).limit(1);
    const target = candidate ?? keyCandidate;
    if (!target) {
      const expired = await this.database.select({ id: sourceRequests.id }).from(sourceRequests)
        .where(and(owner ? eq(sourceRequests.createdByUserId, owner) : undefined,
          eq(sourceRequests.status, "pending"), lt(sourceRequests.expiresAt, now))).limit(100);
      if (!expired.length) return false;
      return invocationTimingTransaction(this.database, async tx => {
        const rows = await tx.update(sourceRequests).set({ status: "canceled", updatedAt: now })
          .where(and(eq(sourceRequests.status, "pending"), inArray(sourceRequests.id, expired.map(row => row.id))))
          .returning({ id: sourceRequests.invocationId });
        for (const row of rows) recordInvocationChange(tx, row.id);
        return !!rows.length;
      });
    }
    return invocationTimingTransaction(this.database, async tx => {
      await this.lockOwner(tx, target.owner);
      const pending = await tx.select({ id: requests.id }).from(requests).where(and(eq(requests.createdByUserId, target.owner),
        eq(requests.status, "pending"), lt(requests.expiresAt, now))).orderBy(requests.expiresAt).limit(100);
      const uninstalled = await tx.select({ id: keys.id }).from(keys).where(and(eq(keys.createdByUserId, target.owner),
        eq(keys.status, "handoff_pending"), lt(keys.setupExpiresAt, now))).orderBy(keys.setupExpiresAt).limit(100);
      if (pending.length) await tx.update(requests).set({ status: "expired", version: sql`${requests.version} + 1`, updatedAt: now })
        .where(inArray(requests.id, pending.map(row => row.id)));
      if (uninstalled.length) await tx.update(keys).set({ status: "setup_failed", encryptedEnvelope: null, revokedAt: now,
        version: sql`${keys.version} + 1`, outcomeCode: "setup_expired", updatedAt: now }).where(inArray(keys.id, uninstalled.map(row => row.id)));
      if (pending.length) recordInvocationChange(tx);
      return pending.length + uninstalled.length > 0;
    });
  }
}
