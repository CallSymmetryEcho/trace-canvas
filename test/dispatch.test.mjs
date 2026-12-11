import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyData, addCommit, createThread, machineName } from '../src/store.mjs';
import { dispatch, listTasks } from '../src/ops.mjs';

test('dispatch hands each line\'s new to-dos to the agent working on it, and says how to wake it', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-dispatch-'));
  // The machine the records here say they are from.
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const now = Date.now(), live = path.join(tmp, 'home', 'live');
  fs.mkdirSync(live, { recursive: true });
  const running = (id, agent, agentKey, status) => fs.writeFileSync(path.join(live, `${id}.json`), JSON.stringify({ id, agent, agentKey, status, startedAt: now - 9e5, lastSeen: now, cwd: tmp }));
  const d = emptyData();
  const [thesis, promo, app, scripts, mine, videos, tools] = ['Thesis', 'Promo', 'App', 'Scripts', 'Mine', 'Videos', 'Tools'].map(name => createThread(d, { name }).id);
  const session = (id, thread, agent, ago) => { d.sessions[id] = { id, thread, agent, cwd: tmp, last: now - ago }; };
  // A to-do the person logged (on the page or the phone), or one an agent logged (from a session, if known).
  const todo = (thread, title, agent = '', fromSession) => addCommit(d, { thread, kind: 'task', title, agent, ts: now - 6e5, extra: fromSession ? { fromSession } : {} });

  // A stopped Claude Code session: what the person logged and what another session logged are new to it.
  session('s1', thesis, 'Claude Code', 7e6);
  todo(thesis, 'Its own to-do', 'Claude Code', 's1'); todo(thesis, 'An older agent to-do', 'Claude Code');
  const fig = todo(thesis, 'Redo figure 3'); todo(thesis, 'Cite the 2024 survey', 'Codex', 'c9');
  // No session yet: a new one.
  const cut = todo(promo, 'Cut a 30 s version');
  // A running Claude Code session gets a message; a working Codex one waits; a stopped Codex one is resumed.
  session('s3', app, 'Claude Code', 0); running('s3', 'Claude Code', 'claude', 'idle');
  todo(app, 'Fix the login bug');
  session('c1', scripts, 'Codex', 7e6);
  todo(scripts, 'Rename the build script');
  session('me', mine, 'Claude Code', 0); running('me', 'Claude Code', 'claude', 'working');
  todo(mine, 'Write the summary');
  // The line's agent is whoever last worked there: a session that sits on another line but logged here since.
  session('old', videos, 'Claude Code', 9e6);
  session('v', tools, 'Claude Code', 0);
  addCommit(d, { thread: videos, kind: 'agent', title: 'Video 21 is scheduled', agent: 'Claude Code', ts: now - 3e5, extra: { fromSession: 'v' } });
  todo(videos, 'Post the vertical cut');
  // Ending is not working there: the note the hooks write when an idle session ends does not make it the line's agent.
  addCommit(d, { thread: videos, kind: 'note', title: 'Session ended · 600 min · 1 prompt', agent: 'Claude Code', ts: now - 1e5, extra: { session: 'old' } });

  const rows = dispatch(d, { self: 'me' }, env);
  const by = Object.fromEntries(rows.map(r => [r.thread.name, r]));
  assert.deepEqual(rows.map(r => [r.thread.name, r.action, r.agent, r.session && r.session.id, r.todos.map(c => c.title)]).sort(), [
    ['App', 'message', 'claude', 's3', ['Fix the login bug']],
    ['Mine', 'self', 'claude', 'me', ['Write the summary']],
    ['Promo', 'start', 'claude', undefined, ['Cut a 30 s version']],
    ['Scripts', 'resume', 'codex', 'c1', ['Rename the build script']],
    ['Thesis', 'resume', 'claude', 's1', ['Redo figure 3', 'Cite the 2024 survey']],
    ['Videos', 'resume', 'claude', 'v', ['Post the vertical cut']],
  ]);
  assert.equal(by.Thesis.command, `cd '${tmp}' && claude --resume s1 --remote-control='Thesis' '${by.Thesis.prompt}'`);
  assert.deepEqual([by.Thesis.tmux.machine, by.Thesis.tmux.name, by.Thesis.tmux.cmd === by.Thesis.command], ['', 'tc-s1', true]); // here too: detached, in tmux
  assert.equal(by.Promo.tmux.name, `tc-${cut.id}`);
  // The message carries each to-do's id and the start of its title (40 characters): enough to start on without the
  // tools and for the person to read, never long enough to be cut in a terminal (f54d9ba, 621d513). The rest, and the
  // to-do's text (evidence, how to check), is read with trace_tasks (ids).
  assert.match(by.Thesis.prompt, new RegExp(`are yours: 1\\) Redo figure 3 \\[${fig.id}\\]; 2\\) Cite the 2024 survey \\[\\w+\\]\\. .*trace_tasks \\(ids: \\["${fig.id}",`));
  // After the new ones the agent goes on with the line's other written to-dos that are ready, and leaves the parked ones.
  assert.match(by.Thesis.prompt, new RegExp(`Then call trace_tasks with thread "${thesis}" for the other open to-dos .* Leave as it is a to-do that waits for the person, is to be discussed first, is shelved`));
  // A new session gets the same message as a resumed one (not the one-to-do hand-over), and the hooks bind it by it.
  assert.match(by.Promo.command, /claude --remote-control='Promo' 'New to-dos on the Trace Canvas line "Promo" \(thread \w+\) are yours: 1\) Cut a 30 s version \[/);
  const long = todo(promo, 'Check every figure caption against the journal style guide, panel by panel, and list each mismatch');
  const cutMsg = dispatch(d, { refs: [long.id], print: true }, env)[0];
  assert.ok(cutMsg.command.includes(`Check every figure caption against the j… [${long.id}]`) && !cutMsg.command.includes('panel by panel'));
  d.commits[long.id].done = true;
  d.commits[fig.id].body = 'Use the March data. '.repeat(200);
  const read = listTasks(d, { ids: [fig.id] });
  assert.deepEqual(read.map(r => [r.name, r.tasks.map(c => [c.title, c.body.length])]), [['Thesis', [['Redo figure 3', 4000]]]]);
  assert.match(by.Scripts.command, /&& codex resume c1 'New to-dos/);
  assert.match(by.Promo.command, new RegExp(`TRACE_CANVAS_THREAD=${promo} claude --remote-control='Promo' `));
  assert.equal(by.App.session.status, 'idle');
  assert.equal(d.commits[cut.id].assignee, 'claude');

  assert.deepEqual(dispatch(d, {}, env), []); // handed out once
  running('c1', 'Codex', 'codex', 'working');
  todo(scripts, 'Add a lint step');
  const [busy] = dispatch(d, { refs: ['Scripts'] }, env);
  assert.equal(busy.action, 'busy');
  assert.match(busy.command, /TRACE_CANVAS_THREAD=.* codex /); // B: a new session, when the person would rather not wait
  // A note is left on the running session: the Stop hook hands it over once when its turn ends; nothing to paste.
  assert.equal(busy.noted, true);
  assert.equal(busy.pane, undefined); // working: never typed into (Enter would answer a permission prompt)
  assert.equal(d.sessions.c1.handed.prompt, busy.prompt);
  assert.deepEqual(dispatch(d, { refs: ['Thesis'], all: true }, env)[0].todos.map(c => c.title), ['Its own to-do', 'An older agent to-do']);
  // A to-do named goes to its line's agent, even one that agent logged itself.
  assert.deepEqual(dispatch(d, { refs: ['Its own to-do'] }, env).map(r => [r.thread.name, r.session.id, r.todos.map(c => c.title)]), [['Thesis', 's1', ['Its own to-do']]]);
  assert.throws(() => dispatch(d, { refs: ['Nope'] }, env), /No line or open to-do "Nope"/);

  // A line worked on from another machine: resumed there over ssh, in its login shell; running there, it is busy.
  const far = createThread(d, { name: 'Far' }).id;
  d.sessions.r1 = { id: 'r1', thread: far, agent: 'Claude Code', cwd: '/home/u/proj', last: now, machine: 'bsuper' };
  todo(far, 'Rerun the benchmark');
  const off = dispatch(d, { refs: ['Far'], awayLive: () => ({ sessions: [] }) }, env)[0];
  assert.equal(off.action, 'resume');
  assert.equal(off.session.machine, 'bsuper');
  assert.match(off.command, /^ssh -t bsuper 'exec "\$SHELL" -lc .*PATH="\$HOME\/\.local\/bin:.*"; command -v claude >\/dev\/null \|\| .*claude was not found on bsuper.*exit 127; }; if cd .*\/home\/u\/proj.* 2>\/dev\/null; then claude --resume r1 /);
  // It runs there in tmux, named by the session; the attach and the by-hand command are plain ssh -t.
  assert.deepEqual([off.tmux.machine, off.tmux.name, off.tmux.attach], ['bsuper', 'tc-r1', `ssh -t bsuper 'exec "$SHELL" -lc '\\''PATH="$HOME/.local/bin:$HOME/.gemini/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; tmux attach -t tc-r1'\\'''`]);
  // Its folder may be gone there: then a new session on the line instead of a resume that cannot find it.
  assert.match(off.tmux.cmd, /^command -v claude .*; if cd .*\/home\/u\/proj.* 2>\/dev\/null; then claude --resume r1 .*; else echo .*is gone: a new session instead.*; command -v claude .*; cd .*\/home\/u\/proj.* 2>\/dev\/null; TRACE_CANVAS_THREAD=\S+ claude .*; fi$/);
  todo(far, 'Plot the results');
  assert.equal(dispatch(d, { refs: ['Far'], awayLive: () => ({ sessions: [{ id: 'r1', status: 'idle' }] }) }, env)[0].action, 'busy');

  // A session whose first prompt landed on a line and that was bound to another since has left it: a to-do it logs
  // there goes to the line's own agent, not back to it.
  const kit = createThread(d, { name: 'Kit' }).id, box = createThread(d, { name: 'Box' }).id;
  session('k', kit, 'Claude Code', 5e6);
  addCommit(d, { thread: kit, kind: 'agent', title: 'Kit is set up', agent: 'Claude Code', ts: now - 5e6, extra: { session: 'k' } });
  session('b', box, 'Claude Code', 0); d.sessions.b.bound = true;
  addCommit(d, { thread: kit, kind: 'task', title: 'Its first prompt, before it was bound', agent: 'Claude Code', ts: now - 2e5, extra: { session: 'b' } });
  todo(kit, 'Import the history', 'Claude Code', 'b');
  assert.deepEqual(dispatch(d, { refs: ['Kit'] }, env).map(r => [r.session && r.session.id, r.todos.map(c => c.title)]), [['k', ['Import the history']]]);
  // A result it logs there from its own line does not take Kit from Kit's own session, which has worked there.
  addCommit(d, { thread: kit, kind: 'agent', title: 'Found the old exporter', agent: 'Claude Code', ts: now - 1e5, extra: { fromSession: 'b' } });
  todo(kit, 'Write the import docs');
  assert.deepEqual(dispatch(d, { refs: ['Kit'] }, env).map(r => [r.session.id, r.todos.map(c => c.title)]), [['k', ['Write the import docs']]]);

  // A line nobody is on any more goes to the session that last worked there, though it moved to another line since.
  const left = createThread(d, { name: 'Left' }).id;
  addCommit(d, { thread: left, kind: 'agent', title: 'Drafted the intro', agent: 'Claude Code', ts: now - 4e5, extra: { session: 'b' } });
  todo(left, 'Polish the intro');
  assert.deepEqual(dispatch(d, { refs: ['Left'] }, env).map(r => [r.session && r.session.id, r.action]), [['b', 'resume']]);

  // Worked on from two machines: none running, this machine's session; the other machine's when it is running there.
  const two = createThread(d, { name: 'Two' }).id, here = env.TRACE_CANVAS_MACHINE;
  d.sessions.m1 = { id: 'm1', thread: two, agent: 'Claude Code', cwd: tmp, last: now - 9e5, machine: here };
  d.sessions.b1 = { id: 'b1', thread: two, agent: 'Claude Code', cwd: '/home/u/two', last: now - 1e5, machine: 'bsuper' };
  addCommit(d, { thread: two, kind: 'agent', title: 'Here', agent: 'Claude Code', ts: now - 9e5, extra: { session: 'm1' } });
  addCommit(d, { thread: two, kind: 'agent', title: 'There, later', agent: 'Claude Code', ts: now - 1e5, extra: { session: 'b1' } });
  const idle = () => ({ sessions: [] }), busyThere = () => ({ sessions: [{ id: 'b1', status: 'working' }] });
  todo(two, 'First');
  assert.deepEqual(dispatch(d, { refs: ['Two'], awayLive: idle }, env).map(r => [r.session.id, r.action]), [['m1', 'resume']]);
  todo(two, 'Second');
  assert.deepEqual(dispatch(d, { refs: ['Two'], awayLive: busyThere }, env).map(r => [r.session.id, r.action]), [['b1', 'busy']]);
  // A to-do for a machine goes to that machine's latest session on the line; a machine without one gets a new session there.
  const third = todo(two, 'Third, on bsuper'); third.on = 'bsuper';
  todo(two, 'Fourth, anywhere');
  const rowsTwo = dispatch(d, { refs: ['Two'], awayLive: idle }, env);
  assert.deepEqual(rowsTwo.map(r => [r.on || '', r.session.id, r.todos.map(c => c.title)]).sort(), [['', 'm1', ['Fourth, anywhere']], ['bsuper', 'b1', ['Third, on bsuper']]]);
  assert.match(rowsTwo.find(r => r.on).command, /^ssh -t bsuper .*if cd .*\/home\/u\/two.* 2>\/dev\/null; then claude --resume b1 /);
  todo(two, 'Fifth');
  const lab = dispatch(d, { refs: ['Two'], on: 'lab', awayLive: idle }, env)[0];
  assert.deepEqual([lab.action, lab.machine, lab.on], ['start', 'lab', 'lab']);
  assert.match(lab.command, /^ssh -t lab 'exec "\$SHELL" -lc .*TRACE_CANVAS_THREAD=/);
  assert.doesNotMatch(lab.command, /cd /); // this machine's folder means nothing there
  assert.equal(lab.tmux.name, `tc-${lab.todos[0].id}`); // a new one, by its first to-do
});

test('a to-do assigned to an agent goes to that agent\'s session, keeps its assignee, and skips heartbeat sessions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-dispatch-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const now = Date.now(), d = emptyData();
  const videos = createThread(d, { name: 'Videos' }).id;
  // A Claude Code session made the videos; a Codex heartbeat on the line worked there last.
  d.sessions.cc = { id: 'cc', thread: videos, agent: 'Claude Code', cwd: tmp, last: now - 9e5, title: 'Make video 24' };
  d.sessions.hb = { id: 'hb', thread: videos, agent: 'Codex', cwd: tmp, last: now - 1e5, title: '<heartbeat>' };
  d.sessions.cx = { id: 'cx', thread: videos, agent: 'Codex', cwd: tmp, last: now - 8e5, title: 'Post video 23' };
  addCommit(d, { thread: videos, kind: 'agent', title: 'Video 24 is ready', agent: 'Claude Code', ts: now - 9e5, extra: { session: 'cc' } });
  addCommit(d, { thread: videos, kind: 'agent', title: 'Video 23 posted', agent: 'Codex', ts: now - 8e5, extra: { session: 'cx' } });
  addCommit(d, { thread: videos, kind: 'agent', title: 'Heartbeat: nothing new', agent: 'Codex', ts: now - 1e5, extra: { session: 'hb' } });
  const v25 = addCommit(d, { thread: videos, kind: 'task', title: 'Make video 25', agent: 'Claude Code', ts: now, extra: { assignee: 'claude' } });
  const post = addCommit(d, { thread: videos, kind: 'task', title: 'Post video 25', ts: now });

  const rows = dispatch(d, { refs: [v25.id, post.id] }, env);
  assert.deepEqual(rows.map(r => [r.agent, r.session && r.session.id, r.todos.map(c => c.title)]).sort(), [
    ['claude', 'cc', ['Make video 25']],
    ['codex', 'cx', ['Post video 25']], // the latest real worker; the heartbeat does not count
  ]);
  assert.equal(d.commits[v25.id].assignee, 'claude');
});

test('Autopilot hands every open to-do on a line to its agent with the decision profile, and runs until it is stopped', async () => {
  const { startAutopilot, stopAutopilot, listTasks } = await import('../src/ops.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-autopilot-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const d = emptyData(), now = Date.now();
  const app = createThread(d, { name: 'App' }).id, rules = createThread(d, { name: 'Rules' }).id;
  d.sessions.s1 = { id: 's1', thread: app, agent: 'Claude Code', cwd: tmp, last: now - 7e6 };
  addCommit(d, { thread: app, kind: 'agent', title: 'Worked here', agent: 'Claude Code', ts: now - 7e6, extra: { session: 's1' } });
  const a = addCommit(d, { thread: app, kind: 'task', title: 'Fix the login bug', ts: now - 6e5 });
  const b = addCommit(d, { thread: app, kind: 'task', title: 'Its own to-do', agent: 'Claude Code', ts: now - 5e5, extra: { fromSession: 's1' } });
  assert.throws(() => startAutopilot(d, { thread: 'Rules' }, env), /no open to-dos/);
  const p = addCommit(d, { thread: rules, kind: 'decision', title: 'Autopilot decision profile v0', ts: now - 1e5 });
  addCommit(d, { thread: rules, kind: 'decision', title: 'Decision profile v0, addition: H5', ts: now - 5e4 }); // adds to it, is not it
  addCommit(d, { thread: rules, kind: 'decision', title: 'Fixed the decision profile numbering', ts: now - 4e4 });

  const [row] = startAutopilot(d, { thread: 'App' }, env);
  assert.deepEqual(row.todos.map(c => c.id).sort(), [a.id, b.id].sort()); // every open one, its own agent's too
  assert.equal(row.action, 'resume');
  assert.match(row.command, /^cd .* && claude --resume s1 --remote-control='App' 'Autopilot \(beta\) on the Trace Canvas line "App"/);
  assert.match(row.prompt, new RegExp(`decision profile, record ${p.id}`));
  assert.match(row.prompt, /open this round's Quest.*trace_quest.*quest: its id.*Questions and the Autopilot summary go on the line itself.*close the Quest/);
  assert.match(row.prompt, /Push your own commits[^;]*never force[^;]*; never send email[^:]*publish anything outside, force-push/);
  // Asked is not running: it shows only once a session's hook has taken the prompt (test/hook.test.mjs).
  assert.equal(listTasks(d, { thread: app })[0].autopilot, undefined);
  d.threads[app].autopilot.session = 's1';
  assert.equal(listTasks(d, { thread: app })[0].autopilot, true);
  // It stays on until the person stops it: the agent stops to ask and goes on after the answer; its summary is not Stop.
  assert.match(row.prompt, /stays on until the person turns it off.*stop and ask\. When the person answers, log the answer as a decision naming the to-do's id.* and go on.*like cases on the canvas \(trace_precedents/);
  assert.match(row.prompt, /what the round cost \(run `trace-canvas tokens --thread tm[a-z0-9]+`/);
  assert.doesNotMatch(row.prompt, /--wait/);
  addCommit(d, { thread: app, kind: 'note', title: 'Autopilot summary: 2 done, 1 to ask', ts: now + 1 });
  assert.ok(d.threads[app].autopilot);
  stopAutopilot(d, { thread: 'App' });
  assert.equal(d.threads[app].autopilot, undefined);
  // A session that also works on other lines brings their to-dos along: Autopilot gets a new one instead.
  const other = createThread(d, { name: 'Other' }).id;
  addCommit(d, { thread: other, kind: 'agent', title: 'Did something there', ts: now, extra: { session: 's1' } });
  const [fresh] = startAutopilot(d, { thread: 'App' }, env);
  assert.equal(fresh.action, 'start');
  assert.match(fresh.command, /TRACE_CANVAS_THREAD=\S+ claude .*Autopilot \(beta\)/);
  stopAutopilot(d, { thread: 'App' });
  delete d.commits[Object.values(d.commits).find(c => c.title === 'Did something there').id];
  // Started from the line's own agent: it is the one doing them, so it runs at once.
  const [own] = startAutopilot(d, { thread: 'App', self: 's1' }, env);
  assert.equal(own.action, 'self');
  assert.equal(d.threads[app].autopilot.session, 's1');
});

test('self-iteration needs a measure, starts a line with nothing open on a first to-do, and tells the agent its rounds and budget', async () => {
  const { startAutopilot } = await import('../src/ops.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-evolve-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const d = emptyData(), now = Date.now();
  const promo = createThread(d, { name: 'Promo' }).id;
  d.threads[promo].goal = 'More people try the canvas';
  d.sessions.s1 = { id: 's1', thread: promo, agent: 'Claude Code', cwd: tmp, last: now - 7e6 };
  addCommit(d, { thread: promo, kind: 'agent', title: 'Made video 32', agent: 'Claude Code', ts: now - 7e6, extra: { session: 's1' } });
  assert.throws(() => startAutopilot(d, { thread: 'Promo', evolve: { metric: ' ' } }, env), /needs a measure/);
  assert.throws(() => startAutopilot(d, { thread: 'Promo' }, env), /no open to-dos/); // plain Autopilot still needs some
  const [row] = startAutopilot(d, { thread: 'Promo', evolve: { metric: 'views after 48 h', rounds: 99, hours: 0, limits: 'no posting' } }, env);
  const seed = Object.values(d.commits).find(c => c.kind === 'task' && /^Evolve: measure/.test(c.title));
  assert.ok(seed, 'a first to-do to measure and set the first round');
  assert.deepEqual(row.todos.map(c => c.id), [seed.id]);
  const ev = d.threads[promo].autopilot.evolve;
  assert.equal(ev.rounds, 20); // capped
  assert.equal(ev.hours, 24); // 0 is not a budget: the default
  assert.ok(ev.until > now);
  assert.deepEqual(d.threads[promo].evolve, { metric: 'views after 48 h', rounds: 20, hours: 24, limits: 'no posting' }); // kept for next time
  assert.match(row.prompt, /Self-iteration is on.*The goal: More people try the canvas\. The measure .*: views after 48 h\..*"Evolve round N: kept.*at most 20 rounds.*two rounds in a row kept nothing.*Limits set by the person: no posting\..*publishing, posting.*stay the person's/);
});

test('an archived project is out of the to-do list and of dispatch, unless its line is named', async () => {
  const { listTasks } = await import('../src/ops.mjs');
  const d = emptyData();
  const a = createThread(d, { name: 'Old' }).id, b = createThread(d, { name: 'New' }).id;
  addCommit(d, { thread: a, kind: 'task', title: 'Left over' });
  addCommit(d, { thread: b, kind: 'task', title: 'To do' });
  d.threads[a].archived = Date.now();
  assert.deepEqual(listTasks(d).map(x => x.name).filter(n => n !== 'Inbox'), ['New']);
  assert.equal(listTasks(d, { thread: 'Old' })[0].tasks.length, 1);
});

test('another machine\'s agent starts in tmux there and a window watches it; without tmux, the ssh -t window as before', async () => {
  const { launchRow, startDetached } = await import('../src/agents.mjs');
  let got;
  const ssh = code => (cmd, args, o, cb) => { got = args; cb(code ? Object.assign(new Error('x'), { code }) : null, '', code === 255 ? 'ssh: connect to host lab port 22: Connection refused' : ''); };
  assert.equal(await startDetached({ machine: 'lab', name: 'tc-c1', cmd: "claude 'go'" }, ssh(0)), '');
  assert.deepEqual(got.slice(0, 5), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'lab']);
  // What the remote login shell runs, unquoted once by it:
  const inner = (await import('node:child_process')).execFileSync('sh', ['-c', `printf %s ${got[5].replace(/^exec "\$SHELL" -lc /, '')}`], { encoding: 'utf8' });
  assert.equal(inner, `command -v tmux >/dev/null || exit 3; tmux has-session -t 'tc-c1' 2>/dev/null && exit 4; tmux new-session -d -s 'tc-c1' 'exec "$SHELL" -lc '\\''PATH="$HOME/.local/bin:$HOME/.gemini/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; claude '\\''\\'\\'''\\''go'\\''\\'\\'''\\'''\\''' \\; set-option -t 'tc-c1' remain-on-exit on 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-; sleep 3; `
    + `if [ "$(tmux display-message -p -t 'tc-c1' '#{pane_dead}')" = 1 ]; then tmux capture-pane -p -S -200 -t 'tc-c1' | grep -v -e '^[[:space:]]*$' -e '^Pane is dead' | tail -5; tmux kill-session -t 'tc-c1'; exit 5; fi; tmux set-option -t 'tc-c1' remain-on-exit off`);
  assert.equal(await startDetached({ machine: 'lab', name: 'n', cmd: 'x' }, ssh(3)), 'no-tmux');
  assert.equal(await startDetached({ machine: 'lab', name: 'n', cmd: 'x' }, ssh(4)), 'exists');
  assert.match(await startDetached({ machine: 'lab', name: 'n', cmd: 'x' }, ssh(255)), /Connection refused/);
  // It died at once (claude not found, its folder gone): what it printed is the error.
  const dead = (cmd, args, o, cb) => cb(Object.assign(new Error('x'), { code: 5 }), 'zsh:1: command not found: claude\n', '');
  assert.equal(await startDetached({ machine: 'lab', name: 'n', cmd: 'x' }, dead), 'the agent stopped at once on lab: zsh:1: command not found: claude');

  const opened = [], open = async c => { opened.push(c); return null; };
  const row = { command: 'ssh -t lab plain', tmux: { machine: 'lab', name: 'tc-c1', cmd: 'x', attach: 'ssh -t lab attach' } };
  assert.deepEqual(await launchRow(row, { open, start: async () => '' }), { detached: true });
  assert.deepEqual(await launchRow(row, { open, start: async () => 'exists' }), { detached: true, already: true });
  assert.deepEqual(await launchRow(row, { open: async () => 'no window', start: async () => '' }), { detached: true, noWatch: 'no window' });
  assert.deepEqual(await launchRow(row, { open, start: async () => 'no-tmux' }), { failed: null, noTmux: true });
  assert.deepEqual(await launchRow(row, { open, start: async () => 'refused' }), { failed: 'refused' });
  // On this machine: a terminal tab, unless the person chose the background or no terminal can open.
  const here = { command: 'claude here', tmux: { machine: '', name: 'tc-c1', cmd: 'claude here', attach: 'tmux attach -t tc-c1' } };
  assert.deepEqual(await launchRow(here, { open, start: async () => { throw new Error('not detached'); }, detach: () => false }), { failed: null });
  assert.deepEqual(await launchRow(here, { open, start: async () => '', detach: () => true }), { detached: true });
  assert.deepEqual(await launchRow({ command: 'claude here' }, { open, start: async () => { throw new Error('not for this machine'); } }), { failed: null });
  assert.deepEqual(opened, ['ssh -t lab attach', 'ssh -t lab attach', 'ssh -t lab plain', 'claude here', 'tmux attach -t tc-c1', 'claude here']);
});

test('another machine\'s session in tmux opens by its pane, or for an older record the pane with its tty', async () => {
  const { tmuxAttach } = await import('../src/agents.mjs');
  const { execFileSync } = await import('node:child_process');
  const inner = cmd => execFileSync('sh', ['-c', `printf %s ${execFileSync('sh', ['-c', `printf %s ${cmd.replace(/^ssh -t \S+ /, '')}`], { encoding: 'utf8' }).replace(/^exec "\$SHELL" -lc /, '')}`], { encoding: 'utf8' });
  assert.equal(inner(tmuxAttach({ machine: 'bs', term: 'tmux', tty: '/dev/pts/8', tmux: '/tmp/tmux-1000/default', pane: '%0' })),
    `PATH="$HOME/.local/bin:$HOME/.gemini/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; p='%0'; [ -n "$p" ] && tmux -S '/tmp/tmux-1000/default' has-session -t "$p" 2>/dev/null && [ "$(tmux -S '/tmp/tmux-1000/default' display-message -p -t "$p" '#{pane_tty}')" = '/dev/pts/8' ] || { echo 'It does not run in tmux any more (its pane is gone or is another program).'; exit 1; }; tmux -S '/tmp/tmux-1000/default' select-window -t "$p"; tmux -S '/tmp/tmux-1000/default' select-pane -t "$p"; exec tmux -S '/tmp/tmux-1000/default' attach -t "$p"`);
  assert.match(inner(tmuxAttach({ machine: 'bs', term: 'tmux', tty: '/dev/pts/8' })), /^PATH=.*; p="\$\(tmux list-panes -a -F '#\{pane_tty\} #\{pane_id\}' \| awk '\$1=="\/dev\/pts\/8"\{print \$2\}'\)"; .*exec tmux attach -t "\$p"$/);
  // Pane %0 now has another tty (a Codex there; this session runs in an iTerm2 tab): it says so, it does not attach.
  const script = inner(tmuxAttach({ machine: 'mac', term: 'iTerm.app', tty: '/dev/ttys006', tmux: '/tmp/s', pane: '%0' }));
  const fake = pty => `tmux() { case "$3" in has-session) return 0;; display-message) echo ${pty};; attach) echo ATTACHED;; esac; }; `;
  const sh = pty => { try { return execFileSync('sh', ['-c', fake(pty) + script.replace('exec tmux', 'tmux')], { encoding: 'utf8' }); } catch (e) { return e.stdout; } };
  assert.match(sh('/dev/ttys001'), /does not run in tmux any more/);
  assert.match(sh('/dev/ttys006'), /ATTACHED/);
  assert.equal(tmuxAttach({ machine: 'bs', term: 'iTerm.app', tty: '/dev/ttys001' }), ''); // not in tmux
  assert.equal(tmuxAttach({ machine: 'bs', term: 'tmux', tty: '/dev/pts/8; rm -rf ~' }), ''); // only a real tty goes in
});

test('an Autopilot round goes to one session whatever the to-dos say, is not started over a running one, and reads other machines once outside the lock', async () => {
  const { startAutopilot, awayCache } = await import('../src/ops.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-autopilot-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const d = emptyData(), now = Date.now();
  const app = createThread(d, { name: 'App' }).id;
  addCommit(d, { thread: app, kind: 'task', title: 'Plain one', ts: now - 3e5 });
  addCommit(d, { thread: app, kind: 'task', title: 'For Codex', ts: now - 2e5, extra: { assignee: 'codex' } });
  addCommit(d, { thread: app, kind: 'task', title: 'On the GPU box', ts: now - 1e5, extra: { on: 'gpubox' } });
  const rows = startAutopilot(d, { thread: 'App' }, env);
  assert.equal(rows.length, 1); // not three agents racing on the line
  assert.equal(rows[0].todos.length, 3);
  // A round running in a live session here is not started again over it.
  const live = path.join(tmp, 'home', 'live');
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, 'run1.json'), JSON.stringify({ id: 'run1', agent: 'Claude Code', status: 'working', startedAt: now, lastSeen: now, cwd: tmp }));
  d.threads[app].autopilot = { at: now, session: 'run1', on: now };
  assert.throws(() => startAutopilot(d, { thread: 'App' }, env), /already runs on "App"/);
  d.threads[app].autopilot.session = 'gone1'; // not running: handed out again
  assert.equal(startAutopilot(d, { thread: 'App' }, env).length, 1);
  // awayCache: the dry run reads a machine once, the run under the lock reuses it.
  let reads = 0;
  const away = awayCache(m => { reads++; return { machine: m, sessions: [] }; });
  away('gpubox'); away('gpubox');
  assert.equal(reads, 1);
});

test('a running session is woken, not pasted into: typed into its tmux pane when idle, else a note its Stop hook hands over', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wake-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const { mutate, readData } = await import('../src/store.mjs'), { handedStop, promptContext } = await import('../src/hook.mjs'), { deliverRow, typeInto } = await import('../src/agents.mjs');
  const now = Date.now(), live = path.join(tmp, 'home', 'live');
  fs.mkdirSync(live, { recursive: true });
  // pid: this process, so the live record is not looked up again; pane and tty as the hook noted them.
  fs.writeFileSync(path.join(live, 'x1.json'), JSON.stringify({ id: 'x1', agent: 'Codex', agentKey: 'codex', status: 'idle', startedAt: now - 9e5, lastSeen: now, cwd: tmp, pid: process.pid, tty: '/dev/pts/7', term: 'tmux', tmux: '/tmp/tmux-1/default', pane: '%3', tmuxChecked: true }));
  let ids;
  const [row] = mutate(d => {
    const t = createThread(d, { name: 'Wake' }).id;
    d.sessions.x1 = { id: 'x1', thread: t, agent: 'Codex', cwd: tmp, last: now };
    ids = [addCommit(d, { thread: t, kind: 'task', title: 'Tidy the notes', ts: now - 6e5 }).id];
    return dispatch(d, { refs: ['Wake'] }, env);
  }, env);
  assert.deepEqual(row.pane, { machine: '', socket: '/tmp/tmux-1/default', pane: '%3', tty: '/dev/pts/7' });
  // Typed in: nothing else is opened. Not typed (the pane is gone): what the row said before.
  assert.deepEqual(await deliverRow(row, { type: async (p, text) => text === row.prompt, open: async () => { throw new Error('no window'); } }), { woken: true, started: true, why: '' });
  assert.deepEqual(await deliverRow({ action: 'busy', command: 'x', pane: row.pane, prompt: 'p' }, { type: async () => false }), {});
  // The script checks the pane is still the session's, types the text literally, then Enter.
  const ran = [];
  assert.equal(await typeInto(row.pane, "it's yours", (f, a, o, cb) => { ran.push([f, a[1]]); cb(null); }), true);
  assert.match(ran[0][1], /display-message -p -t '%3' '#\{pane_tty\}'\)" = '\/dev\/pts\/7' \] \|\| exit 1; .* send-keys -t '%3' -l -- 'it'\\''s yours' && sleep 1 && .* send-keys -t '%3' Enter$/);
  assert.equal(await typeInto({ ...row.pane, machine: 'lab' }, 'x', (f, a, o, cb) => { ran.push(f); cb(new Error('gone')); }), false);
  assert.equal(ran[1], 'ssh');
  assert.equal(await typeInto({ pane: '', tty: '' }, 'x'), false);
  // The note: a prompt that already carries the to-dos clears it; otherwise the Stop hook hands it over, once.
  assert.equal(readData(env).sessions.x1.handed.prompt, row.prompt);
  assert.equal(handedStop({ session_id: 'x1' }, env), row.prompt);
  assert.equal(handedStop({ session_id: 'x1' }, env), '');
  mutate(d => { d.sessions.x1.handed = { prompt: row.prompt, ids, at: now }; }, env);
  assert.doesNotMatch(promptContext({ session_id: 'x1', prompt: `do ${ids[0]} now`, cwd: tmp }, env), /New to-dos on the Trace Canvas line/);
  assert.equal(readData(env).sessions.x1.handed, undefined);
  // A reply left for it while it worked (trace_log to:) comes when its turn ends, once.
  mutate(d => { addCommit(d, { thread: Object.keys(d.threads)[0], kind: 'note', title: 'The figure is ready', extra: { to: 'x1' } }); }, env);
  assert.match(handedStop({ session_id: 'x1' }, env), /^Replies other sessions left for you on Trace Canvas: \[\w+\] The figure is ready/);
  assert.equal(handedStop({ session_id: 'x1' }, env), '');
});

test('a new session on a line with no folder of its own starts where the line it was forked from worked, not in the home folder', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-forkdir-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: 'here' };
  const d = emptyData(), now = Date.now();
  const parent = createThread(d, { name: 'Promo' }).id, child = createThread(d, { name: 'Video 40', parent }).id;
  d.sessions.p1 = { id: 'p1', thread: parent, agent: 'Claude Code', cwd: tmp, last: now - 5e3, machine: 'here' };
  d.sessions.p0 = { id: 'p0', thread: parent, agent: 'Claude Code', cwd: path.join(tmp, 'gone'), last: now, machine: 'here' }; // its folder is gone
  d.sessions.f1 = { id: 'f1', thread: parent, agent: 'Claude Code', cwd: '/Users/u/promo', last: now, machine: 'lab' };
  addCommit(d, { thread: child, kind: 'task', title: 'Cut it', ts: now - 6e5 });
  const [row] = dispatch(d, { refs: ['Video 40'] }, env);
  assert.equal(row.action, 'start');
  assert.ok(row.command.startsWith(`cd '${tmp}' && TRACE_CANVAS_THREAD=${child} claude `));
  // On another machine: that machine's folder, and still started when it is gone there.
  addCommit(d, { thread: child, kind: 'task', title: 'Post it', ts: now - 5e5 });
  const [far] = dispatch(d, { refs: ['Post it'], on: 'lab', awayLive: () => ({ sessions: [] }) }, env);
  assert.match(far.tmux.cmd, new RegExp(`^command -v claude [^;]*; exit 127; }; cd '/Users/u/promo' 2>/dev/null; TRACE_CANVAS_THREAD=${child} claude `));
});

// Bin, 12/10: a new session always starts; in the line's folder where its agents worked, passing over the home folder.
test('a new session always starts: where the line worked outside home, else as 0.5.0 with a note said once; the agent is told the folder', async () => {
  const { handTo, folderAdvice } = await import('../src/ops.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-home-'));
  const proj = path.join(tmp, 'proj'), older = path.join(tmp, 'older'); fs.mkdirSync(proj); fs.mkdirSync(older);
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: 'here' };
  const d = emptyData(), now = Date.now(), home = os.homedir();
  const a = createThread(d, { name: 'Thesis' }).id, b = createThread(d, { name: 'Travel' }).id;
  // The latest session started in the home folder; an older one in the project, one before that elsewhere: the project.
  d.sessions.h = { id: 'h', thread: a, agent: 'Claude Code', cwd: home, last: now, machine: 'here' };
  const agentDir = path.join(tmp, '.gemini', 'config'); fs.mkdirSync(agentDir, { recursive: true }); // an agent's own folder: no project's
  d.sessions.g = { id: 'g', thread: a, agent: 'Antigravity', cwd: agentDir, last: now - 1e3, machine: 'here' };
  d.sessions.p = { id: 'p', thread: a, agent: 'Claude Code', cwd: proj, last: now - 5e3, machine: 'here' };
  d.sessions.o = { id: 'o', thread: a, agent: 'Claude Code', cwd: older, last: now - 9e3, machine: 'here' };
  // (dispatch resumes h, a stopped session, in its own folder as before: this is any new session, all of them start in handTo.)
  const row = handTo(d, { ref: a, to: 'claude' }, env);
  assert.ok(row.command.startsWith(`cd '${proj}' && TRACE_CANVAS_THREAD=${a} `), row.command);
  assert.equal(row.hint, undefined);
  // The agent that lands on it elsewhere (in the home folder) is told where, the line's other folders too; in it, nothing.
  assert.match(folderAdvice(d, d.threads[a], home, env), new RegExp(`not in the line's project folder ${proj} \\(where its sessions here last worked\\); its sessions here also worked in ${older}\\. Work in ${proj}: cd there`));
  assert.equal(folderAdvice(d, d.threads[a], path.join(proj, 'sub'), env), '');
  assert.equal(folderAdvice(d, d.threads[a], older, env), '');
  // Its folder gone: the next one.
  fs.rmSync(proj, { recursive: true });
  assert.ok(handTo(d, { ref: a, to: 'claude' }, env).command.startsWith(`cd '${older}' && `));
  // A line whose sessions worked only in the home folder: started there, as 0.5.0 did, never refused; said on the line once.
  d.sessions.v = { id: 'v', thread: b, agent: 'Claude Code', cwd: home, last: now, machine: 'here' };
  const h1 = handTo(d, { ref: b, to: 'claude' }, env), h2 = handTo(d, { ref: b, to: 'codex' }, env);
  assert.ok(h1.command.startsWith(`cd '${home}' && TRACE_CANVAS_THREAD=${b} `));
  assert.match(h1.hint, /^"Travel" has no project folder on here yet .*: started as before/);
  assert.equal(Object.values(d.commits).filter(c => c.thread === b && c.noFolderHint).length, 1);
  assert.ok(h2.command.startsWith(`cd '${home}' && `));
  assert.match(folderAdvice(d, d.threads[b], home, env), /^"Travel" has no project folder on this machine yet .*Ask the person/);
  assert.equal(folderAdvice(d, d.threads[b], older, env), ''); // started in a project folder: that one is the line's next
  // --cwd for this once comes first; a home folder is not taken for it.
  addCommit(d, { thread: b, kind: 'task', title: 'Form', ts: now - 6e5 });
  assert.ok(handTo(d, { ref: b, to: 'claude', cwd: older }, env).command.startsWith(`cd '${older}' && `));
  assert.throws(() => dispatch(d, { refs: ['Form'], cwd: home }, env), /not a home folder/);
  // On another machine: its folders there newest first, each tried in turn, then the home folder with a word.
  d.sessions.m1 = { id: 'm1', thread: a, agent: 'Claude Code', cwd: '/Users/u/new', last: now, machine: 'lab' };
  d.sessions.m2 = { id: 'm2', thread: a, agent: 'Claude Code', cwd: '/Users/u', last: now + 1, machine: 'lab' };
  d.sessions.m3 = { id: 'm3', thread: a, agent: 'Claude Code', cwd: '/Users/u/old', last: now - 1, machine: 'lab' };
  const far = handTo(d, { ref: a, to: 'claude', here: false, on: 'lab' }, env);
  assert.match(far.command, new RegExp(`exit 127; }; cd '/Users/u/new' 2>/dev/null \\|\\| cd '/Users/u/old' 2>/dev/null \\|\\| echo 'No folder of "Thesis" is left on lab: started in the home folder'; TRACE_CANVAS_THREAD=${a} claude `));
});

// One row per real incident: who a line's agent is, asked of the one function every caller uses.
test('who a line\'s agent is: one answer, a row for each time it went wrong', async () => {
  const { lineAgent, agentContext, startAutopilot } = await import('../src/ops.mjs'), { handleHook } = await import('../src/hook.mjs'), { mutate, readData } = await import('../src/store.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-agent-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: 'here', TRACE_CANVAS_MAP: '' };
  const now = Date.now(), live = path.join(tmp, 'home', 'live'); fs.mkdirSync(live, { recursive: true });
  const run = (id, agentKey, status, more = {}) => fs.writeFileSync(path.join(live, `${id}.json`), JSON.stringify({ id, agent: agentKey === 'codex' ? 'Codex' : 'Claude Code', agentKey, status, startedAt: now - 9e5, lastSeen: now, cwd: tmp, pid: process.pid, ...more }));
  const rows = [
    // [what happened, the sessions and records on the line, who to ask for, the answer]
    ['a session that only ended on the line is not its agent', d => { ses(d, 'worker', 'L', 9e6); rec(d, 'L', 'agent', 'worker', 5e5); ses(d, 'idler', 'L', 0); rec(d, 'L', 'note', 'idler', 1e3, 'Session ended · 600 min'); }, {}, 'worker'],
    ['a session that only handed a to-do over from its own line is not its agent', d => { ses(d, 'own', 'L', 9e6); rec(d, 'L', 'agent', 'own', 5e5); ses(d, 'giver', 'X', 0); rec(d, 'L', 'task', null, 1e3, 'Do this', 'giver'); }, {}, 'own'],
    ['a session that logged a result here from another line is', d => { ses(d, 'old', 'L', 9e6); ses(d, 'visitor', 'X', 0); rec(d, 'L', 'agent', null, 1e3, 'Video 21 is scheduled', 'visitor'); }, {}, 'visitor'],
    ['a to-do for Claude Code does not go to a Codex heartbeat, or to Codex at all', d => { ses(d, 'beat', 'L', 0, 'Codex', '<heartbeat> check'); rec(d, 'L', 'agent', 'beat', 1e3); ses(d, 'cx', 'L', 5e3, 'Codex'); rec(d, 'L', 'agent', 'cx', 5e3); ses(d, 'cl', 'L', 9e6); rec(d, 'L', 'agent', 'cl', 9e6); }, { agent: 'claude' }, 'cl'],
    ['a running session comes before a later one that has stopped', d => { ses(d, 'stopped', 'L', 0); rec(d, 'L', 'agent', 'stopped', 1e3); ses(d, 'up', 'L', 9e5); rec(d, 'L', 'agent', 'up', 9e5); run('up', 'claude', 'idle'); }, {}, 'up'],
    ['nobody has worked here: a new session', () => {}, {}, undefined],
  ];
  let L, X;
  const ses = (d, id, line, ago, agent = 'Claude Code', title = '') => { d.sessions[id] = { id, thread: line === 'L' ? L : X, agent, cwd: tmp, last: now - ago, machine: 'here', title }; };
  const rec = (d, line, kind, session, ago, title = 'did it', fromSession) => addCommit(d, { thread: line === 'L' ? L : X, kind, title, ts: now - ago, extra: { ...(session ? { session } : {}), ...(fromSession ? { fromSession } : {}) } });
  for (const [what, setup, ask, want] of rows) {
    for (const f of fs.readdirSync(live)) fs.rmSync(path.join(live, f));
    const d = emptyData(); L = createThread(d, { name: 'Line' }).id; X = createThread(d, { name: 'Other' }).id;
    setup(d);
    assert.equal(lineAgent(d, L, ask, agentContext(d, env, () => ({ sessions: [] }))), want, what);
  }
  // A working or waiting session is never typed into (Enter would answer its permission prompt); an idle one in tmux is.
  for (const [status, typed] of [['working', false], ['waiting', false], ['idle', true]]) {
    for (const f of fs.readdirSync(live)) fs.rmSync(path.join(live, f));
    const d = emptyData(); L = createThread(d, { name: 'Line' }).id;
    ses(d, 'cx', 'L', 0, 'Codex'); rec(d, 'L', 'agent', 'cx', 1e3); rec(d, 'L', 'task', null, 500, 'Next thing');
    run('cx', 'codex', status, { tty: '/dev/pts/7', term: 'tmux', tmux: '/tmp/tmux-1/default', pane: '%3', tmuxChecked: true });
    assert.equal(!!dispatch(d, { refs: ['Line'] }, env)[0].pane, typed, status);
  }
  // One Autopilot agent per line at a time: a second session pasting the round's prompt does not take it from the first.
  const tid = mutate(d => { const t = createThread(d, { name: 'Auto' }); addCommit(d, { thread: t.id, kind: 'task', title: 'One thing' }); startAutopilot(d, { thread: t.id, awayLive: () => ({ sessions: [] }) }, env); return t.id; }, env);
  const prompt = `Autopilot (beta) on the Trace Canvas line "Auto" (thread ${tid}): go`;
  handleHook({ session_id: 'first', cwd: tmp, hook_event_name: 'UserPromptSubmit', prompt }, env);
  handleHook({ session_id: 'second', cwd: tmp, hook_event_name: 'UserPromptSubmit', prompt }, env);
  assert.equal(readData(env).threads[tid].autopilot.session, 'first');
});

test('a dispatch whose agent did not start leaves the to-do unassigned, so the next dispatch offers it again', async () => {
  process.env.TRACE_CANVAS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-undo-'));
  const { mutate, readData, createThread, addCommit } = await import('../src/store.mjs');
  const { dispatch } = await import('../src/ops.mjs');
  const { deliverRow } = await import('../src/agents.mjs');
  const ids = mutate(d => { const t = createThread(d, { name: 'Trip' }); return [addCommit(d, { thread: t.id, kind: 'task', title: 'Book' }).id, addCommit(d, { thread: t.id, kind: 'task', title: 'Pack', extra: { assignee: 'codex' } }).id]; });
  const rows = mutate(d => dispatch(d, { refs: [ids[0]] }));
  assert.equal(readData().commits[ids[0]].assignee, 'claude');
  const r = await deliverRow(rows[0], { open: async () => 'no display', detach: () => false });
  assert.equal(r.failed, 'no display');
  assert.equal(readData().commits[ids[0]].assignee, undefined); // taken back
  assert.equal(readData().commits[ids[1]].assignee, 'codex'); // one set before stays
  assert.equal(mutate(d => dispatch(d, { refs: ['Trip'] })).length, 1); // offered again
});

test('a stopped session here whose folder is gone is not resumed (cd would fail): its line gets a new session', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gonecwd-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const d = emptyData(), now = Date.now();
  const [kept, moved] = ['Kept', 'Moved'].map(name => createThread(d, { name }).id);
  d.sessions.a = { id: 'a', thread: kept, agent: 'Claude Code', cwd: tmp, last: now - 7e6 };
  d.sessions.b = { id: 'b', thread: moved, agent: 'Claude Code', cwd: path.join(tmp, 'deleted'), last: now - 7e6 };
  for (const t of [kept, moved]) addCommit(d, { thread: t, kind: 'task', title: 'Go on', ts: now - 6e5 });
  const by = Object.fromEntries(dispatch(d, { refs: ['Kept', 'Moved'] }, env).map(r => [r.thread.name, [r.action, r.session && r.session.id]]));
  assert.deepEqual(by, { Kept: ['resume', 'a'], Moved: ['start', undefined] });
});

test('handing over a merged line hands over the line it was merged into', async () => {
  const { handTo, mergeThreads } = await import('../src/ops.mjs');
  const env = { ...process.env, TRACE_CANVAS_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-handmerged-')) };
  const d = emptyData(), [a, b] = ['Line A', 'Line B'].map(name => createThread(d, { name }).id);
  addCommit(d, { thread: b, kind: 'task', title: 'y' });
  mergeThreads(d, { sources: [b], target: a }, env);
  const r = handTo(d, { ref: 'Line B', to: 'claude' }, env);
  assert.equal(r.thread.id, a);
  assert.match(r.command, new RegExp(`TRACE_CANVAS_THREAD=${a} `));
});

test('a failed tmux start says why in a line, not with the whole command', async () => {
  const { startDetached } = await import('../src/agents.mjs');
  const fail = (code, extra = {}) => (cmd, args, o, cb) => cb(Object.assign(new Error('Command failed: ssh ' + 'x'.repeat(4000)), { code, ...extra }), '', '');
  assert.equal(await startDetached({ machine: 'lab', name: 'n', cmd: 'x' }, fail(255)), 'lab could not be reached over ssh');
  assert.equal(await startDetached({ machine: 'lab', name: 'n', cmd: 'x' }, fail(null, { killed: true })), 'no answer in 30 s from lab');
  assert.equal(await startDetached({ machine: '', name: 'n', cmd: 'x' }, fail(1)), 'tmux exited 1');
});

test('a machine that is no host name: this machine keeps its own name, a to-do\'s `on` does not stop the dispatch', async () => {
  const { sessionList } = await import('../src/ops.mjs');
  const { tmuxAttach } = await import('../src/agents.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-badmachine-'));
  const keep = process.env.TRACE_CANVAS_MACHINE;
  process.env.TRACE_CANVAS_MACHINE = "Bob's Mac";
  try {
    const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_LANG: 'en' };
    const d = emptyData(), t = createThread(d, { name: 'Line' }).id;
    d.sessions.mine = { id: 'mine', thread: t, agent: 'Codex', agentKey: 'codex', cwd: tmp, machine: "Bob's Mac", last: Date.now() };
    const s = sessionList(d, t).find(x => x.id === 'mine');
    assert.deepEqual([s.machine, s.resume], ["Bob's Mac", 'codex resume mine']);
    // Another machine whose name is no host name: its session is not given to a lab machine sharing its home folder,
    // has no command (it cannot be reached from here), and the list does not throw.
    d.sessions.far = { id: 'far', thread: t, cwd: '/Users/bob/proj', machine: "Ann's PC", last: 1 };
    d.sessions.lab1 = { id: 'lab1', thread: t, cwd: '/Users/bob/other', machine: 'lab', last: 1 };
    const { threadSessions } = await import('../src/ops.mjs');
    const far = threadSessions(d, t, env).find(x => x.id === 'far');
    assert.deepEqual([far.machine, far.away, far.command], ["Ann's PC", true, '']);
    const todo = addCommit(d, { thread: t, kind: 'task', title: 'Somewhere', extra: { on: 'bad host' } });
    assert.doesNotThrow(() => dispatch(d, { refs: [todo.id], awayLive: () => ({ sessions: [] }) }, env));
    assert.equal(tmuxAttach({ machine: 'lab', pane: '%1\u0015touch x' }), '');
  } finally {
    if (keep === undefined) delete process.env.TRACE_CANVAS_MACHINE; else process.env.TRACE_CANVAS_MACHINE = keep;
  }
});

test('dispatch --model/--effort: started and resumed agents run on them, a running one hands over to a new session, and an agent without the flag is an error', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-dispatch-model-'));
  const env = { ...process.env, TRACE_CANVAS_HOME: path.join(tmp, 'home'), TRACE_CANVAS_DESKTOP_DIR: path.join(tmp, 'desk'), TRACE_CANVAS_LANG: 'en', TRACE_CANVAS_MACHINE: machineName() };
  const now = Date.now(), live = path.join(tmp, 'home', 'live');
  fs.mkdirSync(live, { recursive: true });
  const build = () => {
    const d = emptyData();
    const [fresh, stopped, busy, codex, agy] = ['Fresh', 'Stopped', 'Busy', 'Codexline', 'Agyline'].map(name => createThread(d, { name }).id);
    const session = (id, thread, agent) => { d.sessions[id] = { id, thread, agent, cwd: tmp, last: now - 7e6 }; };
    const todo = (thread, title) => addCommit(d, { thread, kind: 'task', title, ts: now - 6e5 });
    todo(fresh, 'Start me');
    session('s1', stopped, 'Claude Code'); todo(stopped, 'Resume me');
    session('s2', busy, 'Claude Code'); todo(busy, 'Not into the running one');
    fs.writeFileSync(path.join(live, 's2.json'), JSON.stringify({ id: 's2', agent: 'Claude Code', agentKey: 'claude', status: 'idle', startedAt: now - 9e5, lastSeen: now, cwd: tmp }));
    session('c1', codex, 'Codex'); todo(codex, 'Codex one');
    session('a1', agy, 'Antigravity'); todo(agy, 'Agy one');
    return { d, fresh, stopped, busy, codex, agy };
  };
  const { d, fresh, stopped, busy, codex, agy } = build();
  const by = Object.fromEntries(dispatch(d, { model: 'opus', effort: 'high' }, env).map(r => [r.thread.name, r]));
  assert.match(by.Fresh.command, /TRACE_CANVAS_THREAD=\w+ claude --model 'opus' --effort 'high' --remote-control='Fresh' '/);
  assert.equal(by.Stopped.command, `cd '${tmp}' && claude --resume s1 --model 'opus' --effort 'high' --remote-control='Stopped' '${by.Stopped.prompt}'`);
  assert.equal(by.Codexline.command, `cd '${tmp}' && codex resume -m 'opus' -c 'model_reasoning_effort=high' c1 '${by.Codexline.prompt}'`);
  assert.equal(by.Agyline.command, `cd '${tmp}' && agy --conversation a1 --model 'opus' --effort 'high' -i '${by.Agyline.prompt}'`);
  // The running session keeps its own model: not messaged, a new session on the one asked for, and the row says why.
  assert.deepEqual([by.Busy.action, by.Busy.instead, by.Busy.model, by.Busy.effort], ['start', 's2', 'opus', 'high']);
  assert.match(by.Busy.command, /claude --model 'opus' --effort 'high' /);
  // Without the flags, as before: the running one is messaged and nothing gets a model.
  const plain = Object.fromEntries(dispatch(build().d, {}, env).map(r => [r.thread.name, r]));
  assert.equal(plain.Busy.action, 'message');
  assert.equal(plain.Stopped.command, `cd '${tmp}' && claude --resume s1 --remote-control='Stopped' '${plain.Stopped.prompt}'`);
  // Gemini CLI has no effort flag: an error, and nothing is assigned. A value that is no model name never reaches a shell.
  const g = build(); g.d.sessions.c1.agent = 'Gemini CLI';
  assert.throws(() => dispatch(g.d, { refs: ['Codexline'], effort: 'high' }, env), /Gemini CLI cannot be started with an effort of its own/);
  assert.equal(listTasks(g.d, { thread: g.codex })[0].tasks.filter(t => t.assignee).length, 0);
  assert.throws(() => dispatch(build().d, { refs: ['Fresh'], model: "opus'; rm -rf ~" }, env), /is not a model name/);
  void fresh; void stopped; void busy; void agy;
});

test('a resume that finds its tmux session already there says the to-dos were not typed in, and leaves them as a note here', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-exists-')), HOME_WAS = process.env.TRACE_CANVAS_HOME;
  process.env.TRACE_CANVAS_HOME = path.join(tmp, 'home');
  try {
    const { mutate, readData } = await import('../src/store.mjs'), { deliverRow } = await import('../src/agents.mjs');
    const ids = mutate(d => { const t = createThread(d, { name: 'Gift' }).id; d.sessions.g1 = { id: 'g1', thread: t, agent: 'Antigravity' }; return [t, addCommit(d, { thread: t, kind: 'task', title: 'Burn the CD' }).id]; });
    const row = { action: 'resume', agent: 'agy', thread: { id: ids[0], name: 'Gift' }, todos: [{ id: ids[1], title: 'Burn the CD' }], session: { id: 'g1', title: '' }, prompt: 'New to-dos: Burn the CD', command: 'agy --conversation g1', tmux: { machine: '', name: 'tc-g1', cmd: 'x', attach: 'tmux attach -t tc-g1' } };
    const got = await deliverRow(row, { open: async () => null, start: async () => 'exists', detach: () => true });
    assert.equal(got.undelivered, true);
    assert.equal(got.noted, true);
    assert.equal(readData().sessions.g1.handed.prompt, row.prompt);
    assert.deepEqual(readData().sessions.g1.handed.ids, ids);
    // On another machine no note reaches it (its hooks read that machine's data): only said.
    const away = await deliverRow({ ...row, tmux: { ...row.tmux, machine: 'mac' } }, { open: async () => null, start: async () => 'exists' });
    assert.equal(away.undelivered, true);
    assert.equal(away.noted, undefined);
  } finally { if (HOME_WAS === undefined) delete process.env.TRACE_CANVAS_HOME; else process.env.TRACE_CANVAS_HOME = HOME_WAS; }
});
