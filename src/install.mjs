// Adds or removes the Trace Canvas hooks in a Claude Code settings file.
// Existing settings and other hooks are kept; a backup is written first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const MARK = 'trace-canvas.mjs" hook';

// PostToolUse fires often, so it runs in the background, as do the events that only update the
// live status (PreToolUse, Notification, SubagentStart/Stop). SessionStart and UserPromptSubmit print
// context for the agent, and Stop and SessionEnd write before the session moves on, so they wait.
export function hookConfig(command) {
  const h = (extra = {}) => [{ type: 'command', command, ...extra }];
  return {
    SessionStart: [{ hooks: h({ timeout: 10 }) }], // prints the context a session starts with, so it can't be async
    UserPromptSubmit: [{ hooks: h({ timeout: 5 }) }], // prints the to-do reminder
    // The second one waits: it may refuse the tool, when Autopilot was turned off on the session's line (--gate).
    PreToolUse: [{ hooks: [...h({ async: true }), { type: 'command', command: `${command} --gate`, timeout: 5 }] }],
    Notification: [{ hooks: h({ async: true }) }],
    SubagentStart: [{ hooks: h({ async: true }) }],
    SubagentStop: [{ hooks: h({ async: true }) }],
    PostToolUse: [{ matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit|TodoWrite', hooks: h({ async: true }) }],
    Stop: [{ hooks: h({ timeout: 10 }) }],
    SessionEnd: [{ hooks: h({ timeout: 10 }) }],
  };
}

// Codex (~/.codex/hooks.json): Claude's shape, timeouts in seconds. It has no Notification event;
// PermissionRequest stands in for it. Codex trusts each hook by its position, so ours always go last.
export function codexHooks(command) {
  const h = (timeout = 5) => [{ type: 'command', command, timeout }];
  return {
    SessionStart: [{ hooks: h(10) }], UserPromptSubmit: [{ hooks: h() }], PreToolUse: [{ hooks: h() }], PermissionRequest: [{ hooks: h() }],
    PostToolUse: [{ hooks: h() }], Stop: [{ hooks: h(10) }], Interrupt: [{ hooks: h() }], SubagentStart: [{ hooks: h() }], SubagentStop: [{ hooks: h() }], SessionEnd: [{ hooks: h(10) }],
  };
}
// Gemini CLI (~/.gemini/settings.json): its own event names, timeouts in milliseconds.
export function geminiHooks(command) {
  const h = (timeout = 5000) => [{ type: 'command', command, timeout }];
  return {
    SessionStart: [{ hooks: h(10000) }], BeforeAgent: [{ hooks: h() }], AfterAgent: [{ hooks: h(10000) }], BeforeTool: [{ hooks: h() }],
    AfterTool: [{ hooks: h() }], Notification: [{ hooks: h() }], SessionEnd: [{ hooks: h(10000) }],
  };
}
// Antigravity CLI (agy, ~/.gemini/config/hooks.json): one named hook holding every event, timeouts in seconds, and
// it waits for each one (no async). SessionStart, PreInvocation and Stop list handlers directly; tool events match.
// agy's own agent may not edit this file (its guardrails), so setup writes it.
export function agyHooks(command) {
  const h = (timeout = 5) => [{ type: 'command', command, timeout }];
  return { SessionStart: h(10), PreInvocation: h(), PreToolUse: [{ matcher: '*', hooks: h() }], PostToolUse: [{ matcher: '*', hooks: h() }], Stop: h(10) };
}
export function installAgy(file, command) {
  const { raw, obj: s } = readJsonFile(file);
  backup(file, raw);
  s['trace-canvas'] = agyHooks(command);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
}
// agy asks before every MCP tool; the same safe ones as Claude Code's are allowed in its settings (mcp(server/tool)).
export function agyAllowSafeTools(home = os.homedir()) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), { raw, obj: s } = readJsonFile(file);
  backup(file, raw);
  s.permissions = s.permissions || {};
  s.permissions.allow = [...new Set([...(s.permissions.allow || []), ...SAFE_TOOLS.map(t => `mcp(trace-canvas/${t.split('__').pop()})`)])];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
  return file;
}
export const agentFiles = home => ({ codex: path.join(home, '.codex', 'hooks.json'), gemini: path.join(home, '.gemini', 'settings.json'), agy: path.join(home, '.gemini', 'config', 'hooks.json') });

export function settingsPath({ user, project }) {
  if (user) return path.join(os.homedir(), '.claude', 'settings.json');
  return path.join(path.resolve(project || process.cwd()), '.claude', 'settings.local.json');
}

// Hooks and MCP servers start node by its full path: sessions started by a desktop app or over ssh
// often have a PATH without it (on bsuperstation only the system folders).
export const NODE = process.execPath;
export const hookCommand = (cli, agent) => `"${NODE}" "${cli}" hook${agent ? ` --agent ${agent}` : ''}`;
const isOurs = x => x && typeof x.command === 'string' && x.command.includes(MARK);
// Our hooks taken out of each group. A group the user shares with ours (one matcher, as /hooks adds them) keeps the
// rest: dropping the whole group took the user's own hooks with it.
const withoutOurs = groups => (groups || []).flatMap(g => {
  if (!(g && Array.isArray(g.hooks) && g.hooks.some(isOurs))) return [g]; // the user's own, even an empty one, as it was
  const rest = g.hooks.filter(x => !isOurs(x));
  return rest.length ? [{ ...g, hooks: rest }] : [];
});

// A settings file as an object, or an error naming it (a comment, a BOM, a list), before anything is written.
function readJsonFile(file) {
  if (!fs.existsSync(file)) return { raw: '', obj: {} };
  const raw = fs.readFileSync(file, 'utf8');
  let obj;
  try { obj = raw.trim() ? JSON.parse(raw) : {}; } catch (e) { throw new Error(`${file} is not plain JSON (${e.message}): fix it or move it aside, then try again`); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${file} does not hold a JSON object: fix it or move it aside, then try again`);
  return { raw, obj };
}
// file.bak: the file as it was, with its mode (settings can hold keys; a new file got the umask's 664). Once our entries
// are in the file (every hook and MCP entry names trace-canvas.mjs; a user's "always allow" of a trace-canvas tool does
// not) the .bak there is kept: written again, a second setup or an uninstall put our own edit in the user's copy.
function backup(file, raw) { if (raw && !(raw.includes('trace-canvas.mjs') && fs.existsSync(file + '.bak'))) fs.copyFileSync(file, file + '.bak'); }

export function install(file, command, events = hookConfig(command)) {
  const { raw, obj: settings } = readJsonFile(file);
  backup(file, raw);
  settings.hooks = settings.hooks || {};
  for (const [ev, groups] of Object.entries(events)) {
    const kept = withoutOurs(settings.hooks[ev]);
    settings.hooks[ev] = [...kept, ...groups];
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

// MCP tools that only add records or read, so asking each time adds nothing. Merging and importing still ask.
export const SAFE_TOOLS = ['trace_capture_session', 'trace_list_sessions', 'trace_list_threads', 'trace_read_thread', 'trace_log', 'trace_quest', 'trace_open', 'trace_precedents', 'trace_live', 'trace_bind', 'trace_tasks', 'trace_task_done', 'trace_fork', 'trace_where'].map(t => `mcp__trace-canvas__${t}`);

export function allowSafeTools(file) {
  const s = readJsonFile(file).obj;
  s.permissions = s.permissions || {};
  s.permissions.allow = [...new Set([...(s.permissions.allow || []), ...SAFE_TOOLS])];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
}

// MCP server. User scope goes through `claude mcp add`; a project gets an entry in its .mcp.json.
export function installMcp({ user, project }, cli) {
  if (user) {
    try { execFileSync('claude', ['mcp', 'remove', '--scope', 'user', 'trace-canvas'], { stdio: 'ignore' }); } catch {} // not registered before: nothing to remove
    try {
      execFileSync('claude', ['mcp', 'add', '--scope', 'user', 'trace-canvas', '--', NODE, cli, 'mcp'], { stdio: 'pipe' });
      return { ok: true, where: 'user scope (claude mcp add)' };
    } catch (e) {
      return { ok: false, where: 'user scope', hint: `claude mcp add --scope user trace-canvas -- "${NODE}" "${cli}" mcp`, error: String(e.stderr || e.message || e).trim() };
    }
  }
  const file = path.join(path.resolve(project || process.cwd()), '.mcp.json');
  let cfg = {};
  if (fs.existsSync(file)) { const r = readJsonFile(file); cfg = r.obj; backup(file, r.raw); }
  cfg.mcpServers = { ...(cfg.mcpServers || {}), 'trace-canvas': { command: NODE, args: [cli, 'mcp'] } };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  return { ok: true, where: file };
}

// MCP for Codex and Gemini, with TRACE_CANVAS_AGENT so the server knows who is calling.
export function installAgentMcp(agent, cli, home = os.homedir()) {
  if (agent === 'codex') {
    try { execFileSync('codex', ['mcp', 'remove', 'trace-canvas'], { stdio: 'ignore' }); } catch {} // not registered before: nothing to remove
    try { execFileSync('codex', ['mcp', 'add', 'trace-canvas', '--env', 'TRACE_CANVAS_AGENT=codex', '--', NODE, cli, 'mcp'], { stdio: 'pipe' }); return { ok: true }; }
    catch (e) { return { ok: false, hint: `codex mcp add trace-canvas --env TRACE_CANVAS_AGENT=codex -- "${NODE}" "${cli}" mcp` }; }
  }
  const file = agent === 'agy' ? path.join(home, '.gemini', 'config', 'mcp_config.json') : agentFiles(home).gemini;
  const { raw, obj: s } = readJsonFile(file);
  backup(file, raw);
  s.mcpServers = { ...(s.mcpServers || {}), 'trace-canvas': { command: NODE, args: [cli, 'mcp'], env: { TRACE_CANVAS_AGENT: agent } } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
  return { ok: true };
}
// Codex runs hooks inside its workspace-write sandbox, which blocks writes outside the project, so
// the data folder goes on the sandbox's writable list. A text edit, since Node has no TOML parser.
// ponytail: a root-level dotted `sandbox_workspace_write.x = …` key would clash with the table; add it by hand then.
export function codexWritable(file, dir) {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const entry = JSON.stringify(dir); // a TOML basic string too
  if (raw.includes(entry)) return false;
  // Written as an inline table or dotted keys, a second [sandbox_workspace_write] table would make the file invalid TOML.
  const top = raw.slice(0, (/^[ \t]*\[/m.exec(raw) || { index: raw.length }).index); // keys before any table header
  if (/^[ \t]*"?sandbox_workspace_write"?[ \t]*[.=]/m.test(top)) return `add ${entry} to sandbox_workspace_write.writable_roots in ${file} yourself, so its hooks can record`;
  let t;
  const head = /^[ \t]*\[[ \t]*"?sandbox_workspace_write"?[ \t]*\][^\n]*(\n|$)/m.exec(raw);
  if (!head) t = `${raw.replace(/\n*$/, raw ? '\n\n' : '')}[sandbox_workspace_write]\nwritable_roots = [${entry}]\n`;
  else {
    const start = head.index + head[0].length;
    const end = (/^[ \t]*\[/m.exec(raw.slice(start)) || { index: raw.length - start }).index + start;
    const section = raw.slice(start, end);
    const roots = /^(writable_roots\s*=\s*\[)/m;
    t = raw.slice(0, start) + (roots.test(section) ? section.replace(roots, `$1${entry}, `) : `writable_roots = [${entry}]\n${section}`) + raw.slice(end);
  }
  backup(file, raw);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, t);
  return true;
}
/**
 * The PATH with the user's own bin folders added at the end where they exist: started over ssh or as a service, the
 * canvas gets a PATH without them, and claude and codex usually live there (~/.local/bin and the like).
 */
export function withUserBins(PATH = '', home = os.homedir()) {
  const have = PATH.split(path.delimiter).filter(Boolean);
  const more = [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
    .filter(d => !have.includes(d) && fs.existsSync(d));
  return [...have, ...more].join(path.delimiter);
}
export const onPath = (cmd, env = process.env) => { try { execFileSync('which', [cmd], { stdio: 'ignore', env }); return true; } catch { return false; } };

// The trace-canvas command: a small script in the user's own bin folder on the PATH (~/.local/bin, ~/bin, else the
// folder of the node on the PATH when it is the user's, as with npm -g; never a system folder), so the README's commands
// work as typed. It runs this clone's CLI with the node that ran setup, as the hooks do:
// another shell (a login shell over ssh, say) may find an older node first. Otherwise the alias line to add.
const CMD_MARK = '# trace-canvas command (setup)';
export function linkCommand(cli, env = process.env, homeDir = os.homedir(), node = NODE) {
  const onIt = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const nodeDir = onIt.find(d => { try { return fs.statSync(path.join(d, 'node')).isFile() && fs.statSync(d).uid === process.getuid(); } catch { return false; } });
  for (const dir of [path.join(homeDir, '.local', 'bin'), path.join(homeDir, 'bin'), nodeDir].filter(Boolean)) {
    if (!onIt.includes(dir)) continue;
    try { fs.accessSync(dir, fs.constants.W_OK); } catch { continue; }
    const dest = path.join(dir, 'trace-canvas');
    let st = null; try { st = fs.lstatSync(dest); } catch {} // not there yet
    // not ours: leave it (a link is ours when it leads to a trace-canvas.mjs, as setup made them before; a folder never)
    // A link is ours when it names a trace-canvas.mjs, as setup made them before, even one gone with a deleted clone.
    const mine = f => { try { return fs.readFileSync(f, 'utf8').includes(CMD_MARK); } catch { return false; } };
    const ours = !st || (st.isSymbolicLink() ? /trace-canvas\.mjs$/.test(fs.readlinkSync(dest)) || mine(dest) : st.isFile() && mine(dest));
    if (!ours) continue;
    if (st) fs.unlinkSync(dest);
    fs.writeFileSync(dest, `#!/bin/sh\n${CMD_MARK}\nexec "${node}" "${cli}" "$@"\n`, { mode: 0o755 });
    return { ok: true, where: dest };
  }
  return { hint: `echo "alias trace-canvas='\\"${node}\\" \\"${cli}\\"'" >> ~/.zshrc` };
}

// Skill. Linked rather than copied, so pulling a newer Trace Canvas updates it too.
export function installSkill({ user, project }, skillDir, agent = 'claude') {
  if (agent !== 'claude' && agent !== 'codex') throw new Error(`Skill installation is not supported for ${agent}`);
  const base = path.join(user ? os.homedir() : path.resolve(project || process.cwd()), agent === 'codex' ? '.agents' : '.claude', 'skills');
  const dest = path.join(base, 'trace-canvas');
  fs.mkdirSync(base, { recursive: true });
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink()) fs.unlinkSync(dest);
    else fs.renameSync(dest, `${dest}.bak-${Date.now()}`);
  } catch {} // nothing there yet; if it could not be moved aside, the install below fails with the reason
  try { fs.symlinkSync(skillDir, dest, 'dir'); }
  catch { fs.mkdirSync(dest, { recursive: true }); fs.copyFileSync(path.join(skillDir, 'SKILL.md'), path.join(dest, 'SKILL.md')); }
  return dest;
}

export function uninstall(file) {
  if (!fs.existsSync(file)) return false;
  const { raw, obj: settings } = readJsonFile(file);
  if (!settings.hooks) return false;
  backup(file, raw);
  for (const ev of Object.keys(settings.hooks)) {
    settings.hooks[ev] = withoutOurs(settings.hooks[ev]);
    if (!settings.hooks[ev].length) delete settings.hooks[ev];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  if (settings.permissions && Array.isArray(settings.permissions.allow)) {
    settings.permissions.allow = settings.permissions.allow.filter(r => !SAFE_TOOLS.includes(r));
    if (!settings.permissions.allow.length) delete settings.permissions.allow;
    if (!Object.keys(settings.permissions).length) delete settings.permissions;
  }
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return true;
}
