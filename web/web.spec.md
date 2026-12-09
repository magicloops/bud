# web

React frontend for the Bud application.

## Purpose

Provides a web-based chat interface for interacting with Buds. Features include:
- Better Auth-based browser sign-in
- Settings page for username management, linked providers, and sign-out
- Personal data page (`/data`) for owner-scoped contact search/history and import status
- Multi-bud navigation with sidebar
- Thread-based conversations
- Real-time terminal streaming (xterm.js)
- Agent message rendering with tool call visualization
- Dark/light theme support
- Neobrutalist UI design

## Technology Stack

| Technology | Version | Purpose |
|------------|---------|---------|
| React | 19.x | UI framework |
| TypeScript | 5.9 | Type safety |
| Vite | 7.x | Build tool & dev server |
| TanStack Router | 1.x | File-based routing |
| Tailwind CSS | 4.x | Utility styling |
| xterm.js | 5.x | Terminal emulation |

## Project Structure

```
web/
├── src/               → Application source
│   ├── main.tsx       → Entry point
│   ├── index.css      → Global styles & theme
│   ├── components/    → React components
│   ├── contexts/      → React context providers
│   ├── lib/           → Utility functions
│   ├── routes/        → TanStack Router routes
│   └── assets/        → Bundled static assets
├── public/            → Static assets (unprocessed)
├── index.html         → HTML entry point
├── vite.config.ts     → Vite configuration
├── tsconfig.json      → TypeScript configuration
├── package.json       → Dependencies & scripts
└── components.json    → shadcn/ui configuration
```

## Scripts

| Script | Command | Purpose |
|--------|---------|---------|
| `dev` | `vite` | Start development server |
| `build` | `tsc -b && vite build` | Type check & production build |
| `lint` | `eslint .` | Run ESLint |
| `test` | `node --experimental-strip-types --test 'src/**/*.test.ts'` | Run the current pure-helper web test suite without extra browser test dependencies |
| `test:dev-proxy` | `tsx --test vite.config.test.ts` | Exercise the real Vite WebSocket proxy against a loopback service |
| `test:render` | `tsx --tsconfig tsconfig.app.json --test 'src/**/*.test.tsx'` | Server-rendered content and mounted React hook/component checks using the app JSX configuration |
| `test:watch` | `node --watch --experimental-strip-types --test 'src/**/*.test.ts'` | Re-run the current pure-helper suite while editing |
| `preview` | `vite preview` | Preview production build |

The package manifest pins the Node runtime expected by the Vite 7 toolchain: Node `20.19+` or `22.12+`.

## Configuration Files

### `.env.example`

Checked-in template for local frontend setup.

Recommended local development:
- set `VITE_API_BASE_URL=http://localhost:3000`
- optionally keep `VITE_API_PROXY_TARGET=http://localhost:3000` if you still want proxied `/.well-known/*` / `/api/*` routes available through the Vite origin for targeted auth-topology checks
- prefer direct backend-origin API/SSE traffic locally because each open thread view holds both agent and terminal SSE streams, and proxy-mode same-browser multi-tab testing can starve short-lived fetches. Direct HTTP/1.1 still allows only six connections per host, so two tabs with terminals can exhaust it; `pnpm dev:https` serves the API over HTTP/2 to avoid that
- local iOS auth still treats `http://localhost:5173` as the public auth origin; use the proxy path only when you explicitly need browser/mobile-visible `5173` routing parity for auth and discovery flows
- the prototype deployment recommendation is to keep `VITE_API_BASE_URL` unset there as well and rely on one public origin that routes `/api/*`, `/.well-known/*`, and `/ws` to the service

### `.env.https.example`

Values for `pnpm dev:https`, for running Vite on its own: the app at
`https://localhost:3443` with the local mkcert certificate
(`BUD_DEV_TLS_CERT_FILE`, `BUD_DEV_TLS_KEY_FILE`), `VITE_API_BASE_URL` and
`VITE_API_PROXY_TARGET` at `https://localhost:3000`, where the service speaks
HTTP/2, so a tab's API calls and event streams share one connection. The
repo-root launcher sets these itself. The Caddy front door behind
`pnpm dev:ngrok` keeps Vite on `http://localhost:5173` with
`VITE_API_BASE_URL` unset.

### `vite.config.ts`

Vite build configuration with:
- React plugin (`@vitejs/plugin-react`)
- TanStack Router plugin (`@tanstack/router-plugin`)
- Tailwind CSS plugin (`@tailwindcss/vite`)
- Path aliases (`@/` → `src/`)
- TLS for the dev server when `BUD_DEV_TLS_CERT_FILE` and `BUD_DEV_TLS_KEY_FILE`
  are set (`pnpm dev:https`). Vite stays on HTTP/1.1 because it proxies; the
  browser's API traffic goes straight to the service's HTTP/2 port
- Development proxy for `/v1/events/*` mobile ingestion and `/v1/diagnostics(/*)` device diagnostics alongside existing API/discovery proxies
- HTTP and WebSocket forwarding for `/ws`, including the daemon's
  `/ws/browser-media` connection through the public HTTP development origin.
  Service authentication and one-use media ticket validation remain authoritative.

### `vite.config.test.ts`

Starts the real Vite configuration with a loopback WebSocket upstream and verifies
that `/ws/browser-media` upgrades reach the service. This catches the missing
proxy that left viewers reconnecting while agent browser tools still worked.
See the [investigation](../debug/browser-view-reconnecting-http-dev.md).

### `tsconfig.json`

TypeScript configuration with:
- Strict mode enabled
- Path aliases for `@/` imports
- Composite project references

`tsconfig.app.json` excludes both `.test.ts` and `.test.tsx` Node tests from
the browser-only build. JSX render tests use the separate `test:render` script.

### `components.json`

shadcn/ui CLI configuration:
- Component style preferences
- Tailwind CSS integration
- Import alias configuration

## Subfolders

### `src/` → [src/src.spec.md](./src/src.spec.md)

React application source code.

### `public/` → [public/public.spec.md](./public/public.spec.md)

Static assets served without processing.

## Environment Variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `VITE_API_BASE_URL` | API server URL for cross-origin | unset (`same origin` when omitted) |
| `VITE_API_PROXY_TARGET` | Dev proxy target for API, discovery, ingestion, terminal and `/ws` routes | `http://localhost:3000` |
| `VITE_MOBILE_CLAIM_CALLBACK_ALLOWED_PREFIXES` | Comma-separated allowlist of hosted mobile-claim callback prefixes | `chat.bud.app://claim/` |
| `VITE_ROUTER_DEVTOOLS` | Enable TanStack Router devtools | `false` |

Current deployment guidance still favors leaving `VITE_API_BASE_URL` unset in browser-facing deployed environments so auth and API traffic remain same-origin. The direct backend-origin recommendation applies to local browser development only.

## Key Features

### Real-time Terminal

- xterm.js terminal emulator
- A thread can hold several terminals; the pane's tab strip switches, opens and closes them
- SSE streaming from `/api/threads/:id/terminals/:sessionId/stream` (one connection, for the selected terminal)
- Explicit browser keyboard/paste translation, then batching to `/api/threads/:id/terminals/:sessionId/input`
- Automatic reconnection with exponential backoff
- History backfill on connect

### Chat Interface

- Message timeline with role-based rendering
- Streaming parity (plan/web-mobile-streaming-parity.md): commentary interleaves collapsed activity sections; only completed explicit final answers consolidate preceding work into Worked for. Manual inspection suspends automatic bottom-follow.
- Stable `client_id`-first message identity across optimistic sends, `/agent/state` bootstrap, agent SSE, and canonical transcript rows
- Tool call visualization (terminal.run, etc.)
- Streamdown-backed Markdown for streaming and persisted messages, with code, Mermaid, and math rendering
- Agent streaming via SSE

### Browser Auth

- `/login` route for GitHub and Google OAuth
- `/auth/mobile` hosted OAuth login route for native/mobile authorization requests
- `/auth/mobile/consent` hosted consent route for forced/non-trusted OAuth flows
- `/settings` route for profile management and provider linking
- `/machines` route for the account's machines: which Buds use each, adding one (a one-time install command), adding one to a Bud, removing one from the account
- Buds are created from the rail's "+" and managed in the Bud settings modal (name, accent, default model, machines, delete)
- Root app shell resolves `/api/me` before rendering authenticated state
- Shared credential-aware `fetch` helper for cookie auth
- Shared auth-aware `EventSource` creation for SSE streams
- Better Auth OAuth Provider client plugin preserves signed `oauth_query` state when hosted auth pages start social sign-in
- Session-expiry redirects now stop background reconnect/poll loops once auth has expired
- Hosted Bud claim pages can optionally hand control back into the native app when allowlisted mobile callback params are present
- The web package now includes an initial Node-runner test harness for pure browser helpers such as auth redirect normalization and transcript reconciliation utilities; DOM-capable hook/component coverage is still future work

### Theming

- OKLCH color system
- Per-bud accent colors
- Dark/light mode toggle
- CSS custom properties for runtime theming

### UI Design

Quasi-neobrutalist patterns (2026-08 density pass): the loop carries the
weight, the chrome stays quiet.
- Solid black borders and small hard shadows (`border-2`,
  `shadow-[2px_2px_0…]`) reserved for interactive chrome: the composer
  inputs/send button, rail/nav buttons, thread cards
- The transcript is a flat full-width layout on one surface (the
  composer's `--background`) — no bubbles, borders, rounding, shadows, or
  per-row backgrounds. User rows are plain base text; the agent side —
  assistant responses in mono, agent-work groups — carries a 3px left
  rail in the per-bud accent (`--bud-accent-vibrant`), so the eye lands
  on the message text, not the chrome
- High contrast colors, monospace labels, and both light/dark themes
  unchanged (softened borders use the theme token, never black-opacity)

## Dependencies

### Runtime

| Package | Purpose |
|---------|---------|
| `react`, `react-dom` | React 19 |
| `@tanstack/react-router` | Routing |
| `better-auth` | Browser auth client |
| `@better-auth/oauth-provider` | Hosted OAuth Provider client plugin |
| `xterm`, `xterm-addon-fit` | Terminal |
| `uuid` | UUIDv7 `client_id` generation for browser-created message identities |
| `streamdown`, `@streamdown/code`, `@streamdown/mermaid`, `@streamdown/math` | Streaming-safe Markdown with code, diagram, and math rendering |
| `katex` | KaTeX CSS for math output |
| `react-syntax-highlighter` | File-viewer source preview highlighting |
| `@microlink/react-json-view` | JSON display |
| `lucide-react` | Icons |
| `tailwindcss` | Styling |
| `class-variance-authority` | Variants |
| `clsx`, `tailwind-merge` | Class utilities |
| `@radix-ui/react-slot` | Polymorphic components |

### Development

| Package | Purpose |
|---------|---------|
| `vite` | Build tool |
| `typescript` | Type checking |
| `eslint` | Linting |
| `@vitejs/plugin-react` | React Fast Refresh |
| `@tanstack/router-plugin` | Route generation |
| `@tailwindcss/vite` | Tailwind integration |
| `tsx` | TypeScript loader for focused Node test commands |
| `react-test-renderer`, `@types/react-test-renderer` | Dev-only mounted React identity/hook regressions; no browser geometry or production dependency |

---

*Referenced by: [../bud.spec.md](../bud.spec.md)*
