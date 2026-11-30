# Design: From device threads to agents with skills (overview and sequencing)

Status: Draft for review. Nothing here is implemented.

Date: 2026-11-29, revised 2026-11-30

Related: [Buds as agents, machines as executors, many terminals per thread](./bud-as-agent-machines-and-terminals.md)
(the detailed design for phases 1 to 3),
[reference note on git-defined agents](../reference/git-defined-agents.md)
(the outside survey this responds to), [root spec](../bud.spec.md).

## 1. Where this is going

The end state: a Bud is a portable agent the user talks to. It starts
barebones and evolves into something specific to a job (project work, design
ideation, finance tracking) as its prompt, skills, tool integrations and memory
grow. It has one thread by default and can have more, each a fresh chat context
with the same Bud. It works across the user's machines through as many
terminals as it needs, can be cloned, and can hand work to other threads.
"Fork" means fork a thread (same Bud, conversation kept); "clone" means make a
new Bud from an existing one.

The first-run flow this has to support: create an account, message a first Bud
with no machine attached, then add a machine, start another thread, fork the
thread, clone the Bud, or start a new Bud.

The contract that makes skills dependable, taken from the reference note:

> The service knows which commit of the Bud each thread is running under. Every
> machine the Bud may use holds a current mirror of the Bud's files in a known
> place, with a prepared environment. Every tool execution names its machine.

Today none of the nouns in that sentence exist as the product needs them. A
"Bud" is a device, a conversation is tied to one device and one terminal, a
Bud has no content of its own to evolve, and there is no revision and no way to
put files on a machine. The
work below builds those nouns in dependency order.

## 2. Sequence

| Phase | Outcome | Depends on | Design status |
|---|---|---|---|
| 0 | Small debt cleared so later phases start from true docs and one creation path | none | listed in the detailed doc, §5 |
| 1 | Many terminals per conversation | 0 | detailed doc |
| 2 | Machine and Bud are separate; a Bud has one or more threads and can use several machines, or none | 1 | detailed doc |
| 3 | New threads on a Bud, forked threads, cloned Buds, and agent-started threads with messaging and waiting | 2 | detailed doc |
| 4 | Bud content that evolves: prompt and instruction-only skills, with revision history | 2 for the Bud entity; can overlap with 3 | to be designed |
| 5 | Each Bud's repository mirrored one way to its machines, with readiness | 4 | to be designed |
| 6 | Tool integrations over MCP, including a credential layer | 4 and 5 | **deferred**; decisions not yet made |
| 7 | Local agent workers on a machine | 5, 6 | deferred until a workload needs them |

The current goal is narrower than the whole table: change Bud's architecture
so it can support skills and MCP (phases 0 to 3), then build skills (phases 4
and 5), then MCP.

Decided: the service never runs skill scripts on its own infrastructure.
Scripts run on the user's machines. A service-side VM is a possible future
exception and is not planned.

Why this order:

- **Terminals before the split.** Multi-terminal is useful on its own and
  forces terminal addressing into tools, routes and history. The split then
  only has to add "on which machine".
- **The split before Bud content.** The prompt and skills belong to the Bud.
  Attaching them to today's device-shaped Bud would mean moving them later.
- **Creation flows before or alongside Bud content.** Cloning a Bud is "copy
  its content", and a second thread on a Bud is the first place where shared,
  evolving content is visible.
- **Instruction-only skills before the mirror.** They need no daemon work and
  prove discovery, loading and pinning.
- **The mirror before machine-hosted MCP.** Both need the same install,
  readiness and process machinery on the daemon.

## 3. Phases 1 to 3 in brief

The detailed doc covers these. The decisions that shape later phases:

- A Bud is its own entity: identity, settings and machine grants now, and
  prompt, skills and memory later. A thread is one chat context with a Bud.
- Today's `bud` table splits into `machine` (the daemon) and `bud` (the agent).
  A grant table says which machines a Bud may use, with one default. A Bud with
  no machine is valid.
- Terminals belong to threads and get short per-thread handles; terminal tools
  take an optional target.
- Starting work is one operation with two choices: which Bud (existing, new, or
  a clone) and which context (fresh, or seeded from a thread).
- A forked thread is seeded from the source's canonical history and gets
  a new terminal in the same directory.
- A thread started by an agent is a normal thread with an origin link and
  `listed = false`. No human approval is needed to create a thread or a Bud.
- An agent can hand work to its own Bud, to another existing Bud, or to a Bud
  it creates, and can message an existing thread mid-chat.
- Machines are account-level. Adding one to a Bud grants access; a machine can
  be chosen when creating a Bud.
- Thread-to-thread messages are attributed, non-system input; waiting parks the
  turn.

## 4. Phase 4: Bud content that evolves

A Bud's definition is the Bud's own content: its prompt, its skills, its tool
declarations. It is not a separate template that Buds are stamped from. Reuse
happens by starting another thread on the Bud or by cloning the Bud.

### What exists

- `resolveSystemPrompt({threadId, budId})` is the single seam and already
  returns `{text, scope, version}`. It ignores its arguments and serves one
  markdown file (`service/src/agent/system-prompt.ts:38-47`).
- The loader rebuilds context from a fresh system prompt on every load and
  after compaction, so the revision a turn used must be stored, not remembered.
- Tool catalogs are built per turn and filtered by environment, which is where
  a skill catalog and a skill-loading tool would plug in.

### Direction decisions to make

| # | Decision | Leaning |
|---|---|---|
| P4-1 | **Shape of Bud content** | A service-owned base prompt that every Bud shares, plus the Bud's own layer on top: a `BUD.md` file in its repository (the Bud's counterpart to AGENTS.md) and a skills directory. A barebones Bud is the base with an empty `BUD.md` |
| P4-2 | **Where content is stored** | **Git, one repository per Bud** (decided in direction). Tracking how a Bud changes is a product feature: every change is a commit the user can read, diff and revert. Storage behind it is open: bare repositories on durable disk, or git bundles in a blob store (the reference note, §5, covers both). A Bud must work with no machine, so the repository lives with the service. See P4-11 for storage |
| P4-3 | **Revision identity** | A revision is a commit. Each commit records which thread and turn made it, or that the user did |
| P4-4 | **Who may change a Bud's content** | **Decided:** a Bud changes its own prompt and skills, including scripts, with no per-change approval. Approval for executable content is a future per-user setting, **off by default**. Build the change path with a single point where that check would sit, so the setting is cheap to add |
| P4-5 | **When a Bud's content changes and when threads see it** | **Decided in direction:** a Bud writes to its repository at any time; a thread reloads the Bud's content at compaction. See "Write any time, reload at compaction" below |
| P4-6 | **Skill format** | Keep standard `SKILL.md` directories intact; Bud-specific metadata lives beside them. The format has no version field and no mandated location, so the Bud's commit is the version and the Bud's repository is the location |
| P4-7 | **Skill loading** | A catalog of names and descriptions in context, and a tool that loads a skill's instructions on demand. This matches the Agent Skills client guide, which calls a dedicated activation tool "required when the model can't read files directly" |
| P4-13 | **Bud page** | **Decided:** each Bud has a page showing its current `BUD.md` and skills, a changelog of commits, and revert to an earlier one. The user edits `BUD.md` and skills there |
| P4-14 | **Bud's edit tool** | **Decided:** an `apply_patch`-style tool scoped to the Bud's repository, in the style of Codex. A patch that no longer applies fails and the Bud retries against the current content, which also covers most concurrent-edit conflicts (P4-9) |
| P4-15 | **Git implementation: a library in the service, or the `git` binary** | Leaning toward a library, behind a small repository interface. See "Git library or git binary" below |
| P4-16 | **First skill** | Candidate: move the browser guidance out of the default system prompt into a skill. Follow-up work, not designed here |
| P4-8 | **Memory** | Per Bud, shared by its threads. Not designed here; it needs a rule for concurrent threads |
| P4-9 | **Concurrent edits** | Two threads of one Bud can commit close together. Commit against the expected parent and retry or merge on conflict; never drop a change silently |
| P4-10 | **Clone** | Cloning a Bud copies its repository with history, so the clone's log shows where it came from |
| P4-11 | **Repository storage** | **Decided:** managed by the service, stored in a blob store (S3 or R2 in production, local files in development), not on disk and not in the database. The database holds a pointer to each Bud's current commit. Immutable blobs under content keys fit this: load the repository blob, commit, write a new blob, then advance the pointer. The blob format (git bundle, packfile or archive) follows from P4-15. Commits are small and infrequent enough that rewriting a full bundle is acceptable to start; measure before adding incremental storage |
| P4-12 | **External remotes** | **Decided:** not now. Later a user can point a Bud at their own GitHub or GitLab repository. Keeping real git history from the start is what makes that an added remote and not a migration |

### What free self-editing requires

Self-edits are unreviewed by default, and the agent reads untrusted web pages,
browser content and personal data. Text injected into one conversation can
therefore be written into a Bud's prompt or scripts and affect every later
thread, and every clone. That is an accepted consequence of the decision. The
history is what makes it manageable, so these are requirements, not extras:

- Every change is a commit attributed to a thread and turn.
- The user can see a Bud's recent changes, and edit `BUD.md` and skills,
  without leaving the product. These are browser-facing routes on a new owned
  resource, so they need the ownership work in AGENTS.md §3.7.
- Reverting to an earlier commit is one action.
- The service-owned base prompt is not editable by a Bud.

### Write any time, reload at compaction

Direction (2026-11-30): a Bud may commit to its repository at any point in a
conversation. A thread's system prompt, however, only changes at compaction.

Example: the user says "always use pnpm here". The Bud updates `BUD.md` and
commits. The current thread carries on unchanged, because the instruction is
already in its message history. At its next compaction the thread reloads the
Bud's content and picks the change up from `BUD.md`. A new thread started in
the meantime gets it straight away.

Why reload only at compaction:

- **Cache.** A changed system prompt invalidates the provider cache for the
  whole conversation. Compaction already rebuilds context from a fresh system
  prompt plus the checkpoint, so reloading there costs nothing extra.
- **Consistency.** Between compactions a thread's prompt is fixed, so no
  message sits after a prompt it was not written under.

How it fits the code:

- The loader already reloads the system prompt after a checkpoint is written.
  Recording the Bud commit on the `agent_context_checkpoint` row makes the
  checkpoint the place a thread's revision is stored. A thread's revision is
  the one on its latest checkpoint, or the one it was created with.
- A new thread starts on the Bud's current commit. A forked thread starts on
  its source's revision, since its seed is a checkpoint.
- Other threads of the same Bud pick up a change at their own next compaction.
- The skill catalog in context follows the same reload rule. A skill's
  instructions load on demand as tool output, so loading one never touches the
  prompt.
- The repository lives with the service, so a Bud edits it through
  service-side tools whether or not it has a machine. Phase 5 adds a read-only
  mirror on each granted machine.
- Whichever path is used, a change becomes a commit accepted by the service. That
  acceptance step is the single point where changes enter a Bud, and where the
  future approval setting (P4-4) sits.

What needs design:

| # | Issue | Leaning |
|---|---|---|
| C1 | **Edit paths.** A Bud's repository changes two ways: the Bud through service tools, and the user editing `BUD.md` and skills in the product (**decided**). Machines hold a read-only mirror (phase 5) | Both land as commits through one acceptance function in the service, attributed to a thread and turn or to the user |
| C2 | **A skill the Bud writes mid-thread is not in that thread's catalog until compaction** | Acceptable: the thread that wrote it already knows it exists. Confirm with a real case |
| C3 | **What a Bud should write down.** Free writing at any time means the Bud decides what is worth keeping, including from content it read on the web | Instruct it to record what the user asked for or what it verified by doing, not what a page told it, and never to write secrets (decided 2026-11-30). This is the main quality and safety problem of the phase |
| C4 | **Many small commits.** Writing at any time gives a noisier history than one pass per compaction | Accept it. Tidying `BUD.md` could become a job for the compaction pass later |
| C5 | **What a Bud may change** | `BUD.md`, skill instructions and scripts in its repository. Never the service base prompt |
| C6 | **After compaction the summary and `BUD.md` may both state the same instruction** | Harmless duplication; the reloaded `BUD.md` is the authority |

Future work, not designed here:

<!-- SPEC:TODO -->
- Time-based compaction, or compaction timed to land before the provider cache
  would expire anyway, so that long-idle threads reload a Bud's content sooner
  and at no extra cache cost. The right trigger depends on the provider.

### Git library or git binary

| | Library in the service (for example isomorphic-git) | `git` binary, run as a child process |
|---|---|---|
| Deployment | No change to the production image | The binary must exist in the image and stay at a known version |
| Integration | In-process calls, typed, easy to test; can work against memory or a temp directory | Spawned processes, temp checkouts on disk, output parsing, and care to isolate config, hooks and environment |
| Features | Commit, log, read trees, pack and unpack, HTTP fetch and push. Merge support is basic | Everything, including bundles, full merge and repacking |
| Scale | Slower on large repositories; fine for a repository of a few text files and scripts | Fast at any size |
| Storage format | Likely a packfile plus refs, or an archive of the repository, as the blob | Git bundles, as earlier assumed |

Leaning: a library first. Bud repositories are small, the edit tool turns
conflicts into failed patches so full merge is not needed, and it avoids
running git ad hoc outside Node. Put it behind a repository interface (read
file, apply commit, log, diff, revert, export) so the binary can replace it.

To confirm before committing to it: whether the chosen library can read and
write bundles (assumed not, which changes P4-11's blob format to a packfile or
archive), and that its push works against GitHub and GitLab for the later
external-remote feature. *Not yet verified.*

## 5. Phase 5: the Bud's repository on its machines

Direction (2026-11-30): a first pass uses a **one-way mirror**. Changes to a
Bud's repository (`BUD.md`, skills, scripts) are copied from the service to
every machine the Bud is granted, so a terminal on that machine can call the
scripts. The copy on the machine is read-only. All edits go through the
service, by the Bud's tools or by the user in the product.

This replaces the earlier idea of delivering immutable packages per revision:
the mirror tracks the Bud's current commit on each machine, and keeps an
earlier commit's tree only while something is still using it. It also sets aside two-way sync, which would let the agent or the user
edit the Bud on a machine. That remains possible later and is listed under
"Deferred".

### What exists and can be reused

*(from the daemon audit; line references in the detailed doc's audit notes)*

- `download_verified` in the browser add-on: streamed download to a partial
  file, SHA-256 and size check, staged extraction, rename into a
  content-addressed directory, an install lock, and an atomic manifest
  (`bud/src/browser/addon.rs`).
- The release-manifest pattern in `bud upgrade` (`bud/src/upgrade.rs`).
- Service-minted endpoint-and-ticket pairs for daemon-initiated HTTP, used by
  browser capture (`bud/src/browser/capture.rs`).
- Data-plane streams that already carry service-to-daemon bodies for the proxy
  and local model paths, with credits and caps.
- Capability advertisement in `hello`.

### Blockers

| # | Blocker |
|---|---|
| P5-B1 | No service-initiated install. Every install today is a CLI command the user runs on the machine. There is no write frame, no file sink, and no package or skill concept in the daemon or the protocol |
| P5-B2 | Readiness is fixed at daemon startup. Capabilities are computed once and sent in `hello`; a change needs a restart. The mirror needs a status report that updates while connected |
| P5-B3 | Verification is a checksum from the same origin as the artifact. For the mirror the digest should come from the service over the authenticated control channel, and the bytes from wherever is convenient |
| P5-B4 | File reads are confined to one workspace root (the daemon's default cwd). The mirror will sit outside it |
| P5-B5 | Terminals inherit the daemon's whole environment, including its `BUD_*` settings, and extra env values are visible on the holder's argv. Any plan that passes a secret to a script through the environment has to fix this first |
| P5-B6 | No dependency preparation. The managed Node runtime under the browser add-on is the only managed runtime |

### Direction decisions to make

| # | Decision | Leaning |
|---|---|---|
| P5-1 | **Service to machine** | On each accepted commit, the service tells each online granted machine to sync. The daemon pulls over HTTPS with a service-supplied digest and ticket, which reuses `download_verified` and keeps bodies off the control connection. An offline machine catches up when it reconnects |
| P5-2 | **Form of the mirror** | A plain file tree with a manifest of hashes. No git on the machine. The daemon replaces changed files and removes deleted ones to match the manifest |
| P5-3 | **Read-only** | The daemon writes the tree without write permission for the user, so an attempted edit fails visibly and is not silently overwritten at the next sync. The model is told to change the Bud through its tools. A script that needs scratch space uses the workspace or a temp directory |
| P5-4 | **Location** | A directory per Bud under the daemon's base dir, outside the user's workspace, holding one read-only tree per commit and a pointer to the current one. Terminals get the Bud directory's path in an environment variable. The service never hands out a path from another machine |
| P5-5 | **What a thread sees** | `BUD.md` and the skill catalog stay fixed until compaction (phase 4). Loading a skill selects the Bud's current commit and returns a root inside that commit's tree, which is kept while the invocation can use it. A script written a minute ago is callable after a fresh load, and a script cannot change underneath instructions that were loaded earlier (revised 2026-11-30 after plan review) |
| P5-6 | **State model** | Per (Bud, machine): the commit last synced, and pending, syncing, ready or failed, reported by the daemon while connected and stored by the service |
| P5-7 | **Environments** | Declared host prerequisites, checked before use, first. Managed language environments only when a real skill needs them |
| P5-8 | **Grant removed** | Removing a machine from a Bud deletes that Bud's mirror from the machine, on reconnect if it is offline. The mirror holds the Bud's prompt and notes |

### What the one-way mirror avoids, and what remains

- **Avoided:** merging edits from several machines, attributing edits to a
  machine, change detection on the daemon, and a second way for content to
  enter a Bud. Acceptance stays with the service's two edit paths.
- **Remains, and accepted (decided 2026-11-30): the mirror is readable** by
  anything running as the user on that machine, including terminals of other
  Buds. No isolation between Buds' mirrors is planned. The guidance a Bud
  follows when updating itself (C3) tells it never to write secrets into
  `BUD.md`, skills or scripts.
- **Remains: a short delay** between a commit and its arrival on a machine. A
  tool call that writes a script and the next one that runs it need the sync to
  have finished, so the write tool should wait for granted online machines or
  report which are behind.

### Deferred

<!-- SPEC:TODO -->
- Two-way sync, so the Bud's files can be edited on a machine and flow back.
  It needs change reporting from the daemon, merging across machines, and a
  rule for attributing edits made by other programs.
- A real git checkout on the machine, which fits the later GitHub or GitLab
  remote.
- Secrets: where a Bud keeps credentials its scripts need, given that its
  repository is mirrored and readable. Until this exists, the rule is only the
  prompt guidance above; nothing enforces it.
- Memory: whether a Bud's memory is mirrored to machines at all.

## 6. Phase 6: MCP (deferred)

Decided 2026-11-30: MCP decisions wait for a later phase, after skills. No
direction is set here. What is recorded is only what that phase will have to
deal with.

Known gaps:

- No credential layer: no service-side store for integration credentials and
  no secret store or per-process environment model on the daemon (see P5-B5).
- No service-side MCP client.
- No child-process supervisor on the daemon (registry, restart policy, logs).
  The Node stdio workers for the browser are the nearest pattern, and they die
  with the daemon.
- No protocol family for request-and-reply to a daemon-hosted process.
  `browser_command` / `browser_result` is the nearest shape.

What the phases before it should leave in place: explicit machine targeting on
tool calls, per-Bud grants, a Bud repository where integration declarations can
live, and download and readiness machinery on the daemon.

Facts to start from when the phase opens (checked 2026-11-30, see §10):

- The current MCP revision, 2026-07-28, is stateless. The initialization
  handshake and protocol-level sessions are gone, and so are server-initiated
  requests. A design written against the older session model would be out of
  date.
- A custom transport is allowed and must preserve the message format, the
  message patterns and the per-request metadata model. Bud's daemon connection
  could carry it.
- Authorization is OAuth-based for HTTP; stdio servers take credentials from
  their environment. Passing a token through that was not issued for the
  server is forbidden.

## 7. Cross-cutting concerns

- **Ownership and authorization.** Every new resource (Bud, grant,
  revision, deployment, integration) needs an owner, an owner-filtered list
  query, a 404 for other users, and a line in the auth validation checklist
  (AGENTS.md §3.7 and §4.6).
- **Untrusted content.** Web pages, browser content and personal data all reach
  the model. Two rules hold across every phase: messages from other threads and
  automations are never system input, and a Bud an agent creates never gets
  more machine access than its creator had. Buds may change their own content
  unreviewed (P4-4) and may hand work to other Buds; attribution, history and
  revert are the controls for both.
- **Coordinated upgrades.** Phases 1 and 2 break the client contract, and
  phases 2, 5 and 6 need a daemon upgrade. Each phase's design must state
  versions and order (AGENTS.md §4.7).
- **Prompt stability.** Machines, terminals, the skill catalog and the Bud's
  revision all want space in context. Each addition has to fit the append-only
  prompt design and be measured against the context budget.
- **Cost.** Bud creation and skill loading both increase model spend. Caps and
  a budget per root Bud are part of phase 3, not an afterthought.

## 8. Debt to avoid across the whole sequence

- Attaching prompt and skills to the device-shaped Bud, then moving them.
- A separate "definition template" entity beside the Bud. The Bud is the thing
  that carries content; cloning is how content is reused.
- Two authorities for a Bud's current content. Git holds the content; the
  database holds only a pointer to the current commit and per-turn records.
- An approval check scattered through the edit paths. One choke point, off by
  default.
- Changing a thread's system prompt between compactions. Writing to the Bud's
  repository is fine at any time; reloading is what waits.
- Bud content in the database or on service disk. It lives in the blob store
  behind one storage interface that also works on local files.
- A special subagent type, or a special skill-runner execution path that
  bypasses terminals.
- A sync mechanism that only works for Bud repositories. Phase 5 should
  produce download and readiness machinery that the browser add-on could move
  onto.
- A second authority on the machine. The mirror is a copy; the service's
  pointer decides what the Bud's current commit is.
- Readiness inferred from configuration instead of reported by the machine.
- Compatibility shims for old route shapes or old field names beyond the one
  justified bridge for daemon identity files. No mobile build is live beyond
  development builds (confirmed 2026-11-30).

## 9. Open questions

1. Can the chosen git library do what P4-15 needs (blob format, later push to
   GitHub and GitLab)? To verify.
2. Which skills come first after the browser candidate (P4-16)? The later
   design should be driven by two or three concrete ones.
3. Skills over MCP is an official extension with a final proposal but early
   implementation support. Is exposing or importing skills that way wanted, and
   when? It needs MCP, so it follows phase 6.

Settled on 2026-11-30 and recorded above: the Bud page (P4-13), the
`apply_patch`-style edit tool (P4-14), no script execution on service
infrastructure (§2), and MCP deferred (§6).

## 10. Check of the reference note's outside claims

The reference note's links came from a chat assistant. On 2026-11-30 its
claims about Agent Skills and MCP were checked against the primary sources. All
eleven held, three with wording corrections.

Agent Skills ([specification](https://agentskills.io/specification),
[client guide](https://agentskills.io/client-implementation/adding-skills-support)):

- A skill is a directory with a `SKILL.md` and optional supporting files.
  Confirmed.
- Frontmatter has six fields. `name` (up to 64 characters, lowercase letters,
  digits and hyphens, matching the directory name) and `description` (up to
  1024 characters) are required. `license`, `compatibility`, `metadata` and the
  experimental `allowed-tools` are optional.
- `compatibility` is free text. The spec defines no dependency resolver and no
  execution environment. Confirmed.
- The client guide does cover cloud-hosted agents, but "remote registry" and
  "configuration repository" are examples it mentions, not mechanisms it
  defines. It recommends a catalog of name and description, the full
  `SKILL.md` on activation, and resources on demand, with relative paths
  resolved against the skill's own directory.
- There is no version field and no mandated location for skills.

MCP ([specification](https://modelcontextprotocol.io/specification)):

- A revision dated 2026-07-28 exists and is current. The note understated what
  it changed: see the facts listed in §6.
- The custom-transport, authorization and token-passthrough claims are
  accurate, with the wording in §6.
- The [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview)
  exists: listing and fetching skills, with a per-file manifest of digest and
  size. Its proposal is final; its page says SDK and host support is still
  being implemented.

Not checked: the note's claims about other agent projects (Pi, Hermes,
OpenCode), Ansible, ORAS, `git-remote-s3` and S3 conditional writes.
