import { z } from "zod";
import type { ExecutedIMessageTool, IMessageToolCallDirective } from "../agent/contracts.js";
import type { AgentExecutionHooks } from "../agent/execution-lifecycle.js";
import { MessagingError, messagingConfigured } from "./config.js";
import { messagingService } from "./service.js";

const sendInput = z.object({ text: z.string().min(1).max(4000).refine(text => text.trim().length > 0) }).strict();
const safeRejections = new Set([
  "imessage_unavailable", "imessage_not_found", "imessage_not_connected", "imessage_disconnected",
  "imessage_thread_not_linked", "imessage_invalid_arguments", "imessage_invalid_text",
]);

export class IMessageAgentExecutor {
  constructor(
    private readonly messaging: Pick<typeof messagingService, "sendFromTool"> = messagingService,
    private readonly configured = messagingConfigured,
  ) {}

  async execute(threadId: string, turnId: string, directive: IMessageToolCallDirective,
    owner: string | null | undefined, signal: AbortSignal, hooks?: AgentExecutionHooks): Promise<ExecutedIMessageTool> {
    signal.throwIfAborted();
    if (!owner || !hooks?.imessageEnabled || !hooks.invocation || !this.configured()) {
      return this.result(directive, {}, "imessage_unavailable");
    }
    const parsed = sendInput.safeParse(directive.args);
    if (!parsed.success) return this.result(directive, {
      note: "Supply only text: a nonblank string of at most 4000 characters. Recipients are selected by the verified chat connection.",
    }, "imessage_invalid_arguments");

    // Lease/permission failures must stop the turn, rather than become a model retry.
    await hooks.checkpoint();
    signal.throwIfAborted();
    try {
      const queued = await this.messaging.sendFromTool({ owner, threadId, turnId,
        invocationId: hooks.invocation.id, invocationFence: hooks.invocation.fence,
        workerId: hooks.invocation.workerId, callId: directive.callId, text: parsed.data.text });
      return this.result(directive, queued);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof MessagingError && error.code === "imessage_invocation_unavailable") throw error;
      if (error instanceof MessagingError && safeRejections.has(error.code)) return this.result(directive, {}, error.code);
      // The insert may have committed before its response was lost. Halt with the
      // original durable action unresolved; a fresh model call must not resend it.
      throw new MessagingError("imessage_enqueue_unknown");
    }
  }

  private result(directive: IMessageToolCallDirective, data: Record<string, unknown>, error?: string): ExecutedIMessageTool {
    const summary = error ? `iMessage was not queued: ${error}.` : deliverySummary(data.status);
    return { directive, args: directive.args, summary, outputTruncationReason: null,
      result: { kind: "imessage", ok: !error, error, retryable: false },
      payload: { tool: directive.tool, call_id: directive.callId, args: directive.args,
        kind: "imessage", ok: !error, error, retryable: false, ...data, summary } };
  }
}

function deliverySummary(status: unknown): string {
  switch (status) {
    case "pending": return "iMessage queued for the verified person in this chat. Delivery is pending, not confirmed.";
    case "sending": return "The queued iMessage is being submitted. Delivery is not confirmed; do not send it again.";
    case "sent": return "Sendblue accepted the iMessage. Delivery and reading are not confirmed; do not send it again.";
    case "delivered": return "Sendblue reports that the iMessage was delivered. Reading is not confirmed.";
    case "read": return "Sendblue reports that the iMessage was delivered and read.";
    case "canceled": return "The queued iMessage was canceled. Review the connection in Bud before requesting another send.";
    case "failed": return "The queued iMessage failed. Review its delivery in Bud before requesting another send.";
    default: return "The iMessage outcome is uncertain. Review its delivery in Bud; do not send it again automatically.";
  }
}
