import type { CliHandoff, CliPermission } from "./cli-wait.js";
import type { OnTerminalDispatch } from "../runtime/terminal/request-dispatcher.js";
import { EventEmitter } from "node:events";
import { Client } from "pg";
import { config } from "../config.js";
import { closeDisabledSiteStreams } from "../proxy/proxied-site.js";
import { TerminalCliStore } from "./terminal-cli-store.js";

// Hints contain only references. A lost or spurious notification changes
// latency, never who can claim work or receive a result.
const hints = new EventEmitter();
hints.setMaxListeners(0);
export function subscribeCli(key: string, notify: () => void): () => void {
  hints.on(key, notify);
  return () => hints.off(key, notify);
}

export function subscribeWebViews(threadId: string, notify: (requestId: string) => void): () => void {
  const key = "view:" + threadId;
  hints.on(key, notify);
  return () => hints.off(key, notify);
}

export function notifyCliWait(invocationId: string): void {
  hints.emit("wait:" + invocationId);
}

export function waitForCli(requestId: string, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const unsubscribe = subscribeCli("done:" + requestId, finish);
    const timer = setTimeout(finish, 120);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

// Only start listening after the frame is on the wire. If the terminal
// replies during a claim, join that transaction before recording any result.
// A winning park detaches only this caller, never the running program.
export async function duringTerminal<T>(id: string, execute: (sent: OnTerminalDispatch) => Promise<T>,
  claim: () => Promise<CliHandoff | CliPermission | null>): Promise<{ wait: CliHandoff | CliPermission } | { value: T }> {
  let checking: Promise<CliHandoff | CliPermission | null> | undefined;
  let unsubscribe: (() => void) | undefined;
  const sent: OnTerminalDispatch = detach => {
    unsubscribe?.();
    unsubscribe = subscribeCli("wait:" + id, () => {
      if (checking) return;
      checking = claim();
      void checking.then(wait => {
        if (wait) detach();
        else checking = undefined;
      }, detach);
    });
  };
  const result = await execute(sent).then(value => ({ value }), (error: unknown) => ({ error }))
    .finally(() => unsubscribe?.());
  const wait = await checking;
  if (wait) return { wait };
  if ("error" in result) throw result.error;
  return result;
}

/** Runs beside the invocation pump, including while every agent slot is
 * occupied awaiting terminal output. The durable lease is checked in SQL. */
export class TerminalCliRuntime {
  private client?: Client;
  private connecting?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private pump?: Promise<void>;
  private requested = false;
  private nextCleanup = 0;
  private nextWaitScan = 0;
  private nextConnect = 0;

  constructor(private readonly workerId: string, private readonly report: () => void,
    private readonly store = new TerminalCliStore(), private readonly url = config.databaseUrl) {}

  async start(): Promise<void> {
    if (this.timer) return;
    await this.store.verifySchema();
    this.timer = setInterval(() => this.tick(), 500);
    this.timer.unref();
    this.tick();
    await this.connecting;
  }

  private tick() {
    if (!this.client && !this.connecting && Date.now() >= this.nextConnect) {
      this.nextConnect = Date.now() + 5000;
      this.connecting = this.listen().catch(this.report).finally(() => { this.connecting = undefined; });
    }
    this.wake();
  }

  private async listen() {
    const client = new Client({ connectionString: this.url, connectionTimeoutMillis: 2500 });
    const lost = () => {
      if (this.client === client) {
        this.client = undefined;
        void client.end().catch(this.report);
      }
    };
    client.on("error", lost);
    client.on("end", lost);
    try {
      await client.connect();
      client.on("notification", message => {
        const hint = message.payload;
        if (message.channel !== "bud_terminal_cli" || !hint || hint.length > 100) return;
        if (hint.startsWith("view:")) {
          const [, threadId, requestId] = hint.split(":");
          if (threadId && requestId) hints.emit("view:" + threadId, requestId);
        } else if (hint.startsWith("disabled:")) {
          const id = hint.slice("disabled:".length);
          void this.store.isDisabled(id).then(disabled => {
            if (disabled) closeDisabledSiteStreams(id);
          }).catch(this.report);
        } else if (hint === "work:" + this.workerId) this.wake();
        else if (hint.startsWith("wait:") || hint.startsWith("epoch:") || hint.startsWith("done:")) hints.emit(hint);
      });
      await client.query("LISTEN bud_terminal_cli");
      if (!this.timer) { await client.end(); return; }
      this.client = client;
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  }

  private wake() {
    if (!this.timer) return;
    this.requested = true;
    if (this.pump) return;
    this.pump = this.drain().catch(this.report).finally(() => {
      this.pump = undefined;
      if (this.requested) this.wake();
    });
  }

  private async drain() {
    this.requested = false;
    if (Date.now() >= this.nextCleanup) {
      this.nextCleanup = Date.now() + 5000;
      await this.store.expire();
    }
    // One indexed scan per worker for all long terminal waits. Covers a
    // request racing registration and a disconnected LISTEN client.
    if (Date.now() >= this.nextWaitScan && hints.eventNames().some(name => String(name).startsWith("wait:"))) {
      this.nextWaitScan = Date.now() + 1000;
      for (const id of await this.store.waitingInvocations(this.workerId)) if (id) notifyCliWait(id);
    }
    for (let n = 0; this.timer && n < 32; n++) {
      if (!await this.store.work(this.workerId)) break;
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.connecting;
    const client = this.client;
    this.client = undefined;
    await client?.end();
    await this.pump;
  }
}
