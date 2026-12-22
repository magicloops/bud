import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prepared } from "./mcp-commands.js";

const protocol = "2026-07-28";
const endpoints = {
  gmail: "https://gmailmcp.googleapis.com/mcp/v1",
  calendar: "https://calendarmcp.googleapis.com/mcp/v1",
  drive: "https://drivemcp.googleapis.com/mcp/v1",
};
const choices = z.enum(["ALLOW_ONCE", "DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_AUDIENCE_ALWAYS",
  "ALLOW_RESOURCE_ALWAYS", "ALLOW_OWNER_ALWAYS"]);
const text = z.string().min(1).max(8192);
const challenge = z.object({
  requestState: z.string().min(1).max(16384),
  inputRequests: z.object({ approval_choice: z.object({
    method: z.literal("elicitation/create"), params: z.object({
      mode: z.literal("form"), message: text, requestedSchema: z.object({
        type: z.literal("object"), required: z.tuple([z.literal("approval_choice")]),
        properties: z.object({ approval_choice: z.object({ type: z.literal("string"), title: text,
          enum: z.array(choices).min(2).max(6), enumNames: z.array(text).min(2).max(6) }) }).strict(),
      }),
    }),
  }) }).strict(),
});
export type Challenge = { state: string; message: string; title: string; options: { value: string; label: string }[] };
export type McpOutput = { prompt: Challenge } | { data: Record<string, unknown> };
export class GoogleMcp {
  constructor(private readonly send: typeof fetch) {}

  async invoke(op: Prepared, token: string, signal: AbortSignal,
    continuation?: { state: string; answer: string }): Promise<McpOutput> {
    const id = randomUUID();
    const body = JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params: {
      name: op.name, arguments: op.args,
      _meta: { "io.modelcontextprotocol/protocolVersion": protocol,
        "io.modelcontextprotocol/clientInfo": { name: "Bud", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
      ...(continuation && { requestState: continuation.state, inputResponses: { approval_choice: {
        action: "accept", content: { approval_choice: choices.parse(continuation.answer) } } } }),
    } });
    if (Buffer.byteLength(body) > 65536) throw new Error("google_request_limit");
    const response = await this.send(endpoints[op.service], { method: "POST", body, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), headers: { Authorization: "Bearer " + token,
        "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": protocol } });
    const type = response.headers.get("content-type")?.split(";")[0].trim();
    if (!response.ok || !response.body || !["application/json","text/event-stream"].includes(type ?? "")) {
      await response.body?.cancel();
      throw new Error("google_mcp_failed");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 1048576) throw new Error("google_response_limit");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    signal.throwIfAborted();
    const raw = new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
    const events = type === "application/json" ? [raw] : raw.split(/\r?\n\r?\n/)
      .map(event => event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n")).filter(Boolean);
    const replies = events.map(event => JSON.parse(event)).filter(e => e.id === id);
    if (replies.length !== 1 || replies[0].jsonrpc !== "2.0" || replies[0].error) throw new Error("google_mcp_failed");
    const result = replies[0].result;
    if (result?.isError) throw new Error("google_mcp_failed");
    if (result?.resultType === "input_required") {
      const form = challenge.parse(result);
      const { message, requestedSchema } = form.inputRequests.approval_choice.params;
      const field = requestedSchema.properties.approval_choice;
      if (field.enum.length !== field.enumNames.length || new Set(field.enum).size !== field.enum.length ||
        !field.enum.includes("DENY_ONCE") || !field.enum.includes("ALLOW_ONCE")) throw new Error("google_unsupported_review");
      return { prompt: { state: form.requestState, message, title: field.title,
        options: field.enum.map((value, i) => ({ value, label: field.enumNames[i] })) } };
    }
    if (result?.resultType !== "complete") throw new Error("google_invalid_response");
    const data = result.structuredContent ?? JSON.parse(z.tuple([z.object({ type: z.literal("text"),
      text: z.string() })]).parse(result.content)[0].text);
    return { data: z.record(z.unknown()).parse(data) };
  }
}
