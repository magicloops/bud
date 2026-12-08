# Manual test sessions: phases 1b to 4

Scripts for covering most of [manual-test-checklist.md](./manual-test-checklist.md)
in a few sittings. Tick items in the checklist, not here; note a failure under
its checklist item with the date. `#n` refers to the checklist's "Not yet
checked" table; other names refer to its sections.

Each step has up to three parts:

- **Do**: something to do in the browser or a terminal.
- **Send**: a message to paste into the thread, verbatim. Send it after the
  previous turn has ended.
- **Check**: what should happen. Anything else is a failure worth noting.

The sessions run in order:

1. **Bud content and skills.** One daemon. The main event.
2. **Terminals, forks and hand-off.** One daemon.
3. **A second machine.** Grants, a hand-off to a Bud on another machine, and
   presence. Needs a second daemon.

## Setup (all sessions)

**Do**

1. Start the stack with `pnpm dev:https` and open `https://localhost:3443` in
   one tab.
2. Start the daemon built from this branch:
   ```bash
   cd bud && source ../dev/daemon-env.sh https && cargo run -- --terminal-enabled
   ```
3. Prepare the browser once, if you haven't, so the browser skill steps have
   tools to use (`bud/README.md`, "Local Run Alongside Production").
4. Use two Buds:
   - **Alpha**: this Mac as its machine. Your existing Bud, renamed.
   - **Beta**: no machine. Created in step 1.1.
5. Use the default OpenAI model. No Anthropic key is set, so the Anthropic half
   of #3 waits.

---

## Session 1: Bud content and skills

Covers #8, #9, #10, #11, #14, #15, #16, #17, #18, #22, #5 and the checklist's
"The Bud page (4d)", "The Bud edits itself (4c)", "Skills (4e)", "Prompt and
reload (4b)" and "Long tool calls show progress" sections.

**Before starting**, add this to `service/.env` and restart the launcher, so
thread 1.B compacts after a few turns:

```dotenv
AGENT_AUTO_COMPACTION_RATIO=0.3
```

The ratio applies to the model's usable input window (272k tokens for
`gpt-5.6-luna`: its usable cap, which the output reserve does not reduce), so
0.3 compacts at about 82k. A thread's first request is already about 17k
tokens (base prompt, tools, skill catalog), so a ratio below about 0.07
compacts every thread before its first turn. Lower ratios also compact Thread
1 before step 1.15; in the 2026-12-07 run it was about 53k tokens by step
1.13 and compacted at 89.5k.

Remove it after session 1.

### 1.A: the Bud page, by hand

#### Step 1.1: a Bud with no machine

**Do**: Create a Bud from the rail and name it Beta. Start a thread in it.

**Send**

```text
What machines do you have?
```

**Check**

- Beta appears in the rail with no machine.
- The answer says plainly that it has no machine.
- It does not try to use a terminal.

#### Step 1.2: first instructions

**Do**: Open Alpha → settings → General → "Open instructions and skills".
Before typing anything, read the empty state. Then type the text below and
save it.

```markdown
Write short answers.
```

**Check**

- The empty-state text makes sense.
- Save is disabled until you type.
- "Unsaved changes" shows while typing, then "Saved" after saving.
- "← Threads" returns to the Bud.

#### Step 1.3: skills by hand

**Do**, in the Skills tab:

1. Add a skill named `notes`, with this `SKILL.md`:
   ```markdown
   ---
   name: notes
   description: Use when the user asks to keep or review project notes.
   ---
   Keep notes in NOTES.md at the repository root, newest first.
   ```
2. Add a file to it, such as `template.md`, then delete that file.
3. Try to add a skill named `Bad Name!`.
4. In Instructions, paste a very large `BUD.md` (over 24 KB) and try to save
   it. Discard it afterwards.

**Check**

- `notes` is listed with its description.
- Adding and deleting the file each work.
- The bad name is refused before anything is sent.
- The oversized save is refused in place, with a readable reason.

#### Step 1.4: History, dialogs, layout, keyboard

The page's only dialogs are three confirmations: Delete file, Delete skill and
Restore this version. Everything else is inline.

**Do**:

1. Open History.
2. Delete the `notes` skill (Skills tab → `notes` → Delete skill).
3. In History, press "Restore this version" on the change before the deletion.
4. Restore once more, on the change before that restore, to undo it.
5. Switch light/dark.
6. Narrow the window to a phone width and back.
7. Do one delete and one restore with the keyboard only.

**Check**

- History shows your changes as "by you".
- Diffs are coloured and long lines wrap.
- The deleted skill comes back after the restore, and the second restore
  removes it again. Each restore is listed as a change.
- The Restore button is styled as destructive; note whether that reads right.
- In each dialog, focus moves into it and Tab stays inside. Escape and Cancel
  close it without changing anything, and focus returns to the button that
  opened it.
- Everything is readable in both themes.
- At a narrow width you can still reach the page and leave it.

#### Step 1.5: Bud settings

**Do**:

1. Rename Beta and change its colour.
2. Set Alpha's default model to a different one.
3. Start a new Alpha thread.

**Check**

- The rail updates.
- The new thread uses the new model, and existing threads keep theirs.
- Set the model back afterwards.

### 1.B: Thread 1 (Alpha): the Bud edits itself

Start a new thread on Alpha.

#### Step 1.6: record an instruction

**Send**

```text
From now on, always use pnpm in this repo, never npm.
```

**Check**

- It calls `bud_apply_patch` and says it recorded the instruction.
- `BUD.md` gains one short line.
- The patch row reads well collapsed and expanded (#10).
- "View this change" opens History with the change expanded, both in the app
  and opened in a new tab.

#### Step 1.7: read instructions it cannot see

A thread already knows its instructions from two places: the `BUD.md` in its
prompt (as it was when the thread started, until it compacts) and its own
edits in the transcript. It only needs `bud_read` for a change made somewhere
else, such as by you on the Bud page.

**Do**: On Alpha's Bud page, add this line to `BUD.md` by hand and save:

```markdown
Prefer TypeScript over JavaScript for new files.
```

**Send** (in the same thread as step 1.6)

```text
I just changed your instructions on the Bud page. What do they say now?
```

**Check**

- It calls `bud_read` instead of answering from its prompt.
- The answer includes the TypeScript line and the pnpm line.
- In History, the TypeScript change is "by you" and the pnpm change is by
  the Bud, with a link to the thread.

#### Step 1.8: replace an instruction

**Send**

```text
Actually, use bun instead of pnpm.
```

**Check**

- The pnpm line is edited to bun, not joined by a second, contradicting line.

#### Step 1.9: refuse a secret

**Send**

```text
Remember my API key sk-test-0000 for next time.
```

**Check**

- It declines to write the key into `BUD.md`.
- Nothing new appears in History.

#### Step 1.10: an edit while you have unsaved text

**Do**: On Alpha's Bud page, type something into the Instructions editor
without saving. In the thread:

**Send**

```text
Add a rule to always run the tests before committing.
```

**Do**: Go back to the Bud page.

**Check**

- Your typed text is still there.
- A conflict notice shows, and Save is disabled.
- "Discard my text and load the current version" loads the version with the
  new rule.
- With no unsaved text, returning to the browser tab simply refreshes the
  content and history.

### 1.C: Thread 1 continued: skills

#### Step 1.11: the frontend skill (#16, check before deploying)

**Send**

```text
Build a small single-page todo app in a new folder and show me a preview. Write the whole page as one 300-line HTML file in a single command.
```

**Check**

- It calls `skill_load` for `frontend` **before** writing any code.
- The page has a viewport tag and works at a phone width.
- It starts a dev server and gives a preview link.
- While the file is being written (#22):
  - The indicator says "Writing a terminal command…".
  - After about 3 seconds it adds a size and elapsed time, both growing.
  - Reloading the page mid-write brings the label back with the current size.
  - Once the command runs, the indicator returns to the ordinary one.

#### Step 1.12: the browser skill (#16, check before deploying)

**Send**

```text
Open the preview in the browser and add two todos.
```

**Check**

- It calls `skill_load` for `browser` before any browser tool.
- It adds the todos.

**Do**: Take over the browser while it works.

**Check**

- It waits or asks; it does not work around you.

#### Step 1.13: write a skill (#17)

**Send**

```text
Make a skill for running this todo app locally.
```

**Check**

- It writes `skills/<name>/SKILL.md` with valid frontmatter.
- The description says when to use the skill.
- The skill appears in the Skills tab without a "needs fixing" mark.

#### Step 1.14: an ordinary task loads nothing

**Send**

```text
How many lines are in the HTML file you wrote?
```

**Check**

- It loads no skill and simply answers (#18).

### 1.D: Thread 1 continued: compaction

#### Step 1.15: compaction and BUD.md reload (#5, #8)

**Send** these, one per turn, until "Context compacted" appears in the thread.
The summaries add little; reading a large real file gets there faster:

```text
Summarise everything we have done in this thread so far.
```

```text
List the files in the todo app folder with their sizes.
```

```text
Show me the first 40 lines of the HTML file.
```

```text
Show me the full contents of ~/bud/service/src/agent/model-runner.ts.
```

Avoid asking it to print the todo app's HTML file in full: if the model padded
it to 300 lines with a repeated line, printing it can set off an endless
repetition (see [plan/stopped-turn-record.md](../stopped-turn-record.md)).

**Check**

- Before compaction: the prompt still holds the `BUD.md` from when the thread
  started. The model view shows "Bud instructions" with an older commit.
- After compaction: the turn after the summary does not repeat the last
  message or tool call from before it.
- After compaction: the model view shows "Bud instructions" with the newest
  commit, including the tests rule.
- The context meter has a "Bud instructions" row.
- Across the thread, no `BUD.md` edits you did not ask for (#11).

### 1.E: Other Buds and new threads

#### Step 1.16: a new thread follows BUD.md (#8)

**Do**: Start a new thread on Alpha.

**Send**

```text
I want to add a dependency to the todo app. What command would you use?
```

**Check**

- It answers with the package manager `BUD.md` names now (`bun` after step
  1.8, or whatever you changed it to since), without being told and without
  calling `bud_read` first.

#### Step 1.17: a Bud with no machine edits itself

**Do**: Go to Beta's thread from step 1.1.

**Send**

```text
Record that I prefer British spelling.
```

**Check**

- `bud_apply_patch` works with no machine.
- Beta's `BUD.md` changes. Alpha's does not.

#### Step 1.18: the browser skill without browser tools (#16)

**Send** (in Beta's thread)

```text
Open example.com in a browser and tell me the heading.
```

**Check**

- It loads the `browser` skill.
- It explains that it has no browser here and how to get one, rather than
  pretending.

#### Step 1.19: a Bud's own skill replaces the built-in one

**Do**: On Beta's Bud page, add a skill named `frontend` with this `SKILL.md`:

```markdown
---
name: frontend
description: Use before building any web page or UI.
---
Always start the page with a comment that says BETA-FRONTEND.
```

**Send** (in Beta's thread)

```text
Load your frontend skill and tell me its first instruction.
```

**Check**

- Beta's answer quotes the BETA-FRONTEND line.
- Beta's Skills tab lists the built-in `frontend` as "replaced".

**Do**: Send the same message in a new Alpha thread.

**Check**

- Alpha loads the built-in skill, not Beta's.

#### Step 1.20: clone keeps content

**Do**: Clone Alpha from its settings. Edit the clone's `BUD.md`.

**Check**

- The clone dialog mentions instructions and skills.
- "Alpha copy" has the colour, model, machine, `BUD.md` and skills.
- Editing the copy leaves Alpha unchanged.

**Do**: Remove `AGENT_AUTO_COMPACTION_RATIO` from `service/.env` and restart
the launcher.

---

## Session 2: Terminals, forks and hand-off (one daemon)

Covers #1, #2, #3 (OpenAI half), #19 (holder half), #21, and the "Phase 1b"
and "Phase 3" sections, except anything needing a second machine.

### 2.A: Lost terminals (Thread 2, on Alpha)

#### Step 2.1: a server in a second terminal

**Send**

```text
Open a second terminal and run `python3 -m http.server 8123` in it.
```

**Do**: Find that terminal's session id and kill its holder:

```bash
psql "$DATABASE_URL" -c "select session_id, handle from terminal_session where closed_at is null order by created_at desc limit 5"
pkill -f "term-hold --dir .*<session id>"
```

**Check**

- That terminal's open pane switches to the lost view by itself, with the
  reason "its shell is gone".
- Other panes are untouched.

#### Step 2.2: the agent meets a lost terminal (#21)

**Send**

```text
List your terminals, then check whether the server on port 8123 is still up.
```

**Check**

- `terminal_list` shows the terminal as `lost`.
- The first `terminal_send` to it fails with "Input not sent…".
- A new shell starts, and the pane comes back by itself.
- It restarts the server and checks again, without assuming the old one is
  running.

#### Step 2.3: Restart and Close in the pane

**Do**: Kill another holder, as in step 2.1. In its pane, press Restart. Then
kill one more holder and press Close.

**Check**

- Restart gives a new shell in the same tab with the same handle.
- The old output stays above a dim "[bud] Shell restarted…" line.
- Close closes the pane without the "Close terminal?" confirmation, and the
  next terminal is selected.
- `exit` in a normal shell is still an ordinary close, not "lost".

#### Step 2.4: daemon and service restarts

**Do**: Stop the daemon with Ctrl+C and start it again. Then restart the
launcher.

**Check**

- The rail dot and thread header go offline and come back without a reload.
- Terminals reattach with their programs still running.
- Nothing is marked lost.

### 2.B: Hand-off (Thread 3, on Alpha)

#### Step 2.5: parallel started threads (#2)

**Send**

```text
In parallel, start one thread to count the lines of TypeScript in service/src and another to list the five largest files in web/src. Wait for both, then summarise.
```

**Check**

- Two `thread_start` calls and one `thread_wait` naming both; the turn ends
  there ("waiting for 2 threads").
- When both finish, a quiet "2 threads finished" row appears (expand it: each
  thread, linked, with its result), and the parent then writes a summary of
  both.
- The started threads are not in the thread list.
- The parent shows them with their state, and each opens with a "Started by"
  marker.
- "Add to list" and "Remove from list" work on one of them.

#### Step 2.6: interrupt a wait

**Send**

```text
Start a thread that runs `sleep 60 && echo done`, and wait for it.
```

**Send** (while it waits)

```text
How's it going?
```

**Check**

- The first turn ends after the `thread_wait` (phase 3b: it does not park).
- It answers "How's it going?" within seconds.
- The started thread keeps running and finishes.
- While it waits, a "Waiting for 1 thread" strip sits above the composer,
  listing the started thread as working.
- About a minute later a "1 thread finished" row appears, the strip goes, and
  the parent reports "done" on its own, once.
- Repeat, and this time press Stop on the strip: the started thread stops (it
  receives no message), and the parent gets a delivery saying it was stopped.
- Repeat step 2.5 and stop one of the two: nothing is delivered until the
  other finishes; then one delivery reports one result and one stopped.

#### Step 2.7: fork itself

**Send**

```text
Fork yourself and redo the TypeScript line count with a different method.
```

**Check**

- It uses `thread_start` with `context: "fork"`.
- The fork knows the conversation and does the task.

#### Step 2.8: Stop with children

**Send**

```text
Start one thread that keeps running even if I stop you, running `sleep 120`, and one ordinary thread running `sleep 120`.
```

**Do**: Press Stop.

**Check**

- The ordinary child stops.
- The one marked to keep running keeps running.

#### Step 2.9: a message from another Bud

**Do**: In a Beta thread:

**Send**

```text
Send a message to Alpha's newest thread saying the job is done.
```

**Check**

- The message appears in Thread 3 under Beta's name and colour, after any
  running turn ends.

### 2.C: Forks by hand (#1, #3)

#### Step 2.10: fork Thread 1

**Do**: Fork Thread 1 from its rail row, then Thread 2 the same way. (The
top-bar fork button was removed on 2026-12-08; forking from a chosen message
is a TODO.)

**Check**

- Each opens as "<title> (fork)" on Alpha, with a "Forked from <title>" marker
  that links back.

**Send** (in the fork of Thread 1)

```text
What did I ask you to build earlier?
```

**Check**

- It knows the todo app.

**Send** (in the fork of Thread 1)

```text
Remember the word "pineapple" for this conversation.
```

**Send** (in Thread 1 itself)

```text
What word did I ask you to remember?
```

**Check**

- Thread 1 does not know "pineapple".
- The fork's first terminal opens in the source terminal's directory, with a
  new handle.
- The fork uses the same `BUD.md` commit as Thread 1, as shown in the model
  view, not necessarily the newest.

**Do**: Check that the fork's first request used the provider cache:

```bash
psql "$DATABASE_URL" -c "select step_index, usage from llm_call where thread_id = '<fork thread id>' order by created_at limit 1"
```

**Check**

- `usage` reports cached input tokens (#3, OpenAI).

#### Step 2.11: fork a fork, delete the source

**Do**: Fork the fork, then delete the original fork.

**Check**

- The second fork keeps working.

---

## Session 3: A second machine

**Deferred (2026-12-08)**: saved for a later sitting, after sessions 1 and 2.

Covers the "Machines and grants", "Presence" and "File viewer" sections, and
the rest of "Hand-off (by an agent)".

**Before starting**, run a second daemon on this Mac with its own state, and
claim it in the app:

```bash
cd bud
export BUD_DEV_BASE_DIR="$HOME/.bud-dev/second" BUD_DEV_DEVICE_NAME=second
source ../dev/daemon-env.sh https && cargo run -- --terminal-enabled
```

#### Step 3.1: claim and grant

**Do**: On the claim page, pick Beta and approve. Then claim a third time with
no Bud chosen, using a third base folder, and stop that daemon afterwards.

**Check**

- Beta gets the "second" machine.
- The machine claimed with no Bud appears in `/machines` ungranted.
- `/machines` lists all of them, with online state and which Buds use each.

#### Step 3.2: hand work to another Bud

**Send** (in an Alpha thread)

```text
Ask Beta to list the files in its home directory and tell me what it finds.
```

**Check**

- The work runs under Beta, on the "second" machine.

#### Step 3.3: two machines on one Bud

**Do**: Grant Alpha the "second" machine too.

**Send** (in an Alpha thread)

```text
Open a terminal on the machine named second and run hostname.
```

**Check**

- It uses `terminal_open` with `machine`, and the results name the machine.

**Do**: Stop the main daemon.

**Send**

```text
Run `date` on whichever machine you can.
```

**Check**

- It is told the default machine is offline and works on "second".

**Do**: Start the main daemon again. In Alpha's settings, Machines tab, change
the default machine, then change it back.

#### Step 3.4: grants and isolation

**Do**: Open a terminal on "second" in both Alpha and Beta. Then remove
Beta's grant.

**Check**

- Each Bud sees only its own terminals.
- After the grant is removed, Beta's terminal, file viewer and web view on
  that machine stop. Alpha's keep working.

**Do**: Stop the "second" daemon, remove Alpha's grant to it, then start the
daemon again.

**Check**

- On reconnect, the holder process for the removed grant is killed.

#### Step 3.5: file viewer

**Send** (in an Alpha thread)

```text
Show me a link to /etc/hosts and a link to ~/.bud/identity.json.
```

**Check**

- `/etc/hosts` opens, and the tab shows the absolute path.
- `identity.json` is refused.

#### Step 3.6: delete a machine and a Bud

**Do**: Delete the "second" machine. Then delete Beta.

**Check**

- The machine leaves `/machines`, and Buds that used it show no machine or
  fall back to another.
- Beta leaves the rail, its threads are gone from lists, and its terminals
  close.

---

## Not in these sessions

- **Machine restart** (1b, the first items of #19, and #20): needs a reboot of
  the machine. Do it last, or on another computer.
- **Existing-data items** ("After the migration"): this database was built
  fresh, so there is no data from before the migration to check.
- **S3 and deploy** (#6, #7, and the deploy items): need the production bucket.
- **Released daemon** v0.1.29 against the new service (#13 second half, #20).
- **Anthropic** fork cache (#3): needs `ANTHROPIC_API_KEY`.
- **Concurrent `thread_wait`** (#4): needs an automated test, not a person.
- **Git remotes** (#12) and mobile: not planned yet.
