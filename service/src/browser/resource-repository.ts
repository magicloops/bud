import { publishInvocationChanges } from "../agent/invocation-timing.js";
import type { Pool, PoolClient } from "pg";
import { ulid } from "ulid";
import { pool } from "../db/client.js";
import { BrowserError } from "./repository.js";

export type BrowserResource = {
  id: string;
  machine_id: string;
  created_by_user_id: string;
  tenant_id: string | null;
  profile_generation: number;
  control_state: "agent" | "paused" | "human_private" | "resume_pending";
  private_content: boolean;
  control_epoch: number;
  control_session_id: string | null;
  override_id: string | null;
  override_viewer_id: string | null;
  override_carrier_id: string | null;
  override_expires_at: Date | null;
  ended_override_id: string | null;
  override_end_reason: string | null;
  revision: number;
  control_request_id: string | null;
  control_operation: "pause" | "acquire" | "end" | null;
  desired_state: "open" | "stop_pending" | "stopped" | "reset_pending";
  lifecycle_request_id: string | null;
  requested_by_user_id: string | null;
  retired_at: Date | null;
};

/**
 * Durable machine-wide intent and exact expiring human override; no page data.
 * Lock order: owned machine -> browser resource -> thread/invocation -> workspace.
 * Control/admission transactions use this same order.
 */
export class BrowserResourceRepository {
  constructor(private readonly database: Pool = pool) {}

  async get(owner: string, machine: string): Promise<BrowserResource | null> {
    return (await this.database.query<BrowserResource>(
      `select r.* from browser_resource r join machine b on b.machine_id=r.machine_id
       where r.machine_id=$1 and r.created_by_user_id=$2 and b.created_by_user_id=$2
       and b.deleted_at is null and r.retired_at is null`, [machine, owner],
    )).rows[0] ?? null;
  }

  /** The callback may lock workspace/invocation rows, but must not perform I/O. */
  async withLocked<T>(owner: string, machine: string,
    operation: (client: PoolClient, resource: BrowserResource) => Promise<T>,
    create = false): Promise<T> {
    const client = await this.database.connect();
    try {
      await client.query("begin");
      const owned = (await client.query<{tenant_id: string | null}>(
        // A removed machine has no browser: its resource was retired by the delete, and none is created again.
        "select tenant_id from machine where machine_id=$1 and created_by_user_id=$2 and deleted_at is null for update",
        [machine, owner],
      )).rows[0];
      if (!owned) throw new BrowserError("browser_not_found");
      // Never reuse another owner's resource/profile, even if ownership changed
      // while this service was down. Claim/unclaim must also retire proactively.
      await client.query(`update browser_resource set retired_at=now(),control_state='paused',
        control_epoch=control_epoch+1,revision=revision+1,updated_at=now()
        where machine_id=$1 and created_by_user_id<>$2 and retired_at is null`, [machine, owner]);
      let resource = (await client.query<BrowserResource>(
        "select * from browser_resource where machine_id=$1 and created_by_user_id=$2 and retired_at is null for update",
        [machine, owner],
      )).rows[0];
      if (!resource && create) resource = (await client.query<BrowserResource>(
        `insert into browser_resource(id,machine_id,created_by_user_id,tenant_id)
         values($1,$2,$3,$4) returning *`, [`managed_${ulid()}`, machine, owner, owned.tenant_id],
      )).rows[0];
      if (!resource) throw new BrowserError("browser_not_found");
      const result = await operation(client, resource);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  ensure(owner: string, machine: string): Promise<BrowserResource> {
    return this.withLocked(owner, machine, async (_client, resource) => resource, true);
  }

  /** Commit only daemon-confirmed runtime replacement against the captured authority. */
  acknowledgeRecovery(expected: BrowserResource, workspace: {id:string; generation:string}): Promise<BrowserResource> {
    return this.releaseAuthority(expected, true, workspace);
  }

  /** Call only for an acknowledged end from the exact captured carrier. */
  acknowledgeReturn(expected: BrowserResource): Promise<BrowserResource> {
    return this.releaseAuthority(expected, false);
  }

  private async releaseAuthority(expected: BrowserResource, restarted: boolean, workspace?: {id:string; generation:string}): Promise<BrowserResource> {
    const result = await this.withLocked(expected.created_by_user_id, expected.machine_id, async (client, resource) => {
      if (restarted) {
        this.revision(resource, expected.revision);
        if (resource.id !== expected.id || resource.control_epoch !== expected.control_epoch || resource.profile_generation !== expected.profile_generation || resource.desired_state !== "open")
          throw new BrowserError("browser_stale_acknowledgement");
      } else this.receipt(resource, expected, "control");
      if (!restarted && (resource.control_state !== "resume_pending" || resource.control_operation !== "end")) throw new BrowserError("browser_control_conflict");
      await this.lockThreads(client, resource);
      // Lock invocations before handoffs, matching cancellation and continuation.
      await client.query(`select i.id from agent_invocation i join browser_handoff h on h.invocation_id=i.id
        join browser_session s on s.id=h.session_id where s.browser_id=$1
        and h.created_by_user_id=$2 and i.created_by_user_id=$2 and h.status='pending'
        order by i.id for update of i`, [resource.id, resource.created_by_user_id]);
      if (workspace) {
        const ready = await client.query(`update browser_session s set state='ready',updated_at=now()
          from thread t where s.id=$1 and s.generation=$2 and s.browser_id=$3
          and s.created_by_user_id=$4 and s.desired_state='open' and s.closed_at is null
          and t.thread_id=s.thread_id and t.created_by_user_id=$4 and t.deleted_at is null returning s.id`,
          [workspace.id,workspace.generation,resource.id,resource.created_by_user_id]);
        if (!ready.rowCount) throw new BrowserError("browser_not_found");
      }
      await client.query(`update browser_handoff h set status=case when
          i.cancel_requested_at is null and i.status in ('running','waiting_for_user') and t.deleted_at is null
          and s.closed_at is null and s.desired_state='open' then 'returned' else 'canceled' end,
          returned_by_user_id=case when $3 then null else $2 end,resolution_reason=$4,resolved_at=now()
        from agent_invocation i,browser_session s,thread t where h.invocation_id=i.id
        and s.id=h.session_id and t.thread_id=s.thread_id and s.browser_id=$1
        and h.created_by_user_id=$2 and i.created_by_user_id=$2 and s.created_by_user_id=$2
        and t.created_by_user_id=$2 and h.status='pending' and (h.kind<>'agent' or h.override_id=$5)`, [resource.id, resource.created_by_user_id, restarted || resource.override_end_reason !== 'explicit_return', restarted ? 'runtime_replaced' : resource.override_end_reason,restarted ? resource.override_id ?? resource.ended_override_id : resource.ended_override_id]);
      await client.query(`update browser_handoff h
        set status=case when s.closed_at is null and s.desired_state='open' and t.deleted_at is null then 'returned' else 'canceled' end,
        returned_by_user_id=case when $3 then null else $2 end,resolution_reason=$4,resolved_at=now()
        from browser_session s,thread t where s.id=h.session_id and t.thread_id=s.thread_id and t.created_by_user_id=$2 and s.browser_id=$1
        and h.created_by_user_id=$2 and h.invocation_id is null and h.status='pending' and (h.kind<>'agent' or h.override_id=$5)`,
        [resource.id, resource.created_by_user_id, restarted || resource.override_end_reason !== "explicit_return", restarted ? "runtime_replaced" : resource.override_end_reason,restarted ? resource.override_id ?? resource.ended_override_id : resource.ended_override_id]);
      return (await client.query<BrowserResource>(`update browser_resource set control_state='agent',private_content=false,
        control_session_id=null,override_id=null,override_viewer_id=null,override_carrier_id=null,override_expires_at=null,control_epoch=control_epoch+$2,revision=revision+1,updated_at=now() where id=$1 returning *`, [resource.id, Number(restarted)])).rows[0];
    });
    publishInvocationChanges(this.database);
    return result;
  }

  /** A late failure must not pause a newer control decision. */
  async failControl(expected: BrowserResource): Promise<boolean> {
    const result = await this.database.query(`update browser_resource r set control_state='paused',
      revision=revision+1,updated_at=now() from machine b where r.id=$1 and r.machine_id=b.machine_id
      and r.created_by_user_id=$2 and b.created_by_user_id=$2 and r.revision=$3
      and r.control_epoch=$4 and r.control_request_id=$5 and r.retired_at is null`,
      [expected.id, expected.created_by_user_id, expected.revision, expected.control_epoch, expected.control_request_id]);
    return Boolean(result.rowCount);
  }

  /** Service recovery never clears private intent or claims that data was reset. */
  async recover(): Promise<void> {
    await this.database.query(`update browser_resource set control_state='paused',revision=revision+1,
      control_epoch=control_epoch+1,ended_override_id=coalesce(override_id,ended_override_id),override_id=null,override_viewer_id=null,override_carrier_id=null,override_expires_at=null,override_end_reason='service_restarted',updated_at=now() where retired_at is null and desired_state='open'
      and control_state in ('human_private','resume_pending','paused')`);
  }

  requestLifecycle(owner: string, machine: string, revision: number,
    operation: "stop" | "reset", confirmedReset = false): Promise<BrowserResource> {
    if (operation === "reset" && !confirmedReset) throw new BrowserError("browser_reset_confirmation_required");
    return this.withLocked(owner, machine, async (client, resource) => {
      this.revision(resource, revision);
      if (["stop_pending", "reset_pending"].includes(resource.desired_state))
        throw new BrowserError("browser_lifecycle_pending");
      return (await client.query<BrowserResource>(`update browser_resource set desired_state=$2,
        control_state='paused',control_epoch=control_epoch+1,revision=revision+1,
        override_id=null,override_viewer_id=null,override_carrier_id=null,override_expires_at=null,
        lifecycle_request_id=$3,requested_by_user_id=$4,updated_at=now() where id=$1 returning *`,
        [resource.id, operation === "reset" ? "reset_pending" : "stop_pending", ulid(), owner])).rows[0];
    });
  }

  /** Stop/reset completion is recorded only after owned-process/storage acknowledgement. */
  acknowledgeLifecycle(expected: BrowserResource): Promise<BrowserResource> {
    return this.withLocked(expected.created_by_user_id, expected.machine_id, async (client, resource) => {
      this.receipt(resource, expected, "lifecycle");
      if (!["stop_pending", "reset_pending"].includes(resource.desired_state))
        throw new BrowserError("browser_lifecycle_conflict");
      const reset = resource.desired_state === "reset_pending";
      await this.lockThreads(client, resource);
      await client.query(`select i.id from agent_invocation i join browser_handoff h on h.invocation_id=i.id
        join browser_session s on s.id=h.session_id where s.browser_id=$1
        and h.status='pending' order by i.id for update of i`, [resource.id]);
      await client.query(`update browser_session set desired_state='closed',state='closed',closed_at=now(),updated_at=now()
        where browser_id=$1 and closed_at is null`, [resource.id]);
      await client.query(`update browser_handoff h set status='canceled',resolved_at=now()
        from browser_session s where s.id=h.session_id and s.browser_id=$1 and h.status='pending'`, [resource.id]);
      return (await client.query<BrowserResource>(`update browser_resource set desired_state='stopped',
        profile_generation=profile_generation+$2,control_session_id=null,
        override_id=null,override_viewer_id=null,override_carrier_id=null,override_expires_at=null,
        private_content=case when $2=1 then false else private_content end,
        revision=revision+1,updated_at=now() where id=$1 returning *`, [resource.id, Number(reset)])).rows[0];
    });
  }

  private async lockThreads(client: PoolClient, resource: BrowserResource) {
    // Lock affected threads in stable order before invocation/workspace mutations.
    await client.query(`select t.thread_id from thread t where t.created_by_user_id=$2
      and exists (select 1 from browser_session s
        where s.thread_id=t.thread_id and s.machine_id=$1 and s.created_by_user_id=$2
        and s.browser_id=$3)
      order by t.thread_id for update of t`,
      [resource.machine_id, resource.created_by_user_id, resource.id]);
  }

  private revision(resource: BrowserResource, expected: number) {
    if (resource.revision !== expected) throw new BrowserError("browser_revision_conflict");
  }
  private receipt(resource: BrowserResource, expected: BrowserResource, kind: "control" | "lifecycle") {
    this.revision(resource, expected.revision);
    const field = kind === "control" ? "control_request_id" : "lifecycle_request_id";
    if (resource.id !== expected.id || resource.control_epoch !== expected.control_epoch ||
        !expected[field] || resource[field] !== expected[field] || resource.profile_generation !== expected.profile_generation)
      throw new BrowserError("browser_stale_acknowledgement");
  }
}
