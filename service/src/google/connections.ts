import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import { googleConnectionTable as connections, googleDriveWriteLeaseTable as driveLeases } from "../db/schema.js";
import { googleConfig, validateGoogleRedirectUri, GOOGLE_SERVICES, GoogleError, GoogleHttpError, serviceGranted, serviceWriteGranted, type GoogleConfig, type GoogleService, type GoogleSelection, type GoogleServiceAccess } from "./config.js";
import { GoogleOAuth } from "./oauth.js";
import { decryptGoogleCredentials, encryptGoogleCredentials, hashGoogleSecret, readGoogleEncryptionKey, type GoogleCredentials } from "./credentials.js";
import { googleFetch, googleJson } from "./http.js";
import type { GoogleRequest } from "./tool-contracts.js";

type Connection = typeof connections.$inferSelect;
type DriveWrite = { fileKey: string; holder: string; preflightTime?: string; acquired: boolean; awaitingOutcome: boolean };
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** Internal only. A transcript transaction holds the checked rows until its insert commits. */
export type GoogleReleaseCheck = (tx?: Transaction) => Promise<boolean>;
type Grant = { id: string; epoch: number } & (
  | { scopes: string[] }
  | { service: GoogleService; write: boolean }
);
type DispatchAccount = { connection_id: string; email: string | null };
/** `bump` marks a change of authorization: the save raises `grant_epoch`. */
type Snapshot = { row: Connection; data: GoogleCredentials; key?: Buffer; bump?: boolean;
  /** Set by an edit that changed nothing, to skip the write. */
  unchanged?: boolean; remove?: boolean };
/** The longest one call or OAuth exchange may take, network included. */
const OPERATION_MS = 45_000;
/** How long an edit retries a row another transaction holds. Edits are local, so this is only reached when the database is in trouble. */
const LOCK_WAIT_MS = 2_000;
/**
 * How long one instance may hold the right to refresh a connection's tokens. Longer than a
 * refresh can take (the token request is cut off at 20 s), so it only ever expires on an
 * instance that died.
 */
const REFRESH_LEASE_MS = 30_000;
const validFor = (tokens: GoogleCredentials["tokens"], ms: number) =>
  Boolean(tokens?.access_token && tokens.expiry_date && tokens.expiry_date > Date.now() + ms);
const usable = (tokens: GoogleCredentials["tokens"]) => validFor(tokens, 60_000);
function lockUnavailable(error: unknown) {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "55P03";
}
/** Stops waiting when `signal` aborts. The awaited work carries on for whoever else shares it. */
function abandonable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
}
const aad = (row: Connection) => JSON.stringify([row.createdByUserId, row.id, row.oauthClientId]);
const scopeAccess = (scopes: string[], service: GoogleService): GoogleServiceAccess =>
  !serviceGranted(scopes, service) ? "none" : serviceWriteGranted(scopes, service) ? "read_write" : "read_only";
function effectiveAccess(scopes: string[], data: GoogleCredentials): Record<GoogleService, GoogleServiceAccess> {
  return Object.fromEntries(GOOGLE_SERVICES.map(service => {
    const granted = scopeAccess(scopes, service), selected = data.serviceAccess?.[service] ?? (data.serviceAccess ? "none" : granted);
    return [service, selected === "none" || granted === "none" ? "none"
      : selected === "read_write" && granted === "read_write" ? "read_write" : "read_only"];
  })) as Record<GoogleService, GoogleServiceAccess>;
}

// Return context is exposed only after validating the owner/session-bound state.
export class GoogleCallbackError extends GoogleError {
  constructor(code: string, readonly returnThreadId?: string, readonly connectionId?: string, retryable = false) { super(code, retryable); }
}
export class GoogleConnections {
  private readonly active = new Map<string, number>();
  /** Calls made under the same grant share a refresh in this process. */
  private readonly refreshes = new Map<string, Promise<Snapshot>>();
  constructor(readonly config: GoogleConfig = googleConfig(), private readonly database: Database = db,
    private readonly key = readGoogleEncryptionKey, private readonly oauth = new GoogleOAuth(config),
    private readonly baseFetch: typeof fetch = fetch, private readonly operationMs = OPERATION_MS) {}

  // Local consent, identity and client changes advance the epoch. A refresh
  // can narrow scopes without advancing it. Do not capture tokens in the guard.
  private releaseCheck(owner: string, grants: Grant[]): GoogleReleaseCheck {
    const expected = new Map(grants.map(grant => [grant.id, grant]));
    return async tx => {
      if (!expected.size) return true;
      const query = (tx ?? this.database).select({ id: connections.id, epoch: connections.grantEpoch,
        scopes: connections.grantedScopes }).from(connections)
        .where(and(eq(connections.createdByUserId, owner), isNotNull(connections.accountSubject),
          inArray(connections.id, [...expected.keys()])));
      // A concurrent edit wins if it already owns the row. Never wait on a
      // credential lock while holding a transcript transaction open.
      const current = await (tx ? query.for("share", { skipLocked: true }) : query);
      return current.length === expected.size && current.every(row => {
        const grant = expected.get(row.id);
        if (!grant || row.epoch !== grant.epoch) return false;
        if ("scopes" in grant) {
          const scopes = new Set(row.scopes);
          return grant.scopes.length === row.scopes.length && grant.scopes.every(scope => scopes.has(scope));
        }
        return serviceGranted(row.scopes, grant.service) && (!grant.write || serviceWriteGranted(row.scopes, grant.service));
      });
    };
  }

  async list(owner: string) {
    return (await this.agentInventory(owner)).accounts;
  }

  async agentInventory(owner: string) {
    const rows = await this.database.select({ id: connections.id, epoch: connections.grantEpoch,
      status: connections.status, clientId: connections.oauthClientId,
      email: connections.accountEmail, scopes: connections.grantedScopes, encrypted: connections.encryptedCredentials, updatedAt: connections.updatedAt })
      .from(connections).where(and(eq(connections.createdByUserId, owner), isNotNull(connections.accountSubject)))
      .orderBy(connections.createdAt, connections.id);
    const accounts = rows.map(row => {
      let data: GoogleCredentials = {}, recoveryRequired = false;
      try { if (row.encrypted) data = decryptGoogleCredentials(row.encrypted, JSON.stringify([owner, row.id, row.clientId]), this.key()); }
      catch (error) {
        if (!this.credentialUnavailable(error)) throw error;
        recoveryRequired = true;
      }
      const access = effectiveAccess(recoveryRequired ? [] : row.scopes, data);
      return { connection_id: row.id, email: row.email,
        status: recoveryRequired || row.clientId !== this.config.clientId ? "reconnect_required" : row.status === "connecting"
          ? data.previousStatus ?? "connecting" : row.status,
        calendar_access: access.calendar !== "none", calendar_write_access: access.calendar === "read_write",
        gmail_access: access.gmail !== "none", gmail_write_access: access.gmail === "read_write",
        drive_access: access.drive !== "none", drive_write_access: access.drive === "read_write",
        access, ...(recoveryRequired ? { recovery_required: true as const } : {}),
        updated_at: row.updatedAt.toISOString() };
    });
    const check = this.releaseCheck(owner, rows.map(({ id, epoch, scopes }) => ({ id, epoch, scopes })));
    return { accounts, check };
  }

  private clearFlow(row: Connection) { row.oauthStateHash = null; row.oauthSessionHash = null; row.oauthExpiresAt = null; }
  private credentialUnavailable(error: unknown) {
    return error instanceof GoogleError && ["google_credentials_unreadable", "google_encryption_key_required", "google_encryption_key_invalid"].includes(error.code);
  }
  private snapshot(row: Connection, recoverUnreadable: boolean): Snapshot {
    let key: Buffer | undefined, data: GoogleCredentials = {}, bump = false;
    try {
      key = this.key();
      if (row.encryptedCredentials) data = decryptGoogleCredentials(row.encryptedCredentials, aad(row), key);
    } catch (error) {
      if (!this.credentialUnavailable(error)) throw error;
      if (!recoverUnreadable) throw new GoogleError("google_reconnect_required");
      // Reconnecting must still verify the saved subject after token loss or a client change.
      this.clearFlow(row); row.status = "reconnect_required"; row.encryptedCredentials = null;
      row.refreshLeaseUntil = null; row.grantedScopes = []; bump = true;
    }
    // Written by the operation lease this design replaced; dropped on the next save.
    delete (data as { operationExpiresAt?: number }).operationExpiresAt;
    data.serviceAccess ??= effectiveAccess(row.grantedScopes, data);
    return { row, data, key, bump };
  }

  private async save(target: Pick<Database, "update">, state: Snapshot) {
    const { row, data, key } = state;
    const encrypted = row.status === "disconnected" ? null : encryptGoogleCredentials(data, aad(row), key ?? this.key());
    const grantEpoch = row.grantEpoch + (state.bump ? 1 : 0);
    const saved = await target.update(connections).set({ status: row.status, oauthClientId: row.oauthClientId,
      accountSubject: row.accountSubject, accountEmail: row.accountEmail, grantedScopes: row.grantedScopes,
      encryptedCredentials: encrypted, oauthStateHash: row.oauthStateHash, oauthSessionHash: row.oauthSessionHash,
      oauthExpiresAt: row.oauthExpiresAt, grantEpoch, refreshLeaseUntil: row.refreshLeaseUntil, updatedAt: new Date() }).where(and(eq(connections.id, row.id),
      eq(connections.createdByUserId, row.createdByUserId))).returning({ id: connections.id });
    if (!saved.length) throw new GoogleError("google_connection_changed");
    row.encryptedCredentials = encrypted; row.grantEpoch = grantEpoch; state.bump = false;
  }

  /** The connection as stored, without a lock. Calls work from this and recheck `grant_epoch` before each request. */
  private async read(owner: string, id: string): Promise<Snapshot> {
    const [row] = await this.database.select().from(connections)
      .where(and(eq(connections.id, id), eq(connections.createdByUserId, owner), isNotNull(connections.accountSubject)));
    if (!row) throw new GoogleError("google_not_found");
    return this.snapshot(row, false);
  }

  /**
   * Every write: read the current row under its lock, change it, save. `change` is local work
   * only, never a request to Google, so the lock is held for milliseconds. Work that needs
   * Google runs between edits, and the edit after it checks `grant_epoch` first
   * (plan/google-connection-concurrency.md).
   *
   * A row another transaction holds is retried without waiting inside PostgreSQL, so a stalled
   * lock never keeps a pool client.
   */
  private async edit<T>(owner: string, id: string, change: (state: Snapshot, now: Date, tx: Transaction) => T | Promise<T>,
    recoverUnreadable = false, signal?: AbortSignal, accountMembership = false): Promise<T> {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      signal?.throwIfAborted();
      const outcome = await this.database.transaction(async tx => {
        // Two provisional rows can identify the same account. Order promotions and removals
        // across replicas before taking any row locks. Google requests never take this lock.
        if (accountMembership) {
          const lock = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${"google-accounts:" + owner}, 0)) as acquired`);
          if (!lock.rows[0].acquired) return { busy: true as const };
        }
        // The database's clock, so instances agree on when a refresh lease ends.
        const [found] = await tx.select({ row: connections, now: sql<Date>`now()` }).from(connections)
          .where(and(eq(connections.id, id), eq(connections.createdByUserId, owner))).for("update", { noWait: true });
        if (!found) throw new GoogleError("google_not_found");
        const state = this.snapshot(found.row, recoverUnreadable);
        const result = await change(state, new Date(found.now), tx);
        if (state.remove) await tx.delete(connections).where(and(eq(connections.id, id), eq(connections.createdByUserId, owner)));
        else if (!state.unchanged || state.bump) await this.save(tx, state);
        return { busy: false as const, result };
      }).catch((error: unknown) => {
        // Drizzle may wrap pg's lock_not_available.
        if (lockUnavailable(error)) {
          return { busy: true as const };
        }
        throw error;
      });
      if (!outcome.busy) return outcome.result;
      if (Date.now() >= deadline) throw new GoogleError("google_busy", true);
      await delay(50, undefined, { signal });
    }
  }

  /** At most four calls per owner run together in this process. */
  private async admitted<T>(owner: string, run: () => Promise<T>): Promise<T> {
    const count = this.active.get(owner) ?? 0;
    if (count >= 4) throw new GoogleError("google_busy", true);
    this.active.set(owner, count + 1);
    try { return await run(); }
    finally {
      const remaining = (this.active.get(owner) ?? 1) - 1;
      if (remaining) this.active.set(owner, remaining); else this.active.delete(owner);
    }
  }

  private async driveLeaseEdit<T>(edit: (tx: Pick<Database, "insert" | "update" | "delete">) => Promise<T>) {
    try {
      return await this.database.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
        return edit(tx);
      });
    } catch (error) {
      if (lockUnavailable(error)) throw new GoogleError("google_busy", true);
      throw error;
    }
  }

  /** A writer that finished during the file metadata GET invalidates that preflight,
   * even when the file has no active writer left. */
  private async claimDriveWrite(write: DriveWrite, owner: string, tenantId: string | null) {
    if (!write.preflightTime) throw new GoogleError("google_invalid_request");
    const expiresAt = sql`clock_timestamp() + (${OPERATION_MS + 5_000} * interval '1 millisecond')`;
    const values = { holder: write.holder, createdByUserId: owner, tenantId, expiresAt };
    const [claimed] = await this.driveLeaseEdit(tx => tx.insert(driveLeases).values({ fileKey: write.fileKey, ...values })
      .onConflictDoUpdate({ target: driveLeases.fileKey, set: values,
        setWhere: sql`${driveLeases.holder} = ${write.holder} OR ${driveLeases.expiresAt} < ${write.preflightTime}::timestamptz` })
      .returning({ holder: driveLeases.holder }));
    if (!claimed) throw new GoogleError("google_busy", true);
    write.acquired = true;
  }

  private async finishDriveWrite(write: DriveWrite) {
    await this.driveLeaseEdit(async tx => {
      // A lost response may leave Drive applying the change. Keep that claim until expiry.
      if (!write.awaitingOutcome) {
        await tx.update(driveLeases).set({ expiresAt: sql`clock_timestamp()` })
          .where(and(eq(driveLeases.fileKey, write.fileKey), eq(driveLeases.holder, write.holder)));
      }
      // Preflights expire after 45 seconds. Age out old markers in small batches.
      await tx.delete(driveLeases).where(sql`${driveLeases.fileKey} in (
        select ${driveLeases.fileKey} from ${driveLeases} where ${driveLeases.expiresAt} < now() - interval '1 minute'
        order by ${driveLeases.expiresAt} limit 32 for update skip locked)`);
    });
  }

  /**
   * A usable access token for the connection, refreshing at most once however many calls ask.
   * `rejected` is a token Google just answered 401 to: it is not handed back.
   */
  private refreshShared(owner: string, id: string, epoch: number, rejected?: GoogleCredentials["tokens"]): Promise<Snapshot> {
    const grant = `${id}:${epoch}`;
    const running = this.refreshes.get(grant);
    if (running) return running;
    const flight = this.refreshOnce(owner, id, epoch, rejected).finally(() => { this.refreshes.delete(grant); });
    this.refreshes.set(grant, flight);
    return flight;
  }

  /**
   * Across instances, one refresh at a time: the instance that sets `refresh_lease_until`
   * asks Google, the others wait for its tokens. Google may issue a replacement refresh token,
   * and two instances asking at once could each be handed a different one.
   */
  private async refreshOnce(owner: string, id: string, epoch: number, rejected?: GoogleCredentials["tokens"]): Promise<Snapshot> {
    const isRejected = (tokens: GoogleCredentials["tokens"]) => rejected !== undefined &&
      tokens?.access_token === rejected.access_token && tokens?.expiry_date === rejected.expiry_date;
    const deadline = Date.now() + this.operationMs;
    for (;;) {
      const claim = await this.edit(owner, id, (state, now) => {
        state.unchanged = true;
        if (state.row.grantEpoch !== epoch) return { state, lease: null };
        const tokens = state.data.tokens;
        if (!tokens) throw new GoogleError("google_reconnect_required");
        // Another call, or another instance, already refreshed.
        if (usable(tokens) && !isRejected(tokens)) return { state, lease: null };
        if (state.row.refreshLeaseUntil && state.row.refreshLeaseUntil > now) {
          // Another instance is refreshing. A token with a little life left needs no waiting.
          return validFor(tokens, 5_000) && !isRejected(tokens) ? { state, lease: null } : null;
        }
        state.unchanged = false;
        state.row.refreshLeaseUntil = new Date(now.getTime() + REFRESH_LEASE_MS);
        return { state, lease: state.row.refreshLeaseUntil };
      });
      if (!claim) {
        if (Date.now() >= deadline) throw new GoogleError("google_busy", true);
        await delay(250);
        continue;
      }
      if (!claim.lease) return claim.state;
      const { lease } = claim;
      // Ours to give back, unless it already ended and another instance took it.
      const release = (current: Snapshot) => {
        const ours = current.row.refreshLeaseUntil?.getTime() === lease.getTime();
        if (ours) current.row.refreshLeaseUntil = null;
        current.unchanged = !ours;
        if (current.row.grantEpoch !== epoch) return "changed";
        return ours ? "held" : "superseded";
      };
      let refreshed: NonNullable<GoogleCredentials["tokens"]>;
      try {
        // Not a caller's signal: the callers share this request.
        refreshed = await this.oauth.refresh(claim.state.data.tokens!, AbortSignal.timeout(Math.min(this.operationMs, REFRESH_LEASE_MS - 5_000)));
      } catch (error) {
        // A failure only speaks for the connection while this instance holds the lease. Stalled
        // past it, another instance may have refreshed since (and Google may have retired the
        // token this one sent): go round again and use what that instance saved.
        const result = await this.edit(owner, id, release).catch((unverified: unknown) => {
          // Whether the lease is still ours could not be read, so the failure can't be trusted
          // either way. Nothing is concluded about the grant; the caller may try again. (A lease
          // left set ends by itself.)
          throw unverified instanceof GoogleError && unverified.code === "google_not_found" ? unverified : new GoogleError("google_busy", true);
        });
        if (result === "changed") throw new GoogleError("google_connection_changed", true);
        if (result === "superseded") continue;
        throw error;
      }
      const saved = await this.edit(owner, id, current => {
        const result = release(current);
        // Keep the later tokens if another grant or lease superseded this refresh.
        if (result !== "held") return result;
        current.data.tokens = refreshed; // a replacement refresh token is saved here, before anyone uses the access token
        if (refreshed.scope) current.row.grantedScopes = refreshed.scope.split(/\s+/).filter(Boolean);
        return current;
      });
      if (saved === "changed") throw new GoogleError("google_connection_changed", true);
      // Go round again: the other instance's tokens are there to use, or about to be.
      if (saved === "superseded") continue;
      return saved;
    }
  }

  async begin(owner: string, sessionId: string, returnThreadId?: string, selections: GoogleSelection[] = [{ service: "calendar", access: "read_write" }], connectionId?: string) {
    if (!this.config.clientId || !this.config.clientSecret) throw new GoogleError("google_not_configured");
    validateGoogleRedirectUri(this.config);
    if (!selections.length || new Set(selections.map(selection => selection.service)).size !== selections.length ||
      selections.some(selection => !GOOGLE_SERVICES.includes(selection.service) || !["read_only", "read_write"].includes(selection.access))) {
      throw new GoogleError("google_invalid_selection");
    }
    const key = this.key();
    const start = async (hint?: string) => {
      const state = randomBytes(32).toString("base64url");
      const { url, verifier } = await this.oauth.authorize(state, selections, hint);
      return { url, context: { requestedSelections: selections, returnThreadId, verifier },
        fields: { oauthStateHash: hashGoogleSecret(state), oauthSessionHash: hashGoogleSecret(sessionId),
          oauthExpiresAt: new Date(Date.now() + 10 * 60_000) } };
    };
    if (!connectionId) {
      // Claimed choosers have no state/expiry while Google is answering. Keep them for the exchange deadline.
      await this.deleteChoosers(this.database, owner, or(lte(connections.oauthExpiresAt, new Date()),
        and(isNull(connections.oauthExpiresAt), lte(connections.updatedAt, new Date(Date.now() - this.operationMs)))));
      const id = `google_${ulid()}`, { url, context, fields } = await start();
      const data: GoogleCredentials = { ...context, serviceAccess: effectiveAccess([], {}) };
      await this.database.insert(connections).values({ id, createdByUserId: owner, oauthClientId: this.config.clientId,
        ...fields, status: "connecting", encryptedCredentials: encryptGoogleCredentials(data, JSON.stringify([owner, id, this.config.clientId]), key) });
      return url;
    }
    return this.edit(owner, connectionId, async snapshot => {
      const { row, data } = snapshot;
      if (!row.accountSubject) throw new GoogleError("google_not_found");
      if (row.oauthClientId !== this.config.clientId) {
        delete data.tokens; row.refreshLeaseUntil = null; row.grantedScopes = [];
        data.serviceAccess = effectiveAccess([], {});
        data.previousStatus = "reconnect_required";
        snapshot.bump = true;
      } else if (row.status !== "connecting") {
        data.previousStatus = row.status === "connected" ? "connected" : "reconnect_required";
      }
      const { url, context, fields } = await start(row.accountEmail ?? row.accountSubject);
      Object.assign(data, context); Object.assign(row, fields);
      row.oauthClientId = this.config.clientId; row.status = "connecting";
      return url;
    }, true);
  }

  private hasAccess(row: Connection, selections: GoogleSelection[]) {
    try {
      const current = this.snapshot(row, false);
      if (row.oauthClientId !== this.config.clientId || !current.data.tokens ||
        (row.status === "connecting" ? current.data.previousStatus : row.status) !== "connected") return false;
      const access = effectiveAccess(row.grantedScopes, current.data);
      return selections.every(selection => access[selection.service] === "read_write" ||
        selection.access === "read_only" && access[selection.service] === "read_only");
    } catch (error) {
      if (error instanceof GoogleError && error.code === "google_reconnect_required") return false;
      throw error;
    }
  }

  async finish(owner: string, sessionId: string, params: URLSearchParams) {
    const stateHash = hashGoogleSecret(params.get("state") ?? "");
    const [found] = await this.database.select({ id: connections.id }).from(connections)
      .where(and(eq(connections.createdByUserId, owner), eq(connections.oauthStateHash, stateHash)));
    if (!found) throw new GoogleError("google_invalid_oauth_state");
    // Consume the session-bound state before the exchange leaves the service.
    const flow = await this.edit(owner, found.id, snapshot => {
      const { row, data } = snapshot;
      if (row.status !== "connecting" || row.oauthStateHash !== stateHash ||
        row.oauthSessionHash !== hashGoogleSecret(sessionId) || !row.oauthExpiresAt) {
        throw new GoogleError("google_invalid_oauth_state");
      }
      const expired = row.oauthExpiresAt <= new Date();
      snapshot.remove = expired && !row.accountSubject;
      this.clearFlow(row); row.status = data.previousStatus ?? "reconnect_required";
      const taken = { expired, chooser: !row.accountSubject, returnThreadId: data.returnThreadId, verifier: data.verifier, clientId: row.oauthClientId, epoch: row.grantEpoch,
        selections: data.requestedSelections ?? [{ service: "calendar", access: "read_write" } as const] };
      delete data.returnThreadId; delete data.verifier; delete data.requestedSelections; delete data.previousStatus;
      return taken;
    });
    if (flow.expired) throw new GoogleError("google_invalid_oauth_state");
    const timeout = AbortSignal.timeout(this.operationMs);
    try {
      if (flow.clientId !== this.config.clientId) throw new GoogleError("google_client_changed");
      if (params.has("error") || !params.get("code")) throw new GoogleError("google_consent_canceled");
      if (!flow.verifier) throw new GoogleError("google_missing_verifier");
      const grant = await this.oauth.exchange(params.get("code")!, flow.verifier, timeout);
      const apply = () => this.edit(owner, found.id, async (state, now, tx) => {
        const { row, data } = state;
        // The user disconnected or revoked while Google was answering: the grant is not applied.
        if (row.grantEpoch !== flow.epoch) throw new GoogleError("google_connection_changed");
        if (row.accountSubject && grant.subject !== row.accountSubject) throw new GoogleError("google_account_mismatch");
        if (flow.chooser) {
          const [existing] = await tx.select().from(connections).where(and(eq(connections.createdByUserId, owner),
            eq(connections.accountSubject, grant.subject))).for("update", { noWait: true });
          if (existing) {
            // The chooser never witnessed this account's grant epoch. Keep its current authorization
            // and direct a missing permission through the user's explicit, account-targeted upgrade.
            state.remove = true;
            return { connected: this.hasAccess(existing, flow.selections), connectionId: existing.id };
          }
        }
        // A valid new grant is authoritative even when Google revoked older service scopes.
        // Do not overwrite the previous credentials unless a selected service was accepted.
        const accepted = flow.selections.filter(selection => serviceGranted(grant.scopes, selection.service));
        if (!accepted.length) throw new GoogleError(`google_${flow.selections[0].service}_permissions_required`);
        const refreshToken = grant.tokens.refresh_token ?? data.tokens?.refresh_token;
        if (!refreshToken) throw new GoogleError("google_offline_access_required");
        if (!grant.tokens.refresh_token && row.refreshLeaseUntil && row.refreshLeaseUntil > now) {
          // This exchange needs the saved token, which a refresh may be replacing right now.
          state.unchanged = true;
          return { waitForRefresh: true as const };
        }
        data.tokens = { ...grant.tokens, refresh_token: refreshToken };
        data.serviceAccess = effectiveAccess(grant.scopes, data);
        for (const selection of accepted) {
          data.serviceAccess![selection.service] = selection.access === "read_write" && serviceWriteGranted(grant.scopes, selection.service)
            ? "read_write" : "read_only";
        }
        row.accountSubject = grant.subject; row.accountEmail = grant.email; row.grantedScopes = grant.scopes;
        // A newer connect flow started meanwhile stays pending (the flow check forbids
        // `connected` with flow fields set); this grant is what it falls back to.
        if (row.status === "connecting") data.previousStatus = "connected"; else row.status = "connected";
        state.bump = true;
        return { connected: true, connectionId: row.id };
      }, false, timeout, flow.chooser);
      let result = await apply();
      while (result.waitForRefresh) {
        try {
          await delay(250, undefined, { signal: timeout });
          result = await apply();
        } catch (error) {
          if (timeout.aborted && !(error instanceof GoogleError)) throw new GoogleError("google_busy", true);
          throw error;
        }
      }
      if (!result.connected) throw new GoogleCallbackError("google_account_already_connected", flow.returnThreadId, result.connectionId);
      return { returnThreadId: flow.returnThreadId, connectionId: result.connectionId };
    } catch (error) {
      if (error instanceof GoogleCallbackError) throw error;
      if (flow.chooser) await this.deleteChoosers(this.database, owner, eq(connections.id, found.id));
      const code = error instanceof GoogleError ? (error.code === "google_not_found" ? "google_connection_changed" : error.code) : "google_connection_failed";
      // The exchange reports an aborted request as a failed authorization.
      const timedOut = timeout.aborted && code === "google_authorization_failed";
      throw new GoogleCallbackError(timedOut ? "google_operation_timed_out" : code, flow.returnThreadId, undefined,
        timedOut || error instanceof GoogleError && error.retryable);
    }
  }

  // A chooser has no verified subject until Google replies. A revoke/remove also cancels this
  // owner's unfinished Add flows, including a consumed state whose exchange is still running.
  private deleteChoosers(db: Pick<Database, "delete" | "select">, owner: string, cleanup?: SQL) {
    // Cleanup can leave a busy row for its callback or the next sweep. Revocation must cancel
    // every existing chooser, so NOWAIT lets edit retry the whole transaction on contention.
    const ids = db.select({ id: connections.id }).from(connections).where(and(eq(connections.createdByUserId, owner),
      isNull(connections.accountSubject), cleanup)).for("update", cleanup ? { skipLocked: true } : { noWait: true });
    return db.delete(connections).where(and(eq(connections.createdByUserId, owner), inArray(connections.id, ids)));
  }

  async disconnect(owner: string, id: string) {
    return this.edit(owner, id, async (state, _now, tx) => {
      if (!state.row.accountSubject) throw new GoogleError("google_not_found");
      await this.deleteChoosers(tx, owner);
      state.remove = true;
    }, true, undefined, true);
  }

  async revokeService(owner: string, id: string, service: GoogleService) {
    if (!GOOGLE_SERVICES.includes(service)) throw new GoogleError("google_invalid_selection");
    return this.edit(owner, id, async (state, _now, tx) => {
      const { row, data } = state;
      if (!row.accountSubject) throw new GoogleError("google_not_found");
      await this.deleteChoosers(tx, owner);
      data.serviceAccess![service] = "none";
      state.bump = true;
      this.clearFlow(row);
      if (row.status === "connecting") row.status = data.previousStatus ?? "reconnect_required";
      delete data.verifier; delete data.returnThreadId; delete data.requestedSelections; delete data.previousStatus;
      state.remove = GOOGLE_SERVICES.every(candidate => effectiveAccess(row.grantedScopes, data)[candidate] === "none");
    }, true, undefined, true);
  }

  async call(owner: string, id: string, request: GoogleRequest, signal: AbortSignal,
    beforeDispatch: (phase: "preflight" | "dispatch", account: DispatchAccount, check: GoogleReleaseCheck) => Promise<void>, service: GoogleService = "calendar",
    authorization?: { access: "read" | "write"; onDispatchChange?: (dispatched: boolean) => void }) {
    return this.admitted(owner, async () => {
      const timeout = AbortSignal.timeout(this.operationMs), callSignal = AbortSignal.any([signal, timeout]);
      const writes = request.method !== "GET" && !(service === "calendar" && request.method === "POST" && request.path === "/freeBusy");
      const assertUsable = ({ row, data }: Snapshot) => {
        if (!["connected", "connecting"].includes(row.status) || row.status === "connecting" && data.previousStatus !== "connected" ||
          !data.tokens || row.oauthClientId !== this.config.clientId) throw new GoogleError("google_reconnect_required");
      };
      const assertAccess = ({ row, data }: Snapshot, scopes = row.grantedScopes) => {
        const access = effectiveAccess(scopes, data)[service];
        if (access === "none") throw new GoogleError(`google_${service}_permissions_required`);
        if (writes && access !== "read_write") throw new GoogleError(`google_${service}_write_permissions_required`);
      };
      let state = await this.read(owner, id);
      assertUsable(state);
      if (authorization && authorization.access !== (writes ? "write" : "read")) throw new GoogleError("google_invalid_request");
      // The grant this call was started under. A disconnect, revoke or new grant raises the epoch.
      const epoch = state.row.grantEpoch;
      const sameGrant = (latest: Snapshot) => {
        if (latest.row.grantEpoch === epoch) return;
        // Say what is missing when access is gone. Otherwise stop anyway: the account may be a
        // different one, and this request was prepared for the old grant.
        assertUsable(latest); assertAccess(latest);
        throw new GoogleError("google_connection_changed", true);
      };
      const refresh = async (rejected?: GoogleCredentials["tokens"]) => {
        // A cancelled or timed-out call stops waiting; the refresh carries on for the others.
        const latest = await abandonable(this.refreshShared(owner, id, epoch, rejected), callSignal);
        sameGrant(latest);
        state = latest;
        assertAccess(state);
      };
      const base = service === "gmail" ? "https://gmail.googleapis.com/gmail/v1/users/me"
        : service === "drive" ? `https://www.googleapis.com/${request.upload ? "upload/" : ""}drive/v3`
        : "https://www.googleapis.com/calendar/v3";
      const url = new URL(`${base}${request.path}`);
      for (const [key, value] of Object.entries(request.query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
      const driveWrite: DriveWrite | undefined = service === "drive" && request.filePreflight
        ? { fileKey: hashGoogleSecret(request.filePreflight.fileId), holder: ulid(), acquired: false, awaitingOutcome: false } : undefined;
      const driveDeadline = performance.now() + Math.min(this.operationMs, OPERATION_MS);
      const transport = (phase: "preflight" | "dispatch") => googleFetch(async (input, init) => {
        await beforeDispatch(phase, { connection_id: state.row.id, email: state.row.accountEmail },
          this.releaseCheck(owner, [{ id, epoch, service, write: writes }]));
        if (driveWrite && phase === "dispatch") await this.claimDriveWrite(driveWrite, owner, state.row.tenantId);
        // After the async invocation and ownership checks: is this still the grant the call started under?
        const [current] = await this.database.select({ epoch: connections.grantEpoch, scopes: connections.grantedScopes,
          ...(driveWrite && phase === "preflight" ? { preflightTime: sql<string>`clock_timestamp()::text` } : {}) }).from(connections)
          .where(and(eq(connections.id, id), eq(connections.createdByUserId, owner)));
        if (!current) throw new GoogleError("google_connection_changed");
        if (driveWrite && phase === "preflight") driveWrite.preflightTime = current.preflightTime;
        if (current.epoch !== epoch) sameGrant(await this.read(owner, id));
        // The epoch covers local consent changes. A token refresh can narrow Google's scopes within the same grant.
        assertAccess(state, current.scopes);
        callSignal.throwIfAborted(); init?.signal?.throwIfAborted();
        // The abort timer may not have fired yet when a suspended process resumes.
        if (driveWrite && performance.now() >= driveDeadline) throw new GoogleError("google_operation_timed_out", true);
        const mutating = writes && phase === "dispatch";
        if (mutating && driveWrite) driveWrite.awaitingOutcome = true;
        if (mutating) authorization?.onDispatchChange?.(true);
        const response = await this.baseFetch(input, init);
        if (mutating && driveWrite && response.status >= 400 && response.status < 500 && response.status !== 408) driveWrite.awaitingOutcome = false;
        if (mutating && response.status === 401) authorization?.onDispatchChange?.(false);
        return response;
      }, callSignal);
      const send = async () => {
        const token = state.data.tokens!.access_token!;
        let body = request.rawBody ?? (request.body === undefined ? undefined : JSON.stringify(request.body));
        if (request.filePreflight) {
          if (service !== "drive") throw new GoogleError("google_invalid_request");
          const file = await googleJson(transport("preflight"),
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(request.filePreflight.fileId)}?fields=id,version,mimeType&supportsAllDrives=true`, token);
          if (file.version !== request.filePreflight.version) throw new GoogleError("google_file_changed");
          // Drive accepts aliases such as "root". Coordinate on the canonical ID from its metadata.
          if (driveWrite && typeof file.id === "string") driveWrite.fileKey = hashGoogleSecret(file.id);
          if (request.filePreflight.uploadedOnly && String(file.mimeType).startsWith("application/vnd.google-apps.")) {
            throw new GoogleError("google_native_content_update_unsupported");
          }
          if (request.bodyWithMimeType) {
            if (typeof file.mimeType !== "string") throw new GoogleError("google_invalid_file_mime_type");
            body = request.bodyWithMimeType(file.mimeType);
          }
        }
        const result = await googleJson(transport("dispatch"), url.href, token, {
          method: request.method, body, headers: { ...(request.etag ? { "If-Match": request.etag } : {}),
            ...(request.contentType ? { "Content-Type": request.contentType } : {}) },
        }, request.responseMode);
        if (driveWrite) driveWrite.awaitingOutcome = false;
        return result;
      };
      assertAccess(state); callSignal.throwIfAborted();
      try {
        if (!usable(state.data.tokens)) await refresh();
        try { return await send(); }
        catch (error) {
          if (!(error instanceof GoogleHttpError) || error.status !== 401) throw error;
          // Google explicitly rejected the request. Recheck access and preconditions before a single new attempt.
          callSignal.throwIfAborted();
          await refresh(state.data.tokens);
          return await send();
        }
      } catch (error) {
        if (error instanceof GoogleError && error.code === "google_reconnect_required") {
          // Best effort: if this can't be recorded, the next call finds out the same way.
          await this.edit(owner, id, current => {
            if (current.row.grantEpoch !== epoch) return;
            this.clearFlow(current.row); delete current.data.verifier; delete current.data.returnThreadId;
            delete current.data.requestedSelections; delete current.data.previousStatus;
            current.row.status = "reconnect_required"; current.bump = true;
          }).catch(() => {});
        }
        // Nothing here answers for a request the deadline cut off. A write that was already
        // sent is still reported as unknown by the executor.
        if (timeout.aborted && !signal.aborted && !(error instanceof GoogleError)) throw new GoogleError("google_operation_timed_out", true);
        throw error;
      } finally {
        // A cleanup failure must not change a confirmed result or replace a provider error.
        if (driveWrite?.acquired) await this.finishDriveWrite(driveWrite).catch(() => {});
      }
    });
  }
}
export const googleConnections = new GoogleConnections();
