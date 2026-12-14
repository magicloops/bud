import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Fastify from "fastify";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { config } from "../config.js";
import * as s from "../db/schema.js";
import { BudAccess, budReadVersion } from "./bud-access.js";
import { registerPersonalDataRoutes } from "./routes.js";

test("0096 preserves service grants, isolates Buds, and binds each machine approval to the reviewed grant", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.databaseUrl).hostname));
  const namespace = "bud_access_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: config.databaseUrl, options: "-c search_path=" + namespace });
  const db = drizzle(pool, { schema: s });
  const app = Fastify();
  t.after(async () => {
    await app.close();
    try { await pool.query("drop schema " + namespace + " cascade"); } finally { await pool.end(); }
  });
  await pool.query("create schema " + namespace);
  for (const table of ["bud", "machine", "bud_machine", "agent_data_grant", "agent_data_grant_history",
    "data_access_log", "data_source_setting", "data_owner_state", "data_source_request", "automation",
    "automation_revision", "proxied_site_share"]) {
    await pool.query(`create table ${table} (like public.${table} including all)`);
  }
  await pool.query("alter table bud_machine drop column grant_id");
  for (const name of ["request_id", "channel", "bud_id", "machine_id", "invocation_id", "terminal_session_id", "automation_ids"])
    await pool.query("alter table data_access_log drop column " + name);
  const owner = "alice", budId = "original", tenantId = "tenant";
  const common = { createdByUserId: owner, tenantId };
  await db.insert(s.budTable).values([{ ...common, budId, name: "Original" }, { budId: "foreign", name: "Other", createdByUserId: "bob" }]);
  await db.insert(s.agentDataGrantTable).values({ ...common, version: 7, scopes: ["contacts.read"], updatedByUserId: owner });
  await db.insert(s.dataSourceSettingTable).values({ ...common, source: "contacts", enabled: true, changedBy: "web" });
  await pool.query("insert into bud_machine (created_by_user_id, bud_id, machine_id, is_default) values ('alice','original','one',true)");
  await pool.query("insert into data_access_log (id,created_by_user_id,actor_kind,actor_ref,source,operation,outcome) values ('old','alice','agent','a','contacts','contacts_search','ok')");
  const migration = await readFile(new URL("../../drizzle/migrations/0096_bud_data_access.sql", import.meta.url), "utf8");
  await pool.query(migration.replaceAll('"public".', ""));
  const upgrade = await readFile(new URL("../../drizzle/migrations/0098_cli_location_places.sql", import.meta.url), "utf8");
  for (const stmt of upgrade.split("--> statement-breakpoint")) if (stmt.trim().startsWith('ALTER TABLE "bud_data_')) await pool.query(stmt);
  assert.equal((await db.select().from(s.dataAccessLogTable))[0].channel, null);
  const access = new BudAccess(db);
  await registerPersonalDataRoutes(app, {
    budAccess: access,
    authenticate: async req => req.headers.authorization ? { userId: owner } : null,
    repository: { persist: async () => { throw new Error("unused"); }, status: async () => ({}) },
  });
  const url = "/api/data/bud-access", headers = { authorization: "Bearer fixture" };
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url: url + "?bud_id=foreign", headers })).statusCode, 404);
  assert.equal((await app.inject({ url, headers })).json().items.length, 3);
  const read = (machine?: string, id = budId) => budReadVersion(db, owner, id, "contacts", machine);
  assert.equal(await read(), null, "Contacts requires review after the CLI cutover");
  assert.equal(await read("one"), null);
  const review = async () => (await access.list(owner, budId)).items.find(i => i.source === "contacts")!;
  const item = await review();
  assert.ok(item.legacy);
  assert.equal(item.machines.length, 0);
  await db.insert(s.machineTable).values(["one", "two"].map(machineId => ({ ...common, machineId, name: machineId, arch: "test", os: "test" })));
  await db.insert(s.budTable).values({ ...common, budId: "clone", name: "Clone", clonedFromBudId: budId });
  await db.insert(s.budMachineTable).values([{ ...common, budId: "clone", machineId: "one" }, { ...common, budId, machineId: "two" }]);
  const initial = await review();
  const one = initial.machines.find(m => m.is_default)!;
  const choice = { bud_id: budId, source: "contacts", review: initial.review, allowed: true, grant_ids: [one.grant_id] };
  await assert.rejects(access.save(owner, { decisions: [{ ...choice, grant_ids: [] }] }), { code: "grant_conflict" });
  await assert.rejects(access.save("bob", { decisions: [choice] }), { code: "not_found" });
  const save = () => app.inject({ method: "PUT", url, headers, payload: { decisions: [choice] } });
  assert.deepEqual((await Promise.all([save(), save()])).map(r => r.statusCode).sort(), [200, 409]);
  assert.equal(await read("two"), null);
  assert.equal(await read("one", "clone"), null);
  assert.equal(await read(undefined, "clone"), null);
  const link = (id: string) => and(eq(s.budMachineTable.budId, budId), eq(s.budMachineTable.machineId, id));
  await db.update(s.budMachineTable).set({ isDefault: false }).where(link("one"));
  await db.update(s.budMachineTable).set({ isDefault: true }).where(link("two"));
  assert.ok(await read("one"));
  assert.equal(await read("two"), null);
  const opened = await review();
  assert.deepEqual(opened.machines.filter(m => m.selected).map(m => m.machine_id), ["one"]);
  await db.delete(s.budMachineTable).where(link("one"));
  assert.equal((await db.select().from(s.budDataMachineTable)).length, 0);
  await db.insert(s.budMachineTable).values({ ...common, budId, machineId: "one" });
  assert.equal(await read("one"), null);
  await assert.rejects(access.save(owner, { decisions: [{ ...choice, review: opened.review }] }), { code: "grant_conflict" });
  const current = await review();
  await access.save(owner, { decisions: [{ ...choice, review: current.review, grant_ids: current.machines.map(m => m.grant_id) }] });
  assert.ok(await read("one"));
  assert.ok(await read("two"));
  await access.save(owner, { decisions: [{ ...choice, review: (await review()).review, allowed: false, grant_ids: [] }] });
  assert.equal(await read(), null);
  assert.equal((await access.list(owner)).grant.version, 7);
  const history = await db.select().from(s.budDataDecisionTable);
  assert.equal(history.length, 3);
  const location = async () => (await access.list(owner, budId)).items.find(i => i.source === "location")!;
  const decision = async () => ({ ...choice, source: "location", review: (await location()).review, grant_ids: [current.machines[0].grant_id] });
  await access.save(owner, { decisions: [await decision()] });
  assert.equal((await location()).can_save_places, false);
  await access.save(owner, { decisions: [{ ...await decision(), can_save_places: true }] });
  assert.equal((await location()).can_save_places, true);
  await assert.rejects(access.save(owner, { decisions: [{ ...choice, review: (await review()).review, can_save_places: true }] }));
  await access.save(owner, { decisions: [{ ...await decision(), allowed: false, grant_ids: [] }] });
  assert.equal((await location()).can_save_places, false);
  assert.ok(history.every(r => r.createdByUserId === owner && r.decidedByUserId === owner && r.tenantId === tenantId));
});
