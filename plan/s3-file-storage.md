# S3 upload service

Bud authenticates chat requests and owns file metadata, quotas and grant revocation.
The browser sends originals to the upload service. Only that service uses AWS
credentials or runs the document parser. Its runtime role assumes a role scoped
by the authenticated owner's session tag. S3 holds immutable originals. Parsed
content is returned to an authorized agent on demand.

Keep the existing user_file schema, file IDs and browser attachment protocol.
Use short-lived single-use grants for upload and download, with the same ownership
and invocation checks before and after a transfer. The AWS service exchanges grants
over an authenticated callback to Bud. Expired grants and failed transfers must
release reservations and leave no usable file. Verify length and SHA-256 before
publishing. For existing disk originals, migrate by verified owner, id and hash
during a maintenance window before switching traffic. Never silently delete a source.

Update [upload service](../service/src/uploads/uploads.spec.md), [composer](../web/src/features/uploads/uploads.spec.md),
deployment settings and the owner validation checklist. Test two owners, grant replay,
content integrity, real parsing, browser transfer and cleanup using the normal HTTP
entry points. Use separate private buckets and scoped roles per environment.

## Production deployment, December 8, 2026

Use account 050264632056 and us-east-2. Deploy the private production bucket,
image registry and generated shared secret from `deploy/aws/storage.yaml`, then
the existing per-user role template without development principal access. Build
the Linux container in AWS CloudShell, pin its ECR digest and provision the
existing Fargate/HTTPS load-balancer template after DNS validates the certificate.
Use uploads.bud.dev; DNS ownership is an external prerequisite. Validate the
deployed image, parser and actual S3 ownership boundaries with synthetic data.
End-to-end production chat also requires the matching main-service routes,
0073 migration, frontend and shared upload secret/origin. Keep those rollout
requirements distinct from an AWS health check. Do not commit or merge PRs as
part of infrastructure deployment without the user's separate instruction.

Deployment scans also require a minimal upload runtime dependency manifest.
Keep the main service's framework unchanged; use a separately named patched
Fastify dependency for the upload gateway. Install only upload dependencies in
the container, with a frozen runtime lockfile. Re-run upload HTTP and parser
tests plus the actual deployed-task smoke test after the change.
