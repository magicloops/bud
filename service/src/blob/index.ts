import { config } from "../config.js";
import { LocalBlobStore } from "./local.js";
import { S3BlobStore } from "./s3.js";
import { BlobStoreError, type BlobStore } from "./store.js";

export { BlobStoreError, assertBlobKey, type BlobStore } from "./store.js";
export { LocalBlobStore } from "./local.js";
export { S3BlobStore } from "./s3.js";

export type BlobConfig = typeof config.blob;

/** A store that refuses every call: production with no bucket configured. */
class UnconfiguredBlobStore implements BlobStore {
  private fail(): never {
    throw new BlobStoreError("blob_store_not_configured",
      "No blob store is configured. Set BLOB_STORE=s3 and the BLOB_S3_* variables.");
  }
  async put(): Promise<void> { this.fail(); }
  async get(): Promise<Uint8Array | null> { return this.fail(); }
  async delete(): Promise<void> { this.fail(); }
}

export function createBlobStore(blob: BlobConfig): BlobStore {
  if (blob.kind === "local") return new LocalBlobStore(blob.dir);
  if (blob.kind === "unconfigured") return new UnconfiguredBlobStore();
  if (!blob.s3.bucket) throw new Error("BLOB_STORE=s3 requires BLOB_S3_BUCKET");
  return new S3BlobStore({ ...blob.s3, bucket: blob.s3.bucket });
}

let shared: BlobStore | null = null;

/** The service's blob store, built from configuration on first use. */
export function getBlobStore(): BlobStore {
  shared ??= createBlobStore(config.blob);
  return shared;
}
