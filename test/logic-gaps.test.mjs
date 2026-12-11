// Logic a careless edit could break without any other test failing (mutation pass, round 52): the hooks, dispatch and
// what is read from a shell command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleHook } from '../src/hook.mjs';
import { gitEvents, GIT_COMMIT, commitMessage, commandDir, redirectTargets, cleanPrompt } from '../src/git-events.mjs';
import { HEADS } from '../src/prompts.mjs';
import { readData, mutate, createThread, addCommit, emptyData } from '../src/store.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');

function sandbox(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gaps-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MAP: '', TRACE_CANVAS_MACHINE: 'here', ...extra };
  for (const k of ['TRACE_CANVAS_DISABLE', 'TRACE_CANVAS_THREAD', 'TRACE_CANVAS_TODO', 'TRACE_CANVAS_PROMPTS', 'TRACE_CANVAS_TURNS', 'TRACE_CANVAS_GROUP']) if (!(k in extra)) delete env[k];
  const repo = path.join(root, 'proj');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.md'), 'x');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  const fire = (ev, more = {}, sid = 's1') => handleHook({ session_id: sid, cwd: repo, transcript_path: path.join(root, `${sid}.jsonl`), hook_event_name: ev, ...more }, env);
  const commits = () => Object.values(readData(env).commits).sort((a, b) => a.ts - b.ts);
  return { root, env, repo, git, fire, commits, data: () => readData(env) };
}
const commitEvent = (id, sha = 'abcdef1') => ({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'git commit -m x' }, tool_response: { stdout: `[main ${sha}] x\n` } });

// ---------- the hooks: which events count once, which sessions are skipped ----------

test('a repeated prompt event (same prompt id) is logged once, also when every prompt is a to-do', () => {
  const s = sandbox({ TRACE_CANVAS_PROMPTS: 'all' });
  s.fire('UserPromptSubmit', { prompt: 'Rewrite the import script', prompt_id: 'p1' });
  s.fire('UserPromptSubmit', { prompt: 'Rewrite the import script', prompt_id: 'p1' });
  assert.equal(s.commits().filter(c => c.kind === 'task').length, 1);
});

test('the events a session remembers having seen are its newest: a commit event repeated after 300 others is logged once', () => {
  const s = sandbox();
  for (let i = 0; i < 300; i++) s.fire('PostToolUse', { tool_name: 'Read', tool_use_id: `r${i}`, tool_input: {} });
  s.fire('PostToolUse', commitEvent('c1'));
  s.fire('PostToolUse', commitEvent('c1'));
  assert.equal(s.commits().filter(c => c.gitCommit === 'abcdef1').length, 1);
});

test('a session id that is an object is no session id: the event is skipped', () => {
  const s = sandbox();
  assert.deepEqual(s.fire('UserPromptSubmit', { prompt: 'Rewrite the import script', prompt_id: 'p1' }, { a: 1 }), { skipped: 'no session id' });
  assert.equal(fs.existsSync(path.join(s.env.TRACE_CANVAS_HOME, 'data.json')), false);
});

test('a session the app started for itself stays off the canvas for all its later events, and its state goes at its end', () => {
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: 'This is an app-generated request: suggest the next message', prompt_id: 'p1' });
  s.fire('PostToolUse', commitEvent('c1'));
  s.fire('Stop', { last_assistant_message: 'Suggested: run the tests.' });
  assert.deepEqual(s.commits(), []);
  assert.deepEqual(s.fire('SessionEnd', {}), { skipped: 'app-generated' });
  assert.equal(fs.existsSync(path.join(s.env.TRACE_CANVAS_HOME, 'sessions', 's1.json')), false);
});

test('a session that started from a hand-over does not log the person\'s next message as its first to-do', () => {
  const s = sandbox();
  const tid = mutate(d => createThread(d, { name: 'App' }).id, s.env);
  s.fire('UserPromptSubmit', { prompt: `${HEADS.hand} "App" (thread ${tid}). First call the MCP tool trace_bind with thread "${tid}".`, prompt_id: 'p1' });
  assert.equal(s.data().sessions.s1.thread, tid);
  s.fire('UserPromptSubmit', { prompt: 'Also make the footer smaller', prompt_id: 'p2' });
  assert.deepEqual(s.commits().filter(c => c.kind === 'task').map(c => c.title), []);
});

test('a session already put on a line by hand is not moved by a hand-over that comes as its first prompt', async () => {
  const { bindSession } = await import('../src/hook.mjs');
  const s = sandbox();
  const [a, b] = mutate(d => [createThread(d, { name: 'Mine' }).id, createThread(d, { name: 'Other' }).id], s.env);
  mutate(d => bindSession(d, 's1', a, s.env), s.env);
  s.fire('UserPromptSubmit', { prompt: `${HEADS.hand} "Other" (thread ${b}). First call the MCP tool trace_bind with thread "${b}".`, prompt_id: 'p1' });
  assert.equal(s.data().sessions.s1.thread, a);
});

test('a reply already handed to a session does not light the Autopilot round it carried again', () => {
  const s = sandbox();
  const tid = mutate(d => { const th = createThread(d, { name: 'Promo' }); th.autopilot = { at: Date.now() }; return th.id; }, s.env);
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: 'Take it up', body: `Autopilot (beta) on the Trace Canvas line "Promo" (thread ${tid}): the goal is …`, extra: { to: 's1', deliveredAt: Date.now() - 6e4 } }); }, s.env);
  s.fire('UserPromptSubmit', { prompt: 'The thumbnails look fine', prompt_id: 'p1' });
  assert.equal(s.data().threads[tid].autopilot.session, undefined);
});

test('the Stop hook\'s own push coming back as a prompt does not free a session Autopilot was turned off in', () => {
  const s = sandbox();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.apStopped = { session: 's1', at: Date.now() }; return th.id; }, s.env);
  s.fire('UserPromptSubmit', { prompt: `${HEADS.nudge} "App" (thread ${tid}), to clear its to-dos: 1 open, next: Fix login [x1].`, prompt_id: 'p1' });
  assert.equal(s.data().threads[tid].apStopped.session, 's1');
  s.fire('UserPromptSubmit', { prompt: 'Go on with the login page', prompt_id: 'p2' });
  assert.equal(s.data().threads[tid].apStopped, undefined); // the person speaking does
});

test('with "long" prompts kept, a prompt of exactly 60 characters is a to-do; with every prompt kept, a two-letter one is not', () => {
  const s = sandbox({ TRACE_CANVAS_PROMPTS: 'long' });
  const sixty = 'Rename the export column so the report reads well for people';
  assert.equal(sixty.length, 60);
  s.fire('UserPromptSubmit', { prompt: sixty, prompt_id: 'p1' });
  s.fire('UserPromptSubmit', { prompt: 'Rename the export column so the report reads well for peopl', prompt_id: 'p2' });
  assert.deepEqual(s.commits().map(c => c.title), [sixty]);
  const t = sandbox({ TRACE_CANVAS_PROMPTS: 'all' });
  t.fire('UserPromptSubmit', { prompt: 'go', prompt_id: 'p1' });
  assert.deepEqual(t.commits(), []);
});

test('a turn\'s record lists only the to-dos it completed, each once over the session', () => {
  const s = sandbox();
  const turn = (n, todos) => {
    fs.writeFileSync(path.join(s.repo, `f${n}.md`), 'x');
    s.fire('PostToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(s.repo, `f${n}.md`) }, tool_use_id: `w${n}` });
    s.fire('PostToolUse', { tool_name: 'TodoWrite', tool_input: { todos }, tool_use_id: `t${n}` });
    s.fire('Stop', { last_assistant_message: `Turn ${n} is done.` });
  };
  turn(1, [{ content: 'Outline', status: 'completed' }, { content: 'Draft', status: 'in_progress' }]);
  turn(2, [{ content: 'Outline', status: 'completed' }, { content: 'Draft', status: 'completed' }]);
  const [one, two] = s.commits().filter(c => c.kind === 'agent');
  assert.match(one.body, /Completed:\n- Outline$/);
  assert.match(two.body, /Completed:\n- Draft$/);
});

test('a quiet commit is read from HEAD only when HEAD is new, carries the command\'s message and the command did not fail', () => {
  const s = sandbox();
  const quiet = (id, command, stdout = '') => s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: id, tool_input: { command }, tool_response: { stdout, stderr: '' } });
  quiet('q1', 'git commit -q -m "Something else"'); // HEAD is "init", made just now, but not by this command
  quiet('q2', 'git commit -q -m init', 'nothing to commit, working tree clean');
  assert.deepEqual(s.commits(), []);
  fs.writeFileSync(path.join(s.repo, 'b.md'), 'y');
  s.git('add', '.');
  execFileSync('git', ['-C', s.repo, 'commit', '-q', '-m', 'old'], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } });
  quiet('q3', 'git commit -q -m old');
  assert.deepEqual(s.commits(), []);
});

test('Claude Code\'s own reply is not put on its to-do: it logs its results itself', () => {
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: 'Summarise the error logs from last night', prompt_id: 'p1' });
  s.fire('Stop', { last_assistant_message: 'The logs show three timeouts against the mirror and one failed login; nothing else stands out in the night\'s run.' });
  const [task] = s.commits();
  assert.ok(!task.done && !task.result);
});

test('another agent\'s reply becomes its to-do\'s result only when that turn logged nothing itself, and a ticked to-do keeps its own result', () => {
  const s = sandbox();
  const codex = (ev, more = {}, sid = 'c1') => s.fire(ev, { _agent: 'codex', ...more }, sid);
  const reply = 'The logs show three timeouts against the mirror and one failed login; nothing else stands out in the night\'s run.';
  codex('UserPromptSubmit', { prompt: 'Summarise the error logs from last night', prompt_id: 'p1' });
  codex('PostToolUse', { tool_name: 'mcp__trace-canvas__trace_task_done', tool_input: {}, tool_use_id: 'u1' });
  codex('Stop', { last_assistant_message: reply });
  assert.ok(!s.commits()[0].done); // it ticked or logged on its own
  // The next turn logged nothing: its long reply is kept as a to-do of its own, ticked for review.
  codex('UserPromptSubmit', { prompt: 'Now compare them with the week before', prompt_id: 'p2' });
  codex('Stop', { last_assistant_message: 'Compared. '.repeat(120) });
  const kept = s.commits().find(c => c.title === 'Now compare them with the week before');
  assert.equal(kept && kept.done, true);
  // A to-do the agent ticked itself keeps the result it gave.
  codex('UserPromptSubmit', { prompt: 'Draft the incident note for the mirror', prompt_id: 'p3' }, 'c2');
  mutate(d => { const t = Object.values(d.commits).find(c => c.title === 'Draft the incident note for the mirror'); Object.assign(t, { done: true, result: 'its own' }); }, s.env);
  codex('Stop', { last_assistant_message: reply }, 'c2');
  assert.equal(s.commits().find(c => c.title === 'Draft the incident note for the mirror').result, 'its own');
});

test('a file an edit tool writes outside the project is not the turn\'s output', () => {
  const s = sandbox();
  const far = path.join(s.root, 'elsewhere.md');
  fs.writeFileSync(far, 'x');
  s.fire('PostToolUse', { tool_name: 'Write', tool_input: { file_path: far }, tool_use_id: 'w1' });
  s.fire('Stop', { last_assistant_message: 'Noted it down elsewhere.' });
  assert.deepEqual(s.commits(), []);
});

test('pulling a branch\'s own remote copy into it (git merge origin/<the branch>) does not mark its own line merged', () => {
  const s = sandbox();
  s.git('checkout', '-q', '-b', 'feat');
  s.fire('UserPromptSubmit', { prompt: 'Catch the branch up with the remote', prompt_id: 'p1' });
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'm1', tool_input: { command: 'git merge origin/feat' }, tool_response: { stdout: 'Updating a1..b2\nFast-forward\n a.md | 1 +\n', stderr: '' } });
  const line = Object.values(s.data().threads).find(t => t.key === 'proj@feat');
  assert.ok(line && line.status !== 'merged');
  assert.ok(!s.commits().some(c => c.kind === 'merge'));
});

// ---------- Autopilot's Stop push ----------

test('self-iteration goes on after one round that kept nothing, and stops once its time is up with rounds left', async () => {
  const { autopilotStop } = await import('../src/hook.mjs');
  const s = sandbox(), now = Date.now(), stop = () => autopilotStop({ session_id: 's1' }, s.env);
  const tid = mutate(d => { const th = createThread(d, { name: 'Promo' }); th.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4, evolve: { metric: 'views after 48 h', rounds: 9, hours: 24, until: now + 36e5 } }; return th.id; }, s.env);
  mutate(d => { addCommit(d, { thread: tid, kind: 'decision', title: 'Evolve round 1: reverted · 120 → 110 views', ts: now - 5e4 }); }, s.env);
  assert.match(stop(), /1 of 9 rounds done/);
  mutate(d => { d.threads[tid].autopilot.evolve.until = now - 1; addCommit(d, { thread: tid, kind: 'decision', title: 'Evolve round 2: kept · 110 → 150 views', ts: now - 4e4 }); }, s.env);
  assert.equal(stop(), '');
});

test('the line that claims the deepest folder holding the session\'s folder wins, and a merged line claims none', async () => {
  const { folderLine } = await import('../src/hook.mjs');
  const s = sandbox();
  fs.mkdirSync(path.join(s.repo, 'web', 'app', 'src'), { recursive: true });
  const d = emptyData();
  const deep = createThread(d, { name: 'App' }); deep.folders = [{ repo: 'proj', path: 'web/app' }];
  const shallow = createThread(d, { name: 'Web' }); shallow.folders = [{ repo: 'proj', path: 'web' }];
  const gone = createThread(d, { name: 'Src' }); gone.folders = [{ repo: 'proj', path: 'web/app/src' }]; gone.status = 'merged';
  const info = { repo: 'proj', root: fs.realpathSync(s.repo) };
  assert.equal(folderLine(d, info, path.join(s.repo, 'web', 'app', 'src')).id, deep.id);
});

// ---------- what a session is told when it starts ----------

test('a session handed a to-do that is done since is told about the line, and a session\'s own first prompts are not counted as open to-dos', async () => {
  const { sessionStartContext } = await import('../src/hook.mjs');
  const s = sandbox();
  const [tid, done] = mutate(d => {
    const t = createThread(d, { name: 'App' }).id;
    addCommit(d, { thread: t, kind: 'task', title: 'Fix the login page please', extra: { session: 'old' } }); // a session's first instruction
    addCommit(d, { thread: t, kind: 'task', title: 'Write docs' });
    return [t, addCommit(d, { thread: t, kind: 'task', title: 'Pick a logo', extra: { done: true } }).id];
  }, s.env);
  const said = sessionStartContext({ session_id: 'n1', cwd: s.repo }, { ...s.env, TRACE_CANVAS_THREAD: tid, TRACE_CANVAS_TODO: done });
  assert.match(said, new RegExp(`works on the line "App" \\(thread ${tid}\\)`));
  assert.doesNotMatch(said, /You were handed one to-do/);
  assert.match(said, /1 open to-do is not assigned to anyone yet/);
});

// ---------- what a session is handed at a turn ----------

test('a session held after Autopilot was turned off goes free when a new round on the line is its own', async () => {
  const { autopilotGate } = await import('../src/hook.mjs');
  const s = sandbox();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.apStopped = { session: 's1', at: Date.now() - 6e4 }; return th.id; }, s.env);
  assert.match(autopilotGate({ session_id: 's1', tool_name: 'Bash' }, s.env), /turned Autopilot off/);
  mutate(d => { d.threads[tid].autopilot = { at: Date.now(), session: 's1', on: Date.now() }; }, s.env);
  assert.equal(autopilotGate({ session_id: 's1', tool_name: 'Bash' }, s.env), '');
});

test('a dispatch note is handed over while one of its to-dos is open, not once all are done, and not when the prompt already carries it', async () => {
  const { handedStop, promptContext } = await import('../src/hook.mjs');
  const s = sandbox();
  const [tid, a] = mutate(d => { const t = createThread(d, { name: 'App' }).id; return [t, addCommit(d, { thread: t, kind: 'task', title: 'Fix login' }).id]; }, s.env);
  const note = `${HEADS.todos} "App" (thread ${tid}) are yours, the line and its people are waiting: 1) Fix login [${a}].`;
  const leave = () => mutate(d => { d.sessions.s1 = { id: 's1', thread: tid, handed: { prompt: note, ids: [tid, a], at: Date.now() } }; }, s.env);
  leave();
  assert.equal(handedStop({ session_id: 's1' }, s.env), note);
  leave();
  assert.doesNotMatch(promptContext({ session_id: 's1', prompt: note.slice(0, 60) }, s.env), /are yours/); // pasted in already
  leave();
  mutate(d => { d.commits[a].done = true; }, s.env);
  assert.equal(handedStop({ session_id: 's1' }, s.env), '');
});

test('a slash command and the Stop hook\'s own push get no line reminder, and leave the replies waiting', async () => {
  const { promptContext } = await import('../src/hook.mjs');
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: 'Rewrite the import script', prompt_id: 'p1' });
  const tid = s.data().sessions.s1.thread;
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: 'The mirror is back', extra: { to: 's1' } }); }, s.env);
  assert.equal(promptContext({ session_id: 's1', prompt: '/compact' }, s.env), '');
  assert.equal(promptContext({ session_id: 's1', prompt: `${HEADS.nudge} "proj" (thread ${tid}), to clear its to-dos: 1 open` }, s.env).includes('you work on the line'), false);
  assert.match(promptContext({ session_id: 's1', prompt: 'Go on' }, s.env), /you work on the line/);
});

test('a session whose line was merged is told so once', async () => {
  const { promptContext } = await import('../src/hook.mjs');
  const s = sandbox();
  const [from, to] = mutate(d => [createThread(d, { name: 'Old' }).id, createThread(d, { name: 'New' }).id], s.env);
  const { mergeThreads } = await import('../src/ops.mjs');
  mutate(d => { d.sessions.s1 = { id: 's1', thread: from, bound: true }; mergeThreads(d, { sources: [from], target: to }, s.env); }, s.env);
  assert.match(promptContext({ session_id: 's1', prompt: 'Go on' }, s.env), /was merged into "New"/);
  assert.doesNotMatch(promptContext({ session_id: 's1', prompt: 'Go on' }, s.env), /was merged into/);
});

test('a reply reaches a session by the start of its id, and a round it carries does not take a round another session holds', async () => {
  const { takeReplies } = await import('../src/hook.mjs');
  const s = sandbox();
  const tid = mutate(d => { const th = createThread(d, { name: 'Promo' }); th.autopilot = { at: Date.now(), session: 'other', on: Date.now() }; return th.id; }, s.env);
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: 'Take it up', body: `Autopilot (beta) on the Trace Canvas line "Promo" (thread ${tid}): the goal is …`, extra: { to: 'abcdef12' } }); }, s.env);
  assert.match(takeReplies('abcdef12-3456-7890', s.env), /Take it up/);
  assert.equal(s.data().threads[tid].autopilot.session, 'other');
});

test('a turn\'s record links at most four of the reports its reply names', async () => {
  const { namedReports } = await import('../src/hook.mjs');
  const msg = [1, 2, 3, 4, 5].map(n => `/Users/bob/reports/r${n}.md`).join(' and ');
  assert.deepEqual(namedReports(msg), [1, 2, 3, 4].map(n => `/Users/bob/reports/r${n}.md`));
});

// ---------- the hook command: what it prints, and when ----------

test('the hook command pushes an Autopilot agent on at its own Stop, not at a subagent\'s, and leaves the tool gate to --gate', () => {
  const s = sandbox();
  const run = payload => execFileSync(process.execPath, [BIN, 'hook'], { input: JSON.stringify({ session_id: 's1', cwd: s.repo, ...payload }), env: s.env, encoding: 'utf8' });
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: Date.now() - 9e4, session: 's1', on: Date.now() - 6e4 }; addCommit(d, { thread: th.id, kind: 'task', title: 'Fix login' }); return th.id; }, s.env);
  assert.equal(run({ hook_event_name: 'Stop', agent_id: 'a1', last_assistant_message: 'Subagent done.' }), '');
  assert.match(JSON.parse(run({ hook_event_name: 'Stop', last_assistant_message: 'Done.' })).reason, /next: Fix login/);
  mutate(d => { delete d.threads[tid].autopilot; d.threads[tid].apStopped = { session: 's1', at: Date.now() }; }, s.env);
  assert.equal(run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }), '');
  assert.match(execFileSync(process.execPath, [BIN, 'hook', '--gate'], { input: JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash' }), env: s.env, encoding: 'utf8' }), /"permissionDecision":"deny"/);
});

test('when the Autopilot push fails at Stop, what a dispatch left for the session is still handed over', () => {
  const s = sandbox();
  const [tid, a] = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: Date.now() - 9e4, session: 's1', on: Date.now() - 6e4 }; return [th.id, addCommit(d, { thread: th.id, kind: 'task', title: 'Fix login' }).id]; }, s.env);
  const note = `${HEADS.todos} "App" (thread ${tid}) are yours: 1) Fix login [${a}].`;
  mutate(d => { d.sessions.s1 = { id: 's1', thread: tid, handed: { prompt: note, ids: [tid, a], at: Date.now() } }; }, s.env);
  fs.writeFileSync(path.join(s.env.TRACE_CANVAS_HOME, 'sessions'), 'not a folder'); // the push cannot note its count
  const out = execFileSync(process.execPath, [BIN, 'hook'], { input: JSON.stringify({ session_id: 's1', cwd: s.repo, hook_event_name: 'Stop', last_assistant_message: 'Done.' }), env: s.env, encoding: 'utf8' });
  assert.equal(JSON.parse(out).reason, note);
});

// ---------- dispatch and Autopilot ----------

const dispatchEnv = () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gaps-d-'));
  fs.mkdirSync(path.join(tmp, 'home', 'live'), { recursive: true });
  return { tmp, env: { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: 'here', TRACE_CANVAS_MAP: '' } };
};

test('a dispatch of every line leaves out an archived line and a merged one', async () => {
  const { dispatch } = await import('../src/ops.mjs');
  const { env } = dispatchEnv();
  const d = emptyData();
  const [old, gone, now] = ['Old', 'Gone', 'Now'].map(name => createThread(d, { name }).id);
  for (const t of [old, gone, now]) addCommit(d, { thread: t, kind: 'task', title: 'Go on' });
  d.threads[old].archived = Date.now();
  Object.assign(d.threads[gone], { status: 'merged', mergedInto: now });
  assert.deepEqual(dispatch(d, {}, env).map(r => r.thread.name), ['Now']);
});

test('Autopilot\'s dispatch keeps the agent a to-do was assigned to', async () => {
  const { startAutopilot } = await import('../src/ops.mjs');
  const { env } = dispatchEnv();
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  addCommit(d, { thread: t, kind: 'task', title: 'Write docs', ts: Date.now() - 6e4 });
  const a = addCommit(d, { thread: t, kind: 'task', title: 'Port the script', extra: { assignee: 'codex' } }).id;
  startAutopilot(d, { thread: t, awayLive: () => ({ sessions: [] }) }, env);
  assert.equal(d.commits[a].assignee, 'codex');
});

test('a running session on another machine is reported busy and gets no note here: its hooks read that machine\'s data', async () => {
  const { dispatch } = await import('../src/ops.mjs');
  const { env } = dispatchEnv();
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  d.sessions.far1 = { id: 'far1', thread: t, agent: 'Claude Code', cwd: '/Users/bob/app', last: Date.now(), machine: 'lab' };
  addCommit(d, { thread: t, kind: 'agent', title: 'did it', extra: { session: 'far1' } });
  addCommit(d, { thread: t, kind: 'task', title: 'Fix login' });
  const [row] = dispatch(d, { refs: ['App'], awayLive: m => ({ sessions: m === 'lab' ? [{ id: 'far1', status: 'working' }] : [] }) }, env);
  assert.equal(row.action, 'busy');
  assert.equal(row.noted, undefined);
  assert.equal(d.sessions.far1.handed, undefined);
});

test('dispatching the same to-do again to a running session leaves one copy of the note on it', async () => {
  const { dispatch } = await import('../src/ops.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now();
  fs.writeFileSync(path.join(tmp, 'home', 'live', 'r1.json'), JSON.stringify({ id: 'r1', agent: 'Claude Code', agentKey: 'claude', status: 'working', startedAt: now - 9e5, lastSeen: now, cwd: tmp, pid: process.pid }));
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  d.sessions.r1 = { id: 'r1', thread: t, agent: 'Claude Code', cwd: tmp, last: now, machine: 'here' };
  addCommit(d, { thread: t, kind: 'agent', title: 'did it', extra: { session: 'r1' } });
  const a = addCommit(d, { thread: t, kind: 'task', title: 'Fix login' }).id;
  const [first] = dispatch(d, { refs: [a] }, env);
  dispatch(d, { refs: [a] }, env);
  assert.equal(first.noted, true);
  assert.equal(d.sessions.r1.handed.prompt, first.prompt);
});

test('a line\'s agent: one running here before one running elsewhere, and a session that logged a result here before one that only handed a to-do over', async () => {
  const { lineAgent, agentContext } = await import('../src/ops.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now();
  fs.writeFileSync(path.join(tmp, 'home', 'live', 'near.json'), JSON.stringify({ id: 'near', agent: 'Claude Code', agentKey: 'claude', status: 'idle', startedAt: now - 9e5, lastSeen: now, cwd: tmp, pid: process.pid }));
  let d = emptyData();
  let L = createThread(d, { name: 'Line' }).id;
  d.sessions.near = { id: 'near', thread: L, agent: 'Claude Code', cwd: tmp, last: now - 9e5, machine: 'here' };
  d.sessions.far = { id: 'far', thread: L, agent: 'Claude Code', cwd: '/Users/bob/line', last: now, machine: 'lab' };
  addCommit(d, { thread: L, kind: 'agent', title: 'did it', ts: now - 9e5, extra: { session: 'near' } });
  addCommit(d, { thread: L, kind: 'agent', title: 'did more', ts: now - 1e3, extra: { session: 'far' } });
  assert.equal(lineAgent(d, L, {}, agentContext(d, env, m => ({ sessions: m === 'lab' ? [{ id: 'far', status: 'idle' }] : [] }))), 'near');
  d = emptyData();
  L = createThread(d, { name: 'Line' }).id;
  const X = createThread(d, { name: 'Other' }).id;
  for (const id of ['visitor', 'giver']) d.sessions[id] = { id, thread: X, agent: 'Claude Code', cwd: tmp, last: now, machine: 'here' };
  addCommit(d, { thread: L, kind: 'agent', title: 'Video 21 is scheduled', ts: now - 5e5, extra: { fromSession: 'visitor' } });
  addCommit(d, { thread: L, kind: 'task', title: 'Do this next', ts: now - 1e3, extra: { fromSession: 'giver' } });
  assert.equal(lineAgent(d, L, {}, agentContext(d, env, () => ({ sessions: [] }))), 'visitor');
});

test('the caller may start a new Autopilot round over its own, and a new round frees the session held by the last', async () => {
  const { startAutopilot } = await import('../src/ops.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now();
  fs.writeFileSync(path.join(tmp, 'home', 'live', 'me.json'), JSON.stringify({ id: 'me', agent: 'Claude Code', agentKey: 'claude', status: 'working', startedAt: now - 9e5, lastSeen: now, cwd: tmp, pid: process.pid }));
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  addCommit(d, { thread: t, kind: 'task', title: 'Fix login' });
  Object.assign(d.threads[t], { autopilot: { at: now - 6e4, session: 'me', on: now - 6e4 }, apStopped: { session: 'old', at: now - 9e4 } });
  assert.throws(() => startAutopilot(d, { thread: t, self: 'other', awayLive: () => ({ sessions: [] }) }, env), /already runs/);
  startAutopilot(d, { thread: t, self: 'me', awayLive: () => ({ sessions: [] }) }, env);
  assert.equal(d.threads[t].apStopped, undefined);
});

test('a line handed over starts where its running session works, and never in a folder another machine\'s session used', async () => {
  const { handTo } = await import('../src/ops.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now();
  const d = emptyData();
  const [t, u] = ['App', 'Lab'].map(name => createThread(d, { name }).id);
  fs.writeFileSync(path.join(tmp, 'home', 'live', 'r1.json'), JSON.stringify({ id: 'r1', agent: 'Claude Code', agentKey: 'claude', status: 'working', startedAt: now - 9e5, lastSeen: now, cwd: tmp, pid: process.pid }));
  d.sessions.r1 = { id: 'r1', thread: t, agent: 'Claude Code', cwd: path.join(tmp, 'moved-away'), last: now, machine: 'here' };
  assert.ok(handTo(d, { ref: t, to: 'claude' }, env).command.startsWith(`cd '${tmp}' && TRACE_CANVAS_THREAD=${t} `));
  d.sessions.f1 = { id: 'f1', thread: u, agent: 'Claude Code', cwd: tmp, last: now, machine: 'lab' }; // the same path exists here too
  assert.ok(handTo(d, { ref: u, to: 'claude' }, env).command.startsWith(`TRACE_CANVAS_THREAD=${u} `));
});

test('a new session on a line starts in the folder its latest session worked in', async () => {
  const { handTo } = await import('../src/ops.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now(), older = path.join(tmp, 'older'), newer = path.join(tmp, 'newer');
  for (const p of [older, newer]) fs.mkdirSync(p);
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  d.sessions.a = { id: 'a', thread: t, agent: 'Claude Code', cwd: older, last: now - 9e5, machine: 'here' };
  d.sessions.b = { id: 'b', thread: t, agent: 'Claude Code', cwd: newer, last: now - 1e3, machine: 'here' };
  assert.ok(handTo(d, { ref: t, to: 'claude' }, env).command.startsWith(`cd '${newer}' && `));
});

test('the session list titles a session by its first to-do, and a machine guessed from a shared home folder never replaces one noted', async () => {
  const { sessionList } = await import('../src/ops.mjs');
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  addCommit(d, { thread: t, kind: 'agent', title: 'Commit abc1234: tidy', ts: 1000, extra: { session: 's1' } });
  addCommit(d, { thread: t, kind: 'task', title: 'Tidy the importer', ts: 2000, extra: { session: 's1' } });
  d.sessions.s2 = { id: 's2', thread: t, cwd: '/Users/bob/a', machine: 'lab', last: 9000 };
  d.sessions.s3 = { id: 's3', thread: t, cwd: '/Users/bob/b', machine: 'here', last: 8000 };
  const by = Object.fromEntries(sessionList(d, t).map(s => [s.id, s]));
  assert.equal(by.s1.title, 'Tidy the importer');
  assert.equal(by.s3.machine, 'here');
});

test('a running session is never offered as gone, even when its conversation file is not found', async () => {
  const { threadSessions } = await import('../src/ops.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now(), cwd = path.join(tmp, 'proj'), projects = path.join(tmp, 'projects');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true }); // its project's folder, without its file
  const e = { ...env, CLAUDE_PROJECTS_DIR: projects };
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  d.sessions.r1 = { id: 'r1', thread: t, agent: 'Claude Code', agentKey: 'claude', cwd, last: now, machine: 'here' };
  assert.equal(threadSessions(d, t, e)[0].gone, true); // stopped: gone
  fs.writeFileSync(path.join(tmp, 'home', 'live', 'r1.json'), JSON.stringify({ id: 'r1', agent: 'Claude Code', agentKey: 'claude', status: 'working', startedAt: now - 9e5, lastSeen: now, cwd, pid: process.pid }));
  const [s] = threadSessions(d, t, e);
  assert.equal(s.gone, undefined);
  assert.equal(s.status, 'working');
});

test('a session with no folder noted resumes from the folder its running process is in', async () => {
  const { threadSessions } = await import('../src/ops.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now();
  const d = emptyData();
  const t = createThread(d, { name: 'App' }).id;
  d.sessions.r1 = { id: 'r1', thread: t, agent: 'Claude Code', agentKey: 'claude', last: now, machine: 'here' };
  fs.writeFileSync(path.join(tmp, 'home', 'live', 'r1.json'), JSON.stringify({ id: 'r1', agent: 'Claude Code', agentKey: 'claude', status: 'idle', startedAt: now - 9e5, lastSeen: now, cwd: tmp, pid: process.pid }));
  assert.equal(threadSessions(d, t, env)[0].command, `cd '${tmp}' && claude --resume r1`);
});

// ---------- the live view ----------

test('the live view: a process seen before the machine booted is gone, sessions that need the person come first, and old subagents drop off', async () => {
  const { listLive } = await import('../src/live.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now(), live = path.join(tmp, 'home', 'live');
  const put = (name, doc) => fs.writeFileSync(path.join(live, name), JSON.stringify(doc));
  put('old.json', { id: 'old', status: 'idle', startedAt: 1, lastSeen: 1000, pid: process.pid }); // its pid is someone else's now
  put('busy.json', { id: 'busy', status: 'working', startedAt: now - 9e5, lastSeen: now });
  put('asks.json', { id: 'asks', status: 'waiting', startedAt: now - 9e5, lastSeen: now - 6e4 });
  put('busy.agent-a1.json', { id: 'a1', session: 'busy', status: 'running', startedAt: now - 13 * 3600e3, lastSeen: now - 13 * 3600e3 });
  put('busy.agent-a2.json', { id: 'a2', session: 'busy', status: 'running', startedAt: now - 6e4, lastSeen: now - 6e4 });
  const got = listLive(env, now);
  assert.deepEqual(got.map(s => s.id), ['asks', 'busy']);
  assert.deepEqual(got[1].agents.map(a => a.id), ['a2']);
});

test('the live view keeps a session\'s newest 20 subagents, its prompt is not a slash command, and a Codex turn that started again is still working', async () => {
  const { listLive, updateLive } = await import('../src/live.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now(), live = path.join(tmp, 'home', 'live');
  const put = (name, doc) => fs.writeFileSync(path.join(live, name), JSON.stringify(doc));
  put('many.json', { id: 'many', status: 'working', startedAt: now - 9e5, lastSeen: now });
  for (let i = 0; i < 21; i++) put(`many.agent-a${i}.json`, { id: `a${i}`, session: 'many', status: 'running', startedAt: now - 9e5 + i, lastSeen: now });
  const rollout = path.join(tmp, 'rollout.jsonl');
  fs.writeFileSync(rollout, ['task_started', 'task_complete', 'task_started'].map(type => JSON.stringify({ type: 'event_msg', payload: { type } })).join('\n') + '\n');
  put('cx.json', { id: 'cx', agentKey: 'codex', status: 'working', startedAt: now - 9e5, lastSeen: now, transcript: rollout, tty: '/dev/pts/9' });
  const by = Object.fromEntries(listLive(env, now).map(s => [s.id, s]));
  assert.equal(by.many.agents.length, 20);
  assert.equal(by.many.agents[0].id, 'a1');
  assert.equal(by.cx.status, 'working');
  updateLive({ hook_event_name: 'UserPromptSubmit', session_id: 'p1', prompt: 'Tidy the importer' }, { env });
  assert.equal(updateLive({ hook_event_name: 'UserPromptSubmit', session_id: 'p1', prompt: '/compact' }, { env, now: now + 1e3 }).prompt, 'Tidy the importer');
});

test('an MCP server asking the person a question makes the session wait for them', async () => {
  const { updateLive } = await import('../src/live.mjs');
  const { env } = dispatchEnv();
  const doc = updateLive({ hook_event_name: 'Notification', session_id: 'n1', notification_type: 'elicitation_dialog', message: 'Which account?' }, { env });
  assert.equal(doc.status, 'waiting');
  assert.equal(doc.activity, 'Which account?');
});

// ---------- reading a transcript ----------

test('a transcript\'s turns are the person\'s prompts only (not meta lines or a subagent\'s), its folder is the first noted, and only completed to-dos count', async () => {
  const { parseTranscript } = await import('../src/transcript.mjs');
  const { tmp } = dispatchEnv();
  const at = n => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
  const file = path.join(tmp, 'abc.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', cwd: '/Users/bob/proj', timestamp: at(0), uuid: 'u1', message: { role: 'user', content: 'Tidy the importer' } },
    { type: 'user', isMeta: true, cwd: '/Users/bob/proj', timestamp: at(1), message: { role: 'user', content: 'The person opened importer.py in the editor' } },
    { type: 'user', isSidechain: true, cwd: '/Users/bob/proj', timestamp: at(2), message: { role: 'user', content: 'Find every caller of parse_row' } },
    { type: 'assistant', cwd: '/Users/bob/proj/sub', timestamp: at(3), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: 'Outline', status: 'completed' }, { content: 'Draft', status: 'in_progress' }] } }] } },
  ].map(j => JSON.stringify(j)).join('\n') + '\n');
  const s = parseTranscript(file);
  assert.equal(s.cwd, '/Users/bob/proj');
  assert.deepEqual(s.turns.map(t => t.prompt), ['Tidy the importer']);
  assert.deepEqual(s.turns[0].todos, ['Outline']);
});

test('another agent\'s calling session is the one active in the folder now: one gone quiet 20 minutes ago does not make it unclear', async () => {
  const { currentSessionId } = await import('../src/transcript.mjs');
  const { tmp, env } = dispatchEnv();
  const now = Date.now(), live = path.join(tmp, 'home', 'live');
  for (const [id, ago] of [['cx-now', 1e3], ['cx-old', 20 * 60e3]]) fs.writeFileSync(path.join(live, `${id}.json`), JSON.stringify({ id, agentKey: 'codex', status: 'idle', startedAt: now - 36e5, lastSeen: now - ago, cwd: tmp, tty: '/dev/pts/9' }));
  assert.equal(currentSessionId({ projectDir: tmp, env: { ...env, TRACE_CANVAS_AGENT: 'codex', CLAUDE_CODE_SESSION_ID: '' }, now }), 'cx-now');
});

// ---------- what is read from a shell command ----------

test('a dry-run commit, a merge that was already up to date and an origin/ branch are read as they are', () => {
  assert.deepEqual(gitEvents('git commit --dry-run -m x', '[main abc1234] x').commits, []);
  assert.equal(gitEvents('git merge feature', 'Already up to date.').merge, null);
  assert.equal(gitEvents('git merge origin/feature', 'Updating a1..b2\nFast-forward').merge, 'feature');
});

test('the first commit of a repository and a commit on a branch with a slash in its name are both read', () => {
  assert.deepEqual(gitEvents('git commit -m first', '[main (root-commit) abc1234] first').commits, [{ sha: 'abc1234', subject: 'first' }]);
  assert.deepEqual(gitEvents('git commit -m x', '[feature/login-fix abc1234] x').commits, [{ sha: 'abc1234', subject: 'x' }]);
});

test('a fetch in the same command line as a script named push is no push, and a commit the agent reports as not made is not read', () => {
  assert.equal(gitEvents('git fetch origin && ./scripts/push-site.sh', ' * [new branch]      feat       -> origin/feat\n').push, null);
  assert.deepEqual(gitEvents('git commit -q -m x', '', '', { commit: { sha: 'abc1234', kind: 'nothing_to_commit' } }).commits, []);
  assert.deepEqual(gitEvents('git commit -q -m "x"', '', '', { commit: { sha: 'abc1234', kind: 'committed' } }).commits, [{ sha: 'abc1234', subject: 'x' }]);
});

test('a commit\'s subject is its message\'s first written line, from a heredoc first, also one closed by an indented word', () => {
  assert.equal(commitMessage('git commit -F - <<-EOF\n\tFix the parser\n\tEOF'), 'Fix the parser');
  assert.equal(commitMessage('git commit -m "\n\nFix the parser"'), 'Fix the parser');
  assert.equal(commitMessage(`git commit -m "$(cat <<'EOF'\nFix the parser\n\nLonger body\nEOF\n)"`), 'Fix the parser');
});

test('the folder a commit ran in: a cd or -C to a variable is not followed, and a cd after the commit does not count', () => {
  assert.equal(commandDir('cd $PROJ && git commit -m "x"', '/w'), '/w');
  assert.equal(commandDir('git -C $DIR commit -m "x"', '/w'), '/w');
  assert.equal(commandDir('git commit -m "x" && cd /else', '/w'), '/w');
  assert.equal(commandDir('cd sub && git commit -m "x"', '/w'), '/w/sub');
});

test('a redirect inside a heredoc writes nothing, one after a cd to a variable is not placed, and a cd after it does not move it', () => {
  assert.deepEqual(redirectTargets('cat > notes.md <<EOF\nuse a > b\nEOF', ''), ['notes.md']);
  assert.deepEqual(redirectTargets('cd $OUT && echo hi > a.txt', '/w'), []);
  assert.deepEqual(redirectTargets('echo hi > a.txt && cd /else', '/w'), ['/w/a.txt']);
});

test('a message that is one paste and nothing else keeps the pasted text', () => {
  assert.equal(cleanPrompt('<pasted_content id="1">Fix the parser</pasted_content id="1">'), 'Fix the parser');
  assert.equal(cleanPrompt('see <pasted_content id="1">log</pasted_content> please'), 'see [pasted] please');
});

test('a program whose name only ends in "git" is not git', () => {
  assert.equal(GIT_COMMIT.test('mygit commit -m x'), false);
  assert.equal(GIT_COMMIT.test('cd app && git commit -m x'), true);
});

test('a commit made with git called by its full path is read, and so is a one-word message without quotes', () => {
  assert.equal(GIT_COMMIT.test('/usr/bin/git commit -m "x"'), true);
  assert.deepEqual(gitEvents('/usr/bin/git commit -m "x"', '[main abc1234] x').commits.map(c => c.sha), ['abc1234']);
  assert.equal(commitMessage('git commit -q -m fix'), 'fix');
  assert.equal(commitMessage('git commit -m $MSG'), '');
  assert.equal(commitMessage('git commit -m "two words"'), 'two words');
});

test('a dispatch that starts a new session leaves the assignee its first to-do already had', async () => {
  const { startAutopilot, dispatch } = await import('../src/ops.mjs');
  const { env } = dispatchEnv();
  for (const [who, run] of [['codex', (d, t) => startAutopilot(d, { thread: t, awayLive: () => ({ sessions: [] }) }, env)], ['bob', (d, t, a) => dispatch(d, { refs: [a], awayLive: () => ({ sessions: [] }) }, env)]]) {
    const d = emptyData(), t = createThread(d, { name: 'App' }).id;
    const a = addCommit(d, { thread: t, kind: 'task', title: 'Port the script', extra: { assignee: who } }).id;
    const [row] = run(d, t, a);
    assert.equal(row.action, 'start', who);
    assert.equal(d.commits[a].assignee, who);
  }
});

test('a line put on a repository by hand, with no session yet, is handed over to start in that repository', async () => {
  const { handTo } = await import('../src/ops.mjs');
  const { linkRepo } = await import('../src/history.mjs');
  const { env, repo } = sandbox();
  const d = emptyData(), th = createThread(d, { name: 'Parser' });
  linkRepo(d, th, repo);
  const todo = addCommit(d, { thread: th.id, kind: 'task', title: 'Fix the lexer' });
  assert.match(handTo(d, { ref: todo.id, to: 'codex' }, env).command, new RegExp(`^cd '${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' && `));
});

test('a commit\'s message is read from the commit itself, not from another -m or heredoc on the same command line', () => {
  assert.equal(commitMessage('python -m pytest -q && git commit -q -m fix'), 'fix');
  assert.equal(commitMessage('python -m pytest -q && git commit -q -am "Fix it"'), 'Fix it');
  assert.equal(commitMessage('python3 -m venv .venv && git commit -q -F msg.txt'), '');
  assert.equal(commitMessage('git commit -m Fix\\ login'), '');
  assert.equal(commitMessage('git commit -F - && python -m pytest'), '');
  assert.equal(commitMessage("cat > notes.md <<'EOF'\nNotes\nEOF\ngit commit -m \"Add notes\""), 'Add notes');
  // A quiet commit after a python -m in the same command still comes onto the canvas from HEAD.
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: 'Run the tests and commit the fix please', prompt_id: 'p1' });
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'pym', tool_input: { command: 'python -m pytest -q && git commit -q -am "init"' }, tool_response: { stdout: '3 passed', stderr: '' } });
  assert.equal(s.commits().filter(c => c.gitCommit).length, 1);
});

test('a commit message given as -am, -qm, -m"…" or --message is read, and commits made by cherry-pick and revert are read too', () => {
  for (const cmd of ['git commit -am "Fix it"', 'git commit -qm "Fix it"', 'git commit -m"Fix it"', 'git commit --message="Fix it"', 'git commit --message "Fix it"', 'git commit -m "Fix it" --no-verify']) assert.equal(commitMessage(cmd), 'Fix it', cmd);
  assert.equal(commitMessage('git commit --amend --no-edit'), '');
  assert.equal(commitMessage('git revert -m 1 HEAD'), '');
  assert.deepEqual(gitEvents('git commit -am "Fix it"', '', '', { commit: { sha: 'abc1234', kind: 'committed', branch: 'main' } }).commits, [{ sha: 'abc1234', subject: 'Fix it' }]);
  assert.deepEqual(gitEvents('git cherry-pick abc123', '[main 1a2b3c4] Picked\n Date: x').commits, [{ sha: '1a2b3c4', subject: 'Picked' }]);
  assert.deepEqual(gitEvents('git revert --no-edit HEAD', '[main 1a2b3c4] Revert "x"\n 1 file changed').commits, [{ sha: '1a2b3c4', subject: 'Revert "x"' }]);
  assert.equal(GIT_COMMIT.test('git log --grep revert'), false);
});

test('a cherry-pick or revert that stops on a conflict or is aborted puts no commit on the canvas, and a commit after one keeps its message', () => {
  const s = sandbox();
  s.git('commit', '-q', '--allow-empty', '-m', 'made by the person in a terminal');
  s.fire('UserPromptSubmit', { prompt: 'Pick the fix over from the side branch please', prompt_id: 'p1' });
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u1', tool_input: { command: 'git cherry-pick abc1234 2>&1; git log --oneline -2' }, tool_response: { stdout: 'error: could not apply abc1234... x\n' + s.git('log', '--oneline', '-2'), stderr: '' } });
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u2', tool_input: { command: 'git cherry-pick --abort' }, tool_response: { stdout: '', stderr: '' } });
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u3', tool_input: { command: 'git revert --abort && git log --oneline -1' }, tool_response: { stdout: s.git('log', '--oneline', '-1'), stderr: '' } });
  assert.deepEqual(s.commits().filter(c => c.gitCommit), []);
  assert.equal(commitMessage('git cherry-pick -n abc def && git commit -m "Combine fixes"'), 'Combine fixes');
  assert.equal(commitMessage('git revert --no-commit HEAD~2..HEAD && git commit -m "Undo the experiment"'), 'Undo the experiment');
  assert.deepEqual(gitEvents('git cherry-pick -n abc && git commit -q -m "Combine fixes"', '', '', { commit: { sha: 'abc1234', kind: 'committed', branch: 'main' } }).commits, [{ sha: 'abc1234', subject: 'Combine fixes' }]);
});

test('a commit put on the canvas with its short sha is not put there again when HEAD is read for a later command', () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.repo, 'b.md'), 'y'); s.git('add', '.');
  s.fire('UserPromptSubmit', { prompt: 'Commit the change and check it please', prompt_id: 'p1' });
  s.git('commit', '-q', '-m', 'Add b');
  const short = s.git('rev-parse', '--short', 'HEAD').trim();
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u1', tool_input: { command: 'git commit -m "Add b"' }, tool_response: { stdout: `[main ${short}] Add b\n 1 file changed`, stderr: '' } });
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u2', tool_input: { command: 'git commit -q -m "Add b" || true' }, tool_response: { stdout: '', stderr: '' } });
  assert.equal(s.commits().filter(c => c.gitCommit).length, 1);
});

test('cherry-pick and revert commits are read after --skip and with git options before them, and carry the repository they landed in', () => {
  const skipOut = '[main 304b21b] C2\n Date: x\n 1 file changed\n[main a31d90f] D3\n Date: x\n 1 file changed\n';
  assert.equal(gitEvents('git cherry-pick --skip', skipOut).commits.length, 2);
  assert.equal(gitEvents('git --no-pager cherry-pick abc', '[main ced9019] B1\n').commits.length, 1);
  assert.equal(gitEvents('git -c "user.name=A B" revert HEAD', '[t2 367f836] Revert "Q"\n').commits.length, 1);
  assert.equal(gitEvents('git cherry-pick --abort', '[main ced9019] B1\n').commits.length, 0);
  const s = sandbox(), elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pick-cwd-'));
  s.fire('UserPromptSubmit', { prompt: 'Pick the fix over from the side branch please', prompt_id: 'p1', cwd: elsewhere });
  s.fire('PostToolUse', { cwd: elsewhere, tool_name: 'Bash', tool_use_id: 'u1', tool_input: { command: `cd ${s.repo} && git cherry-pick --continue` }, tool_response: { stdout: '[main ced9019] B1\n 1 file changed', stderr: '' } });
  assert.deepEqual(s.commits().filter(c => c.gitCommit).map(c => [c.gitCommit, c.repo]), [['ced9019', fs.realpathSync(s.repo)]]);
});

test('a quiet commit whose message the shell expands, or that runs over lines, is still read from HEAD', () => {
  for (const cmd of ['V=1.2; echo a >> a.md && git commit -q -am "release $V"', 'echo b >> a.md && git commit -qam "say \\"hi\\" now"', 'echo c >> a.md && git commit -qam "line one\nline two"', 'echo d >> a.md && git commit -qam "use `printf foo` now"']) {
    const s = sandbox();
    s.fire('UserPromptSubmit', { prompt: 'Commit the change for the release please', prompt_id: 'p1' });
    const genv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const stdout = execFileSync('/bin/bash', ['-c', cmd], { cwd: s.repo, env: genv, encoding: 'utf8' });
    s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u1', tool_input: { command: cmd }, tool_response: { stdout, stderr: '' } });
    assert.ok(s.commits().some(c => c.gitCommit === s.git('rev-parse', 'HEAD').trim()), cmd);
  }
  assert.equal(commitMessage('git commit -m "release $V"'), '');
  assert.equal(commitMessage("git commit -m 'release $V'"), 'release $V');
});

test('records imported with a blank, 0 or false line go to the default line, not a line named "0" or an error', async () => {
  const { importText, INBOX } = await import('../src/store.mjs');
  const d = emptyData();
  assert.equal(importText(d, JSON.stringify([{ title: 'a', thread: '   ' }, { title: 'b', thread: 0 }, { title: 'c', thread: false }])), 3);
  assert.deepEqual(Object.values(d.commits).map(c => c.thread), [INBOX, INBOX, INBOX]);
});

test('detaching a line merged before anything was logged on it leaves no record pointing at the removed fork record', async () => {
  const { forkThread, mergeThreads, detachThread } = await import('../src/ops.mjs');
  const d = emptyData(), a = createThread(d, { name: 'main line' });
  addCommit(d, { thread: a.id, kind: 'agent', title: 'a1' });
  const side = forkThread(d, { from: a.id, name: 'side' }, { TRACE_CANVAS_LANG: 'en' }).thread;
  mergeThreads(d, { sources: [side.id], target: a.id }, { TRACE_CANVAS_LANG: 'en' });
  detachThread(d, { thread: side.id });
  const ids = new Set(Object.keys(d.commits));
  assert.deepEqual(Object.values(d.commits).flatMap(c => (c.parents || []).filter(p => !ids.has(p))), []);
});

test('detaching with take repoints a merge from the line, made before anything was logged on it, at the record taken in', async () => {
  const { forkThread, mergeThreads, detachThread } = await import('../src/ops.mjs');
  const d = emptyData(), a = createThread(d, { name: 'main line' }), o = createThread(d, { name: 'other' });
  addCommit(d, { thread: a.id, kind: 'agent', title: 'a1' });
  const o1 = addCommit(d, { thread: o.id, kind: 'agent', title: 'o1' });
  const side = forkThread(d, { from: a.id, name: 'side' }, { TRACE_CANVAS_LANG: 'en' }).thread;
  mergeThreads(d, { sources: [side.id], target: a.id }, { TRACE_CANVAS_LANG: 'en' });
  detachThread(d, { thread: side.id, take: o1.id });
  const merge = Object.values(d.commits).find(c => c.kind === 'merge');
  assert.ok(merge.parents.includes(o1.id), JSON.stringify(merge.parents));
});

test('detaching a line leaves no line forked from its removed fork record still naming it, on the server and on the page', async () => {
  const { forkThread, detachThread } = await import('../src/ops.mjs');
  const env = { TRACE_CANVAS_LANG: 'en' }, d = emptyData(), a = createThread(d, { name: 'main line' });
  addCommit(d, { thread: a.id, kind: 'agent', title: 'a1' });
  const b = forkThread(d, { from: a.id, name: 'b' }, env), c = forkThread(d, { from: b.thread.id, name: 'c' }, env).thread;
  assert.equal(c.forkOf, b.record.id);
  detachThread(d, { thread: b.thread.id });
  assert.equal(d.threads[c.id].forkOf, null);
  // The page's own detach: the same records, in its maps.
  const page = fs.readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  const src = page.slice(page.indexOf('function detachThread(tid) {'), page.indexOf('\n}\n', page.indexOf('function detachThread(tid) {')) + 2);
  const e = emptyData(), x = createThread(e, { name: 'main line' });
  addCommit(e, { thread: x.id, kind: 'agent', title: 'a1' });
  const y = forkThread(e, { from: x.id, name: 'y' }, env), z = forkThread(e, { from: y.thread.id, name: 'z' }, env).thread;
  const { mergeThreads } = await import('../src/ops.mjs');
  mergeThreads(e, { sources: [y.thread.id], target: x.id }, env);
  const S = { commits: new Map(Object.entries(e.commits)), threads: new Map(Object.entries(e.threads)) };
  const col = n => (n === 'commits' ? S.commits : S.threads);
  const patchDoc = (n, id, p) => col(n).set(id, { ...col(n).get(id), ...p }), removeDoc = (n, id) => col(n).delete(id);
  new Function('S', 'getThread', 'tidOf', 'patchDoc', 'removeDoc', 'toast', 't', `${src}; detachThread(${JSON.stringify(y.thread.id)});`)(S, id => S.threads.get(id), r => r.thread, patchDoc, removeDoc, () => {}, () => '');
  const ids = new Set(S.commits.keys());
  assert.deepEqual([...S.commits.values()].flatMap(r => (r.parents || []).filter(p => !ids.has(p))), []);
  assert.equal(S.threads.get(z.id).forkOf, null);
});

test('undoing a merge leaves a line forked from the merge record branching from the record before it', async () => {
  const { forkThread, mergeThreads, unmergeThread } = await import('../src/ops.mjs');
  const env = { TRACE_CANVAS_LANG: 'en' }, d = emptyData(), a = createThread(d, { name: 'main line' }), b = createThread(d, { name: 'b' });
  const a1 = addCommit(d, { thread: a.id, kind: 'agent', title: 'a1', ts: 1 });
  addCommit(d, { thread: b.id, kind: 'agent', title: 'b1', ts: 2 });
  mergeThreads(d, { sources: [b.id], target: a.id }, env);
  const merge = Object.values(d.commits).find(c => c.kind === 'merge');
  const f = forkThread(d, { from: merge.id, name: 'after' }, env).thread;
  unmergeThread(d, b.id);
  assert.equal(d.commits[merge.id], undefined);
  assert.equal(d.threads[f.id].forkOf, merge.parents[0]);
  assert.equal(merge.parents[0], a1.id);
});

test('the page imports a record with a blank line name into the default line, as the server does', () => {
  const page = fs.readFileSync(new URL('../app/index.html', import.meta.url), 'utf8');
  const at = page.indexOf('function importText(text) {'), src = page.slice(at, page.indexOf('\n}\n', at) + 2);
  const made = [], S = { captureThread: 'inbox' };
  const got = [];
  const run = text => new Function('S', 'COLS', 'putDoc', 'ensureThread', 'addCommit', 'USER_KINDS', 'parseTs', `${src}; return importText;`)(
    S, [], () => {}, name => { made.push(name); return 'new'; }, c => { got.push(c.thread); return c; }, ['note'], () => 0)(text);
  assert.equal(run(JSON.stringify([{ title: 'a', thread: '   ' }, { title: 'b', thread: 'Weather' }])), 2);
  assert.deepEqual(got, ['inbox', 'new']);
  assert.deepEqual(made, ['Weather']);
});

test('a session handed its line that goes into a subfolder (no git) of the line\'s folder stays on it; one of the person\'s own gets the subfolder\'s line, and a subfolder\'s own line wins', () => {
  const s = sandbox({ TRACE_CANVAS_PROMPTS: 'all' }); // every prompt a record, so each one finds its line
  const course = path.join(s.root, 'Course TA'), clips = path.join(course, 'week3', 'clips'), notes = path.join(course, 'notes');
  fs.mkdirSync(clips, { recursive: true }); fs.mkdirSync(notes);
  const fire = (sid, cwd, prompt, id, env = s.env) => handleHook({ session_id: sid, cwd, transcript_path: path.join(s.root, sid + '.jsonl'), hook_event_name: 'UserPromptSubmit', prompt, prompt_id: id }, env);
  const lineOf = title => { const d = s.data(); return d.threads[Object.values(d.commits).find(c => c.title === title).thread].name; };
  // Resumed by dispatch: its process was handed the line.
  fire('s1', course, 'Sort out the grading for this week', 'p1');
  const tid = Object.values(s.data().threads).find(t => t.name === 'Course TA').id;
  fire('s1', clips, 'Now cut the lecture video into parts', 'p2', { ...s.env, TRACE_CANVAS_THREAD: tid });
  assert.equal(lineOf('Now cut the lecture video into parts'), 'Course TA');
  // The person's own session, not handed anything: the subfolder's line, as before.
  fire('s2', course, 'Check the roster against the list', 'p3');
  fire('s2', clips, 'Rename the clips by date please', 'p4');
  assert.equal(lineOf('Rename the clips by date please'), 'clips');
  // A subfolder with a line of its own already: that line, handed or not.
  fire('s3', notes, 'Start the notes for this term', 'p5');
  fire('s1', notes, 'Add this week to the notes', 'p6', { ...s.env, TRACE_CANVAS_THREAD: tid });
  assert.equal(lineOf('Add this week to the notes'), 'notes');
});

test('a session on the home folder\'s line still gets a new line for a project folder (no git) under home', () => {
  const s = sandbox({ TRACE_CANVAS_PROMPTS: 'all' }), HOME = process.env.HOME, fake = path.join(s.root, 'me');
  fs.mkdirSync(path.join(fake, 'garden'), { recursive: true });
  process.env.HOME = fake;
  try {
    s.fire('UserPromptSubmit', { prompt: 'What is on my plate today', prompt_id: 'p1', cwd: fake });
    const tid = Object.values(s.data().threads)[0].id; // handed the home folder's line: still not every folder's
    handleHook({ session_id: 's1', cwd: path.join(fake, 'garden'), transcript_path: path.join(s.root, 's1.jsonl'), hook_event_name: 'UserPromptSubmit', prompt: 'Plan the spring planting beds', prompt_id: 'p2' }, { ...s.env, TRACE_CANVAS_THREAD: tid });
  } finally { process.env.HOME = HOME; }
  assert.ok(Object.values(s.data().threads).some(t => t.name === 'garden'));
});

test('an agy session started from a Claude Code session\'s shell does not take that Claude Code\'s process (CLAUDE_PID) for its own', () => {
  const s = sandbox({ CLAUDE_PID: String(process.pid) }); // a process that is alive: the Claude Code it was started from
  const fire = (sid, _agent) => handleHook({ session_id: sid, _agent, cwd: s.repo, transcript_path: path.join(s.root, sid + '.jsonl'), hook_event_name: 'UserPromptSubmit', prompt: 'Summarise the open questions', prompt_id: 'p' + sid }, s.env);
  fire('agy1', 'agy'); fire('cc1', 'claude');
  const live = id => JSON.parse(fs.readFileSync(path.join(s.env.TRACE_CANVAS_HOME, 'live', id + '.json'), 'utf8'));
  assert.notEqual(live('agy1').pid, process.pid);
  assert.equal(live('cc1').pid, process.pid); // Claude Code's own hook: its own process, as before
});

test('an agy session resumed in a new process: the gone process and its old tmux pane are looked up again', () => {
  const s = sandbox();
  const fire = () => handleHook({ session_id: 'agy2', _agent: 'agy', cwd: s.repo, transcript_path: path.join(s.root, 'agy2.jsonl'), hook_event_name: 'UserPromptSubmit', prompt: 'Go on with the song', prompt_id: 'p' + Math.random() }, s.env);
  fire();
  const file = path.join(s.env.TRACE_CANVAS_HOME, 'live', 'agy2.json'), gone = execFileSync('sh', ['-c', 'true & echo $!'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), pid: +gone, pane: '%25', tty: '/dev/pts/42', tmux: '/tmp/tmux-1000/default', tmuxChecked: true }));
  fire();
  const now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.notEqual(now.pid, +gone);
  assert.notEqual(now.pane, '%25'); // the old process's pane: typing into it would reach another program
});

test('a session handed a line that was merged since stays on the line it went into, in a subfolder (no git) of that line\'s folder', async () => {
  const { resolveThread } = await import('../src/hook.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-handed-merged-')), course = path.join(root, 'course'), week = path.join(course, 'week3');
  fs.mkdirSync(week, { recursive: true });
  const d = emptyData(), y = createThread(d, { name: 'course', key: 'course', note: course }), x = createThread(d, { name: 'old', key: 'old' });
  x.status = 'merged'; x.mergedInto = y.id;
  const info = { repo: 'week3', root: week, branch: null }, cfg = { lang: 'en' };
  assert.equal(resolveThread(d, info, { cfg, sid: 's1', prevThreadId: y.id, cwd: week, handed: () => x.id }), y);
  assert.notEqual(resolveThread(d, info, { cfg, sid: 's2', prevThreadId: y.id, cwd: week, handed: () => '' }).id, y.id); // handed nothing: its folder's line
});
