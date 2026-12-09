# dev

Local development support files that are shared across runnable packages.

## Purpose

This folder contains optional tooling configuration for developer workflows that
sit in front of the normal package-local dev servers. These files must not make
the default HTTP quickstart depend on extra local services.

## Files

### `daemon-env.sh` / `daemon-env.mjs` / `daemon-env.test.mjs`

Sourceable Bash/Zsh development environment setup from the root or `bud/`:
`source ../dev/daemon-env.sh https` (or `http`, `ngrok`), then the existing
`BUD_BROWSER_TRACE=1 cargo run -- --terminal-enabled`. The mode picks the daemon
address of the matching launcher: `http` → `ws://localhost:3000/ws`, `https` →
`wss://localhost:3000/ws` (the service's own TLS), `ngrok` →
`wss://localhost:3443/ws` (Caddy). Selects `.bud-dev`, dev name and repo cwd;
`BUD_DEV_*` overrides are explicit. Clears inherited
shared-state/enrollment/transport/browser-path settings while preserving
intentional tracing/mode/LLM settings. Rejects production base intersection
through canonical/symlink paths and production app endpoints. Node generates
shell-quoted exports without executing them; the shell wrapper applies them only
after successful validation. No files or services are changed. Tests execute
both shells and cover inherited overrides, quoting, aliases and each mode's
address.

### `local-dev.mjs` / `local-dev.test.mjs`

Explicit root launchers:

- `pnpm dev`: HTTP. Service on `:3000`, Vite on `http://localhost:5173`, browser
  API traffic direct to `http://localhost:3000` (HTTP/1.1, six connections per
  host).
- `pnpm dev:https`: the service serves HTTPS itself on `https://localhost:3000`
  (`HTTPS_CERT_FILE`/`HTTPS_KEY_FILE`; HTTP/2 for the browser, HTTP/1.1
  WebSocket upgrades for the daemon), Vite serves the app over TLS on
  `https://localhost:3443` (`BUD_DEV_TLS_CERT_FILE`/`BUD_DEV_TLS_KEY_FILE`),
  `VITE_API_BASE_URL=https://localhost:3000`, previews on
  `https://<slug>.bud-proxy.localhost:3000`, and `NODE_EXTRA_CA_CERTS` set to the
  mkcert root for both Node processes. Needs only mkcert; fails before spawning
  when the certificate or root is missing. Exists because a tab holds several
  event streams, and two tabs with terminals exhaust HTTP/1.1's per-host limit
  ([plan](../plan/dev-https-http2.md)).
- `pnpm dev:ngrok`: `BUD_DEV_NGROK_URL` as the app origin, served through the
  Caddy stack (`local-ngrok.mjs start`) and an ngrok tunnel.

Reads optional ignored `dev/.env.local` without replacing shell settings.
Presets override old app/auth/audience env values; service secrets remain in
service/.env. Every profile uses `developmentTrustedOrigins()` for an explicit
app origin plus local HTTPS/HTTP origins, allowing local HTTPS browser viewing
during ngrok runs without changing the public OAuth issuer/audience. Environment
changes require a launcher restart. See
[origin rejection investigation](../debug/browser-repl-viewer-status.md).
Ngrok validates/reuses an existing matching tunnel via its localhost inspector,
or starts a managed tunnel. In the ngrok profile only, when
`BUD_DEV_PROXY_BASE_DOMAIN` is set the launcher also starts the Cloudflare
preview tunnel (`previewTunnelPlan`): `cloudflared tunnel --config <file> run`
with `BUD_DEV_CLOUDFLARED_CONFIG` or `~/.cloudflared/bud-local-preview.yml`,
stopped on exit; the tunnel forwards to plain `http://127.0.0.1:3000`, which the
https profile does not serve. A cloudflared tunnel already running is reused and
left running; a missing config file is a warning. Independent ngrok/cloudflared
processes are preserved. Occupied application ports fail before spawning; child
process groups shut down on launcher exit. Pure tests cover preset isolation,
the https TLS settings, URL validation and preview settings. Node's
loadEnvFile is used (supported by the repo runtime).

### `local-certs.mjs` / `local-certs.test.mjs`

The local TLS certificate shared by `dev:https` (the service and Vite serve it)
and `dev:ngrok` (Caddy serves it): `.certs/bud-local.pem` and its key,
gitignored, covering `localhost`, `*.bud-proxy.localhost`, `*.bud-show.test`,
`127.0.0.1` and `::1`. Exports mkcert root lookup (`resolveRootCaPath`, for
`NODE_EXTRA_CA_CERTS`), the SAN check (`missingCertificateNames`,
`ensureCertFiles`), `setupCertificate` (`mkcert -install`, which may prompt for
the macOS password, then generation when names are missing or with `--force`),
and the process helpers `local-ngrok.mjs` uses. Run directly as
`pnpm dev:https:setup`. Tests check SAN parsing against `openssl`-made
certificates, including one with the names the old setup wrote.

### `local-ngrok.mjs`

The Caddy stack behind `pnpm dev:ngrok*` (formerly `local-https.mjs`, the
`dev:https*` scripts). Its origin is `BUD_DEV_HTTPS_ORIGIN` (passed by the
launcher) or `BUD_DEV_NGROK_URL` from `dev/.env.local`, so check and
provisioning target the ngrok URL.

Responsibilities:

- `setup` (`pnpm dev:ngrok:setup`): Caddy present, the shared certificate
  (`local-certs.mjs`), and `*.bud-show.test` DNS resolving to 127.0.0.1
- inject `NODE_EXTRA_CA_CERTS` before starting Node child processes
- accept `BUD_DEV_PROXY_BASE_DOMAIN` and `BUD_DEV_PROXY_PUBLIC_PORT` (empty means
  443) for public preview tunnels while keeping local mkcert/.test DNS setup
  independent
- own the service, web, and Caddy child-process lifecycle (`start`, spawned by
  `pnpm dev:ngrok`)
- optionally add `NODE_OPTIONS=--trace-warnings` to only the service child
  process via `--trace-service-warnings`
- `check` (`pnpm dev:ngrok:check`): local ports up, then protected-resource
  metadata, OIDC metadata, and JWKS through the ngrok origin
- `provision-ios` (`pnpm dev:ngrok:provision-ios`): local iOS OAuth provisioning
  with the ngrok origin

## Subfolders

### `caddy/` -> [caddy/caddy.spec.md](./caddy/caddy.spec.md)

Caddy reverse-proxy configuration for the ngrok stack.

### `cloudflared/` -> [cloudflared/cloudflared.spec.md](./cloudflared/cloudflared.spec.md)

Named-tunnel template for public local previews on bud.systems; setup is opt-in.

## Dependencies

- mkcert for both HTTPS profiles; certificates in the repo-root `.certs/`
  directory, which must remain gitignored.
- Caddy, ngrok and local DNS for `*.bud-show.test` (usually dnsmasq on port 53
  for the `/etc/resolver/test` scoped resolver path) for `dev:ngrok` only.
- Node.js for the dependency-free launchers.
- `pnpm` for spawning package-local service and web scripts.

---

*Parent spec: [../bud.spec.md](../bud.spec.md)*
