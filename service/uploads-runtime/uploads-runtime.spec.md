# Upload container dependencies

`package.json` and `pnpm-lock.yaml` define the minimal production dependency
closure for `src/uploads/start.ts`, its HTTP gateway, S3 adapter and document
worker. Dockerfile.uploads installs this manifest into the final container.
Versions of shared dependencies match the main service manifest; refresh this
lockfile when changing upload dependencies. Authentication, database and model
SDK packages are excluded. The upload code uses patched `fastify-uploads` and
`zod-uploads` aliases without changing the main service's framework/plugins or
unrelated validation. No runtime credentials
or configuration belong in this folder.

Audit with `pnpm --dir service/uploads-runtime audit --prod` and test shared
upload contracts against both the main API and the standalone gateway.
