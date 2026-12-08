# S3 upload validation

The upload branch previously used a service disk in Render and local development.
The checkout at the time of the switch had four ready originals and three cached
extractions. The migration's default local checksum audit verified all four
without transmitting any file.

During verification, `pnpm --dir service build` reported
`src/uploads/objects.test.ts(16,36): error TS7006: Parameter 'req' implicitly has an 'any' type.`
The test HTTP handler needed an explicit request type. See the test and rollout
commands in [the AWS upload spec](../deploy/aws/aws.spec.md).

Both branches passed the service and web builds and the upload integration suite
against local Postgres. The HTTP test substituted S3 storage and exercised real
ticket redemption, parsing, owner checks, deletion and browser transfer. The
library branch additionally tested S3-backed text search and ownership. The
CloudFormation templates passed cfn-lint.

On November 14, 2026 the development stack `bud-uploads-dev-roles` reached
`CREATE_COMPLETE` in us-east-2. A live AWS CloudShell test assumed the deployed
object role with two distinct Bud user ID tags. The first session uploaded and read
a synthetic file in `bud-uploads-dev-050264632056`. S3 returned `AccessDenied` for
GET, PUT and DELETE from the second session using the same key. The first session
deleted the object and a subsequent listing confirmed its removal.

On the upload branch, a signed-in user attached a synthetic 704-byte résumé
through the local chat composer with the live dev bucket configured. Bud used
`files_read` to identify the candidate and project. The downloaded attachment
and S3 original matched the source PDF by SHA-256. The extracted text was also
present in the user's private S3 prefix.

The browser attachment test with a fresh Chrome profile passed. The first attempt
from the test chat stopped at `browser_profile_recovery_required`. On the local
APFS volume, the three Chrome singleton links predated the last system boot.
The process and socket were gone. With Bud's profile locks held, the operator
moved the stale links to a backup. After the local daemon exited during the
retry, the upload branch's daemon and matching browser helper were started.

On the next chat request, Bud selected the previously uploaded PDF in a native
file input on a loopback-only test form. The form independently hashed the
selected bytes and confirmed the original filename, 704-byte size and SHA-256.
The form stayed open and unsubmitted. The live dev S3 test also confirmed that
another user's tagged session could neither read, overwrite nor delete the
object with its exact key. Production deployment remains pending.

The upload branch was rebased on main at `de6d6f3`, and the library branch
was replayed on top. Drizzle generated `0070_user_files.sql` after the existing
0069 migration. The full migration chain and a separate `db:push` each created
the upload table in a disposable local database. Both service and web builds
passed on each branch. The upload and library tests exercised ownership and
parsing against the migrated schema. The live development S3 isolation test
and the headless Chrome upload test also passed.

## Production infrastructure, December 8, 2026

Renewed the AWS CLI session and verified account 050264632056 as IAM user
prashanth in us-east-2. Initially only the development roles stack existed.
`bud-uploads-prod-storage` reached CREATE_COMPLETE and created the production
bucket, private ECR repository and generated Secrets Manager secret. Read-back
checks confirmed all four S3 public-access blocks and default AES256 encryption.
Started `bud-uploads-prod-roles` without DevPrincipalArn; it is still provisioning.
Requested ACM certificate `b759bb64-3877-40cd-8142-eff29b7b73c7` for
uploads.bud.dev; DNS validation is pending. Cloudflare manages the domain and
requires the user's sign-in before the validation CNAME can be added.

Uploaded a source-only archive to AWS CloudShell (no environment files or
credentials) and started the Linux/amd64 image build. Source archive SHA-256:
`22933be8449bed8788098593971d366d5e5b1eb360b74b221209099419707d44`.
No Fargate service or load balancer has been created yet. Production ownership
isolation and end-to-end traffic tests remain pending. No commits, pushes,
merges, existing Bud deployment changes or existing user-data migrations were
performed during this infrastructure step.

The first Linux image built successfully, but `aws ecr describe-image-scan-findings`
reported 5 critical and 12 high OS-package findings (including old Perl, zlib,
apt, pcre2, util-linux, glibc and PAM packages). The image was not deployed.
Debian's security tracker lists patched Bookworm packages for the reported Perl
and zlib issues. Update the upload image to Node 22.23.5 on the same Debian
release, pin the official base digest, and apply available distro security
updates during the build before rescanning. Application dependencies and the
main Bud runtime remain unchanged.

`pnpm --dir service audit --prod --json` also reported findings in the full
service dependency tree, including authentication/database modules unused by
the upload process. Restrict the deployed upload dependencies to a separate
frozen manifest. Use Fastify 5.12.8 under `fastify-uploads` for the standalone
gateway so the main service's existing Fastify/plugin contract is unchanged.

The host's unpinned pnpm 12 returned `ERR_PNPM_IGNORED_BUILDS` while adding
the upload-only Fastify alias and generated a workspace build-approval file.
Removed that generated file and used the Dockerfile's pnpm 10.30.3 with
`--ignore-scripts`. The first nested install also returned
`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`; setting `CI=true` permits replacing
only the dependency installation layout. No blanket build-script approvals
were added.

After isolating upload validation on Zod 4, `corepack pnpm@10.30.3 build`
reported TS2740 in agent/browser-tools.ts and routes/threads/shared.ts:
ZodOptional lacked the Zod 3 `_type`/`_parse` members. Those two existing
Zod 3 objects now delegate to the shared attachment validator with safeParse.
Build and all six upload/storage tests passed, including real local PostgreSQL
authorization and PDF/DOCX parsing. Direct browser/message schema checks reject
duplicate IDs, malformed IDs, more than ten IDs and non-array values.
The isolated runtime dependency audit reports no known vulnerabilities.

The first patched CloudShell build failed with `no space left on device` while
copying the full service node_modules. The final runtime manifest excludes
unneeded service dependencies; remove only this task's generated Docker image
and build cache before rebuilding. No user objects or application data are involved.

Final source archive SHA-256:
`2d41a68861103e8d14b2c21513d76a6ba0bc5393974a96cb931ba2b51e911916`.
Image `prod-20261208-final` resolves to
`sha256:9c02f101e9bde1f62fd9d4c000f2ee06d97add1678b2940a7dd1a084c67d848e`.
ECR reports zero critical, two high and one medium OS findings: util-linux
CVE-2026-53615, CVE-2026-53613 and CVE-2026-13595. Debian lists the two high
findings as unfixed in Bookworm. These require block-device probing or locally
authorized fstab mounts, neither used by the upload/parser code. Fargate exposes
no configured host devices; the non-root task drops all capabilities. The smoke
test verifies zero effective capabilities and no user-authorized fstab entries.
This is an applicability assessment, not a claim that the scanner findings are
patched. Recheck during base-image maintenance.

References: [disk probing](https://security-tracker.debian.org/tracker/CVE-2026-53615),
[mount authorization](https://security-tracker.debian.org/tracker/CVE-2026-53613),
[Fargate capabilities](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html).

All three production stacks reached CREATE_COMPLETE. HTTPS health returned 200;
trusted-origin transfer preflight returned 204. Security-group read-back confirmed
443-only public ingress and 3100 only from the load-balancer group. The one-off
ECS task `66ec06d7da3846aeb7a2e59af28f035d` exited 0 and logged all four smoke
test PASS results, including real S3 Get/Put/Delete denial for another user,
PDF text/page rendering and synthetic-object cleanup. The initial vulnerable
candidate image was removed from ECR; only the final candidate was deployed.
Both branches passed their service builds and all six upload/storage tests after
the dependency changes. Main production POST /api/uploads/transfer-authority
still returns 404, so signed-in production chat remains a separate release gate.
No commit, push, merge, main service deployment or user-data migration occurred.

## Application release, December 8, 2026

The user authorized completing the app release. Main advanced to `01da0a9`,
including Google migrations 0070/0071. Rebased both features while retaining
Google tools. Restored main's generated metadata and ran
`corepack pnpm@10.30.3 db:generate --name user_files`, producing
`0072_user_files.sql` and generated metadata without editing the journal.
An initial conflict-resolution script left package.json incomplete and install
reported `Invalid package.json in package.json`; restored the conflict versions
and corrected the bounded replacement before installing. Upload parser versions
are pinned to match the separately validated runtime manifest.

Main advanced again to `5b2a4d5` while preparing the release (multiple Google
accounts, migration 0072). Regenerated the upload migration as
`0073_user_files.sql` from main's generated metadata. The prior fresh migration
run and both branch builds/21-test suites passed; `db:push` proposed only
unrelated existing constraint recreation and was not applied.

Final release checks: both service and web builds pass against main `5b2a4d5`;
all 21 library/upload/model tests and the real headless Chrome file-input test
pass. A fresh PostgreSQL database applied the complete chain through 0073.
Production was read-only checked before release: no user_file table, migrations
through multiple Google accounts already applied. Saved only the two upload
connection variables on bud-service; existing secrets/configuration are retained.
The library-enabled AWS stack reached UPDATE_COMPLETE. Task
926a9ced583244c5ad3fa2c83b981368 exited 0 with all five smoke results passing,
including authenticated search and a foreign owner's empty result.
