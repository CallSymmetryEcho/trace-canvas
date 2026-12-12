import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importText, parseTs, emptyData, mutate, readData, ensureThread, addCommit, readConfig, writeConfig } from '../src/store.mjs';
import { allowSafeTools, install, uninstall } from '../src/install.mjs';

test('importText reads agent JSON lines and creates missing threads', () => {
  const d = emptyData();
  const n = importText(d, '{"thread":"Proposal","kind":"agent","title":"Outline done","agent":"Codex"}\n{"title":"Loose idea","kind":"idea"}\nnot json');
  assert.equal(n, 2);
  const threads = Object.values(d.threads);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].name, 'Proposal');
  const cs = Object.values(d.commits);
  assert.equal(cs.find(c => c.title === 'Outline done').thread, threads[0].id);
  assert.equal(cs.find(c => c.title === 'Loose idea').thread, 'inbox');
});

test('concurrent writers through the lock never lose records', async () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lock-')) };
  const { spawn } = await import('node:child_process');
  const script = `import { mutate, addCommit } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
    for (let i = 0; i < 25; i++) mutate(d => { addCommit(d, { title: process.argv[1] + i }); }, process.env);`;
  await Promise.all([1, 2, 3, 4].map(k => new Promise((res, rej) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', script, `w${k}-`], { env, stdio: 'inherit' });
    p.on('exit', code => code === 0 ? res() : rej(new Error('writer failed')));
  })));
  assert.equal(Object.keys(readData(env).commits).length, 100);
});

test('install keeps other settings and hooks, uninstall removes only ours', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-set-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }));
  install(file, 'node "/opt/tc/bin/trace-canvas.mjs" hook');
  install(file, 'node "/opt/tc/bin/trace-canvas.mjs" hook');
  let s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.model, 'x');
  assert.equal(s.hooks.Stop.length, 2);
  assert.equal(s.hooks.PostToolUse.length, 1);
  assert.equal(s.hooks.PostToolUse[0].hooks[0].async, true);
  assert.ok(fs.existsSync(file + '.bak'));
  allowSafeTools(file);
  s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(s.permissions.allow.includes('mcp__trace-canvas__trace_capture_session'));
  assert.ok(!s.permissions.allow.includes('mcp__trace-canvas__trace_merge'));
  uninstall(file);
  s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(s.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] });
  assert.equal(s.permissions, undefined);
});

test('server serves the page and data, and refuses writes without its header', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-'));
  const { startServer } = await import('../src/server.mjs');
  const { server, url } = await startServer({ port: 0 });
  try {
    const page = await (await fetch(url)).text();
    assert.match(page, /window\.TRACE_CANVAS_SERVER=/);
    assert.match(page, /<title>Trace Canvas<\/title>/);
    const doc = { thread: 'inbox', kind: 'idea', title: 'From the page', ts: 1, parents: [] };
    const denied = await fetch(url + 'api/docs/commits/c1', { method: 'PUT', body: JSON.stringify(doc) });
    assert.equal(denied.status, 403);
    const ok = await fetch(url + 'api/docs/commits/c1', { method: 'PUT', headers: { 'X-Trace-Canvas': '1' }, body: JSON.stringify(doc) });
    assert.equal(ok.status, 200);
    const data = await (await fetch(url + 'api/data')).json();
    assert.equal(data.commits[0].title, 'From the page');
    const demo = await fetch(url + 'api/demo', { method: 'POST', headers: { 'X-Trace-Canvas': '1' }, body: '{"lang":"zh"}' });
    assert.equal(demo.status, 200);
    assert.ok(readData().threads.ex_research.name.startsWith('竞品调研'));
  } finally {
    server.close();
    fs.unwatchFile(path.join(process.env.TRACE_CANVAS_HOME, 'data.json'));
  }
});

test('two paths to one folder are one place, and no file compares a working folder with === any more', async () => {
  const { samePlace, insidePlace } = await import('../src/store.mjs');
  const fsx = await import('node:fs'), osx = await import('node:os'), px = await import('node:path');
  // The same folder reached two ways, as /tmp and /private/tmp are on a Mac: here through a symlink.
  const root = fsx.mkdtempSync(px.join(osx.tmpdir(), 'tc-place-')), real = px.join(root, 'private', 'proj'), link = px.join(root, 'proj');
  fsx.mkdirSync(px.join(real, 'sub'), { recursive: true }); fsx.symlinkSync(real, link);
  assert.equal(samePlace(link, real), true);
  assert.equal(samePlace(link + '/', real), true);
  assert.equal(samePlace(px.join(link, 'sub', '..'), real), true);
  assert.equal(samePlace(px.join(link, 'sub'), real), false);
  assert.equal(insidePlace(px.join(link, 'sub'), real), true);
  assert.equal(insidePlace(real, px.join(link, 'sub')), false);
  assert.equal(insidePlace(real + '-other', link), false);           // a name that only starts the same
  assert.equal(samePlace(px.join(root, 'gone'), px.join(root, 'gone') + '/'), true); // not there any more: as written
  assert.equal(samePlace('', real), false);
  // A scan in place of a lint rule. A line that means the text of a path (another machine's, a note being set right) says so: // path-text:
  const src = new URL('../src/', import.meta.url), bad = [];
  for (const f of fsx.readdirSync(src).filter(f => f.endsWith('.mjs'))) fsx.readFileSync(new URL(f, src), 'utf8').split('\n').forEach((l, i) => {
    if ((/\b(cwd|projectDir)\b[^=\n]{0,30}(===|!==)|(===|!==)[^=\n]{0,30}\b(cwd|projectDir)\b|\bcwd\b[^\n]{0,12}\.startsWith\(/.test(l)) && !/path-text:|process\.cwd\(\)|fs\.existsSync\(s\.cwd\)|samePlace\(|insidePlace\(/.test(l)) bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 90)}`);
  });
  assert.deepEqual(bad, []);
});

test('a process knows when its clone has moved on under it: only a change to src/ or bin/ makes it stale', async () => {
  const { repoHead, staleAgainst } = await import('../src/version.mjs');
  const fsx = await import('node:fs'), osx = await import('node:os'), px = await import('node:path'), { execFileSync } = await import('node:child_process');
  const root = fsx.mkdtempSync(px.join(osx.tmpdir(), 'tc-stale-')), git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: 'ignore' });
  const commit = (file, text) => { fsx.mkdirSync(px.dirname(px.join(root, file)), { recursive: true }); fsx.writeFileSync(px.join(root, file), text); git('add', '-A'); git('commit', '-q', '-m', file); };
  git('init', '-q', '-b', 'main'); commit('src/a.mjs', '1');
  const started = repoHead(root);
  assert.match(started, /^[0-9a-f]{40}$/);
  assert.equal(staleAgainst(started, root), '');
  commit('docs/readme.md', 'words'); commit('app/index.html', 'page');
  assert.equal(staleAgainst(started, root), ''); // docs and the page: nothing to restart for
  commit('src/a.mjs', '2');
  assert.equal(staleAgainst(started, root), repoHead(root));
  assert.equal(staleAgainst('', root), ''); assert.equal(staleAgainst(started, px.join(root, 'nowhere')), ''); // not a clone: never stale
});

test('a data file that cannot be read is never replaced: a write refuses instead of wiping the canvas', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-corrupt-')) };
  const file = path.join(env.TRACE_CANVAS_HOME, 'data.json');
  assert.deepEqual(readData(env), emptyData()); // no file yet: an empty canvas
  mutate(d => { d.threads.a = { id: 'a', name: 'A' }; }, env);
  const good = fs.readFileSync(file, 'utf8');
  for (const bad of [good.slice(0, -5), '', '[]', 'null']) {
    fs.writeFileSync(file, bad);
    assert.throws(() => mutate(d => { d.threads.b = { id: 'b' }; }, env), /could not be read/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

test('a writer waits for a slow holder of the lock instead of taking it and losing one of the two writes', async () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-slowlock-')) };
  const { spawn } = await import('node:child_process');
  const store = JSON.stringify(new URL('../src/store.mjs', import.meta.url).href);
  const run = (code) => new Promise((res, rej) => spawn(process.execPath, ['--input-type=module', '-e', `import { mutate, addCommit } from ${store}; ${code}`], { env, stdio: 'inherit' }).on('exit', c => c === 0 ? res() : rej(new Error('writer failed'))));
  const slow = run(`mutate(d => { addCommit(d, { title: 'slow' }); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4500); }, process.env);`);
  while (!fs.existsSync(path.join(env.TRACE_CANVAS_HOME, '.lock'))) await new Promise(r => setTimeout(r, 20));
  await Promise.all([slow, run(`mutate(d => { addCommit(d, { title: 'fast' }); }, process.env);`)]);
  assert.deepEqual(Object.values(readData(env).commits).map(c => c.title).sort(), ['fast', 'slow']);
});

test('a server over a data file that cannot be read starts, says why, and writes nothing', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-bad-'));
  const file = path.join(process.env.TRACE_CANVAS_HOME, 'data.json');
  fs.writeFileSync(file, '{"threads":');
  const { startServer } = await import('../src/server.mjs');
  const { server, url } = await startServer({ port: 0 });
  try {
    const r = await fetch(url + 'api/data');
    assert.equal(r.status, 500);
    assert.match((await r.json()).error, /could not be read/);
    const doc = { thread: 'inbox', kind: 'idea', title: 'x', ts: 1, parents: [] };
    await fetch(url + 'api/docs/commits/c1', { method: 'PUT', headers: { 'X-Trace-Canvas': '1' }, body: JSON.stringify(doc) });
    assert.equal(fs.readFileSync(file, 'utf8'), '{"threads":');
  } finally {
    server.close();
  }
});

test('a stale lock that is a file, or a folder with files in it, is cleared instead of spinning forever', () => {
  for (const make of [l => fs.writeFileSync(l, ''), l => { fs.mkdirSync(l); fs.writeFileSync(path.join(l, 'x'), ''); }]) {
    const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lockfile-')) };
    const lock = path.join(env.TRACE_CANVAS_HOME, '.lock'), old = new Date(Date.now() - 3600e3);
    make(lock); fs.utimesSync(lock, old, old);
    mutate(d => { d.threads.a = { id: 'a' }; }, env);
    assert.ok(readData(env).threads.a);
  }
});

test('a line named like a property every object has is a line of its own, not the inbox', () => {
  const d = emptyData();
  for (const name of ['constructor', '__proto__', 'toString']) {
    const c = addCommit(d, { thread: ensureThread(d, name), title: 'hi' });
    assert.equal(d.threads[c.thread].name, name);
  }
});

test('a config file that cannot be read is not replaced by one setting: the others (phone token, map, sync id) stay', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-config-')) };
  const file = path.join(env.TRACE_CANVAS_HOME, 'config.json'), cut = '{"lang":"zh","homeId":"abc","map":"/x/agent-map"';
  fs.writeFileSync(file, cut);
  assert.equal(readConfig(env).lang, 'en'); // reading falls back to the defaults
  assert.throws(() => writeConfig({ lang: 'en' }, env), /could not be read/);
  assert.equal(fs.readFileSync(file, 'utf8'), cut);
  fs.rmSync(file);
  writeConfig({ lang: 'zh' }, env); writeConfig({ map: '/m' }, env); // no file: made from the defaults
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { lang: 'zh', map: '/m' });
  assert.deepEqual(fs.readdirSync(env.TRACE_CANVAS_HOME), ['config.json']); // no temporary file left
});

test('the server refuses a record with a field of the wrong type or the id __proto__, and a changed file outside its repository is not read', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-fields-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-root-')), proj = path.join(root, 'proj');
  fs.mkdirSync(proj); fs.writeFileSync(path.join(root, 'secret.md'), 'TOPSECRET'); fs.writeFileSync(path.join(proj, 'ok.md'), '# ok');
  const { startServer } = await import('../src/server.mjs');
  const { readLinkedMd } = await import('../src/git-view.mjs');
  const { server, url } = await startServer({ port: 0 });
  const put = (p, doc) => fetch(url + p, { method: 'PUT', headers: { 'X-Trace-Canvas': '1' }, body: JSON.stringify(doc) });
  try {
    assert.equal((await put('api/docs/commits/c1', { thread: 'inbox', title: 'x', links: 'abc' })).status, 400);
    assert.equal((await put('api/docs/commits/c1', { thread: 'inbox', title: {} })).status, 400);
    assert.equal((await put('api/docs/threads/__proto__', { name: 'x' })).status, 400);
    assert.equal((await put('api/docs/commits/r1', { thread: 'inbox', title: 'r', ts: 1, root: proj, files: ['../secret.md', 'ok.md'] })).status, 200);
    const d = readData();
    assert.equal(readLinkedMd(d, '../secret.md', 'r1').error, 'unlinked');
    assert.equal(readLinkedMd(d, 'ok.md', 'r1').text, '# ok');
  } finally { server.close(); server.closeAllConnections(); fs.unwatchFile(path.join(process.env.TRACE_CANVAS_HOME, 'data.json')); }
});

test('a page write with a time given as text (an exported file, a record from before the check) is saved with the time read', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-ts-'));
  const { startServer } = await import('../src/server.mjs');
  const { server, url } = await startServer({ port: 0 });
  try {
    const r = await fetch(url + 'api/docs/commits/c1', { method: 'PUT', headers: { 'X-Trace-Canvas': '1' }, body: JSON.stringify({ thread: 'inbox', title: 42, ts: '2026-12-08T10:00:00Z' }) });
    assert.equal(r.status, 200);
    assert.deepEqual([readData().commits.c1.ts, readData().commits.c1.title], [Date.parse('2026-12-08T10:00:00Z'), '42']);
  } finally { server.close(); server.closeAllConnections(); }
});

test('a record written without a title gets an empty one, so precedents and retro do not fail on every query', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-notitle-'));
  const { startServer } = await import('../src/server.mjs');
  const { cases } = await import('../src/precedents.mjs');
  const { server, url } = await startServer({ port: 0 });
  try {
    assert.equal((await fetch(url + 'api/docs/commits/c1', { method: 'PUT', headers: { 'X-Trace-Canvas': '1' }, body: JSON.stringify({ thread: 'inbox', kind: 'decision', ts: 1 }) })).status, 200);
    assert.equal(readData().commits.c1.title, '');
    assert.doesNotThrow(() => cases(readData()));
  } finally { server.close(); server.closeAllConnections(); }
});

test('an import hangs each record from its line\'s last one exactly as one-by-one adds do, without a scan per record', () => {
  const build = viaImport => {
    const d = emptyData(); let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const lines = ['A', 'B', 'C'].map(n => ensureThread(d, n));
    for (let i = 0; i < 20; i++) addCommit(d, { thread: lines[i % 3], title: 'pre' + i, ts: 1000 + Math.floor(rnd() * 40) });
    const recs = Array.from({ length: 120 }, (_, i) => ({ title: 'imp' + i, thread: ['A', 'B', 'C'][i % 3], ts: 1000 + Math.floor(rnd() * 50) })); // ties too
    if (viaImport) importText(d, recs.map(r => JSON.stringify(r)).join('\n'));
    else for (const r of recs) addCommit(d, { thread: ensureThread(d, r.thread), kind: 'agent', title: r.title, ts: parseTs(r.ts) });
    const title = id => d.commits[id].title;
    return Object.values(d.commits).map(c => `${c.title}<-${c.parents.map(title)}`);
  };
  assert.deepEqual(build(true), build(false));
});

test('a page opened with other machines\' sessions on and data.json unreadable does not end the server', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-away-'));
  const { startServer } = await import('../src/server.mjs');
  const { server, url } = await startServer({ port: 0 });
  const thrown = []; const catcher = e => thrown.push(e); process.on('unhandledRejection', catcher);
  const http = await import('node:http');
  let sse;
  try {
    writeConfig({ ...readConfig(), awayLive: true });
    fs.writeFileSync(path.join(process.env.TRACE_CANVAS_HOME, 'data.json'), '{"threads":{"t1"');
    sse = http.get(url + 'api/events', r => r.on('data', () => {}));
    sse.on('error', () => {});
    await new Promise(r => setTimeout(r, 400));
    assert.deepEqual(thrown.map(String), []);
  } finally {
    process.off('unhandledRejection', catcher);
    sse && sse.destroy();
    server.closeAllConnections && server.closeAllConnections(); server.close();
    fs.unwatchFile(path.join(process.env.TRACE_CANVAS_HOME, 'data.json'));
  }
});

test('a canvas kept elsewhere through a link is written there, and the link stays a link', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-link-')), real = path.join(dir, 'synced', 'data.json');
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(dir, 'home') };
  fs.mkdirSync(path.dirname(real)); fs.mkdirSync(env.TRACE_CANVAS_HOME);
  fs.writeFileSync(real, JSON.stringify(emptyData()));
  fs.symlinkSync(real, path.join(env.TRACE_CANVAS_HOME, 'data.json'));
  mutate(d => { addCommit(d, { thread: ensureThread(d, 'Linked').id, title: 'kept there' }); }, env);
  assert.ok(fs.lstatSync(path.join(env.TRACE_CANVAS_HOME, 'data.json')).isSymbolicLink());
  assert.ok(Object.values(JSON.parse(fs.readFileSync(real, 'utf8')).commits).some(c => c.title === 'kept there'));
  assert.deepEqual(fs.readdirSync(path.dirname(real)).filter(f => f.endsWith('.tmp')), []);
  // That folder not mounted: the link points at nothing, and is not written over with an empty canvas.
  fs.renameSync(path.dirname(real), path.join(dir, 'unmounted'));
  assert.throws(() => mutate(d => { ensureThread(d, 'Lost'); }, env), /not there/);
  assert.ok(fs.lstatSync(path.join(env.TRACE_CANVAS_HOME, 'data.json')).isSymbolicLink());
  // config.json is not followed: a link into a dotfiles repository does not get the phone's token.
  const dot = path.join(dir, 'dotfiles.json'); fs.writeFileSync(dot, '{}'); fs.symlinkSync(dot, path.join(env.TRACE_CANVAS_HOME, 'config.json'));
  writeConfig({ lang: 'en' }, env);
  assert.equal(fs.readFileSync(dot, 'utf8'), '{}');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a line is found by its name in full- or half-width form and with any run of spaces, not made a second time', async () => {
  const { findThreadLoose } = await import('../src/ops.mjs');
  const d = emptyData(), id = ensureThread(d, '论文：天气应用');
  assert.equal(ensureThread(d, '论文:天气应用'), id);
  assert.equal(ensureThread(d, ' 论文：天气应用 '), id);
  const p = ensureThread(d, 'Parser work');
  assert.equal(ensureThread(d, 'Parser  work'), p);
  assert.equal(ensureThread(d, 'ＰＡＲＳＥＲ work'), p);
  assert.equal(findThreadLoose(d, '论文:天气'), id);
  // Only width and spaces: 实验① and 实验1, 第Ⅱ部分 and 第II部分, H₂O and H2O stay lines of their own.
  for (const [a, b] of [['实验①', '实验1'], ['第Ⅱ部分', '第II部分'], ['H₂O 测定', 'H2O 测定']]) assert.notEqual(ensureThread(d, a), ensureThread(d, b), b);
  assert.equal(ensureThread(d, '论文\u3000天气'), ensureThread(d, '论文 天气'));
});

test('another machine\'s running sessions come to the page with the roles synced here (its rows show their marks)', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-away-role-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ssh-')), keep = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho '[{"id":"s1","status":"idle"},{"id":"s2","status":"idle"}]'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${keep}`;
  const role = { name: '盲审', does: '只审不改', mark: 'triangle/purple' };
  const d = emptyData(); d.sessions = { s1: { machine: 'lab-pc', role } };
  fs.writeFileSync(path.join(process.env.TRACE_CANVAS_HOME, 'data.json'), JSON.stringify(d));
  writeConfig({ ...readConfig(), awayLive: true, machine: 'here' });
  const { startServer } = await import('../src/server.mjs');
  const { server, url } = await startServer({ port: 0 });
  const http = await import('node:http');
  const sse = http.get(url + 'api/events', r => r.on('data', () => {}));
  sse.on('error', () => {}); // ended by destroy() below
  try {
    let away = [];
    for (let i = 0; i < 30 && !away.length; i++) { await new Promise(r => setTimeout(r, 100)); away = (await (await fetch(url + 'api/live')).json()).away; }
    assert.deepEqual(away[0].sessions.map(s => s.role ? s.role.mark : null), ['triangle/purple', null]);
  } finally {
    process.env.PATH = keep;
    sse.destroy();
    server.closeAllConnections && server.closeAllConnections(); server.close();
    fs.unwatchFile(path.join(process.env.TRACE_CANVAS_HOME, 'data.json'));
  }
});
