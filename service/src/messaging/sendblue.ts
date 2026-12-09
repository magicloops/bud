import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const MAX_IMESSAGE_TEXT_LENGTH = 4000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const phone = z.string().regex(/^\+[1-9]\d{6,14}$/);
const handle = z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/);
const statuses = ["REGISTERED", "PENDING", "QUEUED", "ACCEPTED", "SENT", "DELIVERED", "READ", "DECLINED", "ERROR"] as const;
export type SendblueStatus = typeof statuses[number];
export type MessagingService = "imessage" | "sms" | "rcs";

export interface SendblueConfig {
  apiKey: string;
  apiSecret: string;
  fromNumber: string;
  webhookSecret: string;
}

export class SendblueError extends Error {
  constructor(
    public readonly code: "invalid_config" | "invalid_message" | "invalid_webhook" | "send_cancelled" | "provider_rejected" | "send_outcome_unknown",
    public readonly outcome: "not_sent" | "unknown",
    public readonly retryable = false,
  ) {
    super(code);
    this.name = "SendblueError";
  }
}

export type SendblueWebhook = {
  kind: "message";
  messageId: string;
  from: string;
  to: string;
  text: string;
  sentAt: string;
  service: MessagingService;
  hasMedia: boolean;
  replyToMessageId?: string;
} | {
  kind: "status";
  messageId: string;
  from: string;
  to: string;
  status: SendblueStatus;
  service: MessagingService | null;
  updatedAt: string | null;
} | {
  kind: "ignored";
  reason: "unsupported_event" | "unsupported_address" | "wrong_line" | "group_message" | "media_only" | "empty_message" | "unknown_status";
};

const webhookSchema = z.object({
  message_handle: handle,
  is_outbound: z.boolean(),
  from_number: z.string().min(1).max(320),
  to_number: z.string().min(1).max(320),
  number: z.string().max(320).nullish(),
  sendblue_number: z.string().max(320).nullish(),
  content: z.string().max(18996).nullish(),
  status: z.string().max(40),
  service: z.string().max(40).nullish(),
  date_sent: z.string().datetime({ offset: true }).nullish(),
  date_updated: z.string().datetime({ offset: true }).nullish(),
  media_url: z.string().max(8192).nullish(),
  message_type: z.string().max(80).nullish(),
  group_id: z.string().max(300).nullish(),
  participants: z.array(z.string().max(320)).max(100).nullish(),
  reply_to: z.object({ message_handle: handle }).nullish(),
});

function service(value: string | null | undefined): MessagingService | null {
  const normalized = value?.toLowerCase();
  return normalized === "imessage" || normalized === "sms" || normalized === "rcs" ? normalized : null;
}

/** Sendblue uses a static shared secret, not a payload HMAC or timestamp signature. */
export function verifySendblueWebhook(
  headers: Record<string, string | string[] | undefined>, secret: string,
): boolean {
  const received = headers["sb-signing-secret"];
  if (!secret || typeof received !== "string" || received.length > 1024) return false;
  const expectedBytes = Buffer.from(secret), receivedBytes = Buffer.from(received);
  return expectedBytes.length === receivedBytes.length && timingSafeEqual(expectedBytes, receivedBytes);
}

/** Call only after webhook authentication. Owner/thread resolution belongs to Bud. */
export function parseSendblueWebhook(body: unknown, fromNumber: string): SendblueWebhook {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SendblueError("invalid_webhook", "not_sent");
  // Non-message account events (typing, calls, contacts) are not agent input.
  if (!("message_handle" in body)) return { kind: "ignored", reason: "unsupported_event" };
  const parsed = webhookSchema.safeParse(body);
  if (!parsed.success) throw new SendblueError("invalid_webhook", "not_sent");
  const message = parsed.data;
  if (!phone.safeParse(message.from_number).success || !phone.safeParse(message.to_number).success) {
    return { kind: "ignored", reason: "unsupported_address" };
  }
  const line = message.is_outbound ? message.from_number : message.to_number;
  const contact = message.is_outbound ? message.to_number : message.from_number;
  if (line !== fromNumber || contact === fromNumber || (message.sendblue_number && message.sendblue_number !== line)) {
    return { kind: "ignored", reason: "wrong_line" };
  }
  if (message.group_id || message.participants?.some(participant => participant !== line && participant !== contact)) {
    return { kind: "ignored", reason: "group_message" };
  }
  if (message.number && message.number !== contact) throw new SendblueError("invalid_webhook", "not_sent");
  if (message.message_type && message.message_type !== "message") return { kind: "ignored", reason: "unsupported_event" };
  const transport = service(message.service);
  if (message.is_outbound) {
    const status = z.enum(statuses).safeParse(message.status);
    if (!status.success) return { kind: "ignored", reason: "unknown_status" };
    return { kind: "status", messageId: message.message_handle, from: line, to: contact, status: status.data,
      service: transport, updatedAt: message.date_updated ?? message.date_sent ?? null };
  }
  if (message.status !== "RECEIVED" || !transport) return { kind: "ignored", reason: "unsupported_event" };
  if (!message.content?.trim()) return { kind: "ignored", reason: message.media_url ? "media_only" : "empty_message" };
  if (!message.date_sent) throw new SendblueError("invalid_webhook", "not_sent");
  return { kind: "message", messageId: message.message_handle, from: contact, to: line, text: message.content,
    sentAt: message.date_sent, service: transport, hasMedia: Boolean(message.media_url),
    ...(message.reply_to ? { replyToMessageId: message.reply_to.message_handle } : {}) };
}

export interface SendTextInput {
  to: string;
  text: string;
  statusCallbackUrl?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface SendTextResult {
  messageId: string;
  status: SendblueStatus;
  service: MessagingService | null;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("empty_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("response_too_large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** No internal retries: the delivery ledger owns attempts and uncertain outcomes. */
export class SendblueProvider {
  readonly fromNumber: string;
  private readonly request: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: SendblueConfig, options: { fetch?: typeof fetch; timeoutMs?: number } = {}) {
    if (!phone.safeParse(config.fromNumber).success || !config.apiKey.trim() || !config.apiSecret.trim()
      || config.webhookSecret.length < 32 || config.webhookSecret.length > 1024) {
      throw new SendblueError("invalid_config", "not_sent");
    }
    this.fromNumber = config.fromNumber;
    this.request = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 20_000) {
      throw new SendblueError("invalid_config", "not_sent");
    }
  }

  verifyWebhook(headers: Record<string, string | string[] | undefined>): boolean {
    return verifySendblueWebhook(headers, this.config.webhookSecret);
  }

  parseWebhook(body: unknown): SendblueWebhook {
    return parseSendblueWebhook(body, this.fromNumber);
  }

  async sendText(input: SendTextInput): Promise<SendTextResult> {
    if (!phone.safeParse(input.to).success || input.to === this.fromNumber || typeof input.text !== "string"
      || !input.text.trim() || input.text.length > MAX_IMESSAGE_TEXT_LENGTH) {
      throw new SendblueError("invalid_message", "not_sent");
    }
    if (input.statusCallbackUrl !== undefined) {
      let callback: URL;
      try { callback = new URL(input.statusCallbackUrl); } catch { throw new SendblueError("invalid_message", "not_sent"); }
      if (callback.protocol !== "https:" || callback.username || callback.password || callback.hash || input.statusCallbackUrl.length > 2048) {
        throw new SendblueError("invalid_message", "not_sent");
      }
    }
    if (input.idempotencyKey !== undefined && !/^[\x21-\x7e]{1,200}$/.test(input.idempotencyKey)) {
      throw new SendblueError("invalid_message", "not_sent");
    }
    if (input.signal?.aborted) throw new SendblueError("send_cancelled", "not_sent");
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout.signal]) : timeout.signal;
    try {
      const response = await this.request("https://api.sendblue.com/api/send-message", {
        method: "POST", redirect: "error", signal,
        headers: { "content-type": "application/json", "sb-api-key-id": this.config.apiKey,
          "sb-api-secret-key": this.config.apiSecret,
          ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}) },
        body: JSON.stringify({ number: input.to, from_number: this.fromNumber, content: input.text,
          ...(input.statusCallbackUrl ? { status_callback: input.statusCallbackUrl } : {}) }),
      });
      if ([400, 401, 403, 404, 413, 422, 429].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        throw new SendblueError("provider_rejected", "not_sent", response.status === 429);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new SendblueError("send_outcome_unknown", "unknown");
      }
      const parsed = z.object({ message_handle: handle, status: z.enum(statuses), service: z.string().max(40).nullish(),
        from_number: phone.optional(), to_number: phone.optional(), number: phone.optional() }).safeParse(await readBoundedJson(response));
      if (!parsed.success || (parsed.data.from_number && parsed.data.from_number !== this.fromNumber)
        || (parsed.data.to_number && parsed.data.to_number !== input.to) || (parsed.data.number && parsed.data.number !== input.to)) {
        throw new SendblueError("send_outcome_unknown", "unknown");
      }
      return { messageId: parsed.data.message_handle, status: parsed.data.status, service: service(parsed.data.service) };
    } catch (error) {
      if (error instanceof SendblueError) throw error;
      // Neither a network error nor a malformed response proves that no text left Sendblue.
      throw new SendblueError("send_outcome_unknown", "unknown");
    } finally {
      clearTimeout(timer);
    }
  }
}
