# Phase 2: Machine and Bud split

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Built, not committed or deployed (2026-12-01). Slices 2a, 2b and 2c are implemented except the file viewer widening (see "Open items"). The daemon changes are not released.

## Objective

Today's `bud` (a claimed daemon) becomes two things: a `machine`, and a `bud`
that is a portable agent with one or more threads. A Bud uses machines through
grants and can exist with none. This delivers the first-run flow: message a
first Bud with no machine, then add one.

## Context

- Decisions: D1, D2, D3, D7, D12, D13, D14 in
  [the detailed design](../../design/bud-as-agent-machines-and-terminals.md).
- Blockers: B10 to B22a there. §4.2 there lists which tables keep `bud_id`
  (agent meaning) and which are renamed to `machine_id`.

## Design summary

- `machine` takes the device columns and **keeps the existing id values**
  (daemon identity files hold them). `bud` keeps name and colour, gains the
  agent columns, and gets **new ids**.
- Migration: one Bud per existing device, with a default grant to that
  machine. Threads stay under the Bud made from their device. URL shape is
  unchanged.
- `bud_machine (bud_id, machine_id, created_by_user_id, is_default, …)` holds
  grants. Machines are account-level; a machine can have no grants.
- The agent environment lists each granted machine. Tools that need a machine
  use the default unless told otherwise.

## Tasks

### Slice 2a: split the table (mechanical, no behaviour change)

After this slice every Bud has exactly one machine, as today.

1. Migration, hand-reviewed SQL:
   1. Create `machine` from the device columns of `bud`, same ids.
   2. Rename machine-meaning `bud_id` columns to `machine_id` and repoint
      their foreign keys (list in the design, §4.2).
   3. Create `bud_machine`; insert one default grant per existing Bud.
   4. Issue new Bud ids; rewrite `bud_id` in `thread` and every table that
      carries it as thread identity. Drop and recreate the composite foreign
      keys around the rewrite.
   5. Rewrite the target `bud_id` inside stored automation definitions (and
      their revisions) to the new Bud ids, in this same migration. The
      resolver looks the target up by `definition.bud_id` and fails with
      `automation_target_not_found` if it is missing
      (`service/src/personal-data/automations.ts:45,135`,
      `automation-model.ts:43`), so leaving this for a later slice would break
      every existing automation in between. `target.thread_id` and
      `origin_thread_id` are thread ids and do not change.
   6. Rewrite the same ids in pending automation reviews, which hold their
      own copy of the definition:
      - `automation_proposal.definition`. Reconciliation marks a proposal
        stale when the copy differs from the rule's draft
        (`automation-proposals.ts:80`), so rewriting the draft and not the
        copy would invalidate every pending approval.
      - `automation_bootstrap_proposal`: mark pending rows `stale` instead
        of rewriting them. The row stores `fingerprint`, a SHA-256 of the
        canonical JSON of `frozen` (`automation-bootstrap-proposals.ts:24,183`),
        which SQL cannot recompute, so a rewritten row would fail its own
        check. A stale proposal is re-proposed by the agent. Decided rows
        are history and are left as they are.
      - The `bud_id` columns on both tables are thread identity and are
        covered by step 4.
   7. Add `bud.origin_machine_id`, set to the machine each Bud was made from.
      Historical file links need it from slice 2b on (see 2b task 13).
   8. Drop the device columns from `bud`.
   9. Make `created_by_user_id` `NOT NULL` on `bud`, `machine` and `thread`;
      add unique `(id, created_by_user_id)` on `bud` and `machine`.
   10. Recreate the triggers and functions that reference these names
      (migrations 0040, 0042, 0043, 0046, 0049, 0050, 0069).
2. Post-migration checks, as a query set kept with the slice: no row with a
   null owner; every thread has a Bud; every Bud has exactly one default
   grant; no orphaned `machine_id`; every automation definition's target
   resolves to a Bud; every pending proposal's definition
   copy equals its rule's draft; no bootstrap proposal is left pending; every Bud has an origin
   machine; row counts per table unchanged. Run them on the local
   copy during development and on production after the deploy.
3. Service code: wherever `thread.budId` was used to reach a daemon, resolve
   the Bud's default machine. Rename types, repository functions, the gateway
   session map and router calls (`sendFrameToBud` becomes machine-addressed).
4. One helper for "this thread may use this machine" (owner match plus grant).
   Use it at every point a machine is touched.
5. REST and SSE: machine routes move from `/api/buds/:budId/…` (sessions,
   proxy sessions, proxied sites, file sessions, browser) to
   `/api/machines/:machineId/…`. `GET /api/buds` returns agent Buds;
   `GET /api/machines` returns the inventory. `terminal.bud_offline` /
   `bud_online` become machine events.
6. Error codes `BUD_DISCONNECTED` and `BUD_BUSY` are renamed for machines
   (AGENTS.md §7).
7. Local model ids embed a machine id whose value is unchanged. Rename the id
   prefix and rewrite stored ids in the same migration, in every place a
   model id is persisted:
   - `thread.model_id` and automation JSON.
   - `agent_invocation.model`. An invocation keeps its own copy, and the
     worker reads it in preflight and execution
     (`service/src/agent/invocation-executor.ts:42-44`), so a queued or
     parked invocation would keep the old prefix after its thread migrated.
     Rewrite all rows; the resumable ones are the ones that matter.
   - Grep the schema for other stored model ids before writing the SQL and
     list each as rewritten or not applicable.
8. Web: types, hooks and the settings modal follow the rename. The rail still
   shows Buds; device facts come from the Bud's default machine.

### Slice 2b: grants, and a Bud with no machine

1. Bud CRUD: create (name, colour, default model, optional machine), rename,
   delete. Deleting a Bud deletes its threads; deleting a machine never does.
2. Grant routes: add a machine to a Bud, remove it, set the default.
3. Revocation. Removing a grant ends everything that Bud's threads hold on
   that machine, not only terminals. Owning the machine is not enough: the
   user still owns it after one Bud loses its grant, and today's file-session
   lookup checks only the session id and the viewer
   (`service/src/files/file-session.ts:383-398`).
   - Terminals: access is denied at once (the session is marked closed and
     every route and tool refuses it), and the close is made durable. Today
     `closeSession` sends `terminal_close`, ignores whether it was delivered,
     and marks the row closed
     (`service/src/runtime/terminal-session-manager.ts:231-249`). With the
     machine offline that leaves the detached holder and its processes
     running behind a row that says closed.
     - Record a pending close keyed by machine id and session id, in the
       same transaction that withdraws access (grant removal, session marked
       closed). There is no window in which access is gone and the close is
       not recorded. This applies to every close path, not only revocation.
     - On each reconnect, resend `terminal_close` for that machine's pending
       closes. Clear a pending close only on the daemon's confirmed
       acknowledgment (task 15). Nothing else clears it: today's `closed`
       status and the reconnect report's session list prove nothing (see
       task 15), so absence from the report is not a signal.
     - Pending closes are keyed by machine, not by owner or Bud, so they
       survive the Bud being deleted and the machine being re-claimed.
   - File sessions created through one of the Bud's threads: marked revoked
     with a `grant_removed` reason; an attached stream is ended with an
     explicit error, not left to drain.
   - Proxy sessions, proxied sites and web views opened by the Bud's threads
     on that machine: closed the same way.
   - Browser sessions and viewer visits for the Bud's threads on that
     machine: ended.
   - Every thread-derived session lookup (file, proxy, browser) rechecks the
     grant through the slice 2a helper on each request, so a session missed
     by the sweep still fails. Sessions that belong to the machine itself
     (opened from the machine inventory, no thread) are unaffected.
   - Other Buds' sessions on the same machine are untouched.
   - Re-adding the grant does not revive revoked sessions.
4. Machine re-claim by another user revokes grants, with the same effects as
   task 3 (extend the `browser_claim_retirement` pattern).
5. Thread creation takes a Bud and no machine. Sign-up or first message
   creates a barebones Bud with no grants.
6. Bud-level default model and reasoning effort; new threads inherit; the
   per-thread override stays. The model catalog is requested by Bud; local
   models appear when their machine is granted.
7. Agent environment (D7): snapshot lists granted machines with status;
   terminal tools are offered when any granted machine is online; a call
   against an offline machine fails for that call only; with no machine, a
   truthful note replaces the offline note.
8. Runtime context block naming machines (name, OS, online) and open
   terminals, placed per the append-only prompt design.
9. `terminal_open {machine?}`; terminal results name the machine.
10. Browser and web-view tools use the default machine. `thread_web_view` is
   keyed by thread and site.
11. Automations: "new thread" mode means a new thread on the target Bud;
    admission is capped per Bud. Stored target ids were already rewritten in
    slice 2a.
    - Preflight today defers every automation to `waiting_for_bud` when the
      environment is not normal, before it looks at the model
      (`service/src/agent/invocation-executor.ts:41`). Applied unchanged to a
      Bud with no machine, an automation would wait until it expired.
    - New rule, by what the automation depends on:
      - Bud has no granted machine: run. There is nothing to wait for; the
        turn gets the same "no machine" environment as a human chat.
      - Selected model is local to a machine: wait for the model
        (`waiting_for_model`) until that machine is granted, online and
        serving it. This check comes first and does not depend on the
        default machine.
      - Bud has granted machines and none is online: wait until one is back
        online, as today (the status is renamed for machines). Whether a
        turn uses the terminal is decided by the agent while it responds, so
        preflight cannot know in advance that an automation is service-only.
    - <!-- SPEC:TODO --> Known gap: a service-only automation (one that only
      needs service-side data) could run while its Bud's machines are
      offline, but it waits with the rest. Closing this needs a way to know
      the dependency before the turn, such as a declaration on the
      automation or running the turn and parking only when a terminal tool
      is first called.
12. Machine presence moves to the owner-scoped feed; remove it from the
    terminal stream.
13. File open from history. This ships here, not in 2c, because this slice
    is the first point where a Bud can have a second machine or a different
    default. It needs no daemon change.
    - `path_context` records `machine_id` (renamed from phase 1's stamp).
    - At open time, recheck that the Bud still has a grant to that machine.
      If the grant is gone or the machine is offline, return an explicit
      "unavailable" result. Never fall back to another machine: two machines
      can both have a file at the same path, and the wrong one would open
      without any error.
    - Legacy provenance rule: a message stamped before phase 1, with a cwd
      and no machine, resolves to `bud.origin_machine_id` (set in slice 2a),
      so the rule does not depend on the default staying put.
14. Web: Bud create and settings (name, colour, model, machines); machine
    inventory page with the install-claim flow wired to a working "add
    machine" control; empty state for a Bud with no machine; the claim page
    lands on the machine, with an option to add it to a Bud.
15. Daemon: a close that proves the holder is gone. This slice needs a
    daemon release because neither existing signal is proof:
    - `handle_close` looks only in the in-memory session map and sends
      `closed` even when it finds no entry or `kill()` fails
      (`bud/src/terminal/manager.rs:1232-1257`). After a daemon restart the
      map is empty while the detached holder is still running.
    - The reconnect report takes its lists from the journal that phase 0
      found is never written (`bud/src/app.rs:1418-1450`).

    Changes:
    - `handle_close` resolves the session through the holder registry
      (`stem::registry`), not the in-memory map: attach to or signal the
      holder found there, kill it, and verify it has exited.
    - The reply distinguishes outcomes: `closed` with a confirmation field
      only when the holder is verified gone or the registry has no holder
      for that session; an explicit failure otherwise, which leaves the
      pending close in place for the next retry.
    - A capability in `hello` marks daemons that confirm closes. For a
      machine without it, pending closes stay pending and are retried once
      it upgrades; the service does not treat its `closed` as confirmation.

### Slice 2c: daemon and wire

1. Wire field `bud_id` becomes `machine_id` everywhere the identity crosses
   the wire, on both transports, not only in `hello`:
   - `hello` and the enrollment/handshake responses that return the id
     (`hello_ack` on WebSocket; the gRPC handshake response,
     `service/src/grpc/control-gateway.ts:387`).
   - `reconnect_report`, which the daemon sends on both transports
     (`bud/src/app.rs:761,1064,1418`) and both gateways validate against the
     connected identity (`service/src/ws/bud-connection.ts:630`,
     `control-gateway.ts:533`). A mismatch is logged and the report is
     dropped, so a missed rename fails quietly: the daemon connects and
     terminal reconciliation never runs.
   - The proto schema (`proto/bud/v1/bud.proto` has seven `bud_id` fields;
     classify each as machine or agent) and fixtures.
   The daemon reads an identity file that still says `bud_id` and rewrites it
   on next save. Service deploys first and accepts and emits both until
   daemons have upgraded; then the old field is removed.
2. File viewer (D14): widen the daemon's file-read root check beyond the
   single workspace root. Requests still resolve through the owned thread and
   a granted machine. This is the only file-viewer work that needs the new
   daemon; history routing shipped in 2b.
3. Browser module: `thread_id` and `owner_user_id` semantics are unchanged;
   confirm the one-workspace-per-thread rule holds when several Buds share a
   machine.

## Implementation notes (slice 2a)

Written while building, so a later reader does not have to rediscover them.

**Schema** (`service/src/db/schema.ts`, migration `0072_fancy_hardball.sql`)

- `machine` is the old `bud` table renamed, with `bud_id` renamed to
  `machine_id`. Foreign keys that pointed at it followed the rename, which is
  right for every machine-meaning column. Existing machine ids keep their
  `b_<ULID>` values; new ones are `m_<ULID>`.
- `bud` is a new table: `bud_id` (`bud_<ULID>`), `name`, `accent_color`,
  `origin_machine_id`, `tenant_id`, `created_by_user_id NOT NULL`,
  `created_at`. `machine.display_name` and `machine.accent_color` are gone:
  a Bud's name is the old `coalesce(display_name, name)`.
- `bud_machine (bud_id, machine_id, is_default, created_by_user_id, …)` with
  composite foreign keys to `bud` and `machine` on the owner, and a partial
  unique index for one default per Bud.
- Renamed to `machine_id`: `device_auth_flow`, `device_install_claim`
  (`redeemed_machine_id`), `terminal_session`, `terminal_command`,
  `device_session`, `transport_session`, `bud_operation`, `bud_stream`,
  `proxy_session`, `proxied_site`, `proxied_site_viewer_grant`,
  `proxied_site_viewer_session`, `thread_web_view`, `file_session`,
  `audit_event`, `browser_resource`. Their `…_bud_…` index names became
  `…_machine_…`. The tables `bud_operation` and `bud_stream` keep their names.
- Keep `bud_id` (now the agent, rewritten to the new ids): `thread`,
  `agent_invocation`, `data_source_request`, `automation_proposal`,
  `automation_bootstrap_proposal`, `web_retrieval_request`,
  `web_retrieval_artifact`, `browser_handoff`, `browser_viewer_visit`.
- Carry both: `data_access_request` and `browser_session` keep `bud_id` (the
  thread's Bud) and gain `machine_id`. `browser_handoff` and
  `browser_viewer_visit` reach their machine through their session, so they
  did not need a column.
- One Bud per `(machine, owner)`: a machine yields a Bud for its owner with a
  default grant. A user who still has threads on a machine that another user
  owns gets a Bud of their own with no grant, so "thread owner = Bud owner"
  holds for every row.
- Also in the migration: unowned machines (dev enrollments) are deleted;
  `agent_invocation.status` `waiting_for_bud` becomes `waiting_for_machine`;
  message `path_context.bud_id` becomes `path_context.machine_id`; the model id
  prefix `bud-local:` becomes `machine-local:` in `thread.model_id`,
  `agent_invocation.model`, `llm_call.model`,
  `agent_context_checkpoint.source_model` and the automation JSON.
  Not rewritten: model ids inside `message.metadata` (display history only).
- Triggers: `retire_bud_browser_claim` is replaced by
  `retire_machine_browser_claim`; `browser_state_changed` now notifies with
  `machine_id` (a hand-off resolves it through its session, a thread through
  its Bud's grants); `browser_state_bud` is `browser_state_machine`;
  `bud_thread_owner_changed` fires on both `bud` and `machine`.

**Code**

- `MachineId` and `BudId` are named types in `schema.ts`. While refactoring
  they were branded so the compiler rejected one passed as the other; that is
  how every "reach a machine through a thread's Bud" site was found.
- `service/src/machines/grants.ts` is the one place that answers "may this
  thread use this machine": `getThreadMachine`, `threadMayUseMachine`,
  `listGrantedMachines`, `getDefaultMachine`, `getDefaultMachineForThread`.
- `TerminalSessionStore.openTerminal` takes an optional `machineId`. Omitted,
  it uses the default machine of the thread's Bud; named, the Bud must hold a
  grant. New errors: `no_machine`, `machine_not_granted`.
- The agent environment is built from the Bud's granted machines:
  `{ mode: normal | machine_offline | no_machine, bud_id, machine_id,
  machine_status, reason, machines[], tools }`. `mode` follows the default
  machine. `bud_offline`, `bud_disconnected`, `bud_status` and
  `BUD_DISCONNECTED` are renamed to their `machine` forms.
- `ProviderInvocationContext` carries `machineId` (the default machine, or
  null). A machine-local model is routed to the machine named in its id after
  a grant check, not to the thread's default machine.
- Browser: the agent context carries `budId` and `machineId`. Dispatch,
  viewer inventory, evidence and mobile visits each recheck the grant in SQL;
  the cleanup sweep closes a workspace whose grant is gone. The browser accent
  colour is the Bud's.
- File open resolves its machine from where the message was produced
  (recorded `machine_id`, else `bud.origin_machine_id` for a stamp with a cwd
  and no machine, else the default machine) and returns
  `FILE_MACHINE_UNAVAILABLE` instead of falling back. This is 2b task 13,
  done here because the 2a helper made it the natural shape.
- A newly claimed machine with no grant gets a Bud of its own, so 2a behaves
  as before. Slice 2b removes that.
- The dev enrollment bypass needs `DEV_BUD_TOKEN_BYPASS_OWNER`, because a
  machine must have an owner.

**REST**

- `GET /api/buds` returns agent Buds: `{ bud_id, name, accent_color,
  created_at, default_machine_id, machines: [machine + is_default] }`.
  `PATCH /api/buds/:budId` takes `{ name?, accent_color? }`.
- `GET /api/machines` returns the inventory with `bud_ids`.
- Moved from `/api/buds/:budId/…` to `/api/machines/:machineId/…`: `sessions`,
  `proxy-sessions`, `proxied-sites`, `file-sessions`, `browser`,
  `browser/lifecycle`, `browser/state`. Errors use `machine_not_found`.
- Machine resources serialize `machine_id` where they said `bud_id`.
  Terminal presence events are `terminal.machine_offline` /
  `terminal.machine_online` with `machine_id`.
- Device claim: the public flow has `approved_machine_id`; approval returns
  `{ machine_id, bud_id }`. The daemon-facing poll still returns `bud_id`
  until slice 2c.

**Still `bud_id` on the wire** (slice 2c): `hello`, `hello_ack`,
`reconnect_report`, `data_attach`, the device-auth poll response, and the
proto schema. `BUD_BUSY` is produced by the daemon and is renamed with it.

## Implementation notes (slices 2b and 2c, in progress)

**Daemon (done, not released)**

- Confirmed close (2b task 15). `stem::registry::Registry::terminate` finds a
  holder on disk, asks it to exit, escalates to SIGKILL, and returns only once
  it is seen gone (`Killed`) or was never running (`NoHolder`). It signals a
  pid only when that pid is known to be the session's holder: its socket just
  answered, or its command line names the session directory. `handle_close`
  uses it and replies `terminal_status` `closed` with
  `info: { close_confirmed: true, holder }`, or `close_failed` with
  `info.error`. `hello` advertises `terminal_close_confirmed`.
- Wire rename (2c task 1). The daemon sends and reads `machine_id` in
  `hello`, `hello_proof`, `hello_ack`, `data_attach`, `reconnect_report` and
  the device-auth poll response. The proto schema fields are renamed (field
  numbers unchanged, so the binary form is identical). An identity file that
  says `bud_id` is read and rewritten with `machine_id` on first load.
  `BUD_BUSY` is now `MACHINE_BUSY`; the service accepts both.
- The daemon does not accept both names in one frame: the transitional service
  sends `machine_id` and `bud_id` together, the upgraded daemon reads the
  first and the previous daemon the second.

**Service (slice 2b)**

Schema (migrations `0073_illegal_silverclaw.sql`, `0074_*.sql`):
`terminal_pending_close (machine_id, session_id, reason, attempts,
last_sent_at, last_error)`; `bud.default_model_id`,
`bud.default_reasoning_effort`, `bud.deleted_at`; `thread_web_view` keyed by
`(thread_id, proxied_site_id)`; `device_install_claim.grant_bud_id`.

- **Durable terminal close.** Every close path goes through
  `closeTerminalRow`, which marks the row closed and records a pending close
  in the same transaction. `terminal_close` is sent when the machine is
  connected and resent on each reconnect (`resendPendingCloses`). Only
  `terminal_status` `closed` with `info.close_confirmed` from the machine
  itself removes the row; `close_failed` records the error and keeps it. A
  close the daemon announces without proof is answered with a `terminal_close`.
  A thread can now be deleted while its machine is offline.
- **Revocation** (`service/src/machines/revocation.ts`). `removeGrant`,
  `deleteBud` and `deleteMachine` run in one transaction each: terminals of the
  Bud's threads on the machine are closed (with pending closes), their file and
  proxy sessions revoked with the reason, their web views detached, their
  browser workspaces marked to close and viewer visits deleted. After commit
  the caller resets attached streams and finishes the terminals. Nothing is
  revived by adding the grant back. What the owner opened on the machine with
  no thread, and other Buds' resources, are untouched.
- **Per-request recheck.** File and proxy session lookups, the thread web view,
  browser dispatch, viewer inventory, evidence and mobile visits each require
  the grant on every use, so a session a sweep missed still fails.
- **Buds are soft-deleted** (`deleted_at`), like threads: invocations, browser
  workspaces and review records reference threads without cascading, so a hard
  delete would fail on history. Deleting a Bud soft-deletes its threads and
  removes its grants.
- **Deleting a machine** removes its grants with the same effects and deletes
  the row. Its pending closes go with it: a deleted machine cannot
  authenticate, so nothing could deliver them.
- **Re-claim by another user** is not reachable: claiming an installation that
  another user owns is refused (`installation_claim_conflict`), and the grant
  foreign key refuses a change of machine owner while grants exist.
- **Claiming a machine creates no Bud.** `approve` takes an optional `bud_id`
  and an install claim an optional `bud_id` (`grant_bud_id`): the machine is
  granted to that Bud, as its default if it has none. The dev enrollment
  bypass still makes a Bud, for the smoke scripts.
- **First Bud.** Creating a user profile creates one Bud named "Bud" with no
  machine.
- **Default model.** A thread created with no model copies its Bud's
  `default_model_id` and effort at creation.
- **Environment.** `mode` still follows the default machine. Terminal tools are
  offered while any granted machine is online; web view and browser tools
  follow the default machine. With more than one machine, or a default that
  is offline while another is online, the runtime instruction names the
  machines. A single online machine adds nothing, so those prompts are
  unchanged.
- **`terminal_open { machine? }`** takes a machine name. `terminal_list` adds
  `machines` and each terminal's `machine`; send/observe/wait results add
  `machine`. All three only when the Bud has more than one machine.
- **Automations.** Preflight: a machine-local model is checked first against
  its own machine; a Bud with no machine runs; a Bud with machines waits only
  while none is online.
- **Presence.** The owner feed (`/api/me/thread-list/stream`) sends
  `machine_presence { machine_id, status }` to the machine's owner.

REST added in 2b:

- `POST /api/buds` `{ name?, accent_color?, machine_id?, default_model?,
  default_reasoning_effort? }` → 201 Bud. `DELETE /api/buds/:bud_id` →
  `{ ok, bud_id, threads_deleted }`.
- `PATCH /api/buds/:bud_id` also takes `default_model` (null clears) and
  `default_reasoning_effort`. Buds serialize `default_model` and
  `default_reasoning_effort`.
- `PUT /api/buds/:bud_id/machines/:machine_id` `{ is_default? }` grants a
  machine or moves the default; `DELETE` on the same path removes the grant
  (`404 grant_not_found`). Both return the Bud.
- `DELETE /api/machines/:machine_id` → `{ ok, machine_id }`.
- `POST /api/device-auth/flows/:flow_id/approve` `{ bud_id? }`;
  `POST /api/device-install-claims` `{ bud_id? }`, serialized as
  `grant_bud_id`.

Deviations from the task list:

- **Presence stays on the terminal stream as well** (task 12 said to remove
  it). The terminal pane uses `terminal.machine_offline` /
  `terminal.machine_online` to re-ensure its own terminal when that machine
  returns, and the events now name their machine. The owner feed is what
  drives Bud and machine status elsewhere.
- **Runtime context placement** (task 8). The append-only prompt design is
  still a proposal: runtime instructions are inserted after the system prompt
  today. The machines note uses that same slot and is omitted for a Bud with
  one online machine. Open terminals are not listed in it; `terminal_list`
  and the compaction block already carry them.
- **File viewer widening (2c task 2)** was built last. See "Open items" below.

Verified with the real daemon (`service/src/scripts/smoke-*.ts`, which now
take `SMOKE_BUD_BINARY` to run another daemon build):

- Terminal smoke on WebSocket and on gRPC, with the upgraded daemon and with
  the released v0.1.29 daemon: all four pass against the transitional service.
- `pnpm smoke:ws-terminal:offline-close`: a terminal is closed while the
  daemon is down; a fresh daemon process with no memory of it reconnects,
  kills the holder (checked by pid on the machine), the session directory is
  gone, the pending close clears, and a second terminal on the same machine
  keeps working with contiguous output offsets.


## Open items

- **File viewer widening (2c task 2, design decision D14) is built**, after
  Adam's explicit go-ahead (the session's safety check had stopped the first
  attempt).
  - Daemon: the workspace-root check is gone. A second root, `fs`, addresses
    files outside the workspace with a path relative to `/`. `file_resolve`
    returns the root a file belongs to. Working directories outside the
    workspace are now used for relative links.
  - One restriction replaces the old one and applies under both roots: the
    daemon's base directory, terminal state directory, identity file and
    installation id file are refused. This is tighter than before for the
    common setup where the default cwd is the home directory, which used to
    make `~/.bud/identity.json` readable through the viewer.
  - Found by the real-daemon smoke, not the unit tests: the identity file does
    not exist at startup, so canonicalizing the denied list once at startup
    missed it (`/tmp` against `/private/tmp`). Denied roots are canonicalized
    at check time.
  - Service: `file_session.root_key` accepts `fs`; the thread file-open route
    stores the root the daemon returned. Web: an `fs` file shows its absolute
    path.
  - Needs the new daemon. A v0.1.29 daemon still refuses paths outside the
    workspace with `POLICY_DENIED`, which the service reports as before.
- **Machine re-claim by another user (2b task 4)** needed no code: the claim
  flow refuses an installation another user owns, and the grant foreign key
  refuses an owner change while grants exist.
- **Daemon release.** The upgraded daemon (confirmed close, `machine_id`,
  `MACHINE_BUSY`) is built and tested here but not released. Order: deploy
  the service first (it accepts both wire names), then release the daemon,
  then remove the `bud_id` acceptance and the dual-name sends.
- **Still to check by hand:** the web UI in a browser against a live service;
  a scheduled automation created before the migration firing after it; a
  local-model invocation left waiting across the migration. The local data
  has no local-model rows, so that rewrite ran over zero rows.

## Spec files to update

- [ ] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [ ] `service/src/auth/auth.spec.md`, `service/src/routes/routes.spec.md`,
      `service/src/routes/threads/threads.spec.md`
- [ ] `service/src/agent/agent.spec.md`, `service/src/llm/llm.spec.md`
- [ ] `service/src/runtime/runtime.spec.md`, `service/src/runtime/terminal/terminal.spec.md`
- [ ] `service/src/ws/ws.spec.md`, `service/src/transport/transport.spec.md`,
      `service/src/proto/proto.spec.md`
- [ ] `service/src/browser/browser.spec.md`, `service/src/proxy/proxy.spec.md`,
      `service/src/files/files.spec.md`, `service/src/personal-data/personal-data.spec.md`,
      `service/src/notifications/notifications.spec.md`
- [ ] `bud/bud.spec.md`, `bud/src/src.spec.md`, `bud/src/files/files.spec.md`,
      `proto/bud/v1/v1.spec.md`
- [ ] `web/src/src.spec.md`, `web/src/routes/routes.spec.md`,
      `web/src/routes/$budId/budId.spec.md`, `web/src/contexts/contexts.spec.md`,
      `web/src/components/components.spec.md`, `web/src/components/workbench/workbench.spec.md`,
      `web/src/lib/lib.spec.md`
- [ ] `docs/proto.md`, `bud.spec.md` (overview, domain model), `AGENTS.md` §0, §4, §7
- [ ] Mobile contract docs; `plan/init-auth/validation-checklist.md`

## Impacted contracts

- [x] WSS protocol (`machine_id`; machine events; close confirmation and its
      capability)
- [x] SSE events (owner feed carries machine presence; thread rows)
- [x] DB schema (`pnpm db:push` plus checked-in, hand-reviewed migrations)
- [x] Agent tools (`terminal_open {machine}`; environment)
- [x] Web UI

## Test plan

- Migration: run against a copy of real data; the post-migration checks
  pass; migrated data shows the same Buds and threads as before.
- Automations: an existing scheduled automation, created before the
  migration, fires and admits its turn on the post-2a schema. This is a gate
  for shipping 2a, not 2b.
- Queued local-model invocation: an invocation on a local model, admitted
  and left waiting before the migration, resumes afterwards and reaches the
  machine originally selected. The scheduled-automation test above admits
  after the migration and does not cover this. Also a gate for 2a.
- Automation reviews: an automation proposal pending before the migration is
  still pending after it and can be approved. A bootstrap proposal pending
  before it is stale afterwards, and a new one for the same automation can be
  proposed and approved. Also a gate for 2a.
- File history, run against slice 2b with the pre-2c daemon: produce a file
  link on machine A, close A's terminal, make machine B the default (with a
  file at the same path), open the link: it opens A's file. Repeat with a
  message stamped before phase 1. Remove A's grant: the link reports
  unavailable.
- Automation preflight: on a Bud with no machine, a cloud-model automation
  that only reads service-side personal data runs to completion; one whose
  selected local model's machine is offline or not granted waits for the
  model and runs once it is available; on a Bud whose only machine is
  offline, an automation waits and runs on reconnect.
- Revocation: one user, Buds A and B, both granted machine M, each with an
  open file session (one with an attached stream), a proxy session and a
  browser session. Remove A's grant. A's existing file URL fails, A's stream
  ends with an error, A's proxy and browser sessions are closed; all of B's
  keep working. A second-user 404 test does not cover this, since the viewer
  owns everything involved.
- Offline revocation, a release gate for 2b: same setup, each Bud with a
  terminal running a long-lived process on M. Disconnect M, then remove A's
  grant. A's terminal is refused at once. Reconnect M and inspect the holders
  on the machine itself: A's holder and its process are gone, B's terminal
  still works with correct byte offsets, and A's pending close is cleared.
  Restart the service between revocation and reconnect and repeat. Then
  restart the daemon while it is disconnected, with A's holder still
  running, and repeat: the restarted daemon has no memory of the session and
  must still find and kill the holder through the registry before the
  pending close clears.
- Unit: grant helper; default-machine resolution; environment snapshot with
  zero, one and two machines.
- Integration: first-run flow end to end; a Bud with terminals on two
  machines, one offline; deleting a machine leaves Buds and threads; re-claim
  drops grants; removing a grant closes terminals.
- Auth: second-user 404 on Bud, machine and grant routes; a Bud cannot be
  granted another user's machine (database constraint and route).
- Daemon: old identity file is read and rewritten; `cargo test` fixtures use
  `machine_id`.
- Mixed versions, once per transport (WebSocket and gRPC): the previous
  daemon connects to the transitional service, drops and reconnects, its
  `reconnect_report` is accepted and reconciled, and a terminal that existed
  before the drop resumes with correct byte offsets. Repeat all four steps
  with the upgraded daemon. Both must pass before the old field is removed;
  a `hello`-only fixture is not enough.

## Rollout

1. 2a: merge service and web together. Merging runs the migration (Render's
   pre-deploy command is `pnpm db:migrate`). Run the post-migration checks
   afterwards. No cutover window is planned; a short broken period during the
   deploy is acceptable. Daemons need no change in this slice.
2. 2b: service and web first, then a daemon release for the confirmed close
   (task 15). File-history routing and access denial are service-side and
   work with the previous daemon; pending closes on a machine clear only
   once it runs the new daemon. The offline revocation test, run with the
   new daemon, must pass before 2b is called done.
3. 2c: service accepting both wire fields, then a daemon release, then remove
   the old field.

## Acceptance

- [ ] `bud_id` means the agent everywhere; no column or field uses it for a
      machine.
- [ ] A new account can message a Bud with no machine and get an answer.
- [ ] A machine can be added, granted to a Bud, and used in the same thread.
- [ ] Deleting a machine deletes no conversation.
- [ ] One ownership helper guards every machine touch.
