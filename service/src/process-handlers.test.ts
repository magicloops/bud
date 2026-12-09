import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { FastifyBaseLogger } from "fastify";
import { installProcessHandlers } from "./process-handlers.js";

function harness(shutdown: (reason: string) => Promise<void>, deadlineMs = 1_000) {
  const logs: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
  const record = (level: string) => (fields: Record<string, unknown>, msg: string) => logs.push({ level, msg, fields });
  const log = { error: record("error"), fatal: record("fatal") } as unknown as FastifyBaseLogger;
  const exits: number[] = [];
  const emitter = new EventEmitter();
  const fake = Object.assign(emitter, { exit: (code?: number) => { exits.push(code ?? 0); } }) as unknown as NodeJS.Process;
  installProcessHandlers({ log, shutdown, process: fake, deadlineMs });
  return { logs, exits, emit: (event: string, ...args: unknown[]) => emitter.emit(event, ...args) };
}

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

test("an unhandled rejection is logged and the service keeps running", async () => {
  let shutdowns = 0;
  const { logs, exits, emit } = harness(async () => { shutdowns++; });
  emit("unhandledRejection", new Error("query failed"));
  await tick();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "error");
  assert.equal(logs[0].msg, "Unhandled promise rejection");
  assert.equal((logs[0].fields.err as Error).message, "query failed");
  assert.equal(shutdowns, 0);
  assert.deepEqual(exits, []);
});

test("an uncaught exception is logged, closes the server, then exits with status 1", async () => {
  const reasons: string[] = [];
  const { logs, exits, emit } = harness(async reason => { reasons.push(reason); });
  emit("uncaughtException", new Error("write after end"), "uncaughtException");
  await tick();
  assert.equal(logs[0].level, "fatal");
  assert.deepEqual(reasons, ["uncaughtException"]);
  assert.deepEqual(exits, [1]);
});

test("a shutdown that hangs still exits at the deadline", async () => {
  const { exits, emit } = harness(() => new Promise<void>(() => {}), 20);
  emit("uncaughtException", new Error("boom"), "uncaughtException");
  await tick(5);
  assert.deepEqual(exits, []);
  await tick(40);
  assert.deepEqual(exits, [1]);
});

test("a second uncaught exception is logged without starting a second shutdown", async () => {
  let shutdowns = 0;
  const { logs, exits, emit } = harness(async () => { shutdowns++; });
  emit("uncaughtException", new Error("first"), "uncaughtException");
  emit("uncaughtException", new Error("second"), "uncaughtException");
  await tick();
  assert.equal(logs.filter(entry => entry.level === "fatal").length, 2);
  assert.equal(shutdowns, 1);
  assert.deepEqual(exits, [1]);
});
