import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod-uploads';
import { requireViewer, type Viewer } from '../auth/session.js';
import { config } from '../config.js';
import { fileIntent, fileSearch, FileError } from './contracts.js';
import { files, attachment, type FileRepository } from './repository.js';
import { issueTransfer, registerTransferAuthority } from './grants.js';
import { removeRemote, rpcSecret, uploadOrigin } from './transport.js';

export async function registerUploadRoutes(server: FastifyInstance, dependencies: {
  repository?: FileRepository;
  viewer?: (request: FastifyRequest, reply: FastifyReply) => Promise<Viewer | null>;
} = {}): Promise<void> {
  const repository = dependencies.repository ?? files;
  await registerTransferAuthority(server);
  const viewers = new WeakMap<FastifyRequest, Viewer>();
  let cleanup: Promise<void> | undefined;
  const clean = () => cleanup ??= (async () => {
    for (const row of await repository.cleanupCandidates()) {
      await removeRemote(row.owner, row.id);
      await repository.forget([row.id]);
    }
  })().catch(() => server.log.warn({ code: 'file_cleanup_failed' }, 'File cleanup failed'))
    .finally(() => { cleanup = undefined; });
  const timer = setInterval(() => void clean(), 60_000);
  timer.unref();
  server.addHook('onClose', async () => { clearInterval(timer); await cleanup; });
  await server.register(async routes => {
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
      const viewer = await (dependencies.viewer ?? requireViewer)(request, reply);
      if (!viewer) return;
      if (request.method !== 'GET' && request.method !== 'HEAD' &&
        (viewer.authType === 'cookie' || request.headers.origin !== undefined) &&
        (!request.headers.origin || !config.betterAuthTrustedOrigins.includes(request.headers.origin))) {
        return reply.code(403).send({ error: 'origin_denied' });
      }
      viewers.set(request, viewer);
    });
    routes.setErrorHandler((error, _request, reply) => {
      const status = error instanceof FileError ? error.status : error instanceof z.ZodError ? 400 : 503;
      return reply.code(status).send({ error: error instanceof FileError ? error.code : status === 400 ? 'invalid_file_request' : 'file_unavailable' });
    });
    const owner = (request: FastifyRequest) => viewers.get(request)!.userId;
    const id = (request: FastifyRequest) => (request.params as { file_id: string }).file_id;
    routes.get('/api/uploads', async request => repository.search(owner(request), fileSearch.parse(request.query)));
    routes.post('/api/uploads', { bodyLimit: 4096 }, async (request, reply) => {
      uploadOrigin(); rpcSecret();
      const user = owner(request);
      const row = await repository.reserve(user, fileIntent.parse(request.body));
      const transfer = issueTransfer('upload', {
        begin: () => repository.begin(user, row.id),
        check: () => repository.owned(user, row.id),
        fail: () => repository.fail(user, row.id),
        finish: sha => repository.finish(user, row.id, sha),
      }, 5 * 60_000);
      return reply.code(201).send({...attachment(row), transfer});
    });
    routes.get('/api/uploads/:file_id', async request => attachment(await repository.owned(owner(request), id(request))));
    routes.post('/api/uploads/:file_id/download', async request => {
      const user = owner(request), fileId = id(request);
      await repository.owned(user, fileId);
      const check = () => repository.owned(user, fileId);
      return issueTransfer('download', {begin:check, check}, 30_000);
    });
    routes.delete('/api/uploads/:file_id', async (request, reply) => {
      await repository.remove(owner(request), id(request));
      // The durable tombstone retries physical deletion after temporary failures.
      await removeRemote(owner(request), id(request)).catch(() => {});
      return reply.code(204).send();
    });
  });
}
