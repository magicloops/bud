import Fastify, { type FastifyRequest } from 'fastify-uploads';
import { Readable } from 'node:stream';
import { z } from 'zod-uploads';
import { FileError, fileId, type DocumentExcerpt } from './contracts.js';
import type { FileObjects, ParsedText } from './objects.js';
import { parseDocument } from './parser.js';
import { requireServiceAuth, rpc, serviceOrigin, stored, ticketSchema, verified } from './transport.js';

function excerpt(document: ParsedText, offset: number): DocumentExcerpt {
  const text = document.pages.map((page, index) => `[Page ${index + 1}]\n${page}`).join('\n\n');
  const end = Math.min(text.length, offset + 16_000);
  return {
    text: text.slice(offset, end),
    offset,
    next_offset: end < text.length ? end : null,
    page_count: document.pages.length,
    extraction_complete: document.complete,
    warnings: document.warnings,
  };
}

export function buildGateway(objects: FileObjects, authority: string, origins: string[]) {
  const callback = serviceOrigin(authority);
  const app = Fastify({ bodyLimit: 4096, requestTimeout: 120_000 });
  const trustedOrigins = new Set(origins.map(serviceOrigin));
  let active = 0;
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (!trustedOrigins.has(origin) || request.url !== '/transfer')
        throw new FileError('origin_denied', 403);
      reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin');
    }
  });
  app.options('/transfer', async (_req, reply) =>
    reply
      .header('Access-Control-Allow-Methods', 'GET, PUT')
      .header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      .code(204)
      .send(),
  );
  app.get('/health', async () => ({ ok: true }));
  app.setErrorHandler((err, _request, reply) => {
    const error =
      err instanceof FileError
        ? err
        : err instanceof z.ZodError
          ? new FileError('invalid_file_request')
          : new FileError('file_unavailable', 503);
    return reply.code(error.status).send({ error: error.code });
  });
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));
  function exchange<T>(
    request: FastifyRequest,
    operation: 'upload' | 'download',
    stage: 'begin' | 'finish' | 'fail',
    sha256?: string,
  ) {
    const match = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(request.headers.authorization ?? '');
    if (!match) throw new FileError('unauthorized', 401);
    return rpc<T>(callback, '/api/uploads/transfer-authority', {
      ticket: ticketSchema.parse(match[1]),
      operation,
      stage,
      sha256,
    });
  }
  async function limited<T>(fn: () => Promise<T>) {
    if (active >= 8) throw new FileError('file_transfer_busy', 429);
    active++;
    try {
      return await fn();
    } finally {
      active--;
    }
  }
  app.put('/transfer', async (request) =>
    limited(async () => {
      const source = request.body;
      if (!(source instanceof Readable)) throw new FileError('expected_file_bytes', 415);
      const file = stored.parse(await exchange(request, 'upload', 'begin'));
      const timeout = setTimeout(() => source.destroy(new Error('upload_timeout')), 120_000);
      try {
        const bytes = Buffer.alloc(file.size);
        let received = 0;
        for await (const chunk of source) {
          if (received + chunk.length > file.size) throw new FileError('file_size_mismatch', 413);
          bytes.set(chunk, received);
          received += chunk.length;
        }
        if (received !== file.size) throw new FileError('file_size_mismatch');
        const sha256 = await objects.put(file, bytes);
        // Unsupported formats remain valid attachments. Cache successful extraction before
        // publication so a later read cannot recreate derived objects after deletion.
        const parsed = await parseDocument(bytes, file.name, file.mime).catch((err: unknown) => {
          if (!(err instanceof FileError)) throw err;
          return undefined;
        });
        if (parsed && 'pages' in parsed) await objects.cache({ ...file, sha256 }, parsed);
        return await exchange(request, 'upload', 'finish', sha256);
      } catch (error) {
        // The owner row controls cleanup, including a lost acknowledgement after finish.
        await exchange(request, 'upload', 'fail').catch(() => {});
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    }),
  );
  app.get('/transfer', async (request, reply) =>
    limited(async () => {
      const file = verified.parse(await exchange(request, 'download', 'begin'));
      const bytes = await objects.original(file);
      await exchange(request, 'download', 'finish');
      return reply.type('application/octet-stream').header('Content-Disposition', 'attachment').send(bytes);
    }),
  );
  app.post('/internal/remove', async (request) => {
    requireServiceAuth(request.headers.authorization);
    const input = z.object({ owner: stored.shape.owner, id: fileId }).strict().parse(request.body);
    await objects.remove(input.owner, input.id);
    return { ok: true };
  });
  app.post('/internal/search', async (request) =>
    limited(async () => {
      requireServiceAuth(request.headers.authorization);
      const { owner, files, query } = z
        .object({
          owner: stored.shape.owner,
          files: z.array(z.object({ id: fileId, sha256: verified.shape.sha256 }).strict()).max(16),
          query: z.string().min(1).max(200),
        })
        .strict()
        .parse(request.body);
      return { ids: await objects.searchCached(owner, files, query) };
    }),
  );
  app.post('/internal/document', async (request) =>
    limited(async () => {
      requireServiceAuth(request.headers.authorization);
      const { file, page, offset } = z
        .object({
          file: verified,
          page: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).max(1_100_000).default(0),
        })
        .strict()
        .parse(request.body);
      let result = !page ? await objects.cached(file) : undefined;
      if (!result) {
        const parsed = await parseDocument(await objects.original(file), file.name, file.mime, page);
        if ('image' in parsed) return parsed;
        result = parsed;
      }
      return excerpt(result, offset);
    }),
  );
  return app;
}
