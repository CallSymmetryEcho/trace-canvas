import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { handleHook, repoInfo } from '../src/hook.mjs';
import { machineOwner, retryAfterSync, runSync, syncDocs, syncSoon, syncStatus } from '../src/sync.mjs';
import { setTaskDone } from '../src/ops.mjs';
import { addCommit, canonicalize, createThread, emptyData, hashId, mutate, readData, threadById } from '../src/store.mjs';

const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A bare "Gitea" repository and two machines, each with its own clone of the map and its own data folder.
function twoMachines() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sync-'));
  const bare = path.join(root, 'agent-map.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const seed = path.join(root, 'seed');
  execFileSync('git', ['clone', '-q', bare, seed], { stdio: 'ignore' });
  fs.mkdirSync(path.join(seed, 'canvas')); fs.writeFileSync(path.join(seed, 'canvas', 'README.md'), 'canvas\n');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'); git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'); git(seed, 'push', '-q', 'origin', 'main');
  const machine = name => {
    const map = path.join(root, `map-${name}`);
    execFileSync('git', ['clone', '-q', bare, map], { stdio: 'ignore' });
    git(map, 'config', 'user.name', name); git(map, 'config', 'user.email', `${name}@t`);
    const env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, `home-${name}`), TRACE_CANVAS_MAP: map, TRACE_CANVAS_MACHINE: name, TRACE_CANVAS_LANG: 'en' };
    return { name, map, env, data: () => readData(env), sync: () => runSync(env) };
  };
  return { root, bare, a: machine('mac'), b: machine('bsuperstation') };
}

test('two machines share one canvas: new, changed and deleted records travel, prompts go as titles only', () => {
  const { a, b } = twoMachines();
  const ids = mutate(d => {
    const th = createThread(d, { name: 'receipt-ocr' });
    const task = addCommit(d, { thread: th.id, kind: 'task', title: 'Try a vision model', ts: 1 });
    const prompt = addCommit(d, { thread: th.id, kind: 'task', title: 'Read receipts', body: 'Use the box at 8.8.8.8 with token: abc123', ts: 2, extra: { session: 's1', actor: 'human' } });
    const note = addCommit(d, { thread: th.id, kind: 'note', title: 'Server', body: 'runs on 8.8.4.4, LAN 192.168.1.20', ts: 3 });
    return { th: th.id, task: task.id, prompt: prompt.id, note: note.id };
  }, a.env);
  const r1 = a.sync();
  assert.deepEqual([r1.error, r1.committed, r1.pushed, r1.offline], [null, true, true, false]);
  const r2 = b.sync();
  assert.equal(r2.imported, 4);
  // The page reads how it went: no failure, and when the other machine's file last changed.
  const st = syncStatus(b.env);
  assert.deepEqual([st.failed, st.lastOk === st.at, Object.keys(st.others)], [null, true, ['mac']]);
  const bd = b.data();
  assert.equal(bd.threads[ids.th].name, 'receipt-ocr');
  assert.equal(bd.commits[ids.prompt].body, ''); // only the title travelled
  assert.equal(bd.commits[ids.note].body, 'runs on [redacted], LAN 192.168.1.20');
  assert.equal(bd.commits[ids.task].machine, 'mac');

  // bsuperstation ticks the to-do; the Mac sees it and keeps its own copy of the prompt.
  mutate(d => { d.commits[ids.task].done = true; }, b.env);
  b.sync(); a.sync();
  assert.equal(a.data().commits[ids.task].done, true);
  assert.equal(a.data().commits[ids.prompt].body, 'Use the box at 8.8.8.8 with token: abc123');
  // Taking the other machine's change does not restamp it: both files carry the same time.
  const line = (m, id) => fs.readFileSync(path.join(m.map, 'canvas', `${m.name}.jsonl`), 'utf8').split('\n').find(l => l.includes(`"id":"${id}"`));
  git(a.map, 'pull', '-q'); git(b.map, 'pull', '-q');
  assert.equal(JSON.parse(line(a, ids.task)).t, JSON.parse(line(b, ids.task)).t);

  // A deletion travels as a tombstone.
  mutate(d => { delete d.commits[ids.note]; }, a.env);
  a.sync(); b.sync();
  assert.equal(b.data().commits[ids.note], undefined);

  // Nothing changed: the same bytes, no new commit.
  const before = fs.readFileSync(path.join(a.map, 'canvas', 'mac.jsonl'), 'utf8');
  const again = a.sync();
  assert.equal(again.committed, false);
  assert.equal(fs.readFileSync(path.join(a.map, 'canvas', 'mac.jsonl'), 'utf8'), before);
  // A name another computer already writes under is refused by setup; this computer's own is fine.
  fs.writeFileSync(path.join(a.map, 'canvas', 'lab.jsonl'), '{"host":"lab-pc-7","id":"lab","k":"machine"}\n');
  assert.deepEqual([machineOwner(a.map, 'lab'), machineOwner(a.map, 'mac'), machineOwner(a.map, 'new')], ['lab-pc-7', null, null]);
});

test('when both machines change the same record, the later change wins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lww-'));
  const base = emptyData();
  createThread(base, { id: 't1', name: 'Methods' });
  const a = structuredClone(base), b = structuredClone(base);
  fs.writeFileSync(path.join(dir, 'mac.jsonl'), syncDocs(a, { dir, machine: 'mac', now: 100 }).text);
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), syncDocs(b, { dir, machine: 'lab', now: 100 }).text);
  a.threads.t1.name = 'Methods (Mac)'; b.threads.t1.name = 'Methods (lab)';
  fs.writeFileSync(path.join(dir, 'mac.jsonl'), syncDocs(a, { dir, machine: 'mac', now: 200 }).text);
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), syncDocs(b, { dir, machine: 'lab', now: 300 }).text);
  syncDocs(a, { dir, machine: 'mac', now: 400 });
  assert.equal(a.threads.t1.name, 'Methods (lab)');
});

test("a change made after taking another machine's version wins, even when that machine's clock runs ahead", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-skew-'));
  const base = emptyData();
  createThread(base, { id: 't1', name: 'Methods' });
  const a = structuredClone(base), b = structuredClone(base);
  const put = (m, d, now) => fs.writeFileSync(path.join(dir, `${m}.jsonl`), syncDocs(d, { dir, machine: m, now }).text);
  put('mac', a, 100); put('lab', b, 100);
  b.threads.t1.name = 'lab, clock an hour ahead'; put('lab', b, 3600100);
  put('mac', a, 200); // the Mac takes the lab's version, stamped an hour ahead of its clock
  a.threads.t1.name = 'Mac, later'; put('mac', a, 300);
  put('lab', b, 3600400);
  assert.equal(b.threads.t1.name, 'Mac, later');
  assert.equal(a.threads.t1.name, 'Mac, later');
});

test('another machine\'s file with a line that is JSON but no entry (null, a number) is read past it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-nullline-'));
  const lab = emptyData(); createThread(lab, { id: 't1', name: 'Methods' });
  const text = syncDocs(lab, { dir, machine: 'lab', now: 100 }).text;
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), text.replace('\n', '\nnull\n42\n'));
  const mac = emptyData();
  syncDocs(mac, { dir, machine: 'mac', now: 200 });
  assert.equal(mac.threads.t1.name, 'Methods');
});

test('an entry from another machine whose document is not a record (null, missing, a list) is skipped, not saved as null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-nulldoc-'));
  const lab = emptyData(); createThread(lab, { id: 't1', name: 'Methods' });
  const text = syncDocs(lab, { dir, machine: 'lab', now: 100 }).text;
  const bad = ['{"k":"threads","id":"tn","t":150,"doc":null}', '{"k":"commits","id":"cn","t":150}', '{"k":"edges","id":"en","t":150,"doc":[1]}'];
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), text + bad.join('\n') + '\n');
  const mac = emptyData();
  syncDocs(mac, { dir, machine: 'mac', now: 200 });
  assert.equal(mac.threads.t1.name, 'Methods');
  assert.deepEqual(['tn' in mac.threads, 'cn' in mac.commits, 'en' in mac.edges], [false, false, false]);
});

test('a sync that cannot reach the server says offline and keeps the commit for next time', () => {
  const { a } = twoMachines();
  git(a.map, 'remote', 'set-url', 'origin', path.join(os.tmpdir(), 'no-such-repo.git'));
  mutate(d => { createThread(d, { name: 'Offline line' }); }, a.env);
  const r = a.sync();
  assert.deepEqual([r.offline, r.committed, r.pushed, r.error], [true, true, false, null]);
  const st = syncStatus(a.env);
  assert.match(st.failed, /^could not pull: /);
  assert.equal(st.lastOk, null);
});

test('lines with a key get the same id on every machine; the old id stays as an alias', () => {
  const d = emptyData();
  createThread(d, { id: 'tOld', name: 'tripsplit', key: 'tripsplit' });
  createThread(d, { id: 'tFork', name: 'tripsplit · auth', parent: 'tOld' });
  addCommit(d, { thread: 'tOld', kind: 'task', title: 'x', ts: 1 });
  d.edges.e1 = { id: 'e1', from: 'tOld', to: 'tFork', label: 'feeds' };
  d.sessions.s1 = { id: 's1', thread: 'tOld', bound: true };
  const want = hashId('t', 'tripsplit');
  assert.equal(canonicalize(d), 1);
  assert.equal(canonicalize(d), 0);
  assert.deepEqual([d.threads[want].aliases, d.threads.tFork.parent, Object.values(d.commits)[0].thread, d.edges.e1.from, d.sessions.s1.thread], [['tOld'], want, want, want, want]);
  assert.equal(threadById(d, 'tOld').id, want);
  // Records and tools that still name the old id land on the line.
  assert.equal(addCommit(d, { thread: 'tOld', title: 'y' }).thread, want);
});

test('a repository is named after its remote, and its folder-named line from before is taken over', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-remote-'));
  const repo = path.join(root, 'roboticarm');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', 'gitea-lab:bl27855/alchemarm.git');
  assert.equal(repoInfo(repo).repo, 'alchemarm');
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MAP: '' };
  delete env.TRACE_CANVAS_DISABLE; delete env.TRACE_CANVAS_THREAD;
  const old = mutate(d => createThread(d, { name: 'roboticarm', key: 'roboticarm', note: repo }).id, env);
  handleHook({ session_id: 's1', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'Calibrate the gripper' }, env);
  const d = readData(env);
  assert.equal(Object.keys(d.threads).length, 1);
  assert.deepEqual([d.threads[old].key, d.threads[old].aliases], ['alchemarm', ['roboticarm']]);
  assert.equal(Object.values(d.commits)[0].thread, old);
});

test('a background sync starts only on a machine that has synced before, and not again within 2 minutes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-soon-')), map = path.join(root, 'map'), home = path.join(root, 'home');
  fs.mkdirSync(path.join(map, 'canvas'), { recursive: true }); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ map, machine: 'laptop' }));
  const env = { ...process.env, TRACE_CANVAS_HOME: home, TRACE_CANVAS_MACHINE: 'laptop' };
  const cli = path.join(root, 'cli.mjs'), mark = path.join(root, 'ran');
  fs.writeFileSync(cli, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(mark)}, process.argv.slice(2).join(' '));`);
  assert.equal(syncSoon(cli, env), false); // never synced by hand: its file is not there
  fs.writeFileSync(path.join(map, 'canvas', 'laptop.jsonl'), '');
  assert.equal(syncSoon(cli, env), true);
  for (let i = 0; i < 50 && !fs.existsSync(mark); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(fs.readFileSync(mark, 'utf8'), 'sync --quiet');
  fs.writeFileSync(path.join(home, '.sync-last'), String(Date.now()));
  assert.equal(syncSoon(cli, env), false); // synced a moment ago
  // The page server's next ask, 120 s after the last, finds that sync's start a little under 120 s before: it runs.
  fs.writeFileSync(path.join(home, '.sync-last'), String(Date.now() - 119900));
  assert.equal(syncSoon(cli, env), true);
});

test('an Autopilot switch that changed syncs at once and nudges the other machines; otherwise every 2 minutes', async () => {
  const { autopilotSig, syncSoon } = await import('../src/sync.mjs');
  const a = { threads: { t1: { id: 't1' }, t2: { id: 't2', autopilot: { at: 5 } } } };
  const asked = autopilotSig(a);
  a.threads.t2.autopilot.session = 's1';
  assert.notEqual(autopilotSig(a), asked); // taken up by a session
  const taken = autopilotSig(a);
  a.threads.t1.name = 'renamed';
  assert.equal(autopilotSig(a), taken); // anything else is not a change
  delete a.threads.t2.autopilot;
  assert.equal(autopilotSig(a), '[]');

  // A throwaway home and map: never this computer's real ones.
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-soon-')), map = path.join(homeDir, 'map');
  fs.mkdirSync(path.join(map, 'canvas'), { recursive: true });
  fs.writeFileSync(path.join(map, 'canvas', 'test-dev.jsonl'), '');
  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ machine: 'test-dev', map }));
  fs.writeFileSync(path.join(homeDir, '.sync-last'), String(Date.now()));
  const env = { ...process.env, TRACE_CANVAS_HOME: homeDir, TRACE_CANVAS_MAP: map, TRACE_CANVAS_MACHINE: 'test-dev' };
  const runs = [], spawnIt = (bin, args) => { runs.push(args.slice(1)); return { unref() {} }; };
  assert.equal(syncSoon('cli', env, { spawnIt }), false); // synced a moment ago
  assert.equal(syncSoon('cli', env, { now: true, spawnIt }), true);
  assert.deepEqual(runs, [['sync', '--quiet', '--nudge']]);
});

test('a copy of the data that syncs under the same machine name is refused; taken over on purpose, it takes in what it never had instead of deleting it (11-04: 124 deletions)', () => {
  const { root, a, b } = twoMachines();
  mutate(d => { const th = createThread(d, { name: 'thesis' }); addCommit(d, { thread: th.id, kind: 'note', title: 'early', ts: 1 }); }, a.env);
  a.sync();
  // A dev copy of mac's folder, taken now: an old snapshot from here on.
  const dev = { ...a.env, TRACE_CANVAS_HOME: path.join(root, 'home-dev') };
  fs.mkdirSync(dev.TRACE_CANVAS_HOME); fs.copyFileSync(path.join(a.env.TRACE_CANVAS_HOME, 'data.json'), path.join(dev.TRACE_CANVAS_HOME, 'data.json'));
  const later = mutate(d => addCommit(d, { thread: Object.keys(d.threads)[0], kind: 'agent', title: 'written after the copy', ts: 5 }).id, a.env);
  a.sync();
  // It is refused outright: mac's file belongs to mac's own data folder, and not one byte of it changes.
  const macFile = path.join(a.map, 'canvas', 'mac.jsonl'), was = fs.readFileSync(macFile, 'utf8');
  const no = runSync(dev);
  assert.equal(no.refused, 'owner'); assert.match(no.error, /written by another data folder/);
  assert.equal(fs.readFileSync(macFile, 'utf8'), was);
  assert.equal(readData(dev).commits[later], undefined);
  assert.equal(a.sync().error, null); // the folder it belongs to goes on as before
  // Taking it over on purpose still never deletes what the copy did not have.
  const r = runSync(dev, { adopt: true });
  assert.equal(r.error, null);
  assert.ok(readData(dev).commits[later], 'the copy takes in the record it never had');
  b.sync();
  assert.ok(b.data().commits[later], 'and the other machine keeps it');
  assert.doesNotMatch(fs.readFileSync(path.join(a.map, 'canvas', 'mac.jsonl'), 'utf8'), /"del":true/);
});

test('a sync that would delete more than 50 records at once is refused unless asked for', () => {
  const { a } = twoMachines();
  mutate(d => { const th = createThread(d, { name: 'big' }); for (let i = 0; i < 60; i++) addCommit(d, { thread: th.id, kind: 'note', title: `n${i}`, ts: i + 1 }); }, a.env);
  a.sync();
  const before = fs.readFileSync(path.join(a.map, 'canvas', 'mac.jsonl'), 'utf8');
  mutate(d => { d.commits = {}; }, a.env);
  const r = runSync(a.env);
  assert.equal(r.refused, 60);
  assert.match(r.error, /--allow-deletes/);
  assert.equal(fs.readFileSync(path.join(a.map, 'canvas', 'mac.jsonl'), 'utf8'), before, 'nothing written');
  assert.match(syncStatus(a.env).failed, /would delete 60/);
  assert.equal(runSync(a.env, { allowDeletes: true }).error, null);
  assert.equal((fs.readFileSync(path.join(a.map, 'canvas', 'mac.jsonl'), 'utf8').match(/"del":true/g) || []).length, 60);
});

test('a rebase left half done is tidied before the sync: with no steps left its autostash goes to the stash list', () => {
  const { a } = twoMachines();
  mutate(d => { createThread(d, { name: 'x' }); }, a.env);
  a.sync();
  fs.writeFileSync(path.join(a.map, 'canvas', 'README.md'), 'edited\n');
  const stash = git(a.map, 'stash', 'create');
  git(a.map, 'checkout', '-q', '--', 'canvas/README.md');
  fs.mkdirSync(path.join(a.map, '.git', 'rebase-merge')); fs.writeFileSync(path.join(a.map, '.git', 'rebase-merge', 'autostash'), stash + '\n');
  assert.match(git(a.map, 'status'), /rebas/i);
  const r = a.sync();
  assert.equal(r.error, null); assert.equal(r.offline, false);
  assert.ok(!fs.existsSync(path.join(a.map, '.git', 'rebase-merge')));
  assert.match(git(a.map, 'stash', 'list'), /autostash/);
});

test('a data folder of its own (TRACE_CANVAS_HOME) never syncs to ~/agent-map unless told to', async () => {
  const { readConfig } = await import('../src/store.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-own-'));
  assert.equal(readConfig({ TRACE_CANVAS_HOME: home }).map, '');
  assert.equal(readConfig({ TRACE_CANVAS_HOME: home, TRACE_CANVAS_MAP: '/some/map' }).map, '/some/map');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ map: '/from/config' }));
  assert.equal(readConfig({ TRACE_CANVAS_HOME: home }).map, '/from/config');
});

test('the map repository is packed as syncs add to it: loose objects do not pile up, history stays', () => {
  const { a } = twoMachines();
  fs.mkdirSync(path.join(a.map, 'x'));
  for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(a.map, 'x', `f${i}`), `blob ${i}\n`);
  git(a.map, 'add', 'x'); git(a.map, 'commit', '-q', '-m', 'many'); // as many loose objects as a few hundred syncs leave
  const loose = () => Number(/^count: (\d+)/m.exec(git(a.map, 'count-objects', '-v'))[1]);
  assert.ok(loose() >= 1500);
  mutate(d => { addCommit(d, { thread: createThread(d, { name: 'L' }).id, kind: 'note', title: 'one' }); }, a.env);
  const r = a.sync();
  assert.ok(r.committed, JSON.stringify(r));
  assert.ok(loose() < 100, `still loose: ${loose()}`);
  assert.match(git(a.map, 'log', '--format=%s'), /canvas: mac\nmany\ninit/); // every commit is still there
  assert.equal(git(a.map, 'fsck', '--connectivity-only'), '');
});

test('an entry from another machine whose ts is text that is no date is skipped; one in an older shape is taken as it is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-badfield-'));
  const lab = emptyData(); createThread(lab, { id: 't1', name: 'Methods' });
  const text = syncDocs(lab, { dir, machine: 'lab', now: 100 }).text;
  const bad = ['{"k":"commits","id":"c1","t":150,"doc":{"id":"c1","thread":"t1","title":"x","ts":"soon"}}',
    '{"k":"commits","id":"c3","t":150,"doc":{"id":"c3","thread":"t1","title":7,"ts":"2026-12-08T10:00:00Z"}}'];
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), text + bad.join('\n') + '\n');
  const mac = emptyData();
  syncDocs(mac, { dir, machine: 'mac', now: 200 });
  assert.equal('c1' in mac.commits, false);
  assert.equal(mac.commits.c3.title, 7);
});

test('a record saved in an older shape (a group that is a number, a ts as text) is not committed again at every sync', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-oldshape-'));
  const mac = emptyData(); createThread(mac, { id: 't1', name: 'Methods' });
  mac.threads.t1.group = 7; mac.commits.c1 = { id: 'c1', thread: 't1', title: 5, ts: '2026-12-08T10:00:00Z' };
  fs.writeFileSync(path.join(dir, 'mac.jsonl'), syncDocs(mac, { dir, machine: 'mac', now: 100 }).text);
  assert.equal(syncDocs(mac, { dir, machine: 'mac', now: 200 }).changed, 0);
});

test('a pull that fails with the remote reached (a detached HEAD) is said as it is, not as offline', () => {
  const { a } = twoMachines();
  git(a.map, 'checkout', '-q', '--detach');
  mutate(d => { createThread(d, { name: 'Detached' }); }, a.env);
  const r = a.sync();
  assert.equal(r.offline, false);
  assert.match(r.error, /^could not pull: /);
});

test('Sync now on the page runs apart: the server answers other requests while the remote does not', async () => {
  const { a, root } = twoMachines();
  const slow = path.join(root, 'slow-ssh'); fs.writeFileSync(slow, '#!/bin/sh\nsleep 3\nexit 255\n', { mode: 0o755 });
  git(a.map, 'remote', 'set-url', 'origin', 'nowhere:agent-map.git');
  const keep = { ...process.env };
  Object.assign(process.env, a.env, { GIT_SSH_COMMAND: slow });
  const { startServer } = await import('../src/server.mjs');
  const { server, url } = await startServer({ port: 0 });
  try {
    const t0 = Date.now();
    const sync = fetch(url + 'api/sync', { method: 'POST', headers: { 'X-Trace-Canvas': '1' } }).then(r => r.json());
    await new Promise(r => setTimeout(r, 300));
    assert.equal((await fetch(url + 'api/data')).status, 200);
    assert.ok(Date.now() - t0 < 2500, 'answered while the sync waited');
    const r = await sync;
    assert.equal(r.offline, true);
  } finally {
    server.closeAllConnections && server.closeAllConnections(); server.close();
    fs.unwatchFile(path.join(a.env.TRACE_CANVAS_HOME, 'data.json'));
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

test('a sync is timed from when it started, so the page server\'s ask every 2 minutes is not skipped every other time', () => {
  const { a } = twoMachines();
  mutate(d => { addCommit(d, { thread: createThread(d, { name: 'x' }).id, kind: 'note', title: 'n' }); }, a.env);
  // A git that takes a while, so the sync's end is well after its start.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-slowgit-')), real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nsleep 0.2\nexec ${real} "$@"\n`, { mode: 0o755 });
  const PATH = process.env.PATH; process.env.PATH = `${bin}:${PATH}`;
  const t0 = Date.now();
  try { assert.ok(!a.sync().error); } finally { process.env.PATH = PATH; }
  const took = Date.now() - t0, last = Number(fs.readFileSync(path.join(a.env.TRACE_CANVAS_HOME, '.sync-last'), 'utf8'));
  assert.ok(took > 800, `the sync took ${took} ms`);
  assert.ok(last - t0 < 300, `.sync-last is ${last - t0} ms after the start of a ${took} ms sync`);
});

test('ticking a to-do by an id this machine has not seen yet syncs once and finds it; one that is nowhere says it may not be synced', () => {
  const { a, b } = twoMachines();
  b.sync();
  const id = mutate(d => addCommit(d, { thread: createThread(d, { name: 'ta' }).id, kind: 'task', title: 'Grade week 3' }).id, a.env);
  a.sync();
  const tick = task => retryAfterSync(() => mutate(d => setTaskDone(d, { task, by: 'Claude Code' }), b.env), b.env);
  assert.equal(tick(id).title, 'Grade week 3');
  assert.equal(b.data().commits[id].done, true);
  assert.throws(() => tick('cmzz0000000000'), /No to-do with id cmzz0000000000 on this machine, even after syncing just now/);
  assert.throws(() => tick('Grade week 9'), /^Error: No open task matches/); // a title: no sync, as before

  assert.throws(() => tick('chapter-3-draft'), /^Error: No open task matches/); // a title that looks a little like an id
});

test('a machine that never synced does not sync to find a to-do by id: that first sync would publish its whole canvas', () => {
  const { a, bare } = twoMachines();
  mutate(d => { addCommit(d, { thread: createThread(d, { name: 'ta' }).id, kind: 'task', title: 'x' }); }, a.env);
  assert.throws(() => retryAfterSync(() => mutate(d => setTaskDone(d, { task: 'cmzz00000000a1' }), a.env), a.env), /^Error: No to-do with id cmzz00000000a1 on this machine$/);
  assert.equal(execFileSync('git', ['-C', bare, 'ls-tree', '-r', '--name-only', 'HEAD'], { encoding: 'utf8' }).includes('mac.jsonl'), false);
});

test('a sync that brings in nothing says when each other machine last pushed', () => {
  const { a, b } = twoMachines();
  mutate(d => { addCommit(d, { thread: createThread(d, { name: 'ta' }).id, kind: 'note', title: 'x' }); }, a.env);
  a.sync(); b.sync();
  const r = b.sync();
  assert.equal(r.imported, 0);
  assert.ok(Date.now() - r.others.mac < 120000, JSON.stringify(r.others));
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'trace-canvas.mjs');
  assert.match(execFileSync(process.execPath, [cli, 'sync'], { encoding: 'utf8', env: b.env }), /Last pushed: mac \d+ min ago/);
});

test('Sync now asks the other machines to sync first: one that hangs or fails is named and never holds it up', async () => {
  const { askSync } = await import('../src/remote.mjs');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ssh-')), log = path.join(bin, 'log'), PATH0 = process.env.PATH;
  // a stand-in ssh: the last-but-one argument is the machine; "slow" hangs, "down" fails, any other answers
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\nfor a; do prev="$m"; m="$a"; done\necho "$prev|$m" >> "${log}"\ncase "$prev" in slow) exec sleep 30;; down) exit 255;; esac\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH0}`;
  try {
    const t0 = Date.now(), r = await askSync(['mac', 'slow', 'down', '-oProxyCommand=x'], { timeout: 400 });
    assert.deepEqual(r, { asked: ['mac'], unreached: ['slow', 'down'] });
    assert.ok(Date.now() - t0 < 3000, 'the one that hangs is given up on');
    const ran = fs.readFileSync(log, 'utf8');
    assert.match(ran, /mac\|exec "\$SHELL" -lc 'trace-canvas sync --quiet'/);
    assert.ok(!ran.includes('ProxyCommand'), 'a name that is no host is not passed to ssh');
    assert.deepEqual(await askSync([]), { asked: [], unreached: [] });
  } finally { process.env.PATH = PATH0; }
});
