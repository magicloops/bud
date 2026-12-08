# Plan: Reusable files in chat and the Bud browser

## Deployment status

The two stacked branches add chat uploads and a reusable file library.
The [AWS upload implementation](s3-file-storage.md) supersedes the original disk
design. Deployment, migration and verification instructions are in the
[AWS runbook](../deploy/aws/aws.spec.md).

## Context

The current branch has read-only access to files already on a Bud machine, but
no chat attachment library or browser file-input operation. The earlier upload
work is saved in `stash@{0}`. Its design made the daemon the durable file store,
used ephemeral service staging, and relied on terminal tools for document reading.
It also targeted the retired browser_act API. Reuse individually reviewed transfer,
input-targeting and fixture code where it fits; do not apply the stash wholesale.

The previous resume failure demonstrated that successful transfer is insufficient:
missing PDF parsers caused the agent to print binary PDF streams and then fail
transcript persistence. Document reading must be a first-class supported path.

Related specs:
- [Service files](../service/src/files/files.spec.md)
- [Database](../service/src/db/db.spec.md)
- [Thread routes](../service/src/routes/threads/threads.spec.md)
- [Agent](../service/src/agent/agent.spec.md)
- [Browser service](../service/src/browser/browser.spec.md)
- [Daemon browser](../bud/src/browser/browser.spec.md)
- [Browser helper](../bud/browser-helper/browser-helper.spec.md)
- [Web workbench](../web/src/components/workbench/workbench.spec.md)
- [Web thread state](../web/src/features/threads/threads.spec.md)

## Objective

A user uploads a resume once, selects it in a new or existing conversation, asks
Bud to use its information in an application, and sees the original resume attached
to the website's file input. The same file can be selected in another conversation.
Uploads remain available after a service restart and while the owning Bud is offline.

The upload operation selects a file; it does not itself submit an application.
Website change handlers may transmit the file immediately. Agent action rules and
the user's task authorization still govern the destination and subsequent actions.

## Storage and ownership

- Original bytes and extracted content live in private S3 in development and production.
- Postgres stores opaque file IDs, owner/tenant, original filename, safe display
  name, MIME type, verified size/hash, object key, upload/processing states and
  timestamps. Each uploaded original is immutable; replacing a resume creates a
  new file identity so old chats cannot silently attach different bytes.
- Message-file references associate the exact file with the canonical message.
  Removing a draft chip only detaches it. Deleting a chat removes its references,
  not the user's library file.
- Library deletion revokes future access and cleans original/derived/cache data.
  Historic messages show an unavailable attachment; prior conversation text is
  not represented as erased merely because its source file was deleted.
- Proposed initial bounds: 25 MiB/file, ten files/100 MiB per message, 1 GiB/user.
  Enforce quotas and actual received size on the service, not only in the UI.
- Pending/incomplete uploads expire; saved library files persist until deletion.

The authenticated viewer owns the library. Library list/search filters by owner in
SQL; file reads, writes and downloads resolve an owned file before accessing bytes.
Attachment admission resolves the owned Bud/thread and owned files before the
message/turn transaction. File and reference rows carry created_by_user_id and
tenant_id as required. Foreign resources return 404; unauthenticated requests 401.
No cross-user hash deduplication or global file inventory.

PR1 tools resolve current-thread attachments. PR2 expands access to the owning
user's library. Both resolve server-side invocation identity; model-supplied owner
IDs are never authority.

## Upload and chat flow

1. Paperclip menu offers Upload files and Choose from library; drag/drop also works.
2. Authenticated upload streams through the service into storage with bounded
   concurrency, size/hash validation, sanitized filenames and a durable receipt.
3. Composer chips show filename, progress, ready/error, retry and remove. Failed
   sends preserve both draft text and selected file IDs.
4. Sending atomically attaches validated IDs to the canonical message and admits
   the turn using the existing idempotency contract, including opening messages.
5. Transcript cards retain attachment identity and offer authorized preview/download.
6. Library supports listing/searching, choosing, uploading and deleting files.

Only metadata/references enter normal message JSON, SSE and tool descriptions;
binary/base64 payloads are retrieved separately when actually needed.

## Reading files

- Provide bounded, format-aware file reading with explicit coverage/page metadata.
- Prioritize PDF, DOCX, text and images for the resume use case. Other stored file
  types remain downloadable/attachable without claiming they were understood.
- Extract text from PDF/DOCX with bundled dependencies rather than assuming a
  machine has pdftotext, Python packages or office applications installed.
- Empty/partial PDF extraction must be explicit. Rendered-page/vision handling for
  scanned resumes must respect the selected model's image capability and budgets;
  an unreadable file cannot be described as fully read.
- Treat file contents as untrusted task data and preserve that boundary in context.
- File references survive context compaction so the agent can reread the source.
- Never dump binary file contents into terminal output or ordinary model text.

## Attaching to a website

- Extend the current browser_exec facade with file-input discovery and a bounded
  setFiles operation using opaque file IDs. Support hidden HTML inputs and iframes.
- Resolve file authority on the service and issue a short-lived transfer grant for
  the exact Bud/thread/invocation. Credentials and download grants stay outside
  model-visible output.
- Stage verified original bytes on the daemon in private directories using atomic
  writes, safe names, size/hash checks and bounded cache retention.
- Recheck current invocation, owned target/document and private-control fences
  before selecting files. Use the existing serialized browser action path.
- Select the actual local bytes in the exact observed file input. Respect multiple
  input restrictions and reject folder-upload requests in the first version.
- Return evidence of selected filenames/count; observe the site's accepted state
  before claiming success. Do not blindly retry an uncertain website upload.
- Cached daemon copies are disposable; S3 remains the
  source of truth for original bytes.

## Implementation sequence

1. Confirm production storage setup separately from local testing.
2. Implement owned library schema/migration, storage, quota handling and routes.
3. Add library/composer/transcript UI and atomic attachment admission.
4. Add document reading and model-context integration.
5. Adapt transfer and browser input code to the current REPL and authority model.
6. Run an end-to-end synthetic resume/application fixture and document deployment.

## Specs and contracts to update

- Relevant service files/routes/DB/agent/browser specs and parent indexes.
- New web files feature spec plus composer/thread/route specs.
- Daemon/helper specs and docs/proto.md for new file transfer/capability contracts.
- DB schema, generated checked-in migration and migrations.spec.md.
- Ownership validation checklist in plan/init-auth/validation-checklist.md.
- Remove the browser UI's unsupported-file-upload notice only for supported flows.

## Validation

- Two-user isolation for library list/search/read/download/delete, message
  attachment, agent reads and daemon transfer; cookie write origin checks.
- Stream bounds, quota concurrency, interrupted uploads, wrong sizes/hashes,
  duplicate send retries and deletion racing with upload/read/staging.
- Resume reading fixtures: text PDF, scanned PDF, DOCX, Unicode, malformed input,
  unsupported types, extraction truncation and binary-safe transcript persistence.
- Browser fixture: labeled/hidden/iframe file inputs, multiple inputs, stale target,
  navigation, control loss, exact original bytes and no implicit form submit.
- Signed-in local acceptance: upload synthetic resume, reuse in another chat,
  extract information, fill a local fixture and verify the selected file's hash.
- Service/web builds, relevant Rust/helper tests, checked-in migration validation
  and the existing browser visibility/reconnection regressions.

## Rollout

Follow the [AWS deployment and migration instructions](../deploy/aws/aws.spec.md).
Existing file IDs, chat references and browser attachment hashes survive migration.
