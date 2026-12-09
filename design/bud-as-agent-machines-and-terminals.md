# Design: Buds as agents, machines as executors, many terminals per thread

Status: Draft for review. Nothing here is implemented.

Date: 2026-11-29, revised 2026-11-30 (a Bud is its own entity with one or more
threads; fork and clone are distinct; see D1 and D8)

Related: [overview and sequencing to skills](./agents-machines-and-skills-overview.md),
[reference note on git-defined agents](../reference/git-defined-agents.md),
[terminal session lifecycle and thread uniqueness](./terminal-session-lifecycle-and-thread-uniqueness.md),
[authentication and user ownership](./authentication-and-user-ownership.md),
[offline Bud agent turns](./offline-bud-agent-turns.md),
[root spec](../bud.spec.md), [wire protocol](../docs/proto.md).

## 1. Goal

Change what a "Bud" is, in three steps that each ship on their own:

1. **Many terminals per thread.** A conversation can open, address and close
   several terminals.
2. **Machine and Bud become separate things.** Today's `bud` (a claimed daemon)
   becomes a *machine*. A *Bud* becomes a portable agent: its name, settings,
   and later its prompt, skills and memory. A Bud has one thread by default and
   can have more, each a fresh chat context with the same Bud. A Bud may use
   several machines, or none.
3. **New threads and new Buds, started by the user or by an agent.** A new
   thread on an existing Bud, a forked thread, a cloned Bud, and work an
   agent hands to another thread. A thread started by an agent is a normal
   thread. "Subagent" is provenance, not a type.

Buds are meant to evolve: a new one is barebones, and it becomes specific to a
job (project work, design ideation, finance tracking) as its prompt, skills and
memory grow. The steps here build the entity that evolves. The evolving content
is phase 4 in the overview.

### Target first-run flow

1. A user creates an account and messages their first Bud. No machine exists.
2. From there they can add a machine, start a new thread on that Bud, fork the
   thread, clone the
   Bud, or start a new Bud.

### Model

```
User ─1:N─ Bud ─1:N─ Thread ─1:N─ Terminal ─N:1─ Machine
            └──────── grant (N:M) ───────────────┘
```

| Term | Meaning | Today |
|---|---|---|
| **Machine** | A claimed daemon install: credentials, capabilities, online status | the device half of the `bud` table |
| **Bud** | A portable agent: identity, settings, machine grants; later prompt, skills, memory | the name and colour half of the `bud` table |
| **Thread** | One chat context with a Bud: messages, context checkpoints, terminals | `thread` |
| **Terminal** | One persistent `stem` session on one machine, owned by one thread | `terminal_session` |
| **Grant** | Permission for a Bud to use a machine | implicit: a thread's Bud is its machine |
| **Fork** | A new thread on the same Bud that keeps the source thread's conversation | does not exist |
| **Clone** | A new Bud copied from an existing Bud, starting with a fresh thread | does not exist |

### Non-goals

- The content a Bud evolves (prompt, skills, memory), package delivery and MCP.
  See the overview.
- Shared machines or multi-user collaboration (still out of scope per AGENTS.md §4.6).
- Parallel tool calls inside one turn. The tool loop stays serial.

## 2. How the current implementation is shaped

Findings are from a code audit on 2026-11-29. Line numbers are as of that date.
Items marked *(audit)* were reported by the audit and not re-opened by hand.

### 2.1 What already fits

- **The daemon needs no structural change for many terminals.** Sessions are
  keyed by the service-issued `session_id` only (`bud/src/terminal/manager.rs:148-155`),
  there is no cap on concurrent sessions, and the daemon has no notion of thread
  or user outside the browser module. *(audit)*
- **Everything below the tool executor is keyed by session id:** the request
  dispatcher, output and command stores, the terminal event bus, and the inbound
  ownership guard. The daemon is chosen from `terminal_session.bud_id`, not from
  the thread (`service/src/runtime/terminal/session-store.ts:143`).
- **Several conversations on one daemon already run at once.** Reservation is
  per thread (`agent_invocation_active_thread_idx`, `service/src/db/schema.ts:1792`).
  Human turns have no per-bud lock. *(audit)*
- **Thread ownership is stamped on the thread itself.** `getAuthorizedThread`
  checks `thread.created_by_user_id` without joining `bud`
  (`service/src/auth/session.ts:341-355`). *(audit)*
- **Atomic "create a thread and admit its first input" exists** with an
  idempotency key (`service/src/routes/threads/creation-repository.ts:31-72`).
  Automations already create threads and admit non-human input. *(audit)*
- **Parking and continuation is a general "wait for an outside event, then
  resume this turn" mechanism** (questions, approvals). *(audit)*
- **Checkpoint `replacement_history` is a self-contained canonical history,**
  and the loader can replay without provider-ledger rows (the path used when the
  provider changes). *(audit)*
- **The daemon already honours `cwd`, `shell` and `env` on `terminal_ensure`**
  (`bud/src/protocol.rs:64-82`). The service sends only `cols` and `rows`
  (`service/src/runtime/terminal/session-store.ts:136-139`).
- **The mobile contract is already thread-first:** it lists all owned threads
  and joins machine label and status by id. *(audit)*

### 2.2 Blockers for step 1 (many terminals)

| # | Blocker | Evidence |
|---|---|---|
| B1 | A unique index allows one open session per thread | `terminal_session_thread_active_unique_idx`, `service/src/db/schema.ts:769-772` |
| B2 | `getSessionForThread(threadId)` is the universal lookup: every terminal route and the terminal SSE, agent cancel, lease-loss interrupt, wait supersession, cwd stamping and file open | `service/src/runtime/terminal/session-store.ts:68-77`; nine call sites in `service/src/routes/threads/terminal.ts` *(audit)* |
| B3 | No terminal tool has a target parameter. The live tools are `terminal_send`, `terminal_observe`, `terminal_wait` | `service/src/agent/tool-definitions.ts:17,44,67` |
| B4 | The system prompt states "one persistent terminal session per conversation thread" | `service/src/agent/default-system-prompt.md:149` |
| B5 | Per-thread runtime state is single-valued: `pending_tool`, `waiting_for_terminal`, one terminal-wait finalizer | `service/src/runtime/agent-runtime-state.ts:136-138` *(audit)* |
| B6 | Tool results and `path_context` / `terminal_visibility` metadata carry no session or machine id, so history cannot say which terminal a result came from | payload builders in `service/src/agent/terminal-tool-executor.ts:182-213` *(audit, inferred)* |
| B7 | Terminal REST and SSE are `/api/threads/:threadId/terminal/*` with no session in the path. The stream has one byte-offset cursor per connection, and `terminal.output` / `terminal.status` carry no `session_id` | `service/src/routes/threads/terminal.ts:194-268` *(audit)* |
| B8 | Thread rows expose scalar `session_id`, `session_state`, `has_terminal_session`, used by the web list, the owner feed and the mobile contract | `web/src/lib/api-types.ts:79-81`; `service/src/routes/threads/summary-loader.ts:41-48` *(audit)* |
| B9 | Web UI has one terminal pane, one `'terminal'` view mode, one debug session id, and one `useTerminalSession` per thread view | `web/src/routes/$budId/$threadId.tsx:791-799,1142,1163` *(audit)* |

### 2.3 Blockers for step 2 (machine and Bud split)

| # | Blocker | Evidence |
|---|---|---|
| B10 | `thread.bud_id` is `NOT NULL` with `ON DELETE CASCADE`: deleting a machine deletes its conversations | `service/src/db/schema.ts:374-376` |
| B11 | A composite key `(thread_id, bud_id, created_by_user_id)` is the target of composite foreign keys from about ten tables, directly or through `agent_invocation`. A thread's `bud_id` is effectively immutable. Under D2 this structure survives; the ids in it are rewritten | `service/src/db/schema.ts:398,1788,1796` and the FKs listed in the audit *(audit)* |
| B12 | `bud_id` has two meanings. In about fifteen tables it is the executing machine; in about ten it is carried only as part of the thread's identity | table list in §4.2 |
| B13 | Around a dozen non-route paths re-derive ownership by joining `bud.created_by_user_id` (thread list, pending events, transcript events, invocation repository and executor, web retrieval, browser and personal-data tool executors, file resolve) | e.g. `service/src/routes/threads/summary-loader.ts:33`, `service/src/agent/invocation-repository.ts:185` *(audit)* |
| B14 | The agent environment is one machine: `AgentEnvironmentSnapshot {mode, bud_id, bud_status, …}`, with an all-or-nothing offline tool denylist | `service/src/agent/environment.ts:14-21`; `service/src/agent/tool-definitions.ts:246-274` *(audit)* |
| B15 | One-per-thread side resources tied to the thread's machine: `thread_web_view` (primary key `thread_id`) and one active `browser_session` per thread | `service/src/db/schema.ts:1131-1156,2225` *(audit)* |
| B16 | The daemon's browser module is the one place that knows threads: one workspace per `thread_id`, and the whole browser bound to the first `(browser_id, owner_user_id)` | `bud/src/browser/manager.rs:147-148,530-547,608-618` *(audit)* |
| B17 | Local model ids embed the machine: `bud-local:<budId>:<model>`, stored in `thread.model_id` and automation JSON, with a cross-machine rejection in preflight | `service/src/llm/local-llm-capabilities.ts:110-132`; `service/src/agent/invocation-executor.ts:44` *(audit)* |
| B18 | Automation definitions hold `bud_id`, `target.thread_id` and `origin_thread_id` inside JSON, and automation concurrency is capped per machine by an advisory lock | `service/src/personal-data/automation-model.ts:37-50`; `service/src/agent/invocation-repository.ts:296-334` *(audit)* |
| B19 | Client contract: `POST /api/threads` requires `bud_id`; web URLs are `/$budId/$threadId`; the web thread list is filtered by machine; the mobile claim flow navigates by `bud_id`; `GET /api/buds` is both the device inventory and the source of display name and accent colour | `service/src/routes/threads/shared.ts:64`; `web/src/routes/$budId.tsx:72-80` *(audit)* |
| B20 | Machine presence reaches the browser on a thread's terminal stream, and the web client applies it to the machine in the URL, ignoring the payload | `web/src/features/threads/use-terminal-session.ts:1190-1206` *(audit)* |
| B21 | The daemon's identity file and `hello` carry `bud_id` | `bud/src/identity.rs:10-16`; `bud/src/app.rs:1618-1653` *(audit)* |
| B22 | File reads use one `workspace` root equal to the daemon's default cwd | `bud/src/app.rs:241` *(audit)* |
| B22a | A conversation cannot exist without a machine: `POST /api/threads` requires an owned `bud_id` that is a device, and the web client has no working add-machine control (the rail's "+" has no handler; nothing calls the install-claim routes) | `service/src/routes/threads/core.ts:73`; `web/src/components/workbench/bud-rail.tsx:76-81` *(audit)* |

### 2.4 Blockers for step 3 (new threads and new Buds)

| # | Blocker | Evidence |
|---|---|---|
| B23 | No tool starts, messages or waits on another conversation. Automations are the nearest mechanism and are triggered by data or schedules only | `service/src/agent/automation-tools.ts:36-42` *(audit)* |
| B24 | `agent_invocation.origin` is constrained to `human` or `automation` | `service/src/db/schema.ts:1768,1799` |
| B25 | Neither `thread` nor `bud` has a parent, origin or fork column, and `bud` has no settings columns (no default model, no prompt) | `service/src/db/schema.ts:370-401` |
| B26 | No list visibility concept. `archived` and `pinned` exist and are serialized, but nothing writes or filters on them. Soft delete is the only visibility mechanism | `service/src/routes/threads/shared.ts:141-142`; `docs/proto.md:4046` *(audit)* |
| B27 | Every transcript row belongs to exactly one thread, and referencing another thread's rows is not expressible. Copies need fresh `message_id` and globally unique `client_id`, preserved `created_at` (ordering and checkpoint boundaries depend on it), re-linked `llm_call` and `llm_call_item` rows, and they fire message-insert triggers | `service/src/db/schema.ts:464-632`; `service/src/agent/conversation-loader.ts:118-271` *(audit)* |
| B28 | Invocation worker concurrency defaults to 4 for the whole service | `service/src/agent/invocation-worker.ts:36` *(audit)* |


## 3. Design direction decisions

Each decision has a recommendation unless marked **decided**. Section 8 lists
the questions that most need a call from Adam.

### D1. A Bud is its own entity with one or more threads (decided)

A Bud is portable: its prompt, settings, skills and later memory are reused by
every thread it has. So Bud and thread are separate rows.

| Lives on the Bud | Lives on the thread |
|---|---|
| Name, accent colour | Title, messages, read state |
| Default model and reasoning effort | Per-thread model override (already exists) |
| Machine grants and the default machine | Terminals and their cwd |
| Origin: cloned from which Bud, created by which thread | Origin: created by which thread, forked from which thread |
| Later: a git repository with `BUD.md`, skills and history; memory | Context checkpoints; later, the Bud commit each checkpoint loaded |

- One thread per Bud is the product default, not a database constraint.
- Threads of the same Bud can run turns at the same time. Reservation is
  already per thread.
- The shape "a Bud has many threads" is the shape the schema has today. What
  changes is what a Bud *is*, which is why the rest of this design is mostly a
  split of one table and not a re-keying of every table.

### D2. Split today's `bud` table into `machine` and `bud`

- **`machine`** takes the device columns: installation id, OS, arch, version,
  capabilities, status, last seen, device secret and public key, daemon name.
  It **keeps the existing id values**, because daemon identity files on
  installed machines hold them.
- **`bud`** keeps the agent columns (`display_name` becomes the Bud's name,
  `accent_color`, owner) and gains the new ones in D1. Buds get **new ids**.
- Migration: one Bud per existing device, with a default grant to that machine.
  Every existing thread stays under the Bud made from its device, so the
  current hierarchy and URL shape (`/$budId/$threadId`) are preserved.
- Columns where `bud_id` means "the conversation's Bud" keep the name and are
  rewritten to the new ids. Columns where it means "the executing machine" are
  renamed `machine_id`. §4.2 lists which is which.
- Why not let old rows share one id value across both tables: a Bud id passed
  where a machine id is expected would work by accident for migrated rows and
  fail for new ones.
- Order: move the device columns and rename machine-meaning columns first, as a
  mechanical change with no behaviour change. Then add grants and the new Bud
  columns.
- Triggers and functions that live only in hand-written migrations reference
  these names (0040, 0042, 0043, 0046, 0049, 0050, 0069) and must be recreated
  in the same migration.

### D3. Machine grants belong to the Bud

- New table `bud_machine (bud_id, machine_id, created_by_user_id, is_default, created_at, …)`.
  Composite foreign keys to `bud` and `machine` on `created_by_user_id` make
  "grant owner = Bud owner = machine owner" a database invariant. That needs
  `created_by_user_id` to be `NOT NULL` on both, with a unique
  `(id, created_by_user_id)` on each.
- Machines belong to the user's account. Adding a machine does not create a
  Bud, and a machine can exist with no grants (decided).
- A grant is made when the user adds a machine to a Bud, or picks one while
  creating a Bud (decided).
- Every thread of a Bud can use the Bud's machines. Terminals belong to
  threads.
- `is_default` marks the machine that tools use when no target is given
  (browser, web view, a new terminal with no machine named). At most one per
  Bud.
- A Bud with zero grants is valid and is the first-run state: chat, web
  research and personal data work with no machine.
- Deleting a machine removes its grants and closes its terminals. It never
  deletes a Bud or a conversation (fixes B10).
- When a machine is re-claimed by another user, grants are revoked and its
  terminals closed. `browser_claim_retirement` is the existing pattern.

Why grants and not "a Bud may use any machine its owner owns": the agent reads
untrusted web pages, browser content and personal data. A per-Bud grant keeps a
compromised conversation off machines that Bud was never given. A finance Bud
has no reason to reach the machine a project Bud works on.

### D4. Terminals are addressed by a short per-thread handle

- Add `terminal_session.handle` (for example `t1`, `t2`), unique per thread,
  assigned from a counter on the thread that never reuses a value.
- Terminal tools gain an optional `terminal` parameter. When omitted they use
  the thread's default terminal, so the single-terminal experience and its
  prompt are unchanged.
- New tools: `terminal_open {machine?, cwd?, label?}`, `terminal_close {terminal}`,
  `terminal_list {}`.
- Every terminal tool result includes the handle and machine name. Message
  `path_context` records the originating session, machine and cwd. A file link
  opens against that machine and cwd, after rechecking the grant, and reports
  "unavailable" if the machine is no longer accessible. It never falls back to
  another machine, where the same path could hold a different file (fixes B6
  and the ambiguity in file open).
- Handles, not `sess_<ULID>` ids, face the model: they are short, and a stale
  handle in a forked history fails clearly instead of hitting another terminal
  (see D9).

### D5. The service starts sending `cwd` on `terminal_ensure`

Needed by `terminal_open {cwd}` and by forked threads (D9). The daemon
already supports it. `shell` and `env` stay unsent until a feature needs them;
note that env values travel on the holder's argv and are visible in `ps`
(`bud/stem/src/registry.rs:112-114`), so `env` must not carry secrets as built.

### D6. Terminal REST and SSE move under a session path, with no aliases

- `GET/POST /api/threads/:threadId/terminals` to list and open.
- `/api/threads/:threadId/terminals/:sessionId/{stream,input,resize,history,snapshot}`
  and `DELETE` to close.
- One SSE connection per terminal. The connection stays the identity and keeps
  its single byte-offset cursor, which avoids multiplexing.
- Authorization resolves the session through the owned thread before attaching
  listeners, and each new path gets an item in
  `plan/init-auth/validation-checklist.md` (AGENTS.md §4.6).
- The old thread-level routes are removed in the same change. No mobile build
  is live beyond development builds (confirmed 2026-11-30), so this is a
  coordinated change to service, web and the mobile contract docs.
- Thread rows replace the three scalars with a small `terminals` array
  (`session_id`, `handle`, `machine_id`, `state`).

### D7. The agent environment becomes per machine

- The environment snapshot lists each granted machine with its status.
- Terminal tools are offered when at least one granted machine is online. A
  call against an offline machine returns the existing retryable disconnect
  result for that call only.
- A short runtime-context block names the machines (name, OS, online) and the
  open terminals. Today no machine identity reaches the model at all. Placement
  has to respect the append-only prompt design
  ([runtime-context-append-only-prompts.md](./runtime-context-append-only-prompts.md)).
- Machine presence moves off the terminal stream onto an owner-scoped feed
  (fixes B20).

### D8. One creation path with two independent choices

Every way of starting work is the same operation with two parameters.

| Choice | Options |
|---|---|
| **Which Bud** | an existing Bud; a new barebones Bud; a clone of an existing Bud |
| **Which context** | fresh; seeded from a thread at a point (D9) |

| Product action | Which Bud | Which context |
|---|---|---|
| First message after sign-up; "new Bud" | new barebones | fresh |
| New thread on a Bud | existing | fresh |
| **Fork** a thread | existing (same Bud) | seeded |
| **Clone** a Bud | clone | fresh |
| An agent hands off work to its own Bud | existing (same Bud) | fresh or seeded |
| An agent hands off work to another Bud | another existing Bud, or a new one | fresh |

- "Fork" always means the thread and "clone" always means the Bud (decided).
  Keep the two words distinct in the UI, the API, tool names and column names.
- Cloning a Bud copies what it has at that moment: name (suffixed), colour,
  default model, grants, and later its repository with history. The clone
  records `cloned_from_bud_id` and evolves independently afterwards.
- Build on `ThreadCreationRepository.create`, which is already atomic and
  idempotent, and retire the second creation path (see §5).

### D9. A forked thread reads its source's history; do not copy rows

A forked thread needs the source's model-visible history, and it should hit
the provider's prompt cache on its first request. Provider caches match on the
exact request prefix, not on a conversation id, so the fork hits the cache if
it sends the same prefix the source would have sent. (The adapters set no
per-thread cache key today; OpenAI caching is automatic on the prefix.
*Checked by grep on 2026-11-30, not by a live request.*)

- The forked thread records its source thread, the fork boundary (the message
  and provider-call positions), and the source checkpoint in effect at that
  moment.
- The conversation loader, for a forked thread, loads the source's context as
  of that boundary and then the fork's own rows. The source's rows stay owned
  by the source. Nothing is copied (avoids B27), and provider-native items
  replay exactly, which is what makes the prefix identical.
- A fork of a fork follows the chain. Once a forked thread compacts, its own
  checkpoint replaces the inherited history and the read-through ends.
- When an agent forks its own thread, the fork point is the creating tool
  call. The prefix includes that call. The forked thread's first own row is the
  result for it: you are the new thread, here is your task, your terminal is
  new. The source gets a different result for the same call.
- For the cache to hit, the fork must also start with the same model, the same
  system prompt and the same tool catalog in the same order. A fork is always
  on the same Bud and starts on the source's revision, so the prompt matches.
  Anything fork-specific is appended after the shared prefix.
- A fork is on the same Bud as its source, so deleting the Bud removes both.
  Deleting only the source thread is a soft delete; the loader must still read
  its rows for the fork.
- The forked thread's visible transcript starts with a marker linking to the
  source at the fork point. Showing the inherited messages read-only is
  possible later with the same read-through.
- Creating the forked thread never depends on a terminal. If the source has a
  default terminal, the fork records that machine and cwd and opens its own
  fresh terminal there on first use. If the Bud has no machine or the source
  has no terminal, the fork simply has none yet. Its handle counter continues
  from the source's, so handles in the inherited history never match a live
  terminal.
- Validate with a live request per provider that the fork's first call reports
  cached input tokens.

### D10. A thread started by an agent is a normal thread

- New columns: `thread.created_by_thread_id` (set null on delete),
  `thread.forked_from_thread_id` with the fork boundary, `thread.listed`
  (default true; false when an agent started it), `bud.cloned_from_bud_id`,
  `bud.created_by_thread_id`, and `bud.listed`. `archived` and `pinned` are
  left alone.
- List queries and the owner feed filter on `listed` in SQL. Unseen counts and
  push follow the same filter.
- **No human approval to create a thread or a Bud** (decided).
- **An agent can hand work to its own Bud, to another existing Bud, or to a
  Bud it creates** (decided).
- An agent never hands out machine access it does not have: a Bud it creates
  or clones starts with at most the grants of the creating thread's Bud. The
  user can change them afterwards.
- Handing work to another existing Bud is different: that work runs with the
  *other* Bud's grants. This is intended, and it means one conversation can
  cause actions on machines its own Bud was never given. See §6.
- Limits are policy on the creating call: a depth cap, a cap on live
  agent-started threads per root, and worker concurrency (D11).
- Spend for agent-started threads comes from the same place as any other turn:
  the user's pool with each provider (decided). There is no credit or token
  accounting yet, so the caps above are the only limit for now.

### D11. Thread-to-thread messages are attributed input, and waiting parks

- Tools: `thread_start {task, bud?, context?, machines?, model?}`,
  `thread_send {thread, text}`, `thread_wait {thread, invocation?}`, and `bud_list {}` so
  the agent can see the owner's Buds.
  - `bud` omitted: a new thread on the same Bud. `context` may be `fresh` or
    `fork`.
  - `bud` naming another existing Bud: a new thread on that Bud, fresh context.
  - `bud: "clone"`: a clone of the agent's own Bud and its first thread.
  - `bud: "new"`: a new barebones Bud, optionally with `machines` drawn from
    the creating Bud's grants, and its first thread.
- `agent_invocation.origin` gains `agent`. The input row follows the automation
  pattern: stored with attribution metadata (`origin`, source thread id) and
  replayed as user-priority input with a "not system instructions" prefix
  (`service/src/agent/conversation-loader.ts:397-405` is the precedent).
- `thread_wait` parks the turn with the existing continuation machinery and
  resumes when one named invocation on the other thread reaches a terminal
  status. `thread_start` and `thread_send` return that invocation's id. The
  wait is a persisted row: it resolves at once if the target has already
  finished, survives a service restart, and refuses self-waits and cycles
  (contract in the phase 3 plan, slice 3b). It must not hold a worker
  slot: with a global default of four workers (B28), a thread blocking on three
  others would stall the service.
- Scope (decided): a thread may start a thread on any Bud of the same owner,
  and may message any existing thread of the same owner, including one the
  user is in the middle of. Automations posting into an existing thread are
  the precedent.
- A message to a thread that is mid-turn is queued and enters that thread's
  context at its next turn boundary, using the existing ordering for queued
  input (`model_context_at`). It shows in the transcript as a row attributed to
  the sending Bud, the way automation rows show "Automation".
- `bud_list` returns each Bud's listed threads so the sender can name one. A
  message that names a Bud and no thread starts a new unlisted thread there
  (decided).
- An unlisted thread that asks the user a question or needs attention surfaces
  on its nearest listed ancestor (decided).
- **Cancelling (decided).** There are two different acts:
  - *Stop* on a thread cancels its turn and, by default, the threads it
    started. The creating call can opt a started thread out.
  - A *follow-up message* that supersedes the current response cancels only
    that response. Threads already started keep running.

### D12. Wire protocol: rename the field, tolerate the old identity file

`hello` and `identity.json` carry `bud_id`, which after D2 is a machine id.
Recommendation: rename to `machine_id` on the wire in a coordinated daemon and
service upgrade, and let the daemon read an identity file that still says
`bud_id`. That bridge is justified by a concrete dependency (identity files on
installed machines) and is removed once they have upgraded. The binary, the
`~/.bud` directory and `BudEnvelope` keep their names: the product is still Bud.

### D14. The file viewer can open any file the user could, by default

Decided: the file viewer is not confined to the daemon's single workspace
root. It can open files in any directory a terminal is working in, and the
Bud's mirrored repository. A setting to restrict it comes later.

- Today the daemon advertises one root, `workspace`, equal to its default cwd,
  and already resolves absolute POSIX paths. Widening is a daemon change to the
  file-read root check.
- The viewer stays owner-only, and requests still resolve through the owned
  thread and a granted machine.

### D13. First run needs a Bud before a machine

- Sign-up, or the first message, creates a barebones Bud with no grants.
- Thread creation stops requiring a machine. The offline-turn design already
  covers running a turn without machine tools.
- Adding a machine has to be reachable from inside the product. Today the web
  "+" control has no handler and nothing in the web client calls the
  install-claim routes. *(audit)*
- The model needs a truthful sentence for the no-machine case, and a way to
  help the user add one.

## 4. What changes, by layer

### 4.1 Step 1: many terminals (current ownership model)

| Layer | Change |
|---|---|
| Schema | Drop the partial unique index; add `handle` and a per-thread counter; unique `(thread_id, handle)` |
| Runtime | Replace `getSessionForThread` with handle or session lookups; make cancel, lease-loss interrupt and wait supersession act on the terminals with pending work; make `pending_tool` and `waiting_for_terminal` carry a session id |
| Agent | D4 tool changes; prompt text; handle and machine in results and `path_context` |
| Daemon | None. Service sends `cwd` (D5) |
| API | D6 routes and stream; `terminals` array on thread rows |
| Web | Terminal tabs or a switcher; one hook instance per terminal; auto-open targets the terminal named by the tool call |
| Docs | `docs/proto.md`, AGENTS.md §4.2 and §4.3, root spec domain model, mobile contract docs |

### 4.2 Step 2: machine and Bud split

Columns that mean the executing machine and are renamed `machine_id`:
`device_session`, `transport_session`, `bud_operation`, `bud_stream`,
`audit_event`, `terminal_session`, `terminal_command`, `proxy_session`,
`proxied_site` and its viewer tables, `file_session`, `browser_resource`,
`device_auth_flow`, `device_install_claim`.

Columns that mean the conversation's Bud and keep the name `bud_id`, rewritten
to the new Bud ids: `thread`, `agent_invocation`, `data_source_request`,
`automation_proposal`, `automation_bootstrap_proposal`,
`web_retrieval_request`, `web_retrieval_artifact`. The composite key
`(thread_id, bud_id, created_by_user_id)` and the foreign keys that target it
keep their structure.

Tables that have a Bud and also need an explicit machine: `data_access_request`,
`browser_session`, `browser_handoff`, `browser_viewer_visit`, `thread_web_view`.

| Layer | Change |
|---|---|
| Schema | D2 split and rename; D3 grants; D1 Bud columns; tighten `created_by_user_id` |
| Ownership | Paths that join the Bud's owner (B13) keep working, since the Bud is still the thread's parent. Add one grant check wherever a machine is touched |
| Agent | D7 environment; machine-aware `terminal_open`; browser and web-view tools use the default machine, with an optional machine parameter |
| Side resources | `thread_web_view` keyed by thread and site. The browser runs on the Bud's default machine only (decided for now; see TODO in §8) |
| Files | D14: widen the daemon's file-read roots |
| Models | Bud-level default model, inherited by new threads. Local models are offered when their machine is granted to the Bud. Stored local model ids embed a machine id, whose values do not change |
| Automations | Definition JSON targets a Bud. "New thread" mode becomes a new thread on that Bud, which now reads naturally |
| Daemon | D12 field rename; browser workspace key stays per thread |
| API and web | Bud CRUD separate from machine inventory; `POST /api/threads` takes a Bud and no machine; URL shape is unchanged; add-machine flow (D13); model catalog by Bud |
| Error codes | `BUD_DISCONNECTED` and `BUD_BUSY` describe a machine and are renamed (AGENTS.md §7) |

### 4.3 Step 3: new threads and new Buds

| Layer | Change |
|---|---|
| Schema | D10 columns; `origin` gains `agent` |
| Creation | D8 single path; Bud clone |
| Agent | D11 tools; D9 seed checkpoint; fork-point runtime note |
| Runtime | Park on `thread_wait`; resume when the awaited invocation reaches a terminal status (persisted wait); cascade-cancel as an option on creation |
| API and web | New thread on a Bud; fork a thread; clone a Bud; `listed` filter on lists and feed; a way to reveal and open unlisted threads from the thread that started them; fork marker in the transcript |
| Limits | Depth, live-thread and concurrency caps, enforced at creation and admission |

## 5. Technical debt to avoid

- **Do not leave `bud_id` meaning machine anywhere.** After D2 the name has one
  meaning.
- **Do not let one id value name both a Bud and a machine** for migrated rows.
- **Do not let "fork" mean two things.** Fork is the thread; clone is the Bud.
- **Do not add a `kind` or `is_subagent` column.** Origin and `listed` are
  attributes; behaviour must not branch on how a thread or Bud was made.
- **Do not build separate code paths** for new Bud, new thread, fork, clone and
  hand-off. They are one operation (D8).
- **Do not put Bud settings on the thread** to save a join. A new thread must
  pick up the Bud's current settings.
- **Do not keep the thread-level terminal routes as aliases** next to the
  session-level ones.
- **Do not overload `archived`** for list visibility. It already has a
  documented meaning ("archived rows remain included").
- **Do not copy transcript rows to fork**, and do not replay a fork from a
  reconstructed history. Copying duplicates ids, timestamps, triggers and
  counters; reconstruction changes the request prefix and loses the cache (D9).
- **Do not make ownership checks in two styles.** Today thread routes check the
  thread and background paths join the parent, so a thread whose parent changes
  owner vanishes from lists but still authorizes. One helper after the split.

### Existing debt worth clearing first

These are small, and each one will otherwise be rediscovered mid-change.

- AGENTS.md §4.3 describes `terminal.run` / `terminal.send` / `terminal.observe`.
  The live tools are `terminal_send`, `terminal_observe`, `terminal_wait`.
- Two thread-creation paths stamp differently: the plain insert in
  `service/src/routes/threads/core.ts:153-162` sets no `tenant_id`, unlike the
  creation repository. A legacy non-durable message path also remains in
  `service/src/routes/threads/messages.ts:197-291`. *(audit; the plain insert's
  ownership check was not confirmed)* Automation admission
  (`service/src/personal-data/automation-admission.ts:128`) and contact-bootstrap
  admission (`service/src/personal-data/bootstrap-admission.ts:87`) also insert
  threads directly, inside their own transactions and without `tenant_id`.
  Phase 0 moves all of them onto one transaction-aware creation operation.
- `docs/proto.md:2416-2419` shows `session_id` on `terminal.output` and
  `terminal.status`; the emitters do not send it. *(audit)*
- `capabilities.max_concurrency: 1` is hard-coded in the daemon and enforced
  nowhere. `BUD_BUSY` survives only as an error string. *(audit)*
- The daemon's reconnect journal is read but never written, so
  `reconnect_report.terminal_sessions` is always empty
  (`bud/src/journal.rs:87`). With many terminals per thread, a "list live
  sessions" report becomes more useful. *(audit)*
- `terminal_command.thread_id` and `bud_id` have no foreign keys, unlike sibling
  tables. *(audit)*
- Stale docs: `service/drizzle/migrations/migrations.spec.md:279` (snapshot range),
  `design/bud-base-dir-and-local-identity.md` (base dir default),
  `design/terminal-session-lifecycle-and-thread-uniqueness.md` (still describes
  tmux), and the `service/src/db/db.spec.md` relationship diagram. *(audit)*

## 6. Risks

- **Migration size.** Step 2 splits a table that about 25 tables reference,
  rewrites ids in the Bud-meaning columns, and recreates hand-written triggers.
  `db:push` has a record of proposing unrelated constraint recreation here.
  Mitigation: the mechanical rename and the structural change as separate
  migrations, each reviewed as SQL; production data is small and controlled.
- **Blast radius of a compromised conversation** grows with multi-machine
  access and agent-started threads. Grants per Bud (D3) limit what a
  conversation can touch directly, but cross-Bud hand-off (D10) lets it ask a
  Bud with other grants to act. Mitigations: hand-offs arrive as attributed,
  non-system input that the receiving Bud weighs like a user request; caps
  (D10, D11); every agent-started thread records who started it. Accepted
  residual risk: text injected into one conversation can reach another Bud's
  machines by persuasion. A per-Bud "accept work from other Buds" setting is
  the natural control if this needs tightening.
- **Runaway creation cost.** Mitigation: depth and count caps. There is no
  spend accounting yet, so a cap is the only brake.
- **Coordinated client upgrade.** Steps 1 and 2 both break the client
  contract. Mitigation: ship service and web together and update the mobile
  contract docs; no live mobile build constrains this.

## 7. Validation outline

- Step 1: two terminals in one thread with independent cwd, output offsets and
  command lifecycle; cancel interrupts only terminals with pending work; a
  second user gets 404 on every per-terminal route and stream.
- Step 2: the first-run flow end to end (sign up, message a Bud with no
  machine, add a machine, open a terminal); a Bud with terminals on two
  machines, one offline; deleting a machine leaves Buds and conversations
  intact; a re-claimed machine drops its grants; migrated data shows the same
  Buds and threads as before.
- Step 3: a second thread on a Bud picks up the Bud's settings with a fresh
  context; a forked thread answers a question that needs earlier context
  and reports the new terminal correctly, and its first request reports cached
  input tokens; stop cancels started threads while a follow-up does not; a
  cloned Bud changes independently of
  its source; `thread_wait` with more waiting threads than worker slots;
  unlisted threads absent from list, feed, unseen counts and push; creation
  beyond the caps is refused.

## 8. Open questions

### Settled on 2026-11-30

- A Bud is its own entity with one or more threads (D1).
- Creating a thread or a Bud needs no human approval (D10).
- An agent may hand work to its own Bud (fresh or forked thread), to another
  existing Bud, or to a Bud it creates (D10, D11).
- An agent may message an existing thread of another Bud mid-chat, as
  automations do (D11).
- "Fork" means fork the thread, keeping the Bud and the messages. "Clone" means
  make a new Bud from an existing one (D8).
- Machines are account-level. Adding one does not create a Bud; adding it to a
  Bud grants access; a machine can be chosen when creating a Bud (D3).
- A Bud may change its own prompt and skills without per-change approval.
  Approval for executable content is a future setting, off by default
  (overview, P4-4).
- No mobile build is live beyond development builds, so routes can change
  without a bridge (D6).

### Also settled on 2026-11-30

- A message that names a Bud and no thread starts a new unlisted thread (D11).
- An unlisted thread needing attention surfaces on its nearest listed
  ancestor (D11).
- Stop cascades to started threads by default; a superseding follow-up does
  not (D11).
- Agent-started threads spend from the user's provider pools; caps are the
  only limit until accounting exists (D10).
- A forked thread should hit the prompt cache, so it reads its source's
  history in place (D9).
- The file viewer is not confined to the workspace root by default (D14).
- The browser runs on the Bud's default machine for now.
- Moving a thread between Buds, and merging migrated Buds, are out of scope.
- Automation admission is capped per Bud; a per-machine cap applies only where
  a machine resource is the limit.
- Memory, when it arrives, is per Bud and shared by its threads.

### Open

None for steps 1 to 3 at present. New ones are expected from implementation
planning.

### Future work

<!-- SPEC:TODO -->
- Browser on a chosen machine: a Bud may want its browser on one machine and
  most terminal work on another.
- A per-Bud or per-thread setting to refuse messages from other Buds.
- A setting to restrict what the file viewer can open.
- Credit and token accounting, and a budget for agent-started threads.
