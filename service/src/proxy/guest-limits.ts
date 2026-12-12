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
/**
 * One share's bytes for one UTC day. `stored` is the stored total as last read or
 * written (every process's bytes); `pending` what was delivered here since and is
 * not stored yet; `writing` the part of that a flush is storing right now;
 * `loaded` whether `stored` has been read at all. What the share has used is the
 * three together (`used`), at every moment of a flush.
 */
type Usage = { shareId: string; day: string; owner: string; stored: number; pending: number; writing: number; loaded: boolean };

function used(usage: Usage): number {
  return usage.stored + usage.writing + usage.pending;
}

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
  /** By share and UTC day. */
  private readonly usage = new Map<string, Usage>();
  private turn: Promise<void> = Promise.resolve();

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

  /** Whether the share has used its bytes for today (UTC). Reads the stored count the first time each day. */
  async overDailyBytes(shareId: string, owner: string, max: number): Promise<boolean> {
    const usage = this.entry(shareId, owner, utcDay(this.now()));
    if (!usage.loaded) {
      // In turn with the flushes, never during one: a read that saw a write this
      // process was still waiting on would count those bytes twice (stored and
      // writing). A flush that wrote this entry first has loaded it.
      await this.inTurn(async () => {
        if (usage.loaded) return;
        usage.stored = await this.store.load(shareId, usage.day);
        usage.loaded = true;
      });
    }
    return used(usage) >= max;
  }

  /**
   * Count bytes on their way to a guest. False once the share has used its bytes
   * for today: the response or WebSocket delivering them ends there, so the cap
   * holds for one already open and not only for the next request.
   */
  countBytes(shareId: string, owner: string, bytes: number, max: number): boolean {
    // Counted against the day they are delivered on. An entry not read from the
    // store yet (a stream open across midnight) starts from zero; its bytes are
    // added to the stored row, so nothing is lost.
    const usage = this.entry(shareId, owner, utcDay(this.now()));
    usage.pending += bytes;
    return used(usage) < max;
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
   * One flush at a time: the timer's and the one at shutdown do not overlap.
   */
  flush(): Promise<void> {
    return this.inTurn(() => this.flushOnce());
  }

  /** One store operation at a time for this process: flushes and first reads of a day. */
  private inTurn(run: () => Promise<void>): Promise<void> {
    const result = this.turn.then(run);
    this.turn = result.catch(() => undefined);
    return result;
  }

  private async flushOnce(): Promise<void> {
    const today = utcDay(this.now());
    for (const [key, usage] of Array.from(this.usage)) {
      // Moved to `writing` for the write: still counted against the cap while the
      // store is slow, and stored once. Back to pending if the write fails. Bytes
      // counted meanwhile wait for the next flush.
      usage.writing = usage.pending;
      usage.pending = 0;
      try {
        if (usage.writing > 0) {
          const stored = await this.store.add(usage.shareId, usage.owner, usage.day, usage.writing);
          // In one step: the stored total now includes what was being written.
          usage.stored = stored;
          usage.writing = 0;
          usage.loaded = true;
        } else if (usage.day === today) {
          usage.stored = await this.store.load(usage.shareId, usage.day);
          usage.loaded = true;
        }
      } catch {
        usage.pending += usage.writing;
        usage.writing = 0;
      }
      // A past day's entry stays until everything counted on it is stored.
      if (usage.day !== today && usage.pending === 0) this.usage.delete(key);
    }
  }

  /** One entry per share and UTC day: a new day never replaces a day that still has bytes to store. */
  private entry(shareId: string, owner: string, day: string): Usage {
    const key = `${shareId}/${day}`;
    let usage = this.usage.get(key);
    if (!usage) {
      usage = { shareId, day, owner, stored: 0, pending: 0, writing: 0, loaded: false };
      this.usage.set(key, usage);
    }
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
