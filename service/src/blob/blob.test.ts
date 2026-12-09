import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveBlobStoreKind } from "../config.js";
import { BlobStoreError, createBlobStore, LocalBlobStore, S3BlobStore, type BlobStore } from "./index.js";

/** What every backend must do. */
async function contract(store: BlobStore): Promise<void> {
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  assert.equal(await store.get("bud-content/packs/absent.pack"), null);
  await store.put("bud-content/packs/a.pack", bytes);
  assert.deepEqual(await store.get("bud-content/packs/a.pack"), bytes);
  // Writing a key again is allowed: keys are derived from content.
  await store.put("bud-content/packs/a.pack", bytes);
  await store.put("bud-content/packs/empty.pack", new Uint8Array());
  assert.deepEqual(await store.get("bud-content/packs/empty.pack"), new Uint8Array());
  await store.delete("bud-content/packs/a.pack");
  assert.equal(await store.get("bud-content/packs/a.pack"), null);
  await store.delete("bud-content/packs/a.pack");
  for (const key of ["", "/a", "a/", "a//b", "../a", "a/../b", "a/.hidden", "a b", "a\\b"]) {
    await assert.rejects(store.put(key, bytes), (error: unknown) => error instanceof BlobStoreError && error.code === "invalid_blob_key", key);
    await assert.rejects(store.get(key), BlobStoreError, key);
  }
}

test("local blob store", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bud-blob-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await contract(new LocalBlobStore(dir));
  // Nothing partial is left behind, and nothing escaped the directory.
  assert.deepEqual(await readdir(path.join(dir, "bud-content/packs")), ["empty.pack"]);
});

/** A minimal S3 server: path-style PUT, GET and DELETE of objects in one bucket. */
async function fakeS3(): Promise<{ endpoint: string; requests: string[]; fail: { next: boolean }; close: () => Promise<void> }> {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const fail = { next: false };
  const body = async (request: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    // The SDK may send the body in aws-chunked framing; unwrap it.
    if (!/aws-chunked/.test(String(request.headers["content-encoding"] ?? ""))) return raw;
    const parts: Buffer[] = [];
    let offset = 0;
    while (offset < raw.length) {
      const lineEnd = raw.indexOf("\r\n", offset);
      const size = parseInt(raw.subarray(offset, lineEnd).toString().split(";")[0]!, 16);
      if (!size) break;
      parts.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
      offset = lineEnd + 2 + size + 2;
    }
    return Buffer.concat(parts);
  };
  const server = createServer(async (request, response) => {
    const key = decodeURIComponent(new URL(request.url!, "http://s3").pathname);
    requests.push(`${request.method} ${key}`);
    if (fail.next) { fail.next = false; response.writeHead(403, { "content-type": "application/xml" }).end("<Error><Code>AccessDenied</Code><Message>no</Message></Error>"); return; }
    if (request.method === "PUT") { objects.set(key, await body(request)); response.writeHead(200, { etag: '"x"' }).end(); return; }
    if (request.method === "DELETE") { objects.delete(key); response.writeHead(204).end(); return; }
    const object = objects.get(key);
    if (!object) { response.writeHead(404, { "content-type": "application/xml" }).end("<Error><Code>NoSuchKey</Code><Message>none</Message></Error>"); return; }
    response.writeHead(200, { "content-length": object.length }).end(object);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, fail,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test("S3 blob store against an S3-compatible server", async t => {
  const s3 = await fakeS3();
  t.after(s3.close);
  const store = new S3BlobStore({ bucket: "bud-test", region: "us-east-1", endpoint: s3.endpoint, accessKeyId: "key", secretAccessKey: "secret" });
  await contract(store);
  assert.ok(s3.requests.includes("PUT /bud-test/bud-content/packs/a.pack"), "objects are addressed as bucket/key");
  assert.equal(s3.requests.some(request => /absent|hidden|\.\./.test(request) && request.startsWith("PUT")), false, "an invalid key never reaches the bucket");
  // A refused request is an error, never "no such blob".
  s3.fail.next = true;
  await assert.rejects(store.get("bud-content/packs/empty.pack"), (error: unknown) => error instanceof BlobStoreError && error.code === "blob_store_unavailable");
});

test("blob store selection", () => {
  assert.equal(resolveBlobStoreKind(undefined, "development"), "local");
  assert.equal(resolveBlobStoreKind("s3", "production", "bud-content"), "s3");
  // render.yaml sets BLOB_STORE=s3; before the bucket is configured the store is unconfigured, not a crash.
  assert.equal(resolveBlobStoreKind("s3", "production"), "unconfigured");
  assert.equal(resolveBlobStoreKind("s3", "production", " "), "unconfigured");
  // Outside production a missing bucket stays a hard error when the store is built.
  assert.equal(resolveBlobStoreKind("s3", "development"), "s3");
  assert.equal(resolveBlobStoreKind(undefined, "production"), "unconfigured");
  assert.throws(() => resolveBlobStoreKind("local", "production"), /not allowed in production/);
  assert.throws(() => resolveBlobStoreKind("gcs", "development"), /must be/);
  const s3 = { bucket: null, region: "us-east-1", endpoint: null, accessKeyId: null, secretAccessKey: null };
  assert.throws(() => createBlobStore({ kind: "s3", dir: "/unused", s3 }), /BLOB_S3_BUCKET/);
});

test("an unconfigured blob store refuses every call", async () => {
  const s3 = { bucket: null, region: "us-east-1", endpoint: null, accessKeyId: null, secretAccessKey: null };
  const store = createBlobStore({ kind: "unconfigured", dir: "/unused", s3 });
  for (const call of [() => store.get("a"), () => store.put("a", new Uint8Array()), () => store.delete("a")]) {
    await assert.rejects(call(), (error: unknown) => error instanceof BlobStoreError && error.code === "blob_store_not_configured");
  }
});
