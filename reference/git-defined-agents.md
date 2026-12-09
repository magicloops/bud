**I would keep the agent loop in your service, and make a versioned agent definition plus an explicit execution context the foundation for skills and MCP.** Your git-backed repo is a good candidate for the authoring and history layer. The refinement I’d make is to publish immutable revisions from it, so the service and each participating daemon agree on the exact definition being used for a task.

The important architectural point is that **the agent loop, skill instructions, executable files, and credentials can live in different places**. What makes the experience feel first-class is reliable discovery, path resolution, dependency preparation, tool routing, and lifecycle management.

This separation is supported by the ecosystem: the Agent Skills integration guide explicitly accommodates cloud-hosted agents, remote registries, configuration repositories, and dedicated tools for loading skill content. Local filesystem discovery is one implementation option. [Agent Skills](https://agentskills.io/client-implementation/adding-skills-support?utm_source=chatgpt.com)

Below, I’ll separate the landscape from the design choices, then describe the combination I would pursue for Bud.

## 1. Separate the problems that a shared repo can otherwise blur together

“Install a skill/MCP/plugin” can mean several different things:

| Component | What it contains or does | What Bud needs to provide |
|---|---|---|
| **Skill instructions and resources** | `SKILL.md`, reference documents, templates, supporting scripts | Discovery, progressive loading, consistent file identity, path resolution |
| **Execution environment** | Python/Node packages, system binaries, OS requirements, working directory | Dependency preparation and compatibility checks on the selected executor |
| **MCP integration** | A local process or remote service exposing tools and other capabilities | Connection/process ownership, authentication, routing, status, cancellation |
| **Runtime extension** | Hooks into prompts, tool execution, compaction, session state, or UI | A compatible host API and a defined place for extension code to run |
| **Operational state** | Conversations, running jobs, tool results, workspace changes, OAuth grants | Durable storage and lifecycle rules independent of definition updates |

The Agent Skills format covers a directory containing `SKILL.md` and optional supporting files. Its `compatibility` field can describe requirements, but it does not define a complete dependency resolver or execution environment. [Agent Skills](https://agentskills.io/specification?utm_source=chatgpt.com)

Git addresses versioning and distribution of much of the first row, plus declarations for the others. It does not establish that:

- A particular machine has the required Python packages.
- A configured MCP process has started successfully.
- A tool’s credentials are available at its execution location.
- Two machines have equivalent project workspaces.
- A plugin written against another agent’s internal APIs can run in Bud.

The contract I would build around is:

> For this task, the service interprets definition revision R, and every tool execution uses a compatible environment and the appropriate files from R on an explicitly identified executor.

That contract remains useful whether revisions come from git, a database, uploaded archives, or a package registry.

## 2. What the current landscape suggests

I checked current upstream documentation; the OpenCode material below is its current V2 documentation. Installed releases may differ.

| Project or standard | Relevant current behavior | Implication for Bud |
|---|---|---|
| **Pi** | Packages can combine skills, extensions, prompts, and dependencies. Its built-in tools expose operations that can be replaced with remote implementations, including an SSH example. | A hosted loop can retain the normal skill experience while file and shell operations execute remotely. [raw.githubusercontent.com](https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/packages.md?utm_source=chatgpt.com) |
| **Hermes** | For SSH and some sandbox backends, Hermes sends state including skills to the remote environment, then synchronizes changed state back. Other backends use mounts. | This is a direct precedent for making remotely executed skills available to an agent running elsewhere. [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/configuration?utm_source=chatgpt.com) |
| **OpenCode** | Skills can come from local directories or HTTP catalogs. A catalog supplies versions and file lists; supporting paths resolve from the skill directory. | Git need not be the runtime delivery protocol. A manifest and downloadable files can provide the required filesystem view. [OpenCode](https://opencode.ai/docs/skills/?utm_source=chatgpt.com) |
| **Skills over MCP** | An official extension defines skill discovery and retrieval through MCP, including file manifests with digests. The documentation says SDK and host support is still being implemented. | There is an emerging interoperability layer you could expose or consume, alongside your own package storage. [Model Context Protocol](https://modelcontextprotocol.io/extensions/skills/overview?utm_source=chatgpt.com) |
| **Ansible execution environments** | Automation content and runtime dependencies are packaged together for consistent execution in local and centrally managed contexts. | This is a useful precedent for the dependency problem once copying skill files is insufficient. [Ansible Runner Documentation](https://docs.ansible.com/projects/runner/en/latest/execution_environments/?utm_source=chatgpt.com) |

My reading is that **your architecture is compatible with first-class skills; the missing piece is a stronger execution abstraction**.

There is one substantial compatibility boundary. Pi extensions execute inside Pi’s process, and OpenCode server plugins execute inside its server with access to runtime-specific hooks and APIs. Distributing those files does not reproduce their host environment. [raw.githubusercontent.com](https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/extensions.md?utm_source=chatgpt.com)

I would therefore distinguish three product promises:

1. **Agent Skills compatibility:** instructions, resources, and executable helpers.
2. **MCP compatibility:** supported protocol capabilities and transports.
3. **Native runtime plugin compatibility:** explicitly supported runtimes or adapters.

The first two fit your current architecture well. The third is a stronger reason to support optional local agent workers.

## 3. The main pathways

These choices are partly independent. Git versus a database determines definition authority; archives versus OCI determines delivery; a daemon broker versus a local agent determines execution. You can combine them.

### A. Shared git repository, with pinned checkouts

This is the closest implementation to your proposal.

The service maintains or accesses the agent’s repo. Each daemon fetches a specified commit and checks it out into a revision-specific directory. The service loads instructions from the same commit.

**Why it is attractive**

You immediately get inspectable files, diffs, branches, history, and familiar editing tools. Users can customize their agent using normal development workflows. It also makes a good first prototype because there is little custom packaging machinery.

**Where the complexity appears**

Every participating machine becomes a git client. You need repository credentials, checkout management, concurrent editing rules, and a policy for dirty working trees. A branch moving does not mean every daemon has fetched it or can execute it.

I would make the execution unit an exact commit and keep separate directories for revisions that are still in use. Updating one shared checkout under running tasks creates avoidable version ambiguity.

**Best fit:** an initial implementation, especially for a technical audience that values direct repository editing.

This can remain a valid long-term architecture if the repos are small and fleet operations stay simple.

### B. Git-authored definitions, delivered as immutable packages

This is my preferred direction.

Users and the service edit a repository. An activation step resolves a commit and its package dependencies into an immutable manifest plus an archive or set of blobs. The service reads the instructions from that revision; selected daemons download and materialize its executable content.

A daemon needs a revision identifier and access to the package bytes. It need not have a writable git checkout or repository credentials.

**What this improves**

- Multiple revisions can coexist naturally.
- Installation can be staged and verified before a task uses it.
- The service can retain instructions and metadata when a daemon is offline.
- Git history stays available without becoming part of every tool invocation.
- The same distribution mechanism can later accept local directories, uploads, or other package sources.

**What you have to build**

A small publication and installation lifecycle: resolve, package, download, verify, prepare dependencies, report readiness, retain referenced revisions, and eventually clean up unused ones.

For a first version, this can be one manifest and one archive. Content-addressed storage—identifying a package by a hash of its contents—gives you a useful invariant without requiring a sophisticated registry.

**OCI is an optional implementation of this pathway.** ORAS supports distributing ordinary files with custom artifact types through OCI registries; using OCI for skill packages does not require executing those skills inside containers. [OCI Registry As Storage](https://oras.land/docs/commands/oras_push/?utm_source=chatgpt.com)

I would start with ordinary blobs unless registry interoperability is already important to your users.

### C. Database-authored configuration, with filesystem snapshots

Here, your existing backend stores versioned prompts, settings, skill references, and MCP declarations. It produces the same immutable filesystem snapshots described above.

Git becomes an import/export mechanism or an optional history mirror.

**Why consider it**

Your primary interfaces are mobile and web. Database-backed editing can be simpler for form-based settings, transactional changes, per-field validation, and concurrent updates. Users do not need to understand branches.

**Tradeoff**

You take responsibility for history, diffs, and conflict behavior that git already provides. Direct file editing and interoperability become less natural.

The key rule is to choose one authority. A writable database and writable git branch that independently define the “current agent” create a reconciliation problem.

**Best fit:** a product where most configuration happens through the clients and repository editing is secondary.

You can also mix representations carefully: git owns definition content, while the database owns deployment status and the pointer to the active revision.

### D. Daemon-owned skills and MCP, with a service-side catalog

This is the most incremental alternative to centralized installation.

Each daemon discovers its installed skills and MCP integrations, advertises a catalog, and handles local execution. The service caches the catalog and relevant instruction content.

A user could install a skill in a local directory and have it appear in Bud without first uploading it into a central repo.

**Advantages**

This fits existing local workflows and machine-specific integrations. It is particularly convenient for tools tied to a desktop app, private network, or locally configured environment.

**Tradeoffs**

An agent’s capabilities become dependent on particular machines. Reproducibility and cross-machine reuse require additional machinery. The service needs cached metadata to preserve your always-available experience when a machine disappears.

I would support this as an **import and development mode**, even if centrally managed definitions become the default. A daemon could advertise a local package and optionally publish a versioned copy into the agent definition.

**Best fit:** bringing existing local skills and integrations into Bud quickly.

### E. An always-on execution workspace alongside the service

Give the agent an isolated execution environment near the service. Skills, scripts, and some MCP servers run there. User machines remain additional execution targets.

This would make portable scripts and service-backed integrations available even when the user’s laptop is asleep.

**Advantages**

You control the environment, can provide dependencies consistently, and can offer a conventional filesystem experience near the agent loop.

**Tradeoffs**

You now operate user-code execution infrastructure. You also change where some work happens: the service workspace does not automatically contain the user’s local project files, desktop apps, devices, or GPU.

I would treat this as an optional executor type. It could be valuable for scheduled tasks and connector-heavy workflows without replacing user-owned machines.

**Best fit:** workflows that benefit from compute availability beyond the user’s daemon uptime.

### F. Hosted coordinator with optional local agent workers

Keep the service responsible for clients, history, credentials, scheduling, and cross-machine orchestration. Allow it to delegate a task to an agent runtime running near the workspace.

The daemon can launch that runtime as a worker process; you do not necessarily need to port the agent loop into the daemon’s implementation language.

**Why this deserves a place in the design**

It provides a route to native runtime extensions, local model use, and agent behavior that depends heavily on local hooks or process state.

The service can still coordinate several machines. Moving a particular task’s loop locally does not require reducing the service to a proxy.

**Costs**

You must define parent/child context, model budgets, cancellation, event reporting, permissions, and ownership of results. Native terminal or UI extensions may still need adapters for your mobile/web experience.

Local placement also does not automatically provide offline operation: a worker using a remote model through your backend still depends on that connection.

**Best fit:** a compatibility mode and specialized execution option. I would introduce it when concrete plugins or workloads justify it.

A live network filesystem is another possible bridge, but I would reserve it for development conveniences. It adds a connectivity dependency to file access while leaving dependency preparation and process placement unresolved.

## 4. How I would structure the recommended combination

I would combine **B as the deployment model**, **D as a local import/development path**, and leave room for **E and F as additional executor types**.

```mermaid
flowchart TD
    G["Agent definition repository"] --> R["Immutable revision store"]
    R --> S["Service: agent loop and skill catalog"]
    R --> A["Daemon A: installed packages"]
    R --> B["Daemon B: installed packages"]
    U["Mobile and web clients"] <--> S
    S <-->|WebSocket| A
    S <-->|WebSocket| B
    S <--> C["Service tools and remote MCP"]
```

The service and daemons use the same revision identity. They do not need identical absolute paths or identical sets of locally materialized files.

### Define a few concepts before choosing a package format

| Concept | Meaning |
|---|---|
| **Agent definition** | Editable prompts, settings, skill references, MCP declarations, and environment requirements |
| **Agent revision** | An immutable resolved definition, associated with a source commit and package digests |
| **Deployment** | A revision made available on a particular executor, with installation and readiness status |
| **Execution context** | The selected machine, workspace, revision, environment, and credential binding for a task |
| **Run state** | The conversation, task progress, tool executions, and results associated with that task |

A definition repo could contain an agent manifest, prompt files, skill directories, MCP declarations, and lockfiles. I would keep standard `SKILL.md` packages intact and put Bud-specific deployment metadata alongside them or in the enclosing manifest.

That preserves compatibility while letting Bud express requirements the skill format does not standardize.

### Make skill activation resolve the execution location

Consider a skill with instructions that refer to `scripts/render.py`.

The useful flow is:

1. The service discovers the skill’s name and description from revision R.
2. When the skill is selected, Bud chooses or confirms its execution context.
3. The target daemon ensures the required package and environment are ready.
4. The service loads the instructions and supplies the correct skill root for that executor.
5. File and shell operations run against that context.

The model should never receive a service checkout path and then be expected to use it in a daemon shell.

Keep **skill root** and **workspace directory** separate. A helper may live in an installed package while its inputs and outputs belong to the user’s project. Some existing scripts assume they can write beside themselves; those may need a writable per-run copy or a compatibility adjustment.

For multiple machines, preserve workspace affinity. Installing the same skill on a Mac and a Linux VM does not transfer the PDF, source checkout, or browser session the skill needs. Artifact movement should be explicit.

### Treat “configured,” “installed,” and “ready” as different states

A useful first-class experience might show:

- Configured for this agent.
- Downloading on the selected machine.
- Installed but missing a dependency.
- Ready.
- Waiting for authentication.
- Unavailable because the machine is offline.

The service should route calls using observed readiness, not merely the existence of a configuration file.

You also do not need a fleet-wide atomic update. A task can use R on the machines where R is ready, while other tasks finish on an older revision. An unavailable required machine can remain pending without making the whole agent unusable.

### Package environments separately from instructions

I would support progressively stronger environment options:

1. **Declared host prerequisites**, checked before use.
2. **Managed language environments** for Python/Node dependencies.
3. **Optional containers** for dependency-heavy integrations.

A single definition can reference different environment builds for different platforms. The instruction and script revision remains identifiable even when native dependencies differ.

Container packaging is useful, but it should not become mandatory for every skill. A skill that interacts with native macOS applications still needs an appropriate host execution path.

### Give MCP a clear owner

For local MCP integrations, there are two credible bridge designs:

| Design | Where the MCP client lives | Main advantage | Main cost |
|---|---|---|---|
| **Daemon broker** | On the daemon, near the MCP process or local endpoint | Process ownership and local environment handling stay together | Your internal bridge must preserve the MCP features you support |
| **Service client with remote transport** | In the service; the daemon carries messages to/from the local process | More protocol handling can remain in one service-side implementation | Process lifetime and disconnect handling cross the network boundary |

MCP permits custom transports while requiring preservation of its protocol semantics. Your existing outbound WebSocket can carry the internal bridge; a user machine does not need an inbound public endpoint. [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports?utm_source=chatgpt.com)

Given your existing daemon execution machinery, I would initially favor a daemon broker. However, “MCP support” should have an explicit scope. A bridge exposing only tool names and text responses will miss resources, structured results, progress, user-input interactions, and other capabilities.

I would use these placement defaults:

| Integration | Default location |
|---|---|
| Remote SaaS MCP using service-owned credentials | Service |
| Local stdio MCP using the machine’s files or applications | Daemon |
| HTTP MCP reachable only on the user’s LAN | Daemon |
| Executable integration using centrally held secrets | Isolated service worker, where practical |

One current compatibility wrinkle: MCP revision `2026-07-28` uses per-request metadata and discovery, while earlier revisions use an initialization handshake. Keep protocol-version handling inside the adapter and make Bud’s execution identity independent of a particular MCP session model. [modelcontextprotocol.io](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning?utm_source=chatgpt.com)

For disconnects, retain execution IDs and outcomes where possible. A lost response can mean “the operation completed but the result was not delivered.” Automatically replaying a side-effecting tool call is unsafe unless you can establish that it is idempotent or deduplicate it.

### Preserve the credential boundary explicitly

This is the main limit on universal compatibility with arbitrary local integrations.

MCP’s HTTP authorization flow and stdio credential handling are different: the specification describes HTTP authorization and directs stdio integrations to obtain credentials from their environment. [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization?utm_source=chatgpt.com)

If a local MCP server expects a raw provider token, putting that token in its environment exposes it to the process and potentially the machine’s administrator.

Your options are:

- Run the integration in a service-controlled environment.
- Use an integration that can call your scoped service broker.
- Issue a limited or short-lived credential where supported.
- Deliberately allow that credential onto the selected host.

An opaque credential reference cannot transparently satisfy every existing script.

Also separate authorization to call Bud from the downstream provider credential. MCP’s security guidance explicitly rejects blind token passthrough that confuses those resource boundaries. [Model Context Protocol](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices?utm_source=chatgpt.com)

The definition can request capabilities; account and host policy should determine which are granted.

### Keep editing convenient

Immutable deployments need an editable counterpart.

I would support a development working tree with a known base revision. The user or agent edits it, tests the changes in an explicit development context, then publishes a new revision for subsequent work.

For concurrent changes, submit against the expected base revision and surface conflicts. Avoid silently synchronizing competing edits to executable scripts.

Activation can be automatic under your normal product rules; it does not have to introduce a manual release ceremony. The important distinction is that Bud knows when the active definition changed.

Pinning a definition improves traceability, but does not make an entire run reproducible: external APIs, model behavior, and working files may still change.

## 5. Self-hosted git and S3: several workable implementations

There are two separate requirements here:

1. Preserve genuine git history.
2. Offer a normal git remote that users can clone, fetch, and push.

You can satisfy the first without exposing the second immediately.

### Option 1: Bare repositories on durable disk

This is the simplest conventional git hosting model.

Your service manages bare repositories, with authenticated access if needed. Git’s `git-http-backend` supports fetching and pushing over HTTP, so a full repository hosting product is optional. [git-http-backend Documentation](https://git-scm.com/docs/git-http-backend?utm_source=chatgpt.com)

For a small self-hosted installation, this can be:

- Your existing service and database.
- A directory for bare repositories.
- A directory for published packages.

Production can use object storage for packages while retaining ordinary repository storage.

### Option 2: Git history stored as bundles, packages stored as blobs

Git bundles can carry repository objects and refs, including full or incremental history. They can be cloned or fetched from, but they do not themselves accept `git push`. [git-bundle Documentation](https://git-scm.com/docs/git-bundle?utm_source=chatgpt.com)

For small agent definitions, a service could:

1. Load the current bundle into a temporary repository.
2. Apply an edit against an expected parent revision.
3. Create a new commit and bundle.
4. Store the bundle and deployment package under immutable keys.
5. Advance the active reference through a controlled update.

This gives you real git history backed by object storage, while clients interact with Bud’s API. A standard git endpoint can be added separately.

The tradeoff is bundle transfer and rewriting overhead. I would start with simple full bundles and introduce incremental storage only if measurements justify it.

### Option 3: An object-storage-aware git remote

This is also viable; it is not necessary to invent the entire concept. AWS Labs’ `git-remote-s3` implements an S3 git remote using bundles, with explicit handling for concurrent writes. [GitHub](https://github.com/awslabs/git-remote-s3/blob/main/README.md?utm_source=chatgpt.com)

I would evaluate it as an implementation option, particularly if direct S3 remotes matter. It adds remote-helper installation and storage-specific behavior, which may be less convenient than keeping that machinery behind your service.

### Keep object storage semantics explicit

Amazon S3 provides atomic updates to individual objects, and conditional writes can detect conflicting updates. That does not provide a transaction spanning multiple objects. [Amazon Simple Storage Service](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html?utm_source=chatgpt.com)

A straightforward publication pattern is therefore:

- Upload immutable content first.
- Verify that it exists.
- Advance one authoritative revision pointer in the database or through a conditional object update.
- Clean up unreferenced content later.

For S3-compatible implementations, verify the particular conditional-write guarantees you rely on.

My preference would be **a filesystem/blob-store interface for published revisions, with git history implemented independently**. That keeps a simple local installation possible and avoids requiring GitHub, AWS, or a registry service.

## 6. Where Skills over MCP fits

The new Skills extension is unusually relevant to your proposal. It provides discovery and retrieval of instructions and supporting files, with manifest-based integrity checking. However, it does not provision execution environments or guarantee that historical versions remain available forever. It also permits dynamic content. [Model Context Protocol](https://modelcontextprotocol.io/extensions/skills/overview?utm_source=chatgpt.com)

I would consider it an interoperability adapter:

- Bud’s package store remains responsible for retained, versioned content.
- Bud can expose selected skills through MCP.
- Bud can import skills from compatible MCP servers.
- Bud still decides where executable helpers run and how their dependencies are prepared.

That gives you a standards-oriented interface without making your deployment model depend on every client implementing the extension immediately.

## 7. What I would build first

I would test the architecture with a small, deliberately varied set of integrations:

| Example | What it validates |
|---|---|
| A Markdown-only skill | Discovery and instruction loading |
| A skill with references, assets, and a Python helper | File layout, paths, dependencies, and workspace behavior |
| A local stdio MCP server accessing machine-specific data | Process ownership and daemon routing |
| A remote HTTP MCP integration with service-held credentials | Central authentication and availability |
| A skill edited during development | Drafts, version changes, and activation behavior |

Run those across two machines, disconnect one, update a definition during a task, and verify that Bud can explain which revision is available where. Those exercises will expose more architectural issues than an elaborate package schema designed up front.

My starting choices would be:

| Decision | Initial choice |
|---|---|
| Agent loop | Existing service |
| Definition authoring | Git-backed repo |
| Deployment unit | Immutable revision with resolved package references |
| Delivery | Simple archives/blobs over your existing infrastructure |
| Local MCP | Daemon-owned broker |
| Remote credentialed integrations | Service-owned connections |
| Local skill editing | Working tree plus explicit development revision |
| Heavy dependencies | Optional managed environments |
| Native runtime plugins | Delegated worker mode when justified |

The highest-value thing to establish is the execution contract: **the service knows what a capability means and which revision it belongs to; the selected executor has the files, environment, access, and lifecycle support to run it.** Once that works, git hosting and package distribution become replaceable implementation choices, and you preserve the advantages that motivated the hosted agent loop in the first place.
