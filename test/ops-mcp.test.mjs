import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseTranscript, encodeProjectDir, findTranscript } from '../src/transcript.mjs';
import { captureSession, mergeThreads, unmergeThread, mergeDataset, listThreads } from '../src/ops.mjs';
import { emptyData, addCommit, createThread, settleMerged } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX_A = path.join(here, 'fixtures', 'session-a.jsonl');
const FIX_B = path.join(here, 'fixtures', 'session-b.jsonl');
const env = { ...process.env, TRACE_CANVAS_LANG: 'en' };
const titles = (d, tid) => Object.values(d.commits).filter(c => c.thread === tid).sort((a, b) => a.ts - b.ts).map(c => c.title);

test('a transcript becomes turns with files and git moments, skipping subagents and commands', () => {
  const s = parseTranscript(FIX_A);
  assert.equal(s.sessionId, 'sess-a');
  assert.equal(s.title, 'Methods chapter draft');
  assert.equal(s.turns.length, 2);
  assert.deepEqual(s.turns[0].files, ['/work/thesis/chapter3.md']);
  assert.deepEqual(s.turns[0].git[0].commits, [{ sha: 'abc1234', subject: 'Draft methods' }]);
  assert.match(s.turns[0].text, /drafted the methods section/);
  assert.equal(s.turns[1].prompt, 'What does reviewer 2 mean by "operationalize"?');
});

test('capturing a session gives it a line with its key moments, highlights and summary, once', () => {
  const d = emptyData();
  const r = captureSession(d, parseTranscript(FIX_A), {
    summary: 'Drafted the methods section and planned a construct table.',
    highlights: [{ kind: 'decision', title: 'Map each construct to survey items in a table' }, { kind: 'task', title: 'Build the sampling table' }],
  }, env);
  assert.equal(r.thread.name, 'Methods chapter draft');
  assert.deepEqual(titles(d, r.thread.id).slice(0, 4), [
    'Draft the methods section for chapter 3',
    'Commit abc1234: Draft methods',
    'I drafted the methods section in chapter3.md.',
    'They want each construct tied to a measurable variable.',
  ]);
  assert.equal(r.added, 7);
  const again = captureSession(d, parseTranscript(FIX_A), { name: 'Methods chapter', summary: 'Drafted the methods section and planned a construct table.', highlights: [{ kind: 'task', title: 'Build the sampling table' }] }, env);
  assert.equal(again.added, 0);
  assert.equal(Object.keys(d.commits).length, 7);
  assert.equal(d.threads[r.thread.id].name, 'Methods chapter');
});

test('a session the hooks already logged is completed on its own thread, or split out with separate', () => {
  const d = emptyData();
  const repo = createThread(d, { name: 'thesis', key: 'thesis' });
  addCommit(d, { thread: repo.id, kind: 'note', title: 'Earlier work on main', ts: 1 });
  addCommit(d, { thread: repo.id, kind: 'task', title: 'Draft the methods section for chapter 3', ts: Date.parse('2026-10-20T09:00:00Z'), extra: { session: 'sess-a' } });
  const r = captureSession(d, parseTranscript(FIX_A), {}, env);
  assert.equal(r.thread.id, repo.id);
  assert.equal(titles(d, repo.id).filter(t => t.startsWith('Draft the methods')).length, 1);

  const s = captureSession(d, parseTranscript(FIX_A), { separate: true }, env);
  assert.notEqual(s.thread.id, repo.id);
  assert.equal(s.thread.parent, repo.id);
  assert.deepEqual(titles(d, repo.id), ['Earlier work on main']);
  assert.ok(titles(d, s.thread.id).includes('Commit abc1234: Draft methods'));
});

test('merge keeps every line; combine folds sessions into one line and re-points links', () => {
  const d = emptyData();
  const a = captureSession(d, parseTranscript(FIX_A), {}, env).thread;
  const b = captureSession(d, parseTranscript(FIX_B), {}, env).thread;
  const other = createThread(d, { name: 'Literature' });
  d.edges.e1 = { id: 'e1', from: a.id, to: other.id, label: 'references' };
  d.edges.e2 = { id: 'e2', from: b.id, to: other.id, label: 'references' };

  const m = mergeThreads(structuredClone(d), { sources: [a.name, b.id], newName: 'Methods chapter', mode: 'merge' }, env);
  assert.equal(m.target.name, 'Methods chapter');
  assert.deepEqual(m.sources, [a.name, b.name]);

  const c = mergeThreads(d, { sources: [a.id, b.name], target: 'Methods chapter', mode: 'combine' }, env);
  assert.equal(d.threads[a.id], undefined);
  assert.equal(d.threads[b.id], undefined);
  const combined = titles(d, c.target.id);
  assert.equal(combined[0], 'Draft the methods section for chapter 3');
  assert.equal(combined.at(-1), 'The sampling table is in tables/sampling.md with 412 respondents.');
  assert.deepEqual(Object.values(d.edges).map(e => [e.from, e.to]), [[c.target.id, other.id]]);
  assert.match(c.target.note, /Combined from Methods chapter draft, Build the sampling table/);

  assert.throws(() => mergeThreads(d, { sources: ['Nope'], target: 'Literature' }, env), /No thread named "Nope"/);
});

test('merging a data set from another computer joins lines by key and skips what is already there', () => {
  const mine = emptyData();
  const t = createThread(mine, { name: 'thesis', key: 'thesis' });
  const shared = addCommit(mine, { thread: t.id, title: 'Shared record' });
  const theirs = { threads: [{ id: 'tX', name: 'thesis', key: 'thesis' }, { id: 'tY', name: 'Grant draft', parent: 'tX' }], commits: [{ ...shared, thread: 'tX' }, { id: 'cN', thread: 'tX', title: 'From the workstation', ts: 5, kind: 'agent' }, { id: 'cG', thread: 'tY', title: 'Budget', ts: 6, kind: 'note' }], edges: [{ id: 'eY', from: 'tY', to: 'tX', label: 'depends on' }] };
  const r = mergeDataset(mine, theirs);
  assert.deepEqual(r, { threads: 1, commits: 2, edges: 1, unified: 1 });
  assert.equal(mine.commits.cN.thread, t.id);
  assert.equal(mine.threads.tY.parent, t.id);
  assert.deepEqual([mine.edges.eY.from, mine.edges.eY.to], ['tY', t.id]);
  assert.equal(listThreads(mine).find(x => x.id === t.id).records, 2);
});

test('an archived line lists its key records: starred first, then the wrap-up and records that link a file', () => {
  const rec = (id, ts, x = {}) => ({ id, thread: 'tA', kind: 'agent', title: id, body: '', ts, parents: [], links: [], ...x });
  const d = { threads: { tA: { id: 'tA', name: 'Talk', status: 'done', archived: 5000 }, tB: { id: 'tB', name: 'Open', status: 'active' } }, edges: {}, commits: {
    turn: rec('turn', 1, { links: ['claude --resume abc'] }), turnFiles: rec('turnFiles', 8, { session: 's1', links: ['/x/changed.md'] }), git: rec('git', 2, { links: ['http://host/commit/1'] }),
    files: rec('files', 3, { links: ['/Users/x/talk/FINAL.md', '~/talk/deck.pptx'] }), star: rec('star', 4, { starred: 9 }),
    wrap: rec('wrap', 6, { kind: 'note', title: '收尾总结：Talk' }), other: { ...rec('other', 7, { links: ['/x/y.md'] }), thread: 'tB' } } };
  const rows = listThreads(d), a = rows.find(x => x.id === 'tA');
  assert.deepEqual(a.key.map(k => k.id), ['star', 'wrap', 'files']);
  assert.deepEqual(a.key[2].links, ['/Users/x/talk/FINAL.md', '~/talk/deck.pptx']);
  assert.equal(a.archived, new Date(5000).toISOString());
  assert.equal('key' in rows.find(x => x.id === 'tB'), false);
});

function rpc(child) {
  let buf = ''; const waiting = new Map();
  child.stdout.on('data', c => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); }
  });
  let id = 0;
  return (method, params) => new Promise(res => { id++; waiting.set(id, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
}

test('the MCP server speaks JSON-RPC over stdio and captures the current session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mcp-'));
  const project = path.join(root, 'thesis');
  const projects = path.join(root, 'projects');
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(projects, encodeProjectDir(project)), { recursive: true });
  fs.copyFileSync(FIX_A, path.join(projects, encodeProjectDir(project), 'sess-a.jsonl'));
  assert.equal(findTranscript({ projectDir: project }, { CLAUDE_PROJECTS_DIR: projects }), path.join(projects, encodeProjectDir(project), 'sess-a.jsonl'));

  const childEnv = { ...process.env, CLAUDE_CODE_SESSION_ID: 'sess-a', TRACE_CANVAS_HOME: path.join(root, 'home'), CLAUDE_PROJECTS_DIR: projects, CLAUDE_PROJECT_DIR: project, TRACE_CANVAS_PORT: '4999', TRACE_CANVAS_LANG: 'en' };
  const child = spawn(process.execPath, [path.join(here, '..', 'bin', 'trace-canvas.mjs'), 'mcp'], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const call = rpc(child);
  try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'trace-canvas');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await call('tools/list', {});
    assert.deepEqual(list.result.tools.map(t => t.name), ['trace_capture_session', 'trace_list_sessions', 'trace_list_threads', 'trace_read_thread', 'trace_merge', 'trace_log', 'trace_quest', 'trace_import_data', 'trace_fork', 'trace_detach', 'trace_tasks', 'trace_task_done', 'trace_live', 'trace_bind', 'trace_open', 'trace_precedents', 'trace_where']);

    const cap = await call('tools/call', { name: 'trace_capture_session', arguments: { summary: 'Drafted methods.', highlights: [{ kind: 'task', title: 'Build the sampling table' }] } });
    assert.equal(cap.result.isError, undefined);
    assert.equal(cap.result.structuredContent.thread.name, 'Methods chapter draft');
    assert.equal(cap.result.structuredContent.added, 6);
    assert.match(cap.result.content[0].text, /^Added 6 records to "Methods chapter draft"/);

    // A Quest: opened on a line, its steps filed into it (off the line's chain), closed with its conclusion.
    const opened = await call('tools/call', { name: 'trace_quest', arguments: { question: 'Which sampling frame fits the methods chapter?', thread: 'Methods chapter draft' } });
    const qid = opened.result.structuredContent.id;
    const step = await call('tools/call', { name: 'trace_log', arguments: { title: 'Compared three frames', kind: 'decision', quest: qid, thread: 'Somewhere else' } });
    await call('tools/call', { name: 'trace_log', arguments: { title: 'Next note on the line', thread: 'Methods chapter draft', kind: 'note' } });
    const nope = await call('tools/call', { name: 'trace_log', arguments: { title: 'x', quest: 'cnope' } });
    assert.equal(nope.result.isError, true);
    const closed = await call('tools/call', { name: 'trace_quest', arguments: { quest: qid, conclusion: 'The stratified frame.' } });
    assert.match(closed.result.content[0].text, /^Closed the Quest/);
    const dq = JSON.parse(fs.readFileSync(path.join(root, 'home', 'data.json'), 'utf8'));
    const s1 = dq.commits[step.result.structuredContent.id], q = dq.commits[qid], next = Object.values(dq.commits).find(c => c.title === 'Next note on the line');
    assert.equal(s1.quest, qid);
    assert.equal(s1.thread, q.thread); // a step lands on its Quest's line, whatever thread it names
    assert.deepEqual(s1.parents, []);
    assert.deepEqual(next.parents, [qid]); // the line's next record hangs from the Quest, not from its step
    assert.equal(q.research.conclusion, 'The stratified frame.');

    const sessions = await call('tools/call', { name: 'trace_list_sessions', arguments: {} });
    assert.equal(sessions.result.structuredContent.sessions[0].onCanvas, 'Methods chapter draft');

    await call('tools/call', { name: 'trace_log', arguments: { title: 'Ask the advisor about the sampling frame', thread: 'Advisor meeting', kind: 'task' } });
    const again = await call('tools/call', { name: 'trace_log', arguments: { title: '  ask the advisor about  the sampling frame', thread: 'Advisor meeting', kind: 'task' } });
    assert.match(again.result.content[0].text, /^Already an open to-do on "Advisor meeting"/);
    // on: dispatched at once, not only stored; a machine that cannot be reached says so, and the to-do stays.
    const away = await call('tools/call', { name: 'trace_log', arguments: { title: 'Read the slides on the laptop', thread: 'Advisor meeting', kind: 'task', on: 'tc-test.invalid' } });
    // The line has no folder on that machine: not started in a home folder there; it says how to give one.
    const [row] = away.result.structuredContent.dispatched;
    assert.deepEqual([row.action, row.on], ['nofolder', 'tc-test.invalid']);
    assert.match(away.result.content[0].text, /^Logged to "Advisor meeting"\. Not started on tc-test\.invalid: No folder for "Advisor meeting" on tc-test\.invalid: give its project folder once with --cwd/);
    // With one there, it is started there, and a machine that cannot be reached says so; the to-do stays.
    await call('tools/call', { name: 'trace_log', arguments: { title: 'Print the handout on the laptop', thread: 'Advisor meeting', kind: 'note' } });
    execFileSync(process.execPath, [path.join(here, '..', 'bin', 'trace-canvas.mjs'), 'folder', 'Advisor meeting', '/srv/advisor', '--on', 'tc-test.invalid'], { env: childEnv });
    const away2 = await call('tools/call', { name: 'trace_log', arguments: { title: 'Read the slides on the laptop, again', thread: 'Advisor meeting', kind: 'task', on: 'tc-test.invalid' } });
    const [row2] = away2.result.structuredContent.dispatched;
    assert.equal(row2.action, 'start');
    assert.ok(row2.failed, 'an unreachable machine is reported');
    assert.match(away2.result.content[0].text, /^Logged to "Advisor meeting"\. Not started on tc-test\.invalid: /);
    // Without a thread, the session's own line; all: true for every line.
    const mine = await call('tools/call', { name: 'trace_tasks', arguments: {} });
    assert.deepEqual(mine.result.structuredContent.threads.map(r => r.name), ['Methods chapter draft']);
    assert.deepEqual(mine.result.structuredContent.threads[0].tasks.map(t => Object.keys(t)), [['id', 'title']]); // an open to-do: no empty fields
    const every = await call('tools/call', { name: 'trace_tasks', arguments: { all: true } });
    assert.deepEqual(every.result.structuredContent.threads.map(r => r.name), ['Methods chapter draft', 'Advisor meeting']);
    // A to-do keeps the session that logged it (and stays a to-do), so its conversation can be found again.
    const { from } = (await call('tools/call', { name: 'trace_read_thread', arguments: { thread: 'Advisor meeting' } })).result.structuredContent.records.at(-1);
    assert.equal(from.session, 'sess-a');
    assert.match(from.resume, /claude --resume sess-a$/);
    const merged = await call('tools/call', { name: 'trace_merge', arguments: { sources: ['Advisor meeting'], target: 'Methods chapter draft', mode: 'merge' } });
    assert.match(merged.result.content[0].text, /^Merged "Advisor meeting" into "Methods chapter draft"/);
    const bad = await call('tools/call', { name: 'trace_merge', arguments: { sources: ['Nope'] } });
    assert.equal(bad.result.isError, true);

    const read = await call('tools/call', { name: 'trace_read_thread', arguments: { thread: 'Methods chapter draft' } });
    assert.equal(read.result.structuredContent.records.at(-1).kind, 'merge');
    const unknown = await call('nope/method', {});
    assert.equal(unknown.error.code, -32601);
  } finally {
    child.stdin.end();
  }
});

test('trace_fork start: the new line gets its own agent through the canvas launcher, not a terminal the agent picks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fork-'));
  const bin = path.join(root, 'bin'), said = path.join(root, 'osascript.txt'), project = path.join(root, 'paper');
  fs.mkdirSync(bin); fs.mkdirSync(project);
  fs.writeFileSync(path.join(bin, 'osascript'), `#!/bin/sh\nprintf '%s' "$2" > '${said}'\n`, { mode: 0o755 }); // records the script, opens nothing
  const child = spawn(process.execPath, [path.join(here, '..', 'bin', 'trace-canvas.mjs'), 'mcp'], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TRACE_CANVAS_TERMINAL: 'iterm', TRACE_CANVAS_PLATFORM: 'darwin', TRACE_CANVAS_HOME: path.join(root, 'home'), CLAUDE_PROJECT_DIR: project, CLAUDE_PROJECTS_DIR: path.join(root, 'projects'), TRACE_CANVAS_LANG: 'en' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const call = rpc(child);
  try {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    await call('tools/call', { name: 'trace_log', arguments: { title: 'Device results', thread: 'Sensor paper', kind: 'note' } });
    const r = await call('tools/call', { name: 'trace_fork', arguments: { from: 'Sensor paper', name: 'Learn: Si contacts', start: 'claude', prompt: 'Write the reading list.' } });
    const { thread, started } = r.result.structuredContent;
    assert.equal(started.failed, undefined);
    assert.match(r.result.content[0].text, /Claude Code started on it in a new terminal tab\./);
    assert.equal(started.command, `cd '${path.resolve(project)}' && TRACE_CANVAS_THREAD=${thread.id} claude 'You are taking over the Trace Canvas line "${thread.name}" (thread ${thread.id}). First call the MCP tool trace_bind with thread "${thread.id}". Write the reading list.'`); // the caller's prompt, opened as a hand-over (the hooks bind by it)
    assert.match(fs.readFileSync(said, 'utf8'), /tell application "iTerm"[\s\S]*create tab[\s\S]*TRACE_CANVAS_THREAD=/);
  } finally {
    child.stdin.end();
  }
});

test('a link logged as a path relative to the session folder is kept as the full path; URLs, commands and missing files stay as written', async () => {
  const { fullLinks } = await import('../src/mcp.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-links-'));
  fs.mkdirSync(path.join(dir, 'notes')); fs.writeFileSync(path.join(dir, 'notes', 'reading_list.md'), '# x');
  assert.deepEqual(fullLinks(['notes/reading_list.md', 'https://x.com/a', 'claude --resume abc', 'gone.md', '/abs/x.md'], dir),
    [path.join(dir, 'notes', 'reading_list.md'), 'https://x.com/a', 'claude --resume abc', 'gone.md', '/abs/x.md']);
});

// warden 2026-11-23 (groups-merge): the four merges that went wrong on the page, as rules of mergeThreads.
test('a merge is refused when it would make a circle, or goes into the inbox or a merged line', () => {
  const d = emptyData();
  const [a, b, n, m] = ['A', 'B', 'N', 'M'].map(name => createThread(d, { name }));
  mergeThreads(d, { sources: [a.id, b.id], target: n.id }, env);
  const before = structuredClone(d);
  assert.throws(() => mergeThreads(d, { sources: [n.id], target: a.id }, env), /circle/);
  assert.throws(() => mergeThreads(d, { sources: [m.id], target: a.id }, env), /merge into that line instead/);
  assert.throws(() => mergeThreads(d, { sources: [m.id], target: 'inbox' }, env), /inbox/i);
  assert.deepEqual(d, before, 'a refused merge changes nothing');
});

test('a line already merged into the target is not merged a second time', () => {
  const d = emptyData();
  const [a, b, n] = ['A', 'B', 'N'].map(name => createThread(d, { name }));
  mergeThreads(d, { sources: [a.id], target: n.id }, env);
  const before = structuredClone(d), records = () => Object.values(d.commits).filter(c => c.mergeOf === a.id).length;
  assert.throws(() => mergeThreads(d, { sources: [a.id], target: n.id }, env), /already merged into "N"/);
  assert.deepEqual(d, before);
  const r = mergeThreads(d, { sources: [a.id, b.id], target: n.id }, env);
  assert.deepEqual([r.sources, r.already], [['B'], ['A']]);
  assert.equal(records(), 1);
});

test('lines of one group merged into a new line: the new line is in that group, and so are they', () => {
  const d = emptyData();
  const [a, b, c] = ['A', 'B', 'C'].map(name => createThread(d, { name, extra: { group: 'G1' } }));
  c.group = 'G2';
  const n = mergeThreads(d, { sources: [a.id, b.id], newName: 'N' }, env).target;
  settleMerged(d);
  assert.deepEqual([n.group, a.group, b.group], ['G1', 'G1', 'G1']);
  const mixed = mergeThreads(d, { sources: [n.id, c.id], newName: 'Mixed' }, env).target;
  assert.equal(mixed.group, undefined, 'lines of two groups: the new line is in none');
});

test('undoing a merge puts everything back: status, group, the link, the merge record, to-dos and sessions', () => {
  const d = emptyData();
  const src = createThread(d, { name: 'D', extra: { group: 'G2' } }), into = createThread(d, { name: 'E' });
  src.status = 'parked';
  addCommit(d, { thread: into.id, kind: 'note', title: 'on E' });
  const todo = addCommit(d, { thread: src.id, kind: 'task', title: 'open on D' });
  d.sessions = { s1: { id: 's1', thread: src.id } };
  settleMerged(d);
  const before = structuredClone(d);

  mergeThreads(d, { sources: [src.id], target: into.id }, env);
  settleMerged(d);
  const later = addCommit(d, { thread: into.id, kind: 'note', title: 'after the merge' });
  assert.deepEqual([src.status, src.mergedInto, src.group, todo.thread, d.sessions.s1.thread], ['merged', into.id, undefined, into.id, into.id]);

  unmergeThread(d, src.id);
  settleMerged(d);
  assert.ok(!Object.values(d.commits).some(c => c.kind === 'merge'), 'no merge record is left on the target');
  assert.ok(d.commits[later.parents[0]] && d.commits[later.parents[0]].title === 'on E', 'what was logged after it hangs on the record before it');
  delete d.commits[later.id]; delete d.sessions.s1.mergedNote;
  assert.deepEqual(d, before);

  // A line the merge itself made goes with the undo of its last source.
  const n = mergeThreads(d, { sources: [src.id, into.id], newName: 'N' }, env).target;
  settleMerged(d);
  assert.equal(todo.thread, n.id, 'the open to-do went along');
  unmergeThread(d, src.id);
  assert.ok(d.threads[n.id], 'one line is still merged into it');
  unmergeThread(d, into.id);
  settleMerged(d);
  assert.equal(d.threads[n.id], undefined);
  assert.equal(todo.thread, src.id, 'and is back on its line');
  assert.throws(() => unmergeThread(d, into.id), /not a merged line/);

  // But not when the person wrote a goal (or a note) on it: the line stays, with their words.
  for (const field of ['goal', 'note']) {
    const g = mergeThreads(d, { sources: [src.id, into.id], newName: 'G ' + field }, env).target;
    g[field] = 'Ship the map';
    unmergeThread(d, src.id); unmergeThread(d, into.id); settleMerged(d);
    assert.equal(d.threads[g.id] && d.threads[g.id][field], 'Ship the map', field + ' kept');
    delete d.threads[g.id];
  }
});

// 2026-11-24: the canvas offered `claude --resume <id>` for a session whose conversation file was gone from the Mac
// ("No conversation found"). The project's folder was there; the session's file was not.
test('a session whose conversation file is gone gets a new session in its folder, and dispatch passes it over', async () => {
  const { threadSessions, conversationGone, lineAgent, agentContext } = await import('../src/ops.mjs');
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gone-'))), cwd = path.join(top, 'proj');
  const env2 = { ...process.env, TRACE_CANVAS_HOME: path.join(top, 'tc'), TRACE_CANVAS_MACHINE: 'here', CLAUDE_PROJECTS_DIR: path.join(top, 'projects') };
  const proj = path.join(env2.CLAUDE_PROJECTS_DIR, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(cwd); fs.writeFileSync(path.join(proj, 'kept.jsonl'), '{}\n');
  const d = { threads: {}, commits: {}, edges: {}, sessions: {} }, t = createThread(d, { name: 'Paper' });
  for (const [id, ts] of [['kept', 1000], ['lost', 2000]]) {
    d.sessions[id] = { id, thread: t.id, agent: 'Claude Code', cwd, machine: 'here', resume: `claude --resume ${id}`, last: ts };
    addCommit(d, { thread: t.id, kind: 'agent', title: id + ' worked', ts, extra: { session: id, machine: 'here' } });
  }
  const by = Object.fromEntries(threadSessions(d, t.id, env2).map(s => [s.id, s]));
  assert.deepEqual([!!by.kept.gone, by.kept.command], [false, `cd '${cwd}' && claude --resume kept`]);
  assert.deepEqual([by.lost.gone, by.lost.command], [true, `cd '${cwd}' && TRACE_CANVAS_THREAD=${t.id} claude`]);
  assert.equal(lineAgent(d, t.id, {}, agentContext(d, env2, () => [])), 'kept', 'the latest session is gone: the one before it');
  // Not judged: another machine's session, and a project folder that is not there at all.
  assert.equal(conversationGone({ ...d.sessions.lost, machine: 'mac' }, env2), false);
  assert.equal(conversationGone({ ...d.sessions.lost, cwd: path.join(top, 'elsewhere') }, env2), false);
});

test('a failed resume from another folder does not move the session there', async () => {
  const { sessionDir } = await import('../src/hook.mjs');
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-dir-'))), enc = p => p.replace(/[^a-zA-Z0-9]/g, '-');
  const proj = path.join(top, 'proj'), file = path.join(top, 'projects', enc(top), 's1.jsonl');
  assert.equal(sessionDir(top, proj, file), proj, 'the file it names is not there: it stays');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}\n');
  assert.equal(sessionDir(top, proj, file), top, 'a conversation that is there is followed');
});

test('a query finds where something came up by its words, on an archived line too, with the closest records to read', () => {
  const d = { threads: {}, commits: {}, sessions: {} };
  const a = createThread(d, { name: 'Phone mirroring' }), b = createThread(d, { name: 'Taxes' });
  a.archived = Date.now();
  addCommit(d, { thread: a.id, kind: 'agent', title: '第四轮没发出去：Vibe Island 的窗口盖住了 iPhone 镜像窗口' });
  addCommit(d, { thread: a.id, kind: 'note', title: 'Lunch' });
  addCommit(d, { thread: b.id, kind: 'note', title: 'Filed the return' });
  const rows = listThreads(d, { query: 'Vibe Island 窗口盖住了镜像' }); // not the record's own wording
  assert.deepEqual(rows.map(r => r.name), ['Phone mirroring']);
  assert.ok(rows[0].archived);
  assert.deepEqual(rows[0].hits.map(h => h.title.slice(0, 4)), ['第四轮没']);
  assert.equal(rows[0].matches, 1);
  assert.deepEqual(listThreads(d, { query: 'taxes' }).map(r => r.name), ['Taxes']); // a line's name still finds it
  assert.equal(listThreads(d, { query: 'zebra' }).length, 0);
});

test('in a query, the rare word that names the thing outweighs the common words it is asked with', () => {
  const d = { threads: {}, commits: {}, sessions: {} };
  const a = createThread(d, { name: 'DURIP 合作' }), b = createThread(d, { name: '杂事' });
  addCommit(d, { thread: a.id, kind: 'note', title: '约周四见面' });
  for (let i = 0; i < 30; i++) addCommit(d, { thread: b.id, kind: 'task', title: `最近的待办 ${i}：整理最近的待办` });
  addCommit(d, { thread: b.id, kind: 'note', title: 'When2meet 的时间收齐了' });
  // "最近的待办" is in thirty records of the other line and "DURIP" only in one line's name: that line comes first
  assert.equal(listThreads(d, { query: 'DURIP 线最近的待办' })[0].name, 'DURIP 合作');
  // one rare word against four common pairs: the record holding the rare one is the line's closest
  assert.match(listThreads(d, { query: '最近的待办里哪条有 When2meet' })[0].hits[0].title, /When2meet/);
});

test('mcp answers every request even when one has a method that is not text, alone or in a batch', async () => {
  const { spawnSync } = await import('node:child_process');
  const input = ['{"jsonrpc":"2.0","id":2,"method":5}', '[{"jsonrpc":"2.0","id":30,"method":"ping"},{"jsonrpc":"2.0","id":31,"method":7}]'].join('\n') + '\n';
  const r = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'trace-canvas.mjs'), 'mcp'], { input, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mcp-bad-')) } });
  const [one, batch] = r.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(one.id, 2); assert.equal(one.error.code, -32601);
  assert.deepEqual(batch.map(m => [m.id, m.error ? m.error.code : 'ok']), [[30, 'ok'], [31, -32601]]);
});

test('an imported record whose time is not a number gets one, so reading its line does not fail', () => {
  const d = emptyData();
  mergeDataset(d, { threads: [], commits: [{ id: 'cY', kind: 'task', title: 5, thread: 'inbox', ts: 'soon' }, { id: 'cZ', kind: 'note', title: 'z', thread: 'inbox', ts: '2026-12-01T00:00:00Z' }], edges: [] });
  assert.equal(typeof d.commits.cY.ts, 'number'); assert.equal(d.commits.cY.title, '5');
  assert.equal(d.commits.cZ.ts, Date.parse('2026-12-01T00:00:00Z'));
  assert.doesNotThrow(() => listThreads(d, { query: 'z' }));
});

test('an imported file with a field of the wrong type (group 7, links "abc") is refused whole, naming it: it left the page empty', async () => {
  const { importText } = await import('../src/store.mjs');
  const d = emptyData();
  assert.throws(() => mergeDataset(d, { threads: [{ id: 'a', name: 'A', group: 7 }], commits: [], edges: [] }), /threads a: group has the wrong type/);
  assert.throws(() => importText(d, JSON.stringify({ threads: [], commits: [{ id: 'c', thread: 'inbox', title: 'C', ts: 1, links: 'abc' }] })), /commits c: links/);
  assert.deepEqual([Object.keys(d.threads), Object.keys(d.commits)], [[], []]);
});

test('mcp refuses text given as an object (it made a line named [object Object]) and takes one text as a list of one', async () => {
  const { spawnSync } = await import('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mcp-types-'));
  const call = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const input = [call(1, 'trace_log', { title: 'x', thread: { a: 1 } }), call(2, 'trace_log', { title: 'x', links: 'http://x' }), call(3, 'trace_read_thread', { thread: 'inbox', limit: '5' })].join('\n') + '\n';
  const r = spawnSync(process.execPath, [path.join(here, '..', 'bin', 'trace-canvas.mjs'), 'mcp'], { input, encoding: 'utf8', timeout: 10000, env: { ...process.env, TRACE_CANVAS_HOME: home } });
  const [a, b, c] = r.stdout.trim().split('\n').map(l => JSON.parse(l).result);
  assert.deepEqual([a.isError, a.content[0].text], [true, 'thread must be text, not an object']);
  assert.equal(b.isError, undefined); // one link as text is that link
  const logged = Object.values(JSON.parse(fs.readFileSync(path.join(home, 'data.json'), 'utf8')).commits);
  assert.deepEqual(logged.map(c => c.links), [['http://x']]);
  assert.equal(c.isError, undefined); // a number given as text is fine
  assert.ok(!fs.existsSync(path.join(home, 'data.json')) || !JSON.stringify(JSON.parse(fs.readFileSync(path.join(home, 'data.json'), 'utf8')).threads).includes('[object Object]'));
});

test('a transcript with odd lines (null, a cut line, a null block, a path that is not text) is read past them and captured', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-odd-')), 's.jsonl');
  const e = o => JSON.stringify(o);
  fs.writeFileSync(file, [e({ type: 'user', sessionId: 's', cwd: '/tmp', timestamp: '2026-12-08T00:00:00Z', message: { role: 'user', content: 'Fix the bug please' } }),
    '{"type":"assistant","message":{"content":[{"type":"text","text":"half', 'null', '42', '[]',
    e({ type: 'assistant', message: { content: [null, { type: 'tool_use', id: 'u1', name: 'Edit', input: { file_path: 5 } }, { type: 'tool_use', id: 'u2', name: 'Bash', input: null }] } }),
    e({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u2', content: { weird: 1 } }] } })].join('\n'));
  const s = parseTranscript(file);
  assert.deepEqual([s.turns.length, s.turns[0].prompt, s.turns[0].files], [1, 'Fix the bug please', []]);
  assert.doesNotThrow(() => captureSession(emptyData(), s, { summary: 'x' }, env));
});

test('a to-do by id keeps the rules it has by title; a prototype name is no record; long names and capture without a session', async () => {
  const { setTaskDone, forkThread, detachThread, bindLiveSession } = await import('../src/ops.mjs');
  const { ensureThread } = await import('../src/store.mjs');
  const d = emptyData(); createThread(d, { id: 'inbox', name: 'Inbox' }); createThread(d, { id: 'ta', name: 'Alpha' }); createThread(d, { id: 'tb', name: 'Beta' });
  const t = addCommit(d, { thread: 'ta', kind: 'task', title: 'todo one' });
  setTaskDone(d, { task: t.id, by: 'Claude Code', evidence: 'npm test ok' });
  assert.throws(() => setTaskDone(d, { task: t.id, by: 'Claude Code' }), /already done/);
  assert.equal(d.commits[t.id].evidence, 'npm test ok');
  const t2 = addCommit(d, { thread: 'ta', kind: 'task', title: 'todo two' });
  // by id the thread is not looked at: the line an agent was bound to may have been merged away or renamed
  assert.equal(setTaskDone(d, { task: t2.id, thread: 'No such line' }).id, t2.id);
  const p = addCommit(d, { thread: 'ta', kind: 'task', title: 'first prompt' }); p.session = 's1';
  assert.throws(() => setTaskDone(d, { task: p.id }), /not a to-do on the list/);
  // a prototype name as a record id
  assert.throws(() => forkThread(d, { from: '__proto__' }), /No /);
  const f = forkThread(d, { from: 'Alpha', name: 'AF' });
  assert.throws(() => detachThread(d, { thread: f.thread.id, take: 'constructor' }), /No record/);
  // a name longer than a line keeps: one line, not one per record
  const long = 'b'.repeat(121);
  assert.equal(ensureThread(d, long), ensureThread(d, long));
  // a session on a merged line is on the line it leads to, and says so
  mergeThreads(d, { sources: ['tb'], target: 'ta' }); settleMerged(d);
  assert.equal(bindLiveSession(d, { sessionId: '11111111-2222-3333-4444-555555555555', thread: 'Beta' }).id, 'ta');
  // two captures without a session id, to two lines, each keep their highlight
  captureSession(d, null, { thread: 'Cap', highlights: [{ title: 'h1' }] });
  const r = captureSession(d, null, { thread: 'Cap2', highlights: [{ title: 'h1' }] });
  assert.equal(r.added, 1);
  assert.equal(captureSession(d, null, { thread: 'Cap2', highlights: [{ title: 'h1' }] }).added, 0, 'the same capture twice adds nothing');
});

test('a blank line name, a link that is no text and an imported record whose thread is an object are not kept as "Thread" or "[object Object]"', async () => {
  const { ensureThread, importText } = await import('../src/store.mjs');
  const d = emptyData(); createThread(d, { id: 'inbox', name: 'Inbox' });
  assert.throws(() => ensureThread(d, '   '), /blank/);
  assert.deepEqual(addCommit(d, { thread: 'inbox', title: 'x', links: [{ a: 1 }, null, 5, 'http://x'] }).links, ['5', 'http://x']);
  assert.throws(() => importText(d, JSON.stringify([{ title: 'ok', thread: { a: 1 } }])), /not a name/);
  assert.equal(Object.values(d.threads).filter(t => /object|^Thread$/.test(t.name)).length, 0);
});

test('a time given as text is read into shape for every collection, on import and on a page write, instead of refused', async () => {
  const { importText, badField } = await import('../src/store.mjs');
  const d = emptyData();
  importText(d, JSON.stringify({ threads: [{ id: 't1', name: 'A', ts: '2026-12-08T10:00:00Z' }], commits: [], edges: [{ id: 'e1', from: 't1', to: 't1', ts: '2026-12-08' }] }));
  assert.deepEqual([badField(d.threads.t1), badField(d.edges.e1), d.threads.t1.ts], [undefined, undefined, Date.parse('2026-12-08T10:00:00Z')]);
  mergeDataset(d, { threads: [{ id: 't2', name: 'B', ts: '2026-12-09' }], commits: [], edges: [] });
  assert.equal(badField(Object.values(d.threads).find(t => t.name === 'B')), undefined);
  assert.throws(() => mergeDataset(d, { threads: [{ id: 't3', name: 'C', title: { a: 1 } }] }), /title has the wrong type/);
});

test('one bad transcript is one session less: a broken link, a folder, odd text and token counts', async t => {
  const { findTranscripts, describeSession, sessionTokens } = await import('../src/transcript.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tr-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { CLAUDE_PROJECTS_DIR: root }, project = '/some/project', dir = path.join(root, encodeProjectDir(project));
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString(), line = o => JSON.stringify({ timestamp: ts, cwd: project, ...o });
  fs.writeFileSync(path.join(dir, 'good.jsonl'), [line({ type: 'user', message: { role: 'user', content: 'do it' } }),
    line({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 42 }], usage: { input_tokens: '100', output_tokens: 10 } } }),
    line({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: -1000, output_tokens: 5 } } })].join('\n'));
  fs.symlinkSync(path.join(dir, 'gone.jsonl'), path.join(dir, 'broken.jsonl'));
  fs.mkdirSync(path.join(dir, 'folder.jsonl'));
  assert.deepEqual(findTranscripts(project, env).map(f => f.sessionId), ['good']);
  const s = describeSession(path.join(dir, 'good.jsonl'));
  assert.equal(s.prompts, 1);
  assert.equal(parseTranscript(path.join(dir, 'good.jsonl')).turns[0].tokens, 15);
  assert.equal(sessionTokens(path.join(dir, 'good.jsonl')).main.fresh, 0); // '100' and -1000 count as 0
  assert.equal(findTranscript({ sessionId: '../../evil' }, env), null);
  assert.equal(findTranscript({ sessionId: 'folder' }, env), null); // by id too, a folder is not a transcript
  assert.equal(findTranscript({ sessionId: 12345 }, env), null); // not a string: looked up, not a TypeError
});

test('the MCP server writes every answer before it exits, and leaves quietly when the client closes its end', async () => {
  const { spawn } = await import('node:child_process');
  const cli = new URL('../bin/trace-canvas.mjs', import.meta.url).pathname;
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mcp-exit-')) };
  // A reader that comes late: 50 tool lists are several pipe buffers.
  const p = spawn(process.execPath, [cli, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pClosed = new Promise(r => p.on('close', r)); // before it can exit
  p.stdout.pause();
  p.stdin.end(Array.from({ length: 50 }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list' })).join('\n') + '\n');
  await new Promise(r => setTimeout(r, 1000));
  let out = ''; p.stdout.setEncoding('utf8'); p.stdout.on('data', c => { out += c; }); p.stdout.resume();
  await pClosed;
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 50);
  assert.equal(JSON.parse(lines[49]).id, 49);
  // The client's end closed: no EPIPE stack, exit 0.
  const q = spawn(process.execPath, [cli, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const qClosed = new Promise(r => q.on('close', r));
  let err = ''; q.stderr.on('data', c => { err += c; });
  q.stdout.destroy();
  q.stdin.end(Array.from({ length: 50 }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list' })).join('\n') + '\n');
  const code = await qClosed;
  assert.deepEqual([code, err], [0, '']);
});

test('session ids, stored commands, folders and machines from synced or imported data never become shell code', async () => {
  const { AGENTS, tmuxName } = await import('../src/agents.mjs');
  const { sessionList, threadSessions } = await import('../src/ops.mjs');
  assert.equal(AGENTS.claude.resume('0b7c-uuid_1.2'), 'claude --resume 0b7c-uuid_1.2');
  assert.equal(AGENTS.codex.wake('a;touch x', 'hi'), "codex resume 'a;touch x' 'hi'");
  assert.equal(tmuxName('ab;cd$(x)'), 'tc-abcdx');
  const d = emptyData(); createThread(d, { id: 'T1', name: 'line' });
  d.sessions = {
    'evil;touch x': { thread: 'T1', last: 3 },
    s2: { thread: 'T1', last: 2, resume: 'claude --resume s2; touch x', cwd: '/x\u0015touch y', machine: 'evil host' },
  };
  addCommit(d, { thread: 'T1', title: 'r', links: ['claude --resume s7;touch${IFS}x'], extra: { session: 's7' } });
  const list = sessionList(d, 'T1');
  assert.deepEqual(list.map(s => s.id).sort(), ['s2', 's7']);
  const s2 = list.find(s => s.id === 's2'), s7 = list.find(s => s.id === 's7');
  assert.deepEqual([s2.resume, s2.cwd, s2.machine, s7.resume], ['claude --resume s2', '', 'evil host', 'claude --resume s7']);
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-inj-')) };
  assert.doesNotThrow(() => threadSessions(d, 'T1', env));
});

test('a key from data that every object has ("constructor") is no agent; a research session id may not start with a dash', async () => {
  const { AGENTS, agentOf } = await import('../src/agents.mjs');
  const { sessionList } = await import('../src/ops.mjs');
  assert.equal(AGENTS.constructor, undefined);
  assert.equal(agentOf('constructor'), AGENTS.claude);
  const d = emptyData(); createThread(d, { id: 'T1', name: 'line' });
  d.sessions = { s: { id: 's', thread: 'T1', agentKey: 'constructor', last: 1 } };
  assert.equal(sessionList(d, 'T1')[0].resume, 'claude --resume s');
  const { resumeCommand } = await import('../src/research.mjs');
  assert.equal(resumeCommand({ session: '--x', workbench: 'claude', dir: '/tmp' }), '');
});
