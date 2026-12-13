import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { HYDRATED_IMAGE_LIMIT } from "../browser/image-references.js";
import type { BrowserToolExecutor, BrowserBackendResult } from "./browser-tool-executor.js";
import { browserImages } from "../browser/image-artifacts.js";
import type { CliAction, TerminalCliStore } from "./terminal-cli-store.js";
import { parseBrowserInput } from "./browser-tools.js";

export type BrowserCliInput = { code: string; summary: string };

export function parseBrowserCli(args: Record<string, unknown>): BrowserCliInput | null {
  if (Object.keys(args).length !== 2 || typeof args.code !== "string" || !args.code.trim()) return null;
  try { return parseBrowserInput("browser_exec", args) as BrowserCliInput; }
  catch { return null; }
}

// BrowserControl owns the live controllers. Share the server's executor with
// both gateways so a CLI request observes the same takeover and recovery state.
let browser: BrowserToolExecutor | undefined;
export function registerCliBrowser(executor: BrowserToolExecutor): () => void {
  if (browser) throw new Error("browser_cli_already_registered");
  browser = executor;
  return () => { if (browser === executor) browser = undefined; };
}

export async function runBrowserCli(store: TerminalCliStore, action: CliAction, input: BrowserCliInput,
  cancellation: AbortSignal, current: () => boolean): Promise<{ code: string; result?: Record<string, unknown> }> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(Math.max(1, action.deadline.getTime() - Date.now()))]);
  const context = await store.browserContext(action, input, signal);
  if (!context?.cli || !current()) return { code: "DENIED" };
  const callId = "cli_" + action.requestId;
  const executor = browser;
  let result: BrowserBackendResult = { ok: false, outcome: "rejected", error: "browser_unavailable" };
  if (executor && await executor.available(context) && current()) {
    const { payload } = await executor.execute(context, { type: "tool_call", tool: "browser_exec", callId, args: input });
    // Never send the source, provider metadata or carrier identifiers to the shell.
    const { ok, outcome, error, data } = payload as BrowserBackendResult;
    result = { ok, outcome, error, data };
  }
  const ids: string[] = [];
  if (result.outcome !== "rejected" && !result.data?.output_withheld && Array.isArray(result.data?.images)) {
    for (const ref of result.data.images.slice(0, 2)) {
      if (typeof ref?.id !== "string" || ids.includes(ref.id)) continue;
      const image = await browserImages.get(ref.id, action.createdByUserId, action.threadId, callId);
      if (image?.bud === action.machineId) ids.push(ref.id);
    }
  }
  if (!await store.finishBrowser(action, context.cli.dispatchId, result, ids, current)) return { code: "UNKNOWN" };
  if (result.data?.output_withheld) return { code: result.outcome === "unknown" ? "UNKNOWN" : "DENIED" };
  return { code: "OK", result: { action: "exec", ...result,
    data: { ...result.data, images: ids.map(id => ({ id })) } } };
}

// Consume only committed references. A failed transcript insert rolls this
// back too. The next terminal result in the turn can carry several cells.
export async function takeBrowserCliImages(tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  lease: { id: string; fence: number; workerId: string }, threadId: string, owner: string,
): Promise<{ id: string; request_id: string }[]> {
  const records = await tx.execute<{ request_id: string; browser_images: string[] }>(sql`
    with pending as (
      select a.machine_id,a.request_id,a.browser_images,a.settled_at
      from terminal_cli_action a
      join agent_invocation i on i.id=a.invocation_id and i.fence=a.fence and i.worker_id=a.worker_id
        and i.created_by_user_id=a.created_by_user_id and i.thread_id=a.thread_id and i.bud_id=a.bud_id
      join bud_machine g on g.machine_id=a.machine_id and g.bud_id=a.bud_id and g.is_default
        and g.created_by_user_id=a.created_by_user_id
      where a.invocation_id=${lease.id} and a.fence=${lease.fence} and a.worker_id=${lease.workerId}
        and a.thread_id=${threadId} and a.created_by_user_id=${owner} and a.browser_images is not null
        and i.status='running' and i.cancel_requested_at is null and i.lease_expires_at>clock_timestamp()
      for update of a
    ), consumed as (
      update terminal_cli_action a set browser_images=null from pending p
      where a.machine_id=p.machine_id and a.request_id=p.request_id
      returning p.request_id,p.browser_images,p.settled_at
    )
    select request_id,browser_images from consumed order by settled_at desc, request_id desc limit ${HYDRATED_IMAGE_LIMIT}`);
  return records.rows.reverse().flatMap(({ request_id, browser_images }) =>
    browser_images.map(id => ({ id, request_id }))).slice(-HYDRATED_IMAGE_LIMIT);
}
