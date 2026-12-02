# dev

Local development support files that are shared across runnable packages.

## Purpose

This folder contains optional tooling configuration for developer workflows that
sit in front of the normal package-local dev servers. These files must not make
the default HTTP quickstart depend on extra local services.

## Files

### `daemon-env.sh` / `daemon-env.mjs` / `daemon-env.test.mjs`

Sourceable Bash/Zsh development environment setup from the root or `bud/`:
`source ../dev/daemon-env.sh https` (or `http`), then the existing
`BUD_BROWSER_TRACE=1 cargo run -- --terminal-enabled`. Selects `.bud-dev`,
local backend, dev name and repo cwd; `BUD_DEV_*` overrides are explicit.
Clears inherited shared-state/enrollment/transport/browser-path settings while
preserving intentional tracing/mode/LLM settings. Rejects production base
intersection through canonical/symlink paths and production app endpoints.
Node generates shell-quoted exports without executing them; the shell wrapper
applies them only after successful validation. No files or services are changed.
Tests execute both shells and cover inherited overrides, quoting and aliases.


### `local-dev.mjs` / `local-dev.test.mjs`

Explicit root launchers: `pnpm dev` for HTTP localhost:5173, `pnpm dev:https`
for HTTPS localhost:3443, and `pnpm dev:ngrok` for BUD_DEV_NGROK_URL. Reads
optional ignored `dev/.env.local` without replacing shell settings. Presets override
old app/auth/audience env values; service secrets remain in service/.env.
HTTPS modes reuse local-https.mjs, while HTTP starts only service and web.
Both launchers use `developmentTrustedOrigins()` for an explicit app origin plus
local HTTPS/HTTP origins, allowing local HTTPS browser viewing during ngrok runs
without changing the public OAuth issuer/audience. Environment changes require a
launcher restart. See [origin rejection investigation](../debug/browser-repl-viewer-status.md).
Ngrok validates/reuses an existing matching tunnel via its localhost inspector,
or starts a managed tunnel. In the HTTPS and ngrok profiles, when
`BUD_DEV_PROXY_BASE_DOMAIN` is set the launcher also starts the Cloudflare
preview tunnel (`previewTunnelPlan`): `cloudflared tunnel --config <file> run`
with `BUD_DEV_CLOUDFLARED_CONFIG` or `~/.cloudflared/bud-local-preview.yml`,
stopped on exit. A cloudflared tunnel already running is reused and left
running; a missing config file is a warning. Independent ngrok/cloudflared processes are preserved.
Occupied application ports fail before spawning; child process groups shut down
on launcher exit. Pure tests cover preset isolation, URL validation and preview
settings. Cloudflare previews remain independently configurable through the existing
BUD_DEV_PROXY_* overrides. Node's loadEnvFile is used (supported by the repo runtime).

### `local-https.mjs`

Repo-root local HTTPS bootstrap used by `pnpm dev:https*` scripts.

Responsibilities:

- resolve the mkcert root with `mkcert -CAROOT`
- inject `NODE_EXTRA_CA_CERTS` before starting Node child processes
- generate repo-local Caddy certs from the explicit setup command
- check that the local `.test` proxy endpoint DNS name resolves before
  starting or validating the HTTPS profile
- accept explicit shell overrides `BUD_DEV_HTTPS_ORIGIN`,
  `BUD_DEV_PROXY_BASE_DOMAIN` and `BUD_DEV_PROXY_PUBLIC_PORT` (empty means 443)
  for public tunnels while keeping local mkcert/.test DNS setup independent
- own the service, web, and Caddy child-process lifecycle for the HTTPS profile
- optionally add `NODE_OPTIONS=--trace-warnings` to only the service child
  process via `--trace-service-warnings`
- check protected-resource metadata, OIDC metadata, and JWKS through
  `https://localhost:3443`
- run local iOS OAuth provisioning under the same HTTPS profile env

## Subfolders

### `caddy/` -> [caddy/caddy.spec.md](./caddy/caddy.spec.md)

Optional Caddy reverse-proxy configuration for local HTTPS parity testing.

### `cloudflared/` -> [cloudflared/cloudflared.spec.md](./cloudflared/cloudflared.spec.md)

Named-tunnel template for public local previews on bud.systems; setup is opt-in.

## Dependencies

- Caddy for optional local HTTPS reverse proxying.
- Local DNS for `*.bud-show.test`, usually via dnsmasq on macOS listening on
  port 53 for the `/etc/resolver/test` scoped resolver path.
- mkcert-generated certificates stored in the repo-root `.certs/` directory,
  which must remain gitignored.
- Node.js for the dependency-free `local-https.mjs` bootstrap.
- `pnpm` for spawning package-local service and web scripts.

---

*Parent spec: [../bud.spec.md](../bud.spec.md)*
