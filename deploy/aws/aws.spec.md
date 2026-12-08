# Bud uploads on AWS

Use one private, general purpose S3 bucket per environment. The existing dev
bucket is `bud-uploads-dev-050264632056` in `us-east-2`. Keep Block Public Access
on, bucket owner enforced and SSE-S3 enabled. Its bucket policy denies
`aws:SecureTransport=false` on the bucket and its objects. Create production's
bucket in the upload service's region with the same controls.

## Roles and local testing

`upload-roles.yaml` creates the ECS runtime role and a separate session-tagged
object role. Only the runtime role and the explicitly configured development
principal can assume the object role. The upload process supplies the Bud user ID
resolved by the trusted authority. Object access is limited to that ID's prefix
and the environment's bucket/account. The runtime role has no direct S3 rights.
For local tests choose a dedicated IAM role with short-lived AWS CLI credentials;
do not give developers this trust in production. Keep the browser free of AWS keys.

1. Deploy the roles in the bucket's account with an authorized AWS profile.
   Use the output `UserRoleArn` for the upload process. The roles stack can be
   deployed independently of the hosted compute stack.

   ```sh
   aws cloudformation deploy --region us-east-2 --stack-name bud-uploads-dev-roles \
     --template-file deploy/aws/upload-roles.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides BucketName=bud-uploads-dev-050264632056 DevPrincipalArn="$DEV_ROLE_ARN"
   aws cloudformation describe-stacks --region us-east-2 --stack-name bud-uploads-dev-roles \
     --query 'Stacks[0].Outputs'
   ```
2. Configure the normal main service database/auth environment. In `service/.env`
   set `UPLOADS_API_ORIGIN=http://127.0.0.1:3100`, a random
   `UPLOADS_SERVICE_SECRET` of at least 32 bytes, `AWS_REGION=us-east-2`,
   `UPLOADS_BUCKET`, `UPLOADS_USER_ROLE_ARN`, `BUD_AUTHORITY_ORIGIN=http://localhost:3000`
   and `UPLOADS_WEB_ORIGINS=http://localhost:5173`. Generate the secret with
   `openssl rand -hex 32`. Use an SSO profile for the trusted development role.
   Local HTTP is accepted only for loopback. For an HTTPS frontend, use an HTTPS
   upload endpoint the browser can reach and add its frontend origin to the allowlist.
3. From the repository root, run each command in its own terminal. The upload API
   uses real dev S3 while parsing locally in this setup.

   ```sh
   pnpm --dir service dev
   PORT=3100 AWS_PROFILE=bud-uploads-dev pnpm --dir service dev:uploads
   pnpm --dir web dev
   ```
4. Apply `0073_user_files.sql` with the normal migration runner. For an existing
   installation, stop old upload traffic and run the migration below before switching.
   Upload a synthetic PDF in chat, request text and a page, download the original,
   and attach it to a test form using the daemon. Sign in with a different user and
   verify download-ticket issuance, attachment refs and deletion return 404.
   With a dev profile and the upload process's S3 settings, run
   `BUD_UPLOAD_AWS_TEST=1 pnpm --dir service exec node --env-file=.env --import tsx --test src/uploads/isolation.test.ts`
   to verify S3 itself rejects a second user's GET, PUT and DELETE. This test writes
   and removes a single synthetic object in the specified development bucket.

## Production

`storage.yaml` creates the private encrypted bucket, immutable private ECR
repository and a generated shared secret in Secrets Manager. The bucket denies
non-TLS access and disables ACLs and public access. CloudFormation retains the
bucket and registry if the stack is removed; destroying a stack is not a data
deletion mechanism. No end-user files or credentials are placed in the image.

Deploy this foundation first, then `upload-roles.yaml`. Request a regional ACM
certificate for the upload hostname and add its DNS validation CNAME at the
existing DNS provider. Wait for certificate issuance before deploying compute.

Build the Linux image with the service directory as context and push to private ECR.
The container runs `dist/uploads/start.js` on port 3100. Its runtime image needs
the platform-specific canvas binary and the copied document worker.
The Dockerfile pins the official Node 22.23.5 Bookworm base by digest and applies
available Debian package updates. Review ECR scan results before deployment;
the service image is also pinned by digest in the task definition.
The task runs as the image's non-root user with all Linux capabilities dropped.
Its role has no direct S3 permissions and no production development-principal trust.

`smoke-test.mjs` is executable validation tooling for a one-off task using the
deployed image, role and secret. Supply `SMOKE_UPLOAD_ORIGIN=https://uploads.bud.dev`
and execute its source with `node --input-type=module -e` as a task command
override. It checks synthetic S3 round trips, encryption, immutable writes,
runtime/foreign-user denial, HTTPS authorization and PDF extraction/rendering
through the running service, then removes its synthetic objects. The library
version also checks authenticated search and an empty result for a different owner. This does not
replace a signed-in chat upload test against the deployed Bud authority.

```sh
docker buildx build --platform linux/amd64 -f service/Dockerfile.uploads \
  -t "$ECR_IMAGE_TAG" --push service
```

AWS CloudShell can build and push the image when local Docker is unavailable.
Transfer only the Dockerfile, its ignore file, package manifest/lockfile,
TypeScript configuration, `src` directory and `uploads-runtime` manifest and
lockfile. Do not transfer environment files or local dependency directories.

Deploy `upload-roles.yaml` to production with only `BucketName`. Then deploy
`uploads.yaml` with the two role ARN outputs, existing bucket name, image URI pinned
by digest, VPC, two subnets with internet routing, ACM certificate, trusted web
origin(s), publicly reachable Bud authority origin and a Secrets Manager secret
containing the shared random value as plain text. Use the default Secrets Manager
encryption key, or grant the execution role decrypt access to the chosen key.
The stack provisions a billed Fargate service and HTTPS application load balancer.
Point the upload hostname covered by the certificate at the load balancer DNS
output. Set `UPLOADS_API_ORIGIN` to that HTTPS origin and `UPLOADS_SERVICE_SECRET`
on the existing Bud service. These are its only upload-specific settings.
Remove any old `FILE_STORAGE_DIRECTORY` and `FILE_STORAGE_MOUNT_PATH` environment
overrides after the migration. If an earlier deployment has a persistent disk,
verify the S3 migration before retiring it. The upload task receives only file-service configuration. Validate
`/health`, then repeat the two-user test before admitting real file traffic.

Browser sessions authenticate against Bud. Its single running instance holds
short-lived transfer grants. A main service restart invalidates outstanding tickets
and clients can retry with a fresh reservation. Multiple upload tasks are supported.
Chat excerpts and requested rendered pages reach the agent. Stored originals and
the full extraction cache live in S3. The browser helper stages a disposable local
copy for the native file input. Browser worker staging and agent disclosure are part
of the requested action.

## Existing disk data

The local development DB uses `db:push`. If it already contains `user_file`
from the earlier branch, keep its rows and use the same local workflow.
For a deployment using `db:migrate`, check whether `public.user_file`
already exists before the first rollout of 0073. The migration creates the
table. If an earlier build already created it, reconcile its schema and
migration history before applying 0073 or retiring the old disk.

Use the matching DB and the original upload directory while the old service is
stopped. First run `pnpm --dir service uploads:migrate-disk /absolute/path/to/files`.
This audits every ready source against its owner row, size and SHA-256 without
network transfer to S3. With the verified target account, bucket and role configured,
repeat with `--apply`. It uses create-only PUT, verifies existing and newly copied
originals, copies legacy parsed documents to the private prefix and clears the
old SQL cache after verification. It preserves file IDs, attachment references
and source files. An interrupted run can be repeated. Retire old disk copies and
backups under the operator's retention policy after acceptance. Restore S3 and
metadata consistently with deletion tombstones.

See the [storage contract](../../service/src/uploads/uploads.spec.md) and
[validation](../../debug/s3-upload-validation.md).

## Deployed production foundation — December 8, 2026

- Account `050264632056`, region `us-east-2`; stacks `bud-uploads-prod-storage`,
  `bud-uploads-prod-roles` and `bud-uploads-prod` completed successfully.
- Private bucket: `bud-uploads-prod-050264632056`. Original and extraction keys
  remain inside `uploads/<authenticated-user-id>/` under tagged IAM sessions.
- HTTPS endpoint: `https://uploads.bud.dev`; ACM certificate
  `b759bb64-3877-40cd-8142-eff29b7b73c7` is issued. Cloudflare has only the
  validation CNAME and DNS-only `uploads` routing CNAME for this deployment.
- Image: `bud-uploads-prod:prod-20261208-final`, pinned in ECS to
  `sha256:9c02f101e9bde1f62fd9d4c000f2ee06d97add1678b2940a7dd1a084c67d848e`.
  The library release uses `prod-20261208-library` at
  `sha256:5036d45db60053bf5f41760dd16a145d217efd088cbed39bf1e10852786637e4`,
  which adds internal search with the same runtime dependencies and isolation.
- Existing VPC reused; one non-root Fargate task, 1 vCPU/3 GiB, all capabilities
  dropped. Public ingress is 443 only; task ingress 3100 only from the balancer.
- Shared credential is in Secrets Manager:
  `arn:aws:secretsmanager:us-east-2:050264632056:secret:SharedSecret-9b0zOc1r9W3o-FtFtuh`.
  Its value is not stored in source, build artifacts or this document.
- The real ECS smoke task exited 0: encrypted immutable originals, exact checksum,
  anonymous/runtime/foreign-user denial, HTTPS authentication/CORS rejection,
  PDF text/page rendering and private extraction cache passed. Synthetic data
  was removed. The dependency audit is clean; remaining OS scan findings and
  their applicability assessment are recorded in the validation note.

## Application release

Release #158 before #159. The production backend has
`UPLOADS_API_ORIGIN=https://uploads.bud.dev` and the matching shared secret
configured. Its existing pre-deploy command runs `pnpm db:migrate`, including
`0073_user_files.sql`, before the service starts. Deploy the matching frontend
and upgrade the daemon/helper for browser file selection. Production inspection
confirmed no pre-existing `user_file` table or disk originals needed migration.

The library gateway rollout completed and its one-off ECS smoke task
`926a9ced583244c5ad3fa2c83b981368` exited 0. Authentication, foreign-owner
isolation, PDF extraction/rendering, cached-text search and synthetic-object
cleanup passed. The image scan has the same reviewed OS findings noted in the
validation document. Confirm signed-in chat upload, reuse and download after
the app deploy; an AWS health check alone does not prove that integration.
