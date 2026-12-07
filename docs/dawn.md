# A coordinating agent (dawn): one session for all your lines

dawn is not a new feature. It is a way of using what Trace Canvas already has. You open one Claude Code session of its own and put it on a line called "dawn". It does none of the lines' work itself. Its job is three things:

- get each piece of work onto the right line;
- make sure someone follows it once it is handed out;
- tell you when it is done.

You talk only to this one session, often from your phone over Remote Control. It writes what you say down as to-dos, hands them to the agent on each line, and brings the progress back to you.

It uses existing features: to-dos (`trace_log` with kind `task`), dispatch (`trace-canvas dispatch`), live sessions (`trace_live`), reading a line (`trace_read_thread`) and retros (`trace-canvas retro`). All examples below use made-up data.

## Set it up

1. Make a folder, for example `~/dawn`, and copy the three files from [`docs/dawn/`](dawn/) into it:
   - `CLAUDE.md`: dawn's rules, which Claude Code reads on its own when it starts in that folder;
   - `watch.sh`: the patrol gate;
   - `patrol-prompt.md`: the prompt each patrol uses.

   The files are written in Chinese. Translate them, or ask dawn to answer in your language.
2. Start a session in that folder and put it on the dawn line:

   ```bash
   cd ~/dawn && claude
   # then say: put this session on the dawn line in Trace Canvas
   ```

3. To talk to it from your phone, type `/remote-control` in its terminal (see [phone.md](phone.md)).

## What it does with one sentence

| You say | dawn does |
|---|---|
| "Swap the homepage image for the new one" | Finds the "website" line with `trace_list_threads` and adds a to-do there. If it is not sure which line, it names two or three and asks instead of guessing |
| "OK, send it" | Runs `trace-canvas dispatch <to-do id>` and answers in one line: which line, which agent, how it was woken. If the hand-off did not arrive, it says so |
| "Just note this idea" | Records an idea and does not hand it out |
| Something with no fitting line | Asks whether to open a new line or put it under an existing one |

**Confirm before handing out.** After writing a to-do, dawn tells you which line and which agent it plans to give it to. It hands it out only after you agree.

**Quote, then interpret.** When dawn passes your words to a line's agent, it first quotes you word for word, then adds "my reading (not your words)". Anything it adds on its own is marked as its own, for example:

> Your words: "The homepage image is too dark, change it."
> My reading (not your words): replace the homepage hero with the newest image in the assets folder and leave other pages alone; send a screenshot first and do not publish.
> Added by me: keep the old image where it is, do not delete it.

This way both the agent doing the work and you can tell what you said from what dawn guessed.

## Patrol: a gate that costs no tokens

Do not use `/loop` in a long conversation for timed checks. Every wake-up re-reads the whole conversation, so it gets more expensive the longer it runs. dawn does this instead:

- `watch.sh` runs in the background and takes a snapshot every 30 minutes: all to-dos, plus the sessions waiting for your answer. This step calls no model and spends no tokens.
- If the snapshot is the same as last time, it keeps waiting. Only when something changed, or at 8 a.m. each day, does it start a fresh small session (Sonnet, no tools, one turn) that decides from `patrol-prompt.md` whether to bother you.
- If the small session answers `QUIET`, the script updates its state file and keeps waiting. If it answers `REPORT`, the script exits, which wakes the long session; that session passes the report to you and restarts `watch.sh`.

```bash
cd ~/dawn && pgrep -af watch.sh || exec ./watch.sh   # keep only one running
```

Reports come in four kinds, most urgent first, at most five items at a time:

| Kind | Example |
|---|---|
| **Waiting for you** | "The paper line's agent asks: log or linear axis for figure 3?" |
| **Done** | "Expenses line: receipts are in a table at `reports/expense.xlsx`." |
| **Stuck** | "A to-do on the website line was handed out over a day ago with no sign of work." |
| **Needs follow-up** | "The data line has two new to-dos nobody is working on. Hand them out?" |

Something already mentioned today is not repeated. If you have not answered by the next day, the 8 a.m. patrol brings up the most urgent of those again.

`watch.sh` cannot see email or chat apps. When you want those checked, ask dawn to look.

## When a line is finished

When every to-do on a line is ticked, or you say the line is done, dawn suggests a retro. If you agree, it runs `trace-canvas retro <line>` and goes through the top issues and suggested rules with you one by one. Only the rules you approve are written, with `retro --apply`.

## Rules

- Work on another line goes to that line's agent. dawn does not touch that line's code or files.
- Emailing or messaging people, publishing, force-pushing, deleting, or changing permissions or passwords: dawn asks you first.
- dawn confirms with you before merging or archiving a line.
- If dawn does not know, it says so, reads the line (`trace_read_thread`), and then answers.

## Known limits

- The small background session cannot reach Remote Control, so it cannot push a notification to your phone. A report waits until the long session wakes up and passes it on.
- For sessions on other machines, `watch.sh` can only see progress when their to-dos get ticked.
- A session switching between working and idle does not count as a change and does not trigger a patrol.
