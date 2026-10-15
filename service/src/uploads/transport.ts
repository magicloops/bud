import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod-uploads';
import { FileError, fileId, MAX_FILE_BYTES } from './contracts.js';
import type { UserFile } from './schema.js';

export const stored = z.object({
  owner: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  id: fileId,
  size: z.number().int().positive().max(MAX_FILE_BYTES),
  name: z.string(),
  mime: z.string(),
});
export const verified = stored.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export const ticketSchema = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);

export function fileDescriptor(row: UserFile) {
  return {
    owner: row.createdByUserId,
    id: row.id,
    size: row.sizeBytes,
    name: row.name,
    mime: row.mimeType,
    sha256: row.sha256,
  };
}

export function serviceOrigin(value: string | undefined) {
  if (!value) throw new FileError('upload_service_unconfigured', 503);
  const url = new URL(value);
  const local = process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.href !== url.origin + '/' ||
    !(url.protocol === 'https:' || (local && url.protocol === 'http:'))
  )
    throw new FileError('upload_service_invalid_origin', 503);
  return url.origin;
}
export const uploadOrigin = () => serviceOrigin(process.env.UPLOADS_API_ORIGIN);
export function rpcSecret() {
  const secret = process.env.UPLOADS_SERVICE_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) throw new FileError('upload_service_unconfigured', 503);
  return secret;
}
export function requireServiceAuth(header: string | undefined) {
  const expected = Buffer.from('Bearer ' + rpcSecret());
  const actual = Buffer.from(header ?? '');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new FileError('unauthorized_service', 401);
}
export async function rpc<T>(origin: string, path: string, payload: unknown): Promise<T> {
  const response = await fetch(new URL(path, origin), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(45_000),
    headers: { authorization: 'Bearer ' + rpcSecret(), 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new FileError(body.error?.match(/^[a-z_]+$/)?.[0] ?? 'file_unavailable', response.status);
  }
  return (await response.json()) as T;
}
export const removeRemote = (owner: string, id: string) =>
  rpc(uploadOrigin(), '/internal/remove', { owner, id });
