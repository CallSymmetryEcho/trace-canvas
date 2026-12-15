// The agent "local": the model server is started for a run and stopped after the last one, a short card queues the
// run instead, a server that does not come up fails the run (no other model is asked), and the session is on the canvas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hold, Queued, codexHome, claudeHome, keptReply, localConfig, answering, follow } from '../src/local.mjs';
import { handTo } from '../src/ops.mjs';
import { AGENTS } from '../src/agents.mjs';

const cli = fileURLToPath(new URL('../bin/trace-canvas.mjs', import.meta.url));
const freePort = () => new Promise(done => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => done(p)); }); });
// A stand-in model server: start runs it in the background and notes its pid, stop ends it.
async function setup(more = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-local-')), lh = path.join(root, 'local'), port = await freePort();
  fs.mkdirSync(lh, { recursive: true });
  fs.writeFileSync(path.join(root, 'server.mjs'), `import http from 'node:http'; http.createServer((q, r) => r.end('{"data":[]}')).listen(${port}, '127.0.0.1');`);
  fs.writeFileSync(path.join(lh, 'config.json'), JSON.stringify({ model: 'some-model-9b', port, minFreeMiB: 1000,
    start: `echo started >> ${root}/log; nohup ${process.execPath} ${root}/server.mjs >/dev/null 2>&1 & echo $! > ${root}/pid`, stop: `echo stopped >> ${root}/log; kill $(cat ${root}/pid)`, ...more }));
  const env = { ...process.env, TRACE_CANVAS_LOCAL_HOME: lh, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_LOCAL_FREE_MIB: '20000', HOME: root };
  return { root, lh, port, env, log: () => { try { return fs.readFileSync(path.join(root, 'log'), 'utf8').trim().split('\n'); } catch { return []; } } };
}
const gone = async c => { for (let i = 0; i < 40 && await answering(c); i++) await new Promise(r => setTimeout(r, 100)); return !(await answering(c)); };

test('hold: starts the server when none answers, stops it after its last user, and leaves one it did not start', async () => {
  const s = await setup(), c = localConfig(s.env);
  const release = await hold(s.env);
  assert.ok(await answering(c));
  assert.deepEqual(s.log(), ['started']);
  // Another run is still using it (a live process's file): this release leaves it up.
  fs.writeFileSync(path.join(s.lh, 'users', String(process.ppid)), '');
  assert.equal(release(), false);
  assert.ok(await answering(c));
  // That run ends (its file names a process that is gone): the next release stops the server.
  fs.rmSync(path.join(s.lh, 'users', String(process.ppid)));
  fs.writeFileSync(path.join(s.lh, 'users', '999999999'), '');
  const again = await hold(s.env);
  assert.deepEqual(s.log(), ['started'], 'a server that answers is not started twice');
  assert.equal(again(), true);
  assert.ok(await gone(c));
  assert.deepEqual(s.log(), ['started', 'stopped']);
  // A server a person started by hand: used, and not stopped.
  execFileSync('/bin/sh', ['-c', JSON.parse(fs.readFileSync(path.join(s.lh, 'config.json'))).start]);
  for (let i = 0; i < 40 && !(await answering(c)); i++) await new Promise(r => setTimeout(r, 100));
  const theirs = await hold(s.env);
  assert.equal(theirs(), false);
  assert.ok(await answering(c));
  process.kill(Number(fs.readFileSync(path.join(s.root, 'pid'), 'utf8')));
});

test('hold: too little free video memory queues the run and starts nothing; a server that never answers is an error', async () => {
  const s = await setup();
  await assert.rejects(hold({ ...s.env, TRACE_CANVAS_LOCAL_FREE_MIB: '900' }), e => e instanceof Queued && /queued: 900 MiB/.test(e.message));
  assert.deepEqual(s.log(), []);
  assert.deepEqual(fs.readdirSync(path.join(s.lh, 'users')), []);
  const bad = await setup({ start: 'echo no such model >&2; exit 3' });
  await assert.rejects(hold(bad.env), /did not start: .*no such model/);
  assert.ok(!fs.existsSync(path.join(bad.lh, 'started')));
});

test('codexHome: the model and port come from the config, no login or telemetry, the sandbox on, only safe canvas tools allowed', async () => {
  const s = await setup(), toml = fs.readFileSync(path.join(codexHome(cli, s.env), 'config.toml'), 'utf8');
  assert.match(toml, /^model = "some-model-9b"$/m);
  assert.match(toml, new RegExp(`base_url = "http://127\\.0\\.0\\.1:${s.port}/v1"`));
  assert.match(toml, /sandbox_mode = "workspace-write"/);
  assert.match(toml, /^web_search = "disabled"$/m);
  assert.match(toml, /\[analytics\]\nenabled = false/);
  assert.match(toml, /\[mcp_servers\.trace-canvas\.tools\.trace_log\]\napproval_mode = "approve"/);
  assert.doesNotMatch(toml, /tools\.trace_(merge|fork|open)\]/);
  assert.doesNotMatch(toml, /openai\.com|chatgpt/);
  fs.writeFileSync(path.join(s.lh, 'config.json'), JSON.stringify({ via: 'x; rm -rf ~' }));
  assert.throws(() => localConfig(s.env), /not a machine name/);
});

test('trace-canvas local: runs Codex on the local model only, puts the session on the canvas, and stops the server after', async () => {
  const s = await setup(), bin = path.join(s.root, 'bin'), work = path.join(s.root, 'work');
  fs.mkdirSync(bin); fs.mkdirSync(work);
  // A stand-in codex: says its session id as Codex does, writes its last message where -o says, and notes what it was given.
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\necho "session id: 0a1b2c3d-local-test" >&2\necho "$CODEX_HOME|\${OPENAI_API_KEY:-none}|\${ANTHROPIC_API_KEY:-none}|$*" > ${s.root}/got\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && printf 'SECRETDATA %.0s' $(seq 120) > "$2"; shift; done\ncurl -sf http://127.0.0.1:${s.port}/v1/models >/dev/null || exit 9\n`, { mode: 0o755 });
  const env = { ...s.env, PATH: `${bin}:${process.env.PATH}`, OPENAI_API_KEY: 'sk-not-for-local', ANTHROPIC_API_KEY: 'sk-ant-not-for-local' };
  execFileSync(process.execPath, [cli, 'log', 'a line', '--thread', 'L'], { env, cwd: work });
  const tid = Object.keys(JSON.parse(fs.readFileSync(path.join(env.TRACE_CANVAS_HOME, 'data.json'))).threads).find(k => k !== 'inbox');
  const r = spawnSync(process.execPath, [cli, 'local', 'do the thing'], { env: { ...env, TRACE_CANVAS_THREAD: tid }, cwd: work, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const [home, openai, anthropic, args] = fs.readFileSync(path.join(s.root, 'got'), 'utf8').trim().split('|');
  assert.equal(home, path.join(s.lh, 'codex_home'));
  assert.equal(openai + anthropic, 'nonenone', 'no provider key reaches the local run');
  assert.match(args, /^exec --skip-git-repo-check -o \S+ do the thing$/);
  assert.match(r.stderr, /starting the model server/);
  assert.match(r.stderr, /no run is using the model server: stopped/);
  assert.deepEqual(s.log(), ['started', 'stopped']);
  const d = JSON.parse(fs.readFileSync(path.join(env.TRACE_CANVAS_HOME, 'data.json'))), ses = d.sessions['0a1b2c3d-local-test'];
  assert.equal(ses.agentKey, 'local');
  assert.equal(ses.resume, 'trace-canvas local --resume 0a1b2c3d-local-test');
  // Resuming gives Codex the session; a queued run exits 75 and never runs Codex.
  spawnSync(process.execPath, [cli, 'local', '--resume', '0a1b2c3d-local-test', 'and more'], { env, cwd: work, encoding: 'utf8', timeout: 60000 });
  assert.match(fs.readFileSync(path.join(s.root, 'got'), 'utf8'), /exec --skip-git-repo-check -o \S+ resume 0a1b2c3d-local-test and more/);
  // The reply of a run is on the canvas (a long one: on its to-do and in a file beside the data); --private keeps its
  // text off and says where the session is kept.
  const all = () => fs.readdirSync(env.TRACE_CANVAS_HOME, { recursive: true }).map(f => path.join(env.TRACE_CANVAS_HOME, f)).filter(f => fs.statSync(f).isFile()).map(f => fs.readFileSync(f, 'utf8')).join('\n');
  const before = all().split('SECRETDATA').length;
  assert.ok(before > 1, 'an ordinary run\'s reply is on the canvas');
  spawnSync(process.execPath, [cli, 'local', '--private', 'the secret one'], { env, cwd: work, encoding: 'utf8', timeout: 60000 });
  assert.match(fs.readFileSync(path.join(s.root, 'got'), 'utf8'), /-o \S+ the secret one$/m, '--private is not part of the prompt');
  assert.equal(all().split('SECRETDATA').length, before, 'a private run adds no copy of its reply');
  fs.rmSync(path.join(s.root, 'got'));
  const q = spawnSync(process.execPath, [cli, 'local', 'later'], { env: { ...env, TRACE_CANVAS_LOCAL_FREE_MIB: '10' }, cwd: work, encoding: 'utf8', timeout: 60000 });
  assert.equal(q.status, 75);
  assert.match(q.stderr, /queued: 10 MiB/);
  assert.ok(!fs.existsSync(path.join(s.root, 'got')));
});

test('hand --to local: the command runs trace-canvas local, and a model or effort of its own is refused', () => {
  assert.equal(AGENTS.local.launch("it's"), `trace-canvas local 'it'\\''s'`);
  const d = { threads: { t1: { id: 't1', name: 'L' } }, commits: {}, sessions: {} };
  const r = handTo(d, { ref: 't1', to: 'local', say: false }, { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-local-h-')) });
  assert.match(r.command, /TRACE_CANVAS_THREAD=t1 trace-canvas local '/);
  assert.throws(() => handTo(d, { ref: 't1', to: 'local', model: 'gpt-x', say: false }), /Local model cannot be started with a model of its own/);
  // A to-do marked private runs with --private.
  d.commits.c1 = { id: 'c1', kind: 'task', title: 'quiet one', thread: 't1', private: true };
  assert.match(handTo(d, { ref: 'c1', to: 'local', say: false }, { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-local-h-')) }).command, /trace-canvas local --private '/);
});

test('the screen mode: a session is followed from the file Codex writes (its id, each prompt typed, each reply), and what the person answered in Codex stays in its config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-follow-')), day = path.join(dir, '2026', '12', '14'), seen = [];
  fs.mkdirSync(day, { recursive: true });
  const line = (type, payload) => `${JSON.stringify({ type, payload })}\n`;
  fs.writeFileSync(path.join(day, 'rollout-2026-12-14T10-00-00-01a20000-aaaa-7000-8000-000000000001.jsonl'), line('session_meta', { cwd: '/work' })); // an older session of the same folder
  const stop = follow(dir, { cwd: '/work', since: Date.now() - 1000 }, (what, text) => seen.push([what, text]));
  const mine = path.join(day, 'rollout-2026-12-14T10-00-05-01a20000-bbbb-7000-8000-000000000002.jsonl');
  fs.writeFileSync(path.join(day, 'rollout-2026-12-14T10-00-04-01a20000-cccc-7000-8000-000000000003.jsonl'), line('session_meta', { cwd: '/elsewhere' })); // another folder's
  fs.writeFileSync(mine, line('session_meta', { cwd: '/work' }) + line('event_msg', { type: 'user_message', message: 'count the rows' }) + line('event_msg', { type: 'task_started' }));
  await new Promise(r => setTimeout(r, 1300));
  fs.appendFileSync(mine, line('event_msg', { type: 'task_complete', last_agent_message: '40 rows' }) + line('event_msg', { type: 'user_message', message: 'and the largest?' }));
  stop(); // reads what is left
  assert.deepEqual(seen, [['start', '01a20000-bbbb-7000-8000-000000000002'], ['prompt', 'count the rows'], ['reply', '40 rows'], ['prompt', 'and the largest?']]);
  // A session resumed: found by its id, and only what comes after is told.
  const again = [], stop2 = follow(dir, { resume: '01a20000-bbbb-7000-8000-000000000002', cwd: '/work', since: Date.now() }, (what, text) => again.push([what, text]));
  fs.appendFileSync(mine, line('event_msg', { type: 'task_complete', last_agent_message: '97.89' }));
  stop2();
  assert.deepEqual(again, [['start', '01a20000-bbbb-7000-8000-000000000002'], ['reply', '97.89']]);

  // Codex's config is written anew each run, except what the person answered in Codex's own screen.
  const env = { ...process.env, TRACE_CANVAS_LOCAL_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lh-')) }, cfg = path.join(codexHome('/x/cli.mjs', env), 'config.toml');
  fs.appendFileSync(cfg, '\n[projects."/work"]\ntrust_level = "trusted"\n\n[mcp_servers.other]\ncommand = "x"\n\n[notice]\nhide_full_access_warning = true\n');
  codexHome('/x/cli.mjs', env);
  const text = fs.readFileSync(cfg, 'utf8');
  assert.match(text, /\[projects\."\/work"\]\ntrust_level = "trusted"/);
  assert.match(text, /\[notice\]\nhide_full_access_warning = true/);
  assert.ok(!text.includes('mcp_servers.other'), 'a tool server added by hand is not kept');
  assert.equal(text.match(/^model_provider = /gm).length, 1);
});

test("Claude Code's screen for local: a home of its own with the canvas's hooks and tools, the local server its only model; a private run's reply is replaced", () => {
  const env = { ...process.env, TRACE_CANVAS_LOCAL_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lh-')), TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-h-')) };
  fs.writeFileSync(path.join(env.TRACE_CANVAS_LOCAL_HOME, 'config.json'), JSON.stringify({ model: 'm-test', port: 18081 }));
  const { args, extra } = claudeHome('/x/trace-canvas.mjs', env), dir = path.join(env.TRACE_CANVAS_LOCAL_HOME, 'claude_home');
  assert.equal(extra.CLAUDE_CONFIG_DIR, dir);
  assert.equal(extra.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18081');
  for (const k of ['ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) assert.equal(extra[k], 'm-test');
  assert.equal(extra.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.ok(args.includes('--strict-mcp-config') && !args.some(a => /skip-permissions|bypass/.test(a)), 'only the canvas tool server, and no flag that skips asking');
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.match(st.hooks.Stop[0].hooks[0].command, /hook --agent local$/);
  assert.ok(st.permissions.allow.includes('mcp__trace-canvas__trace_log') && !st.permissions.allow.some(t => /^(Bash|Edit|Write)/.test(t)));
  assert.deepEqual(JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers['trace-canvas'].env, { TRACE_CANVAS_AGENT: 'local' });
  claudeHome('/x/trace-canvas.mjs', env); // a second session: the hooks are there once
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).hooks.Stop.length, 1);
  assert.equal(keptReply('the numbers', env), 'the numbers');
  assert.match(keptReply('the numbers', { ...env, TRACE_CANVAS_LOCAL_PRIVATE: '1' }, 'there'), /^The reply is kept on this machine only .*: there\.$/);
});
