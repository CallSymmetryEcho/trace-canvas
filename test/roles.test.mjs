import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyData, addCommit, createThread, machineName, mutate, readData } from '../src/store.mjs';
import { dispatch, lineAgent, agentContext } from '../src/ops.mjs';
import { MARKS, parseRole, pickMark, setRole } from '../src/roles.mjs';
import { bindSession, handleHook, sessionStartContext } from '../src/hook.mjs';

const sandbox = () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-roles-'));
  fs.mkdirSync(path.join(tmp, 'home', 'live'), { recursive: true });
  return { tmp, env: { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() } };
};

test('a role is a name and what it does; its mark never clashes on the line, its forks and its parent, and stays with the role', () => {
  assert.deepEqual(parseRole('网页：写产品网页'), { name: '网页', does: '写产品网页' });
  assert.deepEqual(parseRole('blind review: read only'), { name: 'blind review', does: 'read only' });
  assert.equal(parseRole('  '), null);
  assert.equal(parseRole('a"b').name, 'a”b'); // it goes into a prompt between quotes
  assert.equal(new Set(MARKS).size, 30);
  const d = emptyData(), gift = createThread(d, { name: 'Gift' }).id, page = createThread(d, { name: 'Page', parent: gift }).id;
  const marks = ['参考', '生图', '网页', '歌和CD', '剪辑'].map((n, i) => setRole(d, `s${i}`, n, { thread: i < 3 ? page : gift }).mark);
  assert.equal(new Set(marks.map(m => m.split('/')[0])).size, 5); // five roles: five shapes
  assert.equal(new Set(marks.map(m => m.split('/')[1])).size, 5); // and five colours
  // The same role again (a new session for it, or elsewhere): the same mark; renamed: a new one; the person's pick holds.
  assert.equal(setRole(d, 's9', '网页：接着写', { thread: page }).mark, marks[2]);
  assert.equal(setRole(d, 's0', '参考', { thread: page }).mark, marks[0]);
  assert.equal(setRole(d, 's0', '参考', { mark: 'star/slate' }).mark, 'star/slate');
  assert.equal(pickMark(d, createThread(d, { name: 'Other' }).id, '网页'), marks[2]);
  // 主力 is the main agent: no mark (drawn as today); empty takes the role off.
  assert.equal(setRole(d, 's1', '主力').mark, undefined);
  assert.equal(setRole(d, 's1', ''), null);
  assert.equal(d.sessions.s1.role, undefined);
});

test('the main agent: handed the line first, then there by its folder, then merged in; never a session with a role', () => {
  const { tmp, env } = sandbox(), now = Date.now(), d = emptyData();
  const cv = createThread(d, { name: 'CV' }).id;
  const s = (id, extra, ago) => { d.sessions[id] = { id, thread: cv, agent: 'Claude Code', cwd: tmp, last: now - ago, ...extra }; addCommit(d, { thread: cv, kind: 'agent', title: `work of ${id}`, session: id, ts: now - ago }); };
  s('author', { bound: true }, 60e3);
  s('reviewer', { mergedFrom: 'tx', mergedTo: cv }, 1e3); // merged in, worked a minute later: it took the author's to-dos on 12/10
  assert.equal(lineAgent(d, cv, {}, agentContext(d, env)), 'author');
  s('folder', {}, 2e3);
  assert.equal(lineAgent(d, cv, {}, agentContext(d, env)), 'author');
  delete d.sessions.author.bound;
  assert.equal(lineAgent(d, cv, {}, agentContext(d, env)), 'folder'); // by its folder before merged in
  d.sessions.folder.role = { name: '盲审', does: '只审不改', mark: 'square/blue' };
  assert.equal(lineAgent(d, cv, {}, agentContext(d, env)), 'author'); // the reviewer with a role is never the main agent
  assert.equal(lineAgent(d, cv, { role: '盲审' }, agentContext(d, env)), 'folder');
  assert.equal(lineAgent(d, cv, { role: '生图' }, agentContext(d, env)), undefined); // nobody has it: a new session
});

test('dispatch: a to-do for a role goes to that role\'s session, or a new one given the role; the line\'s other to-dos to its main agent', () => {
  const { tmp, env } = sandbox(), now = Date.now(), d = emptyData();
  const page = createThread(d, { name: 'Page' }).id;
  d.sessions.main = { id: 'main', thread: page, agent: 'Claude Code', bound: true, cwd: tmp, last: now - 5e3 };
  d.sessions.web = { id: 'web', thread: page, agent: 'Antigravity', agentKey: 'agy', cwd: tmp, last: now - 1e3, role: { name: '网页', does: '写网页', mark: 'diamond/pink' } };
  for (const id of ['main', 'web']) addCommit(d, { thread: page, kind: 'agent', title: id, session: id, ts: d.sessions[id].last });
  const plain = addCommit(d, { thread: page, kind: 'task', title: 'Set the budget', ts: now }).id;
  const forWeb = addCommit(d, { thread: page, kind: 'task', title: 'Add the photo wall', ts: now, extra: { role: '网页' } }).id;
  const forArt = addCommit(d, { thread: page, kind: 'task', title: 'Warmer cover', ts: now, extra: { role: '生图' } }).id;
  const rows = dispatch(d, { refs: ['Page'], awayLive: () => ({ sessions: [] }) }, env);
  const of = id => rows.find(r => r.todos.some(c => c.id === id));
  assert.equal(of(plain).session.id, 'main');
  assert.equal(of(forWeb).session.id, 'web');
  assert.equal(of(forWeb).agent, 'agy');
  assert.match(of(forWeb).prompt, /\(thread \w+\), for the role "网页", are yours: 1\) Add the photo wall/);
  assert.match(of(forWeb).prompt, /if that is not your role on this line, log a note "Not mine/);
  assert.equal(of(forArt).action, 'start');
  assert.match(of(forArt).command, /trace_bind with thread "\w+" and role "生图"/);
  assert.doesNotMatch(of(plain).prompt, /for the role "/);
  assert.match(of(plain).prompt, /or is for a role \(another agent on the line has it\)/);
  // --role: the to-dos named are for that role from now on (its words go to the new session).
  const later = addCommit(d, { thread: page, kind: 'task', title: 'Burn the CD', ts: now }).id;
  const [row] = dispatch(d, { refs: [later], role: '歌和CD：做歌、查定制 CD', awayLive: () => ({ sessions: [] }) }, env);
  assert.equal(d.commits[later].role, '歌和CD');
  assert.match(row.command, /and role "歌和CD：做歌、查定制 CD"/);
});

test('a session handed a role in its hand-over prompt has it, and is told so when it starts; the others on the line see it', () => {
  const { tmp, env } = sandbox();
  const tid = mutate(d => createThread(d, { name: 'Page' }).id, env);
  const prompt = `New to-dos on the Trace Canvas line "Page" (thread ${tid}), for the role "生图", are yours: 1) Warmer cover [c1]. First call the MCP tool trace_bind with thread "${tid}" and role "生图：生成封面和插图". Titles may be cut short here.`;
  handleHook({ session_id: 'art1', _agent: 'codex', cwd: tmp, transcript_path: path.join(tmp, 'art1.jsonl'), hook_event_name: 'UserPromptSubmit', prompt, prompt_id: 'p1' }, env);
  const r = readData(env).sessions.art1.role;
  assert.equal(r.name, '生图');
  assert.equal(r.does, '生成封面和插图');
  assert.ok(MARKS.includes(r.mark));
  mutate(d => { addCommit(d, { thread: tid, kind: 'task', title: 'Warmer cover', extra: { role: '生图' } }); addCommit(d, { thread: tid, kind: 'task', title: 'Set the budget' }); }, env);
  const said = sessionStartContext({ session_id: 'art1', cwd: tmp }, env);
  assert.match(said, /Your role on this line: 生图：生成封面和插图/);
  assert.match(said, /- Warmer cover/);
  assert.doesNotMatch(said, /Set the budget/);
});

test('the command line: bind --role is not taken into the line\'s name; hand and dispatch --role read theirs too; --mark sets the mark', async () => {
  const { execFileSync } = await import('node:child_process');
  const BIN = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'trace-canvas.mjs');
  const { tmp, env } = sandbox(), run = (...a) => execFileSync(process.execPath, [BIN, ...a], { env, cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const tid = mutate(d => createThread(d, { name: 'Gift' }).id, env);
  const out = run('bind', tid, '--session', 'g1', '--role', '歌和CD：做歌、查定制 CD');
  assert.match(out, /is on "Gift" as 歌和CD：做歌、查定制 CD \(\w+\/\w+\)/);
  const d = readData(env);
  assert.equal(Object.keys(d.threads).length, 1); // no line named "<id> --role …"
  assert.equal(d.sessions.g1.thread, tid);
  assert.match(run('bind', tid, '--session', 'g1', '--mark', 'star/slate'), /\(star\/slate\)/);
  assert.equal(readData(env).sessions.g1.role.name, '歌和CD'); // the mark alone leaves the role as it was
  assert.throws(() => run('bind', tid, '--session', 'g1', '--mark', 'moon/gold'), /--mark is one of/);
  mutate(d => addCommit(d, { thread: tid, kind: 'task', title: 'Burn the CD' }), env);
  assert.match(run('hand', 'Burn the CD', '--to', 'agy', '--role', '网页：写网页'), /and role "网页：写网页"/);
  assert.equal(Object.keys(readData(env).threads).length, 1);
  mutate(d => addCommit(d, { thread: tid, kind: 'task', title: 'Warmer cover' }), env);
  assert.match(run('dispatch', 'Gift', '--role', '生图', '--print'), /for the role "生图"/);
});

test('a role moved to a line where its mark is taken gets another; the marks there are set right by binding again', () => {
  const d = emptyData(), gift = createThread(d, { name: 'Gift' }).id, page = createThread(d, { name: 'Page', parent: gift }).id, stray = createThread(d, { name: 'Stray' }).id;
  // As on 12/11: each given its role while on a line of its own, so all three got the first mark (picked before marks avoided other lines' roles).
  for (const [sid, role] of [['a', '歌和CD'], ['b', '骨架'], ['c', '复查']]) { d.sessions[sid] = { id: sid, thread: createThread(d, { name: sid }).id }; setRole(d, sid, role, { mark: MARKS[0] }); }
  assert.deepEqual(new Set(['a', 'b', 'c'].map(x => d.sessions[x].role.mark)).size, 1);
  for (const [sid, t] of [['a', gift], ['b', page], ['c', page]]) bindSession(d, sid, t);
  assert.equal(new Set(['a', 'b', 'c'].map(x => d.sessions[x].role.mark)).size, 3);
  // One with no clash keeps its mark when bound again.
  const m = d.sessions.c.role.mark;
  bindSession(d, 'c', page);
  assert.equal(d.sessions.c.role.mark, m);
  void stray;
});

test('crossed: a to-do ticked by an agent of another role (or by the main agent, or for it) is listed by tasks --crossed, never stopped', async () => {
  const { setTaskDone, listTasks, crossed } = await import('../src/ops.mjs');
  const d = emptyData(), tid = createThread(d, { name: 'Gift' }).id;
  for (const [sid, role] of [['m', ''], ['r', '盲审：只审不改'], ['w', '写稿：写']]) { d.sessions[sid] = { id: sid, thread: tid }; if (role) setRole(d, sid, role); }
  const todo = (title, role) => { const c = addCommit(d, { thread: tid, kind: 'task', title }); if (role) c.role = role; return c; };
  const own = todo('Review it', '盲审'), wrong = todo('Write it', '写稿'), mains = todo('Ship it'), byMain = todo('Review again', '盲审'), human = todo('Buy paper', '写稿'), old = todo('Old one', '写稿');
  setTaskDone(d, { task: own.id, by: 'Claude Code', session: 'r' });
  setTaskDone(d, { task: wrong.id, by: 'Claude Code', session: 'r' });
  setTaskDone(d, { task: mains.id, by: 'Claude Code', session: 'w' });
  setTaskDone(d, { task: byMain.id, by: 'Claude Code', session: 'm' });
  setTaskDone(d, { task: human.id, session: 'r' }); // the person's tick: no role
  setTaskDone(d, { task: old.id, by: 'Claude Code' }); // session not known (an older tick): not counted
  assert.deepEqual([own, wrong, mains, byMain, human, old].map(crossed), [false, true, true, true, false, false]);
  assert.ok(wrong.done && wrong.toReview, 'recorded, not stopped');
  const rows = listTasks(d, { crossedOnly: true }).filter(r => r.tasks.length);
  assert.deepEqual(rows.flatMap(r => r.tasks.map(t => [t.title, t.crossed.for, t.crossed.by])), [['Write it', '写稿', '盲审'], ['Ship it', '主力', '写稿'], ['Review again', '盲审', '主力']]);
  setTaskDone(d, { task: wrong.id, done: false });
  assert.equal('doneRole' in wrong, false, 'reopened: forgotten');
});

test('trace_log: a record (not a to-do) carries the role its logger has then; a to-do does not, unless given', async () => {
  const { execFileSync } = await import('node:child_process');
  const BIN = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'trace-canvas.mjs');
  const { tmp, env } = sandbox();
  const tid = mutate(d => { const t = createThread(d, { name: 'Audit' }); d.sessions.rev1 = { id: 'rev1', thread: t.id }; setRole(d, 'rev1', '盲审：只审不改'); return t.id; }, env);
  const log = args => execFileSync(process.execPath, [BIN, 'mcp'], { env: { ...env, CLAUDE_CODE_SESSION_ID: 'rev1' }, cwd: tmp, encoding: 'utf8', input: [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trace_log', arguments: { thread: tid, ...args } } }].map(m => JSON.stringify(m)).join('\n') + '\n' });
  log({ title: 'Review of draft 1', kind: 'agent' });
  log({ title: 'Check the numbers again', kind: 'task' });
  const cs = Object.values(readData(env).commits);
  const rec = cs.find(c => c.title === 'Review of draft 1'), todo = cs.find(c => c.title === 'Check the numbers again');
  assert.equal(rec.role, '盲审'); assert.equal(rec.fromSession, 'rev1');
  assert.equal(todo.role, undefined, 'a to-do\'s role says who it is for: not set from who logged it');
});

test('a new role takes a mark no role on any line holds: a coordinator on its own line is not drawn like a reviewer on the line it dispatches to', () => {
  const d = emptyData(), settle = createThread(d, { name: 'Settle' }).id, desk = createThread(d, { name: 'Desk' }).id;
  d.sessions.blind = { id: 'blind', thread: settle }; setRole(d, 'blind', '盲审：只审不改');
  d.sessions.coord = { id: 'coord', thread: desk }; setRole(d, 'coord', '统筹：派活');
  assert.notEqual(d.sessions.coord.role.mark, d.sessions.blind.role.mark);
  // The same role again (resumed in a new session, on another line) keeps its mark.
  d.sessions.blind2 = { id: 'blind2', thread: desk }; setRole(d, 'blind2', '盲审');
  assert.equal(d.sessions.blind2.role.mark, d.sessions.blind.role.mark);
});
