# Bud - Project Specification

> A device-agent platform enabling AI-assisted terminal access and command execution across remote machines.

## Overview

Bud is a three-tier system that connects AI agents to physical devices through persistent terminal sessions. Users talk to a **Bud**, an agent, through a chat-based web interface. An LLM (via the configured OpenAI, Anthropic, direct local ds4, or machine-local ds4 provider path) answers, and can run commands in real time on the **machines** that Bud has been granted: devices running the bud daemon.

A Bud and a machine are separate things. A machine is a claimed daemon install and belongs to the user's account. A Bud is the agent a thread talks to; it reaches machines through grants, has one default machine for tools that name none, and can exist with no machine at all.

### Core Value Proposition

- **Persistent Terminal Sessions**: Unlike ephemeral shell commands, Bud maintains stateful terminal sessions where environment variables, working directories, and running processes persist across interactions.
- **Thread-Scoped Sessions**: Each conversation thread owns its terminals, enabling parallel workstreams without state collision. A thread has one default terminal (opened on first use) and can open more, each named by a handle (`t1`, `t2`, …).
- **Context-Aware Agent**: The LLM receives typed terminal facts (command lifecycle with real exit codes, shell/TUI/REPL mode, integration state) from the daemon's `stem` runtime and adapts its behavior accordingly.

---

## Architecture

```
┌─────────────────┐         ┌─────────────────────────────────────┐         ┌─────────────────┐
│                 │ WS/gRPC │                                     │  HTTP   │                 │
│   Bud Daemon    │◀───────▶│            Service                  │◀───────▶│     Web UI      │
│   (Rust CLI)    │         │         (Node.js/Fastify)           │   SSE   │   (React/Vite)  │
│                 │         │                                     │         │                 │
└────────┬────────┘         └──────────────────┬──────────────────┘         └─────────────────┘
         │                                     │
         │ stem terminal runtime               │ SQL
         ▼                                     ▼
┌─────────────────┐                  ┌─────────────────┐         ┌─────────────────┐
│  PTY holders    │                  │                 │         │                 │
│ (bud term-hold  │                  │   PostgreSQL    │         │ Provider APIs   │
│  + local shell) │                  │   (Drizzle)     │         │ HTTP APIs       │
│                 │                  │                 │         │                 │
└─────────────────┘                  └─────────────────┘         └─────────────────┘
```

### Communication Protocols

| Path | Protocol | Purpose |
|------|----------|---------|
| Daemon ↔ Service | WebSocket binary `BudEnvelope` baseline, optional HTTP/2 gRPC control/data, future QUIC data | Device reauth, heartbeat, terminal control, command execution, file/proxy stream foundations |
| Daemon → Service | HTTP REST | Device-claim bootstrap (`/api/device-auth/start`, `/api/device-auth/poll`) |
| Service ↔ Web UI | HTTP REST | CRUD operations for buds, threads, messages, sessions |
| Service → Web UI | SSE | Real-time streaming of agent events, terminal output |
| Service → LLM Provider | HTTP or authenticated Bud data-plane stream | LLM inference via OpenAI Responses API, Anthropic Messages API, direct local ds4 Responses, or Bud-local ds4 Responses |

---

## Domain Model

### Primary Entities

```
User ─1:N─ Bud ─1:N─ Thread ─1:N─ Terminal ─N:1─ Machine
            └──────── grant (N:M) ───────────────┘

Thread ─1:N─ Message
Terminal ─1:N─ Output chunks
```

| Entity | Description |
|--------|-------------|
| **Machine** | A registered device running the bud daemon. Has a stable `installation_id`, a long-lived `device_secret`, capabilities and status (online/offline). Belongs to a user's account; deleting one deletes no conversation. |
| **Bud** | The agent a thread talks to: a name, an accent color for UI theming, and the machines it has been granted. Owns no machine and can have none. |
| **Grant** | Permission for a Bud's threads to use a machine (`bud_machine`). One grant per Bud is the default, used when a tool call names no machine. Owning a machine is not enough: a thread reaches it only through its Bud's grant. |
| **Thread** | A conversation with a Bud, belonging to a single authenticated user. Contains messages and owns its terminals. |
| **Message** | A chat message or visible reasoning artifact with role (user/assistant/tool/system/reasoning), content, an owning user id, canonical persisted `message_id`, and stable public/UI `client_id`. Tool/system/reasoning messages inherit thread ownership; reasoning rows are display-only and excluded from model-visible replay, previews, attention, and push notifications. |
| **Agent Context Checkpoint** | Durable model-context compaction checkpoint for a thread. Stores summary replacement history plus message/provider-ledger boundaries while leaving the visible transcript intact. |
| **Terminal Session** | A thread-scoped `stem` holder session (detached PTY process) on one machine, providing persistent terminal access with typed mode/integration facts, command lifecycle records, and cached cwd (OSC 7 first) for file-link resolution. A thread can hold several. |
| **Terminal Output** | Chunked binary output from terminal sessions, stored with byte offsets for efficient streaming/backfill. |

`bud_id` always names the agent and `machine_id` always names a device, in the
database and in REST and SSE. The daemon wire uses `machine_id` too; daemons
released before the rename send `bud_id`, which the service still accepts
(see `docs/proto.md`).

### Session States

Terminal sessions progress through these states:

```
pending → creating → ready ↔ active → idle → closed
                       ↑                  │
                       └──────────────────┘
```

A terminal whose holder process is gone is `lost` (open, same handle, no
shell). It leaves that state only by an explicit restart or a close; see
AGENTS.md §4.2 and `plan/bud-agent-architecture/phase-1b-lost-terminals.md`.

| State | Description |
|-------|-------------|
| `pending` | Session requested, waiting for daemon |
| `creating` | Daemon is spawning/attaching the stem holder session |
| `ready` | Session exists, no recent activity |
| `active` | Currently receiving input/output |
| `idle` | No activity for configured timeout |
| `closed` | Session terminated |

---

## Project Structure

```
bud/
├── .github/                # GitHub Actions workflows, including daemon release artifact builds
├── package.json            # Repo-root developer script shim, including local HTTPS bootstrap and release/installer test commands
├── render.yaml             # Render Blueprint for the prototype staging web/service/Postgres deployment
├── PR_SUMMARY.md           # Current PR summary for reasoning messages and production iOS OAuth provisioning work
├── RELEASE_FLOW_TESTING_NEXT_STEPS.md # Canary release and get.bud.dev validation runbook
├── DAEMON_INSTALLER_FOLLOW_UP_HANDOFF.md # Remaining daemon installer and rollout handoff
├── deploy/                 # Checked-in deployment artifacts and release-hosting handoff docs
├── scripts/                # Repo-level automation such as Bud daemon release packaging and manifest generation
├── git_loc_breakdown.py    # Repo-wide LOC analyzer that buckets code, config, markdown, and other tracked text while honoring Git ignore rules
├── test_git_loc_breakdown.py # Regression tests for the LOC analyzer's category and summary accounting
│
├── bud/                    # Rust device daemon
│   ├── src/
│   │   ├── main.rs         # Thin entrypoint
│   │   ├── lib.rs          # Crate wiring
│   │   ├── app.rs          # Runtime orchestration
│   │   ├── run.rs          # Legacy queued run path
│   │   ├── proto_wire.rs   # BudEnvelope protobuf compatibility codec
│   │   ├── grpc_control.rs # tonic/prost BudControl.Connect client adapter
│   │   ├── transport.rs    # Transport-neutral sender wrapper for WebSocket or gRPC control
│   │   ├── terminal/
│   │   │   ├── mod.rs      # Shared terminal runtime types
│   │   │   ├── manager.rs  # stem-backed session manager (spawn/attach holders)
│   │   │   ├── session_task.rs # Per-session stem event pump → wire frames
│   │   │   ├── repl_registry.rs
│   │   │   └── shims.rs    # OSC 133 shell-integration shims
│   │   └── ...             # Config, protocol, identity, claim, doctor, utilities
│   ├── stem/               # Native PTY session manager crate (holders, VT emulator, registry)
│   └── Cargo.toml
│
├── proto/                  # Shared daemon-service protobuf schema and fixtures
│   ├── bud/v1/bud.proto    # BudEnvelope v1 and transport-neutral payload schema
│   └── fixtures/           # Cross-language protobuf conformance fixtures
│
├── service/                # Node.js backend service
│   ├── src/
│   │   ├── auth/           # Better Auth bridge + session helpers
│   │   ├── agent/          # LLM integration split across conversation/model/tool/transcript ownership helpers
│   │   ├── db/             # Database layer (Drizzle ORM)
│   │   ├── routes/         # HTTP API endpoints, with split thread submodules under routes/threads/
│   │   ├── runtime/        # Terminal-session and agent runtime state management, including runtime/terminal/ helpers
│   │   ├── terminal/       # Terminal utilities (readiness detection)
│   │   ├── proto/          # Network-upgrade envelope helpers and compatibility wire codec
│   │   ├── transport/      # Daemon transport router boundary and current WebSocket adapter
│   │   └── ws/             # WebSocket gateway shell plus extracted Bud connection/tracker/protocol helpers
│   ├── drizzle/            # Checked-in staging migration history
│   └── scripts/            # Utility scripts
│
├── web/                    # React frontend
│   ├── src/
│   │   ├── components/     # UI components (workbench, message renderers)
│   │   ├── contexts/       # React contexts (layout, bud status)
│   │   ├── lib/            # Utilities (API client, theming)
│   │   └── routes/         # TanStack Router file-based routes
│   └── public/             # Static assets
│
├── design/                 # Design documents
├── docs/                   # Documentation
├── plan/                   # Planning documents
├── spikes/                 # Isolated validation spikes for transport/tooling decisions
├── dev/                    # Optional local developer tooling, including Caddy HTTPS parity config
├── review/                 # Review and audit notes
├── debug/                  # Debug logs and notes
└── research/               # Current-state research notes before plan/design promotion
```

---

## Technology Stack

### Bud Daemon (`/bud`)

| Technology | Purpose |
|------------|---------|
| **Rust** | Systems language for reliable, performant daemon |
| **Tokio** | Async runtime for concurrent I/O |
| **tokio-tungstenite** | WebSocket client |
| **tonic / prost** | Opt-in HTTP/2 gRPC control client and generated protobuf types |
| **clap** | CLI argument parsing |
| **nix** | PTY handling for terminal sessions |
| **rustls** | TLS for secure WebSocket connections |

### Service (`/service`)

| Technology | Purpose |
|------------|---------|
| **Node.js 20+** | JavaScript runtime |
| **Fastify** | HTTP server framework |
| **@fastify/websocket** | WebSocket support |
| **@grpc/grpc-js** | Opt-in native gRPC daemon control gateway |
| **@grpc/proto-loader** | Isolated protobuf loader for the daemon gateway |
| **fastify-sse-v2** | Server-Sent Events |
| **Better Auth** | Browser authentication + OAuth |
| **Drizzle ORM** | Type-safe database access |
| **PostgreSQL** | Primary database |
| **OpenAI SDK** | OpenAI LLM integration |
| **Anthropic SDK** | Anthropic LLM integration |
| **Zod** | Runtime validation |
| **Pino** | Structured logging |

### Web UI (`/web`)

| Technology | Purpose |
|------------|---------|
| **React 19** | UI framework |
| **TanStack Router** | File-based routing with loaders |
| **Better Auth Client** | Browser OAuth/session helpers |
| **Tailwind CSS 4** | Utility-first styling |
| **Vite** | Build tool and dev server |
| **xterm.js** | Terminal emulator |
| **Streamdown** | Streaming-safe Markdown rendering with code, Mermaid, and math plugins |
| **Lucide** | Icon library |

---

## Key Subsystems

### 1. Device Registration & Authentication

Machines authenticate through browser-mediated device claim or persisted device secrets:

1. **First connection**: Daemon starts `/api/device-auth/*`, waits for browser approval, and receives its `machine_id` plus `device_secret`
2. **Local automation**: Smoke/dev harnesses may use `BUD_ENROLLMENT_TOKEN` only when it matches the service `DEV_BUD_TOKEN_BYPASS`, and `DEV_BUD_TOKEN_BYPASS_OWNER` names the user who owns machines enrolled that way
3. **Subsequent connections**: Daemon responds to HMAC challenge using stored secret
4. **Session establishment**: Successful auth yields `session_id` for message correlation

The service also now exposes browser authentication foundations through Better Auth:
- OAuth providers: GitHub and Google
- Session/OAuth handlers mounted at `/api/auth/*`
- Root OAuth metadata exposed for discovery and resource-server setup
- Normalized current-user surface at `/api/me`
- Native account/session inventory at `/api/me/accounts` and `/api/me/sessions`
- Native provider-link, logout, and token-revoke routes at `/api/me/account-links/:provider/start`, `/api/me/logout`, and `/api/me/oauth/revoke`
- Provider/session state stored in PostgreSQL `auth` schema, with Bud-owned usernames in `public.user_profile`

The web app now consumes that foundation through:
- `/login` for direct browser sign-in
- `/auth/mobile` and `/auth/mobile/consent` for hosted native OAuth login/consent flows
- `/settings` for profile edits, linked-account management, and sign-out
- `/devices/claim/$flowId` for QR/link-based Bud approval
- an auth-aware app shell that resolves the current user before protected routes load
- credential-aware API and SSE helpers so cookie auth works consistently across loaders and live streams
- an OAuth Provider client plugin that preserves Better Auth's signed mobile resume state through hosted auth pages
- auth-expiry-aware reconnect guards so live thread views stop polling once browser auth is gone
- per-user route filtering so browser users only receive their own Buds, threads, sessions, and messages

Bud device onboarding is now browser-mediated:
1. The daemon starts a claim with `/api/device-auth/start`
2. The service returns a short claim URL and QR payload
3. The browser authenticates the human and approves the claim
4. When the claim was opened from iOS with allowlisted callback params, the hosted claim page can return control to the native app after success or terminal failure
5. The daemon polls `/api/device-auth/poll` for the issued `device_secret`
6. `/ws` challenge-response resumes as the steady-state auth path

### 2. Agent Loop (LLM Integration)

The agent service orchestrates tool-calling loops:

```
User Message
     │
     ▼
┌─────────────────┐
│  Build Context  │ ← Thread history + system prompt
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  Model Runner   │ ← Responses API with tools
└────────┬────────┘
         │
    ┌────┴────┐
    │         │
    ▼         ▼
  Tool     Final
  Call    Response
    │         │
    ▼         │
┌─────────────────┐     │
│ Execute on Bud  │     │
└────────┬────────┘     │
         │              │
         ▼              │
   Tool Result          │
         │              │
         └──────┬───────┘
                │
                ▼
         Loop or Done
```

**Available Tools**:
- `terminal_send` - Send input to the thread terminal: text (a shell command, or input for the foreground program) or one semantic key gesture (for example `key:"ctrl+c"`). At a shell prompt the result carries the real exit code, duration, and output; inside a program it carries the screen delta
- `terminal_observe` - Inspect the rendered terminal screen explicitly
- `terminal_wait` - Wait until the terminal needs attention, then return what changed
- `terminal_open` / `terminal_close` / `terminal_list` - Open another terminal in the thread (`cwd?`, `label?`), close one by handle, list the open ones. `terminal_send`, `terminal_observe` and `terminal_wait` take an optional `terminal` handle (`t2`); omitted means the thread's default terminal
- `bud web-view` runs in the default machine's terminal. The web-view skill covers port checks, existing servers and private presentation.
- `ask_user_questions` - Structured user prompts that let the agent pause and resume with explicit human input

The default machine determines the agent environment (`normal`, `machine_offline` or `no_machine`). An online secondary grant still enables all six terminal tools for independent work there. Local previews and browser commands require the default. A compatible CLI is a separate capability. A working model can continue chat, questions and skill loads without a machine. The clients keep a missing local model selected until reconnection or an explicit change.

[Phase 9](plan/skills-and-cli/phase-9-minimal-agent.md) keeps workflow details in loaded skills. The service refreshes the environment and eligible tools before provider steps including compaction retries. The context inspector and budget use the owner's reserving invocation when present and otherwise preview a human turn. Only configured human turns get the Google pair. [Local comparison and rollout gaps](debug/phase-9-validation.md) record the measured change.

Current service ownership split:
- `conversation-loader` builds canonical transcript context from persisted rows and latest completed context checkpoint boundaries
- `model-runner` owns provider resolution, reasoning normalization, draft assistant/reasoning streaming, and tool-call parsing
- `context-compactor` summarizes old transcript spans into durable checkpoint replacement history before oversized requests fail, or after one normalized provider context-window error
- `terminal/freshness` derives service-side terminal freshness hints from DB/runtime state without contacting the Bud before provider calls
- `terminal-tool-executor` owns `terminal.send` / `terminal.observe`
- `transcript-writer` owns durable assistant/tool/reasoning writes, terminal visibility metadata, plus runtime emission boundaries

### 3. Terminal Event Model

The daemon's `stem` runtime reports typed facts instead of readiness heuristics (the old `looks_like_*`/confidence vocabulary is retired; see `docs/proto.md` §6):

| `terminal_event` | Meaning |
|------------------|---------|
| `prompt_ready` | Shell back at prompt (OSC 133 `A`), safe to send commands |
| `command_started` / `command_finished` | Command lifecycle with real exit codes and output byte ranges |
| `mode_changed` | Session mode transitions: `shell` / `tui` / `repl` / `unknown`, plus integration state (`osc133` / `sentinel` / `none`) |
| `settled` | Damage-quiet threshold reached in non-prompt modes (honest "output has stopped changing") |
| `output_gap` | Ring truncation on resume — a gap is reported, never silently skipped |
| `child_exited` | Session root process exited |

### 4. Mode Detection (TUI/REPL)

Alt-screen tracking and REPL pattern matching (Python, Node, psql, and similar interactive programs) drive `mode_changed` events, so the agent knows whether it is typing into a shell, a full-screen TUI, or a REPL, and tool results carry `mode`/`integration` facts rather than prompt-guessing hints.

---

## Data Flow Examples

### User Sends Chat Message

```
1. Web UI POST /api/threads/:id/messages { content: "list files" }
2. Service creates message record, starts agent loop
3. Service calls the selected LLM provider with thread context
4. Model returns tool_call: terminal.run({ command: "ls -la" })
5. Service sends `terminal_send` (await: "command") to the daemon
6. Daemon dispatches the gesture to the stem session and returns `terminal_send_result` with `dispatched` plus the awaited `outcome` event (command_finished with exit code, or settled)
7. Service decides whether follow-up observation is needed, then calls the selected provider with result
8. Model returns final response
9. Service stores assistant message, emits SSE events
10. Web UI renders response in chat timeline
```

### Terminal Output Streaming

```
1. Daemon writes output chunk to WebSocket
2. Service term-gateway receives chunk
3. Service stores in terminal_session_output table
4. Service emits to TerminalEventBus
5. SSE endpoint streams to connected web clients
6. xterm.js renders in terminal component
```

---

## Configuration

### Service Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 3000 | HTTP server port |
| `DATABASE_URL` | - | PostgreSQL connection string |
| `OPENAI_API_KEY` | - | OpenAI API key |
| `ANTHROPIC_API_KEY` | - | Anthropic API key |
| `DEFAULT_MODEL` | gpt-5.5 | Product model for agent requests that omit `model` |
| `AGENT_REASONING_EFFORT` | low | Compatibility fallback reasoning effort for non-catalog model overrides |
| `AGENT_MAX_STEPS` | 1000 | Max tool calls per request |
| `AGENT_AUTO_COMPACTION_ENABLED` | true | Enable automatic model-context checkpointing for long threads |
| `AGENT_AUTO_COMPACTION_RATIO` | 0.95 | Estimated usable-input usage threshold for proactive compaction, clamped to `0.95` |
| `AGENT_DEBUG` | false | Enable agent debug logging |
| `TERMINAL_IDLE_TIMEOUT_MINUTES` | 30 | Mark session idle after |
| `TERMINAL_IDLE_CLEANUP_HOURS` | 0 | Close idle sessions after (`0` disables destructive cleanup) |

### Daemon CLI Arguments

| Argument | Env | Default | Description |
|----------|-----|---------|-------------|
| `--server` | `BUD_SERVER_URL` | `wss://localhost:8443/ws` | Service WebSocket URL or HTTP origin used for device-claim bootstrap |
| `--grpc-control-url` | `BUD_GRPC_CONTROL_URL` | - | Optional tonic gRPC control endpoint |
| `--token` | `BUD_ENROLLMENT_TOKEN` | - | Dev-only token-bypass credential; normal onboarding uses device claim |
| `--name` | `BUD_DEVICE_NAME` | `bud-dev` | Device display name |
| `--terminal-enabled` | `BUD_TERMINAL_ENABLED` | false | Enable terminal features |

---

## Database Schema

Core tables (schema-first locally via `db:push`, with checked-in migrations used for staging):

| Table | Purpose |
|-------|---------|
| `machine` | Registered devices |
| `bud` | Agents: name, accent, origin machine |
| `bud_machine` | Grants: which Buds may use which machines, and each Bud's default |
| `enrollment_token` | One-time registration tokens |
| `thread` | Conversation containers |
| `message` | Chat messages |
| `agent_context_checkpoint` | Durable automatic compaction summaries and transcript/provider-ledger replay boundaries |
| `terminal_session` | Thread-scoped terminal sessions |
| `terminal_session_output` | Terminal output chunks |
| `terminal_session_input_log` | Input audit log |

The service refactor's final cleanup removes the old standalone `run` / `run_step` / `run_log` / `run_summary` schema from the active service model. Historical references remain only in older plans, reviews, and migration history.

---

## Development

### Prerequisites

- Node.js 20.19+ or 22.12+
- Rust (stable) and `protoc` (`brew install protobuf`), which the daemon build needs
- PostgreSQL 17, as in production (drizzle-kit's `db:push` misreads 18 and later)
- pnpm 10 (for web/service), pinned by `packageManager` in each `package.json`

### Quick Start

```bash
# Database setup
./setup_bud_db.sh

# Service
cd service
pnpm install
pnpm db:push
pnpm dev

# Web UI (separate terminal)
cd web
pnpm install
pnpm dev

# Daemon (separate terminal)
cd bud
cargo run -- --terminal-enabled --token <enrollment-token>
```

---

## Subproject Specs

Detailed specifications for each subproject:

| Project | Spec File | Description | Status |
|---------|-----------|-------------|--------|
| `/bud` | [bud/bud.spec.md](./bud/bud.spec.md) | Rust device daemon | ✅ Complete |
| `/bud/stem` | [bud/stem/stem.spec.md](./bud/stem/stem.spec.md) | Native terminal session manager (tmux replacement, workspace member crate) | ✅ Cutover complete (daemon terminal runtime) |
| `/service` | [service/service.spec.md](./service/service.spec.md) | Node.js backend | ✅ Complete |
| `/web` | [web/web.spec.md](./web/web.spec.md) | React frontend | ✅ Complete |
| `/spikes` | [spikes/spikes.spec.md](./spikes/spikes.spec.md) | Isolated validation harnesses | ✅ Active |
| `/dev` | [dev/dev.spec.md](./dev/dev.spec.md) | Optional local developer tooling | ✅ Active |
| `/research` | [research/research.spec.md](./research/research.spec.md) | Current-state research notes | ✅ Active |

---

## Design Decisions

### Why Thread-Scoped Sessions?

Previous design had bud-global sessions, causing:
- State pollution between conversations
- Confusing UX when switching threads
- No parallel workstream support

Thread-scoped sessions provide isolation and predictability.

### Why `stem` (and no longer tmux)?

Terminals are provided by the in-repo `stem` crate ([bud/stem/stem.spec.md](./bud/stem/stem.spec.md)) — a native PTY session manager that replaced tmux in the Phase-2 cutover ([design/native-terminal-session-manager.md](./design/native-terminal-session-manager.md)):

- **Persistence** across network disconnects AND daemon restarts/upgrades via detached per-session holder processes (double-fork/setsid; survival validated on launchd and systemd — `spikes/holder-survival/`)
- **Exact command lifecycle**: OSC 133 shell integration (zsh/bash shims, fish native) with a sentinel fallback — real exit codes as events, no readiness scraping
- **Efficient TUI handling**: client-side VT emulation (`alacritty_terminal`) with damage-quiet settling instead of capture-hash polling
- **Single-binary install**: the holder is `bud term-hold` (re-exec); no external tmux dependency, preflight, or user-config leakage

tmux was retired because its shell-out integration required pervasive workarounds (subprocess-per-operation, pipe-pane log tailing, send-keys escaping, sleep-guarded races) while providing no command semantics; see the review and design docs for the full accounting.

### Why Provider APIs?

- Built-in tool calling
- Streaming support
- Provider/model-specific reasoning controls
- OpenAI Responses API, Anthropic Messages API, direct local ds4 Responses, and Bud-local ds4 Responses all map into Bud's canonical provider interface

---

## Future Considerations

<!-- SPEC:TODO -->
- Multi-tenant support (tenant_id columns exist but unused)
- File transfer capabilities
- Multiple terminal windows per thread
- Session sharing/collaboration
- Audit logging and compliance

---

## Spec Documentation System

This project uses a **hierarchical spec documentation system** where every folder with source files has a `folder-name.spec.md` file. These specs provide:

- High-level understanding of each module's purpose
- File descriptions and key exports
- Cross-references to child and parent specs
- Technical debt tracking via `SPEC:TODO` markers

**Spec Maintenance**: When modifying code, you MUST update the relevant spec files. See [AGENTS.md](./AGENTS.md) §1 for detailed guidance on when and how to update specs.

**Find all specs**:
```bash
find . -name "*.spec.md" -type f | head -30
```

**Find technical debt**:
```bash
grep -rn "SPEC:TODO" --include="*.spec.md" .
```

---

## Related Documentation

| Document | Purpose |
|----------|---------|
| [debug/render-browser-takeover-control-expiry.md](./debug/render-browser-takeover-control-expiry.md) | Production takeover expiry evidence, configuration audit and unconfirmed clock/latency hypotheses |
| [plan/daemon-dev-production-isolation.md](./plan/daemon-dev-production-isolation.md) | Sourceable Cargo environment, base-scoped lifecycle and installer isolation implemented; live installed production/development coexistence acceptance remains open |
| [AGENTS.md](./AGENTS.md) | Operating procedures for humans and AI agents (includes spec system instructions) |
| [plan/backend-mobile-performance/implementation-spec.md](./plan/backend-mobile-performance/implementation-spec.md) | Planned backend performance improvements: instrumentation, worker wakeups, atomic new chat, compact transcript/open recovery, one bounded user list feed, and small API follow-ups |
| [plan/backend-mobile-performance/backend-mobile-performance.spec.md](./plan/backend-mobile-performance/backend-mobile-performance.spec.md) | Phase index, progress and validation for the reviewed mobile backend performance scope; implementation not started |
| [plan/browser-streaming/browser-streaming.spec.md](./plan/browser-streaming/browser-streaming.spec.md) | Folder spec for the Proposal A CDP screencast/WSS experiment: capture feasibility, bounded private media integration, physical-device measurement and go/no-go; no production transport selected |
| [plan/browser-streaming/README.md](./plan/browser-streaming/README.md) | Bounded streaming experiment plan linked to browser Phase 5, preserving outbound connectivity, existing input authority and passive observation |
| [design/personal-data-ingestion-and-agent-triggers.md](./design/personal-data-ingestion-and-agent-triggers.md) | Proposed cross-repo integration of mobile location, HealthKit and contacts ingestion, scoped agent/app queries, and durable automation execution; includes source findings, deployment choices and a decision register |
| [plan/personal-data-ingestion-and-agent-triggers.md](./plan/personal-data-ingestion-and-agent-triggers.md) | Completed design-review plan and validation scope for personal data ingestion and agent triggers; runtime implementation remains proposed |
| [plan/personal-data-ingestion-and-agent-triggers/implementation-spec.md](./plan/personal-data-ingestion-and-agent-triggers/implementation-spec.md) | Phased implementation scope and acceptance gates for integrated ingestion, mobile recovery/Contacts, scoped queries, durable invocations, contact automations and approved app keys |
| [plan/personal-data-ingestion-and-agent-triggers/personal-data-ingestion-and-agent-triggers.spec.md](./plan/personal-data-ingestion-and-agent-triggers/personal-data-ingestion-and-agent-triggers.spec.md) | Implementation plan directory index, phase dependencies, progress and validation references |
| [reference/product-marketing-handoff.md](./reference/product-marketing-handoff.md) | Product-level overview and marketing-site handoff for Bud's "turn any machine into an agent" positioning, target audience, product surfaces, copy guidance, visual direction, and current-vs-future claim boundaries |
| [reference/IOS_LOCAL_AUTH_HANDOFF.md](./reference/IOS_LOCAL_AUTH_HANDOFF.md) | Reference handoff for the iOS team with the concrete local OAuth client, `5173`-based auth bundle, required revoke contract, and current validation status |
| [reference/IOS_LOCAL_HTTPS_ROUTES_HANDOFF.md](./reference/IOS_LOCAL_HTTPS_ROUTES_HANDOFF.md) | iOS handoff for the updated local HTTPS route values, covering `https://localhost:3443` for app/API/auth/WSS and `https://<slug>.bud-show.test:3443` for proxied web-view content |
| [reference/IOS_CHAT_STREAMING_DEBUG_HANDOFF.md](./reference/IOS_CHAT_STREAMING_DEBUG_HANDOFF.md) | Reference handoff for the iOS team summarizing the confirmed March 22, 2026 SSE streaming findings, what they rule out, and the remaining raw-byte/parser-focused hypotheses for `/api/threads/:thread_id/agent/stream` |
| [reference/IOS_AGENT_STREAM_STATE_AND_RESUME_HANDOFF.md](./reference/IOS_AGENT_STREAM_STATE_AND_RESUME_HANDOFF.md) | Current backend handoff for the shipped agent-stream contract, covering `/agent/state`, opaque resume cursors, bounded catch-up, explicit `agent.resync_required`, and the `client_id`-first mobile reconciliation model |
| [reference/IOS_AGENT_STREAM_STATE_AND_RESUME_FIXTURES.md](./reference/IOS_AGENT_STREAM_STATE_AND_RESUME_FIXTURES.md) | Current fixtures for the shipped agent-stream contract, covering passive open, active-turn bootstrap, bounded cursor resume, explicit resync, idle-to-active cursor races, and `client_id`-first identity projection |
| [reference/IOS_AGENT_STREAM_RESYNC_RACE_HANDOFF.md](./reference/IOS_AGENT_STREAM_RESYNC_RACE_HANDOFF.md) | Focused iOS handoff for the observed mobile `agent.resync_required` race, where a known-invalid cursor is retried while `/agent/state` recovery is still in flight, plus the proposed serialized stream-recovery state machine |
| [reference/IOS_AGENT_MESSAGE_DURATION_METADATA_HANDOFF.md](./reference/IOS_AGENT_MESSAGE_DURATION_METADATA_HANDOFF.md) | Backend handoff for the per-message agent work-duration metadata contract, covering durable timing fields, live assistant timing, mobile grouping guidance, validation status, and deferred turn-level duration gaps |
| [reference/IOS_TOOL_MESSAGE_HANDLING_BACKEND_RESPONSE.md](./reference/IOS_TOOL_MESSAGE_HANDLING_BACKEND_RESPONSE.md) | Backend response to the iOS tool/message handling review, defining canonical tool identities, row ids, stream ordering, terminal separation, web-view handling, aliases, and risky mobile fallback logic |
| [TEMP_BACKEND_AGENT_STREAM_RESPONSE.md](./TEMP_BACKEND_AGENT_STREAM_RESPONSE.md) | Temporary backend response to the mobile agent-stream reconnect contract questions, clarifying successful attach lifetime, resume miss behavior, cursor preference, and proposed stream lifecycle logging |
| [reference/IOS_LLM_MODELS_HANDOFF.md](./reference/IOS_LLM_MODELS_HANDOFF.md) | iOS handoff for the catalog-backed `/api/models` contract, model-specific reasoning controls, and message-send model selection semantics |
| [reference/IOS_REASONING_MESSAGES_HANDOFF.md](./reference/IOS_REASONING_MESSAGES_HANDOFF.md) | iOS handoff for displaying persisted `role: "reasoning"` transcript rows, `/agent/state.draft_reasoning`, and live `agent.reasoning_*` stream events |
| [reference/IOS_FILE_VIEWER_HANDOFF.md](./reference/IOS_FILE_VIEWER_HANDOFF.md) | iOS handoff for the user-initiated file viewer contract, covering thread-scoped open, file edge reads, relative path parsing, terminal-cwd-first resolution, UI states, and deferred viewer expansions |
| [IOS_CLIENT_ID_FOLLOW_UP_HANDOFF.md](./IOS_CLIENT_ID_FOLLOW_UP_HANDOFF.md) | Focused follow-up handoff for iOS covering the completed `client_id` rollout, the final Stage B/staging status, and the rule that mobile should key optimistic, runtime, stream, and canonical rows directly by `client_id` from the first stream event |
| [reference/IOS_MOBILE_CLAIM_REDIRECT_HANDOFF.md](./reference/IOS_MOBILE_CLAIM_REDIRECT_HANDOFF.md) | Reference handoff from the mobile team describing the original hosted-claim redirect gap, the requested callback contract, and the backend/web decisions needed for smooth app re-entry after claim approval |
| [reference/IOS_MOBILE_CLAIM_REDIRECT_VALIDATION_HANDOFF.md](./reference/IOS_MOBILE_CLAIM_REDIRECT_VALIDATION_HANDOFF.md) | Reference validation runbook for the iOS team covering the hosted Bud-claim callback flow, local prerequisites, expected success/error payloads, and the exact manual test matrix to run |
| [reference/render-multi-service-architecture.md](./reference/render-multi-service-architecture.md) | Captured Render guidance for the platform's generic multi-service pattern; useful as a contrast case because it assumes separate frontend/backend public URLs instead of Bud's chosen one-origin path-routing model |
| [docs/proto.md](./docs/proto.md) | Wire protocol specification |
| [proto/proto.spec.md](./proto/proto.spec.md) | Shared daemon-service protobuf schema and conformance fixture folder spec |
| [spikes/grpc-interop/grpc-interop.spec.md](./spikes/grpc-interop/grpc-interop.spec.md) | Phase 1.5 Rust tonic to Node Connect/grpc-js native gRPC-over-HTTP/2 interop spike |
| [plan/spec-documentation-plan.md](./plan/spec-documentation-plan.md) | Spec system tracking and consolidated TODOs |
| [plan/init-auth/implementation-spec.md](./plan/init-auth/implementation-spec.md) | Phased implementation plan for production auth and Bud claim flow |
| [plan/mobile-auth/implementation-spec.md](./plan/mobile-auth/implementation-spec.md) | Phased implementation plan for native mobile auth, OAuth Provider rollout, and API readiness cleanup |
| [plan/staging-ios-auth-remediation.md](./plan/staging-ios-auth-remediation.md) | Focused implementation plan for fixing the current staging iOS OAuth gap by provisioning a real first-party staging client, making trusted-client deployment config explicit, publishing the staging auth bundle, and validating the real signed authorize flow before changing hosted-auth logic |
| [plan/mobile-claim-redirect/implementation-spec.md](./plan/mobile-claim-redirect/implementation-spec.md) | Phased implementation plan for returning hosted Bud claim flows back into the iOS app, preserving login-resume state and keeping first-thread creation on the client |
| [plan/mobile-api-simplify/implementation-spec.md](./plan/mobile-api-simplify/implementation-spec.md) | Phased implementation plan for simplifying Bud’s transcript history and agent-stream contracts so both web and mobile can consume a cleaner, more durable thread API |
| [plan/mobile-api-simplify/progress-checklist.md](./plan/mobile-api-simplify/progress-checklist.md) | Running checklist for the transcript-history and agent-stream simplification work, tracking paging, stream semantics, reference-web adoption, true assistant streaming, and handoff validation |
| [plan/mobile-agent-stream-attach-semantics/implementation-spec.md](./plan/mobile-agent-stream-attach-semantics/implementation-spec.md) | Phased implementation plan for separating active-turn bootstrap from agent-stream replay, adding an explicit `/agent/state` runtime snapshot with opaque resume cursors, and keeping agent-stream replay to a bounded catch-up window with explicit resync |
| [plan/bud-offline-mode/bud-offline-mode.spec.md](./plan/bud-offline-mode/bud-offline-mode.spec.md) | Folder spec for the Bud offline-mode implementation plan, covering offline-aware agent turns, environment state, tool filtering, transport-error tool results, client composer status, and validation |
| [plan/bud-offline-mode/implementation-spec.md](./plan/bud-offline-mode/implementation-spec.md) | Phased implementation plan for treating Bud availability as an agent environment so offline sends can still produce assistant responses with Bud-specific tools unavailable |
| [plan/bud-offline-mode/validation-checklist.md](./plan/bud-offline-mode/validation-checklist.md) | Validation checklist for Bud offline mode, covering offline startup, transport recovery, composer UX, manual restart scenarios, and docs/spec alignment |
| [plan/terminal-freshness/terminal-freshness.spec.md](./plan/terminal-freshness/terminal-freshness.spec.md) | Folder spec for the terminal freshness hints plan, replacing default request-time terminal observes with internal freshness watermarks and transient model hints |
| [plan/terminal-freshness/implementation-spec.md](./plan/terminal-freshness/implementation-spec.md) | Phased implementation plan for skipping pre-LLM terminal context sync by default, adding model-visible terminal watermarks, and applying transient freshness hints |
| [plan/terminal-freshness/phase-1-disable-preflight-and-freshness-hint-plumbing.md](./plan/terminal-freshness/phase-1-disable-preflight-and-freshness-hint-plumbing.md) | Initial phase for removing the normal-send preflight observe path and adding internal freshness-hint plumbing |
| [plan/terminal-freshness/phase-2-terminal-visibility-watermarks.md](./plan/terminal-freshness/phase-2-terminal-visibility-watermarks.md) | Watermark phase for persisting terminal visibility metadata and deriving clean/dirty freshness from output, cwd, readiness/context, status, and human input |
| [plan/terminal-freshness/phase-3-cleanup-metrics-and-validation.md](./plan/terminal-freshness/phase-3-cleanup-metrics-and-validation.md) | Finalization phase for retiring normal-send context-sync summaries, adding internal metrics, updating specs, and validating behavior |
| [plan/terminal-freshness/progress-checklist.md](./plan/terminal-freshness/progress-checklist.md) | Running implementation checklist for terminal freshness hints |
| [plan/terminal-freshness/validation-checklist.md](./plan/terminal-freshness/validation-checklist.md) | Manual and automated validation checklist for terminal freshness hints |
| [plan/offline-bud-message-send-preflight.md](./plan/offline-bud-message-send-preflight.md) | Phase plan for fixing offline-Bud message sends by rejecting known-offline fresh sends before durable message side effects, while preserving an explicit post-insert race fallback when agent startup loses transport |
| [plan/llm-models/implementation-spec.md](./plan/llm-models/implementation-spec.md) | Phased implementation plan for centralizing Bud's model catalog, adding the Opus 4.6/4.7 and GPT-5.4/GPT-5.5 model set, and making reasoning controls provider/model-specific |
| [plan/ds4/ds4.spec.md](./plan/ds4/ds4.spec.md) | Folder spec for adding ds4 as a local LLM provider first through direct local service config and then through Bud-scoped local LLM daemon capabilities |
| [plan/ds4/implementation-spec.md](./plan/ds4/implementation-spec.md) | Phased implementation plan for exposing ds4 as provider `ds4`, adding Bud-scoped model inventory, and invoking Bud-local ds4 through a narrow data-plane stream |
| [plan/ds4/phase-0-contract-baseline-and-fixtures.md](./plan/ds4/phase-0-contract-baseline-and-fixtures.md) | Contract baseline phase covering ds4 fixtures, model alias policy, request-mode names, reasoning behavior, and initial limits |
| [plan/ds4/phase-1-direct-local-dev-provider.md](./plan/ds4/phase-1-direct-local-dev-provider.md) | Direct local-dev phase covering service-side ds4 provider registration, Chat Completions parsing, and same-machine ds4 live smoke tests |
| [plan/ds4/phase-2-daemon-local-llm-capability.md](./plan/ds4/phase-2-daemon-local-llm-capability.md) | Daemon capability phase covering local ds4 config, startup probe, loopback validation, and `capabilities.llm` preservation |
| [plan/ds4/phase-3-bud-scoped-model-inventory-and-selection.md](./plan/ds4/phase-3-bud-scoped-model-inventory-and-selection.md) | API and selection phase covering Bud-scoped model inventory, owner authorization, ds4 availability validation, and web selector adoption |
| [plan/ds4/phase-4-local-llm-data-plane-provider.md](./plan/ds4/phase-4-local-llm-data-plane-provider.md) | Bud-backed invocation phase covering `local_llm_http`, daemon loopback forwarding policy, `BudLocalDs4Provider`, cancellation, and provider-ledger recording |
| [plan/ds4/phase-5-responses-hardening-and-rollout.md](./plan/ds4/phase-5-responses-hardening-and-rollout.md) | Finalization phase covering ds4 Responses compatibility decisions, limits, audit, live validation, and product/deployment handoff |
| [plan/ds4/progress-checklist.md](./plan/ds4/progress-checklist.md) | Running implementation checklist for the ds4 local LLM rollout |
| [plan/ds4/validation-checklist.md](./plan/ds4/validation-checklist.md) | Automated and manual validation checklist for direct and Bud-backed ds4 support |
| [design/reasoning-messages.md](./design/reasoning-messages.md) | Design for showing provider reasoning as persisted browser-visible transcript messages while preserving provider-native replay in `llm_call_item` |
| [review/provider-reasoning-visibility-review.md](./review/provider-reasoning-visibility-review.md) | Review of current OpenAI, Anthropic, and ds4 reasoning receipt, provider-ledger persistence, replay, and browser visibility gaps |
| [plan/reasoning-messages/reasoning-messages.spec.md](./plan/reasoning-messages/reasoning-messages.spec.md) | Folder spec for the reasoning-message implementation plan, covering schema boundaries, agent streams, web rendering, validation, and mobile handoff |
| [plan/reasoning-messages/implementation-spec.md](./plan/reasoning-messages/implementation-spec.md) | Phased implementation plan for adding provider reasoning as persisted `reasoning` timeline messages while excluding them from model context and provider replay |
| [plan/reasoning-messages/progress-checklist.md](./plan/reasoning-messages/progress-checklist.md) | Running implementation checklist for the reasoning-message rollout |
| [plan/reasoning-messages/validation-checklist.md](./plan/reasoning-messages/validation-checklist.md) | Manual and automated validation checklist for provider reasoning streams, persistence, UI rendering, replay boundaries, and docs handoff |
| [plan/openai-phases/openai-phases.spec.md](./plan/openai-phases/openai-phases.spec.md) | Folder spec for preserving OpenAI Responses assistant message `phase` values across Bud's manual replay path while keeping Anthropic behavior unchanged |
| [plan/openai-phases/implementation-spec.md](./plan/openai-phases/implementation-spec.md) | Parent implementation spec for preserving OpenAI Responses assistant `phase` through canonical types, OpenAI provider round trip, provider-ledger persistence, transcript fallback, and validation |
| [plan/openai-phases/phase-0-sdk-type-baseline-and-fixtures.md](./plan/openai-phases/phase-0-sdk-type-baseline-and-fixtures.md) | SDK and fixture-baseline phase covering the OpenAI SDK `6.39.0` update, Responses `phase` type inspection, and provider fixture shapes |
| [plan/openai-phases/phase-1-canonical-assistant-phase-contract.md](./plan/openai-phases/phase-1-canonical-assistant-phase-contract.md) | Canonical-contract phase covering optional assistant phase metadata on canonical text blocks without changing providers that do not use it |
| [plan/openai-phases/phase-2-openai-provider-round-trip.md](./plan/openai-phases/phase-2-openai-provider-round-trip.md) | OpenAI provider phase covering Responses input `phase` lowering plus streaming and non-streaming output phase preservation |
| [plan/openai-phases/phase-3-persistence-and-replay-fallbacks.md](./plan/openai-phases/phase-3-persistence-and-replay-fallbacks.md) | Durability phase covering provider-ledger phase round trip, transcript metadata fallback, and historical same-turn replay derivation |
| [plan/openai-phases/phase-4-validation-docs-and-rollout.md](./plan/openai-phases/phase-4-validation-docs-and-rollout.md) | Finalization phase covering focused tests, Anthropic regression checks, service spec updates, and rollout validation |
| [plan/openai-phases/progress-checklist.md](./plan/openai-phases/progress-checklist.md) | Running implementation checklist for the OpenAI Responses assistant phase preservation rollout |
| [plan/openai-phases/validation-checklist.md](./plan/openai-phases/validation-checklist.md) | Manual validation checklist for OpenAI phase preservation, durable replay, same-turn tool loops, and Anthropic no-op behavior |
| [plan/fortify-llm-call-handling/fortify-llm-call-handling.spec.md](./plan/fortify-llm-call-handling/fortify-llm-call-handling.spec.md) | Folder spec for the LLM call-handling fortification plan, separating provider-native reconstruction and cache correctness from product transcript rendering |
| [plan/fortify-llm-call-handling/implementation-spec.md](./plan/fortify-llm-call-handling/implementation-spec.md) | Phased implementation plan for preserving OpenAI/Anthropic output items, durable reasoning continuity, mixed text/tool transcript persistence, multi-tool handling, provider switching fallback, and cache observability |
| [plan/fortify-llm-call-handling/progress-checklist.md](./plan/fortify-llm-call-handling/progress-checklist.md) | Running checklist for the LLM call-handling fortification rollout |
| [plan/fortify-llm-call-handling/validation-checklist.md](./plan/fortify-llm-call-handling/validation-checklist.md) | Validation checklist for provider fixtures, durable provider ledger behavior, product transcript refresh behavior, cache telemetry, migrations, and docs |
| [plan/automatic-compaction/automatic-compaction.spec.md](./plan/automatic-compaction/automatic-compaction.spec.md) | Folder spec for the phased automatic context-compaction rollout, covering durable checkpoints, loader boundaries, local summary compaction, automatic triggers, stream observability, and validation |
| [plan/automatic-compaction/implementation-spec.md](./plan/automatic-compaction/implementation-spec.md) | Parent implementation spec for adding automatic model-context compaction while keeping the visible transcript unchanged |
| [plan/automatic-compaction/progress-checklist.md](./plan/automatic-compaction/progress-checklist.md) | Running implementation checklist for the automatic context-compaction rollout |
| [plan/automatic-compaction/validation-checklist.md](./plan/automatic-compaction/validation-checklist.md) | Manual and automated validation checklist for automatic context compaction |
| [plan/context-meter/context-meter.spec.md](./plan/context-meter/context-meter.spec.md) | Folder spec for the phased conversation context budget meter rollout, covering service-owned budget snapshots, Tier 1 provider usage estimates, usable-context policy follow-on phases, API exposure, web UI, and validation |
| [plan/context-meter/implementation-spec.md](./plan/context-meter/implementation-spec.md) | Parent implementation spec for showing users remaining model-visible context before automatic compaction |
| [plan/context-meter/progress-checklist.md](./plan/context-meter/progress-checklist.md) | Running implementation checklist for the conversation context budget meter rollout |
| [plan/context-meter/validation-checklist.md](./plan/context-meter/validation-checklist.md) | Manual and automated validation checklist for the conversation context budget meter rollout |
| [plan/persist-model-prefs/persist-model-prefs.spec.md](./plan/persist-model-prefs/persist-model-prefs.spec.md) | Folder spec for the thread model-preference persistence rollout, covering GPT-5.5 low defaults, thread selection columns, route persistence, web selector adoption, and validation |
| [plan/persist-model-prefs/implementation-spec.md](./plan/persist-model-prefs/implementation-spec.md) | Phased implementation plan for persisting model/reasoning selection per thread, defaulting new work to GPT-5.5 low, and recording effective selection metadata on new user, assistant, and tool messages |
| [plan/thread-title-generation/implementation-spec.md](./plan/thread-title-generation/implementation-spec.md) | Phased implementation plan for generating short thread titles from first user messages, persisting `thread.title`, streaming `thread.title` updates, and adopting the contract in the reference web client |
| [plan/mobile-agent-stream-attach-semantics/validation-checklist.md](./plan/mobile-agent-stream-attach-semantics/validation-checklist.md) | Validation checklist for the agent-stream attach-semantics work, covering runtime-state route behavior, completed-thread reopen, active-turn open, reconnect replay, and docs/spec alignment |
| [plan/ask-question-tool/ask-question-tool.spec.md](./plan/ask-question-tool/ask-question-tool.spec.md) | Folder spec for the phased `ask_user_questions` rollout across service contracts, agent runtime, reference web UI, human-input notifications, and validation |
| [plan/ask-question-tool/implementation-spec.md](./plan/ask-question-tool/implementation-spec.md) | Parent implementation spec for adding the `ask_user_questions` model tool, durable question requests, owner-scoped responses, live tool-result continuation, restart fallback, and web form rendering |
| [plan/ask-question-tool/progress-checklist.md](./plan/ask-question-tool/progress-checklist.md) | Running checklist for the ask-user-questions service and web implementation |
| [plan/ask-question-tool/validation-checklist.md](./plan/ask-question-tool/validation-checklist.md) | Manual validation checklist for question request validation, ownership, live continuation, restart fallback, web rendering, and notification behavior |
| [plan/fix-drizzle-push-mismatch/fix-drizzle-push-mismatch.spec.md](./plan/fix-drizzle-push-mismatch/fix-drizzle-push-mismatch.spec.md) | Folder spec for the Drizzle/PostgreSQL push-convergence cleanup plan |
| [plan/fix-drizzle-push-mismatch/implementation-spec.md](./plan/fix-drizzle-push-mismatch/implementation-spec.md) | Phased implementation spec for normalizing overlong FK names, one-column primary-key metadata, checked-in migrations, and `db:push` convergence validation |
| [plan/fix-drizzle-push-mismatch/validation-checklist.md](./plan/fix-drizzle-push-mismatch/validation-checklist.md) | Validation checklist for the Drizzle push mismatch fix, including metadata guardrails, catalog checks, and repeated `db:push` convergence |
| [plan/ios-local-auth/implementation-spec.md](./plan/ios-local-auth/implementation-spec.md) | Focused implementation plan for the local iOS auth handoff, covering public-origin alignment, deterministic client provisioning, revoke cleanup, and bundle publication |
| [plan/dev-https-setup-script/dev-https-setup-script.spec.md](./plan/dev-https-setup-script/dev-https-setup-script.spec.md) | Folder spec for the local HTTPS setup-script rollout, covering repo-root Caddy + mkcert process ownership, cert generation, OAuth/JWKS preflights, and iOS provisioning wrapper docs |
| [plan/dev-https-setup-script/implementation-spec.md](./plan/dev-https-setup-script/implementation-spec.md) | Phased implementation plan for adding `pnpm dev:https`, setup-generated mkcert certs, simple public-origin preflights, and HTTPS-profile iOS OAuth provisioning |
| [plan/dev-https-http2.md](./plan/dev-https-http2.md) | `pnpm dev:https` without Caddy: the service serves HTTP/2 over TLS itself so a tab's event streams share one connection; the Caddy stack moves to `pnpm dev:ngrok*` |
| [plan/dev-https-setup-script/progress-checklist.md](./plan/dev-https-setup-script/progress-checklist.md) | Running implementation checklist for the local HTTPS setup-script rollout |
| [plan/dev-https-setup-script/validation-checklist.md](./plan/dev-https-setup-script/validation-checklist.md) | Validation checklist for local HTTPS setup, launcher process ownership, OAuth/JWKS preflights, iOS provisioning, and unchanged package-local HTTP workflows |
| [plan/deploy/implementation-spec.md](./plan/deploy/implementation-spec.md) | Phased implementation plan for the prototype Render staging deployment, covering the single-origin contract, service readiness, checked-in Render config, deployed mobile-testing validation, and the post-validation production-provider decision |
| [plan/daemon-readiness/daemon-readiness.spec.md](./plan/daemon-readiness/daemon-readiness.spec.md) | Folder spec for the daemon production-binary readiness plan, covering one-command install, service-generated claim identifiers, artifact publishing, host preflight, user services, and rollout validation |
| [plan/daemon-readiness/implementation-spec.md](./plan/daemon-readiness/implementation-spec.md) | Parent implementation spec for shipping the Rust daemon as a production binary installable from `get.bud.dev`, with user-scoped machine installs, launchd/systemd service management, tmux preflight, and authenticated claim binding |
| [plan/daemon-readiness/phase-1-daemon-runtime-foundation.md](./plan/daemon-readiness/phase-1-daemon-runtime-foundation.md) | Daemon foundation phase covering production config, `--base-dir` / `--local`, `bud doctor`, tmux remediation text, terminal/file root cleanup, and codec hardening |
| [plan/daemon-readiness/phase-2-service-claim-and-ownership-flow.md](./plan/daemon-readiness/phase-2-service-claim-and-ownership-flow.md) | Service claim phase covering 10 minute single-use install identifiers, service-generated commands, owner stamping, QR fallback, schema/migration work, and ownership validation |
| [plan/daemon-readiness/phase-3-release-artifacts-and-manifest.md](./plan/daemon-readiness/phase-3-release-artifacts-and-manifest.md) | Release phase covering CI-built daemon artifacts, hosted manifests, SHA-256 verification, platform support, and signing/provenance policy |
| [plan/daemon-readiness/phase-4-installer-preflight-and-user-service.md](./plan/daemon-readiness/phase-4-installer-preflight-and-user-service.md) | Installer phase covering `install.sh`, manifest verification, `~/.bud/bin/bud`, tmux dependency handling, launchd/systemd user services, foreground fallback, upgrades, and uninstall |
| [plan/daemon-readiness/phase-5-web-install-surface-and-docs.md](./plan/daemon-readiness/phase-5-web-install-surface-and-docs.md) | Web/docs phase covering the public tokenless command, authenticated generated command UI, claim states, QR fallback, capability disclosure, and install/update/uninstall docs |
| [plan/daemon-readiness/phase-6-validation-rollout-and-follow-ups.md](./plan/daemon-readiness/phase-6-validation-rollout-and-follow-ups.md) | Release-gate phase covering clean-machine validation, operational checks, staged rollout, rollback guidance, and non-blocking follow-ups such as Homebrew and Linux arm64 |
| [plan/daemon-readiness/progress-checklist.md](./plan/daemon-readiness/progress-checklist.md) | Running implementation checklist for daemon production-binary readiness |
| [plan/daemon-readiness/validation-checklist.md](./plan/daemon-readiness/validation-checklist.md) | Release-gate validation checklist for production daemon installation, claim ownership, service management, dependency failures, upgrades, and docs |
| [plan/install-script/install-script.spec.md](./plan/install-script/install-script.spec.md) | Folder spec for the GitHub Releases plus `get.bud.dev` installer implementation plan |
| [plan/install-script/implementation-spec.md](./plan/install-script/implementation-spec.md) | Phased implementation plan for using GitHub Releases as the canonical immutable daemon archive and a Cloudflare Worker as the stable installer/manifest front door |
| [plan/install-script/progress-checklist.md](./plan/install-script/progress-checklist.md) | Running checklist for GitHub Release publication, `get.bud.dev` Worker routing, installer script implementation, promotion, and rollout validation |
| [plan/install-script/validation-checklist.md](./plan/install-script/validation-checklist.md) | Validation checklist for GitHub Release assets, Worker routes, installer behavior, clean-machine installs, and failure recovery |
| [.github/github.spec.md](./.github/github.spec.md) | GitHub Actions automation spec, including the Bud daemon release-artifact workflow |
| [scripts/scripts.spec.md](./scripts/scripts.spec.md) | Repo-level automation spec for Bud release artifact packaging, manifest generation, platform selection, and checksum fixtures |
| [plan/api-snake-case-normalization.md](./plan/api-snake-case-normalization.md) | Focused implementation plan for normalizing Bud-owned wire contracts to snake_case across the in-use service, web, stream, and any small daemon-facing payload leaks found during implementation |
| [plan/improve-observe/improve-observe.spec.md](./plan/improve-observe/improve-observe.spec.md) | Folder spec for the phased improve-observe plan, covering one-hour settled waits, post-dispatch send quiescence timing, evidence-based readiness, and interruptible long pending tools |
| [plan/improve-observe/implementation-spec.md](./plan/improve-observe/implementation-spec.md) | Phased implementation plan for improving `terminal.send` and `terminal.observe(wait_for:"settled")` so settled waits are service-owned, long-running, live-streamed, and not falsely ready on command echo alone |
| [plan/browser-terminal-input-contract/implementation-spec.md](./plan/browser-terminal-input-contract/implementation-spec.md) | Focused phased implementation plan for replacing raw xterm `onData` browser input with explicit human-intent capture while keeping the current tmux-backed browser escape hatch |
| [plan/browser-terminal-input-contract/validation-checklist.md](./plan/browser-terminal-input-contract/validation-checklist.md) | Manual validation checklist for the browser-terminal input-contract hardening work |
| [plan/network-upgrade/network-upgrade.spec.md](./plan/network-upgrade/network-upgrade.spec.md) | Superseded folder spec for the earlier HTTP/2-first daemon-networking plan, retained only as historical origin context for the swappable-transport design |
| [plan/network-upgrade/implementation-spec.md](./plan/network-upgrade/implementation-spec.md) | Superseded parent implementation spec for the earlier network-upgrade direction; forward tracking moved to `plan/swappable-transport/` |
| [plan/network-upgrade/phase-0-protocol-envelope-and-transport-boundary.md](./plan/network-upgrade/phase-0-protocol-envelope-and-transport-boundary.md) | Superseded foundation note for the original protobuf envelope and transport-boundary direction |
| [plan/network-upgrade/phase-1-durable-control-and-reconciliation.md](./plan/network-upgrade/phase-1-durable-control-and-reconciliation.md) | Superseded durability note for the original device-session, operation, journaling, and reconnect-reconciliation direction |
| [plan/network-upgrade/phase-2-http2-grpc-control-plane.md](./plan/network-upgrade/phase-2-http2-grpc-control-plane.md) | Superseded HTTP/2 gRPC control-plane note retained for historical design context |
| [plan/network-upgrade/phase-3-http2-data-fallback.md](./plan/network-upgrade/phase-3-http2-data-fallback.md) | Superseded mandatory HTTP/2 data-fallback note retained for historical data-plane context |
| [plan/network-upgrade/phase-4-localhost-proxy-and-file-reads.md](./plan/network-upgrade/phase-4-localhost-proxy-and-file-reads.md) | Superseded proxy/file session note; productization is deferred to the current design docs rather than tracked here |
| [plan/network-upgrade/phase-5-quic-data-fast-path.md](./plan/network-upgrade/phase-5-quic-data-fast-path.md) | Superseded QUIC fast-path note retained as historical context for future optional carrier work |
| [plan/network-upgrade/phase-6-websocket-compatibility-cleanup.md](./plan/network-upgrade/phase-6-websocket-compatibility-cleanup.md) | Superseded WebSocket-compatibility cleanup note from the HTTP/2-first plan; WebSocket is now the baseline carrier |
| [plan/network-upgrade/progress-checklist.md](./plan/network-upgrade/progress-checklist.md) | Superseded checklist for the old network-upgrade plan; do not use for active tracking |
| [plan/network-upgrade/validation-checklist.md](./plan/network-upgrade/validation-checklist.md) | Superseded validation checklist for the old network-upgrade plan; active validation moved to `plan/swappable-transport/validation-checklist.md` |
| [plan/swappable-transport/swappable-transport.spec.md](./plan/swappable-transport/swappable-transport.spec.md) | Folder spec for the WebSocket-first swappable-transport pivot, reframing the network-upgrade branch around protobuf envelopes, carrier-neutral data-plane semantics, and optional HTTP/2/QUIC adapters |
| [plan/swappable-transport/implementation-spec.md](./plan/swappable-transport/implementation-spec.md) | Forward implementation spec for making WebSocket the mandatory daemon-service baseline, closing the current PR around terminal-over-envelope, and preserving optional advanced carriers |
| [plan/swappable-transport/phase-0-pr-scope-reset-and-transport-contract.md](./plan/swappable-transport/phase-0-pr-scope-reset-and-transport-contract.md) | Scope-reset phase covering the WebSocket-first baseline, terminal/control field-level payload investigation, carrier contract, and terminology shift away from moving off WebSockets |
| [plan/swappable-transport/phase-1-carrier-neutral-data-plane-runtime.md](./plan/swappable-transport/phase-1-carrier-neutral-data-plane-runtime.md) | Runtime phase covering carrier-neutral `DataPlane*` abstractions, control+data vs. data-only carrier roles, stream-family selection, and removal of file/proxy gRPC-only readiness assumptions |
| [plan/swappable-transport/phase-2-websocket-stream-carrier.md](./plan/swappable-transport/phase-2-websocket-stream-carrier.md) | WebSocket carrier phase covering default control+data WebSocket registration, future data-only WebSocket compatibility, and generic stream/result frame dispatch |
| [plan/swappable-transport/phase-3-file-stream-over-websocket.md](./plan/swappable-transport/phase-3-file-stream-over-websocket.md) | File foundation phase covering stat/read/range streaming over WebSocket binary protobuf envelopes with gRPC disabled |
| [plan/swappable-transport/phase-4-web-proxy-stream-over-websocket.md](./plan/swappable-transport/phase-4-web-proxy-stream-over-websocket.md) | Proxy foundation phase covering loopback HTTP GET/HEAD streaming over WebSocket binary protobuf envelopes with gRPC disabled |
| [plan/swappable-transport/phase-5-productization-handoff-and-hardening.md](./plan/swappable-transport/phase-5-productization-handoff-and-hardening.md) | Productization gate covering ownership tests, WebSocket limits, audit coverage, and file viewer/web proxy handoff requirements |
| [plan/swappable-transport/phase-6-landing-correctness-and-fallback-policy.md](./plan/swappable-transport/phase-6-landing-correctness-and-fallback-policy.md) | Landing cleanup phase covering explicit carrier fallback policy, durable correctness gaps, handshake ordering, and ownerless legacy enrollment behavior |
| [plan/swappable-transport/phase-7-protobuf-layer-cleanup.md](./plan/swappable-transport/phase-7-protobuf-layer-cleanup.md) | Protocol cleanup phase covering `frame_json` inventory, WebSocket codec strategy, conformance fixtures, and bounded transitional protobuf bridges |
| [plan/swappable-transport/phase-8-optional-transport-upgrades.md](./plan/swappable-transport/phase-8-optional-transport-upgrades.md) | Optional carrier phase covering HTTP/2 gRPC adapter retention, future QUIC data-plane support, health scoring, and fallback validation after the WebSocket baseline is correct |
| [plan/swappable-transport/progress-checklist.md](./plan/swappable-transport/progress-checklist.md) | Running implementation checklist for the WebSocket-first swappable-transport pivot |
| [plan/swappable-transport/validation-checklist.md](./plan/swappable-transport/validation-checklist.md) | Validation checklist for WebSocket-first terminal, file, proxy, ownership, limit, and optional carrier parity testing |
| [plan/file-viewer/file-viewer.spec.md](./plan/file-viewer/file-viewer.spec.md) | Folder spec for the phased user-initiated file viewer productization plan, covering the thread open route, web path actions, web viewer, mobile handoff, historic cwd preservation, and deferred absolute-path/binary preview work |
| [plan/file-viewer/implementation-spec.md](./plan/file-viewer/implementation-spec.md) | Parent implementation spec for the web-first, mobile-compatible file viewer workflow built on the existing file-session foundation |
| [plan/file-viewer/progress-checklist.md](./plan/file-viewer/progress-checklist.md) | Running implementation checklist for the file viewer rollout |
| [plan/file-viewer/validation-checklist.md](./plan/file-viewer/validation-checklist.md) | Validation checklist for the file viewer backend route, web parser/actions, web viewer states, real-daemon smoke, and mobile handoff |
| [plan/streamdown/streamdown.spec.md](./plan/streamdown/streamdown.spec.md) | Folder spec for the phased Streamdown web message-rendering migration, covering shared streaming/static markdown rendering, Tailwind v4 sources, plugins, file-open overrides, and validation |
| [plan/streamdown/implementation-spec.md](./plan/streamdown/implementation-spec.md) | Parent implementation spec for replacing the web client's draft/plain-text plus final/react-markdown split with one Streamdown-backed renderer for assistant drafts and persisted markdown |
| [plan/streamdown/progress-checklist.md](./plan/streamdown/progress-checklist.md) | Running checklist for Streamdown dependency setup, renderer migration, timeline cutover, visual hardening, cleanup, and spec validation |
| [plan/streamdown/validation-checklist.md](./plan/streamdown/validation-checklist.md) | Automated and manual validation checklist for Streamdown rendering, code/Mermaid/math plugins, file actions, link safety, theme behavior, and timeline stability |
| [plan/web-view-apps/web-view-apps.spec.md](./plan/web-view-apps/web-view-apps.spec.md) | Daemon listener reports, owner-approved port sharing and stable web view origins |
| [plan/web-proxy/web-proxy.spec.md](./plan/web-proxy/web-proxy.spec.md) | Folder spec for the phased durable web proxy implementation plan, covering Bud-owned proxied sites, `bud.show` gateway auth, web/mobile surfaces, HTTP/WebSocket fidelity, agent tools, and deferred sharing/gateway extraction |
| [plan/web-proxy/implementation-spec.md](./plan/web-proxy/implementation-spec.md) | Parent implementation spec for private owner-only local web proxying through durable Bud-scoped endpoint hosts, including product contracts, schema, auth/cookie decisions, rollout phases, and security invariants |
| [plan/web-proxy/progress-checklist.md](./plan/web-proxy/progress-checklist.md) | Running implementation checklist for the durable web proxy rollout |
| [plan/web-proxy/validation-checklist.md](./plan/web-proxy/validation-checklist.md) | Validation checklist for web proxy ownership, target safety, gateway auth, HTTP fidelity, WebSocket/HMR, web/mobile clients, agent tools, local development, and production deployment |
| [plan/improve-file-cwd/improve-file-cwd.spec.md](./plan/improve-file-cwd/improve-file-cwd.spec.md) | Folder spec for the narrowed file-viewer cwd improvement plan, using tmux `pane_current_path` before workspace fallback |
| [plan/improve-file-cwd/implementation-spec.md](./plan/improve-file-cwd/implementation-spec.md) | Phased implementation spec for current-terminal-directory-first file viewer resolution, including tmux validation, service context propagation, daemon cwd-first resolution, and diagnostics |
| [plan/mobile-auth/phase-2-deferred-validation-checklist.md](./plan/mobile-auth/phase-2-deferred-validation-checklist.md) | Deferred runtime-validation checklist for the hosted mobile OAuth flow while prototype work proceeds into the API-contract phase |
| [plan/deploy/validation-checklist.md](./plan/deploy/validation-checklist.md) | Release-gate checklist for the prototype Render deployment, covering public-origin auth, Bud claim/bootstrap, SSE, WebSockets, DB/migration posture, mobile bundle publication, and the post-validation platform decision |
| [plan/deploy/cloudflare-front-door-runbook.md](./plan/deploy/cloudflare-front-door-runbook.md) | Operator runbook for the default Cloudflare-in-front-of-Render staging shape, including the route-scoped Worker used to proxy service-owned paths and `*.bud.show` web-view traffic to Render, the forwarded-header/no-store expectations for auth/SSE/WebSocket traffic, deploy order, rollback entry points, and the note that production may still move to a cleaner edge-routing provider |
| [deploy/deploy.spec.md](./deploy/deploy.spec.md) | Folder spec for checked-in deployment artifacts, including Cloudflare Worker source used by the Render-backed front door |
| [plan/debug-503s/implementation-spec.md](./plan/debug-503s/implementation-spec.md) | Phased implementation plan for eliminating the staging false Bud-offline / repeated terminal `503` recovery issue, centered on backend session-ownership guardrails, frontend reconnect hardening, and real staging validation |
| [plan/debug-503s/validation-checklist.md](./plan/debug-503s/validation-checklist.md) | Release-gate checklist for the false-offline stabilization pass, covering backend tracker ownership, browser multi-tab/refresh behavior, SSE and `/ws` reconnects, and post-fix observability review |
| [plan/fix-interrupt/implementation-spec.md](./plan/fix-interrupt/implementation-spec.md) | Focused phased implementation plan for fixing `terminal.interrupt` context correctness, dispatch-failure semantics, and interrupt-local output handling across the service and bud daemon |
| [plan/fix-interrupt/validation-checklist.md](./plan/fix-interrupt/validation-checklist.md) | Release-gate checklist for the interrupt-fix pass, covering service correctness, interrupt-result transport behavior, shell/REPL/TUI validation, and required doc/spec follow-up |
| [plan/remove-terminal-interrupt/remove-terminal-interrupt.spec.md](./plan/remove-terminal-interrupt/remove-terminal-interrupt.spec.md) | Folder spec for the phased plan to remove the agent-facing `terminal.interrupt` tool while retaining the browser interrupt route as a thin wrapper over the general `terminal.send` path |
| [plan/remove-terminal-interrupt/implementation-spec.md](./plan/remove-terminal-interrupt/implementation-spec.md) | Phased implementation plan for removing the agent-facing `terminal.interrupt` tool, collapsing onto the general `terminal.send` path for interrupts, retaining the browser interrupt escape hatch as a wrapper, and deleting dedicated interrupt runtime/protocol dead code |
| [plan/remove-terminal-interrupt/validation-checklist.md](./plan/remove-terminal-interrupt/validation-checklist.md) | Release-gate checklist for the interrupt-removal plan, covering send-key chord support, agent-tool removal, browser-wrapper retention, dedicated protocol cleanup, and the final active-reference sweep |
| [plan/fix-session-per-thread/implementation-spec.md](./plan/fix-session-per-thread/implementation-spec.md) | Focused implementation plan for fixing terminal session lifecycle semantics, active-session uniqueness, and idle-close defaults |
| [plan/refactor-daemon/refactor-daemon.spec.md](./plan/refactor-daemon/refactor-daemon.spec.md) | Folder spec for the phased Bud daemon modularization plan, centered on backend-neutral terminal abstractions, readiness simplification above the backend layer, retained legacy run isolation, and deferred post-refactor wire-level tmux cleanup |
| [plan/refactor-daemon/implementation-spec.md](./plan/refactor-daemon/implementation-spec.md) | Parent implementation spec for refactoring the Rust Bud daemon out of `bud/src/main.rs` into smaller modules while preserving current service-visible behavior and isolating tmux behind an internal backend boundary |
| [plan/refactor-daemon/phase-1-foundation-and-minimal-guard-tests.md](./plan/refactor-daemon/phase-1-foundation-and-minimal-guard-tests.md) | Initial daemon refactor phase covering low-risk module extraction, a minimal set of high-value pre-split regression tests, and explicit documentation of the retained legacy run path |
| [plan/refactor-daemon/phase-2-backend-abstraction-and-tmux-adapter.md](./plan/refactor-daemon/phase-2-backend-abstraction-and-tmux-adapter.md) | Terminal backend phase covering introduction of a backend-neutral internal interface, a tmux adapter implementation, and explicit session/output ownership boundaries |
| [plan/refactor-daemon/phase-3-terminal-runtime-split-and-readiness-unification.md](./plan/refactor-daemon/phase-3-terminal-runtime-split-and-readiness-unification.md) | Terminal runtime phase covering separate interaction/observe engines and unification of readiness and terminal-state reasoning above the backend layer |
| [plan/refactor-daemon/phase-4-app-runtime-and-legacy-run-extraction.md](./plan/refactor-daemon/phase-4-app-runtime-and-legacy-run-extraction.md) | App/runtime phase covering `BudApp` decomposition, websocket and identity extraction, and isolation of the retained legacy run subsystem as explicit reference functionality |
| [plan/refactor-daemon/phase-5-validation-specs-and-wire-cleanup-follow-up-prep.md](./plan/refactor-daemon/phase-5-validation-specs-and-wire-cleanup-follow-up-prep.md) | Final daemon refactor phase covering validation, Bud spec/doc updates, and preparation of the follow-up item to remove tmux leakage from the wire contract |
| [plan/refactor-daemon/progress-checklist.md](./plan/refactor-daemon/progress-checklist.md) | Running implementation checklist for the Bud daemon modularization plan |
| [plan/refactor-daemon/validation-checklist.md](./plan/refactor-daemon/validation-checklist.md) | Manual verification checklist for validating the refactored Bud daemon before starting the wire-level tmux cleanup follow-up |
| [plan/refactor-service/refactor-service.spec.md](./plan/refactor-service/refactor-service.spec.md) | Folder spec for the phased service refactor plan, centered on removing the standalone legacy run surface, fixing boundary/bootstrap bugs first, and then splitting terminal, agent, route, and gateway ownership in the current internal-only branch |
| [plan/refactor-service/implementation-spec.md](./plan/refactor-service/implementation-spec.md) | Closed parent implementation spec for the `service/` refactor, covering legacy standalone run removal, terminal/agent/route/gateway ownership splits, lint/build closure, and the aligned `db:push` local / `db:migrate` staging workflow |
| [plan/refactor-service/phase-1-contract-bugs-and-legacy-runtime-removal.md](./plan/refactor-service/phase-1-contract-bugs-and-legacy-runtime-removal.md) | Initial service refactor phase covering removal of the legacy standalone run surface, cleanup of unauthenticated legacy stream routes, provider/bootstrap fixes, enrollment-token hash unification, and DB workflow doc alignment |
| [plan/refactor-service/phase-2-terminal-runtime-ownership-split.md](./plan/refactor-service/phase-2-terminal-runtime-ownership-split.md) | Terminal runtime phase covering extraction of session-record lifecycle, request dispatch, output persistence, readiness/context/idle ownership, and fast-fail cancel/offline behavior |
| [plan/refactor-service/phase-3-agent-runtime-ownership-split.md](./plan/refactor-service/phase-3-agent-runtime-ownership-split.md) | Agent runtime phase covering extraction of conversation loading, model running, terminal tool execution, transcript persistence/runtime emission, and cancellation coordination out of `AgentService` |
| [plan/refactor-service/phase-4-route-and-gateway-decomposition.md](./plan/refactor-service/phase-4-route-and-gateway-decomposition.md) | Transport phase covering decomposition of the thread route family, websocket gateway decomposition, and reduction of `server.ts` to a thinner composition root with no lingering legacy runtime bootstrap |
| [plan/refactor-service/phase-5-validation-specs-and-final-cleanup.md](./plan/refactor-service/phase-5-validation-specs-and-final-cleanup.md) | Final service refactor phase covering manual validation, spec/doc updates, and removal or explicit documentation of any remaining dead legacy runtime/schema remnants |
| [plan/refactor-service/phase-6-service-lint-recovery.md](./plan/refactor-service/phase-6-service-lint-recovery.md) | Follow-on service refactor phase covering restoration of a passing `service` lint baseline, the TypeScript ESLint rule-ownership fix, and cleanup of error-level lint fallout exposed during the final closure pass |
| [plan/refactor-service/phase-7-final-build-lint-and-closeout.md](./plan/refactor-service/phase-7-final-build-lint-and-closeout.md) | Final service refactor sign-off phase covering warning-only lint disposition, final `service`/`web` build-lint verification, and explicit closeout of the refactor docs/checklists |
| [plan/refactor-service/phase-8-web-lint-recovery-and-final-closeout.md](./plan/refactor-service/phase-8-web-lint-recovery-and-final-closeout.md) | Completed frontend follow-on phase for the service refactor, covering the Fast Refresh context split, route lint cleanup, and the final full verification rerun that closed the refactor |
| [plan/refactor-service/phase-9-web-regression-validation-before-structural-fixes.md](./plan/refactor-service/phase-9-web-regression-validation-before-structural-fixes.md) | Completed post-closeout validation phase for the service refactor, documenting that same-browser Vite-proxy transport pressure, not a structural route/provider regression, caused the thread-navigation / terminal-offline web issue and led to a direct-backend-origin local dev preference |
| [plan/refactor-service/progress-checklist.md](./plan/refactor-service/progress-checklist.md) | Running implementation checklist for the service refactor plan |
| [plan/refactor-service/validation-checklist.md](./plan/refactor-service/validation-checklist.md) | Manual verification checklist for the service refactor, including provider-less boot, ownership-aware streams, terminal cancel/offline behavior, legacy runtime removal, and DB workflow validation |
| [plan/neutral-terminal-wire-contract/neutral-terminal-wire-contract.spec.md](./plan/neutral-terminal-wire-contract/neutral-terminal-wire-contract.spec.md) | Folder spec for the phased cleanup of tmux-specific leakage from the normal terminal contract, centered on single-gesture `terminal.send`, neutral status/capability payloads, and removal of service-owned tmux session naming |
| [plan/neutral-terminal-wire-contract/implementation-spec.md](./plan/neutral-terminal-wire-contract/implementation-spec.md) | Parent implementation spec for cleaning the Bud↔service and service↔browser terminal contract now that the daemon has an internal backend seam, including single-gesture input, status/capability cleanup, and service runtime/persistence cleanup |
| [plan/neutral-terminal-wire-contract/phase-1-compatibility-foundation-and-contract-shape.md](./plan/neutral-terminal-wire-contract/phase-1-compatibility-foundation-and-contract-shape.md) | Foundation phase covering canonical neutral contract types, tolerant parsing for rollout safety, and compatibility-boundary regression coverage |
| [plan/neutral-terminal-wire-contract/phase-2-single-gesture-terminal-send-cutover.md](./plan/neutral-terminal-wire-contract/phase-2-single-gesture-terminal-send-cutover.md) | Input-contract phase covering the single-gesture `terminal.send` model, canonical semantic `key`, and compatibility handling for legacy `keys` |
| [plan/neutral-terminal-wire-contract/phase-3-terminal-status-and-hello-capability-cleanup.md](./plan/neutral-terminal-wire-contract/phase-3-terminal-status-and-hello-capability-cleanup.md) | Wire-cleanup phase covering removal of `tmux_session` from status payloads and removal of tmux identity/version fields from normal hello capabilities |
| [plan/neutral-terminal-wire-contract/phase-4-service-runtime-and-persistence-cleanup.md](./plan/neutral-terminal-wire-contract/phase-4-service-runtime-and-persistence-cleanup.md) | Runtime/schema phase covering removal of service-owned tmux session naming, cleanup of `tmuxSessionName` runtime state, and schema cleanup if no real consumers remain |
| [plan/native-terminal-session-manager/native-terminal-session-manager.spec.md](./plan/native-terminal-session-manager/native-terminal-session-manager.spec.md) | Folder spec for the phased tmux-replacement plan built on the `stem` PTY session manager design, sequencing the survival spike, `stem` crate, daemon+service cutover, client adoption, and deferred follow-ups |
| [plan/native-terminal-session-manager/implementation-spec.md](./plan/native-terminal-session-manager/implementation-spec.md) | Parent implementation spec for replacing tmux with `stem` and redesigning the terminal wire/tool contracts around typed events, with phase gates, impacted contracts, and contract-first rollout rules |
| [plan/native-terminal-session-manager/phase-0-holder-survival-spike-and-proto-draft.md](./plan/native-terminal-session-manager/phase-0-holder-survival-spike-and-proto-draft.md) | Gating phase covering the detached-holder survival matrix under launchd/systemd, the terminal emulator bake-off with a reusable fixture corpus, and the proposed `docs/proto.md` terminal contract revision |
| [plan/native-terminal-session-manager/phase-1-stem-crate.md](./plan/native-terminal-session-manager/phase-1-stem-crate.md) | Phase covering the `stem` crate itself: Cargo workspace conversion, dumb-holder/IPC/ring/registry modules, daemon-side emulator and OSC 133 semantic layer, and the daemon-free test suite with IPC version-skew CI |
| [plan/native-terminal-session-manager/phase-2-daemon-and-service-cutover.md](./plan/native-terminal-session-manager/phase-2-daemon-and-service-cutover.md) | Cutover phase deleting the tmux backend and `TerminalBackend` trait, rebuilding the daemon terminal runtime on `stem` events, finalizing the offset-only/`terminal_event` wire contract, and landing service event routing, the `terminal_command` table, and the `terminal.run` tool |
| [plan/native-terminal-session-manager/phase-3-web-mobile-and-install-cleanup.md](./plan/native-terminal-session-manager/phase-3-web-mobile-and-install-cleanup.md) | Client-adoption phase covering browser offset-based resume, event-driven terminal status UI, the mobile contract handoff, and removal of tmux from installer, doctor, and service templates |
| [plan/native-terminal-session-manager/phase-4-deferred-follow-ups.md](./plan/native-terminal-session-manager/phase-4-deferred-follow-ups.md) | Optional follow-ups: `bud term attach`/`peek` human escape hatch, command-block UX on the `terminal_command` substrate, `stem` crate extraction, and Windows/ConPTY |
| [plan/native-terminal-session-manager/validation-checklist.md](./plan/native-terminal-session-manager/validation-checklist.md) | Manual end-to-end verification checklist for the `stem` cutover: OSC 133 exit codes, TUI/REPL modes, restart/upgrade persistence and ring backfill, client resume behavior, tmux-less install, and regression sentinels |
| [plan/neutral-terminal-wire-contract/phase-5-validation-specs-and-rollout-cleanup.md](./plan/neutral-terminal-wire-contract/phase-5-validation-specs-and-rollout-cleanup.md) | Finalization phase covering automated/manual validation, protocol/spec updates, compatibility-shim retention decisions, and explicit diagnostics follow-up capture |
| [plan/neutral-terminal-wire-contract/progress-checklist.md](./plan/neutral-terminal-wire-contract/progress-checklist.md) | Running implementation checklist for the neutral terminal wire-contract cleanup |
| [plan/neutral-terminal-wire-contract/validation-checklist.md](./plan/neutral-terminal-wire-contract/validation-checklist.md) | Manual verification checklist for the neutral terminal wire-contract cleanup |
| [plan/revised-terminal-contract/implementation-spec.md](./plan/revised-terminal-contract/implementation-spec.md) | Breaking implementation plan for replacing the overloaded `terminal.run` / `terminal.capture` agent contract with separate shell execution, interactive input, and explicit observation tools |
| [plan/revised-terminal-contract/implementation-spec-follow-up.md](./plan/revised-terminal-contract/implementation-spec-follow-up.md) | Follow-up implementation plan for stabilizing the revised terminal contract, first around TUI input parity and delta-first observation, and now around a potential send-first simplification that removes `terminal.exec` entirely |
| [plan/service-layer-review-follow-up.md](./plan/service-layer-review-follow-up.md) | Initial summary follow-up captured immediately after the 2026-04-17 service review; superseded by the detailed phased plan under `plan/refactor-service/` |
| [plan/tool-timing/tool-timing.spec.md](./plan/tool-timing/tool-timing.spec.md) | Folder spec for the phased tool-timing rollout, centered on authoritative tool-call timestamps in canonical metadata and additive live stream timing for mobile tool compaction |
| [plan/tool-timing/implementation-spec.md](./plan/tool-timing/implementation-spec.md) | Parent implementation spec for adding canonical tool timing and additive `agent.tool_call` / `agent.tool_result` timestamp fields without introducing grouped backend rows |
| [plan/tool-timing/phase-1-service-timing-model-and-capture-boundaries.md](./plan/tool-timing/phase-1-service-timing-model-and-capture-boundaries.md) | Service-foundation phase covering authoritative timing capture boundaries and internal timing ownership in the agent loop |
| [plan/tool-timing/phase-2-canonical-metadata-and-agent-stream-rollout.md](./plan/tool-timing/phase-2-canonical-metadata-and-agent-stream-rollout.md) | Contract phase covering canonical tool metadata timing, additive live stream fields, and preservation of replay-safe tool `message.content` |
| [plan/tool-timing/phase-3-client-adoption-and-turn-aggregation-contract.md](./plan/tool-timing/phase-3-client-adoption-and-turn-aggregation-contract.md) | Consumer phase covering first-party type alignment, mobile grouping math, and the distinction between exact tool timing and approximate non-tool timing |
| [plan/tool-timing/phase-4-tests-docs-and-validation.md](./plan/tool-timing/phase-4-tests-docs-and-validation.md) | Finalization phase covering focused tests, protocol/spec updates, fixture/handoff alignment, and manual validation for tool timing |
| [plan/tool-timing/progress-checklist.md](./plan/tool-timing/progress-checklist.md) | Running implementation checklist for the tool-timing rollout |
| [plan/tool-timing/validation-checklist.md](./plan/tool-timing/validation-checklist.md) | Manual verification checklist for the tool-timing rollout |
| [plan/message-duration-metadata/message-duration-metadata.spec.md](./plan/message-duration-metadata/message-duration-metadata.spec.md) | Folder spec for the per-message duration metadata rollout, extending tool timing to reasoning and assistant artifacts without a turn table |
| [plan/message-duration-metadata/implementation-spec.md](./plan/message-duration-metadata/implementation-spec.md) | Parent implementation spec for standardizing `started_at`, `finished_at`, `duration_ms`, and `duration_source` across agent-created message metadata |
| [plan/message-duration-metadata/phase-1-contract-and-helper-foundation.md](./plan/message-duration-metadata/phase-1-contract-and-helper-foundation.md) | Foundation phase covering shared timing helpers, source labels, metadata serialization, and helper tests |
| [plan/message-duration-metadata/phase-2-tool-and-reasoning-metadata.md](./plan/message-duration-metadata/phase-2-tool-and-reasoning-metadata.md) | Persistence phase covering durable tool `turn_id`, tool `duration_source`, and reasoning `duration_ms` / `duration_source` metadata |
| [plan/message-duration-metadata/phase-3-assistant-timing-stream-and-persistence.md](./plan/message-duration-metadata/phase-3-assistant-timing-stream-and-persistence.md) | Assistant phase covering draft start tracking, live assistant timing events, and persisted assistant timing metadata |
| [plan/message-duration-metadata/phase-4-client-types-docs-and-validation.md](./plan/message-duration-metadata/phase-4-client-types-docs-and-validation.md) | Finalization phase covering protocol docs, service specs, web type alignment, mobile fixtures, and validation |
| [plan/message-duration-metadata/progress-checklist.md](./plan/message-duration-metadata/progress-checklist.md) | Running implementation checklist for the message-duration metadata rollout |
| [plan/message-duration-metadata/validation-checklist.md](./plan/message-duration-metadata/validation-checklist.md) | Manual and automated validation checklist for per-message duration metadata across live stream, runtime state, and persisted history |
| [plan/push-notifications/push-notifications.spec.md](./plan/push-notifications/push-notifications.spec.md) | Folder spec for the phased push-notifications rollout, covering owned endpoint registration, read-state-driven unseen semantics, thread attention summaries, outbox delivery, and future human-input prompt reuse |
| [plan/push-notifications/implementation-spec.md](./plan/push-notifications/implementation-spec.md) | Parent implementation spec for push notifications on unseen attention-worthy thread output, including thread-based badge semantics, APNs-first delivery, and phased rollout through read state, outbox, and future human-input triggers |
| [plan/terminal-send-refactor/terminal-send-refactor.spec.md](./plan/terminal-send-refactor/terminal-send-refactor.spec.md) | Folder spec for the phased `terminal.send` settled-by-default refactor, centered on output quiescence, partial-progress timeout results, and `terminal.observe(wait_for:"settled")` as the explicit longer-wait hatch |
| [plan/terminal-send-refactor/implementation-spec.md](./plan/terminal-send-refactor/implementation-spec.md) | Phased implementation plan for making `terminal.send` wait for output quiescence by default, reusing the existing `pipe-pane` watcher, keeping `capture-pane` at the edges, and collapsing most immediate send-plus-observe chains into a single send |
| [plan/send-tool-update/send-tool-update.spec.md](./plan/send-tool-update/send-tool-update.spec.md) | Folder spec for the phased model-facing `terminal.send` update from optional `text`/`submit` to explicit `command`, `raw_text`, and `key` gestures |
| [plan/send-tool-update/implementation-spec.md](./plan/send-tool-update/implementation-spec.md) | Implementation plan for cutting over the service agent contract, executor/result metadata, docs/tests/client rendering, and optional Bud wire cleanup for the new `terminal.send` gesture shape |
| [plan/send-tool-update/phase-1-agent-contract-and-parser-cutover.md](./plan/send-tool-update/phase-1-agent-contract-and-parser-cutover.md) | Phase 1 plan for changing the `terminal_send` JSON Schema, prompt guidance, directive types, model-runner parsing, effective args, and historical replay handling |
| [plan/send-tool-update/phase-2-executor-result-and-stream-clarity.md](./plan/send-tool-update/phase-2-executor-result-and-stream-clarity.md) | Phase 2 plan for mapping `command`/`raw_text`/`key` gestures to runtime input, updating pending-command tracking, send summaries, and explicit gesture result metadata |
| [plan/send-tool-update/phase-3-docs-tests-fixtures-and-client-rendering.md](./plan/send-tool-update/phase-3-docs-tests-fixtures-and-client-rendering.md) | Phase 3 plan for provider fixtures, first-party tool rendering, protocol/spec updates, automated tests, and manual validation |
| [plan/send-tool-update/phase-4-daemon-wire-cleanup-decision.md](./plan/send-tool-update/phase-4-daemon-wire-cleanup-decision.md) | Optional Phase 4 decision plan for keeping the current service-to-Bud `text`/`submit` adapter or replacing it with explicit daemon wire gestures and daemon-derived result metadata |
| [plan/send-tool-update/progress-checklist.md](./plan/send-tool-update/progress-checklist.md) | Running implementation checklist for the send-tool update |
| [plan/send-tool-update/validation-checklist.md](./plan/send-tool-update/validation-checklist.md) | Automated and manual validation checklist for the send-tool update |
| [plan/fix-send-keys-parse/fix-send-keys-parse.spec.md](./plan/fix-send-keys-parse/fix-send-keys-parse.spec.md) | Folder spec for the narrow daemon `tmux send-keys` parse fix, scoped to literal text that begins with option-shaped content such as markdown bullets |
| [plan/fix-send-keys-parse/implementation-spec.md](./plan/fix-send-keys-parse/implementation-spec.md) | Implementation plan for adding a tmux option terminator to daemon literal-text dispatch and covering leading-dash regression cases |
| [plan/fix-send-keys-parse/validation-checklist.md](./plan/fix-send-keys-parse/validation-checklist.md) | Validation checklist for leading-dash markdown sends, real tmux smoke coverage, and no-change service/protocol checks |
| [plan/client-id/implementation-spec.md](./plan/client-id/implementation-spec.md) | Phased implementation plan for adding stable UUIDv7 `client_id` values to messages, keeping `message_id` as the persisted row identifier, and threading the new identity through transcript reads, user writes, `/agent/state`, agent SSE, and first-party client reconciliation |
| [review/bud-daemon-multi-account-review.md](./review/bud-daemon-multi-account-review.md) | Review and workflow guide for non-`~/.bud` local multi-account testing, including copy/run helper script examples |
| [review/bud-daemon-modularization-review.md](./review/bud-daemon-modularization-review.md) | Full architecture review of the Rust Bud daemon, covering current correctness gaps, tmux coupling, backend-neutral terminal abstractions, and a staged refactor plan for splitting `bud/src/main.rs` without changing current behavior |
| [review/bud-daemon-production-binary-readiness.md](./review/bud-daemon-production-binary-readiness.md) | Production-readiness review for shipping the Rust daemon as a downloadable binary, covering installer/release gaps, tmux preflight, user-service recommendations, claim identifiers, OS support, and validation needs |
| [review/daemon-service-data-plane-web-proxy-review.md](./review/daemon-service-data-plane-web-proxy-review.md) | Review of the daemon-service data plane and durable web-proxy architecture, covering current browser-to-service-to-daemon flow, WebSocket/H2 carrier behavior, future QUIC/HTTP3 expectations, and gateway extraction boundaries |
| [review/message-streaming-and-message-ids-review.md](./review/message-streaming-and-message-ids-review.md) | Review of the current user/assistant/tool message lifecycle, when canonical message rows are persisted, how IDs reach the frontend, and how `/messages`, `/agent/state`, and agent SSE reconcile live draft state with durable transcript rows |
| [review/persist-model-prefs-branch-review.md](./review/persist-model-prefs-branch-review.md) | Current branch review for the thread model-preference persistence work, separating generated migration/doc/test line count from runtime implementation size and identifying cleanup items before merge |
| [review/send-message-client-id-idempotency-review.md](./review/send-message-client-id-idempotency-review.md) | Review of the iOS send-message retry assumptions around `client_id` idempotency, confirming the existing duplicate-message protection while identifying backend follow-up gaps around conflicting request bodies and inserted-but-not-started agent turns |
| [review/network-upgrade.md](./review/network-upgrade.md) | Review of the proposed daemon-networking upgrade from WebSocket-only transport to protobuf envelopes, HTTP/2 gRPC control/data fallback, optional QUIC data acceleration, and constrained WebSocket compatibility |
| [review/network-upgrade/current-branch-review.md](./review/network-upgrade/current-branch-review.md) | Current review of the active network-upgrade branch after the WebSocket-baseline pivot, covering landing blockers, implementation gaps, legacy cleanup, protocol debt, and open questions |
| [review/network-upgrade/cleanup-checklist.md](./review/network-upgrade/cleanup-checklist.md) | Cleanup checklist for landing the network-upgrade branch cleanly, including forward architecture, historical docs, rename candidates, implementation hardening, productization follow-ups, and spike retention |
| [review/review.spec.md](./review/review.spec.md) | Folder spec for review and audit notes, including architecture reviews and transport-migration analysis |
| [review/service-layer-implementation-review.md](./review/service-layer-implementation-review.md) | Full review of the current `service/` implementation, covering ownership-boundary regressions, provider/bootstrap gaps, terminal/runtime cancellation issues, legacy run overlap, and the recommended modularization sequence before a service refactor |
| [review/terminal-send-result-flow-review.md](./review/terminal-send-result-flow-review.md) | Review of the current model -> `terminal.send` -> result architecture, recommending a settled-first synchronous default so Bud waits locally for common shell/TUI work, returns latest delta on timeout, and keeps `terminal.observe` as the longer-wait escape hatch until true async callbacks exist |
| [research/research.spec.md](./research/research.spec.md) | Folder spec for current-state research notes that capture implementation findings before promotion to plan, debug, or design docs |
| [research/terminal-observation-long-waits.md](./research/terminal-observation-long-waits.md) | Research note on the current send/observe wait path, 30-second timeout defaults, output quiescence semantics, optimistic readiness, and post-dispatch quiescence timing for long-running TUIs |
| [debug/ds4-websocket-stream-limit-saturation.md](./debug/ds4-websocket-stream-limit-saturation.md) | Debug note reviewing the Bud-local ds4 over WebSocket stream-limit error, including single-turn hidden callers, per-Bud concurrency, WebSocket backlog risks, stream cleanup, timeout gaps, error-code semantics, and proposed fixes |
| [debug/anthropic-prompt-cache-not-used.md](./debug/anthropic-prompt-cache-not-used.md) | Debug note: Anthropic requests set no `cache_control` and report zero cache reads and writes, while OpenAI and ds4 requests are cached; found in agent-architecture phase 0, not yet fixed |
| [debug/streamdown-paragraph-animation-lag.md](./debug/streamdown-paragraph-animation-lag.md) | Debug note documenting why Streamdown's default word-level animation can lag behind fast assistant deltas and the follow-up no-stagger `blurIn` animation configuration |
| [debug/streamdown-code-block-line-collapse.md](./debug/streamdown-code-block-line-collapse.md) | Debug note documenting why Streamdown code blocks can collapse multiple highlighted lines into one visual line when Bud disables code line numbers |
| [debug/streamdown-code-block-rough-edges.md](./debug/streamdown-code-block-rough-edges.md) | Debug note documenting the scoped CSS fix that gives Streamdown code blocks a slightly rounded visible surface aligned with Mermaid and table rich blocks |
| [debug/service-refactor-phase-1-contract-bugs.md](./debug/service-refactor-phase-1-contract-bugs.md) | Debug note for Phase 1 of the service refactor, covering provider-less boot, shared enrollment-token hashing, legacy run-surface removal, and the Node REPL prompt-classification fix |
| [debug/service-refactor-phase-2-runtime-and-transport-split.md](./debug/service-refactor-phase-2-runtime-and-transport-split.md) | Debug note for the next service-refactor slice, covering terminal-runtime ownership extraction, pending terminal wait fast-fail behavior, and the route/gateway decomposition rationale |
| [debug/service-refactor-final-build-fixes.md](./debug/service-refactor-final-build-fixes.md) | Debug note capturing the final closure-pass `service` build failure, including the broken `TerminalObservationView` import and the unsafe websocket-readiness casts that had to be normalized at the gateway boundary before continuing to lint/build sign-off |
| [debug/service-refactor-phase-6-service-lint-recovery.md](./debug/service-refactor-phase-6-service-lint-recovery.md) | Debug note for the Phase 6 lint recovery pass, covering the TypeScript ESLint rule-ownership gap in `service/eslint.config.js`, the resulting false-positive `no-unused-vars` / `no-undef` failures on typed contract surfaces, and the narrow config fix used to restore a passing `service` lint baseline |
| [debug/service-refactor-phase-8-web-lint-recovery.md](./debug/service-refactor-phase-8-web-lint-recovery.md) | Debug note for the final frontend closure pass, covering the React Fast Refresh context-module violations, the small route-hook lint findings in `web`, and the structural split used to restore a clean `web` lint baseline before refactor closeout |
| [debug/web-thread-terminal-multi-tab-regression.md](./debug/web-thread-terminal-multi-tab-regression.md) | Debug note capturing the multi-tab trigger investigation, including the secondary shared terminal replay/recovery risk and why it was eventually demoted behind the broader same-origin transport explanation |
| [debug/web-same-browser-multi-tab-thread-regression.md](./debug/web-same-browser-multi-tab-thread-regression.md) | Debug note documenting the validated root cause for the post-closeout web regression: same-browser Vite-proxied fetch/SSE pressure under multi-tab load, not the context refactor or localStorage behavior |
| [debug/ios-local-oauth-client-provisioning-id-null.md](./debug/ios-local-oauth-client-provisioning-id-null.md) | Debug note documenting why the first run of `pnpm oauth:provision:ios-local` fails on a fresh database: the provisioning script omits the required `auth.oauthClient.id` primary key on insert |
| [debug/api-me-opaque-access-token.md](./debug/api-me-opaque-access-token.md) | Debug note documenting why `GET /api/me` returned `401 no token payload`: the token endpoint was allowed to mint opaque access tokens while Bud's bearer bootstrap path only accepted JWT API tokens |
| [debug/api-me-issuer-mismatch.md](./debug/api-me-issuer-mismatch.md) | Debug note documenting why `GET /api/me` can still fail after JWT token minting succeeds: the bearer verifier defaulted to the bare Better Auth origin instead of the mounted `/api/auth` issuer |
| [debug/staging-route-error-api-me-404-commit-review.md](./debug/staging-route-error-api-me-404-commit-review.md) | Debug note reviewing the current staging route error and local `/api/me/` 404 against the `1a64eac..HEAD` commit range, with follow-up findings around a Chrome-cached `308` from `/api/me` to `/api/me/`, local API topology drift, staging API front-door routing, and migration skew |
| [debug/local-https-oauth-jwks-verification.md](./debug/local-https-oauth-jwks-verification.md) | Debug note validating the local HTTPS `/api/me` 401 hypothesis: Node cannot fetch Caddy's mkcert JWKS URL without `NODE_EXTRA_CA_CERTS`, while the same JWKS path succeeds with the mkcert root or direct service HTTP |
| [debug/local-https-web-readiness-host-mismatch.md](./debug/local-https-web-readiness-host-mismatch.md) | Debug note documenting why `pnpm dev:https` could shut down a working HTTPS profile: the launcher probed Vite on `127.0.0.1:5173` while Caddy and the working browser path used `localhost:5173` |
| [debug/local-https-protected-resource-issuer-mismatch.md](./debug/local-https-protected-resource-issuer-mismatch.md) | Debug note documenting the local HTTPS semantic probe failure where protected-resource metadata advertised Better Auth's bare base URL instead of Bud's mounted OAuth issuer at `/api/auth` |
| [debug/ios-safari-localhost-wildcard-dns.md](./debug/ios-safari-localhost-wildcard-dns.md) | Debug note documenting why wildcard `.localhost` proxy endpoint hosts can fail before Caddy/TLS in iOS Simulator Safari and WKWebView, and why local HTTPS proxy hosts moved to dnsmasq-backed `*.bud-show.test` |
| [debug/ios-chat-agent-stream-no-frames.md](./debug/ios-chat-agent-stream-no-frames.md) | Debug note documenting the current hypotheses for the iOS chat streaming gap, including the real agent-SSE replay semantics, why restart-after-send is not obviously wrong, and the verification plan for `5173` proxy flushing vs per-connection delivery |
| [debug/auth-token-resource-body-cast-build-failure.md](./debug/auth-token-resource-body-cast-build-failure.md) | Debug note documenting why `pnpm --dir service build` currently fails in the Better Auth bridge: `injectDefaultTokenResource(...)` tries to treat broad `BodyInit` variants as plain objects even though `toWebRequest(...)` already normalizes form bodies before that helper runs |
| [debug/oauth-token-form-urlencoded-415.md](./debug/oauth-token-form-urlencoded-415.md) | Debug note documenting why local OAuth token exchange returned `415 Unsupported Media Type`: Fastify had no parser for `application/x-www-form-urlencoded` before the `/api/auth/*` bridge |
| [debug/openid-configuration-404.md](./debug/openid-configuration-404.md) | Debug note documenting why local OIDC discovery can return `404` on `GET /api/auth/.well-known/openid-configuration` and why the fix is to mount the OpenID metadata surface explicitly |
| [debug/post-claim-malformed-hello-frame.md](./debug/post-claim-malformed-hello-frame.md) | Debug note tracing why claim approval succeeds but the first `/ws` reconnect can fail with `Malformed hello frame` on a machine without `tmux` |
| [debug/render-blueprint-build-failures.md](./debug/render-blueprint-build-failures.md) | Debug note documenting the first Render Blueprint bring-up failures: the Blueprint invoked Corepack unnecessarily even though Render now ships native `pnpm`, and `bud-web` used the wrong root-relative `staticPublishPath` once `rootDir` was set |
| [debug/staging-ios-oauth-redirect-not-resuming.md](./debug/staging-ios-oauth-redirect-not-resuming.md) | Debug note documenting the staging iOS auth failure where hosted GitHub sign-in finishes in the browser but the OAuth flow lands on the staging homepage instead of resuming the native callback, plus the repo-side gaps around signed-flow validation, staging client provisioning, and trusted-client deployment config |
| [debug/staging-message-client-id-rollout-diagnostics.md](./debug/staging-message-client-id-rollout-diagnostics.md) | Debug note documenting the staging `message.client_id` rollout ambiguity, the deploy-time `db:migrate` vs rollout-time `db:push` mismatch, and the need for a direct inspection script before or after staging backfill |
| [debug/drizzle-migrations-out-of-sync-with-schema.md](./debug/drizzle-migrations-out-of-sync-with-schema.md) | Debug note documenting the current migration drift where the checked-in SQL chain lagged behind `service/src/db/schema.ts`, specifically missing `message.client_id` and the `terminal_session.tmux_session_name` removal, along with the safe catch-up migration plan |
| [debug/staging-false-bud-offline-terminal-503s.md](./debug/staging-false-bud-offline-terminal-503s.md) | Debug note documenting the current staging disconnect investigation, with the strongest hypothesis that stale WebSocket tracker cleanup in the service can make a still-connected Bud appear offline, plus the frontend/Cloudflare signals that amplify or accompany that state |
| [debug/offline-bud-message-persisted-without-agent-turn.md](./debug/offline-bud-message-persisted-without-agent-turn.md) | Debug note reviewing the offline-Bud message-send edge case where `POST /messages` persists a user row before agent startup proves terminal availability, then returns `machine_offline` without an agent `final` event |
| [debug/agent-stream-state-and-resume-implementation.md](./debug/agent-stream-state-and-resume-implementation.md) | Debug note documenting the stale attach replay problem, the split between durable transcript vs in-flight runtime state, and the implemented `/agent/state` plus bounded-resume fix direction |
| [debug/llm-output-text-and-reasoning-gaps.md](./debug/llm-output-text-and-reasoning-gaps.md) | Debug note reviewing OpenAI/Anthropic stream handling gaps, including live-only assistant text before tool calls, hidden reasoning output, provider ordering/multi-tool issues, and proposed transcript-contract fixes |
| [debug/agent-sse-stale-tab-reconnect-loop.md](./debug/agent-sse-stale-tab-reconnect-loop.md) | Debug note documenting the validated April 21, 2026 agent-SSE reconnect-loop diagnosis and fix: a single live hook instance could still flap noisily when Bud's manual stale-heartbeat reconnect logic overlapped with the browser's native `EventSource` reconnect behavior, and the resolution was to dedupe manual reconnect scheduling and gate stale-heartbeat escalation to truly open streams |
| [debug/agent-sse-resync-required-loop.md](./debug/agent-sse-resync-required-loop.md) | Debug note investigating repeated `Agent SSE attach requires resync` logs from an already-open tab, narrowing the issue to stale cursor retry behavior after bounded-resume misses and listing validation steps for native EventSource retry vs failed bootstrap refresh |
| [debug/serverresponse-maxlisteners-warning.md](./debug/serverresponse-maxlisteners-warning.md) | Debug note reviewing the service `ServerResponse` `MaxListenersExceededWarning`, narrowing the likely cause to repeated stream piping into one response, reproducing the `fastify-sse-v2` async-iterable warning shape, and outlining trace-first remediation |
| [debug/browser-terminal-input-leak.md](./debug/browser-terminal-input-leak.md) | Debug note documenting why raw xterm `onData` submission lets emulator-generated protocol bytes leak into the shared tmux session, and why the phase-1 fix belongs at the browser boundary |
| [debug/terminal-interrupt-correctness.md](./debug/terminal-interrupt-correctness.md) | Debug note documenting the current `terminal.interrupt` correctness gaps around premature REPL-context clearing, false-success dispatch reporting, and stale-history interrupt output reconstruction |
| [debug/remove-terminal-interrupt-cutover.md](./debug/remove-terminal-interrupt-cutover.md) | Debug note capturing the cutover rationale for removing the agent-facing `terminal.interrupt` tool, keeping browser Ctrl+C as an escape hatch, and collapsing onto the general `terminal.send` path |
| [debug/terminal-session-default-cwd.md](./debug/terminal-session-default-cwd.md) | Debug note tracing why tmux sessions currently start in `~` when `terminal_ensure` omits cwd for relocated Bud instances |
| [debug/codex-startup-latency-in-tmux-vs-local.md](./debug/codex-startup-latency-in-tmux-vs-local.md) | Debug note investigating why `codex` behaves differently in Bud's tmux session than in the user's normal local shell, including shell-mode/env divergence, the tmux-specific blocking update prompt, and the remaining browser-stream latency hypotheses |
| [debug/codex-two-second-delay-in-bud-daemon-path.md](./debug/codex-two-second-delay-in-bud-daemon-path.md) | Debug note focused on the exact Bud daemon/browser-terminal path behind the observed Codex startup gap, separating the REPL `terminal_ready` 2s timer from the raw `terminal.output` stream and narrowing the issue to a sparse, variable Codex-in-tmux startup path before the first substantial screen draw |
| [debug/terminal-send-observe-context-quality.md](./debug/terminal-send-observe-context-quality.md) | Debug note documenting the now-working Claude Code flow under the revised terminal contract, plus the remaining inefficiencies: `terminal.observe` replaying stale pane history and `terminal.send` returning too little semantic post-send context to avoid extra observes |
| [debug/terminal-send-settled-default-refactor.md](./debug/terminal-send-settled-default-refactor.md) | Debug note for the settled-by-default `terminal.send` implementation, covering the prior send-plus-observe inefficiency, the `pipe-pane`-backed quiescence approach, and the shipped timeout/partial-progress semantics |
| [debug/terminal-send-submit-omission.md](./debug/terminal-send-submit-omission.md) | Debug note investigating why provider calls that omit `terminal.send.submit` can type shell commands without pressing Enter, why `submitted` still reports true, and recommended prompt/schema/result hardening |
| [debug/send-keys-leading-dash.md](./debug/send-keys-leading-dash.md) | Debug note for the daemon `tmux send-keys` leading-dash literal failure, including the markdown bullet reproduction and `-l --` fix |
| [debug/neutral-terminal-wire-contract-gateway-transform-error.md](./debug/neutral-terminal-wire-contract-gateway-transform-error.md) | Debug note documenting the `tsx` transform failure introduced during the neutral terminal wire-contract rollout, where `service/src/ws/gateway.ts` left the `CapabilitiesSchema.transform(...)` call one `)` short and prevented `pnpm dev` from booting |
| [design/bud-base-dir-and-local-identity.md](./design/bud-base-dir-and-local-identity.md) | Proposal for launch-directory-based Bud base dirs, global-vs-local identity behavior, and the new `--base-dir` / `--local` UX model |
| [debug/browser-live-test-env-race.md](./debug/browser-live-test-env-race.md) | Debug note for intermittent `browser_launch_failed` (ENOENT) in the env-gated live browser suite: a unit test mutated `BUD_BROWSER_*` in the process environment while live fixtures launched; fixed by a pure override resolver |
| [design/browser-addon.md](./design/browser-addon.md) | Browser support as an opt-in daemon add-on: prefer an installed system Chrome/Chromium, managed Chromium download only as plan B, managed Node and helper under the base dir, `bud browser prepare/status/remove`, manifest-driven capability, and tracked Linux caveats |
| [design/self-serve-bud-install-command-and-local-mode.md](./design/self-serve-bud-install-command-and-local-mode.md) | First-principles design for the Bud rail install modal, one-time install tokens, generic `curl | sh` onboarding, and machine-wide vs local install behavior |
| [design/authentication-and-user-ownership.md](./design/authentication-and-user-ownership.md) | Production auth, OAuth, and user-ownership design |
| [design/backend-web-better-auth-oauth-provider-spec.md](./design/backend-web-better-auth-oauth-provider-spec.md) | Native mobile auth design review for turning Better Auth into an OAuth 2.1 / OIDC provider, including current blockers and open questions |
| [design/mobile-auth-logout-and-account-switch.md](./design/mobile-auth-logout-and-account-switch.md) | Design for the mobile logout and account-switch contract gap, validating the current hosted-session reuse behavior and defining the needed Bud-owned logout/switch-account semantics |
| [design/mobile-claim-redirect-handoff.md](./design/mobile-claim-redirect-handoff.md) | Design for returning hosted Bud claims back into the iOS app, covering login-resume parameter preservation, callback validation, and recommended post-claim thread ownership |
| [design/mobile-agent-stream-attach-semantics.md](./design/mobile-agent-stream-attach-semantics.md) | Design for separating passive thread-open semantics from reconnect replay, adding an explicit current-turn runtime bootstrap surface with opaque resume cursors, making cursorless agent-stream attach live-only, and constraining replay to bounded catch-up with explicit resync |
| [design/mobile-tool-call-timing-and-compaction.md](./design/mobile-tool-call-timing-and-compaction.md) | Design for keeping grouped mobile tool-summary rows client-side while adding authoritative tool timing to canonical message metadata and optional server-clock timestamps to live tool SSE events |
| [design/agent-message-work-duration-contract.md](./design/agent-message-work-duration-contract.md) | Design for standardizing per-message work-duration metadata so mobile clients can calculate grouped reasoning/tool/output durations without a turn table |
| [design/streaming-tool-call-assembly.md](./design/streaming-tool-call-assembly.md) | Draft design for streaming non-authoritative tool-call previews from `AgentModelRunner` to clients while preserving `agent.tool_call` as the final executable tool boundary |
| [design/mobile-chat-thread-first-backend-contract.md](./design/mobile-chat-thread-first-backend-contract.md) | Design for the first-pass mobile chat backend contract, keeping the existing Bud/thread/message route family while adopting a thread-first mobile list and documenting the required payload/stream cleanup |
| [design/ask-user-questions-tool-contract.md](./design/ask-user-questions-tool-contract.md) | Draft design for a model-facing `ask_user_questions` tool, including skippable form question types, client response payloads, structured tool-result replay, ownership rules, and human-input notification hooks |
| [design/follow-up-message-supersedes-ask-user-questions.md](./design/follow-up-message-supersedes-ask-user-questions.md) | Draft design for letting normal follow-up messages close pending `ask_user_questions` prompts as skipped, separating `waiting_for_user` from active loading UI, and making stale prompt recovery service-owned for web and mobile |
| [design/context-compaction.md](./design/context-compaction.md) | Draft design for durable service-owned model-context checkpoints that keep long-running threads under model context limits without changing the visible transcript |
| [design/conversation-context-budget-meter.md](./design/conversation-context-budget-meter.md) | Draft design for showing users remaining model-visible context before automatic compaction, using the same compaction threshold plus tiered token-counting estimates |
| [design/usable-context-window-and-output-reserve.md](./design/usable-context-window-and-output-reserve.md) | Draft design for separating provider hard context windows from Bud usable context caps, subtracting output reserves, and deriving compaction thresholds from usable input budget |
| [design/offline-bud-agent-turns.md](./design/offline-bud-agent-turns.md) | Design for treating Bud availability as an agent-turn environment so offline sends can still produce LLM-only assistant responses while Bud-specific terminal, proxy, file, and web-view tools are unavailable |
| [design/terminal-freshness-hints.md](./design/terminal-freshness-hints.md) | Implemented design for replacing default request-time terminal context sync with cheap terminal freshness hints, letting the model call `terminal.observe` only when current terminal state matters |
| [design/mobile-context-compaction-handoff.md](./design/mobile-context-compaction-handoff.md) | Mobile handoff for implementing context budget UI and automatic compaction stream markers without exposing checkpoint internals or changing the visible transcript |
| [design/llm-model-catalog-and-reasoning-controls.md](./design/llm-model-catalog-and-reasoning-controls.md) | Design sketch for centralizing Bud's LLM model catalog, making reasoning controls provider/model-specific, and planning the Opus 4.6/4.7 plus GPT-5.4/GPT-5.5 rollout |
| [design/model-preferences-and-thread-overrides.md](./design/model-preferences-and-thread-overrides.md) | Design for persisting model/reasoning selection at the thread level, defaulting new work to GPT-5.5 low, and recording effective model metadata on new turn messages |
| [design/local-ds4-llm-over-bud.md](./design/local-ds4-llm-over-bud.md) | Proposed path for exposing ds4 first as a direct local-dev provider, then as a Bud-advertised local LLM capability reachable through a narrow daemon data-plane stream |
| [design/message-client-id-and-stable-message-identity.md](./design/message-client-id-and-stable-message-identity.md) | Design for adding a UUIDv7 `client_id` to messages as a stable public/UI identity while retaining `message_id` as the persisted row identifier, and threading that new identity through `/messages`, `/agent/state`, and agent SSE payloads |
| [design/thread-title-generation-and-streaming.md](./design/thread-title-generation-and-streaming.md) | Design for generating a short thread title from the first user message, persisting it onto `thread.title`, and streaming title updates over the existing thread agent stream |
| [design/mobile-thread-title-stream-handoff.md](./design/mobile-thread-title-stream-handoff.md) | Mobile handoff for the new streamed thread-title update contract, covering the `thread.title` event, client reducer expectations, and recovery rules |
| [design/mobile-terminal-events-handoff.md](./design/mobile-terminal-events-handoff.md) | Mobile handoff for the proto `0.3` terminal surface after the stem cutover: terminal SSE event catalog (`terminal.output`/`terminal.event`/status/online-offline), offset-based resume rules (`from_offset`, `Last-Event-ID`), the snapshot-then-resume render flow, interrupt/history routes, browser-facing terminal tool arg shapes, and a §B validation section |
| [design/agent-sse-stale-cursor-recovery.md](./design/agent-sse-stale-cursor-recovery.md) | Design for fixing stale agent-SSE cursor retry loops after service restart or frontend HMR by adding client-owned bootstrap recovery when native EventSource retries reuse an invalid `after` cursor |
| [design/thread-message-timeline-ux-refresh.md](./design/thread-message-timeline-ux-refresh.md) | Draft design for the next-pass thread message UX work across web and iOS, covering latest-window pagination, bottom-follow scroll behavior, compact tool activity, and the backend changes required for true assistant text streaming |
| [design/ios-local-auth-backend-readiness.md](./design/ios-local-auth-backend-readiness.md) | Focused design for the remaining backend/web changes needed to hand the iOS team a real local OAuth client, public-origin auth bundle, and validation plan |
| [design/local-https-dev-bootstrap.md](./design/local-https-dev-bootstrap.md) | Proposal for reducing Caddy + mkcert local HTTPS configuration fatigue with an opt-in bootstrap that derives the mkcert root, injects `NODE_EXTRA_CA_CERTS` before Node starts, and preflights the public OAuth/JWKS origin |
| [design/render-deployment-review-and-topology-options.md](./design/render-deployment-review-and-topology-options.md) | Deployment review of the current web/service/Bud topology for a first production-like Render rollout, including current codebase gaps, Render-specific constraints, and cloud-agnostic infrastructure options |
| [design/release-artifact-hosting-r2-vs-s3.md](./design/release-artifact-hosting-r2-vs-s3.md) | Recommendation for hosting `https://get.bud.dev` installer and release artifacts on Cloudflare R2 behind a Worker, with AWS S3/CloudFront and Render tradeoffs |
| [design/web-app-overview-and-ios-feature-parity.md](./design/web-app-overview-and-ios-feature-parity.md) | High-level overview of the current web product and the recommended feature-complete iOS parity model, including Bud/thread/terminal UX translation guidance |
| [design/web-serving-preview-domain-architecture.md](./design/web-serving-preview-domain-architecture.md) | Architecture options and recommendation for production-grade localhost web serving through durable Bud-scoped proxied sites on a dedicated domain such as `bud.show`, including private owner auth, future sharing modes, local dev setup, wildcard host routing, WebSocket/HMR support, gateway extraction, and transport choices |
| [design/web-serving-productization-plan.md](./design/web-serving-productization-plan.md) | Productization plan and supersession note for evolving the original thread Web view spike into durable Bud-scoped proxied sites, including product routes, agent tools, UI state, private owner auth, and validation |
| [design/file-serving-user-initiated-viewer.md](./design/file-serving-user-initiated-viewer.md) | Web-first, mobile-compatible design for user-initiated host file viewing from clicked path references, building on the network-upgrade file-session foundation |
| [design/daemon-owned-file-path-resolution.md](./design/daemon-owned-file-path-resolution.md) | Target design for the narrow daemon-owned file path resolution slice, trying tmux `pane_current_path` before workspace-relative file opens while deferring absolute paths, search, and broader policy roots |
| [design/file-viewer-historic-cwd-preservation.md](./design/file-viewer-historic-cwd-preservation.md) | Design for preserving message-time path context so historic file links keep resolving after a thread switches projects or directories |
| [design/file-viewer-path-roots-and-thread-cwd.md](./design/file-viewer-path-roots-and-thread-cwd.md) | Superseded option-comparison design for file viewer path roots, retained for current implementation findings around workspace roots, terminal cwd, and service-side cwd risks |
| [design/terminal-session-lifecycle-and-thread-uniqueness.md](./design/terminal-session-lifecycle-and-thread-uniqueness.md) | Review of the current terminal session lifecycle, why the thread-id uniqueness bug predates the mobile-auth branch, and the recommended fix direction |
| [design/terminal-command-and-interaction-contract.md](./design/terminal-command-and-interaction-contract.md) | Design for separating shell command execution, interactive terminal input, and explicit observation so the model no longer encodes `\n` for shell commands and no longer treats post-exec capture as a normal follow-up |
| [design/terminal-send-confirmation-and-fast-observe.md](./design/terminal-send-confirmation-and-fast-observe.md) | Design for restoring send-plus-proof behavior to TUIs and REPLs by giving `terminal.send` a default fast post-send observation, replacing blind `screen_stable` waits with a `settled` model, and separating transport success from observed program response |
| [design/terminal-send-settled-by-default.md](./design/terminal-send-settled-by-default.md) | Design for simplifying the common agent path by making `terminal.send` wait for output quiescence by default, using pipe-pane activity as the primary settle detector, keeping capture-pane for baseline/final delta only, and reserving `terminal.observe` for longer waits and advanced cases |
| [design/terminal-send-command-raw-text-contract.md](./design/terminal-send-command-raw-text-contract.md) | Draft design for replacing model-facing `terminal.send` `text`/`submit` with mutually exclusive `command`, `raw_text`, and `key` gestures while initially preserving the current service-to-Bud wire shape |
| [design/terminal-delta-observation-and-minimal-tool-payloads.md](./design/terminal-delta-observation-and-minimal-tool-payloads.md) | Design for making `terminal.send` and default `terminal.observe` return additive deltas instead of replay-heavy snapshots, while keeping explicit full-screen/history modes and reducing the model-facing tool payload to success, readiness, and delta |
| [design/backend-neutral-terminal-wire-contract.md](./design/backend-neutral-terminal-wire-contract.md) | Design for removing tmux-specific leakage from the Bud↔service and service↔browser terminal contract, including `tmux_session`, tmux-shaped hello capabilities, a single-gesture `terminal.send` model with semantic keys, and service-owned tmux session naming |
| [design/terminal-grid-sync-and-predictive-echo.md](./design/terminal-grid-sync-and-predictive-echo.md) | Scoping draft for mosh-style live terminal UX on top of stem's authoritative daemon-side grid: damage-diff grid sync to dumb client renderers (eliminating byte-stream size/timing rendering races), predictive local echo with reconciliation, and per-client renderer positioning (web canvas now, libghostty for native later) |
| [design/native-terminal-session-manager.md](./design/native-terminal-session-manager.md) | High-level design and decision register for replacing tmux with a Bud-shipped PTY session manager (`stem`): dumb per-session holder processes for restart survival, daemon-side VT emulation, OSC 133 command lifecycle, mode-based TUI/REPL readiness, and a pre-release hard cutover that also redesigns the terminal wire/tool contracts around typed events (offset-only resume, `terminal_event`, `terminal.run` with exit codes) |
| [design/reconsidering-terminal-exec-vs-terminal-send.md](./design/reconsidering-terminal-exec-vs-terminal-send.md) | Design review of whether `terminal.exec` still earns a place in the model-facing contract, given its newline restriction, lack of real exit-code authority, and overlap with the now-working `terminal.send` path |
| [design/removing-terminal-interrupt-in-favor-of-terminal-send.md](./design/removing-terminal-interrupt-in-favor-of-terminal-send.md) | Design review of whether `terminal.interrupt` should be removed from the model-facing contract, arguing that interrupts belong on the general `terminal.send` path and that browser interrupt UX can survive as a thin wrapper over that same send surface |
| [plan/bud-agent-architecture/bud-agent-architecture.spec.md](./plan/bud-agent-architecture/bud-agent-architecture.spec.md) | Folder spec for the phased plan that turns Buds from claimed devices into portable agents with machine grants, many terminals per thread and skills |
| [plan/bud-agent-architecture/implementation-spec.md](./plan/bud-agent-architecture/implementation-spec.md) | Parent implementation spec: target model, phase table, cross-phase rules, risks and definition of done |
| [plan/bud-agent-architecture/phase-0-groundwork.md](./plan/bud-agent-architecture/phase-0-groundwork.md) | Groundwork phase: stale docs, a single thread-creation path, vestigial daemon fields, and provider-cache and mobile-doc verifications |
| [plan/bud-agent-architecture/phase-1-many-terminals.md](./plan/bud-agent-architecture/phase-1-many-terminals.md) | Phase covering several terminals per thread: handles, tool targeting, session-addressed REST/SSE and the web terminal switcher |
| [plan/bud-agent-architecture/phase-2-machine-and-bud-split.md](./plan/bud-agent-architecture/phase-2-machine-and-bud-split.md) | Phase covering the `bud` table split into `machine` and `bud`, grants, a Bud with no machine, per-machine agent environment, and the wire field rename |
| [plan/bud-agent-architecture/phase-3-threads-forks-clones-and-handoff.md](./plan/bud-agent-architecture/phase-3-threads-forks-clones-and-handoff.md) | Phase covering one creation path for new threads, forked threads and cloned Buds, cache-preserving forks, agent hand-off and messaging, and list visibility |
| [plan/bud-agent-architecture/phase-4-bud-content-and-skills.md](./plan/bud-agent-architecture/phase-4-bud-content-and-skills.md) | Scoped phase, pending a detailed design: `BUD.md`, git-backed Bud repository in a blob store, edit tool, reload at compaction, Bud page, instruction-only skills |
| [plan/bud-agent-architecture/phase-5-machine-mirror.md](./plan/bud-agent-architecture/phase-5-machine-mirror.md) | Scoped phase, pending a detailed design: one-way read-only mirror of a Bud's repository on its machines, readiness, and skills with scripts |
| [design/agents-machines-and-skills-overview.md](./design/agents-machines-and-skills-overview.md) | Draft overview and sequencing from today's device-scoped threads to agents with versioned definitions, skills and MCP: phase order, the first-run flow, per-phase blockers, direction decisions, cross-cutting concerns and open questions |
| [design/bud-as-agent-machines-and-terminals.md](./design/bud-as-agent-machines-and-terminals.md) | Draft design for many terminals per conversation, splitting today's `bud` into machine (daemon) and Bud (portable agent with one or more threads) with per-Bud machine grants, and one creation path for new threads, forked threads, cloned Buds and agent-started threads; includes a code audit of current blockers, decisions, debt to avoid and open questions |
| [render.yaml](./render.yaml) | Render Blueprint for the prototype staging deployment, declaring the separate `bud-web`, `bud-service`, and `bud-postgres` resources along with monorepo build boundaries (the web build fetches tags first so its baked build tag resolves), auth/env placeholders, and hosted web-view proxy env placeholders |
| [deploy/cloudflare/bud-front-door-worker.js](./deploy/cloudflare/bud-front-door-worker.js) | Cloudflare Worker module that forwards service-owned app paths and `*.bud.show` web-view proxy traffic to `bud-service` while preserving forwarded host/proto/port context and the proxy edge secret |
| [deploy/get-bud-dev/release-hosting.md](./deploy/get-bud-dev/release-hosting.md) | Handoff for publishing CI-generated Bud daemon archives and the stable manifest under `https://get.bud.dev` |
| [PR_SUMMARY.md](./PR_SUMMARY.md) | Current PR summary for reasoning messages and production iOS OAuth provisioning work |
| [RELEASE_FLOW_TESTING_NEXT_STEPS.md](./RELEASE_FLOW_TESTING_NEXT_STEPS.md) | Canary release, Cloudflare promotion, rollback, and clean-machine validation runbook |
| [DAEMON_INSTALLER_FOLLOW_UP_HANDOFF.md](./DAEMON_INSTALLER_FOLLOW_UP_HANDOFF.md) | Follow-up plan for remaining daemon-readiness and installer rollout items |
| [PROGRESS.md](./PROGRESS.md) | Development progress |
| [TODO.md](./TODO.md) | Pending tasks |
| [design/](./design/) | Design documents |

---

*Last updated: 2026-06-10*

## Bud-owned browser (Phases 1–2)

Agents load the [browser skill](service/src/agent/skills/browser/SKILL.md)
and run `bud browser exec` in the thread terminal on the default machine.
Threads have separate tabs in a shared persistent profile. The
[service broker](service/src/browser/browser.spec.md) checks ownership, the
machine grant, the active invocation and control before dispatch to the
[daemon runtime](bud/src/browser/browser.spec.md). Routine checks leave the
selected pane alone. For interactive help, `bud browser handoff` parks a
human-origin turn and reveals Browser. The user explicitly takes control.
Use a [web view](service/src/agent/skills/web-view/SKILL.md) to present a local
app directly. See [Phase 4](plan/skills-and-cli/phase-4-browser.md).

Phase 3k adds acknowledged Bud-level Stop/Reset, claim-bound profile quarantine and
graceful daemon shutdown. macOS native-store preflight is required; Linux persistent
runtime is unavailable pending secure-store validation. Exact tab/history restoration
is Phase 3l. See [shared-browser implementation and acceptance](./plan/bud-owned-browser/phase-3k-shared-persistent-browser.md).

Phase 3r makes browser support an opt-in add-on: the daemon stays light until
`bud browser prepare` writes `<base_dir>/browser/manifest.json`, preferring an
installed Google Chrome/Chromium and installing the pinned Chrome for Testing
only as plan B, with a managed Node runtime and the daemon-embedded helper under
`<base_dir>/browser/`. See [design](./design/browser-addon.md) and
[Phase 3r](./plan/bud-owned-browser/phase-3r-browser-addon.md).

## Agent-default browser control — 2026-09-28

The [agent-default implementation](plan/browser-agent-default/README.md) supersedes
sticky private pause and proof-based recovery. Explicit takeover creates one
owner/viewer/carrier-bound six-second override per Bud, renewed every two seconds.
Closing/backgrounding or losing the viewer ends it; reconnecting is passive.
Service DB identity and daemon monotonic deadlines fence stale human input.
Internal drain/cleanup blocks execution until acknowledged, without retaining
human authority or requiring manual Return. Help requests park only their task;
users can take control or redirect the agent through chat. Deploy migrations
0044–0047 and matching service/web/daemon/mobile as one coordinated change.


Backend/mobile performance now uses atomic opening-message admission, shared compact
message projections, bounded thread open/list reads, an owner-scoped list feed and
post-commit transcript publication. Migrations 0048/0049 and coordinated service/
web/mobile adoption are required; daemon protocol is unchanged. Single-instance
wake/replay remains a deployment constraint, not a permanent architecture promise.
See [mobile API handoff](plan/backend-mobile-performance/mobile-api-handoff.md).

## Skills and terminal CLI

The [implementation plan](plan/skills-and-cli/skills-and-cli.spec.md)
separates user presentation from background testing. Discovery leaves
the user's pane alone. A fresh browser handoff or a successful local open
matching the thread's attachment can present a view. The built-in
[web-view skill](service/src/agent/skills/web-view/SKILL.md) teaches safe
local previews with `bud web-view`.

[CLI v13](docs/proto.md#terminal-cli-v13) also supports `bud context` and
`bud receipt`. The daemon verifies the caller and the service binds its
shell to a granted machine and thread. Idle commands run at the gateway.
During a turn the worker applies the invocation's policy. Site disable
requires a live turn. Committed changes can present the current attachment
through the authenticated agent stream even when stdout is redirected.
During an active turn `bud browser exec` runs a script in the existing
browser workspace. Screenshots enter the terminal result as authorized
references. During a human turn, `bud browser handoff --reason "Sign in"`
can park the invocation until browser control returns. The worker commits
the wait and releases the lease together. Browser automation and handoff use the CLI.
Apply migrations 0091–0094 before upgrading the service, web client and daemon.

## Bud skill scripts

The service mirrors each Bud repository to its granted machines over the
[mirror v1 protocol](docs/proto.md#bud-repository-mirror-v1). A loaded skill
identifies one commit and terminal machine. Its scripts run as ordinary
terminal programs with the existing CLI authorization. The service remains
the source for edits and chat links. See [Phase 5](plan/skills-and-cli/phase-5-scripts.md)
for retention, shared-machine access, deployment and validation.

[Local editing](plan/skills-and-cli/phase-8c2-local-editing.md) uses
`bud content` to copy a held revision into a private writable checkout.
Review is local. Publication requires the originating terminal, a live
human or agent turn and an exact parent. A successful `edit` submits
changes only under the original turn and attachment. The service records
one attributed commit and the mirror distributes it asynchronously.

The [content skill](service/src/agent/skills/content/SKILL.md) guides
authoring. New chats and forks capture the published revision at creation.
A running thread refreshes its instructions and catalog on compaction.
`skill_load` reads the latest published instructions even offline. Wait for
the pinned revision to be ready on the chosen machine before running scripts.
Automations can read but cannot publish. See [8c.3](plan/skills-and-cli/phase-8c3-agent-integration.md)
for the coordinated CLI v13 upgrade and migration 0104.

## Bud access to personal data

[Phase 6a](plan/skills-and-cli/phase-6a-authorization.md) combines an account source switch,
account limits and an owner decision per Bud and source. [Phase 6b](plan/skills-and-cli/phase-6b-contacts.md) moves Contacts reads to
`bud contacts` during a running turn on a selected machine. [Phase 6c](plan/skills-and-cli/phase-6c-location.md)
adds `bud location` and `bud places`. Saving a place requires separate owner
consent and a human-origin turn. [Phase 6d](plan/skills-and-cli/phase-6d-health.md)
adds `bud health workouts` and `bud health sleep`. All three sources
require owner review for legacy grants. Apply migrations through 0104,
upgrade the service and workers together and restart the daemon with CLI v13.
App keys remain independent.
See [service policy](service/src/personal-data/personal-data.spec.md#bud-and-machine-consent).

## Standing app access

[Phase 6e](plan/skills-and-cli/phase-6e-applications.md) separates live Bud
permissions from approved web installations and jobs. The owner can review
permissions, revoke keys and inspect grouped requests in Data. Existing
sites, credentials and pending reviews survive migration 0100.

## Connected services and research

[CLI v13](docs/proto.md#terminal-cli-v13) moves new public research to
`bud web`. Google MCP is restricted to synthetic integration hosts.
Existing owner OAuth and human-chat Google tools remain active. Apply
migrations through 0104 before upgrading gateways and workers, then restart the daemon
and refresh web clients. See [Phase 7](plan/skills-and-cli/phase-7-integrations.md).

## Automation management

[Phase 8a](plan/skills-and-cli/phase-8-agent-operations.md) moves rule
management into the [automations skill](service/src/agent/skills/automations/SKILL.md).
The CLI requires a live human invocation. Only the owner can approve a
revision or existing-contact snapshot. An automated invocation waits
for an eligible online machine and uses the admitted thread's terminals.
The Automations page flags destinations with no machine grant.

## Delegation

[Phase 8b](plan/skills-and-cli/phase-8-agent-operations.md#8b--delegation)
moves inventory, thread start, send, wait and stop into the
[delegation skill](service/src/agent/skills/delegation/SKILL.md).
A granted terminal during a running human or agent turn can use
`bud thread`. The service commits each command and receipt together.
A registered wait ends the turn after the step and delivers an attributed
message later. Existing fork and tool transcripts remain readable.
