# AGENTS.md

> How we (humans + code assistants) operate in this codebase while building Bud.
> This document complements the **architectural source of truth**: [`bud.spec.md`](./bud.spec.md).

---

## 0) Project Overview

Bud is a **device-agent platform** enabling AI-assisted terminal access and command execution across remote machines. A **Bud** is an agent the user talks to; a **machine** is a device running the daemon. A Bud uses machines through grants and can exist with none. The system has three tiers:

- **Bud Daemon** (`/bud`): Rust CLI that runs on a machine, connects to the backend via WebSocket and manages persistent PTY terminal sessions via the `stem` crate (detached holder processes).
- **Service** (`/service`): Node.js/Fastify backend with REST + SSE to the web, WebSocket to buds, and LLM integration via OpenAI Responses API.
- **Web UI** (`/web`): React + Vite chat interface with real-time terminal streaming via xterm.js.

**Core Concepts**:
- **Buds and Machines**: `bud_id` always means the agent Bud; `machine_id` always means a device. A thread belongs to a Bud and reaches a machine only through that Bud's grant (`bud_machine`); one grant is the Bud's default machine. On the daemon wire the id is `machine_id`; daemons released before the rename send `bud_id`, which the service still accepts.
- **Thread-Scoped Sessions**: Each conversation thread owns its terminals, enabling parallel workstreams without state collision. A thread has one default terminal (opened on first use) and can open more, each named by a handle (`t1`, `t2`, …).
- **Persistent Terminals**: `stem` holder-backed sessions survive network disconnects AND daemon restarts, maintaining state across agent interactions.
- **Terminal Facts**: OSC 133 shell integration yields exact command lifecycle (real exit codes); VT-emulator damage tracking yields TUI settling; sessions carry typed mode/integration facts instead of readiness guesses.

For full architectural details, see [`bud.spec.md`](./bud.spec.md).

### Development stage and design defaults

Bud is pre-launch software under active development. We control the deployed
service, web/mobile clients, and daemon machines, including the environment
called production. Assume coordinated upgrades are feasible; do not assume an
unmanaged fleet of old clients that must be supported indefinitely.

Prefer the simplest complete implementation for the current product. Breaking
changes, explicit migrations, model replacements, and coordinated restarts are
acceptable development strategies. Do not add legacy aliases, compatibility
flags, dual execution paths, prolonged deprecation periods, or staged rollout
machinery solely for hypothetical external users. Add compatibility when a
concrete current dependency needs it, and explain that dependency.

Document affected components and necessary upgrade/migration steps. Development
status does not waive authentication, ownership, permissions, data integrity,
or the existing authorization requirements for deployments and destructive
operations. Revisit this policy before a stable public launch.

---

## 1) Spec Documentation System

The codebase uses a **hierarchical spec documentation system** to maintain high-level understanding while enabling rapid development. This is critical for AI agents working on the codebase.

### 1.1) Spec File Structure

Every folder with source files has a `folder-name.spec.md` file that summarizes:
- Folder purpose and responsibilities
- File descriptions and key exports
- Subfolder references (linking to child specs)
- Dependencies and imports
- TODOs and technical debt

```
bud/
├── bud.spec.md              # Root project spec (source of truth)
├── bud/
│   ├── bud.spec.md          # Rust daemon spec
│   └── src/src.spec.md      # Source code details
├── service/
│   ├── service.spec.md      # Backend spec
│   └── src/
│       ├── src.spec.md      # Source overview
│       ├── agent/agent.spec.md
│       ├── db/db.spec.md
│       ├── routes/routes.spec.md
│       └── ...
└── web/
    ├── web.spec.md          # Frontend spec
    └── src/
        ├── src.spec.md
        ├── components/components.spec.md
        └── ...
```

**Total**: 29 spec files organized leaf-to-root.

### 1.2) When to Update Specs

**You MUST update the relevant spec file(s) when you:**

| Change Type | Spec Update Required |
|-------------|---------------------|
| Add a new file | Update parent folder's spec with file description |
| Delete a file | Remove from parent folder's spec |
| Add a new folder | Create new `folder-name.spec.md`, update parent spec |
| Change a file's purpose/API | Update file description in spec |
| Add/change dependencies | Update Dependencies section |
| Add/fix technical debt | Update TODOs section (add or remove `SPEC:TODO` markers) |
| Change architecture/flow | Update relevant spec diagrams and descriptions |

### 1.3) Spec Markers

Use these HTML comment markers for items needing attention:

| Marker | Usage |
|--------|-------|
| `<!-- SPEC:TODO -->` | Technical debt, incomplete features, known issues |
| `<!-- SPEC:UNKNOWN -->` | Reference to undocumented code (for later review) |
| `<!-- SPEC:VERIFY -->` | Assumptions that should be validated |

Find all markers:
```bash
grep -rn "SPEC:\(UNKNOWN\|TODO\|VERIFY\)" --include="*.spec.md" bud service web
```

### 1.4) Why Specs Matter

- **Context for AI**: Specs give agents high-level understanding without reading thousands of lines
- **Change tracking**: When modifying code, specs document what changed and why
- **Consistency**: Prevents drift between code and documentation
- **Onboarding**: New contributors (human or AI) can understand the system quickly

---

## 2) Repo Layout

| Path | Purpose | Language/Frameworks |
|------|---------|---------------------|
| `bud/` | Device agent (Rust daemon + `stem` terminal crate) | Rust, Tokio, tokio-tungstenite, alacritty_terminal |
| `service/` | Backend API + Agent + WS gateway | Node.js, Fastify, Drizzle ORM, PostgreSQL |
| `web/` | Web UI (chat, terminal streaming) | React 19, Vite, TanStack Router, xterm.js |
| `docs/` | Protocol and design docs | Markdown |
| `plan/` | Work plans for larger tasks | Markdown (see template) |
| `debug/` | Debug notes for issues/bugs | Markdown (see template) |
| `design/` | Design documents | Markdown |

**Key Files**:
- [`bud.spec.md`](./bud.spec.md) — Architectural source of truth
- [`AGENTS.md`](./AGENTS.md) — This file (operating procedures)
- [`docs/proto.md`](./docs/proto.md) — Wire protocol specification
- [`plan/spec-documentation-plan.md`](./plan/spec-documentation-plan.md) — Spec system tracking

---

## 3) Operating Rules

### 3.1) Read specs first

Before modifying any folder, **read its spec file**:
```bash
cat service/src/agent/agent.spec.md  # Before touching agent code
```

This gives you context on:
- What the code does and why
- What files exist and their purposes
- Known issues and technical debt
- Dependencies and contracts

### 3.2) Plan first for larger tasks

Before writing significant code, create a markdown plan in `plan/`:
- Link to the relevant spec files
- Identify which specs will need updates
- Keep scope traceable to project goals

### 3.3) Write a debug note before fixing issues

Create a note in `debug/` that captures:
- Environment and reproduction steps
- Logs and observations
- Hypotheses and proposed fix

### 3.4) Always read files in full

Do **not** rely on partial snippets. Open and read **entire files** before analyzing or editing. If tooling limits prevent this, ask for the full content.

### 3.5) Investigate and fix build/run failures

Capture the exact command and error output, investigate the cause, and continue with appropriate fixes and validation. Ask for human input only when progress requires missing information or authorization.

### 3.6) Protocol/schema changes require docs

If you change:
- Bud↔Service WebSocket messages: Update `/docs/proto.md`
- SSE event shapes: Update `/docs/proto.md`
- Database schema: Update `service/src/db/schema.ts`, run `pnpm db:push`, generate checked-in Drizzle migrations for deployable changes via `pnpm db:generate`, update `service/src/db/db.spec.md`, and update `service/drizzle/migrations/migrations.spec.md`

### 3.7) Define ownership before adding browser-facing features

Before adding or changing any browser-facing route, SSE stream, loader, or DB-backed UI feature, explicitly identify:
- who owns the resource (`bud`, `machine`, `thread`, `message`, `run`, `terminal_session`, etc.)
- how the acting viewer is resolved
- where authorization happens before data is read, written, or streamed
- which rows must be stamped with `created_by_user_id` or acting `user_id`

Do not add "temporary" global reads for convenience. The prototype-era assumption that authenticated data can be globally visible is no longer valid.

### 3.8) Commits, PRs, and merges require express user intent

Never commit, push, open a PR, or merge on your own initiative. Each of
those is a separate decision the user makes explicitly ("commit this",
"open a PR", "merge it"); approval for one does not extend to the next, and
approval in one task does not carry over to the following one.

Between those moments, keep iterating in the working tree. In particular,
**do not commit each step of a design or copy iteration** — tweak, build,
let the user look, adjust again, and only commit when the user says the
result is settled. Squash-on-merge does not make per-step commits free: a
branch of "3px → 2px", "gray → accent", "accent → gray" commits is noise in
review, in `git log` on the branch, and in the PR page (PR #99 accumulated
64 such commits while iterating on simple styling).

When the user does ask to commit, prefer one commit per coherent change
with a message that describes the settled result, not the path taken.

Every PR description must report code lines added, deleted, and net change.
Count application code and executable developer tooling; exclude test code and
test helpers, Markdown/docs, configuration, package manifests, lockfiles,
generated artifacts, fixtures/snapshots, and other non-code files. Classify by purpose rather than
extension (a TypeScript configuration file is still config).

Calculate counts from the full PR diff against its base and refresh them when
updating the PR. Label the result as code-only; separate non-code totals are not
required. For example: `Code changes: +165 / -2 lines (net +163).`

---

### 3.9) Investigating what a phone did: device diagnostics

Phones that share diagnostics upload their diagnostics journal to `device_diagnostic_entry`
(launches in `device_diagnostic_launch`). For anything that happened on a device (uploads,
geofences, background wakes, sync stalls), start with:

```bash
pnpm --dir service db:diagnostics --owner <email or user id> --summary --since 12:00
pnpm --dir service db:diagnostics --owner <…> --since "2026-11-06 12:00" --until 14:40 [--area upload]
pnpm --dir service db:diagnostics --owner <…> --errors
pnpm --dir service db:diagnostics --owner <…> --batch <batch id>   # phone entries + what the service stored
```

Entries join `data_event` by `batch_id` and event IDs (`fields @> '{"batch": "…"}'`). Event
names, areas and fields are documented in bud-mobile's `LOGGING.md`; the contract is in
[`service/src/personal-data/personal-data.spec.md`](./service/src/personal-data/personal-data.spec.md)
("Device diagnostics").

## 4) Core Contracts (Do Not Break)

### 4.1) Wire Protocol (WebSocket)

- Every frame includes: `type`, `proto`, `message_id`, `sent_at`, `extensions:{}`
- `hello` includes `capabilities` object
- Terminal sessions use `proto: "0.3"` with thread-scoped session IDs
- Daemon chunks output ≤ **16 KB**, addressed by absolute `byte_offset` (monotonic, never resets across daemon restarts; `(session_id, byte_offset)` is the idempotency key)

### 4.2) Terminal Session Model

Sessions are **thread-scoped**. A thread can hold several terminals (up to 8), each named by a per-thread handle (`t1`, `t2`, …) that is never reused; one is the default, used when a tool call names none, and it opens on first use. Each terminal follows this lifecycle:

```
pending → creating → ready ↔ active → idle → closed
                       ↓ (holder gone)        ↑
                      lost ── restart → pending
                        └──── close ──────────┘
```

- A terminal whose holder process is gone (its machine restarted, or the holder was killed) is `lost`: the row stays open and keeps its handle, default status and stored output, and it still counts toward the limit. It leaves `lost` only by an explicit restart (`TerminalSessionManager.restartTerminal`, a new shell in the same session) or a close. The service never starts a shell for a terminal that has had one except through that restart: `terminal_ensure` carries `mode: "start"` only for a first start or a restart, and the daemon answers anything else for a session with no holder with `terminal_status` `lost`
- Closing a terminal is durable: the row is closed and a pending close recorded in one transaction, the close is resent on every reconnect of its machine, and it is cleared only when the daemon confirms the holder process is gone (`terminal_status` `closed` with `info.close_confirmed`)
- Sessions persist across reconnects AND daemon restarts (`stem` holder processes: detached PTY holders with file-backed output rings). They do not persist across a machine restart; the session directory and its output ring do, so a restarted terminal continues the same byte offsets
- Session IDs are service-owned ULIDs (`sess_<ULID>`); REST and SSE address a terminal as `/api/threads/:thread_id/terminals/:session_id/…`, and every terminal row is created by one operation (`TerminalSessionStore.openTerminal`)
- Output stored in `terminal_session_output` with byte offsets; command lifecycle stored in `terminal_command` (ULID ids, exit codes, output byte ranges)

### 4.3) Agent Tools

The LLM agent has these tools (defined in `service/src/agent/`):

| Tool | Purpose |
|------|---------|
| `terminal_send` | Send input to the thread terminal: the one way to run shell commands and drive interactive programs. Exactly one of `text` (presses Enter by default; `submit:false` to compose) or a semantic `key` (`ctrl+c`, `enter`, `up`, …). At a shell prompt the result carries the **real exit code**, duration, and output; inside a running program it carries the screen delta. Non-zero exit is a normal result; a long command reports still-running, never a fabricated failure |
| `terminal_observe` | Inspect the emulator-backed screen (`delta`/`screen`/`history`) without sending input |
| `terminal_wait` | Wait until the terminal needs attention (command finished, prompt returned, or output settled), then return what changed. The service owns the wait budget |
| `terminal_open` / `terminal_close` / `terminal_list` | Open another terminal in the thread (`cwd?`, `label?`; returns its handle), close one by handle, list the open ones |
| `thread_start` | Start a new thread with a task: on this Bud (fresh, or `context: "fork"` to inherit this conversation), another existing Bud, a `"clone"` of this Bud, or a `"new"` Bud with machines taken from this one's grants. Returns the thread and invocation ids; does not wait |
| `thread_send` | Send a message to another thread of the same owner as attributed input, or to a Bud to start a thread there. A busy thread reads it at its next turn boundary |
| `thread_wait` | Have the results of work on other threads (up to 8; `until: "all"` by default, or `"first"`) delivered to this thread as one message. Returns the results at once if they are ready; otherwise it ends the turn after the current step, and the delivery starts a new turn. The user's messages in between are ordinary turns. Failed, stopped and deleted work counts as finished |
| `thread_stop` | Stop another thread of the same owner, as the Stop button does (and the threads it started with `stop_with_me`), and interrupt (ctrl+c) any command still running in their terminals; a wait on it reports it as canceled |
| `bud_list` | The owner's Buds with their machines and recent listed threads |
| `bud_read` | List or read the Bud's own files at the current or a specified commit. Returns `machine_path` and `on_machine` and works without a machine |
| `skill_load` | Load the Bud's latest skill or a built-in by name. For a Bud skill, `terminal?` selects the thread terminal. Check `ready` and use the pinned `root` there. Instructions and `machine_path` remain available offline |
| `bud_apply_patch` | Change the Bud's own files with an `apply_patch`-style patch, saved as a commit attributed to the thread, invocation and call. Returns changed paths with `machine_path` and mirror state. Reload a changed skill before running it. A patch that does not apply returns the current text. Not offered to automation runs. New threads see the change at once; running threads at their next compaction |

`terminal_send`, `terminal_observe` and `terminal_wait` take an optional `terminal` handle; omitted means the thread's default terminal. Every result carries `terminal_handle` and `terminal_session_id`, and an unknown or closed handle is a normal tool error that lists the open terminals.

A lost terminal (§4.2) is listed by `terminal_list` with `state: "lost"` and `lost_reason`. `terminal_send` to one starts a new shell in its place and **does not send the input**: the result is a failure (`ok: false`, `code: "TERMINAL_RESTARTED"`) that says nothing was typed and that running programs and shell state are gone. `terminal_observe` and `terminal_wait` on one start nothing and fail with `code: "TERMINAL_LOST"`.

The terminal tools are defined in `service/src/agent/tool-definitions.ts`, alongside the consent tools. Load `automations` to manage rules with `bud automation` in a human turn. Activation and existing contacts each require owner review. Load `web-view` for local previews or `browser` for interactive browsing. Use `bud web-view` or `bud browser` in the granted default machine's terminal during an active turn. Request user assistance with `bud browser handoff`. Load `contacts`, `location`, `places` or `health` for the corresponding `bud` commands on an approved machine during a running turn. Saving places also requires separate permission and is unavailable to automations. Retired tool names remain in transcripts.

**Retired**: `shell.run`, `terminal.exec`, `terminal.run`, the dotted `terminal.send` / `terminal.observe` names, and `wait_for` mode selection.

### 4.4) Terminal Facts (replaces readiness detection)

The daemon reports typed facts via `terminal_event` — there are no confidence scores. Sessions are classified into modes:

- `shell` — OSC 133-integrated shell; command lifecycle is exact
- `tui` — alternate screen active (vim, htop, …); "done" = damage-quiet `settled`
- `repl` — line-based REPL matched by the prompt registry
- `unknown` — no signals; heuristic settling only (honest fallback)

`integration` ∈ `osc133` (shell hooks active) | `sentinel` (exit codes via wrapped commands) | `none`. Agents branch on mode and exit codes, not readiness guesses.

### 4.5) Data Model Invariants

- Include `tenant_id` and `created_by_user_id` in new tables (nullable for now)
- Use ULIDs for IDs where possible
- Terminal output stored with `(session_id, byte_offset)` for efficient streaming

### 4.6) Ownership And Permission Boundaries

Bud is now an authenticated, user-scoped system. Treat these as hard contracts:

- Every browser-facing Bud/thread/run/message/terminal read must be scoped to the authenticated viewer.
- List endpoints must filter by owner in SQL. Do not fetch globally and filter in memory.
- Resource lookups must resolve through ownership-aware helpers such as `getAuthorizedBud(...)`, `getAuthorizedMachine(...)` and `getAuthorizedThread(...)`.
- Wherever a thread touches a machine (terminal, file, proxy, web view, browser, local model), check the grant through `service/src/machines/grants.ts` (`getThreadMachine` / `threadMayUseMachine`), on each request.
- `401` is for unauthenticated browser requests only. If a signed-in user asks for another user's resource, return `404`.
- SSE and stream endpoints must authorize before attaching listeners or replaying buffered events.
- Terminal history/output reads must follow the same ownership rules as normal REST reads.

Row stamping rules:
- `machine.created_by_user_id` is set from the approving human during device claim and is never null.
- `bud.created_by_user_id` is set when the Bud is created and is never null.
- `bud_machine.created_by_user_id` must equal both the Bud's and the machine's owner (composite foreign keys).
- `thread.created_by_user_id` is set when the thread is created.
- `message.created_by_user_id` is set for user, assistant, tool, and system messages.
- `run.created_by_user_id` is set from the owning thread or acting user.
- `run.canceled_by_user_id` is set when a human-triggered cancel path is added or updated.
- A change to a Bud's content is a commit attributed by the service: to the thread, invocation and tool call for the Bud's own edit, or to the acting user for an edit in the product. No person's name or email goes into a commit.
- A thread or Bud an agent creates is stamped with the creating thread's owner and `created_by_thread_id`. An input an agent sends to another thread is stamped with that owner and attributed to the sending thread and Bud in message metadata, written by the service at admission and never taken from model text. A `thread_wait` delivery is such an input, written by the service in the transaction that finishes the awaited work and attributed to a target thread.
- `terminal_session.created_by_user_id` is set from the owning thread/user.
- `terminal_session_input_log.user_id` is set for human-originated terminal input.

Ownership inheritance rules:
- Bud ownership is the root for browser-visible Bud inventory; machine ownership is the root for the machine inventory.
- Thread ownership must match the owning Bud user in the current single-user-per-Bud model.
- A thread may use a machine only when its Bud holds a grant to it. Owning the machine is not enough.
- Assistant/tool/system messages inherit the thread owner unless a future collaboration model changes this explicitly.
- Terminal sessions inherit thread ownership.
- A thread's agent may start, message and wait on threads and Buds of the same owner only, resolved in SQL on every call.
- A Bud's content (`BUD.md` and skills) belongs to the Bud. An agent reaches only the content of its own thread's Bud, resolved from the thread for the thread's owner on every call and never named by the model. Browser routes resolve the Bud with `getAuthorizedBud` before any content is read. Every change, by the Bud or by its owner, goes through `BudContentChanges` (`service/src/bud-content/accept.ts`), which resolves the Bud for the owner itself.
- A thread started by an agent is a normal thread. Its origin (`created_by_thread_id`, `forked_from_thread_id`) and `listed` are attributes; no behaviour branches on how a thread or Bud was made.
- Shared-Bud ACLs and multi-user collaboration are out of scope unless a design doc explicitly introduces them.

Implementation guardrails:
- Never trust raw `bud_id`, `machine_id`, `thread_id`, or `session_id` from the client without re-resolving ownership on the server.
- When adding a new browser-facing table, decide whether it needs `created_by_user_id`, `tenant_id`, or both before shipping.
- When adding a new write path, verify both authorization and owner stamping in the same change.
- When adding a new read/stream path, add the corresponding multi-user validation item to the auth checklist in `plan/init-auth/validation-checklist.md`.

### 4.7) Coordinated service and client upgrades

The service auto-deploys from `main` on merge; daemon and mobile upgrades are
separate steps. For cross-tier changes, state the required versions, deployment
order, and any restart or migration in the PR/design doc. Prefer a coordinated
upgrade when it avoids unnecessary compatibility code. Do not require every
old/new pairing to work unless a current deployment constraint calls for it.

When mixed versions must coexist during the actual rollout, use the smallest
needed bridge: a capability gate, tolerant response parsing, or a service-side
implementation. If a pairing is unsupported, identify it and make the failure
clear; avoid silent misexecution, duplicate actions, or corrupted sessions.
Remove temporary bridges once the controlled deployment has upgraded.

Existing capability negotiation remains part of the current protocol; change
or remove it deliberately with corresponding implementation and documentation
updates. This policy changes the default design assumption, not deployed code.

---

## 5) Task Templates

### `plan/` Template

```markdown
# Plan: <short-title>

## Context
- Link to issue(s):
- Related spec files:

## Objective
- Desired outcome and acceptance criteria.

## Design / Approach
- Summary of changes (APIs, protocol, data model).
- Risks and mitigations.

## Spec Files to Update
- [ ] List each spec file that will need changes

## Impacted Contracts
- [ ] WSS protocol
- [ ] SSE events
- [ ] DB schema (`pnpm db:push` + checked-in migration if deployable)
- [ ] Agent tools
- [ ] Web UI

## Test Plan
- Unit/Integration/E2E outline.

## Rollout
- Migration steps if any.
- Docs to update.
```

### `debug/` Template

```markdown
# Debug: <short-title>

## Environment
- OS / arch / versions
- DB connection style
- LLM mode (real/mocked)

## Repro Steps
1. …

## Observed
- Logs, screenshots, traces

## Expected
- What should have happened

## Hypotheses
- Root cause candidates

## Proposed Fix
- Minimal patch outline
- Spec files affected
```

---

## 6) Build & Run

> Minimal guidance. If commands fail, capture the **exact error** in `debug/`, investigate, and continue with fixes and validation.

- **Bud**: `cargo build` / `cargo run` (Rust stable)
- **Service**: `pnpm install && pnpm dev` (requires PostgreSQL)
- **Web**: `pnpm install && pnpm dev` (Vite dev server)

### 6.0) Run package-local scripts from the package dir

When running `pnpm` scripts or commands that rely on package-local dev dependencies such as `tsx`, run them from the owning package directory or use `pnpm --dir`.

Examples:

```bash
cd service && pnpm test
pnpm --dir /Users/adam/bud/service exec node --import tsx --test src/runtime/agent-runtime-state.test.ts src/runtime/event-bus.test.ts
```

Do **not** assume repo-root `node --import tsx ...` can resolve package-local dependencies for `service/` or `web/`.

Full setup in each subproject's README or spec file.

### 6.1) Database Schema Changes (Drizzle)

This project uses a mixed Drizzle workflow:
- local development uses **`drizzle-kit push`** (`pnpm db:push`)
- staging uses **`drizzle-kit migrate`** (`pnpm db:migrate`)

For any branch intended for staging or deploy, **`db:push` is not enough**.

**Workflow for schema changes:**

1. Edit `service/src/db/schema.ts` (source of truth)
2. Run `pnpm db:push` from `service/` for local development
3. Review the SQL Drizzle proposes and apply it locally
4. Run `pnpm db:generate` from `service/` unless the schema change is explicitly SQL-no-op
5. Review the generated migration SQL and metadata in `service/drizzle/migrations/`
6. Verify the migration covers every new or changed table, column, index, constraint, and foreign key
7. Update `service/src/db/db.spec.md` and `service/drizzle/migrations/migrations.spec.md` if needed
8. Mention the migration filename in PR and deploy handoff docs

**Commands (run from `service/`):**

```bash
pnpm db:push             # Apply schema.ts changes locally
pnpm db:generate         # Generate checked-in migration files from schema.ts changes
pnpm db:migrate          # Apply checked-in migrations in staging/deployed envs
pnpm db:studio           # Open Drizzle Studio (database browser)
```

**Do NOT:**
- Manually edit `drizzle/migrations/meta/_journal.json`
- Treat checked-in migrations as optional for deployable schema changes
- Assume staging can use `db:push`

See `debug/drizzle-migration-not-applied.md` for context on this decision.

---

## 7) Code Conventions

- **Rust**: `rustfmt`, `clippy`. Async with Tokio; avoid blocking.
- **TypeScript**: Strict mode, ESLint/Prettier. Pino for structured logs.
- **React**: Small components, no global mutable state for streams.
- **API / SSE / WSS fields**: Bud-owned wire contracts should use `snake_case` for request bodies, response bodies, SSE payloads, and Bud↔Service WebSocket payload fields. Internal code may use language-native naming, but translate at the boundary. Only deviate when matching an external third-party contract.
- **IDs**: ULIDs for runs, events, sessions.
- **Errors**: Canonical codes: `AUTH_FAILED`, `PROTO_VERSION_MISMATCH`, `MACHINE_BUSY` (`BUD_BUSY` from daemons released before the rename), `EXEC_FAILED`, `TIMEOUT`, `CANCELED`, `MACHINE_DISCONNECTED`, `SERVER_RESTARTED`.

---

## 8) Definition of Done

A task is complete when:

- [ ] Code compiles and runs locally
- [ ] **Spec files updated** for any changed folders/files
- [ ] Protocol and schema docs updated (if touched)
- [ ] Database schema changes applied locally via `pnpm db:push` and represented in checked-in Drizzle migrations for staging/deployed environments
- [ ] Tests added or updated
- [ ] `plan/` or `debug/` doc exists and linked from PR
- [ ] No new `SPEC:TODO` markers without justification
- [ ] Contracts preserved (multi-tenant fields, protocol versioned)

---

## 9) Quick Reference

### Find Spec Files
```bash
find . -name "*.spec.md" -type f | head -30
```

### Find TODOs in Specs
```bash
grep -rn "SPEC:TODO" --include="*.spec.md" .
```

### Read a Folder's Spec
```bash
cat service/src/runtime/runtime.spec.md
```

### Architectural Overview
```bash
cat bud.spec.md
```

---

## 10) Related Documentation

| Document | Purpose |
|----------|---------|
| [`bud.spec.md`](./bud.spec.md) | Architectural source of truth |
| [`docs/proto.md`](./docs/proto.md) | Wire protocol specification |
| [`plan/spec-documentation-plan.md`](./plan/spec-documentation-plan.md) | Spec system details and TODOs |
| [`PROGRESS.md`](./PROGRESS.md) | Development progress |
| [`TODO.md`](./TODO.md) | Pending tasks |

---

*Last updated: 2026-09-14*
