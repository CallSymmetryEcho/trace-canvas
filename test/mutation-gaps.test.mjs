// Guards a careless edit could break without any other test failing (mutation pass, round 51).
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { emptyData, createThread } from '../src/store.mjs';

test('an id or a machine that starts with a dash is none: it would be an option to claude, codex or ssh', async () => {
  const { plainId, isMachine, remote } = await import('../src/agents.mjs');
  const { sessionList } = await import('../src/ops.mjs');
  for (const id of ['-x', '--dangerously-skip-permissions']) assert.equal(plainId(id), false, id);
  for (const m of ['-Jevil.example', '-Elog', '-p2222']) {
    assert.equal(isMachine(m), false, m);
    assert.throws(() => remote(m, 'true'), /not a machine name/);
  }
  const d = emptyData(); createThread(d, { id: 'T1', name: 'line' });
  d.sessions = { '--dangerously-skip-permissions': { thread: 'T1', last: 2 }, ok1: { thread: 'T1', last: 1 } };
  assert.deepEqual(sessionList(d, 'T1').map(s => s.id), ['ok1']);
});

test('starting or typing into a session on a machine named like an ssh option runs nothing', async () => {
  const { startDetached, typeInto } = await import('../src/agents.mjs');
  let ran = 0; const run = (f, a, o, cb) => { ran++; cb(null, '', ''); };
  assert.match(await startDetached({ machine: '-oProxyCommand=x', name: 'tc-a', cmd: 'true' }, run, 0), /not a machine name/);
  assert.equal(await typeInto({ machine: '-oProxyCommand=x', pane: '%1', tty: '/dev/pts/1' }, 'hi', run), false);
  assert.equal(ran, 0);
});

test('a stored resume command is used only as one line of an agent\'s own command', async () => {
  const { sessionList } = await import('../src/ops.mjs');
  const d = emptyData(); createThread(d, { id: 'T1', name: 'line' });
  d.sessions = { s3: { thread: 'T1', last: 1, resume: 'claude --resume s3\nrm -rf .' }, s4: { thread: 'T1', last: 2, resume: 'claude --resume s4 --dangerously-skip-permissions' } };
  const by = Object.fromEntries(sessionList(d, 'T1').map(s => [s.id, s.resume]));
  assert.deepEqual(by, { s3: 'claude --resume s3', s4: 'claude --resume s4' });
});

test('a gone session on a line whose id is no plain id gets a new session without that id in its command', async () => {
  const { threadSessions } = await import('../src/ops.mjs');
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gone-id-'))), cwd = path.join(top, 'proj');
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(top, 'tc'), TRACE_CANVAS_MACHINE: 'here', CLAUDE_PROJECTS_DIR: path.join(top, 'projects') };
  fs.mkdirSync(path.join(env.CLAUDE_PROJECTS_DIR, cwd.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true }); fs.mkdirSync(cwd);
  const d = emptyData(), t = createThread(d, { id: 'T1;touch${IFS}x', name: 'Paper' });
  d.sessions.lost = { id: 'lost', thread: t.id, agent: 'Claude Code', cwd, machine: 'here', resume: 'claude --resume lost', last: 1 };
  const [s] = threadSessions(d, t.id, env);
  assert.deepEqual([s.gone, s.command], [true, `cd '${cwd}' && claude`]);
});

test('an agent started in tmux here is attached to by the name its tmux session was given', async () => {
  const { dispatch } = await import('../src/ops.mjs');
  const { addCommit, machineName } = await import('../src/store.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-attach-id-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const d = emptyData(), t = createThread(d, { name: 'Promo' }).id;
  // A session id with dots (a plain id): its tmux name drops them, and so must the command that attaches to it.
  d.sessions['a.b.c.d.e'] = { id: 'a.b.c.d.e', thread: t, agent: 'Claude Code', cwd: tmp, last: Date.now() - 7e6 };
  addCommit(d, { thread: t, kind: 'task', title: 'Cut it', ts: Date.now() - 6e5 });
  const [row] = dispatch(d, {}, env);
  assert.deepEqual([row.action, row.tmux.name], ['resume', 'tc-abcd']);
  assert.equal(row.tmux.attach, `tmux attach -t ${row.tmux.name}`);
});

test('a research run reopens only a session with a plain id, in a folder without control characters', async () => {
  const { resumeCommand } = await import('../src/research.mjs');
  assert.equal(resumeCommand({ session: 'abc', workbench: 'claude', dir: '/tmp' }), "cd '/tmp' && claude --resume abc");
  assert.equal(resumeCommand({ session: 'abc;touch${IFS}x', workbench: 'claude', dir: '/tmp' }), '');
  assert.equal(resumeCommand({ session: 'abc', workbench: 'codex', dir: '/tmp/x\u0003\ntouch y' }), '');
});

test('a changed file named like a git option is shown as a file, never read as an option', async () => {
  const { commitDiff } = await import('../src/git-view.mjs');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gitopt-')));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '--output=pwned'), 'x\n'); git('add', '-A'); git('commit', '-q', '-m', 'odd name');
  const d = emptyData(), th = createThread(d, { name: 'odd' });
  d.commits.r1 = { id: 'r1', thread: th.id, kind: 'agent', title: 'r1', ts: 1, gitCommit: git('rev-parse', 'HEAD'), repo: dir };
  const r = await commitDiff(d, 'r1', '--output=pwned');
  assert.match(r.diff, /^\+x$/m);
  assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
});

test('another machine\'s live sessions keep only plain ids: its answer goes into commands made here', async () => {
  const { remoteLive } = await import('../src/remote.mjs');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-remote-ids-')), keep = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho '[{"id":"ok1"},{"id":"a;touch x"},{"id":"--x"}]'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${keep}`;
  try { assert.deepEqual((await remoteLive('lab-pc')).sessions.map(s => s.id), ['ok1']); } finally { process.env.PATH = keep; }
});

test('a file pulled from another machine, and the images its report shows, are kept only under that machine\'s folder here', async () => {
  const { pullFile } = await import('../src/git-view.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pull-out-')), env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_MACHINE: 'here' };
  const calls = [], run = body => (bin, args, opts, cb) => { calls.push(args.at(-1)); cb(null, Buffer.from(body)); };
  // A linked path that climbs out of the copies' folder (synced data): nothing is fetched or written.
  const up = '/x/../../../../../../../../../' + root.slice(1) + '/evil.md';
  const d = { commits: { a: { id: 'a', thread: 't1', machine: 'mac', links: [up] } }, sessions: {} };
  assert.deepEqual(await pullFile(d, up, 'a', env, run('# x')), { error: 'missing' });
  assert.deepEqual([calls.length, fs.existsSync(path.join(root, 'evil.md'))], [0, false]);
  // A report whose image climbs out: the report is kept, the image is not fetched.
  const d2 = { commits: { b: { id: 'b', thread: 't1', machine: 'mac', links: ['/there/r.md'] } }, sessions: {} };
  assert.deepEqual(await pullFile(d2, '/there/r.md', 'b', env, run('![a](../../../../../../../../../../' + root.slice(1) + '/evil.png)')), { ok: true });
  assert.deepEqual([calls.length, fs.existsSync(path.join(root, 'evil.png'))], [1, false]);
});

test('the page server answers only its own names, and on the phone listener only a right key and the computer-only list', async () => {
  const http = await import('node:http');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-host-')), keep = process.env.TRACE_CANVAS_HOME;
  const token = 'k3y-for-the-phone_0123456789';
  process.env.TRACE_CANVAS_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ phone: { host: 'phone.test', ip: '', bind: '127.0.0.1', port: 0, token } }));
  const ask = (port, p, { host = 'localhost', method = 'GET', cookie, header = true, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: host, ...(cookie ? { Cookie: cookie } : {}), ...(header ? { 'X-Trace-Canvas': '1' } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      let data = ''; res.on('data', c => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject); req.end(body);
  });
  const { startServer } = await import('../src/server.mjs');
  const { server, phoneServer } = await startServer({ port: 0 });
  try {
    const lp = server.address().port, pp = phoneServer.address().port;
    for (const host of ['localhost.evil.example', 'evil.example', '127.0.0.1.nip.io']) assert.equal((await ask(lp, '/api/data', { host })).status, 403, host);
    // A key of the right length that is not the key.
    const wrong = 'x'.repeat(token.length);
    assert.equal((await ask(pp, `/?k=${wrong}`, { host: 'phone.test' })).status, 403);
    assert.equal((await ask(pp, '/api/data', { host: 'phone.test', cookie: `tc_k=${wrong}` })).status, 403);
    const cookie = `tc_k=${token}`;
    for (const p of ['/api/hand', '/api/resume', '/api/sync', '/api/ai', '/api/demo', '/api/retro', '/api/retro/apply', '/api/update', '/api/autopilot', '/api/lessons', '/api/lessons/save', '/api/git/explain']) {
      assert.match((await ask(pp, p, { host: 'phone.test', method: 'POST', cookie, body: '{}' })).body, /Only on the computer itself/, p);
    }
    assert.match((await ask(pp, '/api/research/run', { host: 'phone.test', method: 'POST', cookie, body: '{}' })).body, /Only on the computer itself/);
    // A report a record links is read only with the page's own header (another site's page cannot ask for it).
    assert.equal((await ask(lp, '/api/md?path=/etc/hosts', { header: false })).status, 403);
    // An upload's name is a file name: one that climbs out of its folder is kept inside it.
    const up = JSON.parse((await ask(lp, '/api/research/upload?name=' + encodeURIComponent('../../evil.txt'), { method: 'POST', body: 'x' })).body);
    assert.equal(path.dirname(path.dirname(up.path)), path.join(home, 'research', 'uploads'));
    assert.equal(fs.existsSync(path.join(home, 'research', 'evil.txt')), false);
  } finally {
    server.close(); phoneServer.close(); server.closeAllConnections(); phoneServer.closeAllConnections();
    fs.unwatchFile(path.join(home, 'data.json'));
    if (keep === undefined) delete process.env.TRACE_CANVAS_HOME; else process.env.TRACE_CANVAS_HOME = keep;
  }
});

test('the page quotes ids, folders and stored commands as the server does, and makes no ssh command for a machine like an option', async () => {
  const page = fs.readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  const line = name => { const m = new RegExp(`^const ${name} = .*$`, 'm').exec(page); assert.ok(m, name); return m[0]; };
  const { shq, sidQ, resumeOf, sshThere } = new Function(['shq', 'plainId', 'sidQ', 'OWN_RESUME', 'resumeOf', 'sshThere'].map(line).join('\n') + '; return { shq, sidQ, resumeOf, sshThere };')();
  assert.equal(shq("it's"), `'it'\\''s'`);
  assert.deepEqual([sidQ('a;touch x'), sidQ('-x'), sidQ('ok-1.2')], ["'a;touch x'", "'-x'", 'ok-1.2']);
  assert.equal(resumeOf('s1', 'claude --resume s1; touch x', 'claude --resume s1 --dangerously-skip-permissions'), 'claude --resume s1');
  assert.equal(resumeOf('s1', 'codex resume s1'), 'codex resume s1');
  for (const m of ['-oProxyCommand=x', '-Jevil.example', 'a b', 'x;y']) assert.equal(sshThere(m, 'true'), '', m);
  assert.match(sshThere('lab-pc', 'true'), /^ssh -t lab-pc '/);
});

test('trace_log refuses a to-do for a machine named like an ssh option', async () => {
  const { PassThrough } = await import('node:stream');
  const keep = process.env.TRACE_CANVAS_HOME;
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mcp-on-'));
  try {
    const { runMcp } = await import('../src/mcp.mjs');
    const input = new PassThrough(), output = new PassThrough(); let out = '';
    output.on('data', c => { out += c; });
    runMcp(input, output);
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'trace_log', arguments: { thread: 'Line', kind: 'task', title: 'x', on: '-oProxyCommand=touch y' } } }) + '\n');
    for (let i = 0; i < 100 && !out.includes('\n'); i++) await new Promise(r => setTimeout(r, 20));
    assert.match(out, /is not a machine name/);
    const { readData } = await import('../src/store.mjs');
    assert.equal(Object.values(readData().commits).some(c => c.on), false);
  } finally { if (keep === undefined) delete process.env.TRACE_CANVAS_HOME; else process.env.TRACE_CANVAS_HOME = keep; }
});

test('trace_log refuses a kind it does not know (a typo for task), and an empty kind keeps the default', async () => {
  const { PassThrough } = await import('node:stream');
  const keep = process.env.TRACE_CANVAS_HOME;
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mcp-kind-'));
  try {
    const { runMcp } = await import('../src/mcp.mjs');
    const input = new PassThrough(), output = new PassThrough(); let out = '';
    output.on('data', c => { out += c; });
    runMcp(input, output);
    const ask = async (id, args) => { input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'trace_log', arguments: args } }) + '\n'); for (let i = 0; i < 100 && !out.includes(`"id":${id}`); i++) await new Promise(r => setTimeout(r, 20)); };
    await ask(1, { thread: 'Line', kind: 'todo', title: 'Ship it' });
    assert.match(out, /No kind \\"todo\\": one of idea, task, agent, decision, note/);
    await ask(2, { thread: 'Line', kind: '', title: 'Shipped' });
    const { readData } = await import('../src/store.mjs');
    assert.deepEqual(Object.values(readData().commits).map(c => [c.title, c.kind]), [['Shipped', 'agent']]);
  } finally { if (keep === undefined) delete process.env.TRACE_CANVAS_HOME; else process.env.TRACE_CANVAS_HOME = keep; }
});

test('the page finds a line by its name in full- or half-width form, as the server does', () => {
  const page = fs.readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  const src = /^function threadByName\(name\) \{[\s\S]*?^\}/m.exec(page)[0];
  const S = { threads: new Map([['t1', { id: 't1', name: '论文：天气应用' }], ['t2', { id: 't2', name: 'Parser work' }], ['t3', { id: 't3', name: '实验①' }]]) };
  const threadByName = new Function('S', 'INBOX', `${src}; return threadByName;`)(S, 'inbox');
  assert.deepEqual(['论文:天气应用', ' 论文：天气应用 ', 'Parser  work', 'ＰＡＲＳＥＲ work', 'Nope', '实验1', '实验①'].map(threadByName), ['t1', 't1', 't2', 't2', null, null, 't3']);
});
