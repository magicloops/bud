import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { Readable } from 'node:stream';
import { assertFileId, FileError, MAX_FILE_BYTES } from './contracts.js';

export type StoredFile = { owner: string; id: string; size: number; name: string; mime: string };
export type VerifiedFile = StoredFile & { sha256: string };
export type ParsedText = { pages: string[]; complete: boolean; warnings: string[] };
export interface FileObjects {
  put(file: StoredFile, bytes: Buffer): Promise<string>;
  original(file: VerifiedFile): Promise<Buffer>;
  cached(file: VerifiedFile): Promise<ParsedText | undefined>;
  cache(file: VerifiedFile, document: ParsedText): Promise<void>;
  searchCached(
    owner: string,
    files: ReadonlyArray<{ id: string; sha256: string }>,
    query: string,
  ): Promise<string[]>;
  remove(owner: string, id: string): Promise<void>;
}

function assertOwner(owner: string) {
  // These IDs also become IAM session tags and literal path components.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(owner)) throw new FileError('invalid_file_owner');
}

export function objectKey(owner: string, id: string) {
  assertOwner(owner);
  assertFileId(id);
  return `uploads/${owner}/${id}`;
}

export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export class S3Files implements FileObjects {
  constructor(
    private bucket: string,
    private account: string,
    private client: (owner: string) => Promise<S3Client>,
  ) {}

  private async scoped<T>(
    owner: string,
    id: string,
    operation: (client: S3Client, key: string) => Promise<T>,
  ) {
    const key = objectKey(owner, id);
    const client = await this.client(owner);
    try {
      return await operation(client, key);
    } finally {
      client.destroy();
    }
  }

  private parameters(key: string) {
    return { Bucket: this.bucket, Key: key, ExpectedBucketOwner: this.account };
  }

  async put(file: StoredFile, bytes: Buffer) {
    if (bytes.length !== file.size || bytes.length < 1 || bytes.length > MAX_FILE_BYTES)
      throw new FileError('file_size_mismatch', 400);
    const hash = digest(bytes);
    await this.scoped(file.owner, file.id, (client, key) =>
      client.send(
        new PutObjectCommand({
          ...this.parameters(key),
          Body: bytes,
          IfNoneMatch: '*',
          ChecksumSHA256: Buffer.from(hash, 'hex').toString('base64'),
          ServerSideEncryption: 'AES256',
          ContentType: 'application/octet-stream',
        }),
      ),
    );
    return hash;
  }

  private async read(client: S3Client, key: string, maxBytes: number) {
    const result = await client.send(new GetObjectCommand(this.parameters(key)));
    const body = result.Body as Readable | undefined;
    if (!body) throw new FileError('file_unavailable', 503);
    try {
      if (result.ContentLength === undefined || result.ContentLength > maxBytes)
        throw new FileError('file_integrity_failed', 409);
      const parts: Buffer[] = [];
      let length = 0;
      for await (const part of body) {
        length += part.length;
        if (length > maxBytes) throw new FileError('file_integrity_failed', 409);
        parts.push(part);
      }
      return Buffer.concat(parts, length);
    } finally {
      body.destroy();
    }
  }

  async original(file: VerifiedFile) {
    const bytes = await this.scoped(file.owner, file.id, (client, key) =>
      this.read(client, key, Math.min(file.size, MAX_FILE_BYTES)),
    );
    if (bytes.length !== file.size || digest(bytes) !== file.sha256)
      throw new FileError('file_integrity_failed', 409);
    return bytes;
  }

  private async readCache(client: S3Client, key: string, sha256: string): Promise<ParsedText | undefined> {
    // A missing key returns 403 when the role has no ListBucket permission.
    try {
      const bytes = await this.read(client, key + '.text.json', 8 * 1024 * 1024);
      const cached = JSON.parse(bytes.toString('utf8'));
      if (cached.sha256 !== sha256) throw new FileError('file_integrity_failed', 409);
      return cached.document as ParsedText;
    } catch (error) {
      if (error instanceof Error && (error.name === 'NoSuchKey' || error.name === 'AccessDenied'))
        return undefined;
      throw error;
    }
  }

  async cached(file: VerifiedFile) {
    return this.scoped(file.owner, file.id, (client, key) => this.readCache(client, key, file.sha256));
  }

  async searchCached(owner: string, files: ReadonlyArray<{ id: string; sha256: string }>, query: string) {
    const needle = query.toLowerCase();
    const matches: string[] = [];
    const client = await this.client(owner);
    try {
      for (let start = 0; start < files.length; start += 4) {
        await Promise.all(
          files.slice(start, start + 4).map(async (file) => {
            const document = await this.readCache(client, objectKey(owner, file.id), file.sha256);
            if (document?.pages.some((page) => page.toLowerCase().includes(needle))) matches.push(file.id);
          }),
        );
      }
      return matches;
    } finally {
      client.destroy();
    }
  }

  async cache(file: VerifiedFile, document: ParsedText) {
    const bytes = Buffer.from(JSON.stringify({ sha256: file.sha256, document }));
    await this.scoped(file.owner, file.id, (client, key) =>
      client.send(
        new PutObjectCommand({
          ...this.parameters(key + '.text.json'),
          Body: bytes,
          ServerSideEncryption: 'AES256',
          ContentType: 'application/json',
        }),
      ),
    );
  }

  async remove(owner: string, id: string) {
    await this.scoped(owner, id, async (client, key) => {
      for (const target of [key, key + '.text.json'])
        await client.send(new DeleteObjectCommand(this.parameters(target)));
    });
  }
}

export function s3Configuration(env = process.env) {
  const region = env.AWS_REGION,
    bucket = env.UPLOADS_BUCKET,
    role = env.UPLOADS_USER_ROLE_ARN;
  const account = /^arn:aws:iam::(\d{12}):role\/[\w/+=,.@-]+$/.exec(role ?? '')?.[1];
  if (!region || !bucket || !role || !account)
    throw new Error('Missing AWS_REGION, UPLOADS_BUCKET or UPLOADS_USER_ROLE_ARN');
  const sts = new STSClient({
    region,
    requestHandler: { requestTimeout: 20_000, throwOnRequestTimeout: true },
  });
  const clientForOwner = async (owner: string) => {
    assertOwner(owner);
    const { Credentials: creds } = await sts.send(
      new AssumeRoleCommand({
        RoleArn: role,
        RoleSessionName: 'bud-upload',
        DurationSeconds: 900,
        Tags: [{ Key: 'bud_user_id', Value: owner }],
      }),
    );
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken)
      throw new FileError('file_credentials_unavailable', 503);
    return new S3Client({
      region,
      requestHandler: { requestTimeout: 30_000, throwOnRequestTimeout: true },
      credentials: {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.SessionToken,
      },
    });
  };
  return { bucket, account, clientForOwner };
}

export function s3Files(): S3Files {
  const { bucket, account, clientForOwner } = s3Configuration();
  return new S3Files(bucket, account, clientForOwner);
}
