# Production ingestion edge routing

## Environment and reproduction

September 8, 2026, around 23:08 UTC. Production mobile is set to Always uploads
but displays Waiting for upload confirmation. Phone unavailable to devicectl.

Unauthenticated probes (no contact data or credentials):

```sh
curl -i https://app.bud.dev/v1/events/batches
curl -i -X POST -H 'Content-Type: application/x-ndjson' --data-binary '' https://app.bud.dev/v1/events/batches
curl https://app.bud.dev/readyz
```

## Observed

GET returned HTTP 200, text/html and the Bud SPA document. POST returned HTTP
200 with content-length 0. Readiness returned healthy database/auth checks.
These upload responses cannot satisfy the mobile structured acknowledgement
contract. The queue is retained rather than marked delivered.

## Hypothesis and remedy

The public ingestion path reaches the static website. The checked-in front-door
Worker already includes /v1/events/ in SERVICE_PREFIXES. Check the production
Worker route app.bud.dev/v1/events/* and its deployed source. Attach that route
to the existing API Worker and update the Worker to the checked-in source if
needed; preserve SERVICE_ORIGIN and existing secrets/routes.

No production deployment performed in this investigation. Verify an empty,
unauthenticated POST returns a JSON auth error, then retry Sync now and check
authenticated batch receipt/publication. Do not log bearer tokens or contacts.
