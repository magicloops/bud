# Bud

Bud is an agentic runtime with a built-in connectivity plane, allowing you to turn any machine into an accessible agent.

The repo has three runnable packages:

- [bud/](./bud): Rust daemon that runs on the target machine
- [service/](./service): Fastify backend with Better Auth, REST/SSE, and Bud WebSocket gateway
- [web/](./web): React + Vite UI

Start with [AGENTS.md](./AGENTS.md) for repo rules and [bud.spec.md](./bud.spec.md) for architecture.

## Development status

Bud is in active development, before its stable public launch. We currently
control the deployed service, clients, and daemon machines and can coordinate
updates across them. APIs, model selections, configuration, and stored formats
may change between releases; backward compatibility with older builds is not
guaranteed. Early users should expect to update components together and follow
any migration or restart instructions in the release notes.

We favor straightforward changes and coordinated upgrades while developing the
product. Compatibility support is added for concrete deployment needs. A hosted
environment named “production” does not imply a stable public compatibility
contract. Authentication, permissions, and data integrity remain requirements.

## Installing the Bud Daemon

Supported platforms: macOS 13+ (arm64/x64) and Linux glibc 2.35+ (x64/arm64).

```sh
curl -fsSL https://get.bud.dev | sh
```

The installer downloads a checksum-verified release to `~/.bud/bin/bud`,
runs the interactive device claim (open the printed link or QR in a
signed-in browser), then installs Bud as a background service — a launchd
user agent on macOS, a systemd user service on Linux — so it survives
terminal close, logout, and reboot. Afterwards:

```sh
bud status      # version + update check, service state, pid, identity, holders
bud upgrade     # self-update from the stable channel (sessions survive)
bud restart     # terminal sessions keep running and reattach
bud stop        # stops the daemon only — never terminal sessions
bud logs -f     # tail the daemon log (~/.bud/logs/daemon.log)
```

The installer also offers (with confirmation) to add `~/.bud/bin` to your
shell PATH; decline it or set `BUD_INSTALL_NO_MODIFY_PATH=1` and use the
printed `export PATH` line instead.

Service management:

- `bud service install` / `bud service uninstall` — add or remove the
  platform service (identity and terminal sessions are never touched)
- `bud claim` — run the device claim on its own (no-op when already claimed)
- `bud llm enable http://127.0.0.1:8888/v1` — verify and register a local
  OpenAI-compatible LLM endpoint; every served model appears in the web
  model picker (validated DeepSeek v4 as a curated model, anything else
  marked experimental). `bud llm probe` checks the default ports,
  `bud llm disable` removes it; the installer auto-offers only validated
  families
- `bud run` — foreground mode for debugging; `bud start` with no service
  installed runs a pidfile-managed background daemon instead
- `BUD_INSTALL_FOREGROUND=1 curl -fsSL https://get.bud.dev | sh` — skip the
  service handoff and run in the foreground like the v1 installer

Configuration lives in `~/.bud/bud.env` (server URL, base dir); the device
credential lives in `~/.bud/identity.json` (mode 0600). `bud doctor`
validates the whole setup, including the service files' holder-safety
directives.

## Prereqs

- Node `20.19+` or `22.12+` for the Vite 7 web toolchain
- `pnpm` 10, pinned by `packageManager` in each `package.json`; pnpm and
  corepack switch to the pinned version on their own
- Rust stable toolchain
- `protoc`, which the daemon build needs (`brew install protobuf` on macOS,
  `apt-get install protobuf-compiler` on Debian/Ubuntu), as in the release
  workflow
- PostgreSQL 17, the version production runs (`render.yaml`). Do not use 18
  or later locally: drizzle-kit 0.31's `db:push` misreads their named `NOT NULL`
  constraints and proposes dropping every one (see step 5)
- Optional for the local HTTPS profile: `mkcert`, `caddy`, and local wildcard
  DNS for `*.bud-show.test`

## Local Auth/Test Setup

1. Install dependencies:

```bash
cd service && pnpm install
cd ../web && pnpm install
```

2. Copy env templates:

```bash
cp service/.env.example service/.env
cp web/.env.example web/.env
cp bud/.env.example bud/.env
```

3. Fill the service auth vars in [service/.env.example](./service/.env.example):

- `APP_BASE_URL`
  For local Vite dev this is usually `http://localhost:5173`
- `BETTER_AUTH_URL`
  For local auth/iOS dev this is usually `http://localhost:5173` even though the Fastify process itself still listens on `http://localhost:3000`
- `API_AUDIENCE`
  Usually `http://localhost:5173/api` for the default local setup
- `BETTER_AUTH_SECRET`
- `BETTER_AUTH_TRUSTED_ORIGINS`
  Usually `http://localhost:5173,http://localhost:3000`
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`

4. Configure OAuth callbacks:

- GitHub callback: `http://localhost:5173/api/auth/callback/github`
- Google callback: `http://localhost:5173/api/auth/callback/google`

If you are testing from another machine or a phone, replace `localhost` with your LAN host everywhere: `APP_BASE_URL`, `BETTER_AUTH_URL`, `BETTER_AUTH_TRUSTED_ORIGINS`, the OAuth callback URLs, `VITE_API_PROXY_TARGET`, and `BUD_SERVER_URL`.

5. Create the database and build the schema from the checked-in migrations:

```bash
./setup_bud_db.sh   # creates the bud role and database; prints DATABASE_URL
cd service
pnpm db:migrate
```

Use `db:migrate` for a new database, not `db:push`: some triggers and
functions exist only in hand-written migrations, and `db:push` creates only
what `schema.ts` declares.

`db:push` is not clean even on a database that matches `schema.ts` (drizzle-kit
0.31.6, checked 2026-12-03). Read what it proposes before accepting:

- On PostgreSQL 17 it proposes dropping and re-adding 76 composite unique and
  foreign-key constraints (152 statements). Each is identical to the one in
  the database, so accepting would only recreate them, but a real difference
  would be hidden among them.
- On PostgreSQL 18 and later it also proposes dropping every `NOT NULL`
  constraint (about 800 statements on 19). Never accept that.

Tracked in [TODO.md](./TODO.md) ("Drizzle schema check").

6. Start the backend:

```bash
cd service
pnpm dev
```

7. Start the web app:

```bash
cd web
pnpm dev
```

8. Start the Bud daemon:

```bash
cd bud
set -a; source .env; set +a
cargo run -- --terminal-enabled
```

Bud should print a claim URL and QR code. Open the web app or scan the QR, sign in with GitHub or Google, approve the device, and wait for the daemon to reconnect.

## Prototype Deployment Contract

The current prototype deployment shape is:

- `web` and `service` deploy separately
- browser and hosted auth traffic stay same-origin
- one public origin fronts app routes, `/api/*`, `/.well-known/*`, and `/ws`
- `service` stays single-instance for now

For a deployed prototype environment, use one public origin such as `https://bud.example.com`:

- `APP_BASE_URL=https://bud.example.com`
- `BETTER_AUTH_URL=https://bud.example.com`
- `API_AUDIENCE=https://bud.example.com/api`
- browser `VITE_API_BASE_URL` should usually stay unset
- Bud daemon `BUD_SERVER_URL` should be `wss://bud.example.com/ws`

Routing contract for the public origin:

- `/api/*` -> `service`
- `/.well-known/*` -> `service`
- `/ws` -> `service`
- everything else -> `web`

Checked-in deployment artifacts for this prototype shape:

- [render.yaml](./render.yaml): Render Blueprint for `web`, `service`, and PostgreSQL
- [deploy/cloudflare/bud-front-door-worker.js](./deploy/cloudflare/bud-front-door-worker.js): Cloudflare Worker source for app/API path routing and `*.bud.show` web-view proxy routing
- [plan/deploy/cloudflare-front-door-runbook.md](./plan/deploy/cloudflare-front-door-runbook.md): Cloudflare path-routing and deploy-order runbook for the single public origin

Database note:

- local development uses `pnpm db:push`
- deployed/prototype environments should use checked-in migrations, not `db:push`

## Local development launchers

Run from the repo root (stop the current launcher with Ctrl+C before switching):

| Command | Browser / OAuth origin | Starts |
| --- | --- | --- |
| `pnpm dev` | `http://localhost:5173` | Service + Vite; direct API traffic to :3000 |
| `pnpm dev:https` | `https://localhost:3443` | Service + Vite + Caddy |
| `pnpm dev:ngrok` | Your configured ngrok HTTPS URL | HTTPS stack + new or reused ngrok tunnel |

These commands override origin/auth/audience settings without rewriting
`service/.env` secrets. HTTPS still needs the one-time setup below. Existing
package-local `pnpm dev` commands remain available. The Bud daemon is separate.
OAuth providers must allow `/api/auth/callback/google` and
`/api/auth/callback/github` under the selected origin; launchers do not change
provider registrations or mobile OAuth provisioning.

Optional machine settings go in gitignored `dev/.env.local` (shell values win):

```dotenv
BUD_DEV_NGROK_URL=https://your-domain.ngrok.app
# Optional independent Cloudflare preview domain; requires its running tunnel:
BUD_DEV_PROXY_BASE_DOMAIN=bud.systems
BUD_DEV_PROXY_PUBLIC_PORT=
```

Without preview overrides, HTTPS uses `*.bud-show.test:3443`. Ngrok requires
its CLI to be installed/authenticated when starting a new tunnel. A matching
existing tunnel on its default localhost:4040 inspector is reused and left
running when the launcher exits. Independently running Cloudflare tunnels are
also left alone. App ports already in use cause a clear error, not port drift.
To inspect a preset without starting anything: `pnpm dev:https --print-env`
(or `pnpm dev --print-env`, `pnpm dev:ngrok --print-env`).

## Local Run Order

- Terminal 1: `cd service && pnpm dev`
- Terminal 2: `cd web && pnpm dev`
- Terminal 3: `cd bud && set -a; source .env; set +a && cargo run -- --terminal-enabled`

## Optional Local HTTPS

The default local setup does not require Caddy or mkcert. Use this optional
profile when you need production-like browser behavior for proxied web views,
especially secure iframe cookies, split app/proxy sites, and WSS upgrades.

The checked-in HTTPS profile uses literal `localhost` for the app/auth/API
origin because Google OAuth accepts localhost but rejects arbitrary
`.localhost` hostnames as authorized origins. Proxied sites use a separate
reserved `.test` site with explicit local DNS so Safari and iOS WKWebView do
not depend on browser-specific wildcard `.localhost` behavior.

- App/auth/API/SSE/Bud WebSocket origin: `https://localhost:3443`
- Proxy endpoint hosts: `https://<slug>.bud-show.test:3443`

Install the local HTTPS tools once:

```bash
brew install mkcert caddy dnsmasq
```

Configure local wildcard DNS for proxy endpoints:

```bash
mkdir -p "$(brew --prefix)/etc/dnsmasq.d"
printf 'port=53\nlisten-address=127.0.0.1\naddress=/bud-show.test/127.0.0.1\n' > "$(brew --prefix)/etc/dnsmasq.d/bud-show.test.conf"
grep -q 'dnsmasq.d' "$(brew --prefix)/etc/dnsmasq.conf" 2>/dev/null || printf 'conf-dir=$(brew --prefix)/etc/dnsmasq.d/,*.conf\n' >> "$(brew --prefix)/etc/dnsmasq.conf"
sudo mkdir -p /etc/resolver
printf 'nameserver 127.0.0.1\n' | sudo tee /etc/resolver/test
sudo brew services restart dnsmasq
```

macOS note: `/etc/resolver/test` expects the scoped DNS server on port 53 for
this setup. Do not point it at dnsmasq running on a non-53 localhost port. If
`127.0.0.1:53` is unavailable, bind dnsmasq to a loopback alias on port 53 and
put that alias in `/etc/resolver/test`.

Verify DNS before continuing:

```bash
dscacheutil -q host -a name smoke.bud-show.test
```

Then run the repo-root setup command:

```bash
pnpm dev:https:setup
```

That command runs mkcert setup, generates the Caddy cert files in `.certs/`,
and checks that `smoke.bud-show.test` resolves to `127.0.0.1`. `mkcert
-install` may prompt for your macOS password because it adds a local CA to the
system trust store. Run setup in an interactive terminal if your editor or
agent shell cannot show the sudo prompt.

Use the HTTPS env examples as opt-in replacements or copy their values into
your existing local env files:

```bash
cp service/.env.https.example service/.env
cp web/.env.https.example web/.env
cp bud/.env.https.example bud/.env
```

Fill provider secrets in `service/.env`, then start the HTTPS profile from the
repo root:

```bash
pnpm dev:https
```

`pnpm dev:https` owns the service dev server, the web dev server, and Caddy. It
also injects `NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"` before
starting Node child processes so service-side OAuth/JWKS verification trusts
the local mkcert CA.

In another terminal, start the Bud daemon with the HTTPS env:

```bash
cd bud && set -a; source .env; set +a && cargo run -- --terminal-enabled
```

Check an already-running HTTPS profile with:

```bash
pnpm dev:https:check
```

Provision the local iOS OAuth client for the HTTPS profile with:

```bash
pnpm dev:https:provision-ios
```

Open `https://localhost:3443`. To switch back to HTTP, stop
`pnpm dev:https` and run `pnpm dev` at the repo root; no env-file edits are needed.
If Caddy returns a 502 for `/`, confirm the Vite web dev server is running at
`http://localhost:5173`; the HTTPS front door proxies app routes to that
server.

## Package Docs

- [service/README.md](./service/README.md): backend setup, auth env, DB push, local testing
- [web/README.md](./web/README.md): frontend env and dev server setup
- [bud/README.md](./bud/README.md): daemon env, claim flow, and local launch

## Docs

- [docs/proto.md](./docs/proto.md): protocol shapes and versions
- [design/](./design): design docs
- [plan/](./plan): phased implementation plans
- [debug/](./debug): debugging notes

> Licensing note: Bud is public for early release-flow testing. It is not yet open source. Component-level licenses will be added before the first stable public release.
