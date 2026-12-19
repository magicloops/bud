# Phase 7a · Google authorization baseline

[Decisions](../plan/skills-and-cli/phase-7a-review.md) · [Operations](../plan/skills-and-cli/phase-7a-operations.md)

18 December 2026 · macOS, Node 22.23.5, PostgreSQL 17, Bud `04ffa11`.
Only synthetic provider responses and isolated owners. No production
accounts, model traffic, real OAuth callback, device or live mutation.

## Reproduce

From the repository root use a fresh disposable local database with the
name below. The tests and probe isolate and remove their own schemas.

```sh
createdb -h localhost bud_phase7a_04ffa11
export DATABASE_URL=postgresql://localhost:5432/bud_phase7a_04ffa11 BUD_DATA_DB_TEST=1
(cd service && pnpm exec node --import tsx --test src/google/*.test.ts src/agent/{context-tool-catalog,invocation-executor}.test.ts)
(cd web && pnpm exec tsx --tsconfig tsconfig.app.json --test src/features/connected-apps/google-connect-card.test.tsx)
```

**91 service tests and 38 web tests passed, none skipped.** The
[connection tests](../service/src/google/connections.test.ts) use the real
OAuth SDK against a fixture, migrations 0070–0072 and separate database
clients. [Agent tests](../service/src/google/agent.test.ts) cover
catalogs, task consent, evidence and failure handling.
[Web tests](../web/src/features/connected-apps/google-connect-card.test.tsx)
exercise chat, Settings, navigation and stale responses.

| Case | Observed at this revision |
| --- | --- |
| No account, one account, multiple | Consent card, automatic single choice, explicit selection among several eligible identities. Inventory is owner-wide. |
| Add, upgrade and reconnect | Add opens the chooser even with an eligible account. Duplicate subject reuses a sufficient grant or directs a targeted upgrade. Wrong subject, replay and stale callback cannot replace access. |
| Partial consent and revoke | Actual scopes and local service selection intersect. Revoke during pre-dispatch checks prevents sending. Other services survive. Last-service revoke removes the row. |
| Refresh | Instances share a refresh lease. A stale refresh cannot restore revoked access. A transient failure preserves the grant. Invalid refresh requires reconnect. A rejected 401 can refresh once with preconditions rechecked. |
| Write outcome | A definite rejection and a lost response differ. Uncertain writes leave the intent for review. Drive file reservations cover competing Bud writes. |
| Chat and Settings | Structured provider evidence requests the selected access. Settings offers full access. Consent itself resumes no command. Verified chat return requires a new message. |

## Additional dispatch and release probe

The existing race test pauses **before** fetch. This probe holds the
synthetic response **after** fetch starts, revokes the service or removes
the connection, then checks the executor result. It also forwards actual
invocation hooks through a stubbed agent with zero machines and a fixture
authority resolver. It does not simulate a whole agent loop.

```sh
(cd service && pnpm exec node --import tsx --input-type=module <<'JS'
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { GoogleAgentExecutor } from "./src/google/agent-executor.ts";
import { GoogleConnections } from "./src/google/connections.ts";
import { GoogleOAuth } from "./src/google/oauth.ts";
import { googleFixture } from "./src/google/test-fixture.ts";
import { ServiceInvocationExecutor } from "./src/agent/invocation-executor.ts";
import { buildAgentEnvironmentSnapshot } from "./src/agent/environment.ts";
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "localhost");
assert.match(url.pathname, /^\/bud_phase7a_\w+$/);
const ns = "review_" + randomUUID().replaceAll("-", "");
const pool = new Pool({connectionString: url.href, options: "-c search_path="+ns});
await pool.query("create schema "+ns);
try {
  await pool.query("create table fixture_user(id text primary key); insert into fixture_user values ('alice')");
  for (const file of ["0070_google_connections", "0071_google_drive_write_lease", "0072_multiple_google_accounts"]) {
    const sql = await readFile("drizzle/migrations/"+file+".sql", "utf8");
    await pool.query(sql.replaceAll('"auth"."user"', '"'+ns+'"."fixture_user"'));
  }
  const f = googleFixture(), key = randomBytes(32), db = drizzle(pool);
  let started, release;
  const manager = new GoogleConnections(f.config, db, () => key, new GoogleOAuth(f.config, f.fetcher),
    async () => { started.resolve(); await release.promise; return Response.json({items:[{id:"late-marker"}]}); });
  const executor = new GoogleAgentExecutor(manager, async () => "bud");
  const signal = AbortSignal.timeout(10000);
  const hooks = {invocation:{id:"inv",workerId:"worker",fence:1}, checkpoint:async()=>{}};
  const stub = {getEnvironmentForBud: async()=>buildAgentEnvironmentSnapshot({budId:"bud",machines:[]}),
    startUserMessage: async (_,options)=>({completion:Promise.resolve(options.executionHooks)})};
  const runner = new ServiceInvocationExecutor(stub, async()=>({machines:[]}), ()=>true, false, undefined, async()=>"ready");
  const discover = {tool:"google_search_tools",callId:"list",args:{query:"",access:"read_only",service:"calendar"}};
  let human;
  for (const origin of ["human","agent","automation"]) {
    const ctx=await runner.execute({id:"inv",threadId:"thread",turnId:"turn",budId:"bud",createdByUserId:"alice",
      origin,model:"gpt-5.6-sol",reasoningEffort:"low"}, signal, hooks);
    const result=await executor.execute("thread",discover,"alice",signal,ctx);
    console.log(origin, ctx.googleEnabled, result.payload.connect_request?.provider ?? result.result.error);
    if(origin==="human") human=ctx;
  }
  for (const change of ['revoke', 'disconnect']) {
    const flow=new URL(await manager.begin("alice","session",undefined,[{service:"calendar",access:"read_only"},{service:"gmail",access:"read_only"}],(await manager.list("alice"))[0]?.connection_id));
    f.authorize(flow.href,"alice");
    await manager.finish("alice","session",new URLSearchParams({state:flow.searchParams.get("state"),code:"alice"}));
    const [{connection_id}]=await manager.list("alice");
    const discovery=await executor.execute("thread",discover,"alice",signal,human);
    console.log("Read-only discovery advertises create",discovery.payload.tools.some(t=>t.name==="calendar_create_event"));
    const op={tool:"google_call",callId:"read",args:{connection_id,tool_name:"calendar_list_calendars",arguments_json:"{}"}};
    const write = {...op,callId:"write",args:{connection_id,tool_name:"calendar_delete_event",
      arguments_json:JSON.stringify({calendar_id:"primary", event_id:"test",expected_etag:'"v1"'})}};
    const denied = await executor.execute("thread",write,"alice",signal,human);
    assert.equal(denied.result.error, "google_calendar_write_permissions_required");
    started = Promise.withResolvers(); release = Promise.withResolvers();
    const pending=executor.execute("thread",op,"alice",signal,human);
    await started.promise;
    try { if (change==="disconnect") await manager.disconnect("alice",connection_id); else await manager.revokeService("alice",connection_id,"calendar"); } finally {release.resolve();}
    const result=await pending;
    console.log(change, (await manager.list("alice"))[0]?.access.calendar ?? "removed", "late marker released",result.payload.text?.includes("late-marker")??false);
    console.log("Next read",(await executor.execute("thread",op,"alice",signal,human)).result.error);
  }
} finally {await pool.query("drop schema "+ns+" cascade");await pool.end();}
JS
)
```

Observed output on the baseline revision

```text
human true google_calendar
agent false google_unavailable
automation false google_unavailable
Read-only discovery advertises create true
revoke none late marker released true
Next read google_calendar_permissions_required
Read-only discovery advertises create true
disconnect removed late marker released true
Next read google_not_found
```

During fixture setup the initial probe repeated Add on the same identity
and returned `GoogleCallbackError: google_account_already_connected`.
The command above targets the surviving connection for the second grant.
After the tests, remove only the disposable database created for this run.

## Findings and proposed regressions

1. **Late disclosure.** Both changes committed before releasing the marker,
   yet the executor returned it. [GoogleConnections.call](../service/src/google/connections.ts)
   checks grant epoch and scopes immediately before dispatch.
   [GoogleAgentExecutor.execute](../service/src/google/agent-executor.ts)
   checks execution and thread ownership on return. It does not recheck the
   account. Add a publication check against owner, grant epoch, actual
   scopes and current service access, coordinated with the revoke transaction.
   Test loss of scopes without epoch change, discovery, read, post-write
   metadata, transcripts and live delivery. Keep confirmed effects recorded.
   The marker must never reach a sink after a prior committed revocation.
2. **Discovery mismatch.** Read-only discovery filters by service and text,
   so it can list writes. The probe's attempted delete was correctly denied
   before provider dispatch. Filter CLI discovery by policy and retain
   dispatch enforcement.
3. **Persistent evidence.** The [transcript writer](../service/src/agent/transcript-writer.ts)
   persists the payload, including tool arguments and result text.
   Account removal deletes the connection, with no matching transcript
   purge in that path. Add synthetic sentinels for historical turns, summaries,
   forks, model inputs and restored backups. Verify scoped deletion while
   unrelated accounts stay isolated.
   This last case is a code observation and proposed test, not a measured
   end-to-end deletion result.

## Fix and verification

The 7b.1 fix targets new disclosures. Recheck the dispatch grant after the
invocation checkpoint and serialize the transcript insert against edits
to the same owner-scoped connection rows. Bind discovery to the inventory
it used. Return an explicit withheld result if a read loses access and
a minimal confirmation for writes Google already completed. Verify the
original result never leaks via the live event, ledger or next model input.
Existing persisted history and policy for future sync are separate work.

The transcript commit orders publication and revocation. When a credential
edit has already locked the row we withhold details, even if the competing
edit later rolls back. When publication locks first, the edit completes
after the message commits. Already published results can still be replayed.
A worker upgrade is needed on all service instances. No schema or daemon
upgrade is required.

The probe above now reports

```text
Read-only discovery advertises create false
revoke none late marker released false
Next read google_calendar_permissions_required
Read-only discovery advertises create false
disconnect removed late marker released false
Next read google_not_found
```

[Database tests](../service/src/google/connections.test.ts) also exercise
regrant, narrowed scopes without an epoch change, a confirmed mutation,
and the publication lock in both orders. [Agent tests](../service/src/google/agent.test.ts)
cover changed discovery, the interval between executor return and commit,
and the transcript, live event, ledger, worker completion and model input.

The first full run used a fresh empty database. The focused fixtures
install their own schemas, but other tests need the public tables.
With the disposable DATABASE_URL and BUD_DATA_DB_TEST=1 from above, running

```sh
export BUD_STREAM_TEST_CA="$(mkcert -CAROOT)/rootCA.pem"; export BUD_TEST_BINARY="$PWD/bud/target/debug/bud"; cd service && pnpm build && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')
```

gave 61 failures, including

```text
error: 'relation "agent_invocation" does not exist'
error: 'relation "public.machine" does not exist'
error: 'this.runtime.setLastError is not a function'
```

Applied the existing schema with `pnpm --dir service db:migrate` to the
isolated database before repeating the full run. The service build succeeded and all
1,208 tests passed with no skips. The operation matrix matched the
34 service definitions by name and access. No live Google or MCP
requests were used to verify the fix.
