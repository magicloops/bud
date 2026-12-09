import type { FastifyBaseLogger } from "fastify";

/** How long a shutdown after an uncaught exception may take before the process exits anyway. */
export const UNCAUGHT_EXIT_DEADLINE_MS = 10_000;

type Process = Pick<NodeJS.Process, "on" | "exit">;

/**
 * Process-level handlers for failures nothing else caught. These are a safety net:
 * each gap should still be fixed where it happens.
 *
 * - An unhandled promise rejection means one operation failed. It is logged and
 *   the service keeps running. Node's default is to exit, which here drops every
 *   SSE stream and daemon connection on the one instance for a single failure.
 * - An uncaught exception may have left in-memory state (connection maps,
 *   trackers) half-updated, so continuing is not safe. It is logged, the server
 *   is closed, and the process exits with status 1 for Render to restart it. If
 *   the close does not finish within the deadline, it exits anyway.
 */
export function installProcessHandlers(input: {
  log: FastifyBaseLogger;
  shutdown: (reason: string) => Promise<void>;
  process?: Process;
  deadlineMs?: number;
}): void {
  const target = input.process ?? process;
  const deadlineMs = input.deadlineMs ?? UNCAUGHT_EXIT_DEADLINE_MS;
  let exiting = false;

  target.on("unhandledRejection", (reason: unknown) => {
    input.log.error({ err: reason, component: "process" }, "Unhandled promise rejection");
  });

  target.on("uncaughtException", (err: Error, origin: string) => {
    input.log.fatal({ err, origin, component: "process" }, "Uncaught exception; shutting down");
    if (exiting) return;
    exiting = true;
    const deadline = setTimeout(() => target.exit(1), deadlineMs);
    void input.shutdown("uncaughtException")
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(deadline);
        target.exit(1);
      });
  });
}
