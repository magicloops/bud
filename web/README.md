# Bud Web

React + Vite frontend for browser login, device-claim approval, and the Bud workspace UI.

## Setup

```bash
cd web
pnpm install
cp .env.example .env
pnpm dev
```

## Env

Use [web/.env.example](./.env.example).

Recommended local setup:

- Set `VITE_API_BASE_URL=http://localhost:3000`
- Optionally keep `VITE_API_PROXY_TARGET=http://localhost:3000` if you still want proxied `/.well-known/*` / `/api/*` routes available through the Vite origin for specific auth-topology checks

This is now the preferred local browser/workbench setup. It keeps API and SSE traffic off the Vite origin, which avoids the same-browser multi-tab connection starvation we validated when each thread view holds both agent and terminal SSE streams open.

For the local iOS auth flow, `http://localhost:5173` is still the public auth origin. The service still listens on `http://localhost:3000`, and the Vite proxy remains available when you explicitly want same-origin/public-auth parity on `5173`.

Optional:

- `VITE_ROUTER_DEVTOOLS=true`
- `VITE_SHOW_SYSTEM_MESSAGES=false`

## Optional Local HTTPS

Local HTTPS is not required for normal web development. Use the repo-root
`pnpm dev:https` when several tabs stay open: over plain HTTP the browser allows
six connections per host and each tab holds several event streams.

In the HTTPS profile:

- Vite serves the app at `https://localhost:3443` with the local mkcert
  certificate (`BUD_DEV_TLS_CERT_FILE`, `BUD_DEV_TLS_KEY_FILE`), and proxies
  sign-in, `/.well-known`, `/ws` and `/v1/*` to the service.
- `VITE_API_BASE_URL=https://localhost:3000`: API calls and event streams go
  straight to the service, which speaks HTTP/2, so they share one connection.
- Proxy endpoint hosts are `https://<slug>.bud-proxy.localhost:3000`.

```bash
brew install mkcert
pnpm dev:https:setup
pnpm dev:https
```

The launcher sets every value above for the Vite child process;
[web/.env.https.example](./.env.https.example) lists them for running Vite on
its own. For the Caddy front door behind ngrok (`pnpm dev:ngrok`), Vite stays on
`http://localhost:5173` with `VITE_API_BASE_URL` unset; see the root README.

## Prototype Deployment Contract

For the current prototype deployment, the browser should still see one public origin even though `web` and `service` deploy as separate workloads behind it.

Recommended deployed browser behavior:

- leave `VITE_API_BASE_URL` unset
- serve the app from the same public origin used by hosted auth pages
- route `/api/*`, `/.well-known/*`, and `/ws` to `service`
- route non-API app paths to `web`

Cross-origin browser API mode is intentionally not the default deployment path for the current prototype.

## Local Run

Open the app at `http://localhost:5173` after starting the service from [service/](../service).

With `pnpm dev:https`, open `https://localhost:3443` instead.

The important routes for auth testing are:

- `/login`
- `/auth/mobile`
- `/auth/mobile/consent`
- `/devices/claim/$flowId`
- `/`

## Scripts

| Command | Description |
|---------|-------------|
| `pnpm dev` | Run the Vite dev server. |
| `pnpm build` | Type-check and build the production bundle. |
| `pnpm preview` | Preview the production build locally. |
| `pnpm lint` | Run ESLint. |

## Notes

- Vite 7 requires Node `20.19+` or `22.12+`.
- For local phone/LAN testing, make sure the service `APP_BASE_URL` points at a web origin the phone can actually open.
- For the deployed prototype environment, the public browser origin should match `APP_BASE_URL` / `BETTER_AUTH_URL`.
