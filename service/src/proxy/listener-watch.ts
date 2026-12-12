import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../db/client.js";
import {
  auditEventTable, machineTable as machine, proxiedSiteTable as site, proxiedSiteShareTable as share,
  webViewListenerTable as listener, type MachineId,
} from "../db/schema.js";
import { endGuestStreams } from "./guest-streams.js";
import {
  ListenerState, MAX_ENDPOINTS, RETIRE_MS, STALE_MS, publishListenerState, stoppedTime,
  type Observation,
} from "./listener-state.js";
import { closeDisabledSiteStreams, invalidateViewerAccess, revokeSitesShares } from "./proxied-site.js";

type Tracker = { machineId: MachineId };
type Send = (payload: Record<string, unknown>) => Promise<void>;
type Scope = { machineId: MachineId; owner: string; tenantId: string | null };
type Watch = { tracker: Tracker; refresh: () => Promise<void>; close: () => void; receive: (frame: unknown) => Promise<void> };
const watches = new Map<MachineId, Watch>();

async function targets(machineId: MachineId) {
  const shared = sql`exists(select 1 from ${share} where ${share.proxiedSiteId} = ${site.proxiedSiteId}
    and ${share.createdByUserId} = ${site.createdByUserId} and ${share.revokedAt} is null
    and (${share.expiresAt} is null or ${share.expiresAt} > now()))`;
  return db.select({
    owner: machine.createdByUserId, tenantId: machine.tenantId,
    target_host: site.targetHost, target_port: site.targetPort,
  }).from(site).innerJoin(machine, and(
    eq(machine.machineId, site.machineId), eq(machine.createdByUserId, site.createdByUserId),
  )).where(and(eq(machine.machineId, machineId), isNull(machine.deletedAt),
    eq(site.enabled, true), gt(site.expiresAt, new Date())))
    .groupBy(machine.createdByUserId, machine.tenantId, site.targetHost, site.targetPort)
    .orderBy(desc(sql`bool_or(${shared})`), desc(sql`bool_or(${site.activeStreamId} is not null)`),
      desc(sql`max(coalesce(${site.lastAccessedAt}, ${site.createdAt}))`), site.targetHost, site.targetPort)
    .limit(MAX_ENDPOINTS);
}

async function persistListeners(scope: Scope, watchId: string, observations: Observation[],
  at: Date, current: () => boolean, stopped: (row: Observation) => boolean): Promise<void> {
  const { machineId, owner, tenantId } = scope;
  const retired = await db.transaction(async (tx) => {
    const prior = await tx.select().from(listener).where(and(eq(listener.machineId, machineId),
      eq(listener.createdByUserId, owner), or(...observations.map((entry) => and(
        eq(listener.targetHost, entry.target_host), eq(listener.targetPort, entry.target_port),
      ))))).for("update");
    if (!current()) return [];
    const values = observations.map(({ target_host: targetHost, target_port: targetPort, state }) => {
      const previous = prior.find((item) => item.targetHost === targetHost && item.targetPort === targetPort);
      return {
        machineId, createdByUserId: owner, tenantId, targetHost, targetPort, state, watchId, reportedAt: at,
        stateChangedAt: previous?.state === state ? previous.stateChangedAt : at,
        lastListeningAt: state === "running" ? at : previous?.lastListeningAt ?? null,
        stoppedMs: stoppedTime(previous, watchId, state, at.getTime()),
      };
    });
    await tx.insert(listener).values(values).onConflictDoUpdate({
      target: [listener.machineId, listener.createdByUserId, listener.targetHost, listener.targetPort],
      set: {
        state: sql`excluded.state`, watchId, reportedAt: at, stoppedMs: sql`excluded.stopped_ms`,
        lastListeningAt: sql`excluded.last_listening_at`, stateChangedAt: sql`excluded.state_changed_at`,
      },
      setWhere: sql`${listener.reportedAt} <= excluded.reported_at`,
    });

    const closed = [];
    for (const [i, row] of values.entries()) {
      if (row.state !== "stopped" || row.stoppedMs < RETIRE_MS) continue;
      const candidates = await tx.select({ id: site.proxiedSiteId }).from(site).where(and(
        eq(site.machineId, machineId), eq(site.createdByUserId, owner), eq(site.enabled, true),
        eq(site.targetHost, row.targetHost), eq(site.targetPort, row.targetPort),
        sql`greatest(${site.createdAt}, ${site.lastRenewedAt}) <= ${new Date(at.getTime() - RETIRE_MS).toISOString()}::timestamptz`,
      )).orderBy(site.proxiedSiteId).for("update");
      // A newer running report can arrive while waiting for the site's lock.
      if (!current() || Date.now() - at.getTime() > STALE_MS) break;
      if (!stopped(observations[i])) continue;
      for (const { id } of candidates) {
        await tx.update(site).set({ enabled: false, disabledAt: at, disableReason: "listener_stopped",
          disabledByUserId: null, updatedAt: at }).where(and(eq(site.proxiedSiteId, id), eq(site.createdByUserId, owner)));
        await invalidateViewerAccess(tx, owner, id, at);
        const shares = await revokeSitesShares(tx, { owner, siteIds: [id], reason: "site_disabled" });
        await tx.insert(auditEventTable).values({ auditEventId: `aud_${ulid()}`, eventType: "proxied_site.disable",
          machineId, createdByUserId: owner, userId: null, eventData: { proxied_site_id: id, reason: "listener_stopped" } });
        closed.push({ id, shares });
      }
    }
    return closed;
  });
  for (const { id, shares } of retired) {
    closeDisabledSiteStreams(id);
    endGuestStreams(shares, "share_revoked");
  }
}

export async function refreshListeners(machineId: MachineId): Promise<void> {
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

// Session replacement invalidates the cache synchronously. Refresh membership
// independently of reports so a new site also starts a previously empty watch.
export function startListeners(tracker: Tracker, capable: boolean, active: () => boolean, send: Send,
  warn: (error: unknown) => void): void {
  const { machineId } = tracker;
  if (!active()) return;
  watches.get(machineId)?.close();
  if (!capable) return;
  let state: ListenerState | undefined;
  let scope: Scope | undefined;
  let signature: string | undefined;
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
      const rows = await targets(machineId);
      if (!current()) return;
      const endpoints = rows.map(({ target_host, target_port }) => ({ target_host, target_port }))
        .sort((a, b) => a.target_port - b.target_port || a.target_host.localeCompare(b.target_host));
      const next = JSON.stringify([rows[0]?.owner, endpoints]);
      if (signature === next && (!endpoints.length || Date.now() - (state?.lastSnapshot || startedAt) < STALE_MS)) return;
      reset();
      signature = next;
      const watch_id = ulid();
      if (rows.length) {
        scope = { machineId, owner: rows[0].owner, tenantId: rows[0].tenantId };
        state = new ListenerState(watch_id, endpoints);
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
      // Preserve short running intervals even if a stopped delta is already
      // queued. Limit queued database work on an unhealthy connection.
      if (pending >= 8) {
        reset();
        return;
      }
      pending++;
      writes = writes.then(async () => {
        if (valid()) await persistListeners(owner, captured.id, changes, new Date(at), valid,
          (row) => captured.isCurrentStop(row, at));
      }).catch((err) => {
        if (valid()) reset();
        warn(err);
      }).finally(() => { pending--; });
      await writes;
    },
  };
  watches.set(machineId, watch);
  void refresh();
}
