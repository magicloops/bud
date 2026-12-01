import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {applyMigration} from './pre-split-fixture.test-helper.js';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool, type PoolClient} from 'pg';
import {config} from '../config.js';
import {BrowserStateEvents, type BrowserStateHint} from './state-events.js';

test('committed changes reach separate service listeners; rollback and sequence/heartbeat writes stay quiet', {
  skip: process.env.BUD_DATA_DB_TEST !== '1',
}, async t => {
  assert.ok(['localhost','127.0.0.1'].includes(new URL(config.databaseUrl).hostname));
  const schema = `browser_state_${randomUUID().replaceAll('-','')}`;
  const options = {connectionString:config.databaseUrl, options:`-c search_path=${schema}`, max:4};
  const writer = new Pool(options), reader = new Pool(options), second = new Pool(options);
  let listenerClient: PoolClient | undefined;
  reader.on('connect', client => { listenerClient = client; });
  const events = new BrowserStateEvents(reader), other = new BrowserStateEvents(second);
  t.after(async () => {
    await events.close(); await other.close(); await reader.end(); await second.end();
    await writer.query(`drop schema ${schema} cascade`); await writer.end();
  });
  await writer.query(`create schema ${schema}`);
  // Minimal rows exercise the exact trigger SQL independently of application emitters.
  for (const table of ['machine','thread','browser_resource','browser_session','browser_handoff'])
    await writer.query(`create table ${table}(machine_id text, thread_id text, created_by_user_id text,
      state text, status text, control_state text, revision int, sequence int, last_seen_at timestamptz,
      id text, bud_id text, session_id text)`);
  await writer.query('create table bud_machine(bud_id text, machine_id text)');
  // The hint function and its five triggers as the machine/Bud split left them.
  await applyMigration(writer, schema, '0072_fancy_hardball.sql', /CREATE (OR REPLACE FUNCTION|TRIGGER) "browser_state_/);
  await events.ready(); await other.ready();
  const seen:BrowserStateHint[] = [], remote:BrowserStateHint[] = [];
  let losses = 0;
  events.subscribe(h => seen.push(h), () => { losses++; }); other.subscribe(h => remote.push(h), () => {});
  const c = await writer.connect();
  await c.query('begin');
  await c.query("insert into browser_session(id,machine_id,thread_id,created_by_user_id,state) values('session','machine','thread','alice','ready')");
  await delay(30); assert.equal(seen.length,0);
  await c.query('commit');
  for (let n=0; n<50 && !seen.length; n++) await delay(10);
  assert.equal(seen.length,1); assert.deepEqual(remote,seen);
  assert.deepEqual(seen[0],{schema,machine_id:'machine',thread_id:'thread'});
  await c.query('begin');
  await c.query("update browser_session set state='closed'");
  await c.query('rollback');
  await c.query('update browser_session set sequence=2,last_seen_at=now()');
  await delay(40); assert.equal(seen.length,1);
  await c.query("insert into browser_resource values('machine',null,'alice',null,null,'paused',1)");
  for (let n=0;n<50 && seen.length<2;n++) await delay(10);
  assert.equal(seen[1].thread_id,null,'resource transitions reach all threads');
  await c.query("update browser_session set created_by_user_id='bob'");
  for (let n=0;n<50 && seen.length<3;n++) await delay(10);
  assert.equal(seen.length,3,'owner changes invalidate without leaking identity');
  assert.equal(JSON.stringify(seen).includes('alice'),false);
  // Upgrade an existing paused resource, then exercise acquisition versus renewal hints.
  await c.query(`alter table browser_resource add column retired_at timestamptz,
    add column desired_state text default 'open', add column control_epoch int default 1,
    add column override_id text, add column override_expires_at timestamptz,
    add column override_end_reason text, add column updated_at timestamptz`);
  await c.query(await readFile(new URL('../../drizzle/migrations/0046_browser_override_cutover.sql',import.meta.url),'utf8'));
  const upgraded=(await c.query('select * from browser_resource')).rows[0];
  assert.equal(upgraded.control_state,'paused');
  assert.equal(upgraded.override_end_reason,'service_restarted');
  assert.equal(upgraded.control_epoch,2);
  await delay(40);
  const beforeLease=seen.length;
  await c.query("update browser_resource set override_id='override',override_expires_at=now()+interval '6 seconds'");
  for(let n=0;n<50 && seen.length===beforeLease;n++) await delay(10);
  assert.equal(seen.length,beforeLease+1);
  await c.query("update browser_resource set override_expires_at=now()+interval '6 seconds'");
  await delay(40);
  assert.equal(seen.length,beforeLease+1,'renewal does not invalidate inventory');
  const beforeReconnect=seen.length;
  const pid = (await listenerClient!.query('select pg_backend_pid() pid')).rows[0].pid;
  await c.query('select pg_terminate_backend($1)', [pid]);
  for (let n=0;n<50 && !losses;n++) await delay(10);
  assert.equal(losses,1,'listener loss invalidates attached viewers');
  await events.ready();
  await c.query("update browser_session set state='closed'");
  for (let n=0;n<50 && seen.length<beforeReconnect+1;n++) await delay(10);
  assert.equal(seen.length,beforeReconnect+1,'a new LISTEN connection receives subsequent commits');
  // Rows without a machine column resolve one: a hand-off through its session,
  // a thread through every machine granted to its Bud.
  const hints = async (statement: string, expected: number) => {
    const from = seen.length;
    await c.query(statement);
    for (let n=0;n<50 && seen.length<from+expected;n++) await delay(10);
    await delay(40);
    return seen.slice(from).map(hint => `${hint.machine_id}/${hint.thread_id}`).sort();
  };
  assert.deepEqual(await hints("insert into browser_handoff(session_id,thread_id,created_by_user_id,status) values('session','thread','bob','pending')", 1),
    ['machine/thread']);
  await c.query("insert into bud_machine values('bud','machine'),('bud','second'),('other-bud','third')");
  await c.query("insert into thread(thread_id,bud_id,created_by_user_id) values('thread','bud','bob'),('lone','no-machine','bob')");
  assert.deepEqual(await hints("update thread set created_by_user_id='carol' where thread_id='thread'", 2),
    ['machine/thread','second/thread']);
  assert.deepEqual(await hints("update thread set created_by_user_id='carol' where thread_id='lone'", 0), [],
    'a thread whose Bud has no machine has no browser scope to notify');
  await c.query("insert into machine(machine_id,created_by_user_id,status) values('machine','bob','offline')");
  assert.deepEqual(await hints("update machine set status='online' where machine_id='machine'", 1), ['machine/null']);
  c.release();
});
