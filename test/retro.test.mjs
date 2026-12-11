import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyData, addCommit, createThread } from '../src/store.mjs';
import { applyRetro, linePrompts, retroRecord, runRetro, sessionPrompts } from '../src/retro.mjs';
import { encodeProjectDir } from '../src/transcript.mjs';

const jl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const at = m => new Date(Date.UTC(2026, 9, 27, 10, m)).toISOString();

// A line with one Claude Code session and one Codex session, in a temp home.
function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-retro-'));
  const proj = path.join(tmp, 'proj'), claudeDir = path.join(tmp, 'claude'), codexDir = path.join(tmp, 'codex');
  fs.mkdirSync(proj);
  const cdir = path.join(claudeDir, 'projects', encodeProjectDir(proj));
  fs.mkdirSync(cdir, { recursive: true });
  const reply = (id, m, usage) => ({ type: 'assistant', timestamp: at(m), message: { id, role: 'assistant', content: [{ type: 'text', text: 'done' }], usage } });
  fs.writeFileSync(path.join(cdir, 's1.jsonl'), jl([
    { type: 'user', timestamp: at(0), sessionId: 's1', cwd: proj, message: { role: 'user', content: 'Change the commit message format' } },
    reply('m1', 1, { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 50 }),
    reply('m1', 1, { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 50 }), // same reply, another block: counted once
    { type: 'user', timestamp: at(3), message: { role: 'user', content: '不对，不是这个格式' } },
    reply('m2', 4, { input_tokens: 5, cache_creation_input_tokens: 200, output_tokens: 20 }),
    { type: 'user', timestamp: at(5), message: { role: 'user', content: 'Use type: subject, lower case, no period' } },
    reply('m3', 6, { input_tokens: 5, output_tokens: 10 }),
    { type: 'user', timestamp: at(9 * 60), message: { role: 'user', content: 'Still wrong, the scope goes in brackets' } }, // the next morning
  ]));
  const cx = path.join(codexDir, 'sessions', '2026', '10', '27');
  fs.mkdirSync(cx, { recursive: true });
  const user = (m, text) => ({ timestamp: at(m), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const tokens = (m, n) => ({ timestamp: at(m), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: n } } } });
  fs.writeFileSync(path.join(cx, 'rollout-2026-10-27T10-00-00-c1.jsonl'), jl([
    user(20, 'Add a dark theme'),
    user(20, '# AGENTS.md instructions\n<INSTRUCTIONS>…'), // the app's, after the person's message
    tokens(21, 3000), tokens(22, 4000),
  ]));
  const d = emptyData();
  const th = createThread(d, { name: 'Tooling' });
  d.sessions.s1 = { id: 's1', thread: th.id, agent: 'Claude Code', cwd: proj, last: 1 };
  d.sessions.c1 = { id: 'c1', thread: th.id, agent: 'Codex', cwd: proj, last: 2 };
  const todo = addCommit(d, { thread: th.id, kind: 'task', title: 'Dark theme' });
  const env = { ...process.env, CLAUDE_PROJECTS_DIR: path.join(claudeDir, 'projects'), CODEX_HOME: codexDir, CLAUDE_CONFIG_DIR: claudeDir, PATH: '/usr/bin:/bin' };
  return { d, th, todo, proj, claudeDir, env };
}

test('a line\'s messages come from its Claude Code and Codex sessions, with the tokens each one cost', () => {
  const { d, th, env } = setup();
  const ps = linePrompts(d, th.id, env);
  assert.deepEqual(ps.map(p => [p.i, p.session, p.text.slice(0, 16), p.tokens]), [
    [1, 's1', 'Change the commi', 1060],
    [2, 's1', '不对，不是这个格式', 225],
    [3, 's1', 'Use type: subjec', 15],
    [4, 'c1', 'Add a dark theme', 7000],
    [5, 's1', 'Still wrong, the', 0],
  ]);
});

test('retro ranks work by rounds per difficulty, counts time, tokens and corrections, and writes only what is applied', async () => {
  const { d, th, todo, proj, claudeDir, env } = setup();
  let asked = '';
  const ask = async prompt => {
    asked = prompt;
    return 'Here you go:\n' + JSON.stringify({ items: [
      { title: 'Dark theme', todo: todo.id, messages: [4], difficulty: 4 },
      { title: 'Commit message format', todo: null, messages: [1, 2, 3, 5, 99], difficulty: 1, stuck: 'No example of the format', clear: 'Use type: subject, lower case, no period', rule: 'Ask for an example before changing a format', layer: 'project' },
    ] });
  };
  const res = await runRetro(d, th.id, { ask, lang: 'en', env });
  assert.match(asked, /\[2\] .* s1: 不对，不是这个格式/);
  assert.match(asked, new RegExp(`\\[${todo.id}\\] Dark theme`));
  assert.deepEqual(res.items.map(r => [r.title, r.rounds, r.minutes, r.tokens, r.corrections, r.sessions, r.score]), [
    ['Commit message format', 4, 35, 1300, 2, 1, 4], // 3 + 2 + 30 (a night away counts 30 minutes)
    ['Dark theme', 1, 0, 7000, 0, 1, 0.3],
  ]);
  const c = retroRecord(d, th.id, res, 'en');
  assert.match(c.title, /2 pieces of work; the most back-and-forth was "Commit message format" \(4 rounds\)/);
  assert.equal(Object.values(d.commits).filter(x => x.thread === th.id).length, 2); // the to-do and the note: nothing else yet

  assert.throws(() => applyRetro(d, { record: c.id, n: 2 }, env), /No suggested rule 2/);
  const w = applyRetro(d, { record: c.id, n: 1 }, env);
  assert.equal(w.layer, 'project');
  for (const f of ['CLAUDE.md', 'AGENTS.md']) assert.equal(fs.readFileSync(path.join(proj, f), 'utf8'), '## Rules from retros\n\n- Ask for an example before changing a format\n');
  applyRetro(d, { record: c.id, n: 1 }, env); // the same rule twice stays once
  assert.equal(fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8').split('- Ask').length, 2);
  assert.equal(d.commits[c.id].retro.items[0].applied, 'project');

  applyRetro(d, { record: c.id, n: 1, layer: 'line' }, env);
  assert.ok(Object.values(d.commits).some(x => x.kind === 'decision' && x.title === 'Ask for an example before changing a format'));
  applyRetro(d, { record: c.id, n: 1, layer: 'memory' }, env); // no theatrum on this PATH: the agents' user-wide rules
  assert.match(fs.readFileSync(path.join(claudeDir, 'CLAUDE.md'), 'utf8'), /- Ask for an example/);
});

test('a CLAUDE.md that imports AGENTS.md gets the rule once, through AGENTS.md', async () => {
  const { d, th, proj, env } = setup();
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '@AGENTS.md\n');
  fs.writeFileSync(path.join(proj, 'AGENTS.md'), '# Project\n\nBuild with make.\n');
  const res = await runRetro(d, th.id, { lang: 'en', env, ask: async () => '{"items":[{"title":"x","messages":[1,2,3,5],"difficulty":2,"rule":"Run make test first","layer":"project"}]}' });
  applyRetro(d, { record: retroRecord(d, th.id, res, 'en').id, n: 1 }, env);
  assert.equal(fs.readFileSync(path.join(proj, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  assert.equal(fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8'), '# Project\n\nBuild with make.\n\n## Rules from retros\n\n- Run make test first\n');
});

test('Trace Canvas\'s share of a session: its text is re-read by every later call, until a compaction', async () => {
  const { canvasTokens } = await import('../src/transcript.mjs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tok-')), 's.jsonl');
  const call = (id, usage, content = []) => ({ type: 'assistant', message: { id, role: 'assistant', content, usage } });
  fs.writeFileSync(file, jl([
    { type: 'attachment', attachment: { type: 'hook_additional_context', content: ['Trace Canvas: ' + 'x'.repeat(21)] } }, // 35 chars: 10 tokens
    call('m1', { input_tokens: 100, output_tokens: 10 }),
    call('m2', { input_tokens: 120, output_tokens: 5 }, [{ type: 'tool_use', id: 't1', name: 'mcp__trace-canvas__trace_tasks', input: { x: 1 } }]), // {"x":1}: 2
    call('m2', { input_tokens: 120, output_tokens: 5 }),
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'abcdefghijklmn' }] } }, // 4
    call('m3', { cache_read_input_tokens: 200, output_tokens: 5 }),
    { type: 'system', subtype: 'compact_boundary' },
    call('m4', { input_tokens: 50 }),
  ]));
  assert.deepEqual(canvasTokens(file), { calls: 4, total: 490, reread: 10 + 12 + 16, notes: 1, noteTokens: 10, toolTokens: 6 });
});

test('retro reads the sessions that logged on a line from their own line when it has none, and another machine\'s over ssh', async () => {
  const { d, env: base } = setup(), env = { ...base, TRACE_CANVAS_MACHINE: 'here' };
  const ops = createThread(d, { name: 'Ops' }), other = createThread(d, { name: 'Elsewhere' });
  d.sessions.s1.thread = other.id; // s1 works on another line and logged a result on Ops
  addCommit(d, { thread: ops.id, kind: 'agent', title: 'Disk cleaned', ts: 5, extra: { fromSession: 's1' } });
  assert.deepEqual(linePrompts(d, ops.id, env).map(p => p.session), ['s1', 's1', 's1', 's1']);
  // A session that ran on another machine is read there; what comes back is analysed with the rest.
  const far = createThread(d, { name: 'Far' });
  d.sessions.r9 = { id: 'r9', thread: far.id, agent: 'Claude Code', machine: 'lab', last: 3 };
  const asked = [];
  const fetchAway = (m, ids) => { asked.push([m, ids]); return { prompts: [{ ts: 1, text: 'Tune the PID gains', tokens: 10, session: 'r9' }] }; };
  assert.deepEqual(linePrompts(d, far.id, env, { fetchAway }).map(p => [p.i, p.text]), [[1, 'Tune the PID gains']]);
  assert.deepEqual(asked, [['lab', ['r9']]]);
  // Nothing to read says why: no session at all, or which machine could not be read.
  const empty = createThread(d, { name: 'Commits only' });
  await assert.rejects(runRetro(d, empty.id, { env, ask: async () => '' }), /no session ran on it, and none logged anything on it/);
  await assert.rejects(runRetro(d, far.id, { env, ask: async () => '', fetchAway: () => ({ error: 'ssh: connect to host lab: timed out' }) }), /None of this line's 1 session could be read: 1 on lab: ssh: connect to host lab: timed out/);
});

test('a retro reads from where the last one ended up to now by default, or the range asked for', async () => {
  const { d, th, env } = setup();
  const all = linePrompts(d, th.id, env);
  const asked = [];
  const ask = async p => { asked.push(p); return JSON.stringify({ items: [{ title: 'x', messages: [1], difficulty: 1 }] }); };
  const first = await runRetro(d, th.id, { env, ask, lang: 'en' });
  assert.deepEqual([first.since, first.until, first.prompts], [0, all.at(-1).ts, all.length]);
  retroRecord(d, th.id, first, 'en');
  // Nothing new since: says so, with the range it looked at.
  await assert.rejects(runRetro(d, th.id, { env, ask, lang: 'en' }), /Nothing in this range: none of the line's 5 messages is after .* \(where the last retro ended\); pick a wider range/);
  // A range asked for: only the messages inside it.
  const part = await runRetro(d, th.id, { env, ask, lang: 'en', since: all[1].ts, until: all[3].ts });
  assert.deepEqual([part.prompts, part.since, part.until], [2, all[1].ts, all[3].ts]);
  assert.equal(retroRecord(d, th.id, part, 'en').retro.until, all[3].ts);
  // Everything again: since 0.
  assert.equal((await runRetro(d, th.id, { env, ask, lang: 'en', since: 0 })).prompts, all.length);
});

test('an agent that exits without reading a long prompt is an error, not the end of the server; odd answers and repeats do no harm', async () => {
  const { askAgent, rankRetro } = await import('../src/retro.mjs');
  const { precedents } = await import('../src/precedents.mjs');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ask-'));
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(askAgent('x'.repeat(400000), { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } }), /exited with 1/);
  // the model's answer with text where a list goes
  assert.doesNotThrow(() => rankRetro([{ i: 1, ts: 1 }], [{ title: 'a', messages: '1,2' }, 'x', null]));
  assert.deepEqual(rankRetro([], { items: 1 }), []);
  // a rule applied to the line twice is one decision
  const d = emptyData(), th = createThread(d, { name: 'L' });
  const c = addCommit(d, { thread: th.id, kind: 'note', title: 'Retro', extra: { retro: { items: [{ rule: 'Ask first', layer: 'line' }] } } });
  applyRetro(d, { record: c.id, n: 1, layer: 'line' }); applyRetro(d, { record: c.id, n: 1, layer: 'line' });
  assert.equal(Object.values(d.commits).filter(x => x.kind === 'decision' && x.title === 'Ask first').length, 1);
  // a negative limit is not "all but one"
  for (let i = 0; i < 5; i++) addCommit(d, { thread: th.id, kind: 'decision', title: `Ask first ${i}` });
  assert.ok(precedents(d, 'ask', { limit: -1 }).length <= 1);
});

test('a retro rule for a line whose folder is the home folder is not written into the home folder\'s AGENTS.md and CLAUDE.md', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-retro-home-')), HOME = process.env.HOME;
  fs.writeFileSync(path.join(fake, 'AGENTS.md'), '# every project\n');
  process.env.HOME = fake; // never the real one, even if this fails
  try {
    const d = { threads: { t1: { id: 't1', name: 'errands', note: fake } }, commits: {}, edges: {}, sessions: { s1: { id: 's1', thread: 't1', cwd: fake } } };
    d.commits.r = { id: 'r', thread: 't1', kind: 'note', title: 'Retro', ts: 1, retro: { items: [{ title: 'x', rule: 'Ask first', layer: 'project' }] } };
    assert.throws(() => applyRetro(d, { record: 'r', n: 1 }, { ...process.env, HOME: fake }), /no project folder on this machine: apply the rule to the line, or to long-term memory/);
    assert.equal(fs.readFileSync(path.join(fake, 'AGENTS.md'), 'utf8'), '# every project\n');
    assert.ok(!fs.existsSync(path.join(fake, 'CLAUDE.md')));
    // A link to the home folder, and HOME with a trailing slash, are the home folder too.
    const link = path.join(path.dirname(fake), path.basename(fake) + '-link'); fs.symlinkSync(fake, link);
    d.threads.t1.note = link; d.sessions.s1.cwd = link;
    assert.throws(() => applyRetro(d, { record: 'r', n: 1 }, process.env), /no project folder/);
    process.env.HOME = fake + '/'; d.threads.t1.note = fake;
    assert.throws(() => applyRetro(d, { record: 'r', n: 1 }, process.env), /no project folder/);
    // The line's own folder is the home folder: not another project one of its sessions once ran in.
    const other = path.join(fake, 'other'); fs.mkdirSync(other); d.sessions.s2 = { id: 's2', thread: 't1', cwd: other };
    assert.throws(() => applyRetro(d, { record: 'r', n: 1 }, process.env), /no project folder/);
    assert.deepEqual(fs.readdirSync(other), []);
    assert.equal(fs.readFileSync(path.join(fake, 'AGENTS.md'), 'utf8'), '# every project\n');
    assert.ok(!fs.existsSync(path.join(fake, 'CLAUDE.md')));
  } finally { process.env.HOME = HOME; }
});

test('retro reads Antigravity (agy) and Grok Build sessions, and says which agent it cannot read yet rather than "not there"', async () => {
  const { d, th, env } = setup();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-retro-home-'));
  const logs = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'a1', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const input = (m, text) => ({ step_index: m, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: at(m), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>` });
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), jl([
    input(30, 'Make the hero image bigger'),
    { source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: at(31), content: 'Done' },
    input(32, '不对，还是太小'),
  ]) + '{"type":"USER_INPUT","cut'); // a line still being written
  const gdir = path.join(home, '.grok', 'sessions', '%2Fproj');
  fs.mkdirSync(path.join(gdir, 'g1'), { recursive: true });
  fs.writeFileSync(path.join(gdir, 'prompt_history.jsonl'), jl([
    { timestamp: at(40), session_id: 'g1', prompt: 'Add a photo wall' },
    { timestamp: at(41), session_id: 'other', prompt: 'not this session' },
  ]));
  d.sessions = { a1: { id: 'a1', thread: th.id, agent: 'Antigravity', last: 3 }, g1: { id: 'g1', thread: th.id, agent: 'Grok Build', last: 4 } };
  const henv = { ...env, HOME: home };
  assert.deepEqual(linePrompts(d, th.id, henv).map(p => [p.session, p.text, p.tokens]), [
    ['a1', 'Make the hero image bigger', 0], ['a1', '不对，还是太小', 0], ['g1', 'Add a photo wall', 0],
  ]);
  // Not known which agent (another machine asking): every reader is tried.
  assert.deepEqual(sessionPrompts([{ id: 'g1', agent: '' }], henv).map(p => p.text), ['Add a photo wall']);

  // A Gemini CLI session: no reader yet, said so; an agy session whose log is gone: "not there any more".
  d.sessions = { x1: { id: 'x1', thread: th.id, agent: 'Gemini CLI', last: 5 }, a2: { id: 'a2', thread: th.id, agent: 'Antigravity', last: 6 } };
  await assert.rejects(runRetro(d, th.id, { ask: async () => '{}', env: henv }),
    /could be read: 1: retro cannot read Gemini CLI sessions yet; 1 on this machine: their transcripts are not there any more/);
});
