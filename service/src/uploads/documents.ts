import type { DocumentExcerpt } from './contracts.js';
import { files } from './repository.js';
import { fileDescriptor, rpc, uploadOrigin } from './transport.js';

export async function readDocument(owner: string, id: string, page?: number, offset = 0) {
  const file = await files.owned(owner, id);
  const result = await rpc<DocumentExcerpt | { image: string; page_count: number }>(
    uploadOrigin(),
    '/internal/document',
    { file: fileDescriptor(file), page, offset },
  );
  await files.owned(owner, id);
  return result;
}
