<p align="center">
  <a href="README.md"><img alt="English (this page)" src="https://img.shields.io/badge/English-15181C?style=for-the-badge"></a>
  <a href="README.zh-CN.md"><img alt="简体中文" src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-0072CE?style=for-the-badge"></a>
</p>

<p align="center">
  <img src="site/favicon.svg" width="96" alt="Trace Canvas logo: a red line with a blue and a green line forking from it, stations drawn as white circles">
</p>

<h1 align="center">Trace Canvas</h1>

<p align="center"><b>A map both people and agents can read.</b></p>

<p align="center"><b><code>main</code> is now the version an agent iterated into shape by itself:</b> one agent, one day, 90 rounds, 209 commits. It found the problems, fixed them and tested the fixes on its own. The whole record is in <a href="EXPERIMENT.md">EXPERIMENT.md</a>.</p>

<p align="center">
  <a href="https://github.com/CallSymmetryEcho/trace-canvas/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/CallSymmetryEcho/trace-canvas?label=release&color=0072CE"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-00A651"></a>
  <a href="#just-the-page"><img alt="Node.js 18.17 or newer" src="https://img.shields.io/badge/node-%E2%89%A5%2018.17-339933?logo=nodedotjs&logoColor=white"></a>
  <a href="package.json"><img alt="No dependencies" src="https://img.shields.io/badge/dependencies-0-00A0B0"></a>
  <a href="#mcp-tools"><img alt="MCP server" src="https://img.shields.io/badge/MCP-server-8E3A96"></a>
  <a href="#which-agents-work-with-it"><img alt="Works with Claude Code, Codex, Antigravity and Grok Build" src="https://img.shields.io/badge/works%20with-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Grok-E4002B"></a>
  <a href="https://github.com/CallSymmetryEcho/trace-canvas/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/CallSymmetryEcho/trace-canvas?color=5B6B7F"></a>
</p>

<p align="center">
  <a href="https://trace-canvas.bin-lian.com"><b>Promo site</b></a> ·
  <a href="https://github.com/CallSymmetryEcho/trace-canvas/releases/tag/v0.1.0">Videos</a> ·
  <a href="docs/why.md">Why it exists</a> ·
  <a href="docs/dawn.md">A coordinating agent (dawn)</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

Every AI coding session becomes a line on one transit map: your instructions, edits, commits and decisions are its stations, forks and merges are drawn like git, and your agents read the same map to pick up where another left off. Runs locally, needs only Node.js 18.17+, MIT.

It also hands the work out. Write to-dos on a line, from the page, the command line or the Claude app on your phone, and **dispatch** gives each one to the agent working on that line: a running Claude Code session gets a message, an idle one in tmux has them typed in, a stopped session resumed, or a new one started in a terminal tab, on this machine or over ssh on another. Agents read their to-dos with `trace_tasks`, tick them with `trace_task_done`, and are told to ask you first before anything outward or hard to undo (they are asked, not stopped). So it is a map plus light scheduling, not a scheduler: it starts and wakes agents, it does not run or supervise them. Dispatch works best with tmux installed ([before you dispatch](#before-you-dispatch-install-tmux)). [Dispatch](#dispatch) · [which agents](#which-agents-work-with-it) · [several machines](#several-machines-one-canvas).

**Install: paste this into Claude Code** (or Codex):

> Install Trace Canvas: clone https://github.com/CallSymmetryEcho/trace-canvas.git into ~/trace-canvas, then run `node ~/trace-canvas/bin/trace-canvas.mjs setup --user` (add `--agents codex` if Codex is installed).

**Or by hand:**

```bash
git clone https://github.com/CallSymmetryEcho/trace-canvas.git ~/trace-canvas
node ~/trace-canvas/bin/trace-canvas.mjs setup --user   # hooks, MCP tools and the /trace-canvas skill
```

**To dispatch agents, also install tmux** (`brew install tmux` or `sudo apt install tmux`): agents then keep running when a window closes, new to-dos reach idle sessions by themselves, and you can look in on any of them. [Why, and how to use it](#before-you-dispatch-install-tmux).

**Then start a new Claude Code session and type:**

```
/trace-canvas put all my sessions on the canvas
```

It puts this project's past sessions on the map and opens it at <http://localhost:4777/>. From then on every new session lands on it by itself.

### Before you dispatch: install tmux

[Dispatch](#dispatch) starts and wakes agents for you. With **tmux** on the machine, it does this in a way that does not need you at the keyboard:

- **The agent keeps running** when its window closes, the laptop sleeps or the ssh connection drops: it runs in a tmux session named `tc-<id>`, on this machine or the other one.
- **New to-dos reach an idle session by themselves**: a running session that waits for its next instruction inside tmux has them typed in, and starts on them at once.
- **You can look in from anywhere.** An agent sometimes stops at its own safety question: whether to trust a new folder, or whether to allow a command. Dispatch never answers those. `tmux attach` shows you that session from any terminal, here or over ssh, so you read the question and decide yourself, instead of keeping the one window it was started in open. An agent that coordinates the others answers one only when you have told it to.

Install it once on every machine that runs agents:

```bash
brew install tmux            # macOS (Homebrew)
sudo apt install tmux        # Ubuntu, Debian
```

On Windows, run the agents in WSL (Ubuntu) and install it there. Check with `tmux -V` (it prints the version); `trace-canvas doctor` checks the rest of the setup.

**Where it is used.** An agent sent to another machine always starts in tmux there. On this machine a new agent opens in a terminal tab; choose **More → New agents → Run in the background (tmux)** to start it in tmux instead (it is also the way when no terminal can open, as on a server).

**Watching and answering.** Each started agent prints how to watch it:

```bash
tmux ls                       # the agents running in tmux: tc-<id> each
tmux attach -t tc-1a2b3c4d    # watch one; answer its question if it asks one
                              # leave with Ctrl-b, then d: the agent keeps running
ssh mac -t tmux attach -t tc-1a2b3c4d   # one on another machine
```

**Without tmux.** Dispatch still works: a new agent opens in a terminal tab (on another machine, in an ssh window that stops when you close it), and a running session that is not in tmux gets its to-dos as a note when its turn ends (on this machine), or the row gives you the message to paste into it (on another). Where nothing can open (no terminal, no tmux), the row says it was not started and gives the command to run yourself. When a session's tmux session is already there but it cannot be told whether it waits at a prompt, the to-dos are not typed in (Enter would answer the prompt): the row says so, and the note waits for its turn to end.

**Updating:** `trace-canvas update` pulls the newest version into the clone (a fast-forward; it stops if your own changes are in the way) and restarts the page server. The page checks for a newer version at start and twice a day and offers it under **More** (the button gets a dot); `trace-canvas update --check` only says whether there is one.

![Past sessions arrive on the canvas one after another, each as its own line (made-up data)](docs/gif-replay.en.gif)

## What you see

A transit map of your work. When you work with AI agents, ideas and tasks run in parallel and scatter across sessions. Trace Canvas keeps a trace of them and shows how they relate:

- A **thread** is one piece of work in progress, like a git branch. It is drawn as a line.
- A **record** is a station on that line, like a commit: an idea ○, a task □, agent output ◆, a decision ◉ or a note •.
- **Fork** a new thread from any record and **merge** it back when it is done. Forks and merges are drawn as interchanges. A fork that turned into work of its own can be **made its own line** (in its panel, or `trace-canvas detach`).
- The **inbox** holds loose ideas until you file them.

**One entry point for your agents.** Agents can read the same map: through the MCP tools `trace_list_threads` and `trace_read_thread`, a new Claude Code session catches up on all your projects in seconds instead of rereading old chats. Hooks and the `/trace-canvas` skill keep the map up to date while you work.

![Records from agents arrive on the canvas, a new session appears as its own line, and two lines are merged back (made-up data)](docs/demo.en.gif)

Videos: [2-minute tutorial](https://github.com/CallSymmetryEcho/trace-canvas/releases/tag/v0.1.0) in English and Chinese.

Promo site: [trace-canvas.bin-lian.com](https://trace-canvas.bin-lian.com) ([`site/`](site/README.md)), one page with a tour along a growing branch graph, the feature clips and the videos (preview with `python3 -m http.server -d site`).

![Branches view: live tips, an approval, your decision and the agent's result](docs/gif-branches.en.gif)

*Branches: running sessions sit as live tips on top of their lines. The orange one waits for you; once approved it turns green, your decision appears dark and the agent's result in the line's colour. Made-up data.*

In the Branches view, **Show** next to the lines' legend keeps only the kinds you pick (say decisions and notes): other records drop out, the lines stay whole and the matching stations get a halo; the canvas and the timeline dim the rest instead. The legend keeps the lines on one row (**All N** opens them). Click a line, or its chip, to bring it forward and open its panel; click it again to let go. Columns are reused the way `git log --graph` does it, so a line that has ended gives its column to a later one, and a fork sits next to the line it came from.

**A long project at a glance.** Pinch the Branches view (two fingers, or the trackpad), or use the switch floating at its bottom right, to step between three levels: **All** shows every record; **Milestones** keeps decisions, starred records, forks and merges as full rows, with finished to-dos under them as short rows; **Starred** keeps only what you starred (the ★ in a record's panel). Nothing is removed: the other records shrink to small beads on their lines, spaced like a transit map rather than to scale, with a faint **+N** beside each stretch, so every line, fork and merge keeps its place. The row under your fingers stays where it is while the rest scales around it.

**Search** (the box in the header) finds lines as well as records and lists what it found: lines first, then the newest records; pick one to go to it. Type `#` to search one field only: `#line`, `#title`, `#body`, `#type` or `#links`.

Four views of the same data:

| View | What it shows |
| --- | --- |
| Canvas | One card per thread with a mini line map. Drag, zoom, draw labeled links, and select several threads to merge them. |
| Branches | A git graph: every record in time order, one lane per thread, forks and merges as curves. |
| Timeline | A time axis (day / week / month). One row per thread; the band shows when it was active. |
| Agents | The running sessions as a tree: who started whom, and each session's subagents (see [Agent view](#agent-view-who-started-whom)). |

![Timeline view: switching between day, week and month](docs/gif-timeline.en.gif)

*Timeline: day, week and month. Each band shows when a line was active; dashed curves are forks and merges. Made-up data.*

The page is in English by default. Switch with the **中文 / EN** button in the header. **More → Theme** switches between matching the system, light, dark and Mist, a soft blue-grey palette that also tones down the lines' colours.

**What is it good for?** Three scenarios with made-up data (four agents building an app in parallel, three weeks of a PhD student's life, one analysis spread over three agents and two computers), the advantages for vibe coding and AI collaboration, and the open problems: [docs/why.md](docs/why.md).

## Just the page

To look around before setting anything up: `node bin/trace-canvas.mjs` in the clone starts the page at <http://localhost:4777/> (no `npm install`). Click **Load example data** on the empty page for a first look, then **Clear** it from the header. Data is stored in `~/.trace-canvas/data.json`.

The `trace-canvas` command: `setup --user` links it into `~/.local/bin` or `~/bin` when one of them is on your PATH. Otherwise it prints an alias line with your clone's path, like this one for a clone in `~/trace-canvas`:

```bash
echo "alias trace-canvas='node \"$HOME/trace-canvas/bin/trace-canvas.mjs\"'" >> ~/.zshrc
```

## Three ways Claude Code fills the canvas

| | When it happens | What you do |
| --- | --- | --- |
| **Hooks** | Automatically, at key moments of every session | Nothing |
| **`/trace-canvas` skill** | When you ask | Type `/trace-canvas`, or say "put this session on the canvas" |
| **MCP tools** | Whenever Claude decides it fits, or the skill calls them | Nothing; Claude uses them |

One command, run from this folder, sets up all three.

For every project on this computer, run once:

```bash
node bin/trace-canvas.mjs setup --user
```

This adds the hooks to `~/.claude/settings.json`, registers the MCP server with `claude mcp add --scope user`, links the skill into `~/.claude/skills/`, and lets the capture, log and read tools run without asking. Merging and importing always ask first. Use `--project <dir>` instead of `--user` for one project only; Claude Code then asks once, in that project, to approve the `trace-canvas` MCP server.

### Hooks: automatic traces

| When | What gets logged |
| --- | --- |
| The first instruction of a session | a **task** with the full prompt |
| A turn that changed files | **agent output**: the first sentence of Claude's reply, the files changed and the to-dos completed |
| `git commit` | **agent output**: `Commit 1a2b3c4: message` |
| `git push` | a **note**: `Pushed main` |
| `gh pr create` | a **decision** with the pull request link |
| `git merge <branch>` | a **merge** on the current thread; the branch thread is marked merged |
| The session ends, having changed a file or made a commit | a **note** summarizing duration, prompts, files and commits, with `claude --resume <id>` |

Records go to one thread per repository and branch. Working on `main` in a repository `my-thesis` logs to `my-thesis`. Switching to a branch `lit-review` forks a new thread `my-thesis · lit-review` from where you were, so parallel sessions on different branches land on different lines. Turns that only answer a question are not logged. Files written from the shell (`>`, `tee`, `sed -i`, …) count as changes. Claude Code's Code Mode (experimental) is recorded the same way: each tool call its script makes reaches the hooks, MCP calls included.

**History from before.** A repository's new line starts where the repository started, not at the first session the hooks saw. In the background it takes in the default branch's commits (first parent, so the line stays one line; the newest 500, with the older ones as one record where the line begins) and, as one record each, the Claude Code and Codex sessions that ran in the repository on this machine; they also join the line's sessions, so they can be resumed. A branch line takes the commits only that branch has. A commit already on the canvas is not taken in twice: by its sha, or by its subject and author time once a rebase has given it a new sha. Records get the same ids on every machine, so syncing does not double them. Afterwards the line catches up on its own (at most every 10 minutes, when a session there gets an instruction). For lines from before this, `trace-canvas history` lists what each line would take in, `trace-canvas history --all` takes it in, and `trace-canvas history <line> --off` leaves a line out.

### `/trace-canvas`: put this session on the canvas

| You type | What happens |
| --- | --- |
| `/trace-canvas` | Claude writes 2–6 highlights of this session (decisions, outcomes, next steps), a short summary and a name, and adds them together with the key moments read from the session transcript. |
| `/trace-canvas sessions` | Lists this project's past sessions and which are already on the canvas, and offers to add any of them. |
| `/trace-canvas merge <threads…>` | Merges sessions or threads. Claude confirms the sources, the target and the mode with you first. |
| `/trace-canvas open` | Starts the page and opens it. |
| `/trace-canvas log <text>` | Adds one record. |

Plain language works too: "put this session on the canvas", "把这次会话放进画布", "merge the two survey sessions".

Capturing is safe to repeat: records already on the canvas are skipped. If the hooks already logged the session, the capture completes that thread; ask for "its own line" (`separate`) to pull the session out into a thread of its own.

### MCP tools

| Tool | What it does |
| --- | --- |
| `trace_capture_session` | Puts the current session (or a past one by `session_id`) on the canvas, with the highlights, summary and name Claude passes |
| `trace_list_sessions` | Lists Claude Code sessions of a project from their transcripts |
| `trace_list_threads` | Lists threads with status, record count, last update; `query` searches |
| `trace_read_thread` | Returns the records on one thread |
| `trace_merge` | Merges any number of threads, in `merge` or `combine` mode (below) |
| `trace_fork` | Branches a new thread off a record or a thread's newest record; `bind: true` puts the calling session on it; `start: "claude"` (or codex, agy) opens a new agent session on it in a terminal tab here |
| `trace_detach` | Makes a forked thread a line of its own; `take` moves the record that started it over as its first |
| `trace_log` | Adds one record (with `quest`, a step of that Quest) |
| `trace_quest` | Opens a Quest, or closes one with its conclusion |
| `trace_import_data` | Merges another data set: an export, `data.json` from another computer, or JSON lines |
| `trace_live` | Lists the sessions running now, with status, activity and thread |
| `trace_bind` | Puts a running session (the current one by default) on a thread |
| `trace_tasks` | Returns the goal and the to-dos of the line the session works on (`thread` for another, `all: true` for every line, `ids` for the to-dos named, with their full text), with how many are done |
| `trace_task_done` | Ticks a to-do (or reopens it) and records who ticked it |
| `trace_where` | Looks things up in the location map (`~/agent-map`): repositories, data folders, NAS paths, and which machine has them where |
| `trace_open` | Starts the page if needed and returns its address |

## Live sessions

The local page shows which Claude Code sessions are running right now. A bar under the header lists them, the ones waiting for you first:

| Status | When |
| --- | --- |
| **Working** (green) | Claude is acting; the bar shows the current step, for example `Edit hook.mjs` or `$ npm test` |
| **Needs you** (orange) | A permission prompt, a question for you (`AskUserQuestion`), a plan to approve, or a question from an MCP server |
| **Idle** (grey) | The turn is done; the bar shows the first sentence of Claude's reply |

In every view, stations you wrote (your instructions and decisions) are drawn dark with a person mark, and agents' stations in the line's colour with a star mark, so you can see who moved each line forward. In the Branches view, a session working on a line right now sits at the top of that line's lane as a pulsing tip (green working, orange needs you), joined to the line's newest record; click it for the session panel. Each card shows how many sessions are running on its thread. Click a session to see its repository, branch, folder and latest instruction, copy `claude --resume <id>`, or put it on another thread. A session the Claude desktop app runs also has **Open the chat** (↗ in the Agent view), which takes you straight to it in the app; a Codex session opens in the Codex app, and one running in Terminal or iTerm2 on a Mac, or in GNOME Terminal or Konsole on Linux, has **Go to its terminal**, which brings its tab to the front (on a Linux X11 desktop `wmctrl` raises the window). A session lands on its repository/branch line by itself; to bind it by hand, pick a thread in the page, run `trace-canvas bind "<thread>"`, or ask Claude (`trace_bind`). From then on its records go to that thread too.

A session stays on its line. The desktop app ends sessions and resumes them under the same id; the line each session is on is kept in the canvas data (not in the session's own state), so a resumed session goes on where it was and does not log its first instruction again. Each thread panel lists **Sessions on this line**, running ones first, each with a button that copies the command that resumes it from its folder (`cd … && claude --resume <id>`, `codex resume <id>`). The same list comes from `trace-canvas resume "<thread>"` and from `trace_read_thread`, so you or another agent can pick a line's session up again instead of starting a new one. When you combine lines, the line you keep takes over the folded lines' repository key and ids, so sessions in that folder, bound or not, land on it instead of on a re-created folder line.

![A resumed session logs on its line again; the line panel lists its sessions, each with a resume command (made-up data)](docs/gif-sessions.en.gif)

Live status needs the SessionStart, PreToolUse, Notification and SubagentStart/Stop hooks, which `setup` adds (run it again after updating). It lives in small files in `~/.trace-canvas/live/` (one per session and one per subagent), apart from your records. A session drops off when it ends, or after 12 hours without activity. Only the local page shows live sessions.

### Agent view: who started whom

The **Agents** tab draws the running agents as a tree, left to right. Each session starts the sessions to its right; the small dashed cards are its subagents (Explore, general-purpose, forks, …), green while they run. A session that started others but is no longer running stays in the chain as a dashed "not running" card, and the tree that holds a session needing you comes first. Click a session for the same panel as in the live bar, now with who started it, the sessions it started and its subagents with their last message.

![Agent view](docs/scenarios/live-agents.en.png)

![Agent view in motion](docs/gif-agents.en.gif)

*A session waiting for approval turns green once approved, a subagent finishes and fades, and the panel shows who started the session. Made-up data.*

Subagents come from the SubagentStart/Stop hooks and the `.meta.json` file Claude Code keeps next to each subagent transcript. Which session started which comes from the Claude desktop app's own session records (`~/Library/Application Support/Claude/claude-code-sessions/` on macOS, `~/.config/Claude/claude-code-sessions/` on Linux, `%APPDATA%\Claude\claude-code-sessions\` on Windows), read-only and best-effort: that format belongs to the app and may change, and without the desktop app every session simply starts its own tree. `TRACE_CANVAS_DESKTOP_DIR` points it somewhere else. The made-up sessions in the screenshot come from `node docs/scenarios/agents.mjs <data dir> <desktop dir>`.

## Goals and to-dos: working with agents asynchronously

**Goals** in the header opens one list of what you want to achieve and how far along it is, without adding anything to the main page:

| | What it is | Where it lives |
| --- | --- | --- |
| **Goal** | The outcome a line is working towards | The line's "Goal and context" field |
| **To-do** □ | A concrete next step that you or an agent can take, ticked when done | A task record on the line |
| **Progress** | What actually happened | Agent output, commits, decisions |
| **Inbox** | Loose ideas you have not thought through yet | The inbox |

The list groups to-dos by line, shows each line's goal, a progress bar (done/total) and whether a session is working on it right now. Tick a to-do, add one or click a line's goal to edit it right there; on a phone, tap a to-do to edit it. The first instruction of each session, which the hooks log as a task, is a record of what was asked, so it stays out of the list; next steps Claude writes when capturing a session do show up.

Agents use the same list. At the start of work they read the goal and the open to-dos with `trace_tasks`; when they finish one they call `trace_task_done`, and the list shows who ticked it. So you can write down what you want, let agents work while you are away, and come back to see where things stand. New ideas get on the list as you say them: with every message, the hook tells the agent which line it works on and what is already open, and the agent adds each new goal or next step with `trace_log` (`kind: "task"`); the same open to-do twice stays one. From the command line: `trace-canvas tasks` and `trace-canvas done "<to-do>"` (`--agent Codex` for a script or another agent).

![Goals and to-dos: agents tick to-dos off on the shared list](docs/gif-goals.en.gif)

*Agents tick to-dos off on the shared list, one by Claude Code and one by Codex, and the line's progress bar moves forward. Made-up data.*

**Talk is not a to-do.** In Codex and Antigravity a later prompt becomes a to-do (ticked, for you to look over) only when the turn did something (changed a file, ran a writing command, committed) or its reply is a report of more than 1000 characters; a turn that only talked leaves nothing on the line, and neither does a machine-sent prompt such as `<heartbeat>`. On a research line you can keep the talk: type `/qa` in the page's box (or `trace-canvas qa <line> on`) and every talking turn with an answer of 300 characters or more is appended, as said, to one file, `notes/qa-<line>.md` in the line's project (the canvas's own folder when the line has none). The line shows a single record that links the file; `/qa` again turns it off.

**Lines that have gone quiet.** A line nobody has touched for three times its usual gap (at least three days), with no session on it, gets a small dot on **Goals** and a chip under **Gone quiet** at the top of the list; nothing pops up. Click the chip for one sentence and three answers: a line with no open to-dos is asked whether it is finished (**Done**, **Parked**, **Still on it**), one with open to-dos whether to park it. **Still on it** counts as activity, so it asks again only after another quiet spell.

## Quest: one long piece of work as one card

Some answers take many steps: an Autopilot round, a long investigation, a study, a bug hunt across sessions. Logged one by one, they bury the line. A **Quest** keeps them together: on the line it is one card with its question and, once closed, its conclusion; open it and its steps are listed in order, each opening like any record. To-dos stay on the line.

- **Start one yourself:** at the start of the capture box type `/` (from a Chinese keyboard `、` works too) and pick **Quest**, or type `/quest <your question>`. Enter opens the Quest form with the question filled in; add files the question rests on (they are copied and frozen with it) and, if you like, a workbench (Codex or Claude Code) to run it. A path such as `/home/…` or anything that is not a command stays plain text: nothing becomes a Quest unless you pick it.
- **Agents start them too:** `trace_quest` opens one (question, line, optional files), `trace_log` with `quest: <its id>` adds a step, and `trace_quest` with the id and a `conclusion` closes it. The skill tells agents to open one only for work that takes many steps, not for a one- or two-step job.
- **Autopilot** opens one per round, so a round of a dozen decisions is one station on the line.

## Autopilot (beta): a line's to-dos, done by your rules

**Autopilot (beta)** in a line's panel (or `trace-canvas autopilot <line>`, or `/trace-canvas autopilot <line>`) keeps a line's to-dos moving until you turn it off: the line's agent works through every open to-do by your **decision profile** and logs each decision as "what it did · the rule it rests on", so you can follow it on the line. Each round is one **Quest** on the line: its plan, decisions and hand-overs sit inside that card, and the summary closes it. It commits, pushes its own commits and restarts its own services, but never publishes anything outside, sends email or messages to people, force-pushes or rewrites pushed history, changes permissions or credentials, opens ports to the internet or deletes for good: it gets those ready and asks you. It stops to ask when something touches security, no rule covers it, or the rule is still swinging.

The decision profile is a decision or note on any line titled with its name and a version, such as "decision profile v1" or "决策画像 v1" (the highest version counts; later records with the same version add to it): your hard rules, the stable rules your past decisions show, what still swings, and one-offs that are not rules. Without one, Autopilot follows four basic rules. While it is on the line shows **Autopilot** and the button reads **Stop Autopilot**. When the agent reaches something it cannot decide it logs an "Autopilot summary" record and stops to ask; answer it in its session and it goes on to the next thing it cannot decide. The switch stays on until you turn it off.

![How Autopilot decides](docs/autopilot.svg)

## Several agents on one machine: Claude Code, Codex, Antigravity, Grok

### Which agents work with it

| Agent | How it connects | Checked against | Known gaps |
| --- | --- | --- | --- |
| **Claude Code** | hooks, MCP server, `/trace-canvas` skill (`setup --user`) | daily use, CLI and desktop app; dispatch all three ways (message, tmux, resume) and new sessions | none known |
| **Codex** | hooks, MCP server, `$trace-canvas` skill (`--agents codex`) | real Codex 0.164 sessions (`test/fixtures/codex/`): prompts, commands, edits, commits, ticking a to-do over MCP | no notification event, so a permission request stands in for "needs you"; dispatch not part of that check |
| **Antigravity** (`agy`) | hooks, MCP server (`--agents agy`) | real agy 1.5 sessions: prompts, commands, file writes, MCP calls, subagents | dispatch not part of that check |
| **Grok Build** (`grok`) | nothing of its own: it runs Claude Code's hooks and MCP config | real Grok Build 1.0.92 and 1.0.106 sessions, dispatch all three ways | does not take the context hooks print; reads its line with `trace_tasks` |
| **Any other MCP client** | `node bin/trace-canvas.mjs mcp`, an MCP server on stdio (17 tools) | answers `initialize` and `tools/list`; no other client tested end to end | no hooks: nothing is logged unless the agent calls the tools; no dispatch |
| **Agents without MCP** | `trace-canvas log …` from a shell, or JSON lines pasted into the page ([below](#logging-from-other-agents-and-scripts)) | the command line and the JSON import | no live status, no dispatch |

The skill is one Markdown file (`skill/SKILL.md`); a client that reads skills or system prompts from a file can use it as is. Details for each agent follow.

Claude Code, Codex and Antigravity (`agy`) can share the canvas and split the work through to-dos:

```bash
node bin/trace-canvas.mjs setup --user --agents codex,agy
```

This adds the hooks to `~/.codex/hooks.json` (after any hooks already there, with a backup) and to Antigravity's `~/.gemini/config/hooks.json` (one hook named `trace-canvas`; agy's own agent may not edit that file, so setup writes it), and registers the MCP server with each CLI (for agy in `~/.gemini/config/mcp_config.json`, with the same safe tools allowed as in Claude Code). Codex runs hooks inside its `workspace-write` sandbox, which blocks writes outside the project, so setup also adds `~/.trace-canvas` to `writable_roots` under `[sandbox_workspace_write]` in `~/.codex/config.toml` (with a backup). Start Codex once afterwards and trust the new hooks when it asks; for Antigravity, start a new agy session so it loads the hooks (one already running does not). CLIs that are not installed are skipped.

For Codex, setup also links the skill into `~/.agents/skills/trace-canvas`. Invoke it with `$trace-canvas`, for example `$trace-canvas tasks`. To add just the skill to an existing installation, run `node bin/trace-canvas.mjs install-skill --user --agents codex`. With `--project <dir>`, that command installs it into `<dir>/.agents/skills/trace-canvas`. The skill stays linked to this clone, so pulling updates refreshes it too.

- **Who does what:** each to-do in **Goals** has a "who does it" choice (Claude Code, Codex, Antigravity or anyone). Agents read their own with `trace_tasks` (`mine: true`) and tick them with `trace_task_done`, and the list shows who ticked each one.
- **Hand it over:** **Hand to it** next to an assigned to-do copies a command, and so does `trace-canvas hand "<to-do>" --to codex`. The command starts that agent in the line's folder with `TRACE_CANVAS_THREAD` set, so the new session lands on the line. On macOS and on a Linux desktop, **Open in Terminal** next to it runs the command in a new terminal tab or window: on macOS a new iTerm2 tab when iTerm2 is installed, else a new Terminal window (`trace-canvas terminal iterm|terminal` picks one); on Linux `$TERMINAL`, else Konsole, GNOME Terminal, kitty and the like, with a new tab in Konsole, GNOME Terminal and Xfce Terminal, on the desktop's display even when the server was started over ssh. The first time, macOS asks whether the page may control the terminal: allow it (System Settings → Privacy & Security → Automation). An agent can also take its next to-do by itself: `/trace-canvas pick` (`$trace-canvas pick` in Codex). The agent is told about that one to-do (its id and the start of its title; it reads the rest with `trace_tasks`), not the line's whole list; handing over a line (`trace-canvas hand <line> --to codex`) gives it all of its to-dos there.
- <a id="dispatch"></a>**Dispatch:** tell one agent to dispatch (`/trace-canvas dispatch`, also from the Claude app on your phone) and each line's new to-dos go to the agent working on that line: the session that last did work there (a session merely ending there, logging to-dos for it from another line, or bound to another line since does not count, and one that only logged a result there from another line counts only when the line's own sessions have not worked there). Worked on from several machines, a running session comes first (this machine's before another's), then this machine's latest, then the latest anywhere. A to-do for a particular machine (`trace-canvas dispatch --on bsuperstation`, or `on` when it is logged) goes to that machine's latest session on the line, or a new one started there over ssh. A running Claude Code session gets a message from that agent, a stopped session is resumed with its to-dos, and a line nobody works on gets a new session (Claude Code with Remote Control, so it shows in the Claude app); on macOS and on a Linux desktop each opens in a new terminal tab or window, as above. New means nobody has it and that agent does not know it yet: you logged it (on the page, the phone or the command line) or another session did. Once handed out, a to-do has its agent and is not handed out again (`--all` also takes the ones the line's agent logged itself). Name a to-do instead of a line to hand out just that one, whoever logged it. A to-do assigned to an agent (Claude Code, Codex or Antigravity) goes only to that agent's sessions on the line, or a new one of it, and keeps its assignee; automated sessions such as a Codex `<heartbeat>` never count as the line's agent. From the command line: `trace-canvas dispatch [line|to-do…]`, with `--print` to only print the commands (nothing is assigned or saved). What the agent is told: the new to-dos by id, each with the first 40 characters of its title (at most 20 are listed; it reads them in full with `trace_tasks`), to do first; then it goes on with the line's other written to-dos that are ready and are its own or unassigned. One that waits for you, is to be discussed first, is shelved or is another agent's is left as it is, and anything outward or hard to undo (publishing, email, a force-push, deleting) is asked about first, in a Question record. A session that is running is never opened in a second window: idle in tmux it is typed into, otherwise a note waits for the end of its turn.
- **Back to the conversation:** a record an agent logs keeps the session it was logged in. Its panel shows it under **Logged in** (open the chat or copy the resume command), and `trace_read_thread` gives it as `from`.
- **A head start:** when any of the three starts a session, the hook tells it which line it works on, the line's goal, the to-dos assigned to it, who else is working there, and (with the location map) where things are on this machine.
- Records, live tips and the Agent view show which agent did what. Each session gets its own resume command: `claude --resume`, `codex resume` or `agy --conversation`.

Codex has no notification event, so a permission request stands in for "needs you". Checked against real Codex 0.164 sessions (`test/fixtures/codex/`): prompts, shell commands, `apply_patch` edits, commits, permission requests, the context at session start and ticking a to-do over MCP. Antigravity support was checked against real agy 1.5 sessions: prompts, commands, file writes, MCP calls, and its subagents shown under their session.

- <a id="roles"></a>**Roles: several agents on one line.** When several agents work on one line at the same time (a writer and a blind reviewer), each gets a role: a short name and what it does (`Review: reads, never edits`). Each is drawn by its own mark, a shape and a colour, in the Branches view and on the line's card, so you see how many are moving. Only then: an agent alone on a line or a branch has no role. It is the line's main agent, and the branch already says what it is for. Give a role when starting the agent (`hand … --role "name：what it does"`); a running agent gives itself one with `trace_bind` (`role`); or set it in the line's session list on the page. A to-do for a role (`trace_log` `role`, `dispatch --role <name>`, or the "→ who" picker beside a to-do) goes only to that role's session, or to a new agent given the role. Every other to-do goes to the main agent, never to a session with a role. The main agent is the session the line was handed to, then one there by its folder, then one merged in. An agent with a role is told to do only its role's to-dos.

**Grok Build** (xAI's terminal agent, `grok`) needs no setup of its own: it runs Claude Code's hooks and MCP config by default, so with Claude Code set up a Grok session shows on the canvas as Grok Build, resumes with `grok -r <id>`, and can be given to-dos (`--to grok`). Checked against real Grok Build sessions (1.0.92, 1.0.106): a prompt, a file edit, a turn's end, a session's end, and dispatch all three ways (a new session, to-dos typed into an idle one in tmux, an ended one resumed), each to-do ticked by Grok. In a folder Grok has not seen it first asks whether you trust it, and a dispatched session waits there until you answer, once per folder. It does not take the context the hooks print at a session's start and with each prompt (its line, the to-dos already there); it reads them itself with `trace_tasks`.

## Several machines, one canvas

Your laptop, a workstation and a lab PC can share one canvas through a private git repository all of them can reach. Give each machine a name and the repository's clone:

```bash
node bin/trace-canvas.mjs setup --user --machine laptop --map ~/agent-map
node bin/trace-canvas.mjs sync
```

Each machine writes only its own `canvas/<machine>.jsonl` there: every line, record, link and session with the time it last changed. Syncing pulls, takes the newest version of each document from the other machines' files, writes this machine's file and pushes it. Run it with `trace-canvas sync` or **More → Sync with other machines**; once a machine has synced by hand it also runs in the background after a session ends and every 2 minutes while the page server runs, so what one machine logs shows on the other within a couple of minutes (an open page refreshes by itself). Without a connection the sync says so and pushes next time.

- **What travels:** a session's first instruction goes as its title only, and public IP addresses and secret-looking text are blanked. Your own data keeps everything.
- **One repository, several lines:** `trace-canvas folder <line> <folder>` gives a folder of a repository to a line (say `proposal/` to the proposal, `cv/` to the job search): sessions working in it go there, the deepest claim winning, and the rest stay on the repository's line. The claim is kept as the repository's name and a path inside it, so it holds on every machine. A session bound to a line by hand stays there.
- **One repository, one line:** a repository's line is named after its remote, so the same repository is one line on every machine, whatever its folder is called. Lines that belong to a repository get the same id everywhere; an old id stays as an alias, so bindings and tools that use it still work.
- **Whose is what:** a group on the canvas names the other machines that wrote on its lines (**from bsuperstation**; this machine is never named, and single cards stay plain); in **Branches** each station from another machine has its name next to the agent; a line's panel marks each machine's latest session (**bsuperstation · latest**) when the line was worked on from more than one, a record from another machine says so in its panel, sessions show their machine, and their resume command runs over `ssh -t <machine>` in the login shell there (plain ssh has no `claude` or `codex` on its PATH), so name machines after their ssh aliases. To reach a Mac this way, turn on **System Settings → General → Sharing → Remote Login → ⓘ → Allow full disk access for remote users**: without it, macOS keeps ssh sessions out of Desktop and Documents, where projects usually live.
- **Pick up another machine's work from here:** a session that ran on another machine resumes there over ssh, in a tmux session, so it keeps going when the window closes or the network drops (**Resume on <machine>** in the line's panel). A report or image an agent wrote on another machine opens here too: **Pull it from <machine>** copies it over ssh (key login only) and marks where the copy came from.
- **Running elsewhere, live:** turn it on under **More → Other machines' sessions** (it is off by default and offered once the canvas knows another machine). While a page is open, the server then reads each other machine's running sessions every 15 seconds with `ssh <machine> trace-canvas live --json` (keys, no password: it uses `BatchMode`), so the live bar shows them with their machine's name; their panel offers the ssh resume command. **Dispatch** also reaches a line whose agent is on another machine: a stopped session is resumed there over ssh; one running there is left to you, since a message cannot reach it. Each machine needs the `trace-canvas` command, which `setup --user` makes.
- **A new machine:** if the repository also holds a location map (`tools/where.py`, which knows where code, data and NAS folders live on each machine), a session there is told where things are, `trace_where` and `trace-canvas where <words>` look things up, and a `bootstrap.sh` next to it can set a machine up in one go. `setup` refuses a name another computer already writes under.

### Where sync can go wrong, and what protects you

Sync is per document, the newest wins; it does not merge two edits.

- **The same record edited on two machines between syncs:** the later edit wins and the other is lost. Different records on the same line never clash. Syncs are at most two minutes apart while the page server runs, so this takes two edits within that window, or a machine that was offline meanwhile.
- **Deletions travel:** a record deleted on one machine is deleted on the others too (as a tombstone in that machine's file).
- **A stale copy of the data** looks like a mass deletion. On 2026-11-04 one deleted 124 records, twice, before these guards existed:
  - a sync that would delete more than 50 records at once writes nothing and says so; `trace-canvas sync --allow-deletes` lets it through when that is meant;
  - each machine's file names the data folder that writes it, and a second folder under the same machine name (a test or demo copy) is refused; `--adopt` hands the name over when the new folder really replaces the old one;
  - a data folder that never synced before deletes nothing on its first sync.
- **Offline:** nothing travels; the sync says so, and **More** gets a dot when the last sync failed or another machine has not updated in a day.
- **Live status** (who is running right now) is not synced; turn on **Other machines' sessions** to read it over ssh instead.

**Backups and repair.** Before the first sync rewrites line ids, the data file is copied to `~/.trace-canvas/data.json.before-first-sync`. After that, the map repository's git history keeps every version of each machine's file. There is no restore command for the canvas itself yet: going back means taking an older file from that history by hand. `trace-canvas backup-fix` is about your project files, not the canvas: it lists files your records name that are missing on this machine, notes where a project moved or is backed up, and with `--restore` copies them back after you say yes. `trace-canvas doctor` checks that sync works and which projects have no backup on record.

![On the laptop a to-do goes to Codex; after a sync it comes back ticked by Codex, with its result marked On workstation (made-up data)](docs/gif-machines.en.gif)

## See what changed

A commit station opens with a **Changes** list: every file the commit touched, the biggest change first, with the lines added and removed; lock files, build output and binary files are folded at the end. Click a file for its diff. **Compare with** picks another commit station on the line or in the same repository and shows what differs between the two. An agent's turn that changed files points to the session's next commit.

Nothing is copied into the canvas: a record keeps the commit's sha and its repository, and the page asks git when you open it, so the data file stays small and the diff always matches the repository. If the repository is not on this computer or the commit is gone (rewritten history), the panel says so. Agents get the same sha and repository from `trace_read_thread` and can run git themselves.

![A commit station lists the files it changed; a click opens a diff; Compare with shows what changed since an earlier station (made-up data)](docs/gif-changes.en.gif)

## Groups and arranging

Put lines that belong together in a group: select them (**Select**) and press **Group** with a name, or type the group in a line's panel. On the canvas a group is a frame around its cards; drag its label to move the whole group, or click it to rename it, arrange just that group, or ungroup it (the lines stay). Lines forked from a grouped line join its group, also the branch lines the hooks make. **Arrange**, next to **Fit**, lays the canvas out: the inbox top left, one block per group, each line followed by the lines forked from it, lines without a group last. It can be undone for ten seconds from the message it shows. **Focus mode** narrows every view to one group: the canvas, the branches, the timeline and the goals show only its lines, the live bar only the sessions on them, and the menus that pick a line list only them. Pick the group under **More → Focus on a group…** or with **Focus on this group** in its panel; a bar under the header names it, and it stays on, also after a reload, until you press **Leave focus**. **Folding** is the other way round: fold the groups you rarely use (**Fold this group** in its panel, or under **More → Focus on a group…**) and they stay out of every view, the canvas keeping a small chip for each that unfolds it on a click, until you unfold them; focus still reaches a folded group. **Arrange** leaves folded groups out of the layout and stacks their chips after the last group. From the command line: `trace-canvas group <thread>… --name <group>` (`--clear` takes lines out); `trace_list_threads` and `trace_read_thread` tell agents each line's group.

![Scattered lines go into groups, each with a frame; Arrange lays them out by group, and a group moves by its label (made-up data)](docs/gif-groups.en.gif)

## Merging sessions and threads

Several sessions about the same piece of work can become one line, in two ways:

- **Merge** (the one to use) keeps every source line, marks it merged and draws the merge into the target, like git. Nothing is lost and it can be undone. A merged line then folds into its target: the canvas shows the target's card with **N merged in**, its panel links each merged line, and the Branches view still draws its history (More → Show merged threads lays them all out again). The agents go with the line: its sessions and its open to-dos move to the target, what those agents log from then on lands there, and undoing the merge takes them back. Moving a line to another group takes its forks and merged lines along.
- **Combine** moves every record onto the target in time order and removes the source threads; their name, colour and goal are gone and it cannot be undone. Links to them now point to the target. The canvas no longer offers it; agents use it only when you ask for it by name, and the command line keeps `--combine`.

The target can be an existing thread or a new one. Three places to do it:

- **On the canvas**: Shift-click cards (or turn on **Select** in the toolbar, handy on touch screens). The bar lists the lines you picked; the first one is kept and the others go into it (click another to keep that one, or pick another line or a new one under **into**), and a line under the buttons says what goes where. Then **Merge**.
- **In Claude Code**: `/trace-canvas merge`, or ask in your own words.
- **On the command line**: `trace-canvas merge "Survey A" "Survey B" --into "Survey analysis" --combine`.

Data from another computer (for example a workstation) merges with `trace-canvas import other-data.json`. Threads with the same repository/branch or session key, or the same name, become one line, and records already present are skipped.

![Merging two lines on the canvas](docs/gif-merge.en.gif)

*On the canvas: a close look at one card (dark stations are yours, coloured ones the agents'), then Shift-click two lines, pick the target and **Merge**. Made-up data.*

## Tuning the hooks

Set these in `~/.trace-canvas/config.json` or as environment variables:

| Setting | Env variable | Values | Default |
| --- | --- | --- | --- |
| `lang` | `TRACE_CANVAS_LANG` | `en`, `zh`: language of records the hooks write | `en` (switching the page language also switches this) |
| `group` | `TRACE_CANVAS_GROUP` | `branch`, `repo`, `session`: what one thread stands for | `branch` |
| `prompts` | `TRACE_CANVAS_PROMPTS` | `first`, `long` (60+ characters), `all`, `none` | `first` |
| `turns` | `TRACE_CANVAS_TURNS` | `changes` (turns that changed something), `all`, `none` | `changes` |

`TRACE_CANVAS_DISABLE=1` turns the hooks off for one session. `TRACE_CANVAS_HOME` moves the data folder. `TRACE_CANVAS_DEBUG=1` writes every hook event to `~/.trace-canvas/debug.log`.

## Logging from other agents and scripts

Any agent, script or cron job can log one line:

```bash
node bin/trace-canvas.mjs log "Finished the literature table" \
  --thread "Proposal" --kind agent --agent Codex --link https://example.com/doc
```

Agents without shell access (ChatGPT, for example) can end their answer with JSON lines. Paste the whole output into the box at the bottom of the page and press Enter, or run `trace-canvas import file.jsonl`:

```json
{"thread": "Proposal", "kind": "agent", "title": "Outlined chapter 2", "body": "Next: figures", "agent": "ChatGPT"}
```

## Retro: what took the most back-and-forth

A simple change can still take a dozen rounds with an agent when one detail is missing, and the next time it starts from zero. **Retro** in a line's panel (or `trace-canvas retro <thread>`, or `/trace-canvas retro`) reads the line's Claude Code and Codex conversations on this machine and has your own `claude` (or `codex`) command line group them into pieces of work, matched to the line's to-dos where it can. Each piece gets its rounds (your messages), the time between them (a gap counts at most 30 minutes), the tokens its replies used, how often you corrected the agent and in how many sessions it came up, and they are ranked by rounds per unit of difficulty, so a simple thing that took many rounds comes first.

For each piece with many rounds it names what was missing, quotes the sentence that finally made it clear and suggests a rule. Nothing is written until you press **Write** on a rule and pick where it goes: **project rules** (the project's CLAUDE.md and AGENTS.md, under "Rules from retros"), **this line** (a decision on the line), or **long-term memory** ([Theatrum](https://github.com/CallSymmetryEcho/Theatrum) when it is installed, otherwise `~/.claude/CLAUDE.md`). The ranking stays on the line as a note. From the command line: `trace-canvas retro --apply <record> <n> [--layer project|line|memory]`.

Which conversations: the line's own sessions; a line that has none (its records were all logged from another line) uses the sessions that logged on it. A session that ran on another machine is read there over ssh, by that machine's own `trace-canvas prompts`, and analysed here with the rest. When nothing can be read, Retro says why: no session at all, or which machine it could not reach or whose trace-canvas is too old.

Which messages: by default those since the line's last retro, up to now, so each retro picks up where the last one stopped. **Retro** opens a small form with that range filled in; change **From** and **To** to look at part of it, or press **Everything**. On the command line: `trace-canvas retro <line> [--since <time> | --all] [--until <time>]`. The note says which range it read.

## What Trace Canvas costs in tokens

**About 1%, and it does not grow with your canvas.** The records are written by hooks that run outside the model, so tracing itself costs no tokens. What enters a session is short and capped: a few lines when it starts (its line, goal, your to-dos, where things are), one line with every message (its line and at most eight open to-dos), and the `trace_*` answers when an agent asks, which cover the session's own line unless it asks for more. That text stays in the context and is read again on later calls, so the cost follows the number of messages in a session, not the size of the canvas. `trace-canvas tokens` reads your recent Claude Code transcripts and shows each session's share.

## AI tidy-up

If the `claude` command is installed, **More → AI tidy-up** has Claude read every line with its recent records and open to-dos and suggest three kinds of change: lines that are really the same work (**Merge** one into the other), lines ready to wrap up (**Mark done**, or **Park** when work is left over; never a line a session is running on), and open to-dos that later records show are already done (**Tick off**). Each suggestion says why, quoting the record it rests on, and has its own button; nothing happens until you click it, and every one can be undone from the same row. It runs `claude -p` on your own account; the hooks are switched off for that call.

## Commands

```text
Page
  trace-canvas [serve] [--port 4777] [--no-open]   Start the page and open it

Records
  trace-canvas log "title" [--thread T] [--kind K] [--body B] [--link URL] [--agent A]
  trace-canvas capture [--session ID] [--project DIR] [--thread T] [--separate] [--all]
  trace-canvas sessions [--project DIR]            List Claude Code sessions of a project
  trace-canvas merge <thread>... --into <thread> [--combine]
  trace-canvas fork <record|thread> [--name N] [--bind]   Branch a new thread off another
  trace-canvas hand <to-do|thread> --to claude|codex|agy Assign it and print the command that starts the agent
  trace-canvas dispatch [line|to-do...] [--all] [--print] Hand each line's new to-dos (or the to-dos named) to the agent working on it and wake it
  trace-canvas import <file|->                     Merge an export, another data.json, or JSON lines
  trace-canvas history [line...] [--all] [--off]   A repository's line takes in its earlier commits and past sessions (alone: list only)

Goals and to-dos
  trace-canvas tasks [--thread T] [--all]          Each thread's goal and open to-dos
  trace-canvas find <words> [--json]               Where something came up: the closest lines, archived too, with their closest records
  trace-canvas done <to-do> [--thread T] [--agent A] [--undo]
                                                   Tick a to-do by id or title

Live sessions
  trace-canvas live                                Running sessions: status, activity, thread
  trace-canvas bind <thread> [--session ID]        Put a running session on a thread (default: this one)
  trace-canvas bind --unbind [--session ID]        Back to its repository/branch line
  trace-canvas resume <thread>                     The line's sessions, newest first, each with the command that resumes it
  trace-canvas group <thread>... --name G | --clear   Put lines in a group (on the canvas they sit in one frame)
  trace-canvas retro <thread>                      Rank the line's work by back-and-forth and suggest rules
  trace-canvas tokens [--days 7]                   How much of recent Claude Code sessions' tokens went to Trace Canvas
  trace-canvas retro --apply <record> <n> [--layer project|line|memory]   Write one of them

Setup (--user for every project, --project DIR for one)
  trace-canvas setup            Hooks + MCP server + skill
  trace-canvas install-hooks | install-mcp | install-skill | uninstall-hooks
  trace-canvas mcp              Run the MCP server on stdio (Claude Code starts this)
  trace-canvas lang <en|zh>     Language of records the hooks write
  trace-canvas terminal [iterm|terminal]   macOS: open agents in iTerm2 tabs or Terminal windows (default: iTerm2 when installed)
  trace-canvas autopilot <line> [--stop]   Autopilot (beta): the line's to-dos by your decision profile, until you stop it
  trace-canvas qa <line> [on|off]  A research line keeps Q&A notes: talk that got a real answer goes into one .md file
  trace-canvas backup-fix [line…]  List the files your records name that are missing here, and where a copy is;
                                --moved <dir> / --backup <dir> note where a project went or is backed up;
                                --restore copies missing files back from a backup, after you say yes
  trace-canvas doctor           Check the setup and say how to fix each problem (also More → Check setup)
  trace-canvas where            Show where the data is stored
  trace-canvas phone            Open the canvas on your phone (Tailscale and a QR code; see docs/phone.md)
  trace-canvas where <words> [--machine M]   Look things up in the location map (~/agent-map)
  trace-canvas sync             Sync the canvas with your other machines through the location map
  trace-canvas update [--check] Get the newest version (git pull in the clone) and restart the page server; --check only looks
```

## Common questions

Something not working? Run `trace-canvas doctor` (or **More → Check setup** on the page): it checks the setup and says how to fix each problem. The questions people actually ran into, from a page that is gone after a restart to records that did not sync, are in [docs/faq.md](docs/faq.md).

## How it works

![Architecture](docs/architecture.svg)

```text
app/index.html        The page. Works against the local server, a claude.ai artifact database, or browser storage.
bin/trace-canvas.mjs  Command line entry point.
skill/SKILL.md        The /trace-canvas skill.
src/server.mjs        Local server on 127.0.0.1: page, JSON API, live updates over server-sent events.
src/mcp.mjs           MCP server (stdio JSON-RPC, no dependencies).
src/hook.mjs          Claude Code hook handler.
src/live.mjs          Live sessions: one status file per running session and per subagent, written by the hooks.
src/desktop.mjs       Which session started which, read from the Claude desktop app's session records.
src/transcript.mjs    Reads Claude Code session transcripts (~/.claude/projects/…/<session>.jsonl).
src/ops.mjs           Capturing sessions, merging threads, merging data sets.
src/git-events.mjs    Reads commits, pushes, merges and pull requests from shell commands and their output.
src/store.mjs         The data file. A directory lock keeps parallel processes from overwriting each other.
src/install.mjs       Adds or removes hooks, the MCP server, the skill and permissions.
src/demo.mjs          Example data in English and Chinese.
test/                 node --test suites (npm test), with transcript fixtures.
docs/architecture.mjs Draws the architecture diagram (English and Chinese SVG).
docs/scenarios/       Made-up scenario data and the script that renders their screenshots.
```

Data model, stored as one JSON file:

```text
threads/<id>  name, color, status (active | parked | done | merged), parent, forkOf, mergedInto, x, y, note,
              key (repo, repo@branch or session:<id>)
commits/<id>  thread (or "inbox"), kind (idea | task | agent | decision | note | fork | merge), title, body,
              links[], agent, ts, parents[], done, mergeOf?, session?
edges/<id>    from, to, label
```

The server only listens on 127.0.0.1, checks the `Host` header, and requires an `X-Trace-Canvas` header on every write, so other websites open in your browser cannot change your data.

Run the tests with `npm test` in this folder. Before a release, and after changing the page, also run `npm run test:browser`: it clicks through the page in a headless Chrome on data of its own (it starts and stops its own page server and Chrome, and says `SKIPPED` when no Chrome is installed).

## License

MIT, see [LICENSE](LICENSE).
