import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import fastifySseV2 from "fastify-sse-v2";
import { AgentRuntimeStateManager } from "./agent-runtime-state.js";
import { endSseStream } from "./sse-stream.js";

/** A server whose responses record any 'error' instead of crashing the test process. */
async function server(routes: (app: FastifyInstance, errors: string[]) => void) {
  const app = Fastify();
  await app.register(fastifySseV2);
  const errors: string[] = [];
  app.addHook("onRequest", async (_request, reply) => {
    reply.raw.on("error", (error: NodeJS.ErrnoException) => errors.push(error.code ?? error.name));
  });
  routes(app, errors);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  return { app, errors, port };
}

/** The whole body of a GET, once the server ends it. */
function body(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    httpRequest({ host: "127.0.0.1", port, path }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.on("end", () => resolve(text));
    }).on("error", reject).end();
  });
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test("endSseStream delivers the queued events, then ends the response", async () => {
  const { app, errors, port } = await server(app => {
    app.get("/", (_request, reply: FastifyReply) => {
      reply.sse({ event: "first", data: "{}" });
      reply.sse({ event: "resync_required", data: "{}" });
      endSseStream(reply);
      endSseStream(reply);
    });
  });
  try {
    const text = await body(port, "/");
    await settle();
    assert.match(text, /event: first/);
    assert.match(text, /event: resync_required/);
    assert.deepEqual(errors, []);
  } finally { await app.close(); }
});

test("a burst of agent resyncs ends the agent stream once, with nothing written after the end", async () => {
  const runtime = new AgentRuntimeStateManager();
  let attached!: () => void;
  const ready = new Promise<void>(resolve => { attached = resolve; });
  const { app, errors, port } = await server(app => {
    app.get("/", (_request, reply: FastifyReply) => {
      runtime.attach("thread", reply);
      attached();
    });
  });
  try {
    const received = body(port, "/");
    await ready;
    // As after the Bud delete: several failed publications in a row, then ordinary events.
    for (let i = 0; i < 8; i++) runtime.invalidateReplay();
    runtime.emit("thread", { event: "transcript.invalidated", data: { message_ids: ["later"] } });
    const text = await received;
    await settle();
    assert.equal(text.match(/event: agent\.resync_required/g)?.length, 1);
    assert.doesNotMatch(text, /later/);
    assert.deepEqual(errors, []);
  } finally { await app.close(); }
});
