import { CONTENT_REQUEST_BYTES, isContent, parseContent } from "./content-cli.js";
import { isThreadCommand, threadCommands } from "./thread-cli.js";
import { isManagement, managementCommands } from "../personal-data/automation-management.js";
import { AUTOMATION_TOOL_SCHEMAS } from "../personal-data/automation-tool-contracts.js";
import { integrationCommand, isIntegration } from "./integration-cli.js";
import { appKeyRequestSchema } from "../personal-data/app-key-contracts.js";
import { parseSourceRequestInput } from "../personal-data/source-requests.js";
import { dataCommand, dataOperation } from "./data-cli.js";
import { z } from "zod";
import { type MachineId } from "../db/schema.js";
import { ProxiedSiteValidationError } from "../proxy/proxied-site.js";
import { browserCarrier } from "../browser/transport.js";
import { parseBrowserCli, runBrowserCli } from "./browser-cli.js";
import { webViewCommand } from "./web-view-cli.js";
import { EnvelopeSchema } from "../ws/protocol.js";
import { TerminalCliStore, type CliInput, type CliSource } from "./terminal-cli-store.js";
import { subscribeCli, waitForCli } from "./terminal-cli-runtime.js";
import { CLI_VERSION, operations } from "./cli-version.js";

const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const session = z.string().regex(/^sess_[0-9A-HJKMNP-TV-Z]{26}$/);
const shell = z.string().regex(/^[a-f0-9]{64}$/);
const common = EnvelopeSchema.extend({
  id: z.string().min(1).max(64), ext: z.object({}).strict(), cli_version: z.literal(CLI_VERSION),
  binding_id: id, shell_generation: shell, execution_generation: z.string().uuid(),
  session_id: session, request_id: id,
});
const request = common.extend({
  type: z.literal("cli_request"), deadline_ms: z.number().int().positive().safe(),
});
const frame = z.union([
  request.extend({ operation: z.literal("context") }).strict(),
  request.extend({ operation: z.literal("receipt"), target_request_id: id }).strict(),
  request.extend({ operation: z.enum(operations),
    args: z.record(z.unknown()) }).strict(),
  common.extend({ type: z.literal("cli_cancel") }).strict(),
]);

type Channel = {
  machineId: MachineId;
  transportId: string;
  current(): boolean;
  send(type: string, body: Record<string, unknown>): Promise<void>;
};
type Attachment = { source: CliSource; generation: string; unsubscribe: () => void };

/** One instance per authenticated control connection. A ready status from a
 * fresh attachment replaces the previous binding, including during re-ensure. */
export class TerminalCli {
  private readonly bindings = new Map<string, Attachment>();
  private readonly pending = new Map<string, { input: CliInput; abort: AbortController }>();
  private windowStart = 0;
  private admitted = 0;
  private timer?: NodeJS.Timeout;
  private syncing?: Promise<void>;
  private dirty = false;
  private closed = false;

  constructor(private readonly store = new TerminalCliStore()) {}

  private unbind(sessionId: string) {
    const previous = this.bindings.get(sessionId);
    if (!previous) return;
    previous.unsubscribe();
    this.bindings.delete(sessionId);
    for (const { input, abort } of this.pending.values()) {
      if (input.sessionId === sessionId) abort.abort();
    }
    return previous.source;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const key of this.bindings.keys()) this.unbind(key);
    // The transport close transaction retires durable bindings, including
    // superseded connections, independently of this object's lifetime.
  }

  private async acknowledge(channel: Channel, attachment: Attachment, generation: string) {
    const { source } = attachment;
    if (!channel.current() || this.closed || this.bindings.get(source.sessionId) !== attachment) return;
    await channel.send("cli_bound", { cli_version: CLI_VERSION, session_id: source.sessionId,
      binding_id: source.bindingId, shell_generation: source.shellGeneration, execution_generation: generation });
    attachment.generation = generation;
  }

  // Notifications are hints. Coalesce a thread's many terminals and repair
  // missed notifications periodically or immediately after a stale frame.
  private refresh(channel: Channel) {
    if (this.closed || !channel.current() || !this.bindings.size) return;
    this.dirty = true;
    if (this.syncing) return;
    this.syncing = (async () => {
      while (this.dirty && !this.closed) {
        this.dirty = false;
        const rows = await this.store.generations(channel.transportId);
        for (const row of rows) {
          const entry = this.bindings.get(row.sessionId);
          if (entry?.source.bindingId === row.bindingId && entry.generation !== row.generation) {
            await this.acknowledge(channel, entry, row.generation);
          }
        }
      }
    })().catch(() => { /* Fail closed. The next refresh retries. */ }).finally(() => {
      this.syncing = undefined;
      if (this.dirty) this.refresh(channel);
    });
  }

  async status(channel: Channel, status: { session_id: string; state: string; info?: Record<string, unknown> }): Promise<void> {
    const key = status.session_id;
    if (this.closed || !channel.current()) return;
    if (status.state !== "ready") {
      if (["lost","closed","failed","error"].includes(status.state)) {
        const retired = this.unbind(key);
        if (retired) await this.store.retire(retired);
      }
      return;
    }
    const binding = id.safeParse(status.info?.cli_binding_id);
    const generation = shell.safeParse(status.info?.cli_shell_generation);
    if (!session.safeParse(key).success || !binding.success || !generation.success) {
      const retired = this.unbind(key);
      if (retired) await this.store.retire(retired);
      return;
    }
    const existing = this.bindings.get(key);
    if (existing?.source.bindingId === binding.data && existing.source.shellGeneration === generation.data) {
      this.refresh(channel);
      return;
    }
    const retired = this.unbind(key);
    if (retired) await this.store.retire(retired);
    if (this.bindings.size >= 1024 || !channel.current() || this.closed) return;
    const source = { machineId: channel.machineId, sessionId: key, transportId: channel.transportId,
      bindingId: binding.data, shellGeneration: generation.data };
    const entry: Attachment = { source, generation: "", unsubscribe: () => {} };
    this.bindings.set(key, entry);
    const epoch = await this.store.bind(source).catch(error => {
      if (this.bindings.get(key) === entry) this.unbind(key);
      throw error;
    });
    if (!epoch || this.bindings.get(key) !== entry || this.closed || !channel.current()) {
      if (this.bindings.get(key) === entry) this.unbind(key);
      if (epoch) await this.store.retire(source);
      return;
    }
    entry.unsubscribe = subscribeCli("epoch:" + epoch.threadId, () => this.refresh(channel));
    if (!this.timer) {
      this.timer = setInterval(() => this.refresh(channel), 15_000);
      this.timer.unref();
    }
    await this.acknowledge(channel, entry, epoch.generation);
    this.refresh(channel);
  }

  async receive(channel: Channel, raw: unknown): Promise<void> {
    if (this.closed || !channel.current()) return;
    const parsed = frame.safeParse(raw);
    if (!parsed.success) return;
    const data = parsed.data;
    const { session_id, binding_id, shell_generation, execution_generation, request_id } = data;
    const entry = this.bindings.get(session_id);
    if (!entry || entry.source.machineId !== channel.machineId || entry.source.transportId !== channel.transportId ||
        entry.source.bindingId !== binding_id || entry.source.shellGeneration !== shell_generation) return;
    if (data.type === "cli_cancel") {
      const item = this.pending.get(request_id);
      if (item && item.input.bindingId === binding_id && item.input.generation === execution_generation) {
        item.abort.abort();
        await this.store.cancel(item.input);
      }
      return;
    }
    const reply = { cli_version: CLI_VERSION, binding_id, shell_generation, execution_generation, request_id };
    const now = Date.now();
    if (data.deadline_ms <= now || data.deadline_ms > now + ((data.operation.startsWith("browser.") || isIntegration(data.operation) || isContent(data.operation)) ? 70_000 : ["places.nearby", "places.details"].includes(data.operation) ? 25_000 : 10_000) || this.pending.has(request_id)) return;
    if (entry.generation !== execution_generation) {
      this.refresh(channel);
      await channel.send("cli_result", { ...reply, code: "DENIED" });
      return;
    }
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.admitted = 0;
    }
    if (++this.admitted > 64 || this.pending.size >= 32 ||
        [...this.pending.values()].filter(r => r.input.sessionId === session_id).length >= 8) {
      await channel.send("cli_result", { ...reply, code: "UNAVAILABLE" });
      return;
    }
    const browser = "args" in data && data.operation === "browser.exec" ? parseBrowserCli(data.args) : null;
    if (data.operation === "browser.exec" && !browser) {
      await channel.send("cli_result", { ...reply, code: "browser_invalid_arguments" });
      return;
    }
    let handoff: CliInput["handoff"];
    if ("args" in data && data.operation === "browser.handoff") {
      const { reason } = data.args;
      if (Object.keys(data.args).length !== 1 || typeof reason !== "string" || !reason.trim() ||
          reason.length > 500 || reason.includes("\0")) {
        await channel.send("cli_result", { ...reply, code: "browser_invalid_arguments" });
        return;
      }
      const carrier = browserCarrier(channel.machineId);
      if (!carrier?.handoff || carrier.tracker.transportSessionId !== channel.transportId) {
        await channel.send("cli_result", { ...reply, code: "DENIED" });
        return;
      }
      handoff = { reason: reason.trim(), boot: carrier.bootId };
    }
    const personalData = "args" in data && dataOperation(data.operation)
      ? dataCommand.safeParse({ operation: data.operation, args: data.args }) : null;
    if (personalData && !personalData.success) {
      await channel.send("cli_result", { ...reply, code: data.operation.startsWith("contacts.") ? "contacts_invalid_arguments" : "data_invalid_arguments" });
      return;
    }
    let permission: CliInput["permission"];
    let content: CliInput["content"];
    if ("args" in data && isContent(data.operation)) {
      const limit = data.operation === "content.publish" ? CONTENT_REQUEST_BYTES : 4096;
      if (Buffer.byteLength(JSON.stringify(data.args)) <= limit) content = parseContent(data.operation, data.args) ?? undefined;
      if (!content) {
        await channel.send("cli_result", { ...reply, code: "invalid_content" });
        return;
      }
    }
    let delegation: CliInput["delegation"];
    if ("args" in data && isThreadCommand(data.operation)) {
      const parsed = threadCommands[data.operation].safeParse(data.args);
      if (!parsed.success || Buffer.byteLength(JSON.stringify(data)) > 64 * 1024) {
        await channel.send("cli_result", { ...reply, code: "invalid_thread" });
        return;
      }
      delegation = parsed.data;
    }
    let automation: CliInput["automation"];
    if ("args" in data && (isManagement(data.operation) || data.operation === "automation.request-activation" ||
        data.operation === "automation.request-existing-contacts")) {
      const name = isManagement(data.operation) ? managementCommands[data.operation]
        : data.operation === "automation.request-activation" ? "automations_request_activation" : "automations_request_existing_contacts";
      const parsed = AUTOMATION_TOOL_SCHEMAS[name].safeParse(data.args);
      if (!parsed.success || Buffer.byteLength(JSON.stringify(data)) > 64 * 1024) {
        await channel.send("cli_result", { ...reply, code: "invalid_automation" });
        return;
      }
      if (isManagement(data.operation)) automation = parsed.data;
      else permission = parsed.data;
    }
    if ("args" in data && (data.operation === "app.request" || data.operation === "source.request")) {
      try {
        if (data.operation === "source.request") permission = parseSourceRequestInput(data.args);
        else {
          const value = appKeyRequestSchema.parse(data.args);
          if (!value.destination.installation) throw new Error();
          permission = { ...value, destination: { ...value.destination, public_key: value.destination.public_key.public_key } };
        }
      } catch {
        await channel.send("cli_result", { ...reply, code: "DENIED" });
        return;
      }
    }
    const integration = "args" in data && isIntegration(data.operation)
      ? integrationCommand.safeParse({ operation: data.operation, args: data.args }) : null;
    if (integration && (!integration.success || Buffer.byteLength(JSON.stringify(data)) > 64 * 1024)) {
      await channel.send("cli_result", { ...reply, code: "invalid_input" });
      return;
    }
    const webView = "args" in data && data.operation.startsWith("web_view.")
      ? webViewCommand.safeParse({ ...data.args, operation: data.operation }) : null;
    if (webView && "args" in data && ("operation" in data.args || !webView.success)) {
      await channel.send("cli_result", { ...reply, code: "invalid_web_view" });
      return;
    }
    const input: CliInput = { ...entry.source, generation: execution_generation, requestId: request_id,
      operation: data.operation, content, delegation, automation, integration: integration?.data, personalData: personalData?.data, handoff, permission, browser: browser ?? undefined, webView: webView?.data, deadline: new Date(data.deadline_ms),
      targetRequestId: data.operation === "receipt" ? data.target_request_id : null };
    const abort = new AbortController();
    this.pending.set(request_id, { input, abort });
    const attached = () => !abort.signal.aborted && channel.current() && !this.closed &&
      this.bindings.get(session_id) === entry && Date.now() < data.deadline_ms;
    const current = () => attached() && entry.generation === execution_generation;
    try {
      const action = await this.store.admit(input, current);
      if (typeof action === "string") {
        if (action === "denied") this.refresh(channel);
        if (current()) await channel.send("cli_result", { ...reply, code: action === "busy" ? "UNAVAILABLE" : action === "denied" ? "DENIED" : action });
        return;
      }
      if (handoff || permission) {
        // A successful park rotates the epoch itself. This one reply is
        // bound to the admitted request and carries no protected payload.
        while (attached()) {
          const state = await this.store.outcome(action);
          if (state !== "queued") {
            const completed = data.operation === "automation.request-existing-contacts" ? "NO_WORK" : "ALREADY_ALLOWED";
            const code = state === "pending" ? "PENDING" : state === "completed" ? completed : "DENIED";
            if (attached()) await channel.send("cli_result", { ...reply, code });
            return;
          }
          if (!current()) await this.store.cancel(input);
          else await waitForCli(request_id, abort.signal);
        }
        await this.store.cancel(input);
        return;
      }
      if (action.state === "queued") {
        while (current() && await this.store.outcome(action) === "queued") {
          await waitForCli(request_id, abort.signal);
        }
        if (!current()) { await this.store.cancel(input); return; }
      }
      const result = content ? await this.store.deliverContent(action, current)
        : delegation || automation ? await this.store.deliverLocal(action, current)
        : integration ? await this.store.deliverIntegration(action, abort.signal, current)
        : personalData ? await this.store.deliverRead(action, current)
        : browser ? await runBrowserCli(this.store, action, browser, abort.signal, current)
        : await this.store.deliver(action, input.webView);
      if (data.operation === "thread.wait" && result?.code === "PENDING") {
        if (attached()) await channel.send("cli_result", { ...reply, code: "PENDING" });
        return;
      }
      if (current()) await channel.send("cli_result", { ...reply, ...(result ?? { code: "DENIED" }) });
    } catch (error) {
      if (content || delegation || automation || personalData || integration) await this.store.cancel(input).catch(() => {});
      if (current()) await channel.send("cli_result", { ...reply, code: error instanceof ProxiedSiteValidationError
        ? error.code : content || delegation || automation || integration || browser || handoff || permission || input.operation === "places.save" || input.operation.startsWith("web_view.") ? "UNKNOWN" : "UNAVAILABLE" });
    } finally {
      this.pending.delete(request_id);
    }
  }
}
