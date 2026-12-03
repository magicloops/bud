import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "../config.js";
import * as schema from "../db/schema.js";
import { GoogleConnections } from "./connections.js";
import { encryptGoogleCredentials, type GoogleCredentials } from "./credentials.js";
import { serviceScopes } from "./config.js";
import { GoogleImportanceEvaluator } from "./importance.js";
import { googleFixture } from "./test-fixture.js";

// Exercise real SQL ownership, encrypted grant intersection and epoch checkpoints.
// No requests are sent to Google or a model provider.
test("importance read authorization remains owner/account/grant bound in PostgreSQL", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(config.databaseUrl).hostname));
  const namespace = `importance_test_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: config.databaseUrl, options: `-c search_path=${namespace}`, max: 1, connectionTimeoutMillis: 1500 });
  await pool.query(`create schema ${namespace}`);
  t.after(async () => { await pool.query(`drop schema ${namespace} cascade`); await pool.end(); });
  await pool.query("create table fixture_user(id text primary key); insert into fixture_user values ('alice'),('bob')");
  for (const migration of ["0070_google_connections.sql", "0071_google_drive_write_lease.sql", "0072_multiple_google_accounts.sql"]) {
    const text = await readFile(new URL(`../../drizzle/migrations/${migration}`, import.meta.url), "utf8");
    await pool.query(text.replaceAll('"auth"."user"', `"${namespace}"."fixture_user"`));
  }
  const database = drizzle(pool, { schema }), fixture = googleFixture(), key = randomBytes(32);
  const scopes = [...new Set([...serviceScopes("gmail", "read_only"), ...serviceScopes("calendar", "read_only")])];
  const data: GoogleCredentials = { tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh", expiry_date: Date.now() + 600_000 },
    serviceAccess: { gmail: "read_only", calendar: "read_only", drive: "none" } };
  const seal = (id: string, owner: string, value = data) => encryptGoogleCredentials(value, JSON.stringify([owner, id, fixture.config.clientId]), key);
  for (const [id, owner, email] of [["personal", "alice", "personal@example.com"], ["work", "alice", "work@example.com"], ["other", "bob", "other@example.com"]]) {
    await database.insert(schema.googleConnectionTable).values({ id, createdByUserId: owner, accountSubject: `subject-${id}`,
      accountEmail: email, oauthClientId: fixture.config.clientId, status: "connected", grantedScopes: scopes,
      encryptedCredentials: seal(id, owner), grantEpoch: 3 });
  }
  let providerCalls = 0;
  const synthetic: typeof fetch = async () => {
    providerCalls++;
    const body = "Please complete your project review before today's submission deadline.";
    return Response.json({ id: "message1", threadId: "thread1", labelIds: ["INBOX"], internalDate: String(Date.now() - 1000),
      payload: { mimeType: "text/plain", headers: [{ name: "From", value: "project@example.com" }],
        body: { data: Buffer.from(body).toString("base64url"), size: Buffer.byteLength(body) } } });
  };
  const manager = new GoogleConnections(fixture.config, database, () => key, undefined, synthetic);
  await assert.rejects(manager.readAuthorization("bob", "personal", "gmail"), /google_not_found/);
  await assert.rejects(manager.readAuthorization("alice", "other", "calendar"), /google_not_found/);
  await assert.rejects(manager.readAuthorization("alice", "missing", "gmail"), /google_not_found/);
  assert.deepEqual(await manager.readAuthorization("alice", "personal", "gmail"),
    { connection_id: "personal", email: "personal@example.com", grant_epoch: 3 });
  assert.deepEqual(await manager.readAuthorization("alice", "work", "calendar", 3),
    { connection_id: "work", email: "work@example.com", grant_epoch: 3 });
  await assert.rejects(manager.readAuthorization("alice", "personal", "drive"), /google_drive_permissions_required/);
  await assert.rejects(manager.readAuthorization("alice", "personal", "gmail", 2), /google_connection_changed/);
  assert.equal(providerCalls, 0);

  // A refresh can narrow provider scopes without changing the grant epoch.
  await pool.query("update google_connection set granted_scopes=$1 where id='personal'", [serviceScopes("calendar", "read_only")]);
  await assert.rejects(manager.readAuthorization("alice", "personal", "gmail", 3), /google_gmail_permissions_required/);
  await pool.query("update google_connection set granted_scopes=$1 where id='personal'", [scopes]);
  const revoked: GoogleCredentials = { ...data, serviceAccess: { ...data.serviceAccess!, gmail: "none" } };
  await pool.query("update google_connection set encrypted_credentials=$1 where id='personal'", [seal("personal", "alice", revoked)]);
  await assert.rejects(manager.readAuthorization("alice", "personal", "gmail", 3), /google_gmail_permissions_required/);
  await pool.query("update google_connection set encrypted_credentials=$1 where id='personal'", [seal("personal", "alice")]);

  let classificationCalls = 0;
  const request = { connection_id: "personal", service: "gmail", message_id: "message1" };
  const evaluator = new GoogleImportanceEvaluator(manager, async input => {
    classificationCalls++;
    assert.equal(input.account_email, "personal@example.com");
    assert.equal(JSON.stringify(input).includes("fixture-access"), false);
    // The read completed, but the owner revokes the grant while the model works.
    await manager.revokeService("alice", "personal", "gmail");
    return { status: "classified", importance: "high", directly_relevant: true, attention: "action_required", notify: true,
      summary: "Project review is due today.", reason: "A concrete deadline requires action." };
  });
  await assert.rejects(evaluator.evaluate("bob", request, new AbortController().signal), /google_not_found/);
  assert.equal(providerCalls, 0); assert.equal(classificationCalls, 0);
  await assert.rejects(evaluator.evaluate("alice", request, new AbortController().signal), /google_gmail_permissions_required/);
  assert.equal(providerCalls, 1); assert.equal(classificationCalls, 1);
  assert.equal((await manager.readAuthorization("alice", "work", "gmail", 3)).email, "work@example.com");

  // Regranted access has a newer epoch, so it cannot publish an old assessment.
  await pool.query("update google_connection set encrypted_credentials=$1,grant_epoch=grant_epoch+1 where id='personal'", [seal("personal", "alice")]);
  await assert.rejects(manager.readAuthorization("alice", "personal", "gmail", 3), /google_connection_changed/);
  await manager.disconnect("alice", "personal");
  await assert.rejects(manager.readAuthorization("alice", "personal", "gmail"), /google_not_found/);
  assert.equal((await manager.readAuthorization("bob", "other", "gmail", 3)).email, "other@example.com");
});
