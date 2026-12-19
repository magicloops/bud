import type { FastifyInstance } from "fastify";
import { subscribeWebViews } from "../../agent/terminal-cli-runtime.js";
import { webViewNotice } from "../../agent/web-view-cli.js";
import { AgentService, getThreadContextBudgetSnapshot } from "../../agent/index.js";
import { activeTurnContextBudget, loadThreadAgentState } from "./state-loader.js";
import { AgentQuestionRequestError } from "../../agent/user-question-repository.js";
import { AskUserQuestionsContractError } from "../../agent/user-question-contracts.js";
import type { AgentRuntimeStateManager } from "../../runtime/agent-runtime-state.js";
import { endSseStream } from "../../runtime/sse-stream.js";
import {
  StreamResumeQuerySchema,
  ThreadParamsSchema,
  readLastEventId,
  requireAuthorizedThreadAccess,
} from "./shared.js";
import { z } from "zod";
import { serializeInvocation } from "../../agent/invocation-view.js";
import { InvocationError } from "../../agent/invocation-repository.js";
import { listPendingThreadWaits, unfinishedAwaitedThreads } from "../../agent/thread-waits.js";
import { db } from "../../db/client.js";

const QuestionRequestParamsSchema = ThreadParamsSchema.extend({
  requestId: z.string().min(1).max(128),
});

function summarizeQuestionResponseBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object") {
    return {
      body_type: body === null ? "null" : typeof body,
    };
  }
  if (Array.isArray(body)) {
    return {
      body_type: "array",
      length: body.length,
    };
  }

  const record = body as Record<string, unknown>;
  const answers = Array.isArray(record.answers) ? record.answers : null;
  return {
    body_type: "object",
    keys: Object.keys(record).sort(),
    schema: summarizeStringField(record.schema),
    client_response_id: summarizeStringField(record.client_response_id),
    answers_type: Array.isArray(record.answers) ? "array" : summarizeValueType(record.answers),
    ...(answers
      ? {
          answer_count: answers.length,
          answers: answers.slice(0, 10).map(summarizeResponseAnswer),
          ...(answers.length > 10 ? { answers_truncated: answers.length - 10 } : {}),
        }
      : {}),
  };
}

function summarizeResponseAnswer(answer: unknown): Record<string, unknown> {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
    return {
      answer_entry_type: Array.isArray(answer) ? "array" : answer === null ? "null" : typeof answer,
    };
  }

  const record = answer as Record<string, unknown>;
  const answerPayload = record.answer;
  return {
    keys: Object.keys(record).sort(),
    question_id: summarizeStringField(record.question_id),
    status: summarizeStringField(record.status),
    skip_reason: summarizeStringField(record.skip_reason),
    ...(answerPayload !== undefined
      ? { answer: summarizeAnswerPayload(answerPayload) }
      : { answer_type: "undefined" }),
  };
}

function summarizeAnswerPayload(answer: unknown): Record<string, unknown> {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
    return {
      answer_type: Array.isArray(answer) ? "array" : answer === null ? "null" : typeof answer,
    };
  }

  const record = answer as Record<string, unknown>;
  const kind = typeof record.kind === "string" ? record.kind : undefined;
  return {
    keys: Object.keys(record).sort(),
    kind: summarizeStringField(record.kind),
    ...(kind === "single_choice" ? { choice_id: summarizeStringField(record.choice_id) } : {}),
    ...(kind === "multi_choice" && Array.isArray(record.choice_ids)
      ? {
          choice_ids_count: record.choice_ids.length,
          choice_ids: record.choice_ids.map(summarizeStringField),
        }
      : {}),
    ...(kind === "text" && typeof record.value === "string"
      ? { value_type: "string", value_length: record.value.length }
      : {}),
    ...(kind === "number" || kind === "boolean"
      ? { value_type: summarizeValueType(record.value) }
      : {}),
  };
}

function summarizeStringField(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function summarizeValueType(value: unknown): string {
  if (Array.isArray(value)) {
    return "array";
  }
  if (value === null) {
    return "null";
  }
  return typeof value;
}

export async function registerThreadAgentRoutes(
  server: FastifyInstance,
  agentService: AgentService,
  agentRuntime: AgentRuntimeStateManager,
): Promise<void> {
  server.post("/api/threads/:threadId/agent/invocations/:invocationId/abandon", async (request, reply) => {
    const params = ThreadParamsSchema.extend({ invocationId: z.string().min(1).max(128) }).parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) return;
    const repository = agentService.durableInvocations;
    if (!repository) return reply.code(404).send({ error: "durable_admission_unavailable" });
    const body = z.object({ acknowledge_possible_effects: z.literal(true), expected_updated_at: z.string().datetime() })
      .strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_review_acknowledgement" });
    try {
      const invocation = await repository.abandonReviewed(access.viewer.userId, access.thread.threadId,
        params.invocationId, body.data.expected_updated_at);
      return reply.send({ invocation: serializeInvocation(invocation) });
    } catch (error) {
      if (error instanceof InvocationError) {
        return reply.code(error.code === "invocation_not_found" ? 404 : 409).send({ error: error.code });
      }
      throw error;
    }
  });
  server.get("/api/threads/:threadId/context-budget", async (request, reply) => {
    const { threadId } = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, threadId);
    if (!access) return;
    const runtimeSnapshot = agentRuntime.getSnapshot(threadId);
    const environment = await agentService.getEnvironmentForBud(access.thread.budId);
    const contextBudget = activeTurnContextBudget(runtimeSnapshot)
      ?? await getThreadContextBudgetSnapshot({ thread: access.thread, runtimeSnapshot, environment,
          tools: await agentService.getContextTools(environment, threadId, access.viewer.userId) });
    reply.header("Cache-Control", "no-store");
    return { context_budget: contextBudget };
  });
  server.get("/api/threads/:threadId/agent/state", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }

    const runtimeSnapshot = agentRuntime.getSnapshot(params.threadId);
    reply.header("Cache-Control", "no-store");
    reply.send(await loadThreadAgentState(access.viewer.userId, access.thread, agentService, runtimeSnapshot));
  });

  server.get("/api/threads/:threadId/agent/stream", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const query = StreamResumeQuerySchema.parse(request.query ?? {});
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }

    const resumeCursor =
      readLastEventId(request) ??
      query.after ??
      query.last_event_id ??
      null;

    const attachment = agentRuntime.attach(params.threadId, reply, {
      afterCursor: resumeCursor,
    });
    if (attachment.status === "resync_required") {
      reply.sse({
        event: "agent.resync_required",
        data: JSON.stringify({
          error: "resync_required",
          provided_cursor: attachment.provided_cursor,
        }),
      });
      endSseStream(reply);
      return;
    }

    // Live only. Replaying an old presentation would override a dismissal.
    let closed = false;
    const unsubscribeViews = subscribeWebViews(params.threadId, requestId => {
      void webViewNotice(params.threadId, access.viewer.userId, requestId).then(notice => {
        if (!closed && notice) reply.sse({ event: "web_view.changed", data: JSON.stringify(notice) });
      }).catch(() => { /* The attachment remains available through the authorized REST read. */ });
    });
    const heartbeatMs = process.env.NODE_ENV === "production" ? 5000 : 1000;
    const heartbeatInterval = setInterval(() => {
      try {
        reply.sse({ event: "heartbeat", data: JSON.stringify({ ts: Date.now() }) });
      } catch {
        clearInterval(heartbeatInterval);
      }
    }, heartbeatMs);

    reply.raw.on("close", () => {
      clearInterval(heartbeatInterval);
      closed = true;
      unsubscribeViews();
      attachment.detach();
    });
  });

  server.post("/api/threads/:threadId/cancel", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) {
      return;
    }
    const { thread } = access;
    if (agentService.durableInvocations) {
      const invocations = await agentService.durableInvocations.listForThread(access.viewer.userId, thread.threadId);
      const target = z.object({ invocation_id: z.string().min(1).max(128).optional() }).parse(request.body ?? {}).invocation_id;
      const current = target ? await agentService.durableInvocations.findForThread(access.viewer.userId,thread.threadId,target) : invocations.find(row => row.reservesThread) ?? invocations.find(row =>
        ["pending", "retry_wait", "waiting_for_machine", "waiting_for_model", "waiting_for_user"].includes(row.status));
      if (target && !current) return reply.code(404).send({error:"invocation_not_found"});
      if (current) await agentService.durableInvocations.requestCancel(access.viewer.userId, current.id);
      if (target && current?.turnId !== agentRuntime.getSnapshot(thread.threadId).turn_id) return reply.send({ok:true});
    }
    await agentService.cancelThread(thread.threadId);
    // Stop reaches the threads this one's agent started, unless they opted out.
    if (agentService.durableInvocations) {
      for (const started of await agentService.durableInvocations.cancelStartedThreads(access.viewer.userId, thread.threadId)) {
        // Nobody is watching a started thread's terminal: its running commands stop too.
        await agentService.cancelThread(started, { interruptCommands: true });
      }
    }
    reply.send({ ok: true });
  });

  // The thread's pending `thread_wait`s, with each awaited thread's live state.
  server.get("/api/threads/:threadId/waits", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) return;
    reply.send({ waits: await listPendingThreadWaits(db, access.viewer.userId, access.thread.threadId) });
  });

  // Stop awaited threads outright, as their own Stop would: one named target,
  // or every unfinished target. Only threads this thread is waiting on can be
  // stopped here. The stopped threads are told nothing; a wait on them then
  // reports them as stopped once its condition is met.
  server.post("/api/threads/:threadId/waits/stop", async (request, reply) => {
    const params = ThreadParamsSchema.parse(request.params);
    const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
    if (!access) return;
    const repository = agentService.durableInvocations;
    if (!repository) return reply.code(503).send({ error: "durable_admission_required" });
    const body = z.object({ thread_id: z.string().uuid().optional() }).strict().parse(request.body ?? {});
    const owner = access.viewer.userId;
    const targets = await unfinishedAwaitedThreads(db, owner, access.thread.threadId, body.thread_id);
    if (body.thread_id && targets.length === 0) return reply.code(404).send({ error: "awaited_thread_not_found" });
    for (const target of targets) {
      const stopped = await repository.stopThread(owner, target);
      for (const touched of stopped.threadIds) await agentService.cancelThread(touched, { interruptCommands: true });
    }
    reply.send({ waits: await listPendingThreadWaits(db, owner, access.thread.threadId) });
  });

  server.post(
    "/api/threads/:threadId/agent/question-requests/:requestId/responses",
    async (request, reply) => {
      const params = QuestionRequestParamsSchema.parse(request.params);
      const access = await requireAuthorizedThreadAccess(request, reply, params.threadId);
      if (!access) {
        return;
      }

      try {
        const result = await agentService.submitQuestionResponse({
          threadId: access.thread.threadId,
          questionRequestId: params.requestId,
          response: request.body ?? {},
          answeredByUserId: access.viewer.userId,
        });
        reply.send({
          ok: true,
          question_request_id: result.questionRequestId,
          status: result.status,
          continuation: result.continuation,
          ...(result.invocationId ? { invocation_id: result.invocationId } : {}),
          ...(result.messageId ? { message_id: result.messageId } : {}),
          ...(result.clientId ? { client_id: result.clientId } : {}),
        });
      } catch (err) {
        if (err instanceof AgentQuestionRequestError) {
          request.log.warn(
            {
              component: "agent_question_response",
              threadId: access.thread.threadId,
              questionRequestId: params.requestId,
              viewerUserId: access.viewer.userId,
              errorCode: err.code,
              statusCode: err.statusCode,
              responseBody: summarizeQuestionResponseBody(request.body ?? {}),
            },
            "Question response request failed",
          );
          reply.code(err.statusCode).send({ error: err.code });
          return;
        }
        if (err instanceof AskUserQuestionsContractError) {
          request.log.warn(
            {
              component: "agent_question_response",
              threadId: access.thread.threadId,
              questionRequestId: params.requestId,
              viewerUserId: access.viewer.userId,
              errorCode: err.code,
              errorMessage: err.message,
              responseBody: summarizeQuestionResponseBody(request.body ?? {}),
            },
            "Question response validation failed",
          );
          reply.code(400).send({ error: err.code, message: err.message });
          return;
        }
        throw err;
      }
    },
  );
}
