---
name: trace-canvas
description: Put an agent session on the Trace Canvas, a transit map of parallel work (threads like git branches, records like commits), log a key moment, list past Claude Code sessions, merge sessions and threads into one line, or hand new to-dos to the agents working on each line. Use when the user asks to trace, capture, save or log this session or conversation, to see how parallel work fits together, or to merge sessions or threads, including "留痕", "把这次会话放进画布", "合并会话", "合并线程" and "分派".
allowed-tools: mcp__trace-canvas__trace_capture_session mcp__trace-canvas__trace_list_sessions mcp__trace-canvas__trace_list_threads mcp__trace-canvas__trace_read_thread mcp__trace-canvas__trace_log mcp__trace-canvas__trace_quest mcp__trace-canvas__trace_open mcp__trace-canvas__trace_live mcp__trace-canvas__trace_bind mcp__trace-canvas__trace_tasks mcp__trace-canvas__trace_task_done mcp__trace-canvas__trace_fork
---

# Trace Canvas

Trace Canvas shows work as a transit map. A **thread** is one piece of work in progress, like a git branch. A **record** is a station on it, like a commit: idea, task, agent output, decision or note. Records are stored on this computer and shown at http://localhost:4777/.

In Claude Code, invoke `/trace-canvas` (arguments: `$ARGUMENTS`). In Codex, invoke `$trace-canvas` and read the action from the user's request.

Actions: `capture`, `all`, `sessions`, `tasks`, `pick`, `dispatch [lines or to-dos…]`, `retro <thread>`, `sync`, `live`, `bind <thread>`, `fork <thread>`, `detach <thread>`, `merge <threads…>`, `backup-fix [lines…]`, `open`, `log <text>`.

Pick the matching action below. With no arguments, capture the current session.

Current-session capture works with the agent's live hook records and the highlights you write. Historical transcript discovery (`all` and `sessions`) currently reads Claude Code transcripts only. To inspect recorded Codex sessions, use `trace_live` or `trace_read_thread`. If the capture tool cannot identify the current session, do not guess: establish the intended thread with the user and add the highlights there with `trace_log`.

## capture (default): put this session on the canvas

1. Look back over this conversation and write **2–6 highlights**. Each one is a single moment that matters later:
   - `decision`: a choice that was made and why, in one line
   - `agent`: an outcome that exists now (a file, a result, a fix)
   - `task`: an open next step that is not done yet
   - `note`: a finding or constraint worth remembering
   Titles are one sentence, at most 100 characters. Put detail in `body`. Only include things that actually happened in this session.
2. Write a **summary** of 2–3 sentences: what the session set out to do, what it did, where it stopped.
3. Write a **name** for the work: 2–6 words, like a branch name a person would choose ("Methods chapter draft", "开题报告时间线"). It names the session's line if it gets one.
4. Write all of these in the language the user has been using.
5. Call `trace_capture_session` with `summary`, `highlights` and `name`. Leave `session_id` empty to capture the current session.
   - If the user named a thread, pass it as `thread`.
   - If they want this session as its own line, pass `separate: true`.
6. Reply in two or three lines: which thread it went to, how many records were added, and the address the tool returned. If the page is not running, offer to open it with `trace_open`.

## all: put every Claude Code session of this project on the canvas

For "put all my sessions on the canvas" and the like (the first thing many people type after setup):

1. Call `trace_list_sessions` with `limit: 50`.
2. For each session that is not on the canvas yet, call `trace_capture_session` with its `session_id` and no highlights; the transcript import is enough. For the current session, write highlights and a summary as in **capture**.
3. Call `trace_open` with `open_browser: true`.
4. Reply in two or three lines: how many sessions went on, on which lines, and the address.

## sessions: list past Claude Code sessions

Call `trace_list_sessions` and show a short table: when, title, prompts, files changed, commits, and the thread it is already on. Offer to capture any of them with `trace_capture_session` and `session_id`. For past sessions you have not seen, pass no highlights; the transcript import is enough.

## fork <thread>: branch a new line off another

Call `trace_fork` with `from` (the thread or record the user named) and `name`. Pass `bind: true` when this session should work on the new line. When a separate agent should work on it, pass `start` (claude, codex, gemini or agy) and a `prompt`: it opens in the terminal the person chose, bound to the line; never open a terminal yourself (no `open -a Terminal`, no .command files). Report the new thread's name in one line.

## detach <thread>: make a forked line a line of its own

When the user wants a forked line to stand on its own (no longer drawn as a branch of the line it came from), call `trace_detach` with `thread`. If they want the request that started it to move over too, find that record on the parent line with `trace_read_thread` and pass its id as `take`. Never edit the data file by hand for this. Report it in one line.

## recall: where did this come up before

When the user refers to earlier work ("we did this before", "what did we decide about X"), or you need what a finished line found, search before reading: call `trace_list_threads` with `query` (a few words; it matches by words and covers archived lines). Each thread it returns carries `hits`, its closest records. Read those with `trace_read_thread` (`ids`), and read the whole line only if they show it is the one you need. For how a like case was decided or judged, use `trace_precedents`.

Two things that look like a search and are not one:

- A line's to-dos ("what is open on the DURIP line"): `trace_tasks` with `thread` set to the line's name or id. A name you only half remember: find the line first with `trace_list_threads` and a word of its name as `query`.
- Without the canvas tools (a script, a shell): `trace-canvas find <words>` gives the same lines and records, `--json` for the same data; `trace-canvas tasks --thread <name>` lists a line's to-dos.

## merge: combine sessions or threads

1. Call `trace_list_threads` and identify the threads the user means. If it is unclear, show the candidates and ask.
2. Confirm three things with the user before merging:
   - the sources
   - the target: an existing thread, or a new name
   - the mode: use **merge** (keeps every line and its records, draws the merge like git, and folds the merged line into the target on the canvas). Use **combine** (moves every record onto the target and deletes the source threads) only if the user explicitly asks to drop the source lines
3. Call `trace_merge`. Report what happened in one line.

## tasks: goals and to-dos

Call `trace_tasks` (it answers for the line this session works on; pass `thread` if the user named another, or `all: true` when they want every line) and show each thread's goal, its progress (done/total) and its open to-dos. When you finish a to-do during the session, call `trace_task_done` with its id. To add a to-do, call `trace_log` with `kind: "task"` and the thread.

## pick: take the next to-do and do it

1. Call `trace_tasks` with `mine: true`. If nothing is assigned to you, call `trace_tasks` for the line you work on and take its oldest open to-do that nobody has.
2. Say in one line which to-do you take, then do it.
3. When it is done, call `trace_task_done` with its id and `trace_log` the result on the same line.

## dispatch [lines or to-dos…]: hand new to-dos to each line's agent and wake it

1. Run `node <this skill's folder>/../bin/trace-canvas.mjs dispatch` (`trace-canvas dispatch` if it is on the PATH) with the lines the user named, or none for every line; when they name particular to-dos, pass each one's id (find it with `trace_tasks`) and only those go out, whoever logged them; add `--all` if they also want the to-dos a line's agent logged itself; when they say which machine to do them on, add `--on <machine>` (the machine names the canvas uses), and each line's to-dos go to that machine's latest session on the line, or a new one there. When they say which model or effort, add `--model <m>` and/or `--effort <e>`: sessions it starts or resumes run on them, a running session keeps its own model so its to-dos go to a new session instead, and an agent with no such flag (Gemini CLI has no effort) stops the dispatch with an error. Start agents for a line this way, not by hand: one started by hand is not on its line until it binds. A new session always starts, in the line's project folder on its machine: its own folder, else where its sessions there last worked outside the home folder. When the line has none there, it starts as before and the row says `… has no project folder on … yet`: ask the user for the folder and pass it once with `--cwd <folder>`; the session started there is the line's folder from then on. The agent that gets them does the new ones first, then the line's other written to-dos that are ready and its own or unassigned; it leaves the ones that wait for the person, are to be discussed first or are shelved, and asks before anything outward or hard to undo. When the user names who on the line takes them ("给盲审", "让生图做"), add `--role <name>` (see **roles** below). To hand over one to-do and nothing else, use `hand <to-do> --to <agent>` instead. It gives each line's new to-dos (the user's own, or logged by another session) to the agent that last worked on that line, and on macOS and a Linux desktop it resumes stopped sessions and starts new ones by itself: in a new terminal tab or window, or in a detached tmux session when the person chose that (More → New agents → Run in the background) or no terminal can open there.
2. Where it says **send it this message**, send that message to the running session with your messaging tool if you have one (in Claude Code: SendMessage to the name it prints after **messaged as**, or to the `local_…` id, or to the session's name from ListAgents). Otherwise give the user the session and the message.
3. Where it says the to-dos were **typed into** an idle session in tmux, or that a session is working and **a note is left** (it takes them up when its turn ends), nothing more is needed: do not ask A or B there. **Your own line** means those to-dos are yours: do them after the others are handed out. Where a session **is busy**, ask the user which they want, in these words: **A** paste the message into it when it stops, or **B** start a new session with the command it prints. Never pick for them, and never say a session got the to-dos when it did not.
4. Report one row per line: which agent got which to-dos and how it was woken. Only to-dos are handed out; if the user's new items are ideas, say so and offer to make them to-dos.

## roles: several agents on one line

Roles are for a line that several agents work on at the same time (a writer and a blind reviewer, one that searches and one that builds the page). Each gets a role: a short name and what it does, as `name：what it does` (`盲审：只审不改`). The canvas draws each by its own mark (a shape and a colour) and lists them on the line's card.

- **When not to:** an agent alone on a line or a branch takes no role. It is that line's main agent, and a branch already says what it is for. Do not give the line's one agent a role, and do not open a branch only to name a role.
- **Giving a role:** when starting the agent: `hand <line or to-do> --to <agent> --role "name：what it does"`, or `dispatch … --role "name：what it does"` for a role nobody has yet. An agent already running gives itself one: `trace_bind` with `role` (`trace-canvas bind <thread> --role …`). The person can also set or change it on the page (the line's session list). `role: "主力"` or empty makes it the main agent again.
- **To-dos for a role:** `trace_log` with `role: "<name>"`, or `dispatch <to-do or line> --role <name>`, or the "→ who" picker beside a to-do on the page. Dispatch gives them only to the session with that role, or starts a new agent of the same kind with the role.
- **Everything else goes to the main agent:** a to-do with no role goes to the line's main agent, never to a session with a role. The main agent is the session the line was handed to, then one there by its folder, then one merged in.
- **If you have a role:** do only the to-dos for your role (`trace_tasks` shows each one's `role`). Leave the main agent's and the other roles' to-dos as they are, even when you could do them. A to-do sent to you that is not for your role: log a note `Not mine [<its id>]` and stop.

## autopilot <thread>: Autopilot (beta) on a line, until it is turned off

Only when the user asks for it by name. It hands every open to-do on the line to the line's agent with the decision profile: that agent works through them, logs each decision with the rule it rests on, never sends email or messages to people, pushes, publishes or changes permissions, stops to ask about anything risky or not covered. When it reaches what it cannot decide it logs a record titled "Autopilot summary" and stops to ask; after the person's answer it goes on to the next thing it cannot decide. The switch stays on until it is turned off.

1. Run `node <this skill's folder>/../bin/trace-canvas.mjs autopilot "<thread>"` (`trace-canvas autopilot` if it is on the PATH). Its rows read like dispatch's; handle them the same way (step 2 and 3 of dispatch): send the message to a running session, ask A or B for a busy one.
2. A hand-over counts only when that session has started: check `trace_live` (it shows working on the line) or its first record, and say so if it has not.
3. To stop it: `… autopilot "<thread>" --stop`. The agent stops before its next to-do.
4. If you are the agent that got an Autopilot prompt: before each to-do call `trace_tasks`; when the line no longer shows `autopilot: true`, stop. When you reach what you cannot decide, or nothing open is left, log the "Autopilot summary" and ask. When the person answers, log the answer as a decision and go on until the next thing you cannot decide.

## retro <thread>: which work took the most back-and-forth, and what to keep

1. Run `node <this skill's folder>/../bin/trace-canvas.mjs retro "<thread>"` (the line the user named, or the one you work on; `trace-canvas retro` if it is on the PATH). It reads the line's conversations on this machine and asks the local claude or codex to group them, so it takes a minute or two; run it in the background if your tool times out sooner. It puts the ranking on the line as a note and writes nothing else.
2. Show the top items: title, rounds, minutes, tokens, corrections, and for each suggested rule what it was stuck on, the sentence that made it clear and the rule with its layer (project = CLAUDE.md and AGENTS.md, line = a decision on the line, memory = long-term memory).
3. Ask the user about each rule, one by one. Write only the ones they approve, in the layer they choose, with the same command: `… retro --apply <record> <n> [--layer project|line|memory]`. Never edit the rule files yourself.

## sync: share the canvas with your other machines

Run `node <this skill's folder>/../bin/trace-canvas.mjs sync` (`trace-canvas sync` if it is on the PATH). It pulls the other machines' changes from the private sync repository, writes this machine's and pushes them. Report its one line: changes from other machines, changes here, and whether it pushed or was offline (then it pushes next time). If it says there is no location map repository, tell the user to run `node bin/trace-canvas.mjs setup --user --machine <name> --map <repo clone>` once.

## live: what is running now

Call `trace_live` and show a short table: status (working, needs you, idle), title, what it is doing, its thread, which session started it, and its subagents. Put sessions that need the user first.

## bind <thread>: put this session on a thread

Call `trace_bind` with the thread the user named (a new name creates the thread). Leave `session_id` empty for the current session. `unbind: true` goes back to the repository/branch line. Report the thread in one line.

## qa <line> [on|off]: a research line keeps Q&A notes

On a line where the person discusses research, not every sentence belongs on the line. Run `trace-canvas qa "<line>" on` when they ask for it (off to stop; without on/off it says which it is). From then on a turn that only talked and got an answer of 300 characters or more is appended, as said, to one file: `notes/qa-<line>.md` in the line's project, or the canvas's own folder when the line has no project folder here. The line shows one record that links the file. You may tidy an entry into its points (the conclusion, why, the sources) by editing the file; keep its heading and the session line under it. When the person says "keep this" about an answer that was too short to be appended, add it to the file yourself in the same form. Lines without the switch keep a later talking turn only when its reply is over 1000 characters.

## backup-fix [lines…]: a project moved, was backed up, or lost files

A record names its files by their path on the machine that wrote it. When a project moves or a file is lost, the canvas finds it again only through **places** noted on the line: where the project went, and where copies of it are kept.

When you back a project up, or move it (to a NAS, another disk, a cloud folder):

1. **Keep the layout.** A file's path inside the project is its path inside the copy: `<backup folder>/<path inside the project>`. Do not rename, flatten or pack it into one archive.
2. **Note it right away.** Run `node <this skill's folder>/../bin/trace-canvas.mjs backup-fix "<line>" --backup <folder>` (`--project <the project's folder>` in place of the line when no line keeps that folder). A backup the canvas was not told about is one it cannot find.
3. **A move is `--moved <new folder>`**, not `--backup`: the project is there now, and files open from there.
4. **Never delete the original** as part of a backup or a move. Deleting is the person's call.

When a file a record names cannot be opened here, or the person says something is gone:

1. Run `… backup-fix "<line>"` (no line: every line). It lists the files this machine's records name that are missing, and for each where a copy is. A place it calls **out of reach** (a share that is not mounted) was not checked: say so; it does not mean the files are lost.
2. If the person tells you where the project went or where a backup is, note it with `--moved` or `--backup` and run the check again.
3. To copy files back from a backup: run `… backup-fix "<line>" --restore`, show the person the list it prints, and only after they agree run it again with `--yes`. Never pass `--yes` on your own. It copies only; it never overwrites a file that is there, and it leaves the backup as it is.

## open

Call `trace_open` with `open_browser: true`. Pass `view: "timeline"` or `view: "git"` if the user asked for those.

## log <text>

Call `trace_log` with the text as `title`. Use `thread` if the user named one, and pick a fitting `kind`.

## quest <question>: one long piece of work as one card

A Quest keeps a long chain of work off the line: the line shows one card (its question and, once closed, its conclusion), and the steps sit inside it. Open one with `trace_quest` (`question`, `thread`; `inputs` for files the question rests on, frozen with it) when the answer will take many steps: an Autopilot round, a long investigation, a study, a debugging hunt across sessions. Not for a one- or two-step job: log that as usual.

While you work, log each step with `trace_log` and `quest: <its id>` (decisions, results, hand-overs); to-dos stay on the line as to-dos. When you have the answer, close it with `trace_quest`, `quest: <its id>` and `conclusion`: the answer in a few lines, and where the details are. The person can start one too: `/quest` at the start of the page's capture box.

## If the tools are missing

If the `trace_*` tools are not available, the MCP server is not set up. Tell the user to run this in the folder that holds Trace Canvas, then start a new session:

```bash
node bin/trace-canvas.mjs setup --user
```

For Codex, add `--agents codex` to install its hooks, MCP server and skill. If the hooks and MCP server already work, run `node bin/trace-canvas.mjs install-skill --user --agents codex` to install just the skill.

Until then, single records can still be logged with the command line:

```bash
node bin/trace-canvas.mjs log "title" --thread "name" --kind agent --agent "Claude Code"
```
