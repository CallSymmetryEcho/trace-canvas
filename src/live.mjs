// Live sessions: which Claude Code sessions are running right now, what each one is doing,
// and whether it is waiting for you. One small file per session in <data dir>/live/, written
// by the hooks without the data lock (it is status, not history) and read by the server.
// Each subagent gets a file of its own (<session>.agent-<id>.json): parallel subagents start
// at the same moment, and separate files mean none of them overwrites another.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { home, jsonLine } from './store.mjs';
import { cleanPrompt, firstLine, headline } from './git-events.mjs';

export const liveDir = env => path.join(home(env), 'live');
const safe = s => String(s).replace(/[^\w.-]/g, '_');
const fileOf = (sid, env) => path.join(liveDir(env), safe(sid) + '.json');
const agentFile = (sid, id, env) => path.join(liveDir(env), `${safe(sid)}.agent-${safe(id)}.json`);
// ponytail: the newest 20 subagents per session are shown; older ones drop off the live view.
const MAX_AGENTS = 20;
// A session silent this long counts as gone (killed without SessionEnd), unless its agent's process is known:
// then it is live exactly while that process runs, so a terminal left open overnight (or a closed lid) stays on.
export const STALE_MS = 12 * 3600e3;
// A session last seen before the machine booted is gone, whatever process now holds its old pid.
// ponytail: kill(pid, 0) trusts the pid within one boot; check the process's command too if reuse ever shows up.
export const running = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// A sandbox may deny the boot time (os.uptime throws EPERM in Codex's): then only the pid is checked.
const bootedAt = () => { try { return Date.now() - os.uptime() * 1000; } catch { return 0; } };
const isLive = (s, now) => (s.pid ? (s.lastSeen || 0) > bootedAt() && running(s.pid) : now - (s.lastSeen || 0) < STALE_MS);
// Claude Code's own register of running sessions: <config>/sessions/<pid>.json with sessionId, pid, kind
// (interactive or bg) and the name other sessions message it by. It knows the pid of a session that has been
// quiet since before its live file noted one, and the real one of a --bg session (whose hooks run under a daemon).
export function claudeSessions(env = process.env) {
  const dir = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions'), out = new Map();
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => /^\d+\.json$/.test(n)); } catch {} // no live folder yet: nothing is running
  for (const n of names) { const r = readJson(path.join(dir, n)); if (r && r.sessionId && r.pid) out.set(r.sessionId, r); }
  return out;
}
const pidsFile = env => path.join(home(env), 'pids.json');
function notePid(pid, sid, env) {
  try {
    fs.mkdirSync(home(env), { recursive: true });
    const m = readJson(pidsFile(env)) || {};
    m[pid] = sid;
    const keys = Object.keys(m); // ponytail: the 500 highest pids (number keys sort by value), plenty for replies within a day
    fs.writeFileSync(pidsFile(env), JSON.stringify(Object.fromEntries(keys.slice(-500).map(k => [k, m[k]]))));
  } catch {} // bookkeeping: without it a reply sent by pid waits for that session's next turn
}
/** The session a Claude Code process is or was: its sessions/<pid>.json while it runs, else the pids the hooks noted. */
export function sessionOfPid(pid, env = process.env) {
  for (const [sid, r] of claudeSessions(env)) if (r.pid === Number(pid)) return sid;
  return (readJson(pidsFile(env)) || {})[Number(pid)] || '';
}
const RANK = { waiting: 0, working: 1, idle: 2 };
// Tools that stop and wait for the person, so the session needs you while they run.
const ASKS = new Set(['AskUserQuestion', 'ExitPlanMode']);

export function readLive(sid, env) { return readJson(fileOf(sid, env)); }
function writeJson(f, doc, env) {
  fs.mkdirSync(liveDir(env), { recursive: true });
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc));
  fs.renameSync(tmp, f);
}
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
export function dropLive(sid, env) {
  const pre = `${safe(sid)}.agent-`;
  let names = [];
  try { names = fs.readdirSync(liveDir(env)); } catch {} // no live folder: nothing to drop
  for (const n of names) if (n === `${safe(sid)}.json` || n.startsWith(pre)) { try { fs.unlinkSync(path.join(liveDir(env), n)); } catch {} } // already gone
}

// Codex sometimes ends a turn without running the Stop hook, which left sessions "working" for hours. Its rollout
// records each turn's start and end, so a working Codex session whose last turn event is an end has stopped.
// ponytail: reads the rollout's last 16 KB; a turn event further back than that leaves the status as it is.
function codexTurnOver(file) {
  let tail = '';
  try {
    const fd = fs.openSync(file, 'r'), size = fs.fstatSync(fd).size, n = Math.min(size, 16384), buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n); fs.closeSync(fd);
    tail = buf.toString('utf8');
  } catch { return false; }
  for (const line of tail.split('\n').reverse()) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    const t = o && o.type === 'event_msg' && o.payload && o.payload.type;
    if (t === 'task_started') return false;
    if (t === 'task_complete' || t === 'turn_aborted') return true;
  }
  return false;
}
// A Codex session's hooks run under its app-server daemon, which has no terminal; the terminal is the one where
// `codex resume <id>` runs, found by its command line, with its TERM_PROGRAM (ps -E). One scan, only when needed.
// ponytail: a session started as plain `codex` has no id on its command line and stays without the button.
export function codexTerminals(run = execFileSync, platform = process.platform, environ = pid => fs.readFileSync(`/proc/${pid}/environ`, 'utf8'), paneTty = paneTtyOf) {
  const m = new Map(), linux = platform === 'linux'; // Linux's ps has no -E: the environment is in /proc
  try {
    for (const l of run('ps', ['-A', ...(linux ? [] : ['-E']), '-ww', '-o', 'pid=,tty=,command='], { encoding: 'utf8', timeout: 2000, maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')) {
      const r = /^\s*(\d+)\s+(ttys?\d+|pts\/\d+)\s+(?:\S*node\s+)?\S*codex(?:\.js)?\s+resume\s+([\w-]{20,})/.exec(l); // npm's is `node …/codex`
      if (!r) continue;
      let env = l;
      if (linux) try { env = ' ' + environ(r[1]).split('\0').join(' '); } catch { env = ''; }
      const v = k => (new RegExp(`\\s${k}=(\\S+)`).exec(env) || [])[1] || '';
      r.splice(1, 1); // [line, tty, id] as before
      if (r && !m.has(r[2])) m.set(r[2], { tty: '/dev/' + r[1], term: v('TERM_PROGRAM'), ...tmuxOf({ TMUX: v('TMUX'), TMUX_PANE: v('TMUX_PANE') }, '/dev/' + r[1], paneTty) });
    }
  } catch {} // ps or /proc unreadable: sessions show without their terminal
  return m;
}
export function withCodexTerm(scan = codexTerminals) {
  let found;
  return s => {
    if (!s || s.agentKey !== 'codex' || s.tty) return s;
    const t = (found ||= scan()).get(s.id);
    // Not found: the hook's tmux pane, if any, is the daemon's, not this session's.
    return t ? { ...s, ...t, tab: '' } : s.pane ? { ...s, tmux: '', pane: '' } : s;
  };
}
// Inside tmux the tab is tmux's, not the terminal's: its server's socket and the pane, so the page can switch tmux to
// the pane and bring forward whichever terminal is attached to it (focusTmux).
// A program started from a tmux pane hands TMUX and TMUX_PANE on: iTerm2 opened from one gives them to every tab it
// opens, so those sessions looked to be in that pane and Open in terminal attached to another agent. Only a pane whose
// tty is the session's own counts.
export const tmuxBin = (has = p => fs.existsSync(p)) => ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(has) || 'tmux';
const paneTtyOf = (socket, pane) => execFileSync(tmuxBin(), ['-S', socket, 'display-message', '-p', '-t', pane, '#{pane_tty}'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
export function tmuxOf(env, tty, paneTty = paneTtyOf) {
  if (!env.TMUX || !/^%\d+$/.test(env.TMUX_PANE || '')) return { tmux: '', pane: '' };
  const socket = String(env.TMUX).split(',')[0];
  let own = ''; try { own = paneTty(socket, env.TMUX_PANE); } catch {} // not in tmux, or tmux is gone: no own pane to leave out
  return tty && own === tty ? { tmux: socket, pane: env.TMUX_PANE } : { tmux: '', pane: '' };
}
// Running sessions, the ones that need you first, then the busiest. Each carries its subagents.
export function listLive(env, now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(liveDir(env)).filter(n => n.endsWith('.json')); } catch {} // no live folder yet: nothing is running
  const agents = new Map();
  for (const n of names.filter(n => n.includes('.agent-'))) {
    const a = readJson(path.join(liveDir(env), n));
    if (a && a.session && now - (a.lastSeen || 0) < STALE_MS) { if (!agents.has(a.session)) agents.set(a.session, []); agents.get(a.session).push(a); }
  }
  const reg = claudeSessions(env);
  return names.filter(n => !n.includes('.agent-')).map(n => readJson(path.join(liveDir(env), n)))
    .map(s => { const r = s && reg.get(s.id); return r ? { ...s, pid: r.pid, kind: r.kind || '', name: r.name || '', rc: r.bridgeSessionId ? `https://claude.ai/code/${r.bridgeSessionId}` : '' } : s; })
    .filter(s => s && s.id && isLive(s, now))
    .map(s => (s.status === 'working' && (s.agentKey === 'codex' || s.agentKey === 'local') && codexTurnOver(s.transcript) ? { ...s, status: 'idle' } : s))
    .map(withCodexTerm())
    .map(s => ({ ...s, agents: (agents.get(s.id) || []).sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_AGENTS)
      // Claude Code writes the .meta.json just after SubagentStart, so a running subagent picks up its description here.
      .map(a => (a.description ? a : { ...a, description: metaOf(s.transcript, a.id).description || '' })) }))
    .sort((a, b) => (RANK[a.status] ?? 3) - (RANK[b.status] ?? 3) || b.lastSeen - a.lastSeen);
}

// A subagent's files sit next to the session transcript: <session>/subagents/agent-<id>.{meta.json,jsonl}.
const subagentPath = (transcript, id, ext) => (typeof transcript === 'string' && transcript ? path.join(transcript.replace(/\.jsonl$/, ''), 'subagents', `agent-${id}.${ext}`) : '');
const metaOf = (transcript, id) => (transcript && readJson(subagentPath(transcript, id, 'meta.json'))) || {};

// A subagent's closing words, from the tail of its transcript: its last text reply, or the
// report it handed back with SubagentHandback (which leaves SubagentStop without a message).
export function lastWords(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, n = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    for (const line of buf.toString('utf8').split('\n').reverse()) {
      let d;
      d = jsonLine(line); if (!d) continue; // the first line of the tail may be cut
      const blocks = d.type === 'assistant' && d.message && Array.isArray(d.message.content) ? d.message.content : [];
      for (const b of [...blocks].reverse()) {
        if (b.type === 'text' && String(b.text || '').trim()) return b.text;
        if (b.type === 'tool_use' && b.name === 'SubagentHandback' && b.input && b.input.message) return String(b.input.message);
      }
    }
  } catch {} finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} } // transcript unreadable: no last reply is shown; the close fails only on a descriptor already closed
  return '';
}

// SubagentStart / SubagentStop: running, then done with the first sentence of its last message.
// The description and nesting depth come from the subagent's .meta.json next to the transcript.
function updateAgent(input, env, now) {
  const sid = input.session_id, id = String(input.agent_id || '');
  if (!id) return null;
  const f = agentFile(sid, id, env);
  const prev = readJson(f) || { id, session: sid, startedAt: now, status: 'running' };
  const t = input.transcript_path, meta = metaOf(t, id);
  const a = { ...prev, lastSeen: now, type: input.agent_type || prev.type || meta.agentType || '', description: prev.description || meta.description || '', depth: meta.spawnDepth || prev.depth || 1 };
  if (input.hook_event_name === 'SubagentStop') {
    a.status = 'done'; a.finishedAt = now;
    a.last = headline(input.last_assistant_message || '') || headline(lastWords(input.agent_transcript_path || subagentPath(t, id, 'jsonl'))) || prev.last || '';
  }
  else if (prev.status !== 'done') a.status = 'running'; // a late SubagentStart never reopens a finished one
  writeJson(f, a, env);
  return a;
}

// A short line for what a tool call is doing: "Edit hook.mjs", "$ npm test", "Agent: find callers".
// MCP tools show their own name: mcp__Claude_Browser__navigate becomes "navigate".
export function activityOf(rawTool, input = {}) {
  const tool = String(rawTool || '').replace(/^mcp__.+?__/, '');
  const f = input.file_path || input.notebook_path;
  if (f) return `${tool} ${path.basename(String(f))}`;
  if (tool === 'Bash') return `$ ${firstLine(input.command, 80)}`;
  const what = input.description || input.pattern || input.url || input.query || input.prompt;
  return what ? `${tool}: ${firstLine(what, 80)}` : tool;
}

/**
 * The terminal a session runs in, so the page can bring its tab to the front: the tty of the
 * hook or the nearest ancestor that has one (the agent's), the app (TERM_PROGRAM) and, on Linux, the tab.
 * tty is '' when there is none, as for the desktop apps' sessions.
 */
export function terminalOf(env = process.env, pid = process.pid, paneTty = paneTtyOf) {
  const procs = new Map();
  try {
    for (const l of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,tty=,comm='], { encoding: 'utf8', timeout: 2000 }).split('\n')) {
      const [p, pp, t, ...c] = l.trim().split(/\s+/);
      if (p) procs.set(+p, { ppid: +pp, tty: t, comm: c.join(' ') });
    }
  } catch {} // ps failed: the terminal stays unknown and the caller falls back
  let tty = '', agent = +env.CLAUDE_PID || 0; // Claude Code names its own process; others are found by name
  for (let p = pid, n = 0; procs.has(p) && p > 1 && n < 8 && !(tty && agent); p = procs.get(p).ppid, n++) {
    const { tty: t, comm } = procs.get(p);
    if (!tty && /^(ttys?\d+|pts\/\d+)$/.test(t)) tty = '/dev/' + t;
    if (!agent && /^(claude|codex|gemini|agy)(\s|$)/i.test(path.basename(comm))) agent = p; // "claude bg-spare" for a claude --bg session
  }
  // GNOME Terminal and Konsole set no TERM_PROGRAM, but name the tab for their D-Bus interfaces (focusTab).
  const gnome = env.GNOME_TERMINAL_SCREEN, konsole = env.KONSOLE_DBUS_SESSION && [env.KONSOLE_DBUS_SERVICE, env.KONSOLE_DBUS_WINDOW, env.KONSOLE_DBUS_SESSION].join(' ');
  const term = String(env.TERM_PROGRAM || (gnome ? 'gnome-terminal' : konsole ? 'konsole' : ''));
  return { tty, term, tab: String((term === 'gnome-terminal' && gnome) || (term === 'konsole' && konsole) || ''), pid: agent, ...tmuxOf(env, tty, paneTty), tmuxChecked: true }; // pid 0: not found, the 12-hour rule applies
}

/**
 * Updates the live file for one hook event and returns it (null once the session ended).
 * working while Claude acts, waiting when it needs you, idle when its turn is done.
 * info and key come from the hook (repository, branch, thread key) when it computed them.
 */
export function updateLive(input, { info = null, key = null, env = process.env, now = Date.now(), agent = null, agentKey = null, resume = null, machine = null, terminal = null } = {}) {
  const ev = input.hook_event_name, sid = input.session_id;
  if (!sid) return null;
  if (ev === 'SessionEnd') { dropLive(sid, env); return null; }
  if (ev === 'SubagentStart' || ev === 'SubagentStop') return updateAgent(input, env, now);
  const prev = readLive(sid, env) || { id: sid, agent: 'Claude Code', startedAt: now, status: 'idle', activity: '', ts: 0 };
  const doc = { ...prev, lastSeen: now, cwd: input.cwd || prev.cwd || '', transcript: input.transcript_path || prev.transcript || '' };
  if (agent) Object.assign(doc, { agent, agentKey, resume });
  if (machine) doc.machine = machine;
  if (terminal) Object.assign(doc, terminal);
  // A session can change process every turn (the Agent SDK, Even's terminal, which also ends the session each turn and
  // so drops this file): which session each pid was, kept apart, so a message's sender (cc-socks/<pid>.sock) is still
  // found after that process is gone.
  if (doc.pid && doc.pid !== prev.pid) notePid(doc.pid, sid, env);
  if (info) Object.assign(doc, { repo: info.repo, branch: info.branch, root: info.root });
  if (key) doc.key = key;
  if (input.session_title) doc.title = String(input.session_title).slice(0, 120);
  if (input.model) doc.model = String(input.model);

  let status = null, activity = null;
  if (ev === 'SessionStart') status = 'idle';
  else if (ev === 'UserPromptSubmit') {
    status = 'working';
    const p = cleanPrompt(input.prompt);
    if (p) { activity = firstLine(p, 120); if (!p.startsWith('/')) doc.prompt = activity; }
  } else if (ev === 'PreToolUse') {
    status = ASKS.has(input.tool_name) ? 'waiting' : 'working';
    activity = activityOf(input.tool_name, input.tool_input || {});
  } else if (ev === 'PostToolUse') status = 'working';
  else if (ev === 'Notification') {
    // permission prompts and MCP questions need you; idle_prompt and auth_success change nothing.
    if (input.notification_type === 'permission_prompt' || input.notification_type === 'elicitation_dialog') {
      status = 'waiting';
      activity = firstLine(input.message, 120);
    }
  } else if (ev === 'Stop') { status = 'idle'; activity = headline(input.last_assistant_message || '') || ''; }

  // Async hooks of one session can finish out of order; an older event never replaces a newer status.
  if (status && now >= (prev.ts || 0)) { doc.status = status; doc.ts = now; if (activity !== null) doc.activity = activity; }
  writeJson(fileOf(sid, env), doc, env);
  return doc;
}

// The systemd service a process runs in (Linux), from its cgroup: { name, user } or null.
export function systemdUnit(pid, read = f => fs.readFileSync(f, 'utf8')) {
  let cg = '';
  try { cg = read(`/proc/${pid}/cgroup`); } catch { return null; }
  const parts = (cg.split('\n').find(l => l.startsWith('0::')) || cg.split('\n')[0] || '').split('/');
  const name = [...parts].reverse().find(x => x.endsWith('.service') && !/^user@\d+\.service$/.test(x));
  return name ? { name, user: parts.some(x => /^user@\d+\.service$/.test(x)) } : null;
}
