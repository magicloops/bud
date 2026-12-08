import 'dotenv/config';
import { buildGateway } from './gateway.js';
import { s3Files } from './objects.js';
import { rpcSecret } from './transport.js';

rpcSecret();
const app = buildGateway(
  s3Files(),
  process.env.BUD_AUTHORITY_ORIGIN ?? '',
  (process.env.UPLOADS_WEB_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);
await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 3100) });
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void app.close());
