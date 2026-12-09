import { readFile } from "node:fs/promises";
import type { Pool } from "pg";

/**
 * Test fixture for the browser repositories: the few pre-split tables the
 * browser tables hang off, then the checked-in migrations that built the
 * browser schema, the machine/Bud split (0075) and the machine soft delete
 * (0086). The tests run
 * against what a deploy produces, including its foreign keys and triggers.
 */

/** One migration's statements, with `"public".` pointed at the test schema. */
async function statements(file: string, schema: string): Promise<string[]> {
  const sql = await readFile(new URL(`../../drizzle/migrations/${file}`, import.meta.url), "utf8");
  return sql.replaceAll('"public".', `"${schema}".`).split("--> statement-breakpoint")
    .filter(statement => statement.trim());
}

export async function applyMigration(database: Pool, schema: string, file: string, only?: RegExp) {
  for (const statement of await statements(file, schema))
    if (!only || only.test(statement)) await database.query(statement);
}

/**
 * Run 0075 against a fixture that holds only some of the tables. A statement
 * that names a table or index the fixture lacks is skipped; every other
 * statement runs exactly as written, so a missing column, constraint or
 * trigger on a table the fixture does hold still fails the test.
 */
export async function applyMachineBudSplit(database: Pool, schema: string) {
  for (const statement of await statements("0075_fancy_hardball.sql", schema)) {
    const code = statement.replace(/^\s*--.*$/gm, "");
    const named = [...code.matchAll(
      /\b(?:ALTER TABLE|ALTER INDEX|DROP INDEX|UPDATE|DELETE FROM|INSERT INTO|FROM|JOIN|ON)\s+"([a-z0-9_]+)"/g,
    )].map(match => match[1]);
    const present = (await database.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
       where n.nspname=$1 and c.relname=any($2::text[])`, [schema, named],
    )).rows.map(row => row.relname);
    if (named.every(name => present.includes(name))) await database.query(statement);
  }
}

/**
 * Pre-split tables in the shape the browser migrations and 0075 expect: the
 * device table is still `bud`, and constraint names match the deployed ones.
 * `devices` are claimed daemons, each of which the split turns into a machine
 * plus a Bud holding a default grant to it.
 */
export async function createPreSplitSchema(database: Pool, schema: string,
  devices: { id: string; owner: string; tenant?: string; accent?: string }[]) {
  await database.query(`create schema ${schema}`);
  await database.query(`
    create table bud(bud_id text primary key,name text not null,display_name text,accent_color text,
      status text not null default 'offline',device_secret text,tenant_id text,created_by_user_id text,
      created_at timestamptz not null default now(),unique(bud_id,created_by_user_id));
    create table thread(thread_id uuid primary key,
      bud_id text not null constraint thread_bud_id_bud_bud_id_fk references bud(bud_id) on delete cascade,
      model_id text,deleted_at timestamptz,tenant_id text,created_by_user_id text,
      created_at timestamptz not null default now(),unique(thread_id,bud_id,created_by_user_id));
    create table message(message_id uuid primary key,thread_id uuid,created_by_user_id text,metadata jsonb);
    create table agent_invocation(id text primary key,thread_id uuid,bud_id text,created_by_user_id text,
      input_message_id uuid,turn_id text,model text,status text,fence integer,worker_id text,
      lease_expires_at timestamptz,cancel_requested_at timestamptz,reserves_thread boolean default true,
      unique(id,thread_id,bud_id,created_by_user_id),
      constraint agent_invocation_thread_owner_fk foreign key (thread_id,bud_id,created_by_user_id)
        references thread(thread_id,bud_id,created_by_user_id) on delete cascade,
      constraint agent_invocation_status_check check (status in ('pending','retry_wait','leased','waiting_for_bud',
        'waiting_for_model','running','waiting_for_user','succeeded','failed','canceled','expired','needs_review')));
    create table agent_invocation_action(id text primary key,invocation_id text,call_id text,fence integer,
      created_by_user_id text,status text,evidence jsonb,kind text default 'browser_request_handoff');`);
  for (const device of devices)
    await database.query(`insert into bud(bud_id,name,accent_color,device_secret,tenant_id,created_by_user_id)
      values($1,$1,$2,'secret',$3,$4)`, [device.id, device.accent ?? null, device.tenant ?? null, device.owner]);
  for (const file of ["0039_bud_browser.sql", "0040_browser_claim_retirement.sql", "0041_demonic_stephen_strange.sql",
    "0042_browser_state_notifications.sql", "0044_conscious_skaar.sql", "0045_lucky_makkari.sql",
    "0046_browser_override_cutover.sql", "0047_yielding_sabretooth.sql"])
    await applyMigration(database, schema, file);
  // 0049 is the thread feed. The split only re-homes its device-owner trigger.
  await applyMigration(database, schema, "0049_thread_change_publication.sql",
    /bud_thread_change_hint\(schema_name|bud_thread_owner_changed/);
  await applyMachineBudSplit(database, schema);
  // Machine removal is a soft delete; the browser repositories exclude removed machines.
  await applyMigration(database, schema, "0086_machine_soft_delete.sql");
}

/** The Bud the split made for a device's owner, found through its default grant. */
export async function budOfMachine(database: Pool, machine: string): Promise<string> {
  const { rows } = await database.query<{ bud_id: string }>(
    "select bud_id from bud_machine where machine_id=$1 and is_default", [machine]);
  if (rows.length !== 1) throw new Error(`expected one default grant for ${machine}`);
  return rows[0].bud_id;
}
