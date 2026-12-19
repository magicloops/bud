import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import type { Database } from "../db/client.js";
import { budMachineTable as machines, budTable, machineTable, googleConnectionTable as legacy,
  googleAgentAccountTable as accounts, googleAgentGrantTable as grants, googleAgentTaskTable as tasks } from "../db/schema.js";
import { GoogleError, googleConfig, validateGoogleRedirectUri, type GoogleService } from "./config.js";
import { decryptGoogleCredentials, encryptGoogleCredentials, hashGoogleSecret, openGoogleData, sealGoogleData } from "./credentials.js";
import { GoogleOAuth } from "./oauth.js";
import type { CliAction } from "../agent/terminal-cli-store.js";

type Account = typeof accounts.$inferSelect;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
const prefix = "https://www.googleapis.com/auth/";
export function agentScopes(service: GoogleService, write: boolean): string[] {
  if (service !== "gmail" && write) throw new GoogleError("google_denied");
  return (service === "calendar" ? ["calendar.calendarlist.readonly", "calendar.events.readonly"]
    : service === "drive" ? ["drive.file"] : [write ? "gmail.modify" : "gmail.readonly"]).map(s => prefix + s);
}
function granted(scopes: string[], service: GoogleService, write: boolean) {
  return agentScopes(service, write).every(s => scopes.includes(s)) ||
    service === "gmail" && scopes.includes(prefix + "gmail.modify");
}
const owned = (owner: string, id: string) => and(eq(accounts.id, id), eq(accounts.createdByUserId, owner));
const aad = (row: Account) => JSON.stringify(["agent", row.createdByUserId, row.id, row.clientId, row.epoch]);
const absent = () => new GoogleError("google_not_found");
const flow = z.object({ session: z.string(), verifier: z.string(), epoch: z.string(), client: z.string() });

export class AgentAccounts {
  constructor(readonly db: Database, readonly oauth: GoogleOAuth, readonly key: () => Buffer) {
    validateGoogleRedirectUri(oauth.config);
    if (!oauth.config.clientId || !oauth.config.clientSecret || oauth.config.clientId === googleConfig().clientId)
      throw new GoogleError("google_agent_client_required");
  }

  async begin(owner: string, session: string, service: GoogleService, write: boolean, id?: string): Promise<string> {
    const state = randomBytes(32).toString("base64url");
    const { clientId } = this.oauth.config;
    const [prior] = id ? await this.db.select().from(accounts).where(owned(owner, id)) : [];
    if (id && !prior?.subject) throw absent();
    const scopes = new Set(["openid", "email", ...agentScopes(service, write)]);
    for (const scope of prior?.scopes ?? []) if (scope.startsWith(prefix)) scopes.add(scope);
    const { url, verifier } = await this.oauth.authorize(state, [], prior?.email ?? undefined, [...scopes]);
    const epoch = prior?.epoch ?? randomUUID();
    const accountId = id ?? ulid();
    const stateHash = hashGoogleSecret(state);
    const pending = { stateHash, expiresAt: new Date(Date.now() + 600000),
      flow: sealGoogleData({ session: hashGoogleSecret(session), verifier, epoch, client: clientId },
        JSON.stringify(["flow", owner, accountId, stateHash]), this.key()) };
    if (prior) {
      const [saved] = await this.db.update(accounts).set(pending).where(and(owned(owner, accountId),
        eq(accounts.epoch, epoch))).returning({ id: accounts.id });
      if (!saved) throw absent();
    } else await this.db.insert(accounts).values({ id: accountId, createdByUserId: owner, clientId, epoch, ...pending });
    return url;
  }

  async finish(owner: string, session: string, state: string, code: string): Promise<string> {
    const stateHash = hashGoogleSecret(state);
    const condition = and(eq(accounts.createdByUserId, owner), eq(accounts.stateHash, stateHash),
      gt(accounts.expiresAt, new Date()));
    const [pending] = await this.db.select().from(accounts).where(condition);
    if (!pending?.flow) throw absent();
    const saved = flow.parse(openGoogleData(pending.flow, JSON.stringify(["flow", owner, pending.id, stateHash]), this.key()));
    if (saved.session !== hashGoogleSecret(session) || pending.epoch !== saved.epoch ||
      saved.client !== this.oauth.config.clientId) throw absent();
    const grant = await this.oauth.exchange(code, saved.verifier, AbortSignal.timeout(20000));
    if (!grant.tokens.refresh_token || pending.subject && pending.subject !== grant.subject) throw absent();
    return this.db.transaction(async tx => {
      const [row] = await tx.select().from(accounts).where(and(condition, eq(accounts.epoch, saved.epoch),
        sql`${accounts.expiresAt} > clock_timestamp()`)).for("update");
      if (!row) throw absent();
      const [previous] = await tx.select({ id: legacy.id }).from(legacy).where(and(
        eq(legacy.createdByUserId, owner), eq(legacy.accountSubject, grant.subject)));
      const id = row.subject ? row.id : previous?.id ?? row.id;
      const epoch = randomUUID();
      const credentials = encryptGoogleCredentials({ tokens: grant.tokens }, aad({ ...row, id, epoch, clientId: saved.client }), this.key());
      await tx.update(accounts).set({ id, epoch, subject: grant.subject, email: grant.email,
        credentials, clientId: saved.client, scopes: grant.scopes, refreshLease: null,
        flow: null, stateHash: null, expiresAt: null }).where(owned(owner, row.id));
      await this.invalidate(tx, owner, row.id);
      return id;
    });
  }

  private async invalidate(tx: Tx, owner: string, id: string) {
    await tx.delete(grants).where(and(eq(grants.createdByUserId, owner), eq(grants.accountId, id)));
    await tx.delete(tasks).where(and(eq(tasks.createdByUserId, owner), eq(tasks.accountId, id)));
  }

  async disconnect(owner: string, id: string): Promise<void> {
    const [removed] = await this.db.delete(accounts).where(owned(owner, id)).returning({ id: accounts.id });
    if (!removed) throw absent();
  }

  async select(owner: string, budId: string, id: string, epoch: string, service: GoogleService, write: boolean, selected: string[]): Promise<void> {
    await this.db.transaction(async tx => {
      const [row] = await tx.select().from(accounts).where(and(owned(owner, id), eq(accounts.epoch, epoch))).for("update");
      if (!row) throw absent();
      const [bud] = await tx.select().from(budTable).where(and(eq(budTable.budId, budId),
        eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).for("share");
      if (!bud) throw absent();
      const offered = await tx.select({ id: machines.grantId }).from(machines)
        .innerJoin(machineTable, eq(machineTable.machineId, machines.machineId)).where(and(eq(machines.budId, budId),
          eq(machines.createdByUserId, owner), eq(machineTable.createdByUserId, owner), isNull(machineTable.deletedAt))).for("share");
      if (selected.some(id => !offered.some(g => g.id === id))) throw absent();
      const [old] = await tx.delete(grants).where(and(eq(grants.createdByUserId, owner), eq(grants.accountId, id),
        eq(grants.budId, budId), eq(grants.service, service))).returning();
      if (old) await tx.delete(tasks).where(and(eq(tasks.createdByUserId, owner), eq(tasks.version, old.version)));
      if (!selected.length) return;
      if (!row.credentials || row.clientId !== this.oauth.config.clientId || !granted(row.scopes, service, write)) throw absent();
      await tx.insert(grants).values({ accountId: id, epoch, budId, service, write, grants: selected,
        createdByUserId: owner, tenantId: bud.tenantId });
    });
  }

  async permitted(tx: Tx, action: CliAction, service: GoogleService, write: boolean):
    Promise<Array<{ account: Account; grantId: string; version: string; write: boolean }>> {
    const rows = await tx.select({ account: accounts, grantId: machines.grantId, version: grants.version,
      write: grants.write }).from(grants).innerJoin(accounts, and(eq(accounts.id, grants.accountId),
        eq(accounts.epoch, grants.epoch), eq(accounts.createdByUserId, action.createdByUserId)))
      .innerJoin(machines, and(eq(machines.budId, grants.budId), eq(machines.machineId, action.machineId),
        eq(machines.createdByUserId, action.createdByUserId), sql`${machines.grantId} = any(${grants.grants})`))
      .where(and(eq(grants.createdByUserId, action.createdByUserId), eq(grants.budId, action.budId),
        eq(grants.service, service), eq(accounts.clientId, this.oauth.config.clientId),
        write ? eq(grants.write, true) : undefined)).for("share", { noWait: true });
    return rows.filter(r => r.account.credentials && granted(r.account.scopes, service, r.write));
  }

  async token(row: Account, signal: AbortSignal): Promise<string> {
    const data = decryptGoogleCredentials(row.credentials!, aad(row), this.key());
    const tokens = data.tokens;
    if (!tokens) throw absent();
    if (tokens.access_token && (tokens.expiry_date ?? 0) > Date.now() + 60000) return tokens.access_token;
    const lease = new Date(Date.now() + 30000);
    const match = and(owned(row.createdByUserId, row.id), eq(accounts.epoch, row.epoch));
    const [held] = await this.db.update(accounts).set({ refreshLease: lease }).where(and(match,
      eq(accounts.credentials, row.credentials!), or(isNull(accounts.refreshLease), lt(accounts.refreshLease, new Date())))).returning();
    if (!held) throw absent();
    const guard = and(match, eq(accounts.refreshLease, lease));
    try {
      const next = await this.oauth.refresh(tokens, signal);
      const scopes = (next.scope ?? "").split(/\s+/);
      if (!next.access_token || row.scopes.some(s => !scopes.includes(s))) throw new GoogleError("google_reconnect_required");
      const [saved] = await this.db.update(accounts).set({ refreshLease: null,
        credentials: encryptGoogleCredentials({ tokens: next }, aad(row), this.key()) }).where(guard).returning();
      if (!saved) throw absent();
      return next.access_token;
    } catch (error) {
      if (error instanceof GoogleError && error.code === "google_reconnect_required") {
        await this.db.transaction(async tx => {
          const [changed] = await tx.update(accounts).set({ epoch: randomUUID(), credentials: null,
            scopes: [], refreshLease: null }).where(guard).returning();
          if (changed) await this.invalidate(tx, row.createdByUserId, row.id);
        });
      } else await this.db.update(accounts).set({ refreshLease: null }).where(guard);
      throw error;
    }
  }
}
