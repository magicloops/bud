# User file uploads and reusable library

The authenticated viewer owns each immutable file independently of a Bud or
thread. Bud resolves the viewer with requireViewer, stamps user_file.created_by_user_id
and applies owner filters in SQL. Anonymous requests return 401, foreign IDs 404.
Message metadata references checked file IDs and display fields.

## Control and content

- `contracts.ts` validates IDs, filenames, MIME types, sizes and attachment counts.
  `schema.ts` references the canonical Drizzle table.
  Upload validation uses patched `zod-uploads`; main-service Zod 3 objects
  delegate attachment checks through safeParse rather than composing versions.
- `repository.ts` enforces per-owner quotas and pending/uploading/ready transitions.
  Deleted rows revoke access immediately. Cleanup fences expired writers before
  deleting objects and retains tombstones beyond the maximum transfer time.
- `routes.ts` issues upload tickets on authenticated POST /api/uploads and download
  tickets on POST /api/uploads/:file_id/download. GET /api/uploads/:file_id serves
  metadata. DELETE /api/uploads/:file_id revokes access. Cookie writes require a
  trusted Origin. Reserve replies contain attachment metadata and a transfer
  object with endpoint and ticket. The download response is the transfer object.
- `grants.ts` binds each random bearer ticket to an operation and server-resolved
  owner/file. The upload service redeems it via POST /api/uploads/transfer-authority
  with its separate service credential. The callback returns authoritative metadata,
  consumes the grant on completion, and checks the row or active invocation again.
  Upload tickets last five minutes, download tickets 30 seconds. A restarted main
  service drops outstanding tickets. The current deployment uses one Bud authority.
- `transport.ts` verifies service credentials, validates destinations and contracts,
  defines descriptor serialization, and bounds internal HTTP requests.
- `gateway.ts` and `start.ts` run the separate upload HTTP service using
  patched `fastify-uploads`, independently of the main API. PUT /transfer
  receives exact-size octet streams and GET /transfer returns the original. Both
  accept bearer tickets. Browser requests must come from an allowed origin.
  Health and internal extraction/deletion routes are separate. At most eight
  transfers or document requests are active. No cookies or AWS keys go to the client.
- `objects.ts` vends short-lived STS credentials tagged with the validated owner
  and performs conditional S3 PUTs with length and SHA-256 checks. Original keys
  use uploads/<owner>/<file_id>. The extraction cache uses the same key plus
  .text.json. S3 reads and deletes specify the expected AWS account. The original
  is checked again during download.
- `parser.ts` and `document-worker.mjs` extract PDF/DOCX/text or render a requested
  page with bounded concurrency, IPC, a 20-second timeout and a 192 MiB V8 heap.
  Parsing runs on the upload host. Successful text extraction is cached in S3.
  Unsupported formats and scans remain attachable. Agent reads can retry parsing.
- `documents.ts`, `agent.ts` and `page-references.ts` retrieve bounded text
  excerpts or the two most recent requested pages for authorized model calls.
  The agent can search and read files across the same owner’s chats. Extracted text in prior messages
  remains in chat history when the source is deleted.
- `browser-files.ts` issues single-use transfer grants to the existing daemon
  helper. Its AWS endpoint and ticket stay outside model arguments. The helper
  verifies the hash before attaching the disposable local copy to the observed
  file input. Selecting a file may trigger the website's upload handler.
- `migrate-disk.ts` audits old originals or explicitly copies and verifies them
  with --apply. The old PostgreSQL extraction is cleared after verified migration.
- `objects.test.ts` exercises AWS SDK requests, `uploads.test.ts` covers parser
  fixtures and two-service/PostgreSQL authorization, and `isolation.test.ts`
  exercises cross-owner access against the real dev bucket when enabled.

Bud enforces 25 MiB per file, ten files and 100 MiB per message, and 1000 files
or 1 GiB per user. Pending uploads expire after one hour. S3 configuration,
upgrade order and testing are in [the AWS runbook](../../../deploy/aws/aws.spec.md).

GET /api/uploads lists ready files for the authenticated owner. A literal, case-insensitive search matches names or cached pages. Bud sends bounded batches of owned file IDs and hashes to the AWS service. Only matching IDs return. A cursor advances through the library in descending ID order. Agents and the library dialog use the same search.
