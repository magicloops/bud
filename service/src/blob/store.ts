/**
 * Storage for immutable blobs. A key is written once: callers derive keys from
 * content (a git commit id), so writing a key twice writes the same thing.
 * Which blob is current is never decided here; a database pointer does that.
 */
export interface BlobStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** The blob, or null when no such key exists. */
  get(key: string): Promise<Uint8Array | null>;
  /** Deleting a key that does not exist is not an error. */
  delete(key: string): Promise<void>;
}

export class BlobStoreError extends Error {
  constructor(readonly code: "blob_store_not_configured" | "blob_store_unavailable" | "invalid_blob_key", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BlobStoreError";
  }
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Keys are `/`-separated segments of plain characters: no empty, dot-leading or `..` segment. */
export function assertBlobKey(key: string): void {
  const segments = key.split("/");
  if (key.length > 512 || segments.some(segment => !SEGMENT.test(segment))) {
    throw new BlobStoreError("invalid_blob_key", `Invalid blob key: ${JSON.stringify(key)}`);
  }
}
