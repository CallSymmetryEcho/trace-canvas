// Trace Canvas MCP server (stdio, newline-delimited JSON-RPC 2.0, no dependencies).
// Lets an agent put its session on the canvas, log moments, read threads and merge them.
import { repoHead, staleAgainst } from './version.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCard } from './research.mjs';
import { isPrivate, addCommit, dataFile, ensureThread, insidePlace, findThreadByName, nameKey, importText, INBOX, mutate, readConfig, readData, threadById, threadIdOf } from './store.mjs';
import { handedThread, sessionThread, whereFind } from './hook.mjs';
import { agentEnv, agentKey, agentOf, isMachine } from './agents.mjs';
import { localConfig, resumeAsker } from './local.mjs';
import { sessionOfPid } from './live.mjs';
import { bindLiveSession, captureSession, detachThread, forkThread, listTasks, listThreads, liveSessions, mergeDataset, mergeThreads, readThread, setTaskDone } from './ops.mjs';
import { precedents } from './precedents.mjs';
import { MAIN, parseRole, roleText, setRole } from './roles.mjs';
import { retryAfterSync } from './sync.mjs';
import { currentSessionId, describeSession, findTranscript, findTranscripts, parseTranscript } from './transcript.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'bin', 'trace-canvas.mjs');
const VERSION = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const projectDir = () => process.env.CLAUDE_PROJECT_DIR || process.cwd();
const port = () => Number(process.env.TRACE_CANVAS_PORT || 4777);
// A link written as a path relative to the session's folder (reading_list.md, out/fig.png) is stored as the full path,
// so the record opens it from anywhere: another folder, the phone, another machine. Only when that file is there;
// URLs, commands and other text stay as written.
export const fullLinks = (links, dir = projectDir()) => (Array.isArray(links) ? links : []).map(l => {
  const s = String(l).trim();
  if (!s || /^[/~]|^[a-z][\w+.-]*:|\s/i.test(s)) return l;
  const f = path.resolve(dir, s);
  try { return fs.statSync(f).isFile() || fs.statSync(f).isDirectory() ? f : l; } catch { return l; }
});
// trace_log's to: a session id, a cross-session sender (cc-socks/<pid>.sock or the pid), or a record that session logged.
export function replyTo(v, d = readData(), env = process.env) {
  const s = v.trim(), pid = /(?:^|\/)(\d+)(?:\.sock)?$/.exec(s);
  if (pid && (/^\d+$/.test(s) || s.endsWith('.sock'))) {
    const sid = sessionOfPid(pid[1], env);
    if (!sid) throw new Error(`No session known for process ${pid[1]}: give its session id instead`);
    return sid;
  }
  const c = d.commits[s];
  if (c) { if (c.fromSession || c.session) return c.fromSession || c.session; throw new Error(`Record ${s} names no session`); }
  if (!/^[0-9a-f-]{8,}$/i.test(s)) throw new Error(`to: a session id, a cc-socks/<pid>.sock, a pid or a record id, not "${s}"`);
  return s;
}

const INSTRUCTIONS = `Trace Canvas keeps a trace of parallel work as threads (like git branches) and records (like commits), shown as a canvas, a branch graph and a timeline.
Use trace_capture_session to put the current Claude Code session on the canvas; write 2-6 highlights (decisions, outcomes, next steps) and a short summary yourself, in the user's language.
Use trace_tasks at the start of work to read the goals and open to-dos of the thread you work on, and trace_task_done when you finish one, so the person can follow progress without asking. When the person gives a new goal, idea or next step, add it right away as a to-do: trace_log with kind "task" on the thread you work on.
Use trace_live to see which sessions are running now and whether one waits for the user; trace_bind puts a session on a thread.
Use trace_list_threads before trace_merge, and confirm with the user which threads to merge and how: use "merge" (keeps every line and its records, draws the merge, and the canvas folds the merged line into the target); "combine" deletes the source lines, so use it only when the person explicitly asks for that.`;

const KIND = { type: 'string', enum: ['idea', 'task', 'agent', 'decision', 'note'] };
const TOOLS = [
  {
    name: 'trace_capture_session',
    title: 'Put a session on the canvas',
    description: 'Adds a Claude Code session to the Trace Canvas: its first instruction, turns that changed files, git commits, pushes and pull requests, plus the highlights and summary you pass. With no session_id it captures the session that is calling. Safe to call again: records already on the canvas are skipped.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '2-3 sentences on what this session did and where it ended.' },
        highlights: { type: 'array', description: 'Key moments you write yourself: decisions, outcomes, open next steps.', items: { type: 'object', properties: { kind: KIND, title: { type: 'string' }, body: { type: 'string' }, links: { type: 'array', items: { type: 'string' } } }, required: ['title'] } },
        session_id: { type: 'string', description: 'Capture a past session instead of the current one (see trace_list_sessions).' },
        thread: { type: 'string', description: 'Thread id or name to put it on. A name that does not exist yet creates the thread.' },
        name: { type: 'string', description: 'A short name for the work (2-6 words). Used when the session gets its own line, and renames that line if it already exists.' },
        separate: { type: 'boolean', description: 'Give this session its own line, moving records the hooks already logged for it.' },
        detail: { type: 'string', enum: ['key', 'all'], description: '"key" (default): first instruction, turns that changed something, git moments, the last turn. "all": every turn.' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'trace_list_sessions',
    title: 'List Claude Code sessions',
    description: 'Lists recent Claude Code sessions of a project from their transcripts, newest first, and whether each is already on the canvas.',
    inputSchema: { type: 'object', properties: { project_dir: { type: 'string', description: 'Defaults to the current project.' }, limit: { type: 'number', description: 'Default 15.' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'trace_list_threads',
    title: 'List threads',
    description: 'Lists the threads on the canvas with status, record count, last update and latest record. Pass query to find where something came up before, on archived lines too: it matches by words, and gives the closest 8 threads, each with its 3 closest records (hits) to read in full with trace_read_thread (ids) before reading a whole line. A finished line the person archived (off the canvas, on the History wall) carries archived and key: its starred records, its wrap-up and the records that link files, with their links; read one in full with trace_read_thread.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, include_done: { type: 'boolean', description: 'Include done and merged threads (default true).' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'trace_read_thread',
    title: 'Read a thread',
    description: 'Returns the records on one thread, oldest first, and the sessions on it (newest first) with the command that resumes each. A record\'s text is cut at 600 characters and says so; pass ids to read those records in full. To continue work on a line, resume its session rather than starting a new one.',
    inputSchema: { type: 'object', properties: { thread: { type: 'string', description: 'Thread id or name; "inbox" for the inbox.' }, limit: { type: 'number', description: 'Most recent records to return (default 50).' }, ids: { type: 'array', items: { type: 'string' }, description: 'Only these records of the thread, each with its whole text.' } }, required: ['thread'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'trace_merge',
    title: 'Merge threads',
    description: 'Merges any number of threads (for example several sessions) into one. mode "merge" keeps every source line, marks it merged and draws the merge, like git. mode "combine" moves all records onto the target in time order and removes the source threads. target is an existing thread id or name; if it does not exist, a new thread with that name (or new_name) is created.',
    inputSchema: {
      type: 'object',
      properties: {
        sources: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Thread ids or names to merge.' },
        target: { type: 'string', description: 'Thread id or name to merge into.' },
        new_name: { type: 'string', description: 'Name for a new target thread when target is omitted.' },
        mode: { type: 'string', enum: ['merge', 'combine'], description: 'Default "merge".' },
      },
      required: ['sources'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'trace_log',
    title: 'Log one record',
    description: 'Adds one record to a thread (created if the name is new) or to the inbox.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, kind: KIND, thread: { type: 'string' }, body: { type: 'string' }, links: { type: 'array', items: { type: 'string' }, description: 'URLs, and the full path of each file the person should read (a report you wrote, a figure): the page opens a linked file in its reader, also from another machine or a phone. A path only named in the body cannot be opened.' }, agent: { type: 'string' }, assignee: { type: 'string', enum: ['claude', 'codex', 'gemini', 'grok', 'agy', 'local'], description: 'Hand this to-do to an agent (kind defaults to task).' }, on: { type: 'string', description: 'The machine to do this to-do on (as the canvas names machines): dispatch gives it to the latest session on that machine for its line, or starts one there.' }, role: { type: 'string', description: 'For a to-do: the role on the line it is for (the role\'s name, e.g. "网页"), when several agents work on the line; dispatch gives it to the session with that role, or starts one with it.' }, to: { type: 'string', description: 'A reply for one session, shown to it at the start of its next turn even when its process (and its messaging name) changed meanwhile: its session id, the from= of the cross-session message you answer (the socket path or pid, even if gone), or the id of a record it logged. Use it when SendMessage cannot reach the sender, or alongside it.' }, quest: { type: 'string', description: 'A Quest\'s id (from trace_quest): the record is a step of that Quest, shown inside its card instead of on the line, on the Quest\'s line.' } }, required: ['title'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'trace_quest',
    title: 'Open or close a Quest',
    description: 'A Quest is one long piece of work as one card on its line: the question, the steps (records logged with trace_log and quest: its id, drawn inside the card instead of along the line) and the conclusion. Open one when an answer will take many steps (an Autopilot round, a long investigation, a study); not for a one- or two-step job. Open: question (and thread, optionally inputs: files frozen with it as its first version). Close: quest (its id) and conclusion, the answer in a few lines.',
    inputSchema: { type: 'object', properties: { question: { type: 'string' }, thread: { type: 'string' }, inputs: { type: 'array', items: { type: 'string' }, description: 'Files the question rests on, copied and frozen with it.' }, quest: { type: 'string', description: 'The Quest to close.' }, conclusion: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'trace_import_data',
    title: 'Merge another data set',
    description: 'Merges another Trace Canvas data set into this one: an export file, data.json copied from another computer, or JSON lines from an agent. Threads with the same repository/branch or session key, or the same name, become one line; records already present are skipped.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'File to read.' }, json: { type: 'string', description: 'Or the data itself.' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'trace_fork',
    title: 'Fork a thread',
    description: 'Starts a new thread that branches off an existing one, drawn as a fork in the Branches view. from is a record id, or a thread id or name (then it forks from that thread\'s newest record). bind: true also puts the calling session on the new thread, so its records land there. start: an agent to start on the new thread in a new terminal tab here (the terminal the person chose: iTerm2 when installed, else Terminal); use it to open a separate agent session, never open a terminal yourself.',
    inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'Record id, or thread id or name.' }, name: { type: 'string', description: 'Name of the new thread.' }, bind: { type: 'boolean' }, session_id: { type: 'string', description: 'Session to bind instead of the calling one.' }, start: { type: 'string', enum: ['claude', 'codex', 'gemini', 'grok', 'agy'], description: 'Start this agent on the new thread, bound to it.' }, prompt: { type: 'string', description: 'With start: what the new session should do first (default: take over the line and work through its to-dos).' }, dir: { type: 'string', description: 'With start: folder to start it in (default: the line\'s folder, else this session\'s).' } }, required: ['from'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'trace_detach',
    title: 'Detach a forked thread',
    description: 'Makes a forked thread a line of its own: no parent line, no fork point, its fork record removed. take: a record on another line (the request that started this one, say) that moves over as its first record. Only when the person asks for it.',
    inputSchema: { type: 'object', properties: { thread: { type: 'string', description: 'Thread id or name.' }, take: { type: 'string', description: 'Record id to move over as the first record.' } }, required: ['thread'] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'trace_tasks',
    title: 'Goals and to-dos',
    description: 'Returns the goal and the to-dos of the thread this session works on (or of another thread, or of all), with how many are done. Read it before working on a thread; tick to-dos with trace_task_done when they are finished.',
    inputSchema: { type: 'object', properties: { thread: { type: 'string', description: 'Thread id or name; omit for the thread this session works on.' }, all: { type: 'boolean', description: 'Every thread instead of this session\'s.' }, include_done: { type: 'boolean', description: 'Also list finished to-dos (default false).' }, mine: { type: 'boolean', description: 'Only the to-dos assigned to you.' }, ids: { type: 'array', items: { type: 'string' }, description: 'Only these to-dos (ids as a dispatch or hand-over message gives them), on any thread, each with its full text.' }, assignee: { type: 'string', enum: ['claude', 'codex', 'gemini', 'grok', 'agy'] } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'trace_task_done',
    title: 'Tick a to-do',
    description: 'Marks a to-do as done (or open again with done: false) and records who ticked it. task is the id from trace_tasks, or its title. A to-do an agent ticks waits for the person\'s review; give result so they can check it.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Task id or title.' }, thread: { type: 'string', description: 'Thread to look in when task is a title.' }, done: { type: 'boolean', description: 'Default true.' }, agent: { type: 'string', description: 'Who ticked it. Default "Claude".' }, result: { type: 'string', description: 'One or two lines for the person who reviews it: what you did and where it is (a commit, a file, a link).' }, evidence: { type: 'string', description: 'How you checked it works: the test or command you ran and what it showed, or where a screenshot is; or that you could not check it, and why. Shown beside Pass and Return.' } }, required: ['task'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'trace_live',
    title: 'Running sessions',
    description: 'Lists the Claude Code sessions running right now: status (working, waiting for the user, idle), what each is doing, its repository and branch, the thread it belongs to, the session that started it, and its subagents.',
    inputSchema: { type: 'object', properties: { project_dir: { type: 'string', description: 'Only sessions working in this folder.' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'trace_bind',
    title: 'Put a session on a thread',
    description: 'Binds a running session to a thread, so the canvas shows it there and its records land on that line. With no session_id it binds the session that is calling. A thread name that does not exist yet creates the thread. unbind: true goes back to the repository/branch line.',
    inputSchema: { type: 'object', properties: { thread: { type: 'string', description: 'Thread id or name.' }, session_id: { type: 'string' }, unbind: { type: 'boolean' }, role: { type: 'string', description: 'Your role on this line when several agents work on it, as "name：what you do" (e.g. "盲审：只审不改"): the canvas draws you by it, and to-dos for that role come to you. "主力" or empty: the line\'s main agent. Only when several agents work on this line: alone on a line or a branch you are its main agent and take no role (the branch already says what it is for).' }, mark: { type: 'string', description: 'Only to change how the canvas draws your role: shape/colour, e.g. "diamond/pink" (shapes square, triangle, diamond, hexagon, star; colours blue, purple, pink, teal, brown, slate). Left out: one no other role on the line has.' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'trace_open',
    title: 'Open the canvas',
    description: 'Starts the local Trace Canvas page if it is not running and returns its address. open_browser opens it in the default browser.',
    inputSchema: { type: 'object', properties: { open_browser: { type: 'boolean' }, view: { type: 'string', enum: ['canvas', 'git', 'timeline'] } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'trace_precedents',
    title: 'Like cases before',
    description: 'Finds past cases like query on every line (or one): decisions with the rule they rest on, Questions with the person\'s answer, and to-dos agents ticked with the person\'s review (passed, returned with the reason, or pending). Use it when unsure whether to act or ask: say which case you follow.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, thread: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'trace_ask',
    title: 'Ask another agent',
    description: 'For the local model: asks a stronger agent a question. It becomes a to-do on a line (by default the line this one was forked from, else this line) for that agent; when it is ticked, its result is the answer and this session is resumed with it. Ask when a method or a judgement is beyond you, give what the other agent needs to answer, and end your turn after asking. A few questions per session at most. From a private line the question leaves it: write no data in it.',
    inputSchema: { type: 'object', properties: { title: { type: 'string', description: 'The question, in one line.' }, body: { type: 'string', description: 'What the other agent needs to know to answer.' }, thread: { type: 'string', description: 'The line to ask on; omit for the parent line.' }, assignee: { type: 'string', enum: ['claude', 'codex', 'gemini', 'grok', 'agy'], description: 'Who should answer. Default claude.' } }, required: ['title'] },
  },
  {
    name: 'trace_report',
    title: 'Report from a private line',
    description: 'For a session working on a private line: puts one note on the line it was forked from, where other agents and the person\'s assistant read it. It is the only way anything leaves a private line, and only what you write here leaves: say what was done, how far it is and where the files are (paths), never the data or results themselves.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' }, links: { type: 'array', items: { type: 'string' }, description: 'Paths of files on this machine (not their content).' } }, required: ['title'] },
  },
  {
    name: 'trace_where',
    title: 'Where things are',
    description: 'Looks things up in the location map (~/agent-map): repositories, data folders, NAS paths, and which machine has them where. Every word of query must match; machine (e.g. "mac", "bsuperstation") keeps only that computer\'s places.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, machine: { type: 'string' } }, required: ['query'] },
    annotations: { readOnlyHint: true },
  },
];

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function healthy(url) {
  try { const r = await fetch(url + 'api/health', { signal: AbortSignal.timeout(800) }); return r.ok; } catch { return false; }
}
async function ensureServer() {
  const url = `http://localhost:${port()}/`;
  if (await healthy(url)) return { url, started: false };
  spawn(process.execPath, [CLI, 'serve', '--no-open', '--port', String(port())], { detached: true, stdio: 'ignore', env: agentEnv(process.env) }).unref();
  for (let i = 0; i < 40; i++) { await sleep(150); if (await healthy(url)) return { url, started: true }; }
  throw new Error(`The page did not start on port ${port()}. Run: node "${CLI}" serve`);
}
const pageUrl = async () => { const url = `http://localhost:${port()}/`; return (await healthy(url)) ? url : null; };

const MCP_HEAD = repoHead(); // the commit this MCP server's code was loaded from
// The line a session was started for (hand's command sets it), when that line is private.
// Not every agent program hands that variable to its tools (Codex on a Mac did not, 12/14: trace_report was refused and a
// note went to the parent line unchecked): the line the session is bound to stands in for it.
function homeThread(d) {
  if (process.env.TRACE_CANVAS_THREAD) return process.env.TRACE_CANVAS_THREAD;
  let sid = '';
  try { sid = currentSessionId({ projectDir: projectDir() }); } catch {} // no session known
  return (sid && d.sessions[sid] && d.sessions[sid].thread) || '';
}
function privateHome() {
  const d = readData(undefined, { full: true }), tid = homeThread(d);
  return isPrivate(d, tid) ? { d, t: d.threads[tid] } : null;
}
// The local model on a private line writes on private lines only: a record on any other line would carry what it read
// there to every reader. What it means to say outside goes through trace_report, one deliberate step.
const ON_PRIVATE = ['trace_ask', 'trace_log', 'trace_task_done', 'trace_tasks', 'trace_read_thread', 'trace_list_threads', 'trace_where', 'trace_precedents', 'trace_live', 'trace_bind', 'trace_report'];
function gatePrivate(name, a) {
  const home = agentKey() === 'local' && privateHome();
  if (!home) return;
  const { d, t } = home, out = what => new Error(`This session works on the private line "${t.name}": ${what} To tell the line it was forked from something, use trace_report (what was done and where the files are, not the data).`);
  if (!ON_PRIVATE.includes(name)) throw out(`${name} is not available on it.`);
  const lineOf = ref => threadById(d, ref) || findThreadByName(d, ref);
  if (name === 'trace_bind' && !a.unbind && lineOf(a.thread) !== t) throw out('it stays on this line.');
  if (name === 'trace_log') {
    if (!a.thread) a.thread = t.id;
    const to = lineOf(a.thread);
    if (!to || !to.private || a.quest || a.to || a.on || a.assignee) throw out('its records go on this line, to nobody else.');
  }
  if (name === 'trace_task_done') {
    const c = Object.hasOwn(d.commits, String(a.task)) ? d.commits[a.task] : null;
    if (c ? !isPrivate(d, c.thread) : !(a.thread = a.thread || t.id) || !(lineOf(a.thread) || {}).private) throw out('it ticks to-dos of this line only.');
  }
}
async function callTool(name, a = {}) {
  gatePrivate(name, a);
  switch (name) {
    case 'trace_ask': {
      // The local model asks a stronger agent: a to-do for it on a line it reads, whose result is the answer (trace_task_done below resumes the asker).
      if (!String(a.title || '').trim()) throw new Error('title is required');
      if (agentKey() !== 'local') throw new Error('trace_ask is the local model\'s way to ask another agent; to hand work to an agent, log a to-do with an assignee');
      let sid = '';
      try { sid = currentSessionId({ projectDir: projectDir() }); } catch {} // no session known: the answer waits on the line
      const home = privateHome(), max = localConfig().askRounds;
      const r = mutate(d => {
        const mine = d.threads[homeThread(d)] || null;
        const up = mine && ((mine.parent && d.threads[mine.parent]) || (mine.forkOf && d.commits[mine.forkOf] && d.threads[d.commits[mine.forkOf].thread]));
        const to = a.thread ? (threadById(d, a.thread) || findThreadByName(d, a.thread)) : (up || mine);
        if (!to) throw new Error(a.thread ? `No line "${String(a.thread).slice(0, 60)}"` : 'Which line? Give thread');
        if (to.private) throw new Error(`"${to.name}" is private: the agent asked could not read the question. Ask on the line it was forked from.`);
        const asked = Object.values(d.commits).filter(c => c.ask && sid && c.ask.session === sid).length;
        if (asked >= max) throw new Error(`This session has asked ${asked} questions, the limit: go on with what you have, or log a note titled "Question: …" for the person and end.`);
        const q = addCommit(d, { thread: to.id, kind: 'task', title: a.title, body: `${a.body || ''}\n\n(Asked by the local model${mine ? ` working on "${mine.private ? 'a private line' : mine.name}"` : ''}. Tick this with the answer as its result: the local session is resumed with it.)`.trim(), agent: agentOf('local').name,
          extra: { assignee: a.assignee || 'claude', ask: { session: sid, thread: mine ? mine.id : '', machine: readConfig().machine, round: asked + 1 } } });
        // What left a private line is on that line, word for word, for the person to see.
        if (home) addCommit(d, { thread: home.t.id, kind: 'note', title: `Sent out (question ${asked + 1} of ${max}): ${a.title}`, body: a.body || '', agent: agentOf('local').name, extra: { sentOut: q.id } });
        else if (mine && mine.id !== to.id) addCommit(d, { thread: mine.id, kind: 'note', title: `Asked on "${to.name}": ${a.title}`, agent: agentOf('local').name, extra: { sentOut: q.id } });
        return { q, to };
      });
      return { text: `Asked on "${r.to.name}" (${r.q.id}), for ${a.assignee || 'claude'}.${home ? ' This question has left the private line: other agents read it.' : ''} End your turn now: this session is resumed with the answer when it comes.`, data: { id: r.q.id, thread: r.to.id } };
    }
    case 'trace_report': {
      if (!String(a.title || '').trim()) throw new Error('title is required');
      const home = privateHome();
      if (!home) throw new Error('trace_report is for a session started on a private line; on any other line, use trace_log');
      const c = mutate(d => {
        const t = d.threads[home.t.id], up = (t.parent && d.threads[t.parent]) || (t.forkOf && d.commits[t.forkOf] && d.threads[d.commits[t.forkOf].thread]);
        if (!up || up.private) throw new Error(`"${t.name}" was not forked from a line that can be read, so there is nowhere to report to`);
        const rep = addCommit(d, { thread: up.id, kind: 'note', title: a.title, body: a.body || '', links: fullLinks(a.links), agent: a.agent || agentOf(agentKey()).name, extra: { report: t.id } });
        addCommit(d, { thread: t.id, kind: 'note', title: `Sent out (report): ${a.title}`, body: a.body || '', agent: a.agent || agentOf(agentKey()).name, extra: { sentOut: rep.id } }); // what left, word for word
        return rep;
      });
      return { text: `Reported on "${readData(undefined, { full: true }).threads[c.thread].name}" (${c.id}). Only this note left the private line.`, data: { id: c.id, thread: c.thread } };
    }
    case 'trace_capture_session': {
      const sid = currentSessionId({ sessionId: a.session_id, projectDir: projectDir() });
      const file = sid ? findTranscript({ sessionId: sid, projectDir: projectDir() }) : null;
      if (a.session_id && !file) throw new Error(`No transcript found for session ${a.session_id}`);
      const parsed = file ? parseTranscript(file) : null;
      const r = mutate(d => captureSession(d, parsed, {
        sessionId: sid || (parsed && parsed.sessionId), thread: a.thread, name: a.name, separate: !!a.separate,
        summary: a.summary, highlights: Array.isArray(a.highlights) ? a.highlights : [], detail: a.detail === 'all' ? 'all' : 'key',
      }));
      const url = `http://localhost:${port()}/`;
      const running = !!(await pageUrl());
      return {
        text: `Added ${r.added} record${r.added === 1 ? '' : 's'} to "${r.thread.name}"${r.skipped ? ` (${r.skipped} already there)` : ''}. ${running ? `The page is open at ${url}` : `The page is not running; trace_open starts it at ${url}`}.`,
        data: { thread: { id: r.thread.id, name: r.thread.name }, added: r.added, skipped: r.skipped, sessionId: r.sessionId, transcript: file || null, url, pageRunning: running },
      };
    }
    case 'trace_list_sessions': {
      const dir = a.project_dir || projectDir();
      const files = findTranscripts(dir).slice(0, Math.max(1, Math.min(50, Number(a.limit) || 15)));
      const d = readData();
      const onCanvas = new Map();
      for (const c of Object.values(d.commits)) if (c.session && !onCanvas.has(c.session)) onCanvas.set(c.session, d.threads[c.thread] ? d.threads[c.thread].name : 'Inbox');
      const sessions = files.flatMap(f => {
        let s; try { s = describeSession(f.path); } catch { return []; } // unreadable: one session less, not an error for all
        return [{ sessionId: s.sessionId, current: false, title: s.title, started: s.startedAt ? new Date(s.startedAt).toISOString() : null, lastActivity: s.lastActivity ? new Date(s.lastActivity).toISOString() : null, prompts: s.prompts, filesChanged: s.filesChanged, commits: s.commits, branch: s.branch, onCanvas: onCanvas.get(s.sessionId) || null }];
      });
      if (sessions[0]) sessions[0].current = true; // the newest one that could be read
      return { text: sessions.length ? `${sessions.length} session${sessions.length === 1 ? '' : 's'} in ${dir}. The first is the newest (usually the current one).` : `No Claude Code transcripts found for ${dir}.`, data: { sessions } };
    }
    case 'trace_list_threads': {
      const rows = listThreads(readData(), { query: a.query, includeDone: a.include_done !== false });
      return { text: `${rows.length} thread${rows.length === 1 ? '' : 's'}.`, data: { threads: rows } };
    }
    case 'trace_read_thread': {
      const ids = a.ids == null ? null : [].concat(a.ids).filter(x => typeof x === 'string').map(String);
      const t = readThread(readData(), a.thread, { limit: Math.max(1, Math.min(200, Number(a.limit) || 50)), ids });
      return { text: `"${t.name}": ${t.total} record${t.total === 1 ? '' : 's'}.`, data: t };
    }
    case 'trace_merge': {
      const sources = Array.isArray(a.sources) ? a.sources.map(String) : [];
      if (!sources.length) throw new Error('sources must list at least one thread');
      const mode = a.mode === 'combine' ? 'combine' : 'merge';
      const r = mutate(d => mergeThreads(d, { sources, target: a.target, newName: a.new_name, mode }));
      return { text: `${mode === 'combine' ? 'Combined' : 'Merged'} ${r.sources.map(s => `"${s}"`).join(', ')} into "${r.target.name}".`, data: { target: { id: r.target.id, name: r.target.name }, sources: r.sources, mode } };
    }
    case 'trace_quest': {
      if (a.quest) {
        if (!String(a.conclusion || '').trim()) throw new Error('conclusion is required to close a Quest');
        const c = mutate(d => {
          const q = d.commits[String(a.quest)];
          if (!(q && q.research)) throw new Error(`no Quest ${a.quest}`);
          q.research.conclusion = String(a.conclusion).trim().slice(0, 8000); q.research.closedAt = Date.now();
          return q;
        });
        return { text: `Closed the Quest "${c.title}".`, data: { id: c.id } };
      }
      if (!String(a.question || '').trim()) throw new Error('question is required to open a Quest');
      let from = null; try { from = currentSessionId({ projectDir: projectDir() }); } catch {} // no session id (not called from an agent session): logged without one
      const c = mutate(d => {
        const q = createCard(d, { question: a.question, thread: a.thread ? ensureThread(d, a.thread) : INBOX, inputs: Array.isArray(a.inputs) ? a.inputs : [], agent: a.agent || agentOf(agentKey()).name });
        if (from) q.fromSession = from;
        return q;
      });
      return { text: `Opened the Quest "${c.title}" (${c.id}). Log its steps with trace_log and quest: "${c.id}"; close it with trace_quest, quest: "${c.id}" and the conclusion.`, data: { id: c.id, thread: c.thread } };
    }
    case 'trace_log': {
      if (!String(a.title || '').trim()) throw new Error('title is required');
      if (a.kind && !KIND.enum.includes(a.kind)) throw new Error(`No kind "${String(a.kind).slice(0, 40)}": one of ${KIND.enum.join(', ')}`); // a typo (todo) was logged as an agent record
      // Agents are reminded of new to-dos on every message, so the same open to-do twice stays one.
      const norm = nameKey;
      let dup = false, from = null;
      // The session that logs it, so anyone can find the conversation behind a to-do (not `session`:
      // a task record with a session is a prompt the hooks logged).
      try { from = currentSessionId({ projectDir: projectDir() }); } catch {} // no session id (not called from an agent session): logged without one
      const to = a.to ? replyTo(String(a.to)) : '';
      const c = mutate(d => {
        if (a.on && !isMachine(a.on) && a.on !== readConfig().machine) throw new Error(`"${a.on}" is not a machine name`);
        const q = a.quest ? d.commits[String(a.quest)] : null;
        if (a.quest && !(q && q.research)) throw new Error(`no Quest ${a.quest}`);
        const thread = q ? q.thread : a.thread ? ensureThread(d, a.thread) : INBOX, kind = a.kind || (a.assignee ? 'task' : 'agent');
        const same = kind === 'task' && Object.values(d.commits).find(x => x.kind === 'task' && !x.done && threadIdOf(d, x) === thread && norm(x.title) === norm(a.title));
        if (same) { dup = true; return same; }
        return addCommit(d, { thread, kind, title: a.title, body: a.body || '', links: fullLinks(a.links), agent: a.agent || agentOf(agentKey()).name, extra: { ...(a.assignee ? { assignee: a.assignee } : {}), ...(a.on ? { on: String(a.on) } : {}), ...(a.role && parseRole(a.role) && !MAIN.test(parseRole(a.role).name) ? { role: parseRole(a.role).name } : kind !== 'task' && a.role === undefined && from && d.sessions[from] && d.sessions[from].role && !MAIN.test(d.sessions[from].role.name) ? { role: d.sessions[from].role.name } : {}) /* a record (not a to-do) carries its logger's role then, so it stays on that strand if the role changes later */, ...(from ? { fromSession: from } : {}), ...(to ? { to } : {}), ...(q ? { quest: q.id } : {}) } });
      });
      const where = c.thread === INBOX ? 'the inbox' : `"${readData().threads[c.thread].name}"`;
      // A reply for a session that sits idle in tmux here is not left to wait for the person's next message: one line is
      // typed into its pane, and the reply itself comes with that turn (takeReplies). A working one gets it when its turn
      // ends (its Stop hook). ponytail: idle and not in tmux, or on another machine: at its next turn, as before.
      let woke = false;
      if (to && !dup) {
        try {
          const t = liveSessions(readData()).sessions.find(x => x.id.startsWith(to) && x.id !== from && x.status === 'idle' && x.pane && x.tty);
          if (t) woke = await (await import('./agents.mjs')).typeInto({ socket: t.tmux || '', pane: t.pane, tty: t.tty }, `${(await import('./prompts.mjs')).HEADS.reply}: ${String(a.title).replace(/\s+/g, ' ').slice(0, 160)} [${c.id}]`);
        } catch {} // could not type into its pane: woke stays false and the reply waits for its next turn
      }
      // on: the to-do is dispatched now, as `trace-canvas dispatch <id> --on <machine>` would (it used to be only stored,
      // so nothing started until someone ran dispatch by hand). A failed dispatch never loses the record.
      let sent = null;
      if (a.on && !dup && c.kind === 'task' && c.thread !== INBOX) {
        try {
          const { dispatch, awayCache } = await import('./ops.mjs'), { deliverRow } = await import('./agents.mjs');
          const ask = { refs: [c.id], on: String(a.on), self: from, awayLive: awayCache() };
          try { dispatch(readData(), ask); } catch {} // other machines read over ssh outside the data lock (src/ops.mjs)
          const rows = mutate(d => dispatch(d, ask));
          for (const r of rows) Object.assign(r, await deliverRow(r));
          sent = rows.map(r => ({ action: r.woken ? 'woken' : r.undelivered ? 'undelivered' : r.noted && r.session.status === 'working' ? 'noted' : r.action, ...(r.on ? { on: r.on } : {}), ...(r.session ? { session: r.session.id } : {}), ...(r.failed ? { failed: r.failed, command: r.command } : {}), ...(r.hint ? { hint: r.hint } : {}),
            ...(r.tmux ? { attach: r.tmux.attach } : {}), ...(r.action === 'message' || r.action === 'busy' || r.undelivered ? { prompt: r.prompt } : {}), ...(r.action === 'busy' ? { command: r.command } : {}) }));
        } catch (e) { sent = [{ action: 'error', failed: e.message }]; }
      }
      const say = !sent ? '' : sent.map(s => s.failed ? ` Not started on ${s.on || 'its machine'}: ${s.failed}${s.command ? `; run it by hand: ${s.command}` : ''}.`
        : s.action === 'woken' ? ` Its idle session ${s.session} got it typed into its tmux pane and has started.`
        : s.action === 'undelivered' ? ` Its session ${s.session} already runs in tmux${s.on ? ` on ${s.on}` : ''}: it was NOT typed into; paste this into it${s.attach ? ` (${s.attach})` : ''}: ${s.prompt}`
        : s.action === 'noted' ? ` Its session ${s.session} is working: a note is left, it takes this up when its turn ends.`
        : s.action === 'message' ? ` A session runs it here (${s.session}): send it this message: ${s.prompt}`
          : s.action === 'busy' ? ` Its session ${s.session} is busy: give it this when it stops, or start a new one with: ${s.command}`
            : s.action === 'self' ? ' It is yours: this session is the line\'s agent.' : ` ${s.action === 'start' ? 'A new session' : `Session ${s.session}`} ${s.action === 'start' ? 'started' : 'resumed'} on ${s.on}${s.attach ? `; watch it: ${s.attach}` : ''}.`).join('') || ' Nothing to dispatch.';
      return { text: (dup ? `Already an open to-do on ${where}.` : `Logged to ${where}.`) + (woke ? ' Its session was idle in tmux: it was woken and reads this now.' : '') + say, data: { id: c.id, thread: c.thread, ...(dup ? { existing: true } : {}), ...(sent ? { dispatched: sent } : {}) } };
    }
    case 'trace_import_data': {
      const text = a.path ? fs.readFileSync(a.path, 'utf8') : String(a.json || '');
      if (!text.trim()) throw new Error('Pass path or json');
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {} // not JSON: taken as a list of records below, or refused there
      if (parsed && !Array.isArray(parsed) && (parsed.threads || parsed.commits)) {
        const r = mutate(d => mergeDataset(d, parsed));
        return { text: `Merged ${r.commits} record${r.commits === 1 ? '' : 's'}, ${r.threads} new thread${r.threads === 1 ? '' : 's'} and ${r.edges} link${r.edges === 1 ? '' : 's'}; ${r.unified} thread${r.unified === 1 ? '' : 's'} joined an existing line.`, data: r };
      }
      const n = mutate(d => importText(d, text));
      return { text: `Imported ${n} record${n === 1 ? '' : 's'}.`, data: { records: n } };
    }
    case 'trace_fork': {
      const sessionId = a.bind ? currentSessionId({ sessionId: a.session_id, projectDir: projectDir() }) : null;
      if (a.bind && !sessionId) throw new Error('No session to bind; pass session_id');
      const r = mutate(d => { const f = forkThread(d, { from: a.from, name: a.name, agent: agentOf(agentKey()).name }); if (sessionId) bindLiveSession(d, { sessionId, thread: f.thread.id, agent: agentKey() }); return f; });
      let started = null;
      if (a.start) {
        // Through the canvas's own launcher, so the agent opens where the person chose and is bound by TRACE_CANVAS_THREAD.
        const { handTo } = await import('./ops.mjs'), { openTerminal, q } = await import('./agents.mjs');
        const h = handTo(readData(), { ref: r.thread.id, to: a.start, prompt: a.prompt || null });
        const command = a.dir || !h.command.startsWith('cd ') ? `cd ${q(path.resolve(a.dir || projectDir()))} && ${h.command.replace(/^cd '(?:[^']|'\\'')*' && /, '')}` : h.command;
        const failed = await openTerminal(command);
        started = { agent: a.start, command, ...(failed ? { failed } : {}) };
      }
      const say = !started ? '' : started.failed ? ` Not started: ${started.failed}; run it by hand: ${started.command}` : ` ${agentOf(a.start).name} started on it in a new terminal tab.`;
      return { text: `Forked "${r.thread.name}"${sessionId ? `; session ${sessionId} is on it now` : ''}.${say}`, data: { thread: { id: r.thread.id, name: r.thread.name }, forkOf: r.thread.forkOf, record: r.record.id, sessionId, ...(started ? { started } : {}) } };
    }
    case 'trace_detach': {
      const th = mutate(d => detachThread(d, { thread: a.thread, take: a.take || '' }));
      return { text: `"${th.name}" is a line of its own now.`, data: { thread: { id: th.id, name: th.name } } };
    }
    case 'trace_tasks': {
      const d = readData();
      const handed = handedThread();
      // Given at all, ids is a filter: [] or a wrong type lists nothing (it used to list the whole line, or every line); one id as a string is that id.
      const ids = a.ids == null ? null : [].concat(a.ids).filter(x => typeof x === 'string' || typeof x === 'number').map(String);
      let thread = ids ? undefined : a.thread || (!a.all && handed && threadById(d, handed) ? handed : undefined);
      // Without a thread: the line this session works on, so the answer stays small as the canvas grows; every line
      // with all: true, for mine or an assignee, or when the session's line is not known.
      if (!thread && !a.all && !a.mine && !a.assignee && !ids) try { const sid = currentSessionId({ sessionId: a.session_id, projectDir: projectDir() }); thread = (sid && sessionThread(d, { id: sid }).threadId) || undefined; } catch {} // no session: every line is listed
      const rows = listTasks(d, { thread, includeDone: !!a.include_done, assignee: a.mine ? agentKey() : a.assignee, ids });
      const open = rows.reduce((n, r) => n + (r.total - r.done), 0);
      const found = new Set(rows.flatMap(r => r.tasks.map(c => c.id))), missing = ids ? ids.filter(id => !found.has(id)) : [];
      // This MCP server lives as long as its session and does not restart when the clone is updated: said here, where every agent looks.
      const behind = staleAgainst(MCP_HEAD);
      return { text: `${ids ? `${found.size} of ${ids.length} to-do${ids.length === 1 ? '' : 's'} found by id${missing.length ? ` (not a to-do, or deleted: ${missing.slice(0, 10).join(', ')})` : ''}` : `${open} open to-do${open === 1 ? '' : 's'} on ${rows.length} thread${rows.length === 1 ? '' : 's'}`}.${behind ? ` Note: this session's Trace Canvas tools run older code (${MCP_HEAD.slice(0, 7)}; the clone is at ${behind.slice(0, 7)}), so a tool or fix added since is not in them: start a new session to get it.` : ''}`, data: { threads: rows, ...(missing.length ? { missing } : {}), ...(behind ? { stale: true, head: MCP_HEAD.slice(0, 7), repoHead: behind.slice(0, 7) } : {}) } };
    }
    case 'trace_task_done': {
      const done = a.done !== false;
      const c = retryAfterSync(() => mutate(d => setTaskDone(d, { task: a.task, thread: a.thread, done, by: a.agent || agentOf(agentKey()).name, result: a.result || '', evidence: a.evidence || '', session: (() => { try { return currentSessionId({ sessionId: a.session_id, projectDir: projectDir() }) || ''; } catch { return ''; } })() })));
      // A question the local model asked: its session is resumed with the answer (on the machine it ran on).
      let woke = '';
      if (done && c.ask && c.ask.session && c.result) {
        if (c.ask.machine && c.ask.machine !== readConfig().machine) woke = ` The local session that asked ran on ${c.ask.machine}: it gets the answer there, when resumed.`;
        else { resumeAsker(c, CLI); woke = ' The local session that asked is being resumed with this answer.'; }
      }
      return { text: `${done ? 'Ticked' : 'Reopened'} "${c.title}".${woke}`, data: { id: c.id, title: c.title, done: c.done, doneBy: c.doneBy || null } };
    }
    case 'trace_live': {
      const d = readData();
      const dir = a.project_dir ? path.resolve(a.project_dir) : null;
      const sessions = liveSessions(d).sessions.filter(s => !dir || insidePlace(s.cwd, dir)).map(s => ({
        sessionId: s.id, status: s.status, activity: s.activity, title: s.title || s.prompt || '', repo: s.repo, branch: s.branch, cwd: s.cwd,
        thread: s.threadId ? d.threads[s.threadId].name : null, bound: s.bound, startedBy: s.parent,
        subagents: s.agents.map(a => ({ type: a.type, description: a.description, status: a.status, last: a.last || '' })),
        startedAt: new Date(s.startedAt).toISOString(), lastSeen: new Date(s.lastSeen).toISOString(),
      }));
      const waiting = sessions.filter(s => s.status === 'waiting').length;
      return { text: `${sessions.length} running session${sessions.length === 1 ? '' : 's'}${waiting ? `, ${waiting} waiting for the user` : ''}.`, data: { sessions } };
    }
    case 'trace_bind': {
      const sessionId = currentSessionId({ sessionId: a.session_id, projectDir: projectDir() });
      if (!sessionId) throw new Error('No session to bind; pass session_id');
      if (!a.unbind && !String(a.thread || '').trim()) throw new Error('Pass thread, or unbind: true');
      const t = mutate(d => { const t = bindLiveSession(d, { sessionId, thread: a.unbind ? null : a.thread, agent: agentKey() }); if (t && (a.role !== undefined || a.mark)) setRole(d, sessionId, a.role !== undefined ? String(a.role) : roleText((d.sessions[sessionId] || {}).role), { mark: String(a.mark || '') }); return t; });
      const role = t && (readData().sessions[sessionId] || {}).role;
      const away = t ? (await import('./ops.mjs')).folderAdvice(readData(), t, projectDir()) : '';
      return { text: t ? `Session ${sessionId} is on "${t.name}" now${role ? `, as ${roleText(role)}${role.mark ? ` (drawn as ${role.mark})` : ''}: to-dos for "${role.name}" come to you; the line's other to-dos are its main agent's or other roles'` : ''}.${away ? `\n${away}` : ''}` : `Session ${sessionId} follows its repository/branch line again.`, data: { sessionId, thread: t ? { id: t.id, name: t.name } : null, ...(role ? { role } : {}), ...(away ? { folder: away } : {}) } };
    }
    case 'trace_precedents': {
      const d = readData(), tid = a.thread ? (threadById(d, a.thread) || {}).id || findThreadByName(d, a.thread) || '-' : undefined;
      const rows = precedents(d, a.query, { limit: Math.min(20, Number(a.limit) || 8), thread: tid });
      const text = rows.map(c => `[${c.id}] ${c.line} · ${c.type}${c.rule ? ` (${c.rule})` : ''}\n  case: ${c.situation}\n  did: ${c.action}\n  then: ${c.outcome}`).join('\n');
      return { text: text || 'No like case on the canvas.', data: { cases: rows } };
    }
    case 'trace_where': {
      const rows = whereFind(readConfig(), a.query, a.machine || '');
      const text = rows.map(r => `${r.title} [${r.id}]${r.notes ? ` — ${String(r.notes).split('\n')[0]}` : ''}\n${r.where.map(w => `  ${w.host}${w.role ? ` ${w.role}` : ''}: ${w.local || w.path || ''}`).join('\n')}`).join('\n');
      return { text: text || 'Nothing in the location map matches.', data: { entries: rows } };
    }
    case 'trace_open': {
      const { url, started } = await ensureServer();
      const full = url + (a.view && a.view !== 'canvas' ? `#${a.view}` : '');
      const noBrowser = a.open_browser ? await (await import('./agents.mjs')).openBrowser(full) : '';
      return { text: `${started ? 'Started' : 'Running'} at ${full}${!a.open_browser ? '' : noBrowser ? ` (no browser could be opened here: ${noBrowser}; open the address yourself)` : ' (opened in the browser)'}.`, data: { url: full, dataFile: dataFile() } };
    }
    default: throw Object.assign(new Error(`Unknown tool ${name}`), { rpc: -32602 });
  }
}

// Text given as an object or a list is refused with a reason the agent can act on: it became a line named "[object
// Object]". A list given as one text is that one item (links: "http://x" was dropped; ids: "c1" was one id already).
// Other mismatches stay with each tool, as before.
function argsFit(schema, args) {
  for (const [k, p] of Object.entries((schema && schema.properties) || {})) {
    const v = args[k];
    if (p.type === 'string' && v != null && typeof v === 'object') throw new Error(`${k} must be text, not ${Array.isArray(v) ? 'a list' : 'an object'}`);
    if (p.type === 'array' && typeof v === 'string') args[k] = [v];
  }
}
async function handle(msg) {
  const { id, method, params } = msg || {};
  const reply = result => (id === undefined || id === null ? null : { jsonrpc: '2.0', id, result });
  const fail = (code, message) => (id === undefined || id === null ? null : { jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize': {
      const want = params && params.protocolVersion;
      return reply({ protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'trace-canvas', title: 'Trace Canvas', version: VERSION }, instructions: INSTRUCTIONS });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (!TOOLS.some(t => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      try {
        const args = (params && params.arguments) || {};
        argsFit(TOOLS.find(t => t.name === name).inputSchema, args);
        const r = await callTool(name, args);
        return reply({ content: [{ type: 'text', text: `${r.text}\n${JSON.stringify(r.data)}` }], structuredContent: r.data }); // compact: agents that read the text pay for every space
      } catch (e) {
        return reply({ content: [{ type: 'text', text: String(e && e.message || e) }], isError: true });
      }
    }
    default:
      if (typeof method === 'string' && method.startsWith('notifications/')) return null;
      return fail(-32601, `Method not found: ${method}`);
  }
}

export function runMcp(input = process.stdin, output = process.stdout) {
  let buf = '';
  let chain = Promise.resolve();
  const send = m => { if (m) output.write(JSON.stringify(m) + '\n'); };
  // Messages are handled one at a time, in order, so writes to the data file never interleave.
  const process1 = async line => {
    let msg;
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    // Each request gets its answer even when another in the batch fails: a client waits for every id it sent.
    const one = async m => { try { return await handle(m); } catch (e) { return m && m.id != null ? { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e && e.message || e) } } : null; } };
    if (Array.isArray(msg)) { const out = []; for (const m of msg) { const r = await one(m); if (r) out.push(r); } if (out.length) send(out); }
    else send(await one(msg));
  };
  let stopping = false;
  const enqueue = line => { chain = chain.then(() => stopping ? null : process1(line)).catch(e => console.error('[trace-canvas mcp]', e)); };
  // Out once every answer is written: exited at once, an answer still in the pipe was cut (the write is already on the
  // disk, so a client that asks again logs it twice). A client that stops reading and never closes its end keeps it
  // until it is stopped: a signal ends it at once, as it always did.
  const done = () => chain.then(() => output.write('', () => process.exit(0)));
  // The client gone (its end of the pipe closed): nobody to answer.
  output.on('error', e => { if (e && e.code === 'EPIPE') { stopping = true; chain.then(() => process.exit(0)); } });
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) enqueue(line); }
  });
  input.on('end', () => { const line = buf.trim(); if (line) enqueue(line); done(); });
}
