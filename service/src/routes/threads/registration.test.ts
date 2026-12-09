import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyInstance } from "fastify";
import { registerThreadRoutes, registerThreadTerminalRoutes } from "../threads.js";

type RegisteredRoute = {
  method: string;
  path: string;
};

function createServer(): FastifyInstance & { routes: RegisteredRoute[] } {
  const routes: RegisteredRoute[] = [];

  const addRoute =
    (method: string) =>
    (path: string) => {
      routes.push({ method, path });
    };

  return {
    routes,
    addHook: () => {},
    get: addRoute("GET"),
    post: addRoute("POST"),
    patch: addRoute("PATCH"),
    delete: addRoute("DELETE"),
  } as unknown as FastifyInstance & { routes: RegisteredRoute[] };
}

test("split thread route modules register the expected unique endpoint set", async () => {
  const server = createServer();

  await registerThreadRoutes(
    server,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  await registerThreadTerminalRoutes(server, {} as never, {} as never);

  const registered = server.routes.map(({ method, path }) => `${method} ${path}`).sort();
  const expected = [
    "DELETE /api/threads/:threadId",
    "GET /api/threads",
    "GET /api/me/thread-list/stream",
    "GET /api/threads/:threadId",
    "GET /api/threads/:threadId/agent/state",
    "GET /api/threads/:threadId/context-budget",
    "GET /api/threads/:threadId/model-context",
    "GET /api/threads/:threadId/agent/stream",
    "GET /api/threads/:threadId/messages",
    "GET /api/threads/:threadId/open",
    "DELETE /api/threads/:threadId/terminals/:sessionId",
    "GET /api/threads/:threadId/started",
    "GET /api/threads/:threadId/terminals",
    "GET /api/threads/:threadId/terminals/:sessionId",
    "GET /api/threads/:threadId/terminals/:sessionId/history",
    "GET /api/threads/:threadId/terminals/:sessionId/snapshot",
    "GET /api/threads/:threadId/terminals/:sessionId/stream",
    "PATCH /api/threads/:threadId/listed",
    "PATCH /api/threads/:threadId/model-preference",
    "POST /api/threads",
    "POST /api/threads/:threadId/cancel",
    "GET /api/threads/:threadId/waits",
    "POST /api/threads/:threadId/waits/stop",
    "POST /api/threads/:threadId/files/open",
    "POST /api/threads/:threadId/fork",
    "POST /api/threads/:threadId/agent/invocations/:invocationId/abandon",
    "POST /api/threads/:threadId/agent/question-requests/:requestId/responses",
    "POST /api/threads/:threadId/messages",
    "POST /api/threads/:threadId/messages/reconcile",
    "POST /api/threads/:threadId/read",
    "POST /api/threads/:threadId/terminals",
    "POST /api/threads/:threadId/terminals/:sessionId/ensure",
    "POST /api/threads/:threadId/terminals/:sessionId/input",
    "POST /api/threads/:threadId/terminals/:sessionId/interrupt",
    "POST /api/threads/:threadId/terminals/:sessionId/resize",
    "POST /api/threads/:threadId/terminals/:sessionId/restart",
  ].sort();

  assert.deepEqual(registered, expected);
  assert.equal(new Set(registered).size, registered.length);
});
