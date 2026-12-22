import { z } from "zod";
import type { Database } from "../db/client.js";
import { retrievalConfig } from "../web-retrieval/config.js";
import { searchSchema, readSchema, RetrievalError } from "../web-retrieval/contracts.js";
import { FirecrawlBackend } from "../web-retrieval/firecrawl.js";
import { RetrievalRepository, type RetrievalTx } from "../web-retrieval/repository.js";
import { WebRetrieval } from "../web-retrieval/retrieval.js";
import type { CliAction } from "./terminal-cli-store.js";
import { googleCommand } from "../google/mcp-commands.js";
import type { GoogleTasks } from "../google/mcp-tasks.js";

export const integrationCommand = z.union([
  z.object({ operation: z.literal("web.search"), args: searchSchema }).strict(),
  z.object({ operation: z.literal("web.read"), args: readSchema }).strict(),
  googleCommand,
]);
export type Integration = z.infer<typeof integrationCommand>;
export const isIntegration = (op: string): boolean => op.startsWith("web.") || op.startsWith("google.");
export type Check = (tx: RetrievalTx) => Promise<boolean>;
export type IntegrationReply = { code: string; result?: Record<string, unknown>; release?: Check; task?: string };

export async function runIntegration(database: Database, action: CliAction, turnId: string,
  command: Integration, check: Check, signal: AbortSignal, google?: GoogleTasks): Promise<IntegrationReply> {
  if (command.operation !== "web.search" && command.operation !== "web.read") {
    if (!google) return { code: "google_unavailable" };
    return google.run(action, command, check, signal);
  }
  const config = retrievalConfig();
  if (!config.enabled || !config.apiKey) return { code: "web_unavailable" };
  const backend = new FirecrawlBackend(config.apiKey);
  const owner = action.createdByUserId;
  const callId = "cli:" + action.requestId;
  const repository = new RetrievalRepository(database, async (tx, context) =>
    context.owner === owner && context.threadId === action.threadId && context.turnId === turnId &&
    context.callId === callId && await check(tx) ? action.generation : null);
  try {
    const result = await new WebRetrieval({ search: backend, read: backend }, repository)
      .execute(command.operation === "web.search" ? "web_search" : "web_read", command.args,
        { owner, threadId: action.threadId, turnId, callId }, signal);
    return { code: "OK", result };
  } catch (error) {
    return { code: error instanceof RetrievalError ? error.code : "web_retrieval_failed" };
  }
}
