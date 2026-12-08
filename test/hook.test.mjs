import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { handleHook, headline, outputs, redirectTargets, whereFind } from '../src/hook.mjs';
import { isScratch } from '../src/git-events.mjs';
import { readData, mutate, createThread, addCommit } from '../src/store.mjs';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');

function sandbox(lang = 'en') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_LANG: lang };
  delete env.TRACE_CANVAS_DISABLE;
  const repo = path.join(root, 'thesis');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.md'), 'x');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  const base = { session_id: 's1', cwd: repo, transcript_path: path.join(root, 's1.jsonl') };
  const fire = (ev, extra = {}) => handleHook({ ...base, hook_event_name: ev, ...extra }, env);
  const data = () => readData(env);
  const commits = () => Object.values(data().commits).sort((a, b) => a.ts - b.ts);
  return { root, env, repo, git, fire, data, commits };
}

test('a session leaves a task, a turn record, a commit and a summary on the repo thread', () => {
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: 'Draft the methods section for chapter 3\nUse the outline in notes.md', prompt_id: 'p1' });
  fs.writeFileSync(path.join(s.repo, 'chapter3.md'), '# Methods'); // the turn's output is still there when it ends
  s.fire('PostToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(s.repo, 'chapter3.md') }, tool_response: {}, tool_use_id: 'u1' });
  s.fire('PostToolUse', { tool_name: 'TodoWrite', tool_input: { todos: [{ content: 'Outline', status: 'completed' }, { content: 'Draft', status: 'in_progress' }] }, tool_use_id: 'u2' });
  s.fire('PostToolUse', {
    tool_name: 'Bash', tool_use_id: 'u3',
    tool_input: { command: 'git add -A && git commit -m "Draft methods"' },
    tool_response: { stdout: '[main 1a2b3c4] Draft methods\n 1 file changed, 40 insertions(+)\n', stderr: '' },
  });
  s.fire('Stop', { last_assistant_message: '## Done\nI drafted the **methods** section. Next: add the sampling table.', prompt_id: 'p1' });
  s.fire('Stop', { last_assistant_message: 'Sure, here is an explanation.', prompt_id: 'p2' });
  s.fire('SessionEnd', { reason: 'prompt_input_exit' });

  const d = s.data();
  const threads = Object.values(d.threads);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].name, 'thesis');
  assert.equal(threads[0].key, 'thesis');
  const cs = s.commits();
  assert.deepEqual(cs.map(c => c.kind), ['task', 'agent', 'agent', 'note']);
  assert.equal(cs[0].title, 'Draft the methods section for chapter 3');
  assert.match(cs[1].title, /^Commit 1a2b3c4: Draft methods/);
  assert.equal(cs[2].title, 'I drafted the methods section.');
  assert.match(cs[2].body, /chapter3\.md/);
  assert.match(cs[2].body, /Completed:\n- Outline/);
  assert.match(cs[3].title, /^Session ended · \d+ min · 1 prompt · 1 file · 1 commit$/);
  assert.ok(cs.every(c => c.thread === threads[0].id && c.agent === 'Claude Code'));
  assert.ok(cs[3].links.includes('claude --resume s1'));
  assert.equal(fs.existsSync(path.join(s.env.TRACE_CANVAS_HOME, 'sessions', 's1.json')), false);
});

test('a new branch forks its own thread, and merging it back marks it merged', () => {
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: 'Start the literature review', prompt_id: 'p1' });
  s.git('checkout', '-q', '-b', 'lit-review');
  s.fire('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(s.repo, 'a.md') }, tool_use_id: 'u1' });
  s.fire('Stop', { last_assistant_message: 'Collected twelve papers.', prompt_id: 'p2' });

  let d = s.data();
  const main = Object.values(d.threads).find(t => t.key === 'thesis');
  const branch = Object.values(d.threads).find(t => t.key === 'thesis@lit-review');
  assert.ok(main && branch);
  assert.equal(branch.name, 'thesis · lit-review');
  assert.equal(branch.parent, main.id);
  const fork = Object.values(d.commits).find(c => c.kind === 'fork');
  assert.equal(fork.thread, branch.id);
  assert.equal(branch.forkOf, Object.values(d.commits).find(c => c.kind === 'task').id);

  s.git('checkout', '-q', 'main');
  s.fire('PostToolUse', {
    tool_name: 'Bash', tool_use_id: 'u9',
    tool_input: { command: 'git merge --no-ff lit-review' },
    tool_response: { stdout: "Merge made by the 'ort' strategy.\n", stderr: '' },
  });
  d = s.data();
  const merge = Object.values(d.commits).find(c => c.kind === 'merge');
  assert.equal(merge.thread, main.id);
  assert.equal(merge.mergeOf, branch.id);
  assert.equal(d.threads[branch.id].status, 'merged');
  assert.equal(d.threads[branch.id].mergedInto, main.id);
});

test('pushes and pull requests are logged with their links', () => {
  const s = sandbox();
  s.fire('PostToolUse', {
    tool_name: 'Bash', tool_use_id: 'u1', tool_input: { command: 'git push -u origin main' },
    tool_response: { stdout: '', stderr: 'To github.com:me/thesis.git\n * [new branch]      main -> main\n' },
  });
  s.fire('PostToolUse', {
    tool_name: 'Bash', tool_use_id: 'u2', tool_input: { command: 'gh pr create --fill' },
    tool_response: { stdout: 'https://github.com/me/thesis/pull/7\n', stderr: '' },
  });
  s.fire('PostToolUse', {
    tool_name: 'Bash', tool_use_id: 'u3', tool_input: { command: 'git push' },
    tool_response: { stdout: '', stderr: 'Everything up-to-date\n' },
  });
  const cs = s.commits();
  assert.deepEqual(cs.map(c => c.title), ['Pushed main', 'Opened pull request #7']);
  assert.deepEqual(cs[1].links, ['https://github.com/me/thesis/pull/7']);
});

test('quiet turns, repeated events and disabled runs write nothing', () => {
  const s = sandbox();
  s.fire('Stop', { last_assistant_message: 'Just answering a question.', prompt_id: 'p1' });
  assert.equal(fs.existsSync(path.join(s.env.TRACE_CANVAS_HOME, 'data.json')), false);

  const commit = { tool_name: 'Bash', tool_use_id: 'same', tool_input: { command: 'git commit -m x' }, tool_response: { stdout: '[main abcdef1] x\n' } };
  s.fire('PostToolUse', commit);
  s.fire('PostToolUse', commit);
  assert.equal(s.commits().length, 1);

  const r = handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 's2', cwd: s.repo, prompt: 'hello there' }, { ...s.env, TRACE_CANVAS_DISABLE: '1' });
  assert.deepEqual(r, { skipped: 'disabled' });
  assert.equal(s.commits().length, 1);
});

test('only the first prompt is logged by default, and slash commands and task notifications never are', () => {
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: '/clear', prompt_id: 'p0' });
  s.fire('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n</task-notification>', prompt_id: 'pn' });
  s.fire('UserPromptSubmit', { prompt: '<cross-session-message from="local_ab12" name="Fix the mirror">\nPlease check the release.\n</cross-session-message>', prompt_id: 'px' });
  s.fire('UserPromptSubmit', { prompt: '<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>', prompt_id: 'py' });
  s.fire('UserPromptSubmit', { prompt: 'Compare the two survey datasets', prompt_id: 'p1' });
  s.fire('UserPromptSubmit', { prompt: 'yes, go ahead', prompt_id: 'p2' });
  assert.deepEqual(s.commits().map(c => c.title), ['Compare the two survey datasets']);
});

test('records follow the configured language', () => {
  const s = sandbox('zh');
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u1', tool_input: { command: 'git commit -m 初稿' }, tool_response: { stdout: '[main 1234567] 初稿\n' } });
  assert.equal(s.commits()[0].title, '提交 1234567：初稿');
});

test('files written from Bash count as changes, and structured commit data is used when stdout is cut', () => {
  const s = sandbox();
  s.fire('UserPromptSubmit', { prompt: 'Write the timeline and commit it', prompt_id: 'p1' });
  // Shaped like a real Claude Code 2.1.309 payload: the commit line was piped through `tail -0`.
  s.fire('PostToolUse', {
    tool_name: 'Bash', tool_use_id: 'u1',
    tool_input: { command: "printf 'Phase 1\\n' > timeline.md && git add timeline.md && git commit -m 'Add timeline\n\nCo-Authored-By: x' 2>&1 | tail -0" },
    tool_response: { stdout: '', stderr: '', interrupted: false, gitOperation: { commit: { sha: '17636a1', kind: 'committed', branch: 'main' } } },
  });
  fs.writeFileSync(path.join(s.repo, 'timeline.md'), 'Phase 1\n'); // what printf wrote
  s.fire('Stop', { last_assistant_message: 'I wrote timeline.md and committed it.', prompt_id: 'p1' });
  s.fire('SessionEnd', { reason: 'other' });
  assert.deepEqual(s.commits().map(c => c.title), [
    'Write the timeline and commit it',
    'Commit 17636a1: Add timeline',
    'I wrote timeline.md and committed it.',
    'Session ended · 1 min · 1 prompt · 1 file · 1 commit',
  ]);
  assert.deepEqual(s.commits()[2].files, ['timeline.md']);
  // The same session resumed: a turn that only talked ends without a "Session ended" record.
  s.fire('UserPromptSubmit', { prompt: 'What does the timeline say?' });
  s.fire('Stop', { last_assistant_message: 'Phase 1.', prompt_id: 'p2' });
  s.fire('SessionEnd', { reason: 'other' });
  assert.equal(s.commits().filter(c => /^Session ended/.test(c.title)).length, 1);
});

test('a quiet commit (git commit -q, no sha in the output) is read from HEAD, once', () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.repo, 'b.md'), 'y');
  s.git('add', '.'); s.git('commit', '-q', '-m', 'Quiet release');
  const sha = s.git('rev-parse', 'HEAD').trim();
  const quiet = { tool_name: 'Bash', tool_input: { command: `cd ${s.repo} && git commit -q -F - <<'EOF'\nQuiet release\nEOF` }, tool_response: { stdout: '', stderr: '' } };
  s.fire('PostToolUse', { ...quiet, tool_use_id: 'u1' });
  s.fire('PostToolUse', { ...quiet, tool_use_id: 'u2' }); // e.g. a second try that had nothing to commit
  const found = s.commits().filter(c => c.gitCommit);
  assert.deepEqual(found.map(c => [c.gitCommit, c.title]), [[sha, `Commit ${sha.slice(0, 7)}: Quiet release`]]);
});

test('redirectTargets ignores stream merges, /dev/null and arrows inside arguments', () => {
  assert.deepEqual(redirectTargets('echo hi > notes/a.md 2>&1'), ['notes/a.md']);
  assert.deepEqual(redirectTargets('cat <<EOF >> log.txt\nx\nEOF'), ['log.txt']);
  assert.deepEqual(redirectTargets('npm test > /dev/null 2>&1; git log --format="%h -> %s"'), []);
  assert.deepEqual(redirectTargets("git commit -m 'Add timeline\n\nCo-Authored-By: A <a@b.com>\nClaude-Session: https://x'"), []);
  assert.deepEqual(redirectTargets('git commit -m "$(cat <<\'EOF\'\nFix <parser>\nEOF\n)"'), []);
  assert.deepEqual(redirectTargets('cat <<EOF > out.md\nhello > not-a-file\nEOF'), ['out.md']);
  // With the session's folder: full paths, after any cd the command made first; a cd it cannot follow drops the target.
  assert.deepEqual(redirectTargets("cd /private/tmp/scratch && cat > dois.txt <<'EOF'\nx\nEOF", '/u/paper/learn'), ['/private/tmp/scratch/dois.txt']);
  assert.deepEqual(redirectTargets('cd sub && echo > b.txt', '/u/p'), ['/u/p/sub/b.txt']);
  assert.deepEqual(redirectTargets('cd $D && echo > e.txt', '/u/p'), []);
});

test('headline keeps the first real sentence and drops headings and markdown', () => {
  assert.equal(headline('# Summary\n\nI **fixed** the [parser](x). Then I ran tests.'), 'I fixed the parser.');
  assert.equal(headline('## Changes\n- Added the `--port` flag to serve'), 'Added the --port flag to serve');
  assert.equal(headline('I created `notes.txt` in the project directory. It holds one word.'), 'I created notes.txt in the project directory.');
  assert.equal(headline('```js\ncode\n```\nAll 12 tests pass. Nothing else changed.'), 'All 12 tests pass.');
  assert.equal(headline('已完成方法部分的初稿。下一步补表格。'), '已完成方法部分的初稿。');
});

test('the location map still answers when the python3 first on PATH is broken', { skip: !fs.existsSync('/usr/bin/python3') }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-py-'));
  fs.mkdirSync(path.join(dir, 'map', 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'map', 'tools', 'where.py'), 'import json; print(json.dumps([{"id": "nas", "title": "NAS", "where": [{"host": "lab", "local": "/mnt/nas"}]}]))\n');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'python3'), '#!/bin/sh\necho "version GLIBC_2.38 not found" >&2; exit 1\n', { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${PATH}`;
  try { assert.deepEqual(whereFind({ map: path.join(dir, 'map') }, 'nas').map(r => r.id), ['nas']); }
  finally { process.env.PATH = PATH; }
});

test('an Autopilot round lights only when its prompt reaches a session, and an ordinary prompt does not light it', async () => {
  const s = sandbox();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: Date.now() }; return th.id; }, s.env);
  s.fire('UserPromptSubmit', { prompt: 'Fix the login bug please', prompt_id: 'p1' });
  assert.equal(s.data().threads[tid].autopilot.session, undefined);
  s.fire('UserPromptSubmit', { prompt: `Autopilot (beta) on the Trace Canvas line "App" (thread ${tid}): work through every open to-do`, prompt_id: 'p2' });
  const ap = s.data().threads[tid].autopilot;
  assert.equal(ap.session, 's1');
  assert.ok(ap.on >= ap.at);
  // Pasted in by the person (the page's copy button): the paste wrapper, its id on the closing tag too, does not hide it.
  mutate(d => { d.threads[tid].autopilot = { at: Date.now() }; }, s.env);
  s.fire('UserPromptSubmit', { prompt: `<pasted_content id="6cbc">\nAutopilot (beta) on the Trace Canvas line "App" (thread ${tid}): work\n</pasted_content id="6cbc">`, prompt_id: 'p3' });
  assert.equal(s.data().threads[tid].autopilot.session, 's1');
  assert.ok(!s.commits().some(c => /Autopilot \(beta\)/.test(c.title))); // a hand-off, not a new to-do
  // Pasted with a few words of the person's own after it.
  mutate(d => { d.threads[tid].autopilot = { at: Date.now() }; }, s.env);
  s.fire('UserPromptSubmit', { prompt: `<pasted_content id="6cbc">\nAutopilot (beta) on the Trace Canvas line "App" (thread ${tid}): work\n</pasted_content id="6cbc">\n\n why not the rest`, prompt_id: 'p4' });
  assert.equal(s.data().threads[tid].autopilot.session, 's1');
  // Handed on in other words by another agent: "autopilot" and the line's id take it up as well.
  mutate(d => { d.threads[tid].autopilot = { at: Date.now() }; }, s.env);
  s.fire('UserPromptSubmit', { prompt: '开 autopilot 试一下 App', prompt_id: 'p5' });
  assert.equal(s.data().threads[tid].autopilot.session, undefined); // the person asking for it by name: not this session's
  s.fire('UserPromptSubmit', { prompt: `Codex 交接：用户刚要求“开autopilot继续做待办”。已执行 autopilot ${tid}，请接续本线归你的待办`, prompt_id: 'p6' });
  assert.equal(s.data().threads[tid].autopilot.session, 's1');
  // It stopped to ask; the person's answer in that session carries the reminder that the switch is still on.
  const { promptContext } = await import('../src/hook.mjs');
  assert.match(promptContext({ session_id: 's1', prompt: 'Use the second option' }, s.env), new RegExp(`Autopilot is still on for the line "App" \\(thread ${tid}\\): if this message answers what you stopped to ask, log the answer as a decision, then go on`));
  assert.doesNotMatch(promptContext({ session_id: 's2', prompt: 'Something else' }, s.env), /Autopilot/);
  mutate(d => { delete d.threads[tid].autopilot; }, s.env);
  assert.doesNotMatch(promptContext({ session_id: 's1', prompt: 'Thanks' }, s.env), /Autopilot/); // Stop: no reminder
});

test('an Autopilot agent that stops while it could go on is handed its next to-do, until it asks or makes no progress', async () => {
  const { autopilotStop } = await import('../src/hook.mjs');
  const { addCommit } = await import('../src/store.mjs');
  const s = sandbox();
  const now = Date.now();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4 }; return th.id; }, s.env);
  const [a, b] = mutate(d => [addCommit(d, { thread: tid, kind: 'task', title: 'Fix login', ts: now - 5e4 }).id, addCommit(d, { thread: tid, kind: 'task', title: 'Write docs', ts: now - 4e4 }).id], s.env);
  assert.equal(autopilotStop({ session_id: 's2' }, s.env), ''); // not its agent
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`Autopilot is on for the line "App" \\(thread ${tid}\\), to clear its to-dos: 2 open, next: Fix login \\[${a}\\]\\. .*this line's to-dos only.*log "Question: `));
  assert.equal(autopilotStop({ session_id: 's1' }, s.env), ''); // pushed, nothing done since: it may stop
  mutate(d => { d.commits[a].done = true; }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`1 open, next: Write docs \\[${b}\\]`)); // progress: on
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: 'Autopilot summary: docs need your call on the tone' }); }, s.env);
  assert.equal(autopilotStop({ session_id: 's1' }, s.env), ''); // it stopped to ask
  // The person answers: a new stretch, pushed on again until its next question.
  s.fire('UserPromptSubmit', { prompt: 'Plain and short', prompt_id: 'q1' });
  assert.match(autopilotStop({ session_id: 's1' }, s.env), /next: Write docs/);
  mutate(d => { delete d.threads[tid].autopilot; }, s.env);
  assert.equal(autopilotStop({ session_id: 's1' }, s.env), ''); // stopped by the person
});

test('the Stop hook counts the to-dos trace_tasks lists, skips those asked about, and asks for the summary when only questions are left', async () => {
  const { autopilotStop } = await import('../src/hook.mjs');
  const { addCommit } = await import('../src/store.mjs');
  const s = sandbox();
  const now = Date.now();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4 }; return th.id; }, s.env);
  const [a, b] = mutate(d => {
    addCommit(d, { thread: tid, kind: 'task', title: 'Fix the login page please', ts: now - 7e4, extra: { session: 'old' } }); // a session's first instruction: not a to-do
    return [addCommit(d, { thread: tid, kind: 'task', title: 'Pick a logo', ts: now - 5e4 }).id, addCommit(d, { thread: tid, kind: 'task', title: 'Write docs', ts: now - 4e4 }).id];
  }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`2 open, next: Pick a logo \\[${a}\\]`));
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: `Question: which of the three logos? [${a}]` }); }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`2 open, next: Write docs \\[${b}\\]`)); // asked: skipped, and that was progress
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: '问题：文档用中文还是英文？', body: `[${b}]` }); }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), /2 open, each with a question asked\. Log the "Autopilot summary" with the count/);
  assert.equal(autopilotStop({ session_id: 's1' }, s.env), ''); // nothing new since: it may stop
});

test('a round left as a reply for a session it could not reach is taken up at that session\'s next turn, once', async () => {
  const { addCommit } = await import('../src/store.mjs');
  const s = sandbox();
  const tid = mutate(d => { const th = createThread(d, { name: 'Promo' }); th.autopilot = { at: Date.now() }; return th.id; }, s.env);
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: 'Self-iteration is on: take it up', body: `Autopilot (beta) on the Trace Canvas line "Promo" (thread ${tid}): the goal is …`, extra: { to: 'other' } }); }, s.env);
  s.fire('UserPromptSubmit', { prompt: 'Video 32 looks good', prompt_id: 'r0' });
  assert.equal(s.data().threads[tid].autopilot.session, undefined); // left for another session
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: 'Self-iteration is on: take it up', body: `Autopilot (beta) on the Trace Canvas line "Promo" (thread ${tid}): the goal is …`, extra: { to: 's1' } }); }, s.env);
  s.fire('UserPromptSubmit', { prompt: 'Video 32 looks good', prompt_id: 'r1' });
  assert.equal(s.data().threads[tid].autopilot.session, 's1');
  // Its whole prompt reaches the session (other replies are cut at 600 characters).
  const { takeReplies } = await import('../src/hook.mjs');
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: 'Round', body: `Autopilot (beta) on the Trace Canvas line "Promo" (thread ${tid}): ${'rule '.repeat(300)}END`, extra: { to: 's1' } }); }, s.env);
  assert.match(takeReplies('s1', s.env), /END/);
});

test('the Stop hook keeps a self-iterating line going round after round, and lets it stop when the budget is spent or two rounds kept nothing', async () => {
  const { autopilotStop } = await import('../src/hook.mjs');
  const { addCommit } = await import('../src/store.mjs');
  const s = sandbox();
  const now = Date.now(), stop = () => autopilotStop({ session_id: 's1' }, s.env);
  const tid = mutate(d => { const th = createThread(d, { name: 'Promo' }); th.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4, evolve: { metric: 'views after 48 h', rounds: 3, hours: 24, until: now + 36e5 } }; return th.id; }, s.env);
  const round = (title, dt) => mutate(d => { addCommit(d, { thread: tid, kind: 'decision', title, ts: now - dt }); }, s.env);
  assert.match(stop(), /self-iteration is on for the line "Promo".*0 of 3 rounds done.*cleared\. Measure by "views after 48 h", log "Evolve round 1: kept\|reverted/);
  assert.equal(stop(), ''); // nudged, nothing since: it may stop
  round('Evolve round 1: kept · 120 → 180 views', 5e4);
  assert.match(stop(), /1 of 3 rounds done.*"Evolve round 2/); // a round is progress
  round('Evolve round 2: reverted · 180 → 150', 4e4);
  assert.match(stop(), /2 of 3 rounds done/);
  round('Evolve round 3: kept · 150 → 200', 3e4);
  assert.equal(stop(), ''); // budget spent
  mutate(d => { d.threads[tid].autopilot.evolve.rounds = 9; }, s.env);
  round('Evolve round 4: reverted · 200 → 190', 2e4);
  round('Evolve round 5: reverted · 200 → 180', 1e4);
  assert.equal(stop(), ''); // two rounds in a row kept nothing
  mutate(d => { d.threads[tid].autopilot.evolve.rounds = 3; d.threads[tid].autopilot.evolve.until = now - 1; }, s.env);
  const a = mutate(d => addCommit(d, { thread: tid, kind: 'task', title: 'Evolve: try a 15 s cut' }).id, s.env);
  assert.match(stop(), new RegExp(`1 open, next: Evolve: try a 15 s cut \\[${a}\\]`)); // its own to-dos are done like any other
});

test('turning Autopilot off holds its session at the next tool until the person speaks to it or a new round starts', async () => {
  const { autopilotGate } = await import('../src/hook.mjs');
  const { stopAutopilot } = await import('../src/ops.mjs');
  const s = sandbox();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: 1, session: 's1', on: 2 }; return th.id; }, s.env);
  const gate = (sid = 's1', tool = 'Bash') => autopilotGate({ session_id: sid, tool_name: tool }, s.env);
  assert.equal(gate(), ''); // running: tools go
  mutate(d => stopAutopilot(d, { thread: tid }), s.env);
  assert.match(gate(), new RegExp(`turned Autopilot off on the Trace Canvas line "App" \\(thread ${tid}\\)\\. Stop here`));
  assert.equal(gate('s2'), ''); // another session
  assert.equal(gate('s1', 'mcp__trace-canvas__trace_log'), ''); // it may log where it stopped
  s.fire('UserPromptSubmit', { prompt: 'What were you doing?', prompt_id: 'q1' });
  assert.equal(gate(), ''); // the person spoke: free again
  assert.equal(s.data().threads[tid].apStopped, undefined);
  // Turned off while only asked: no session to hold.
  mutate(d => { d.threads[tid].autopilot = { at: 3 }; stopAutopilot(d, { thread: tid }); }, s.env);
  assert.equal(s.data().threads[tid].apStopped, undefined);
});

test('a to-do handed to a worker is not pushed again, and with only workers left the agent may wait for them', async () => {
  const { autopilotStop } = await import('../src/hook.mjs');
  const { addCommit } = await import('../src/store.mjs');
  const { autopilotPrompt } = await import('../src/ops.mjs');
  const s = sandbox();
  const now = Date.now();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4 }; return th.id; }, s.env);
  const [a, b] = mutate(d => [addCommit(d, { thread: tid, kind: 'task', title: 'Export to CSV', ts: now - 5e4 }).id, addCommit(d, { thread: tid, kind: 'task', title: 'Dark mode', ts: now - 4e4 }).id], s.env);
  assert.match(autopilotPrompt(s.data(), s.data().threads[tid], tid), /log the split as one decision titled "Plan: …".*subagent of your own, in its own git worktree, at most 2 at a time: log "Worker: <its title> \[<its id>\]".*naming the id of every to-do.*never as uncommitted changes/);
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: `Worker: Export to CSV [${a}]` }); }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`next: Dark mode \\[${b}\\]`));
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: `并行：深色模式 [${b}]` }); }, s.env);
  assert.equal(autopilotStop({ session_id: 's1' }, s.env), ''); // both with workers: their results wake it
  mutate(d => { d.commits[a].done = true; addCommit(d, { thread: tid, kind: 'note', title: `Question: which palette? [${b}]` }); }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), /1 open, each with a question asked/); // the worker came back with a question
});

test('Autopilot under review: a second session does not take a running round, the Stop hook writes nothing to the line, holds at the review gate, and an answer frees the to-do asked about', async () => {
  const { autopilotStop } = await import('../src/hook.mjs');
  const { addCommit } = await import('../src/store.mjs');
  const s = sandbox();
  const now = Date.now();
  const tid = mutate(d => { const th = createThread(d, { name: 'App' }); th.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4 }; return th.id; }, s.env);
  // Pasted into a second session: the round stays with s1.
  handleHook({ session_id: 's2', cwd: s.repo, hook_event_name: 'UserPromptSubmit', prompt: `Autopilot (beta) on the Trace Canvas line "App" (thread ${tid}): the goal is to clear` }, s.env);
  assert.equal(s.data().threads[tid].autopilot.session, 's1');
  const a = mutate(d => addCommit(d, { thread: tid, kind: 'task', title: 'Pick a colour', ts: now - 5e4 }).id, s.env);
  const before = JSON.stringify(s.data().threads[tid]);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), /next: Pick a colour/);
  assert.equal(JSON.stringify(s.data().threads[tid]), before); // counters stay in the session's state, not on the synced line
  // Asked, summarised, then the person answers: the answer frees the to-do.
  mutate(d => { addCommit(d, { thread: tid, kind: 'note', title: `Question: which colour? [${a}]` }); addCommit(d, { thread: tid, kind: 'note', title: 'Autopilot summary: cleared 0 · 1 wait on you · 0 with others' }); }, s.env);
  assert.equal(autopilotStop({ session_id: 's1' }, s.env), '');
  s.fire('UserPromptSubmit', { prompt: 'Blue.', prompt_id: 'q9' });
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`next: Pick a colour \\[${a}\\]`));
  // Any number of agent-ticked to-dos waiting for review does not hold it: it clears the line first.
  s.fire('UserPromptSubmit', { prompt: 'Go on.', prompt_id: 'q10' });
  mutate(d => { for (let i = 0; i < 30; i++) { const c = addCommit(d, { thread: tid, kind: 'task', title: `Done ${i}`, ts: now - 4e4 }); c.done = true; c.toReview = true; } }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), /next: Pick a colour/);
});

test('Codex and Gemini take up a round, are pushed on when they stop, and are held at the next tool once Autopilot is off, each in its own hook shape', async () => {
  const { stopAutopilot } = await import('../src/ops.mjs');
  const s = sandbox();
  const env = { ...s.env, TRACE_CANVAS_DESKTOP_DIR: path.join(s.root, 'desktop'), TRACE_CANVAS_MAP: '' };
  delete env.TRACE_CANVAS_THREAD;
  const run = (agent, sid, payload) => { const out = execFileSync(process.execPath, [BIN, 'hook', '--agent', agent], { input: JSON.stringify({ session_id: sid, cwd: s.repo, ...payload }), env, encoding: 'utf8' }); return out ? JSON.parse(out) : null; };
  for (const [agent, sid, ask, stop, tool, shell, own] of [['codex', 'c1', 'UserPromptSubmit', 'Stop', 'PreToolUse', 'Bash', 'mcp__trace-canvas__trace_log'], ['gemini', 'g1', 'BeforeAgent', 'AfterAgent', 'BeforeTool', 'run_shell_command', 'mcp_trace-canvas_trace_log']]) {
    const tid = mutate(d => { const th = createThread(d, { name: agent }); th.autopilot = { at: Date.now() }; addCommit(d, { thread: th.id, kind: 'task', title: 'Fix login' }); return th.id; }, env);
    run(agent, sid, { hook_event_name: ask, prompt: `Autopilot (beta) on the Trace Canvas line "${agent}" (thread ${tid}): the goal is to clear` });
    assert.equal(readData(env).threads[tid].autopilot.session, sid); // the switch lights with this session
    if (agent === 'codex') assert.equal(run(agent, sid, { hook_event_name: 'Interrupt' }), null); // the person pressed Esc: no push
    const push = run(agent, sid, { hook_event_name: stop, last_assistant_message: 'Done.', prompt_response: 'Done.' });
    assert.equal(push.decision, 'block');
    assert.match(push.reason, /next: Fix login/);
    // Gemini fires BeforeAgent again with the push as the prompt: not the person speaking, so the no-progress exit holds.
    run(agent, sid, { hook_event_name: ask, prompt: push.reason });
    assert.equal(run(agent, sid, { hook_event_name: stop, last_assistant_message: 'Still on it.' }), null);
    assert.ok(!Object.values(readData(env).commits).some(c => /^Autopilot is on/.test(c.title)));
    mutate(d => stopAutopilot(d, { thread: tid }), env);
    const deny = run(agent, sid, { hook_event_name: tool, tool_name: shell, tool_input: { command: 'ls' } });
    const why = agent === 'gemini' ? (assert.equal(deny.decision, 'deny'), deny.reason) : (assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny'), deny.hookSpecificOutput.permissionDecisionReason);
    assert.match(why, /turned Autopilot off/);
    assert.equal(run(agent, sid, { hook_event_name: tool, tool_name: own, tool_input: { title: 'Stopped at login' } }), null); // it may log where it stopped
  }
});

test('a file an agent writes in its scratchpad or /tmp is not a change to the project; a project kept in a temp folder still is', () => {
  assert.equal(isScratch('/private/tmp/claude-501/x/scratchpad/dois.txt', '/Users/me/paper'), true);
  assert.equal(isScratch('/var/folders/ab/T/tc-x/paper/a.md', '/private/var/folders/ab/T/tc-x/paper'), false);
  assert.equal(isScratch('/Users/me/paper/a.md', '/Users/me/paper'), false);
});

test('a headline keeps the underscores in file names and drops only _emphasis_', () => {
  assert.equal(headline('Bin，分层阅读清单已经写好：learning_si_contact_lifetime/reading_list.md'), 'Bin，分层阅读清单已经写好：learning_si_contact_lifetime/reading_list.md');
  assert.equal(headline('This is _really_ done and __bold__ too.'), 'This is really done and bold too.');
});

test('what a turn produced: files still there at its end, in the project, not ignored by git; the ones its reply names first', () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.repo, '.gitignore'), 'run.log\n');
  for (const f of ['notes.md', 'reading_list.md', 'run.log']) fs.writeFileSync(path.join(s.repo, f), 'x');
  // check.py was written and deleted again (a draft); run.log is ignored by git.
  assert.deepEqual(outputs(['notes.md', 'check.py', 'run.log', 'reading_list.md'], s.repo, 'The list is in reading_list.md.'), ['reading_list.md', 'notes.md']);
  // Written in a scratchpad: never reaches the turn's files.
  s.fire('UserPromptSubmit', { prompt: 'Collect DOIs', prompt_id: 'p1' });
  s.fire('PostToolUse', { tool_name: 'Bash', tool_use_id: 'u1', tool_input: { command: "cd /private/tmp/pad && cat > dois.txt <<'EOF'\n10.1/x\nEOF" }, tool_response: { stdout: '' } });
  s.fire('PostToolUse', { tool_name: 'Write', tool_use_id: 'u2', tool_input: { file_path: '/private/tmp/pad/todo.txt' }, tool_response: {} });
  s.fire('PostToolUse', { tool_name: 'Write', tool_use_id: 'u3', tool_input: { file_path: path.join(s.repo, 'reading_list.md') }, tool_response: {} });
  s.fire('Stop', { last_assistant_message: 'The reading list is in reading_list.md.', prompt_id: 'p1' });
  assert.deepEqual(s.commits().find(c => c.kind === 'agent').files, ['reading_list.md']);
});

test('a message a program sent in the person\'s place (one tag, one wrapped block) is not a to-do', async () => {
  const { notTask } = await import('../src/hook.mjs');
  for (const p of ['<heartbeat>', '<side-sessions-event>None of the sessions\nx</side-sessions-event>']) assert.ok(notTask(p), p);
  for (const p of ['<div> why is this tag not centred', 'Fix the login page']) assert.ok(!notTask(p), p);
});

test('a hook event without a session id is skipped, not filed under one shared "unknown" session', () => {
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-nosid-')) };
  for (const cwd of ['/tmp/a', '/tmp/b']) assert.deepEqual(handleHook({ hook_event_name: 'UserPromptSubmit', cwd, prompt: 'Write the report on the sensor data please' }, env), { skipped: 'no session id' });
  assert.equal(Object.keys(readData(env).sessions).length, 0);
});

test('an Autopilot round follows its line into a merge, starts with fresh push counters, and lights when it comes as a reply at Stop', async () => {
  const { autopilotStop, handedStop } = await import('../src/hook.mjs');
  const { mergeThreads } = await import('../src/ops.mjs');
  const { settleMerged } = await import('../src/store.mjs');
  const s = sandbox(), now = Date.now();
  // merged while on: the round, with the to-do left, goes on on the target
  const [A, B] = mutate(d => { const a = createThread(d, { name: 'LineA' }), b = createThread(d, { name: 'LineB' }); a.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4 }; addCommit(d, { thread: a.id, kind: 'task', title: 'Left on A', ts: now - 5e4 }); return [a.id, b.id]; }, s.env);
  mutate(d => { mergeThreads(d, { sources: [A], target: B }); settleMerged(d); }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`line "LineB" \\(thread ${B}\\).*next: Left on A`));
  // the same session pushed on line B, then handed a round on line C: C's first stop pushes, the old counters are B's
  autopilotStop({ session_id: 's1' }, s.env);
  const C = mutate(d => { const c = createThread(d, { name: 'LineC' }); addCommit(d, { thread: c.id, kind: 'task', title: 'C first', ts: now }); delete d.threads[A].autopilot; c.autopilot = { at: now, session: 's1', on: now + 1 }; return c.id; }, s.env);
  assert.match(autopilotStop({ session_id: 's1' }, s.env), new RegExp(`line "LineC" \\(thread ${C}\\).*next: C first`));
  // a round left as a reply for a working session, delivered at Stop, lights its switch there
  const D = mutate(d => { const t = createThread(d, { name: 'Promo' }); t.autopilot = { at: now }; addCommit(d, { thread: t.id, kind: 'task', title: 'Write post', ts: now }); addCommit(d, { thread: t.id, kind: 'note', title: 'Round for you', body: `Autopilot (beta) on the Trace Canvas line "Promo" (thread ${t.id}): go`, extra: { to: 's2-session' } }); return t.id; }, s.env);
  assert.match(handedStop({ session_id: 's2-session' }, s.env), /Autopilot \(beta\) on the Trace Canvas line "Promo"/);
  assert.equal(s.data().threads[D].autopilot.session, 's2-session');
  assert.match(autopilotStop({ session_id: 's2-session' }, s.env), /next: Write post/);
});

test('a Stop that pushes an Autopilot agent on also hands it what other sessions left for it', () => {
  const s = sandbox(), env = s.env;
  const tid = mutate(d => { const th = createThread(d, { name: 'Shared' }); th.autopilot = { at: Date.now(), session: 'sess-auto-1', on: Date.now() }; addCommit(d, { thread: th.id, kind: 'task', title: 'todo 1' }); addCommit(d, { thread: th.id, kind: 'note', title: 'I am on todo 1, leave it', extra: { to: 'sess-auto-1' } }); return th.id; }, env);
  const out = JSON.parse(execFileSync(process.execPath, [BIN, 'hook'], { input: JSON.stringify({ session_id: 'sess-auto-1', cwd: s.repo, hook_event_name: 'Stop' }), env, encoding: 'utf8' }));
  assert.equal(out.decision, 'block');
  assert.match(out.reason, new RegExp(`thread ${tid}.*next: todo 1`));
  assert.match(out.reason, /I am on todo 1, leave it/);
});

test('a merge leaves an Autopilot round on its line: undone, it goes on there; a reply that only quotes a round lights nothing', async () => {
  const { autopilotStop, handedStop } = await import('../src/hook.mjs');
  const { mergeThreads, unmergeThread, listTasks } = await import('../src/ops.mjs');
  const { settleMerged } = await import('../src/store.mjs');
  const s = sandbox(), now = Date.now();
  const [A, B] = mutate(d => { const a = createThread(d, { name: 'LineA' }), b = createThread(d, { name: 'LineB' }); a.autopilot = { at: now - 9e4, session: 's1', on: now - 6e4 }; addCommit(d, { thread: a.id, kind: 'task', title: 'A todo', ts: now - 5e4 }); addCommit(d, { thread: b.id, kind: 'task', title: 'B own todo', ts: now - 4e4 }); return [a.id, b.id]; }, s.env);
  mutate(d => { mergeThreads(d, { sources: [A], target: B }); settleMerged(d); }, s.env);
  assert.equal(listTasks(s.data(), {}).find(t => t.id === B).autopilot, true); // the round's to-dos are on B now
  mutate(d => { unmergeThread(d, A); settleMerged(d); }, s.env);
  assert.equal(s.data().threads[A].autopilot.session, 's1');
  assert.match(autopilotStop({ session_id: 's1' }, s.env), /line "LineA".*next: A todo/);
  // a reply that quotes another session's round, and names a waiting line, lights neither
  const [X, Y] = mutate(d => { const x = createThread(d, { name: 'X' }), y = createThread(d, { name: 'Y' }); x.autopilot = { at: now }; y.autopilot = { at: now };
    addCommit(d, { thread: x.id, kind: 'note', title: 'Look', body: `Quoting what the page sent:\nAutopilot (beta) on the Trace Canvas line "X" (thread ${x.id}): go\nand line Y (${y.id}) is waiting`, extra: { to: 'sR-session' } }); return [x.id, y.id]; }, s.env);
  handedStop({ session_id: 'sR-session' }, s.env);
  assert.deepEqual([s.data().threads[X].autopilot.session, s.data().threads[Y].autopilot.session], [undefined, undefined]);
});

test('turned off on the line it was merged into, a lit round stops and its session is held', async () => {
  const { stopAutopilot, mergeThreads, listTasks } = await import('../src/ops.mjs');
  const { settleMerged } = await import('../src/store.mjs');
  const s = sandbox(), now = Date.now();
  const [A, B] = mutate(d => { const a = createThread(d, { name: 'LineA' }), b = createThread(d, { name: 'LineB' }); a.autopilot = { at: now - 9e4, session: 'sess-ap', on: now - 6e4 }; addCommit(d, { thread: a.id, kind: 'task', title: 'A todo' }); return [a.id, b.id]; }, s.env);
  mutate(d => { mergeThreads(d, { sources: [A], target: B }); settleMerged(d); }, s.env);
  mutate(d => stopAutopilot(d, { thread: B }), s.env);
  const d = s.data();
  assert.equal(d.threads[A].autopilot, undefined);
  assert.equal(d.threads[A].apStopped.session, 'sess-ap');
  assert.equal(listTasks(d, {}).find(x => x.id === B).autopilot, undefined);
});
