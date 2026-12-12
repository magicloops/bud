import { z } from "zod";
import type { MachineId } from "../db/schema.js";

export const MAX_ENDPOINTS = 32;
export const STALE_MS = 45_000;
export const RETIRE_MS = 30 * 86_400_000;
const state = z.enum(["running", "stopped", "unknown"]);
export type Availability = z.infer<typeof state>;
const observation = z
  .object({
    target_host: z.enum(["localhost", "127.0.0.1", "::1"]),
    target_port: z.number().int().min(1).max(65535),
    registration: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    verified: z.boolean().optional(),
    state,
    ipv4: state.nullable(),
    ipv6: state.nullable(),
  })
  .strict()
  .refine((row) => {
    if (row.verified && (!row.registration || row.state !== "running")) return false;
    if (row.target_host === "::1" && row.ipv4 !== null) return false;
    if (row.target_host === "127.0.0.1" && row.ipv6 !== null) return false;
    const answers = [row.ipv4, row.ipv6].filter((answer) => answer !== null);
    return (
      row.state ===
      (answers.includes("running") ? "running" : !answers.length || answers.includes("unknown") ? "unknown" : "stopped")
    );
  });
export type Observation = z.infer<typeof observation>;
const report = z.object({
  watch_id: z.string().min(1).max(64),
  sequence: z.number().int().positive().safe(),
  snapshot: z.boolean(),
  listeners: z.array(observation).min(1).max(MAX_ENDPOINTS),
});

export type Endpoint = { target_host: string; target_port: number; app_id?: string; generation?: number };
const key = (e: Endpoint) => JSON.stringify([e.target_host, e.target_port]);

// Only consecutive, fresh samples on one watch can add stopped time.
export function stoppedTime(
  previous: { watchId: string; state: Availability; reportedAt: Date; stoppedMs: number } | undefined,
  watchId: string,
  next: Availability,
  now: number,
): number {
  if (!previous || next === "running") return 0;
  const elapsed = now - previous.reportedAt.getTime();
  const count =
    previous.watchId === watchId &&
    previous.state === "stopped" &&
    next === "stopped" &&
    elapsed > 0 &&
    elapsed <= STALE_MS;
  return previous.stoppedMs + (count ? elapsed : 0);
}

export class ListenerState {
  private readonly expected: Set<string>;
  private sequence = 0;
  lastSnapshot = 0;
  private readonly samples = new Map<string, { at: number; state: Availability; entry: Observation }>();

  constructor(
    readonly id: string,
    readonly endpoints: Endpoint[],
    readonly identity = false,
  ) {
    this.expected = new Set(endpoints.map(key));
  }

  read(endpoint: Endpoint, now: number): Availability {
    const sample = this.samples.get(key(endpoint));
    return sample && sample.at <= now && now - sample.at <= STALE_MS ? sample.state : "unknown";
  }

  evidence(endpoint: Endpoint, now: number) {
    const sample = this.samples.get(key(endpoint));
    if (!this.identity || !sample || now < sample.at || now - sample.at > STALE_MS) return null;
    const target = this.endpoints.find((e) => key(e) === key(endpoint));
    return { ...sample.entry, watch_id: this.id, app_id: target?.app_id, generation: target?.generation };
  }

  isCurrentStop(entry: Observation, at: number): boolean {
    const sample = this.samples.get(key(entry));
    return sample?.at === at && sample.state === "stopped";
  }

  accept(raw: unknown, now: number): Observation[] | "resync" | null {
    const parsed = report.safeParse(raw);
    if (!parsed.success) return null;
    const { watch_id, sequence, snapshot, listeners } = parsed.data;
    if (watch_id !== this.id || sequence <= this.sequence) return null;
    const keys = new Set(listeners.map(key));
    if (keys.size !== listeners.length || listeners.some((entry) => !this.expected.has(key(entry)))) return null;
    if (
      sequence !== this.sequence + 1 ||
      (!this.sequence && !snapshot) ||
      (snapshot && keys.size !== this.expected.size)
    ) {
      this.samples.clear();
      return "resync";
    }
    this.sequence = sequence;
    if (snapshot) this.lastSnapshot = now;
    for (const item of listeners) this.samples.set(key(item), { at: now, state: item.state, entry: item });
    return listeners;
  }
}

// This process owns the authenticated control sessions. Never read persisted
// availability to decide whether a guest may enter after a restart.
type Source = { owner: string; state: ListenerState; current: () => boolean };
const sources = new Map<MachineId, Source>();
export function publishListenerState(machineId: MachineId, source: Source): () => void {
  sources.set(machineId, source);
  return () => {
    if (sources.get(machineId) === source) sources.delete(machineId);
  };
}

export function listenerState(site: {
  machineId: MachineId;
  createdByUserId: string | null;
  targetHost: string;
  targetPort: number;
}): Availability {
  const source = sources.get(site.machineId);
  if (!source || !source.current() || source.owner !== site.createdByUserId) return "unknown";
  return source.state.read({ target_host: site.targetHost, target_port: site.targetPort }, Date.now());
}

type Destination = {
  machineId: MachineId;
  createdByUserId: string | null;
  targetHost: string;
  targetPort: number;
};
type Binding = { appId: string | null; appGeneration: number | null };
export type BoundSite = Destination & Binding & { registration: string | null };
export function sameBinding(a: Binding, b: Binding) {
  return a.appId === b.appId && a.appGeneration === b.appGeneration;
}
const blocked = new Map<string, number>();
const destinationKey = (site: Destination) =>
  JSON.stringify([site.createdByUserId, site.machineId, site.targetHost, site.targetPort]);

export function blockIdentity(owner: string, machineId: MachineId, endpoint: Endpoint) {
  const id = destinationKey({ createdByUserId: owner, machineId, targetHost: endpoint.target_host, targetPort: endpoint.target_port });
  blocked.set(id, (blocked.get(id) ?? 0) + 1);
  return () => {
    const count = blocked.get(id) ?? 0;
    if (count <= 1) blocked.delete(id);
    else blocked.set(id, count - 1);
  };
}

export function evidence(site: Destination) {
  if (blocked.has(destinationKey(site))) return null;
  const source = sources.get(site.machineId);
  if (!source?.current() || source.owner !== site.createdByUserId) return null;
  return source.state.evidence({ target_host: site.targetHost, target_port: site.targetPort }, Date.now());
}
export function appBinding(site: BoundSite) {
  const sample = evidence(site);
  if (
    !site.appId ||
    !sample?.verified ||
    sample.app_id !== site.appId ||
    sample.generation !== site.appGeneration ||
    sample.registration !== site.registration
  )
    return null;
  return {
    watch_id: sample.watch_id,
    registration: sample.registration,
    app_id: site.appId,
    generation: site.appGeneration,
  };
}
export function permitsIdentity(site: BoundSite): boolean {
  if (blocked.has(destinationKey(site))) return false;
  if (site.appId) return !!appBinding(site);
  const sample = evidence(site);
  return !sample?.registration && sample?.verified === undefined && !sample?.app_id;
}
