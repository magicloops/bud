import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { proxiedSiteShareUsageTable } from "../db/schema.js";
import { hasTrustedProxyEdgeSecret } from "./proxied-site.js";

/**
 * Limits on what a share's guests can make the owner's machine do
 * (plan/web-view-sharing). Checked before any daemon work; the daily byte cap
 * also as each chunk or message is delivered.
 *
 * In memory: the gateway runs in one service process. Revisit when the gateway
 * is extracted.
 *
 * The daily byte count is the one limit that holds across processes: the stored
 * row in `proxied_site_share_usage` is the total. Each process adds what it
 * delivered every minute and takes the stored total back, so several processes
 * serving one share agree within a minute, and a restart loses nothing.
 */

type Window = { start: number; count: number };
/** `bytes` is the day's total; `flushed` how much of it is stored; `loaded` whether the stored row was read. */
type Usage = { day: string; bytes: number; flushed: number; owner: string; loaded: boolean };

const WINDOW_MS = 60_000;
const MAX_WINDOWS = 50_000;

export type LimitResult = { ok: true } | { ok: false; retryAfterSeconds: number };

export interface ShareUsageStore {
  load(shareId: string, day: string): Promise<number>;
  /** Add to the day's stored total. Returns the total after, every process's bytes included. */
  add(shareId: string, owner: string, day: string, bytes: number): Promise<number>;
}

const databaseUsageStore: ShareUsageStore = {
  async load(shareId, day) {
    const [row] = await db.select({ bytes: proxiedSiteShareUsageTable.bytes }).from(proxiedSiteShareUsageTable)
      .where(sql`${proxiedSiteShareUsageTable.shareId} = ${shareId} and ${proxiedSiteShareUsageTable.day} = ${day}`);
    return row?.bytes ?? 0;
  },
  async add(shareId, owner, day, bytes) {
    const [row] = await db.insert(proxiedSiteShareUsageTable).values({ shareId, day, bytes, createdByUserId: owner })
      .onConflictDoUpdate({
        target: [proxiedSiteShareUsageTable.shareId, proxiedSiteShareUsageTable.day],
        set: { bytes: sql`${proxiedSiteShareUsageTable.bytes} + ${bytes}` },
      })
      .returning({ bytes: proxiedSiteShareUsageTable.bytes });
    return row?.bytes ?? bytes;
  },
};

export class GuestLimits {
  private readonly windows = new Map<string, Window>();
  private readonly streams = new Map<string, number>();
  private readonly usage = new Map<string, Usage>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly store: ShareUsageStore = databaseUsageStore,
  ) {}

  /** Count one request against `key`, allowing `limit` a minute. */
  hit(key: string, limit: number): LimitResult {
    const now = this.now();
    let window = this.windows.get(key);
    if (!window || now - window.start >= WINDOW_MS) {
      if (this.windows.size >= MAX_WINDOWS) this.prune(now);
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    if (window.count >= limit) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((window.start + WINDOW_MS - now) / 1000)) };
    }
    window.count += 1;
    return { ok: true };
  }

  /** A slot for one proxied stream of a share, or null when it has `max` open. Call the release once. */
  acquireStream(shareId: string, max: number): (() => void) | null {
    const open = this.streams.get(shareId) ?? 0;
    if (open >= max) return null;
    this.streams.set(shareId, open + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.streams.get(shareId) ?? 1) - 1;
      if (left <= 0) this.streams.delete(shareId);
      else this.streams.set(shareId, left);
    };
  }

  /** Whether the share has used its bytes for today (UTC). Reads the stored count once per day. */
  async overDailyBytes(shareId: string, owner: string, max: number): Promise<boolean> {
    const usage = await this.current(shareId, owner);
    return usage.bytes >= max;
  }

  /**
   * Count bytes on their way to a guest. False once the share has used its bytes
   * for today: the response or WebSocket delivering them ends there, so the cap
   * holds for one already open and not only for the next request.
   */
  countBytes(shareId: string, owner: string, bytes: number, max: number): boolean {
    const day = utcDay(this.now());
    let usage = this.usage.get(shareId);
    if (usage && usage.day === day) {
      usage.bytes += bytes;
    } else {
      // Not loaded yet (a request in flight across midnight): count from zero; the
      // stored row is added to, not replaced, so nothing is lost.
      usage = { day, bytes, flushed: 0, owner, loaded: false };
      this.usage.set(shareId, usage);
    }
    return usage.bytes < max;
  }

  /** Seconds until the next UTC midnight, when the daily count starts over. */
  secondsUntilReset(): number {
    const now = this.now();
    const next = new Date(now);
    next.setUTCHours(24, 0, 0, 0);
    return Math.max(1, Math.ceil((next.getTime() - now) / 1000));
  }

  /**
   * Write what each share used here since the last flush, and take the stored
   * total back: it includes what other processes delivered for the same share.
   */
  async flush(): Promise<void> {
    const today = utcDay(this.now());
    for (const [shareId, usage] of this.usage) {
      const delta = usage.bytes - usage.flushed;
      try {
        const stored = delta > 0
          ? await this.store.add(shareId, usage.owner, usage.day, delta)
          : usage.day === today ? await this.store.load(shareId, usage.day) : usage.flushed;
        // Bytes counted while the store was written are on top of the stored total.
        const sinceFlush = usage.bytes - usage.flushed - Math.max(0, delta);
        usage.flushed = stored;
        usage.bytes = stored + sinceFlush;
        usage.loaded = true;
      } catch {
        // Kept for the next flush.
      }
      if (usage.day !== today && usage.bytes === usage.flushed) this.usage.delete(shareId);
    }
  }

  private async current(shareId: string, owner: string): Promise<Usage> {
    const day = utcDay(this.now());
    const existing = this.usage.get(shareId);
    if (existing && existing.day === day && existing.loaded) return existing;
    const stored = await this.store.load(shareId, day);
    const after = this.usage.get(shareId);
    if (after && after.day === day) {
      if (!after.loaded) {
        // What was counted here and not yet stored is on top of the stored row.
        after.bytes = stored + (after.bytes - after.flushed);
        after.flushed = stored;
        after.loaded = true;
      }
      return after;
    }
    const usage = { day, bytes: stored, flushed: stored, owner, loaded: true };
    this.usage.set(shareId, usage);
    return usage;
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= WINDOW_MS) this.windows.delete(key);
    }
  }
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export const guestLimits = new GuestLimits();

let flushTimer: ReturnType<typeof setInterval> | null = null;

/** Flush the daily byte counts every minute. Safe to call more than once. */
export function startGuestUsageFlush(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => void guestLimits.flush(), WINDOW_MS);
  flushTimer.unref();
}

export async function stopGuestUsageFlush(): Promise<void> {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  await guestLimits.flush();
}

/**
 * The address to count a guest's link attempts by. Cloudflare's `cf-connecting-ip`
 * only when the request came through our edge (it carries the edge secret);
 * otherwise the socket's address.
 */
export function guestClientIp(request: { ip: string; headers: Record<string, string | string[] | undefined> }): string {
  const headers = request.headers as Parameters<typeof hasTrustedProxyEdgeSecret>[0] & Record<string, string | string[] | undefined>;
  if (hasTrustedProxyEdgeSecret(headers)) {
    const raw = headers["cf-connecting-ip"];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (value && value.length <= 64) return value;
  }
  return request.ip;
}
