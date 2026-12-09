import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { CanonicalMessage, CanonicalStreamEvent, LLMProvider } from "../llm/index.js";
import type { AgentRuntimeStateManager } from "../runtime/agent-runtime-state.js";
import type { TerminalSessionManager } from "../runtime/terminal-session-manager.js";

const enabled = process.env.BUD_DATA_DB_TEST === "1";

test("a verified text runs the real durable agent, texts its canonical reply, and resumes the same history three hours later", {
  skip: !enabled, timeout: 30_000,
}, async t => {
  const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["127.0.0.1", "localhost"].includes(databaseUrl.hostname) && /test/i.test(databaseUrl.pathname),
    "Use an isolated local test database");
  // Configure before importing the service singleton used by the real transcript
  // writer. Neither the model nor the Sendblue adapter can reach an external API.
  const env = { SENDBLUE_API_KEY: "conversation-fixture", SENDBLUE_API_SECRET: "conversation-fixture",
    SENDBLUE_FROM_NUMBER: "+15550000000", SENDBLUE_WEBHOOK_SECRET: "x".repeat(32),
    SENDBLUE_PUBLIC_BASE_URL: "https://bud.example", AGENT_AUTO_COMPACTION_ENABLED: "false" };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external network request"));

  const [{ db, pool }, schema, { eq, asc }, { providerRegistry }, { AgentService },
    { ServiceInvocationExecutor }, { InvocationRepository }, { InvocationWorker },
    { messagingService, MessagingService }, { MessagingWorker }, { SendblueProvider }] = await Promise.all([
    import("../db/client.js"), import("../db/schema.js"), import("drizzle-orm"), import("../llm/index.js"),
    import("../agent/agent-service.js"), import("../agent/invocation-executor.js"),
    import("../agent/invocation-repository.js"), import("../agent/invocation-worker.js"),
    import("./service.js"), import("./worker.js"), import("./sendblue.js"),
  ]);
  const agentWorkers: { stop(): Promise<void> }[] = [];
  const suffix = randomUUID(), owner = `conversation-${suffix}`, budId = schema.asBudId(`bud-${suffix}`), machineId = schema.asMachineId(`machine-${suffix}`);
  await db.insert(schema.authUserTable).values({ id: owner, email: `${owner}@example.test`, name: "Conversation test", emailVerified: true });
  await db.insert(schema.budTable).values({ budId, name: "Conversation Bud", createdByUserId: owner });
  await db.insert(schema.machineTable).values({ machineId, name: "Conversation computer", os: "darwin", arch: "arm64", createdByUserId: owner });
  await db.insert(schema.budMachineTable).values({ budId, machineId, isDefault: true, createdByUserId: owner });
  t.after(async () => {
    try {
      await Promise.all(agentWorkers.map(worker => worker.stop()));
      await db.delete(schema.budTable).where(eq(schema.budTable.budId, budId));
      await db.delete(schema.machineTable).where(eq(schema.machineTable.machineId, machineId));
      await db.delete(schema.authUserTable).where(eq(schema.authUserTable.id, owner));
    } finally { await pool.end(); }
  });

  const model = "gpt-5.6-luna", phone = "+15559990001";
  const dinner = "Dinner is at Olive Garden, 42 Main Street, at 7 pm.";
  const offlineNotice = "Bud’s default computer is offline, so tools on that computer aren’t available right now. I can still chat here.";
  const replies = ["Got it. Dinner is at Olive Garden, 42 Main Street, at 7 pm.", "Dinner is at Olive Garden, 42 Main Street."];
  const histories: CanonicalMessage[][] = [];
  const modelErrors: string[] = [];
  const priorProvider = providerRegistry.getProvider("openai");
  const provider: LLMProvider = {
    name: "openai", supportedModels: [model], supportsModel: candidate => candidate === model,
    getModelCapabilities: () => ({ supportsVision: false, supportsTools: true, supportsStreaming: true,
      supportsJsonMode: false, maxContextTokens: 128000, maxOutputTokens: 1000,
      supportsReasoning: true, supportsThinking: false, supportsInterleavedThinking: false }),
    async *invoke(messages, tools, _config, signal, context): AsyncIterable<CanonicalStreamEvent> {
      try {
        signal?.throwIfAborted();
        assert.equal(context?.ownerUserId, owner);
        assert.equal(context?.machineId, machineId);
        assert.ok(tools.some(tool => tool.name === "imessage_send"));
        assert.ok(!tools.some(tool => tool.name === "terminal_send"), "offline conversation is service-only");
        const index = histories.length;
        assert.ok(index < replies.length, "Only the expected two model calls may execute");
        histories.push(structuredClone(messages));
        const serialized = JSON.stringify(messages);
        assert.ok(serialized.includes(dinner), "the admitted user's dinner details reach the model");
        assert.ok(!serialized.includes(offlineNotice), "delivery notices never become model conversation history");
        if (index === 1) {
          assert.ok(serialized.includes(replies[0]), "prior canonical assistant reply survives restart");
          assert.ok(serialized.includes("What's the dinner location?"));
        }
        yield { type: "message_start", id: `conversation-response-${index}` };
        yield { type: "content_start", index: 0, content_type: "text" };
        yield { type: "text_delta", index: 0, delta: replies[index] };
        yield { type: "content_done", index: 0 };
        yield { type: "message_done", stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 30 } };
      } catch (error) {
        modelErrors.push(error instanceof Error ? error.stack ?? error.message : String(error));
        throw error;
      }
    },
  };
  providerRegistry.register(provider);
  t.after(() => { providerRegistry.unregister("openai"); if (priorProvider) providerRegistry.register(priorProvider); });

  const transportRequests: { content: string; number: string; from_number: string; status_callback: string }[] = [];
  const transport = new SendblueProvider(messagingService.getConfig()!, { fetch: async (url, init) => {
    assert.equal(url, "https://api.sendblue.com/api/send-message");
    const body = JSON.parse(String(init?.body)) as typeof transportRequests[number];
    transportRequests.push(body);
    assert.equal(body.number, phone);
    assert.equal(body.from_number, env.SENDBLUE_FROM_NUMBER);
    assert.ok(body.status_callback.startsWith(`${env.SENDBLUE_PUBLIC_BASE_URL}/api/imessage/sendblue/status/`));
    return Response.json({ message_handle: `out-${suffix}-${transportRequests.length}`, status: "DELIVERED", service: "iMessage" });
  } });
  const receive = async (service: InstanceType<typeof MessagingService>, text: string, sentAt = new Date()) => {
    assert.ok(transport.verifyWebhook({ "sb-signing-secret": env.SENDBLUE_WEBHOOK_SECRET }));
    const event = transport.parseWebhook({ message_handle: randomUUID(), is_outbound: false, from_number: phone,
      to_number: env.SENDBLUE_FROM_NUMBER, status: "RECEIVED", content: text, date_sent: sentAt.toISOString(), service: "iMessage" });
    assert.equal(event.kind, "message");
    if (event.kind !== "message") assert.fail("Expected an inbound message");
    return service.receive(event);
  };
  const connection = await messagingService.begin(owner, budId, phone);
  assert.deepEqual(await receive(messagingService, connection.message), { verified: true });
  await db.update(schema.threadTable).set({ modelId: model, reasoningEffort: "low" })
    .where(eq(schema.threadTable.threadId, connection.connection.thread_id));
  const firstSentAt = new Date(Date.now() - 3 * 60 * 60_000);
  await db.update(schema.messagingConnectionTable).set({ verifiedAt: new Date(firstSentAt.getTime() - 1000) })
    .where(eq(schema.messagingConnectionTable.id, connection.connection.connection_id));

  const runtimeEvents: { threadId: string; event: string; data: Record<string, unknown> }[] = [];
  const workerErrors: string[] = [];
  const reportError = (code: string) => { workerErrors.push(code); };
  function agentWorker() {
    const runtime = {
      startTurn() {}, setEnvironment() {}, setContextBudget() {}, markThinking() {}, finishTurn() {},
      setOutputActivity() {}, setDraftAssistant() {}, clearDraftAssistant() {}, clearToolWriting() {},
      getSnapshot: () => ({ active: true, phase: "thinking" }),
      setLastError: (_thread: string, failure: unknown) => workerErrors.push(JSON.stringify(failure)),
      emit: (threadId: string, event: { event: string; data: Record<string, unknown> }) => {
        runtimeEvents.push({ threadId, ...event }); return `cursor-${runtimeEvents.length}`;
      },
    } as unknown as AgentRuntimeStateManager;
    const repository = new InvocationRepository(db);
    const agent = new AgentService({ isMachineOnline: () => false } as unknown as TerminalSessionManager,
      runtime, { info() {}, warn() {}, error(details: unknown) {
        workerErrors.push(JSON.stringify(details, (_key, value) => value instanceof Error ? value.stack ?? value.message : value));
      } } as never, false, false, repository);
    const worker = new InvocationWorker(new ServiceInvocationExecutor(agent), repository, reportError, 1);
    agentWorkers.push(worker);
    return worker;
  }
  const invocationRows = () => db.select().from(schema.agentInvocationTable)
    .where(eq(schema.agentInvocationTable.createdByUserId, owner)).orderBy(asc(schema.agentInvocationTable.createdAt));
  const deliveryRows = () => db.select().from(schema.messagingDeliveryTable)
    .where(eq(schema.messagingDeliveryTable.createdByUserId, owner)).orderBy(asc(schema.messagingDeliveryTable.createdAt));
  const firstAgent = agentWorker();
  assert.deepEqual(await receive(messagingService, dinner, firstSentAt), { admitted: true });
  const messagingWorker = new MessagingWorker(messagingService, transport, reportError);
  await messagingWorker.drain();
  assert.equal(histories.length, 0, "the offline notice reaches the phone before any model execution");
  assert.equal(transportRequests.length, 2, "verification and one offline notice");
  assert.equal(transportRequests[1].content, offlineNotice);
  assert.equal(await firstAgent.runOnce(), true);
  assert.equal((await invocationRows())[0].status, "succeeded", JSON.stringify([...workerErrors, ...modelErrors]));
  await messagingWorker.drain();
  assert.equal(transportRequests.length, 3, "the offline notice does not suppress the automatic final reply");
  assert.equal(transportRequests[2].content, replies[0]);
  assert.deepEqual(workerErrors, []);
  await firstAgent.stop();

  // Simulated three-hour gap in provider timestamps, followed by fresh service/
  // agent instances. No test supplies the first turn's text to the second agent.
  const restartedService = new MessagingService(db);
  const restartedAgent = agentWorker();
  const secondSentAt = new Date();
  assert.ok(secondSentAt.getTime() - firstSentAt.getTime() >= 3 * 60 * 60_000);
  assert.deepEqual(await receive(restartedService, "What's the dinner location?", secondSentAt), { admitted: true });
  assert.equal(await restartedAgent.runOnce(), true);
  assert.equal((await invocationRows())[1].status, "succeeded", JSON.stringify([...workerErrors, ...modelErrors]));
  await new MessagingWorker(restartedService, transport, reportError).drain();
  assert.equal(transportRequests.length, 5, "the follow-up has a fresh offline notice and reply, with no previous-message resend");
  assert.equal(transportRequests[3].content, offlineNotice);
  assert.equal(transportRequests[4].content, replies[1]);
  assert.equal(histories.length, 2);
  assert.deepEqual(workerErrors, []);

  const invocations = await invocationRows(), deliveries = await deliveryRows();
  assert.ok(invocations.every(row => row.threadId === connection.connection.thread_id && row.createdByUserId === owner));
  assert.notEqual(invocations[0].turnId, invocations[1].turnId, "new turns retain the same conversation thread");
  const messages = await db.select().from(schema.messageTable).where(eq(schema.messageTable.threadId, connection.connection.thread_id));
  assert.equal(messages.filter(row => row.role === "user").length, 2);
  const notices = messages.filter(row => row.metadata.delivery_kind === "offline");
  assert.equal(notices.length, 2, "each accepted offline turn retains its notice in the web transcript");
  assert.ok(notices.every(row => row.content === offlineNotice && row.metadata.model_visible === false && row.createdByUserId === owner));
  assert.ok(notices.every(row => deliveries.find(delivery => delivery.messageId === row.messageId)?.status === "delivered"));
  for (const reply of replies) {
    const finals = messages.filter(row => row.role === "assistant" && row.content === reply);
    assert.equal(finals.length, 1, "web transcript and transport share the canonical assistant row");
    assert.equal(finals[0].createdByUserId, owner);
    assert.equal(finals[0].metadata.segment_kind, "final");
    const delivery = deliveries.find(row => row.messageId === finals[0].messageId)!;
    assert.equal(delivery.status, "delivered");
    assert.equal(delivery.text, finals[0].content);
    assert.ok(runtimeEvents.some(event => event.event === "agent.message" && event.data.message_id === finals[0].messageId));
  }
  const calls = await db.select().from(schema.llmCallTable).where(eq(schema.llmCallTable.createdByUserId, owner));
  assert.equal(calls.length, 2, "both turns use the normal durable provider ledger");
  assert.equal((await restartedService.inventory(owner)).connection?.thread_id, connection.connection.thread_id);
});
