// File-backed store shared by the local server, the CLI and the Claude Code hooks.
// Everything lives in one JSON file guarded by a directory lock, so concurrent
// hook processes from parallel sessions never clobber each other.
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const COLS = ['threads', 'commits', 'edges'];
export const INBOX = 'inbox';
export const KINDS = ['idea', 'task', 'agent', 'decision', 'note', 'fork', 'merge'];
export const LINE_COLORS = ['#E4002B', '#0072CE', '#00A651', '#F29F05', '#8E3A96', '#00A0B0', '#A0522D', '#E5007E', '#5B6B7F', '#6CA425'];

export function home(env = process.env) {
  return env.TRACE_CANVAS_HOME || path.join(os.homedir(), '.trace-canvas');
}
export const dataFile = env => path.join(home(env), 'data.json');
const ownHome = env => !!env.TRACE_CANVAS_HOME && path.resolve(env.TRACE_CANVAS_HOME) !== path.join(os.homedir(), '.trace-canvas');
const lockDir = env => path.join(home(env), '.lock');
const configFile = env => path.join(home(env), 'config.json');

// One line of a JSON-lines file as an entry: null for a cut line and for JSON that is not an object (null, a number),
// which every reader skips; read as an entry, such a line threw and ended the whole read.
// The fields every reader of a record or line takes as they are (a list, text, a time): one of the wrong type, from the
// page, the phone or an imported file, made every file reader answer 500 (links "abc") or left the page empty (group 7).
const FIELD = { links: Array.isArray, files: Array.isArray, parents: Array.isArray, aliases: Array.isArray,
  ts: v => typeof v === 'number' && isFinite(v), title: v => typeof v === 'string', body: v => typeof v === 'string', name: v => typeof v === 'string',
  thread: v => typeof v === 'string', group: v => typeof v === 'string', parent: v => typeof v === 'string' };
export const badField = doc => Object.keys(FIELD).find(k => doc[k] != null && !FIELD[k](doc[k]));
// A time given as text ("2026-12-08", in an exported file or a record saved before the check) and a title given as a number
// are read into shape, for every collection, before the check: refused, they made a page import half fail and such a record
// impossible to edit. Numbers stay as they are (parseTs would take a small one for seconds).
export const shapeDoc = doc => ({ ...doc, ...(typeof doc.ts === 'string' ? { ts: parseTs(doc.ts) } : {}), ...(typeof doc.title === 'number' ? { title: String(doc.title) } : {}) });
const badImport = (col, doc) => { const bad = doc && typeof doc === 'object' && badField(shapeDoc(doc)); if (bad) throw new Error(`${col} ${doc.id}: ${bad} has the wrong type, so nothing was imported`); };
export const checkImport = data => { for (const col of COLS) { const v = data && data[col]; for (const doc of Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []) badImport(col, doc); } };
export const jsonLine = l => { try { const j = JSON.parse(l); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } };
export const uid = prefix => prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
// Stable ids: the same session captured twice, or the same repository's line on two machines, gets one id.
export function hashId(prefix, s) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822519); }
  return prefix + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// sessions: the line each agent session stays on (see hook.mjs). Not a document collection: only the
// hooks and the bind tools write it.
export function emptyData() { return { version: 1, threads: {}, commits: {}, edges: {}, sessions: {} }; }

// Only a missing file is an empty canvas. A file that cannot be read (cut short, not JSON) throws: read as empty, the
// next write (any hook, the page, a sync) would replace the whole canvas with nothing.
// A private line (thread.private): the person reads it on the page, and the local model (the agent "local") works on it.
// Every other reader gets it hidden: that the line is there, its name, and its records without their text, so a
// cloud agent's tools, hooks and commands never carry what is on it. The page server says it may read (allowPrivate);
// the local model's tools and hooks run with TRACE_CANVAS_AGENT=local.
// ponytail: this is not a lock. Any process of this user can read data.json itself, set that variable, or ask the page's
// API. It keeps the text out of what agents are handed, not out of reach of one that goes looking: that is a rule for them.
export const PRIVATE_TITLE = '(private)';
const HIDE = { commits: ['body', 'result', 'evidence', 'links', 'files', 'summary', 'root', 'repo', 'lessons', 'retro', 'place', 'to'], threads: ['goal', 'note', 'history', 'evolve'], sessions: ['title', 'mergedNote'] };
let pageReader = false;
export const allowPrivate = () => { pageReader = true; };
// A request the page server answers hidden all the same (the phone's entry, unless the person opened it): fn runs with
// private lines hidden, whatever the process may read.
const hiddenRun = new AsyncLocalStorage();
export const readHidden = fn => hiddenRun.run(true, fn);
export const mayReadPrivate = (env = process.env) => !hiddenRun.getStore() && (pageReader || env.TRACE_CANVAS_AGENT === 'local');
const textFields = k => [...HIDE[k], ...(k === 'commits' ? ['title'] : [])];
// What a document's hidden text comes to: the hidden document carries it, so a machine knows whether the text it holds
// is the text that document stands for, and asks the other machine for it when it is not (src/sync.mjs).
export const textHash = (k, doc) => createHash('sha256').update(JSON.stringify(textFields(k).map(f => doc[f] ?? null))).digest('hex').slice(0, 32);
export const isPrivate = (d, tid) => !!(tid && Object.hasOwn(d.threads, tid) && d.threads[tid].private);
/** One document as a reader who may not read private lines gets it (k: threads, commits, sessions); others as they are. */
export function hideDoc(d, k, doc) {
  if (!HIDE[k] || !doc || !isPrivate(d, k === 'threads' ? doc.id : doc.thread)) return doc;
  if (doc.hidden) return doc; // hidden already (it came from another machine, its text not fetched yet)
  const out = { ...doc, hidden: true, hiddenHash: textHash(k, doc) };
  for (const f of HIDE[k]) delete out[f];
  if (k === 'commits') out.title = PRIVATE_TITLE;
  return out;
}
/** What a hidden document lost is put back from the copy this machine holds (a sync brings only the hidden one back). */
export function unhideDoc(k, hidden, mine) {
  if (!hidden || !hidden.hidden || !mine || mine.hidden) return hidden;
  // Only the text the hidden document stands for: text changed on the other machine since is fetched from it (fillHidden).
  if (hidden.hiddenHash && textHash(k, mine) !== hidden.hiddenHash) return hidden;
  const out = { ...hidden };
  delete out.hidden; delete out.hiddenHash;
  for (const f of textFields(k)) if (f in mine) out[f] = mine[f];
  return out;
}
/** The private lines' documents in full, for another machine of the person's to take the text from (trace-canvas private --dump). */
export function privateDocs(d) {
  const out = [];
  for (const k of Object.keys(HIDE)) for (const doc of Object.values(d[k])) if (!doc.hidden && isPrivate(d, k === 'threads' ? doc.id : doc.thread)) out.push({ k, doc });
  return out;
}
/** Hidden documents here get their text from full ones (another machine's privateDocs) when it is the text they stand for. Returns how many. */
export function fillHidden(d, docs) {
  let n = 0;
  for (const { k, doc } of docs) {
    const mine = HIDE[k] && doc && Object.hasOwn(d[k], doc.id) ? d[k][doc.id] : null;
    if (!mine || !mine.hidden || doc.hidden || (mine.hiddenHash && textHash(k, doc) !== mine.hiddenHash)) continue;
    const out = { ...mine };
    delete out.hidden; delete out.hiddenHash;
    for (const f of textFields(k)) if (f in doc) out[f] = doc[f];
    d[k][doc.id] = out; n++;
  }
  return n;
}
export const hiddenLeft = d => Object.keys(HIDE).some(k => Object.values(d[k]).some(x => x.hidden));
function hideAll(d) {
  if (!Object.values(d.threads).some(t => t.private)) return d;
  for (const k of Object.keys(HIDE)) for (const [id, doc] of Object.entries(d[k])) d[k][id] = hideDoc(d, k, doc);
  return d;
}
/** The canvas as this reader may see it. full: all of it, for code that works on the data and shows none of it (a sync, the local run's own checks). */
export function readData(env, { full = false } = {}) {
  const d = readFull(env);
  return full || mayReadPrivate(env || process.env) ? d : hideAll(d);
}
function readFull(env) {
  let text;
  try { text = fs.readFileSync(dataFile(env), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return emptyData(); throw e; }
  let d;
  try { d = JSON.parse(text); } catch (e) { d = e; }
  if (!d || typeof d !== 'object' || Array.isArray(d) || d instanceof Error) {
    throw new Error(`${dataFile(env)} could not be read (${d instanceof Error ? d.message : 'not a canvas'}), so nothing was written. Repair the file or put a backup in its place.`);
  }
  for (const c of [...COLS, 'sessions']) if (!d[c] || typeof d[c] !== 'object' || Array.isArray(d[c])) d[c] = {};
  return d;
}

// Written whole or not at all: a process killed half way leaves the old file, never half of the new one.
// A write that fails (a full disk) leaves no .tmp beside the file.
function writeWhole(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}
// A canvas that is a link (kept in a synced folder) is written where it points: renamed over, the link became a file of
// its own here and the canvas there got nothing more. A link to nothing (that folder not mounted) is not written over.
// config.json is not followed: a link into a dotfiles repository would get the phone's token and this folder's homeId.
function writeData(d, env) {
  let file = dataFile(env);
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    try { file = fs.realpathSync(file); } catch { throw new Error(`${dataFile(env)} is a link to ${fs.readlinkSync(dataFile(env))}, which is not there (a folder not mounted?), so nothing was written.`); }
  }
  writeWhole(file, JSON.stringify(d));
}

export function withLock(fn, env) {
  fs.mkdirSync(home(env), { recursive: true });
  const dir = lockDir(env);
  for (;;) {
    try { fs.mkdirSync(dir); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Only a lock this old is one a killed process left behind. A waiter never takes a younger one however long it has
      // waited: the holder is still writing, and its write would replace the waiter's.
      // ponytail: age, not the holder's pid; a write that takes 15 s (a canvas many times today's) would need the pid.
      let stale = false;
      try { stale = Date.now() - fs.statSync(dir).mtimeMs > 15000; } catch {} // the lock went away meanwhile: the loop tries again
      // A stale lock may be a file or hold files (not one this code made): removed all the same. One that cannot be removed
      // is an error, not a loop that spins forever.
      if (stale) { try { fs.rmSync(dir, { recursive: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; } continue; } // ENOENT: another process removed it first
      sleepSync(10);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(dir); } catch {} } // already removed
}

// Runs fn(data) under the lock. fn returns false to skip the write. While it runs, new records and
// lines are stamped with the machine of env's data folder.
let current = process.env;
export function mutate(fn, env) {
  return withLock(() => {
    const d = readFull(env), prev = current;
    current = env || process.env;
    try {
      const r = fn(d);
      if (r !== false) { settleMerged(d); writeData(d, env); }
      return r;
    } finally { current = prev; }
  }, env);
}

export function readConfig(env = process.env) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(configFile(env), 'utf8')); } catch {} // no config file yet: the defaults
  return {
    lang: env.TRACE_CANVAS_LANG || file.lang || 'en',
    langSet: !!(env.TRACE_CANVAS_LANG || file.lang), // chosen, not the default
    group: env.TRACE_CANVAS_GROUP || file.group || 'branch',
    prompts: env.TRACE_CANVAS_PROMPTS || file.prompts || 'first',
    turns: env.TRACE_CANVAS_TURNS || file.turns || 'changes',
    // The location map (key_locations.yaml + tools/where.py); ~/agent-map when it exists.
    // A data folder of its own (TRACE_CANVAS_HOME: tests, a dev copy) syncs only where it is told to, never to ~/agent-map by default.
    map: env.TRACE_CANVAS_MAP || file.map || (!ownHome(env) && fs.existsSync(path.join(os.homedir(), 'agent-map', 'tools', 'where.py')) ? path.join(os.homedir(), 'agent-map') : ''),
    // Which computer this is, as the location map names it (setup --machine); records and sessions carry it.
    machine: env.TRACE_CANVAS_MACHINE || file.machine || os.hostname().split('.')[0].toLowerCase(),
    // Phone access (trace-canvas phone): { host, ip, bind, port?, token }, or null when off.
    phone: file.phone || null,
    // The live bar also shows other machines' running sessions, read over ssh (More → Other machines' sessions).
    awayLive: !!file.awayLive,
    // This data folder's own id (given at its first sync): the sync file it writes carries it, so a second folder under the same machine name cannot write that file.
    homeId: file.homeId || '',
    // Agents a dispatch or Autopilot starts on this machine run in a detached tmux session instead of a terminal tab.
    detach: !!file.detach,
    // macOS: the terminal agents open in, 'iterm' (a new tab) or 'terminal' (a new window); empty: iTerm2 when installed.
    terminal: file.terminal || '',
    // A commit made on another machine, with no clone here, is read from that machine over ssh (More → Other machines' changes).
    awayGit: file.awayGit !== false,
  };
}
const machines = new Map(); // data folder → machine name; ponytail: read once per process
export function machineName(env = process.env) {
  const h = home(env);
  if (!machines.has(h)) machines.set(h, readConfig(env).machine);
  return machines.get(h);
}
// Two paths to one place are one place: a folder reached through a symlink (macOS's /tmp and /var are /private/tmp and
// /private/var), with or without a trailing slash, relative or not. Every comparison of folders on this machine goes
// through these two; a path that no longer exists is compared as written. (A path on another machine is only text: not for these.)
const realPlace = p => { try { return fs.realpathSync(String(p)); } catch { return path.resolve(String(p)); } };
export const samePlace = (a, b) => !!a && !!b && realPlace(a) === realPlace(b);
export const insidePlace = (p, dir) => { if (!p || !dir) return false; const a = realPlace(p), b = realPlace(dir); return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep); };
// A config file that cannot be read is not replaced by the patch alone: that lost the phone token, the map and the
// data folder's sync id (homeId), after which the sync refused to write. Reading it (readConfig) still falls back to the defaults.
export function writeConfig(patch, env) {
  fs.mkdirSync(home(env), { recursive: true });
  let file = {}, text = null;
  try { text = fs.readFileSync(configFile(env), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; } // no config file yet: the defaults
  if (text !== null) {
    try { file = JSON.parse(text); } catch (e) { file = e; }
    if (!file || typeof file !== 'object' || Array.isArray(file) || file instanceof Error) throw new Error(`${configFile(env)} could not be read, so the setting was not saved. Repair the file (or remove it to start from the defaults).`);
  }
  writeWhole(configFile(env), JSON.stringify({ ...file, ...patch }, null, 2));
}

export function toArrays(d) {
  return { threads: Object.values(d.threads), commits: Object.values(d.commits), edges: Object.values(d.edges) };
}

export function threadIdOf(d, c) { return c && c.thread && d.threads[c.thread] ? c.thread : INBOX; }

// A line by id or by key. A combine leaves the folded lines' ids and keys on the line that kept
// their records (aliases), so bindings and folders that pointed at them still find it.
const aliased = (d, ref) => Object.values(d.threads).find(t => (t.aliases || []).includes(ref)) || null;
// Own lines only: a name such as "constructor" is a line's name, not something every object has.
export const threadById = (d, id) => (id && ((Object.hasOwn(d.threads, id) && d.threads[id]) || aliased(d, id))) || null;
export const threadByKey = (d, key) => (key && (Object.values(d.threads).find(t => t.key === key) || aliased(d, key))) || null;
// The line that keeps a combine's records takes the first key if it had none; the folded lines'
// ids and other keys become its aliases. app/index.html does the same in mergeMany.
export function absorb(target, gone) {
  const keys = gone.map(g => g.key).filter(Boolean);
  if (!target.key && keys.length) target.key = keys.shift();
  target.aliases = [...new Set([...(target.aliases || []), ...keys, ...gone.flatMap(g => [g.id, ...(g.aliases || [])])])];
}

// The line a merged line leads to (itself when it is not merged): work goes on there after a merge.
export function leadsTo(d, t) {
  for (const seen = new Set(); t && t.status === 'merged' && d.threads[t.mergedInto] && !seen.has(t.id); t = d.threads[t.mergedInto]) seen.add(t.id);
  return t;
}
// After a merge that keeps the source line, its sessions and its open to-dos go on on the line it went into
// (finished to-dos stay as history); when the merge is undone they go back. Run on every write, so every way of
// merging and unmerging (page, MCP, a git merge) is covered. Each moved one keeps the line it came from and the
// line it was put on: moved by hand since (bound elsewhere, dragged to another line), it is left where it is.
function follow(d, x, from, to, movable) {
  if (x[from] && (!d.threads[x[from]] || (x[to] ?? x.thread) !== x.thread)) { delete x[from]; delete x[to]; }
  const base = d.threads[x[from] || x.thread], want = base && leadsTo(d, base).id;
  if (!want || want === x.thread || !(x[from] || movable)) return '';
  x[from] ||= x.thread; x.thread = x[to] = want;
  if (want !== x[from]) return 'merged';
  delete x[from]; delete x[to];
  return 'undone';
}
// A line's group change takes along the lines under it: lines merged into it always (they sit in its card), and its
// forks that were in the group it left, so a fork someone put elsewhere stays there.
export function regroup(d, id, from, to, seen = new Set([id])) {
  for (const t of Object.values(d.threads)) {
    const merged = t.status === 'merged' && t.mergedInto === id;
    if (seen.has(t.id) || !(merged || (t.parent === id && (t.group || '') === from))) continue;
    seen.add(t.id);
    if (to) t.group = to; else delete t.group;
    regroup(d, t.id, from, to, seen);
  }
}
export function settleMerged(d) {
  // A merged line is drawn inside the card of the line it leads to, so it is in that line's group.
  for (const t of Object.values(d.threads)) { const to = leadsTo(d, t); if (to !== t && (t.group || '') !== (to.group || '')) { if (to.group) t.group = to.group; else delete t.group; } }
  for (const s of Object.values(d.sessions || {})) { const how = follow(d, s, 'mergedFrom', 'mergedTo', true); if (how) s.mergedNote = how; }
  // Open to-dos go to the line theirs was merged into; so does anything written on a merged line after its merge
  // (a session that had not followed yet, or another machine's older copy): it was never part of what was merged.
  const mergedAt = {};
  for (const c of Object.values(d.commits)) if (c.kind === 'merge' && c.mergeOf) mergedAt[c.mergeOf] = Math.max(mergedAt[c.mergeOf] || 0, c.ts);
  for (const c of Object.values(d.commits)) follow(d, c, 'movedFrom', 'movedTo', (isTodo(c) && !c.done) || (c.kind !== 'merge' && c.ts > mergedAt[c.thread]));
}

// Points everything that refers to line `from` at line `to`.
function retarget(d, from, to) {
  for (const c of Object.values(d.commits)) { if (c.thread === from) c.thread = to; if (c.mergeOf === from) c.mergeOf = to; }
  for (const t of Object.values(d.threads)) { if (t.parent === from) t.parent = to; if (t.mergedInto === from) t.mergedInto = to; }
  for (const e of Object.values(d.edges)) { if (e.from === from) e.from = to; if (e.to === from) e.to = to; if (e.from === e.to) delete d.edges[e.id]; }
  for (const s of Object.values(d.sessions || {})) if (s.thread === from) s.thread = to;
}
/**
 * Gives every line with a key the id hashId('t', key), so the same repository's line made on two
 * machines is one line once they sync. The old id stays as an alias. If that id is taken already
 * (the other machine's copy arrived first), the two are folded into one. Returns how many moved.
 */
export function canonicalize(d) {
  let n = 0;
  for (const t of Object.values(d.threads)) {
    const want = t.key ? hashId('t', t.key) : null;
    if (!want || t.id === want) continue;
    const old = t.id, there = d.threads[want];
    delete d.threads[old];
    if (there) absorb(there, [t]); else d.threads[want] = { ...t, id: want, aliases: [...new Set([...(t.aliases || []), old])] };
    retarget(d, old, want);
    n++;
  }
  return n;
}

// A record filed into a Quest (its quest: the Quest's id) is drawn inside that card, not on the line; to-dos stay on the line.
export const questStep = c => !!c.quest && c.kind !== 'task';
export function lastCommit(d, tid) {
  let best = null;
  // A step inside a Quest is not a station of the line, so the line's next record does not hang from it.
  for (const c of Object.values(d.commits)) if (!questStep(c) && threadIdOf(d, c) === tid && (!best || c.ts > best.ts)) best = c;
  return best;
}

// A name as typed either way: full-width ASCII and the ideographic space (论文：x, Ａ) as half-width, runs of spaces as one,
// any case. Only that: NFKC also made ① 1, Ⅱ II and ₂ 2, so 实验① and 实验1 became one line.
export const nameKey = s => String(s || '').replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ').trim().replace(/\s+/g, ' ').toLowerCase();
export function findThreadByName(d, name) {
  // Full- and half-width forms (论文：x and 论文:x) and runs of spaces are one name: either made a second line.
  const key = nameKey, n = key(name);
  if (!n) return null;
  if (n === INBOX || n === '收件箱') return INBOX;
  if (Object.hasOwn(d.threads, name)) return name;
  for (const t of Object.values(d.threads)) if (key(t.name) === n) return t.id;
  return null;
}

// Same placement rule as the page: inbox sits at (0,0), threads fill columns to its right.
function freeSpot(d, near) {
  const pts = Object.values(d.threads).map(t => [t.x || 0, t.y || 0]).concat([[0, 0]]);
  const free = (x, y) => pts.every(([px, py]) => Math.abs(px - x) > 220 || Math.abs(py - y) > 170);
  if (near) {
    for (let k = 0; k < 14; k++) {
      const dy = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 190;
      const x = (near.x || 0) + 300, y = (near.y || 0) + dy;
      if (free(x, y)) return { x, y };
    }
  }
  for (let r = 0; r < 200; r++) for (let c = 1; c <= 4; c++) { const x = c * 300, y = r * 250; if (free(x, y)) return { x, y }; }
  return { x: 300, y: pts.length * 250 };
}

export function createThread(d, { id, name, key = null, parent = null, forkOf = null, note = '', extra = {} }) {
  const used = new Set(Object.values(d.threads).map(t => t.color));
  const color = LINE_COLORS.find(c => !used.has(c)) || LINE_COLORS[Object.keys(d.threads).length % LINE_COLORS.length];
  const near = parent && d.threads[parent] ? d.threads[parent] : null;
  const pos = freeSpot(d, near);
  const t = { id: id || uid('t'), name: String(name || 'Thread').slice(0, 120), color, status: 'active', createdAt: Date.now(), parent, forkOf, mergedInto: null, x: pos.x, y: pos.y, note, ...(key ? { key } : {}), machine: machineName(current), ...extra };
  d.threads[t.id] = t;
  return t;
}

export function ensureThread(d, name) {
  const t = threadById(d, name); // an id, also one a line had before it got a stable one
  const nm = String(name).trim().slice(0, 120); // as a line keeps it: found by the full name, a longer one made a new line every time
  if (!t && !nm) throw new Error('A line needs a name: this one is blank'); // it made a line called "Thread"
  return t ? t.id : findThreadByName(d, nm) || createThread(d, { name: nm }).id;
}

// A to-do is a task meant to be ticked. The first instruction of a session, which hooks and
// capture log as a task, is a record of what was asked, not a to-do; next steps Claude
// writes as highlights are to-dos.
export const isTodo = c => c.kind === 'task' && !(c.session && !c.highlight);
// An Autopilot agent's question on a to-do it cannot decide, naming the to-do's id: it goes on with the next one.
// A to-do sent back this many times is not tried again: the agent asks the person how to change it.
export const RETURN_LIMIT = 3;
export const AUTOPILOT_ASK = /^(Question|问题)\s*[:：]/i;
// A to-do an Autopilot agent handed to a subagent of its own (a worker), naming its id: the agent checks and ticks it later.
export const AUTOPILOT_WORKER = /^(Worker|并行)\s*[:：]/i;
// The record an Autopilot agent writes when it has done what is open, before it waits for more (src/ops.mjs).
export const AUTOPILOT_END = /^Autopilot (summary|小结)/i;
// Self-iteration (evolve): each round ends in one decision titled "Evolve round N: kept|reverted · …" (src/ops.mjs evolveRules).
export const EVOLVE_ROUND = /^(Evolve round|自迭代(?:\s*第)?)\s*\d+/i;
/** A line's self-iteration settings as given (the page or the API): the measure is required, the budget is capped. */
export function evolveConfig(e) {
  if (!e || typeof e !== 'object') return null;
  const metric = String(e.metric || '').trim().slice(0, 600), num = (v, lo, hi, dflt) => Math.min(hi, Math.max(lo, Math.round(Number(v)) || dflt));
  if (!metric) throw new Error('Self-iteration needs a measure: how a round is judged better or worse');
  return { metric, rounds: num(e.rounds, 1, 20, 5), hours: num(e.hours, 1, 168, 24), limits: String(e.limits || '').trim().slice(0, 600) };
}
// `last`: a Map of each line's last record, kept across many calls (an import): finding it by a scan of every record each
// time made importing 5000 records into a 40000-record canvas take 34 s, past the 15 s after which others take the lock.
export function addCommit(d, { thread, kind = 'idea', title, body = '', links = [], agent = '', ts = Date.now(), parents, extra = {} }, last = null) {
  // A record for a merged line goes to the line it was merged into (the merge record itself stays where it is put).
  const at = thread === INBOX ? null : threadById(d, thread), tid = at ? (kind === 'merge' ? at : leadsTo(d, at)).id : INBOX;
  // Given parents (git history, a merge, a fork) need no scan for the line's last record: it went unused.
  const prev = extra.quest || parents ? null : last && last.has(tid) ? last.get(tid) : lastCommit(d, tid);
  const c = {
    id: uid('c'), thread: tid, kind: KINDS.includes(kind) ? kind : 'agent',
    title: String(title || '').slice(0, 500), body: String(body || '').slice(0, 8000),
    links: (Array.isArray(links) ? links : []).filter(l => typeof l === 'string' || typeof l === 'number').map(String).slice(0, 20), agent: String(agent || ''), ts, // a link that is an object was kept as "[object Object]"
    parents: parents || (prev ? [prev.id] : []), done: false, machine: machineName(current), ...extra,
  };
  d.commits[c.id] = c;
  if (last && !extra.quest) { if (parents) last.delete(tid); else last.set(tid, prev && !(c.ts > prev.ts) ? prev : c); } // as lastCommit would find it: the latest, the first of equals
  const t = d.threads[tid];
  if (t && t.status === 'parked' && kind !== 'merge') t.status = 'active';
  return c;
}

export function parseTs(v) {
  if (typeof v === 'number' && isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') { const t = Date.parse(v); if (!isNaN(t)) return t; }
  return Date.now();
}

// Accepts a full export ({threads, commits, edges}) or agent records
// (one JSON object, an array of them, or JSON lines).
export function importText(d, text, { defaultThread = INBOX } = {}) {
  text = String(text || '').trim();
  let data = null, bad = '';
  try { data = JSON.parse(text); } catch (e) { bad = e.message; } // not JSON: read below as text, or refused there
  const validId = id => typeof id === 'string' && /^[\w\-.~:@+]{1,180}$/.test(id);
  if (data && !Array.isArray(data) && typeof data === 'object' && (Array.isArray(data.threads) || Array.isArray(data.commits))) {
    let n = 0;
    checkImport(data);
    for (const col of COLS) for (const doc of data[col] || []) if (doc && validId(doc.id)) { d[col][doc.id] = col === 'commits' ? { ...doc, ts: parseTs(doc.ts), title: String(doc.title ?? '') } : shapeDoc(doc); n++; }
    return n;
  }
  let recs;
  if (Array.isArray(data)) recs = data;
  else if (data && typeof data === 'object') recs = [data];
  else recs = text.split('\n').map(l => { const s = l.trim().replace(/,$/, ''); if (!s.startsWith('{')) return null; try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
  let n = 0;
  const last = new Map(); // each line's last record, for the next one to hang from
  for (const r of recs) {
    if (!r || typeof r !== 'object') continue;
    const title = String(r.title || r.summary || r.text || '').trim();
    if (!title) continue;
    addCommit(d, {
      // Blank, 0 or false: the default line, as before (a blank name now throws in ensureThread).
      thread: r.thread == null || (typeof r.thread !== 'object' && !String(r.thread || '').trim()) ? defaultThread : typeof r.thread === 'object' ? (() => { throw new Error(`"${title.slice(0, 60)}": its thread is not a name, so nothing was imported`); })() : ensureThread(d, String(r.thread)),
      kind: ['idea', 'task', 'agent', 'decision', 'note'].includes(r.kind) ? r.kind : 'agent',
      title,
      body: typeof r.body === 'string' ? r.body : (r.body ? JSON.stringify(r.body) : ''),
      links: Array.isArray(r.links) ? r.links : (r.link ? [r.link] : []),
      agent: r.agent || '', ts: parseTs(r.ts),
    }, last);
    n++;
  }
  // A truncated backup or the wrong file read as nothing, and the import said it took 0 items as if done. Empty input or [] stays a quiet 0; a package.json, a transcript or [{"id":1}] read as nothing is refused.
  if (!n && text && !(Array.isArray(data) && !data.length)) throw new Error(`Nothing there reads as records${/^[[{]/.test(text) && bad ? ` (not whole JSON: ${bad})` : ''}; nothing was imported`);
  return n;
}

// A thread's goal has its own field. Older data kept it in `note`, which also holds system notes
// (the repository path hooks stored, "Combined from …" after a combine); those lines are not a goal.
const SYSTEM_NOTE = /^(\/|~\/)\S*$|^(\/|~\/).*\/.*$|^Combined from |^由 .+ 合并而来$/;
export const goalOf = th => {
  if (!th) return '';
  if (th.goal != null) return String(th.goal).trim();
  return String(th.note || '').split('\n').map(l => l.trim()).filter(l => l && !SYSTEM_NOTE.test(l)).join('\n');
};
