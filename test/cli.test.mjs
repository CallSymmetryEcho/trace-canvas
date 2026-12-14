import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/trace-canvas.mjs', import.meta.url));

test('--help or -h anywhere prints the help and runs nothing', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cli-')), TRACE_CANVAS_DISABLE: '1' };
  for (const args of [['--help'], ['-h'], ['help'], ['dispatch', '--help'], ['sync', '-h']]) {
    const out = execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 10000 });
    assert.match(out, /trace-canvas dispatch \[line\|to-do/, args.join(' '));
  }
  assert.ok(!fs.existsSync(path.join(env.TRACE_CANVAS_HOME, 'data.json'))); // nothing ran
});

test('update: says whether there is a newer version, fast-forwards to it, and refreshes a copied skill', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-update-')), remote = path.join(root, 'remote'), local = path.join(root, 'local');
  const here = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  fs.mkdirSync(remote);
  for (const d of ['bin', 'src', 'skill', 'app']) fs.cpSync(path.join(here, d), path.join(remote, d), { recursive: true });
  fs.copyFileSync(path.join(here, 'package.json'), path.join(remote, 'package.json'));
  git(remote, 'init', '-q', '-b', 'main'); git(remote, 'add', '.'); git(remote, 'commit', '-q', '-m', 'v1');
  execFileSync('git', ['clone', '-q', remote, local]);
  const home = path.join(root, 'home'), skill = path.join(home, '.claude', 'skills', 'trace-canvas');
  fs.mkdirSync(skill, { recursive: true }); fs.writeFileSync(path.join(skill, 'SKILL.md'), 'old copy');
  const env = { ...process.env, HOME: home, TRACE_CANVAS_HOME: path.join(home, '.trace-canvas') };
  const run = (...a) => execFileSync(process.execPath, [path.join(local, 'bin', 'trace-canvas.mjs'), 'update', ...a], { encoding: 'utf8', env });
  assert.match(run(), /^Up to date/);
  fs.appendFileSync(path.join(remote, 'skill', 'SKILL.md'), '\nA new line.\n'); git(remote, 'commit', '-qam', 'Skill: a new line');
  assert.match(run('--check'), /1 new commit:\n[0-9a-f]+ Skill: a new line\nGet them with: trace-canvas update/);
  assert.match(run(), /Updated [0-9a-f]+ → [0-9a-f]+:\n[0-9a-f]+ Skill: a new line/);
  assert.match(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8'), /A new line\./);
  assert.match(run(), /^Up to date/);
  // A commit made in this copy, and a newer version: it cannot fast-forward, says why in words, and changes nothing.
  fs.writeFileSync(path.join(local, 'mine.txt'), 'x'); git(local, 'add', 'mine.txt'); git(local, 'commit', '-qm', 'mine');
  fs.appendFileSync(path.join(remote, 'skill', 'SKILL.md'), 'More.\n'); git(remote, 'commit', '-qam', 'More');
  const head = git(local, 'rev-parse', 'HEAD'), r = spawnSync(process.execPath, [path.join(local, 'bin', 'trace-canvas.mjs'), 'update'], { encoding: 'utf8', env: { ...env, LANG: 'C', LC_ALL: 'zh_CN.UTF-8' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /this copy has 1 commit of its own that the newest version does not .*merge or rebase them/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), head);
  // HEAD on no branch: said in words.
  git(local, 'checkout', '-q', '--detach');
  const r2 = spawnSync(process.execPath, [path.join(local, 'bin', 'trace-canvas.mjs'), 'update'], { encoding: 'utf8', env });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /is not on a branch that follows the remote/);
});

test('log takes every --link, and none of them ends up in the title', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { execFileSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
  const assert = (await import('node:assert/strict')).default;
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-links-')) };
  execFileSync(process.execPath, [bin, 'log', 't', '--thread', 'x', '--link', '/a', '--link', '/b'], { env });
  execFileSync(process.execPath, [bin, 'log', 'no links', '--thread', 'x'], { env });
  const cs = Object.values(JSON.parse(fs.readFileSync(path.join(env.TRACE_CANVAS_HOME, 'data.json'), 'utf8')).commits).map(c => [c.title, c.links]);
  assert.deepEqual(cs, [['t', ['/a', '/b']], ['no links', []]]);
});

test('find: the closest lines with their closest records, an archived line among them; nothing found says so', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-find-')), TRACE_CANVAS_DISABLE: '1' };
  const run = (...a) => execFileSync(process.execPath, [cli, ...a], { encoding: 'utf8', env, timeout: 10000 });
  run('log', '--thread', 'Visa', '--kind', 'note', 'When2meet 的时间收齐了');
  run('log', '--thread', 'Taxes', '--kind', 'note', 'Filed the return');
  const out = run('find', '哪条线有', 'When2meet');
  assert.match(out, /^Visa {2}1 of 1 {2}\[\w+\]\n {2}note {2}When2meet 的时间收齐了 {2}\[\w+\]\n$/);
  assert.equal(JSON.parse(run('find', '--json', 'when2meet'))[0].name, 'Visa');
  assert.match(run('find', 'zebra'), /Nothing found/);
});

test('dispatch on a machine with no terminal starts the agent in tmux, as MCP and the page do, instead of only printing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-headless-')), bin = path.join(root, 'bin'), said = path.join(root, 'tmux.txt');
  fs.mkdirSync(bin);
  // A stand-in tmux: records what it is asked, has no sessions, starts nothing.
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\necho "$1" >> '${said}'\n[ "$1" = has-session ] && exit 1\nexit 0\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_PLATFORM: 'freebsd', TRACE_CANVAS_DISABLE: '1', TRACE_CANVAS_MAP: '' };
  execFileSync(process.execPath, [cli, 'log', 'Fix it', '--thread', 'Line A', '--kind', 'task'], { env, timeout: 10000 });
  const out = execFileSync(process.execPath, [cli, 'dispatch'], { encoding: 'utf8', env, timeout: 20000 });
  assert.match(out, /in tmux session tc-/);
  assert.match(fs.readFileSync(said, 'utf8'), /new-session/);
});

test('log refuses a kind it does not know (a typo for task) and logs nothing', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { spawnSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
  const assert = (await import('node:assert/strict')).default;
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-kind-')), TRACE_CANVAS_MAP: '' };
  const r = spawnSync(process.execPath, [bin, 'log', 'Ship it', '--thread', 'x', '--kind', 'todo'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No kind "todo": one of idea, task, agent, decision, note/);
  assert.equal(fs.existsSync(path.join(env.TRACE_CANVAS_HOME, 'data.json')) && Object.keys(JSON.parse(fs.readFileSync(path.join(env.TRACE_CANVAS_HOME, 'data.json'), 'utf8')).commits).length, false);
  assert.equal(spawnSync(process.execPath, [bin, 'log', 'Ship it', '--thread', 'x', '--kind', 'task'], { env }).status, 0);
  assert.match(spawnSync(process.execPath, [bin, 'log', 'Ship it', '--kind'], { env, encoding: 'utf8' }).stderr, /^--kind needs a value: one of idea, task/);
});

test('import of a file with nothing it can read (a truncated backup, the wrong file) fails and says why', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { spawnSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
  const assert = (await import('node:assert/strict')).default;
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-import-')), env = { ...process.env, TRACE_CANVAS_HOME: path.join(dir, 'tc'), TRACE_CANVAS_MAP: '' };
  const imp = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return spawnSync(process.execPath, [bin, 'import', path.join(dir, name)], { env, encoding: 'utf8' }); };
  const cut = imp('cut.json', '{"threads": [{"id": "t1", "name": "A"}], "commits": [{"id": "c1", "thr');
  assert.equal(cut.status, 1);
  assert.match(cut.stderr, /Nothing there reads as records \(not whole JSON: .+\); nothing was imported/);
  const text = imp('notes.txt', 'hello world\n');
  assert.equal(text.status, 1);
  assert.match(text.stderr, /^Nothing there reads as records; nothing was imported$/m);
  const ok = imp('ok.jsonl', '{"title": "One", "thread": "A"}\n{"title": "Two", "thread": "A"}\n');
  assert.deepEqual([ok.status, ok.stdout.trim()], [0, 'Imported 2 items']);
  // Valid and empty (an agent's run that produced nothing this time) is no failure.
  const none = imp('none.json', '[]');
  assert.deepEqual([none.status, none.stdout.trim()], [0, 'Imported 0 items']);
});

test('import refuses a JSON file with no records in it (a package.json, a list of other things), and takes [] as nothing to do', async () => {
  const { importText, emptyData } = await import('../src/store.mjs');
  const assert = (await import('node:assert/strict')).default;
  for (const text of ['{"name":"my-app","version":"1.0.0"}', '[{"id":1,"name":"x"}]', '42', '{"type":"user","message":{}}\n{"type":"assistant"}']) assert.throws(() => importText(emptyData(), text), /Nothing there reads as records/, text);
  assert.equal(importText(emptyData(), '[]'), 0);
  assert.equal(importText(emptyData(), ''), 0);
});

test('tokens refuses a --since it cannot read, instead of counting from the start of the line', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cli-')), TRACE_CANVAS_MAP: '', TRACE_CANVAS_LANG: 'en', HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cli-home-')) };
  execFileSync(process.execPath, [cli, 'log', 'x', '--thread', 'Weather'], { encoding: 'utf8', env, timeout: 10000 });
  const r = spawnSync(process.execPath, [cli, 'tokens', '--thread', 'Weather', '--since', 'yesterday'], { encoding: 'utf8', env, timeout: 10000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--since "yesterday" is not a time/);
  assert.match(execFileSync(process.execPath, [cli, 'tokens', '--thread', 'Weather', '--since', '2026-12-08'], { encoding: 'utf8', env, timeout: 10000 }), /^Since 2026-12-08T/);
});

test('log writes a to-do whose title is already open on the line, and says so; tasks marks the second as the same', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-twin-')), TRACE_CANVAS_PLATFORM: 'headless', TRACE_CANVAS_LANG: 'en' };
  const run = (...a) => spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8', env });
  const one = run('log', 'The pushed branch did not move', '--thread', 'watch', '--kind', 'task').stdout.match(/Logged (\S+)/)[1];
  const two = run('log', 'The pushed branch did not move', '--thread', 'watch', '--kind', 'task');
  assert.match(two.stdout, new RegExp(`Logged \\S+ \\(the line already has this to-do open: ${one}\\)`));
  const list = run('tasks', '--thread', 'watch').stdout;
  assert.equal((list.match(/The pushed branch did not move/g) || []).length, 2);
  assert.match(list, new RegExp(`same title as ${one}`));
});

test('tokens --over N exits 3 once the line has used more than N, for a script to watch', async () => {
  const { handleHook } = await import('../src/hook.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cli-home-')), env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-cli-')), TRACE_CANVAS_MAP: '', TRACE_CANVAS_LANG: 'en', HOME: home };
  const tr = path.join(home, '.claude', 'projects', 'p', 's1.jsonl'), at = new Date().toISOString();
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  fs.writeFileSync(tr, JSON.stringify({ type: 'assistant', timestamp: at, sessionId: 's1', message: { id: 'm1', model: 'x', usage: { input_tokens: 1000, output_tokens: 10 } } }) + '\n');
  handleHook({ session_id: 's1', cwd: home, transcript_path: tr, hook_event_name: 'UserPromptSubmit', prompt: 'Plan the weather page', prompt_id: 'p1' }, env);
  const { readData } = await import('../src/store.mjs');
  const line = Object.values(readData(env).threads)[0].name;
  const run = n => spawnSync(process.execPath, [cli, 'tokens', '--thread', line, '--since', '0', '--over', n], { encoding: 'utf8', env, timeout: 10000 });
  assert.equal(run('100000').status, 0);
  const over = run('500');
  assert.equal(over.status, 3, over.stdout + over.stderr);
  assert.match(over.stderr, /Over the budget/);
  assert.equal(run('lots').status, 1);
  // A budget left without its number, or without a line, is refused, not read as under it.
  assert.equal(spawnSync(process.execPath, [cli, 'tokens', '--thread', line, '--over'], { encoding: 'utf8', env, timeout: 10000 }).status, 1);
  assert.equal(spawnSync(process.execPath, [cli, 'tokens', '--over', '0'], { encoding: 'utf8', env, timeout: 10000 }).status, 1);
});

test('a command that is not one says so on stderr, names the closest ones, and prints nothing on stdout', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-unknown-')), TRACE_CANVAS_DISABLE: '1' };
  const run = (...a) => { try { execFileSync(process.execPath, [cli, ...a], { encoding: 'utf8', env, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }); return null; } catch (e) { return { code: e.status, out: e.stdout, err: e.stderr }; } };
  const t = run('threads', 'Thesis draft');
  assert.equal(t.code, 1);
  assert.equal(t.out, '', 'piped into grep, an unknown command gives no line to match and none to miss');
  assert.match(t.err, /^Unknown command "threads": nothing was run\. Did you mean: trace-canvas find, trace-canvas tasks\?\n/);
  assert.match(t.err, /trace-canvas dispatch \[line\|to-do/); // the help is still there
  assert.match(t.err.trimEnd().split('\n').pop(), /^Unknown command "threads"/); // and the reason is the last line too
  assert.match(run('tsaks').err, /Did you mean: trace-canvas tasks\?/); // a slip of the fingers
  assert.match(run('dispach').err, /Did you mean: trace-canvas dispatch\?/);
  assert.match(run('zzzzzz').err, /^Unknown command "zzzzzz": nothing was run\.\n/); // nothing close: no guess
  assert.ok(!fs.existsSync(path.join(env.TRACE_CANVAS_HOME, 'data.json'))); // nothing ran
});
