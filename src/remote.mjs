// Other machines, over ssh (machine names are the ssh aliases): their running sessions, read with their own
// trace-canvas in their login shell. One shared connection per machine (ControlMaster), so polling stays cheap.
import { execFile, execFileSync } from 'node:child_process';
import { readConfig } from './store.mjs';
import { isMachine, plainId, q, tmuxAttach } from './agents.mjs';

export const ARGS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'ControlMaster=auto', '-o', 'ControlPath=/tmp/tc-ssh-%C', '-o', 'ControlPersist=120'];
const CMD = `exec "$SHELL" -lc 'trace-canvas live --json'`;
const parse = (machine, out) => {
  const sessions = JSON.parse(out);
  // That machine's ids go into commands made here: one that is no plain id (an option, shell text) is left out.
  return { machine, sessions: sessions.filter(s => s && plainId(s.id)).map(s => ({ ...s, machine, away: true, attach: tmuxAttach({ ...s, machine }) })) };
};

/** A machine's running sessions: { machine, sessions } or { machine, error }. */
export function remoteLive(machine) {
  if (!isMachine(machine)) return Promise.resolve({ machine, sessions: [], error: 'not a machine name' });
  return new Promise(resolve => execFile('ssh', [...ARGS, machine, CMD], { timeout: 12000, maxBuffer: 1 << 20 }, (err, out) => {
    try { if (err) throw err; resolve(parse(machine, out)); } catch (e) { resolve({ machine, sessions: [], error: String(e.message || e).split('\n')[0].slice(0, 160) }); }
  }));
}
export function remoteLiveSync(machine) {
  if (!isMachine(machine)) return { machine, sessions: [], error: 'not a machine name' };
  try { return parse(machine, execFileSync('ssh', [...ARGS, machine, CMD], { encoding: 'utf8', timeout: 12000, stdio: ['ignore', 'pipe', 'ignore'] })); }
  catch (e) { return { machine, sessions: [], error: String(e.message || e).split('\n')[0].slice(0, 160) }; }
}

/**
 * Asks each machine to sync now with its own trace-canvas, all at once, so what it has not pushed yet is in the map
 * repository before this machine pulls (the page's Sync now). Never waits past `timeout`, never rejects: a machine that
 * is asleep, unreachable or slow is named in `unreached` and the caller syncs with what is there.
 */
export function askSync(machines, { timeout = 20000 } = {}) {
  const names = machines.filter(isMachine);
  return Promise.all(names.map(m => new Promise(done => execFile('ssh', [...ARGS, m, `exec "$SHELL" -lc 'trace-canvas sync --quiet'`], { timeout }, err => done(!err)))))
    .then(ok => ({ asked: names.filter((_, i) => ok[i]), unreached: names.filter((_, i) => !ok[i]) }));
}

/** The machines this canvas has heard of (its sessions and records say where they ran), other than this one. */
export function otherMachines(d, env = process.env) {
  const me = readConfig(env).machine, seen = new Set();
  // A name from synced or imported data goes to ssh as its host: "-oProxyCommand=…" would be an option there (sync --nudge
  // took it as it was). Only a name that can be a host is one.
  for (const s of Object.values(d.sessions || {})) if (isMachine(s.machine)) seen.add(s.machine);
  for (const c of Object.values(d.commits)) if (isMachine(c.machine)) seen.add(c.machine);
  seen.delete(me);
  return [...seen].sort();
}

/** What the person typed in these sessions, read on that machine by its own trace-canvas (Retro): { prompts } or { error }. */
export function remotePrompts(machine, ids) {
  if (!isMachine(machine)) return { error: 'not a machine name' };
  const cmd = `exec "$SHELL" -lc ${q(`trace-canvas prompts ${ids.map(q).join(' ')}`)}`;
  try { return { prompts: JSON.parse(execFileSync('ssh', [...ARGS, machine, cmd], { encoding: 'utf8', timeout: 60000, maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'pipe'] })) }; }
  catch (e) {
    // An older trace-canvas there answers an unknown command with its help.
    if (/a transit map/.test(String(e.stdout || ''))) return { error: `trace-canvas there is older and cannot read them; update it on ${machine}` };
    return { error: String((e.stderr && String(e.stderr).trim()) || e.message || e).split('\n').filter(Boolean).pop().slice(0, 160) };
  }
}

/** Another machine's running sessions with their roles: `live --json` there does not send them, the synced sessions here have them. */
export const withRoles = (d, away) => away.map(m => ({ ...m, sessions: m.sessions.map(s => { const r = s.role || (d.sessions?.[s.id] || {}).role; return r ? { ...s, role: r } : s; }) }));
