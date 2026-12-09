# Plan: `pnpm dev:https` over HTTP/2 without Caddy

## Context

- Problem: under `pnpm dev` the browser reaches the service over HTTP/1.1, where Chrome
  allows six connections per host. Each tab holds several event streams (thread list, agent
  stream, one per terminal), so two tabs on a thread with a terminal use them all and a sent
  message waits in the browser without reaching the service (2026-12-04, thread
  `506b96d9-…`: two preflights at 00:04:18 and 00:04:59 with no request after them).
- HTTP/2 carries every request and stream over one connection. Browsers use it only over TLS.
- Related specs: [dev](../dev/dev.spec.md), [caddy](../dev/caddy/caddy.spec.md),
  [cloudflared](../dev/cloudflared/cloudflared.spec.md), [service src](../service/src/src.spec.md),
  [web](../web/web.spec.md).

## Objective

- `pnpm dev` is unchanged (HTTP, `http://localhost:5173`).
- `pnpm dev:https` needs only mkcert: the service serves HTTP/2 over TLS itself on
  `https://localhost:3000`, and Vite serves the app over TLS on `https://localhost:3443`.
  No Caddy, no dnsmasq.
- The Caddy stack moves under `pnpm dev:ngrok*`: `dev:ngrok`, `dev:ngrok:setup`,
  `dev:ngrok:check`, `dev:ngrok:provision-ios`. The `dev:https:check` and
  `dev:https:provision-ios` scripts go away; `dev:https:setup` now only installs the mkcert
  root and writes the certificate.
- Acceptance: two tabs on a thread with a terminal open can both send; the daemon connects
  to `wss://localhost:3000/ws`; sign-in works at `https://localhost:3443`; a preview opens
  at `https://<slug>.bud-proxy.localhost:3000`.

## Design

### Origins in `dev:https`

| What | Address | Served by |
|---|---|---|
| App, sign-in, OAuth callbacks | `https://localhost:3443` | Vite with TLS; proxies `/api`, `/.well-known`, `/ws`, `/v1/*` to the service |
| API and event streams from the browser | `https://localhost:3000` (`VITE_API_BASE_URL`) | Service, HTTP/2 |
| Daemon | `wss://localhost:3000/ws` | Service, HTTP/1.1 upgrade on the same port |
| Previews | `https://<slug>.bud-proxy.localhost:3000` | Service proxy gateway |

The app origin stays `https://localhost:3443`, so the OAuth callback URLs registered for the
old HTTPS profile keep working. Vite drops to HTTP/1.1 because it proxies, but only page
loads and sign-in go through it.

### Service

- New settings `HTTPS_CERT_FILE` and `HTTPS_KEY_FILE` (both or neither; local development
  only). When set, Fastify starts with `http2: true` and `https: { allowHTTP1: true }`, so
  HTTP/2 clients and HTTP/1.1 clients (the daemon's WebSocket upgrade, curl) share the port.
  Checked by experiment: an HTTP/2 event stream and a WebSocket upgrade on one such port.
- One `onRequest` hook copies `:authority` into `host` when `host` is missing, because the
  preview gateway (`proxied-site.ts`) and auth URL building (`auth.ts`) read `host`.
- The proxy and file edges already copy only allowlisted response headers, so no
  connection-specific header can reach an HTTP/2 response.

### Launchers

- `dev/local-certs.mjs` (new): mkcert root lookup, certificate generation and SAN check,
  shared by both profiles. One certificate in `.certs/` covers `localhost`, `127.0.0.1`,
  `::1`, `*.bud-proxy.localhost`, `bud-show.test` and `*.bud-show.test`.
- `dev/local-dev.mjs`: the `https` profile sets the service TLS files, `NODE_EXTRA_CA_CERTS`,
  `VITE_API_BASE_URL=https://localhost:3000`, Vite's TLS files and port 3443, and previews
  on `bud-proxy.localhost:3000`.
- `dev/local-https.mjs` becomes `dev/local-ngrok.mjs` (the Caddy stack). Its origin comes
  from `BUD_DEV_HTTPS_ORIGIN`, else `BUD_DEV_NGROK_URL` from `dev/.env.local`, so
  `dev:ngrok:check` and `dev:ngrok:provision-ios` check and provision the ngrok origin.
- The Cloudflare preview tunnel starts only under `dev:ngrok`; it forwards to plain
  `http://127.0.0.1:3000`, which only the ngrok stack serves.
- `dev/daemon-env.mjs`: modes `http` (`ws://localhost:3000/ws`), `https`
  (`wss://localhost:3000/ws`) and `ngrok` (`wss://localhost:3443/ws`, through Caddy).

### Web

- `vite.config.ts` serves TLS when `BUD_DEV_TLS_CERT_FILE` and `BUD_DEV_TLS_KEY_FILE` are set.

## Spec Files to Update

- [ ] `dev/dev.spec.md`, `dev/caddy/caddy.spec.md`, `dev/cloudflared/cloudflared.spec.md`
- [ ] `service/src/src.spec.md` (server, config), `service/service.spec.md` if it lists settings
- [ ] `web/web.spec.md`
- [ ] README, `service/README.md`, `web/README.md`, `bud/README.md`; the `.env.https.example` files

## Impacted Contracts

- [ ] WSS protocol: no change (same frames; the daemon uses `wss://` in this profile)
- [ ] SSE events: no change
- [ ] DB schema: none
- [ ] Agent tools: none
- [x] Web UI: dev configuration only

## Test Plan

- Unit: `dev/*.test.mjs` for the three profiles, daemon modes and ngrok origin resolution;
  service config test for the TLS settings; a server test that `:authority` fills `host`.
- By hand: the acceptance list above with two tabs; `pnpm dev:ngrok:check` on a machine
  with Caddy and ngrok.

## Rollout

- Developers: `brew install mkcert`, `pnpm dev:https:setup` (asks for the macOS password
  once). Daemons started with `daemon-env.sh https` switch to `wss://localhost:3000/ws`; the
  old Caddy address is `daemon-env.sh ngrok`. A copied `.env.https.example` needs its new
  values. No production change: the TLS settings are unset there.
