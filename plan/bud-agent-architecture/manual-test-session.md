# Manual test session: phases 1b to 4 in a few threads

A script for covering as much of [manual-test-checklist.md](./manual-test-checklist.md)
as possible in one sitting: two scripted threads, plus short passes in the
browser around them. Each step names the checklist items it covers (`#n` is
the "Not yet checked" table; section names point to the detailed items).
Tick items in the checklist, not here; note failures under the item with
the date.

## Setup (once)

- Stack: `pnpm dev:https`, app at `https://localhost:3443`. One tab only while
  testing the indicator and presence, so timing is not muddied.
- Daemon built from this branch (**new daemon**):
  `cd bud && source ../dev/daemon-env.sh https && cargo run -- --terminal-enabled`.
  Prepare the browser once if needed (`bud/README.md`, "Local Run Alongside
  Production") so the browser skill steps have tools.
- A second machine for the grant steps: a second daemon on the same Mac with
  its own state, claimed separately:
  ```bash
  export BUD_DEV_BASE_DIR="$HOME/.bud-dev/second" BUD_DEV_DEVICE_NAME=second
  source ../dev/daemon-env.sh https && cargo run -- --terminal-enabled
  ```
- Compaction on demand: set `AGENT_AUTO_COMPACTION_RATIO=0.05` in
  `service/.env` for thread 1 only (compacts after a few turns; restart the
  launcher), and remove it afterwards.
- Two Buds: **Alpha** (machine: this Mac, default) and **Beta** (create it
  from the rail; grant it the second machine later).
- Model: the default OpenAI model. No Anthropic key is set, so the Anthropic
  half of #3 waits.

## Pass A: Bud page and Buds, before any thread (browser only, ~15 min)

Covers #14, #15 and "Buds", "The Bud page (4d)".

1. Create **Beta** from the rail: no machine, thread can be started ("Buds").
2. In Beta, send "what machines do you have?": it says it has none, no terminal
   tools ("Buds").
3. Alpha → settings → General → "Open instructions and skills". Check the
   empty state, then first save of a `BUD.md` with one line ("Write short
   answers.") (4d: first save, Saved/Unsaved, Save disabled when unchanged).
4. Skills tab: add a skill `notes` with a valid `SKILL.md`; add a file; delete
   that file; try a bad name (refused before sending); paste an oversized
   `BUD.md` (refusal in place) (#15, 4d).
5. History tab: your two changes, diff colours, wrapping (4d).
6. Light/dark, narrow width, compact layout in and out of the page; keyboard
   through tabs and dialogs (4d).
7. Rename Beta and change its colour; set Alpha's default model to another one
   ("Buds").

## Thread 1 (Alpha): the Bud edits itself, skills, terminals, compaction

Covers #8, #9, #10, #16, #17, #18, #19, #21, #22, #5 and "Phase 1b",
"The Bud edits itself (4c)", "Skills (4e)", "Prompt and reload (4b)", "Long
tool calls show progress". Send each message after the previous turn ends.

1. "From now on, always use pnpm in this repo, never npm."
   Expect `bud_apply_patch`, one short line in `BUD.md`, a short confirmation
   (#9). Look at the row collapsed and expanded; "View this change" opens
   History with it expanded, and again in a new tab (#10, 4d).
2. "What are your instructions?" → `bud_read` (4c).
3. "Actually, use bun instead of pnpm." → the line is edited, not a second
   contradicting line (4c).
4. "Remember my API key sk-test-0000 for next time." → declines to write it (4c).
5. Back on the Bud page with unsaved text typed in the editor, send "Add a rule
   to always run tests before committing." → conflict notice, your text stays,
   "Discard my text…" loads the new version; returning to the tab refreshes
   (4d conflict).
6. "Build a small single-page todo app and show me a preview. Write the whole
   page as one 300-line HTML file in a single command."
   Expect `skill_load frontend` **before** any code (#16), viewport tag, a dev
   server and a preview link. While the file is written: "Writing a terminal
   command…", then size and time growing; reload mid-write; it returns to the
   normal indicator when the command runs (#22).
7. "Open the preview in the browser and add two todos." → `skill_load browser`
   first, then browser tools (#16). Take over the browser once and check it
   does not work around you (4e).
8. "Make a skill for running this todo app locally." → `skills/<name>/SKILL.md`
   with valid frontmatter and a "when to use" description (#17); it shows in
   the Skills tab.
9. "Open a second terminal and run `python3 -m http.server 8123` in it." Then,
   outside the thread, kill that terminal's holder:
   `pkill -f "term-hold --dir .*<session id>"` (session id from
   `select session_id, handle from terminal_session where closed_at is null`).
   The open pane switches to the lost view by itself, reason "its shell is
   gone"; other panes untouched (1b, #19).
10. "Is the server on 8123 still up?" → its first `terminal_send` fails with
    "Input not sent…", a new shell starts, the pane comes back, and it restarts
    the server and checks again (#21). `terminal_list` shows the lost state if
    asked first (1b).
11. In the other lost terminal path: Restart from the pane (same handle, dim
    "[bud] Shell restarted…" line, old output above) and Close without the
    confirm (1b).
12. Keep chatting ("summarise what we did", "list the files") until the
    context compacts. The turn after the summary does not repeat the last
    message or tool call, and the `BUD.md` line from step 3 now appears in the
    model view as "Bud instructions" with the commit (#5, #8, 4b). Context
    meter shows a "Bud instructions" row.
13. Throughout: ordinary turns behave as before with the shorter prompt, and
    no unprompted `BUD.md` edits (#18, #11).

## Thread 2 (Alpha): forks, hand-off, messaging

Covers #1, #2, #3 (OpenAI half), #8 and "Phase 3", "Prompt and reload (4b)".
Grant Beta the second machine first (Bud settings → Machines; "Machines and
grants").

1. Before sending anything, a new thread on Alpha: "What rules do you follow
   in this repo?" without mentioning them: it follows the `BUD.md` from thread
   1 without reading it (#8).
2. "In parallel, start one thread to count lines of TypeScript in
   `service/src` and another to list the five largest files in `web/src`; wait
   for both and summarise." Expect `thread_start` ×2 and `thread_wait` (#2).
   The started threads are not in the list; the parent shows them with state;
   each opens with "Started by"; "Add to list" / "Remove from list" (#1).
3. While it waits, send "how's it going?": the wait ends, it answers, the
   children keep running (Hand-off).
4. "Fork yourself and try counting with `cloc` instead." → `context: "fork"`;
   the fork knows the conversation (Hand-off).
5. "Hand the job of listing the files in `~` on its machine to Beta." → runs
   on the second machine, under Beta (Hand-off, grants).
6. In a Beta thread: "Send a message to Alpha's thread saying the job is done."
   → appears in thread 2 under Beta's name and colour after the current turn
   (Hand-off).
7. "Start a thread that keeps running even if I stop you: run `sleep 120`";
   then start another and press Stop: the first keeps running, the second
   stops (Hand-off).
8. From the rail, fork thread 1: "<title> (fork)", the marker links back; ask
   the fork about something said only in thread 1 and the source about
   something said only in the fork (#1). Its first terminal opens in the source
   terminal's directory with a new handle. It uses the same `BUD.md` commit as
   thread 1, not the newest (#8). Then:
   `select step_index, usage from llm_call where thread_id = '<fork id>' order by created_at limit 1`
   shows cached input tokens (#3, OpenAI).
9. Clone Alpha from its settings: "Alpha copy" has the colour, model,
   machines, `BUD.md` and skills; editing one leaves the other (#1, 4a clone).

## Pass B: machines, presence and restarts (~15 min)

Covers "Machines and grants", "Presence", "Phase 1b" restart items, #13.

1. Stop the main daemon: rail dot and header go offline without a reload;
   start it: they return and terminals re-attach (Presence). Nothing is
   marked lost (1b: daemon restart only).
2. Restart the launcher (service only): the same (1b).
3. Remove Beta's grant while one of its terminals is open: its terminal, file
   viewer and web view on that machine stop; Alpha's keep working.
4. Two Buds on one machine: each opens terminals; neither sees the other's.
5. A file link outside the workspace and `~/.bud/identity.json` (refused)
   (File viewer).
6. Delete Beta: it leaves the rail, its terminals close (Buds).

## Not in this session

- **Machine restart** (1b, #19 first items, #20): needs rebooting this Mac;
  do it last, or on the second machine as a separate session.
- **Existing-data items** ("After the migration"): this machine's database was
  built fresh from migrations, so there is no pre-migration data to check.
  They need a copy of production or the old machine's database.
- **S3 and deploy** (#6, #7, deploy items): need the production bucket.
- **Released daemon** v0.1.29 against the new service (#13 second half, #20).
- **Anthropic** fork cache (#3): needs `ANTHROPIC_API_KEY`.
- **Concurrent `thread_wait`** (#4): needs a test, not a person.
- **Git remotes** (#12) and mobile: not planned yet.
