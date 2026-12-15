// Syncs the canvas between machines through the location-map repository (~/agent-map). Each machine
// writes only its own canvas/<machine>.jsonl: a snapshot of every document with the time it last
// changed, deletions as tombstones. Syncing reads the other machines' files and takes, per document,
// whatever changed last. Session prompts go out as titles only, and public IPs and secret-looking
// text are blanked, so the files pass the map repository's pre-commit scan.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { COLS, canonicalize, dataFile, fillHidden, hiddenLeft, hideDoc, home, isPrivate as privateLine, jsonLine, mutate, readConfig, readData, unhideDoc, writeConfig } from './store.mjs';

const KINDS = [...COLS, 'sessions'];
const RED = '[redacted]';

// JSON with sorted keys, so the same document always gives the same line.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

// Mirrors tools/where.py's leak scan (public IPv4, secret-like text), which the map repository's
// pre-commit hook runs on these files. A value after "token:" goes with its colon, or the scan still matches.
// The ranges Python's ipaddress calls private (100.64/10, used by Tailscale, is not among them).
const PRIVATE = ['0.0.0.0/8', '10.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/29', '192.0.0.170/31', '192.0.2.0/24',
  '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4', '255.255.255.255/32'];
const num = ip => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
function isPrivate(ip) {
  if (ip.split('.').some(x => Number(x) > 255)) return true; // not an address; where.py skips these too
  return PRIVATE.some(c => { const [net, bits] = c.split('/'), size = 2 ** (32 - Number(bits)); return Math.floor(num(ip) / size) === Math.floor(num(net) / size); });
}
export function redact(s) {
  return String(s)
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, ip => (isPrivate(ip) ? ip : RED))
    .replace(/(password|passwd|token|api[_-]?key|secret)["']?\s*[:=]\s*\S+/gi, (_, k) => `${k} ${RED}`)
    .replace(/(ghp_|github_pat_|gho_|xox[bp]-)\S*|sk-[A-Za-z0-9]{16}\S*|AKIA[0-9A-Z]{12}\S*|-----BEGIN[^\n]*/gi, RED);
}
const deep = v => (typeof v === 'string' ? redact(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);

// What leaves this machine: a session's first prompt as its title only, then everything blanked.
const STRIPPED = c => c.kind === 'task' && c.actor === 'human' && c.session;
// A private line's documents leave hidden (src/store.mjs): the other machines learn that the line and its records are
// there, and their text stays on the machine that wrote it.
function exportDoc(k, doc, data) {
  const d = k === 'commits' && STRIPPED(doc) ? { ...doc, body: '' } : doc;
  return deep(data ? hideDoc(data, k, d) : d);
}

function readFile(file, theirs = false) {
  const docs = new Map();
  let head = null;
  if (!fs.existsSync(file)) return { head, docs };
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const j = jsonLine(line); if (!j) continue;
    if (j.k === 'machine') head = j;
    // a document that is no record (null, missing, a list: a file cut short or edited by hand) would be saved as it is and
    // stop every reader of the data on every machine that syncs, and be written back out: it is not an entry
    // From another machine, nor is one whose ts is text that is no date ("soon"): taken, it stopped the readers that
    // format it (find, trace_list_threads) here too. Only that, and only theirs: our own file is read as it is, or a
    // record saved in an older shape counts as changed at every sync and is committed again each time (R26).
    else if (KINDS.includes(j.k) && j.id && (j.del || (j.doc && typeof j.doc === 'object' && !Array.isArray(j.doc) && !(theirs && typeof j.doc.ts === 'string' && isNaN(new Date(j.doc.ts)))))) docs.set(`${j.k}/${j.id}`, { ...j, h: j.del ? 'del' : canonical(j.doc) });
  }
  return { head, docs };
}

/**
 * Merges the other machines' files into d and returns the text of this machine's file. Per document:
 * changed here since this machine's last file → now; else a newer version from another machine is
 * taken with its own time (so it is not stamped again here); else it stays as it was.
 */
// seen: the documents this data folder held at its last sync (null: not known, as before .sync-keys). A document in
// this machine's file that the folder never held was written there by another folder under the same name (a copy, a
// dev instance with an old snapshot): it is taken in, not deleted. deleted: tombstones this sync writes.
export function syncDocs(d, { dir, machine, host = os.hostname(), now = Date.now(), seen = null, home: homeId = '' }) {
  const moved = canonicalize(d);
  for (const k of KINDS) d[k] = d[k] || {};
  const own = readFile(path.join(dir, `${machine}.jsonl`)).docs;
  const theirs = new Map(); // newest version from any other machine
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.jsonl') && f !== `${machine}.jsonl`).sort() : []) {
    const m = f.slice(0, -6);
    for (const [key, v] of readFile(path.join(dir, f), true).docs) {
      const cur = theirs.get(key);
      if (!cur || v.t > cur.t || (v.t === cur.t && m > cur.m)) theirs.set(key, { ...v, m });
    }
  }
  const local = new Map();
  for (const k of KINDS) for (const [id, doc] of Object.entries(d[k])) { const x = exportDoc(k, doc, d); local.set(`${k}/${id}`, { k, id, doc: x, h: canonical(x) }); }

  const out = [];
  let imported = 0, changed = 0, deleted = 0;
  for (const key of new Set([...local.keys(), ...own.keys(), ...theirs.keys()])) {
    const L = local.get(key), O = own.get(key), R = theirs.get(key);
    const [k, id] = [key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1)];
    if (!L && O && !O.del && seen && !seen.has(key)) {
      const N = R && !R.del && R.t > O.t ? R : O;
      imported++; d[k][id] = N.doc; out.push({ k, id, t: N.t, doc: N.doc });
      continue;
    }
    const here = L ? !O || O.h !== L.h : O && !O.del; // created, edited or deleted here since the last file
    // A change made here came after the version this machine last wrote, even when that version's time is ahead of this
    // clock (another machine's clock runs fast, or this one slow): stamped now, it lost to that version and the two
    // machines stayed apart until the clocks caught up.
    const t = Math.max(now, O ? O.t + 1 : 0);
    if (here && !(R && R.t > t)) {
      changed++; if (!L) deleted++;
      out.push(L ? { k, id, t, doc: L.doc } : { k, id, t, del: true });
      continue;
    }
    if (R && (!O || R.t > O.t || (R.t === O.t && R.m > machine && R.h !== O.h)) && R.h !== (L ? L.h : 'del')) {
      imported++;
      if (R.del) delete d[k][id];
      // A first prompt keeps its full text here; only its title travelled.
      // The same for a private line's document that comes back hidden (ticked on the other machine, say).
      else d[k][id] = unhideDoc(k, k === 'commits' && d[k][id] && STRIPPED(R.doc) ? { ...R.doc, body: d[k][id].body } : R.doc, d[k][id]);
      out.push(R.del ? { k, id, t: R.t, del: true } : { k, id, t: R.t, doc: R.doc });
      continue;
    }
    if (O) out.push(O.del ? { k, id, t: O.t, del: true } : { k, id, t: O.t, doc: O.doc });
    else if (R) out.push(R.del ? { k, id, t: R.t, del: true } : { k, id, t: R.t, doc: R.doc });
  }
  out.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const text = [canonical({ k: 'machine', id: machine, host, ...(homeId ? { home: homeId } : {}) }), ...out.map(x => canonical(x.del ? { del: true, id: x.id, k: x.k, t: x.t } : { doc: x.doc, id: x.id, k: x.k, t: x.t }))].join('\n') + '\n';
  return { text, imported, changed, moved, deleted, keys: out.filter(x => !x.del).map(x => `${x.k}/${x.id}`) };
}

function git(cwd, args, timeout = 20000) { // timeout 0: none
  try { return { ok: true, out: execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }).trim() }; }
  catch (e) { return { ok: false, out: String((e.stderr || '') + (e.stdout || '') || e.message).trim() }; }
}

// A rebase left half done (11-04: a sync cut off by its timeout left only the autostash) blocks every later pull. With no
// steps left, --quit ends it and keeps the autostash in the stash list; with steps left, --abort goes back to the start.
export function tidyRebase(mapDir) {
  const gitDir = path.resolve(mapDir, git(mapDir, ['rev-parse', '--git-dir']).out || '.git');
  for (const r of ['rebase-merge', 'rebase-apply']) {
    const at = path.join(gitDir, r);
    if (!fs.existsSync(at)) continue;
    const steps = ['git-rebase-todo', 'next'].some(f => fs.existsSync(path.join(at, f)));
    git(mapDir, ['rebase', steps ? '--abort' : '--quit'], 0);
    return steps ? 'aborted' : 'quit';
  }
  return null;
}
// Fetching goes over the network and keeps its timeout; the rebase is local and has none, so it is never cut off half
// way. A rebase that stops on a conflict is aborted: the sync reports it and the folder is as it was.
function pull(mapDir) {
  tidyRebase(mapDir);
  const f = git(mapDir, ['fetch', '-q']);
  if (!f.ok) return { ...f, net: true }; // the remote could not be reached: offline, pushed next time
  const r = git(mapDir, ['rebase', '-q', '--autostash', '@{u}'], 0);
  if (!r.ok) git(mapDir, ['rebase', '--abort'], 0);
  return r;
}
// More deletions than this in one sync is refused: a stale copy of the data looks just like that (11-04: 124).
export const DELETE_LIMIT = 50;
// A private line's text does not go through the map repository (other programs read that, and it is pushed to a
// server): it comes straight from the person's other machines, over ssh, for the hidden documents this one holds.
// The machines asked are the ones that wrote on those lines. One that does not answer is asked again at the next sync.
export function fetchPrivate(env = process.env, run = execFileSync) {
  const d = readData(env, { full: true });
  if (!hiddenLeft(d)) return 0;
  const me = readConfig(env).machine, from = new Set();
  for (const k of ['commits', 'sessions']) for (const x of Object.values(d[k])) if (privateLine(d, x.thread) && x.machine && x.machine !== me && /^[A-Za-z0-9_][\w.@-]*$/.test(x.machine)) from.add(x.machine);
  let n = 0;
  for (const m of from) {
    let docs;
    try { docs = JSON.parse(run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', m, `exec "$SHELL" -lc 'PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; trace-canvas private --dump'`], { encoding: 'utf8', timeout: 30000, maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { continue; } // off or unreachable: next time
    if (Array.isArray(docs)) n += mutate(dd => fillHidden(dd, docs) || false, env) || 0;
  }
  return n;
}

/** The machine whose file this is, if another host already writes it; setup refuses that name. */
export function machineOwner(mapDir, machine) {
  const { head } = readFile(path.join(mapDir, 'canvas', `${machine}.jsonl`));
  return head && head.host && head.host !== os.hostname() ? head.host : null;
}

/**
 * Pull, merge, write this machine's file, commit only that file, push (once more after a rejected
 * push). Offline is a result, not an error: the merge still happens and the commit waits for the
 * next sync. Never throws; one sync at a time per data folder.
 */
/**
 * Syncs in the background (cli sync --quiet), at most every 2 minutes: after a session ends, and from the page server
 * every 2 minutes, so what one machine logs shows on the other without anyone pressing Sync. Only once this machine has
 * synced by hand (its file exists), so the first sync stays a choice.
 */
// now: at once, past the 2-minute wait, and the other machines are asked to pull straight after (--nudge): for
// state another machine's page shows as it changes, such as an Autopilot switch.
export function syncSoon(cli, env = process.env, { now = false, spawnIt = spawn } = {}) {
  const cfg = readConfig(env);
  if (!cfg.map || !fs.existsSync(path.join(cfg.map, 'canvas', `${cfg.machine}.jsonl`))) return false;
  let last = 0;
  try { last = Number(fs.readFileSync(path.join(home(env), '.sync-last'), 'utf8')) || 0; } catch {} // never synced
  // 110 s, not 120: the page server asks every 120 s, and the sync it starts notes its start a little after the ask, so at
  // the next ask it was always just under 120 s before and every other one was skipped (it synced every 4 minutes).
  if (!now && Date.now() - last < 110000) return false;
  spawnIt(process.execPath, [cli, 'sync', '--quiet', ...(now ? ['--nudge'] : [])], { detached: true, stdio: 'ignore', env }).unref();
  return true;
}
// Each line's Autopilot state, to tell when it changed (the page server syncs at once then).
export const autopilotSig = d => JSON.stringify(Object.values(d.threads || {}).filter(t => t.autopilot).map(t => [t.id, t.autopilot.at, t.autopilot.session || '']).sort());

// How the last sync went, for the page: { at, failed, lastOk, others: { machine: when its file last changed } }.
const statusFile = env => path.join(home(env), '.sync-status.json');
// A to-do named by an id this machine has not seen (another machine's, not synced here yet): one sync, then once more.
export function retryAfterSync(fn, env = process.env) {
  try { return fn(); } catch (e) {
    if (!e.notHere) throw e;
    // Only where syncing was taken up (as syncSoon): a first sync would publish this whole canvas to the map's remote.
    const cfg = readConfig(env);
    if (!cfg.map || !fs.existsSync(path.join(cfg.map, 'canvas', `${cfg.machine}.jsonl`))) throw e;
    const r = runSync(env);
    if (r.error || r.busy) { e.message += r.busy ? ' (a sync is running; try again in a minute)' : ` (could not sync: ${r.error})`; throw e; }
    try { return fn(); } catch (e2) { if (e2.notHere) e2.message += ', even after syncing just now: if it was added on another machine, that machine may not have pushed it yet (trace-canvas sync there first)'; throw e2; }
  }
}
export function syncStatus(env = process.env) { try { return JSON.parse(fs.readFileSync(statusFile(env), 'utf8')); } catch { return null; } }
function noteStatus(env, failed, others) {
  const old = syncStatus(env) || {}, at = Date.now();
  try { fs.writeFileSync(statusFile(env), JSON.stringify({ at, failed: failed || null, failedSince: failed ? old.failedSince || at : null, lastOk: failed ? old.lastOk || null : at, others: others || old.others || {} })); } catch {} // it feeds the page's notice only: this sync's own result still goes back to the caller
}
// git's own "fatal:" or "error:" line when there is one: it names the cause (the index.lock that is in the way), where the
// last line was the advice after it.
const gitLine = out => String(out || '').split('\n').map(l => l.trim()).find(l => /^(fatal|error):/.test(l));
const firstErr = out => gitLine(out) || String(out || '').split('\n').map(l => l.trim()).filter(Boolean).pop() || 'unknown error';

export function runSync(env = process.env, { allowDeletes = env.TRACE_CANVAS_ALLOW_DELETES === '1', adopt = env.TRACE_CANVAS_ADOPT === '1' } = {}) {
  const cfg = readConfig(env), mapDir = cfg.map, machine = cfg.machine;
  if (!mapDir || !fs.existsSync(path.join(mapDir, '.git'))) return { error: 'No location map repository (setup --map, or clone it to ~/agent-map)' };
  const lock = path.join(home(env), '.sync-lock'), started = Date.now();
  try { fs.mkdirSync(lock); } catch {
    try { if (Date.now() - fs.statSync(lock).mtimeMs < 120000) return { busy: true }; } catch {} // the lock went away meanwhile
  }
  try {
    const dir = path.join(mapDir, 'canvas'), file = path.join(dir, `${machine}.jsonl`);
    fs.mkdirSync(dir, { recursive: true });
    let pulled = pull(mapDir);
    // One data folder writes a machine's file. A second folder under the same name (a test or demo instance with the
    // real machine name and the map in its environment, a stale copy) is refused before anything is read in or
    // written: on 11-04 such a copy deleted 124 records, twice. The file's head names the folder that writes it; a
    // file from before that is taken over only by a folder that has synced already, never by a new one.
    const head = readFile(file).head, synced = fs.existsSync(path.join(home(env), '.sync-last'));
    if (!adopt && head && (head.home ? head.home !== cfg.homeId : !synced)) {
      const error = `canvas/${machine}.jsonl is written by another data folder${head.host ? ` (on ${head.host})` : ''}, so nothing was written. A second copy of the data syncs under a machine name of its own (setup --machine <name>); if this folder takes that one's place, run: trace-canvas sync --adopt`;
      noteStatus(env, error);
      return { machine, error, refused: 'owner' };
    }
    const homeId = cfg.homeId || crypto.randomUUID();
    if (!cfg.homeId) writeConfig({ homeId }, env);
    const keysFile = path.join(home(env), '.sync-keys');
    let seen = null; // a folder that synced before .sync-keys existed deletes as before, once; a new folder deletes nothing
    try { seen = new Set(fs.readFileSync(keysFile, 'utf8').split('\n').filter(Boolean)); } catch { if (!fs.existsSync(path.join(home(env), '.sync-last'))) seen = new Set(); }
    // Keep a copy before the first sync rewrites line ids.
    const bak = `${dataFile(env)}.before-first-sync`;
    if (!fs.existsSync(file) && fs.existsSync(dataFile(env)) && !fs.existsSync(bak)) fs.copyFileSync(dataFile(env), bak);
    let res;
    let refused = false;
    mutate(d => {
      res = syncDocs(d, { dir, machine, seen, home: homeId });
      if (res.deleted > DELETE_LIMIT && !allowDeletes) { refused = true; return false; }
      return res.imported || res.moved ? undefined : false;
    }, env);
    if (refused) {
      const error = `this sync would delete ${res.deleted} records at once, so nothing was written; if that is meant, run: trace-canvas sync --allow-deletes`;
      noteStatus(env, error);
      return { machine, error, refused: res.deleted };
    }
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (res.text !== before) fs.writeFileSync(file, res.text);
    try { fetchPrivate(env); } catch {} // the text of private lines: a failure here leaves them hidden until the next sync
    fs.writeFileSync(keysFile, res.keys.join('\n'));
    let committed = false, pushed = false, error = null, pushError = null, again = null;
    if (git(mapDir, ['status', '--porcelain', '--', `canvas/${machine}.jsonl`]).out) {
      git(mapDir, ['add', '--', `canvas/${machine}.jsonl`]);
      const c = git(mapDir, ['commit', '-q', '-m', `canvas: ${machine}`, '--', `canvas/${machine}.jsonl`]);
      committed = c.ok;
      if (!c.ok) error = gitLine(c.out) || c.out.split('\n').slice(-3).join(' '); // a hook says why in its own words
    }
    if (!error && git(mapDir, ['rev-list', '--count', '@{u}..HEAD']).out !== '0') {
      const p1 = git(mapDir, ['push', '-q']); again = p1.ok ? null : pull(mapDir); const p2 = again && again.ok ? git(mapDir, ['push', '-q']) : null;
      pushed = p1.ok || !!(p2 && p2.ok);
      if (!pushed) { const out = (p2 || (again && !again.ok ? again : p1)).out; const said = String(out).split('\n').map(l => l.trim()).filter(l => /^remote:\s*\S/.test(l)).map(l => l.replace(/^remote:\s*/, '')).join(' ').slice(0, 300); pushError = said || firstErr(out); } // the remote's own words (a hook that refused it, which may warn first), not git's "failed to push"
    }
    // Each sync commits a whole snapshot: few objects, each megabytes, so git's own trigger (6,700 loose objects) never
    // came and the repository reached 436 MB where 38 MB packed. Packed here once about a hundred are loose (git
    // estimates the count), after the push so a sync is not held up; history is kept as it is.
    if (committed) git(mapDir, ['-c', 'gc.auto=100', '-c', 'gc.autoDetach=false', 'gc', '--auto', '-q'], 0);
    // When it started, not ended (see syncSoon's wait).
    fs.writeFileSync(path.join(home(env), '.sync-last'), String(started));
    // Commits that are still not on the remote mean the other machines do not have them: a failure, not a quiet "Committed".
    const unpushed = Number(git(mapDir, ['rev-list', '--count', '@{u}..HEAD']).out) || 0;
    const others = {};
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl') && f !== `${machine}.jsonl`) { const ct = Number(git(mapDir, ['log', '-1', '--format=%ct', '--', `canvas/${f}`]).out) * 1000; if (ct) others[f.slice(0, -6)] = ct; }
    // A pull that failed with the remote reached (a conflict, a detached HEAD, a file in the way) is no "offline": said
    // so, it was never looked into and the commits piled up unpushed.
    if (pushed || (again && again.ok)) pulled = { ok: true }; // the remote took ours (a first sync to an empty one) or the pull before the second push worked: nothing missed
    if (!error && !pulled.ok && !pulled.net) error = `could not pull: ${firstErr(pulled.out)}`;
    const failed = error || (!pulled.ok ? `could not pull: ${firstErr(pulled.out)}` : unpushed ? `${unpushed} commit${unpushed === 1 ? '' : 's'} not pushed${pushError ? `: ${pushError}` : ''}` : null);
    noteStatus(env, failed, others);
    // others: when each other machine last pushed, so "0 changes" can tell "nothing new" from "not pushed yet".
    return { machine, imported: res.imported, changed: res.changed, moved: res.moved, committed, pushed, unpushed, offline: !pulled.ok && !!pulled.net, error, others, ...(pushError ? { pushError } : {}) };
  } catch (e) {
    noteStatus(env, String(e && e.message || e));
    return { error: String(e && e.message || e) };
  } finally {
    try { fs.rmdirSync(lock); } catch {} // already removed; one left behind is taken as stale after 2 minutes
  }
}
