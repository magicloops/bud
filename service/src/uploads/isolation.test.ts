import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { ulid } from 'ulid';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { s3Configuration, objectKey } from './objects.js';

test(
  'live dev S3 denies another tagged session even with the exact object key',
  {
    skip: process.env.BUD_UPLOAD_AWS_TEST !== '1',
  },
  async () => {
    const { bucket, account, clientForOwner } = s3Configuration();
    assert.equal(bucket, 'bud-uploads-dev-050264632056');
    const owner = 'test-' + randomUUID();
    const original = await clientForOwner(owner),
      foreign = await clientForOwner('test-' + randomUUID());
    const key = { Bucket: bucket, ExpectedBucketOwner: account, Key: objectKey(owner, 'file_' + ulid()) };
    const bytes = Buffer.from('Bud synthetic IAM isolation test');
    try {
      await original.send(
        new PutObjectCommand({ ...key, Body: bytes, IfNoneMatch: '*', ServerSideEncryption: 'AES256' }),
      );
      try {
        const denied = (error: unknown) => error instanceof Error && error.name === 'AccessDenied';
        await assert.rejects(foreign.send(new GetObjectCommand(key)), denied);
        await assert.rejects(foreign.send(new PutObjectCommand({ ...key, Body: 'different' })), denied);
        await assert.rejects(foreign.send(new DeleteObjectCommand(key)), denied);
        const saved = await original.send(new GetObjectCommand(key));
        assert.equal(await saved.Body?.transformToString(), bytes.toString());
      } finally {
        await original.send(new DeleteObjectCommand(key));
      }
    } finally {
      original.destroy();
      foreign.destroy();
    }
  },
);
