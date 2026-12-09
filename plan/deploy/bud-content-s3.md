# Plan: S3 for Bud content in production

## Context

- Bud content (`BUD.md` and skills) is stored as one git packfile per commit in a blob store:
  [`service/src/blob/blob.spec.md`](../../service/src/blob/blob.spec.md),
  [`design/bud-content-and-skills.md`](../../design/bud-content-and-skills.md) section 5.
- Production must use S3, because the Render service disk does not survive a deploy.
  `render.yaml` already sets `BLOB_STORE=s3` and declares the `BLOB_S3_*` variables, to be set
  in the dashboard.
- Arrives with PR #190 (agent architecture). The current production code does not read these
  variables, so the bucket and keys can be set up before the merge.
- Decided 2026-12-08:
  - AWS S3 in `us-west-2`, next to Render's Oregon region.
  - This plan replaces the uploads PR's CloudFormation setup for this purpose; it is a separate
    bucket and user.

## Status

- Steps 1 to 3 done 2026-12-08: the bucket, IAM user and access key exist, and Render has the
  variables.
- Step 4 shipped in PR #190 (merged 2026-12-09).
- Step 5 passed on 2026-12-09: a `BUD.md` save wrote to the bucket, and after a service restart
  the content was read back from S3. **Done.**

## What the service does with the bucket

| Call | Key | When |
|---|---|---|
| `PutObject` | `bud-content/packs/<commit>.pack` | Once per commit (a Bud edit, a product edit, a restore). Keys come from content, so a repeat write has the same bytes |
| `GetObject` | same | When a commit's pack is not in the process's memory cache: after a restart, or when the cache evicts it |

Nothing deletes. The packs are the only copy of every Bud's content history; the database
holds only the pointer to the current commit. Losing a pack makes its commit, and the history
built on it, unreadable.

## Steps

### 1. Bucket

In the AWS console, S3, Create bucket:

- **Name:** `bud-content-prod-<account-id>`. Bucket names are global, and the account-id suffix
  avoids a clash.
- **Region:** `us-west-2`.
- **Object Ownership:** ACLs disabled (bucket owner enforced). This is the default.
- **Block all public access:** on. This is the default.
- **Bucket Versioning:** **enabled**. An overwritten or deleted pack stays recoverable as an
  older version. No lifecycle rule; the data is small.
- **Default encryption:** SSE-S3. This is the default.

Then, under Permissions, Bucket policy, refuse anything not over TLS:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyInsecureTransport",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": [
        "arn:aws:s3:::bud-content-prod-<account-id>",
        "arn:aws:s3:::bud-content-prod-<account-id>/*"
      ],
      "Condition": { "Bool": { "aws:SecureTransport": "false" } }
    }
  ]
}
```

### 2. IAM user for the service

Render cannot assume an IAM role, so the service uses an access key.

- In IAM, Users, Create user `bud-service-content`, with no console access.
- Attach an inline policy, `bud-content-prod-objects`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadWriteBudContentPacks",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::bud-content-prod-<account-id>/bud-content/*"
    },
    {
      "Sid": "ListSoMissingKeysAre404",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::bud-content-prod-<account-id>"
    }
  ]
}
```

- **No delete.** Nothing in the service deletes, so a leaked key cannot remove history. With
  versioning on, it cannot destroy it by overwriting either.
- **`s3:ListBucket`.** Without it, S3 answers a read of a missing key with 403 instead of 404.
  `S3BlobStore.get` treats 404 as "no such blob" (and Bud content reports `content_missing`), but
  treats 403 as `blob_store_unavailable`. The permission has no prefix condition on purpose: a
  `GetObject` request carries no `s3:prefix`, so a conditioned grant would not apply to it.
- Create an access key for "Application running outside AWS". Put it straight into Render
  (step 3); do not store it anywhere else.

### 3. Render

On `bud-service`, Environment:

| Variable | Value |
|---|---|
| `BLOB_STORE` | `s3`. Already set by `render.yaml`; confirm it is present |
| `BLOB_S3_BUCKET` | `bud-content-prod-<account-id>` |
| `BLOB_S3_REGION` | `us-west-2` |
| `BLOB_S3_ACCESS_KEY_ID` | from step 2 |
| `BLOB_S3_SECRET_ACCESS_KEY` | from step 2 |

Leave `BLOB_S3_ENDPOINT` unset (that is only for S3-compatible servers).

### 4. Code: a clear error before the bucket is configured

`render.yaml` sets `BLOB_STORE=s3`, so a production deploy without `BLOB_S3_BUCKET` makes
`createBlobStore` throw a plain `Error("BLOB_STORE=s3 requires BLOB_S3_BUCKET")` on the first
Bud content call. The spec promises `blob_store_not_configured` in that case.

Fix: `resolveBlobStoreKind` in `service/src/config.ts` takes the bucket. In production, `s3`
with no bucket resolves to `unconfigured`, so every call fails with
`blob_store_not_configured`. Outside production, building the store without a bucket is still an
error. Cases are added to `blob.test.ts`, and the selection table is updated in `blob.spec.md`.

### 5. Verify after the deploy

1. Open a Bud's page and edit its `BUD.md`. Confirm an object appears under
   `bud-content/packs/` in the bucket.
2. Restart `bud-service` (this clears the in-memory pack cache). Open the Bud page again and
   start a new thread on that Bud. The content must load: this read comes from S3.
3. Check the service logs for any `blob_store_unavailable` errors.
4. Remove the `SPEC:VERIFY` note in `blob.spec.md` ("not run against Amazon S3"), recording the
   date.

## Later

- **Rotate the access key** when people with access to it change. Create a second key, update
  Render, then delete the old key.
- **Staging,** if one is added: its own bucket and user, with the same policies.
- Development keeps `BLOB_STORE=local` (default).

## Spec files to update

- [x] `service/src/blob/blob.spec.md`: the selection table (step 4)
- [x] `service/src/blob/blob.spec.md`: remove `SPEC:VERIFY` (step 5)
- [x] `render.yaml`: the comment on the `BLOB_*` variables names this plan
- [ ] `plan/bud-agent-architecture/implementation-spec.md`: the deploy checklist links this plan
