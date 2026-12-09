import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { assertBlobKey, BlobStoreError, type BlobStore } from "./store.js";

export type S3BlobStoreOptions = {
  bucket: string;
  region: string;
  /** Set only for an S3-compatible server; unset means Amazon S3. */
  endpoint?: string | null;
  accessKeyId?: string | null;
  secretAccessKey?: string | null;
};

/** Blobs as objects in one bucket. */
export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(options: S3BlobStoreOptions) {
    this.bucket = options.bucket;
    this.client = new S3Client({
      region: options.region,
      ...(options.endpoint ? { endpoint: options.endpoint, forcePathStyle: true } : {}),
      // With no keys given the SDK's default chain applies (environment, instance role).
      ...(options.accessKeyId && options.secretAccessKey
        ? { credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey } }
        : {}),
    });
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    assertBlobKey(key);
    await this.run(() => this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: bytes, ContentType: "application/octet-stream",
    })));
  }

  async get(key: string): Promise<Uint8Array | null> {
    assertBlobKey(key);
    return this.run(async () => {
      try {
        const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
        return result.Body ? await result.Body.transformToByteArray() : new Uint8Array();
      } catch (error) {
        const name = (error as { name?: string }).name;
        const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (name === "NoSuchKey" || status === 404) return null;
        throw error;
      }
    });
  }

  async delete(key: string): Promise<void> {
    assertBlobKey(key);
    await this.run(() => this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })));
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof BlobStoreError) throw error;
      throw new BlobStoreError("blob_store_unavailable", "The blob store request failed", { cause: error });
    }
  }
}
