import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod-uploads';
import { FileError } from './contracts.js';
import { attachment } from './repository.js';
import type { UserFile } from './schema.js';
import { fileDescriptor, requireServiceAuth, ticketSchema, uploadOrigin } from './transport.js';

type Operation = 'upload' | 'download';
type Grant = {
  operation: Operation;
  expires: number;
  started: boolean;
  begin: () => Promise<UserFile>;
  check: () => Promise<UserFile>;
  fail?: () => Promise<void>;
  finish?: (sha256: string) => Promise<UserFile>;
};
const grants = new Map<string, Grant>();

export function issueTransfer(
  operation: Operation,
  handlers: Pick<Grant, 'begin' | 'check' | 'finish' | 'fail'>,
  ttl: number,
) {
  const endpoint = uploadOrigin() + '/transfer';
  for (const [key, value] of grants) if (value.expires <= Date.now()) grants.delete(key);
  if (grants.size >= 2000) throw new FileError('file_transfer_busy', 429);
  const ticket = randomBytes(32).toString('base64url');
  grants.set(ticket, { operation, ...handlers, expires: Date.now() + ttl, started: false });
  return { endpoint, ticket };
}
export const revokeTransfer = (ticket: string) => grants.delete(ticket);

const exchange = z
  .object({
    operation: z.enum(['upload', 'download']),
    stage: z.enum(['begin', 'finish', 'fail']),
    ticket: ticketSchema,
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

export async function registerTransferAuthority(server: FastifyInstance) {
  server.post('/api/uploads/transfer-authority', { bodyLimit: 1024 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      requireServiceAuth(request.headers.authorization);
      const { operation, stage, ticket, sha256 } = exchange.parse(request.body);
      const grant = grants.get(ticket);
      if (!grant || grant.operation !== operation || grant.expires <= Date.now())
        throw new FileError('file_transfer_expired', 403);
      if (stage === 'begin') {
        if (grant.started) throw new FileError('file_transfer_replayed', 403);
        grant.started = true;
        const descriptor = fileDescriptor(await grant.begin());
        if (grants.get(ticket) !== grant || grant.expires <= Date.now())
          throw new FileError('file_transfer_revoked', 403);
        return descriptor;
      }
      if (!grant.started) throw new FileError('file_transfer_invalid', 403);
      if (stage === 'fail') {
        grants.delete(ticket);
        await grant.fail?.();
        return { ok: true };
      }
      if (operation === 'upload') {
        if (!sha256 || !grant.finish) throw new FileError('file_transfer_invalid', 403);
        grants.delete(ticket);
        return attachment(await grant.finish(sha256));
      }
      const row = await grant.check();
      if (grants.get(ticket) !== grant || grant.expires <= Date.now())
        throw new FileError('file_transfer_revoked', 403);
      grants.delete(ticket);
      return attachment(row);
    } catch (error) {
      const failure = error instanceof FileError ? error : new FileError('file_transfer_invalid', 403);
      return reply.code(failure.status).send({ error: failure.code });
    }
  });
}
