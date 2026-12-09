# blob

Storage for immutable blobs behind one interface, with a local-file backend and
an S3 backend. The first user is Bud content (`../bud-content/`), which stores
one git packfile per commit.

Design: [`design/bud-content-and-skills.md`](../../../design/bud-content-and-skills.md), section 5.

## Rules

- A key is written once. Callers derive keys from content, so writing a key
  again writes the same bytes. No backend needs conditional writes.
- A blob store never decides which blob is current. A database pointer does.
- Keys are `/`-separated segments of letters, digits, `.`, `_` and `-`, each
  starting with a letter or digit, at most 512 characters in all
  (`assertBlobKey`). Every backend checks the key before touching storage, so a
  key cannot leave the local directory or name an unexpected object.
- `get` returns null only when the key does not exist. A refused or failed
  request is an error, never "no such blob".

## Files

### `store.ts`

`BlobStore` (`put`, `get`, `delete`), `BlobStoreError` with codes
`blob_store_not_configured`, `blob_store_unavailable` and `invalid_blob_key`,
and `assertBlobKey`.

### `local.ts`

`LocalBlobStore`: files under one directory. A write goes to a partial file
beside the target and is renamed into place, so a reader never sees half a
blob. For development and tests.

### `s3.ts`

`S3BlobStore`: objects in one bucket through `@aws-sdk/client-s3`. Amazon S3
by default; a configured endpoint switches to path-style addressing for an
S3-compatible server. With no keys configured the SDK's default credential
chain applies. Request failures are wrapped as `blob_store_unavailable` with
the SDK error as the cause.

### `index.ts`

`createBlobStore(config.blob)` and the shared `getBlobStore()`, built on first
use. Selection (`resolveBlobStoreKind` in `../config.ts`):

| `BLOB_STORE` | Outside production | Production |
|---|---|---|
| unset | `local` | `unconfigured`: every call fails with `blob_store_not_configured` |
| `local` | `local` | refused at startup |
| `s3` | `s3`; building it fails without `BLOB_S3_BUCKET` | `s3`; `unconfigured` without `BLOB_S3_BUCKET` |

Production with nothing configured does not stop the service from starting, so
a deploy made before the bucket exists keeps everything else working. Since
`render.yaml` sets `BLOB_STORE=s3`, that includes `s3` with no bucket set. It
never falls back to local disk. Production setup (bucket, IAM user, Render
variables): [`plan/deploy/bud-content-s3.md`](../../../plan/deploy/bud-content-s3.md).

### `blob.test.ts`

One contract run against both backends, key validation, backend selection, and
the unconfigured store. The S3 backend is exercised through the real SDK
against a minimal in-process S3 server.

Checked against Amazon S3 in production on 2026-12-09: a `BUD.md` save wrote
its pack to the bucket, and after a service restart (which empties the pack
cache) the content was read back from S3.

## Configuration

`BLOB_STORE`, `BLOB_DIR` (default `service/.data/blobs`, git-ignored),
`BLOB_S3_BUCKET`, `BLOB_S3_REGION` (default `us-east-1`), `BLOB_S3_ENDPOINT`,
`BLOB_S3_ACCESS_KEY_ID`, `BLOB_S3_SECRET_ACCESS_KEY`.

## Dependencies

- `@aws-sdk/client-s3`

---

*Referenced by: [../src.spec.md](../src.spec.md)*
