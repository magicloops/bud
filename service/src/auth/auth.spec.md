# auth

Better Auth integration and session normalization helpers for browser authentication.

## Purpose

Owns the service-side auth foundation:
- Mounts Better Auth on Fastify under `/api/auth/*`
- Stores provider/session and OAuth-provider state in PostgreSQL's `auth` schema
- Exposes OAuth 2.1 / OIDC metadata needed by native clients
- Normalizes authenticated users into Bud-owned viewer/profile data
- Bootstraps `public.user_profile` rows on first authenticated access

## Files

### `auth.ts`

Initializes the Better Auth runtime.

**Responsibilities**:
- Creates a dedicated `pg.Pool` with `search_path=auth`
- Configures GitHub and Google OAuth providers from environment variables
- Enables Better Auth JWT signing/JWKS exposure
- Enables the Better Auth OAuth Provider plugin for native clients
- Points Better Auth's hosted OAuth pages at the app-served `/auth/mobile` and `/auth/mobile/consent` routes
- Disables Better Auth's standalone `/token` endpoint in OAuth-provider mode
- Enables implicit same-email linking for trusted providers
- Prefers the GitHub `login` field when mapping provider profiles to Bud users
- Adapts Fastify requests/responses to Better Auth's Fetch-style handler
- Awaits forwarded reply completion and returns explicit metadata/error replies,
  preventing double sends when asynchronous response hooks are installed
- Normalizes forwarded JSON and form bodies before dispatching to Better Auth, so downstream token-resource injection only reparses already-normalized form payloads
- Defaults `/oauth2/token` `resource` to Bud's API audience for trusted first-party clients when they omit it, so mobile bearer access tokens are minted as JWTs usable against `/api/me`
- Verifies mobile bearer JWTs against the mounted OAuth issuer (`BETTER_AUTH_URL + /api/auth`) instead of the bare Better Auth origin, so `/api/me` accepts locally minted tokens with `iss=http://localhost:5173/api/auth`
- Overrides protected-resource metadata `authorization_servers` to the same mounted OAuth issuer, so OAuth discovery does not advertise the bare Better Auth origin
- Exposes a shared helper for dispatching internal Better Auth subrequests from Bud-owned routes
- Exposes a shared helper for forwarding Better Auth headers/cookies back through Fastify replies
- Registers `GET`/`POST /api/auth/*`
- Registers explicit OpenID discovery, root auth-server metadata, and protected-resource metadata routes used by OAuth clients/resource servers
- Exports local JWT access-token verification for later bearer-auth route adoption

**Exports**:
- `authPool` - Dedicated Postgres pool for Better Auth
- `auth` - Configured Better Auth instance
- `AUTH_BASE_PATH` - Better Auth mount path (`/api/auth`)
- `OAUTH_PROVIDER_SCOPES` - Allowed OAuth scopes for Bud's first-party mobile flow
- `MOBILE_API_SCOPE` - Coarse API scope (`api`)
- `createAuthOptions(database)` - Shared Better Auth config for runtime and local schema bootstrap
- `verifyOAuthAccessToken(token)` - JWT verification helper using the OAuth Provider resource client
- `buildProtectedResourceMetadataOverrides()` - Protected-resource metadata overrides for Bud's API audience and mounted OAuth issuer
- `dispatchAuthSubrequest(request, options)` - Run an internal Better Auth request against the mounted auth handler
- `applyAuthResponseHeaders(response, reply)` - Forward Better Auth headers/cookies without forcing the original response body
- `registerAuthRoutes(server)` - Mount Better Auth routes on Fastify

### `session.ts`

Session lookup and profile bootstrap helpers layered on top of Better Auth.

**Responsibilities**:
- Reads the current session via `auth.api.getSession`
- Exposes optional/required viewer helpers for authenticated routes
- Resolves adopted routes through one shared viewer contract that accepts either Better Auth cookies or verified OAuth access tokens
- Exposes bearer-token verification helpers plus bearer-aware current-user normalization for `/api/me`
- Centralizes ownership lookups for Buds, threads, and thread terminal sessions
- Creates a `user_profile` row if one does not yet exist
- Validates and updates editable usernames for the settings page
- Generates unique usernames:
  - Prefer GitHub login when linked
  - Fall back to email local-part or provider name
  - Normalize to lowercase ASCII with `-` and `_`
- Lists linked OAuth providers from `auth.account`
- Produces the normalized current-user shape consumed by `/api/me`

**Exports**:
- `getAuthSession(request)`
- `getOptionalViewer(request)`
- `getVerifiedOAuthAccessToken(request)`
- `getOptionalBearerViewer(request)`
- `requireViewer(request, reply)`
- `NormalizedCurrentUser`
- `getAuthorizedBud(viewer, budId)`
- `getAuthorizedThread(viewer, threadId, options?)`
- `getAuthorizedSessionForThread(viewer, threadId)`
- `ensureUserProfile(user)`
- `normalizeEditableUsername(input)`
- `updateUserProfileUsername(user, input)`
- `getNormalizedCurrentUser(request)`

### `auth.test.ts`

Focused regression coverage for auth metadata behavior.

**Current Coverage**:
- protected-resource metadata overrides advertise Bud's mounted OAuth issuer in
  `authorization_servers`
- Discovery and forwarded auth responses complete once with access logging and
  delayed send hooks, including the auth failure response

### `enrollment-token.ts`

Legacy enrollment-token hashing helper.

**Responsibilities**:
- Defines the historical HMAC-SHA256 enrollment-token hash used by older bootstrap utilities
- Defaults to `config.enrollmentHashSecret`
- Retained for migration/debug compatibility; WebSocket and gRPC gateways no longer accept database-backed enrollment tokens

**Exports**:
- `hashEnrollmentToken(token, secret?)`

## Dependencies

| Import | Purpose |
|--------|---------|
| `better-auth` | OAuth/session runtime |
| `better-auth/plugins` | JWT plugin |
| `@better-auth/oauth-provider` | OAuth Provider metadata and endpoints |
| `@better-auth/oauth-provider/resource-client` | Protected-resource metadata + local token verification |
| `better-auth/node` | Header adapter for Fastify requests |
| `node:crypto` | Enrollment-token HMAC hashing |
| `pg` | Dedicated auth pool |
| `../config.js` | Better Auth env config |
| `../db/client.js` | Main Drizzle database instance |
| `../db/schema.js` | Auth/profile tables plus Bud/thread/session ownership lookups |

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Browser-scoped native visits

Browser inventory/bootstrap uses these bearer helpers. Embedded browser cookies
are resolved only inside `browser/routes.ts`, never by generic `getOptionalViewer`.
They confer no full-account session or chat access. See
[scoped browser auth](../browser/browser.spec.md#mobile-viewer-visits-phase-3b).

Native thread browser-state discovery also uses bearer verification, confined to
that read-only route. The original token and live auth-user/thread/Bud ownership
are rechecked before delivery and during idle authorization. JWT refresh-token
revocation alone does not revoke an already issued access token before expiry;
no new introspection/revocation list is introduced. Other browser state scopes,
control and media retain web-session/scoped-visit authentication. See mobile M1
in the browser spec for Origin policy and coordinated deployment.

## Discovery freshness

OAuth issuer and OpenID discovery override the installed provider default via
its metadata-header options. Protected-resource metadata uses the same policy:
`public, max-age=3600, stale-while-revalidate=15, stale-if-error=86400`. Tests inject
the actual routes and verify headers, issuer, token endpoint and JWKS URI. This
changes metadata freshness only; token responses, JWT lifetimes and JWKS caching
retain their independent policies. Mobile caches per issuer/environment and may
refetch metadata once on a relevant endpoint/configuration failure, never in a
credential-rejection loop. Proxy/header behavior in production remains unmeasured.

## Machine and Bud split (agent architecture phase 2a)

`getAuthorizedBud(viewer, budId)` resolves an agent Bud the viewer owns.
`getAuthorizedMachine(viewer, machineId)` resolves a machine the viewer owns and has not
removed (a removed machine is a 404, as `getAuthorizedBud` treats a deleted Bud). Owning both is
not enough for a thread to use a machine: that also needs a grant, checked by
`../machines/grants.ts` (`getThreadMachine`, `threadMayUseMachine`).
