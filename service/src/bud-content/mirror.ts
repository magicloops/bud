import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { config } from "../config.js";
import { db, type Database } from "../db/client.js";
import { getBudRepository, type BudRepository } from "./index.js";
import { parseSkill } from "./skill.js";

type SessionTracker = { machineId: string; transportSessionId?: string };

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const revision = z.string().regex(/^[0-9a-f]{40}$/);
const report = z.object({
  set_id: z.string().uuid(), bud_id: z.string(), state: z.enum(["ready", "failed"]),
  held: z.array(revision), current: revision.nullable(),
  unmet: z.record(z.record(z.array(z.string().max(64)).max(32))),
  error: z.enum(["download_failed", "ticket_expired", "digest_mismatch", "invalid_manifest", "io_error"]).optional(),
});

export type Snapshot = {
  manifest: Buffer;
  files: { path: string; size: number; sha256: string; executable: boolean }[];
  objects: Map<string, Buffer>;
};
const cache = new Map<string, Snapshot>();
let cachedBytes = 0;

// A repository is append-only. Only cache immutable bytes, never access decisions.
export async function snapshot(repository: BudRepository, budId: string, commit: string): Promise<Snapshot> {
  const key = JSON.stringify([budId, commit]);
  const cached = cache.get(key);
  if (cached) return cached;
  const listing = await repository.listFiles(budId, commit);
  const contents = await repository.readFiles(budId, () => true, commit);
  const objects = new Map<string, Buffer>();
  const skills: { name: string; requires: string[] }[] = [];
  const files = listing.map(({ path, mode }) => {
    const text = contents.get(path)!;
    const bytes = Buffer.from(text);
    const sha256 = hash(bytes);
    objects.set(sha256, bytes);
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (match) {
      try {
        const skill = parseSkill(text, match[1]!);
        skills.push({ name: skill.name, requires: skill.requires ?? [] });
      } catch { /* Invalid historical skills are readable but cannot be loaded. */ }
    }
    return { path, sha256, size: bytes.length, executable: mode === "100755" };
  });
  const manifest = Buffer.from(JSON.stringify({ bud_id: budId, commit, files, skills }));
  const bytes = (item: Snapshot) => [...item.objects.values()].reduce((n, b) => n + b.length, item.manifest.length);
  const item = { manifest, files, objects };
  if (!cache.has(key)) {
    cache.set(key, item);
    cachedBytes += bytes(item);
    while (cache.size > 1 && cachedBytes > 32 * 1024 * 1024) {
      const oldest = cache.keys().next().value!;
      cachedBytes -= bytes(cache.get(oldest)!);
      cache.delete(oldest);
    }
  }
  return item;
}

// A fresh per-grant sync key lives only in the database until acknowledgement.
// Any replica can validate a ticket. Revocation and a new sync invalidate it.
function sign(key: string, machine: string, bud: string, commit: string, expires: number) {
  return createHmac("sha256", key).update(JSON.stringify([machine, bud, commit, expires])).digest("base64url");
}
const newest = (machine: string) => sql`(select case when status='active' and closed_at is null then transport_session_id end
  from transport_session where machine_id=${machine} and transport_kind in ('websocket','h2_grpc')
  order by connected_at desc, transport_session_id desc limit 1)`;

export function registerMirrorRoutes(server: FastifyInstance, database = db, repository = getBudRepository) {
  for (const suffix of ["manifest", "files/:digest"]) {
    server.get("/api/machine-mirror/:bud/:commit/" + suffix, async (request, reply) => {
      const { bud, commit, digest } = request.params as { bud: string; commit: string; digest?: string };
      const deny = () => reply.code(404).send({ error: "not_found" });
      const match = /^Bearer ([\w-]{1,512})\.(\d{13})\.([\w-]{43})$/.exec(request.headers.authorization ?? "");
      if (!match || !revision.safeParse(commit).success || Number(match[2]) <= Date.now() ||
        (digest && !/^[a-f0-9]{64}$/.test(digest))) return deny();
      const machine = Buffer.from(match[1]!, "base64url").toString();
      if (!/^[\w-]+$/.test(machine)) return deny();
      const grant = async () => (await database.execute<{ secret: string }>(sql`
        select g.mirror->>'sync_key' as secret from bud_machine g
        join machine m on m.machine_id=g.machine_id and m.created_by_user_id=g.created_by_user_id
        join bud b on b.bud_id=g.bud_id and b.created_by_user_id=g.created_by_user_id
        where g.machine_id=${machine} and g.bud_id=${bud} and m.deleted_at is null and b.deleted_at is null
        and g.mirror->>'transport'=${newest(machine)} and g.mirror->>'state'='syncing'`)).rows[0]?.secret;
      const key = await grant();
      if (!key || !timingSafeEqual(Buffer.from(match[3]!), Buffer.from(sign(key, machine, bud, commit, Number(match[2]))))) return deny();
      const item = await snapshot(repository(), bud, commit);
      const bytes = digest ? item.objects.get(digest) : item.manifest;
      if (!bytes || Date.now() >= Number(match[2]) || await grant() !== key) return deny();
      return reply.header("cache-control", "private, no-store").type("application/octet-stream").send(bytes);
    });
  }
}

type Desired = { bud_id: string; head: string | null; holds: string[]; granted: string };
type Pending = { current: string | null; keep: string[]; key: string };
export class MirrorSync {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private signature = "";
  private retry = 0;
  private failed = false;
  private setId = "";
  private pending = new Map<string, Pending>();

  constructor(private machine: string, private transport: string, private current: () => boolean,
    private send: (body: Record<string, unknown>) => Promise<void>, private database: Database = db,
    private repository = getBudRepository) {}

  start(): void {
    const run = () => void this.refresh().catch(() => { this.signature = ""; });
    this.timer = setInterval(run, 3000);
    this.timer.unref();
    run();
  }

  stop(): void {
    clearInterval(this.timer);
    this.current = () => false;
  }

  async refresh(): Promise<void> {
    if (this.busy || !this.current()) return;
    this.busy = true;
    try {
      // One small desired-state query catches changes from other service processes,
      // including grants removed while this machine was offline.
      const desired = async () => (await this.database.execute<Desired>(sql`
        select g.bud_id,b.content_commit as head,g.created_at::text as granted,
        array(select distinct h.commit from bud_commit_hold h join thread t on t.thread_id=h.thread_id
          and t.bud_id=h.bud_id and t.created_by_user_id=h.created_by_user_id and t.deleted_at is null
          where h.bud_id=b.bud_id and h.created_by_user_id=g.created_by_user_id
          and (h.last_used_at>now()-interval '24 hours' or exists(select 1 from agent_invocation i where
            i.thread_id=t.thread_id and i.status='running' and i.lease_expires_at>now())) order by h.commit) as holds
        from bud_machine g join bud b on b.bud_id=g.bud_id and b.created_by_user_id=g.created_by_user_id
        join machine m on m.machine_id=g.machine_id and m.created_by_user_id=g.created_by_user_id
        where g.machine_id=${this.machine} and m.deleted_at is null and b.deleted_at is null
        order by g.bud_id`)).rows;
      const rows = await desired();
      const signature = JSON.stringify(rows);
      if (signature === this.signature && Date.now() < this.retry) return;
      const setId = randomUUID();
      const pending = new Map<string, Pending>();
      const buds = [];
      for (const { bud_id, head, holds } of rows) {
        const key = randomBytes(32).toString("hex");
        try {
          const repo = head ? this.repository() : undefined;
          const latest = repo ? (await repo.log(bud_id, {limit: 1}))[0] : null;
          if (head && latest?.commit !== head) return;
          const keep = [...new Set([head, latest?.parent, ...holds].filter((v): v is string => !!v))];
          const commits = [];
          for (const commit of keep) {
            const { manifest } = await snapshot(repo!, bud_id, commit);
            const exp = Date.now() + 900_000;
            const base = new URL("/api/machine-mirror/" + encodeURIComponent(bud_id) + "/" + commit + "/", config.betterAuthUrl);
            commits.push({ commit, manifest_sha256: hash(manifest), manifest_size: manifest.length,
              manifest_url: base.href + "manifest", files_url: base.href + "files/",
              ticket: [Buffer.from(this.machine).toString("base64url"), exp, sign(key, this.machine, bud_id, commit, exp)].join("."),
              ticket_expires_at: exp });
          }
          pending.set(bud_id, {current: head, keep, key});
          buds.push({bud_id, current: head, keep, commits});
        } catch {
          // Keep this Bud's last good tree without blocking cleanup of revoked grants.
          pending.set(bud_id, {current:head, keep:[], key});
          buds.push({bud_id,current:head,keep:[],commits:[],unavailable:true});
        }
      }
      if (!this.current() || JSON.stringify(await desired()) !== signature) return;
      const active = await this.database.transaction(async tx => {
        if (!(await tx.execute(sql`select 1 where ${newest(this.machine)}=${this.transport}`)).rows.length) return false;
        for (const [bud, item] of pending) {
          const mirror = { state: "syncing", current: null, held: [], unmet: {}, transport: this.transport,
            reported_at: new Date().toISOString(), sync_key: item.key };
          await tx.execute(sql`update bud_machine set mirror=${JSON.stringify(mirror)}::jsonb
            where machine_id=${this.machine} and bud_id=${bud} and ${newest(this.machine)}=${this.transport}`);
        }
        return true;
      });
      if (!active || !this.current()) return;
      this.setId = setId;
      this.pending = pending;
      this.failed = false;
      this.signature = signature;
      this.retry = Date.now() + (pending.size ? 300_000 : 3600_000);
      await this.send({set_id: setId, complete: true, buds});
    } finally { this.busy = false; }
  }

  async receive(raw: unknown): Promise<void> {
    const parsed = report.safeParse(raw);
    if (!parsed.success || !this.current()) return;
    const {set_id, bud_id, state, current, held, unmet, error} = parsed.data;
    const expected = this.pending.get(bud_id);
    if (set_id !== this.setId || !expected) return;
    if (state === "ready" && ((current && !held.includes(current)) || current !== expected.current || held.length !== expected.keep.length ||
        !expected.keep.every(sha => held.includes(sha) && Object.hasOwn(unmet, sha)))) return;
    const data = {state, current, held, unmet, error, transport: this.transport, reported_at: new Date().toISOString()};
    await this.database.execute(sql`update bud_machine set mirror=${JSON.stringify(data)}::jsonb
      where machine_id=${this.machine} and bud_id=${bud_id} and mirror->>'sync_key'=${expected.key}
      and ${newest(this.machine)}=${this.transport}`);
    if (set_id !== this.setId) return;
    this.pending.delete(bud_id);
    if (state === "failed") this.failed = true;
    if (!this.pending.size) this.retry = Date.now() + (this.failed ? 15_000 : 3600_000);
  }
}

const watches = new WeakMap<SessionTracker, MirrorSync>();
export function startMirror(tracker: SessionTracker, current: () => boolean, send: (body: Record<string, unknown>) => Promise<void>): void {
  if (!tracker.transportSessionId) return;
  stopMirror(tracker);
  const sync = new MirrorSync(tracker.machineId, tracker.transportSessionId, current, send);
  watches.set(tracker, sync);
  sync.start();
}
export function stopMirror(tracker: SessionTracker): void {
  watches.get(tracker)?.stop();
  watches.delete(tracker);
}
export function receiveMirror(tracker: SessionTracker, raw: unknown) {
  return watches.get(tracker)?.receive(raw);
}
