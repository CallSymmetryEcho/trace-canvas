// A private line: the page and the local model read it; every other reader's tools, commands and hooks get its name and
// its records without their text. The local model on it writes on it only, and reports out in one deliberate step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readData, readHidden, mutate, createThread, addCommit, emptyData, privateDocs, fillHidden, PRIVATE_TITLE } from '../src/store.mjs';
import { syncDocs, fetchPrivate } from '../src/sync.mjs';

const cli = fileURLToPath(new URL('../bin/trace-canvas.mjs', import.meta.url));
const SECRET = 'sample-value-4711';
function canvas() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-private-')), env = { ...process.env, TRACE_CANVAS_HOME: home, TRACE_CANVAS_DISABLE: '', TRACE_CANVAS_AGENT: '', TRACE_CANVAS_THREAD: '' };
  mutate(d => {
    createThread(d, { id: 'tpub', name: 'Project' });
    addCommit(d, { thread: 'tpub', kind: 'note', title: 'public note about the plan' });
    createThread(d, { id: 'tpriv', name: 'Project data', parent: 'tpub' });
    d.threads.tpriv.private = true; d.threads.tpriv.goal = `measure ${SECRET}`;
    addCommit(d, { thread: 'tpriv', kind: 'note', title: `result ${SECRET}`, body: `the value is ${SECRET}`, links: [`/data/${SECRET}.csv`] });
    const c = addCommit(d, { thread: 'tpriv', kind: 'task', title: `analyse ${SECRET}` });
    delete d.commits[c.id]; c.id = 'ctodo'; d.commits.ctodo = c;
  }, env);
  return { home, env };
}
// One call of an MCP tool by an agent with this environment; the reply's text.
function tool(env, name, args = {}) {
  const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }].map(x => JSON.stringify(x)).join('\n') + '\n';
  const r = spawnSync(process.execPath, [cli, 'mcp'], { input, encoding: 'utf8', timeout: 20000, env });
  const out = r.stdout.trim().split('\n').map(l => JSON.parse(l)).find(m => m.id === 2);
  return JSON.stringify(out.result || out.error);
}
const run = (env, ...a) => { const r = spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8', timeout: 20000, env }); return r.stdout + r.stderr; };

test('another agent\'s tools, commands and session context carry no text of a private line; the line and its count are there', () => {
  const { env } = canvas(), cloud = { ...env, TRACE_CANVAS_AGENT: 'claude' };
  for (const out of [
    tool(cloud, 'trace_read_thread', { thread: 'tpriv' }), tool(cloud, 'trace_list_threads', { query: SECRET }), tool(cloud, 'trace_list_threads', {}),
    tool(cloud, 'trace_tasks', { thread: 'tpriv' }), tool(cloud, 'trace_tasks', { ids: ['ctodo'] }), tool(cloud, 'trace_tasks', { all: true }),
    run(env, 'find', SECRET), run(env, 'tasks', '--thread', 'Project data'), run(env, 'tasks', '--all'), run(env, 'export'),
    run({ ...env, TRACE_CANVAS_AGENT: 'codex' }, 'find', 'sample-value'),
  ]) assert.ok(!out.includes(SECRET), out.slice(0, 300));
  assert.match(tool(cloud, 'trace_list_threads', {}), /Project data/);
  assert.match(run(env, 'tasks', '--thread', 'Project data'), new RegExp(`Project data\\s+\\(0/1\\)[\\s\\S]*\\(private\\)`));
  // A session of another agent started on the line gets its to-dos as hidden ones.
  const hook = spawnSync(process.execPath, [cli, 'hook'], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'cloud-session-1', cwd: os.tmpdir(), source: 'startup' }), encoding: 'utf8', timeout: 20000, env: { ...env, TRACE_CANVAS_THREAD: 'tpriv' } });
  assert.ok(!(hook.stdout + hook.stderr).includes(SECRET), hook.stdout.slice(0, 400));
  // It can still write there, and ticking a to-do by its id works.
  assert.match(tool(cloud, 'trace_log', { thread: 'tpriv', title: 'a note from outside', kind: 'note' }), /Logged|cm/);
  assert.equal(readData(env, { full: true }).commits.ctodo.title, `analyse ${SECRET}`, 'what is hidden from a reader is never written back');
  // The file itself is whole: this is not a lock (src/store.mjs), and the local model reads it all.
  assert.match(tool({ ...env, TRACE_CANVAS_AGENT: 'local' }, 'trace_read_thread', { thread: 'tpriv' }), new RegExp(SECRET));
  assert.equal(readData(env).commits.ctodo.title, PRIVATE_TITLE);
  assert.equal(readData({ ...env, TRACE_CANVAS_AGENT: 'local' }).commits.ctodo.title, `analyse ${SECRET}`);
});

test('the local model on a private line writes there only, and trace_report puts one note on the line it was forked from', () => {
  const { env } = canvas(), local = { ...env, TRACE_CANVAS_AGENT: 'local', TRACE_CANVAS_THREAD: 'tpriv' };
  assert.match(tool(local, 'trace_log', { title: 'step one done', kind: 'note' }), /cm/);
  assert.equal(Object.values(readData(env, { full: true }).commits).find(c => c.title === 'step one done').thread, 'tpriv', 'with no line named, its record is on its own line');
  for (const [name, args] of [['trace_log', { thread: 'tpub', title: `leak ${SECRET}` }], ['trace_log', { thread: 'A new line', title: 'x' }], ['trace_bind', { thread: 'tpub' }], ['trace_merge', { sources: ['tpriv'], target: 'tpub' }], ['trace_fork', { from: 'tpriv', name: 'copy' }]]) {
    assert.match(tool(local, name, args), /works on the private line \\"Project data\\"[\s\S]*trace_report/, name);
  }
  const d1 = readData(env, { full: true });
  assert.ok(!Object.values(d1.commits).some(c => c.thread === 'tpub' && /leak/.test(c.title)) && !Object.values(d1.threads).some(t => t.name === 'A new line'));
  assert.match(tool(local, 'trace_task_done', { task: 'ctodo', result: 'done, see the line' }), /Ticked/);
  assert.match(tool(local, 'trace_report', { title: 'Analysis finished', body: 'Method: fit of 22 curves. Output: /data/out/summary.md' }), /Reported on \\"Project\\"/);
  const rep = Object.values(readData(env).commits).find(c => c.title === 'Analysis finished'); // as another agent reads it
  assert.equal(rep.thread, 'tpub');
  assert.equal(rep.report, 'tpriv');
  assert.match(rep.body, /Method: fit of 22 curves/);
  // On a line that is not private there is nothing to report from; another agent has no use for the tool.
  assert.match(tool({ ...env, TRACE_CANVAS_AGENT: 'local', TRACE_CANVAS_THREAD: 'tpub' }, 'trace_report', { title: 'x' }), /for a session started on a private line/);
  // A private line is not opened again from a command.
  assert.match(run(env, 'private', 'Project data', 'off'), /opened again on the page/);
  assert.equal(readData(env, { full: true }).threads.tpriv.private, true);
  assert.match(run(env, 'private', 'Project', 'on'), /"Project" is private/);
});

test('sync: a private line leaves this machine without its text, and what comes back hidden keeps the text here', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-private-sync-')), { env } = canvas();
  const a = readData(env, { full: true }), b = emptyData();
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), syncDocs(a, { dir, machine: 'lab', now: 100 }).text);
  const file = fs.readFileSync(path.join(dir, 'lab.jsonl'), 'utf8');
  assert.ok(!file.includes(SECRET), 'the sync file has no text of the private line');
  assert.match(file, /public note about the plan/);
  assert.match(file, /Project data/);
  fs.writeFileSync(path.join(dir, 'mac.jsonl'), syncDocs(b, { dir, machine: 'mac', now: 100 }).text);
  assert.equal(b.commits.ctodo.title, PRIVATE_TITLE);
  assert.equal(b.threads.tpriv.private, true);
  // The other machine ticks the hidden to-do; back here the tick arrives and the text is still this machine's.
  Object.assign(b.commits.ctodo, { done: true, doneBy: 'human' });
  fs.writeFileSync(path.join(dir, 'mac.jsonl'), syncDocs(b, { dir, machine: 'mac', now: 200 }).text);
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), syncDocs(a, { dir, machine: 'lab', now: 300 }).text);
  assert.equal(a.commits.ctodo.done, true);
  assert.equal(a.commits.ctodo.title, `analyse ${SECRET}`);
  assert.equal(a.commits.ctodo.hidden, undefined);
  assert.equal(a.threads.tpriv.goal, `measure ${SECRET}`);
  assert.ok(!fs.readFileSync(path.join(dir, 'lab.jsonl'), 'utf8').includes(SECRET));
  // Nothing more to exchange: a further round changes nothing on either side.
  assert.equal(syncDocs(a, { dir, machine: 'lab', now: 400 }).changed + syncDocs(b, { dir, machine: 'mac', now: 400 }).changed, 0);
  // The person reads the line on the other machine too: its text comes straight from this one (what private --dump prints).
  assert.equal(fillHidden(b, privateDocs(a)), Object.values(b.commits).filter(c => c.thread === 'tpriv').length + 1);
  assert.equal(b.commits.ctodo.title, `analyse ${SECRET}`);
  assert.equal(b.threads.tpriv.goal, `measure ${SECRET}`);
  assert.equal(b.commits.ctodo.hidden, undefined);
  assert.equal(syncDocs(b, { dir, machine: 'mac', now: 500 }).changed, 0, 'holding the text changes nothing in what this machine sends');
  assert.ok(!fs.readFileSync(path.join(dir, 'mac.jsonl'), 'utf8').includes(SECRET));
  // The text changes on the first machine: the other holds the old text until it has fetched the new, and takes no other.
  a.commits.ctodo.title = `analyse ${SECRET} again`;
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), syncDocs(a, { dir, machine: 'lab', now: 600 }).text);
  fs.writeFileSync(path.join(dir, 'mac.jsonl'), syncDocs(b, { dir, machine: 'mac', now: 700 }).text);
  assert.equal(b.commits.ctodo.hidden, true);
  assert.equal(fillHidden(b, [{ k: 'commits', doc: { ...a.commits.ctodo, title: 'not the text it stands for' } }]), 0);
  assert.equal(fillHidden(b, privateDocs(a)), 1);
  assert.equal(b.commits.ctodo.title, `analyse ${SECRET} again`);
});

test('fetchPrivate asks the machines that wrote on a private line for its text, over ssh, and only when something here is hidden', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-private-fetch-')), { env } = canvas();
  mutate(d => { for (const c of Object.values(d.commits)) c.machine = 'lab'; }, env);
  const a = readData(env, { full: true }), other = { ...env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-private-b-')) };
  fs.writeFileSync(path.join(dir, 'lab.jsonl'), syncDocs(a, { dir, machine: 'lab', now: 100 }).text);
  mutate(d => { syncDocs(d, { dir, machine: 'mac', now: 100 }); }, other);
  const calls = [];
  const ssh = (file, args) => { calls.push([file, args[4]]); return JSON.stringify(privateDocs(a)); };
  assert.ok(fetchPrivate(other, ssh) > 0);
  assert.deepEqual(calls.map(c => c.join(' ')), ['ssh lab']);
  assert.match(JSON.stringify(readData(other, { full: true }).commits.ctodo), new RegExp(SECRET));
  assert.equal(fetchPrivate(other, ssh), 0);
  assert.equal(calls.length, 1, 'nothing hidden is left: nobody is asked');
  // The command the other machine runs prints the private lines whole, and nothing else of the canvas.
  const dump = JSON.parse(run(env, 'private', '--dump'));
  assert.ok(dump.length >= 3 && dump.every(x => x.k === 'threads' ? x.doc.id === 'tpriv' : x.doc.thread === 'tpriv'));
  // A reader the page server answers hidden (the phone's entry) gets no text, whatever the process may read.
  assert.equal(readHidden(() => readData({ ...env, TRACE_CANVAS_AGENT: 'local' }).commits.ctodo.title), PRIVATE_TITLE);
});

test('the gate and the report work when the line reaches the tools only through the session (no TRACE_CANVAS_THREAD)', () => {
  const { env, home } = canvas(), work = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-private-w-'));
  // The local session as trace-canvas local puts it on the canvas: live, in this folder, bound to the private line.
  spawnSync(process.execPath, [cli, 'hook', '--agent', 'local'], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'local-sess-9', cwd: work, source: 'startup' }), encoding: 'utf8', timeout: 20000, env: { ...env, TRACE_CANVAS_AGENT: 'local', TRACE_CANVAS_THREAD: 'tpriv' } });
  assert.equal(readData(env, { full: true }).sessions['local-sess-9'].thread, 'tpriv');
  const local = { ...env, TRACE_CANVAS_AGENT: 'local', TRACE_CANVAS_THREAD: '', CLAUDE_PROJECT_DIR: work, CLAUDE_CODE_SESSION_ID: '' }; // as trace-canvas local starts Codex: none of the caller's session variables
  const at = (name, args) => { const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }].map(x => JSON.stringify(x)).join('\n') + '\n';
    const r = spawnSync(process.execPath, [cli, 'mcp'], { input, encoding: 'utf8', timeout: 20000, env: local, cwd: work }); return JSON.stringify(r.stdout.trim().split('\n').map(l => JSON.parse(l)).find(m => m.id === 2)); };
  assert.match(at('trace_log', { thread: 'tpub', title: `note with ${SECRET}`, kind: 'note' }), /works on the private line/);
  assert.ok(!Object.values(readData(env, { full: true }).commits).some(c => c.thread === 'tpub' && c.title.includes(SECRET)), 'nothing went to the parent line');
  assert.match(at('trace_report', { title: 'Plan is done', body: 'Files in ./out' }), /Reported on \\"Project\\"/);
  const d = readData(env, { full: true });
  assert.ok(Object.values(d.commits).some(c => c.thread === 'tpub' && c.report === 'tpriv'));
  assert.ok(Object.values(d.commits).some(c => c.thread === 'tpriv' && /^Sent out \(report\): Plan is done/.test(c.title)), 'what left is noted on the private line');
});


test('the local model asks another agent: a to-do for it on the parent line, a record of what left, a limit, and the asker resumed with the answer', () => {
  const { env, home } = canvas(), bin = path.join(home, 'bin'), lh = path.join(home, 'local');
  // A stand-in codex notes what a resumed run is given; a stand-in server command so nothing real starts.
  fs.mkdirSync(bin); fs.mkdirSync(lh);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\necho "$*" > ${home}/resumed\necho "session id: asker-session-1" >&2\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(lh, 'config.json'), JSON.stringify({ port: 59999, start: `echo up > ${home}/up; exit 1`, askRounds: 2 }));
  const base = { ...env, TRACE_CANVAS_LOCAL_HOME: lh, TRACE_CANVAS_LOCAL_FREE_MIB: '20000', PATH: `${bin}:${process.env.PATH}` };
  const local = { ...base, TRACE_CANVAS_AGENT: 'local', TRACE_CANVAS_THREAD: 'tpriv' }, cloud = { ...base, TRACE_CANVAS_AGENT: 'claude' };
  mutate(d => { d.sessions['asker-session-1'] = { id: 'asker-session-1', agentKey: 'local', thread: 'tpriv', cwd: home }; }, env);
  // Another agent has no such tool; the local model's question goes to the parent line, for claude.
  assert.match(tool(cloud, 'trace_ask', { title: 'x' }), /the local model/);
  const asked = tool({ ...local, CLAUDE_CODE_SESSION_ID: 'asker-session-1' }, 'trace_ask', { title: 'Which outlier test fits 40 samples?', body: 'Rotation speeds, one group has 6 points.' });
  assert.match(asked, /Asked on \\"Project\\"[\s\S]*has left the private line[\s\S]*End your turn/);
  const d = readData(env, { full: true }), q = Object.values(d.commits).find(c => c.ask);
  assert.deepEqual([q.thread, q.kind, q.assignee, q.ask.session, q.ask.thread, q.ask.round], ['tpub', 'task', 'claude', 'asker-session-1', 'tpriv', 1]);
  assert.doesNotMatch(q.body, /Project data/, 'the question does not name the private line');
  const sent = Object.values(d.commits).find(c => c.sentOut === q.id);
  assert.deepEqual([sent.thread, sent.body], ['tpriv', 'Rotation speeds, one group has 6 points.'], 'what left is on the private line, word for word');
  assert.match(tool(cloud, 'trace_tasks', { thread: 'tpub' }), /Which outlier test fits 40 samples/); // the agent asked reads it
  // Asking on a private line is refused (nobody could answer); the second question is the last.
  assert.match(tool({ ...local, CLAUDE_CODE_SESSION_ID: 'asker-session-1' }, 'trace_ask', { title: 'y', thread: 'tpriv' }), /is private: the agent asked could not read/);
  tool({ ...local, CLAUDE_CODE_SESSION_ID: 'asker-session-1' }, 'trace_ask', { title: 'second' });
  assert.match(tool({ ...local, CLAUDE_CODE_SESSION_ID: 'asker-session-1' }, 'trace_ask', { title: 'third' }), /asked 2 questions, the limit/);
  // The answer: ticking the question resumes the asker with it (here the stand-in server fails, so only the attempt is seen).
  assert.match(tool(cloud, 'trace_task_done', { task: q.id, result: 'Use the MAD rule per group.' }), /is being resumed with this answer/);
  for (let i = 0; i < 100 && !fs.existsSync(path.join(home, 'up')); i++) spawnSync('/bin/sleep', ['0.1']);
  assert.ok(fs.existsSync(path.join(home, 'up')), 'the resumed run went for the model server');
  // A to-do that is not a question resumes nobody.
  assert.doesNotMatch(tool(cloud, 'trace_task_done', { task: 'ctodo', result: 'r' }), /resumed/);
});
