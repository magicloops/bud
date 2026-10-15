import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { ulid } from 'ulid';
import { S3Files, objectKey, digest } from './objects.js';

test('S3 operations use the authenticated prefix, expected bucket owner, immutable PUT and byte verification', async () => {
  const owner = 'user_A',
    account = '123456789012',
    id = 'file_' + ulid();
  const bytes = Buffer.from('synthetic sample'),
    file = { owner, id, size: bytes.length, name: 'resume.txt', mime: 'text/plain', sha256: digest(bytes) };
  const stored = new Map<string, Buffer>(),
    keys = new Set<string>();
  let status = 200;
  const objects = new S3Files('bud-test', account, async (user) => {
    assert.equal(user, owner);
    return new S3Client({
      region: 'us-east-2',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1,
      requestHandler: {
        async handle(req: {
          path: string;
          headers: Record<string, string>;
          method: string;
          body?: Uint8Array;
        }) {
          assert.equal(req.headers['x-amz-expected-bucket-owner'], account);
          const key = req.path;
          keys.add(key);
          let body = Buffer.alloc(0),
            code = status;
          if (req.method === 'PUT') {
            if (key.endsWith(id)) {
              assert.equal(req.headers['if-none-match'], '*');
              assert.equal(
                req.headers['x-amz-checksum-sha256'],
                Buffer.from(file.sha256, 'hex').toString('base64'),
              );
            }
            assert.equal(req.headers['x-amz-server-side-encryption'], 'AES256');
            stored.set(key, Buffer.from(req.body as Uint8Array));
          } else if (req.method === 'DELETE') stored.delete(key);
          else if (stored.has(key)) body = Buffer.from(stored.get(key)!);
          else code = 403;
          return {
            response: {
              statusCode: code,
              headers: { 'content-length': String(body.length) },
              body: Readable.from([body]),
            },
          };
        },
      },
    });
  });
  await assert.rejects(objects.put(file, Buffer.from('wrong')), /size_mismatch/);
  assert.equal(await objects.put(file, bytes), file.sha256);
  assert.deepEqual(await objects.original(file), bytes);
  await assert.rejects(objects.original({ ...file, sha256: '0'.repeat(64) }), /integrity/);
  const doc = { pages: ['test'], complete: true, warnings: [] };
  await objects.cache(file, doc);
  assert.deepEqual(await objects.cached(file), doc);
  assert.deepEqual(await objects.searchCached(owner, [file], 'TEST'), [id]);
  assert.deepEqual(await objects.searchCached(owner, [file], '%'), []);
  await objects.remove(owner, id);
  assert.equal(stored.size, 0);
  assert.deepEqual([...keys], [`/uploads/${owner}/${id}`, `/uploads/${owner}/${id}.text.json`]);
  for (const bad of ['*', '../user', 'a/b', '', 'user?']) assert.throws(() => objectKey(bad, id));
  assert.throws(() => objectKey(owner, '../file'));
  status = 403;
  await assert.rejects(objects.original(file));
});
