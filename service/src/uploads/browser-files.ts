import type { BrowserAgentContext } from '../agent/browser-tool-executor.js';
import { agentFile } from './agent.js';
import { FileError } from './contracts.js';
import { issueTransfer, revokeTransfer } from './grants.js';

/** Per-dispatch bearer grants never enter model arguments or durable receipts. */
export async function browserFiles(context: BrowserAgentContext, ids: string[], authorized: () => Promise<boolean>) {
  const entries: Record<string, unknown> = {}, tickets: string[] = [];
  try {
    for (const id of ids) {
      const file = await agentFile(context, id);
      const check = async () => {
        if (!await authorized()) throw new FileError('file_transfer_revoked', 403);
        return agentFile(context, id);
      };
      const transfer = issueTransfer('download', {begin:check, check}, 30_000);
      tickets.push(transfer.ticket);
      entries[id] = {...transfer, name:file.name, mime_type:file.mimeType, size_bytes:file.sizeBytes, sha256:file.sha256};
    }
  } catch (error) { for (const ticket of tickets) revokeTransfer(ticket); throw error; }
  return {
    // The closure holds grants; printing its function does not reveal credentials.
    prefix: `var uploads = ((grants) => Object.freeze({attach: async (target_id, reference, observation_id, file_id) => { if (!Object.hasOwn(grants,file_id)) throw Error('browser_file_not_selected'); return repl.attachFile(grants[file_id],target_id,reference,observation_id); }}))(${JSON.stringify(entries)});\n`,
    dispose() { for (const ticket of tickets) revokeTransfer(ticket); },
  };
}
