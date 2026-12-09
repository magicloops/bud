# Design: The Bud's repository on its machines

**Status**: Draft for review (2026-12-08). Phase 5, slice 5.0 of
[`plan/bud-agent-architecture/phase-5-machine-mirror.md`](../plan/bud-agent-architecture/phase-5-machine-mirror.md).
Direction: [overview §5](./agents-machines-and-skills-overview.md) (P5-1 to P5-8, blockers P5-B1 to
P5-B6). Builds on phase 4 ([`bud-content-and-skills.md`](./bud-content-and-skills.md)) and phase 2
(grants). Building is planned after phases 0 to 4 are deployed and the daemon is released.

## Summary

Each machine a Bud is granted holds a read-only copy of the Bud's repository: one tree per commit
it still needs, a `current` link to the newest, and the files shared between trees. The service
tells each machine the **complete set of Buds and commits it should hold**; the daemon makes its
disk match and reports what it holds. The file list for a commit comes with a digest over the
authenticated control channel; the files themselves are downloaded over HTTPS, by content hash,
with a signed ticket any service instance can check. `skill_load`, the call that hands out a
commit-specific path, waits briefly for the thread's machine to hold that commit. Nothing on the
machine is ever a source of truth: the mirror is a cache the service can rebuild at any time.

## What exists (from the code)

| Need | What exists | Gap |
|---|---|---|
| Repository | Phase 4: git objects in the blob store, one pack per head; `listFiles` and `readFiles` at any commit of the Bud. At most 500 text files, `BUD.md` ≤ 24 KB, other files ≤ 256 KB; only files under `skills/` may be executable | Nothing hashes files as SHA-256 or serves them to machines |
| Download | `download_verified(url, sha256, size, dest, progress)` (`bud/src/browser/addon.rs`): streams to a partial file, checks SHA-256 and size, renames | Plain GET with no headers (no ticket), size checked only after the whole body |
| Tickets for daemon HTTP | Browser capture: random bearer tickets in an in-process map, single use (`service/src/browser/agent-capture.ts`) | Process-local: fails when the request lands on another service instance |
| Daemon status after connect | None: capabilities are fixed in `hello`; no frame reports state later (P5-B2) | A status frame |
| Frames | JSON frames in the protobuf envelope as `legacy_json`; daemon dispatch in `BudApp::handle_server_frame` (`app.rs`); an unknown type is logged and ignored, so an old daemon ignores new frames. A handler error tears the session down | Handlers must not fail the session on a bad frame |
| Base dir | `~/.bud`, `--base-dir` / `BUD_BASE_DIR`, `--local`; dev maps `BUD_DEV_BASE_DIR` to it. Not sent to the service | 5.1 needs it in `hello` |
| Terminal environment | `terminal_ensure.config.env` reaches the holder (`build_session_env`); the service never sets it. Values are visible in the holder's argv (P5-B5), and apply only when a holder starts | Set the Bud's directory there |
| File viewer | Deny list: everything under the base dir is refused | Fine: Bud paths open the service's copy (slice 5.1), never the machine's |
| Locks, atomic writes, chmod | Per-site `flock`, tempfile-then-rename, chmod 0600/0700/0755; no recursive read-only helper | A small helper module for the mirror |

## 1. Layout on the machine

```
<base_dir>/buds/<bud_id>/
  objects/<sha256>          one file per distinct content, mode 0444
  objects/<sha256>.x        the same content when executable, mode 0555
  commits/<commit>/…        one tree per held commit; files are hard links into objects/
  current -> commits/<commit>   symlink to the newest held commit
  staging/                  trees being built (removed on start-up)
```

- **Paths.** `<base_dir>/buds/<bud_id>/current/<path>` and `…/commits/<commit>/<path>`, as fixed
  by slice 5.1. `<commit>` is the full git commit id.
- **Sharing.** A file unchanged between commits is one inode with several links, so a new commit
  costs only its changed files. Executable and non-executable copies of the same bytes are
  separate objects because the mode belongs to the inode.
- **Read-only.** Objects are 0444 or 0555; tree directories are 0555 once built. Writing or
  deleting in a tree fails with "Permission denied", which is the visible failure P5-3 asks for.
  The daemon makes a directory writable (0755) only to remove it.
- **Environment.** New terminals get `BUD_CONTENT_DIR=<base_dir>/buds/<bud_id>` through
  `terminal_ensure.config.env`. It names the Bud's directory, never a commit, so it stays valid as
  commits change. A path is fine on the holder's argv; a secret would not be (P5-B5 stays open
  for secrets). A terminal opened before the mirror existed gets it when it next restarts.
- **Base dir.** `hello` gains `base_dir` (absolute, canonical), stored on the machine row. Slice 5.1
  uses it for `machine_path`.

## 2. Sync protocol: desired state

The service never tells a machine to "add commit X" or "release Y". It sends what the machine
should hold, and the daemon converges. A missed frame, a restart on either side, or a grant
revoked while the machine was offline is repaired by the next frame.

### Service → daemon: `bud_mirror_set`

```json
{
  "type": "bud_mirror_set", "proto": "…", "message_id": "…", "sent_at": "…", "extensions": {},
  "complete": true,
  "buds": [
    {
      "bud_id": "bud_…",
      "current": "<commit>",
      "keep": ["<commit>", "<commit>"],
      "commits": [
        { "commit": "<commit>", "manifest_sha256": "…", "manifest_size": 1234,
          "manifest_url": "https://…/api/machine-mirror/bud_…/<commit>/manifest",
          "files_url": "https://…/api/machine-mirror/bud_…/<commit>/files/",
          "ticket": "…", "ticket_expires_at": "…" }
      ]
    }
  ]
}
```

- `complete: true` (sent after every `hello`, and by the hourly sweep): the full list of Buds this
  machine is granted. The daemon removes the directory of any Bud not listed. `complete: false`
  (sent on a commit or a grant change): only the Buds listed change; others are left alone.
- `keep` is every commit the machine should hold for that Bud, `current` included (section 6).
  Trees for other commits are removed.
- `commits` describes each kept commit the daemon may lack (the service does not know whether it
  has them; the daemon skips those it holds). A Bud with no content yet has `current: null` and an
  empty `keep`: the daemon holds an empty directory, so `BUD_CONTENT_DIR` still exists.
- A Bud listed with `"remove": true` (grant removed while online) is deleted at once.

### The manifest (fetched over HTTPS, checked against the frame's digest)

```json
{ "bud_id": "bud_…", "commit": "<commit>",
  "files": [ { "path": "BUD.md", "sha256": "…", "size": 812, "executable": false },
             { "path": "skills/deploy/run.sh", "sha256": "…", "size": 240, "executable": true } ],
  "skills": [ { "name": "deploy", "requires": ["python3", "jq"] } ] }
```

The digest travels over the authenticated control channel, so a tampered manifest is rejected (P5-B3);
the manifest's per-file digests then authenticate every file. Keeping the manifest out of the frame
keeps frames small (a 500-file manifest is about 100 KB). The service computes a manifest once per
commit and caches it: a commit never changes.

### Daemon → service: `bud_mirror_status`

```json
{ "type": "bud_mirror_status", …,
  "buds": [ { "bud_id": "bud_…", "state": "ready", "current": "<commit>",
              "held": ["<commit>", "<commit>"], "error": null,
              "unmet": { "deploy": ["jq"] } } ] }
```

- Sent after applying each `bud_mirror_set`, and while a long sync runs (`state: "syncing"`), so
  status updates while connected without changing `hello` (P5-B2).
- `state`: `syncing`, `ready` (holds `current` and every commit in `keep`), or `failed` with an
  `error` code (`download_failed`, `digest_mismatch`, `ticket_expired`, `disk_full`, `io_error`).
- `unmet`: per skill, the commands from its `requires` that are not found (section 8).

### Capability

`hello.capabilities.bud_mirror: { "version": 1 }`. The service sends mirror frames only to machines
that advertise it; others show the mirror as `unsupported`.

## 3. Download

- **Routes** (service): `GET /api/machine-mirror/:budId/:commit/manifest` and
  `GET /api/machine-mirror/:budId/:commit/files/:sha256`, with `Authorization: Bearer <ticket>`.
  A file is served only if its digest is in that commit's manifest; the response is the raw bytes.
- **Ticket**: an HMAC-signed token, not a stored one, so any service instance can check it:
  claims `{ machine_id, bud_id, commit, exp }` signed with a service key from config. It is good
  for every request about that commit until it expires (15 minutes), not single use: a sync makes
  up to 500 requests. On every request the route checks the signature and expiry, that the path
  matches the claims, **and in SQL that the grant still exists** (the `bud_machine` row with the
  Bud's and machine's owners, neither deleted) and that the commit is reachable in that Bud's
  repository. A revoked grant stops downloads at once, ticket or not.
- **Daemon**: a mirror module with its own small downloader built from `download_verified`'s
  steps: a bearer header, redirects refused, a size cap enforced while streaming (the manifest's
  size), SHA-256 checked before the object is renamed into `objects/`. Up to 4 downloads at a
  time. `download_verified` itself is left to the add-on (section 9).
- **Expiry mid-sync**: the daemon reports `failed` / `ticket_expired`; the service answers with a
  fresh `bud_mirror_set` for that Bud.

## 4. Applying a set on the daemon

Per Bud, one sync at a time (an in-process async lock per `bud_id`; `daemon.lock` already makes
the daemon the only writer under the base dir). For each Bud in the frame:

1. For each commit in `keep` that has no tree: fetch and check the manifest, fetch missing objects,
   build the tree in `staging/<commit>-<ulid>/` with hard links, set directories to 0555, then
   rename to `commits/<commit>`. If a tree for that commit appeared meanwhile, discard the staging
   one: trees never change once published.
2. Point `current` at `commits/<current>`: a new symlink under a temporary name, renamed over the
   old one (atomic).
3. Remove trees not in `keep`, then objects with a link count of 1 (used by no tree).
4. Report `bud_mirror_status`.

A failure leaves the previous trees and `current` untouched. On start-up the daemon clears
`staging/`. A frame that does not parse is logged and answered with `failed`; it never tears the
connection down.

## 5. State on the service

Mirror state lives on the grant, which exists exactly for each (Bud, machine) pair and disappears
when access does:

| `bud_machine` column | Meaning |
|---|---|
| `mirror_state` | `pending` (not yet reported), `syncing`, `ready`, `failed`, `unsupported` |
| `mirror_commit` | The commit `current` points at on the machine |
| `mirror_held` | `text[]`: the commits the machine reports holding |
| `mirror_error`, `mirror_unmet` | The last error code; unmet requirements per skill (`jsonb`) |
| `mirror_reported_at` | When the daemon last reported |

- `machine.base_dir` (from `hello`).
- **When the service sends**: after `hello` (`complete: true`); after each accepted commit (to every
  online machine granted the Bud); after a grant is added or removed; and from an hourly sweep
  (`complete: true` to each online machine), which also shrinks `keep` as holds expire. Sends go
  through the existing machine frame routing. Because each frame is the whole desired state, a lost
  send costs only time until the next one.
- **Who sees it**: the Bud page's Machines view shows, per machine, the commit held and the state;
  the machine context block tells the model whether the mirror on its machine is current.

## 6. Which commits a machine keeps

`keep` for a Bud is:

- its current commit;
- the commit before it (a script started just before an edit keeps its siblings for a while);
- every commit a thread of the Bud loaded a skill at (`skill_load`), while that thread has been
  active in the last 24 hours.

A new table records the third:

| `bud_commit_hold` | |
|---|---|
| `thread_id`, `commit` | Primary key |
| `bud_id`, `created_by_user_id`, `tenant_id` | Owner stamping (AGENTS.md §4.5) |
| `last_used_at` | Set by `skill_load`; refreshed for all the thread's holds when an invocation of the thread starts |

A hold ends 24 hours after `last_used_at`, or when its thread is deleted. "An invocation can still
use it" is approximated by the thread's activity rather than tracked per process: a long-running
process started from a tree keeps its open files after removal, but anything it opens later from a
removed tree fails. A path that no longer exists is recovered by loading the skill again, which the
`skill_load` result says. Tracked processes are not worth the machinery for a first pass.

## 7. Write, then run

The wait belongs where a commit-specific path is handed out, not in the edit tool:

- **`skill_load`** selects the Bud's current commit, records the hold, and resolves the thread's
  machine (the machine of the thread's default terminal if it has one, else the Bud's default). If
  that machine's `mirror_held` lacks the commit and the machine is online and supports the mirror,
  it waits up to 15 seconds (polling the grant row, which works across service instances). The
  result carries:
  - `root`: `<base_dir>/buds/<bud_id>/commits/<commit>/skills/<name>`, and `root_in_terminal`:
    `"$BUD_CONTENT_DIR/commits/<commit>/skills/<name>"`, which is the same path on every granted
    machine;
  - `on_machine: true`, or `false` with the reason (`offline`, `syncing`, `failed: …`,
    `unsupported`, `no_machine`);
  - `unmet_requirements` for that machine (section 8).
- **`bud_apply_patch`** does not wait. Its result lists each granted machine with whether it holds
  the new commit yet, and says that to run a changed script the Bud loads the skill again (which
  waits). The same-turn "edit, then run" workflow is: patch, `skill_load`, run from `root`.
- **`current/`** paths (from `bud_read` and slice 5.1) are for reading and citing, not for running
  scripts: `current` moves under them.

## 8. Host prerequisites

- A skill lists the commands it needs in its frontmatter: `metadata: { requires: "python3 jq" }`
  (the Agent Skills format's `metadata` is a string map; one space-separated value keeps it within
  the format). The free-text `compatibility` field is shown to the model as written and never
  parsed.
- The service puts each skill's `requires` in the manifest. At sync, the daemon resolves each
  command with the user's login shell (`$SHELL -lc 'command -v <cmd>'`, once per command per
  sync, with a short timeout), so the `PATH` a terminal sees is the one checked, and reports
  what is missing in `unmet`.
- `skill_load` still returns the instructions when something is unmet, since they may say how to
  install it, and adds `unmet_requirements` with a note. This differs from the plan's "a clear tool
  error": refusing the instructions would hide the fix.
- Managed language environments stay deferred until a real skill needs one (P5-7).

## 9. The browser add-on

It stays as it is. Its downloads are public, versioned artifacts pinned in the daemon, installed
by a person's command; the mirror's are private, per Bud and pushed by the service. They share
only the download steps, which the mirror module reimplements with a header and a streaming size
cap. Moving the add-on onto the desired-state machinery can be weighed after phase 5 ships.

## 10. Grants, offline machines and deletion

- **Grant removed, machine online**: the revocation transaction (`machines/revocation.ts`) gains a
  mirror effect; after commit the service sends `remove: true` for that Bud.
- **Grant removed, machine offline**: nothing to send; the next `complete: true` set after its
  `hello` omits the Bud, and the daemon removes it.
- **Bud deleted**: the same as removing every grant.
- **Machine offline during commits**: on reconnect the complete set brings it to `current`; held
  commits it never had are downloaded only if still in `keep`.
- **A daemon whose base dir changed**: it reports the new `base_dir` in `hello` and starts from an
  empty `buds/`; the complete set fills it.

## Ownership and security

- Every row stamped as AGENTS.md §4.6 requires; `bud_commit_hold` is written only by `skill_load`
  for the calling thread's own Bud.
- The download routes accept only a valid ticket and re-check the grant and commit in SQL on every
  request; they serve nothing a ticket for one machine, Bud and commit does not cover. Add them to
  `plan/init-auth/validation-checklist.md` (another user's Bud, a revoked grant, a commit of
  another Bud, an expired or tampered ticket, a file not in the manifest).
- The mirror is readable by anything running as the user, including other Buds' terminals
  (accepted, overview §5). The rule against secrets in a Bud's content stays prompt guidance.
- The service never runs a skill's scripts.

## Rollout

- Service first: the mirror routes, frames and columns, behind the `bud_mirror` capability. Then
  the daemon release. Old daemons show `unsupported`, and `skill_load` returns `on_machine: false`
  with that reason.
- Migration: the `bud_machine` columns, `machine.base_dir`, `bud_commit_hold`.
- Nothing to backfill: every grant starts `pending` and fills in on the machine's next connect.

## Effect on the plan's slices

- **5.1** (one path per Bud file): unchanged; uses `hello.base_dir` from section 1.
- **5a** (daemon): sections 1, 2 (daemon side), 4, 8 (the check). Plus the read-only helper and the
  mirror downloader.
- **5b** (service): sections 2 (service side), 3, 5, 6, 10, and the Bud page's Machines view.
- **5c** (skills with scripts): section 7, the environment variable, the prerequisite reporting,
  and a first skill with a script on two machines.

## Open questions

1. The 24-hour hold window and keeping one previous commit: enough, or should holds last as long
   as the thread is not archived?
2. Which machine `skill_load` waits for when a thread has terminals on several machines: the
   default terminal's (proposed), or every machine with an open terminal of the thread?
3. Whether `bud_apply_patch` should also wait briefly for the thread's machine, so a script
   already loaded from `current/` is fresh. Proposed: no, `current/` is not for running.
4. Where the ticket signing key comes from: a dedicated secret, or one derived from an existing
   service secret.
5. Whether `requires` should also allow an OS list (`darwin`, `linux`), checked against `hello.os`.
