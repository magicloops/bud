import { mkdir, readdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { monotonicFactory } from 'ulid';
import { pool } from '../db/client.js';
import type { CanonicalContentBlock, CanonicalMessage } from '../llm/types.js';
import type { ProviderInvocationContext } from '../llm/provider.js';
import { threadMayUseMachine } from '../machines/grants.js';
import { selectHydratedImageReferences, imageReferences } from './image-references.js';

const directory = resolve(process.env.BUD_BROWSER_ARTIFACT_DIR ?? '.bud-data/browser-images');
const TTL = 7 * 24 * 60 * 60 * 1000;
const MAX = 1_400_000;
export type ImageArtifact = {
  id: string; owner: string; thread: string; bud: string; call: string;
  session: string; generation: string; epoch: number; target: string; document: string;
  expires_at: number; image: string; mime_type: 'image/png' | 'image/jpeg';
};
export class ImageArtifacts {
  private nextId = monotonicFactory();
  private writing: Promise<unknown> = Promise.resolve();
  constructor(private readonly path = directory) {}
  put(value: Omit<ImageArtifact, 'id' | 'expires_at'>) {
    const operation = this.writing.then(() => this.write(value));
    this.writing = operation.catch(() => {});
    return operation;
  }
  private async write(value: Omit<ImageArtifact, 'id' | 'expires_at'>) {
    if (value.image.length > MAX) throw Error('browser_image_limit');
    await mkdir(this.path, { recursive: true, mode: 0o700 });
    const names = await readdir(this.path);
    // Bound storage and clean expired images, without retaining a second index.
    let kept = 0;
    for (const name of names) {
      if (!/^\d+-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(name)) continue;
      if (Number(name.split('-')[0]) < Date.now()) await unlink(join(this.path, name)).catch(() => {});
      else kept++;
    }
    if (kept >= 128) throw Error('browser_image_capacity');
    const expires_at = Date.now() + TTL;
    const id = `${expires_at}-${this.nextId()}`;
    const artifact = { ...value, id, expires_at };
    await writeFile(join(this.path, `${id}.json`), JSON.stringify(artifact), { flag: 'wx', mode: 0o600 });
    return { id, mime_type: value.mime_type, expires_at: new Date(expires_at).toISOString() };
  }
  async latest(owner: string, thread: string, session: string, generation: string) {
    const names = await readdir(this.path).catch(() => [] as string[]);
    for (const name of names.sort().reverse()) {
      if (!name.endsWith('.json')) continue;
      const value = await this.get(name.slice(0, -5), owner, thread);
      if (value?.session === session && value.generation === generation)
        return { image: value.image, mime_type: value.mime_type, captured_at: value.expires_at - TTL };
    }
    return null;
  }
  async get(id: string, owner: string, thread: string, call?: string): Promise<ImageArtifact | null> {
    if (!/^\d+-[0-9A-HJKMNP-TV-Z]{26}$/.test(id) || Number(id.split('-')[0]) <= Date.now()) return null;
    try {
      const value: ImageArtifact = JSON.parse(await readFile(join(this.path, `${id}.json`), 'utf8'));
      if (value.owner !== owner || value.thread !== thread || (call && value.call !== call) || value.image.length > MAX || value.expires_at <= Date.now()) return null;
      return value;
    } catch { return null; }
  }
}
export const browserImages = new ImageArtifacts();

// Hydrate immediately before the provider call, after diagnostic recording.
// Durable transcript/ledger retains only immutable artifact references.
export async function hydrateBrowserImages(messages: CanonicalMessage[], context: ProviderInvocationContext | undefined, vision: boolean,
  store = browserImages, authorize = async (owner: string, thread: string) => {
    const result = await pool.query(`select t.thread_id from thread t join bud b on b.bud_id=t.bud_id
      where t.thread_id=$1 and t.created_by_user_id=$2 and b.created_by_user_id=$2 and t.deleted_at is null`, [thread, owner]);
    return Boolean(result.rowCount);
  }): Promise<CanonicalMessage[]> {
  // Limit provider payloads to the newest requested screenshots; the same
  // selection feeds context accounting (image-references.ts).
  const selected = selectHydratedImageReferences(messages);
  let owned: boolean | undefined;
  const result: CanonicalMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) { result.push(message); continue; }
    const content: CanonicalContentBlock[] = [...message.content];
    for (const block of message.content) {
      if (block.type !== 'tool_result' || typeof block.content !== 'string') continue;
      for (const { id, call, cli } of imageReferences(block)) {
      let image: ImageArtifact | null = null;
      if (context?.ownerUserId && vision && selected.get(block)?.includes(id)) {
        owned ??= await authorize(context.ownerUserId, context.threadId);
        if (owned) image = await store.get(id, context.ownerUserId, context.threadId, call);
        // CLI captures carry the source machine in the artifact's historical bud field.
        if (cli && image && !await threadMayUseMachine(context.threadId, image.bud)) image = null;
      }
      content.push({ type:'text', text: image
        ? `Screenshot from browser tool call ${block.tool_use_id}:`
        : `Screenshot from browser tool call ${block.tool_use_id} is unavailable (expired, unauthorized, outside the eight-image history budget, or this model lacks image support).` });
      if (image) content.push({ type:'image', source:{ type:'base64', media_type:image.mime_type, data:image.image } });
      }
    }
    result.push({ ...message, content });
  }
  return result;
}
