// Claude Code hook handler. Reads one hook event (JSON on stdin) and turns the
// moments that matter into records:
//   SessionStart, PreToolUse, Notification, SubagentStart/Stop  only update the live status (live.mjs)
//   UserPromptSubmit  the session's first instruction becomes a task
//   PostToolUse       file edits are collected; git commit / push / merge and
//                     `gh pr create` are logged as they happen
//   Stop              a turn that changed files becomes an agent record
//   SessionEnd        a summary of the whole session
// Records go to a thread per repository and branch, so parallel sessions on
// different branches land on different lines, unless the session was put on a line
// by hand. Which line a session is on lives in the data's session table, so it
// survives the session process ending and being resumed. The hook never prints to
// stdout and never fails the session.
import { HEADS, isHandoff, isNudge } from './prompts.mjs';
import { lessonsFor } from './lessons.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { RETURN_LIMIT, samePlace, insidePlace, dataFile, home, mutate, readConfig, readData, createThread, addCommit, lastCommit, goalOf, hashId, threadById, threadByKey, leadsTo, isTodo, AUTOPILOT_ASK, AUTOPILOT_WORKER, AUTOPILOT_END, EVOLVE_ROUND } from './store.mjs';
import { gitEvents, redirectTargets, BASH_WRITES, EDIT_TOOLS, GIT_COMMIT, GIT_PICK, commandDir, commitMessage, headline, firstLine, cleanPrompt } from './git-events.mjs';
import { tr } from './i18n.mjs';
import { QA_MIN, appendQa } from './qa.mjs';
const threadIdOfLocal = (d, c) => (c && c.thread && d.threads[c.thread] ? c.thread : 'inbox');
import { setRole, roleText } from './roles.mjs';
import { dropLive, readLive, running, terminalOf, updateLive, listLive as listLiveLocal } from './live.mjs';
import { agentOf } from './agents.mjs';
import { folderAdvice } from './ops.mjs'; // a cycle (ops imports this file): used only inside functions

export { headline, redirectTargets };

const DEFAULT_BRANCHES = new Set(['main', 'master', 'trunk']);
export const AGENT = 'Claude Code';

function git(cwd, args) {
  try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
}

export function repoInfo(cwd) {
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return { repo: path.basename(cwd) || 'workspace', root: cwd, branch: null };
  let branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === 'HEAD') branch = null;
  // In a worktree, name the thread after the main repository, not the worktree folder.
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const folder = common && path.basename(common) === '.git' ? path.basename(path.dirname(common)) : path.basename(top);
  return { repo: remoteName(cwd) || folder, folder, root: top, branch };
}

// The repository's name from its remote (gitea, then origin, then the first one), so the same
// repository is the same line on every machine, whatever its folder is called there.
function remoteName(cwd) {
  const urls = new Map(git(cwd, ['config', '--get-regexp', '^remote\\..*\\.url$']).split('\n').map(l => l.match(/^remote\.(.+)\.url (.+)$/)).filter(Boolean).map(m => [m[1], m[2]]));
  const url = urls.get('gitea') || urls.get('origin') || urls.values().next().value;
  const m = url && url.replace(/\/+$/, '').match(/([^/:]+?)(?:\.git)?$/);
  return m ? m[1] : '';
}

// The main repository a folder belongs to (a worktree points back to it), so a commit made in a
// worktree stays readable after the worktree is gone.
export function gitRoot(dir) {
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common) return null;
  const root = path.basename(common) === '.git' ? path.dirname(common) : git(dir, ['rev-parse', '--show-toplevel']);
  return root ? real(root) : null; // the real path, so records of one repository compare equal
}

const stateFile = (sid, env) => path.join(home(env), 'sessions', String(sid).replace(/[^\w.-]/g, '_') + '.json');
function loadState(sid, env) {
  try { return JSON.parse(fs.readFileSync(stateFile(sid, env), 'utf8')); } catch {} // no state yet: a new session
  return { startedAt: Date.now(), prompts: 0, files: [], turnFiles: [], turnTodos: [], turnActions: 0, doneTodos: [], commits: [], seen: [] };
}
function saveState(sid, state, env) {
  fs.mkdirSync(path.dirname(stateFile(sid, env)), { recursive: true });
  fs.writeFileSync(stateFile(sid, env), JSON.stringify(state));
}
function dropState(sid, env) { try { fs.unlinkSync(stateFile(sid, env)); } catch {} } // already gone

// git reports the real path, while cwd and tool paths may go through a link (on macOS /var and
// /tmp point into /private), so compare real paths. f itself may not exist yet; its folder does.
const real = p => { try { return fs.realpathSync(p); } catch { return p; } };
// A session's files are listed from the first root it wrote under. One written under another root later (a second
// repository in the same turn) keeps its full path, so both are on the record and both open.
function noteFile(state, root, r) {
  if (!state.fileRoot) state.fileRoot = root;
  const f = samePlace(root, state.fileRoot) ? r : path.join(root, r);
  pushUnique(state.turnFiles, f); pushUnique(state.files, f);
}
export const rel = (root, f) => { try { const r = path.relative(real(root), path.join(real(path.dirname(f)), path.basename(f))); return r && !r.startsWith('..') ? r : f; } catch { return f; } };
const pushUnique = (arr, v) => { if (v && !arr.includes(v)) arr.push(v); };
export const resumeLink = sid => agentOf('claude').resume(sid);

function threadKey(info, cfg, sid) {
  if (cfg.group === 'session') return `session:${sid}`;
  if (cfg.group === 'repo' || !info.branch || DEFAULT_BRANCHES.has(info.branch)) return info.repo;
  return `${info.repo}@${info.branch}`;
}

/**
 * The line that claims the folder cwd is in (trace-canvas folder): one repository, several lines, by subfolder. The
 * folders are kept as the repository's name and a path inside it, so they hold on every machine; the deepest wins.
 */
export function folderLine(d, info, cwd) {
  const sub = info && info.root && cwd ? path.relative(info.root, real(cwd)) : '';
  if (!sub || sub.startsWith('..') || path.isAbsolute(sub)) return null;
  let best = null, depth = -1;
  for (const t of Object.values(d.threads)) {
    if (t.status === 'merged') continue;
    for (const f of t.folders || []) if (f.repo === info.repo && (sub === f.path || sub.startsWith(`${f.path}/`)) && f.path.length > depth) { best = t; depth = f.path.length; }
  }
  return best;
}
/** A line claims a folder of a repository (remove: gives it back). Returns { repo, path }. Call inside mutate(). */
export function claimFolder(d, th, dir, remove = false) {
  const info = repoInfo(path.resolve(dir)), sub = info.branch !== undefined && gitRoot(dir) ? path.relative(info.root, real(path.resolve(dir))) : '';
  if (!sub || sub.startsWith('..')) throw new Error(`${dir} is not a folder inside a git repository (the repository's own folder is its line already)`);
  const f = { repo: info.repo, path: sub.split(path.sep).join('/') }, same = x => x.repo === f.repo && x.path === f.path;
  th.folders = [...(th.folders || []).filter(x => !same(x)), ...(remove ? [] : [f])];
  if (!th.folders.length) delete th.folders;
  return f;
}

// Finds or creates the thread for a repository/branch. Exported for transcript capture.
export function resolveThread(d, info, { cfg, sid, prevThreadId = null, promptForName = '', agent = AGENT, cwd = '', handed = () => '' }) {
  const claimed = folderLine(d, info, cwd);
  if (claimed) return claimed;
  const key = threadKey(info, cfg, sid);
  let t = threadByKey(d, key);
  if (t) return t;
  // Lines from before keys came from the remote are named after the folder: take such a line over.
  const old = info.folder && info.folder !== info.repo ? threadKey({ ...info, repo: info.folder }, cfg, sid) : null;
  t = old && threadByKey(d, old);
  if (t) { t.aliases = [...new Set([...(t.aliases || []), t.key, old].filter(k => k && k !== key))]; t.key = key; return t; }
  // A session handed this line (dispatch resumes it with TRACE_CANVAS_THREAD) that went into a folder without git inside the
  // line's folder (a week's subfolder of a course folder) is still on the line's work: it made a new line named after the
  // subfolder. Only then: a session of the person's own that moves on to another folder gets that folder's line, as before.
  // Not a line of the home folder or / : every folder is inside it.
  const was = prevThreadId && d.threads[prevThreadId], dir = was && [was.note, was.repoDir].map(x => String(x || '').trim()).find(x => path.isAbsolute(x) && !samePlace(x, os.homedir()) && !samePlace(x, '/'));
  if (dir && info.folder === undefined && cwd && insidePlace(cwd, dir) && !samePlace(cwd, dir) && leadsTo(d, threadById(d, handed())) === leadsTo(d, was)) return was; // also once the handed line was merged into this one
  if (cfg.group === 'session') {
    const date = new Date().toISOString().slice(5, 10);
    return createThread(d, { id: hashId('t', key), name: firstLine(promptForName, 60) || tr(cfg.lang, 'sessionThread', info.repo, date), key });
  }
  // A repository's line takes in its history from before (src/history.mjs); `history: false` leaves it out.
  if (!key.includes('@')) return createThread(d, { id: hashId('t', key), name: info.repo, key, note: info.root, extra: { history: true } });
  // A new branch forks from the thread this session was on, else from the repository's main line.
  const prev = prevThreadId && d.threads[prevThreadId];
  const parent = prev && prev.key !== key ? prev : threadByKey(d, info.repo) || createThread(d, { id: hashId('t', info.repo), name: info.repo, key: info.repo, note: info.root, extra: { history: true } });
  const forkPoint = lastCommit(d, parent.id);
  t = createThread(d, { id: hashId('t', key), name: `${info.repo} · ${info.branch}`, key, parent: parent.id, forkOf: forkPoint ? forkPoint.id : null, note: info.root, extra: { history: true, ...(parent.group ? { group: parent.group } : {}) } });
  addCommit(d, { thread: t.id, kind: 'fork', title: tr(cfg.lang, 'branchedFrom', info.branch, parent.name), parents: forkPoint ? [forkPoint.id] : [], agent });
  return t;
}

function eventKey(input) {
  const ev = input.hook_event_name;
  if (ev === 'SessionEnd') return 'SessionEnd';
  const id = input.tool_use_id || input.prompt_id;
  return id ? `${ev}:${id}` : null;
}

const LOG_EVENTS = ['UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'];
// Codex Desktop asks itself for a suggested next message in a hidden session of its own, in whatever folder is open
// (a worktree on a branch made a line of its own). None of it is the person's work, so it stays off the canvas.
const APP_PROMPT = /^\s*This is an app-generated request/;
const LIVE_EVENTS = [...LOG_EVENTS, 'SessionStart', 'PreToolUse', 'Notification', 'SubagentStart', 'SubagentStop'];

// The openings of the prompts Trace Canvas itself writes to hand a line over (src/ops.mjs, app/index.html).
// Keystrokes typed into the session rather than asked of it (":q", "login", "ok"): never a to-do.
// Nor is a message a program sent in the person's place: the whole prompt is one tag or one wrapped block
// (<heartbeat>, <side-sessions-event>…</side-sessions-event>).
const MACHINE = /^<([a-z][\w-]*)>(?:[\s\S]*<\/\1>)?$/i;
export const notTask = prompt => { const p = String(prompt || '').trim(); return p.length < 3 || MACHINE.test(p) || (!/\s/.test(p) && (/^:/.test(p) || /^(login|logout|exit|quit|clear|yes|no|ok|okay)$/i.test(p))); };
// autopilotStop's own push. Gemini CLI fires BeforeAgent again with it as the prompt: that is not the person speaking.
const NUDGE = { test: isNudge };
// The id right after the line's name (its closing quote): a name may itself hold "(thread …)", and so may a to-do's title further on.
const HANDED = new RegExp(`(?:${HEADS.hand}|${HEADS.handZh}|${HEADS.todos}|${HEADS.autopilot.replace(/[()]/g, '\\$&')}) ?["「][^\\n]*?["」] ?[(（]thread ([\\w-]+)[)）]`);

// The folder a session resumes from. Claude Code keeps a conversation under the folder it started in
// (~/.claude/projects/<that path, each character other than a letter or digit as ->), and a later cd does not move it,
// so `cd <where it is now> && claude --resume` did not find it: that folder is cwd or one above it. Otherwise the
// folder first noted (Codex and Gemini find a session by its id anywhere).
// ponytail: Claude Code shortens a folder name past 200 characters; such a session keeps its first folder.
export function sessionDir(cwd, prev, transcript = '') {
  const want = path.basename(path.dirname(String(transcript || ''))), enc = p => p.replace(/[^a-zA-Z0-9]/g, '-');
  if (prev && enc(prev) === want) return prev;
  // `claude --resume <id>` run somewhere the conversation is not ("No conversation found") still fires a hook, naming a
  // file that does not exist under that folder: the session stays where it was (2026-11-24: one moved to the home folder).
  if (prev && transcript && !fs.existsSync(String(transcript))) return prev;
  for (let p = cwd; p; p = path.dirname(p) === p ? '' : path.dirname(p)) if (enc(p) === want) return p;
  return prev || cwd;
}
export function handleHook(input, env = process.env) {
  if (!input || typeof input !== 'object') return { skipped: 'no input' };
  if (env.TRACE_CANVAS_DISABLE === '1') return { skipped: 'disabled' };
  const ev = input.hook_event_name;
  if (!LIVE_EVENTS.includes(ev)) return { skipped: ev };
  // Without a session id there is no telling sessions apart: under one shared id ("unknown") every such session's turns
  // and its line were one. Skipped, as the other hooks here skip it.
  if (!input.session_id || typeof input.session_id === 'object') return { skipped: 'no session id' };
  const sid = String(input.session_id);
  if (ev === 'UserPromptSubmit' && APP_PROMPT.test(String(input.prompt || ''))) {
    saveState(sid, { ...loadState(sid, env), ignored: true }, env);
    try { dropLive(sid, env); } catch {} // a live file left behind is dropped once its process is gone
    return { skipped: 'app-generated' };
  }
  if (loadState(sid, env).ignored) { if (ev === 'SessionEnd') dropState(sid, env); else try { dropLive(sid, env); } catch {} return { skipped: 'app-generated' }; } // a live file left behind is dropped once its process is gone
  const cfg = readConfig(env);
  const cwd = input.cwd || process.cwd();
  const ag = agentOf(input._agent); // normalize() sets it for Codex and Gemini; plain input is Claude Code
  // git calls happen outside the lock so parallel sessions don't wait on each other.
  // PreToolUse and Notification fire on every tool call, so they reuse what the live file already knows.
  const relevantTool = ev !== 'PostToolUse' || input.tool_name === 'Bash' || EDIT_TOOLS.has(input.tool_name) || input.tool_name === 'TodoWrite';
  const quick = ['PreToolUse', 'Notification', 'SubagentStart', 'SubagentStop'].includes(ev);
  const known = ev !== 'SessionEnd' && readLive(sid, env);
  const info = ev !== 'SessionEnd' && relevantTool && !(quick && known) ? repoInfo(cwd) : null;
  // The session's terminal tab and agent process, looked up until the process is found (Go to the terminal; live while it runs).
  // A new process for the same session (the Agent SDK starts one each turn): its pid, so replies to it still find it.
  // A pane noted before tmuxOf checked its tty may be inherited from another program's pane: looked up once more.
  // CLAUDE_PID is Claude Code's own process only in its own hooks: an agy or codex started from a Claude Code session's shell
  // inherits it, and its session took that Claude Code's process for its own (live while it ran, in its terminal).
  const tenv = (input._agent || 'claude') === 'claude' ? env : { ...env, CLAUDE_PID: '' };
  // A process noted earlier that is gone (an agy, codex or gemini session resumed in a new process: no CLAUDE_PID corrects it)
  // is looked up again, or the session looked stopped while it ran, and dispatch resumed it into its own tmux session.
  const terminal = ev === 'SessionEnd' ? null : !(known && 'pid' in known) || (known.pane && !known.tmuxChecked) || (known.pid > 0 && !running(known.pid)) ? terminalOf(tenv)
    : +tenv.CLAUDE_PID && known.pid !== +tenv.CLAUDE_PID ? { pid: +tenv.CLAUDE_PID } : null;
  // The repository a commit landed in, which is often not cwd's (`cd other && git commit`).
  const bashCmd = ev === 'PostToolUse' && input.tool_name === 'Bash' ? String((input.tool_input || {}).command || '') : '';
  const commitRepo = GIT_COMMIT.test(bashCmd) || GIT_PICK.test(bashCmd) ? gitRoot(commandDir(bashCmd, cwd)) : null;
  // `git commit -q` (or output cut by `| tail`) prints no sha: then the commit is HEAD, if it was made just now.
  // Not after a cherry-pick or revert: one stopped on a conflict or aborted leaves an old HEAD.
  const head = commitRepo && GIT_COMMIT.test(bashCmd) ? git(commitRepo, ['log', '-1', '--format=%H%x09%ct%x09%s']).split('\t') : [];
  const headNow = head.length === 3 && Date.now() - Number(head[1]) * 1000 < 120e3 ? { sha: head[0], subject: head[2] } : null;
  try { updateLive(input, { info, key: info ? threadKey(info, cfg, sid) : null, env, agent: ag.name, agentKey: input._agent || 'claude', resume: ag.resume(sid), machine: cfg.machine, terminal }); } catch {} // the live bar is bookkeeping: the record itself is written below
  if (!LOG_EVENTS.includes(ev)) return { live: ev };

  let due = null;
  const r = mutate(d => {
    const state = loadState(sid, env);
    const key = eventKey(input);
    if (key && state.seen.includes(key)) return false;
    if (key) { state.seen.push(key); if (state.seen.length > 300) state.seen = state.seen.slice(-200); }
    let changed = false;
    // The session's entry outlives this process: the desktop app ends sessions and resumes them
    // under the same id, and a resumed session stays on its line and does not log a first prompt again.
    const s = d.sessions[sid] || adoptSession(d, sid, state);
    // A folder noted by an older version (the one the session had cd-ed into) is set right by its next event.
    const dir = sessionDir(cwd, s.cwd, input.transcript_path);
    if (d.sessions[sid] && s.cwd && dir !== s.cwd) { s.cwd = dir; changed = true; } // path-text: the folder as noted, set right when it differs at all
    // A session noted before machines were (or only ever ended since) has none: any event of its gives it this one.
    if (d.sessions[sid] && !s.machine && cfg.machine) { s.machine = cfg.machine; changed = true; }
    const touch = () => { d.sessions[sid] = Object.assign(s, { id: sid, agent: ag.name, agentKey: input._agent || 'claude', resume: ag.resume(sid), cwd: dir, machine: cfg.machine, last: Date.now() }); changed = true; };
    let handed; // ps up the process tree, once for this hook (it runs inside the data lock)
    const thread = prompt => {
      const t = leadsTo(d, (s.bound && threadById(d, s.thread)) || resolveThread(d, info, { cfg, sid, prevThreadId: s.thread, promptForName: prompt || state.lastPrompt, agent: ag.name, cwd, handed: () => (handed ??= handedThread(env)) }));
      s.thread = t.id; touch(); return t;
    };

    if (ev === 'UserPromptSubmit') {
      const prompt = cleanPrompt(input.prompt);
      state.prompts++;
      if (prompt && !prompt.startsWith('/')) state.lastPrompt = firstLine(prompt, 200);
      const isCommand = prompt.startsWith('/');
      // A hand-off prompt written by dispatch, hand or the page restates to-dos that are already on the line: not a new one.
      const handoff = isHandoff(input.prompt);
      // A new session whose first prompt is a hand-over is on that line from here on. The start hook binds by
      // TRACE_CANVAS_THREAD, which a Codex session under the shared daemon never sees: it was put on a line made for its folder.
      // Only its first prompt: a session that has taken one stays where it is (the prompt itself asks for trace_bind).
      const took = handoff && state.prompts === 1 && !s.prompted && !s.bound && HANDED.exec(String(input.prompt || ''));
      const takes = took && threadById(d, took[1]);
      if (takes) { s.thread = takes.id; s.bound = true; touch(); }
      if (handoff) s.prompted = true;
      // A hand-over that gives the session a role (dispatch or hand for a role): it has it from here, also when the agent
      // does not pass it to trace_bind. A role it already has stays.
      const given = handoff && !s.role && /trace_bind with thread "[\w-]+" and role "([^"]+)"/.exec(String(input.prompt || ''));
      if (given) { touch(); setRole(d, sid, given[1]); }
      // An Autopilot round counts as running only once its prompt reaches a session: the switch lights here, not on the click.
      // Looked for in the raw prompt: pasted in with a word or two of the person's own, the paste is shortened in `prompt`.
      // Handed on in other words by another agent ("autopilot is on for twitq…, go on with its to-dos"): a message that
      // says autopilot and carries the id of a line waiting to be taken up. The id, not the name: a person asking a
      // session to turn Autopilot on names the line, and that session is not the one doing it.
      // Or left for this session as a reply (trace_log to:) when nothing could type it in: taken up at its next turn, where the
      // reply reaches it (promptContext, after this). Only an undelivered one, so an old round is not taken up again.
      const left = Object.values(d.commits).filter(c => c.to && !c.deliveredAt && sid.startsWith(c.to)).map(c => `${c.title}\n${c.body || ''}`);
      const raw = [String(input.prompt || ''), ...left].join('\n'), ap = /^Autopilot \(beta\) on the Trace Canvas line ".*?" \(thread ([\w-]+)\)/m.exec(raw);
      const apTh = ap ? d.threads[ap[1]] : /autopilot/i.test(raw) ? Object.values(d.threads).find(t => t.autopilot && !t.autopilot.session && raw.includes(t.id)) : null;
      // A round another session already holds stays with it (a prompt pasted twice): two agents on one line, one of them ungated.
      if (apTh && apTh.autopilot && (!apTh.autopilot.session || apTh.autopilot.session === sid)) { apTh.autopilot = { ...apTh.autopilot, session: sid, on: Date.now() }; changed = true; }
      // The person's message to an Autopilot agent (an answer, most often) starts a new stretch for autopilotStop. Kept in the
      // session's own state, not on the line: a write there would sync over the person turning it off on another machine.
      const person = !NUDGE.test(prompt);
      if (person && Object.values(d.threads).some(t => t.autopilot && t.autopilot.session === sid)) { state.apTurn = Date.now(); state.apNudged = 0; }
      // The person speaking to a session Autopilot was turned off in lets it work again (autopilotGate).
      if (person) for (const t of Object.values(d.threads)) if (t.apStopped && t.apStopped.session === sid) { delete t.apStopped; changed = true; }
      // Kept for the turn's end (Q&A notes, the record's title and body): a pasted 5 MB log need not ride in this state file, read and written on every event.
      state.turnPrompt = !isCommand && prompt && !handoff && !notTask(prompt) ? prompt.slice(0, 20000) : '';
      const log = !isCommand && prompt && !handoff && !notTask(prompt) && (cfg.prompts === 'all' || (cfg.prompts === 'first' && !s.prompted) || (cfg.prompts === 'long' && prompt.length >= 60));
      if (log) {
        const t = thread(prompt);
        state.turnTask = addCommit(d, { thread: t.id, kind: 'task', title: firstLine(prompt, 120), body: prompt.slice(0, 3000), agent: ag.name, links: [ag.resume(sid)], extra: { session: sid, actor: 'human' } }).id;
        s.prompted = true;
        if (!s.title) s.title = firstLine(prompt, 120);
      }
      // The line's history from before catches up in the background (the CLI starts it), at most every 10 minutes.
      const th = s.thread && threadById(d, s.thread);
      if (th && th.history && historyDue(th.id, env)) due = th.id;
    } else if (ev === 'PostToolUse') {
      const tool = input.tool_name, ti = input.tool_input || {}, out = input.tool_response || {};
      if (/^mcp_+trace-canvas_+trace_(log|quest|task_done)$/.test(String(tool))) state.turnLogged = true;
      if (EDIT_TOOLS.has(tool)) {
        // Codex's apply_patch can touch several files at once (normalize puts them in `files`).
        for (const f of ti.files || [ti.file_path || ti.notebook_path || out.filePath].filter(Boolean)) {
          const r = rel(info ? info.root : cwd, path.resolve(cwd, f));
          if (path.isAbsolute(r)) continue; // outside the project (/tmp, a scratchpad, elsewhere): not its output
          noteFile(state, info ? info.root : cwd, r);
        }
      } else if (tool === 'TodoWrite' && Array.isArray(ti.todos)) {
        for (const td of ti.todos) {
          const name = td && (td.content || td.subject);
          if (td && td.status === 'completed' && name && !state.doneTodos.includes(name)) { state.doneTodos.push(name); state.turnTodos.push(name); }
        }
      } else if (tool === 'Bash') {
        const cmd = String(ti.command || '');
        const root = info ? info.root : cwd;
        const targets = redirectTargets(cmd, cwd).map(f => rel(root, f)).filter(f => !path.isAbsolute(f));
        for (const f of targets) noteFile(state, root, f);
        if (targets.length || BASH_WRITES.test(cmd)) state.turnActions = (state.turnActions || 0) + 1;
        const g = { ...gitEvents(cmd, out.stdout, out.stderr, out.gitOperation), repo: commitRepo };
        // Only when the commit did not fail, HEAD carries the message the command gave, and it is not on the canvas yet.
        const msg = commitMessage(cmd), failed = /\b(fatal|error):|nothing to commit|no changes added/i.test(`${out.stdout || ''}\n${out.stderr || ''}`);
        // A commit read from git's output was kept with its short sha: compared by prefix, it is not put there twice.
        if (!g.commits.length && headNow && !failed && !/--dry-run/.test(cmd) && (!msg || headNow.subject.startsWith(msg)) && !Object.values(d.commits).some(c => c.gitCommit && headNow.sha.startsWith(c.gitCommit))) g.commits.push(headNow);
        if (logGitEvents(d, g, { info, cfg, sid, thread, state, agent: ag.name })) state.turnActions = (state.turnActions || 0) + 1;
      }
    } else if (ev === 'Stop') {
      const msg = String(input.last_assistant_message || '').trim();
      const files = outputs(state.turnFiles, state.fileRoot || cwd, msg), todos = state.turnTodos;
      const acted = files.length > 0 || (state.turnActions || 0) > 0;
      // Claude Code logs its own results (its skill and the session's context say how). Codex, Gemini and Antigravity
      // often answer without doing so: when such a turn logged nothing itself, its reply becomes the result of the to-do
      // its prompt became, ticked for the person's review, instead of a card of its own. The first 1500 characters go on
      // the to-do and the whole reply into a .md file it links (the reader opens it), so data.json stays small. A prompt
      // that was not a to-do (a command, "ok") or a reply under 100 characters is not kept.
      const keep = (input._agent || 'claude') !== 'claude' && !state.turnLogged && msg.length >= 100;
      // Only a session's first prompt is a to-do by default: a later one becomes one now when its turn did work (changed a
      // file, ran a writing command, committed) or its reply is a report (over 1000 characters). A later turn that only talked ("which browser?", "ok, logged in") is conversation, not a to-do: every
      // sentence of a chat would otherwise sit on the line as a ticked to-do.
      // ponytail: length stands in for "a report"; ask the agent's own verdict if short results start going missing.
      // On a line that keeps Q&A notes (qa.mjs), a turn of any agent that only talked and got a real answer goes into
      // the line's file, not onto the line.
      const qth = state.turnPrompt && !acted && !state.turnLogged && msg.length >= QA_MIN && s.thread ? threadById(d, s.thread) : null;
      if (qth && qth.qa) {
        try { appendQa(d, qth, { prompt: state.turnPrompt, reply: msg, agent: ag.name, resume: ag.resume(sid), root: info ? info.root : cwd, lang: cfg.lang }, env); changed = true; } catch (e) { process.stderr.write(`trace-canvas: the Q&A notes were not written: ${e.code || e.message}\n`); }
      }
      let task = keep && d.commits[state.turnTask];
      if (keep && !task && state.turnPrompt && !(qth && qth.qa) && (acted || msg.length > 1000)) task = addCommit(d, { thread: thread(state.turnPrompt).id, kind: 'task', title: firstLine(state.turnPrompt, 120), body: state.turnPrompt.slice(0, 3000), agent: ag.name, links: [ag.resume(sid)], extra: { session: sid, actor: 'human' } });
      if (task && !task.done) {
        task.result = msg.length > 1500 ? msg.slice(0, 1500) + '…' : msg;
        if (msg.length > 1500) {
          const file = path.join(home(env), 'replies', `${task.id}.md`);
          try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, msg + '\n'); task.links = [...(task.links || []), file]; } catch (e) { task.result += `\n(The full reply could not be saved: ${e.code || e.message})`; }
        }
        Object.assign(task, { done: true, doneBy: ag.name, doneAt: Date.now(), toReview: true });
        changed = true;
      }
      const log = cfg.turns === 'all' ? !!(msg || acted) : cfg.turns === 'changes' ? acted : false;
      if (log) {
        const t = thread(state.lastPrompt);
        // root always: the reader cannot tell it from the session's folder, which is where the session began, not where this
        // turn ended (an agent that cd'd into the project reports that folder as cwd from then on).
        addCommit(d, { thread: t.id, kind: 'agent', title: headline(msg) || tr(cfg.lang, 'turnChanged', files.length), body: turnBody(cfg.lang, msg, files, todos), agent: ag.name, links: [ag.resume(sid), ...namedReports(msg, state.fileRoot || cwd)], extra: { session: sid, files: files.slice(0, 50), ...(files.length ? { root: state.fileRoot || cwd } : {}) } });
      }
      state.turnFiles = []; state.turnTodos = []; state.turnActions = 0; state.turnLogged = false; state.turnTask = ''; state.turnPrompt = '';
    } else if (ev === 'SessionEnd') {
      const th = threadById(d, s.thread), tid = th ? th.id : null;
      if (d.sessions[sid]) { s.last = Date.now(); changed = true; }
      state.files = outputs(state.files, state.fileRoot || cwd);
      if (tid && (state.files.length || state.commits.length)) {
        const mins = Math.max(1, Math.round((Date.now() - state.startedAt) / 60000));
        const links = [ag.resume(sid)];
        if (input.transcript_path) links.push(input.transcript_path);
        addCommit(d, { thread: tid, kind: 'note', title: tr(cfg.lang, 'sessionEnd', mins, state.prompts, state.files.length, state.commits.length), body: sessionBody(cfg.lang, state.files, state.commits, input.reason), agent: ag.name, links, extra: { session: sid } });
        changed = true;
      }
      dropState(sid, env);
      return changed ? undefined : false;
    }
    saveState(sid, state, env);
    return changed ? undefined : false;
  }, env);
  return due ? { history: due } : r;
}

/**
 * Whether a line's history should catch up now, and if so notes the time. Kept on this machine, not on the line:
 * each machine reads its own repositories and sessions, and a synced stamp would rewrite the line every few minutes.
 */
export function historyDue(tid, env = process.env, every = 10 * 60e3) {
  const f = path.join(home(env), 'history-at.json');
  let at = {};
  try { at = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {} // no file yet
  if (Date.now() - (at[tid] || 0) < every) return false;
  at[tid] = Date.now();
  try { fs.writeFileSync(f, JSON.stringify(at)); } catch {} // at worst the reminder comes once more
  return true;
}

// Sessions from before the session table: the old state file's binding, else the line of the
// session's newest record (a line without a key only gets a session's records by hand).
function adoptSession(d, sid, state) {
  if (state.threadId && d.threads[state.threadId]) return { thread: state.threadId, bound: !!state.bound, prompted: !!state.loggedFirstPrompt };
  let last = null;
  for (const c of Object.values(d.commits)) if (c.session === sid && (!last || c.ts > last.ts)) last = c;
  const t = last && threadById(d, last.thread);
  return { thread: t ? t.id : null, bound: !!t && !t.key, prompted: !!last };
}

// Puts a session on a line by hand (null undoes it); from then on its records go there, also after
// the session is resumed. Call it inside mutate().
export function bindSession(d, sid, tid, env = process.env) {
  const s = d.sessions[sid] || (d.sessions[sid] = { id: sid, ...adoptSession(d, sid, loadState(sid, env)) });
  s.thread = tid || null;
  s.bound = !!tid;
  delete s.mergedFrom; delete s.mergedTo; // put here by hand: undoing an earlier merge no longer takes it back
  if (s.role && s.role.mark && tid) setRole(d, sid, roleText(s.role)); // its mark may clash on the line it came to: picked again then
}

// The line a session is on: bound by hand, else where the hooks last put it, else its repo/branch line.
export function sessionThread(d, s, env = process.env) {
  const e = (d.sessions || {})[s.id] || adoptSession(d, s.id, loadState(s.id, env));
  const t = leadsTo(d, threadById(d, e.thread));
  if (t) return { threadId: t.id, bound: !!e.bound };
  const k = leadsTo(d, threadByKey(d, s.key));
  return { threadId: k ? k.id : null, bound: false };
}

// Where things are on this machine, from the location map: the entries whose local path holds cwd
// (or sits inside it). Empty when no map is set up or where.py is too old to answer in JSON.
// The first python3 that runs: one on PATH can be broken (linuxbrew's, built for a newer glibc)
// while the system's works.
export function python3(args, opts) {
  let err;
  for (const exe of ['python3', '/usr/bin/python3']) { try { return execFileSync(exe, args, opts); } catch (e) { err = e; if (e.code === 'ETIMEDOUT') break; } } // slow, not broken: a second wait doubled it
  throw err;
}
function whereRows(cfg) {
  const py = cfg.map && path.join(cfg.map, 'tools', 'where.py');
  if (!py || !fs.existsSync(py)) return [];
  try { const rows = JSON.parse(python3([py, '--json'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })); return Array.isArray(rows) ? rows.filter(r => r && typeof r === 'object') : []; } catch { return []; }
}
// Location-map entries matching every word of query (in their id, title, notes, tags or paths),
// with only the places on `machine` when one is given.
export function whereFind(cfg, query, machine = '') {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return whereRows(cfg).filter(r => words.every(w => JSON.stringify(r).toLowerCase().includes(w)))
    .map(r => ({ id: r.id, title: r.title, notes: r.notes || '', where: (Array.isArray(r.where) ? r.where : []).filter(w => w && (!machine || w.host === machine)) }))
    .filter(r => !machine || r.where.length);
}
function whereHere(cfg, cwd) {
  try {
    const rows = whereRows(cfg);
    const here = path.resolve(cwd);
    // Entries that contain cwd come first, the most specific (longest path) first, then things inside cwd.
    const score = r => Math.max(0, ...(r.where || []).filter(w => w.local).map(w => (here === w.local || here.startsWith(w.local + path.sep) ? 1e6 + w.local.length : w.local.startsWith(here + path.sep) ? 1 : 0)));
    return rows.map(r => [score(r), r]).filter(([n]) => n > 0).sort((a, b) => b[0] - a[0]).map(([, r]) => r);
  } catch { return []; }
}

// Codex runs every session's hooks and MCP server under one app-server daemon, which keeps the environment of the
// session that happened to start it: a daemon started by a hand-over gave its TRACE_CANVAS_THREAD to every later
// Codex session on the machine. Under such a daemon the variable is not this session's.
function underSharedDaemon(pid = process.ppid) {
  try {
    for (let i = 0; i < 8 && pid > 1; i++) {
      const [, ppid, cmd] = /^\s*(\d+)\s+(.*)/.exec(execFileSync('ps', ['-ww', '-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })) || [];
      if (!ppid) break;
      if (/codex\S*\s+app-server/.test(cmd)) return true;
      pid = Number(ppid);
    }
  } catch {} // ps failed: taken as a session of the person's own
  return false;
}
/** The line this process was handed with TRACE_CANVAS_THREAD (`hand`), '' when the variable is a shared daemon's. */
export const handedThread = (env = process.env, shared = env === process.env ? underSharedDaemon : () => false) => (env.TRACE_CANVAS_THREAD && !shared() ? env.TRACE_CANVAS_THREAD : '');
/** The one to-do this process was handed with it (TRACE_CANVAS_TODO), '' when a whole line was. */
const handedTodo = env => (handedThread(env) && /^[\w-]+$/.test(env.TRACE_CANVAS_TODO || '') ? env.TRACE_CANVAS_TODO : '');

/**
 * What a new session should know first: its line and goal, the open to-dos for this agent, who else
 * works on the line, and where things are on this machine. TRACE_CANVAS_THREAD (set by `hand`) binds
 * the session to that line. Returns '' when there is nothing useful to say.
 */
export function sessionStartContext(input, env = process.env) {
  const sid = input.session_id, cwd = input.cwd || process.cwd(), key = input._agent || 'claude', ag = agentOf(key);
  const cfg = readConfig(env);
  const d = readData(env);
  // A session that has already taken a prompt is being resumed or compacted: it stays on its line, whatever the
  // environment says now.
  const handedId = !(sid && d.sessions[sid] && d.sessions[sid].prompted) && handedThread(env);
  const handed = handedId && threadById(d, handedId);
  let tid = handed ? handed.id : null;
  if (tid && sid) mutate(dd => bindSession(dd, sid, tid, env), env);
  if (!tid && sid && !(d.sessions[sid] && d.sessions[sid].bound)) { const t = folderLine(d, repoInfo(cwd), cwd); if (t) tid = t.id; }
  if (!tid && sid) tid = sessionThread(d, { id: sid, key: threadKey(repoInfo(cwd), cfg, sid) }, env).threadId;
  const out = [];
  if (tid) {
    const th = d.threads[tid];
    const todos = Object.values(d.commits).filter(c => threadIdOfLocal(d, c) === tid && c.kind === 'task' && !c.done && !(c.session && !c.highlight)).sort((a, b) => a.ts - b.ts);
    // A session with a role takes the to-dos for that role; the main agent the rest.
    const me = (d.sessions[sid] || {}).role, ours = c => (me && me.name !== '主力' ? c.role === me.name : !c.role);
    const mine = todos.filter(c => ours(c) && (c.assignee === key || c.role)), free = todos.filter(c => ours(c) && !c.assignee && !c.role);
    out.push(`Trace Canvas: this session works on the line "${th.name}" (thread ${tid}).`);
    if (me) out.push(`Your role on this line: ${roleText(me)}. To-dos for "${me.name}" are yours; leave the line's other to-dos to its main agent and the other roles.`);
    const goal = goalOf(th);
    if (goal) out.push(`Goal: ${goal}`);
    const away = folderAdvice(d, th, cwd, env);
    if (away) out.push(away);
    // Level 1: a line still young is handed the lessons of finished projects that fit it (Theatrum, src/lessons.mjs).
    if (Object.values(d.commits).filter(c => threadIdOfLocal(d, c) === tid).length < 30 && env.TRACE_CANVAS_LESSONS !== '0') {
      const ls = lessonsFor([th.name, th.group, goal].filter(Boolean).join(' '));
      if (ls.length) out.push('Lessons from finished projects that may fit this line (Theatrum; memory_recall reads them in full):', ...ls.map(l => `- ${l.title} [${l.id}]`));
    }
    // Handed one to-do (the person picked it on the page or with `hand <to-do>`): that one is named, not the agent's list here.
    const one = handed && handedTodo(env) && d.commits[handedTodo(env)], only = one && !one.done && threadIdOfLocal(d, one) === tid ? one : null;
    if (only) out.push(`You were handed one to-do: ${firstLine(only.title, 120)} [${only.id}]. The other to-dos on the line are not part of this hand-over.`);
    else {
    // A to-do the person sent back comes first, with their reason.
    if (mine.length) out.push(`Open to-dos for you (${ag.name}):`, ...mine.sort((a, b) => !!b.returned - !!a.returned).slice(0, 10).map(c => `- ${c.title} [${c.id}]${!c.returned ? '' : c.returned.n >= RETURN_LIMIT ? ` (sent back ${c.returned.n} times, last: ${c.returned.note || 'no reason given'}; do not try again: ask the person how to change it)` : ` (sent back by the person: ${c.returned.note || 'no reason given'}; do this first)`}`));
    if (free.length) out.push(`${free.length} open to-do${free.length === 1 ? ' is' : 's are'} not assigned to anyone yet.`);
    }
    const others = listLiveLocal(env).filter(s => s.id !== sid && sessionThread(d, s, env).threadId === tid);
    if (others.length) out.push(`Also working on this line now: ${others.map(s => `${(d.sessions[s.id] || {}).role ? `${roleText(d.sessions[s.id].role)} · ` : ''}${s.agent || 'Claude Code'} ${s.id.slice(0, 8)} (${s.status}${s.activity ? `: ${s.activity}` : ''})`).join('; ')}.`);
  }
  const places = whereHere(cfg, cwd).slice(0, 3);
  if (places.length) {
    out.push('Where things are on this machine (from the location map):');
    for (const r of places) out.push(`- ${r.title}: ${(r.where || []).filter(w => w.local).slice(0, 4).map(w => `${w.role ? w.role + ' ' : ''}${w.local}`).join('; ')}${r.notes ? ` — ${String(r.notes).split('\n')[0]}` : ''}`);
  }
  if (!out.length) return '';
  out.push(`Use the MCP tool trace_tasks ${handedTodo(env) ? `with ids ["${handedTodo(env)}"] to read it in full` : 'with mine: true to read your to-dos'}, trace_task_done when one is finished, trace_log with kind "task" for new goals and next steps the person gives, and trace_log for decisions and results.`);
  return out.join('\n');
}

/**
 * Said to the agent with every instruction: the line it works on, and to add the new goals, ideas
 * and next steps the person just gave as to-dos there, so the list keeps up without being asked.
 * The open to-dos are listed so the agent skips what is already on it.
 */
/**
 * Autopilot goes on without the person prompting it: when its agent stops while it could go on (no summary since the
 * person's last message, to-dos still open on its line), the Stop hook hands it the next one ({decision: block}).
 * Pushed once already and no to-do done since: it may stop, so it never loops. '' lets it stop.
 */
export function autopilotStop(input, env = process.env) {
  const sid = input.session_id;
  if (!sid) return '';
  // Reads only: its counters live in the session's state, so the running machine never writes the line (see the UserPromptSubmit part).
  const d = readData(env), th = Object.values(d.threads).find(t => t.autopilot && t.autopilot.session === sid);
  if (!th) return '';
  const ap = th.autopilot, st0 = loadState(sid, env);
  // The push counters belong to one round (its line and start): kept from an earlier round (another line, lit by a dispatch
  // note), they let the new one stop at its first Stop, its line's done count measured against the old line's.
  const st = st0.apRound === `${th.id}@${ap.on || 0}` ? st0 : { ...st0, apNudged: 0, apDoneAtNudge: 0 }, since = Math.max(ap.on || 0, st.apTurn || 0);
  // The round stays on the line it was lit on (the gate, the person's switch); its to-dos are where that line leads: merged
  // into another, its to-dos went there, and a round counting the old line's let its agent stop with work left.
  const line = leadsTo(d, th);
  const cs = Object.values(d.commits).filter(c => threadIdOfLocal(d, c) === line.id);
  // Stopped to ask. To-dos waiting for review do not hold it: it clears the line, the person reviews them together.
  if (cs.some(c => c.ts > since && AUTOPILOT_END.test(c.title || ''))) return '';
  let reason = '';
  {
    // The to-dos trace_tasks lists (not a session's first instruction), less those it asked about since the person last spoke
    // (an answer frees the to-do) or gave a worker this round.
    const said = (re, from) => cs.filter(c => c.ts > from && re.test(c.title || '')).map(c => `${c.title} ${c.body || ''}`);
    const asks = said(AUTOPILOT_ASK, since), handed = said(AUTOPILOT_WORKER, ap.on || 0), named = (list, c) => list.some(a => a.includes(c.id));
    const open = cs.filter(c => isTodo(c) && !c.done).sort((a, b) => a.ts - b.ts), todo = open.filter(c => !named(asks, c) && !named(handed, c));
    // Self-iteration: with rounds and time left, a cleared line is not the end; a logged round counts as progress.
    const ev = ap.evolve, done = cs.filter(c => c.kind === 'decision' && c.ts > (ap.on || 0) && EVOLVE_ROUND.test(c.title || '')).sort((a, b) => a.ts - b.ts), rounds = done.length;
    const stuck = rounds >= 2 && done.slice(-2).every(c => /revert|撤回|没保留/i.test(c.title)); // two rounds in a row kept nothing
    const evolving = !!ev && rounds < ev.rounds && Date.now() < ev.until && !stuck;
    const progress = cs.filter(c => isTodo(c) && c.done).length + open.length - todo.length + rounds; // ticked, asked about, handed out, rounds
    if ((!open.length && !evolving) || (st.apNudged && progress <= st.apDoneAtNudge)) return '';
    if (!todo.length && open.some(c => named(handed, c) && !named(asks, c))) return ''; // waiting for its workers: their results wake it
    saveState(sid, { ...st, apRound: `${th.id}@${ap.on || 0}`, apNudged: (st.apNudged || 0) + 1, apDoneAtNudge: progress }, env);
    const head = `${HEADS.nudge} "${line.name}" (thread ${line.id}), to clear its to-dos: ${open.length} open`;
    reason = !todo.length && evolving
      ? `${HEADS.evolve} "${line.name}" (thread ${line.id}): ${rounds} of ${ev.rounds} rounds done, its to-dos are ${open.length ? 'all waiting on the person' : 'cleared'}. Measure by "${firstLine(ev.metric, 200)}", log "Evolve round ${rounds + 1}: kept|reverted · <before → after>" for the round just done if not yet logged, then set the next 1-3 "Evolve: …" to-dos that should move the measure and do them. Stop with the "Autopilot summary" only when two rounds in a row kept nothing or the next step needs the person.`
      : todo.length
      ? `${head}, next: ${firstLine(todo[0].title, 120)} [${todo[0].id}]. Go on by the decision profile, with this line's to-dos only. One you cannot decide: log "Question: <the question> [<its id>]" and go on with the next; write the "Autopilot summary" only when the rest all wait on the person or on another running session.`
      : `${head}, each with a question asked. Log the "Autopilot summary" with the count (cleared N · M wait on you · K with others) and the questions together, close the round's Quest with its conclusion (trace_quest), then stop.`;
  }
  return reason;
}

/**
 * Autopilot turned off is a stop, not a request: the session that ran it is refused every tool but Trace Canvas's own
 * (PreToolUse, synchronous) until the person speaks to it or a new round starts. The reason tells it to log where it
 * stopped and end its turn. Runs on every tool call, so the data is only parsed when it can matter. '' lets it run.
 */
export function autopilotGate(input, env = process.env) {
  const sid = input.session_id, tool = String(input.tool_name || '');
  if (!sid || /^mcp__?trace-canvas_/.test(tool)) return ''; // Claude and Codex: mcp__trace-canvas__x, Gemini: mcp_trace-canvas_x
  let raw;
  try { raw = fs.readFileSync(dataFile(env), 'utf8'); } catch { return ''; }
  if (!raw.includes('"apStopped"') || !raw.includes(sid)) return '';
  const th = Object.values(JSON.parse(raw).threads || {}).find(t => t.apStopped && t.apStopped.session === sid && !(t.autopilot && t.autopilot.session === sid));
  return th ? `The person turned Autopilot off on the Trace Canvas line "${th.name}" (thread ${th.id}). Stop here: do not go on with this to-do or start another. Log one record with trace_log on that line saying where you stopped and what is left half done, then end your turn and wait for the person.` : '';
}

// Replies other sessions logged for this one (trace_log to): handed over once, at its next turn. A session whose
// process changes every turn (the Agent SDK) has a new messaging name each time, so a SendMessage reply misses it.
// A reply that hands over an Autopilot round carries its whole prompt (the rules are the point); others stay short.
const AUTOPILOT_PROMPT = /^Autopilot \(beta\) on the Trace Canvas line /;
// A round handed over in a dispatch note or a reply lights its switch for this session, as the prompt typed in would: a text
// that is the round's prompt (it starts with it), for the line its first line names. A reply that only quotes one, or
// names another line waiting, lit a round another session was sent (which then ran unlit, ungated).
const lightSwitch = (d, sid, text) => {
  const m = /^Autopilot \(beta\) on the Trace Canvas line ".*?" \(thread ([\w-]+)\)/.exec(String(text).trimStart()), t = m && d.threads[m[1]];
  if (t && t.autopilot && !t.autopilot.session) t.autopilot = { ...t.autopilot, session: sid, on: Date.now() };
};
export function takeReplies(sid, env = process.env, now = Date.now()) {
  const mine = c => c.to && !c.deliveredAt && sid.startsWith(c.to);
  if (!Object.values(readData(env).commits).some(mine)) return '';
  // Delivered at Stop (to a session that was working) a round's reply was marked delivered before UserPromptSubmit could
  // light its switch from it: the round ran unlit, never pushed on nor gated. It lights here.
  const got = mutate(d => Object.values(d.commits).filter(mine).sort((a, b) => a.ts - b.ts).map(c => { c.deliveredAt = now; lightSwitch(d, sid, c.body || ''); return c; }), env);
  return got.length ? `Replies other sessions left for you on Trace Canvas: ${got.map(c => `[${c.id}] ${firstLine(c.title, 160)}${c.body ? ` — ${String(c.body).replace(/\s+/g, ' ').slice(0, AUTOPILOT_PROMPT.test(c.body) ? 8000 : 600)}` : ''}`).join(' | ')}` : '';
}

// To-dos a dispatch left for this running session (src/ops.mjs): handed over when its turn ends (Stop: {decision: block}),
// so a session that was working takes them up as soon as it stops; with its next prompt when it was idle. Once only.
// A prompt that already carries them (typed into its pane, sent by another agent) clears the note. A note that hands
// over an Autopilot round lights the switch, as the prompt itself would.
const takeHanded = (sid, env, got = '') => {
  const h = (readData(env).sessions[sid] || {}).handed;
  if (!h) return '';
  mutate(d => {
    delete d.sessions[sid].handed;
    lightSwitch(d, sid, h.prompt);
  }, env);
  // ids: the line, then its to-dos. Stale when every to-do named was ticked or deleted since. Already here when the prompt
  // carries the note's opening or one of its to-dos (the line's id alone is also in a person's own question about the line).
  const todos = (h.ids || []).slice(1), d = readData(env);
  if (todos.length && todos.every(id => !d.commits[id] || d.commits[id].done)) return '';
  return got.includes(h.prompt.slice(0, 60)) || (todos.length ? todos : h.ids || []).some(id => got.includes(id)) ? '' : h.prompt;
};
// Replies other sessions left while this one worked come with it: read as soon as its turn ends, not at the person's next message.
export const handedStop = (input, env = process.env) => (input.session_id ? [takeHanded(input.session_id, env), takeReplies(input.session_id, env)].filter(Boolean).join('\n') : '');
export function promptContext(input, env = process.env) {
  if (!input.session_id || cleanPrompt(input.prompt).startsWith('/')) return '';
  const replies = [takeReplies(input.session_id, env), takeHanded(input.session_id, env, String(input.prompt || ''))].filter(Boolean).join('\n');
  return [replies, mergedNote(input.session_id, env), NUDGE.test(cleanPrompt(input.prompt)) ? '' : lineContext(input, env)].filter(Boolean).join('\n');
}
// Told once to a session whose line was merged into another (from then on it works on that line), or whose merge was undone.
function mergedNote(sid, env) {
  const s = readData(env).sessions[sid];
  if (!s || !s.mergedNote) return '';
  return mutate(d => {
    const x = d.sessions[sid], how = x.mergedNote, from = d.threads[x.mergedFrom], th = d.threads[x.thread];
    delete x.mergedNote;
    if (!th) return '';
    return how === 'undone' ? `Trace Canvas: the merge of your line was undone. You work on "${th.name}" (thread ${th.id}) again: log there; its to-dos that had moved with you are back on it.`
      : `Trace Canvas: the line you worked on${from ? ` ("${from.name}")` : ''} was merged into "${th.name}" (thread ${th.id}). From now on you work on that line: log there, and its to-dos (the open ones of your old line moved with you) are yours to read with trace_tasks.`;
  }, env);
}
function lineContext(input, env) {
  const d = readData(env), { threadId } = sessionThread(d, { id: input.session_id }, env);
  const th = threadId && d.threads[threadId];
  // The person answering an Autopilot agent that stopped to ask: the switch is still on, so it goes on after this.
  const ap = Object.values(d.threads).find(t => t.autopilot && t.autopilot.session === input.session_id);
  const apNote = ap ? ` Autopilot is still on for the line "${ap.name}" (thread ${ap.id}): if this message answers what you stopped to ask, log the answer as a decision, then go on clearing its open to-dos by the decision profile (one you cannot decide: log "Question: … [its id]" and go on) until the line is clear or only questions are left.` : '';
  if (!th) return apNote.trim();
  const open = Object.values(d.commits).filter(c => threadIdOfLocal(d, c) === th.id && c.kind === 'task' && !c.done && !(c.session && !c.highlight)).sort((a, b) => a.ts - b.ts);
  return `Trace Canvas: you work on the line "${th.name}" (thread ${th.id}). If this message gives a new goal, idea or next step worth tracking, add each one now as a to-do with trace_log (kind "task", thread "${th.id}"), one short title per item; not the request in this message, which you are doing now, nor anything you will finish in this same turn${open.length ? `, and what is already open: ${open.slice(-8).map(c => firstLine(c.title, 60)).join('; ')}` : ''}.${apNote}`;
}

/**
 * Reports and images a reply names by their full path (/… or ~/…), for the turn's record to link, so they open from
 * it: also one the agent wrote on another machine over ssh, which the hooks never saw being written (the page then
 * offers to pull it from there). At most four; a path under root (the folder the turn's changed files are listed
 * from: the repository's root, else the session's folder) is among the changed files already.
 */
export function namedReports(msg, root = '') {
  const out = [];
  for (const m of String(msg || '').matchAll(/(?<![\w/.~-])(~|\/(?:Users|home|mnt|tmp))\/[^\s`'"<>()，。；、：]+\.(?:md|markdown|txt|pdf|png|jpe?g|gif|webp|svg)\b/gi)) {
    const p = m[0];
    if (!out.includes(p) && !(root && p.startsWith(root + '/'))) out.push(p); // path-text: a path as a reply wrote it, maybe another machine's
    if (out.length === 4) break;
  }
  return out;
}

/**
 * What a turn produced, from the files it wrote (paths relative to the project, root): only those still there when it
 * ends (a check.py written and deleted again was a draft) and not ignored by git (logs, caches, builds); the ones its
 * reply names come first. Files outside the project never get here.
 */
export function outputs(files, root, msg = '') {
  const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
  const ignoredThere = f => { try { execFileSync('git', ['-C', path.dirname(f), 'check-ignore', '-q', f], { stdio: 'ignore', timeout: 5000 }); return true; } catch { return false; } }; // exits 1 (not ignored) or 128 (no repository)
  // Full paths are files under another root than the list's (see noteFile): each is checked in its own repository.
  const far = (files || []).filter(f => path.isAbsolute(f) && isFile(f) && !ignoredThere(f));
  const here = (files || []).filter(f => !path.isAbsolute(f) && isFile(path.join(root, f)));
  let ignored = '';
  // check-ignore prints the ignored ones; it exits 1 when none is, 128 outside a git repository (then nothing is ignored).
  if (here.length) try { ignored = execFileSync('git', ['-C', root, 'check-ignore', '--stdin'], { input: here.join('\n'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000 }); } catch (e) { ignored = String(e.stdout || ''); }
  const skip = new Set(ignored.split('\n').filter(Boolean)), kept = here.filter(f => !skip.has(f));
  const named = f => msg.includes(f) || msg.includes(path.basename(f));
  const all = (files || []).filter(f => kept.includes(f) || far.includes(f)); // in the order they were written
  return [...all.filter(named), ...all.filter(f => !named(f))];
}
export function turnBody(lang, msg, files, todos = []) {
  return [String(msg || '').slice(0, 1500),
    files.length ? `${tr(lang, 'filesLabel')}:\n${files.slice(0, 30).map(f => '- ' + f).join('\n')}${files.length > 30 ? `\n- … +${files.length - 30}` : ''}` : '',
    todos.length ? `${tr(lang, 'todosLabel')}:\n${todos.map(x => '- ' + x).join('\n')}` : ''].filter(Boolean).join('\n\n');
}
export function sessionBody(lang, files, commits, reason) {
  return [
    files.length ? `${tr(lang, 'filesLabel')}:\n${files.slice(0, 40).map(f => '- ' + f).join('\n')}` : '',
    commits.length ? `${tr(lang, 'commitsLabel')}:\n${commits.map(x => '- ' + x).join('\n')}` : '',
    reason ? tr(lang, 'reason', reason) : '',
  ].filter(Boolean).join('\n\n');
}

// Writes the records for one command's git events. Returns true if anything was logged.
// `made`: collects the records added, for a caller that moves them (capture), instead of comparing every key before and after.
export function logGitEvents(d, g, { info, cfg, sid, thread, state, ts, agent = AGENT, made = [] }) {
  let changed = false;
  const at = ts ? { ts } : {};
  for (const { sha, subject } of g.commits) {
    const t = thread();
    made.push(addCommit(d, { thread: t.id, kind: 'agent', title: tr(cfg.lang, 'commit', sha.slice(0, 7), subject.slice(0, 160)), agent, ...at, extra: { session: sid, gitCommit: sha, ...(g.repo ? { repo: g.repo } : {}) } }));
    if (state) state.commits.push(`${sha.slice(0, 7)} ${subject.slice(0, 100)}`);
    changed = true;
  }
  if (g.push) {
    const t = thread();
    made.push(addCommit(d, { thread: t.id, kind: 'note', title: tr(cfg.lang, 'pushed', g.push), agent, ...at, extra: { session: sid } }));
    changed = true;
  }
  if (g.pr) {
    const t = thread();
    made.push(addCommit(d, { thread: t.id, kind: 'decision', title: tr(cfg.lang, 'prOpened', g.pr.number), links: [g.pr.url], agent, ...at, extra: { session: sid } }));
    changed = true;
  }
  if (g.merge && info) {
    const src = Object.values(d.threads).find(x => x.key === `${info.repo}@${g.merge}`);
    const t = thread();
    if (src && src.id !== t.id) {
      const srcTip = lastCommit(d, src.id), tip = lastCommit(d, t.id);
      made.push(addCommit(d, { thread: t.id, kind: 'merge', title: tr(cfg.lang, 'merged', src.name), parents: [tip && tip.id, srcTip && srcTip.id].filter(Boolean), agent, ...at, extra: { session: sid, mergeOf: src.id } }));
      src.status = 'merged'; src.mergedInto = t.id;
      changed = true;
    }
  }
  return changed;
}

export async function readStdin() {
  if (process.stdin.isTTY) return '';
  let s = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) s += chunk;
  return s;
}
