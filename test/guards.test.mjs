// The guards that keep data safe, each test written for a deliberate bug (a mutant) the rest of the suite let through
// (round 50 of the robustness experiment): G-S* for src/store.mjs, G-Y* for src/sync.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { addCommit, createThread, emptyData, hashId, importText, mutate, parseTs, readData } from '../src/store.mjs';
import { mergeDataset } from '../src/ops.mjs';
import { runSync, syncDocs } from '../src/sync.mjs';

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const root = process.getuid && process.getuid() === 0; // permissions do not stop root
const STORE = JSON.stringify(new URL('../src/store.mjs', import.meta.url).href);
// A mutate in a child process with a time limit: a lock bug spins forever instead of failing.
const mutateApart = (env, ms = 8000) => spawnSync(process.execPath, ['--input-type=module', '-e', `import { mutate } from ${STORE}; mutate(d => { d.threads.a = { id: 'a' }; }, process.env);`], { env, timeout: ms, encoding: 'utf8' });

// ---- store.mjs ----

test('G-S1 a data file this process may not read is not taken for an empty canvas and written over', { skip: root }, () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: tmp('tc-g-eacces-') };
  mutate(d => { d.threads.keep = { id: 'keep', name: 'Keep' }; }, env);
  const file = path.join(env.TRACE_CANVAS_HOME, 'data.json'), good = fs.readFileSync(file, 'utf8');
  fs.chmodSync(file, 0o000);
  try { assert.throws(() => mutate(d => { d.threads.b = { id: 'b' }; }, env), /EACCES/); }
  finally { fs.chmodSync(file, 0o600); }
  assert.equal(fs.readFileSync(file, 'utf8'), good);
});

test('G-S4 a collection saved as a list is read as an empty map, so a record added to it is kept', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: tmp('tc-g-list-') };
  fs.writeFileSync(path.join(env.TRACE_CANVAS_HOME, 'data.json'), JSON.stringify({ version: 1, threads: {}, commits: [], edges: {}, sessions: {} }));
  mutate(d => { addCommit(d, { title: 'kept' }); }, env);
  assert.deepEqual(Object.values(readData(env).commits).map(c => c.title), ['kept']);
});

test('G-S5/S6 a write that fails is an error and leaves no .tmp beside the file', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: tmp('tc-g-wfail-') };
  const file = path.join(env.TRACE_CANVAS_HOME, 'data.json');
  mutate(d => { d.threads.a = { id: 'a' }; }, env);
  // Something in the way of the rename: data.json became a folder with a file in it while the write ran.
  assert.throws(() => mutate(d => { d.threads.b = { id: 'b' }; fs.rmSync(file); fs.mkdirSync(file); fs.writeFileSync(path.join(file, 'x'), ''); }, env));
  assert.deepEqual(fs.readdirSync(env.TRACE_CANVAS_HOME).filter(f => f.endsWith('.tmp')), []);
});

test('G-S10 a lock left 20 s ago by a killed process is taken, not waited on for ever', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: tmp('tc-g-stale20-') };
  const lock = path.join(env.TRACE_CANVAS_HOME, '.lock'), old = new Date(Date.now() - 20e3);
  fs.mkdirSync(lock); fs.utimesSync(lock, old, old);
  const r = mutateApart(env);
  assert.equal(r.status, 0, r.stderr || 'timed out');
  assert.ok(readData(env).threads.a);
});

test('G-S11/S12 a lock that cannot be made or a stale one that cannot be removed is an error, not a loop', { skip: root }, () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: tmp('tc-g-rolock-') };
  fs.chmodSync(env.TRACE_CANVAS_HOME, 0o555); // no .lock yet, and none can be made
  try {
    const r = mutateApart(env);
    assert.notEqual(r.signal, 'SIGTERM', 'spun until killed'); assert.match(r.stderr, /EACCES/);
    fs.chmodSync(env.TRACE_CANVAS_HOME, 0o755);
    const lock = path.join(env.TRACE_CANVAS_HOME, '.lock'), old = new Date(Date.now() - 3600e3);
    fs.mkdirSync(lock); fs.utimesSync(lock, old, old);
    fs.chmodSync(env.TRACE_CANVAS_HOME, 0o555); // stale, but the folder it is in cannot be changed
    const s = mutateApart(env);
    assert.notEqual(s.signal, 'SIGTERM', 'spun until killed'); assert.match(s.stderr, /EACCES/);
  } finally { fs.chmodSync(env.TRACE_CANVAS_HOME, 0o755); }
});

test('G-S16 an imported time that is no finite number (1e999) is refused', () => {
  assert.throws(() => importText(emptyData(), '{"threads":[{"id":"t1","name":"A","ts":1e999}],"commits":[]}'), /ts has the wrong type/);
});

test('G-S19 a data.json merged in (collections as maps) is checked like an export', () => {
  assert.throws(() => mergeDataset(emptyData(), { threads: { t1: { id: 't1', name: 5 } }, commits: {}, edges: {} }), /name has the wrong type/);
});

test('G-S20/S23 a merge record stays on the merged line and does not wake a parked one', () => {
  const d = emptyData();
  const into = createThread(d, { id: 'into', name: 'Into' }), from = createThread(d, { id: 'from', name: 'From' });
  from.status = 'merged'; from.mergedInto = 'into'; into.status = 'parked';
  assert.equal(addCommit(d, { thread: 'from', kind: 'merge', title: 'merge' }).thread, 'from');
  addCommit(d, { thread: 'into', kind: 'merge', title: 'merge 2' });
  assert.equal(d.threads.into.status, 'parked');
});

test('G-S24/S26 a time in seconds is read as milliseconds', () => {
  assert.equal(parseTs(1700000000), 1700000000000);
  assert.equal(parseTs(1700000000000), 1700000000000);
});

// ---- sync.mjs ----

// Each machine's syncDocs over one folder, its file written back as runSync does.
const folder = () => { const dir = tmp('tc-g-sync-'); return { dir, put: (m, d, now, o = {}) => { const r = syncDocs(d, { dir, machine: m, now, ...o }); fs.writeFileSync(path.join(dir, `${m}.jsonl`), r.text); return r; } }; };

test('G-Y1 a record of ours whose ts is text that is no date is not counted as changed at every sync', () => {
  const { put } = folder();
  const mac = emptyData(); mac.commits.c1 = { id: 'c1', thread: 'inbox', title: 'x', ts: 'soon' };
  put('mac', mac, 100);
  assert.equal(put('mac', mac, 200).changed, 0);
});

test('G-Y5/Y13/Y14 two versions with the same time end up the same on every machine', () => {
  const { put } = folder();
  const base = emptyData(); createThread(base, { id: 't1', name: 'Methods' });
  const a = structuredClone(base), b = structuredClone(base), c = emptyData();
  a.threads.t1.name = 'A'; b.threads.t1.name = 'B';
  put('mac', a, 100); put('lab', b, 100); // both stamped 100
  put('aaa', c, 150); // a third machine reads both
  put('mac', a, 200); put('lab', b, 200); put('mac', a, 300);
  assert.equal(a.threads.t1.name, b.threads.t1.name);
  assert.equal(c.threads.t1.name, a.threads.t1.name);
});

test('G-Y7 a record taken back from our own file takes another machine\'s newer version of it', () => {
  const { dir, put } = folder();
  const lab = emptyData(); createThread(lab, { id: 't1', name: 'old' }); put('lab', lab, 100);
  const mac = emptyData(); put('mac', mac, 150); // mac takes t1 (t 100) into its file
  lab.threads.t1.name = 'new'; put('lab', lab, 200);
  const copy = emptyData(); // a folder that never held t1 syncs as mac
  syncDocs(copy, { dir, machine: 'mac', now: 300, seen: new Set() });
  assert.equal(copy.threads.t1.name, 'new');
});

test('G-Y10 a change made on a slow clock after taking a version stamped ahead wins, whatever the names', () => {
  const { put } = folder();
  const base = emptyData(); createThread(base, { id: 't1', name: 'Methods' });
  const slow = structuredClone(base), fast = structuredClone(base);
  put('lab', slow, 100); put('mac', fast, 100); // 'lab' < 'mac': the name tie rule does not help lab
  fast.threads.t1.name = 'fast clock'; put('mac', fast, 3600100);
  put('lab', slow, 200);
  slow.threads.t1.name = 'slow, later'; put('lab', slow, 300);
  put('mac', fast, 3600400);
  assert.equal(fast.threads.t1.name, 'slow, later');
});

test('G-Y12 when both machines changed a record, the later change wins on the machine that synced with its own change too', () => {
  const { put } = folder();
  const base = emptyData(); createThread(base, { id: 't1', name: 'Methods' });
  const a = structuredClone(base), b = structuredClone(base);
  put('mac', a, 100); put('lab', b, 100);
  a.threads.t1.name = 'mac at 200'; b.threads.t1.name = 'lab at 300';
  put('lab', b, 300);
  put('mac', a, 200); // mac's own change is older than lab's
  assert.equal(a.threads.t1.name, 'lab at 300');
});

test('G-Y16 a first prompt taken back from another machine keeps its full text here', () => {
  const { put } = folder();
  const mac = emptyData();
  mac.commits.c1 = { id: 'c1', thread: 'inbox', kind: 'task', actor: 'human', session: 's1', title: 'Read receipts', body: 'full text', ts: 1, done: false };
  put('mac', mac, 100);
  const lab = emptyData(); put('lab', lab, 150);
  lab.commits.c1.done = true; put('lab', lab, 200);
  put('mac', mac, 300);
  assert.deepEqual([mac.commits.c1.done, mac.commits.c1.body], [true, 'full text']);
});

test('G-Y17 a deletion stays deleted while another machine that still has the record is away', () => {
  const { put } = folder();
  const mac = emptyData(); createThread(mac, { id: 't1', name: 'Methods' });
  put('mac', mac, 100);
  const lab = emptyData(); put('lab', lab, 150); // lab has t1, then goes away
  delete mac.threads.t1; put('mac', mac, 200);
  put('mac', mac, 300); // a sync with nothing new keeps writing the tombstone
  const fresh = emptyData(); put('new', fresh, 350); // a machine that joins now
  assert.equal(fresh.threads.t1, undefined);
  assert.equal(mac.threads.t1, undefined);
});

// A map repository with one clone, as sync.test.mjs's twoMachines.
function oneMachine(name = 'mac') {
  const dir = tmp('tc-g-run-'), bare = path.join(dir, 'map.git'), map = path.join(dir, 'map');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['clone', '-q', bare, map], { stdio: 'ignore' });
  const g = (...a) => execFileSync('git', ['-C', map, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  fs.mkdirSync(path.join(map, 'canvas')); fs.writeFileSync(path.join(map, 'canvas', 'README.md'), 'x\n');
  g('add', '-A'); g('commit', '-q', '-m', 'init'); g('push', '-q', 'origin', 'main');
  execFileSync('git', ['-C', map, 'config', 'user.name', name]); execFileSync('git', ['-C', map, 'config', 'user.email', `${name}@t`]);
  return { dir, bare, map, g, env: { ...process.env, TRACE_CANVAS_HOME: path.join(dir, 'home'), TRACE_CANVAS_MAP: map, TRACE_CANVAS_MACHINE: name, TRACE_CANVAS_LANG: 'en' } };
}

test('G-Y20 a machine file from before data folders had ids is not taken over by a folder that never synced', () => {
  const m = oneMachine();
  fs.writeFileSync(path.join(m.map, 'canvas', 'mac.jsonl'), '{"host":"elsewhere","id":"mac","k":"machine"}\n');
  m.g('add', '-A'); m.g('commit', '-q', '-m', 'old'); m.g('push', '-q');
  mutate(d => { createThread(d, { name: 'new folder' }); }, m.env);
  assert.equal(runSync(m.env).refused, 'owner');
});

test('G-Y23/Y24 the first sync keeps a copy of the data from before it, and later syncs leave that copy alone', () => {
  const m = oneMachine();
  mutate(d => { createThread(d, { id: 'tOld', name: 'before', key: 'repo/a' }); }, m.env);
  const file = path.join(m.env.TRACE_CANVAS_HOME, 'data.json'), before = fs.readFileSync(file, 'utf8');
  assert.equal(runSync(m.env).error, null);
  mutate(d => { createThread(d, { name: 'after' }); }, m.env);
  assert.equal(runSync(m.env).error, null);
  assert.equal(fs.readFileSync(`${file}.before-first-sync`, 'utf8'), before);
});

test('G-Y25 exactly 50 deletions at once is not refused', () => {
  const m = oneMachine();
  mutate(d => { for (let i = 0; i < 50; i++) addCommit(d, { kind: 'note', title: `n${i}`, ts: i + 1 }); }, m.env);
  runSync(m.env);
  mutate(d => { d.commits = {}; }, m.env);
  const r = runSync(m.env);
  assert.deepEqual([r.error, r.refused], [null, undefined]);
});

test('G-Y28 a sync that only gives a keyed line its stable id saves that to the data', () => {
  const m = oneMachine();
  mutate(d => { createThread(d, { id: 'tOld', name: 'repo', key: 'repo/a' }); }, m.env);
  assert.equal(runSync(m.env).error, null);
  assert.deepEqual(Object.keys(readData(m.env).threads), [hashId('t', 'repo/a')]);
});

test('G-Y29 a push refused because another machine pushed meanwhile is pulled and pushed again', () => {
  const m = oneMachine();
  const other = path.join(m.dir, 'other');
  execFileSync('git', ['clone', '-q', m.bare, other], { stdio: 'ignore' });
  // The first push finds the remote moved on: the hook pushes another machine's commit just before it.
  const mark = path.join(m.dir, 'raced');
  fs.writeFileSync(path.join(m.map, '.git', 'hooks', 'pre-push'), `#!/bin/sh\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE\n[ -e "${mark}" ] && exit 0\ntouch "${mark}"\ncd "${other}" && echo x > canvas/lab.jsonl && git add -A && git -c user.name=t -c user.email=t@t commit -qm lab && git push -q origin HEAD:main\nexit 0\n`, { mode: 0o755 });
  mutate(d => { createThread(d, { name: 'line' }); }, m.env);
  const r = runSync(m.env);
  assert.ok(fs.existsSync(mark), 'the race happened');
  assert.deepEqual([r.pushed, r.unpushed, r.error], [true, 0, null]);
});

test('G-Y32 a pull that stops on a conflict leaves no rebase in progress', () => {
  const m = oneMachine();
  const other = path.join(m.dir, 'other');
  execFileSync('git', ['clone', '-q', m.bare, other], { stdio: 'ignore' });
  fs.writeFileSync(path.join(other, 'canvas', 'README.md'), 'theirs\n');
  execFileSync('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'theirs']); execFileSync('git', ['-C', other, 'push', '-q']);
  fs.writeFileSync(path.join(m.map, 'canvas', 'README.md'), 'ours\n'); m.g('commit', '-qam', 'ours');
  mutate(d => { createThread(d, { name: 'line' }); }, m.env);
  const r = runSync(m.env);
  assert.match(r.error || '', /could not pull/);
  assert.ok(!fs.existsSync(path.join(m.map, '.git', 'rebase-merge')) && !fs.existsSync(path.join(m.map, '.git', 'rebase-apply')));
});

test('G-Y34 a second sync while one runs is turned away', () => {
  const m = oneMachine();
  fs.mkdirSync(m.env.TRACE_CANVAS_HOME, { recursive: true });
  fs.mkdirSync(path.join(m.env.TRACE_CANVAS_HOME, '.sync-lock'));
  assert.deepEqual(runSync(m.env), { busy: true });
});

test('G-Y33 the first sync to an empty map repository pushes and reports no error', () => {
  const dir = tmp('tc-g-empty-'), bare = path.join(dir, 'map.git'), map = path.join(dir, 'map');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['clone', '-q', bare, map], { stdio: 'ignore' });
  execFileSync('git', ['-C', map, 'config', 'user.name', 'mac']); execFileSync('git', ['-C', map, 'config', 'user.email', 'mac@t']);
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(dir, 'home'), TRACE_CANVAS_MAP: map, TRACE_CANVAS_MACHINE: 'mac', TRACE_CANVAS_LANG: 'en' };
  mutate(d => { createThread(d, { name: 'line' }); }, env);
  const r = runSync(env);
  assert.deepEqual([r.pushed, r.error, r.offline], [true, null, false]);
});
