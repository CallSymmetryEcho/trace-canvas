import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { focusScript, focusTab, normalize, terminalScript } from '../src/agents.mjs';
import { handleHook, handedThread, sessionStartContext, sessionThread } from '../src/hook.mjs';
import { listLive, readLive, terminalOf, updateLive } from '../src/live.mjs';
import { codexHooks, codexWritable, install, installAgy } from '../src/install.mjs';
import { handTo, listTasks } from '../src/ops.mjs';
import { addCommit, createThread, emptyData, mutate, readData } from '../src/store.mjs';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-agents-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_DESKTOP_DIR: path.join(root, 'desktop'), TRACE_CANVAS_MAP: '' };
  delete env.TRACE_CANVAS_DISABLE; delete env.TRACE_CANVAS_THREAD;
  const repo = path.join(root, 'tripsplit');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repo, 'a.md'), 'x'); git('add', '.'); git('commit', '-q', '-m', 'init');
  return { root, env, repo };
}

test('Codex and Gemini payloads become the shape the hook reads', () => {
  assert.deepEqual(normalize('codex', { hook_event_name: 'PermissionRequest', tool_name: 'shell' }).notification_type, 'permission_prompt');
  assert.equal(normalize('codex', { hook_event_name: 'PermissionRequest' }).hook_event_name, 'Notification');
  assert.equal(normalize('codex', { hook_event_name: 'Interrupt' }).hook_event_name, 'Stop');
  const shell = normalize('codex', { hook_event_name: 'PostToolUse', tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'git commit -m "x"'] }, tool_response: '[main 1a2b3c4] x' });
  assert.deepEqual([shell.tool_name, shell.tool_input.command, shell.tool_response.stdout], ['Bash', 'git commit -m "x"', '[main 1a2b3c4] x']);
  const patch = normalize('codex', { hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: ['apply_patch', '*** Begin Patch\n*** Update File: src/a.js\n@@\n*** Add File: docs/b.md\n*** End Patch'] } });
  assert.deepEqual([patch.tool_name, patch.tool_input.files], ['Edit', ['src/a.js', 'docs/b.md']]);
  assert.equal(normalize('gemini', { hook_event_name: 'BeforeAgent', prompt: 'Fix the OCR' }).hook_event_name, 'UserPromptSubmit');
  const after = normalize('gemini', { hook_event_name: 'AfterAgent', prompt_response: 'Done. 94% now.' });
  assert.deepEqual([after.hook_event_name, after.last_assistant_message], ['Stop', 'Done. 94% now.']);
  const write = normalize('gemini', { hook_event_name: 'AfterTool', tool_name: 'write_file', tool_input: { file_path: '/x/notes.md', content: 'y' } });
  assert.deepEqual([write.tool_name, write.tool_input.file_path], ['Edit', '/x/notes.md']);
  assert.equal(normalize('gemini', { hook_event_name: 'Notification', notification_type: 'ToolPermission' }).notification_type, 'permission_prompt');
  assert.equal(normalize('claude', { hook_event_name: 'Stop' })._agent, 'claude');
});

test('a Codex session is recorded as Codex, with its own resume command and a "needs you" state', () => {
  const s = sandbox();
  const fire = (ev, extra = {}) => handleHook(normalize('codex', { session_id: 'cx1', cwd: s.repo, transcript_path: path.join(s.root, 'cx1.jsonl'), hook_event_name: ev, ...extra }), s.env);
  fire('SessionStart', { source: 'startup' });
  fire('UserPromptSubmit', { prompt: 'Add a CSV export', turn_id: 't1' });
  fire('PreToolUse', { tool_name: 'shell', tool_use_id: 'u1', tool_input: { command: ['bash', '-lc', 'git commit -am "CSV export"'] } });
  fire('PermissionRequest', { tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'git push'] } });
  let live = readLive('cx1', s.env);
  assert.deepEqual([live.agent, live.agentKey, live.resume, live.status], ['Codex', 'codex', 'codex resume cx1', 'waiting']);
  fire('PostToolUse', { tool_name: 'apply_patch', tool_use_id: 'u2', tool_input: { command: ['apply_patch', '*** Begin Patch\n*** Add File: export.js\n*** End Patch'] } });
  fire('PostToolUse', { tool_name: 'shell', tool_use_id: 'u3', tool_input: { command: ['bash', '-lc', 'git commit -am "CSV export"'] }, tool_response: '[main 9f8e7d6] CSV export\n 1 file changed' });
  fs.writeFileSync(path.join(s.repo, 'export.js'), 'export {};'); // what the patch added
  fire('Stop', { last_assistant_message: 'Added the CSV export.' });
  const cs = Object.values(readData(s.env).commits).sort((a, b) => a.ts - b.ts);
  assert.deepEqual(cs.map(c => [c.title, c.agent]), [
    ['Add a CSV export', 'Codex'], ['Commit 9f8e7d6: CSV export', 'Codex'], ['Added the CSV export.', 'Codex'],
  ]);
  assert.deepEqual(cs[2].files, ['export.js']);
  assert.deepEqual(cs[0].links, ['codex resume cx1']);
});

test('a real Codex 0.164 session replays into the right records (test/fixtures/codex/session.jsonl)', () => {
  const s = sandbox();
  const lines = fs.readFileSync(new URL('./fixtures/codex/session.jsonl', import.meta.url), 'utf8').trim().split('\n');
  let waiting;
  fs.writeFileSync(path.join(s.repo, 'notes.md'), '# notes'); // what its apply_patch wrote
  for (const l of lines) {
    const p = normalize('codex', JSON.parse(l.replaceAll('/work/codex-probe', s.repo)));
    handleHook(p, s.env);
    if (p.notification_type === 'permission_prompt') waiting = readLive(p.session_id, s.env).status;
  }
  const cs = Object.values(readData(s.env).commits).sort((a, b) => a.ts - b.ts);
  assert.deepEqual(cs.map(c => c.kind), ['task', 'agent', 'agent', 'note']);
  assert.equal(cs[1].title, 'Commit eac5d74: Second line'); // the failed first try (index.lock) left nothing
  assert.deepEqual(cs[2].files, ['notes.md']); // from apply_patch
  assert.ok(cs.every(c => c.agent === 'Codex') && cs[0].links[0].startsWith('codex resume '));
  assert.equal(waiting, 'waiting');
  assert.equal(readLive(JSON.parse(lines[0]).session_id, s.env), null); // SessionEnd clears it
});

test('setup puts the data folder on the Codex sandbox writable list, once, wherever the table is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-toml-')), f = path.join(dir, 'config.toml');
  fs.writeFileSync(f, 'model = "x"\n\n[projects."/a"]\ntrust_level = "trusted"\n');
  assert.equal(codexWritable(f, '/h/.trace-canvas'), true);
  assert.equal(codexWritable(f, '/h/.trace-canvas'), false);
  assert.ok(fs.readFileSync(f, 'utf8').endsWith('trust_level = "trusted"\n\n[sandbox_workspace_write]\nwritable_roots = ["/h/.trace-canvas"]\n'));
  fs.writeFileSync(f, '[sandbox_workspace_write]\nnetwork_access = true\n[x]\nwritable_roots = ["no"]\n');
  codexWritable(f, '/h');
  assert.equal(fs.readFileSync(f, 'utf8'), '[sandbox_workspace_write]\nwritable_roots = ["/h"]\nnetwork_access = true\n[x]\nwritable_roots = ["no"]\n');
  fs.writeFileSync(f, '[sandbox_workspace_write]\nwritable_roots = ["/data"]\n');
  codexWritable(f, '/h');
  assert.equal(fs.readFileSync(f, 'utf8'), '[sandbox_workspace_write]\nwritable_roots = ["/h", "/data"]\n');
  assert.ok(fs.existsSync(f + '.bak'));
});

test('an Antigravity (agy) session is recorded from its own payloads: the first PreInvocation is the prompt, later ones are not', () => {
  const s = sandbox(), at = { conversationId: 'ag1', cwd: s.repo, transcriptPath: path.join(s.root, 'ag1.jsonl'), lastUserInput: 'Add a CSV export' };
  const fire = (ev, extra = {}) => handleHook(normalize('agy', { ...at, hookEventName: ev, ...extra }, s.env), s.env);
  fire('SessionStart');
  fire('PreInvocation', { invocationNum: 0, initialNumSteps: 1 });
  const run = normalize('agy', { ...at, hookEventName: 'PreToolUse', toolCall: { id: 'c1', name: 'run_command', args: { CommandLine: 'git commit -am "CSV export"' } } }, s.env);
  assert.deepEqual([run.session_id, run.tool_name, run.tool_input.command], ['ag1', 'Bash', 'git commit -am "CSV export"']);
  const mcp = normalize('agy', { ...at, hookEventName: 'PreToolUse', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'trace-canvas', ToolName: 'trace_log', Arguments: {} } } }, s.env);
  assert.equal(mcp.tool_name, 'mcp__trace-canvas__trace_log'); // the Autopilot gate lets its own tools through
  fire('PostToolUse', { toolCall: { name: 'write_file', args: { Path: path.join(s.repo, 'export.js'), Content: 'x' } } });
  fire('PreInvocation', { invocationNum: 1, initialNumSteps: 3 });
  fs.writeFileSync(at.transcriptPath, [{ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Working on it.' }, { source: 'MODEL', type: 'GENERIC', content: 'tool output' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'The CSV export is in export.js. ' + 'It reads the rows from the table, quotes every field and writes a header line first.' }, { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [] }].map(e => JSON.stringify(e)).join('\n') + '\n');
  fire('Stop', { terminationReason: 'NO_TOOL_CALL' });
  const live = readLive('ag1', s.env);
  assert.deepEqual([live.agent, live.agentKey, live.resume], ['Antigravity', 'agy', 'agy --conversation ag1']);
  const cs = Object.values(readData(s.env).commits);
  assert.deepEqual(cs.filter(c => c.title === 'Add a CSV export').map(c => c.agent), ['Antigravity']); // once, not per model call
  // Its reply (read from the transcript) is the result of the to-do its prompt became, ticked for review; no card of its own.
  const todo = cs.find(c => c.title === 'Add a CSV export');
  assert.deepEqual([todo.done, todo.toReview, todo.doneBy, todo.result.slice(0, 31)], [true, true, 'Antigravity', 'The CSV export is in export.js.']);
  // A long reply: 1500 characters on the to-do, the whole of it in a .md file the to-do links.
  const long = 'Summary. ' + 'x'.repeat(3000);
  fire('PreInvocation', { invocationNum: 0, lastUserInput: 'Summarize the video in detail' });
  fs.appendFileSync(at.transcriptPath, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: long }) + '\n');
  fire('Stop', {});
  const sum = Object.values(readData(s.env).commits).find(c => c.title === 'Summarize the video in detail');
  assert.equal(sum.result.length, 1501);
  assert.ok(!Object.values(readData(s.env).commits).some(c => c.kind === 'agent' && c.title.startsWith('Summary.'))); // no card of its own
  // A later turn that only talked (a short reply, nothing changed) is conversation: no to-do.
  fire('PreInvocation', { invocationNum: 0, lastUserInput: 'Which browser are you using' });
  fs.appendFileSync(at.transcriptPath, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Chrome, not Edge. ' + 'x'.repeat(150) }) + '\n');
  fire('Stop', {});
  assert.ok(!Object.values(readData(s.env).commits).some(c => c.title === 'Which browser are you using'));
  assert.equal(fs.readFileSync(sum.links.find(l => l.endsWith('.md')), 'utf8').trim(), long);
  // Not kept: a turn that logged its result itself (trace_log), or a reply under 100 characters.
  fire('PreInvocation', { invocationNum: 0, lastUserInput: 'Log the summary yourself' });
  fire('PostToolUse', { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'trace-canvas', ToolName: 'trace_log', Arguments: {} } } }, s.env);
  fs.appendFileSync(at.transcriptPath, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Logged. ' + 'y'.repeat(200) }) + '\n');
  fire('Stop', {});
  fire('PreInvocation', { invocationNum: 0, lastUserInput: 'What time is it there?' });
  fs.appendFileSync(at.transcriptPath, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Noon.' }) + '\n');
  fire('Stop', {});
  const after = Object.values(readData(s.env).commits);
  assert.ok(!after.some(c => (c.title === 'Log the summary yourself' || c.title === 'What time is it there?') && c.result));
});

test('an agy subagent is its session\'s subagent: no session, no records and no context of its own', () => {
  const s = sandbox(), at = { conversationId: 'par', cwd: s.repo, transcriptPath: path.join(s.root, 'par.jsonl'), lastUserInput: 'Grade the batches' };
  const fire = (id, ev, extra = {}) => { const input = normalize('agy', { ...at, conversationId: id, transcriptPath: path.join(s.root, `${id}.jsonl`), hookEventName: ev, ...extra }, s.env); handleHook(input, s.env); return input; };
  fire('par', 'SessionStart');
  fire('par', 'PreInvocation', { invocationNum: 0 });
  fire('par', 'PreToolUse', { toolCall: { name: 'invoke_subagent', args: { Prompt: 'Grade batch 1' } } });
  const before = Object.keys(readData(s.env).commits).length;
  assert.deepEqual([fire('sub1', 'SessionStart').hook_event_name, fire('sub1', 'PreToolUse', { toolCall: { name: 'read_file', args: {} } }).session_id], ['SubagentStart', 'par']);
  fire('par', 'PostToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }); // the parent has moved on: sub1 is still known
  fs.writeFileSync(path.join(s.root, 'sub1.jsonl'), JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Batch 1 is graded.' }) + '\n');
  assert.equal(fire('sub1', 'Stop').hook_event_name, 'SubagentStop');
  // One that starts after the parent left invoke_subagent: its transcript begins without a person's message.
  fs.writeFileSync(path.join(s.root, 'sub2.jsonl'), JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: 'x' }) + '\n');
  assert.equal(fire('sub2', 'PreInvocation', { invocationNum: 0 }).agent_id, 'sub2');
  const live = listLive(s.env);
  assert.deepEqual(live.map(x => x.id), ['par']);
  assert.deepEqual(live[0].agents.map(a => [a.id, a.status, a.last || '']).sort(), [['sub1', 'done', 'Batch 1 is graded.'], ['sub2', 'running', '']]);
  assert.equal(Object.keys(readData(s.env).commits).length, before);
  // A second conversation of the person's own (its transcript starts with their message) stays a session.
  fs.writeFileSync(path.join(s.root, 'own.jsonl'), JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' }) + '\n');
  assert.equal(fire('own', 'PreInvocation', { invocationNum: 0 }).session_id, 'own');
});

test('agy hooks are one named hook in its hooks.json, others kept, and installing twice changes nothing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-agy-')), 'hooks.json');
  fs.writeFileSync(file, JSON.stringify({ 'lint-checker': { PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }] } }));
  const cmd = 'node "/x/trace-canvas.mjs" hook --agent agy';
  installAgy(file, cmd); const once = fs.readFileSync(file, 'utf8'); installAgy(file, cmd);
  assert.equal(fs.readFileSync(file, 'utf8'), once);
  const h = JSON.parse(once);
  assert.equal(h['lint-checker'].PostToolUse[0].hooks[0].command, './lint.sh');
  assert.equal(h['trace-canvas'].SessionStart[0].command, cmd); // flat events list handlers directly
  assert.equal(h['trace-canvas'].PreToolUse[0].matcher, '*');
});

test('Codex hooks go after everyone else\'s, in seconds, and installing twice changes nothing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-')), 'hooks.json');
  const theirs = { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: '/usr/local/bin/vibe-island hook', timeout: 5 }] }], SessionStart: [{ hooks: [{ type: 'command', command: 'theatrum-session-context', timeout: 5 }] }] } };
  fs.writeFileSync(file, JSON.stringify(theirs));
  const cmd = 'node "/x/trace-canvas.mjs" hook --agent codex';
  install(file, cmd, codexHooks(cmd));
  const once = fs.readFileSync(file, 'utf8');
  install(file, cmd, codexHooks(cmd));
  assert.equal(fs.readFileSync(file, 'utf8'), once);
  const h = JSON.parse(once).hooks;
  assert.equal(h.PreToolUse[0].hooks[0].command, '/usr/local/bin/vibe-island hook'); // theirs keep their place
  assert.equal(h.PreToolUse[1].hooks[0].command, cmd);
  assert.equal(h.SessionStart[1].hooks[0].timeout, 10);
  assert.ok(h.PermissionRequest && !h.Notification && !JSON.stringify(h).includes('"async"'));
});

test('to-dos are assigned to an agent and handed over with a command that starts it on the line', () => {
  const d = emptyData();
  const th = createThread(d, { name: 'tripsplit', key: 'tripsplit', note: os.tmpdir() });
  addCommit(d, { thread: th.id, kind: 'task', title: 'Add a CSV export', ts: 1 });
  addCommit(d, { thread: th.id, kind: 'task', title: 'Dark mode', ts: 2, extra: { assignee: 'gemini' } });
  const r = handTo(d, { ref: 'CSV export', to: 'codex' }, { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-hand-')) });
  assert.equal(r.todo.assignee, 'codex');
  assert.ok(r.command.startsWith(`cd '${os.tmpdir()}' && TRACE_CANVAS_THREAD=${th.id} TRACE_CANVAS_TODO=${r.todo.id} codex '`)); // the one to-do, for the start hook
  assert.ok(r.command.includes('trace_bind') && /for one to-do: Add a CSV export \[\w+\]\. .*trace_tasks \(ids \["\w+"\]\).*The other to-dos on the line are not part of this hand-over\./.test(r.command) && !r.command.includes('mine: true')); // the to-do the person picked, not the line's list
  assert.ok(handTo(d, { ref: th.id, to: 'codex' }, process.env).command.includes('trace_tasks with mine: true'));
  assert.deepEqual(listTasks(d, { assignee: 'codex' })[0].tasks.map(t => t.title), ['Add a CSV export']);
  assert.deepEqual(listTasks(d, { assignee: 'gemini' })[0].tasks.map(t => t.assignee), ['gemini']);
  assert.throws(() => handTo(d, { ref: 'Dark mode', to: 'copilot' }), /Hand to whom/);
});

test('▶ Start names the Remote Control session after the line, keeps the command on one line, and sees a session already there', () => {
  const d = emptyData(), env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-start-')) };
  const th = createThread(d, { name: "Bin's\nline", key: 'bins-line', note: os.tmpdir() });
  addCommit(d, { thread: th.id, kind: 'task', title: 'First\nthen second', ts: 1 });
  const r = handTo(d, { ref: th.id, to: 'claude', remote: true }, env);
  assert.ok(r.command.startsWith(`cd '${os.tmpdir()}' && TRACE_CANVAS_THREAD=${th.id} claude --remote-control='Bin'\\''s line' 'You are taking over`));
  assert.ok(!r.command.includes('\n') && r.command.includes('trace_read_thread'));
  assert.deepEqual(r.live, []);
  updateLive({ hook_event_name: 'UserPromptSubmit', session_id: 's-running', cwd: os.tmpdir() }, { env });
  d.sessions = { 's-running': { thread: th.id, bound: true } };
  assert.deepEqual(handTo(d, { ref: th.id, to: 'claude', remote: true }, env).live.map(s => s.id), ['s-running']);
  assert.ok(!handTo(d, { ref: th.id, to: 'codex', remote: true }, env).command.includes('--remote-control')); // Claude Code only
});

test('a new session is told its line, goal, its own to-dos and where things are on this machine', () => {
  const s = sandbox();
  const tid = mutate(d => {
    const th = createThread(d, { name: 'tripsplit · receipt-ocr' }); th.goal = 'Totals right on 95% of blurry receipts';
    addCommit(d, { thread: th.id, kind: 'task', title: 'Try a vision model', ts: 1, extra: { assignee: 'codex' } });
    addCommit(d, { thread: th.id, kind: 'task', title: 'Write the benchmark notes', ts: 2 });
    return th.id;
  }, s.env);
  // A tiny stand-in for the location map's where.py --json.
  const map = path.join(s.root, 'map'); fs.mkdirSync(path.join(map, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(map, 'tools', 'where.py'), `import json\nprint(json.dumps([{"id":"repo-tripsplit","title":"tripsplit","notes":"Heavy runs on bsuperstation","where":[{"host":"mac","role":"clone","path":"x","local":${JSON.stringify(s.repo)}}]}]))\n`);
  const env = { ...s.env, TRACE_CANVAS_THREAD: tid, TRACE_CANVAS_MAP: map };
  const ctx = sessionStartContext(normalize('codex', { session_id: 'cx2', cwd: s.repo, hook_event_name: 'SessionStart' }), env);
  assert.match(ctx, /line "tripsplit · receipt-ocr"/);
  assert.match(ctx, /Goal: Totals right on 95% of blurry receipts/);
  assert.match(ctx, /Open to-dos for you \(Codex\):\n- Try a vision model/);
  assert.match(ctx, /1 open to-do is not assigned/);
  assert.match(ctx, new RegExp(`tripsplit: clone ${s.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} — Heavy runs on bsuperstation`));
  assert.deepEqual(sessionThread(readData(s.env), { id: 'cx2' }, s.env), { threadId: tid, bound: true });
});

test('Open in Terminal runs the hand-off command in a new Terminal window, quoted for AppleScript', () => {
  const s = terminalScript(`cd '/x y' && TRACE_CANVAS_THREAD=t1 codex 'Say "hi" \\ then work'`);
  assert.equal(s, `tell application "Terminal"\n  do script "cd '/x y' && TRACE_CANVAS_THREAD=t1 codex 'Say \\"hi\\" \\\\ then work'"\n  activate\nend tell`);
});

test('Go to the terminal finds the Terminal or iTerm2 tab by its tty, and nothing else', () => {
  assert.match(focusScript({ tty: '/dev/ttys012', term: 'Apple_Terminal' }), /tell application "Terminal"[\s\S]*tty of t is "\/dev\/ttys012"[\s\S]*return "ok"/);
  assert.match(focusScript({ tty: '/dev/ttys004', term: 'iTerm.app' }), /tell application "iTerm2"[\s\S]*sessions of t/);
  assert.equal(focusScript({ tty: '/dev/ttys004', term: 'vscode' }), null);
  assert.equal(focusScript({ tty: '', term: 'Apple_Terminal' }), null);
  assert.equal(focusScript({ tty: '/dev/ttys1" & do shell script "x', term: 'Apple_Terminal' }), null);
  assert.equal(focusScript(), null);
});

test('Go to the terminal on Linux: the hook notes the GNOME Terminal or Konsole tab, selected over D-Bus and raised with wmctrl', async () => {
  const uuid = '992dd2f1-e588-4e20-ae74-a289d36308d8', screen = `/org/gnome/Terminal/screen/${uuid.replace(/-/g, '_')}`;
  const gnome = terminalOf({ GNOME_TERMINAL_SCREEN: screen }), konsole = terminalOf({ KONSOLE_DBUS_SERVICE: ':1.223', KONSOLE_DBUS_WINDOW: '/Windows/1', KONSOLE_DBUS_SESSION: '/Sessions/2' });
  assert.deepEqual([gnome.term, gnome.tab, konsole.term, konsole.tab], ['gnome-terminal', screen, 'konsole', ':1.223 /Windows/1 /Sessions/2']);
  assert.deepEqual([terminalOf({ TERM_PROGRAM: 'tmux', GNOME_TERMINAL_SCREEN: screen }).tab, terminalOf({}).tab], ['', '']); // tmux in it: not that tab
  // Stand-ins for gdbus and wmctrl that answer like the real ones (seen on KDE Plasma, X11) and log their arguments.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-focus-')), log = path.join(bin, 'log');
  fs.writeFileSync(path.join(bin, 'gdbus'), `#!/bin/sh\necho "gdbus $*" >> ${log}\ncase "$*" in\n  *GetResultMetas*${uuid}*) echo "([{'id': <'${uuid}'>, 'name': <''>}],)";;\n  *GetResultMetas*) echo "(@aa{sv} [],)";;\n  *"/Sessions/9 "*) exit 1;;\n  *winId*) echo "(int64 150994951,)";;\n  *) echo "()";;\nesac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'wmctrl'), `#!/bin/sh\necho "wmctrl $*" >> ${log}\n[ "$1" = -lx ] && printf '0x09a0000a  0 gnome-terminal-server.Gnome-terminal  host 终端\\n0x09000007  0 konsole.konsole  host zsh\\n'\nexit 0\n`, { mode: 0o755 });
  const PATH = process.env.PATH, calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(l => l.replace(/ --session --dest | --object-path | --method /g, ' '));
  process.env.PATH = `${bin}:${PATH}`;
  try {
    assert.equal(await focusTab(gnome), true);
    assert.deepEqual(calls(), [
      `gdbus call org.gnome.Terminal /org/gnome/Terminal/SearchProvider org.gnome.Shell.SearchProvider2.GetResultMetas ['${uuid}']`,
      `gdbus call org.gnome.Terminal /org/gnome/Terminal/SearchProvider org.gnome.Shell.SearchProvider2.ActivateResult ${uuid} [] 0`,
      'wmctrl -lx', 'wmctrl -i -a 0x09a0000a']);
    fs.rmSync(log);
    assert.equal(await focusTab({ term: 'gnome-terminal', tab: screen.replace('992d', '000d') }), false); // closed: nothing selected
    assert.equal(calls().length, 1);
    fs.rmSync(log);
    assert.equal(await focusTab(konsole), true);
    assert.deepEqual(calls(), ['gdbus call :1.223 /Sessions/2 org.kde.konsole.Session.title 0', 'gdbus call :1.223 /Windows/1 org.kde.konsole.Window.setCurrentSession 2',
      'gdbus call :1.223 /konsole/MainWindow_1 org.kde.KMainWindow.winId', 'wmctrl -i -a 0x9000007']);
    assert.equal(await focusTab({ term: 'konsole', tab: ':1.223 /Windows/1 /Sessions/9' }), false); // that tab is closed
    for (const tab of [':1.223 /Windows/1 /Sessions/2;x', 'x /Windows/1 /Sessions/2', screen + "'"]) assert.equal(await focusTab({ term: tab.startsWith('/') ? 'gnome-terminal' : 'konsole', tab }), false);
    assert.equal(await focusTab({ tty: '/dev/pts/2', term: '' }), false);
  } finally { process.env.PATH = PATH; }
});

test('a line handed by the environment binds a new session only: not a resumed one, and not under a shared daemon', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-handed-')), env = { ...process.env, TRACE_CANVAS_HOME: home };
  delete env.TRACE_CANVAS_DISABLE;
  const [mine, other] = mutate(d => [createThread(d, { name: 'Video ops' }).id, createThread(d, { name: 'Paper' }).id], env);
  // A session that already took a prompt on its line is resumed where another line's id is in the environment.
  mutate(d => { d.sessions.old = { id: 'old', thread: mine, prompted: true }; }, env);
  sessionStartContext({ session_id: 'old', cwd: home, hook_event_name: 'SessionStart' }, { ...env, TRACE_CANVAS_THREAD: other });
  assert.equal(readData(env).sessions.old.thread, mine);
  // A new one is bound by it.
  sessionStartContext({ session_id: 'new', cwd: home, hook_event_name: 'SessionStart' }, { ...env, TRACE_CANVAS_THREAD: other });
  assert.equal(readData(env).sessions.new.thread, other);
  // Under Codex's app-server daemon the variable is whoever started the daemon's.
  assert.equal(handedThread({ TRACE_CANVAS_THREAD: other }, () => true), '');
  assert.equal(handedThread({ TRACE_CANVAS_THREAD: other }, () => false), other);
});

test('an agent is started one way: without the caller\'s session variables, on the line it is meant for', async () => {
  const { spawnAgent } = await import('../src/agents.mjs'); // a research run's own line: test/research.test.mjs
  const caller = { PATH: '/bin', HOME: '/h', CLAUDECODE: '1', TMUX: '/tmp/tmux-1/default,1,0', TMUX_PANE: '%4', TRACE_CANVAS_THREAD: 'tcaller', CLAUDE_CONFIG_DIR: '/h/.c' };
  let got;
  spawnAgent('claude', ['-p'], { env: caller, extra: { TRACE_CANVAS_THREAD: 'tcard' }, cwd: '/x' }, (f, a, o) => { got = o; });
  assert.deepEqual(got, { cwd: '/x', env: { PATH: '/bin', HOME: '/h', CLAUDE_CONFIG_DIR: '/h/.c', TRACE_CANVAS_THREAD: 'tcard' } });
  const fsx = await import('node:fs');
  // Nothing in src starts claude, codex, gemini or agy round spawnAgent: not by name, and not from a file that writes their command lines.
  const src = new URL('../src/', import.meta.url), bad = [];
  for (const f of fsx.readdirSync(src).filter(f => f.endsWith('.mjs') && f !== 'agents.mjs')) {
    const text = fsx.readFileSync(new URL(f, src), 'utf8');
    text.split('\n').forEach((l, i) => {
      if (/\b(spawn|spawnSync|execFile|execFileSync)\(\s*'(claude|codex|gemini|agy)'/.test(l) && !/'--version'|\['mcp',|\['status'/.test(l)) bad.push(`${f}:${i + 1}`);
    });
    if (/'(claude|codex) (exec|-p)\b|\['-p',|\['exec',/.test(text) && /(?<![.\w])spawn\(/.test(text)) bad.push(`${f}: writes an agent's command line and calls spawn() itself`);
  }
  assert.deepEqual(bad, []);
});

test('a start says whether the program really started: not when it fails at once or dies within a second', async () => {
  const { startProbe, deliverRow } = await import('../src/agents.mjs');
  const sh = c => startProbe('/bin/sh', ['-c', c], {}, { wait: 600 });
  const bad = await sh('echo "cannot open display" >&2; exit 1');
  assert.deepEqual([bad.started, bad.why], [false, 'cannot open display']);
  assert.equal((await sh('sleep 3')).started, true);                    // a window that stays
  assert.equal((await sh('exit 0')).started, true);                     // a launcher that hands over and ends cleanly
  const died = await sh('sleep 0.2; exit 3');
  assert.deepEqual([died.started, died.why], [false, 'it ended at once with exit code 3']);
  assert.equal((await startProbe('/bin/sh', ['-c', 'exit 0'], {}, { wait: 600, stay: true })).started, false); // an agent that ends at once has not started
  const none = await startProbe('/no/such/program-xyz', [], {}, { wait: 600 });
  assert.equal(none.started, false); assert.match(none.why, /ENOENT/);
  // A row's result has the same shape whichever way it was started.
  assert.deepEqual(await deliverRow({ command: 'claude x', action: 'start' }, { open: async () => 'no display' }), { failed: 'no display', started: false, why: 'no display' });
  assert.deepEqual(await deliverRow({ command: 'claude x', action: 'start' }, { open: async () => null }), { failed: null, started: true, why: '' });
});

test('a line that keeps Q&A notes: talk that got a real answer goes into its file, one record on the line, no to-do', () => {
  const s = sandbox();
  const fire = (ev, extra = {}) => handleHook(normalize('codex', { session_id: 'cq1', cwd: s.repo, transcript_path: path.join(s.root, 'cq1.jsonl'), hook_event_name: ev, ...extra }), s.env);
  fire('SessionStart', { source: 'startup' });
  fire('UserPromptSubmit', { prompt: 'Read the paper', turn_id: 't1' });
  fire('Stop', { last_assistant_message: 'Read.' });
  const tid = readData(s.env).sessions.cq1.thread;
  mutate(d => { d.threads[tid].qa = true; }, s.env);
  const ask = (q, a) => { fire('UserPromptSubmit', { prompt: q, turn_id: q }); fire('Stop', { last_assistant_message: a }); };
  ask('Why does Ga-In make an ohmic contact?', 'It wets the oxide. ' + 'x'.repeat(400));
  ask('And copper tape?', 'It works too. ' + 'y'.repeat(1200)); // long enough to have been a to-do on another line
  ask('ok thanks', 'You are welcome.'); // too short: nowhere
  const d = readData(s.env), cs = Object.values(d.commits), rec = cs.find(c => c.qa);
  assert.deepEqual([rec.qa, rec.kind, cs.filter(c => c.qa).length], [2, 'note', 1]);
  assert.ok(!cs.some(c => c.kind === 'task' && /Ga-In|copper/.test(c.title)));
  const md = fs.readFileSync(rec.links[0], 'utf8');
  assert.ok(fs.realpathSync(rec.links[0]).startsWith(path.join(fs.realpathSync(s.repo), 'notes', 'qa-')) && /Ga-In make an ohmic[\s\S]*It wets the oxide[\s\S]*copper tape/.test(md) && !/ok thanks/.test(md));
});

// Grok Build 1.0.92, a real session recorded 2026-11-25 (test/fixtures/grok/session.jsonl; paths made generic). It runs
// Claude Code's own hook command, with no --agent: the phone showed its session as Claude Code, with `claude --resume`.
test('a Grok Build session, which runs Claude Code\'s hooks as they are, is Grok\'s: its name, resume command and files', async () => {
  const { execFileSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
  const { readData } = await import('../src/store.mjs');
  const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-grok-'))), work = path.join(root, 'demo');
  fs.mkdirSync(work); execFileSync('git', ['-C', work, 'init', '-q', '-b', 'main']); fs.writeFileSync(path.join(work, 'notes.txt'), 'ALPHA');
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(root, 'desk'), TRACE_CANVAS_MAP: '', TRACE_CANVAS_LANG: 'en' };
  for (const k of ['TRACE_CANVAS_THREAD', 'TRACE_CANVAS_TODO', 'TRACE_CANVAS_DISABLE', 'TRACE_CANVAS_AGENT', 'GROK_SESSION_ID']) delete env[k];
  const lines = fs.readFileSync(new URL('./fixtures/grok/session.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => l.replaceAll('/tmp/work/demo', work));
  for (const l of lines) execFileSync(process.execPath, [BIN, 'hook'], { input: l, env, encoding: 'utf8' }); // as ~/.claude/settings.json has it
  const d = readData(env), s = Object.values(d.sessions)[0], recs = Object.values(d.commits);
  assert.deepEqual([s.agent, s.agentKey, s.resume], ['Grok Build', 'grok', `grok -r ${s.id}`]);
  assert.ok(recs.every(c => c.agent === 'Grok Build'), JSON.stringify(recs.map(c => c.agent)));
  assert.deepEqual(recs.find(c => c.kind === 'agent').files, ['notes.txt']); // its `write` tool is an edit
  assert.equal(recs.filter(c => c.kind === 'note').length, 1); // the Stop it fires after SessionEnd is not a second ending
  // Claude Code's own payload is still Claude Code's, and a to-do can be handed to Grok.
  execFileSync(process.execPath, [BIN, 'hook'], { input: JSON.stringify({ session_id: 'cc1', cwd: work, hook_event_name: 'UserPromptSubmit', prompt: 'Add a title to the notes' }), env, encoding: 'utf8' });
  assert.equal(readData(env).sessions.cc1.agent, 'Claude Code');
  const t = createThread(d, { name: 'Notes', note: work }); addCommit(d, { thread: t.id, kind: 'task', title: 'Sort the notes' });
  assert.match(handTo(d, { ref: 'Sort the notes', to: 'grok' }, env).command, / grok 'You are taking over the Trace Canvas line "Notes"/);
});

test('the tool server started by a process named grok (no agent named in Claude\'s MCP config) logs as Grok Build', async () => {
  const { execFileSync } = await import('node:child_process'), { fileURLToPath } = await import('node:url');
  const { readData } = await import('../src/store.mjs');
  const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'trace-canvas.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-grokmcp-'))), sh = path.join(root, 'grok');
  fs.copyFileSync('/bin/sh', sh); fs.chmodSync(sh, 0o755); // a parent whose process name is grok
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(root, 'home'), TRACE_CANVAS_MAP: '' };
  for (const k of ['TRACE_CANVAS_THREAD', 'TRACE_CANVAS_TODO', 'TRACE_CANVAS_AGENT', 'GROK_SESSION_ID', 'CLAUDE_CODE_SESSION_ID']) delete env[k];
  const req = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'trace_log', arguments: { title: 'From Grok', kind: 'note' } } }].map(r => JSON.stringify(r)).join('\n') + '\n';
  execFileSync(sh, ['-c', '"$0" "$1" mcp; true', process.execPath, BIN], { input: req, env, encoding: 'utf8' }); // `; true` keeps the shell as the parent
  assert.equal(Object.values(readData(env).commits)[0].agent, 'Grok Build');
});
