import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "../config.js";
import * as schema from "../db/schema.js";
import { TerminalCliStore } from "../agent/terminal-cli-store.js";
import { InvocationRepository } from "../agent/invocation-repository.js";
import { BrowserRepository } from "./repository.js";
import { BrowserToolWait } from "../agent/browser-tool-executor.js";
import { BrowserResourceRepository } from "./resource-repository.js";
import { AgentConversationLoader } from "../agent/conversation-loader.js";
import type { CanonicalMessage } from "../llm/types.js";
import { BrowserControl } from "./control.js";
import { BrowserControlRepository } from "./control-repository.js";

test(
  "durable browser wait survives restart and pairs multi-call continuations once",
  { skip: process.env.BUD_DATA_DB_TEST !== "1" },
  async (t) => {
    assert.ok(
      ["localhost", "127.0.0.1"].includes(new URL(config.databaseUrl).hostname),
    );
    const name = `browser_continuation_${randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({
      connectionString: config.databaseUrl,
      max: 3,
      options: `-c search_path=${name}`,
    });
    t.after(async () => {
      await pool.query(`drop schema ${name} cascade`);
      await pool.end();
    });
    await pool.query(`create schema ${name}`);
    // Isolate worker tables from the running development service. Migrations/FKs
    // are separately exercised by repository.test.ts; LIKE does not clone FKs.
    const tables = (
      await pool.query(
        "select tablename from pg_tables where schemaname='public'",
      )
    ).rows;
    for (const { tablename } of tables) {
      if (!/^[a-z_]+$/.test(tablename)) continue;
      await pool.query(
        `create table ${name}.${tablename} (like public.${tablename} including all)`,
      );
    }
    const database = drizzle(pool, { schema });
    const repo = new InvocationRepository(database);
    const controls = new BrowserControlRepository(pool);
    // One machine, and the Bud whose threads use its browser by default.
    await database.insert(schema.machineTable).values({
      machineId: "machine",
      name: "Fixture",
      os: "test",
      arch: "test",
      createdByUserId: "alice",
    });
    await database.insert(schema.budTable).values({ budId: "bud", name: "Fixture", createdByUserId: "alice" });
    await database.insert(schema.budMachineTable).values({
      budId: "bud", machineId: "machine", isDefault: true, createdByUserId: "alice",
    });
    for (const provider of [
      "cli", "cli-late", "cli-deferred", "cli-cancel", "cli-revoke",
      "redirect",
      "openai",
      "anthropic",
      "ds4",
      "cancel",
      "user-tool",
      "return-control",
      "restart",
      "repl", "repl-cancel", "repl-restart",
      "stop-browser",
    ]) {
      const cli = provider.startsWith("cli");
      const repl = provider.startsWith("repl");
      const restarting = provider === "restart" || provider === "repl-restart";
      const canceling = provider === "cancel" || provider === "repl-cancel" || provider === "cli-cancel";
      const returnControl = repl || provider === "return-control" || provider === "user-tool";
      const userTakeover = returnControl;
      const idle = provider === "cli-late";
      const deferred = provider === "cli-deferred";
      const thread = randomUUID();
      await database
        .insert(schema.threadTable)
        .values({ threadId: thread, budId: "bud", createdByUserId: "alice" });
      await repo.admit({
        owner: "alice",
        threadId: thread,
        origin: "human",
        idempotencyKey: thread,
        text: "Use browser",
        model: "fixture",
        reasoningEffort: "none",
      });
      const lease = await repo.claim("worker", "alice");
      assert.ok(lease);
      await repo.start(lease);
      await pool.query("update agent_invocation set work_started_at=clock_timestamp()-interval '2 seconds' where id=$1", [lease.id]);
      const callId = randomUUID(),
        clientId = randomUUID(),
        llmId = randomUUID(),
        sessionId = `browser_${randomUUID()}`;
      if (!userTakeover && !deferred)
        await repo.recordAction(lease, callId, cli ? "terminal.send" : "browser_request_handoff");
      const resources = new BrowserResourceRepository(pool);
      const resource = await resources.ensure("alice", "machine");
      await database.insert(schema.browserSessionTable).values({
        browserId: resource.id,
        id: sessionId,
        threadId: thread,
        budId: "bud",
        machineId: "machine",
        createdByUserId: "alice",
        generation: "generation",
        bootId: "boot", state: cli ? "ready" : "opening",
      });

      await database.insert(schema.llmCallTable).values({
        llmCallId: llmId,
        threadId: thread,
        turnId: lease.turnId,
        stepIndex: 0,
        provider,
        model: "fixture",
        requestMode: provider,
        createdByUserId: "alice",
      });
      if (!idle)
        await database.insert(schema.llmCallItemTable).values(
          [
            {
              id: callId,
              name: cli ? "terminal_send" : repl ? "browser_exec" : userTakeover
                ? "browser_exec"
                : "browser_request_handoff",
              input: cli ? {text:"script"} : userTakeover ? {code:"saved++"} : { reason: "Sign in" },
            },
            {
              id: `later-${callId}`,
              name: "browser_exec",
              input: {code:"saved++"},
            },
          ].map((block, sequence) => ({
            llmCallItemId: randomUUID(),
            llmCallId: llmId,
            threadId: thread,
            direction: "output",
            kind: "tool_use",
            sequence,
            toolCallId: block.id,
            canonicalPayload: { type: "tool_use", ...block },
            createdByUserId: "alice",
          })),
        );
      if (returnControl) {
        await pool.query("update browser_resource set control_state='human_private',private_content=true,control_session_id=$1 where machine_id='machine'",[sessionId]);
        await repo.recordAction(lease,callId,"browser_exec");
        await assert.rejects(new BrowserRepository(pool).prepare({ownerUserId:"alice",threadId:thread,budId:"bud",machineId:"machine",
          turnId:lease.turnId, invocation:{id:lease.id,fence:lease.fence,workerId:lease.workerId!},
          callId,waitClientId:clientId,signal:new AbortController().signal},"boot",{action:"exec",code:"saved++"}),BrowserToolWait);
        assert.equal((await pool.query("select evidence->>'browser_dispatched' as dispatched from agent_invocation_action where invocation_id=$1",[lease.id])).rows[0].dispatched,"false");
      }
      if (cli) {
        const store = new TerminalCliStore(database);
        const source = { machineId: "machine", sessionId: randomUUID(), bindingId: randomUUID(),
          shellGeneration: "a".repeat(64), transportId: randomUUID() };
        await database.insert(schema.transportSessionTable).values({ machineId: "machine",
          transportSessionId: source.transportId, transportKind: "websocket" });
        await database.insert(schema.terminalSessionTable).values({ machineId: "machine", threadId: thread,
          sessionId: source.sessionId, createdByUserId: "alice", handle: "t1", state: "active" });
        const epoch = await store.bind(source);
        assert.ok(epoch);
        const input = () => ({ ...source, generation: epoch.generation, requestId: randomUUID(),
          deadline: new Date(Date.now() + 10_000), targetRequestId: null, operation: "browser.handoff" as const,
          handoff: { reason: "Sign in", boot: "boot" } });
        const stale = await store.admit(input(), () => true);
        assert.ok(typeof stale !== "string");
        await pool.query("update browser_session set control_epoch=control_epoch+1 where id=$1",[sessionId]);
        assert.equal(await repo.parkUserBrowserHandoff(lease), null);
        assert.equal(await store.outcome(stale), "denied");
        const requests = await Promise.all([store.admit(input(), () => true), store.admit(input(), () => true)]);
        if (deferred) {
          assert.ok(await repo.parkUserBrowserHandoff(lease, {callId, tool: "terminal.send"}));
        } else if (idle) {
          await repo.completeAction(lease, callId, { message_id: "already-recorded" });
          const parked = await repo.parkUserBrowserHandoff(lease);
          assert.ok(parked);
          assert.notEqual(parked.call_id, callId);
          assert.equal((await pool.query("select evidence->>'message_id' as message from agent_invocation_action where call_id=$1",
            [callId])).rows[0].message, "already-recorded");
        } else {
          const boundary = { clientId, callId, tool: "terminal.send" };
          const attempts = await Promise.allSettled([repo.parkTerminalCliWait(lease,boundary),repo.parkTerminalCliWait(lease,boundary)]);
          assert.equal(attempts.filter(x => x.status === "fulfilled" && x.value).length, 1);
          await assert.rejects(repo.completeAction(lease,callId,{exit_code:0}),/lease_lost/);
        }
        const states = await Promise.all(requests.map(async request => {
          assert.ok(typeof request !== "string");
          await store.cancel(request);
          return store.outcome(request);
        }));
        assert.deepEqual(states.sort(), ["canceled","pending"]);
        assert.equal(await store.admit(input(), () => true), "denied");
        await pool.query("delete from terminal_session where session_id=$1",[source.sessionId]);
        const wait = await repo.pendingBrowserHandoffForThread("alice", thread);
        assert.equal(wait?.pending_tool.name, "browser_request_handoff");
        assert.equal(wait?.pending_tool.args.reason, "Sign in");
        assert.equal(wait?.pending_tool.args.session_id, sessionId);
        if (provider === "cli-revoke") {
          await pool.query("update machine set deleted_at=now() where machine_id='machine'");
          await repo.recoverExpired("alice");
          assert.equal((await repo.findForThread("alice",thread,lease.id))?.status, "canceled");
          await pool.query("update machine set deleted_at=null where machine_id='machine'");
          continue;
        }
      }
      const handoff = cli || returnControl ? null : await controls.requestAgent({
            ownerUserId: "alice",
            threadId: thread,
            budId: "bud",
            machineId: "machine",
            turnId: lease.turnId,
            invocation: {
              id: lease.id,
              fence: lease.fence,
              workerId: lease.workerId!,
            },
            signal: new AbortController().signal,
            directive: {
              type: "tool_call",
              tool: "browser_request_handoff",
              callId,
              args: { reason: "Sign in" },
            },
            clientId,
          });
      if (cli || returnControl) { /* Already atomically parked at admission. */ }
      else if (userTakeover)
        assert.ok(
          await repo.parkUserBrowserHandoff(
            lease,
            idle ? undefined : { callId, tool: "browser_exec" },
          ),
        );
      else
        await repo.parkBrowserHandoff(
          lease,
          callId,
          (handoff as { id: string }).id,
        );
      if (!returnControl) assert.equal((await controls.get("alice",sessionId)).control_state,"agent","help must not reserve the browser");
      if (provider === "redirect") {
        const redirected=await repo.admit({owner:"alice",threadId:thread,origin:"human",idempotencyKey:thread+"-redirect",text:"Skip sign in; use the public page",model:"fixture",reasoningEffort:"none"});
        assert.equal((await repo.findForThread("alice",thread,lease.id))?.status,"canceled");
        assert.equal((await repo.findForThread("alice",thread,lease.id))?.outcomeCode,"superseded_by_user_message");
        assert.equal((await pool.query("select resolution_reason from browser_handoff where invocation_id=$1",[lease.id])).rows[0].resolution_reason,"user_redirected");
        assert.equal((await controls.get("alice",sessionId)).override_id,null);
        const next=await repo.claim("redirect-worker","alice");
        assert.equal(next?.id,redirected.invocation.id);
        await repo.start(next!);
        assert.deepEqual(await repo.prepareQuestionContinuation(next!),[],"redirect cannot fabricate completed human work");
        await repo.finish(next!,"succeeded","done");
        continue;
      }
      let paused=await controls.prepare("alice",sessionId,"boot",(await controls.get("alice",sessionId)).revision,"pause",{action:"control",operation:"pause"},"paused");
      const timingAtPark = (await pool.query("select work_duration_ms,work_started_at from agent_invocation where id=$1", [lease.id])).rows[0];
      assert.equal(timingAtPark.work_started_at, null);
      assert.ok(Number(timingAtPark.work_duration_ms) >= 2000);
      await assert.rejects(repo.heartbeat(lease), /lease_lost/);
      assert.equal(await repo.claim("other", "alice"), null);
      const recovered = await new InvocationRepository(
        database,
      ).pendingBrowserHandoffForThread("alice", thread);
      assert.ok(recovered?.pending_tool.client_id);
      if (!userTakeover && !idle && !deferred)
        assert.equal(recovered?.pending_tool.client_id, clientId);
      assert.equal(
        await repo.pendingBrowserHandoffForThread("bob", thread),
        null,
      );
      assert.ok(await controls.pending("alice", sessionId));
      {
        paused = await controls.prepare("alice", sessionId, "boot", paused.session.revision,
          "acquire", { action: "control", operation: "acquire" }, "human_private");
      }
      if (returnControl) {
        await repo.admit({owner:"alice",threadId:thread,origin:"human",idempotencyKey:`${thread}-second`,text:"Browse too",model:"fixture",reasoningEffort:"none"});
        const second=await repo.claim("second","alice"); assert.ok(second); await repo.start(second);
        await repo.recordAction(second,"second-call","browser_exec");
        await assert.rejects(new BrowserRepository(pool).prepare({ownerUserId:"alice",threadId:thread,budId:"bud",machineId:"machine",
          turnId:second.turnId,invocation:{id:second.id,fence:second.fence,workerId:second.workerId!},
          callId:"second-call",waitClientId:randomUUID(),signal:new AbortController().signal},"boot",{action:"exec",code:"await handle.click()"}),BrowserToolWait);
        assert.equal((await repo.pendingBrowserWaitsForThread("alice",thread)).length,2);
        await repo.requestCancel("alice",second.id);
        assert.equal((await repo.pendingBrowserWaitsForThread("alice",thread)).length,1);
      }
      await controls.grantOverride("alice",sessionId,paused.session.revision,"override-"+provider,"viewer","carrier",Date.now()+6000);
      if (cli) {
        assert.equal(await controls.pending("alice",sessionId,"wrong-override"),null);
        await assert.rejects(new BrowserControl(controls).returnToAgent("alice",sessionId,"wrong-viewer",
          paused.session.revision,"override-"+provider),/expired/);
      }
      // Private browser work must not reserve the entire conversation. A newer
      // chat can execute, while the original handoff remains durably parked.
      const chattingThread = returnControl ? thread : randomUUID();
      if (!returnControl) await database.insert(schema.threadTable).values({threadId:chattingThread,budId:"bud",createdByUserId:"alice"});
      const followup = await repo.admit({ owner: "alice", threadId: chattingThread,
        origin: "human", idempotencyKey: `${thread}-followup`, text: "Explain this while I sign in",
        model: "fixture", reasoningEffort: "none" });
      const chatting = await repo.claim("chat-worker", "alice");
      assert.equal(chatting?.id, followup.invocation.id);
      assert.ok(chatting);
      await repo.start(chatting);
      assert.deepEqual(await repo.prepareQuestionContinuation(chatting), []);
      assert.equal(await repo.claim("concurrent", "alice"), null);
      if (canceling) await repo.requestCancel("alice", lease.id);
      if (provider === "stop-browser") {
        const current = (await resources.get("alice", "machine"))!;
        const stopping = await resources.requestLifecycle("alice", "machine", current.revision, "stop");
        await resources.acknowledgeLifecycle(stopping);
        await repo.recoverExpired("alice");
        assert.equal((await repo.findForThread("alice", thread, lease.id))?.status, "canceled", "stop stranded a browser wait");
        assert.equal((await repo.findForThread("alice", chattingThread, chatting.id))?.status, "running", "stop canceled unrelated chat");
        await repo.finish(chatting, "succeeded", "done");
        continue;
      }
      if (restarting) {
        await pool.query("update browser_session set state='interrupted' where id=$1",[sessionId]);
        await repo.recoverExpired("alice");
        assert.equal((await repo.findForThread("alice",thread,lease.id))?.status,"waiting_for_user");
        const candidate=await controls.prepareEnsure("alice",sessionId,"new-boot",false);
        await controls.acknowledgeRecovery(candidate.resource,candidate.session);
      } else {
        await controls.endOverride("alice",sessionId,"override-"+provider,"closed");
        const ending=await controls.prepareEnd(await controls.get("alice",sessionId),"boot");
        await controls.acknowledgeEnd(ending.resource);
      }
      // Return does not run two model loops in the same conversation.
      if (returnControl) assert.equal(await repo.claim("while-chatting", "alice"), null);
      await repo.finish(chatting, "succeeded", "done");
      if (canceling) {
        assert.equal(await repo.claim("after-cancel", "alice"), null);
        continue;
      }
      const resumed = await new InvocationRepository(database).claim(
        "resumed",
        "alice",
      );
      assert.ok(resumed);
      assert.equal(resumed.id, lease.id);
      assert.equal(resumed.turnId, lease.turnId);
      await repo.start(resumed);
      await pool.query("update agent_invocation set work_started_at=clock_timestamp()-interval '3 seconds' where id=$1", [resumed.id]);
      const results = await repo.prepareQuestionContinuation(resumed);
      assert.equal(results.length, idle ? 1 : 2);
      if (idle) {
        assert.equal(results[0].role, "system");
        assert.match(results[0].content, /Observe the current page/);
      }
      if (!idle) {
        if (userTakeover || deferred)
          assert.match(
            results[0].content,
            /not_executed_due_to_browser_handoff/,
          );
        else {
          assert.equal(results[0].clientId, clientId);
          assert.equal(JSON.parse(results[0].content).ok, provider !== "restart");
          if (cli) {
            const result = JSON.parse(results[0].content);
            assert.equal(result.tool, "terminal.send");
            assert.equal(result.task_completion_confirmed, false);
            assert.equal(result.terminal_outcome, "unknown");
            assert.equal(result.exit_code, undefined);
          }
          if(restarting) assert.equal(JSON.parse(results[0].content).error,"browser_handoff_interrupted");
        }
        assert.match(results[1].content, /not_executed_due_to_browser_handoff/);
        for (const result of userTakeover || deferred ? results : results.slice(1)) {
          const payload = JSON.parse(result.content);
          assert.equal(payload.ok, false, "return must not claim the queued action ran");
          assert.equal(payload.executed, false);
          if (repl) {
            assert.equal(payload.execution_state, "not_executed");
            assert.match(payload.summary, /do not replay the queued cell/);
          }
          for (const toolUseFromProviderLedger of [true, false]) {
            const replay: CanonicalMessage[] = [];
            const loader = new AgentConversationLoader();
            Reflect.get(loader, "appendStoredMessage").call(loader,
              (message: CanonicalMessage) => replay.push(message), result, { toolUseFromProviderLedger });
            const blocks = replay.at(-1)?.content;
            assert.ok(Array.isArray(blocks));
            assert.equal(blocks[0]?.type, "tool_result");
            assert.equal(blocks[0]?.type === "tool_result" && blocks[0].content, result.content);
          }
          assert.deepEqual(payload.handoff, {
            status: restarting ? "interrupted" : "returned", control_state: "agent", private_content: false,
          });
        }
      }
      assert.deepEqual(await repo.prepareQuestionContinuation(resumed), []);
      await repo.finish(resumed, "succeeded", "done");
      const completed = (await pool.query("select work_duration_ms,work_started_at from agent_invocation where id=$1", [resumed.id])).rows[0];
      assert.equal(completed.work_started_at, null);
      assert.ok(Number(completed.work_duration_ms) >= Number(timingAtPark.work_duration_ms) + 3000);
    }
  },
);
