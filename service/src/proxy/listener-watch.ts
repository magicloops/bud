import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../db/client.js";
import {
  auditEventTable,
  machineAppTable as app,
  machineTable as machine,
  proxiedSiteTable as site,
  proxiedSiteShareTable as share,
  webViewListenerTable as listener,
  type MachineId,
} from "../db/schema.js";
import { advanceGeneration, endSiteAuthority, lockAppOwner, retireChangedApps } from "./app-identity.js";
import { endGuestStreams } from "./guest-streams.js";
import {
  ListenerState,
  MAX_ENDPOINTS,
  RETIRE_MS,
  STALE_MS,
  publishListenerState,
  blockIdentity,
  stoppedTime,
  type Observation,
} from "./listener-state.js";
import { closeDisabledSiteWebSockets, revokeSitesShares } from "./proxied-site.js";

type Tracker = { machineId: MachineId };
type Send = (payload: Record<string, unknown>) => Promise<void>;
type Scope = { machineId: MachineId; owner: string; tenantId: string | null };
type Watch = {
  refresh: () => Promise<void>;
  tracker: Tracker;
  close: () => void;
  receive: (frame: unknown) => Promise<void>;
};
const watches = new Map<MachineId, Watch>();

async function targets(machineId: MachineId) {
  const shared = sql`exists(select 1 from ${share} where ${share.proxiedSiteId} = ${site.proxiedSiteId}
    and ${share.createdByUserId} = ${site.createdByUserId} and ${share.revokedAt} is null
    and (${share.expiresAt} is null or ${share.expiresAt} > now()))`;
  return db
    .select({
      owner: machine.createdByUserId,
      tenantId: machine.tenantId,
      target_host: site.targetHost,
      target_port: site.targetPort,
      registration: sql<string | null>`max(${site.registration}) filter (where ${site.disableReason} is distinct from 'identity_changed')`,
      hasPortSite: sql<boolean>`bool_or(${site.enabled} and ${site.appId} is null)`,
      appId: sql<
        string | null
      >`max(${site.appId}) filter (where ${site.disableReason} is distinct from 'identity_changed')`,
      generation: sql<
        number | null
      >`max(${site.appGeneration}) filter (where ${site.disableReason} is distinct from 'identity_changed')`,
    })
    .from(site)
    .innerJoin(machine, and(eq(machine.machineId, site.machineId), eq(machine.createdByUserId, site.createdByUserId)))
    .where(
      and(
        eq(machine.machineId, machineId),
        isNull(machine.deletedAt),
        or(
          and(eq(site.enabled, true), gt(site.expiresAt, new Date())),
          sql`${site.appId} is not null`,
          eq(site.disableReason, "registration_detected"),
        ),
      ),
    )
    .groupBy(machine.createdByUserId, machine.tenantId, site.targetHost, site.targetPort)
    .orderBy(
      desc(sql`bool_or(${site.enabled})`),
      desc(sql`bool_or(${site.appId} is not null)`),
      desc(sql`bool_or(${shared})`),
      desc(sql`bool_or(${site.activeStreamId} is not null)`),
      desc(sql`max(coalesce(${site.lastAccessedAt}, ${site.createdAt}))`),
      site.targetHost,
      site.targetPort,
    )
    .limit(MAX_ENDPOINTS);
}

// The machine may reconnect while the owner lock is held. Keep the
// endpoint blocked until the decision is committed, across watches.
const pendingChanges = new Map<string, Promise<void>>();
function persistIdentityChange(
  { machineId, owner }: Scope,
  obs: Observation & { app_id?: string; generation?: number },
  at: Date,
  warn: (error: unknown) => void,
) {
  const key = JSON.stringify([owner, machineId, obs.target_host, obs.target_port, obs.app_id, obs.generation]);
  const pending = pendingChanges.get(key);
  if (pending) return pending;
  const release = blockIdentity(owner, machineId, obs);
  const persist = async () => {
    const retired = await db.transaction(async (tx) => {
      await lockAppOwner(tx, owner);
      const closed = await retireChangedApps(tx, owner, machineId, [obs], at);
      if (!obs.registration && obs.verified === undefined) return closed;
      const unbound = await tx
        .update(site)
        .set({ enabled: false, disabledAt: at, disableReason: "registration_detected", updatedAt: at })
        .where(
          and(
            eq(site.machineId, machineId),
            eq(site.createdByUserId, owner),
            eq(site.targetHost, obs.target_host),
            eq(site.targetPort, obs.target_port),
            eq(site.enabled, true),
            isNull(site.appId),
          ),
        )
        .returning();
      for (const row of unbound) {
        const id = row.proxiedSiteId;
        await endSiteAuthority(tx, owner, id, at);
        closed.push({ id, shares: await revokeSitesShares(tx, { owner, siteIds: [id], reason: "app_registration" }) });
      }
      return closed;
    });
    for (const { id, shares } of retired) {
      closeDisabledSiteWebSockets(id);
      endGuestStreams(shares, "share_suspended");
    }
    release();
    pendingChanges.delete(key);
  };
  const retry = (error: unknown) => {
    warn(error);
    setTimeout(() => void persist().catch(retry), 5000).unref();
  };
  const write = persist().catch(retry);
  pendingChanges.set(key, write);
  return write;
}

async function persistListeners(
  scope: Scope,
  watchId: string,
  observations: Observation[],
  at: Date,
  current: () => boolean,
  stopped: (row: Observation) => boolean,
): Promise<void> {
  const { machineId, owner, tenantId } = scope;
  const closed: { id: string; shares: string[] }[] = [];
  const retired = await db.transaction(async (tx) => {
    await lockAppOwner(tx, owner);
    const prior = await tx
      .select()
      .from(listener)
      .where(
        and(
          eq(listener.machineId, machineId),
          eq(listener.createdByUserId, owner),
          or(
            ...observations.map((entry) =>
              and(eq(listener.targetHost, entry.target_host), eq(listener.targetPort, entry.target_port)),
            ),
          ),
        ),
      )
      .for("update");
    if (!current()) return [];
    const values = observations.map(({ target_host: targetHost, target_port: targetPort, state }) => {
      const previous = prior.find((item) => item.targetHost === targetHost && item.targetPort === targetPort);
      return {
        machineId,
        createdByUserId: owner,
        tenantId,
        targetHost,
        targetPort,
        state,
        watchId,
        reportedAt: at,
        stateChangedAt: previous?.state === state ? previous.stateChangedAt : at,
        lastListeningAt: state === "running" ? at : (previous?.lastListeningAt ?? null),
        stoppedMs: stoppedTime(previous, watchId, state, at.getTime()),
      };
    });
    await tx
      .insert(listener)
      .values(values)
      .onConflictDoUpdate({
        target: [listener.machineId, listener.createdByUserId, listener.targetHost, listener.targetPort],
        set: {
          state: sql`excluded.state`,
          watchId,
          reportedAt: at,
          stoppedMs: sql`excluded.stopped_ms`,
          lastListeningAt: sql`excluded.last_listening_at`,
          stateChangedAt: sql`excluded.state_changed_at`,
        },
        setWhere: sql`${listener.reportedAt} <= excluded.reported_at`,
      });

    for (const [i, row] of values.entries()) {
      if (row.state !== "stopped" || row.stoppedMs < RETIRE_MS) continue;
      const candidates = await tx
        .select({ id: site.proxiedSiteId, appId: site.appId })
        .from(site)
        .where(
          and(
            eq(site.machineId, machineId),
            eq(site.createdByUserId, owner),
            eq(site.enabled, true),
            eq(site.targetHost, row.targetHost),
            eq(site.targetPort, row.targetPort),
            sql`greatest(${site.createdAt}, ${site.lastRenewedAt}) <= ${new Date(at.getTime() - RETIRE_MS).toISOString()}::timestamptz`,
          ),
        )
        .orderBy(site.proxiedSiteId)
        .for("update");
      // A newer running report can arrive while waiting for the site's lock.
      if (!current() || Date.now() - at.getTime() > STALE_MS) break;
      if (!stopped(observations[i])) continue;
      for (const { id, appId } of candidates) {
        const appGeneration = appId ? await advanceGeneration(tx, owner, appId, at) : null;
        await endSiteAuthority(tx, owner, id, at);
        await tx
          .update(site)
          .set({
            appGeneration,
            enabled: false,
            disabledAt: at,
            disableReason: "listener_stopped",
            disabledByUserId: null,
            updatedAt: at,
          })
          .where(and(eq(site.proxiedSiteId, id), eq(site.createdByUserId, owner)));
        const shares = await revokeSitesShares(tx, { owner, siteIds: [id], reason: "site_disabled" });
        await tx.insert(auditEventTable).values({
          auditEventId: `aud_${ulid()}`,
          eventType: "proxied_site.disable",
          machineId,
          createdByUserId: owner,
          userId: null,
          eventData: { proxied_site_id: id, reason: "listener_stopped" },
        });
        closed.push({ id, shares });
      }
    }
    return closed;
  });
  for (const { id, shares } of retired) {
    closeDisabledSiteWebSockets(id);
    endGuestStreams(shares, "share_revoked");
  }
}

export async function refreshListeners(machineId: MachineId) {
  await watches.get(machineId)?.refresh();
}

export function stopListeners(tracker: Tracker): void {
  const watch = watches.get(tracker.machineId);
  if (watch?.tracker === tracker) watch.close();
}

export async function receiveListeners(tracker: Tracker, frame: unknown): Promise<void> {
  const watch = watches.get(tracker.machineId);
  if (watch?.tracker === tracker) await watch.receive(frame);
}

// Do not publish a new watch until a preceding capability loss commits.
// The old connection may already have disappeared by the time the owner
// lock is available.
const downgrades = new Map<MachineId, Promise<void>>();
function recordDowngrade(machineId: MachineId, warn: (error: unknown) => void) {
  if (downgrades.has(machineId)) return;
  const commit = async () => {
    await db
      .transaction(async (tx) => {
        const [row] = await tx
          .select({ createdByUserId: machine.createdByUserId })
          .from(machine)
          .innerJoin(
            app,
            and(
              eq(app.machineId, machine.machineId),
              eq(app.createdByUserId, machine.createdByUserId),
              eq(app.state, "verified"),
            ),
          )
          .where(and(eq(machine.machineId, machineId), isNull(machine.deletedAt)))
          .limit(1);
        if (!row) return [];
        await lockAppOwner(tx, row.createdByUserId);
        return retireChangedApps(tx, row.createdByUserId, machineId, "downgrade", new Date());
      })
      .then((closed) => {
        for (const item of closed) {
          closeDisabledSiteWebSockets(item.id);
          endGuestStreams(item.shares, "share_suspended");
        }
      });
    downgrades.delete(machineId);
  };
  const retry = (error: unknown) => {
    warn(error);
    setTimeout(() => {
      downgrades.set(machineId, commit().catch(retry));
    }, 5000).unref();
  };
  downgrades.set(machineId, commit().catch(retry));
}

// Session replacement invalidates the cache synchronously. Refresh membership
// independently of reports so a new site also starts a previously empty watch.
export function startListeners(
  tracker: Tracker,
  capable: boolean,
  active: () => boolean,
  send: Send,
  warn: (error: unknown) => void,
  identity = false,
): void {
  const { machineId } = tracker;
  if (!active()) return;
  watches.get(machineId)?.close();
  if (!identity || !capable) recordDowngrade(machineId, warn);
  if (!capable) return;
  let state: ListenerState | undefined;
  let scope: Scope | undefined;
  let signature: string | undefined;
  let watched: Awaited<ReturnType<typeof targets>> = [];
  let unpublish: (() => void) | undefined;
  let startedAt = 0;
  let refreshing = false;
  let writes = Promise.resolve();
  let pending = 0;
  const current = () => watches.get(machineId) === watch && active();
  const reset = () => {
    unpublish?.();
    state = undefined;
    signature = undefined;
  };
  async function refresh() {
    if (!current()) return watch.close();
    if (refreshing) return;
    refreshing = true;
    try {
      await downgrades.get(machineId);
      if (downgrades.has(machineId) || !current()) return;
      const rows = await targets(machineId);
      if (!current()) return;
      const endpoints = rows
        .map(({ target_host, target_port, appId, generation }) => ({
          target_host,
          target_port,
          ...(identity && appId && generation ? { app_id: appId, generation } : {}),
        }))
        .sort((a, b) => a.target_port - b.target_port || a.target_host.localeCompare(b.target_host));
      const next = JSON.stringify([rows[0]?.owner, endpoints, rows.map((row) => row.hasPortSite)]);
      if (signature === next && (!endpoints.length || Date.now() - (state?.lastSnapshot || startedAt) < STALE_MS))
        return;
      reset();
      signature = next;
      watched = rows;
      const watch_id = ulid();
      if (rows.length) {
        scope = { machineId, owner: rows[0].owner, tenantId: rows[0].tenantId };
        state = new ListenerState(watch_id, endpoints, identity);
        startedAt = Date.now();
        unpublish = publishListenerState(machineId, { owner: scope.owner, state, current });
      }
      await send({ watch_id, endpoints });
    } catch (err) {
      reset();
      warn(err);
    } finally {
      refreshing = false;
    }
  }
  const timer = setInterval(() => void refresh(), 10_000);
  timer.unref();
  const watch: Watch = {
    tracker,
    refresh,
    close() {
      clearInterval(timer);
      reset();
      if (watches.get(machineId) === watch) watches.delete(machineId);
    },
    async receive(raw) {
      if (!current() || !state || !scope) return;
      const at = Date.now();
      const changes = state.accept(raw, at);
      if (!changes) return;
      if (changes === "resync") {
        reset();
        return refresh();
      }
      const captured = state;
      const owner = scope;
      const valid = () => current() && state === captured;
      // Capture the app generation before yielding. Only availability writes
      // may be discarded when the watch is replaced or its queue fills.
      const decisions = identity ? changes.flatMap((entry) => {
        const row = watched.find((r) => r.target_host === entry.target_host && r.target_port === entry.target_port);
        if (!row) return [];
        const changed = row.appId && row.registration !== entry.registration;
        const registered = row.hasPortSite && (entry.registration || entry.verified !== undefined);
        if (!changed && !registered) return [];
        return [persistIdentityChange(owner, {
          ...entry, app_id: row.appId ?? undefined, generation: row.generation ?? undefined,
        }, new Date(at), warn)];
      }) : [];
      // Preserve short running intervals even if a stopped delta is already
      // queued. Limit queued database work on an unhealthy connection.
      if (pending >= 8) {
        reset();
        await Promise.all(decisions);
        return;
      }
      pending++;
      writes = writes
        .then(async () => {
          await Promise.all(decisions);
          if (valid())
            await persistListeners(owner, captured.id, changes, new Date(at), valid, (row) =>
              captured.isCurrentStop(row, at),
            );
        })
        .catch((err) => {
          if (valid()) reset();
          warn(err);
        })
        .finally(() => {
          pending--;
        });
      await writes;
    },
  };
  watches.set(machineId, watch);
  void refresh();
}
