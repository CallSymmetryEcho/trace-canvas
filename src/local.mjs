// The agent "local": a to-do given to the model that runs on this machine. Behind it is Codex with a home of its own
// (no login, no telemetry, its sandbox on, the canvas's tools in) that talks only to the local model server.
// The server is started when a run needs it and stopped when the last run using it ends. Which model, which port and
// how the server starts are written in one place, <local home>/config.json: another model is a change there, not here.
// On a machine that does not run the model itself (config "via": a machine name), one ssh connection to the machine
// that does holds the server up there and forwards its port here, for as long as the run lasts.
import cp, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NODE, SAFE_TOOLS, allowSafeTools, hookCommand, install } from './install.mjs';
import { agentEnv, isMachine, spawnAgent, typeInto } from './agents.mjs';
import { isPrivate, readData, samePlace } from './store.mjs';

// Not under TRACE_CANVAS_HOME: who is using the server is a fact about the machine, whichever data folder a run reads.
export const localHome = (env = process.env) => env.TRACE_CANVAS_LOCAL_HOME || path.join(env.HOME || os.homedir(), '.trace-canvas', 'local');
const DEFAULTS = {
  model: 'qwen4-35b-a3b-balanced', port: 8081, context: 262144,
  start: 'STRATA_UPDATE_CHECK=0 strata launch --model balanced --family qwen4-35b-a3b --context 256k --vision off --access local --port {port} --yes --no-tui',
  stop: 'strata launch --stop',
  minFreeMiB: 12000, // free video memory the server needs to start; less: the run is not started ("queued")
  via: '',           // a machine name: the model runs there, reached through an ssh forward of the port
  there: 'trace-canvas', // how trace-canvas is run on that machine
  sandbox: 'workspace-write',
  askRounds: 3,      // how many questions one local session may ask other agents (trace_ask)
  screen: 'codex',   // in a terminal: whose screen opens, 'codex' or 'claude' (Claude Code has no sandbox: it asks the person)
  private: false,    // true: a run's reply stays on this machine; the canvas gets where it is, not its text
};
export function localConfig(env = process.env) {
  let own = {};
  try { own = JSON.parse(fs.readFileSync(path.join(localHome(env), 'config.json'), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`${path.join(localHome(env), 'config.json')}: ${e.message}`); }
  const c = { ...DEFAULTS, ...own };
  if (!Number.isInteger(c.port) || c.port < 1024 || c.port > 65535) throw new Error(`local: port ${c.port} is not a port`);
  if (c.via && !isMachine(c.via)) throw new Error(`local: "${String(c.via).slice(0, 40)}" is not a machine name`);
  if (!/^[\w .\/~-]{1,200}$/.test(c.there)) throw new Error(`local: "there" is not a command`);
  if (!['codex', 'claude'].includes(c.screen)) throw new Error(`local: "screen" is codex or claude`);
  if (!/^[\w.:/-]{1,80}$/.test(c.model)) throw new Error(`local: "${String(c.model).slice(0, 40)}" is not a model name`);
  return c;
}
export class Queued extends Error {} // the server cannot start now (video memory in use): try again later

const url = c => `http://127.0.0.1:${c.port}`;
export const answering = async c => { try { return (await fetch(`${url(c)}/v1/models`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sh = (cmd, c, env, timeout) => execFileSync('/bin/sh', ['-c', cmd.replaceAll('{port}', String(c.port))], { env, timeout, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const tail = e => String((e && (e.stderr || e.stdout)) || (e && e.message) || e).trim().split('\n').slice(-3).join(' / ');

/**
 * Holds the model server up for this process: started if it is not answering. Returns release(), which stops the
 * server when this was its last user and a hold started it (one a person started by hand is left running).
 * Throws Queued when video memory is short, an Error when the server does not come up. Never falls back to anything.
 */
export async function hold(env = process.env, say = () => {}) {
  const c = localConfig(env), users = path.join(localHome(env), 'users'), me = path.join(users, String(process.pid)), mark = path.join(localHome(env), 'started');
  if (c.via) return holdVia(c, env, say);
  fs.mkdirSync(users, { recursive: true });
  fs.writeFileSync(me, '');
  const release = () => {
    fs.rmSync(me, { force: true });
    for (const f of fs.readdirSync(users)) if (!alive(Number(f))) fs.rmSync(path.join(users, f), { force: true });
    if (fs.readdirSync(users).length || !fs.existsSync(mark)) return false;
    fs.rmSync(mark, { force: true });
    try { sh(c.stop, c, env, 60e3); } catch (e) { say(`local: the model server did not stop: ${tail(e)}`); return false; }
    return true;
  };
  try {
    if (await answering(c)) return release;
    let free = null;
    try { free = Math.max(...execFileSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 10e3 }).trim().split('\n').map(Number)); } catch {} // no NVIDIA card here: the server's own start says what it needs
    if (env.TRACE_CANVAS_LOCAL_FREE_MIB) free = Number(env.TRACE_CANVAS_LOCAL_FREE_MIB); // for tests
    if (free != null && free < c.minFreeMiB) throw new Queued(`queued: ${free} MiB of video memory is free and the local model needs ${c.minFreeMiB}; nothing was started. Try again when the card is free.`);
    say('local: starting the model server…');
    // ponytail: two runs that both find no server both start it; the second start finds the first's. A lock if that ever bites.
    fs.writeFileSync(mark, '');
    try { sh(c.start, c, env, 300e3); } catch (e) { throw new Error(`the local model server did not start: ${tail(e)}`); }
    for (let i = 0; i < 120 && !(await answering(c)); i++) await new Promise(r => setTimeout(r, 500));
    if (!(await answering(c))) throw new Error(`the local model server was started but does not answer on ${url(c)}`);
    return release;
  } catch (e) { release(); throw e; }
}
// The model is on another machine: `trace-canvas local --hold` there keeps its server up while this one connection
// is open, and the connection forwards the port. Closed (this process ends, the network drops): the hold there ends.
function holdVia(c, env, say) {
  say(`local: reaching the model on ${c.via}…`);
  const there = `exec "$SHELL" -lc 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec ${c.there} local --hold'`;
  const p = cp.spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-L', `127.0.0.1:${c.port}:127.0.0.1:${c.port}`, c.via, there], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise((ok, fail) => {
    let out = '', err = '', done = false;
    p.stderr.on('data', b => { err = (err + b).slice(-2000); });
    p.stdout.on('data', b => { out += b; if (!done && /^ready$/m.test(out)) { done = true; ok(() => { p.stdin.end(); setTimeout(() => p.kill(), 90e3).unref(); return true; }); } });
    p.on('error', e => { if (!done) { done = true; fail(new Error(`ssh ${c.via}: ${e.message}`)); } });
    p.on('exit', code => { if (done) return; done = true; const why = tail(err || out) || `ssh ended with exit code ${code}`; fail(code === 75 ? new Queued(why) : new Error(`the local model on ${c.via} is not reachable: ${why}`)); });
  });
}

/** Codex's own home for local runs, written from the config each time: the model's name lives in config.json only. */
export function codexHome(cli, env = process.env) {
  const c = localConfig(env), dir = path.join(localHome(env), 'codex_home'), s = JSON.stringify;
  fs.mkdirSync(dir, { recursive: true });
  // What the person answered in Codex's own screen (a folder trusted, a hook reviewed, a notice closed) Codex keeps in
  // this file: those tables are carried over, the rest is written anew.
  let kept = [];
  try { kept = fs.readFileSync(path.join(dir, 'config.toml'), 'utf8').split(/^(?=\[)/m).filter(t => /^\[(projects|hooks\.state|notice|tui)[.\]]/.test(t)).map(t => t.trimEnd()); } catch {} // no file yet
  fs.writeFileSync(path.join(dir, 'config.toml'), [
    '# Written by trace-canvas local on every run: change ../config.json, not this file.',
    `model = ${s(c.model)}`, 'model_provider = "local"', `model_context_window = ${c.context}`, `model_auto_compact_token_limit = ${Math.floor(c.context / 2)}`,
    'approval_policy = "never"', 'web_search = "disabled"', `sandbox_mode = ${s(c.sandbox)}`, 'check_for_update_on_startup = false', '',
    '[model_providers.local]', 'name = "Local model"', `base_url = ${s(`${url(c)}/v1`)}`, 'wire_api = "responses"', 'env_key = "TRACE_CANVAS_LOCAL_KEY"', 'stream_idle_timeout_ms = 600000', '',
    '[model_providers.local.capabilities]', 'remote_compaction = "unsupported"', '',
    '[analytics]', 'enabled = false', '',
    '[mcp_servers.trace-canvas]', `command = ${s(NODE)}`, `args = ${s([cli, 'mcp'])}`, 'env_vars = ["TRACE_CANVAS_HOME", "TRACE_CANVAS_THREAD", "TRACE_CANVAS_TODO"]', 'tool_timeout_sec = 120', '',
    '[mcp_servers.trace-canvas.env]', 'TRACE_CANVAS_AGENT = "local"', '',
    // With no person to ask (approval never), a tool not allowed here is refused: the ones that read or add records are
    // allowed; merging lines, and starting other agents or a browser, are not.
    ...[...SAFE_TOOLS.map(t => t.split('__').pop()).filter(t => !/^trace_(fork|open)$/.test(t)), 'trace_report', 'trace_ask'].flatMap(t => [`[mcp_servers.trace-canvas.tools.${t}]`, 'approval_mode = "approve"', '']),
    ...kept, '',
  ].join('\n'));
  fs.rmSync(path.join(dir, 'hooks.json'), { force: true }); // an earlier version wrote one; Codex does not run it unreviewed (runLocal)
  return dir;
}

/**
 * Claude Code's own home for local sessions: no login of the person's, none of their plugins; the canvas's hooks (as
 * agent local) and its tools in. Returns what to add to the command and the environment: the local server as the only
 * place to talk to, every model name the local one, and no traffic that is not the conversation.
 */
export function claudeHome(cli, env = process.env) {
  const c = localConfig(env), dir = path.join(localHome(env), 'claude_home'), file = path.join(dir, 'settings.json'), mcp = path.join(localHome(env), 'claude-mcp.json');
  fs.mkdirSync(dir, { recursive: true });
  install(file, hookCommand(cli, 'local'));
  allowSafeTools(file); // the tools that read or add records; anything else Claude Code asks the person about, in its screen
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { 'trace-canvas': { command: NODE, args: [cli, 'mcp'], env: { TRACE_CANVAS_AGENT: 'local' } } } }));
  const m = c.model;
  return { args: ['--mcp-config', mcp, '--strict-mcp-config', '--model', m], extra: { CLAUDE_CONFIG_DIR: dir, ANTHROPIC_BASE_URL: url(c), ANTHROPIC_AUTH_TOKEN: 'local',
    ANTHROPIC_MODEL: m, ANTHROPIC_SMALL_FAST_MODEL: m, ANTHROPIC_DEFAULT_HAIKU_MODEL: m, ANTHROPIC_DEFAULT_SONNET_MODEL: m, ANTHROPIC_DEFAULT_OPUS_MODEL: m,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' } };
}
/** A reply of a private local run as the canvas gets it: where it is kept, not its text. */
export function keptReply(reply, env = process.env, where = localHome(env)) {
  let on = false;
  try { on = isPrivate(readData(env, { full: true }), env.TRACE_CANVAS_THREAD); } catch {} // an unreadable canvas: the hook says so
  return reply && (env.TRACE_CANVAS_LOCAL_PRIVATE || on || localConfig(env).private) ? `The reply is kept on this machine only (a private local run): ${where}.` : reply;
}

const rollouts = dir => { try { return fs.readdirSync(dir, { recursive: true }).filter(f => /rollout-[^/]*\.jsonl$/.test(f)).map(f => path.join(dir, f)); } catch { return []; } };
const tuiFile = (env, id) => path.join(localHome(env), 'tui', `${id}.json`);
/**
 * Follows the session Codex's own screen runs, from the file Codex writes it to (its hooks are not run unreviewed, and
 * the screen prints no id): on('start', id) once, then on('prompt', text) for each thing typed and on('reply', text)
 * at the end of each turn. Returns stop(), which reads what is left.
 * ponytail: looked at once a second; two sessions started in one folder in the same second could take each other's file.
 */
export function follow(dir, { resume = '', cwd, since }, on) {
  const before = new Set(rollouts(dir));
  let file = resume ? [...before].find(f => f.includes(resume)) || '' : '', pos = 0, rest = '';
  if (file) { pos = fs.statSync(file).size; on('start', resume); }
  const step = () => {
    if (!file) {
      file = rollouts(dir).find(f => {
        if (resume) return f.includes(resume);
        if (before.has(f) || fs.statSync(f).mtimeMs < since) return false;
        try { return samePlace(JSON.parse(fs.readFileSync(f, 'utf8').split('\n')[0]).payload.cwd, cwd); } catch { return false; } // its first line is not whole yet
      }) || '';
      if (!file) return;
      on('start', resume || /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/.exec(file)?.[1] || path.basename(file, '.jsonl'));
    }
    let text = '';
    try { const fd = fs.openSync(file, 'r'), n = fs.fstatSync(fd).size - pos, buf = Buffer.alloc(Math.max(n, 0)); fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd); pos += buf.length; text = buf.toString('utf8'); } catch { return; }
    const lines = (rest + text).split('\n');
    rest = lines.pop();
    for (const l of lines) {
      let o; try { o = JSON.parse(l); } catch { continue; }
      const p = o && o.type === 'event_msg' && o.payload;
      if (p && p.type === 'user_message') on('prompt', String(p.message || ''));
      if (p && p.type === 'task_complete') on('reply', String(p.last_agent_message || ''));
    }
  };
  const timer = setInterval(step, 1000);
  return () => { clearInterval(timer); step(); };
}

/**
 * One run: the server held up, Codex run to its end on the prompt (or resuming a session with it), the hold released.
 * Resolves to the exit code: Codex's own, 75 when queued, 1 when the server did not come up.
 */
export async function runLocal({ prompt, resume = '', priv = false, tui = false, screen = '', cli, env = process.env, say = m => process.stderr.write(`${m}\n`) }) {
  const t0 = Date.now();
  let release;
  try { release = await hold(env, say); } catch (e) { say(e instanceof Queued ? `local: ${e.message}` : `local: ${e.message}. Nothing ran, and nothing was sent to any other model.`); return e instanceof Queued ? 75 : 1; }
  say(`local: the model answers (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  // Codex's own home, and no key of any provider in its environment: with no local server it can only fail.
  const keep = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(OPENAI_|ANTHROPIC_|CLAUDE_|CLAUDECODE|CODEX_(?!SANDBOX))/.test(k)));
  // Codex runs a hook only once a person has reviewed it in its own screen (or with its flag that skips the review, which
  // is not used here). So the canvas is told of the session from outside, with the events its hooks would have sent:
  // the session and its line when Codex names its id, the prompt, and at the end the reply. Not told: each tool call.
  const last = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-local-')), 'last.txt'), cwd = process.cwd();
  const tell = (id, ev, more = {}) => { try { execFileSync(NODE, [cli, 'hook', '--agent', 'local'], { input: JSON.stringify({ hook_event_name: ev, session_id: id, cwd, ...more }), env: { ...env, TRACE_CANVAS_AGENT: 'local' }, stdio: ['pipe', 'ignore', 'ignore'], timeout: 20e3 }); } catch {} }; // the run goes on without its record
  // tui: Codex's own screen, in this terminal, for a person to read and type into; it ends when they leave it. Else one
  // run to its end with nobody there (exec).
  // Whose screen: asked for, else the config's; a session resumed opens in the one it was made in. Claude Code's screen
  // is for a person at it (it has no sandbox and asks before it acts), so a run with nobody there is always Codex's.
  let claudeOwn = false;
  try { claudeOwn = !!resume && fs.readdirSync(path.join(localHome(env), 'claude_home', 'projects'), { recursive: true }).some(f => path.basename(f) === `${resume}.jsonl`); } catch {} // no Claude Code session was ever made here
  const claude = tui && (resume ? claudeOwn : (screen || localConfig(env).screen) === 'claude');
  if (claudeOwn && !tui) { say(`local: session ${resume} was made in Claude Code's screen: resume it in a terminal.`); release(); return 1; }
  const args = claude ? [] : tui ? [...(resume ? ['resume', resume] : []), prompt] : ['exec', '--skip-git-repo-check', '-o', last, ...(resume ? ['resume', resume] : []), prompt];
  let id = '';
  // A run on a private line, or asked to be private: its replies stay on this machine; the canvas gets where they are.
  const mine = { ...env, ...(priv ? { TRACE_CANVAS_LOCAL_PRIVATE: '1' } : {}) };
  const shown = reply => keptReply(reply, mine, `${path.join(localHome(env), 'codex_home', 'sessions')}, session ${id}`);
  const code = await new Promise(done => {
    // The line and to-do this run was started for are its own (hand's command sets them), so they go along.
    const own = Object.fromEntries(['TRACE_CANVAS_THREAD', 'TRACE_CANVAS_TODO'].filter(k => env[k]).map(k => [k, env[k]]));
    const home = codexHome(cli, env), cl = claude ? claudeHome(cli, env) : null;
    // Claude Code's screen tells the canvas itself, through the hooks in its own home (the reply of a private run is
    // replaced there: trace-canvas hook --agent local).
    const p = claude
      ? spawnAgent('claude', [...cl.args, ...(resume ? ['--resume', resume] : []), prompt], { stdio: 'inherit', env: keep, extra: { ...own, ...cl.extra, TRACE_CANVAS_AGENT: 'local', ...(priv ? { TRACE_CANVAS_LOCAL_PRIVATE: '1' } : {}) } })
      : spawnAgent('codex', args, { stdio: tui ? 'inherit' : ['ignore', 'inherit', 'pipe'], env: keep, extra: { ...own, CODEX_HOME: home, TRACE_CANVAS_LOCAL_KEY: 'local', TRACE_CANVAS_AGENT: 'local' } });
    let seen = '', unfollow = () => {};
    if (tui && !claude) unfollow = follow(path.join(home, 'sessions'), { resume, cwd, since: t0 }, (what, text) => {
      if (what === 'start') {
        id = text; tell(id, 'SessionStart', { source: resume ? 'resume' : 'startup' });
        // Where this screen is, for an answer to a question it asked (resumeAsker types it in).
        let tty = ''; try { tty = execFileSync('tty', { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' }).trim(); } catch {} // not a terminal after all
        fs.mkdirSync(path.dirname(tuiFile(env, id)), { recursive: true });
        fs.writeFileSync(tuiFile(env, id), JSON.stringify({ pid: process.pid, pane: env.TMUX_PANE || '', socket: (env.TMUX || '').split(',')[0], tty }));
      } else if (what === 'prompt') tell(id, 'UserPromptSubmit', { prompt: text });
      else tell(id, 'Stop', { last_assistant_message: shown(text) });
    });
    p.on('close', () => unfollow());
    if (!tui && !claude) p.stderr.on('data', b => {
      process.stderr.write(b);
      if (id) return;
      seen = (seen + b).slice(-4000);
      const m = /^session id: ([\w-]{8,})$/m.exec(seen);
      if (m) { id = m[1]; tell(id, 'SessionStart', { source: resume ? 'resume' : 'startup' }); tell(id, 'UserPromptSubmit', { prompt }); }
    });
    const stop = sig => { try { p.kill(sig); } catch {} }; // gone already
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => stop(sig)); // the terminal closed: Codex ends, then the hold is released below
    p.on('error', e => { say(`local: codex did not start: ${e.message}`); done(127); });
    p.on('close', (c, sig) => done(c ?? (sig ? 130 : 1)));
  });
  if (id) {
    if (!tui) {
      let reply = '';
      try { reply = fs.readFileSync(last, 'utf8'); } catch {} // Codex ended before any reply
      tell(id, 'Stop', { last_assistant_message: shown(reply) });
    }
    fs.rmSync(tuiFile(env, id), { force: true });
    tell(id, 'SessionEnd', { reason: 'exit' });
  }
  fs.rmSync(path.dirname(last), { recursive: true, force: true });
  try { if (release()) say('local: no run is using the model server: stopped'); } catch (e) { say(`local: ${e.message}`); }
  return code;
}

/**
 * A question a local session asked (trace_ask) was answered: the session goes on with the answer, in the folder it
 * worked in, as a run of its own that outlives the caller. The answer goes to the local model only.
 */
export function resumeAsker(c, cli, env = process.env, start = cp.spawn) {
  const d = readData(env, { full: true }), s = d.sessions[c.ask.session] || {};
  const prompt = `The answer to your question "${c.title}" [${c.id}], from ${c.doneBy || 'another agent'}: ${c.result}\n\nGo on with your work with it.`;
  const log = path.join(localHome(env), 'resume.log');
  fs.mkdirSync(localHome(env), { recursive: true });
  // The session is open in Codex's own screen: the answer is typed into it there. A second run of the same session
  // beside it is never started; a screen outside tmux cannot be typed into, and the answer waits on the to-do.
  let open = null;
  try { open = JSON.parse(fs.readFileSync(tuiFile(env, c.ask.session), 'utf8')); } catch {} // not open in a screen
  if (open && alive(open.pid)) {
    typeInto(open, prompt).then(ok => fs.appendFileSync(log, `${new Date().toISOString()} ${c.ask.session}: the answer to [${c.id}] ${ok ? 'was typed into its screen' : 'could not be typed into its screen (not in tmux): it is on the to-do'}\n`));
    return;
  }
  const out = fs.openSync(log, 'a');
  const p = start(NODE, [cli, 'local', '--resume', c.ask.session, prompt], { cwd: s.cwd && fs.existsSync(s.cwd) ? s.cwd : os.homedir(), detached: true, stdio: ['ignore', out, out],
    env: { ...agentEnv(env), TRACE_CANVAS_AGENT: '', ...(c.ask.thread ? { TRACE_CANVAS_THREAD: c.ask.thread } : {}) } });
  p.unref();
  fs.closeSync(out);
}
