// The coding agents Trace Canvas works with, and how each one's hook events map onto the Claude
// Code shape the rest of the code reads. Codex hooks are nearly Claude's (no Notification event:
// a PermissionRequest is what "needs you" looks like); Gemini CLI names its events differently.
// Tools are recognised by the shape of their input, since each CLI names them its own way.
import { execFile, execFileSync, spawn } from 'node:child_process';

// Opens an address in the person's browser. Resolves to '' once the opener has started, else to why it did not
// (no xdg-open on a server, say), so the caller can say so instead of "opened".
export function openBrowser(url, platform = process.platform, run = spawn) {
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  return new Promise(done => {
    try {
      const c = run(cmd, platform === 'win32' ? ['/c', 'start', '', url] : [url], { stdio: 'ignore', detached: true });
      c.once('error', e => done(`${cmd}: ${e.code || e.message}`)); c.once('spawn', () => { c.unref(); done(''); });
    } catch (e) { done(`${cmd}: ${e.message}`); }
  });
}
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { dataFile, mutate, readConfig } from './store.mjs';
import { listLive, terminalOf, tmuxBin } from './live.mjs';

export const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`; // POSIX shell quoting
// A session id as the agents make them (uuids, names of letters, digits, - _ .). An id from synced or imported data is
// someone else's text: one that is not like this goes into a command quoted, and is never part of a tmux name.
export const plainId = s => /^\w[\w.-]{0,127}$/.test(String(s));
const sid = id => plainId(id) ? id : q(id);
export const tmuxName = id => `tc-${String(id).replace(/[^\w-]/g, '').slice(0, 40)}`;

// No prototype: a key from data ("constructor", "toString") finds nothing, where it found Object's own and the lookup
// went on to call .resume or .name on it (the session list threw for every page).
export const AGENTS = Object.assign(Object.create(null), {
  // remote: Remote Control on, named after the line, so the session shows in the Claude app (▶ Start).
  // wake: resume the session with a first message (Dispatch). f: the model and effort flags (runFlags), '' for the agent's own.
  claude: { name: 'Claude Code', resume: id => `claude --resume ${sid(id)}`, wake: (id, p, name = '', f = '') => `claude --resume ${sid(id)} ${f}${name ? `--remote-control=${q(name)} ` : ''}${q(p)}`, launch: (p, f = '') => `claude ${f}${q(p)}`, remote: (name, p, f = '') => `claude ${f}--remote-control=${q(name)} ${q(p)}`,
    flags: { model: m => `--model ${q(m)}`, effort: e => `--effort ${q(e)}` } },
  codex: { name: 'Codex', resume: id => `codex resume ${sid(id)}`, wake: (id, p, name = '', f = '') => `codex resume ${f}${sid(id)} ${q(p)}`, launch: (p, f = '') => `codex ${f}${q(p)}`,
    flags: { model: m => `-m ${q(m)}`, effort: e => `-c ${q(`model_reasoning_effort=${e}`)}` } },
  // ponytail: Gemini's resume flag is unverified until a current gemini-cli is installed. It has no effort setting.
  gemini: { name: 'Gemini CLI', resume: id => `gemini --resume ${sid(id)}`, wake: (id, p, name = '', f = '') => `gemini --resume ${sid(id)} ${f}-i ${q(p)}`, launch: (p, f = '') => `gemini ${f}-i ${q(p)}`,
    flags: { model: m => `-m ${q(m)}` } },
  // Antigravity CLI (agy, 1.5): its conversation id is the session id.
  // Grok Build (grok, 1.0): it runs Claude Code's own hooks and MCP config (its Claude compatibility, on by default), so it
  // needs no setup of its own; a hook knows it by GROK_SESSION_ID, the tools by their parent process (grokCalls).
  grok: { name: 'Grok Build', resume: id => `grok -r ${sid(id)}`, wake: (id, p, name = '', f = '') => `grok -r ${sid(id)} ${f}${q(p)}`, launch: (p, f = '') => `grok ${f}${q(p)}`,
    flags: { model: m => `-m ${q(m)}`, effort: e => `--reasoning-effort ${q(e)}` } },
  agy: { name: 'Antigravity', resume: id => `agy --conversation ${sid(id)}`, wake: (id, p, name = '', f = '') => `agy --conversation ${sid(id)} ${f}-i ${q(p)}`, launch: (p, f = '') => `agy ${f}-i ${q(p)}`,
    flags: { model: m => `--model ${q(m)}`, effort: e => `--effort ${q(e)}` } },
  // The model on this machine (src/local.mjs): Codex with a home of its own, run to the end of the prompt and not kept
  // open, so the model server can stop. No model or effort flag: which model it is lives in the local config only.
  local: { name: 'Local model', resume: id => `trace-canvas local --resume ${sid(id)}`, wake: (id, p, name = '', f = '') => `trace-canvas local ${f}--resume ${sid(id)} ${q(p)}`, launch: (p, f = '') => `trace-canvas local ${f}${q(p)}`, flags: {} },
});
/**
 * The flags that start or resume an agent on a model and effort ('' for neither, each followed by a space). One the
 * agent's program has no flag for throws, so a dispatch asked for it never runs on the agent's default unnoticed.
 */
export function runFlags(key, { model = '', effort = '' } = {}) {
  const ag = agentOf(key), out = [];
  for (const [what, v] of [['model', model], ['effort', effort]]) {
    if (!v) continue;
    if (!/^[\w.:/\[\]-]{1,80}$/.test(v)) throw new Error(`"${String(v).slice(0, 40)}" is not a ${what} name`);
    if (!ag.flags[what]) throw new Error(`${ag.name} cannot be started with ${what === 'effort' ? 'an' : 'a'} ${what} of its own: leave out --${what} for it`);
    out.push(`${ag.flags[what](v)} `);
  }
  return out.join('');
}
export const agentOf = key => AGENTS[key] || AGENTS.claude;
// AppleScript that runs cmd in a new Terminal window and brings it forward (macOS, "Open in Terminal").
const asText = cmd => `"${String(cmd).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
export const terminalScript = cmd => `tell application "Terminal"\n  do script ${asText(cmd)}\n  activate\nend tell`;
// iTerm2 opens a new tab in its front window (a window when it has none), so agents do not pile up as windows.
export const itermScript = cmd => `tell application "iTerm"\n  activate\n  if (count of windows) = 0 then\n    create window with default profile\n  else\n    tell current window to create tab with default profile\n  end if\n  tell current session of current window to write text ${asText(cmd)}\nend tell`;
// Which macOS terminal opens agents: the one chosen (trace-canvas terminal iterm|terminal), else iTerm2 when installed.
export const macTerminal = (env = process.env, has = p => fs.existsSync(p)) => {
  const pick = env.TRACE_CANVAS_TERMINAL || readConfig(env).terminal;
  if (pick === 'iterm' || pick === 'terminal') return pick;
  return ['/Applications/iTerm.app', path.join(env.HOME || '', 'Applications', 'iTerm.app')].some(has) ? 'iterm' : 'terminal';
};

// The desktop session's display, for a server started over ssh, which has none: borrowed from the desktop shell's own
// environment (this user's processes only). env itself when it has a display; null when there is no desktop.
// What a running Claude Code puts in its children's environment to say who they are. An agent opened from inside one
// (dispatch run by an agent: gnome-terminal --tab hands the new tab the caller's environment) would think itself that
// session's child: no session file, unreachable by messages, the hooks taking it for the caller. Settings a person
// sets (CLAUDE_CONFIG_DIR, CLAUDE_CODE_USE_BEDROCK…) are kept. TMUX and TMUX_PANE too: a terminal opened from a tmux
// pane would hand them to every tab, which then looked to be in that pane (tmuxOf). TRACE_CANVAS_THREAD is the caller's
// line: a session resumed by a dispatch run from an agent would bind itself to that line (a new one names its own line
// in its command). TERM_PROGRAM is the caller's terminal (tmux), not the new tab's.
const SESSION_VAR = /^(TMUX|TMUX_PANE|TERM_PROGRAM|TERM_PROGRAM_VERSION|TRACE_CANVAS_THREAD|TRACE_CANVAS_TODO|CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(SESSION_\w+|CHILD_\w+|ENTRYPOINT|EXECPATH|MESSAGING_\w+|BRIDGE_\w+|SSE_PORT))$/;
export const agentEnv = env => Object.fromEntries(Object.entries(env).filter(([k]) => !SESSION_VAR.test(k)));
/**
 * Starts an agent's own program (claude, codex, gemini, agy, or a shell that runs one). The one way to do it: the
 * caller's own session variables never go along (agentEnv), so the new agent is not taken for the caller's child, its
 * terminal or its line. extra: what the new agent is meant to get (its line). test/agents.test.mjs fails on a start that goes round this.
 */
export function spawnAgent(file, args, { env = process.env, extra = {}, ...opts } = {}, start = spawn) {
  return start(file, args, { ...opts, env: { ...agentEnv(env), ...extra } });
}
function desktopEnv(env) {
  env = agentEnv(env);
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return env;
  const KEEP = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'];
  for (const pid of fs.existsSync('/proc') ? fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)) : []) {
    try {
      if (fs.statSync(`/proc/${pid}`).uid !== process.getuid() || !/^(plasmashell|gnome-shell|kwin_x11|kwin_wayland|xfce4-session|cinnamon|mate-session|sway|Hyprland)$/.test(fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim())) continue;
      const vars = Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      if (vars.DISPLAY || vars.WAYLAND_DISPLAY) return { ...env, ...Object.fromEntries(KEEP.filter(k => vars[k]).map(k => [k, vars[k]])) };
    } catch {} // a process that ended meanwhile or is not ours to read: the next one
  }
  return null;
}
const which = (name, env) => (env.PATH || '').split(path.delimiter).map(d => path.join(d, name)).find(p => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } });

// macOS types cmd into the terminal, and a typed line stops at 1024 bytes (the tty's MAX_CANON): an Autopilot or
// dispatch prompt was cut off mid-sentence. A longer cmd goes into a one-off script (only this user can read it) that
// deletes itself and runs cmd in the same shell, and the short line that sources it is what gets typed.
export function typeable(cmd, dir = os.tmpdir()) {
  if (Buffer.byteLength(String(cmd)) < 1000) return cmd;
  const file = path.join(dir, `trace-canvas-${crypto.randomUUID()}.sh`);
  fs.writeFileSync(file, `rm -f ${q(file)}\n${cmd}\n`, { mode: 0o600, flag: 'wx' });
  return `. ${q(file)}`;
}
/**
 * How to run cmd in a new terminal window ("Open in Terminal", ▶ Start, dispatch): [program, args, env], or null when
 * this machine has no terminal to open. macOS: Terminal. Linux: $TERMINAL, then the usual ones, on the desktop's
 * display; the window stays open in a login shell once cmd is done. Going to an existing tab is macOS only.
 */
// GNOME Terminal puts --tab in the window of $GNOME_TERMINAL_SCREEN, and without it opens a new window: the page server
// (systemd) has none, and an agent dispatching from its own tab has its own window's. The tab of the agent session in
// GNOME Terminal that was active last, while it still runs (a screen that is gone opens nothing, and says so only on
// stderr), so every agent opens in that one window. '' when none runs there.
export function agentScreen(env = process.env) {
  const alive = pid => { try { return !!pid && process.kill(pid, 0); } catch { return false; } };
  let live = [];
  try { live = listLive(env); } catch {} // live sessions unreadable: the terminal is chosen without them
  const s = live.filter(s => s.term === 'gnome-terminal' && /^\/org\/gnome\/Terminal\/screen\//.test(s.tab || '') && alive(s.pid)).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))[0];
  return s ? s.tab : '';
}
// platform: this machine's, or the one named in TRACE_CANVAS_PLATFORM, so each platform's branch is tested on every
// machine with a stand-in terminal (the Linux one used to be skipped on a Mac and the Mac one on Linux).
export function terminalCommand(cmd, env = process.env, platform = env.TRACE_CANVAS_PLATFORM || process.platform, screen = null) {
  if (platform === 'darwin') return ['osascript', ['-e', (macTerminal(env) === 'iterm' ? itermScript : terminalScript)(typeable(cmd))], agentEnv(env)];
  if (platform !== 'linux') return null;
  const shown = desktopEnv(env);
  const term = shown && [env.TERMINAL, 'x-terminal-emulator', 'konsole', 'gnome-terminal', 'xfce4-terminal', 'kitty', 'alacritty', 'wezterm', 'xterm'].filter(Boolean).map(t => [path.basename(t), which(t, env) || (path.isAbsolute(t) && t)]).find(([, p]) => p);
  if (!term) return null;
  // x-terminal-emulator is a symlink (Debian/Ubuntu: gnome-terminal.wrapper, which turns -e into --wait, a new window
  // each time): go by what it points to, and run that terminal itself so its new-tab flag applies.
  let real = term[0];
  try { real = path.basename(fs.realpathSync(term[1])).replace(/\.(wrapper|real)$/, ''); } catch {} // not a link: the name as given
  if (real !== term[0] && which(real, env)) term[0] = real, term[1] = which(real, env);
  if (term[0] === 'gnome-terminal') { const sc = screen ?? agentScreen(env); if (sc) shown.GNOME_TERMINAL_SCREEN = sc; }
  const sh = env.SHELL || '/bin/sh', run = [sh, '-lc', `${cmd}; exec ${q(sh)} -l`];
  // A new tab where the terminal has a flag for it; a new window everywhere else.
  const lead = { konsole: ['--new-tab', '-e'], 'gnome-terminal': ['--tab', '--'], 'xfce4-terminal': ['--tab', '-x'], wezterm: ['start', '--'] }[term[0]] || ['-e'];
  return [term[1], [...lead, ...run], shown];
}
/**
 * Runs cmd in a new terminal window. Resolves to null once the window is open, or to why it is not.
 * macOS waits for Terminal's answer: an Automation prompt left unanswered times out after 2 minutes, and a
 * denied one (error -1743) fails at once, so nobody is told an agent started when no window opened.
 */
export function openTerminal(cmd, env = process.env) {
  const t = terminalCommand(cmd, env);
  if (!t) return Promise.resolve('no terminal to open on this machine');
  if (t[0] === 'osascript') return new Promise(done => execFile(t[0], t[1], { env: t[2], timeout: 150e3 }, (err, out, errOut) => {
    if (!err) return done(null);
    const why = String(errOut || err.message).trim();
    done(/-1743|not allowed|Not authorized/i.test(why) ? `macOS did not allow this app to control the terminal (System Settings → Privacy & Security → Automation): ${why}`
      : /-1712|timed out/i.test(why) || err.killed ? `Terminal did not answer in time; an Automation prompt may be waiting for an answer: ${why}` : why);
  }));
  return startProbe(t[0], t[1], { env: t[2] }).then(r => (r.started ? null : r.why));
}
/**
 * Starts a program and says whether it really started: { started, why, pid }. Not started: it could not be run, or it
 * ended with an error within `wait` ms (a terminal with no display, a wrong flag); its last error line is the why.
 * A launcher that ends cleanly at once (gnome-terminal hands the tab to its server) has started. stay: a program meant
 * to keep running (an agent) that ends within `wait`, even cleanly, has not.
 */
export function startProbe(file, args, opts = {}, { wait = 1000, stay = false } = {}) {
  return new Promise(done => {
    let err = '', over = false;
    const end = r => { if (over) return; over = true; clearTimeout(timer); try { c.stderr.destroy(); c.unref(); } catch {} done(r); }; // already closed
    const c = spawn(file, args, { ...opts, stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    const timer = setTimeout(() => end({ started: true, why: '', pid: c.pid }), wait);
    c.stderr.on('data', b => { err = (err + b).slice(-2000); });
    c.on('error', e => end({ started: false, why: e.message }));
    c.on('exit', (code, sig) => end(code === 0 && !stay ? { started: true, why: '', pid: c.pid }
      : { started: false, why: err.trim().split('\n').pop() || (code === 0 ? `it ended at once` : `it ended at once with ${sig || `exit code ${code}`}`) }));
  });
}
// A command run on another machine over ssh, in its login shell. A login shell that is not interactive skips .zshrc
// and .bashrc, where ~/.local/bin (claude's and codex's own installers) is usually put on PATH, so it is put first here.
// A machine as ssh takes it: a host or user@host. Names reach here from synced data (a session's machine) and from callers
// (a to-do's `on`, trace_log's `on`), and go into ssh commands: anything else (`x; rm …`, `-oProxyCommand=…`) is refused.
// Where agents' own installers put them, which a login shell that is not interactive may not have on its PATH: claude's
// and codex's (~/.local/bin), agy's (~/.gemini/bin), Homebrew's on a Mac. Put first for commands run over ssh.
const AGENT_PATH = 'PATH="$HOME/.local/bin:$HOME/.gemini/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ';
export const isMachine = m => /^[A-Za-z0-9_][\w.@-]*$/.test(String(m || ''));
const badMachine = m => `"${String(m).slice(0, 60)}" is not a machine name`;
export const remote = (machine, cmd) => { if (!isMachine(machine)) throw new Error(badMachine(machine)); return remoteCmd(machine, cmd); };
const remoteCmd = (machine, cmd) => `ssh -t ${machine} ${q(`exec "$SHELL" -lc ${q(`${AGENT_PATH}${cmd}`)}`)}`;
// Resuming another machine's session from here: over ssh, in tmux session tc-<id> there, so it keeps going when this
// window closes or the network drops. A tmux session of that name (a dispatch started it, or an earlier resume) is
// attached to instead of running the session twice. No tmux there: the plain resume over ssh. tmux runs the command
// with the PATH this login shell hands a new tmux server (or the one the person's own tmux already has).
export const resumeThere = (machine, cmd, id) => remote(machine, `if command -v tmux >/dev/null; then exec tmux new-session -A -s ${tmuxName(String(id).slice(0, 8))} ${q(cmd)}; else ${cmd}; fi`);
// Opening another machine's session that runs in tmux: its pane (the hook notes it; for an older record, the pane with
// its tty), shown and attached over ssh. '' when it is not in tmux.
export function tmuxAttach(s) {
  if (!s.machine || !(s.pane || (s.term === 'tmux' && /^\/dev\/(pts\/|ttys?)\d+$/.test(s.tty || '')))) return '';
  if ((s.pane && !/^%\d+$/.test(s.pane)) || /[\u0000-\u001f\u007f]/.test(s.tmux || '')) return ''; // another machine's live output: a pane id, a socket path
  const t = s.tmux ? `tmux -S ${q(s.tmux)}` : 'tmux';
  const tty = /^\/dev\/(pts\/|ttys?)\d+$/.test(s.tty || '') ? s.tty : '';
  const find = s.pane ? q(s.pane) : `"$(${t} list-panes -a -F '#{pane_tty} #{pane_id}' | awk '$1=="${s.tty}"{print $2}')"`;
  // The pane must still be the session's (its tty): a pane number is reused after tmux restarts, and one inherited
  // from an outer tmux (tmuxOf) belongs to another program.
  const own = s.pane && tty ? ` && [ "$(${t} display-message -p -t "$p" '#{pane_tty}')" = ${q(tty)} ]` : '';
  return remote(s.machine, `p=${find}; [ -n "$p" ] && ${t} has-session -t "$p" 2>/dev/null${own} || { echo 'It does not run in tmux any more (its pane is gone or is another program).'; exit 1; }; ${t} select-window -t "$p"; ${t} select-pane -t "$p"; exec ${t} attach -t "$p"`);
}
// An agent for another machine runs there in a detached tmux session, so it keeps going when this window closes or
// the network drops; ssh only starts it. Resolves '' when started, 'exists' when that tmux session is already there,
// 'no-tmux' when the machine has none, or the error.
// tmux starts a session even when its command dies at once (not found, a folder gone), so the pane is kept for 3 s and
// looked at: dead, its last lines are the error and the session goes.
// The tmux server a new-session starts keeps the fds it was handed: zsh holds a copy of stderr on fd 6 (the ssh
// channel), so ssh waited for the agent to end and timed out after 30 s with the agent running. Fds 3-9 are closed.
export function startDetached({ machine, name, cmd }, run = execFile, wait = 3) {
  if (machine && !isMachine(machine)) return Promise.resolve(badMachine(machine));
  const n = q(name);
  const script = `command -v tmux >/dev/null || exit 3; tmux has-session -t ${n} 2>/dev/null && exit 4; `
    + `tmux new-session -d -s ${n} ${q(`exec "$SHELL" -lc ${q(`${AGENT_PATH}${cmd}`)}`)} \\; set-option -t ${n} remain-on-exit on 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-; sleep ${wait}; `
    + `if [ "$(tmux display-message -p -t ${n} '#{pane_dead}')" = 1 ]; then tmux capture-pane -p -S -200 -t ${n} | grep -v -e '^[[:space:]]*$' -e '^Pane is dead' | tail -5; tmux kill-session -t ${n}; exit 5; fi; tmux set-option -t ${n} remain-on-exit off`;
  // No machine: this one, from a login shell (the page server's own PATH often lacks tmux), without the caller's own session variables.
  const [file, args, opts] = machine ? ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', machine, `exec "$SHELL" -lc ${q(script)}`], {}] : [process.env.SHELL || '/bin/sh', ['-lc', script], { env: agentEnv(process.env) }];
  return new Promise(done => run(file, args, { timeout: 30e3, ...opts }, (err, out, errOut) => {
    if (!err) return done('');
    done(err.code === 3 ? 'no-tmux' : err.code === 4 ? 'exists' : err.code === 5 ? `the agent stopped at once${machine ? ` on ${machine}` : ''}: ${String(out).trim().split('\n').join(' / ')}`
      // Not err.message: it is the whole command, kilobytes of it.
      : String(errOut || '').trim() || (err.killed ? `no answer in 30 s${machine ? ` from ${machine}` : ''}` : machine && err.code === 255 ? `${machine} could not be reached over ssh` : `${machine ? 'ssh' : 'tmux'} exited ${err.code}`));
  }));
}
/** Opens what a dispatch or Autopilot row needs. With row.tmux (another machine): starts it there in tmux, then opens
 * a window attached to it, which may fail without failing the row; no tmux there: the plain ssh -t window, as before. */
export async function launchRow(r, { open = openTerminal, start = startDetached, detach = () => readConfig().detach || !terminalCommand('') } = {}) {
  // On this machine the agent opens in a terminal tab, where the person sees it, unless they chose the background
  // (More → New agents: in the background) or no terminal can open here (no desktop, a server).
  if (!r.tmux || (!r.tmux.machine && !detach())) return { failed: await open(r.command) };
  const s = await start(r.tmux);
  if (s === 'no-tmux') return { failed: await open(r.command), noTmux: true };
  if (s && s !== 'exists') return { failed: s };
  const watch = await open(r.tmux.attach);
  return { detached: true, ...(s ? { already: true } : {}), ...(watch ? { noWatch: watch } : {}) };
}
/**
 * Types a prompt into an idle session's tmux pane and presses Enter, here or on another machine over ssh: it starts on it
 * at once, with nobody at the keyboard. Only while the pane is still the session's own (its tty). The caller sends
 * idle sessions only: Enter in a session that waits at a permission prompt would answer the prompt.
 */
export function typeInto({ machine = '', socket = '', pane = '', tty = '' }, text, exec = execFile) {
  if (!/^%\d+$/.test(pane) || !tty || (machine && !isMachine(machine))) return Promise.resolve(false);
  const t = `${machine ? 'tmux' : q(tmuxBin())}${socket ? ` -S ${q(socket)}` : ''}`, p = q(pane);
  // One line of plain text is typed, then Enter: a control character in it would be a keypress (Ctrl-C, Escape). tmux
  // takes a `;` that ends the argument as its own command separator (and eats a backslash before it): a space follows it.
  text = String(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/;$/, '; ');
  const script = `[ "$(${t} display-message -p -t ${p} '#{pane_tty}')" = ${q(tty)} ] || exit 1; [ "$(${t} display-message -p -t ${p} '#{pane_in_mode}')" = 1 ] && ${t} send-keys -t ${p} -X cancel; ${t} send-keys -t ${p} -l -- ${q(text)} && sleep 1 && ${t} send-keys -t ${p} Enter`;
  const [file, args] = machine ? ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', machine, `exec "$SHELL" -lc ${q(script)}`]] : ['/bin/sh', ['-c', script]];
  return new Promise(done => exec(file, args, { timeout: 20e3 }, err => done(!err)));
}
/** Leaves to-dos on a running session (`handed`): its Stop hook, or its next prompt, hands them over. A note already
 * waiting (an earlier dispatch, another of its lines) is added to, not replaced. ids: the line, then its to-dos. */
export function noteHanded(s, prompt, ids) {
  const was = s.handed;
  s.handed = { prompt: was && !was.prompt.includes(prompt) ? `${was.prompt}\n${prompt}` : prompt, ids: [...new Set([...ids, ...((was && was.ids) || [])])], at: Date.now() };
}
/** What a dispatch or Autopilot row needs done: typed into the idle session's tmux pane (row.pane), else its window opened. */
export async function deliverRow(r, opts = {}) {
  const res = await deliver(r, opts);
  // A hand-over counts once the agent runs (H2). One that did not start leaves its to-dos as they were, so the next
  // dispatch offers them again instead of taking them for the agent's.
  if (res.failed && r.assigned) mutate(d => { for (const id of r.assigned) if (d.commits[id] && d.commits[id].assignee === r.agent) delete d.commits[id].assignee; });
  return res;
}
async function deliver(r, { type = typeInto, ...deps } = {}) {
  // A command the system refuses to run at all (E2BIG: an argument past 128 KB) is this row's failure, not the end of the run:
  // the rows after it are still delivered.
  try {
    if (r.pane && await type(r.pane, r.prompt)) return { woken: true, started: true, why: '' };
    if (!r.command || r.action === 'busy') return {};
    // One shape for every way of starting: started (it really runs: the window opened, the tmux session is up), and why not.
    const res = await launchRow(r, deps);
    // Resumed, but its tmux session was already there: the prompt rode on the resume command and never reached it. Here, a
    // note is left on it, handed over when its turn ends or with its next prompt; on another machine, it is said plainly.
    if (res.already && r.action === 'resume' && r.session && r.prompt) {
      const noted = !(r.tmux && r.tmux.machine) && mutate(d => { const s = d.sessions && d.sessions[r.session.id]; if (!s) return false; noteHanded(s, r.prompt, [r.thread.id, ...r.todos.map(c => c.id)]); return true; });
      return { ...res, started: true, why: '', undelivered: true, ...(noted ? { noted: true } : {}) };
    }
    return { ...res, started: !res.failed, why: res.failed || '' };
  } catch (e) { const why = String(e.code || e.message || e); return { failed: why, started: false, why }; }
}
// tmux is often not on the page server's PATH (a login item, a systemd service).
// A process's environment: /proc on Linux, ps -E on a Mac (values cut at the first space, enough for these keys).
async function envOf(pid) {
  try { return Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])); } catch {} // not Linux, or the process is gone: undefined, and the caller copes
  if (process.platform !== 'darwin') return {}; // ps -E is macOS's; elsewhere /proc was the way
  return Object.fromEntries(((await run('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)])) || '').split(/\s+/).filter(w => /^[A-Z_][A-Z0-9_]*=/.test(w)).map(w => [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)]));
}
/**
 * Go to a session that runs in tmux: tmux shows its pane, then the terminal tab attached to that tmux session comes
 * forward (found from the tmux client's own environment, so iTerm2, Terminal, GNOME Terminal or Konsole). With no
 * terminal attached, a new tab attaches to it. false when the pane is gone.
 */
export async function focusTmux({ socket, pane, tty = '' }, { exec = run, open = openTerminal, env = envOf, focus = focusTab } = {}) {
  const t = (...a) => exec(tmuxBin(), ['-S', socket, ...a]);
  const [ses, own] = ((await t('display-message', '-p', '-t', pane, '#{session_name}\t#{pane_tty}')) || '').trim().split('\t');
  if (!ses || (tty && own !== tty)) return false; // the pane is now another program's (tmuxAttach)
  await t('select-window', '-t', pane);
  await t('select-pane', '-t', pane);
  for (const l of ((await t('list-clients', '-t', ses, '-F', '#{client_tty}\t#{client_pid}')) || '').split('\n').filter(Boolean)) {
    const [tty, pid] = l.split('\t'), e = await env(pid);
    const term = e.TERM_PROGRAM || (e.GNOME_TERMINAL_SCREEN ? 'gnome-terminal' : e.KONSOLE_DBUS_SESSION ? 'konsole' : '');
    const tab = term === 'gnome-terminal' ? e.GNOME_TERMINAL_SCREEN || '' : term === 'konsole' ? [e.KONSOLE_DBUS_SERVICE, e.KONSOLE_DBUS_WINDOW, e.KONSOLE_DBUS_SESSION].join(' ') : '';
    if (await focus({ tty, term, tab })) return true;
  }
  return !(await open(`${q(tmuxBin())} -S ${q(socket)} attach -t ${q(ses)}`));
}
// AppleScript that brings the Terminal or iTerm2 tab with this tty to the front and prints "ok",
// or nothing when no tab has it (Go to the terminal). null for other terminals.
export function focusScript({ tty = '', term = '' } = {}) {
  if (!/^\/dev\/ttys\d+$/.test(tty)) return null;
  if (term === 'Apple_Terminal') return `tell application "Terminal"\n  repeat with w in windows\n    repeat with t in tabs of w\n      if tty of t is "${tty}" then\n        set selected of t to true\n        set index of w to 1\n        activate\n        return "ok"\n      end if\n    end repeat\n  end repeat\nend tell`;
  if (term === 'iTerm.app') return `tell application "iTerm2"\n  repeat with w in windows\n    repeat with t in tabs of w\n      repeat with s in sessions of t\n        if tty of s is "${tty}" then\n          tell w to select\n          tell t to select\n          tell s to select\n          activate\n          return "ok"\n        end if\n      end repeat\n    end repeat\n  end repeat\nend tell`;
  return null;
}
// With the desktop's display: the page server runs as a service, without DISPLAY, so wmctrl could not reach the X server
// and a Konsole tab was selected while its window stayed behind the browser.
let shown;
const run = (file, args) => new Promise(done => execFile(file, args, { timeout: 5000, env: (shown ??= desktopEnv(process.env) || process.env) }, (err, out) => done(err ? null : String(out))));
const dbus = (dest, obj, method, ...args) => run('gdbus', ['call', '--session', '--dest', dest, '--object-path', obj, '--method', method, ...args]);
const SEARCH = ['org.gnome.Terminal', '/org/gnome/Terminal/SearchProvider', 'org.gnome.Shell.SearchProvider2.'];
/**
 * Go to the terminal: brings a live session's tab to the front; true when it did. On a Mac the Terminal or iTerm2
 * tab with its tty. On Linux the GNOME Terminal or Konsole tab terminalOf noted, selected over D-Bus; KDE does not
 * let an app raise itself over another (focus-stealing prevention), so wmctrl raises the window (X11).
 * ponytail: with several GNOME Terminal windows open only the tab is selected (its window asks for attention);
 * Konsole's /Windows/N is taken to be its /konsole/MainWindow_N; Wayland raises nothing past what the app does.
 */
export async function focusTab({ tty = '', term = '', tab = '', tmux = '', pane = '' } = {}) {
  if (tmux && pane) return focusTmux({ socket: tmux, pane, tty });
  const script = focusScript({ tty, term });
  if (script) return (await run('osascript', ['-e', script]) || '').trim() === 'ok';
  if (term === 'gnome-terminal') {
    const id = tab.replace('/org/gnome/Terminal/screen/', '').replace(/_/g, '-');
    // Its search provider knows each tab by this id: no result means the tab is closed.
    if (!/^[0-9a-f-]{36}$/.test(id) || !/'id'/.test(await dbus(SEARCH[0], SEARCH[1], SEARCH[2] + 'GetResultMetas', `['${id}']`) || '')) return false;
    await dbus(SEARCH[0], SEARCH[1], SEARCH[2] + 'ActivateResult', id, '[]', '0');
    const wins = (await run('wmctrl', ['-lx']) || '').split('\n').filter(l => /\sgnome-terminal-server\./.test(l));
    if (wins.length === 1) await run('wmctrl', ['-i', '-a', wins[0].split(/\s/)[0]]);
    return true;
  }
  const [svc, win, ses] = tab.split(' ');
  if (term !== 'konsole' || !/^(:\d+\.\d+|org\.kde\.konsole[\w.-]*)$/.test(svc) || !/^\/Windows\/\d+$/.test(win) || !/^\/Sessions\/\d+$/.test(ses)) return false;
  if (await dbus(svc, ses, 'org.kde.konsole.Session.title', '0') == null) return false; // the tab, or Konsole, is closed
  await dbus(svc, win, 'org.kde.konsole.Window.setCurrentSession', ses.slice('/Sessions/'.length));
  const wid = / (\d+),\)/.exec(await dbus(svc, '/konsole/MainWindow_' + win.slice('/Windows/'.length), 'org.kde.KMainWindow.winId') || '');
  if (wid) await run('wmctrl', ['-i', '-a', '0x' + Number(wid[1]).toString(16)]);
  return true;
}
// Which agent the current process serves: set in each CLI's MCP config; Claude Code needs none.
export const agentKey = (env = process.env) => (AGENTS[env.TRACE_CANVAS_AGENT] ? env.TRACE_CANVAS_AGENT : 'claude');
/** Whether a hook payload and its environment are Grok Build's: it runs Claude Code's hook command as written, with no --agent. */
export const isGrokHook = (payload, env = process.env) => !!env.GROK_SESSION_ID || !!(payload && payload.workspaceRoot && payload.sessionId && /^[a-z_]+$/.test(String(payload.hookEventName || '')));
/** Whether this process (an MCP server from Claude's config, which names no agent) was started by Grok Build. */
export function grokCalls(pid = process.ppid) {
  try {
    for (let i = 0; i < 4 && pid > 1; i++) {
      const [, ppid, comm] = /^\s*(\d+)\s+(.*)/.exec(execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })) || [];
      if (!ppid) break;
      if (/(^|\/)grok$/.test(comm.trim())) return true;
      pid = Number(ppid);
    }
  } catch {} // ps failed: taken as Claude Code's
  return false;
}

const GEMINI_EVENTS = { BeforeAgent: 'UserPromptSubmit', AfterAgent: 'Stop', BeforeTool: 'PreToolUse', AfterTool: 'PostToolUse' };
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

// ["bash", "-lc", "git commit …"] → "git commit …"; a string stays as it is.
function commandOf(c) {
  if (!Array.isArray(c)) return String(c);
  const i = c.findIndex(x => x === '-lc' || x === '-c');
  return String(i >= 0 && c[i + 1] != null ? c[i + 1] : c.join(' '));
}

// Antigravity CLI (agy): camelCase fields, a conversationId for the session, PreInvocation before every model call
// (invocationNum 0 is the person's message) and one toolCall {name, args}. Payloads seen from agy 1.5.9.
// agy's Stop carries no reply: it is the transcript's last model response with text (JSON lines, newest last).
function agyReply(file) {
  try {
    const st = fs.statSync(file), n = Math.min(st.size, 512 * 1024), buf = Buffer.alloc(n), fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, n, st.size - n); } finally { fs.closeSync(fd); }
    for (const line of buf.toString('utf8').split('\n').reverse()) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      try { const e = JSON.parse(line); if (e.source === 'MODEL' && e.content) return String(e.content); } catch {} // the first line may be cut
    }
  } catch {} // no transcript: no last reply
  return '';
}
// agy runs the hooks for each subagent too (invoke_subagent), as a conversation of its own with its own id: 19 of them
// were listed as 19 sessions, each drawn on the line. The session that started this conversation, or '': one we already
// keep as a subagent, else a conversation not yet known that began without a person's message, or while a session of the
// same agy process is in invoke_subagent.
// ponytail: the newest session of that process is taken as the parent; agy's payload names none.
function agyParent(id, transcript, env) {
  if (!id) return '';
  let names = [];
  try { names = fs.readdirSync(path.join(path.dirname(dataFile(env)), 'live')); } catch {} // no live folder yet: nothing started it
  const kept = names.find(n => n.endsWith(`.agent-${id}.json`));
  if (kept) return kept.slice(0, kept.indexOf('.agent-'));
  if (names.includes(`${id}.json`)) return '';
  const me = terminalOf({ ...env, CLAUDE_PID: '' }).pid; // agy's own process, not a Claude Code's it was started from
  const par = listLive(env).filter(s => s.agentKey === 'agy' && s.id !== id && (!me || !s.pid || s.pid === me)).sort((x, y) => (y.lastSeen || 0) - (x.lastSeen || 0))[0];
  if (!par) return '';
  let first = '';
  try { first = fs.readFileSync(transcript, 'utf8').slice(0, 400); } catch {} // not written yet: the parent's activity decides
  return (first ? !/"type":"USER_INPUT"/.test(first.split('\n')[0]) : /invoke_subagent/.test(par.activity || '')) ? par.id : '';
}
function fromAgy(out, env) {
  const ev = out.hookEventName, tc = out.toolCall || {}, a = tc.args || {};
  Object.assign(out, { session_id: out.conversationId, transcript_path: out.transcriptPath, cwd: out.cwd || (out.workspacePaths || [])[0] });
  const parent = agyParent(out.conversationId, out.transcriptPath, env);
  // A subagent is its session's subagent (the Agent view and the session's panel), with no records and no context of its own.
  if (parent) return Object.assign(out, { session_id: parent, agent_id: out.conversationId, agent_type: 'subagent', hook_event_name: ev === 'Stop' ? 'SubagentStop' : 'SubagentStart', ...(ev === 'Stop' ? { last_assistant_message: agyReply(out.transcriptPath) } : {}) });
  out.hook_event_name = ev === 'PreInvocation' ? (out.invocationNum === 0 ? 'UserPromptSubmit' : 'PreInvocation') : ev;
  if (out.hook_event_name === 'UserPromptSubmit') out.prompt = out.lastUserInput || '';
  if (ev === 'Stop') out.last_assistant_message = agyReply(out.transcriptPath);
  if (ev === 'PreToolUse' || ev === 'PostToolUse') {
    const file = a.Path || a.TargetFile || a.AbsolutePath;
    if (tc.name === 'call_mcp_tool') { out.tool_name = `mcp__${a.ServerName}__${a.ToolName}`; out.tool_input = a.Arguments || {}; }
    else if (a.CommandLine != null) { out.tool_name = 'Bash'; out.tool_input = { command: String(a.CommandLine) }; }
    else if (file && /write|edit|replace/.test(tc.name || '')) { out.tool_name = 'Edit'; out.tool_input = { file_path: file }; }
    else { out.tool_name = tc.name || ''; out.tool_input = a; }
  }
  return out;
}

/** Turns one hook payload from the `key` CLI into the shape handleHook expects; `_agent` says whose it is. */
export function normalize(key, input, env = process.env) {
  if (!input || typeof input !== 'object') return input;
  const k = AGENTS[key] ? key : 'claude';
  const out = { ...input, _agent: k };
  if (k === 'claude') return out;
  if (k === 'agy') return fromAgy(out, env);
  if (k === 'grok') {
    // Claude Code's payload, with Grok's own tool names (their inputs keep Claude's keys: command, file_path).
    if (out.tool_name === 'run_terminal_command') out.tool_name = 'Bash';
    else if (/^(write|search_replace|hashline_edit)$/.test(out.tool_name || '')) out.tool_name = 'Edit';
    // On exit Grok fires a second Stop after SessionEnd (reason: shutdown, no reply): not a turn ending.
    if (out.hook_event_name === 'Stop' && out.reason === 'shutdown' && !out.last_assistant_message) out.hook_event_name = 'StopShutdown';
    return out;
  }
  let ev = input.hook_event_name;
  if (k === 'gemini') {
    ev = GEMINI_EVENTS[ev] || ev;
    if (input.hook_event_name === 'AfterAgent') out.last_assistant_message = input.prompt_response || input.last_assistant_message || '';
    if (ev === 'Notification' && /permission/i.test(String(input.notification_type || ''))) out.notification_type = 'permission_prompt';
  }
  if (k === 'codex' || k === 'local') { // local is Codex underneath
    // Our hook prints nothing for it, so Codex asks the person as usual.
    if (ev === 'PermissionRequest') { ev = 'Notification'; out.notification_type = 'permission_prompt'; out.message = input.message || `${input.tool_name || 'A tool'} needs your permission`; }
    if (ev === 'Interrupt') ev = 'Stop';
  }
  out.hook_event_name = ev;
  const ti = input.tool_input;
  if (ti && typeof ti === 'object' && (ev === 'PreToolUse' || ev === 'PostToolUse')) {
    const cmd = ti.command != null ? commandOf(ti.command) : null;
    const patch = [ti.patch, ti.input, cmd].find(s => typeof s === 'string' && /\*\*\* (Begin Patch|(Add|Update|Delete) File:)/.test(s));
    const file = ti.file_path || ti.absolute_path || ti.path;
    if (patch) {
      const files = [...patch.matchAll(PATCH_FILE)].map(m => m[1].trim());
      out.tool_name = 'Edit'; out.tool_input = { files, file_path: files[0] };
    } else if (cmd != null) {
      out.tool_name = 'Bash'; out.tool_input = { ...ti, command: cmd };
    } else if (file && ('content' in ti || 'old_string' in ti || 'new_string' in ti)) {
      out.tool_name = 'Edit'; out.tool_input = { ...ti, file_path: file }; // Gemini write_file / replace
    }
  }
  if (typeof input.tool_response === 'string') out.tool_response = { stdout: input.tool_response };
  return out;
}
