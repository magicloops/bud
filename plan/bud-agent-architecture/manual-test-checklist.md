# Manual test checklist: Bud agent architecture

What has to be checked by hand, by phase. Automated tests and the real-daemon
smoke scripts cover the rest. Tick an item when it has been seen working; add a
line under it if it failed, with the date and what happened.

Keep this file current: when a phase adds behaviour that only a person in a
browser (or at a machine) can confirm, add it here in the same change.

## Setup

- The local `bud` database is migrated to 0074 (2026-12-01). A dump from just
  before is at `/tmp/claude-501/bud-backup/bud-pre-0072.dump`; restore with
  `pg_restore --clean --if-exists -d <url> <file>`. `/tmp` does not survive a
  reboot, so copy it elsewhere if it should be kept.
- Bud ids changed in the migration, so bookmarked `/buds/<id>/…` URLs from
  before it no longer resolve. Machine ids did not change.
- Items marked **new daemon** need the daemon built from this branch
  (`cargo run` in `bud/`). The rest work with the released v0.1.29.

## Phase 1: many terminals per thread

- [x] Several terminals in one thread (tested 2026-11-30)
- [x] Interrupted-run banner: wording, review prompt, dismissing the
      finished-run note (tested 2026-11-30)

## Phase 2: Buds and machines

### After the migration (existing data)

- [ ] Every existing Bud appears in the rail with its old name and colour
- [ ] An old thread opens, shows its history, and its terminal re-attaches
- [ ] Sending a message in an old thread runs a command on the same machine as
      before
- [ ] A file link in an old message (written before the migration) opens
- [ ] An automation created before the migration fires and posts to its thread
- [ ] A proxied site or web view from before the migration still loads
- [ ] If any thread used a local model: its model still shows and a turn runs
      (the local data had none, so this is unverified anywhere)

### Buds

- [ ] Create a Bud from the rail: it appears with no machine, and a thread can
      be started in it
- [ ] A turn in a Bud with no machine: the agent says plainly that it has no
      machine, and no terminal tools are offered
- [ ] Rename a Bud and change its accent colour
- [ ] Set a Bud's default model: a new thread starts on it; existing threads
      keep theirs
- [ ] Delete a Bud: it leaves the rail, its threads are gone from lists, and
      its terminals on the machine are closed
- [ ] A new account starts with one Bud and no machine

### Machines and grants

- [ ] `/machines` lists every machine with online state and which Buds use it
- [ ] Add a machine from inside the product (add-machine dialog, install
      command, claim page)
- [ ] Claim page: pick a Bud, approve; that Bud gets the machine. Approve with
      no Bud chosen; the machine appears ungranted
- [ ] Bud settings, Machines tab: grant a second machine, change the default,
      remove a grant
- [ ] Two Buds on one machine: each opens terminals, neither sees the other's
- [ ] Remove a grant while a terminal is open: that Bud's terminal, file
      viewer and web view on the machine stop; the other Bud's keep working
- [ ] Remove a grant while the machine is offline, then bring it back: the
      holder process is killed on reconnect (**new daemon**)
- [ ] Delete a machine: it leaves `/machines`, and Buds that used it show no
      machine or fall to another
- [ ] Bud with two machines: the agent opens a terminal on the non-default one
      when asked (`terminal_open` with `machine`), and results name the machine
- [ ] Default machine offline, second one online: the agent is told and can
      still work on the second

### Presence

- [ ] Stop the daemon: the rail dot and thread header go offline without a
      reload; start it: they return and the terminal re-attaches
- [ ] Known gap: after a feed gap the rail dot can stay stale until Buds
      reload. Note here if it shows up in practice

### File viewer (**new daemon**)

- [ ] A file link inside the workspace opens as before
- [ ] An absolute link to a file outside the daemon's default directory opens,
      and the tab shows the absolute path
- [ ] A relative link from a message written while the terminal was in a
      directory outside the workspace opens the right file
- [ ] `~/.bud/identity.json` (absolute link) is refused
- [ ] With the released v0.1.29 daemon, an outside-workspace link is refused
      with a clear message rather than hanging

### Daemon rollout (**new daemon**)

- [ ] Released v0.1.29 daemon against the new service: connects, terminals
      work
- [ ] Daemon built from this branch against the new service: connects,
      `identity.json` is rewritten with `machine_id`, terminals work
- [ ] After the service is deployed: release the daemon, upgrade each machine,
      then remove the `bud_id` acceptance from the service

## Not planned for manual testing yet

- Mobile: scoped after the whole plan is done.
- Anthropic prompt caching: after forking and the later phases.
