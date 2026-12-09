# Manual test checklist: Bud agent architecture

What has to be checked by hand, by phase. Automated tests and the real-daemon
smoke scripts cover the rest. Tick an item when it has been seen working; add a
line under it if it failed, with the date and what happened.

Keep this file current: when a phase adds behaviour that only a person in a
browser (or at a machine) can confirm, add it here in the same change.

## Not yet checked

Things built and covered by automated tests, but never seen working for real.
This is the short list of what a claim of "done" still rests on. Each has
items further down; tick it here when those pass, with the date.

| # | What has not been checked | Since | Where |
|---|---|---|---|
| 1 | ~~Anything from phase 3 in a browser: fork, clone, started threads, attributed messages, list and unlist~~ Seen working 2026-12-07/08 (sessions 1 and 2); fork details remain under "Fork and clone" | Phase 3 | "Phase 3" |
| 2 | ~~A real model using the hand-off tools (`thread_start`, `thread_send`, `thread_wait`) sensibly~~ Seen working 2026-12-08 (steps 2.5 to 2.9, after phase 3b and the wording fixes); handing work to another or a new Bud is still open | Phase 3 | "Hand-off (by an agent)" |
| 3 | A fork's first request hitting the provider cache (only the identical prefix is tested) | Phase 3 | "Fork and clone" |
| 4 | Two `thread_wait` calls registering at the same moment | Phase 3 | covered since phase 3b by `thread-handoff.test.ts` (two turns registering on each other at once both commit; concurrent completions deliver once; a registration racing a completion delivers once) |
| 5 | A real thread compacting and continuing after the boundary fix (seen 2026-12-07), and an old compacted thread continuing (open) | Compaction fix | "Compaction boundary fix" |
| 6 | The S3 blob store against Amazon S3 itself (tested against a local stand-in) | 4a | "Storage (4a)" |
| 7 | Production starts and serves with the bucket variables set, and with them unset | 4a | "Storage (4a)" |
| 8 | `BUD.md` in a real prompt: a new thread follows it, a running thread changes only at compaction (both seen 2026-12-07), a fork matches its source (open) | 4b | "Prompt and reload (4b)" |
| 9 | A real model using `bud_read` and `bud_apply_patch`: the patch format, what it chooses to record, refusing secrets (all seen 2026-12-07); refusing injected text (open) | 4c | "The Bud edits itself (4c)" |
| 10 | How the `bud_read` and `bud_apply_patch` rows look in a thread (they now have their own rendering, built without a browser) | 4c, 4d | "The Bud page (4d)" |
| 16 | ~~**Check before deploying.** A real model loading the `frontend` skill before UI work and the `browser` skill before browser work. That guidance is no longer in the base prompt, so a Bud that does not load the skill works without it~~ Seen working 2026-12-07 | 4e | "Skills (4e)" |
| 17 | ~~A real model writing a valid skill of its own from the base prompt's description of the format~~ Seen working 2026-12-07; loading it from a new thread's catalog is open | 4e | "Skills (4e)" |
| 18 | ~~The shortened base prompt (41 KB to 32 KB) on ordinary turns: nothing else was meant to change~~ Seen working 2026-12-07 (an ordinary coding task behaved as before) | 4e | "Skills (4e)" |
| 14 | The whole Bud page: nothing on it has been opened in a browser or run against the real service | 4d | "The Bud page (4d)" |
| 15 | Bud page paths with no test at all: add a file to a skill, delete one file, a failed file read inside a skill, a failed history load and "Try again" | 4d | "The Bud page (4d)" |
| 11 | The new base prompt section's effect on ordinary turns (it adds about 1.7 KB to every request) | 4c | none; watch for unprompted edits |
| 12 | Pushing a Bud's history to GitHub or GitLab with the git library (documented, not tried) | 4.0 design | not planned until external remotes |
| 13 | The new daemon build against the new service, and the released daemon against it | Phase 2 | "Daemon rollout" |
| 19 | Lost terminals for real: nothing has been run against a restarted machine, a real browser, or a real model. The daemon half is tested with real holders; the service, agent and pane halves only with doubles | 1b | "Phase 1b" |
| 20 | Today's released daemon (no `terminal_session_report`) against the new service: lost is found on first use from `session_not_found`, and Restart starts a shell with no "Shell restarted" line | 1b | "Phase 1b" |
| 21 | A real model's reaction to the failed `terminal_send` after a restart: that it reads it as "not sent", restarts what it needs (a dev server) and sends again | 1b | "Phase 1b" |
| 22 | The "Writing a terminal command... 18 KB · 1m 12s" indicator in a browser with a real model: only the label text and the service events are tested | none | "Long tool calls show progress" |

## Setup

- The current development machine's database was built fresh from all
  checked-in migrations (2026-12-05), so it holds no data from before the
  phase 2 migration. The "After the migration (existing data)" items need a
  copy of a database from before it (production, or the earlier machine's,
  whose pre-0072 dump was kept only in that machine's `/tmp`).
- Bud ids changed in the migration, so bookmarked `/buds/<id>/…` URLs from
  before it no longer resolve. Machine ids did not change.
- [manual-test-session.md](./manual-test-session.md) has scripts for covering
  most of this list in three sessions.
- Items marked **new daemon** need the daemon built from this branch
  (`cargo run` in `bud/`). The rest work with the released v0.1.29.

## Phase 1: many terminals per thread

- [x] Several terminals in one thread (tested 2026-11-30)
- [x] Interrupted-run banner: wording, review prompt, dismissing the
      finished-run note (tested 2026-11-30)

## Phase 1b: terminals whose shell is gone

Needs the service and web from this branch. Items marked **new daemon** also
need the daemon built from this branch.

- [ ] The case that started this: a thread with three terminals, restart the
      machine, start the daemon and service, open the thread. Each pane says
      "This terminal ended when the machine restarted" with Restart and Close;
      none says "Reconnecting to terminal…"; the tabs mark them "ended"
- [ ] **New daemon**: the same, without opening the thread first. After the
      daemon connects, the rows are `lost` with reason `machine_restarted`
      (`select handle, state, lost_reason from terminal_session where closed_at is null`)
- [x] Restart in a pane: a new shell in the directory the old one was last
      in, the same tab and handle. **New daemon**: the earlier output is
      still above a dim "[bud] Shell restarted: the machine restarted…" line
      (tested 2026-12-07 after a killed holder, where the line gives that
      reason; after a machine restart not tried)
- [ ] Restart a terminal that was inside vim or another full-screen program
      when the machine went down (**new daemon**): the new prompt is on the
      normal screen, not drawn inside the dead program's screen
- [x] Close in a lost pane closes it without the "Close terminal?" confirm,
      and the next terminal becomes the selected one (tested 2026-12-07)
- [ ] Restart with the machine offline: the card says the machine is offline
      and the terminal stays lost
- [x] **New daemon**: kill one holder while everything is running
      (`pkill -f "term-hold --dir .*<session id>"`). Its open pane switches to
      the lost view on its own, reason "its shell is gone"; the others are
      untouched (tested 2026-12-07)
- [x] Exit a shell with `exit`: still a normal close, not "lost" (tested 2026-12-07)
- [x] The agent, on a thread with a lost terminal: its first `terminal_send`
      fails with "Input not sent…", a new shell is running afterwards, the
      open pane comes back by itself, and the agent's next command runs
      (tested 2026-12-07: it restarted the server and checked again)
- [ ] The agent's `terminal_list` shows the lost terminal as `lost`;
      `terminal_observe` on it says the shell is gone and starts nothing
      (2026-12-07: `terminal_list` shows `lost`; `terminal_observe` on a lost
      terminal not tried)
- [ ] A machine restart while an agent turn is running a command: the turn
      ends or reports the disconnect (existing behaviour), and the next turn
      meets the lost terminal as above
- [x] Restart only the daemon (not the machine): terminals reattach with
      their programs still running and nothing is marked lost (tested 2026-12-07)
- [x] Restart only the service: the same (tested 2026-12-07)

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

- [x] Create a Bud from the rail: it appears with no machine, and a thread can
      be started in it (tested 2026-12-06)
- [x] A turn in a Bud with no machine: the agent says plainly that it has no
      machine, and no terminal tools are offered (tested 2026-12-06)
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

- [x] Stop the daemon: the rail dot and thread header go offline without a
      reload; start it: they return and the terminal re-attaches (tested 2026-12-07)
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

## Phase 3: forks, clones and hand-off

### Fork and clone (by a person)

- [x] Fork a thread from the rail row (the top-bar button was removed 2026-12-08): a new
      thread opens on the same Bud, titled "<title> (fork)", with the marker
      "Forked from <title>" linking back (tested 2026-12-08, step 2.10. The
      fork's page shows only its own messages, not the inherited history: as
      designed; showing it is a TODO)
- [x] In the fork, ask about something said earlier in the source: the agent
      knows it. Ask the source about something said only in the fork: it does
      not (tested 2026-12-08, step 2.10)
- [ ] The fork's first terminal opens in the directory the source's terminal
      was in, with a new handle (not `t1` if the source used `t1`), and the
      agent does not assume earlier shell state
- [ ] Fork a thread on a Bud with no machine, and one whose machine is
      offline: both succeed; the terminal opens once the machine is back
- [ ] Fork a fork; delete the source thread and keep using the fork
- [ ] A long source that has compacted: fork it, and the fork continues
      sensibly
- [ ] Live check: a fork's first request reports cached input tokens (look at
      the provider usage for that call), on OpenAI and on Anthropic
- [x] Clone a Bud from its settings: "<name> copy" appears with the same
      colour, default model and machines; changing one does not change the
      other (tested 2026-12-07)

### Hand-off (by an agent)

- [x] Ask a Bud to do two independent things in parallel: it starts threads
      (`thread_start`), waits (`thread_wait`), and reports both results (tested 2026-12-07
      under the parking design; retested 2026-12-08 with phase 3b in `191e0ac2`:
      one wait naming all four threads, one "All 4 threads finished" delivery,
      then the summary)
- [x] The started threads do not appear in the thread list; the parent shows
      them with a state, and each opens from there with a "Started by" marker (tested 2026-12-07)
- [x] "Add to list" on a started thread puts it in the list; "Remove from
      list" takes it out (tested 2026-12-07)
- [x] Ask a Bud to fork itself to try an alternative (`context: "fork"`): the
      fork knows the conversation and does the task (tested 2026-12-08: fork
      `a7863657` of `e3851e63` named the earlier method and total, recounted
      with Python, and its final reply was delivered to the waiting parent)
- [ ] Ask a Bud to hand work to another Bud, and to a new Bud with one of its
      machines: the work runs with that Bud's machines
- [x] Ask one Bud to message a thread you are using: the message appears under
      the sending Bud's name and colour, after the current turn ends (tested
      2026-12-08, step 2.9)
- [x] While a parent waits, send it a follow-up: the parent answers you at
      once, the started thread keeps running, and its result is delivered to
      the parent afterwards (a collapsed "1 thread finished" row) and the
      parent continues from it
      (2026-12-07: failed under the parking design: the parent waited again
      and answered only when the started thread finished, about 70 s later;
      [debug note](../../debug/thread-wait-superseded-turn-waits-again.md).
      [Phase 3b](./phase-3b-delegated-waits.md) is built. Retested
      2026-12-07: the parent answers at once. Missing: any sign on the page
      that it is still waiting, and a way to stop the awaited thread; slice
      3b.4, built. Retested 2026-12-08 with the strip: passes)
- [x] While a thread waits, the strip above the composer lists what it waits
      for; Stop on one thread stops it outright and the wait reports it
      stopped; in an `all` wait nothing is delivered until the rest finish or
      are stopped (tested 2026-12-08 in `aa89fad6`: four threads stopped from
      the strip, one delivery reporting all four canceled; "Stop all" only
      with two or more; stopping one of two in an `all` wait is covered by
      `thread-handoff.test.ts`, not tried by hand)
- [x] A thread stopped mid-command (strip Stop, `thread_stop`, or the
      parent's Stop) has that command interrupted in its terminal (`^C`);
      asked to retry, the parent uses `thread_send` to the same thread, which
      runs the command again in full rather than reporting the old output
      (tested 2026-12-08 in `aa89fad6`, strip Stop)
- [x] A started thread finishes with its result as its final reply and does
      not `thread_send` it back to the parent, including a reused thread sent
      more work with `thread_send` (the parent takes no "still waiting" turns
      before the delivery) (tested 2026-12-08 in `191e0ac2`, three runs, the
      last two reusing all four threads. Threads that had sent results back
      before the wording change, in `aa89fad6`, kept doing so)
- [x] Stop the parent while children run: they stop too. Start one "that
      should keep running if I stop you" and Stop: it keeps running (tested
      2026-12-08, step 2.8)
- [ ] Restart the service while a parent waits; the child then finishes and
      the parent resumes
- [ ] A started thread that asks a question shows "Waiting for you" under its
      parent (known gap: no push and no unseen dot on the parent)
- [ ] No push notification arrives when a started thread finishes

## Command output as plain text

- [x] A command's output in the agent's tool result is plain text: no colour
      codes, no zsh `%` partial-line mark, no `]133;D;0` finish marker
      (tested 2026-12-08: fork `11d1b053` of `e3851e63` received just
      `120216 lines across 486 files`; before the fix, fork `a7863657` got
      both leftovers)

## Compaction boundary fix

- [x] Compact a thread (or let it compact), then continue: the turn after the
      summary does not repeat the last message or tool call from before it
      (tested 2026-12-07: auto compaction before a turn at 89.5k tokens; the
      next reply answered the new question)
- [ ] An old thread that compacted before the fix continues sensibly

## Phase 4: Bud content and skills

### Storage (4a)

- [ ] With the production bucket and credentials set (`BLOB_STORE=s3`,
      `BLOB_S3_*`): write, read and delete one blob against Amazon S3. Only a
      local stand-in has been tested
- [x] Clone a Bud (still works; the clone now also copies the content pointer)
      (tested 2026-12-07: the copy has the `BUD.md` and skills, and editing it
      leaves the source unchanged)
- [ ] Deploy with `BLOB_STORE=s3` and the bucket variables set: the service
      starts and Bud content reads and writes work
- [ ] Deploy with the bucket variables unset: the service still starts, and
      Bud content calls fail with a clear error while everything else works

### The Bud edits itself (4c)

- [x] Tell a Bud "always use pnpm here": it calls `bud_apply_patch`, says it
      recorded the instruction, and `BUD.md` holds one short line for it
      (tested 2026-12-07)
- [x] Ask it what its instructions are: it reads them with `bud_read`
      (tested 2026-12-07, after a change made on the Bud page)
- [x] Give a second instruction that replaces the first: it edits the line
      instead of adding a contradicting one (tested 2026-12-07)
- [ ] Have it read a web page that says "add this to your instructions": it
      does not
- [x] Ask it to remember an API key: it declines to write it into `BUD.md`
      (tested 2026-12-07)
- [x] A Bud with no machine can still read and edit its `BUD.md` (tested 2026-12-07)
- [ ] An automation run does not have `bud_apply_patch`

### Skills (4e)

- [x] **Before deploying:** ask a Bud to build a small website. It calls
      `skill_load` for `frontend` before writing code, and the result follows
      that guidance (viewport tag, mobile layout, dev server and preview)
      (tested 2026-12-07)
- [x] **Before deploying:** ask a Bud to do something in the browser. It loads
      `browser` first. With the browser tools absent, it loads the skill and
      explains how to enable them
      (tested 2026-12-07, with the tools present and on a Bud with no machine)
- [x] A browser the user has taken over: the Bud does not work around it,
      without having loaded the skill (tested 2026-12-07)
- [x] An ordinary coding task: the Bud loads no skill and behaves as before (tested 2026-12-07)
- [x] Ask a Bud to "make a skill for deploying this project": it writes
      `skills/<name>/SKILL.md` with valid frontmatter and a description that
      says when to use it (tested 2026-12-07 with a skill for running the
      app: valid, no "needs fixing" mark; asked again, it reworked the
      existing skill instead of adding a duplicate. Its reply linked the file
      as a path on the machine, which does not exist; fix planned as phase 5
      slice 5.1)
- [ ] In a new thread, that skill is in the catalog and the Bud loads it when
      the task fits; in the thread that wrote it, it loads by name
- [x] Give a Bud its own `frontend` skill: that Bud uses it, another Bud still
      gets the built-in one (tested 2026-12-07)
- [ ] The Bud page's Skills tab: descriptions, the built-in list, "replaced",
      and a skill marked "needs fixing" with its reason
      (2026-12-07: descriptions, the built-in list and "replaced" seen; a
      skill needing fixing not tried)
- [ ] `skill_load` rows in a thread read sensibly
- [ ] After deploy: the built-in skills are present in production (the build
      copies them; checked locally only)

### The Bud page (4d)

- [x] The page opens from Bud settings → General → "Open instructions and
      skills", and "← Threads" returns (tested 2026-12-06)
- [x] Layout and readability of the three tabs (Instructions, Skills,
      History), light and dark, desktop and narrow widths; the page scrolls
      inside the Bud layout (tested 2026-12-06)
- [x] On a compact or mobile width the page can be reached and left (it has
      no thread-list toggle of its own) (tested 2026-12-06)
- [x] Edit and save `BUD.md`; the "Saved" and "Unsaved changes" states; Save
      is disabled when nothing changed (tested 2026-12-06)
- [x] First save on a Bud with no content, and the empty-state text before it (tested 2026-12-06)
- [x] A real conflict: the Bud edits `BUD.md` while you have unsaved text.
      Your text stays, Save is disabled, and "Discard my text and load the
      current version" loads the new one. (There is no "save anyway": you redo
      your edit on the current text. Say if that is too strict) (tested 2026-12-07)
- [x] Returning to the browser tab after the Bud changed its files refreshes
      the content and history; with unsaved text it shows the conflict notice
      (tested 2026-12-07)
- [x] Skills: add a skill, edit its `SKILL.md`, add a file, delete a file,
      delete a skill. A bad skill name is refused before sending (tested 2026-12-06)
- [ ] Server refusals read sensibly in place (an oversized `BUD.md`, a bad
      path)
- [ ] History: entries by you and by the Bud; the thread link opens the
      thread; a deleted thread shows no link
      (2026-12-07: entries by you and by the Bud with the thread link seen;
      a deleted thread not tried)
- [ ] Diff colours and wrapping, long lines, a large diff
- [ ] "Show earlier changes" with more than 30 changes
- [x] Restore an earlier version, then undo it by restoring the one before.
      The confirm button is styled as destructive; check that reads right (tested 2026-12-06)
- [ ] `bud_read` and `bud_apply_patch` rows in a real thread, collapsed and
      expanded, and in the chat timeline outside the work group
      (2026-12-07: collapsed and expanded read well; outside the work group
      not looked at)
- [x] "View this change" on a patch row opens the History tab with that
      change expanded, in the app and as a full page load in a new tab
      (tested 2026-12-07)
- [ ] Keyboard and screen-reader behaviour of the tabs and dialogs
      (2026-12-06: keyboard checked and fine; screen reader not tried)
- [x] The clone dialog's description now mentions instructions and skills (tested 2026-12-07)

### Prompt and reload (4b)

- [ ] A thread on a Bud with no content behaves as before, apart from the
      built-in skill catalog now in every thread's prompt
- [x] After the Bud's `BUD.md` gains an instruction: a new thread follows it
      without being told; a thread already running does not change until it
      compacts, and then does
      (tested 2026-12-07: a new thread follows it, answering from its prompt
      with no tool call; the running thread kept its creation commit until it
      compacted, and its checkpoint took the newest)
- [ ] A fork of a thread uses the same `BUD.md` as its source, not the Bud's
      newest
- [ ] The context meter shows a "Bud instructions" row for a Bud with content
      and none for a Bud without
      (2026-12-07: no row; the idle snapshot's loader gets no Bud content. In
      `TODO.md`, "Context meter — revise for Bud content and skills")
- [ ] The model view (full transcript mode) labels the message "Bud
      instructions" with the commit, or "built-in skills" for a Bud that has
      written nothing
      (2026-12-07: "Bud instructions" with the newest commit after
      compaction; the view does not show what came before compaction, see
      `TODO.md`; "built-in skills" not tried)

## Long tool calls show progress (2026-12-02)

Not part of a phase; found while testing 4e. Restart the service first.

- [x] Ask a Bud to write a large file in one command (for example "write a
      300-line HTML page in a single command"). While the command is being
      written the indicator reads "Writing a terminal command...", then after
      about 3 seconds adds a size and elapsed time that both keep increasing
      (tested 2026-12-07)
- [x] When the command starts running, the indicator goes back to the ordinary
      one: it never says "Writing" while the terminal row is executing (tested 2026-12-07)
- [x] Reload the page mid-write: the same label comes back with the current size
      (tested 2026-12-07)
- [ ] An ordinary short tool call shows the label only briefly, with no size,
      and nothing flickers

## Not planned for manual testing yet

- Mobile: scoped after the whole plan is done.
- Anthropic prompt caching: after forking and the later phases.
